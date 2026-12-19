import { useEffect, useSyncExternalStore } from 'react';
import type { MediaLook, MediaProblem, MediaRequest, MediaSource } from '../core/media';
import type { ToWebview } from '../protocol';
import { post } from './vscode';

/** A value every player on the panel shares. */
function shared<T>(value: T) {
  const listeners = new Set<() => void>();
  const listen = (notify: () => void) => {
    listeners.add(notify);
    return () => void listeners.delete(notify);
  };
  return {
    get: () => value,
    set(next: T) {
      value = next;
      for (const notify of [...listeners]) notify();
    },
    use: () => useSyncExternalStore(listen, () => value),
  };
}

const looks = shared<ReadonlyMap<string, MediaLook | MediaProblem>>(new Map());
type Opened = MediaSource | MediaProblem | 'same';
const opening = new Map<number, (source: Opened) => void>();
let requests = 0;

window.addEventListener('message', ({ data }: MessageEvent<ToWebview>) => {
  if (data?.type === 'mediaLook') looks.set(new Map(looks.get()).set(data.path, data.look));
  if (data?.type === 'mediaSource') {
    opening.get(data.id)?.(data.source);
    opening.delete(data.id);
  }
  if (data?.type === 'stopMedia') active?.release();
});

export const lookMedia = (path: string): void => post({ type: 'lookMedia', path });

/** Read again for every player that comes near: the file may have been made anew since an earlier message. */
export function useMediaLook(path: string, near: boolean): MediaLook | MediaProblem | undefined {
  useEffect(() => {
    if (near) lookMedia(path);
  }, [path, near]);
  return looks.use().get(path);
}

/** Takes a request back, also one without an answer yet: then none comes. */
export function closeMedia(id: number): void {
  opening.delete(id);
  post({ type: 'closeMedia', id });
}

export function openMedia(path: string, request: MediaRequest): { id: number; answer: Promise<Opened> } {
  const id = ++requests;
  post({ type: 'openMedia', path, id, request });
  return { id, answer: new Promise((resolve) => opening.set(id, resolve)) };
}

export interface Volume {
  level: number;
  muted: boolean;
}

const VOLUME = 'harness.volume';

function savedVolume(): Volume {
  try {
    const { level, muted } = JSON.parse(localStorage.getItem(VOLUME) ?? '') as Volume;
    if (level >= 0 && level <= 1) return { level, muted: !!muted };
  } catch {
    // Nothing saved.
  }
  return { level: 1, muted: false };
}

const volume = shared(savedVolume());
export const useVolume = volume.use;

export function setVolume(next: Volume): void {
  volume.set(next);
  try {
    localStorage.setItem(VOLUME, JSON.stringify(next));
  } catch {
    // It still holds for this panel.
  }
}

// One player at a time: starting another releases the one before, in this chat or any other.
let active: { release: () => void } | undefined;

export function takeOver(player: { release: () => void }): void {
  if (active !== player) active?.release();
  active = player;
}

export function letGo(player: { release: () => void }): void {
  if (active === player) active = undefined;
}
