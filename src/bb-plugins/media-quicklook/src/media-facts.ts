/** Reads the size and length of files. Views of one file share one read, and the last to leave stops it. */
import { useEffect, useState } from 'react';
import type { MediaFacts } from './format.ts';
import type { MediaItem } from './media-index.ts';

type FileItem = Extract<MediaItem, { kind: 'image' | 'video' }>;
/** Null means the file does not load. */
type OnFacts = (facts: MediaFacts | null) => void;

/** Files that loaded, for the rest of the page's life. A file that failed is read again by the next view. */
const loaded = new Map<string, MediaFacts>();
const reads = new Map<string, { readonly waiting: Set<OnFacts>; readonly stop: () => void }>();
const timeoutMs = 10_000;

/** Calls `onFacts` once, or never when stopped first. */
function read({ kind, src }: FileItem, onFacts: OnFacts): () => void {
  const media = kind === 'image' ? new Image() : document.createElement('video');
  const release = () => {
    clearTimeout(timer);
    media.onload = media.onerror = media.onloadedmetadata = null;
    media.src = '';
  };
  const finish: OnFacts = facts => { release(); onFacts(facts); };
  const timer = setTimeout(() => finish(null), timeoutMs);
  media.onerror = () => finish(null);
  if (media instanceof HTMLVideoElement) {
    media.preload = 'metadata';
    media.muted = true;
    media.onloadedmetadata = () => finish({ width: media.videoWidth || 16, height: media.videoHeight || 9, duration: media.duration });
  } else media.onload = () => finish({ width: media.naturalWidth || 1, height: media.naturalHeight || 1, duration: null });
  media.src = src;
  return release;
}

/** Joins the read of a file, or starts it. Returns the way to leave it. */
function watchFacts(item: FileItem, onFacts: OnFacts): () => void {
  const { src } = item;
  const known = loaded.get(src);
  if (known) { onFacts(known); return () => {}; }
  let shared = reads.get(src);
  if (!shared) {
    const waiting = new Set<OnFacts>();
    shared = { waiting, stop: read(item, facts => {
      reads.delete(src);
      if (facts) loaded.set(src, facts);
      waiting.forEach(notify => notify(facts));
    }) };
    reads.set(src, shared);
  }
  const { waiting, stop } = shared;
  waiting.add(onFacts);
  return () => {
    waiting.delete(onFacts);
    if (waiting.size > 0 || reads.get(src)?.waiting !== waiting) return;
    reads.delete(src);
    stop();
  };
}

const isFile = (item: MediaItem): item is FileItem => item.kind === 'image' || item.kind === 'video';

/** The facts of `items` by source, or null until every one has loaded or failed. */
export function useMediaFacts(items: readonly MediaItem[]): ReadonlyMap<string, MediaFacts | null> | null {
  const files = [...new Map(items.filter(isFile).map(item => [item.src, item])).values()];
  const key = files.map(({ src }) => src).join('\n');
  const [done, setDone] = useState<{ key: string; facts: ReadonlyMap<string, MediaFacts | null> } | null>(null);
  useEffect(() => {
    const facts = new Map<string, MediaFacts | null>();
    const leave = files.map(item => watchFacts(item, found => {
      facts.set(item.src, found);
      if (facts.size === files.length) setDone({ key, facts });
    }));
    return () => leave.forEach(stop => stop());
    // `key` stands for the files.
  }, [key]);
  if (done?.key === key) return done.facts;
  // A view of files read before shows them at once.
  return files.every(({ src }) => loaded.has(src)) ? new Map(files.map(({ src }) => [src, loaded.get(src) ?? null])) : null;
}
