import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { imagePath } from '../core/paths';
import type { ToWebview } from '../protocol';
import { post } from './vscode';

interface Preview {
  src: string;
  width: number;
  height: number;
}

/** Keep original dimensions for attachment labels, but retain only the thumbnail for large stills. */
async function thumbnail(data: string): Promise<Preview | null> {
  if (!data) return null;
  const image = new Image();
  image.src = data;
  await image.decode();
  const { naturalWidth: width, naturalHeight: height } = image;
  const scale = 1024 / Math.max(width, height);
  if (scale >= 1 || data.startsWith('data:image/gif;')) return { src: data, width, height };
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return { src: canvas.toDataURL('image/png'), width, height };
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

function request(path: string) {
  queued.add(path);
  queueMicrotask(pump);
}

window.addEventListener('message', (e: MessageEvent<ToWebview>) => {
  if (e.data?.type === 'attached') {
    for (const file of e.data.paths) {
      const path = imagePath(file);
      if (!path) continue;
      cache.delete(path);
      if (listeners.has(path)) request(path);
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
    if (!path) return () => {};
    const set = listeners.get(path) ?? new Set();
    listeners.set(path, set);
    set.add(notify);
    return () => {
      set.delete(notify);
      if (!set.size) listeners.delete(path);
    };
  }, [path]);
  const preview = useSyncExternalStore(subscribe, () => path ? cache.get(path) : null);
  useEffect(() => {
    if (path && (refresh || (!cache.has(path) && !loading.has(path)))) request(path);
  }, [path, refresh]);
  return preview;
}
