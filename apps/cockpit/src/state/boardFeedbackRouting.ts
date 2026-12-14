import { useContext } from "react";

import {
  beginDraftSubmission,
  BoardFeedbackRoutingContext,
  endDraftSubmission,
  hasBlockingDraftUploads,
  type BoardFeedbackRouting,
} from "./boardFeedbackContext.ts";
import { useCockpitStore, type InspectedChildTarget } from "./cockpitStore.ts";
import { findFleetTask, selectThreadFleet } from "./fleetReducer.ts";

export {
  beginDraftSubmission,
  BoardFeedbackRoutingContext,
  endDraftSubmission,
  hasBlockingDraftUploads,
  type BoardFeedbackRouting,
};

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
): BoardFeedbackRouting | null {
  const routing = useContext(BoardFeedbackRoutingContext);
  const parentThreadId = routing?.threadId ?? null;
  const mismatched =
    routing !== null && !!producingThreadId && parentThreadId !== producingThreadId;
  const childSignature = useCockpitStore((state) => {
    if (!mismatched || parentThreadId === null) return null;
    const entry = findFleetTask(selectThreadFleet(state, parentThreadId), null, producingThreadId);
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
