import { createContext, useContext } from "react";

import { useCockpitStore, type InspectedChildTarget } from "./cockpitStore.ts";
import { selectThreadFleet } from "./fleetReducer.ts";

export interface BoardFeedbackRouting {
  /** Thread whose boards this routing may target; feedback for any other producer is not routed here. */
  readonly threadId: string | null;
  readonly insert: ((markdown: string) => void) | null;
  readonly insertDisabledReason?: string;
  readonly send?: (markdown: string) => Promise<void>;
}

export const BoardFeedbackRoutingContext = createContext<BoardFeedbackRouting | null>(null);

type ChildRoutingTarget = Pick<
  InspectedChildTarget,
  "key" | "subagentId" | "childThreadId" | "origin"
>;

export function buildChildSteerBoardRouting(
  target: ChildRoutingTarget | null,
): BoardFeedbackRouting {
  if (target === null || target.origin !== "app_owned" || target.childThreadId === null) {
    return {
      threadId: target?.childThreadId ?? null,
      insert: null,
      insertDisabledReason:
        target?.origin === "app_owned"
          ? "This child has not started its thread yet; steering opens once it binds"
          : "Provider-native children cannot be steered from Hobotnica",
    };
  }
  const childKey = target.key;
  const subagentId = target.subagentId;
  return {
    threadId: target.childThreadId,
    insert: (markdown) => {
      const state = useCockpitStore.getState();
      const drafts = state.inspectorSteerDraftsByChildKey;
      // Mirrors the steer composer's fallback to drafts keyed before childThreadId bound.
      const fallbackKey = subagentId !== childKey ? subagentId : null;
      const current = drafts[childKey] ?? (fallbackKey ? drafts[fallbackKey] : undefined) ?? "";
      const existing = current.trimEnd();
      state.setInspectorSteerDraft(
        childKey,
        existing.length > 0 ? `${existing}\n\n${markdown}` : markdown,
      );
      if (fallbackKey !== null && fallbackKey in drafts)
        state.setInspectorSteerDraft(fallbackKey, "");
    },
  };
}

const UNROUTED_BOARD: BoardFeedbackRouting = {
  threadId: null,
  insert: null,
  insertDisabledReason: "Open the thread that produced this render to send its feedback",
};

/** Resolves feedback routing strictly for the thread that produced the board. */
export function useBoardFeedbackRouting(
  producingThreadId: string | null | undefined,
  pinnedToThreadId?: string,
): BoardFeedbackRouting | null {
  const routing = useContext(BoardFeedbackRoutingContext);
  const parentThreadId = routing?.threadId ?? null;
  const mismatched =
    routing !== null &&
    !!producingThreadId &&
    parentThreadId !== producingThreadId &&
    parentThreadId !== pinnedToThreadId;
  const childSignature = useCockpitStore((state) => {
    if (!mismatched || parentThreadId === null) return null;
    const entry = selectThreadFleet(state, parentThreadId).find(
      (candidate) => candidate.childThreadId === producingThreadId,
    );
    return entry ? JSON.stringify([entry.key, entry.subagentId, entry.origin]) : null;
  });
  if (!mismatched) return routing;
  if (childSignature === null) return UNROUTED_BOARD;
  const [key, subagentId, origin] = JSON.parse(childSignature) as [
    string,
    string,
    ChildRoutingTarget["origin"],
  ];
  return buildChildSteerBoardRouting({
    key,
    subagentId,
    origin,
    childThreadId: producingThreadId,
  });
}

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
