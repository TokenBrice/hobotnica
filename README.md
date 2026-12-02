<p align="center">
  <img src="./apps/cockpit/public/favicon.svg" width="80" height="80" alt="Hobotnica logo" />
</p>

<h1 align="center">Hobotnica (Хоботница)</h1>

<p align="center">
  Local-first, loopback-only GUI and event-sourced Node WebSocket server for orchestrating parallel coding agents across Git worktrees.
</p>

<p align="center">
  <a href="#quickstart"><strong>Quickstart</strong></a> ·
  <a href="./docs/user/README.md">User Guide</a> ·
  <a href="./packaging/linux/README.md">Linux Desktop</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="./SECURITY.md">Security</a>
</p>

## Who Hobotnica Is For & Platform Support

Hobotnica is built for developers orchestrating parallel local coding agents ([supported providers](./docs/user/README.md#core-concepts)) across Git worktrees who want a fast, low-overhead local cockpit without Electron bloat or cloud relays. Bring your own CLI logins and subscriptions: Hobotnica does not resell tokens, run hosted proxies, or phone home.

Hobotnica is an independent, unofficial open-source fork of T3 Code, engineered with strict hard-fail runtime isolation from stock `~/.t3` so both tools can coexist safely on the same machine.

| Platform            | Support Level | Details                                                                                                                                                                                                                                                        |
| ------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Linux / Wayland** | First-class   | Opt-in `systemd --user` background service, thin native Wayland Tauri v2 desktop shell ([`apps/desktop`](./apps/desktop) / `hobotnica-desktop`) with isolated Chromium `--app` fallback, XDG desktop entry, and Hyprland Lua window rules with focus dispatch. |
| **macOS & Windows** | Browser-only  | Local loopback Node server (`127.0.0.1:3873`) opened in your regular browser; no native desktop installer or OS packaging yet.                                                                                                                                 |

> **Source-built locally:** Hobotnica is built from source on your machine and ships no prebuilt remote binary downloads (`scripts/install.sh` intentionally refuses remote downloads to uphold the zero phone-home guarantee).

## Key Features

- **Multi-provider threads with BYO CLIs.** Drive every [supported provider](./docs/user/README.md#core-concepts) from one cockpit, with mid-thread provider and model handoff and automatic quota failover between accounts or providers.
- **Parallel orchestration & Git workflow.** Spawn isolated Git worktrees per task (including multi-repo projects), delegate up to 100-seat waves from saved **team rosters**, monitor them in the **Fleet Rail**, drill into subagent streams in the **Live Child Inspector**, compare outputs side by side in **Council Compare**, triage approvals in the **Attention Inbox**, and track linked GitHub PRs and issues.
- **Operator-approved verification gates.** Approve the checks a repository proposes in `hobotnica.json` once, prove worktrees green with recorded receipts, and require them before pull requests are created or merged.
- **Checkpoints and staged releases.** Rewind or fork a thread at any turn's checkpoint, and run the Linux service from staged releases with `hobotnica update stage|activate|rollback`.
- **Flat obsidian UI built for daily focus.** Dark-first surfaces, per-repository favicons (auto-discovered or pinned via `hobotnica.json`), sandboxed inline HTML visual replies (charts, diagrams, mockups), and masked private in-thread secret request cards.
- **First-class Linux desktop & Hyprland integration.** Run the local server under `systemd --user` and launch into the thin native Wayland Tauri v2 shell (`hobotnica-desktop`), with automatic fallback to an isolated native Wayland Chromium `--app` window.
- **Optional ClaudeVille bridge (off by default).** ClaudeVille is an optional local companion pixel-art villager dashboard on `127.0.0.1:4000` that receives live agent telemetry, triggers cockpit focus, and serves optional agent portraits over loopback using a `0600` shared bearer token. It is disabled by default (`HOBOTNICA_CLAUDEVILLE_BRIDGE=0`) and completely safe to ignore if you do not use ClaudeVille.

## Requirements

### To run (built artifact)

- **Node.js 26.13.1 or newer**
- **Git** (plus **`gh` `>= 2.81`** for GitHub PR and issue integration)
- **At least one authenticated coding agent** (see [supported providers](./docs/user/README.md#core-concepts))
- **Chrome / Chromium** (needed for headless HTML render previews or the Chrome `--app` launcher fallback)

### To build / develop from source

- **Node.js `26.13.1`** (matching `engines.node` in [`package.json`](./package.json))
- **[Vite+ (`vp`)](https://viteplus.dev/guide/)** (manages workspace tasks and `pnpm@12.14.0`)

### Optional Linux desktop shell (`apps/desktop`)

- **Rust via `rustup`** (the root [`rust-toolchain.toml`](./rust-toolchain.toml) pins the toolchain)
- Native WebKitGTK / GTK / D-Bus / tray development headers: `pkg-config`, `libdbus-1-dev`, `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, and `libayatana-appindicator3-dev` (or your distro's equivalents)

## Quickstart

### 1. Clone, build, and run locally

```bash
git clone https://github.com/TokenBrice/hobotnica.git
cd hobotnica
vp i
vp run build
```

Run the standalone production server (default loopback `127.0.0.1:3873`, state under `~/.local/share/hobotnica`):

```bash
node apps/server/dist/bin.mjs
# or:
vp run start
```

Or run the live development stack (`5833` Vite proxy → `13873` server, isolated dev state in `.hobotnica/dev` inside the checkout):

```bash
vp run dev
```

Open the single-use `#nonce=` launch URL printed in the terminal.

### 2. Install the Linux user service & desktop shell

For daily use on Linux (including the native Wayland Tauri v2 shell, isolated Chrome fallback, Hyprland Lua rules, and optional ClaudeVille coexistence), see [`packaging/linux/README.md`](./packaging/linux/README.md):

```bash
vp run --filter hobotnica build
vp run desktop:build   # optional: builds apps/desktop/target/release/hobotnica-desktop
./packaging/linux/install-user-service.sh --dry-run
./packaging/linux/install-user-service.sh
```

### 3. Verify the production artifact

```bash
vp run build && TMPDIR=/tmp vp run smoke:artifact
```

This packs `apps/server/dist/bin.mjs` with the static cockpit under `apps/server/dist/client/`, stages the artifact in an isolated temporary directory, and verifies the CLI, zero-Effect client sourcemaps, CSS rules, gzip budgets, helper workers, and authenticated/unauthenticated HTTP routes.

## Architecture & Security Invariants

| Path                                   | Role                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`apps/server`](./apps/server)         | Event-sourced Node HTTP/WebSocket server (`hobotnica` CLI), orchestration engine, provider drivers (`BUILT_IN_DRIVERS`), checkpointing, local auth & loopback guard, MCP server, and optional ClaudeVille/Hyprland bridge.                                                                                                                                                                                                                      |
| [`apps/cockpit`](./apps/cockpit)       | Lightweight, zero-Effect React + Tailwind + Zustand cockpit UI bundled into `apps/server/dist/client/` for production serving.                                                                                                                                                                                                                                                                                                                  |
| [`apps/desktop`](./apps/desktop)       | Thin Linux/Wayland Tauri v2 desktop shell (`hobotnica-desktop`) loading the local loopback server with isolated WebKitGTK storage, native zoom controls, single-instance focus, and zero JS→Rust IPC.                                                                                                                                                                                                                                           |
| [`packages/*`](./packages)             | Shared workspace packages: wire schemas & type-only cockpit contracts (`contracts`), shared utilities (`shared`), provider/ACP runtimes (`provider-core`, `provider-acp`, `provider-acp-registry`, `provider-grok`, `provider-deepseek`, `effect-acp`, `effect-codex-app-server`), test harnesses (`provider-testing`, `source-control-testing`), secret providers (`secret-provider-*`), and source control integrations (`source-control-*`). |
| [`packaging/linux`](./packaging/linux) | Opt-in `systemd --user` service template, desktop/Chrome launcher (`hobotnica-open.sh`), `install-user-service.sh`, XDG `.desktop` entry, and Hyprland Lua window rules.                                                                                                                                                                                                                                                                        |

Key engineering and security invariants enforced by tests and build gates:

- **Zero-Effect cockpit with hard gzip budgets:** `apps/cockpit` never imports runtime code from `effect` or `@hobotnica/*` beyond a few pure, allowlisted `@hobotnica/shared/*` subpaths, and every build is gated against `entryJsGz <= 175 KB`, `entryCssGz <= 15 KB`, and lazy `@pierre/words <= 95 KB`.
- **Lean rendering discipline:** Zero `backdrop-filter`, zero `@keyframes` or continuously looping animations, and untrusted HTML render iframes run sandboxed without `allow-same-origin`.
- **Strict `/mcp` authentication boundary:** `/mcp` admits per-thread bearer credentials issued by `McpSessionRegistry` (enforcing `subagent` runtime ceilings and `hiddenFromSubagents` tool filtering) and the durable local owner token (used by `hobotnica thread` and external local MCP clients), while rejecting browser cookies and `Origin` headers.
- **Hard `~/.t3` isolation:** The server runtime, dev runner, Linux installer, desktop shell, and launcher all hard-fail if `HOBOTNICA_HOME` or any state path resolves into `~/.t3` or hardlinks to a stock `~/.t3` database.

## Configuration

- **Repository configuration (`hobotnica.json`):** Place a `hobotnica.json` at the root of any repository to configure its icon (`iconPath`), worktree defaults, setup/cleanup scripts, multi-repo rules, team rosters, and verification gates (see [`./hobotnica.json`](./hobotnica.json) and [Project configuration](./docs/user/hobotnica-json.md)). Existing `t3.json` files remain supported as an automatic fallback.
- **Environment variables (`.env.example`):** All server, logging, OTLP, desktop/launcher, provider, Hyprland, and ClaudeVille bridge options are optional and documented in [`./.env.example`](./.env.example).

## Documentation

- [User Guide & feature index](./docs/user/README.md)
- [Documentation index (user, internals, runbooks)](./docs/README.md)
- [Development runbook](./docs/operations/00_development.md)
- [Linux user service, desktop shell & Hyprland packaging](./packaging/linux/README.md)
- [Contributing guide](./CONTRIBUTING.md)
- [Security policy & threat model](./SECURITY.md)
- [Changelog](./CHANGELOG.md)
- [Code of Conduct](./CODE_OF_CONDUCT.md)

## License & Upstream Attribution

Hobotnica is licensed under the [MIT License](./LICENSE).

**Hobotnica** is an independent, unofficial open-source fork based on the MIT-licensed source code of T3 Code. Hobotnica is not affiliated with, sponsored by, or endorsed by T3 Tools, Inc.
