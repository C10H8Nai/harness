import { useEffect, useState } from 'react';
import type { ToWebview } from '../protocol';
import { post } from './vscode';

/** Pictures the host has sent, by the path a message names. An empty string: no picture (missing or too large). */
const cache = new Map<string, string>();
const waiting = new Map<string, Set<(data: string) => void>>();

window.addEventListener('message', (e: MessageEvent<ToWebview>) => {
  // A file that is attached again may have changed since its picture was taken: ask the host anew.
  if (e.data?.type === 'attached') for (const path of e.data.paths) cache.delete(path);
  if (e.data?.type !== 'previews') return;
  for (const { path, data } of e.data.items) {
    cache.set(path, data);
    for (const done of waiting.get(path) ?? []) done(data);
    waiting.delete(path);
  }
});

/** The picture for an image path: asked from the host once and kept for the life of the view. `undefined` while it loads. */
export function usePreview(path: string | undefined): string | undefined {
  const [data, setData] = useState(() => (path ? cache.get(path) : undefined));
  useEffect(() => {
    if (!path) return setData(undefined);
    const known = cache.get(path);
    if (known !== undefined) return setData(known);
    setData(undefined);
    const listeners = waiting.get(path) ?? new Set<(data: string) => void>();
    if (!waiting.has(path)) {
      waiting.set(path, listeners);
      post({ type: 'preview', paths: [path] });
    }
    listeners.add(setData);
    return () => void listeners.delete(setData);
  }, [path]);
  return data;
}
