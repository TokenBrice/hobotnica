import {
  isLiveSubagentShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "./ProjectionStore.ts";

/** Pure lexical path overlap check for orchestrator decisions (no filesystem I/O). */
export function worktreePathsOverlapLexical(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const unified = value.replace(/\\/gu, "/");
    const absolute = unified.startsWith("/");
    const parts: Array<string> = [];
    for (const part of unified.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") parts.pop();
      else parts.push(part);
    }
    return `${absolute ? "/" : ""}${parts.join("/")}`;
  };
  const a = normalize(left);
  const b = normalize(right);
  if (a === b) return true;
  if (a === "/" || b === "/") return a.startsWith("/") && b.startsWith("/");
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Whether a thread runs, waits, or watches another thread, so cleanup of its checkout must wait. */
export function shellBlocksCleanup(shell: OrchestrationV2ThreadShell): boolean {
  return (
    shell.activeRunId !== null ||
    isLiveSubagentShell(shell) ||
    (shell.activeThreadWatches?.length ?? 0) > 0
  );
}

export interface WorktreeSharer {
  readonly shell: OrchestrationV2ThreadShell;
  /** Intermediate parents from direct parent up to (excluding) the target thread. */
  readonly ancestors: ReadonlyArray<ThreadId>;
}

export interface WorktreeSharersSnapshot {
  readonly sharers: ReadonlyArray<WorktreeSharer>;
  readonly hasOtherBinding: boolean;
}

/**
 * The live threads, archived ones included, that work in `target`'s checkout as its subagents: each
 * records the same path and reaches `target` through subagent parents only. Forks, side chats and
 * every other thread at that path use it on their own account, so they set `hasOtherBinding`.
 */
export const listWorktreeSharers = Effect.fn("listWorktreeSharers")(function* (
  projections: Pick<ProjectionStoreV2["Service"], "findThread" | "getShellSnapshot">,
  target: { readonly id: ThreadId; readonly worktreePath: string },
) {
  const { threads, archivedThreads } = yield* projections.getShellSnapshot({
    worktreePath: target.worktreePath,
  });
  const shells = [...threads, ...archivedThreads].filter(
    (shell) => shell.id !== target.id && shell.worktreePath === target.worktreePath,
  );
  const known = new Map<ThreadId, Pick<OrchestrationV2AppThread, "lineage"> | null>(
    shells.map((shell) => [shell.id, shell]),
  );
  const sharers: Array<WorktreeSharer> = [];
  let hasOtherBinding = false;
  for (const shell of shells) {
    if (shell.chiefOfStaffScope !== undefined) {
      hasOtherBinding = true;
      continue;
    }
    const seen = new Set<ThreadId>();
    const ancestors: Array<ThreadId> = [];
    let current: ThreadId | null = shell.id;
    while (current !== null && current !== target.id && !seen.has(current)) {
      seen.add(current);
      if (current !== shell.id) ancestors.push(current);
      let thread = known.get(current);
      if (thread === undefined) {
        // A parent can be deleted or work elsewhere; its lineage still links the chain.
        thread = yield* projections.findThread(current);
        known.set(current, thread);
      }
      current =
        thread?.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null;
    }
    if (current === target.id) sharers.push({ shell, ancestors });
    else hasOtherBinding = true;
  }
  return { sharers, hasOtherBinding } satisfies WorktreeSharersSnapshot;
});
