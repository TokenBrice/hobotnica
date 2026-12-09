# Settings and project overrides

Hobotnica separates **Cockpit UI preferences** (saved locally in browser storage, such as stream width, sidebar collapse, and raw delegation tool visibility) from **server settings** (stored on disk at `<hobotnica-home>/userdata/settings.json`, default `~/.local/share/hobotnica/userdata/settings.json`).

Open **Settings** anytime with `Ctrl+,` (`Cmd+,` on macOS) or from the Navigation Rail footer.

## Cockpit Settings tabs

- **Providers & Auth**: Inspect binary version, authentication status, and model count for **Codex**, **Claude**, **Antigravity**, **GLM (Z.AI)**, **Grok**, **DeepSeek**, and any extra configured instances; sign in/out of Antigravity (Google OAuth or `agy` CLI import); configure local ACP command path/arguments and the DeepSeek API key; set **Quotas & Failover** (see [Usage and quotas](./usage.md#quotas-and-failover-settings)); and trigger **Refresh All**.
- **General**:
  - **Defaults**: Default model, permission mode (`Supervised`, `Auto-accept edits`, `Auto`, `Full access`), workspace mode (`Local` vs `Worktree`), and **New worktrees fetch latest remote ref**.
  - **Projects & Storage**: Configure the **Clone / Add Project base directory**, inspect the worktrees directory, and manage registered projects (see [Remove a project](#remove-a-project)).
  - **Timeline & Cockpit**:
    - **Stream width**: `Comfortable` (744px), `Wide` (1152px), or `Full` (100%).
    - **Auto-settle inactive threads after (days)**: Blank disables; whole number from `1` to `90` days settles idle threads automatically.
    - **Auto-settle thread on PR merge**: Automatically settles a thread once its linked GitHub PR merges.
    - **Show raw delegation tool calls in timeline**: Displays low-level subagent dispatch/status tool rows alongside delegation wave cards.
  - **Integrations**: The ClaudeVille bridge (loopback target `127.0.0.1:4000`, protocol `hobotnica-telemetry.v1`, Hyprland window class, token path, live eligible subagent count, and a **Test Connection** button), **Show ClaudeVille agent portraits**, **Wayland / Hyprland presence** (status file for Waybar and desktop shell badges), and **Desktop notifications** (`Off` by default, `Needs you` for operator requests only, or `All` including run and wave completions).
  - **Open settings.json in editor**: Opens `userdata/settings.json` directly in your configured editor for advanced server settings.
- **Teams & Rosters**: Create, edit, and delete [team rosters](./subagents.md#team-rosters), override rosters a repository shares in `hobotnica.json`, and set **Delegation guidance**, up to 1,000 characters of rules the orchestrating agent reads as `operatorGuidance`.
- **Keybindings**: Read-only physical-key (`event.code`) shortcut reference.

## Remove a project

Remove a registered project with the trash icon on its row in **Settings → General → Projects & Storage**, or right-click the project in the Navigation Rail's project switcher and choose **Remove**. Both ask for confirmation first.

- Removing a project unregisters it from Hobotnica. The project folder on disk is kept.
- If the project still has threads, the confirmation warns that every thread in it (including archived and older ones) and its history will be deleted and any running work will stop, and the button changes to **Remove project and threads**. Clean thread worktrees may be removed if worktree cleanup on delete is enabled.
- The built-in scratch workspace cannot be removed, and removal is refused while a repository clone is still in progress.
- If the removed project was selected in the project switcher, the rail falls back to **All projects**.
- Outside agents can call `hobotnica_project_delete` (with `force: true` for a project that has threads) over [`/mcp`](./outside-agents.md).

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
