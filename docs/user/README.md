# Hobotnica User Guide

Welcome to Hobotnica. This guide explains how Hobotnica works, what you need before starting, what to expect, and where to find documentation for every feature.

## How Hobotnica works

Hobotnica is a local, loopback-first control plane and multi-agent cockpit for coding agents. A Node HTTP/WebSocket server (`hobotnica` in `apps/server`) drives the coding agents installed on your machine and serves a fast, zero-Effect React cockpit (`@hobotnica/cockpit` in `apps/cockpit`) in your browser, in the thin Linux/Wayland Tauri v2 desktop shell (`hobotnica-desktop` in `apps/desktop`), or in an isolated Linux Wayland Chromium `--app` window fallback.

### Core concepts

- **Local server & Cockpit**: The `hobotnica` server runs on the machine holding your code and provider CLIs, binding strictly to loopback (`127.0.0.1`, default port `3873`). The browser-based cockpit connects over authenticated HTTP and WebSocket to manage threads, subagent fleets, and GitHub pull requests.
- **Hobotnica drives your existing agents.** Built-in providers are [Codex](./providers-codex.md), [Claude Code](./providers-claude.md), [Google Antigravity](./providers-antigravity.md), [Grok Build](./providers-grok.md), [DeepSeek](./providers-deepseek.md), and any local [ACP-compatible agent](./providers-acp.md), including GLM / Z.AI via `glm-acp-agent`. You can switch providers or models mid-thread and let one agent delegate tasks to another.
- **Projects**: A project points to a folder on your machine (a Git repo or a plain folder).
- **Threads & Worktrees**: Each task gets its own **thread**. Run a thread in the project's main checkout, or create an isolated Git **worktree** so multiple agents can work in parallel without stepping on each other.
- **Nightrunner workspace & five spatial lenses**: Work in the **Nightrunner** UI with up to three side-by-side conversation panes, switch between **Constellation** (`Ctrl+1`), **Synapse** (`Ctrl+2`), **Council** (`Ctrl+3`), **Triage** (`Ctrl+4`), and **Neural Grid** (`Ctrl+5`), and inspect live subagents in the **Fleet Rail** (`Ctrl+D`) and **Live Child Inspector** (`Ctrl+Backquote`).
- **Permission modes**: Control per thread whether an agent asks before acting (**Supervised**), auto-approves file edits (**Auto-accept edits**), uses provider auto-review (**Auto**), or runs without prompts (**Full access**).

## Prerequisites and expectations

- **Bring your own subscription or API keys**: Hobotnica is free and does not resell tokens. You need at least **one installed, authenticated provider** on your machine before starting a thread (for example, `claude auth login`, `codex login`, or signing into Antigravity from Settings).
- **Code stays on your machine**: Your code and prompts go directly from your machine to your chosen provider. Hobotnica binds strictly to loopback by default and has no cloud relay.
- **Isolated runtime home**: Production state lives under `~/.local/share/hobotnica/userdata` (and development runs default to `<repo>/.hobotnica/dev`). Runtime isolation guards (`StockT3HomeForbiddenError`) refuse any path resolving into stock `~/.t3`.
- **Git is optional but unlocks worktrees and PRs**: Branching, isolated worktrees, and GitHub pull request tracking require a Git repository (and `gh` or a GitHub token for PR features).

## Quickstart

1. Install [Vite+](https://viteplus.dev/guide/) and run these commands from your Hobotnica checkout. See [Install Hobotnica](./install.md) for requirements and upgrade steps.

   ```sh
   vp i
   vp run --filter hobotnica build
   vp run start
   ```

2. **Set up at least one agent** via **Settings → Providers & Auth** (`Ctrl+S`), or sign in from your terminal (`claude auth login`, `codex login`).
3. **Add or clone a project** and start a thread ([Working with threads](./thread-sidebar.md)).
4. **Optional — Linux user service, desktop shell & Hyprland**: Install the `systemd --user` service, optional `hobotnica-desktop` Tauri v2 shell, and `hobotnica-open` launcher ([Linux background service](./background-service.md)).

---

## Documentation index

### Getting started

- [Install Hobotnica](./install.md) — Building from source, CLI usage, Linux user service, and provider setup.
- [FAQ](./faq.md) — Common questions on harnesses, subscriptions, isolation, and troubleshooting.

### Everyday workflow

- [Working with threads](./thread-sidebar.md) covers the command fan, Focus, side-by-side conversations, worktrees and searching.
- [Messages and context](./composer.md) — Composer, attachments, queueing/steering, slash commands, and model picker.
- [Permission modes](./permission-modes.md) — Supervised, Auto-accept edits, Auto, Full access, push-hook prompts, and provider differences.
- [Subagents and Fleet Rail](./subagents.md) — Parallel delegated and provider-native subagents, waves and team rosters, Live Child Inspector, Council Compare, and ClaudeVille bridge.
- [Constellation and Neural Grid](./constellation-and-grid.md) — Fleet star map (`Ctrl+1`), live provider load (`Ctrl+5`), and saved-roster capacity previews.
- [Orchestration playbook](./orchestration-playbook.md) — Target inheritance, wake semantics, `task_status` vs. `hobotnica_thread_read`, `task_resume`, and structured outputs.
- [Source control (GitHub)](./source-control.md) — GitHub authentication, adding/cloning projects, PR pills, linked PRs, and PR watching.
- [Visual replies (HTML renders)](./html-renders.md) — Sandboxed inline HTML charts, diagrams, and mockups.

### Projects & customization

- [Settings and project overrides](./project-settings.md) — Cockpit settings tabs, removing projects, `settings.json`, worktree cleanup, and auto-settlement.
- [Project configuration (`hobotnica.json`) and actions](./hobotnica-json.md) — Checked-in repo config (`hobotnica.json`, with `t3.json` fallback), scripts, and schema reference.
- [Text generation models](./text-generation.md) — Fast API models for thread titles, commit messages, and PR descriptions.
- [Keybindings](./keybindings.md) — Cockpit shortcuts (layout-aware letters, AZERTY-safe number-row views, and desktop bindings).
- [Usage and quotas](./usage.md) — Quota micro-bars, usage-limit recovery, and automatic quota failover.

### Providers

- [Codex](./providers-codex.md) — Codex CLI login, shadow-home multi-account, image generation, async questions, and options.
- [Claude](./providers-claude.md) — Multi-account `CLAUDE_CONFIG_DIR`, idle compaction, skills, MCP OAuth, and OpenRouter.
- [Antigravity](./providers-antigravity.md) — Managed runtime, Google/Vertex sign-in and `agy` CLI import, skills, and attachments.
- [Grok Build](./providers-grok.md) — CLI setup, permissions, and X search in direct and delegated threads.
- [DeepSeek](./providers-deepseek.md) — `dsh` CLI setup over ACP, API key, and binary path.
- [ACP providers](./providers-acp.md) — local ACP-compatible agents and GLM (Z.AI) setup with `glm-acp-agent`.

### Integrations & operations

- [Voice dictation](./voice.md) adds speech to a draft using PipeWire and a local speech service or an external dictation tool.
- [Outside agents](./outside-agents.md) — Connecting local MCP clients to `/mcp` with bearer auth, and the outside-agent thread and project tools.
- [Secrets](./secrets.md) — Private in-thread agent secret request cards (`request_secret`).
- [Linux background service & Hyprland](./background-service.md) — `systemd --user` service, `hobotnica-desktop` Tauri v2 shell and Wayland Chrome fallback, ClaudeVille bridge, and `hobotnica doctor`.
- [CLI reference (`hobotnica`)](./cli.md) — Complete overview of `hobotnica` subcommands, including `focus` and `update`.
