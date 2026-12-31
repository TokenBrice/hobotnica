# Workspaces and verification

This doc owns the engineering mechanics of task folders, the workspace fences that keep concurrent
operations apart, project file loading, project removal, and the data left by the removed verify
gates and multi-repo layouts. Who may call what, and why, is in [SECURITY.md](../../SECURITY.md)
([Managed worktree mutations](../../SECURITY.md#managed-worktree-mutations)).

## Task folders

- **A task folder is the unit of checkout.** [`TaskFolders.ts`](../../apps/server/src/workspace/TaskFolders.ts)
  creates one worktree of the project's repository and records it in
  [`TaskFolderStore.ts`](../../apps/server/src/workspace/TaskFolderStore.ts). Only a launch that
  reserved its path gets one; other worktree launches create a plain worktree.
- **Older multi-repo task folders still tear down.** Folders created before multi-repo layouts were
  removed keep their `repositories` and links in the store. Removal and merged cleanup still prove
  and remove each of them, and restore recreates their worktrees, but no new folder gets more than
  the project worktree. The exception is a folder that linked a plain project folder
  (`projectIsWorktree: false`): nothing lays those links out any more, so restore refuses with
  "Start a new thread" and storage cleanup keeps the folder until its thread is deleted.
- **Creation replays, it does not duplicate.** A replayed create reuses the claimed suffix and
  checkout and preserves a conflicting checkout it does not own
  ([`TaskFolders.test.ts`](../../apps/server/src/workspace/TaskFolders.test.ts)).

## Workspace fences

[`workspaceLease.ts`](../../apps/server/src/workspace/workspaceLease.ts) is the single place that
serializes work on a checkout:

- **Leases** are non-reentrant per-directory permits. `withWorkspaceLease` waits for its directory.
  `tryWorkspaceLeases` takes several in sorted order, to avoid lock-order inversions, and fails fast
  with `WorkspaceBusyError` when any is busy.
- **Reservations** (`cleanup`, `layout`, `turn-start`) exclude each other across overlapping
  roots, including symlink aliases, parents, and children (`workspaceRootsOverlap`). They are kept
  apart from leases because cleanup calls Git work that itself leases the project root. Two
  `turn-start` reservations do not conflict: provider startup takes the lease only to recreate a
  missing checkout, so seats sharing a worktree open their sessions concurrently.
- **Durable fences outlive the process.** Worktree cleanup records a pending fence before touching
  disk, and send, provider startup, and launch preparation read it under their reservation before
  recreating anything. Subagents sharing the checkout are fenced in the same commit. Their fence
  starts `completed` because only the target reconciles removals, so it never blocks deleting them.

## Worktree tools fail closed

- `hobotnica_worktree_cleanup` uses `writesEnvironment`
  ([08_mcp-tools.md](./08_mcp-tools.md#access-declarations)) and is hidden from subagents and
  outside clients ([`toolkits/worktree/tools.ts`](../../apps/server/src/mcp/toolkits/worktree/tools.ts)).
- Cleanup ([`WorktreeMcpService.ts`](../../apps/server/src/mcp/WorktreeMcpService.ts),
  `cleanupMerged` in
  [`taskFolderCleanupMerged.ts`](../../apps/server/src/workspace/taskFolderCleanupMerged.ts)) proves
  each checkout before removing it and keeps the checkout
  whenever a proof is unavailable. Landed work is proven by ancestry, or by patch combined with an
  exact `git merge-tree --write-tree` no-op check against the target tip (with `.gitattributes`
  neutralized) so whitespace-only deltas and reverted squash/cherry-pick landings still refuse.
  Nested `.git` entries and unknown ignored files also keep the checkout; only known generated setup
  and dependency artifacts are cleared.
  An unreadable `/proc` entry is not a missing proof: a same-UID
  non-dumpable daemon (readable `/proc/<pid>`, `EACCES` on `cwd`) and an entry hidden from the
  server are skipped as not ours, and a real match names the PID. A request ID binds one cleanup: a
  replay returns the stored result,
  and the same ID with different settings is refused. Branch deletion requires a recorded creation
  proof and refuses a branch recreated since. Enforced by `TaskFolders.test.ts` ("proves each checkout
  before merged removal", "preserves recorded branch removals on resume and refuses to delete a
  recreated branch") and [`WorktreeMcpService.test.ts`](../../apps/server/src/mcp/WorktreeMcpService.test.ts)
  ("rejects cleanup across caller and child ownership boundaries"). A `taskIds`, `waveId`, or `waveIds` batch
  resolves only the caller's own app-owned children, cleans them one at a time with a per-child
  receipt, and the final wave notice names the batch call when settled seats still hold worktrees.
- A shared-isolation subagent copies its parent's path and branch and keeps them after it settles, so
  a binding alone does not prove a checkout is in use.
  [`worktreeSharers.ts`](../../apps/server/src/orchestration-v2/worktreeSharers.ts) is the one rule for
  which bindings cleanup may retire with its target;
  [SECURITY.md](../../SECURITY.md#managed-worktree-mutations) owns the policy. The lock set is chosen
  before the locks are held, so an opening or retry record lists sharers and intermediate lineage
  ancestors again under those locks and refuses any unlocked thread, non-sharer binding, missing
  parent task, or live ancestor session for a provider-native child. Progress and completion records
  never add fences. `cleanupMerged` rechecks sharers, scripts, and branch users right before each Git
  removal and branch delete, and settle-script starts serialize with the cleanup reservation and skip
  fenced threads. Enforced by `WorktreeMcpService.test.ts` ("cleanup of Chief of Staff launches").

## Project files

[`ProjectFileLoader.ts`](../../apps/server/src/project/ProjectFileLoader.ts) reads
`PROJECT_FILE_NAMES` in order ([`projectFile.ts`](../../packages/contracts/src/projectFile.ts)):
`hobotnica.json`, then `t3.json`. It never fails: a missing file is skipped
silently, and an unreadable or invalid one logs a warning. An invalid file does not fall through to
the next name. Unknown keys, including the removed `verifyGates` and `worktreeLayout`, are dropped
so older files keep their scripts ([`ProjectFileLoader.test.ts`](../../apps/server/src/project/ProjectFileLoader.test.ts)).
Only the project folder's file is read, never one in a nested repository.

## Removed verify gates

Verify gates were removed. Their stored data stays readable so upgrades never fail:

- **Events and journals replay.** Historical events that carry gate receipts or
  `verifyGateStatus` decode because struct decoding ignores the removed keys. The `restore_green`
  checkpoint kind stays in [`orchestrationV2.ts`](../../packages/contracts/src/orchestrationV2.ts)
  so its historical events decode; Migration 015 fails any green restore still in flight
  ([06_orchestration.md](./06_orchestration.md#retired-turn-checkpoints)).
  Migration `009_VerificationLogs` is unchanged.
- **Settings keep approvals.** Stored project overrides keep unknown keys, so old `verifyGates`
  approvals in `settings.json` survive later writes untouched.

## Project removal

- [`RemoveProjectConfirm.tsx`](../../apps/cockpit/src/components/RemoveProjectConfirm.tsx) sends
  `project.delete` through the store's `deleteProject`, adding `force` only when the project still
  has threads. The store then clears the removed project's selection, drafts, and subagent caches.
- [`ProjectService.ts`](../../apps/server/src/project/ProjectService.ts) refuses to remove the
  "No project" scratch workspace even with `force`, deletes child threads, and sweeps once more after
  `project.delete` commits so a launch that raced the cascade cannot orphan a thread
  ([`ProjectService.deletion.test.ts`](../../apps/server/src/project/ProjectService.deletion.test.ts)).
- [`ProjectMutation.ts`](../../apps/server/src/project/ProjectMutation.ts) refuses removal while the
  project's clone is still running and discards the clone record even when the caller disconnects
  mid-delete ([`ProjectMutation.test.ts`](../../apps/server/src/project/ProjectMutation.test.ts)).
