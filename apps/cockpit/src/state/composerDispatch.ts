import type {
  WireModelSelection,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WirePublicMessageDispatchCommand,
} from "@hobotnica/contracts/cockpitWireTypes";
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
