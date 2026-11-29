# Changelog

All notable changes to Hobotnica are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.3] - 2026-11-29

### Added

- Release version checks, a dry-run version bump command, and a tag-triggered GitHub Release workflow with notes from this changelog.
- Installed-artifact checks for the CLI version, shipped SVG, and authenticated Cockpit startup in headless Chromium. CI also verifies orchestration transfer budgets.

### Changed

- Refined the Obsidian Cockpit layout, thread context menus, keyboard navigation, scroll following, provider setup guidance, and the Needs You tray. Lazy-load the conversation stream and its styles to keep startup within the bundle budgets.
- Reduced Cockpit rerenders and routed WebSocket events by thread. Added SQLite migration 003 for hot-query indexes and tightened bounded thread history paging.
- Updated visible Hobotnica branding and retained compatibility with older HTML-render and provider protocol identifiers where existing sessions and clients rely on them.
- Renamed `oxlint-plugin-t3code` to `oxlint-plugin-hobotnica`. Custom lint rules now use `hobotnica/*`, and the plugin pins `@oxlint/plugins` to Vite+'s bundled version.
- Removed the obsolete `hobotnica app` command and the no-op `LegacyV1ThreadImporter` layer. Use `hobotnica open` to open a running server.
- Raised the server’s Node.js minimum to 26.13.1 to match the workspace and CI. The Linux installer installs a themed icon, backs up modified service and desktop files, and can restart a matching active user service after an upgrade.

### Fixed

- Fixed Cockpit black screens and settled-thread history handling. Improved native Linux desktop startup, fallback, and reconnect behavior.
- Fixed Hyprland focus for Chrome and Chromium app windows created on custom loopback ports.
- Improved provider and thread lifecycle cleanup, including outstanding turn controls and ACP session resources.

### Security

- Persisted hashed browser sessions across server restarts and tightened local authentication, native desktop navigation, and HTML render handling.
- Restricted startup QR codes to non-loopback listeners with a non-loopback launch URL. Managed background services continue logging only the server address.

## [0.1.2] - 2026-11-28

### Added

- F-03 dot-matrix Hobotnica brand mark, updated desktop icons, and Cockpit sidebar brand banner with live server version badge.
- Static sidebar thread ordering with drag-and-drop thread reordering in Cockpit (`@hobotnica/cockpit`, `@hobotnica/contracts`).
- `CHANGELOG.md`, `CODE_OF_CONDUCT.md`, `.github/ISSUE_TEMPLATE/feature_request.yml`, and `.github/dependabot.yml`; added Security Advisories contact link to issue templates and `apps/desktop` to issue/PR templates.
- `vp run desktop:clippy` and `vp run desktop:fmt:check` scripts, Rust MSRV (`1.90`) metadata in `apps/desktop/Cargo.toml`, and `HOBOTNICA_SERVICE_MANAGED=1` support in `hobotnica.service` / server startup so managed background services do not log single-use launch nonces to journald.
- Automatic `cssAudit.test.ts`, `noPhoneHome.test.ts`, `desktop:fmt:check`, `desktop:test`, and `desktop:clippy` coverage in `vp run check:changed`, plus a dedicated `Zero phone-home audit` step in CI `static`, `v*` tag triggers, and `cargo fmt --check` / `cargo build --release --locked` in `test_desktop`.

### Changed

- Rewrote `README.md` with clear audience framing, platform support matrix (Linux/Wayland first-class vs. macOS/Windows browser-only), split runtime vs. build requirements, `apps/desktop` coverage, source-built notice, and ClaudeVille bridge explanation.
- Tightened `AGENTS.md` (fixed `.hobotnica/setup-running` marker path, added custom lint/desktop/MCP guardrails), updated `SECURITY.md` (aligned remote Markdown image blocking and documented the `apps/desktop` security boundary), fixed `CONTRIBUTING.md` (`175 KB` gzip budget and Rust `1.90+` deps), and synced `docs/user/*`, `docs/internals/*`, `docs/operations/*`, `packaging/linux/README.md`, and `.env.example` against current code.
- Updated `TaskFolders`, `WorkspaceFolders`, and MCP project handlers to prefer `hobotnica.json` over `t3.json` (and report actual filenames in `T3ProjectFileLoadError`).
- Fixed `scripts/dev-runner.ts` and `scripts/profile-startup.mjs` to emit `HOBOTNICA_*` environment variables (with fail-fast validation on malformed primary values) and `.hobotnica/startup-profiles`, and extended `noPhoneHome.test.ts` to scan `apps/desktop/src/*.rs`, `packaging/linux/*`, and non-test `scripts/*`.
- Hardened `packaging/linux/install-user-service.sh` and `hobotnica-open.sh` (`XDG_CONFIG_HOME` / `XDG_DATA_HOME` support with `~/.t3` guards, Node `engines.node` check, minted URL port validation), updated `.devcontainer/` with Rust and WebKitGTK/GTK deps, pruned stale entries from `third-party-licenses.config.json`, and updated workspace manifests to `0.1.2` with MIT/repository metadata.

### Fixed

- Extracted lazy-only wave label formatting (`fleetWaveLabel.ts`) out of the Cockpit entry chunk to stay within the `175 KB` entry JS gzip budget after adding sidebar thread drag-and-drop.

### Removed

- Unwired `HOBOTNICA_DEV_AUTH_TOKEN` / `devAuthToken` config field and stale documentation/tests.
- Broken `publish` release stub in `apps/server/scripts/cli.ts`, orphaned `docs/internals/adding-a-provider.md`, orphaned `alchemy-effect` entry in `scripts/lib/reference-repos.ts`, unused `@shadcn/lint` dependency, and 15 dead/unreferenced rules in `oxlint-plugin-t3code`.

## [0.1.1] - 2026-11-28

### Added

- Thin Linux/Wayland Tauri v2 desktop shell (`apps/desktop` / `hobotnica-desktop`) with isolated WebKitGTK storage, single-instance focus, native `Ctrl++` / `Ctrl+-` / `Ctrl+0` / `Ctrl+Scroll` zoom controls, and `hobotnica-open` / Hyprland launcher integration (`HOBOTNICA_LAUNCHER`).
- Custom right-click context menus across the Cockpit navigation rail and workspace.
- Optional ClaudeVille villager portrait integration in the navigation rail, fleet rail, delegation waves, and inspector.
- Obsidian design system refinements, markdown/stream polish, control plane enhancements, and W1–W5 wire enrichments.

### Fixed

- Zoom scrollbar hardening and Wave 4 Cockpit UI polish.
- CI workflow streamlining, test sharding, Cargo cache handling, Ubuntu 24.04 headless browser userns support, and settlement test alignment.
- Lint, typecheck, and test regressions across workspace packages.

## [0.1.0] - 2026-11-28

### Added

- Initial public release of Hobotnica: loopback-first event-sourced Node HTTP/WebSocket server (`apps/server`), zero-Effect React + Tailwind + Zustand Cockpit (`apps/cockpit`), and shared workspace packages (`packages/*`).
- Multi-provider orchestration for Claude Code, Codex, Google Antigravity, and ACP / GLM agents with mid-thread handoff, Fleet Rail, Live Child Inspector, and Council Compare.
- Strict runtime isolation from stock `~/.t3`, `/mcp` per-thread and owner-token bearer authentication, zero phone-home enforcement, and staged artifact smoke gates.
- Opt-in Linux `systemd --user` service, isolated Wayland Chromium launcher, XDG desktop entry, Hyprland Lua window rules, and opt-in ClaudeVille loopback bridge (`packaging/linux`).

[Unreleased]: https://github.com/TokenBrice/hobotnica/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/TokenBrice/hobotnica/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/TokenBrice/hobotnica/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/TokenBrice/hobotnica/releases/tag/v0.1.0
