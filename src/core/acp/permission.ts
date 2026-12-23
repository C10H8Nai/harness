import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { t } from '../../i18n';
import { truncate } from '../proc';

/** How Harness answers a CLI's `session/request_permission`; `what` says what was refused, for the run's error. */
export type Decision = { allow: true } | { allow: false; what: string };
export type PermissionPolicy = (toolCall: any, cwd: string) => Decision;

/** Tools that only look: editable work reaches as far as it does in print mode today. */
const LOOKING = new Set(['read', 'search', 'fetch', 'think']);

const label = (tc: any): string => truncate(String(tc?.title || tc?.kind || 'tool'), 120);

/**
 * Full access (P01S17 D8): the CLI was started to approve everything itself, so whatever it still asks about is
 * something we never meant to grant. Refuse it and say which tool, so the run doesn't end on an empty answer.
 */
export const refuseAll: PermissionPolicy = (tc) => ({ allow: false, what: t().cli.unexpectedAsk(label(tc)) });

/**
 * Editable (P01S17 D9): shell commands are left to the CLI's sandbox, looking tools keep today's reach, and any other
 * tool may only touch paths that resolve inside the workspace. A tool whose target can't be found is refused.
 */
export const insideWorkspace: PermissionPolicy = (tc, cwd) => {
  if (tc?.kind === 'execute' || LOOKING.has(tc?.kind)) return { allow: true };
  const paths = targetPaths(tc);
  return paths.length ? within(paths, cwd) : { allow: false, what: t().cli.noTargetPath(label(tc)) };
};

function within(paths: string[], cwd: string): Decision {
  const root = realPath(cwd, cwd);
  const outside = paths.filter((p) => !isInside(realPath(p, cwd), root));
  return outside.length ? { allow: false, what: t().cli.outsideWorkspace(outside.join(', ')) } : { allow: true };
}

/** Tools that change files, by the kind the protocol gives them. */
export const CHANGING = new Set(['edit', 'delete', 'move']);

/**
 * A member on a CLI descriptor working read-only (P01S32C02 D8): looking, and nothing else. A tool whose input holds a
 * command is a command whatever kind it says it is, and one nothing is known about is refused.
 */
export const lookOnly: PermissionPolicy = (tc) => (LOOKING.has(tc?.kind) && !commandOf(tc) ? { allow: true } : { allow: false, what: t().cli.readonlyAsk(label(tc)) });

/**
 * The same member with edits: also files inside the workspace, when the request tells all of them. No terminal commands:
 * these CLIs share no sandbox, and nothing in the request tells where a command would write.
 */
export const editsInside: PermissionPolicy = (tc, cwd) => {
  if (tc?.kind === 'execute' || commandOf(tc)) return { allow: false, what: t().cli.commandAsk(label(tc)) };
  if (LOOKING.has(tc?.kind)) return { allow: true };
  return CHANGING.has(tc?.kind) && tellsAll(tc, cwd) ? within(changedPaths(tc), cwd) : { allow: false, what: t().cli.noTargetPath(label(tc)) };
};

/** The same member with full access: whatever it asks for. */
export const allowAsked: PermissionPolicy = () => ({ allow: true });

/** The command in a tool's input, however the CLI names the field. */
export function commandOf(tc: any): string | undefined {
  const find = (v: unknown, depth: number): string | undefined => {
    if (!v || typeof v !== 'object' || depth > 3) return undefined;
    for (const [k, x] of Object.entries(v)) {
      if (/^(?:commands?|cmd|command_?line|script|shell|argv)$/i.test(k) && x && (typeof x === 'string' || Array.isArray(x))) return Array.isArray(x) ? x.map(String).join(' ') : (x as string);
      const inner = find(x, depth + 1);
      if (inner) return inner;
    }
    return undefined;
  };
  return find(tc?.rawInput, 0);
}

/** Every text in a tool's input, with the name of its field; a list goes by the name of the field it is in. */
function eachText(input: unknown, visit: (value: string, key: string) => void): void {
  const walk = (v: unknown, key: string, depth: number): void => {
    if (typeof v === 'string') {
      if (v) visit(v.replace(/^file:\/\/\/(?=[A-Za-z]:)/, '').replace(/^file:\/\//, ''), key);
    } else if (v && typeof v === 'object' && depth < 4) for (const [k, x] of Object.entries(v)) walk(x, Array.isArray(v) ? key : k, depth + 1);
  };
  walk(input, '', 0);
}

/** The paths a permission request names: its locations, and path-like fields of the tool's input. */
export function targetPaths(tc: any): string[] {
  const found: string[] = [];
  for (const l of tc?.locations ?? []) if (typeof l?.path === 'string' && l.path) found.push(l.path);
  eachText(tc?.rawInput, (v, key) => {
    if (/path|file|target|dest|uri/i.test(key)) found.push(v);
  });
  return [...new Set(found)];
}

/** What a path is to the tool that names it. `folder`: only where the work goes on, which doesn't tell what is changed. */
interface Place {
  path: string;
  as: 'file' | 'from' | 'to' | 'folder';
}

const PATH_WORD = '(?:path|file|file_?path|file_?name|uri|dir|directory|folder)';
const PLACES: [Place['as'], RegExp][] = [
  ['to', new RegExp(`^(?:(?:to|dest|destination|target)(?:_${PATH_WORD})?|new_${PATH_WORD})$`)],
  ['from', new RegExp(`^(?:(?:from|src|source)(?:_${PATH_WORD})?|old_${PATH_WORD})$`)],
  ['folder', /(?:^|_)(?:dir|directory|folder|root|cwd|workspace|base)(?:_|$)/],
  ['file', /(?:^|_)(?:paths?|files?|file_?paths?|file_?names?|uris?)$/],
];

/** The paths of a tool that changes files, by the names CLIs give those fields. */
function places(tc: any): Place[] {
  const found: Place[] = [];
  for (const l of [...(tc?.locations ?? []), ...(Array.isArray(tc?.content) ? tc.content : [])]) if (typeof l?.path === 'string' && l.path) found.push({ path: l.path, as: 'file' });
  eachText(tc?.rawInput, (path, key) => {
    const name = key.replace(/([a-z])(?=[A-Z])/g, '$1_').toLowerCase();
    const as = PLACES.find(([, field]) => field.test(name))?.[0];
    if (as) found.push({ path, as });
  });
  return found;
}

/** All the paths a tool that changes files has to do with. */
export function changedPaths(tc: any): string[] {
  return [...new Set([...targetPaths(tc), ...places(tc).map((p) => p.path)])];
}

/** Does the request say everything it would change? A move has two ends, and a folder alone doesn't tell the file. */
function tellsAll(tc: any, cwd: string): boolean {
  const root = realPath(cwd, cwd);
  const all = places(tc);
  const at = (as: Place['as']) => new Set(all.filter((p) => p.as === as).map((p) => realPath(p.path, cwd)));
  const [files, from, to] = [at('file'), at('from'), at('to')];
  if (tc.kind === 'move') {
    // Named without saying which end they are, they count for the one that is missing.
    for (const p of [...from, ...to]) files.delete(p);
    return to.size ? from.size + files.size > 0 : files.size > (from.size ? 0 : 1);
  }
  return [...files, ...to].some((p) => p !== root && (tc.kind === 'delete' || !isFolder(p)));
}

function isFolder(path: string): boolean {
  return !!statSync(path, { throwIfNoEntry: false })?.isDirectory();
}

/**
 * Absolute, with ".." and links resolved. A file that doesn't exist yet is judged by the real path of its nearest
 * existing parent, so a link inside the workspace can't carry a new file out of it.
 */
export function realPath(p: string, cwd: string): string {
  let cur = resolve(cwd, p);
  const rest: string[] = [];
  while (!existsSync(cur)) {
    const up = dirname(cur);
    if (up === cur) break;
    rest.unshift(basename(cur));
    cur = up;
  }
  try {
    cur = realpathSync.native(cur);
  } catch {
    /* unreadable: keep the lexical path */
  }
  return join(cur, ...rest);
}

export function isInside(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}
