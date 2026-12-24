import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileLink, isCommand } from './paths';
import type { ChatMessage } from './types';

/** What a chat has named, latest first: every path, there or not, and the folders that are there. */
interface Named {
  paths: { key: string; path: string }[];
  folders: string[];
}
type Kind = 'file' | 'folder' | undefined;

const LETTER = String.raw`[\p{L}\p{N}_@.\-[\]]`;
/** A path in running text or a command: it has a separator and no spaces. It starts a word: looking from inside each long run of Chinese took most of the time. */
const BARE = new RegExp(String.raw`(?:(?<![a-z0-9])[a-z]:[\\/]+${LETTER}+|(?<!${LETTER}|/)/?${LETTER}+[\\/]+${LETTER}+)(?:[\\/]+${LETTER}+)*`, 'giu');
/** Code, quotes and link targets hold a path whole, spaces included. What a link shows is not taken for one. */
const WHOLE = /\[(?:[^[\]\n]|\[[^\]\n]*\])*\]\(<?([^)>\n]+)>?\)|`([^`\n]+)`|"([^"\n]+)"/g;
const LINE = /:\d+(?:-\d+)?(?::\d+)?$/;

const windows = process.platform === 'win32';
/** One spelling per file, to compare paths by. */
export const pathKey = (path: string): string => {
  const slashes = path.replace(/\\/g, '/');
  return windows || process.platform === 'darwin' ? slashes.toLowerCase() : slashes;
};

/** A message is read again only once it has grown: long chats are asked about for every picture that scrolls by. */
const readBefore = new WeakMap<ChatMessage, { size: number; paths: string[] }>();
const namedBefore = new WeakMap<readonly ChatMessage[], { size: number; cwd: string; changes: number; named: Promise<Named> }>();

/**
 * The files a path in a reply stands for (P01S33 D1), from the places that need no search: as written, then whole
 * paths this chat has named that end in it, then the folders it has named. More than one: the chat doesn't say which.
 * `changes` counts what was added to the project: a folder named earlier may be there by now.
 */
export async function namedFiles(file: string, cwd: string, messages: readonly ChatMessage[], changes = 0): Promise<string[]> {
  const ref = plainRef(file);
  const direct = isAbsolute(file) ? file : join(cwd, ref);
  if (await kindOf(direct)) return [direct];
  if (isAbsolute(file) || ref.split('/').includes('..')) return [];
  const { paths, folders } = await namedIn(messages, cwd, changes);
  const tail = `/${pathKey(ref)}`;
  const whole = await filesAmong(paths.filter(({ key }) => key.endsWith(tail)).map(({ path }) => path));
  return whole.length ? whole : filesAmong(folders.map((folder) => join(folder, ref)));
}

/** A relative path as a search and the comparisons take it. */
export const plainRef = (file: string): string => file.replace(/\\/g, '/').replace(/^(?:\.\/)+(?=[^/])/, '');

async function filesAmong(paths: string[]): Promise<string[]> {
  const unique = [...new Map([...paths].reverse().map((path) => [pathKey(path), path])).values()].reverse();
  const kinds = await Promise.all(unique.map(kindOf));
  return unique.filter((_, i) => kinds[i] === 'file');
}

async function kindOf(path: string): Promise<Kind> {
  const info = await stat(path).catch(() => undefined);
  return info && (info.isDirectory() ? 'folder' : 'file');
}

function namedIn(messages: readonly ChatMessage[], cwd: string, changes: number): Promise<Named> {
  let size = 0;
  for (const m of messages) size += sizeOf(m);
  const before = namedBefore.get(messages);
  if (before?.size === size && before.cwd === cwd && before.changes === changes) return before.named;
  const named = check(messages, cwd);
  namedBefore.set(messages, { size, cwd, changes, named });
  return named;
}

function* textsOf(m: ChatMessage): Generator<{ text: string; tool?: boolean }> {
  for (const p of m.parts) {
    if (p.type === 'text') yield { text: p.text };
    else if (p.type === 'tool' && p.detail) yield { text: p.detail, tool: true };
    else if (p.type === 'image') yield { text: p.path, tool: true };
  }
}

function sizeOf(m: ChatMessage): number {
  let size = 1;
  for (const { text } of textsOf(m)) size += text.length;
  return size;
}

function pathsOf(m: ChatMessage): string[] {
  const size = sizeOf(m);
  const before = readBefore.get(m);
  if (before?.size === size) return before.paths;
  const paths = new Set<string>();
  // What a tool worked on is often one path and nothing else.
  for (const { text, tool } of textsOf(m)) for (const path of tool ? wholeIn(text) : pathsIn(text)) paths.add(path);
  const list = [...paths].reverse();
  readBefore.set(m, { size, paths: list });
  return list;
}

function* pathsIn(text: string): Generator<string> {
  let end = 0;
  for (const m of text.matchAll(WHOLE)) {
    yield* bareIn(text.slice(end, m.index));
    end = m.index + m[0].length;
    const [, link, code, quoted] = m;
    const target = link && fileLink(link);
    if (target) yield target.replace(LINE, '');
    else if (!link) yield* wholeIn(code ?? quoted);
  }
  yield* bareIn(text.slice(end));
}

/** Text that may be one path, spaces and all, or a command or sentence with paths in it. */
function* wholeIn(text: string): Generator<string> {
  const path = text.trim().replace(LINE, '');
  yield path;
  const [first] = path.split(/[\\/]/, 1);
  if (isCommand(path) || /["`{}|<>*?]/.test(path) || (/\s/.test(first) && !/^[a-z]:/i.test(first))) yield* pathsIn(text);
}

function* bareIn(text: string): Generator<string> {
  if (!/[\\/]/.test(text)) return;
  let end = -1;
  let open = false;
  for (const { 0: path, index } of text.matchAll(BARE)) {
    // "docs/My Files/a.png" out of quotes: what follows the space goes on with that path, and is none of its own.
    if (!(open && index === end + 1 && text[end] === ' ' && !/^[a-z]:/i.test(path))) yield path;
    end = index + path.length;
    open = !/\.[a-z][a-z0-9]{0,7}$/i.test(path);
  }
}

/**
 * Sorts out which of the words that look like paths are there. Only on the project's own drive or share: asking an
 * unreachable one can take many seconds.
 */
async function check(messages: readonly ChatMessage[], cwd: string): Promise<Named> {
  const root = resolve(cwd);
  const drive = pathKey(parse(root).root);
  const top = new Map((await readdir(root).catch(() => [])).map((name) => [pathKey(name), name]));
  const kinds = new Map<string, Promise<Kind>>();
  /** Looks from the project down, so that nothing is asked below a folder that isn't there. */
  const kind = (path: string): Promise<Kind> => {
    const key = pathKey(path);
    let known = kinds.get(key);
    if (!known) {
      const above = dirname(path);
      known = !inside(path, root) ? kindOf(path)
        : pathKey(above) !== pathKey(root) ? kind(above).then((k) => (k === 'folder' ? kindOf(path) : undefined))
        : top.has(pathKey(basename(path))) ? kindOf(path) : Promise.resolve(undefined);
      kinds.set(key, known);
    }
    return known;
  };
  const paths = new Map<string, string>();
  // Most words with a slash lead nowhere: those are kept, but not looked into.
  const likely: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    for (const written of pathsOf(messages[i])) {
      const { path, there } = place(written, root, top);
      const key = path && pathKey(path);
      if (!key || paths.has(key) || (there === 'elsewhere' && pathKey(parse(path).root) !== drive)) continue;
      paths.set(key, path);
      if (there) likely.push(path);
    }
  }
  const found = await Promise.all(likely.map(async (path) => ({ path, kind: await kind(path) })));
  const folders = new Map<string, string>();
  for (const { path, kind: is } of found) {
    // Above a path in the project, up to the project; a path elsewhere says nothing about the folders above it.
    let folder = is === 'folder' ? path : dirname(path);
    if (!inside(path, root)) {
      if (is) folders.set(pathKey(folder), folders.get(pathKey(folder)) ?? folder);
      continue;
    }
    for (; inside(folder, root); folder = dirname(folder)) {
      const key = pathKey(folder);
      if (!folders.has(key) && (await kind(folder)) === 'folder') folders.set(key, folder);
    }
  }
  return { paths: [...paths].map(([key, path]) => ({ key, path })), folders: [...folders.values()] };
}

function inside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

/** Where a written path points: absolute, or under the project. `there`: its first folder is, or it is for the caller to see. */
function place(written: string, root: string, top: ReadonlyMap<string, string>): { path?: string; there?: 'elsewhere' | 'project' } {
  // Git Bash writes D:\x as /d/x.
  const path = windows ? written.replace(/^\/([a-z])(?=\/)/i, '$1:') : written;
  if (/^[a-z]:[\\/]/i.test(path) || isAbsolute(path)) {
    // Never even parse a share or device path further: it stays out by its root.
    return { path: resolve(path), there: 'elsewhere' };
  }
  const names = path.split(/[\\/]+/).filter((name) => name && name !== '.');
  if (!names.length || names.includes('..')) return {};
  const first = pathKey(names[0]);
  let start = top.get(first);
  // Chinese runs on without a space: "放在docs/設計".
  if (!start) {
    for (const [key, name] of top) {
      const before = first.endsWith(key) && first[first.length - key.length - 1];
      if (before && !/[\w@.-]/.test(before) && name.length > (start?.length ?? 1)) start = name;
    }
  }
  return { path: join(root, start ?? names[0], ...names.slice(1)), there: start ? 'project' : undefined };
}

/** Whether a new or removed `name` can change what `ref` finds: the file itself, or a folder that may hold it. */
export function touches(name: string, ref: string): boolean {
  return !/\.[a-z][a-z0-9]{0,7}$/i.test(name) || pathKey(name) === pathKey(basename(ref));
}
