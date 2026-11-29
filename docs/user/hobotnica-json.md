# Project configuration (`hobotnica.json`) and actions

Check a `hobotnica.json` file into your repository root to share project actions (setup, dev, test, and cleanup scripts), worktree defaults, icons, and multi-repo settings with everyone opening the repo in Hobotnica.

> **Compatibility fallback:** Hobotnica checks `hobotnica.json` first and falls back to reading `t3.json` at the repository root if `hobotnica.json` is not present. New projects should use `hobotnica.json`.

## Inheritance order

Settings that `hobotnica.json` can declare resolve in this order (first non-inherited value wins):

1. **Project override** in server `userdata/settings.json`
2. **Server default** in server `userdata/settings.json`
3. **`hobotnica.json`** (or fallback `t3.json`) in the repository root
4. **Built-in default**

## Schema reference

```json
{
  "iconPath": "assets/logo.svg",
  "defaultThreadEnvMode": "worktree",
  "worktreeSubmodules": "top-level",
  "worktreeSparsePatternsPath": ".hobotnica/sparse-checkout",
  "ignoreRepositories": ["vendor/big"],
  "scripts": [
    {
      "name": "Setup",
      "command": "pnpm install",
      "runOnWorktreeCreate": true,
      "async": false
    },
    {
      "name": "Dev",
      "command": "pnpm dev",
      "stopOnSettle": true
    },
    {
      "name": "Clean",
      "command": "cargo clean",
      "runOnSettle": true
    }
  ]
}
```

An optional `"$schema"` string may be included if you generate a local JSON Schema from `packages/contracts/src/projectFile.ts`.

### Top-level fields

| Field                        | Values / Description                                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iconPath`                   | Workspace-relative path to a project icon (checked before auto-detected icons).                                                                                                               |
| `defaultThreadEnvMode`       | `"local"` or `"worktree"` — default workspace mode for new threads.                                                                                                                           |
| `worktreeSubmodules`         | `"recursive"` (default), `"top-level"`, or `"none"`.                                                                                                                                          |
| `worktreeSparsePatternsPath` | Repo-relative path to a Git sparse-checkout pattern file (non-cone syntax; Git 2.35+).                                                                                                        |
| `ignoreRepositories`         | Repo-relative paths to exclude in [multi-repo projects](./multi-repo-projects.md).                                                                                                            |
| `worktreeLayout`             | Custom `{ "create": "...", "remove": "..." }` commands for multi-repo or custom worktrees (requires approval; see [Custom worktree layout](./multi-repo-projects.md#custom-worktree-layout)). |
| `scripts`                    | Up to 50 project actions (see below).                                                                                                                                                         |

## Project actions (`scripts`)

| Field                 | Description                                                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `name`                | Display name for the script.                                                                                                 |
| `command`             | Shell command run at the project or worktree root.                                                                           |
| `icon`                | Optional and deprecated. Accepted for compatibility with older project files.                                                |
| `runOnWorktreeCreate` | Runs automatically when a new worktree is created. Skipped for agent-initiated worktrees below **Full access**.              |
| `async`               | For `runOnWorktreeCreate` only: `true` (default) starts the agent immediately; `false` waits for the script to finish first. |
| `stopOnSettle`        | Stops this action's child processes when its thread settles.                                                                 |
| `runOnSettle`         | Runs in the thread's worktree whenever the thread settles (skipped in main checkouts).                                       |

Hobotnica ignores the removed `previewUrl` and `autoOpenPreview` fields when it reads older project files (your editor's `$schema` validation may still flag them).

> Note: In multi-repo projects, only the project folder's `hobotnica.json` (or fallback `t3.json`) is read—nested repo config files are ignored.
