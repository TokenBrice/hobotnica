import type { DelegatedTaskPause, OrchestrationV2Subagent, RunId } from "@hobotnica/contracts";
import type {
  WireDelegatedTaskPause,
  WireOrchestrationV2Subagent,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  auditDelegatedTaskLifecycle,
  historicalDelegatedTaskRows,
} from "@hobotnica/shared/testing/delegatedTaskLifecycleAudit";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import {
  decodeDelegatedTaskLifecycle,
  isDelegatedTaskLifecyclePaused,
} from "./delegatedTaskLifecycle.ts";

const historicalRows = historicalDelegatedTaskRows();
const paused = historicalRows[0].row;
const settled = historicalRows[8].row;
const active = historicalRows[9].row;
const turnLimitPause = historicalRows[0].expected.pause;

describe("decodeDelegatedTaskLifecycle", () => {
  it.each(historicalRows)("decodes $name", (sample) => {
    const lifecycle = decodeDelegatedTaskLifecycle(sample.row);
    const legacyCancellation = "legacyCancellation" in sample && sample.legacyCancellation;
    expect(lifecycle).toMatchObject(sample.expected);
    expect(isDelegatedTaskLifecyclePaused(lifecycle)).toBe(sample.row.workState === "paused");
    expect(auditDelegatedTaskLifecycle(sample.row, { legacyCancellation })).toEqual(
      legacyCancellation ? [{ rule: "L9", severity: "warning" }] : [],
    );
  });

  it.each([
    {
      name: "A1 paused without pause evidence",
      row: { ...settled, status: "waiting", completedAt: null, workState: "paused" },
      rules: ["L1"],
    },
    {
      name: "paused with an active status other than waiting",
      row: { ...paused, status: "running" },
      rules: ["L1"],
    },
    {
      name: "paused with a completion timestamp",
      row: { ...paused, completedAt: settled.completedAt },
      rules: ["L1"],
    },
    {
      name: "paused with a cancellation reason without a run",
      row: { ...paused, cancellationReason: "execution_timeout" },
      rules: ["L2", "L3"],
    },
    {
      name: "A2 active with a cancellation reason without a run",
      row: { ...active, cancellationReason: "execution_timeout" },
      rules: ["L3"],
    },
    {
      name: "paused with an in-flight timeout Stop",
      row: { ...paused, cancelledRunId: "child-run", cancellationReason: "execution_timeout" },
      rules: ["paused_timeout_stop"],
    },
    {
      name: "A8 settled with a cancellation reason outside cancelled",
      row: { ...settled, cancellationReason: "execution_timeout" },
      rules: ["L4"],
    },
    {
      name: "settled with workState",
      row: { ...settled, workState: "paused" },
      rules: ["L1", "L5"],
    },
    {
      name: "settled with retained pause",
      row: { ...settled, pause: turnLimitPause },
      rules: ["L5"],
    },
    {
      name: "settled with pending auto-resume",
      row: { ...settled, autoResumePending: true },
      rules: ["L5"],
    },
  ] as const)("preserves the raw row for $name", ({ row, rules }) => {
    const lifecycle = decodeDelegatedTaskLifecycle(row);
    expect(lifecycle).toMatchObject({ _tag: "Unrecognized", problems: rules });
    if (lifecycle._tag === "Unrecognized") expect(lifecycle.raw).toBe(row);
    expect(isDelegatedTaskLifecyclePaused(lifecycle)).toBe(false);
    expect(auditDelegatedTaskLifecycle(row)).toEqual(
      expect.arrayContaining(rules.map((rule) => ({ rule, severity: "error" }))),
    );
  });

  it("retains the last pause during cancellation or a timeout stop on a resumed run", () => {
    const cancelling = {
      ...active,
      cancelledRunId: "child-run-2",
      completionDelivery: { state: "disposed", observedByRunId: "parent-run-2" },
    } satisfies WireOrchestrationV2Subagent;
    const lifecycle = decodeDelegatedTaskLifecycle(cancelling);
    expect(lifecycle).toStrictEqual({
      _tag: "Cancelling",
      status: "running",
      cancelledRunId: "child-run-2",
      wasPaused: false,
      lastPause: active.pause,
      delivery: { _tag: "Disposed", observedByRunId: "parent-run-2" },
      budget: { autoResumePending: false },
    });
    expect(isDelegatedTaskLifecyclePaused(lifecycle)).toBe(false);
    expect(auditDelegatedTaskLifecycle(cancelling)).toEqual([]);
    expect(
      decodeDelegatedTaskLifecycle({
        ...active,
        cancelledRunId: "child-run-2",
        cancellationReason: "execution_timeout",
      }),
    ).toMatchObject({ _tag: "StoppingForTimeout", lastPause: active.pause });
  });

  it("preserves omitted, false and true auto-resume flags", () => {
    expect(decodeDelegatedTaskLifecycle(paused).budget).toStrictEqual({});
    expect(
      decodeDelegatedTaskLifecycle({ ...settled, autoResumePending: false }).budget,
    ).toStrictEqual({
      autoResumePending: false,
    });
    const autoResume = { ...paused, autoResumePending: true, remainingAutoContinuations: 2 };
    expect(decodeDelegatedTaskLifecycle(autoResume).budget).toStrictEqual({
      autoResumePending: true,
      remainingAutoContinuations: 2,
    });
    expect(auditDelegatedTaskLifecycle(autoResume)).toEqual([]);
  });

  it("retains both cancellation fields on a settled timeout", () => {
    expect(
      decodeDelegatedTaskLifecycle({
        ...settled,
        status: "cancelled",
        cancellationReason: "execution_timeout",
        cancelledRunId: "child-run-1",
      }),
    ).toStrictEqual({
      _tag: "Settled",
      outcome: "cancelled",
      cancellationReason: "execution_timeout",
      cancelledRunId: "child-run-1",
      delivery: { _tag: "Unset" },
      budget: {},
    });
  });

  it("infers branded server values and plain wire values", () => {
    const serverType = expectTypeOf((row: OrchestrationV2Subagent) =>
      decodeDelegatedTaskLifecycle(row),
    ).returns;
    serverType
      .extract<{ _tag: "StoppingForTimeout" }>()
      .toHaveProperty("cancelledRunId")
      .toEqualTypeOf<RunId>();
    serverType
      .extract<{ _tag: "Paused" }>()
      .toHaveProperty("pause")
      .toEqualTypeOf<DelegatedTaskPause>();
    serverType
      .toHaveProperty("delivery")
      .extract<{ _tag: "Disposed" }>()
      .toHaveProperty("observedByRunId")
      .toEqualTypeOf<RunId | null>();

    const wireType = expectTypeOf((row: WireOrchestrationV2Subagent) =>
      decodeDelegatedTaskLifecycle(row),
    ).returns;
    wireType
      .extract<{ _tag: "StoppingForTimeout" }>()
      .toHaveProperty("cancelledRunId")
      .toEqualTypeOf<string>();
    wireType
      .extract<{ _tag: "Paused" }>()
      .toHaveProperty("pause")
      .toEqualTypeOf<WireDelegatedTaskPause>();
  });
});

describe("auditDelegatedTaskLifecycle", () => {
  it.each([
    ["pending", "Owed"],
    ["acknowledged", "Handed"],
    ["disposed", "Disposed"],
    ["claimed", "Owed"],
    ["delivered", "Handed"],
  ] as const)("audits %s delivery on active, paused and settled rows", (state, tag) => {
    const completionDelivery = { state, observedByRunId: "parent-run-2" };
    const expected =
      state === "claimed" || state === "delivered" ? [{ rule: "L7", severity: "error" }] : [];
    for (const row of [active, paused, settled]) {
      const withDelivery = { ...row, completionDelivery };
      expect(decodeDelegatedTaskLifecycle(withDelivery).delivery).toStrictEqual({
        _tag: tag,
        ...(state === "disposed" ? {} : { state }),
        observedByRunId: "parent-run-2",
      });
      expect(auditDelegatedTaskLifecycle(withDelivery)).toEqual(row === settled ? [] : expected);
    }
  });

  it.each([
    { pause: { ...turnLimitPause, reason: "execution_timeout" } },
    { pause: { ...turnLimitPause, canContinueInSession: false } },
    { pause: { ...turnLimitPause, remainingContinuations: 0 } },
    { remainingAutoContinuations: 0 },
  ] as const)("requires usable turn-limit continuation and budget (L6) for %j", (overrides) => {
    expect(
      auditDelegatedTaskLifecycle({
        ...paused,
        autoResumePending: true,
        remainingAutoContinuations: 1,
        ...overrides,
      }),
    ).toEqual([{ rule: "L6", severity: "error" }]);
  });

  it("requires disposed delivery for a modern cancellation marker (L9)", () => {
    expect(auditDelegatedTaskLifecycle(historicalRows[1].row)).toEqual([
      { rule: "L9", severity: "error" },
    ]);
  });

  it.each([
    { pause: { ...turnLimitPause, remainingContinuations: 4 } },
    { remainingAutoContinuations: 3 },
  ])("audits the upper continuation limits (L10) for %j", (overrides) => {
    expect(auditDelegatedTaskLifecycle({ ...paused, ...overrides })).toEqual([
      { rule: "L10", severity: "error" },
    ]);
  });
});
