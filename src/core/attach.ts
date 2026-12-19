import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { CONVERTED_IMAGE, IMAGE_FILE, imagePath, mediaPath } from './paths';

/** Where files that arrive as bytes (a pasted screenshot, a drop from the desktop) are kept: inside the project, so every agent's sandbox can read them. */
export const ATTACH_DIR = join('.harness', 'attachments');

/** The webview sends the bytes as base64 in one message, so the size is capped. */
const MAX_BYTES = 25 * 1024 * 1024;

/** A file as the CEO's message names it: from the project root with forward slashes when it is inside the project, absolute otherwise. */
export function promptPath(file: string, cwd: string): string {
  const rel = relative(cwd, file);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : file;
}

/**
 * Whether a dragged file is on the machine the agents run on. In a local window that is any `file:` URI; in a remote one
 * (WSL, SSH) the editor's files are `vscode-remote:` URIs of the same host, and `file:` ones belong to the other machine.
 */
export function onAgentsHost(scheme: string, remote: boolean): boolean {
  // The extension host of a remote window sees its own files as `file:`, but the webview runs on the other side and
  // sends what the editor gave it: `vscode-remote:` for the host's files, `file:` for those of the machine in front of the CEO.
  return scheme === (remote ? 'vscode-remote' : 'file');
}

/** Saves an attachment that has no path on disk and returns the new file's path; `undefined` for an empty or oversized one. */
export function saveAttachment(cwd: string, name: string, data: Buffer, now = new Date()): string | undefined {
  if (!data.length || data.length > MAX_BYTES) return undefined;
  const dir = attachmentsFolder(cwd);
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const safe = safeName(name);
  let file = join(dir, `${stamp}-${safe}`);
  for (let i = 2; existsSync(file); i++) file = join(dir, `${stamp}-${i}-${safe}`);
  writeFileSync(file, data);
  return file;
}

function attachmentsFolder(cwd: string): string {
  const dir = join(cwd, ATTACH_DIR);
  mkdirSync(dir, { recursive: true });
  // The folder ignores itself, so attachments never show up in the project's git status.
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
  return dir;
}

/**
 * A picture picked from a reply, as the CEO's message names it; `undefined` when the file is gone. Codex and agy keep
 * theirs in folders that some agents may not read, so one from outside the project is copied in. The copy is named after
 * the original and the time it last changed, and used again only while it still holds the same picture: a colleague may
 * have worked on it, or two folders may hold files of one name and time.
 */
export async function pickedImage(file: string, cwd: string): Promise<string | undefined> {
  const path = previewPath(file, cwd);
  const info = path && (await stat(path).catch(() => undefined));
  if (!path || !info || !info.isFile()) return undefined;
  const named = promptPath(path, cwd);
  if (!isAbsolute(named)) return named;
  const bytes = await readFile(path);
  const dir = attachmentsFolder(cwd);
  const stamp = info.mtime.toISOString().replace(/\D/g, '');
  const safe = safeName(path);
  let copy = join(dir, `${stamp}-${safe}`);
  for (let i = 2; existsSync(copy) && !(await readFile(copy)).equals(bytes); i++) copy = join(dir, `${stamp}-${i}-${safe}`);
  // Written in one go, so a second click never compares with half a file.
  if (!existsSync(copy)) writeFileSync(copy, bytes);
  return promptPath(copy, cwd);
}

/** Pictures travel to the webview as data URLs, so larger ones are shown as a file name. */
const MAX_PREVIEW_BYTES = 40 * 1024 * 1024;
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif', svg: 'image/svg+xml', ico: 'image/x-icon' };

/** Check before stat: even probing a UNC path can contact the server. Never accept device paths. */
export function previewPath(file: string, cwd: string): string | undefined {
  const path = imagePath(file) ?? mediaPath(file);
  if (!path) return;
  if (path.startsWith('//')) {
    const share = /^\/\/([^/]+)\/([^/]+)\//.exec(path);
    if (!share || ['?', '.', '..'].includes(share[1])) return;
    const root = cwd.replace(/\\/g, '/').toLowerCase() + '/';
    if (!root.startsWith(share[0].toLowerCase())) return;
  }
  return isAbsolute(path) ? path : join(cwd, path);
}

/** A missing, non-regular or oversized file has no preview. Never search for a similar name. `toPng` takes the formats a webview can't decode. */
export async function imagePreview(file: string, cwd: string, toPng?: (path: string) => Promise<Buffer | undefined>): Promise<string | undefined> {
  const path = imagePath(file) && previewPath(file, cwd);
  if (!path) return;
  const ext = IMAGE_FILE.exec(path)![1].toLowerCase();
  try {
    if (CONVERTED_IMAGE.test(path)) {
      const png = await toPng?.(path);
      return png && png.length <= MAX_PREVIEW_BYTES ? `data:image/png;base64,${png.toString('base64')}` : undefined;
    }
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_PREVIEW_BYTES) return;
    const bytes = await readFile(path);
    if (bytes.length <= MAX_PREVIEW_BYTES) return `data:${MIME[ext]};base64,${bytes.toString('base64')}`;
  } catch {
    return undefined;
  }
}

/** The name comes from the webview: keep only its last segment and plain characters, so the file stays in the attachments folder. */
function safeName(name: string): string {
  const base = basename(name.replace(/\\/g, '/'))
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^\.+/, '');
  return base.slice(-80) || 'file';
}
