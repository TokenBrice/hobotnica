import type {
  WireDelegatedTaskLifecycle,
  WireDelegatedTaskPause,
  WireOrchestrationV2DelegatedCompletionTaskDelivery,
  WireOrchestrationV2Subagent,
} from "@hobotnica/contracts/cockpitWireTypes";

type Status = WireOrchestrationV2Subagent["status"];
type ActiveStatus = Extract<Status, "idle" | "pending" | "running" | "waiting">;
type TerminalStatus = Exclude<Status, ActiveStatus>;

type DelegatedTaskLifecycleRow<TRunId extends string, TPause extends WireDelegatedTaskPause> = Pick<
  WireOrchestrationV2Subagent,
  "status" | "workState" | "cancellationReason" | "remainingAutoContinuations" | "autoResumePending"
> & {
  readonly completedAt: unknown;
  readonly pause?: TPause;
  readonly cancelledRunId?: TRunId | undefined;
  readonly completionDelivery?:
    | {
        readonly state: WireOrchestrationV2DelegatedCompletionTaskDelivery["state"];
        readonly observedByRunId: TRunId | null;
      }
    | undefined;
};

type DelegatedTaskDelivery<TRunId extends string = string> =
  | { readonly _tag: "Unset" }
  | {
      readonly _tag: "Owed";
      readonly state: "pending" | "claimed";
      readonly observedByRunId: TRunId | null;
    }
  | {
      readonly _tag: "Handed";
      readonly state: "acknowledged" | "delivered";
      readonly observedByRunId: TRunId | null;
    }
  | { readonly _tag: "Disposed"; readonly observedByRunId: TRunId | null };

type DelegatedTaskLifecycleBudget = Pick<
  WireOrchestrationV2Subagent,
  "remainingAutoContinuations" | "autoResumePending"
>;

type DelegatedTaskLifecycleProblem = "L1" | "L2" | "L3" | "L4" | "L5" | "paused_timeout_stop";

type DelegatedTaskLifecycle<
  TRunId extends string = string,
  TPause extends WireDelegatedTaskPause = WireDelegatedTaskPause,
> = {
  readonly delivery: DelegatedTaskDelivery<TRunId>;
  readonly budget: DelegatedTaskLifecycleBudget;
} & (
  | { readonly _tag: "Active"; readonly status: ActiveStatus; readonly lastPause: TPause | null }
  | {
      readonly _tag: "StoppingForTimeout";
      readonly status: ActiveStatus;
      readonly cancelledRunId: TRunId;
      readonly lastPause: TPause | null;
    }
  | {
      readonly _tag: "Paused";
      readonly reason: WireDelegatedTaskPause["reason"];
      readonly pause: TPause;
    }
  | ({ readonly _tag: "Cancelling"; readonly cancelledRunId: TRunId } & (
      | { readonly status: "waiting"; readonly wasPaused: true; readonly lastPause: TPause }
      | {
          readonly status: ActiveStatus;
          readonly wasPaused: false;
          readonly lastPause: TPause | null;
        }
    ))
  | {
      readonly _tag: "Settled";
      readonly outcome: TerminalStatus;
      readonly cancellationReason: "execution_timeout" | null;
      readonly cancelledRunId: TRunId | null;
    }
  | {
      readonly _tag: "Unrecognized";
      readonly raw: DelegatedTaskLifecycleRow<TRunId, TPause>;
      readonly problems: ReadonlyArray<DelegatedTaskLifecycleProblem>;
    }
);

function decodeDelivery<TRunId extends string>(
  delivery: DelegatedTaskLifecycleRow<TRunId, WireDelegatedTaskPause>["completionDelivery"],
): DelegatedTaskDelivery<TRunId> {
  if (delivery === undefined) return { _tag: "Unset" };
  const { state, observedByRunId } = delivery;
  switch (state) {
    case "pending":
    case "claimed":
      return { _tag: "Owed", state, observedByRunId };
    case "acknowledged":
    case "delivered":
      return { _tag: "Handed", state, observedByRunId };
    case "disposed":
      return { _tag: "Disposed", observedByRunId };
  }
}

function lifecycleProblems(
  row: DelegatedTaskLifecycleRow<string, WireDelegatedTaskPause>,
  terminal: boolean,
): ReadonlyArray<DelegatedTaskLifecycleProblem> {
  const { workState, pause, status, completedAt, cancelledRunId, cancellationReason } = row;
  const problems: DelegatedTaskLifecycleProblem[] = [];
  if (workState === "paused") {
    if (pause === undefined || status !== "waiting" || completedAt !== null) problems.push("L1");
    if (cancellationReason !== undefined) {
      // An in-flight timeout stop cannot also carry a current pause in the lifecycle.
      problems.push(cancelledRunId === undefined ? "L2" : "paused_timeout_stop");
    }
  }
  if (!terminal && cancellationReason !== undefined && cancelledRunId === undefined) {
    problems.push("L3");
  }
  if (terminal) {
    if (cancellationReason !== undefined && status !== "cancelled") problems.push("L4");
    if (workState !== undefined || pause !== undefined || row.autoResumePending === true) {
      problems.push("L5");
    }
  }
  return problems;
}

export function decodeDelegatedTaskLifecycle<
  TRunId extends string,
  TPause extends WireDelegatedTaskPause,
>(row: DelegatedTaskLifecycleRow<TRunId, TPause>): DelegatedTaskLifecycle<TRunId, TPause> {
  const { status, pause, workState, cancelledRunId, cancellationReason } = row;
  const terminal =
    status !== "idle" && status !== "pending" && status !== "running" && status !== "waiting";
  const shared = {
    delivery: decodeDelivery(row.completionDelivery),
    budget: {
      ...("remainingAutoContinuations" in row
        ? { remainingAutoContinuations: row.remainingAutoContinuations }
        : {}),
      ...("autoResumePending" in row ? { autoResumePending: row.autoResumePending } : {}),
    },
  };
  const problems = lifecycleProblems(row, terminal);
  if (problems.length > 0) return { ...shared, _tag: "Unrecognized", raw: row, problems };
  if (terminal) {
    return {
      ...shared,
      _tag: "Settled",
      outcome: status,
      cancellationReason: cancellationReason ?? null,
      cancelledRunId: cancelledRunId ?? null,
    };
  }
  if (workState === "paused" && status === "waiting" && pause !== undefined) {
    return cancelledRunId === undefined
      ? { ...shared, _tag: "Paused", reason: pause.reason, pause }
      : {
          ...shared,
          _tag: "Cancelling",
          status,
          cancelledRunId,
          wasPaused: true,
          lastPause: pause,
        };
  }
  const active = { ...shared, status, lastPause: pause ?? null };
  if (cancelledRunId === undefined) return { ...active, _tag: "Active" };
  return cancellationReason === "execution_timeout"
    ? { ...active, _tag: "StoppingForTimeout", cancelledRunId }
    : { ...active, _tag: "Cancelling", cancelledRunId, wasPaused: false };
}

export function isDelegatedTaskLifecyclePaused(lifecycle: DelegatedTaskLifecycle): boolean {
  return lifecycle._tag === "Paused" || (lifecycle._tag === "Cancelling" && lifecycle.wasPaused);
}

export function observeDelegatedTaskLifecycle(
  lifecycle: DelegatedTaskLifecycle,
  atMs: number,
): WireDelegatedTaskLifecycle | undefined {
  switch (lifecycle._tag) {
    case "Active":
      return {
        phase:
          lifecycle.status === "idle" || lifecycle.status === "pending" ? "pending" : "working",
        atMs,
      };
    case "StoppingForTimeout":
      return { phase: "stopping_for_timeout", atMs };
    case "Paused":
      return { phase: "paused", atMs };
    case "Cancelling":
      return { phase: "cancelling", atMs };
    case "Settled":
      return { phase: "settled", outcome: lifecycle.outcome, atMs };
    case "Unrecognized":
      return undefined;
  }
}

export function isDelegatedTaskObservationPaused(
  row:
    | { readonly lifecycle?: WireDelegatedTaskLifecycle; readonly workState?: "paused" }
    | null
    | undefined,
): boolean {
  return row?.lifecycle ? row.lifecycle.phase === "paused" : row?.workState === "paused";
}

export function compareDelegatedTaskObservations(
  left: WireDelegatedTaskLifecycle | undefined,
  right: WireDelegatedTaskLifecycle | undefined,
): number {
  if (left === undefined) return right === undefined ? 0 : -1;
  if (right === undefined) return 1;
  return (
    left.atMs - right.atMs || Number(left.phase === "settled") - Number(right.phase === "settled")
  );
}
