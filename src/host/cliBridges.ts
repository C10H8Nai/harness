import * as vscode from 'vscode';
import { t } from '../i18n';

/** A CLI with its own bridge page in `docs/cli-bridges/<id>.md`. The id is the stable type id the detectors use too. */
export interface BridgeBrand {
  id: string;
  label: string;
}

/** The CLIs that can't join as members yet but have a bridge page (P01S11 §5, tiers 2 and 3). */
export const BRIDGE_BRANDS: readonly BridgeBrand[] = [
  { id: 'gemini-cli', label: 'Gemini CLI' },
  { id: 'qwen-code', label: 'Qwen Code' },
  { id: 'kimi-code', label: 'Kimi Code CLI' },
  { id: 'mistral-vibe', label: 'Mistral Vibe' },
  { id: 'copilot-cli', label: 'GitHub Copilot CLI' },
  { id: 'factory-droid', label: 'Factory Droid' },
  { id: 'goose', label: 'Goose' },
  { id: 'kiro-cli', label: 'Kiro CLI' },
  { id: 'grok-build', label: 'Grok Build' },
  { id: 'deepseek-dsh', label: 'DeepSeek Harness (dsh)' },
  { id: 'cline', label: 'Cline CLI' },
  { id: 'codebuddy', label: 'CodeBuddy Code' },
  { id: 'pi', label: 'Pi' },
  { id: 'crush', label: 'Crush' },
  { id: 'aider', label: 'Aider' },
];

/** The guides ship inside the extension, so a colleague with only the VSIX can open them. */
export function guideUri(extension: vscode.Uri, brand?: string): vscode.Uri {
  const known = brand && BRIDGE_BRANDS.some((b) => b.id === brand);
  return vscode.Uri.joinPath(extension, 'docs', 'cli-bridges', known ? `${brand}.md` : 'README.md');
}

/** Where a user puts CLI descriptors: per user, never per workspace. */
export function descriptorDir(storage: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(storage, 'cli-descriptors');
}

/** Part 2 of the shared guide, from its heading to the end. */
export function onboardingPart(readme: string): string {
  const at = readme.search(/^## Part 2\b/m);
  return (at < 0 ? readme : readme.slice(at)).trim();
}

/**
 * The onboarding instructions as one plain text, for an agent outside the extension that can't read its files: the
 * descriptor folder on this machine, part 2 of the shared guide and, for a known CLI, its own page.
 */
export function onboardingText(readme: string, dir: string, brand?: { label: string; page: string }): string {
  const s = t().bridges;
  const head = [`# ${s.copyTitle(brand?.label)}`, '', s.copyFolder(dir), '', s.copyNote];
  const parts = [head.join('\n'), onboardingPart(readme)];
  if (brand) parts.push(brand.page.trim());
  return parts.join('\n\n---\n\n') + '\n';
}

/** The draft that asks a member to call a CLI: the user writes the task after it and sends it. */
export function bridgeDraft(guide: string, cli: string): string {
  return t().bridges.draft(guide, cli);
}
