import type { AttentionInboxRow } from "./attentionInbox.ts";
import { findChildAttentionOwner, type ShellState } from "./shellReducer.ts";

export type TriageCategory = "all" | "approval" | "secret" | "question" | "paused_task";

export const TRIAGE_CATEGORIES: ReadonlyArray<TriageCategory> = [
  "all",
  "approval",
  "secret",
  "question",
  "paused_task",
];

export interface TriageBlastRadiusSummary {
  readonly scopeLabel: string;
  readonly scopeDetail: string;
  readonly scopeTone: "mint" | "gold";
  readonly originLabel: string;
  readonly originDetail: string;
  readonly policyLabel: string;
  readonly policyDetail: string;
  readonly securitySeals: ReadonlyArray<string>;
  readonly provenancePath: ReadonlyArray<string>;
}

export const SECRET_SECURITY_SEALS: ReadonlyArray<string> = [
  "DELIVERY: 0600 TMPFS FILE",
  "REDACTED FROM LOGS & EVENTS",
  "THREAD-BOUND HMAC",
];

export function matchesTriageCategory(row: AttentionInboxRow, category: TriageCategory): boolean {
  return category === "all" || row.action?.kind === category;
}

export function countTriageCategories(
  rows: ReadonlyArray<AttentionInboxRow>,
): Readonly<Record<TriageCategory, number>> {
  const counts = { all: rows.length, approval: 0, secret: 0, question: 0, paused_task: 0 };
  for (const row of rows) if (row.action) counts[row.action.kind] += 1;
  return counts;
}

function pathBasename(path: string): string {
  const segments = path.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  return segments.at(-1) ?? path;
}

export function deriveTriageBlastRadius(
  row: AttentionInboxRow,
  shell: ShellState,
): TriageBlastRadiusSummary {
  const thread = shell.threadsById[row.thread.id] ?? row.thread;
  const isSeat = thread.lineage.relationshipToParent === "subagent";
  const worktree = thread.worktreePath === null ? null : pathBasename(thread.worktreePath);
  const model = thread.modelSelection.model;
  const runtime = thread.runtimeMode.toUpperCase();
  const scopeSeal = worktree === null ? "RUNS IN MAIN CHECKOUT" : "RUNS IN ISOLATED WORKTREE";

  const ownerId = findChildAttentionOwner(shell.threadsById, thread);
  const projectTitle = shell.projectsById[thread.projectId]?.title ?? "Unknown project";
  // Breadcrumb segments are keyed by label, so a repeated title collapses into one crumb.
  const provenancePath = [
    ...new Set(
      [
        projectTitle,
        ownerId === null ? null : (shell.threadsById[ownerId]?.title ?? null),
        thread.title,
        thread.branch ?? worktree,
      ].filter((segment): segment is string => segment !== null && segment.length > 0),
    ),
  ];

  const policy = ((): Pick<
    TriageBlastRadiusSummary,
    "policyLabel" | "policyDetail" | "securitySeals"
  > => {
    switch (row.action?.kind) {
      case "secret":
        return {
          policyLabel: "0600 TMPFS · ZERO-LEAK",
          policyDetail:
            "The value is sealed into an owner-only tmpfs file for this thread and never enters transcripts, events or logs.",
          securitySeals: SECRET_SECURITY_SEALS,
        };
      case "approval":
        return {
          policyLabel: "SUPERVISED GATE",
          policyDetail: `The agent is blocked until you approve or deny. Runtime mode: ${thread.runtimeMode}.`,
          securitySeals: ["AGENT BLOCKED UNTIL DECISION", `RUNTIME: ${runtime}`, scopeSeal],
        };
      case "question":
        return {
          policyLabel: "OPERATOR CLARIFICATION",
          policyDetail: "The agent is waiting on your answer before it continues this turn.",
          securitySeals: ["AGENT BLOCKED UNTIL ANSWER", "REPLY ROUTED TO THIS THREAD"],
        };
      case "paused_task":
        return {
          policyLabel: "TURN / SEAT LIMIT",
          policyDetail:
            "The delegated seat stopped at its turn or seat budget. Continue it or let it settle.",
          securitySeals: ["SEAT HALTED UNTIL CONTINUED", "PARTIAL SUMMARY PRESERVED"],
        };
      case undefined:
        return {
          policyLabel: "OPERATOR QUEUE",
          policyDetail: "More actions wait in this thread. Open it to resolve them in order.",
          securitySeals: [scopeSeal],
        };
    }
  })();

  return {
    scopeLabel: worktree === null ? "MAIN CHECKOUT" : "ISOLATED WORKTREE",
    scopeDetail: worktree ?? "Primary workspace checkout",
    scopeTone: worktree === null ? "gold" : "mint",
    originLabel: isSeat ? "SUBAGENT SEAT" : "ROOT ORCHESTRATOR",
    originDetail: [thread.title, model ? `${thread.providerInstanceId} / ${model}` : null]
      .filter(Boolean)
      .join(" · "),
    ...policy,
    provenancePath,
  };
}
