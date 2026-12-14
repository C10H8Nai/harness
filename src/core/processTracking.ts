import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';

type Tracker = (child: ChildProcess) => void;

// The same server can serve concurrent callers. Track usage in the caller's scope.
const active = new AsyncLocalStorage<Tracker>();

export function withProcessTracking<T>(track: Tracker, fn: () => T): T {
  return active.run(track, fn);
}

export function trackChild(child: ChildProcess): void {
  if (child.pid && child.exitCode === null && child.signalCode === null) active.getStore()?.(child);
}
