import type {
  WireChatAttachment,
  WireModelSelection,
  WireOrchestrationV2Notification,
  WireOrchestrationV2ErrorTurnItem,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireProviderStatus,
  WirePublicMessageDispatchCommand,
} from "@hobotnica/contracts/cockpitWireTypes";
import { rootSession } from "./chatWorkspace.ts";
import { hasPendingOperatorActions, selectActiveRun, selectQueuedRuns } from "./threadSync.ts";
import type { CockpitStoreState } from "./store/types.ts";
import { isSlashCommand } from "@hobotnica/shared/composerTrigger";
import type { ActiveMessageAction } from "./cockpitHelpers.ts";
import { getProjectionTurnItemTypeKey } from "./orchestrationV2Projection.ts";

export const ACTION_LABEL = {
  steer: "Steer",
  restart: "Interrupt & restart",
  queue: "Queue",
} as const;

// Streaming deltas replace the item list. Skip repeated history scans while this run has no Stop.
const noStopForRun = new WeakMap<object, string>();

function stopSignal(items: WireOrchestrationV2ThreadProjection["turnItems"], runId: string) {
  const key = getProjectionTurnItemTypeKey(items, "run_interrupt_request");
  if (noStopForRun.get(key) === runId) return;
  const signal = items.findLast(
    (item) =>
      item.runId === runId &&
      (item.type === "run_interrupt_request" || item.type === "run_interrupt_result"),
  );
  if (!signal) noStopForRun.set(key, runId);
  return signal;
}

export function stopStatus(
  state: Pick<CockpitStoreState, "pendingStops" | "stopReceipt" | "shell">,
  projection: WireOrchestrationV2ThreadProjection | null,
  run: WireOrchestrationV2Run | null,
) {
  if (!run) return null;
  if (state.pendingStops.has(run.id)) return "Stopping...";
  const signal = projection && stopSignal(projection.turnItems, run.id);
  if (signal?.status === "failed" || signal?.type === "run_interrupt_result") return null;
  if (signal?.type === "run_interrupt_request" && signal.unresponsiveAt)
    return "Stop unconfirmed. Provider has not responded.";
  const shell = state.shell.threadsById[run.threadId];
  if (
    signal ||
    (shell?.latestRunId === run.id && shell.latestRunStopRequested) ||
    (state.stopReceipt?.runId === run.id && state.stopReceipt.outcome === "requested")
  ) {
    return "Stopping... Waiting for provider.";
  }
  return null;
}

// Match the server's latestExecutedRun and latestRootProviderFailure. Held runs can
// finish out of ordinal order, and child errors cannot make the root resumable.
export function resolveResumableRunId(
  projection: WireOrchestrationV2ThreadProjection | null,
  activeProvider: WireProviderStatus | null | undefined,
  selectedModelSelection: WireModelSelection | null,
): string | null {
  if (
    !projection ||
    !activeProvider?.enabled ||
    activeProvider.instanceId !== selectedModelSelection?.instanceId ||
    activeProvider.instanceId !== projection.thread.providerInstanceId ||
    projection.thread.archivedAt !== null ||
    projection.thread.deletedAt !== null ||
    selectActiveRun(projection) ||
    projection.runtimeRequests.some((request) => request.status === "pending")
  )
    return null;

  let latest: WireOrchestrationV2Run | undefined;
  let lastEnd = -Infinity;
  for (const run of projection.runs) {
    if (
      run.status === "queued" ||
      run.status === "rolled_back" ||
      (run.status === "cancelled" && run.startedAt === null)
    )
      continue;
    const end = run.completedAt === null ? Infinity : Date.parse(run.completedAt);
    if (!latest || end > lastEnd || (end === lastEnd && run.ordinal > latest.ordinal)) {
      latest = run;
      lastEnd = end;
    }
  }
  if (
    !latest ||
    latest.providerInstanceId !== activeProvider.instanceId ||
    (latest.status !== "interrupted" && latest.status !== "failed")
  )
    return null;

  const providerThreadId = latest.providerThreadId ?? projection.thread.activeProviderThreadId;
  const sessionId = projection.providerThreads.find(
    (thread) => thread.id === providerThreadId,
  )?.providerSessionId;
  const session = projection.providerSessions.findLast(
    (entry) =>
      entry.providerInstanceId === activeProvider.instanceId &&
      (!sessionId || entry.id === sessionId),
  );
  if (session?.capabilities.turns.supportsNativeResume !== true) return null;
  if (latest.status === "interrupted") return latest.id;

  let error: WireOrchestrationV2ErrorTurnItem | undefined;
  for (const item of projection.turnItems) {
    if (
      item.type !== "error" ||
      item.status !== "failed" ||
      item.runId !== latest.id ||
      item.nodeId !== latest.rootNodeId
    )
      continue;
    const delta = error ? Date.parse(item.updatedAt) - Date.parse(error.updatedAt) : 0;
    if (
      !error ||
      delta > 0 ||
      (delta === 0 &&
        (item.ordinal > error.ordinal || (item.ordinal === error.ordinal && item.id > error.id)))
    )
      error = item;
  }
  return error?.failure.class === "usage_limit" ? latest.id : null;
}

export function activeMessageAction(
  projection: WireOrchestrationV2ThreadProjection | null,
  run: WireOrchestrationV2Run | null,
  draft: {
    readonly text: string;
    readonly attachments: ReadonlyArray<unknown>;
    readonly modelSelection: WireModelSelection | null;
    readonly freshContext?: boolean | undefined;
    readonly outputSchema?: WirePublicMessageDispatchCommand["outputSchema"];
  },
): ActiveMessageAction {
  if (
    !projection ||
    run?.status !== "running" ||
    run.activeAttemptId === null ||
    draft.freshContext ||
    draft.outputSchema !== undefined ||
    isSlashCommand(draft) ||
    !projection.providerTurns.some(
      (turn) =>
        turn.runAttemptId === run.activeAttemptId &&
        turn.providerThreadId === run.providerThreadId &&
        turn.status === "running",
    )
  )
    return "queue";

  const sessionId = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  )?.providerSessionId;
  const session = projection.providerSessions.find((entry) => entry.id === sessionId);
  if (!session || session.status === "error" || session.status === "stopped") return "queue";

  const current = projection.messages.findLast((message) => message.id === run.userMessageId);
  if (
    current?.attachments.length === 0 &&
    ["/compact", "/logout"].includes(current.text.trim().toLowerCase())
  )
    return "queue";

  const turns = session.capabilities.turns;
  const selection = draft.modelSelection ?? projection.thread.modelSelection;
  if (
    selection.instanceId === run.providerInstanceId &&
    selection.model !== run.modelSelection.model &&
    !session.capabilities.sessions.supportsModelSwitchInSession
  )
    return "queue";
  if (
    turns.supportsActiveSteering &&
    selection.instanceId === run.providerInstanceId &&
    (draft.attachments.length === 0 || turns.activeSteeringAcceptsAttachments !== false)
  )
    return "steer";
  return turns.supportsInterrupt && turns.supportsSteeringByInterruptRestart ? "restart" : "queue";
}

interface ResolvedQueuedMessage {
  readonly text: string;
  readonly notification?: WireOrchestrationV2Notification | undefined;
  readonly automatic?: boolean;
  readonly followsThreadSelection?: boolean | undefined;
  readonly attachments: ReadonlyArray<WireChatAttachment>;
}

export function resolveQueuedMessage(
  projection: WireOrchestrationV2ThreadProjection,
  run: WireOrchestrationV2Run,
): ResolvedQueuedMessage {
  const msg = projection.messages.find((entry) => entry.id === run.userMessageId);
  if (msg) {
    return {
      text: msg.text,
      notification: msg.notification,
      automatic:
        msg.role !== "user" ||
        msg.threadId !== run.threadId ||
        msg.idleCompaction !== undefined ||
        msg.notification !== undefined ||
        msg.delegatedCompletion !== undefined,
      followsThreadSelection: msg.followsThreadSelection,
      attachments: msg.attachments,
    };
  }
  const item = projection.turnItems.find(
    (entry) => entry.type === "user_message" && entry.messageId === run.userMessageId,
  );
  if (item && item.type === "user_message") {
    return {
      text: item.text,
      automatic:
        item.threadId !== run.threadId ||
        item.createdBy !== "user" ||
        item.textOmitted === true ||
        item.idleCompaction !== undefined,
      attachments: item.attachments,
    };
  }
  return { text: "", attachments: [], automatic: true };
}

export function queueDraftEmpty(state: CockpitStoreState, draftKey: string) {
  const draft = state.draftsByThreadId[draftKey];
  return (
    !draft?.text.trim() &&
    !draft?.attachments.length &&
    !state.pendingUploadsByDraftKey[draftKey]?.length &&
    state.voiceBusyDraftKey === null &&
    !state.freshContextByThreadId.has(draftKey)
  );
}

export function queueActionsBlocked(
  state: CockpitStoreState,
  projection: WireOrchestrationV2ThreadProjection,
  activeRun: WireOrchestrationV2Run | null,
) {
  const thread = projection.thread;
  const session = rootSession(state, thread.id);
  return (
    // Until catch-up ends the queue order may be stale, and the server starts a run by ID alone.
    !session.synchronized ||
    session.warming === true ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    state.serverConfig.config?.drainState?.draining === true ||
    state.resumingThreads.has(thread.id) ||
    state.shell.threadsById[thread.id]?.pendingRuntimeRequest != null ||
    hasPendingOperatorActions(projection) ||
    stopStatus(state, projection, activeRun) !== null
  );
}

export function queuedMessageAction(
  projection: WireOrchestrationV2ThreadProjection,
  activeRun: WireOrchestrationV2Run | null,
  run: WireOrchestrationV2Run,
  queued: ResolvedQueuedMessage,
): "start" | Exclude<ActiveMessageAction, "queue"> | null {
  if (queued.automatic || run.drainHeld || run.threadId !== projection.thread.id) return null;
  if (!activeRun) return "start";
  const action = activeMessageAction(projection, activeRun, {
    ...queued,
    freshContext: run.freshContext,
    outputSchema: run.outputSchema,
    modelSelection: queued.followsThreadSelection
      ? projection.thread.modelSelection
      : run.modelSelection,
  });
  return action === "queue" ? null : action;
}

export function queueCommand(
  threadId: string,
  runId: string,
  activeRun: WireOrchestrationV2Run | null,
) {
  return activeRun
    ? ({
        type: "queued-message.promote-to-steer",
        threadId,
        queuedRunId: runId,
        targetRunId: activeRun.id,
      } as const)
    : ({ type: "queued-run.start", threadId, runId } as const);
}

export function selectQueueHeadAction(
  state: CockpitStoreState,
  projection: WireOrchestrationV2ThreadProjection,
) {
  if (!queueDraftEmpty(state, projection.thread.id)) return null;
  const head = selectQueuedRuns(projection)[0];
  if (!head) return null;
  const activeRun = selectActiveRun(projection);
  if (queueActionsBlocked(state, projection, activeRun)) return null;
  const queued = resolveQueuedMessage(projection, head);
  return queuedMessageAction(projection, activeRun, head, queued) === null
    ? null
    : queueCommand(projection.thread.id, head.id, activeRun);
}

export function deliveryReceipt(
  projection: WireOrchestrationV2ThreadProjection | null,
  messageId: string,
) {
  const run = projection?.runs.findLast((entry) => entry.userMessageId === messageId);
  if (run?.status === "queued")
    return run.steerWhenReadyRunId ? "Queued to steer when ready" : "Message queued";
  const item = projection?.turnItems.findLast(
    (entry) => entry.type === "user_message" && entry.messageId === messageId,
  );
  if (run?.status === "cancelled")
    return run.startedAt === null ? "Queued message cancelled" : "Run cancelled";
  if (run?.status === "interrupted") return "Run interrupted";
  if (run?.status === "rolled_back") return "Run rolled back";
  if (run?.status === "failed" && run.startedAt === null) return "Run failed before it started";
  if (run?.status === "failed" && !item) return "Run failed";
  if (item?.type !== "user_message") return "Message accepted. Waiting for delivery details.";
  if (item.status === "failed") return "Message delivery failed";
  if (item.status === "cancelled") return "Message cancelled. Delivery unconfirmed.";
  if (item.inputIntent === "queued_turn") {
    return run?.startedAt ? "Queued turn started" : "Message queued";
  }
  if (item.inputIntent === "turn_start") {
    const turnRun =
      run ??
      (item.runId !== null
        ? projection?.runs.findLast((entry) => entry.id === item.runId)
        : undefined);
    if (turnRun?.status === "failed" && turnRun.startedAt === null) {
      return "Run failed before it started";
    }
    const turnStarted =
      turnRun !== undefined
        ? turnRun.startedAt !== null &&
          turnRun.status !== "preparing" &&
          turnRun.status !== "starting"
        : item.providerTurnId !== null;
    return turnStarted ? "Sent as a new turn" : "Starting as a new turn";
  }
  if (item.status === "pending") return "Steer pending. Waiting for provider.";
  // A restart appends the steer before the replacement provider turn exists.
  if (item.providerTurnId === null) {
    if (run?.status === "failed") return "Run failed after restart request";
    return run?.status === "running" || run?.status === "completed"
      ? "Run restarted"
      : "Interrupt & restart requested";
  }
  return "Steer requested";
}
