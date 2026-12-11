import { existsSync, realpathSync } from 'node:fs';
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
  if (!paths.length) return { allow: false, what: t().cli.noTargetPath(label(tc)) };
  const root = realPath(cwd, cwd);
  const outside = paths.filter((p) => !isInside(realPath(p, cwd), root));
  return outside.length ? { allow: false, what: t().cli.outsideWorkspace(outside.join(', ')) } : { allow: true };
};

/** The paths a permission request names: its locations, and path-like fields of the tool's input. */
export function targetPaths(tc: any): string[] {
  const found: string[] = [];
  for (const l of tc?.locations ?? []) if (typeof l?.path === 'string' && l.path) found.push(l.path);
  const walk = (v: unknown, key: string, depth: number): void => {
    if (typeof v === 'string') {
      if (v && /path|file|target|dest|uri/i.test(key)) found.push(v.replace(/^file:\/\/\/(?=[A-Za-z]:)/, '').replace(/^file:\/\//, ''));
    } else if (v && typeof v === 'object' && depth < 4) for (const [k, x] of Object.entries(v)) walk(x, Array.isArray(v) ? key : k, depth + 1);
  };
  walk(tc?.rawInput, '', 0);
  return [...new Set(found)];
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
