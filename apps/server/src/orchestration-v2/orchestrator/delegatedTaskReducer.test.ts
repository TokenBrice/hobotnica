import * as NodeAssert from "node:assert";
import {
  OrchestrationV2SubagentJson,
  RunId,
  type DelegatedTaskPause,
  type OrchestrationV2Subagent,
} from "@hobotnica/contracts";
import {
  auditDelegatedTaskLifecycle,
  historicalDelegatedTaskRows,
} from "@hobotnica/shared/testing/delegatedTaskLifecycleAudit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  decodeDelegatedTaskRow,
  deriveDelegatedTaskPhase,
  encodeDelegatedTaskLifecycle,
  transitionDelegatedTask,
  type DelegatedTaskSignal,
} from "./delegatedTaskReducer.ts";

const assert: typeof NodeAssert.strict = NodeAssert.strict;
const decode = Schema.decodeUnknownSync(OrchestrationV2SubagentJson);
const encode = Schema.encodeSync(OrchestrationV2SubagentJson);
const historical = historicalDelegatedTaskRows();
const active = decode(historical[4].row);
const legacyTerminal = decode(historical[8].row);
const turnPause = decode(historical[0].row).pause!;
const timeoutPause = decode(historical[1].row).pause!;
const at = legacyTerminal.updatedAt;
const child = RunId.make("child-run-1");
const continuation = RunId.make("child-run-2");
const parent = RunId.make("parent-run-1");
const cappedOutputDigest = "sha256:capped";
const disposed = { state: "disposed", observedByRunId: null } as const;
const running = { ...active, status: "running" } as const;

type Lifecycle = ReturnType<typeof decodeDelegatedTaskRow>;
type Guards = NonNullable<Parameters<typeof transitionDelegatedTask>[2]>;

function decide(row: OrchestrationV2Subagent, signal: DelegatedTaskSignal, guards?: Guards) {
  const decision = transitionDelegatedTask(decodeDelegatedTaskRow(row), signal, guards);
  assert.equal(decision._tag, "Next");
  return decision;
}

function expectPayload(
  signal: DelegatedTaskSignal,
  previous: OrchestrationV2Subagent,
  base: OrchestrationV2Subagent,
  golden: OrchestrationV2Subagent,
  guards?: Guards,
) {
  const { next } = decide(previous, signal, guards);
  const row = encodeDelegatedTaskLifecycle(next, base);
  expect(encode(row)).toStrictEqual(encode(golden));
  expect(decodeDelegatedTaskRow(row)).toStrictEqual(next);
}

describe("delegated task read phase", () => {
  const phase = (overrides: Partial<Parameters<typeof deriveDelegatedTaskPhase>[0]> = {}) =>
    deriveDelegatedTaskPhase({
      durable: decodeDelegatedTaskRow(running),
      timeoutClaim: false,
      child: "result_available",
      waveStatus: undefined,
      hasExecutionTimeout: false,
      turnLimitReached: false,
      undeliveredCapContinuation: false,
      restartPending: false,
      expectsWorkspaceArtifact: false,
      waitingForStructuredResult: false,
      ...overrides,
    });

  it("gives durable settlement, cancel, and pause precedence over a timeout claim", () => {
    const paused = decode(historical[0].row);
    const cancelling = { ...paused, cancelledRunId: child };
    const stopping = {
      ...running,
      cancelledRunId: child,
      cancellationReason: "execution_timeout",
    } as const;
    for (const [row, tag, workState] of [
      [legacyTerminal, "Settled", "result_available"],
      [cancelling, "Cancelling", "result_available"],
      [paused, "Paused", "paused"],
      [stopping, "StoppingForTimeout", "working"],
      [running, "StoppingForTimeout", "working"],
    ] as const) {
      expect(phase({ durable: decodeDelegatedTaskRow(row), timeoutClaim: true })).toMatchObject({
        phase: tag,
        workState,
      });
    }
  });

  it("holds undelivered continuation, workspace, restart, and structured results in order", () => {
    const holds = {
      undeliveredCapContinuation: true,
      expectsWorkspaceArtifact: true,
      restartPending: true,
      waitingForStructuredResult: true,
    };
    expect(phase(holds).provisional).toBe("pause_or_timeout");
    expect(phase({ ...holds, undeliveredCapContinuation: false }).provisional).toBe("workspace");
    expect(phase({ restartPending: true, waitingForStructuredResult: true }).provisional).toBe(
      "restart",
    );
    expect(phase({ waitingForStructuredResult: true }).provisional).toBe("structured_result");
    expect(phase().provisional).toBeNull();
    expect(phase({ timeoutClaim: true, child: "waiting_for_children" })).toMatchObject({
      workState: "working",
      provisional: "pause_or_timeout",
      cancellableWhileBound: true,
    });
    expect(phase({ hasExecutionTimeout: true, waveStatus: "settled" }).cancellableWhileBound).toBe(
      false,
    );
  });
});

describe("delegated task lifecycle codec", () => {
  it.each(historical)("round-trips $name", ({ row: encoded }) => {
    const row = decode(encoded);
    expect(encodeDelegatedTaskLifecycle(decodeDelegatedTaskRow(row), row)).toStrictEqual(row);
  });

  it("preserves unrecognized rows, explicit optional keys and a disposed observer", () => {
    const variants: OrchestrationV2Subagent[] = [
      { ...running, workState: "paused" },
      {
        ...legacyTerminal,
        autoResumePending: false,
        cancelledRunId: undefined,
        completionDelivery: undefined,
      },
      { ...running, completionDelivery: { ...disposed, observedByRunId: parent } },
    ];
    for (const row of variants) {
      expect(encodeDelegatedTaskLifecycle(decodeDelegatedTaskRow(row), row)).toStrictEqual(row);
    }
    const malformed = variants[0]!;
    expect(encodeDelegatedTaskLifecycle(decodeDelegatedTaskRow(malformed), active)).toBe(malformed);
  });

  it("preserves W2 explicit and automatic resume JSON", () => {
    const evidence = {
      observedPauseRunId: child,
      cappedOutputDigest,
      remainingAutoContinuations: 2,
    };
    const paused = { ...decode(historical[0].row), ...evidence, autoResumePending: true } as const;
    const { workState: _workState, ...base } = paused;
    for (const automatic of [false, true]) {
      expectPayload({ _tag: "Resume", sourceRunId: child, automatic }, paused, paused, {
        ...base,
        status: "running",
        pause: { ...turnPause, remainingContinuations: 2 },
        autoResumePending: false,
        remainingAutoContinuations: automatic ? 1 : 2,
      });
    }
  });

  it("preserves W6 capped pause and restored timeout pause JSON", () => {
    const base = {
      ...running,
      observedPauseRunId: parent,
      cappedOutputDigest,
      remainingAutoContinuations: 2,
    };
    expectPayload(
      { _tag: "ChildPaused", cause: "turn_limit", pause: turnPause },
      base,
      base,
      {
        ...base,
        status: "waiting",
        workState: "paused",
        pause: turnPause,
        autoResumePending: true,
      },
      { madeProgress: true },
    );
    const resumed = {
      ...base,
      pause: { ...timeoutPause, remainingContinuations: 2 },
      autoResumePending: false,
    };
    expectPayload(
      { _tag: "ChildPaused", cause: "undelivered", occurrenceRunId: continuation },
      resumed,
      resumed,
      {
        ...base,
        status: "waiting",
        workState: "paused",
        pause: { ...timeoutPause, occurrenceRunId: continuation },
        autoResumePending: false,
      },
    );
    const marker = {
      ...base,
      cancelledRunId: child,
      cancellationReason: "execution_timeout",
    } as const;
    expectPayload(
      { _tag: "ChildPaused", cause: "execution_timeout", pause: timeoutPause },
      marker,
      marker,
      {
        ...base,
        status: "waiting",
        workState: "paused",
        pause: timeoutPause,
        autoResumePending: false,
      },
      { sourceOutcome: "interrupted" },
    );
  });

  it("preserves W7 settlement JSON and permits claiming in the same event", () => {
    const acknowledged = { state: "acknowledged", observedByRunId: parent } as const;
    const base = { ...running, completionDelivery: acknowledged, observedPauseRunId: child };
    const previous = { ...base, pause: timeoutPause, autoResumePending: false, cappedOutputDigest };
    expectPayload(
      { _tag: "ChildSettled", outcome: "completed", runId: continuation },
      previous,
      { ...base, completedAt: at },
      { ...base, status: "completed", completedAt: at },
    );
    expectPayload(
      { _tag: "ChildSettled", outcome: "completed", deliveryPlan: "claim" },
      running,
      { ...running, completedAt: at },
      {
        ...running,
        completedAt: at,
        status: "completed",
        completionDelivery: { state: "claimed", observedByRunId: null },
      },
    );
  });

  it("preserves W9 and W10 marker JSON, including a current versus historical pause", () => {
    for (const base of [running, { ...running, pause: timeoutPause, autoResumePending: false }]) {
      const marker = {
        ...base,
        cancelledRunId: child,
        cancellationReason: "execution_timeout",
      } as const;
      expectPayload({ _tag: "TimeoutMarkerCommitted", runId: child }, base, base, marker, {
        timeoutClaimed: true,
      });
      expectPayload({ _tag: "ExplicitCancel", stopRunId: child }, marker, marker, {
        ...base,
        cancelledRunId: child,
        completionDelivery: disposed,
      });
    }
    const paused = decode(historical[0].row);
    expectPayload({ _tag: "ExplicitCancel", stopRunId: child }, paused, paused, {
      ...paused,
      cancelledRunId: child,
      completionDelivery: disposed,
    });
  });

  it("preserves W11 and W12 immediate cancellation JSON, including capped output digest", () => {
    const base = {
      ...running,
      cappedOutputDigest,
      observedPauseRunId: continuation,
      remainingAutoContinuations: 2,
    };
    const paused = {
      ...base,
      status: "waiting",
      workState: "paused",
      pause: timeoutPause,
      autoResumePending: false,
    } as const;
    expectPayload(
      { _tag: "ExplicitCancel" },
      paused,
      { ...paused, completedAt: at },
      {
        ...base,
        status: "cancelled",
        completedAt: at,
        cancelledRunId: child,
        cancellationReason: "execution_timeout",
        completionDelivery: disposed,
      },
    );
    expectPayload(
      { _tag: "ExplicitCancel" },
      base,
      { ...base, completedAt: at },
      { ...base, status: "cancelled", completedAt: at, completionDelivery: disposed },
    );
  });

  it.each(["claim", "marker"] as const)(
    "settles a parent-stopped task after the timeout %s",
    (cut) => {
      const base = { ...running, completionDelivery: disposed };
      const previous =
        cut === "claim"
          ? base
          : { ...base, cancelledRunId: child, cancellationReason: "execution_timeout" as const };
      expectPayload(
        { _tag: "ChildSettled", outcome: "completed", runId: child },
        previous,
        { ...previous, completedAt: at },
        { ...base, status: "interrupted", completedAt: at },
        { timeoutClaimed: true, parentStoppingChild: true },
      );
    },
  );

  it("preserves W13 follow-up JSON with active pending delivery and the prior observation", () => {
    const followUp = { ...active, observedPauseRunId: continuation, cancelledRunId: undefined };
    const expected = {
      ...encode(active),
      observedPauseRunId: continuation,
      cancelledRunId: undefined,
    };
    expect(
      encode(encodeDelegatedTaskLifecycle(decodeDelegatedTaskRow(followUp), followUp)),
    ).toStrictEqual(expected);
    expect(encodeDelegatedTaskLifecycle(decodeDelegatedTaskRow(followUp), followUp)).toStrictEqual(
      followUp,
    );
  });
});

describe("delegated task lifecycle race decisions", () => {
  it("owes a delivered result again only when its wake was dropped unread", () => {
    const signal = { _tag: "Delivery", op: "droppedUnread", reserveAgain: false } as const;
    const delivery = (state: "acknowledged" | "claimed" | "delivered" | "disposed") => ({
      ...legacyTerminal,
      completionDelivery: { state, observedByRunId: null },
    });
    assert.deepEqual(decide(delivery("delivered"), signal).next.delivery, {
      _tag: "Owed",
      state: "pending",
      observedByRunId: null,
    });
    for (const state of ["acknowledged", "claimed", "disposed"] as const) {
      assert.equal(
        transitionDelegatedTask(decodeDelegatedTaskRow(delivery(state)), signal)._tag,
        "Unchanged",
      );
    }
  });

  it("offers a wake after auto-resume fails, and releases only a matching occurrence", () => {
    const paused = {
      ...decode(historical[0].row),
      pause: { ...turnPause, occurrenceRunId: continuation },
      remainingAutoContinuations: 2,
      autoResumePending: true,
    };
    expect(decide(paused, { _tag: "PauseReady" }).intents).toEqual([{ _tag: "TryAutoResume" }]);
    const failed = decide(paused, { _tag: "AutoResumeFailed" });
    expect(failed.intents).toEqual([{ _tag: "OfferPauseWake" }]);
    expect(failed.next).toMatchObject({
      _tag: "Paused",
      reason: "turn_limit",
      pause: { sourceRunId: child, occurrenceRunId: continuation },
      budget: { remainingAutoContinuations: 2, autoResumePending: false },
    });
    const recorded = encodeDelegatedTaskLifecycle(failed.next, paused);
    expect(recorded).toMatchObject({
      status: "waiting",
      workState: "paused",
      pause: { sourceRunId: child, occurrenceRunId: continuation, remainingContinuations: 3 },
      remainingAutoContinuations: 2,
      autoResumePending: false,
    });
    expect(decodeDelegatedTaskRow(recorded)).toStrictEqual(failed.next);
    // A persisted failure is final for the automatic path: recovery only offers the wake.
    expect(decide(recorded, { _tag: "PauseReady" }).intents).toEqual([{ _tag: "OfferPauseWake" }]);
    expect(
      transitionDelegatedTask(decodeDelegatedTaskRow(recorded), { _tag: "AutoResumeFailed" }),
    ).toEqual({ _tag: "Unchanged" });
    const release = {
      _tag: "PauseObservation",
      occurrenceRunId: continuation,
      release: true,
    } as const;
    expect(
      transitionDelegatedTask(decodeDelegatedTaskRow(paused), release, {
        observedPauseRunId: child,
      }),
    ).toEqual({ _tag: "Unchanged" });
    expect(decide(running, release, { observedPauseRunId: continuation }).intents).toEqual([
      { _tag: "UpdatePauseObservation", observedPauseRunId: undefined },
    ]);
  });

  it("caps refunds, lets a child Stop defeat a refund, and settles a rolled-back pause", () => {
    const resumed = decode(historical[9].row);
    const undelivered = {
      _tag: "ChildPaused",
      cause: "undelivered",
      occurrenceRunId: continuation,
    } as const;
    expect(
      transitionDelegatedTask(decodeDelegatedTaskRow(resumed), undelivered, {
        childInterrupted: true,
      }),
    ).toEqual({ _tag: "Unchanged" });
    expect(decide({ ...resumed, pause: timeoutPause }, undelivered).next).toMatchObject({
      _tag: "Paused",
      pause: { remainingContinuations: 3, occurrenceRunId: continuation },
    });
    expect(
      decide(decode(historical[0].row), {
        _tag: "ChildSettled",
        outcome: "cancelled",
        rolledBackBarrier: true,
      }).next,
    ).toMatchObject({
      _tag: "Settled",
      outcome: "interrupted",
    });
  });

  it("disarms derived and durable timeout claims, and rejects late refunds and markers after cancel", () => {
    const disarm = { _tag: "TimeoutDisarmed" } as const;
    expect(decide(running, disarm, { timeoutClaimed: true }).next).toEqual(
      decodeDelegatedTaskRow(running),
    );
    const stopping = {
      ...running,
      cancelledRunId: child,
      cancellationReason: "execution_timeout",
    } as const;
    expect(encodeDelegatedTaskLifecycle(decide(stopping, disarm).next, stopping)).toEqual(running);
    const cancelling = decide(stopping, { _tag: "ExplicitCancel", stopRunId: child }).next;
    expect(
      transitionDelegatedTask(
        cancelling,
        { _tag: "TimeoutMarkerCommitted", runId: child },
        { timeoutClaimed: true },
      ),
    ).toEqual({ _tag: "Unchanged" });
    expect(
      transitionDelegatedTask(cancelling, {
        _tag: "ChildPaused",
        cause: "undelivered",
        occurrenceRunId: continuation,
      }),
    ).toEqual({ _tag: "Unchanged" });
  });

  it("names why a Resume is refused, and a closed wave still wins", () => {
    const paused = decode(historical[0].row);
    const resume = (row: OrchestrationV2Subagent, automatic = false, guards?: Guards) =>
      transitionDelegatedTask(
        decodeDelegatedTaskRow(row),
        { _tag: "Resume", sourceRunId: child, automatic },
        guards,
      );
    const noSession = { ...paused, pause: { ...turnPause, canContinueInSession: false } };
    const exhausted = { ...paused, pause: { ...turnPause, remainingContinuations: 0 } };
    const closedWave = {
      _tag: "Rejected",
      reason: "The owning wave is stopping or has already settled.",
    };
    expect(resume(noSession)).toEqual({
      _tag: "Rejected",
      reason: "This pause left no resumable provider session.",
    });
    expect(resume({ ...paused, pause: { ...turnPause, requiredNativeSessionId: null } })).toEqual({
      _tag: "Rejected",
      reason: "This pause left no resumable provider session.",
    });
    expect(resume(exhausted)).toEqual({
      _tag: "Rejected",
      reason: "This task has used all 3 continuations.",
    });
    expect(
      resume({
        ...noSession,
        pause: { ...turnPause, canContinueInSession: false, remainingContinuations: 0 },
      }),
    ).toEqual({
      _tag: "Rejected",
      reason: "This pause left no resumable provider session.",
    });
    expect(resume(noSession, false, { waveClosed: true })).toEqual(closedWave);
    expect(resume(exhausted, false, { waveClosed: true })).toEqual(closedWave);
    const oldText = {
      _tag: "Rejected",
      reason: "This paused task cannot continue in its original session.",
    };
    expect(resume({ ...paused, autoResumePending: false }, true)).toEqual(oldText);
    expect(
      resume({ ...paused, autoResumePending: true, remainingAutoContinuations: 0 }, true),
    ).toEqual(oldText);
    expect(resume({ ...paused, pause: timeoutPause, autoResumePending: true }, true)).toEqual(
      oldText,
    );
    expect(
      resume({ ...paused, autoResumePending: true, remainingAutoContinuations: 2 }, true)._tag,
    ).toBe("Next");
  });
});

type Model = {
  readonly lifecycle: Lifecycle;
  readonly env: {
    readonly waveClosed: boolean;
    readonly timeoutClaimed: boolean;
    readonly pauseGeneration: 0 | 1;
  };
};

function* signals(model: Model): Iterable<readonly [DelegatedTaskSignal, Guards?]> {
  const { lifecycle: state, env } = model;
  const lastPause =
    state._tag === "Paused" ? state.pause : "lastPause" in state ? state.lastPause : null;
  const source = env.pauseGeneration === 0 ? child : continuation;
  const fresh = (pause: DelegatedTaskPause) => ({
    ...pause,
    sourceRunId: source,
    remainingContinuations: lastPause?.remainingContinuations ?? 3,
  });
  for (const status of ["idle", "pending", "waiting", "running"] as const) {
    yield [{ _tag: "SyncChild", status }];
  }
  yield [{ _tag: "Resume", sourceRunId: lastPause?.sourceRunId ?? source, automatic: false }];
  yield [{ _tag: "Resume", sourceRunId: lastPause?.sourceRunId ?? source, automatic: true }];
  yield [{ _tag: "TimeoutMarkerCommitted", runId: source }];
  yield [{ _tag: "TimeoutDisarmed" }];
  yield [{ _tag: "ExplicitCancel", stopRunId: source }];
  yield [{ _tag: "ExplicitCancel" }];
  yield [{ _tag: "ChildPaused", cause: "undelivered", occurrenceRunId: source }];
  yield [
    { _tag: "ChildPaused", cause: "undelivered", occurrenceRunId: source },
    { childInterrupted: true },
  ];
  yield [
    { _tag: "ChildPaused", cause: "turn_limit", pause: fresh(turnPause) },
    { madeProgress: true },
  ];
  yield [{ _tag: "ChildPaused", cause: "turn_limit", pause: fresh(turnPause) }];
  yield [
    {
      _tag: "ChildPaused",
      cause: "execution_timeout",
      pause: {
        ...fresh(timeoutPause),
        sourceRunId: state._tag === "StoppingForTimeout" ? state.cancelledRunId : source,
      },
    },
    { sourceOutcome: "interrupted" },
  ];
  yield [
    {
      _tag: "ChildSettled",
      runId:
        "cancelledRunId" in state && state.cancelledRunId !== null ? state.cancelledRunId : source,
      outcome: "completed",
    },
  ];
  yield [
    {
      _tag: "ChildSettled",
      outcome: "completed",
      deliveryPlan: "claim",
      runId:
        "cancelledRunId" in state && state.cancelledRunId !== null ? state.cancelledRunId : source,
    },
  ];
  yield [
    {
      _tag: "ChildSettled",
      runId: state._tag === "StoppingForTimeout" ? state.cancelledRunId : source,
      outcome: "completed",
    },
    { parentStoppingChild: true },
  ];
  for (const outcome of ["failed", "cancelled", "interrupted", "rolled_back"] as const) {
    yield [{ _tag: "ChildSettled", outcome }];
  }
  yield [{ _tag: "ChildSettled", outcome: "cancelled", rolledBackBarrier: true }];
  yield [{ _tag: "PauseReady" }];
  yield [{ _tag: "AutoResumeFailed" }];
  yield [
    { _tag: "PauseObservation", occurrenceRunId: source, release: true },
    { observedPauseRunId: source },
  ];
  yield [{ _tag: "Delivery", op: "claim" }];
  yield [{ _tag: "Delivery", op: "planPending" }];
  yield [{ _tag: "Delivery", op: "delivered" }];
  yield [{ _tag: "Delivery", op: "deliveryRunCancelled", reserveAgain: false }];
  yield [{ _tag: "Delivery", op: "deliveryRunCancelled", reserveAgain: true }];
  yield [{ _tag: "Delivery", op: "droppedUnread", reserveAgain: false }];
  yield [{ _tag: "Delivery", op: "droppedUnread", reserveAgain: true }];
  yield [{ _tag: "Delivery", op: "acknowledge", observedByRunId: parent }];
  yield [{ _tag: "Delivery", op: "dispose", observedByRunId: null }];
}

it("T2 checks the canonical lifecycle graph", () => {
  const queue: Model[] = [];
  const indices = new Map<string, number>();
  const serializedIndices = new Map<string, number>();
  const incomingEnvironment: number[][] = [];
  const incomingCancel: number[][] = [];
  const enqueue = (model: Model) => {
    // Most edges repeat a serialized model, so sort its keys only the first time.
    const serialized = JSON.stringify(model);
    let index = serializedIndices.get(serialized);
    if (index === undefined) {
      index = enqueueCanonical(model);
      serializedIndices.set(serialized, index);
    }
    return index;
  };
  const enqueueCanonical = (model: Model) => {
    const key = JSON.stringify(model, (_field, value: unknown) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
    });
    const known = indices.get(key);
    if (known !== undefined) return known;
    const index = queue.length;
    indices.set(key, index);
    queue.push(model);
    incomingEnvironment.push([]);
    incomingCancel.push([]);
    return index;
  };
  for (const row of [
    running,
    { ...running, remainingAutoContinuations: 2 },
    { ...running, completionDelivery: undefined },
    legacyTerminal,
    decode(historical[0].row),
  ]) {
    enqueue({
      lifecycle: decodeDelegatedTaskRow(row),
      env: { waveClosed: false, timeoutClaimed: false, pauseGeneration: 0 },
    });
  }
  const invalid = decodeDelegatedTaskRow({ ...running, workState: "paused" });
  assert.equal(invalid._tag, "Unrecognized");
  for (const [signal, guards] of signals({ lifecycle: invalid, env: queue[0]!.env })) {
    assert.equal(transitionDelegatedTask(invalid, signal, guards)._tag, "Rejected");
  }

  let nextEdges = 0;
  let decisions = 0;
  let environmentEdges = 0;
  const checkedLifecycles = new Set<string>();
  const pausedOrSettled: number[] = [];
  const settled: number[] = [];
  for (const [index, model] of queue.entries()) {
    const { lifecycle, env } = model;
    // The stored row does not depend on the environment, so check each lifecycle once.
    const serialized = JSON.stringify(lifecycle);
    if (!checkedLifecycles.has(serialized)) {
      checkedLifecycles.add(serialized);
      const row = encodeDelegatedTaskLifecycle(lifecycle, {
        ...running,
        completedAt: lifecycle._tag === "Settled" ? at : null,
      });
      assert.notEqual(lifecycle._tag, "Unrecognized");
      assert.deepEqual(auditDelegatedTaskLifecycle(row), []);
      assert.deepEqual(decodeDelegatedTaskRow(row), lifecycle);
      assert.ok((row.pause?.remainingContinuations ?? 0) <= 3);
      assert.ok((row.remainingAutoContinuations ?? 0) <= 2);
    }
    if (lifecycle._tag === "Paused" || lifecycle._tag === "Settled") pausedOrSettled.push(index);
    if (lifecycle._tag === "Settled") settled.push(index);

    if (!env.waveClosed) {
      environmentEdges++;
      incomingEnvironment[enqueue({ lifecycle, env: { ...env, waveClosed: true } })]!.push(index);
    }
    if (!env.timeoutClaimed && lifecycle._tag === "Active") {
      environmentEdges++;
      incomingEnvironment[enqueue({ lifecycle, env: { ...env, timeoutClaimed: true } })]!.push(
        index,
      );
    }

    for (const [signal, guards] of signals(model)) {
      decisions++;
      const result = transitionDelegatedTask(lifecycle, signal, { ...guards, ...env });
      assert.ok(
        result._tag === "Next" || result._tag === "Unchanged" || result._tag === "Rejected",
      );
      if (result._tag !== "Next") continue;
      nextEdges++;
      const { next, intents } = result;
      if (lifecycle._tag === "Settled") {
        assert.equal(next._tag, "Settled");
        assert.deepEqual({ ...next, delivery: lifecycle.delivery }, lifecycle);
      }
      if (lifecycle.delivery._tag !== "Unset") assert.notEqual(next.delivery._tag, "Unset");
      if (next._tag === "Settled" && next.delivery._tag === "Owed")
        assert.ok(intents.some((intent) => intent._tag === "PlanCompletionDelivery"));
      assert.equal(
        intents.filter((intent) => intent._tag === "GrantFreshTimeoutBudget").length,
        signal._tag === "Resume" &&
          !signal.automatic &&
          lifecycle._tag === "Paused" &&
          lifecycle.reason === "execution_timeout"
          ? 1
          : 0,
      );
      const enteredPause = next._tag === "Paused" && lifecycle._tag !== "Paused";
      const target = enqueue({
        lifecycle: next,
        env: {
          waveClosed: env.waveClosed,
          timeoutClaimed:
            next._tag === "StoppingForTimeout" ||
            (next._tag === "Active" && env.timeoutClaimed && signal._tag !== "TimeoutDisarmed"),
          pauseGeneration:
            enteredPause && env.pauseGeneration === 0 ? 1 : enteredPause ? 0 : env.pauseGeneration,
        },
      });
      const links = signal._tag === "ExplicitCancel" ? incomingCancel : incomingEnvironment;
      links[target]!.push(index);
    }
  }

  function canReach(targets: number[], incoming: number[][]) {
    const reached = new Set(targets);
    const work = [...targets];
    for (const target of work)
      for (const source of incoming[target]!) {
        if (reached.has(source)) continue;
        reached.add(source);
        work.push(source);
      }
    return reached.size;
  }
  expect(canReach(pausedOrSettled, incomingEnvironment)).toBe(queue.length);
  expect(canReach(settled, incomingCancel)).toBe(queue.length);
  expect({ states: queue.length, nextEdges, decisions, environmentEdges }).toEqual({
    states: 11_008,
    nextEdges: 127_875,
    decisions: 385_280,
    environmentEdges: 8_344,
  });
});
