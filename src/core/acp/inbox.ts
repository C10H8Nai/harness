import { inboxText, type InboxText, type RunInbox, type SteerResult } from '../types';

/**
 * What became of a prompt sent mid-turn. The CLI first confirms it (`confirmed`); `adopted` follows where the output
 * that knows of it begins, which can take as long as the model still talks.
 */
export type Steered = 'confirmed' | Exclude<SteerResult, 'late'>;
/** Sends a prompt into the turn in progress. */
export type Steer = (text: string, settled: (how: Steered) => void) => void;

interface Message {
  text: InboxText;
  taken?: (late: boolean) => void;
  claim?: () => boolean;
  resolve: (how: SteerResult) => void;
}

/**
 * Messages sent to a run over ACP while it works (P01S04C05). They wait here while its turn can't take them (the CLI
 * still starts, or a question waits for its answer), where they can be taken back.
 */
export class AcpInbox {
  private readonly queue: Message[] = [];
  private steer?: Steer;
  /** Books those the CLI has confirmed, whose place in the output has not come yet. */
  private readonly confirmed = new Set<() => void>();

  constructor(
    private readonly box: RunInbox,
    private readonly signal: AbortSignal,
  ) {
    box.write = (text, taken, claim) => new Promise((resolve) => {
      if (signal.aborted) return resolve('missed');
      this.queue.push({ text, taken, claim, resolve });
      this.pump();
    });
    box.settle = () => this.confirmed.forEach((book) => book());
  }

  /** The turn takes messages through `steer` from now on, or none without it. */
  readonly use = (steer?: Steer): void => {
    this.steer = steer;
    this.pump();
  };

  /** The run takes nothing more: what is still here was never sent, and is read after it. */
  close(): void {
    delete this.box.write;
    for (const m of this.queue.splice(0)) m.resolve('missed');
  }

  private pump(): void {
    while (this.steer && !this.signal.aborted && this.queue.length) {
      const { text, taken, claim, resolve } = this.queue.shift()!;
      if (claim?.() === false) {
        resolve('missed');
        continue;
      }
      const book = () => {
        this.confirmed.delete(book);
        taken?.(false);
        resolve('adopted');
      };
      this.steer(inboxText(text), (how) => {
        if (how === 'confirmed') this.confirmed.add(book);
        else if (how === 'adopted') {
          // Unless a stop has booked it already.
          if (this.confirmed.has(book)) book();
        } else {
          resolve(how);
          // One the CLI refused is read after the run. So is what was sent after it: read now, it would come first.
          if (how === 'missed') this.close();
        }
      });
    }
  }
}
