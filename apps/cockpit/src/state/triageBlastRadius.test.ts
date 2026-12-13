import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { T0, makeChildShell, makeProject, makeThreadShell } from "../testUtils/cockpitFixtures.ts";
import { deriveAttentionInbox } from "./attentionInbox.ts";
import { createInitialShellState, type ShellState } from "./shellReducer.ts";
import {
  countTriageCategories,
  deriveTriageBlastRadius,
  matchesTriageCategory,
  SECRET_SECURITY_SEALS,
} from "./triageBlastRadius.ts";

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
    expect(summary.securitySeals).toBe(SECRET_SECURITY_SEALS);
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

  it("counts rows per category", () => {
    expect(countTriageCategories(ROWS)).toEqual({
      all: 4,
      approval: 1,
      secret: 1,
      question: 1,
      paused_task: 1,
    });
  });
});
