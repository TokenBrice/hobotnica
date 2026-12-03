import type {
  WireDelegatedTaskPause,
  WireOrchestrationV2Subagent,
} from "@hobotnica/contracts/cockpitWireTypes";
import { decodeDelegatedTaskLifecycle } from "../delegatedTaskLifecycle.ts";

type Row = Parameters<typeof decodeDelegatedTaskLifecycle>[0];
type Lifecycle = ReturnType<typeof decodeDelegatedTaskLifecycle>;
type DecodeProblem = Extract<Lifecycle, { _tag: "Unrecognized" }>["problems"][number];

export function auditDelegatedTaskLifecycle(row: Row, { legacyCancellation = false } = {}) {
  const lifecycle = decodeDelegatedTaskLifecycle(row);
  const issues: Array<{
    readonly rule: DecodeProblem | "L6" | "L7" | "L9" | "L10";
    readonly severity: "error" | "warning";
  }> = [];
  if (lifecycle._tag === "Unrecognized") {
    for (const rule of lifecycle.problems) issues.push({ rule, severity: "error" });
  }
  const { status, pause, workState, remainingAutoContinuations } = row;
  if (
    row.autoResumePending === true &&
    (workState !== "paused" ||
      pause?.reason !== "turn_limit" ||
      !pause.canContinueInSession ||
      pause.remainingContinuations <= 0 ||
      (remainingAutoContinuations ?? 0) <= 0)
  ) {
    issues.push({ rule: "L6", severity: "error" });
  }
  const deliveryState = row.completionDelivery?.state;
  if (
    lifecycle._tag !== "Settled" &&
    (deliveryState === "claimed" || deliveryState === "delivered")
  ) {
    issues.push({ rule: "L7", severity: "error" });
  }
  if (
    (status === "idle" || status === "pending" || status === "running" || status === "waiting") &&
    row.cancelledRunId !== undefined &&
    row.cancellationReason === undefined &&
    deliveryState !== "disposed"
  ) {
    issues.push({ rule: "L9", severity: legacyCancellation ? "warning" : "error" });
  }
  if ((pause?.remainingContinuations ?? 0) > 3 || (remainingAutoContinuations ?? 0) > 2) {
    issues.push({ rule: "L10", severity: "error" });
  }
  return issues;
}

const at = "2026-11-28T00:00:00.000Z";

function task(overrides: Partial<WireOrchestrationV2Subagent>): WireOrchestrationV2Subagent {
  return {
    id: "task-1",
    threadId: "parent",
    runId: "parent-run",
    parentNodeId: "parent-node",
    origin: "app_owned",
    createdBy: "agent",
    driver: "claudeAgent",
    providerInstanceId: "claudeAgent",
    providerThreadId: null,
    childThreadId: "child",
    nativeTaskRef: null,
    prompt: "Inspect the changes",
    title: null,
    model: null,
    status: "running",
    result: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
    completionDelivery: { state: "pending", observedByRunId: null },
    ...overrides,
  };
}

export function historicalDelegatedTaskRows() {
  const turnLimit = {
    reason: "turn_limit",
    sourceRunId: "child-run-1",
    requiredNativeSessionId: "native-1",
    canContinueInSession: true,
    partialSummary: "Initial findings",
    remainingContinuations: 3,
    turnLimit: 8,
    turnCount: 8,
  } satisfies WireDelegatedTaskPause;
  const timeout = {
    reason: "execution_timeout",
    sourceRunId: "child-run-1",
    requiredNativeSessionId: "native-1",
    canContinueInSession: true,
    partialSummary: "Work up to the timeout",
    remainingContinuations: 3,
  } satisfies WireDelegatedTaskPause;
  const { completionDelivery: _delivery, ...beforeDelivery } = task({
    status: "completed",
    completedAt: at,
  });

  return [
    {
      name: "H1 pre-0.2.9 turn-limit pause",
      row: task({ status: "waiting", workState: "paused", pause: turnLimit }),
      expected: { _tag: "Paused", reason: "turn_limit", pause: turnLimit, budget: {} },
    },
    {
      name: "H2 paused cancellation before 687de718",
      row: task({
        status: "waiting",
        workState: "paused",
        pause: timeout,
        cancelledRunId: "child-run-1",
        autoResumePending: false,
      }),
      legacyCancellation: true,
      expected: { _tag: "Cancelling", wasPaused: true, lastPause: timeout },
    },
    {
      name: "H3 user Stop during a timeout before 687de718",
      row: task({ cancelledRunId: "child-run-1", cancellationReason: "execution_timeout" }),
      expected: { _tag: "StoppingForTimeout", cancelledRunId: "child-run-1", lastPause: null },
    },
    {
      name: "H4 remote child with repeated Stops",
      row: task({
        status: "waiting",
        childThreadId: null,
        remoteChild: { threadId: "remote", label: "Remote", environmentId: "env", stopCount: 2 },
      }),
      expected: { _tag: "Active", status: "waiting", lastPause: null },
    },
    {
      name: "H5 queued follow-up with a held run",
      row: task({
        id: "follow-up",
        runId: "new-parent-run",
        status: "idle",
        completionWake: "always",
      }),
      expected: { _tag: "Active", status: "idle", lastPause: null },
    },
    {
      name: "H6 retired synthesis seat",
      row: task({
        status: "cancelled",
        childThreadId: null,
        waveId: "wave-with-synthesis",
        seatIndex: 2,
        completionWake: "wave_barrier",
        completedAt: at,
      }),
      expected: {
        _tag: "Settled",
        outcome: "cancelled",
        cancellationReason: null,
        cancelledRunId: null,
      },
    },
    {
      name: "H7 rolled-back wave barrier member",
      row: task({
        status: "rolled_back",
        waveId: "wave-with-rollback",
        seatIndex: 0,
        completionWake: "wave_barrier",
        completedAt: at,
        completionDelivery: { state: "disposed", observedByRunId: null },
      }),
      expected: {
        _tag: "Settled",
        outcome: "rolled_back",
        delivery: { _tag: "Disposed", observedByRunId: null },
      },
    },
    {
      name: "H8 provider-native task",
      row: task({
        origin: "provider_native",
        childThreadId: null,
        providerThreadId: "provider-child",
      }),
      expected: { _tag: "Active", status: "running", lastPause: null },
    },
    {
      name: "H9 settled before completion delivery was recorded",
      row: beforeDelivery,
      expected: { _tag: "Settled", outcome: "completed", delivery: { _tag: "Unset" } },
    },
    {
      name: "H10 resumed timeout retains its last pause",
      row: task({ pause: { ...timeout, remainingContinuations: 2 }, autoResumePending: false }),
      expected: {
        _tag: "Active",
        status: "running",
        lastPause: { ...timeout, remainingContinuations: 2 },
      },
    },
  ] as const;
}
