import type {
  WireModelSelection,
  WireProviderInteractionMode,
  WireRuntimeMode,
} from "@hobotnica/contracts/cockpitWireTypes";
import { useCallback, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { shallow } from "zustand/vanilla/shallow";
import type { CockpitStoreState } from "../state/store/types.ts";
import type { QuoteTarget } from "./quoteExcerpt.ts";
import { useT } from "../i18n/index.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { newClientId } from "../state/cockpitHelpers.ts";
import { useThreadDispatch, reportCommandFailure } from "../state/useThreadDispatch.ts";
import { BoardFeedbackRoutingContext } from "../state/boardFeedbackRouting.ts";
import { hasPendingOperatorActions } from "../state/threadSync.ts";
import { hasPausedDelegatedTask } from "../state/fleetReducer.ts";
import { indexChildNeedsYouCounts } from "../state/shellReducer.ts";
import { PaneDestinationContext, type PaneDestination } from "./ModelPicker.tsx";
import { StreamColumn, type StreamColumnProps } from "./StreamColumn.tsx";

interface ChatPaneProps extends Omit<StreamColumnProps, "hasNeedsYou" | "composer"> {
  readonly active: boolean;
  readonly activeRef: StreamColumnProps["composer"]["textareaRef"];
  readonly focusComposer: (id: string | null) => void;
  readonly modelPickerOpenNonce: number;
}

function createQuoteTargetsSelector(
  order: ReadonlyArray<string | null>,
  activeThreadId: string,
  scratchLabel: string,
  untitledLabel: string,
): (state: CockpitStoreState) => readonly QuoteTarget[] {
  let previous: readonly QuoteTarget[] = [];
  let lastShell: CockpitStoreState["shell"] | undefined;
  return ({ shell }: CockpitStoreState) => {
    if (shell === lastShell) return previous;
    lastShell = shell;
    const next = order.flatMap((id, index) => {
      if (id === null || id === activeThreadId) return [];
      const thread = shell.threadsById[id];
      if (!thread || thread.archivedAt !== null || thread.deletedAt !== null) return [];
      return [
        {
          threadId: id,
          projectId: thread.projectId,
          pane: index + 1,
          project: shell.projectsById[thread.projectId]?.title ?? scratchLabel,
          title: thread.title || untitledLabel,
          branch: thread.branch,
        },
      ];
    });
    if (next.length !== previous.length || next.some((row, i) => !shallow(row, previous[i]))) {
      previous = next;
    }
    return previous;
  };
}

export function ChatPane({
  active,
  activeRef,
  focusComposer,
  modelPickerOpenNonce,
  threadId: activeThreadId,
  ...props
}: ChatPaneProps) {
  const t = useT("navigation");
  const quiet = useCockpitStore((state) => state.workspace.focus);
  const order = useCockpitStore(useShallow((state) => state.workspace.order));
  const slot = order.indexOf(activeThreadId) + 1;
  const hasSplitSlots = order.length > 1;
  const split = hasSplitSlots && !quiet;
  const paneSlotNumber = hasSplitSlots && slot >= 1 && slot <= 3 ? (slot as 1 | 2 | 3) : undefined;
  const scratchLabel = t("Scratch");
  const untitledLabel = t("Untitled thread");
  const selectQuoteTargets = useMemo(
    () => createQuoteTargetsSelector(order, activeThreadId, scratchLabel, untitledLabel),
    [order, activeThreadId, scratchLabel, untitledLabel],
  );
  const quoteTargets = useCockpitStore(selectQuoteTargets);
  const localRef = useRef<HTMLTextAreaElement>(null);
  const { boardRouting, activeRunId, handleActiveThreadSubmit } = useThreadDispatch(
    activeThreadId,
    focusComposer,
  );
  const providers = useCockpitStore((state) => state.providers);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const thread = useCockpitStore(
    useShallow((state) => {
      const current =
        rootSession(state, activeThreadId).projection?.thread ??
        state.shell.threadsById[activeThreadId];
      if (!current) return null;
      const project = state.shell.projectsById[current.projectId];
      return {
        title: current.title,
        branch: current.branch,
        deletedAt: current.deletedAt,
        projectTitle: project?.title,
        cwd: current.worktreePath ?? project?.workspaceRoot,
        modelSelection: current.modelSelection,
        interactionMode: current.interactionMode,
        runtimeMode: current.runtimeMode,
      };
    }),
  );
  const unavailable = useCockpitStore((state) => rootSession(state, activeThreadId).unavailable);
  const error = useCockpitStore((state) => rootSession(state, activeThreadId).error);
  const hasNeedsYou = useCockpitStore(
    (state) =>
      indexChildNeedsYouCounts(state.shell.threadsById).has(activeThreadId) ||
      hasPendingOperatorActions(rootSession(state, activeThreadId).projection) ||
      hasPausedDelegatedTask(state, activeThreadId) ||
      (active && state.focusNeedsYouTarget.nonce > state.consumedFocusNeedsYouNonce),
  );
  const selectThread = useCockpitStore((state) => state.selectThread);
  const handleModelSelectionChange = useCallback(
    (next: WireModelSelection) => {
      if (!activeThreadId || !thread) return;
      const switchingProvider = next.instanceId !== thread.modelSelection.instanceId;
      void dispatchCommand({
        type: switchingProvider ? "provider.switch" : "thread.model-selection.set",
        commandId: newClientId("cmd"),
        threadId: activeThreadId,
        modelSelection: next,
      }).catch((error) => reportCommandFailure("change model", error));
    },
    [activeThreadId, dispatchCommand, thread],
  );

  const handleInteractionModeChange = useCallback(
    (mode: WireProviderInteractionMode) => {
      if (!activeThreadId) return;
      void dispatchCommand({
        type: "thread.interaction-mode.set",
        commandId: newClientId("cmd"),
        threadId: activeThreadId,
        interactionMode: mode,
      }).catch((error) => reportCommandFailure("change interaction mode", error));
    },
    [activeThreadId, dispatchCommand],
  );

  const handleRuntimeModeChange = useCallback(
    (mode: WireRuntimeMode) => {
      if (!activeThreadId) return;
      void dispatchCommand({
        type: "thread.runtime-mode.set",
        commandId: newClientId("cmd"),
        threadId: activeThreadId,
        runtimeMode: mode,
      }).catch((error) => reportCommandFailure("change permissions", error));
    },
    [activeThreadId, dispatchCommand],
  );

  const stopRun = useCockpitStore((state) => state.stopRun);
  const handleStopActiveRun = useCallback(() => {
    if (!activeThreadId || activeRunId === null) return;
    void stopRun(activeThreadId, activeRunId);
  }, [activeRunId, activeThreadId, stopRun]);

  const handleForkThread = useCallback(() => {
    if (!activeThreadId) return;
    const targetThreadId = newClientId("thread");
    void dispatchCommand({
      type: "thread.fork",
      createdBy: "user",
      creationSource: "web",
      commandId: newClientId("cmd"),
      sourceThreadId: activeThreadId,
      targetThreadId,
      sourcePoint: { type: "latest_stable" },
    })
      .then(() => {
        const state = useCockpitStore.getState();
        if (state.activeThreadId === activeThreadId) selectThread(targetThreadId);
        else state.addBackgroundThread(targetThreadId);
      })
      .catch((error) => reportCommandFailure("fork thread", error));
  }, [activeThreadId, dispatchCommand, selectThread]);

  const handleSettleThread = useCallback(() => {
    if (!activeThreadId) return;
    void dispatchCommand({
      type: "thread.settle",
      commandId: newClientId("cmd"),
      threadId: activeThreadId,
    }).catch((error) => reportCommandFailure("settle thread", error));
  }, [activeThreadId, dispatchCommand]);

  const closePane = useCockpitStore((state) => state.closePane);
  const projectTitle = thread ? (thread.projectTitle ?? t("Scratch")) : "";
  const threadTitle = thread ? thread.title || t("Untitled") : "";
  const threadBranch = thread?.branch ?? null;
  const paneDestination = useMemo<PaneDestination | null>(
    () =>
      thread
        ? {
            slot: paneSlotNumber,
            project: projectTitle,
            title: threadTitle,
            branch: threadBranch,
          }
        : null,
    [paneSlotNumber, projectTitle, thread, threadBranch, threadTitle],
  );
  const sharedBranchAcrossPanes = useCockpitStore(
    (state) =>
      split &&
      threadBranch !== null &&
      order.some(
        (id) =>
          id !== null &&
          id !== activeThreadId &&
          state.shell.threadsById[id]?.branch === threadBranch,
      ),
  );
  if (!thread || unavailable || thread.deletedAt !== null)
    return (
      <div className="m-auto space-y-3 p-4" role="status">
        {thread?.deletedAt ? t("Thread removed") : (error ?? t("Loading thread..."))}
        {split ? (
          <button
            type="button"
            className="syn-strip-btn"
            data-pane-close=""
            aria-label={t("Close pane {slot}", { slot })}
            onClick={() => closePane(activeThreadId)}
          >
            {t("Close pane")}
          </button>
        ) : null}
        {error ? (
          <button
            type="button"
            className="block cursor-pointer text-[var(--accent-primary)]"
            onClick={() => selectThread(activeThreadId)}
          >
            {t("Retry")}
          </button>
        ) : null}
      </div>
    );
  const recipient = split
    ? sharedBranchAcrossPanes
      ? `0${slot} / ${threadTitle} · ${threadBranch}`
      : threadBranch
        ? `0${slot} / ${threadBranch}`
        : `0${slot} / ${threadTitle}`
    : quiet && paneSlotNumber !== undefined
      ? threadBranch
        ? t("To 0{slot} / {project} / {title} · {branch}", {
            slot,
            project: projectTitle,
            title: threadTitle,
            branch: threadBranch,
          })
        : t("To 0{slot} / {project} / {title}", {
            slot,
            project: projectTitle,
            title: threadTitle,
          })
      : quiet
        ? threadBranch
          ? t("To {project} / {title} · {branch}", {
              project: projectTitle,
              title: threadTitle,
              branch: threadBranch,
            })
          : t("To {project} / {title}", {
              project: projectTitle,
              title: threadTitle,
            })
        : undefined;
  return (
    <BoardFeedbackRoutingContext.Provider value={boardRouting}>
      <PaneDestinationContext.Provider value={paneDestination}>
        <StreamColumn
          {...props}
          header={{
            ...props.header,
            paneSlot: split ? slot : undefined,
            focusPaneSlot: quiet ? paneSlotNumber : undefined,
            paneWorking: activeRunId !== null,
            paneAttention: hasNeedsYou,
          }}
          quoteTargets={quoteTargets}
          threadId={activeThreadId}
          hasNeedsYou={hasNeedsYou}
          composer={{
            recipient,
            providers,
            modelSelection: thread.modelSelection,
            interactionMode: thread.interactionMode,
            runtimeMode: thread.runtimeMode,
            cwd: thread.cwd,
            hasActiveRun: activeRunId !== null,
            textareaRef: active ? activeRef : localRef,
            modelPickerOpenNonce: active ? modelPickerOpenNonce : 0,
            onChangeModelSelection: handleModelSelectionChange,
            onChangeInteractionMode: handleInteractionModeChange,
            onChangeRuntimeMode: handleRuntimeModeChange,
            onSubmitMessage: handleActiveThreadSubmit,
            onStopActiveRun: handleStopActiveRun,
            onForkThread: handleForkThread,
            onSettleThread: handleSettleThread,
          }}
        />
      </PaneDestinationContext.Provider>
    </BoardFeedbackRoutingContext.Provider>
  );
}
