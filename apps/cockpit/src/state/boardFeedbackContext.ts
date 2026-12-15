import { createContext } from "react";

import { useCockpitStore } from "./cockpitStore.ts";

export interface BoardFeedbackRouting {
  /** Thread whose boards this routing may target; feedback for any other producer is not routed here. */
  readonly threadId: string | null;
  readonly insert: ((markdown: string) => void) | null;
  readonly insertDisabledReason?: string;
  readonly send?: (markdown: string) => Promise<void>;
}

export const BoardFeedbackRoutingContext = createContext<BoardFeedbackRouting | null>(null);

const submittingDraftKeys = new Set<string>();

export function hasBlockingDraftUploads(draftKey: string): boolean {
  return (
    useCockpitStore
      .getState()
      .pendingUploadsByDraftKey[draftKey]?.some(
        (entry) => entry.status === "uploading" || entry.status === "failed",
      ) ?? false
  );
}

/** Shared single-flight guard so Composer and board Send never submit concurrently for one draft. */
export function beginDraftSubmission(draftKey: string): boolean {
  if (submittingDraftKeys.has(draftKey)) return false;
  submittingDraftKeys.add(draftKey);
  return true;
}

export function endDraftSubmission(draftKey: string): void {
  submittingDraftKeys.delete(draftKey);
}

export function resetBoardFeedbackContextForTest(): void {
  submittingDraftKeys.clear();
}
