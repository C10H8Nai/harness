import { t } from '../../i18n';
import { truncate } from '../proc';

/** What the chat shows of a tool call: who runs it, and what it runs. */
export interface ToolLabel {
  name: string;
  detail?: string;
}

const MAX = 140;

/** Lines GPT puts before a script to set the text encoding or how errors behave: they say nothing about the work. */
const SETUP = /^(?:\s*(?:\$OutputEncoding|\[(?:System\.)?Console\]::\w+Encoding|\$env:PYTHON(?:IOENCODING|UTF8)|\$ErrorActionPreference)\s*=[^;\n]*(?:[;\n]|$))+\s*/i;

const POWERSHELL = /^(?:"[^"]*[\\/]|[^\s"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?"?(?=\s|$)/i;

/**
 * A command Codex ran (P01S14C03). It reports PowerShell as a quoted command line that starts with the program's path, so
 * the label would be all path; `commandActions` holds the script as it was written. Other shells are parsed there into
 * pieces that leave out parts of the command, so theirs stays as reported.
 */
export function shellLabel(item: any): ToolLabel {
  const line = String(item?.command ?? '');
  if (!POWERSHELL.test(line)) return { name: 'Shell', detail: truncate(line, MAX) };
  const actions = item.commandActions;
  const script = Array.isArray(actions) && actions.length === 1 && typeof actions[0]?.command === 'string' ? actions[0].command : line;
  return { name: 'PowerShell', detail: truncate(script.replace(SETUP, '') || script, MAX) };
}

/**
 * A call to the fastsh MCP server (P01S14C03), which every CLI names its own way: the command it runs, and for a batch
 * how many there are and the first. The number leads: the chat cuts a long line at its end.
 */
export function fastshLabel(tool: string, input: any): ToolLabel {
  const name = 'fastsh';
  if (!input || typeof input !== 'object') return { name };
  if (tool === 'session') return { name, detail: truncate([input.action, input.cmd ?? input.id].filter(Boolean).join(' '), MAX) };
  const batch: any[] = [input.cmds, input.jobs].find((list) => Array.isArray(list) && list.length) ?? [];
  const first = truncate(String(input.cmd ?? batch[0]?.cmd ?? batch[0] ?? ''), MAX);
  return { name, detail: batch.length > 1 ? t().cli.batch(first, batch.length) : first };
}
