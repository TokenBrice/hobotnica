# Settings and project overrides

Hobotnica separates **Cockpit UI preferences** (saved locally in browser storage, such as stream width, sidebar collapse, and raw delegation tool visibility) from **server settings** (stored on disk at `<hobotnica-home>/userdata/settings.json`, default `~/.local/share/hobotnica/userdata/settings.json`).

Open **Settings** anytime with `Ctrl+S` (`Cmd+,` on macOS) or from the gear on the command strip. Use the left rail to select a category and the row above the controls to select a section.

## Cockpit Settings tabs

- **Providers & Auth** groups setup and routing separately.
  - **Connections** shows the binary, account and models for each provider. Jump to a provider, then expand **Configuration** to edit its settings. Sign in to Antigravity, choose a local ACP command or manage API keys here.
  - **Limits & routing** shows quota reports and the [failover policy and chain](./usage.md#quotas-and-failover-settings).
- **General** groups preferences by task.
  - **Interface** sets the language, theme, HUD intensity, stream width (`Comfortable` at 744px, `Wide` at 1152px or `Full`), **Tool grouping** (`Off`, `Routine tools`, or `Finished turns`), and **Show raw delegation tool calls in timeline**.
  - **Defaults** sets the model, permission mode, workspace mode and **New worktrees fetch latest remote ref** for new threads.
  - **Projects** shows registered projects, the worktree directory and the **Clone / Add Project base directory**. A blank auto-settle interval disables it. Enter 1 to 90 days to settle idle threads automatically. You can also settle a thread when its linked pull request merges.
  - **Integrations** contains desktop notifications, Wayland and Hyprland presence, ClaudeVille portraits, the bridge status and **Test Connection**.
  - **System** shows the running build and lets you open the server's `settings.json` in your editor.
- **Teams & Rosters**: Create, edit, and delete [team rosters](./subagents.md#team-rosters), override rosters a repository shares in `hobotnica.json`, and set **Delegation guidance**, up to 1,000 characters of rules the orchestrating agent reads as `operatorGuidance`.
- **Voice**: Set up [microphone dictation](./voice.md), choose a local speech-to-text service, record a shortcut, set the trigger mode, manage spellings, opt into model cleanup or enable the external dictation bridge.
- **Keybindings**: Read-only shortcut reference (letter shortcuts follow your active Latin keyboard layout and are AZERTY-safe; number-row shortcuts use physical number-row keys).

## Change the interface language

Open **Settings → General → Interface** and choose **English** or **Српски (ћирилица)**. The change applies immediately and is saved in the local cockpit profile. To switch back, choose **Подешавања → Опште → Интерфејс → English**. The command palette accepts Serbian and English action names.

Switching languages updates the labels in open conversations and saved history, including expanded tool groups, elapsed times and delegated-task notices. Commands, file paths, task names, model identifiers, agent-written text and raw output keep their original wording. Custom provider messages that Hobotnica cannot identify as generated labels also stay as received.

## Remove a project

Remove a registered project with the trash icon on its row in **Settings → General → Projects**, or right-click the project in the Navigation Rail's project switcher and choose **Remove**. Both ask for confirmation first.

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

`defaultInteractionMode` is the exception: the value in `hobotnica.json` beats the server default.

## Worktree settings

Server-level and project-level worktree options live in `userdata/settings.json` and `hobotnica.json`:

- **Default workspace mode**: `"local"` or `"worktree"` (`defaultThreadEnvMode`).
- **Branch naming**: Configurable branch prefix or semantic naming rules.
- **Submodules**: `"recursive"` (default), `"top-level"`, or `"none"` (`worktreeSubmodules`).
- **Sparse checkout**: Set `"worktreeSparsePatternsPath"` in `hobotnica.json` to a repo-relative Git sparse-checkout pattern file (non-cone syntax; Git 2.35+).
- **Worktree location**: Set `"worktreesDirectory"` in `userdata/settings.json` to store new worktrees in a custom absolute path (default `<hobotnica-home>/worktrees`).
- **Automatic cleanup**: Configure worktree retention rules in `userdata/settings.json` (inactive days, days after settlement, merged PRs, and local-change protection). Worktrees with active sessions are never auto-deleted. A worktree shared by several threads is kept too, unless they are one thread and its own subagents or side chats and all of them are idle.
- On Linux, Hobotnica can remove **installed packages** after seven idle days by default. It removes only Git-ignored `node_modules` folders from managed worktrees and keeps the checkout and local changes. It skips installs below 50 MiB, recent installs, locked worktrees and worktrees in use. If you configure worktree removal rules, package cleanup applies when those rules are due but local changes keep the checkout. Set `"worktreeCleanup": { "mode": "off" }` to disable both. Run your package manager’s install command when you return to a pruned worktree.

## Keep the default branch current

When `defaultAutoPull` is `true` for a project (`projectSettingsOverrides["<projectId>"].defaultAutoPull` in `userdata/settings.json`), Hobotnica fast-forwards clean default-branch checkouts from their configured upstream while skipping checkouts with local edits, untracked files, local commits, other branches, or no upstream.
