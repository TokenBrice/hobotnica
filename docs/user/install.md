# Install Hobotnica

Hobotnica runs coding agents on your machine via a local Node server (`hobotnica`) and serves the browser-based Cockpit UI over loopback (`127.0.0.1`, default port `3873`).

## Requirements

- **Node.js / Vite+ (`vp`)**: Install [Vite+](https://viteplus.dev/guide/) (`vp` manages the pinned Node runtime from `package.json`).
- **At least one installed, authenticated coding agent**: Hobotnica drives agent harnesses already installed on your machine—**Claude Code**, **Codex**, **Antigravity**, or any **ACP** agent. You can start Hobotnica first and finish provider setup in **Settings → Providers & Auth** (`Ctrl+,`).

## Build and run from source

```bash
curl -fsSL https://vite.plus | bash
vp i
vp run --filter hobotnica build
node apps/server/dist/bin.mjs
```

This builds `apps/server/dist/bin.mjs` alongside the bundled Cockpit UI in `apps/server/dist/client/` and opens Hobotnica in your browser with a single-use `#nonce=` launch URL.

| Task                                         | Command                                                                          |
| -------------------------------------------- | -------------------------------------------------------------------------------- |
| Start server and open Cockpit in browser     | `hobotnica` (or `hobotnica ./my-project`)                                        |
| Start server headless (no browser)           | `hobotnica serve`                                                                |
| Mint a fresh launch URL for a running server | `hobotnica open` (or `hobotnica open --print`)                                   |
| Inspect and compact SQLite database          | `hobotnica doctor` ([Details](./background-service.md#reclaim-database-space))   |
| Install Linux `systemd --user` service       | `./packaging/linux/install-user-service.sh` ([Details](./background-service.md)) |

Production state defaults to `~/.local/share/hobotnica/userdata` (configurable via `--base-dir` or `HOBOTNICA_HOME`). Runtime guards (`StockT3HomeForbiddenError`) refuse any path resolving into stock `~/.t3`.

If `hobotnica` reports a server is already running for that data directory, run `hobotnica open` to mint a fresh launch URL, or pass a separate `--base-dir`. Run `hobotnica --help` for all commands.

## Linux user service and Wayland launcher

On Linux (especially Wayland / Hyprland), use the opt-in installer in `packaging/linux/`:

```bash
./packaging/linux/install-user-service.sh --dry-run
./packaging/linux/install-user-service.sh
```

This installs `hobotnica.service` (`systemd --user`), `~/.local/bin/hobotnica-open` (isolated native Wayland Chromium window launcher), and `~/.local/share/applications/hobotnica.desktop`. See [Linux background service & Hyprland](./background-service.md) and [packaging/linux/README.md](../../packaging/linux/README.md) for details.

## Providers

Open **Settings → Providers & Auth** (`Ctrl+,`) to inspect binary status, authentication state, and available models for each provider, or click **Refresh All** to re-probe.

| Provider        | Install and authenticate                                                                                                                                    | Guide                                     |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**       | Install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.                                                                         | [Codex](./providers-codex.md)             |
| **Claude**      | Install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`.                                                                  | [Claude](./providers-claude.md)           |
| **Antigravity** | Install the managed runtime and click **Sign in with Google** (or **Use agy CLI sign-in**) in Settings.                                                     | [Antigravity](./providers-antigravity.md) |
| **ACP / GLM**   | Configure an [ACP Registry](https://agentclientprotocol.com/get-started/registry) agent or local ACP command (such as `glm-acp-agent` with `Z_AI_API_KEY`). | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers or systemd services), configure its binary path in `userdata/settings.json` or ensure the service `PATH` includes it.
- **Multiple instances**: Add extra provider instances in `userdata/settings.json` for separate accounts, API keys, or custom endpoints.

### Provider check timeouts

If a working CLI times out during Hobotnica's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd unit override) and restart:

```bash
HOBOTNICA_CODEX_PROBE_TIMEOUT_MS=60000 HOBOTNICA_CLAUDE_PROBE_TIMEOUT_MS=60000 hobotnica serve
```

## Next steps

- [User guide index](./README.md): overview of how Hobotnica works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Linux background service & Hyprland](./background-service.md): run Hobotnica under `systemd --user`.
