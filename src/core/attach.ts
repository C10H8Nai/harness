import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { IMAGE_FILE } from './paths';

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
  const dir = join(cwd, ATTACH_DIR);
  mkdirSync(dir, { recursive: true });
  // The folder ignores itself, so attachments never show up in the project's git status.
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');

  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const safe = safeName(name);
  let file = join(dir, `${stamp}-${safe}`);
  for (let i = 2; existsSync(file); i++) file = join(dir, `${stamp}-${i}-${safe}`);
  writeFileSync(file, data);
  return file;
}

/** Pictures travel to the webview as data URLs, so larger ones are shown as a file name. */
const MAX_PREVIEW_BYTES = 4 * 1024 * 1024;
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };

/** An image as a data URL for the chat to show; `undefined` when the file is not an image, is missing or is too large. */
export function imagePreview(file: string, cwd: string): string | undefined {
  const ext = IMAGE_FILE.exec(file)?.[1].toLowerCase();
  if (!ext) return undefined;
  try {
    const path = isAbsolute(file) ? file : join(cwd, file);
    if (statSync(path).size > MAX_PREVIEW_BYTES) return undefined;
    return `data:${MIME[ext]};base64,${readFileSync(path).toString('base64')}`;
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
