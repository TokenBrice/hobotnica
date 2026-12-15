import type { ThreadScrollPosition } from "./localPersistence.ts";
import type { PassageAnchor } from "./passageAnchor.ts";

export interface AttentionScrollPosition extends ThreadScrollPosition {
  readonly anchor?: PassageAnchor;
}

type ReadScroll = () => AttentionScrollPosition | null;

const snapshots = new Map<string, ReadScroll>();

export function registerAttentionScroll(key: string, read: ReadScroll): () => void {
  snapshots.set(key, read);
  return () => {
    if (snapshots.get(key) === read) snapshots.delete(key);
  };
}

export function readAttentionScroll(key: string): AttentionScrollPosition | null {
  return snapshots.get(key)?.() ?? null;
}

export function resetAttentionScrollForTest(): void {
  snapshots.clear();
}
