import type { ThreadScrollPosition } from "./localPersistence.ts";

type ReadScroll = () => ThreadScrollPosition | null;

const snapshots = new Map<string, ReadScroll>();

export function registerAttentionScroll(key: string, read: ReadScroll): () => void {
  snapshots.set(key, read);
  return () => {
    if (snapshots.get(key) === read) snapshots.delete(key);
  };
}

export function readAttentionScroll(key: string): ThreadScrollPosition | null {
  return snapshots.get(key)?.() ?? null;
}
