import type { AgentEvent, TaskTimer } from '../types';
import { evenGap } from './claudeTimers';

/** How long before its time a timer may be over and still have gone off, where that time is counted from when we heard of it. */
const EARLY_MS = 2000;

/**
 * The timers a member waits for without ending its turn (P01S31 D8): Codex's `clock.sleep` and agy's `schedule`. The CLI
 * keeps the turn open and wakes the member itself, so nothing here keeps, wakes or stops anything: it only says what the
 * member waits for.
 */
export class TurnTimers {
  private readonly running = new Map<string, TaskTimer>();

  /** `turn`: what the member does meanwhile. It stays 'waits' where the CLI doesn't show it working while one runs. */
  constructor(
    private readonly emit: (e: AgentEvent) => void,
    private turn: NonNullable<TaskTimer['turn']> = 'waits',
  ) {}

  has(id: string): boolean {
    return this.running.has(id);
  }

  set(id: string, timer: TaskTimer, description?: string): void {
    this.running.set(id, { ...timer, turn: this.turn });
    this.emit({ kind: 'background', id, status: 'running', toolId: id, timer: { ...timer, turn: this.turn }, ...(description && { description }) });
  }

  /** Whether a timer over now may have gone off: one cut short is over before its time. Of a job, the time says nothing. */
  due(id: string): boolean {
    const timer = this.running.get(id);
    return timer?.kind === 'cron' || Date.now() >= (timer?.dueAt ?? 0) - EARLY_MS;
  }

  end(id: string, status: 'completed' | 'stopped' | 'failed'): void {
    if (this.running.delete(id)) this.emit({ kind: 'background', id, status });
  }

  waits(): void {
    this.now('waits');
  }

  /**
   * The member does something. `alone`: nothing told it to that we heard of. True when a job must have, as it was waiting.
   */
  works(alone = false, now = Date.now()): boolean {
    const jobs = alone && this.turn === 'waits' ? [...this.running].filter(([, x]) => x.kind === 'cron') : [];
    for (const [id, x] of jobs) {
      // Its first time can't be told (agy moves each job by an amount of its own); the next ones come as regularly as
      // the schedule. Of several jobs, nothing says which one it was.
      const gap = jobs.length === 1 && x.cron ? evenGap(x.cron) : undefined;
      this.running.set(id, { ...x, dueAt: gap && now + gap });
    }
    this.now('works');
    return jobs.length > 0;
  }

  private now(turn: NonNullable<TaskTimer['turn']>): void {
    if (turn === this.turn) return;
    this.turn = turn;
    for (const [id, x] of this.running) {
      const timer = { ...x, turn };
      this.running.set(id, timer);
      this.emit({ kind: 'background', id, timer });
    }
  }
}
