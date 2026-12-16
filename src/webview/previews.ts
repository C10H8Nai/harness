import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { imagePath } from '../core/paths';
import type { ToWebview } from '../protocol';
import { post } from './vscode';

interface Preview {
  src: string;
  width: number;
  height: number;
  /** The same for two files that show the same picture in the same size and format, however each was compressed. */
  look: string;
}

function checksum({ data }: ImageData): number {
  let hash = 0x811c9dc5;
  for (const pixel of new Uint32Array(data.buffer)) hash = Math.imul(hash ^ pixel, 0x01000193);
  return hash >>> 0;
}

/** Keep original dimensions for attachment labels, but retain only the thumbnail for large stills. */
async function thumbnail(data: string): Promise<Preview | null> {
  if (!data) return null;
  const image = new Image();
  image.src = data;
  await image.decode();
  const { naturalWidth: width, naturalHeight: height } = image;
  // A canvas holds only the first frame, so animations are told apart by their bytes.
  if (data.startsWith('data:image/gif;')) return { src: data, width, height, look: data };
  const scale = Math.min(1, 1024 / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const look = [data.slice(0, data.indexOf(';')), width, height, checksum(context.getImageData(0, 0, canvas.width, canvas.height))].join(' ');
  return { src: scale < 1 ? canvas.toDataURL('image/png') : data, width, height, look };
}

// undefined while loading, null for a missing or undecodable file. One result updates every visible mention.
const cache = new Map<string, Preview | null>();
const listeners = new Map<string, Set<() => void>>();
const queued = new Set<string>();
const loading = new Set<string>();

// Bound the number of full-size images in transit. Serialize refreshes of a given path through decode.
function pump() {
  for (const path of queued) {
    if (loading.size >= 2) break;
    if (loading.has(path)) continue;
    queued.delete(path);
    if (!listeners.has(path)) continue;
    loading.add(path);
    post({ type: 'preview', paths: [path] });
  }
}

function listen(path: string, notify: () => void): () => void {
  const set = listeners.get(path) ?? new Set();
  listeners.set(path, set);
  set.add(notify);
  return () => {
    set.delete(notify);
    if (!set.size) listeners.delete(path);
  };
}

function request(path: string) {
  queued.add(path);
  queueMicrotask(pump);
}

window.addEventListener('message', (e: MessageEvent<ToWebview>) => {
  if (e.data?.type === 'attached') {
    for (const file of e.data.paths) {
      const path = imagePath(file);
      if (!path) continue;
      // A picture already on screen stays there until its new version arrives.
      if (listeners.has(path)) request(path);
      else cache.delete(path);
    }
  }
  if (e.data?.type !== 'previews') return;
  for (const { path, data } of e.data.items) {
    void thumbnail(data).catch(() => null).then(preview => {
      loading.delete(path);
      cache.set(path, preview);
      for (const notify of listeners.get(path) ?? []) notify();
      pump();
    });
  }
});

/** A newly displayed reply can refer to a file that has been redrawn since an earlier reply. */
export function usePreview(file: string | undefined, refresh = false) {
  const path = imagePath(file);
  const subscribe = useCallback((notify: () => void) => {
    return path ? listen(path, notify) : () => {};
  }, [path]);
  const preview = useSyncExternalStore(subscribe, () => path ? cache.get(path) : null);
  useEffect(() => {
    if (path && (refresh || (!cache.has(path) && !loading.has(path)))) request(path);
  }, [path, refresh]);
  return preview;
}

/**
 * Whether a generated picture gives way to one the reply names: the same file, or a copy with the same pixels (an
 * agent often copies its picture into the project and links that). It waits for one that is on its way, so a second
 * copy doesn't flash by, but never asks for one: those out of sight load when they come near.
 */
export function useGivesWay(file: string, preview: Preview | null | undefined, named: readonly string[] = []): boolean {
  const path = imagePath(file);
  const key = named.join('\n');
  const others = useMemo(() => (key ? key.split('\n') : []), [key]);
  const subscribe = useCallback((notify: () => void) => {
    const stops = others.map((other) => listen(other, notify));
    return () => stops.forEach((stop) => stop());
  }, [others]);
  return useSyncExternalStore(subscribe, () => others.some((other) => {
    const copy = cache.get(other);
    return other === path || (copy === undefined ? queued.has(other) || loading.has(other) : !!copy && copy.look === preview?.look);
  }));
}
