# Projects with several repositories

A single Hobotnica project can span multiple Git repositories so one thread can read and edit all of them. This supports:

- A plain folder containing multiple repositories (e.g. `shop/api` and `shop/web`)
- A repository paired with external sibling repositories anywhere on disk
- A repository with Git submodules

The project folder itself does not need to be a Git repository.

## Discovery and configuration

Hobotnica automatically discovers every Git repository inside the project folder—one level down, plus one level deeper inside non-repo folders (such as `src/` or `packages/`). Worktrees of other repos are ignored.

- **Add external folders**: Pass repeatable `--track <folder>` flags when registering a project via CLI:
  ```bash
  hobotnica project add ~/src/shop --track ~/src/shared-libs
  ```
  Added folders are stored per machine (up to 128 folders per project); removing one never deletes files.
- **Ignore a repository**: Add relative paths to [`hobotnica.json`](./hobotnica-json.md) (or fallback `t3.json`) in the project folder:

  ```json
  {
    "ignoreRepositories": ["vendor/big"]
  }
  ```

- **Submodules**: Checked out automatically when creating a worktree (configurable via `"worktreeSubmodules"` in `hobotnica.json`: `"recursive"`, `"top-level"`, or `"none"`). If checkout fails, run `git submodule update --init` in the thread folder.

## Worktree threads

Creating a **New worktree** thread builds a thread folder matching the project layout, giving each selected repository its own linked worktree on the thread's branch.

- Each repository branches from the thread's base branch if it has one, otherwise its own default branch.
- When a project tracks 8 or fewer repositories, all are selected by default; above 8, specify repositories explicitly (repos with no commits are excluded).
- In a plain project folder, files outside repositories are linked (shared) rather than copied—editing them affects all threads.

### Custom worktree layout

For custom workspace generation (e.g. per-thread build dirs or submodule setup), declare `worktreeLayout` in the project folder's `hobotnica.json` (or fallback `t3.json`):

```json
{
  "worktreeLayout": {
    "create": "./scripts/new-workspace.sh",
    "remove": "./scripts/remove-workspace.sh"
  }
}
```

`create` runs in the project folder (10-minute timeout, serialized per project) with these environment variables:

| Variable                          | Value                                                 |
| --------------------------------- | ----------------------------------------------------- |
| `HOBOTNICA_PROJECT_ROOT`          | The project folder.                                   |
| `HOBOTNICA_WORKTREE_ROOT`         | Empty folder to populate for this thread.             |
| `HOBOTNICA_WORKTREE_PROJECT_PATH` | Target path for the project folder inside it.         |
| `HOBOTNICA_WORKTREE_BRANCH`       | The thread's branch name.                             |
| `HOBOTNICA_WORKTREE_BASE`         | Base ref, pinned commit for a wave, or empty if none. |
| `HOBOTNICA_WORKTREE_REPOSITORIES` | Selected repositories, one path per line.             |

Requirements for layout scripts:

- Create linked worktrees on `HOBOTNICA_WORKTREE_BRANCH` via `git worktree add` (clones or other branches are rejected).
- `create` must be idempotent (if re-run when a folder is missing, check out the existing branch). Failed `create` runs roll back created checkouts.
- `remove` (optional) runs before Hobotnica cleans up and should handle partially missing folders and delete generated files.

Example (`sh`) for a single repo that also initializes submodules:

```json
{
  "worktreeLayout": {
    "create": "(git worktree add \"$HOBOTNICA_WORKTREE_PROJECT_PATH\" \"$HOBOTNICA_WORKTREE_BRANCH\" 2>/dev/null || git worktree add -b \"$HOBOTNICA_WORKTREE_BRANCH\" \"$HOBOTNICA_WORKTREE_PROJECT_PATH\" ${HOBOTNICA_WORKTREE_BASE:-HEAD}) && git -C \"$HOBOTNICA_WORKTREE_PROJECT_PATH\" submodule update --init"
  }
}
```

#### Command approval and security

Hobotnica executes `worktreeLayout` commands only after a human session approves the exact `create` and `remove` command strings for that project (approvals are invalidated whenever the command string changes).

- Agents can never approve layout commands and must be in **Full access** to trigger `worktreeLayout` or worktree-creation setup scripts.

## Limits

- Only the project folder's `hobotnica.json` (or fallback `t3.json`) is read; nested repository config files are ignored.
- Checkpoint rollback is currently a server-side capability (not yet exposed as a Cockpit rewind button). When invoked, it restores every repository with an earlier snapshot while plain-folder files outside repositories keep their current contents.
