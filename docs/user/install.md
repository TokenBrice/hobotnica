# Install Hobotnica

Hobotnica runs coding agents on your machine via a local Node server (`hobotnica`) and serves the browser-based Cockpit UI over loopback (`127.0.0.1`, default port `3873`).

> **Source-built locally:** Hobotnica is built from source on your machine and ships no prebuilt remote binary downloads (`scripts/install.sh` intentionally refuses remote downloads to preserve the zero phone-home guarantee).

## Requirements

### To run (built artifact)

- **Node.js 26.13.1 or newer**
- **Git** (plus **`gh` `>= 2.81`** for GitHub PR and issue integration)
- **At least one installed, authenticated coding agent**: Hobotnica drives agent harnesses already installed on your machine: **Claude Code**, **Codex**, **Antigravity**, **Grok Build**, **DeepSeek**, or any local **ACP** agent (such as `glm-acp-agent` for GLM / Z.AI). You can start Hobotnica first and finish provider setup in **Settings → Providers & Auth** (`Ctrl+S`).
- **Chrome / Chromium**: Required for server-side headless HTML render previews or the Linux Chrome `--app` launcher fallback.

### To build / develop from source

- **Node.js `26.13.1`** (matching `engines.node` in `package.json`)
- **[Vite+ (`vp`)](https://viteplus.dev/guide/)**: Manages workspace builds, tests, and `pnpm@12.14.0`.

### Optional Linux desktop shell (`apps/desktop`)

- **Rust toolchain** (`rustc` / `cargo`, MSRV 1.90+)
- Native WebKitGTK / GTK / D-Bus / tray development packages: `pkg-config`, `libdbus-1-dev`, `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, and `libayatana-appindicator3-dev` (or distro equivalents)

## Build and run from source

```bash
curl -fsSL https://vite.plus | bash
vp i
vp run --filter hobotnica build
vp run start
```

`vp run --filter hobotnica build` builds `apps/server/dist/bin.mjs` alongside the bundled Cockpit UI in `apps/server/dist/client/`. Running `vp run start` (or `node apps/server/dist/bin.mjs`) starts the standalone production server on `127.0.0.1:3873` and opens Hobotnica in your browser with a single-use `#nonce=` launch URL.

| Task                                         | Command                                                                          |
| -------------------------------------------- | -------------------------------------------------------------------------------- |
| Start server and open Cockpit in browser     | `node apps/server/dist/bin.mjs` or `hobotnica` (or `hobotnica ./my-project`)     |
| Start server headless (no browser)           | `hobotnica serve`                                                                |
| Mint a fresh launch URL for a running server | `hobotnica open` (or `hobotnica open --print`)                                   |
| Build optional Linux Tauri v2 desktop shell  | `vp run desktop:build`                                                           |
| Inspect and compact SQLite database          | `hobotnica doctor` ([Details](./background-service.md#reclaim-database-space))   |
| Install Linux `systemd --user` service       | `./packaging/linux/install-user-service.sh` ([Details](./background-service.md)) |

Production state defaults to `~/.local/share/hobotnica/userdata` (configurable via `--base-dir` or `HOBOTNICA_HOME`). Runtime guards (`StockT3HomeForbiddenError`) refuse any path resolving into stock `~/.t3`.

If `hobotnica` reports a server is already running for that data directory, run `hobotnica open` to mint a fresh launch URL, or pass a separate `--base-dir`. Run `hobotnica --help` for all commands.

## Linux user service, desktop shell, and Wayland launcher

On Linux (especially Wayland / Hyprland), optionally build the native Tauri v2 desktop shell (`apps/desktop`) and use the opt-in installer in `packaging/linux/`:

```bash
vp run --filter hobotnica build
vp run desktop:build   # optional: builds apps/desktop/target/release/hobotnica-desktop
./packaging/linux/install-user-service.sh --dry-run
./packaging/linux/install-user-service.sh
```

This installs `hobotnica.service` (`systemd --user`), `~/.local/bin/hobotnica-open`, `~/.local/bin/hobotnica-desktop` (when built), `~/.local/share/applications/hobotnica.desktop`, and `~/.local/share/icons/hicolor/scalable/apps/hobotnica.svg`. If `hobotnica-desktop` is omitted, `hobotnica-open` automatically falls back to an isolated native Wayland Chromium `--app` window. See [Linux background service & Hyprland](./background-service.md) and [packaging/linux/README.md](../../packaging/linux/README.md) for details.

## Upgrading

Check out the new release and run `vp i` and `vp run --filter hobotnica build` again. For a foreground server, stop the old process and launch the new build with `vp run start`. If you use the Linux service, follow the [service upgrade steps](./background-service.md#upgrading-the-user-service). Keep the same data directory and port to retain your threads and browser session. The connected server version appears in both the Threads rail footer and **Settings → General → System**.

## Providers

Open **Settings → Providers & Auth** (`Ctrl+S`) to inspect binary status, authentication state, and available models for each provider, or click **Refresh All** to re-probe.

| Provider        | Install and authenticate                                                                                         | Guide                                     |
| --------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**       | Install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.                              | [Codex](./providers-codex.md)             |
| **Claude**      | Install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`.                       | [Claude](./providers-claude.md)           |
| **Antigravity** | Install the managed runtime and click **Sign in with Google** (or **Use agy CLI sign-in**) in Settings.          | [Antigravity](./providers-antigravity.md) |
| **Grok**        | Install the Grok Build CLI, run `grok login`, and enable **Grok** in Settings.                                   | [Grok](./providers-grok.md)               |
| **DeepSeek**    | Install the `dsh` CLI, enable **DeepSeek** in Settings, and save your `DEEPSEEK_API_KEY`.                        | [DeepSeek](./providers-deepseek.md)       |
| **ACP / GLM**   | Install a local ACP-compatible agent (such as `glm-acp-agent` with `Z_AI_API_KEY`) and configure it in Settings. | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers or systemd services), configure its binary path in `userdata/settings.json` or ensure the service `PATH` includes it.
- **Multiple instances**: Add extra provider instances in `userdata/settings.json` for separate accounts, API keys, or custom endpoints.

### Provider check timeouts

If a working CLI times out during Hobotnica's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd unit override) and restart:

```bash
HOBOTNICA_CODEX_PROBE_TIMEOUT_MS=60000 HOBOTNICA_CLAUDE_PROBE_TIMEOUT_MS=60000 hobotnica serve
```

For local ACP agents such as `glm-acp-agent`, the variable is `HOBOTNICA_ACP_REGISTRY_PROBE_TIMEOUT_MS` (default 60000).

## Next steps

- [User guide index](./README.md): overview of how Hobotnica works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Linux background service & Hyprland](./background-service.md): run Hobotnica under `systemd --user`.
