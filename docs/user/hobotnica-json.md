# Project configuration (`hobotnica.json`) and actions

Check a `hobotnica.json` file into your repository root to share project actions (setup, dev, test, and cleanup scripts), worktree defaults, and icons with everyone opening the repo in Hobotnica.

> **Compatibility fallback:** Hobotnica checks `hobotnica.json` first and falls back to reading `t3.json` at the repository root if `hobotnica.json` is not present. New projects should use `hobotnica.json`.

## Inheritance order

Settings that `hobotnica.json` can declare resolve in this order (first non-inherited value wins):

1. **Project override** in server `userdata/settings.json`
2. **Server default** in server `userdata/settings.json`
3. **`hobotnica.json`** (or fallback `t3.json`) in the repository root
4. **Built-in default**

`defaultInteractionMode` is the exception: the value in `hobotnica.json` beats the server default.

## Schema reference

```json
{
  "$schema": "https://hobotnica.local/schema/hobotnica.json",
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

`teamRosters` and `defaultInteractionMode` are left out of the example above; see their rows below.

### Top-level fields

| Field                        | Values / Description                                                                                                                                                                                                                                                                           |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iconPath`                   | Workspace-relative path to a project icon (checked before auto-detected icons).                                                                                                                                                                                                                |
| `defaultThreadEnvMode`       | `"local"` or `"worktree"` — default workspace mode for new threads.                                                                                                                                                                                                                            |
| `worktreeSubmodules`         | `"recursive"` (default), `"top-level"`, or `"none"`.                                                                                                                                                                                                                                           |
| `worktreeSparsePatternsPath` | Repo-relative path to a Git sparse-checkout pattern file (non-cone syntax; Git 2.35+).                                                                                                                                                                                                         |
| `ignoreRepositories`         | Repo-relative paths of nested repositories Hobotnica leaves out of reviews.                                                                                                                                                                                                                    |
| `scripts`                    | Up to 50 project actions (see below).                                                                                                                                                                                                                                                          |
| `$schema`                    | Optional JSON Schema URL for editor validation, typically `https://hobotnica.local/schema/hobotnica.json`. Hobotnica does not fetch it.                                                                                                                                                        |
| `voiceDictionary`            | Up to 100 spelling hints for dictation. Each entry has a `term` and up to 8 optional spoken `aliases`, each up to 128 characters. Project spellings take precedence over personal entries. Example entry `{"term":"Effect.fn","aliases":["effect dot fn"]}`.                                   |
| `teamRosters`                | Shared [team rosters](./subagents.md#team-rosters): named sets of seats (provider, model, effort, isolation) that agents can delegate across when a message mentions one of the roster's `keywords`. A roster saved in **Settings → Teams & Rosters** with the same `id` overrides it locally. |
| `defaultInteractionMode`     | `"default"` or `"plan"`: the interaction mode for new threads. A project override in `settings.json` wins; otherwise this value beats the server default.                                                                                                                                      |
| `delegationGuidance`         | Up to 1,000 characters of delegation rules for this repository, returned to the orchestrating agent as `projectGuidance`. The operator's own **Delegation guidance** (`operatorGuidance`) wins a conflict. A longer value is cut to 1,000 characters when read.                                |

## Project actions (`scripts`)

| Field                 | Description                                                                                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`                | Display name for the script.                                                                                                                                                                                                                                             |
| `command`             | Shell command run at the project or worktree root.                                                                                                                                                                                                                       |
| `icon`                | Optional and deprecated. Accepted for compatibility with older project files.                                                                                                                                                                                            |
| `runOnWorktreeCreate` | Runs automatically when a new worktree is created. Skipped for agent-initiated worktrees below **Full access**.                                                                                                                                                          |
| `async`               | For `runOnWorktreeCreate` only: `true` (default) starts the agent immediately; `false` waits for the script to finish first. With `true`, an agent asked to build or test at once is told the script is still running; set `false` when children must build immediately. |
| `stopOnSettle`        | Stops this action's child processes when its thread settles.                                                                                                                                                                                                             |
| `runOnSettle`         | Runs in the thread's worktree whenever the thread settles (skipped in main checkouts).                                                                                                                                                                                   |

In the worktree, agents can check `hobotnica_worktree_status`. Once `setupActive` is false, check `setupScript.status` before relying on installed dependencies. A completed script reports its exit code, duration, terminal ID and recent output. Results stay in memory for 15 minutes after preparation ends. A missing result gives no assurance that setup succeeded.

Hobotnica ignores the removed `previewUrl`, `autoOpenPreview`, `verifyGates`, and `worktreeLayout` fields when it reads older project files, so the rest of the file, including its scripts, still loads (your editor's `$schema` validation may still flag them).

> Note: Only the project folder's `hobotnica.json` (or fallback `t3.json`) is read; config files in nested repositories are ignored.
