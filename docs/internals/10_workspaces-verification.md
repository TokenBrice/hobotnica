# Workspaces and verification

This doc owns the engineering mechanics of task folders (single and multi-repo worktrees), the
workspace fences that keep concurrent operations apart, project file loading, and operator-approved
verification gates. Who may call what, and why, is in [SECURITY.md](../../SECURITY.md)
([Managed worktree mutations](../../SECURITY.md#managed-worktree-mutations) and the verification gate
sections). User-facing behavior is in [multi-repo projects](../user/multi-repo-projects.md) and
[verification gates](../user/verify-gates.md).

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
- **Reservations** (`restore`, `cleanup`, `layout`, `verification`, `turn-start`) exclude each other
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
project file and a logged warning. The legacy `t3.json` is decoded with `verifyGates` removed, so
only `hobotnica.json` can propose gates ([`ProjectFileLoader.test.ts`](../../apps/server/src/project/ProjectFileLoader.test.ts)).
In multi-repo projects only the project folder's file is read.

## Verification gates

- **Proposals and approvals are separate.** `hobotnica.json` proposes `verifyGates`
  ([`verifyGate.ts`](../../packages/contracts/src/verifyGate.ts)); approvals live in the project's
  server settings overrides (`verifyGates` in [`settings.ts`](../../packages/contracts/src/settings.ts),
  at most 50). `verifyGateDefinitionHash` in [`shared/src/verifyGate.ts`](../../packages/shared/src/verifyGate.ts)
  hashes the normalized definition with SHA-256, filling defaults and sorting PR policies, so an
  omitted default and its explicit value hash the same. Proposals report `unapproved`, `matches`,
  or `differs` against the stored approval.
- **The approval is rechecked at execution.**
  [`VerificationOracleService.ts`](../../apps/server/src/vcs/VerificationOracleService.ts) runs the
  stored approval, not the file. Just before spawning it aborts if the thread, project, approval
  hash, approval time, workspace, or real cwd changed.
- **Scrubbed environment.** The gate runs `/bin/sh -c` with `extendEnv: false` and
  `sanitizeWorktreeScriptEnv` ([`WorktreeSetupRunner.ts`](../../apps/server/src/project/WorktreeSetupRunner.ts)),
  which drops `HOBOTNICA_*` and `T3CODE_*` variables, authorization headers, and names matching
  token, secret, password, key, credential, or cookie patterns. `TMPDIR`, `TMP`, and `TEMP` point to
  a private directory under the server home. Logs are redacted before storage.
- **Green means unchanged.** A result is `verifiedGreen` only with exit code zero and identical Git
  snapshots before and after, including every populated submodule. `maxConsecutiveFailures` blocks
  further runs until a verified green or a reapproval resets the count.
- **Submodule-safe snapshots.** [`verificationGit.ts`](../../apps/server/src/vcs/verificationGit.ts)
  writes snapshot commits under `refs/hobotnica/verify/` and keeps submodule pins in a private
  `hobotnica-verify-modules` store keyed by common Git directory. Storage cleanup removes only
  orphan snapshot refs older than seven days and keeps pins that a green receipt references
  ([`storageCleanup.test.ts`](../../apps/server/src/storageCleanup.test.ts)).
- **`restore_green` reuses the checkpoint fence.** The `restore_green` request
  ([`orchestrationV2.ts`](../../packages/contracts/src/orchestrationV2.ts)) plans its targets through
  the verification service and then runs through `CheckpointOperations` with the same journal,
  fence, and `repair_required` state as rewind. It restores the newest eligible pinned workspace and
  index without opening a provider, refuses a root checkout, and fails safely when a pin is gone.

Enforced by [`VerificationOracleService.test.ts`](../../apps/server/src/vcs/VerificationOracleService.test.ts)
and [`verificationGit.test.ts`](../../apps/server/src/vcs/verificationGit.test.ts).
