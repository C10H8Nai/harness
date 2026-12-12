import { basename } from 'node:path';
import { DETECTORS, type AgentList, type CliFile, type Detector, type Installation, type Probe } from '../core/cliDetectors';
import { samePath } from '../core/agents/opencode';
import { t } from '../i18n';
import { BACK, type PickItem, type WizardUi } from './addMember';

export type BridgeAction = 'open' | 'draft' | 'copy';
export interface CatalogueDeps {
  ui: WizardUi;
  identifyOpenCode(file: string, version: string, signal: AbortSignal): Promise<Probe>;
  files(d: Detector): Promise<CliFile[]>;
  version(d: Detector, file: string, signal: AbortSignal): Promise<Probe>;
  list(d: Detector, file: string, signal: AbortSignal): Promise<AgentList>;
  bridge(action: BridgeAction, id: string): Promise<void>;
}

export class CliCatalogue {
  private readonly choices = new Map<string, CliFile[]>();
  private readonly verified = new Map<string, Probe>();
  private readonly results = new Map<string, Installation[]>();

  constructor(private deps: CatalogueDeps) {}

  private async scan(d: Detector, signal: AbortSignal): Promise<Installation[]> {
    if (signal.aborted) return [];
    const cached = this.results.get(d.id);
    if (cached) return cached;
    const all = [...(this.choices.get(d.id) ?? []), ...(await this.deps.files(d))];
    if (signal.aborted) return [];
    const distinct = all.filter((c, i) => all.findIndex((x) => samePath(x.path, c.path)) === i);
    const versions = await Promise.all(distinct.map(async (f) => ({ ...f, ...(await this.deps.version(d, f.path, signal)) })));
    if (!signal.aborted) this.results.set(d.id, versions);
    return versions;
  }

  private rows(): PickItem<Detector>[] {
    const s = t().detectors;
    const groups: PickItem<Detector>[][] = [[], [], []];
    // Leave the selectable rows in place while independent probes finish. Regroup once the inventory is complete.
    const complete = this.results.size === DETECTORS.length;
    for (const d of DETECTORS) {
      const files = this.results.get(d.id);
      const installed = files?.filter((f) => 'version' in f) ?? [];
      const sourceText = (f: Installation) => s.source[f.source];
      const details = installed.map((f) => ('version' in f ? f.version : '') + ' · ' + sourceText(f));
      if (files) for (const f of files) if ('error' in f && !details.includes(f.error)) details.push(f.error);
      const group = !complete ? 1 : installed.length ? 0 : 2;
      groups[group].push({ label: d.label, description: d.builtin ? s.builtin : s.tier[d.tier], detail: details.join(' | '), value: d });
    }
    [s.found, s.checking, s.notFound].forEach((name, i) => {
      if (groups[i].length) groups[i][0].group = name;
    });
    return groups.flat();
  }

  choose() {
    return this.deps.ui.pick<Detector>({
      step: 1,
      placeholder: t().addMember.pickCli,
      canBack: false,
      items: this.rows(),
      observe: async (update, signal) => {
        await Promise.all(
          DETECTORS.map(async (d) => {
            try {
              await this.scan(d, signal);
            } catch (e) {
              if (!signal.aborted) this.results.set(d.id, [{ path: d.names[0], source: 'known', error: String(e) }]);
            }
            if (!signal.aborted) update(this.rows());
          }),
        );
      },
    });
  }

  async binary(d: Detector, auto: boolean): Promise<{ path: string; version: string } | typeof BACK | undefined> {
    const { ui } = this.deps;
    const s = t().detectors;
    const oc = d.id === 'opencode';
    type Action = { path: string; version: string } | 'browse' | 'install' | BridgeAction;
    for (;;) {
      const ac = new AbortController();
      const listed = this.scan(d, ac.signal).then(async (files) => {
        // The catalogue only asks for versions. Identify OpenCode when entering its installation picker.
        if (oc) {
          files = await Promise.all(files.map(async file => {
            if (!('version' in file)) return file;
            const check = this.verified.get(file.path) ?? await this.deps.identifyOpenCode(file.path, file.version, ac.signal);
            if (!ac.signal.aborted) this.verified.set(file.path, check);
            return { path: file.path, source: file.source, ...check };
          }));
        }
        const items: PickItem<Action>[] = [];
        const problems: string[] = [];
        for (const f of files) {
          if ('version' in f)
            items.push({
              label: d.label + ' ' + f.version,
              description: s.source[f.source],
              detail: f.path,
              value: { path: f.path, version: f.version },
            });
          else {
            const reason = f.launcher ? f.error : t().addMember.notUsable(f.path, f.error);
            if (!problems.includes(reason)) problems.push(reason);
          }
        }
        const missing = !items.length;
        items.push({ label: t().addMember.browse, detail: problems[0], value: 'browse' }, { label: oc ? t().addMember.install : s.install(d.label), value: 'install' });
        if (missing && !oc && !d.builtin) items.push(...this.actions());
        return { items, placeholder: problems.join(' | ') || (missing ? s.notFound : undefined) };
      });
      const action = await ui
        .pick<Action>({
          step: 2,
          placeholder: oc ? t().addMember.pickBinary : s.which(d.label),
          items: listed,
          canBack: true,
          autoSelect:
            !oc && auto
              ? (rows) => {
                  const versions = rows.filter((row) => typeof row.value === 'object');
                  return versions.length === 1 ? versions[0].value : undefined;
                }
              : undefined,
        })
        .finally(() => ac.abort());
      if (action === undefined || action === BACK || typeof action === 'object') return action;
      if (action === 'install') {
        ui.open(d.install);
        continue;
      }
      if (action !== 'browse') {
        await this.deps.bridge(action, d.id);
        return undefined;
      }
      const file = await ui.file('file');
      if (!file) continue;
      const name = basename(file).replace(/\.(?:exe|cmd|bat|com)$/i, '');
      if (!oc && !d.names.includes(process.platform === 'win32' ? name.toLowerCase() : name)) {
        ui.error(s.expected(d.names.join(', ')));
        continue;
      }
      const chosen = this.choices.get(d.id) ?? [];
      if (!chosen.some((f) => samePath(f.path, file))) chosen.unshift({ path: file, source: 'chosen' });
      this.choices.set(d.id, chosen);
      this.results.delete(d.id);
    }
  }

  private actions(): PickItem<BridgeAction>[] {
    const s = t().detectors;
    return [
      { label: s.open, value: 'open' },
      { label: s.draft, value: 'draft' },
      { label: s.copy, value: 'copy' },
    ];
  }

  async inspect(d: Detector, file: string, version: string): Promise<typeof BACK | undefined> {
    const s = t().detectors;
    const ac = new AbortController();
    const listed = (d.tier === 3 ? Promise.resolve<AgentList>({ entries: [] }) : this.deps.list(d, file, ac.signal)).then(({ entries, error }) => {
      const items: PickItem<BridgeAction | 'info'>[] = [];
      if (d.tier !== 3) {
        items.push({ label: t().addMember.cliDefault, value: 'info' });
        for (const e of entries) items.push({ label: e.name, description: s.kind[e.kind], detail: e.description, value: 'info' });
      }
      if (!d.builtin) items.push(...this.actions());
      const status = error ? t().addMember.noAgents(error) : !entries.length && d.tier === 2 ? s.defaultOnly : d.builtin ? s.builtin : s.tier[d.tier];
      if (error || (!entries.length && d.tier === 2)) items[0].detail = status;
      return { items, placeholder: [d.label, version, file, status].join(' · ') };
    });
    try {
      for (;;) {
        const r = await this.deps.ui.pick({ step: 3, canBack: true, placeholder: d.label, items: listed });
        if (r === BACK || r === undefined) return r;
        if (r === 'info') continue;
        await this.deps.bridge(r, d.id);
        return undefined;
      }
    } finally {
      ac.abort();
    }
  }
}
