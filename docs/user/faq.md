# FAQ

## Is Hobotnica a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK, Codex App Server, or Google Antigravity's ACP runtime. Hobotnica drives those harnesses through one local cockpit and orchestration server; it requires at least one installed, authenticated provider.

Supported providers: **Claude Code**, **Codex**, **Google Antigravity**, **Grok Build**, **DeepSeek**, and any local [ACP-compatible agent](./providers-acp.md), such as `glm-acp-agent` for GLM / Z.AI with `Z_AI_API_KEY`. See [Provider setup](./install.md#providers).

## Can I use Hobotnica with my existing Claude Code or Codex subscription?

Yes. Hobotnica is free and does not resell tokens. You authenticate directly with your provider CLI on your machine (`claude auth login`, `codex login`, or Google sign-in for Antigravity).

## Does Hobotnica send my code to third-party servers?

No. Hobotnica binds strictly to loopback (`127.0.0.1`) by default and has no cloud relay or telemetry service. Your code and prompts go directly from your machine to your chosen provider.

## Can I run Hobotnica alongside an existing `~/.t3` installation?

Yes. Hobotnica stores production data under `~/.local/share/hobotnica/userdata` (and development data under `<repo>/.hobotnica/dev`). Runtime guards (`StockT3HomeForbiddenError`) explicitly refuse any path, symlink, or SQLite hardlink resolving into stock `~/.t3`, so Hobotnica never reads, locks, or modifies `~/.t3`.

## Can I use multiple accounts or API routers like OpenRouter?

Yes. You can configure additional provider instances in `userdata/settings.json` with separate config directories (`CLAUDE_CONFIG_DIR`, `CODEX_HOME` / shadow home) or custom environment variables such as OpenRouter endpoints. See [Claude](./providers-claude.md#multiple-accounts-and-presets) and [Codex](./providers-codex.md#use-multiple-accounts).

## How do I open Hobotnica if the server is already running?

Run `hobotnica open` (or `hobotnica open --print`) to mint a fresh single-use `#nonce=` launch URL for the running server, or launch `~/.local/bin/hobotnica-open` if you installed the [Linux user service](./background-service.md).

## Worktrees are eating my disk. How do I clean them up?

Configure automatic worktree cleanup in `userdata/settings.json` (see [Settings and project overrides](./project-settings.md#worktree-settings)) and compact the SQLite database offline with `hobotnica doctor` ([Reclaim database space](./background-service.md#reclaim-database-space)). Agents can also remove merged, clean child worktrees. Ask an agent to call `hobotnica_worktree_cleanup` with a thread ID, task IDs, a wave ID, or several wave IDs (`waveIds`).

## Why is my provider not showing up or marked unavailable?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` seen by the server (especially under `systemd --user` or version managers like mise/fnm/nvm). Authenticate in your terminal first (`claude auth login` or `codex login`), check the provider card in **Settings → Providers & Auth** (`Ctrl+S`), and click **Refresh**. If a slow machine hits readiness probe timeouts, raise `HOBOTNICA_CODEX_PROBE_TIMEOUT_MS` or `HOBOTNICA_CLAUDE_PROBE_TIMEOUT_MS` and restart.
