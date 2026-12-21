import { useEffect, useSyncExternalStore } from 'react';
import type { MediaLook, MediaProblem, MediaRequest, MediaSource, Volume } from '../core/media';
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
  if (data?.type === 'mediaLook') {
    // Before the look, so the player never shows up at the wrong volume.
    if (data.volume) {
      const { key, own, level } = data.volume;
      const { keys, files } = volumes.get();
      const next = new Map(files);
      // The host may have let it go since, from another window.
      if (own) next.set(key, own);
      else next.delete(key);
      volumes.set({ keys: new Map(keys).set(data.path, key), files: next, level });
    }
    looks.set(new Map(looks.get()).set(data.path, data.look));
  }
  if (data?.type === 'mediaVolumes') {
    const { keys, files } = volumes.get();
    const next = new Map(files);
    if (data.set) next.set(...data.set);
    for (const key of data.dropped) next.delete(key);
    volumes.set({ keys, files: next, level: data.level });
  }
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

/** As the host keeps them: the file each path names, the files the user set, and the level the others start at. */
const volumes = shared<{ keys: ReadonlyMap<string, string>; files: ReadonlyMap<string, Volume>; level: number }>({ keys: new Map(), files: new Map(), level: 1 });

export function useVolume(path: string): Volume {
  const { keys, files, level } = volumes.use();
  const key = keys.get(path);
  return (key && files.get(key)) || { level, muted: false };
}

/** The host answers with where the files never set start now, and which files it no longer keeps. */
export function setVolume(path: string, next: Volume): void {
  const { keys, files, level } = volumes.get();
  const key = keys.get(path);
  if (key) volumes.set({ keys, files: new Map(files).set(key, next), level });
  post({ type: 'mediaVolume', path, volume: next });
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
