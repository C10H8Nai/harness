import { useEffect, useState } from 'react';

/** How long a press is waited for. A refusal isn't sent, only the state as it is, which may be the one shown already. */
const ANSWER_MS = 5000;

/**
 * For what another window answers (P01S34C05): whether a press still waits for it, and how to start waiting. `now`: what
 * the button goes by, which the answer changes.
 */
export function usePressed(now: string): [boolean, () => void] {
  const [pressed, setPressed] = useState<string>();
  useEffect(() => {
    if (pressed === undefined) return;
    const timer = setTimeout(() => setPressed(undefined), ANSWER_MS);
    return () => clearTimeout(timer);
  }, [pressed]);
  return [pressed === now, () => setPressed(now)];
}
