import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2RuntimeRequest,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { getT, setLanguage } from "../i18n/index.ts";

import {
  T0,
  T0_MS,
  makeChildShell,
  makeProject,
  makeTelemetryEntry,
  makeThreadShell,
} from "../testUtils/cockpitDataFixtures.ts";
import { deriveAttentionInbox } from "./attentionInbox.ts";
import {
  formatFlatlineDuration,
  formatSeatWaitState,
  resolveSeatFlatlineDeadlineMs,
  resolveSeatWaitState,
} from "./seatWaitState.ts";
import { createInitialShellState, type ShellState } from "./shellReducer.ts";
import {
  checkStalledSeatSteer,
  classifyApprovalStrike,
  countTriageCategories,
  deriveStalledSeats,
  deriveTrayProvenance,
  deriveTriageBlastRadius,
  fingerprintApprovalStrikes,
  groupCommandApprovalBatches,
  matchesTriageCategory,
  requiresBatchConfirm,
  trayCardKeyOfRow,
} from "./triageBlastRadius.ts";
import { trayCardKey, type ApprovalStrikeCandidate } from "./approvalResolution.ts";

type PendingKind = NonNullable<WireOrchestrationV2ThreadShell["pendingOperatorActions"]>[number];

function pending(kind: PendingKind["kind"], id: string, createdAt = T0): PendingKind {
  return { kind, id, summary: `${kind} ${id}`, createdAt };
}

function makeShell(threads: ReadonlyArray<WireOrchestrationV2ThreadShell>): ShellState {
  return {
    ...createInitialShellState(),
    synchronized: true,
    projectsById: { "proj-1": makeProject({ title: "Hobotnica" }) },
    threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
  };
}

const ROOT = makeThreadShell("thread-1", {
  title: "Ship Synaptic",
  branch: "feat/synaptic",
  worktreePath: null,
  pendingOperatorActions: [pending("approval", "req-approval"), pending("question", "req-q")],
  pendingOperatorActionCount: 2,
});

const SEAT = makeChildShell("child-1", {
  title: "Seat · Audit",
  branch: "seat/audit",
  worktreePath: "/home/dev/.local/share/hobotnica/worktrees/child-abc123/",
  pendingOperatorActions: [
    pending("secret", "req-secret", "2026-11-27T10:01:00.000Z"),
    pending("paused_task", "pause-1", "2026-11-27T10:02:00.000Z"),
  ],
  pendingOperatorActionCount: 2,
});

const SHELL = makeShell([ROOT, SEAT]);
const ROWS = deriveAttentionInbox(SHELL);
const rowOf = (kind: PendingKind["kind"]) => {
  const row = ROWS.find((candidate) => candidate.action?.kind === kind);
  if (!row) throw new Error(`missing ${kind} row`);
  return row;
};

describe("deriveTriageBlastRadius", () => {
  it("reports the main checkout for a root orchestrator without a worktree", () => {
    const summary = deriveTriageBlastRadius(rowOf("approval"), SHELL);
    expect(summary).toMatchObject({
      scopeLabel: "MAIN CHECKOUT",
      scopeDetail: "Primary workspace checkout",
      scopeTone: "gold",
      originLabel: "ROOT ORCHESTRATOR",
      originDetail: "Ship Synaptic · claudeAgent / claude-opus-4-6",
      policyLabel: "SUPERVISED GATE",
    });
    expect(summary.securitySeals).toContain("RUNS IN MAIN CHECKOUT");
    expect(summary.provenancePath).toEqual(["Hobotnica", "Ship Synaptic", "feat/synaptic"]);
  });

  it("reports an isolated worktree and subagent provenance for a delegated seat", () => {
    const summary = deriveTriageBlastRadius(rowOf("secret"), SHELL);
    expect(summary).toMatchObject({
      scopeLabel: "ISOLATED WORKTREE",
      scopeDetail: "child-abc123",
      scopeTone: "mint",
      originLabel: "SUBAGENT SEAT",
      originDetail: "Seat · Audit · codex / gpt-6.2-astra",
    });
    expect(summary.provenancePath).toEqual([
      "Hobotnica",
      "Ship Synaptic",
      "Seat · Audit",
      "seat/audit",
    ]);
  });

  it("seals secret requests with the zero-leak delivery guarantees", () => {
    const summary = deriveTriageBlastRadius(rowOf("secret"), SHELL);
    expect(summary.policyLabel).toBe("0600 TMPFS · ZERO-LEAK");
    expect(summary.securitySeals).toEqual([
      "DELIVERY: 0600 TMPFS FILE",
      "REDACTED FROM LOGS & EVENTS",
      "THREAD-BOUND HMAC",
    ]);
  });

  it("labels questions and paused seats with their own policies", () => {
    expect(deriveTriageBlastRadius(rowOf("question"), SHELL).policyLabel).toBe(
      "OPERATOR CLARIFICATION",
    );
    expect(deriveTriageBlastRadius(rowOf("paused_task"), SHELL).policyLabel).toBe(
      "TURN / SEAT LIMIT",
    );
  });

  it("keeps the orchestrator in the path of a paused seat that is its own destination", () => {
    const row = rowOf("paused_task");
    expect(row.destination).toBe("child-1");
    expect(deriveTriageBlastRadius(row, SHELL).provenancePath).toEqual([
      "Hobotnica",
      "Ship Synaptic",
      "Seat · Audit",
      "seat/audit",
    ]);
  });

  it("collapses repeated breadcrumb labels", () => {
    const echo = makeThreadShell("thread-echo", {
      title: "Hobotnica",
      branch: "main",
      pendingOperatorActions: [pending("approval", "req-echo")],
      pendingOperatorActionCount: 1,
    });
    const shell = makeShell([echo]);
    const [row] = deriveAttentionInbox(shell);
    expect(deriveTriageBlastRadius(row!, shell).provenancePath).toEqual(["Hobotnica", "main"]);
  });

  it("falls back to the worktree folder when a thread has no branch", () => {
    const loose = makeThreadShell("thread-2", {
      title: "Loose",
      branch: null,
      worktreePath: "C:\\work\\trees\\loose-tree",
      pendingOperatorActions: [pending("approval", "req-2")],
      pendingOperatorActionCount: 1,
    });
    const shell = makeShell([loose]);
    const [row] = deriveAttentionInbox(shell);
    const summary = deriveTriageBlastRadius(row!, shell);
    expect(summary.scopeDetail).toBe("loose-tree");
    expect(summary.provenancePath).toEqual(["Hobotnica", "Loose", "loose-tree"]);
  });
});

describe("matchesTriageCategory", () => {
  it("filters rows by action kind and keeps every row under all", () => {
    expect(ROWS.filter((row) => matchesTriageCategory(row, "all"))).toHaveLength(ROWS.length);
    for (const kind of ["approval", "secret", "question", "paused_task"] as const) {
      const matched = ROWS.filter((row) => matchesTriageCategory(row, kind));
      expect(matched.map((row) => row.action?.kind)).toEqual([kind]);
    }
  });

  it("keeps overflow rows without an action only under all", () => {
    const overflow = makeThreadShell("thread-3", { pendingOperatorActionCount: 2 });
    const shell = makeShell([overflow]);
    const rows = deriveAttentionInbox(shell);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.action).toBeNull();
    expect(matchesTriageCategory(rows[0]!, "all")).toBe(true);
    expect(matchesTriageCategory(rows[0]!, "approval")).toBe(false);
    expect(deriveTriageBlastRadius(rows[0]!, shell).policyLabel).toBe("OPERATOR QUEUE");
  });

  it("counts rows per category and folds stalled seats into all", () => {
    expect(countTriageCategories(ROWS)).toEqual({
      all: 4,
      approval: 1,
      secret: 1,
      question: 1,
      paused_task: 1,
      stalled: 0,
    });
    expect(countTriageCategories(ROWS, 2)).toMatchObject({ all: 6, stalled: 2 });
  });

  it("never matches an inbox row under the stalled category", () => {
    expect(ROWS.filter((row) => matchesTriageCategory(row, "stalled"))).toEqual([]);
  });
});

describe("blast scope and tray provenance", () => {
  it("lights the perimeter the seat can actually reach", () => {
    expect(deriveTriageBlastRadius(rowOf("approval"), SHELL).blastScope).toBe("full-access");
    const guarded = makeShell([
      makeThreadShell("thread-1", { ...ROOT, runtimeMode: "approval-required" }),
      makeChildShell("child-1", { ...SEAT, runtimeMode: "auto" }),
    ]);
    const rows = deriveAttentionInbox(guarded);
    const scopeOf = (kind: PendingKind["kind"]) =>
      deriveTriageBlastRadius(
        rows.find((row) => row.action?.kind === kind)!,
        guarded,
      ).blastScope;
    expect(scopeOf("approval")).toBe("main");
    expect(scopeOf("secret")).toBe("worktree");
  });

  it("derives a compact project, seat and checkout line for a tray card", () => {
    expect(deriveTrayProvenance(SHELL, "child-1", "secret", "req-secret", T0)).toEqual({
      project: "Hobotnica",
      seat: "Seat · Audit",
      checkout: "ISOLATED WORKTREE",
    });
    expect(deriveTrayProvenance(SHELL, "thread-1", "approval", "req-approval", T0)).toEqual({
      project: "Hobotnica",
      seat: "ROOT",
      checkout: "MAIN CHECKOUT",
    });
    expect(deriveTrayProvenance(SHELL, "missing", "approval", "req", T0)).toBeNull();
  });
});

describe("tray card keys", () => {
  it("names the same card from a triage row and from the tray", () => {
    expect(trayCardKeyOfRow(rowOf("approval"))).toBe(
      trayCardKey({ kind: "approval", threadId: "thread-1", requestId: "req-approval" }),
    );
    expect(trayCardKeyOfRow(rowOf("secret"))).toBe(
      trayCardKey({ kind: "secret", threadId: "child-1", requestId: "req-secret" }),
    );
    expect(trayCardKeyOfRow(rowOf("paused_task"))).toBe(
      trayCardKey({ kind: "paused", subagentId: "pause-1" }),
    );
    expect(trayCardKeyOfRow({ ...rowOf("approval"), action: null })).toBeNull();
    expect(
      trayCardKey({ kind: "approval", threadId: "thread-1", requestId: "req-approval" }),
    ).not.toBe(trayCardKey({ kind: "approval", threadId: "child-1", requestId: "req-approval" }));
  });
});

describe("seat wait state", () => {
  const NOW = T0_MS + 10 * 60_000;

  it("explains silence with background tasks, thread waits, or active subagents before calling a flatline", () => {
    const silent = { lastTurnActivityAtMs: NOW - 9 * 60_000 };
    expect(
      resolveSeatWaitState(
        { ...silent, pendingBackgroundTasks: 2, blockedOnThreadWait: true },
        true,
        NOW,
      ),
    ).toEqual({ kind: "background", count: 2 });
    expect(resolveSeatWaitState({ ...silent, blockedOnThreadWait: true }, true, NOW)).toEqual({
      kind: "thread_wait",
    });
    expect(resolveSeatWaitState({ ...silent, activeSubagentCount: 2 }, true, NOW)).toBeNull();
    expect(resolveSeatWaitState({ ...silent, awaitingAdmission: true }, true, NOW)).toBeNull();
    expect(resolveSeatWaitState(silent, true, NOW)).toEqual({
      kind: "flatline",
      flatlineMs: 9 * 60_000,
    });
    expect(resolveSeatWaitState(silent, false, NOW)).toBeNull();
  });

  it("flatlines at 5 minutes for unexplained silence and 15 minutes while a tool or command runs", () => {
    const thinkingAt = (silentMs: number) =>
      resolveSeatWaitState({ lastTurnActivityAtMs: NOW - silentMs, phase: "thinking" }, true, NOW);
    expect(thinkingAt(5 * 60_000 - 1)).toBeNull();
    expect(thinkingAt(5 * 60_000)).toEqual({ kind: "flatline", flatlineMs: 5 * 60_000 });
    expect(resolveSeatWaitState({ lastTurnActivityAtMs: null }, true, NOW)).toBeNull();

    const toolAt = (silentMs: number) =>
      resolveSeatWaitState(
        {
          lastTurnActivityAtMs: NOW - silentMs,
          phase: "tool_running",
          activeToolName: "command_execution",
        },
        true,
        NOW,
      );
    expect(toolAt(5 * 60_000)).toBeNull();
    expect(toolAt(15 * 60_000 - 1)).toBeNull();
    expect(toolAt(15 * 60_000)).toEqual({ kind: "flatline", flatlineMs: 15 * 60_000 });

    // An active tool name keeps the longer budget even if a brief thought flipped phase to thinking.
    expect(
      resolveSeatWaitState(
        {
          lastTurnActivityAtMs: NOW - 10 * 60_000,
          phase: "thinking",
          activeToolName: "command_execution",
        },
        true,
        NOW,
      ),
    ).toBeNull();

    expect(
      resolveSeatFlatlineDeadlineMs({ lastTurnActivityAtMs: NOW, phase: "thinking" }, true),
    ).toBe(NOW + 5 * 60_000);
    expect(
      resolveSeatFlatlineDeadlineMs(
        { lastTurnActivityAtMs: NOW, phase: "tool_running", activeToolName: "command_execution" },
        true,
      ),
    ).toBe(NOW + 15 * 60_000);
    expect(
      resolveSeatFlatlineDeadlineMs({ lastTurnActivityAtMs: NOW, pendingBackgroundTasks: 1 }, true),
    ).toBeNull();
    expect(
      resolveSeatFlatlineDeadlineMs({ lastTurnActivityAtMs: NOW, activeSubagentCount: 1 }, true),
    ).toBeNull();
  });

  it("formats stamps for operators", () => {
    expect(formatSeatWaitState({ kind: "background", count: 1 })).toBe("⧗ WAITING · 1 BG TASK");
    expect(formatSeatWaitState({ kind: "background", count: 3 })).toBe("⧗ WAITING · 3 BG TASKS");
    expect(formatSeatWaitState({ kind: "thread_wait" })).toBe("⧗ THREAD WAIT");
    expect(formatSeatWaitState({ kind: "flatline", flatlineMs: 4 * 60_000 + 59_000 })).toBe(
      "FLATLINE 4m",
    );
    expect(formatFlatlineDuration(125 * 60_000)).toBe("2h 05m");
  });
});

describe("deriveStalledSeats", () => {
  const NOW = T0_MS + 30 * 60_000;
  const seat = (key: string, overrides: Partial<WireSubagentTelemetryEntry> = {}) =>
    makeTelemetryEntry({
      key,
      subagentId: `sub-${key}`,
      owningThreadId: "thread-1",
      childThreadId: key,
      lastTurnActivityAtMs: NOW - 5 * 60_000,
      ...overrides,
    });

  it("surfaces running seats silent past the threshold and skips tool runs under 15m, waiting, gated or settled seats", () => {
    const telemetryByKey = Object.fromEntries(
      [
        seat("hung", { title: "Hung seat", lastTurnActivityAtMs: NOW - 6 * 60_000 }),
        seat("hung-later", { title: "Later hung" }),
        seat("hung-tool", {
          title: "Stuck command",
          phase: "tool_running",
          activeToolName: "command_execution",
          lastTurnActivityAtMs: NOW - 16 * 60_000,
        }),
        seat("running-tests", {
          title: "Running tests",
          phase: "tool_running",
          activeToolName: "command_execution",
          lastTurnActivityAtMs: NOW - 8 * 60_000,
        }),
        seat("fresh", { lastTurnActivityAtMs: NOW - 4 * 60_000 }),
        seat("bg"),
        seat("waiting"),
        seat("sub-wait", { lastTurnActivityAtMs: NOW - 10 * 60_000 }),
        seat("gated", { phase: "awaiting_approval" }),
        seat("asking", {
          pendingActions: [
            {
              kind: "approval",
              summary: "Approve",
              targetThreadId: "asking",
              audience: "operator",
              awaitingSinceMs: NOW,
            },
          ],
        }),
        seat("done", { phase: "completed", completedAtMs: NOW - 60_000 }),
        seat("paused", { workState: "paused" }),
        (({ lastTurnActivityAtMs: _omitted, ...entry }) => entry)(seat("silent-forever")),
        seat("root", { origin: "root" }),
      ].map((entry) => [entry.key, entry]),
    );
    const threadsById = {
      bg: makeChildShell("bg", {
        pendingBackgroundTasks: [{ kind: "background_task", taskId: "bg-1", command: "vp test" }],
      }),
      waiting: makeChildShell("waiting", { blockedOnThreadWait: true }),
      "sub-wait": makeChildShell("sub-wait", { activeSubagentCount: 1 }),
    };
    const stalled = deriveStalledSeats({ telemetryByKey, threadsById, nowMs: NOW });
    expect(stalled.map((entry) => [entry.key, entry.title, entry.flatlineMs])).toEqual([
      ["hung-tool", "Stuck command", 16 * 60_000],
      ["hung", "Hung seat", 6 * 60_000],
      ["hung-later", "Later hung", 5 * 60_000],
    ]);
  });

  it("rechecks the live child run before a steer and fails closed on stale telemetry", () => {
    const telemetryByKey = { hung: seat("hung") };
    const live = makeChildShell("hung", { activeRunId: "child-run-1" });
    const [stalled] = deriveStalledSeats({
      telemetryByKey,
      threadsById: { hung: live },
      nowMs: NOW,
    });
    expect(stalled?.childRunId).toBe("child-run-1");
    const check = (
      threads: Record<string, WireOrchestrationV2ThreadShell>,
      telemetry: Record<string, WireSubagentTelemetryEntry> = telemetryByKey,
    ) => checkStalledSeatSteer(stalled!, { telemetryByKey: telemetry, threadsById: threads });

    expect(check({ hung: live })).toEqual({ ok: true, runId: "child-run-1" });
    // Telemetry still says running, but the child shell already went idle.
    expect(check({ hung: makeChildShell("hung", { activeRunId: null }) })).toEqual({
      ok: false,
      reason: "idle",
    });
    expect(check({})).toEqual({ ok: false, reason: "idle" });
    expect(check({ hung: makeChildShell("hung", { activeRunId: "child-run-2" }) })).toEqual({
      ok: false,
      reason: "run_changed",
    });
    expect(
      check({
        hung: makeChildShell("hung", {
          activeRunId: "child-run-1",
          pendingBackgroundTasks: [{ kind: "background_task", taskId: "bg-1" }],
        }),
      }),
    ).toEqual({ ok: false, reason: "waiting" });
    expect(
      check({
        hung: makeChildShell("hung", { activeRunId: "child-run-1", blockedOnThreadWait: true }),
      }),
    ).toEqual({ ok: false, reason: "waiting" });
    expect(
      check({
        hung: makeChildShell("hung", { activeRunId: "child-run-1", activeSubagentCount: 1 }),
      }),
    ).toEqual({ ok: false, reason: "waiting" });
    expect(check({ hung: live }, {})).toEqual({ ok: false, reason: "settled" });
    expect(
      check({ hung: live }, { hung: seat("hung", { phase: "completed", completedAtMs: NOW }) }),
    ).toEqual({ ok: false, reason: "settled" });
  });
});

function approvalItem(
  requestId: string,
  overrides: Partial<WireOrchestrationV2ApprovalRequestTurnItem> = {},
): WireOrchestrationV2ApprovalRequestTurnItem {
  return {
    id: `item-${requestId}`,
    type: "approval_request",
    threadId: "thread-1",
    runId: "run-1",
    nodeId: "node-1",
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "waiting",
    title: "Run command",
    startedAt: T0,
    completedAt: null,
    updatedAt: T0,
    requestId,
    requestKind: "command",
    prompt: "vp test run apps/cockpit",
    ...overrides,
  };
}

function candidate(
  requestId: string,
  overrides: Partial<WireOrchestrationV2ApprovalRequestTurnItem> | null = {},
): ApprovalStrikeCandidate {
  return {
    key: `row:${requestId}`,
    threadId: "thread-1",
    requestId,
    item: overrides === null ? null : approvalItem(requestId, overrides),
    request: runtimeRequest(requestId),
  };
}

function runtimeRequest(
  id: string,
  overrides: Partial<WireOrchestrationV2RuntimeRequest> = {},
): WireOrchestrationV2RuntimeRequest {
  return {
    id,
    nodeId: "node-1",
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status: "pending",
    responseCapability: { type: "live", providerSessionId: "sess-1" },
    createdAt: T0,
    resolvedAt: null,
    ...overrides,
  };
}

/** A Codex approval: the only driver whose prompt states the full command and where it runs. */
function codexCandidate(
  requestId: string,
  command: string,
  cwd = "/repo",
): ApprovalStrikeCandidate {
  return {
    ...candidate(requestId, { prompt: `${command}\ncwd ${cwd}` }),
    request: runtimeRequest(requestId, {
      nativeRequestRef: { driver: "codex", nativeId: requestId, strength: "strong" },
    }),
  };
}

describe("approval strike safety", () => {
  it("only lets a loaded, unescalated, warning-free single-turn approval through", () => {
    expect(classifyApprovalStrike(candidate("req-1"))).toEqual({
      safe: true,
      requestId: "req-1",
      command: "vp test run apps/cockpit",
    });
    expect(classifyApprovalStrike(candidate("req-1", null))).toEqual({
      safe: false,
      reason: "unverified",
    });
    expect(
      classifyApprovalStrike({ ...candidate("req-1"), item: approvalItem("req-other") }),
    ).toEqual({ safe: false, reason: "unverified" });
    expect(
      classifyApprovalStrike({
        ...candidate("turn-item:runtime-request:req-1"),
        item: approvalItem("turn-item:runtime-request:req-1"),
      }),
    ).toEqual({ safe: false, reason: "unverified" });
    expect(classifyApprovalStrike(candidate("req-1", { status: "completed" }))).toEqual({
      safe: false,
      reason: "resolved",
    });
    expect(classifyApprovalStrike(candidate("req-1", { fullAccessOverride: "ask_rule" }))).toEqual({
      safe: false,
      reason: "escalated",
    });
    expect(
      classifyApprovalStrike(
        candidate("req-1", { pushHooks: { branch: "main", files: [], commands: [] } }),
      ),
    ).toEqual({ safe: false, reason: "escalated" });
    expect(
      classifyApprovalStrike(
        candidate("req-1", {
          options: [
            { decision: "accept", label: "Approve" },
            { decision: "acceptForSession", label: "Session", warning: "Grants every command" },
          ],
        }),
      ),
    ).toEqual({ safe: false, reason: "warned" });
    expect(
      classifyApprovalStrike(
        candidate("req-1", {
          options: [
            { decision: "acceptAlways", label: "Always" },
            { decision: "decline", label: "Deny" },
          ],
        }),
      ),
    ).toEqual({ safe: false, reason: "no_accept" });
  });

  it("holds back everything the palette would not approve inline", () => {
    const withRequest = (request: WireOrchestrationV2RuntimeRequest | null) =>
      classifyApprovalStrike({ ...candidate("req-1"), request });
    expect(withRequest(null)).toEqual({ safe: false, reason: "unverified" });
    expect(withRequest(runtimeRequest("req-1", { status: "resolved" }))).toEqual({
      safe: false,
      reason: "resolved",
    });
    expect(withRequest(runtimeRequest("req-1", { kind: "permission" }))).toEqual({
      safe: false,
      reason: "manual",
    });
    expect(
      withRequest(runtimeRequest("req-1", { responseCapability: { type: "message" } })),
    ).toEqual({ safe: false, reason: "manual" });
    for (const overrides of [
      { requestKind: "mcp-elicitation" as const },
      { options: [{ decision: "accept" as const, label: "Approve" }] },
    ]) {
      expect(classifyApprovalStrike(candidate("req-1", overrides))).toEqual({
        safe: false,
        reason: "manual",
      });
    }
  });

  it("never calls the same command in two projects' main checkouts identical", () => {
    const inProject = (requestId: string, projectId: string) => ({
      ...codexCandidate(requestId, "vp test run"),
      projectId,
      checkout: null,
    });
    const kinds = (second: string) =>
      groupCommandApprovalBatches([inProject("req-1", "proj-1"), inProject("req-2", second)]).map(
        (batch) => batch.kind,
      );
    expect(kinds("proj-1")).toEqual(["identical"]);
    expect(kinds("proj-2")).toEqual(["discovery"]);
  });

  it("normalizes command prefixes past env assignments and a cd hop when grouping", () => {
    const grouped = groupCommandApprovalBatches([
      candidate("req-1", { prompt: "  vp   test run x.ts " }),
      candidate("req-2", { prompt: "CI=1 TMPDIR=/tmp vp test run y.ts" }),
      candidate("req-3", { prompt: "cd apps/cockpit && pnpm lint --fix" }),
      candidate("req-4", { prompt: "pnpm lint src" }),
      candidate("req-5", { prompt: "   " }),
    ]);
    expect(grouped.map((batch) => batch.prefix)).toEqual(["pnpm lint", "vp test"]);
  });

  it("groups safe command approvals by prefix and never puts escalations, warnings or other kinds in a group", () => {
    const batches = groupCommandApprovalBatches([
      candidate("req-a", { prompt: "vp test run a.test.ts" }),
      candidate("req-b", { prompt: "vp test run b.test.ts" }),
      candidate("req-c", { prompt: "CI=1 vp test run c.test.ts" }),
      candidate("req-d", { prompt: "vp test" }),
      candidate("req-warned", {
        prompt: "vp test run d.test.ts",
        options: [{ decision: "accept", label: "Approve", warning: "Touches main" }],
      }),
      candidate("req-full", { prompt: "vp test run e.test.ts", fullAccessOverride: "ask_rule" }),
      candidate("req-hooks", {
        prompt: "vp test run f.test.ts",
        pushHooks: { branch: "main", files: [], commands: [] },
      }),
      candidate("req-always", {
        prompt: "vp test run g.test.ts",
        options: [{ decision: "acceptAlways", label: "Always" }],
      }),
      candidate("req-unloaded", null),
      candidate("req-edit", { requestKind: "file-change", prompt: "vp test run h.test.ts" }),
      candidate("req-lone", { prompt: "git status" }),
      { ...candidate("req-a", { prompt: "vp test run a.test.ts" }), key: "row:dup" },
    ]);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.prefix).toBe("vp test");
    // Four different commands share a prefix: a review group, never a one-click batch.
    expect(batches[0]!.kind).toBe("discovery");
    expect(batches[0]!.label).toBe("◇ 4 SIMILAR · vp test … · 4 DISTINCT");
    expect(batches[0]!.strikes.map((strike) => [strike.requestId, strike.command])).toEqual([
      ["req-a", "vp test run a.test.ts"],
      ["req-b", "vp test run b.test.ts"],
      ["req-c", "CI=1 vp test run c.test.ts"],
      ["req-d", "vp test"],
    ]);
  });

  it("batches for one click only when every member runs the exact same command in the same checkout", () => {
    const inCheckout = (requestId: string, prompt: string, checkout: string | null = null) => ({
      ...codexCandidate(requestId, prompt),
      checkout,
    });
    const identical = groupCommandApprovalBatches([
      inCheckout("req-1", "vp test run"),
      inCheckout("req-2", "vp test run"),
      inCheckout("req-3", "vp test run"),
    ]);
    expect(identical.map((batch) => [batch.kind, batch.label])).toEqual([
      ["identical", "▣ 3× EXEC · IDENTICAL"],
    ]);
    expect(identical[0]!.prefix).toBe("vp test");
    expect(identical[0]!.strikes.map((strike) => strike.command)).toEqual([
      "vp test run\ncwd /repo",
      "vp test run\ncwd /repo",
      "vp test run\ncwd /repo",
    ]);

    // Same two-word prefix, different arguments, chained commands, spacing, env or checkout.
    for (const variant of [
      "vp test run --update",
      "vp test run && rm -rf ~",
      "vp test run | tee /etc/hosts",
      "vp  test run",
      "CI=1 vp test run",
      "cd /tmp && vp test run",
    ]) {
      const batches = groupCommandApprovalBatches([
        inCheckout("req-1", "vp test run"),
        inCheckout("req-2", "vp test run"),
        inCheckout("req-3", variant),
      ]);
      expect(batches.map((batch) => batch.kind)).toEqual(["discovery"]);
      expect(batches[0]!.strikes.map((strike) => strike.command)).toContain(
        `${variant}\ncwd /repo`,
      );
    }
    const crossCheckout = groupCommandApprovalBatches([
      inCheckout("req-1", "vp test run", "/worktrees/a"),
      inCheckout("req-2", "vp test run", "/worktrees/b"),
    ]);
    expect(crossCheckout.map((batch) => batch.kind)).toEqual(["discovery"]);
    expect(crossCheckout[0]!.strikes.map((strike) => strike.checkout)).toEqual([
      "/worktrees/a",
      "/worktrees/b",
    ]);
  });

  it("needs the provider's full command and directory before calling prompts identical", () => {
    const kinds = (first: ApprovalStrikeCandidate, second: ApprovalStrikeCandidate) =>
      groupCommandApprovalBatches([first, second]).map((batch) => batch.kind);
    const from = (driver: string, id: string, prompt: string): ApprovalStrikeCandidate => ({
      ...candidate(id, { prompt }),
      request: runtimeRequest(id, {
        nativeRequestRef: { driver, nativeId: id, strength: "strong" },
      }),
    });
    expect(kinds(codexCandidate("a", "vp test"), codexCandidate("b", "vp test"))).toEqual([
      "identical",
    ]);
    expect(kinds(codexCandidate("a", "vp test"), codexCandidate("b", "vp test", "/tmp"))).toEqual([
      "discovery",
    ]);
    // Claude's own shell may have changed directory, and other prompts are display text.
    for (const [driver, prompt] of [
      ["claudeAgent", "vp test run"],
      ["claudeAgent", "vp test run\ncwd /repo"],
      ["codex", "vp test run"],
    ] as const) {
      expect(kinds(from(driver, "a", prompt), from(driver, "b", prompt))).toEqual(["discovery"]);
    }
    expect(kinds(candidate("a"), candidate("b"))).toEqual(["discovery"]);
    // Unproven prompts each count as distinct, however alike they read.
    expect(groupCommandApprovalBatches([candidate("a"), candidate("b")])[0]?.label).toBe(
      "◇ 2 SIMILAR · vp test … · 2 DISTINCT",
    );
  });

  it("keeps two Claude WebFetch calls that share a cut 400-character prefix manual", () => {
    // Mirrors the server's `summarizeClaudeToolRequest`, which cuts long inputs to 397 characters.
    const base = `https://example.com/${"a".repeat(420)}`;
    const webFetch = (threadId: string, url: string): ApprovalStrikeCandidate => {
      const input = JSON.stringify({ url, prompt: "Summarize" });
      const requestId = `req-${threadId}`;
      return {
        ...candidate(requestId, {
          threadId,
          prompt: `WebFetch: ${input.slice(0, 397)}...`,
        }),
        key: `row:${threadId}`,
        threadId,
        projectId: "proj-1",
        checkout: null,
        request: runtimeRequest(requestId, {
          nativeRequestRef: { driver: "claudeAgent", nativeId: threadId, strength: "strong" },
        }),
      };
    };
    const calls = [
      webFetch("root-1", `${base}/docs`),
      webFetch("root-2", `${base}/upload?token=1`),
    ];
    expect(calls[0]!.item?.prompt).toBe(calls[1]!.item?.prompt);
    expect(calls.map(classifyApprovalStrike)).toEqual([
      { safe: false, reason: "manual" },
      { safe: false, reason: "manual" },
    ]);
    expect(groupCommandApprovalBatches(calls)).toEqual([]);
  });

  it("fingerprints the exact approval set regardless of order", () => {
    const strike = (threadId: string, requestId: string, command: string | null) => ({
      threadId,
      requestId,
      command,
    });
    const base = [strike("t-1", "req-1", "vp test run"), strike("t-1", "req-2", "vp test run")];
    expect(fingerprintApprovalStrikes([...base].reverse())).toBe(fingerprintApprovalStrikes(base));
    for (const changed of [
      [base[0]!, strike("t-1", "req-3", "vp test run")],
      [base[0]!, strike("t-2", "req-2", "vp test run")],
      [base[0]!, strike("t-1", "req-2", "vp test run --update")],
      [base[0]!],
    ]) {
      expect(fingerprintApprovalStrikes(changed)).not.toBe(fingerprintApprovalStrikes(base));
    }
  });

  it("asks for a second confirmation only above five strikes", () => {
    expect(requiresBatchConfirm(5)).toBe(false);
    expect(requiresBatchConfirm(6)).toBe(true);
  });
});

describe("Serbian triage copy", () => {
  afterEach(() => setLanguage("en"));

  it("localizes blast radius labels, policy and seals while keeping codes and data intact", async () => {
    await setLanguage("sr-Cyrl");
    const approval = deriveTriageBlastRadius(rowOf("approval"), SHELL);
    expect(approval).toMatchObject({
      scopeLabel: "ГЛАВНА РАДНА КОПИЈА",
      scopeDetail: "Главна радна копија пројекта",
      scopeTone: "gold",
      blastScope: "full-access",
      originLabel: "КОРЕНСКИ ОРКЕСТРАТОР",
      originDetail: "Ship Synaptic · claudeAgent / claude-opus-4-6",
      policyLabel: "НАДЗИРАНА КАПИЈА",
      policyDetail:
        "Агент је блокиран док не одобрите или одбијете. Режим извршавања: full-access.",
      securitySeals: [
        "АГЕНТ БЛОКИРАН ДО ОДЛУКЕ",
        "РЕЖИМ: FULL-ACCESS",
        "РАДИ У ГЛАВНОЈ РАДНОЈ КОПИЈИ",
      ],
      provenancePath: ["Hobotnica", "Ship Synaptic", "feat/synaptic"],
    });

    const secret = deriveTriageBlastRadius(rowOf("secret"), SHELL, getT("approvals"));
    expect(secret).toMatchObject({
      scopeLabel: "ИЗОЛОВАНО РАДНО СТАБЛО",
      scopeDetail: "child-abc123",
      originLabel: "МЕСТО ПОДАГЕНТА",
      policyLabel: "0600 TMPFS · БЕЗ ЦУРЕЊА",
      securitySeals: [
        "ИСПОРУКА: 0600 TMPFS ФАЈЛ",
        "УКЛОЊЕНО ИЗ ЛОГОВА И ДОГАЂАЈА",
        "HMAC ВЕЗАН ЗА НИТ",
      ],
    });
    expect(deriveTriageBlastRadius(rowOf("question"), SHELL).securitySeals).toEqual([
      "АГЕНТ БЛОКИРАН ДО ОДГОВОРА",
      "ОДГОВОР ИДЕ У ОВУ НИТ",
    ]);
    expect(deriveTriageBlastRadius(rowOf("paused_task"), SHELL).policyLabel).toBe(
      "ОГРАНИЧЕЊЕ ПОТЕЗА / МЕСТА",
    );
    const overflow = deriveTriageBlastRadius({ ...rowOf("approval"), action: null }, SHELL);
    expect([overflow.policyLabel, overflow.securitySeals]).toEqual([
      "РЕД ОПЕРАТЕРА",
      ["РАДИ У ГЛАВНОЈ РАДНОЈ КОПИЈИ"],
    ]);
  });

  it("tells a seat from the root by lineage, not by its translated origin label", async () => {
    await setLanguage("sr-Cyrl");
    expect(deriveTrayProvenance(SHELL, "child-1", "secret", "req-secret", T0)).toEqual({
      project: "Hobotnica",
      seat: "Seat · Audit",
      checkout: "ИЗОЛОВАНО РАДНО СТАБЛО",
    });
    expect(deriveTrayProvenance(SHELL, "thread-1", "approval", "req-approval", T0)).toEqual({
      project: "Hobotnica",
      seat: "КОРЕН",
      checkout: "ГЛАВНА РАДНА КОПИЈА",
    });
    const orphan = { ...SHELL, projectsById: {} };
    expect(deriveTrayProvenance(orphan, "thread-1", "approval", "req", T0)?.project).toBe(
      "Непознат пројекат",
    );
  });

  it("localizes seat wait stamps with Serbian plural forms", async () => {
    await setLanguage("sr-Cyrl");
    expect(
      [1, 3, 5, 11, 21].map((count) => formatSeatWaitState({ kind: "background", count })),
    ).toEqual([
      "⧗ ЧЕКА · 1 ПОЗАДИНСКИ ЗАДАТАК",
      "⧗ ЧЕКА · 3 ПОЗАДИНСКА ЗАДАТКА",
      "⧗ ЧЕКА · 5 ПОЗАДИНСКИХ ЗАДАТАКА",
      "⧗ ЧЕКА · 11 ПОЗАДИНСКИХ ЗАДАТАКА",
      "⧗ ЧЕКА · 21 ПОЗАДИНСКИ ЗАДАТАК",
    ]);
    expect(formatSeatWaitState({ kind: "thread_wait" })).toBe("⧗ ЧЕКА НИТ");
    expect(formatSeatWaitState({ kind: "flatline", flatlineMs: 4 * 60_000 + 59_000 })).toBe(
      "РАВНА ЛИНИЈА 4м",
    );
    expect(formatFlatlineDuration(125 * 60_000)).toBe("2ч 05м");

    await setLanguage("en");
    expect(formatSeatWaitState({ kind: "background", count: 2 })).toBe("⧗ WAITING · 2 BG TASKS");
  });

  it("localizes batch labels without touching command text or batch identity", async () => {
    const input = [
      candidate("req-1", { prompt: "echo {count} one" }),
      candidate("req-2", { prompt: "echo {count} two" }),
      codexCandidate("req-3", "vp test run"),
      codexCandidate("req-4", "vp test run"),
    ];
    const english = groupCommandApprovalBatches(input);
    await setLanguage("sr-Cyrl");
    const serbian = groupCommandApprovalBatches(input);
    expect(serbian.map((batch) => [batch.id, batch.kind, batch.prefix])).toEqual(
      english.map((batch) => [batch.id, batch.kind, batch.prefix]),
    );
    expect(serbian.map((batch) => batch.label)).toEqual([
      "◇ СЛИЧНО: 2 · echo {count} … · РАЗЛИЧИТО: 2",
      "▣ 2× ИЗВРШАВАЊЕ · ИДЕНТИЧНО",
    ]);
    expect(serbian[0]!.strikes.map((strike) => strike.command)).toEqual([
      "echo {count} one",
      "echo {count} two",
    ]);
  });
});
