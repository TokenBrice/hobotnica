<p align="center">
  <img src="./apps/cockpit/public/favicon.svg" width="80" height="80" alt="Hobotnica logo" />
</p>

<h1 align="center">Hobotnica (Хоботница) <code>v0.1</code></h1>

<p align="center">
  Local-first, high-performance GUI and event-sourced Node WebSocket server for orchestrating coding agents.
</p>

<p align="center">
  <a href="#quickstart"><strong>Quickstart</strong></a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="./packaging/linux/README.md">Linux Service</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="./SECURITY.md">Security</a>
</p>

Hobotnica runs your locally installed coding agents — **Claude Code**, **Codex**, **Antigravity**, and **ACP** providers — behind a single loopback-first server and a minimal, zero-Effect React cockpit. Bring your own subscriptions and CLI logins; Hobotnica does not resell tokens or phone home.

## Highlights

- **Zero-Effect React cockpit with hard size and render budgets.** `apps/cockpit` ships without the Effect runtime and is verified on every build against strict gzip caps (`entryJsGz <= 170 KB`, `entryCssGz <= 15 KB`, lazy `@pierre/words` chunk `<= 95 KB`).
- **Flat obsidian UI built for daily focus.** Dark-first surfaces, per-repository favicons (auto-discovered or pinned via `hobotnica.json`), zero `backdrop-filter`, and zero continuously repainting animations.
- **Lineage Fleet & Council Compare.** Orchestrate parallel multi-agent delegation waves, inspect live child runs in the fleet rail, and compare multiple agent responses side by side before committing to a direction.
- **Subagent-only MCP policy.** `/mcp` admits only per-thread bearer credentials issued by `McpSessionRegistry`, rejects browser cookies and `Origin` headers, enforces runtime-mode ceilings, and hides parent-only tools from delegated subagents.
- **First-class Linux desktop integration.** Ships with an opt-in `systemd --user` service, an isolated native Wayland Chrome app launcher (`hobotnica-open`), an XDG desktop entry, and Hyprland Lua window rules with focus dispatch.
- **Optional ClaudeVille bridge.** Loopback-only telemetry and focus bridge (`HOBOTNICA_CLAUDEVILLE_BRIDGE=1`) authenticated with a `0600` shared bearer token.
- **Strict isolation from stock `~/.t3`.** Runtime startup, the dev runner, the Linux installer, and the launcher all hard-fail if `HOBOTNICA_HOME` or any state path resolves into `~/.t3` or hardlinks to a stock `~/.t3` database.

## Architecture

| Path                                   | Role                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`apps/server`](./apps/server)         | Event-sourced Node HTTP/WebSocket server (`hobotnica` CLI), orchestration engine, provider drivers (Claude Code, Codex, Antigravity, ACP), checkpointing, local auth & loopback guard, MCP server, and ClaudeVille/Hyprland bridge.                                                                                                        |
| [`apps/cockpit`](./apps/cockpit)       | Lightweight, zero-Effect React + Tailwind + Zustand cockpit UI bundled into `apps/server/dist/client/` for production serving.                                                                                                                                                                                                             |
| [`packages/*`](./packages)             | Shared workspace packages: wire schemas & type-only cockpit contracts (`contracts`), shared utilities (`shared`), provider/ACP runtimes (`provider-core`, `provider-acp`, `provider-acp-registry`, `effect-acp`, `effect-codex-app-server`), secret providers (`secret-provider-*`), and source control integrations (`source-control-*`). |
| [`packaging/linux`](./packaging/linux) | Opt-in `systemd --user` service template, isolated Wayland Chrome launcher (`hobotnica-open.sh`), `install-user-service.sh`, XDG `.desktop` entry, and Hyprland Lua rules.                                                                                                                                                                 |

## Quickstart

### Prerequisites

- **Node.js `26.13.1`** for monorepo development (matching `engines.node` in [`package.json`](./package.json); the bundled server supports Node `^22.16 || ^23.11 || >=24.10`).
- **[Vite+ (`vp`)](https://vite.plus)** (manages workspace tasks and `pnpm@12.14.0`).
- At least one installed and authenticated coding agent CLI (for example `claude`, `codex`, or an ACP agent).

### Clone and run in development

```bash
git clone https://github.com/TokenBrice/hobotnica.git
cd hobotnica
vp i
vp run dev
```

`vp run dev` starts the server on port `13873` and the cockpit Vite dev server on port `5833` in single-origin proxy mode, storing isolated development state in `.hobotnica/dev` inside the checkout. Open the launch URL printed in the terminal.

### Build and verify the production artifact

```bash
vp run build
TMPDIR=/tmp node scripts/smoke-installed-artifact.ts
```

`vp run build` compiles the cockpit and packs `apps/server/dist/bin.mjs` with the static cockpit under `apps/server/dist/client/`. The smoke script stages the artifact in an isolated temporary directory and verifies the CLI, zero-Effect client sourcemaps, CSS discipline, gzip budgets, helper workers, and authenticated/unauthenticated HTTP routes.

### Install as a Linux user service

For daily use on Linux (including native Wayland Chrome app launch, Hyprland Lua rules, and optional ClaudeVille coexistence), follow [`packaging/linux/README.md`](./packaging/linux/README.md):

```bash
vp run --filter hobotnica build
./packaging/linux/install-user-service.sh --dry-run
./packaging/linux/install-user-service.sh
```

## Configuration

- **Repository configuration (`hobotnica.json`).** Place a `hobotnica.json` at the root of any repository to configure its icon (`iconPath`), worktree setup scripts, and project actions (see [`./hobotnica.json`](./hobotnica.json)). Existing `t3.json` files remain supported as an automatic fallback.
- **Environment variables (`.env.example`).** All server, logging, OTLP, launcher, Hyprland, and ClaudeVille bridge options are optional and documented in [`./.env.example`](./.env.example).

## Documentation

- [Documentation index](./docs/README.md)
- [Development runbook](./docs/operations/00_development.md)
- [Linux production service & Wayland launcher](./packaging/linux/README.md)
- [Contributing guide](./CONTRIBUTING.md)
- [Security policy & threat model](./SECURITY.md)

## License & Upstream Attribution

Hobotnica is licensed under the [MIT License](./LICENSE).

**Hobotnica** is an independent, unofficial open-source fork based on the MIT-licensed source code of T3 Code. Hobotnica is not affiliated with, sponsored by, or endorsed by T3 Tools, Inc.
