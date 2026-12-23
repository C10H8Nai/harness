import * as vscode from 'vscode';
import { CliCatalogue, type CatalogueDeps } from './cliCatalogue';
import { checkStep, type CheckDeps } from './checkStep';
import { descriptorDetector, descriptorFile, type CliCheck, type CliDescriptor, type LoadedDescriptor } from '../core/cliDescriptors';
import { DETECTORS, type Detector } from '../core/cliDetectors';
import { samePath } from '../core/agents/opencode';
import { resolveBinary } from '../core/proc';
import { labelProblem, memberKey, memberProblem } from '../core/roster';
import type { AgentId, Autonomy } from '../core/types';
import { t } from '../i18n';

/** What the wizard writes into `harness.extraAgents`: one member. */
export interface NewMember {
  id: string;
  type: 'opencode' | 'acp';
  label: string;
  /** The descriptor an `acp` member runs by. */
  cli?: string;
  /** Left out when an `acp` member's CLI is the one its descriptor's command finds anyway. */
  path?: string;
  home?: string;
  enabled: boolean;
  /** Whether it takes work nobody named it for; not said for a member saved as disabled. */
  autoPick?: boolean;
  cliAgents?: Partial<Record<Autonomy, string>>;
}

/** Pressed ← on a step. */
export const BACK = Symbol('back');

export interface PickItem<T> {
  label: string;
  description?: string;
  detail?: string;
  value: T;
  group?: string;
}

/**
 * How the wizard asks. The host shows VS Code's quick inputs; tests answer from a script. A step's items may still be
 * loading: the picker shows itself busy until they come, with a placeholder that may say why the list is short.
 */
export interface PickOptions<T> {
  step: number;
  placeholder: string;
  items: PickItem<T>[] | Promise<{ items: PickItem<T>[]; placeholder?: string }>;
  canBack: boolean;
  autoSelect?(items: PickItem<T>[]): T | undefined;
  observe?(update: (items: PickItem<T>[]) => void, signal: AbortSignal): Promise<void>;
}

export interface WizardUi {
  pick<T>(o: PickOptions<T>): Promise<T | typeof BACK | undefined>;
  input(o: { step: number; prompt: string; value: string; validate: (v: string) => string | undefined }): Promise<string | typeof BACK | undefined>;
  file(kind: 'file' | 'folder'): Promise<string | undefined>;
  open(url: string): void;
  error(message: string): void;
}

export interface WizardDeps extends CatalogueDeps, CheckDeps {
  /** The last check, when it still holds for this file at this version. */
  lastCheck(d: CliDescriptor, path: string, version: string): CliCheck | undefined;
  /** The agents of that file with that config folder, or why there are none. Calls no model. */
  agents(path: string, home: string | undefined, signal: AbortSignal): Promise<Agents>;
  /** Is the @word already someone's (the host's names: built-in aliases, the user's own words). */
  taken(word: string, id: AgentId): boolean;
  /** Someone on this computer already takes work nobody is named for: a new member need not. */
  someoneAutoPicked(): boolean;
  /** Writes the member; says whether it is the one in effect (a workspace may set its own list). */
  save(member: NewMember): Promise<{ effective: boolean }>;
}

/** The name or id (the message) is a member's in the user's settings, saved since the wizard checked or not in effect here. */
export class NameTaken extends Error {}

const STEPS = 5;
const ID = /^[a-z0-9][a-z0-9-]{0,19}$/;

type Agents = { agents: { id: string; description?: string }[] } | { error: string };
type Choice = { kind: 'default' } | { kind: 'fixed'; id: string } | { kind: 'split'; map: Partial<Record<Autonomy, string>> };

/**
 * Walks the user from the CLI to a saved member: which CLI, which of its files, which of its agents (or the CLI's own
 * default, or one per permission), the member's name, then save. Nothing is written before the user saves; ← keeps
 * what is still valid, and leaving at any step writes nothing. Returns the member saved, or nothing.
 */
export async function runAddMember(deps: WizardDeps): Promise<{ member: NewMember; effective: boolean } | undefined> {
  // Leaving the wizard, at any step, stops the CLI calls still running for it.
  const stop = new AbortController();
  try {
    return await walk(deps, stop.signal);
  } finally {
    stop.abort();
  }
}

async function walk(deps: WizardDeps, signal: AbortSignal): Promise<{ member: NewMember; effective: boolean } | undefined> {
  const s = t().addMember;
  const { ui } = deps;
  const catalogue = new CliCatalogue(deps);
  let brand: Detector = DETECTORS[0];
  let chooseInstallation = false;
  // Each file and folder asks the CLI once; a reply for another pair never lands on the current one.
  const lists = new Map<string, Agents>();
  let path: string | undefined;
  let version = '';
  let home: string | undefined;
  let choice: Choice = { kind: 'default' };
  let label = '';
  let id = '';
  /** The descriptor of the CLI picked, when it joins by one. */
  let acp: LoadedDescriptor | undefined;
  let suggested = '';

  type Step = 'type' | 'binary' | 'check' | 'agent' | 'perms' | 'name' | 'id' | 'confirm';
  let step: Step = 'type';
  const trail: Step[] = [];
  const go = (next: Step) => {
    trail.push(step);
    step = next;
  };
  const back = () => {
    step = trail.pop() ?? 'type';
  };
  const agentsOf = async (p: string, h: string | undefined, stop = signal) => {
    const key = JSON.stringify([p, h]);
    const cached = lists.get(key);
    if (cached) return cached;
    const result = await deps.agents(p, h, stop);
    if (!stop.aborted) lists.set(key, result);
    return result;
  };
  const nameProblem = (m: { id: string; label: string }): string | undefined => {
    const kind = memberProblem(m, deps.taken);
    return kind && s.problem[kind](kind === 'id' ? m.id : m.label);
  };

  for (;;) {
    // `go` and `back` move the step from closures, which the compiler doesn't follow: read it afresh each turn.
    const now = step as Step;
    if (now === 'type') {
      const r = await catalogue.choose();
      if (r === undefined || r === BACK) return undefined;
      brand = r;
      // A name taken from the CLI picked before doesn't suit another one; the user's own does.
      if (label === suggested) label = '';
      acp = r.id === 'opencode' || r.builtin ? undefined : deps.descriptors.list.find((x) => x.descriptor.id === r.id);
      chooseInstallation = false;
      go('binary');
    } else if (now === 'binary') {
      const r = await catalogue.binary(brand, !chooseInstallation);
      if (r === undefined) return undefined;
      if (r === BACK) { back(); continue; }
      const file = acp && (await descriptorFile(acp.descriptor, r.path));
      if (acp && file) {
        path = file;
        // The program that speaks the protocol may be another one than the one found.
        const probe = file === r.path ? r : await deps.version(descriptorDetector(acp.descriptor), file, signal);
        version = 'version' in probe ? probe.version : '';
        go('check');
        continue;
      }
      if (brand.id !== 'opencode') {
        const note = acp && t().descriptors.noSibling(acp.descriptor.command);
        if (await catalogue.inspect(brand, r.path, r.version, note) === BACK) { chooseInstallation = true; continue; }
        return undefined;
      }
      ({ path, version } = r);
      go('agent');
    } else if (now === 'check') {
      const { descriptor } = acp!;
      const r = await checkStep(deps, descriptor, path!, deps.lastCheck(descriptor, path!, version));
      if (r === undefined) return undefined;
      if (r === BACK) {
        chooseInstallation = true;
        back();
        continue;
      }
      ({ version } = r);
      if (!label) {
        const names = [brand.names[0].replace(/^.*[\\/]/, '').replace(/\.\w+$/, ''), descriptor.id].map((n) => n.charAt(0).toUpperCase() + n.slice(1, 20));
        label = suggested = names.find((n) => ID.test(memberKey(n)) && !nameProblem({ id: memberKey(n), label: n })) ?? names[1];
      }
      go('name');
    } else if (now === 'agent') {
      type A = { kind: 'default' } | { kind: 'fixed'; id: string } | { kind: 'split' } | { kind: 'home' };
      const agentStep = new AbortController();
      const r = await ui.pick<A>({
        step: 3,
        placeholder: s.pickAgent,
        canBack: true,
        items: agentsOf(path!, home, agentStep.signal).then((res) => ({
          items: [
            { label: s.cliDefault, description: s.cliDefaultHint, value: { kind: 'default' as const } },
            ...('agents' in res ? res.agents : []).map((a) => ({ label: a.id, description: a.description, value: { kind: 'fixed' as const, id: a.id } })),
            ...('agents' in res && res.agents.length ? [{ label: s.perPermission, value: { kind: 'split' as const } }] : []),
            { label: s.otherHome, description: home && s.homeNow(home), value: { kind: 'home' as const } },
          ],
          placeholder: 'error' in res ? s.noAgents(res.error) : res.agents.length ? undefined : s.noAgents(s.emptyList),
        })),
      }).finally(() => agentStep.abort());
      if (r === undefined) return undefined;
      if (r === BACK) back();
      else if (r.kind === 'home') {
        const dir = await ui.file('folder');
        if (dir) home = dir;
      } else if (r.kind === 'split') go('perms');
      else {
        choice = r.kind === 'fixed' ? { kind: 'fixed', id: r.id } : { kind: 'default' };
        if (!label) label = r.kind === 'fixed' ? r.id.charAt(0).toUpperCase() + r.id.slice(1) : 'OpenCode';
        go('name');
      }
    } else if (now === 'perms') {
      const res = await agentsOf(path!, home);
      const names = 'agents' in res ? res.agents : [];
      const map: Partial<Record<Autonomy, string>> = choice.kind === 'split' ? { ...choice.map } : {};
      const order: Autonomy[] = ['readonly', 'auto', 'full'];
      let i = 0;
      while (i >= 0 && i < order.length) {
        const which = order[i];
        const r = await ui.pick<string | null>({
          step: 3,
          placeholder: s.forPermission(t().composer.autonomy[which].label),
          canBack: true,
          items: [{ label: s.cliDefault, description: s.cliDefaultHint, value: null }, ...names.map((a) => ({ label: a.id, description: a.description, value: a.id }))],
        });
        if (r === undefined) return undefined;
        if (r === BACK) i--;
        else {
          if (r === null) delete map[which];
          else map[which] = r;
          i++;
        }
      }
      if (i < 0) back();
      else {
        choice = { kind: 'split', map };
        label ||= 'OpenCode';
        go('name');
      }
    } else if (now === 'name') {
      const r = await ui.input({
        step: 4,
        prompt: s.namePrompt,
        value: label,
        validate: (v) => {
          const name = v.trim();
          if (!name) return s.nameEmpty;
          const key = memberKey(name);
          if (ID.test(key)) return nameProblem({ id: key, label: name });
          // A name that can't be an id gets one of its own on the next step, checked there; here only the name is.
          return labelProblem(name, '', deps.taken) ? s.problem.label(name) : undefined;
        },
      });
      if (r === undefined) return undefined;
      if (r === BACK) back();
      else {
        label = r.trim();
        const key = memberKey(label);
        if (ID.test(key)) {
          id = key;
          go('confirm');
        } else go('id');
      }
    } else if (now === 'id') {
      const r = await ui.input({
        step: 4,
        prompt: s.idPrompt(label),
        value: id || (acp ? acp.descriptor.id.slice(0, 20) : 'opencode'),
        validate: (v) => nameProblem({ id: memberKey(v), label }),
      });
      if (r === undefined) return undefined;
      if (r === BACK) back();
      else {
        id = memberKey(r);
        go('confirm');
      }
    } else {
      const cliAgents = choice.kind === 'fixed' ? { readonly: choice.id, auto: choice.id, full: choice.id } : choice.kind === 'split' ? choice.map : {};
      const agentText = choice.kind === 'fixed' ? choice.id : choice.kind === 'split' && Object.keys(choice.map).length ? s.split : s.cliDefault;
      type C = 'on' | 'named' | 'off' | 'back' | 'cancel';
      const saves: PickItem<C>[] = [
        { label: s.saveOn, description: s.saveOnHint, value: 'on' },
        { label: s.saveNamed, value: 'named' },
      ];
      // The first choice is the one Enter takes: with nobody else to answer, a member that waits to be named would leave
      // the user's first message without an answer.
      if (deps.someoneAutoPicked()) saves.reverse();
      const r = await ui.pick<C>({
        step: 5,
        placeholder: s.summary(label, id, `${acp ? acp.descriptor.label : 'OpenCode'} ${version}`, agentText),
        canBack: true,
        items: [
          ...saves,
          { label: s.saveOff, value: 'off' },
          { label: s.back, value: 'back' },
          { label: s.cancel, value: 'cancel' },
        ],
      });
      if (r === undefined || r === 'cancel') return undefined;
      if (r === BACK || r === 'back') {
        back();
        continue;
      }
      const found = acp && (await resolveBinary(acp.descriptor.command));
      const member: NewMember = {
        id,
        ...(acp ? { type: 'acp', cli: acp.descriptor.id } : { type: 'opencode' }),
        label,
        // By its command where that finds it: a descriptor changed later then starts what it says.
        ...(!(found && samePath(found, path!)) && { path }),
        ...(!acp && home && { home }),
        enabled: r !== 'off',
        ...(r !== 'off' && { autoPick: r === 'on' }),
        ...(!acp && Object.keys(cliAgents).length && { cliAgents }),
      };
      try {
        const kind = memberProblem({ id, label }, deps.taken);
        if (kind) throw new NameTaken(kind === 'label' ? label : id);
        const { effective } = await deps.save(member);
        return { member, effective };
      } catch (e) {
        if (e instanceof NameTaken) {
          ui.error(s.takenNow(e.message));
          step = 'name';
        } else ui.error(s.writeFailed(e instanceof Error ? e.message : String(e)));
      }
    }
  }
}

/**
 * Adds the member to the user's own settings, after the others as they are now (read again, not as they were when
 * the wizard opened), keeping every field Harness doesn't know. The wizard checked the names in effect, which a
 * workspace list may replace, and members may have been saved since: a member there whose id or name is the new one's
 * id or name stops it (both are @names), as the roster would skip the new one. A workspace that sets its own list
 * wins over the user's: the member is saved but not in effect there.
 */
export async function saveMember(member: NewMember): Promise<{ effective: boolean }> {
  const config = vscode.workspace.getConfiguration('harness');
  const info = config.inspect<unknown>('extraAgents');
  const current = Array.isArray(info?.globalValue) ? (info.globalValue as unknown[]) : [];
  const words = new Set(
    current.flatMap((e) => {
      if (!e || typeof e !== 'object') return [];
      const o = e as { id?: unknown; label?: unknown };
      return [memberKey(String(o.id ?? '')), typeof o.label === 'string' ? o.label.trim().toLowerCase() : ''].filter(Boolean);
    }),
  );
  const clash = [member.label, member.id].find((w) => words.has(w.toLowerCase()));
  if (clash) throw new NameTaken(clash);
  await config.update('extraAgents', [...current, member], vscode.ConfigurationTarget.Global);
  return { effective: info?.workspaceValue === undefined && info?.workspaceFolderValue === undefined };
}

/**
 * Changes member `id`'s entry, at `at` of the list in effect (the one the roster took in: an earlier entry with the same
 * id may have been skipped). Written where that list comes from (a workspace that sets its own, else the user's
 * settings), onto what is there now: the entry's other fields and the other members stay as they are.
 */
async function editMember(id: AgentId, at: number, change: (entry: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  const config = vscode.workspace.getConfiguration('harness');
  const info = config.inspect<unknown>('extraAgents');
  const [list, target] =
    info?.workspaceValue !== undefined ? [info.workspaceValue, vscode.ConfigurationTarget.Workspace] : [info?.globalValue, vscode.ConfigurationTarget.Global];
  const entry = Array.isArray(list) ? (list[at] as Record<string, unknown> | undefined) : undefined;
  // The list changed since the roster read it: writing by position could hit another member.
  if (!Array.isArray(list) || !entry || typeof entry !== 'object' || memberKey(String(entry.id ?? '')) !== id) throw new Error(t().agents.cliAgentsMoved);
  const next = change(entry);
  await config.update('extraAgents', list.map((e, i) => (i === at ? next : e)), target);
}

/**
 * Sets the CLI agent one permission of the member runs as. No agent drops the permission's key, so the CLI's default
 * applies; none left drops the field.
 */
export function saveCliAgent(id: AgentId, at: number, permission: Autonomy, agent: string | undefined): Promise<void> {
  return editMember(id, at, ({ cliAgents: old, ...rest }) => {
    const mapping: Record<string, unknown> = old && typeof old === 'object' ? { ...old } : {};
    if (agent?.trim()) mapping[permission] = agent.trim();
    else delete mapping[permission];
    return Object.keys(mapping).length ? { ...rest, cliAgents: mapping } : rest;
  });
}

/** Whether the member takes work nobody named it for: said outright from now on, off as well as on. */
export function saveAutoPick(id: AgentId, at: number, on: boolean): Promise<void> {
  return editMember(id, at, (entry) => ({ ...entry, autoPick: on }));
}

/** The files the OpenCode members in the user's settings run: a second member can take the same one from the list. */
export function savedPaths(): string[] {
  const list = vscode.workspace.getConfiguration('harness').inspect<unknown>('extraAgents')?.globalValue;
  return (Array.isArray(list) ? list : []).flatMap((e) => {
    const o = (e && typeof e === 'object' ? e : {}) as { type?: unknown; path?: unknown };
    return o.type === 'opencode' && typeof o.path === 'string' && o.path.trim() ? [o.path.trim()] : [];
  });
}

/** The wizard's questions as VS Code quick inputs, with ← on every step after the first. */
export function quickInputUi(): WizardUi {
  const s = t().addMember;
  return {
    pick<T>(o: PickOptions<T>) {
      return new Promise<T | typeof BACK | undefined>((done) => {
        const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { value: T }>();
        qp.title = s.title;
        qp.step = o.step;
        qp.totalSteps = o.observe ? undefined : STEPS;
        qp.placeholder = o.placeholder;
        qp.ignoreFocusOut = true;
        qp.matchOnDescription = true;
        qp.keepScrollPosition = !!o.observe;
        qp.buttons = o.canBack ? [vscode.QuickInputButtons.Back] : [];
        const observation = new AbortController();
        let settled = false;
        const finish = (v: T | typeof BACK | undefined) => {
          if (settled) return;
          settled = true;
          observation.abort();
          qp.dispose();
          done(v);
        };
        const show = (items: PickItem<T>[], placeholder?: string) => {
          const automatic = o.autoSelect?.(items);
          if (automatic !== undefined) { finish(automatic); return; }
          const active = qp.activeItems[0]?.value;
          qp.items = items.flatMap(item => item.group
            ? [{ label: item.group, kind: vscode.QuickPickItemKind.Separator, value: item.value }, item]
            : [item]);
          if (active !== undefined && o.observe && !qp.value) {
            const keep = qp.items.find(i => i.kind !== vscode.QuickPickItemKind.Separator && i.value === active);
            if (keep) qp.activeItems = [keep];
          }
          if (placeholder) qp.placeholder = placeholder;
          qp.busy = false;
        };
        if (Array.isArray(o.items)) show(o.items);
        else {
          qp.busy = true;
          o.items.then(
            (r) => !settled && show(r.items, r.placeholder),
            (e) => !settled && show([], String(e instanceof Error ? e.message : e)),
          );
        }
        qp.onDidTriggerButton((b) => b === vscode.QuickInputButtons.Back && finish(BACK));
        qp.onDidAccept(() => {
          const item = qp.selectedItems[0] ?? qp.activeItems[0];
          if (item && !qp.busy) finish(item.value);
        });
        qp.onDidHide(() => finish(undefined));
        qp.show();
        if (!settled) void o.observe?.(items => { if (!settled) show(items); }, observation.signal)
          .catch(e => { if (!settled) qp.placeholder = String(e); });
      });
    },
    input(o) {
      return new Promise((done) => {
        const box = vscode.window.createInputBox();
        box.title = s.title;
        box.step = o.step;
        box.totalSteps = STEPS;
        box.prompt = o.prompt;
        box.value = o.value;
        box.ignoreFocusOut = true;
        box.buttons = [vscode.QuickInputButtons.Back];
        box.validationMessage = o.value ? o.validate(o.value) : undefined;
        let settled = false;
        const finish = (v: string | typeof BACK | undefined) => {
          if (settled) return;
          settled = true;
          box.dispose();
          done(v);
        };
        box.onDidChangeValue((v) => (box.validationMessage = o.validate(v)));
        box.onDidTriggerButton((b) => b === vscode.QuickInputButtons.Back && finish(BACK));
        box.onDidAccept(() => {
          const problem = o.validate(box.value);
          if (problem) box.validationMessage = problem;
          else finish(box.value);
        });
        box.onDidHide(() => finish(undefined));
        box.show();
      });
    },
    async file(kind) {
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: kind === 'file',
        canSelectFolders: kind === 'folder',
        canSelectMany: false,
        openLabel: kind === 'file' ? s.useFile : s.useFolder,
      });
      return picked?.[0]?.fsPath;
    },
    open(url) {
      void vscode.env.openExternal(vscode.Uri.parse(url));
    },
    error(message) {
      void vscode.window.showErrorMessage(message);
    },
  };
}
