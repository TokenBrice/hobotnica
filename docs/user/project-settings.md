# Settings and project overrides

Hobotnica separates **Cockpit UI preferences** (saved locally in browser storage, such as stream width, sidebar collapse, and raw delegation tool visibility) from **server settings** (stored on disk at `<hobotnica-home>/userdata/settings.json`, default `~/.local/share/hobotnica/userdata/settings.json`).

Open **Settings** anytime with `Ctrl+,` (`Cmd+,` on macOS) or from the Navigation Rail footer.

## Cockpit Settings tabs

- **Providers & Auth**: Inspect binary version, authentication status, and model count for **Codex**, **Claude**, **Antigravity**, **GLM (Z.AI)**, and any extra configured instances; sign in/out of Antigravity (Google OAuth or `agy` CLI import); configure local ACP command path/arguments; and trigger **Refresh All**.
- **General**:
  - **Defaults for new threads**: Default model, permission mode (`Supervised`, `Auto-accept edits`, `Auto`, `Full access`), workspace mode (`Local` vs `Worktree`), and **New worktrees fetch latest remote ref**.
  - **Workspace paths & registered projects**: Configure the **Clone / Add Project base directory**, inspect the worktrees directory, and view registered projects.
  - **Timeline & Cockpit**:
    - **Stream width**: `Comfortable` (744px), `Wide` (1152px), or `Full` (100%).
    - **Auto-settle inactive threads after (days)**: Blank disables; whole number from `1` to `90` days settles idle threads automatically.
    - **Auto-settle thread on PR merge**: Automatically settles a thread once its linked GitHub PR merges.
    - **Show raw delegation tool calls in timeline**: Displays low-level subagent dispatch/status tool rows alongside delegation wave cards.
  - **Open settings.json in editor**: Opens `userdata/settings.json` directly in your configured editor for advanced server settings.
- **Keybindings**: Physical-key (`event.code`) shortcut reference, live validation issues for `userdata/keybindings.json`, and **Open keybindings.json**.
- **ClaudeVille Bridge**: Displays loopback target (`127.0.0.1:4000`), telemetry protocol (`hobotnica-telemetry.v1`), expected Hyprland window class, live eligible subagent count, bridge token path, a **Show ClaudeVille agent portraits** toggle (displays villager portraits in the navigation rail, fleet, waves, and inspector when ClaudeVille is running on loopback), and a **Test Connection / Focus ClaudeVille** button.

## Inheritance order

Server settings that a repository can also declare in [`hobotnica.json`](./hobotnica-json.md) (or fallback `t3.json`) resolve in this order:

1. **Project override** in `userdata/settings.json`
2. **Server default** in `userdata/settings.json`
3. **`hobotnica.json`** (or fallback `t3.json`) in the repository root
4. **Built-in default**

## Worktree settings

Server-level and project-level worktree options live in `userdata/settings.json` and `hobotnica.json`:

- **Default workspace mode**: `"local"` or `"worktree"` (`defaultThreadEnvMode`).
- **Branch naming**: Configurable branch prefix or semantic naming rules.
- **Submodules**: `"recursive"` (default), `"top-level"`, or `"none"` (`worktreeSubmodules`).
- **Sparse checkout**: Set `"worktreeSparsePatternsPath"` in `hobotnica.json` to a repo-relative Git sparse-checkout pattern file (non-cone syntax; Git 2.35+).
- **Worktree location**: Set `"worktreesDirectory"` in `userdata/settings.json` to store new worktrees in a custom absolute path (default `<hobotnica-home>/worktrees`).
- **Automatic cleanup**: Configure worktree retention rules in `userdata/settings.json` (inactive days, days after settlement, merged PRs, and local-change protection). Active sessions and shared worktrees are never auto-deleted.

## Keep the default branch current

When `"autoPull": true` is enabled for a project, Hobotnica fast-forwards clean default-branch checkouts from their configured upstream while skipping checkouts with local edits, untracked files, local commits, other branches, or no upstream.
