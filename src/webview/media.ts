import { useEffect, useSyncExternalStore } from 'react';
import type { MediaLook, MediaProblem, MediaRequest, MediaSource, Volume } from '../core/media';
import type { ToWebview } from '../protocol';
import { currentChat } from './previews';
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

/** By chat, as for pictures. `file`: the one the player is for. */
const looks = shared<ReadonlyMap<string, { look: MediaLook | MediaProblem; file: string }>>(new Map());
type Opened = MediaSource | MediaProblem | 'same';
const opening = new Map<number, (source: Opened) => void>();
let requests = 0;

window.addEventListener('message', ({ data }: MessageEvent<ToWebview>) => {
  if (data?.type === 'mediaLook') {
    // Before the look, so the player never shows up at the wrong volume.
    if (data.volume) {
      const { key, own, level } = data.volume;
      const { keys, files } = volumes.get();
      // A file never set takes the default when it shows up: a new default is for the players after it.
      const next = own ? new Map(files).set(key, own) : files.has(key) ? files : new Map(files).set(key, { level, muted: false });
      volumes.set({ keys: new Map(keys).set(data.file ?? data.path, key), files: next });
    }
    const key = `${data.chat}\n${data.path}`;
    // What plays goes on while the project is searched for it again.
    if (data.pending && looks.get().has(key)) return;
    looks.set(new Map(looks.get()).set(key, { look: data.look, file: data.file ?? data.path }));
  }
  // The same file set in another chat.
  if (data?.type === 'mediaVolumes') {
    const { keys, files } = volumes.get();
    if (files.has(data.key)) volumes.set({ keys, files: new Map(files).set(data.key, data.volume) });
  }
  if (data?.type === 'mediaSource') {
    opening.get(data.id)?.(data.source);
    opening.delete(data.id);
  }
  if (data?.type === 'stopMedia') active?.release();
});

export const lookMedia = (path: string): void => post({ type: 'lookMedia', chat: currentChat(), path });

/** Read again for every player that comes near: the file may have been made anew since an earlier message. */
export function useMediaLook(path: string, near: boolean): { look: MediaLook | MediaProblem; file: string } | undefined {
  useEffect(() => {
    if (near) lookMedia(path);
  }, [path, near]);
  return looks.use().get(`${currentChat()}\n${path}`);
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

/** The file each path names, as the host names it, and the volume of each file on this panel. */
const volumes = shared<{ keys: ReadonlyMap<string, string>; files: ReadonlyMap<string, Volume> }>({ keys: new Map(), files: new Map() });
const LOUD: Volume = { level: 1, muted: false };

export function useVolume(path: string): Volume {
  const { keys, files } = volumes.use();
  const key = keys.get(path);
  return (key && files.get(key)) || LOUD;
}

export function setVolume(path: string, next: Volume): void {
  const { keys, files } = volumes.get();
  const key = keys.get(path);
  if (key) volumes.set({ keys, files: new Map(files).set(key, next) });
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
