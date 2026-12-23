import { CHECK_STAGES, type CheckStage } from '../core/acp/check';
import { explain } from '../core/agents/acpAgent';
import { checkCalls, mayJoin, type CheckStep, type CliCheck, type CliDescriptor } from '../core/cliDescriptors';
import { t } from '../i18n';
import { BACK, type PickItem, type WizardUi } from './addMember';
import { bridgeActions, type BridgeAction } from './cliCatalogue';

export type CheckResult = { check: CliCheck } | { error: string };

export interface CheckDeps {
  ui: WizardUi;
  bridge(action: BridgeAction, id: string): Promise<void>;
  /** Runs the check in a scratch folder; undefined when it was called off. */
  check(d: CliDescriptor, path: string, signal: AbortSignal, onStage: (stage: CheckStage, state: 'running' | CheckStep) => void): Promise<CheckResult | undefined>;
  saveCheck(d: CliDescriptor, path: string, check: CliCheck): Promise<void>;
}

const ICONS = { passed: 'pass', failed: 'error', unverified: 'question', skipped: 'circle-slash', running: 'loading~spin', waiting: 'circle-outline' };

export function stageName(stage: CheckStage): string {
  return stage === 'readonly' || stage === 'auto' || stage === 'full' ? t().composer.autonomy[stage].label : t().descriptors.stage[stage];
}

function row(stage: CheckStage, state: 'running' | CheckStep | undefined): PickItem<'info'> {
  const icon = ICONS[state === undefined ? 'waiting' : state === 'running' ? 'running' : state.verdict];
  const step = typeof state === 'object' ? state : undefined;
  const s = t().descriptors;
  return {
    label: `$(${icon}) ${stageName(stage)}`,
    description: step && s.verdict[step.verdict],
    // A CLI that starts anew every turn still works: what that means is worth more than why.
    detail: step && step.verdict !== 'passed' ? [explain(step), stage === 'resume' && s.anew].filter(Boolean).join(' · ') : undefined,
    value: 'info',
  };
}

/**
 * The wizard's step for a CLI that joins by a descriptor (P01S32C02 D7): says what the check does and costs, runs it,
 * shows what it found and goes on only with a CLI that may join. `last`: a result that still holds for it.
 */
export async function checkStep(deps: CheckDeps, d: CliDescriptor, path: string, last: CliCheck | undefined): Promise<CliCheck | typeof BACK | undefined> {
  const s = t().descriptors;
  let result: CheckResult | undefined = last && { check: last };
  type Choice = 'start' | 'next' | 'info' | BridgeAction;
  for (;;) {
    const check: CliCheck | undefined = result && 'check' in result ? result.check : undefined;
    const joins = !!check && mayJoin(check);
    const items: PickItem<Choice>[] = [];
    if (joins) items.push({ label: s.next, description: s.checkedOn(new Date(check.at).toLocaleString(t().dateLocale)), value: 'next' });
    items.push({ label: result ? s.again : s.start, description: s.cost(d.label, checkCalls(d)), ...(!result && { detail: s.how }), value: 'start' });
    if (check) {
      const found: Partial<Record<CheckStage, CheckStep>> = { ...check.access, resume: check.resume, stop: check.stop };
      for (const stage of CHECK_STAGES) if (found[stage]) items.push(row(stage, found[stage]));
    } else if (!d.restricted) items.push({ label: `$(info) ${s.fullOnly}`, value: 'info' });
    if (!joins) items.push(...bridgeActions());
    const placeholder: string = !result ? s.before(d.label) : 'error' in result ? `${d.label}: ${result.error}` : joins ? s.passed(d.label) : s.refused(d.label);
    const r: Choice | typeof BACK | undefined = await deps.ui.pick<Choice>({ step: 3, placeholder, canBack: true, items });
    if (r === undefined || r === BACK) return r;
    if (r === 'next') return check;
    if (r === 'info') continue;
    if (r !== 'start') return void (await deps.bridge(r, d.id));
    const ran = await running(deps, d, path);
    if (ran === undefined) return undefined;
    if (ran === BACK) continue;
    if ('check' in ran) await deps.saveCheck(d, path, ran.check);
    result = ran;
  }
}

/** The check while it runs, a row for each thing it looks at. Leaving the page calls it off. */
async function running(deps: CheckDeps, d: CliDescriptor, path: string): Promise<CheckResult | typeof BACK | undefined> {
  const stop = new AbortController();
  const states = new Map<CheckStage, 'running' | CheckStep>();
  let show = () => {};
  let over: { result?: CheckResult } | undefined;
  void deps
    .check(d, path, stop.signal, (stage, state) => {
      states.set(stage, state);
      show();
    })
    .catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))
    .then((result) => {
      over = { result };
      show();
    });
  try {
    for (;;) {
      const rows = () => CHECK_STAGES.map((stage): PickItem<'info' | 'over'> => row(stage, states.get(stage)));
      const r = await deps.ui.pick<'info' | 'over'>({
        step: 3,
        placeholder: t().descriptors.running(d.label),
        canBack: true,
        items: rows(),
        autoSelect: () => (over ? 'over' : undefined),
        observe: (update, signal) =>
          new Promise((done) => {
            show = () => update(rows());
            signal.addEventListener('abort', () => done(), { once: true });
            // It may have moved on while the page was being opened.
            show();
          }),
      });
      if (r === undefined || r === BACK) return r;
      if (r === 'over') return over!.result;
    }
  } finally {
    stop.abort();
  }
}
