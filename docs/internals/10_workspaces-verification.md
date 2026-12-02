# Workspaces and verification

This doc owns the engineering mechanics of task folders (single and multi-repo worktrees), the
workspace fences that keep concurrent operations apart, project file loading, and the data left by
the removed verify gates. Who may call what, and why, is in [SECURITY.md](../../SECURITY.md)
([Managed worktree mutations](../../SECURITY.md#managed-worktree-mutations)). User-facing behavior
is in [multi-repo projects](../user/multi-repo-projects.md).

## Task folders

- **A task folder is the unit of checkout.** [`TaskFolders.ts`](../../apps/server/src/workspace/TaskFolders.ts)
  plans what a new folder will hold before creating anything, mirrors the deepest folder that holds
  the project and its tracked repositories, and records each checkout in
  [`TaskFolderStore.ts`](../../apps/server/src/workspace/TaskFolderStore.ts). Repositories that share
  no root with the project are reported `unreachable` instead of laid out.
- **Creation replays, it does not duplicate.** A replayed create reuses the claimed suffix and
  checkout and preserves a conflicting checkout it does not own
  ([`TaskFolders.test.ts`](../../apps/server/src/workspace/TaskFolders.test.ts)).
- **Layout commands are the project owner's code.** A custom `worktreeLayout` command runs only with
  a stored approval for its exact text. For a worktree an agent asked for, the thread must also
  still be in Full access when the command's turn comes; withdrawn approval or a mode drop leaves it
  unrun. Approval writes are confined by the
  `hobotnica/no-layout-command-approval-writes` lint rule (see [`vite.config.ts`](../../vite.config.ts))
  and stored through [`LayoutCommandApprovals.ts`](../../apps/server/src/workspace/LayoutCommandApprovals.ts).

## Workspace fences

[`workspaceLease.ts`](../../apps/server/src/workspace/workspaceLease.ts) is the single place that
serializes work on a checkout:

- **Leases** (`withWorkspaceLease`, `tryWorkspaceLeases`) are non-reentrant per-directory permits. A
  multi-root lease takes directories in sorted order to avoid lock-order inversions, and a busy root
  fails fast with `WorkspaceCheckpointFenceError`.
- **Reservations** (`restore`, `cleanup`, `layout`, `turn-start`) exclude each other
  across overlapping roots, including symlink aliases, parents, and children
  (`workspaceRootsOverlap`). They are kept apart from leases because restores call Git work that
  itself leases the project root.
- **Durable fences outlive the process.** Checkpoint operations and worktree cleanup record a pending
  fence before touching disk, and send, provider startup, and launch preparation read it under their
  reservation before recreating anything. Checkpoint fencing is described in
  [06_orchestration.md](./06_orchestration.md#checkpoints-and-rewind-barriers).

## Worktree tools fail closed

- `hobotnica_worktree_cleanup` and `hobotnica_worktree_add_repo` use `writesEnvironment`
  ([08_mcp-tools.md](./08_mcp-tools.md#access-declarations)) and are hidden from subagents and
  outside clients ([`toolkits/worktree/tools.ts`](../../apps/server/src/mcp/toolkits/worktree/tools.ts)).
- Cleanup ([`WorktreeMcpService.ts`](../../apps/server/src/mcp/WorktreeMcpService.ts),
  `cleanupMerged` in `TaskFolders.ts`) proves each checkout before removing it and keeps the checkout
  whenever a proof is unavailable. A request ID binds one cleanup: a replay returns the stored result,
  and the same ID with different settings is refused. Branch deletion requires a recorded creation
  proof and refuses a branch recreated since. Enforced by `TaskFolders.test.ts` ("proves each checkout
  before merged removal", "preserves recorded branch removals on resume and refuses to delete a
  recreated branch") and [`WorktreeMcpService.test.ts`](../../apps/server/src/mcp/WorktreeMcpService.test.ts)
  ("rejects cleanup across caller and child ownership boundaries").
- Adding a repository resolves the opaque `folderId` again under the layout reservation and refuses
  an active turn or a branch the folder does not own.

## Project files

[`ProjectFileLoader.ts`](../../apps/server/src/project/ProjectFileLoader.ts) reads
`PROJECT_FILE_NAMES` in order ([`projectFile.ts`](../../packages/contracts/src/projectFile.ts)):
`hobotnica.json`, then `t3.json`. It never fails: a missing, unreadable, or invalid file yields no
project file and a logged warning. Unknown keys, including the removed `verifyGates`, are dropped
so older files keep their scripts ([`ProjectFileLoader.test.ts`](../../apps/server/src/project/ProjectFileLoader.test.ts)).
In multi-repo projects only the project folder's file is read.

## Removed verify gates

Verify gates were removed. Their stored data stays readable so upgrades never fail:

- **Events and journals replay.** Historical events that carry gate receipts or
  `verifyGateStatus` decode because struct decoding ignores the removed keys. The `restore_green`
  checkpoint kind stays in [`orchestrationV2.ts`](../../packages/contracts/src/orchestrationV2.ts),
  and a journaled green restore decodes in
  [`CheckpointOperations.ts`](../../apps/server/src/orchestration-v2/CheckpointOperations.ts): one
  whose targets were prepared finishes or rolls back, and one that was not fails as unavailable.
  Migration `009_VerificationLogs` is unchanged.
- **Settings keep approvals.** Stored project overrides keep unknown keys, so old `verifyGates`
  approvals in `settings.json` survive later writes untouched.
- **Old pins are pruned.** [`legacyVerificationRefs.ts`](../../apps/server/src/vcs/legacyVerificationRefs.ts)
  removes snapshot refs under `refs/hobotnica/verify/` once they are older than seven days, in each
  project repository, its submodules, and the private `hobotnica-verify-modules` store, during
  storage cleanup
  ([`storageCleanup.test.ts`](../../apps/server/src/storageCleanup.test.ts)).
