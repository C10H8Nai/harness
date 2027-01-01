import { isolateHistory } from '@codemirror/commands';
import type { EditorState, TransactionSpec } from '@codemirror/state';
import { IMAGE_FILE } from '../core/paths';
import { draftOf } from '../core/restore';
import type { ComposerDraft, DraftChip } from '../core/types';
import { chipsIn, sentText, withChips, type ChipKind } from './chips';

const quoted = (path: string) => '`' + path + '`';
const filename = (key: string) => key.split(/[\\/]/).pop() || key;
const image = (c: DraftChip) => c.kind === 'file' && IMAGE_FILE.test(c.key);

function label(key: string, numbers: Map<string, number>, picture: string) {
  if (!IMAGE_FILE.test(key)) return filename(key);
  if (!numbers.has(key)) numbers.set(key, numbers.size + 1);
  return `${picture} ${numbers.get(key)}`;
}

export function fileKind(known: ReadonlySet<string>, picture: string): ChipKind {
  return {
    text: ({ key }) => quoted(key),
    literalPaste: true,
    label: (key, numbers) => label(key, numbers, picture),
    face({ key, label }) {
      const face = document.createElement('span');
      face.className = 'file-chip';
      face.title = key;
      const icon = document.createElement('span');
      icon.className = 'codicon codicon-' + (IMAGE_FILE.test(key) ? 'file-media' : 'file');
      const name = document.createElement('span');
      name.className = 'chip-name';
      name.textContent = label;
      face.append(icon, name);
      return face;
    },
    find(text) {
      return Array.from(text.matchAll(/`([^`\n]+)`/g)).flatMap(({ index: from, 0: raw, 1: key }) =>
        known.has(key) ? [{ from, to: from + raw.length, chip: { kind: 'file', key, label: '' } }] : []);
    },
  };
}

/** The strip and the prompt share the order of first occurrence, even after undo. */
export function attached(chips: readonly DraftChip[]): DraftChip[] {
  return [...new Map(chips.filter((c) => c.kind === 'file').map((c) => [c.key, c])).values()];
}

export function fileBody(text: string, chips: readonly DraftChip[], picture: string): string {
  const numbers = new Map<string, number>();
  const body = sentText(text, chips, (c) => image(c) ? label(c.key, numbers, picture) : undefined);
  return [body.trim(), [...numbers.keys()].map(quoted).join('\n')].filter(Boolean).join('\n\n');
}

/** Turn a legacy attachment list into draft text once. Also used for replacing the words with an example. */
export function restoreFiles({ text, attachments, chips = [] }: ComposerDraft) {
  const list = [...chips];
  for (const key of new Set(attachments)) {
    if (list.some((c) => c.kind === 'file' && c.key === key)) continue;
    if (text && !/\s$/.test(text)) text += ' ';
    const from = text.length;
    text += quoted(key);
    list.push({ kind: 'file', key, label: '', from, to: text.length });
  }
  return { text, chips: list, attachments: [] };
}

export function insertFiles(state: EditorState, at: number, paths: string[]): TransactionSpec {
  const next = state.sliceDoc(at, at + 1);
  const batch = restoreFiles({ text: '', attachments: paths });
  const insert = batch.text + (/\s/.test(next) ? '' : ' ');
  const changes = state.changes({ from: at, insert });
  const kept = withChips(chipsIn(state)).map(changes)?.value ?? [];
  const added = batch.chips.map((c) => ({ ...c, from: at + c.from, to: at + c.to }));
  const caret = at + insert.length + (/[^\S\n]/.test(next) ? 1 : 0);
  const here = state.selection.main.head === at;
  return {
    changes,
    effects: withChips([...kept, ...added]),
    selection: here ? { anchor: caret } : undefined,
    annotations: isolateHistory.of('full'),
    scrollIntoView: here,
  };
}

/** Live messages keep their original language even after the display language changes. */
export const pictureRefs = /(?:圖片|Image|Изображение) ([1-9]\d*)/g;

/** A queue entry has no chip metadata. Replacing a literal title like “圖片 2” must not reorder the pictures. */
export function takeBack(message: string, known: ReadonlySet<string>, picture: string, existing: string[] = []) {
  const back = draftOf(message);
  const images = back.attachments.filter((key) => IMAGE_FILE.test(key));
  const rebuild = (replace: boolean) => {
    const chips: DraftChip[] = [];
    let text = '';
    let last = 0;
    const refs = new RegExp('`([^`\n]+)`|' + pictureRefs.source, 'g');
    for (const { index, 0: raw, 1: file, 2: n } of back.text.matchAll(refs)) {
      if (file && (IMAGE_FILE.test(file) || !known.has(file))) continue;
      const key = file ?? (replace && images[Number(n) - 1]);
      if (!key) continue;
      text += back.text.slice(last, index);
      const from = text.length;
      text += quoted(key);
      chips.push({ from, to: text.length, kind: 'file', key, label: '' });
      last = index + raw.length;
    }
    return { text: text + back.text.slice(last), chips };
  };
  const candidate = rebuild(true);
  if (fileBody(candidate.text, candidate.chips, picture) === message) return candidate;
  return restoreFiles({ ...rebuild(false), attachments: back.attachments.filter((p) => !existing.includes(p)) });
}
