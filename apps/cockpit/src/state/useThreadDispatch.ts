import { useCallback, useMemo } from "react";
import { rootSession } from "./chatWorkspace.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import { buildMessageDispatch, type ComposerSubmitPayload } from "./cockpitHelpers.ts";
import { selectActiveRun } from "./threadSync.ts";
import {
  beginDraftSubmission,
  endDraftSubmission,
  hasBlockingDraftUploads,
  type BoardFeedbackRouting,
} from "./boardFeedbackRouting.ts";
export function reportCommandFailure(action: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  useCockpitStore.getState().setLastError(`Could not ${action}. ${message}`);
}

export function useThreadDispatch(
  activeThreadId: string | null,
  focusComposerAfterRender: (id: string | null) => void,
) {
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const updateThreadDraft = useCockpitStore((state) => state.updateThreadDraft);
  const activeRunId = useCockpitStore(
    (state) => selectActiveRun(rootSession(state, activeThreadId).projection)?.id ?? null,
  );
  const handleActiveThreadSubmit = useCallback(
    async (payload: ComposerSubmitPayload) => {
      if (!activeThreadId) return;
      const state = useCockpitStore.getState();
      const current = rootSession(state, activeThreadId);
      if (
        state.activeThreadId !== activeThreadId &&
        !Object.hasOwn(state.rootThreadsById, activeThreadId)
      ) {
        throw new Error("The conversation is no longer open.");
      }
      if ((selectActiveRun(current.projection)?.id ?? null) !== activeRunId) {
        throw new Error("The run changed. Review your draft before sending.");
      }
      const command = buildMessageDispatch(activeThreadId, activeRunId, payload);
      await dispatchCommand(command);
      return command.messageId;
    },
    [activeRunId, activeThreadId, dispatchCommand],
  );

  const hasActiveRun = activeRunId !== null;
  const boardRouting = useMemo<BoardFeedbackRouting | null>(() => {
    if (!activeThreadId) return null;
    return {
      threadId: activeThreadId,
      insert: (markdown) => {
        updateThreadDraft(activeThreadId, (current) => {
          const existing = current.text.trimEnd();
          return {
            ...current,
            text: existing.length > 0 ? `${existing}\n\n${markdown}` : markdown,
          };
        });
        focusComposerAfterRender(activeThreadId);
      },
      send: async (markdown) => {
        if (hasBlockingDraftUploads(activeThreadId)) {
          throw new Error("Wait for composer attachments to finish uploading before sending");
        }
        if (!beginDraftSubmission(activeThreadId)) {
          throw new Error("A message is already sending for this thread");
        }
        try {
          await handleActiveThreadSubmit({
            text: markdown,
            attachments: [],
            intent: hasActiveRun ? "queue" : "send",
            modelSelection: null,
            freshContext: false,
          });
        } finally {
          endDraftSubmission(activeThreadId);
        }
      },
    };
  }, [
    activeThreadId,
    focusComposerAfterRender,
    handleActiveThreadSubmit,
    hasActiveRun,
    updateThreadDraft,
  ]);

  return { boardRouting, handleActiveThreadSubmit, activeRunId };
}
