# Security

Report security vulnerabilities privately via **GitHub Security Advisories** (the repository's **Security -> Advisories -> Report a vulnerability** flow). Please do not disclose vulnerabilities in public issues or pull requests until a fix has shipped. See [`.github/SECURITY.md`](.github/SECURITY.md) for disclosure expectations.

The rest of this document defines Hobotnica's threat model, trust boundaries, enforcement locations, and audit rules for maintainers and contributors. See [`docs/internals/04_environment-auth.md`](docs/internals/04_environment-auth.md) for deeper auth background.

## Threat model

Hobotnica is a **local-first** server running as an OS user, bound strictly to loopback (`127.0.0.1`, default port `3873`) unless the operator explicitly opts in with `HOBOTNICA_ALLOW_NON_LOOPBACK=1`.

It is **not a sandbox**: it intentionally launches coding agents (Claude Code, Codex, Antigravity, ACP providers) and interactive terminals with that OS user's filesystem and shell privileges. Security in Hobotnica is about:

- preventing unauthenticated or cross-origin callers on the machine or browser from obtaining a session,
- enforcing credential, scope, runtime-mode, and subagent boundaries on HTTP, WebSocket, and `/mcp` endpoints,
- preventing untrusted agent/Markdown/HTML output from executing scripts or loading remote images in the cockpit origin,
- keeping the native Linux/Wayland Tauri v2 desktop shell (`hobotnica-desktop`) confined to the configured loopback scheme/port (allowing loopback host aliases `127.0.0.1`, `localhost`, and `[::1]` plus local fallback pages) with isolated `0700` WebKitGTK storage (`<HOBOTNICA_HOME>/desktop-webview`), `withGlobalTauri: false` (zero JS->Rust IPC), and an `http`/`https`/`mailto`-only `xdg-open` allowlist,
- keeping local secrets, signed assets, and bridge tokens confined, and
- maintaining hard isolation from stock `~/.t3` and zero unrequested outbound calls.

## Principals

| Principal                                                                | How it gets in                                                                              | What it may do                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unauthenticated loopback caller                                          | Loopback HTTP (`127.0.0.1` / `localhost` / `[::1]`)                                         | Read public auth descriptor/session status (`GET /api/auth/session`) and exchange a valid single-use `#nonce=` launch URL or owner token for a session. Nothing else.                                                                                                                                                                   |
| Authenticated local client (cockpit browser or CLI)                      | Single-use launch nonce (`5m` TTL) -> HttpOnly session cookie, or `0600` owner bearer token | Full access to the local Hobotnica environment (equivalent to the OS user running the server), including the authenticated loopback portrait proxy (`/api/claudeville/status`, `/api/claudeville/portrait`).                                                                                                                            |
| Desktop shell (`hobotnica-desktop`)                                      | Native Linux/Wayland Tauri v2 shell loading the local loopback origin                       | Renders the cockpit in an isolated `0700` WebKitGTK data dir (`<HOBOTNICA_HOME>/desktop-webview`) with `withGlobalTauri: false` (zero JS->Rust IPC), navigation restricted to the configured loopback scheme/port (`127.0.0.1`/`localhost`/`[::1]`) and local fallback pages, and an `http`/`https`/`mailto`-only `xdg-open` allowlist. |
| Agent running inside a thread (`/mcp`)                                   | Per-thread bearer credential issued by `McpSessionRegistry`                                 | Call `/mcp` tools allowed by its capabilities, runtime-mode ceiling, live-caller check, and subagent policy (`hiddenFromSubagents`). Rejected on all non-`/mcp` routes.                                                                                                                                                                 |
| Signed asset URL                                                         | Minted via authenticated `/api/assets/` flow                                                | Read one specific file pinned by device/inode identity until expiration.                                                                                                                                                                                                                                                                |
| ClaudeVille bridge peer (optional)                                       | Loopback-only HTTP + `0600` shared bearer token (`secrets/claudeville-bridge-token`)        | Exchange telemetry and trigger cockpit focus on loopback only. Upstream portrait reads (`/api/portrait*`) are loopback-only unauthenticated GETs and never carry the bridge token.                                                                                                                                                      |
| Untrusted rendered content (Markdown, HTML renders, SVGs, preview pages) | Rendered in cockpit                                                                         | Must never execute script in the cockpit origin, break out of its iframe sandbox (`allow-same-origin` is forbidden), or load remote `http(s)://` images from Markdown.                                                                                                                                                                  |

## In-scope vulnerabilities

A real security finding crosses one of these boundaries:

1. **Authentication or launch bypass.** Reaching a protected HTTP, WebSocket, or `/mcp` route without a valid credential; replaying a single-use launch nonce; bypassing `LoopbackGuard` `Host`, `Origin`, or peer-address checks.
2. **MCP scope, mode, or subagent escalation.** Calling an MCP tool without its declared access check in `McpToolAccess`; a browser cookie or browser `Origin` being accepted on `/mcp`; a delegated subagent invoking a `hiddenFromSubagents` tool or exceeding its parent's runtime-mode ceiling or `linkOrigin`.
3. **Revocation failure.** A revoked browser session or revoked MCP thread credential continuing to authenticate. (Documented exception: short-lived signed asset URLs remain valid until expiry.)
4. **Credential or secret exposure.** Owner tokens, session tokens, MCP credentials, provider secrets, or the ClaudeVille bridge token leaking into logs, traces, error responses, query strings (outside explicit single-use launch handoff), or world-readable files.
5. **Cockpit XSS, sandbox escape, or remote Markdown image loading.** Untrusted Markdown, SVG, favicon, or HTML render content running JavaScript in the cockpit's origin or gaining `allow-same-origin` access; or rendered Markdown loading remote `http(s)://` `<img src>` URLs (`isSafeCockpitImageSrc` in `apps/cockpit/src/markdown/sanitizeHtml.ts` blocks all remote `http(s)://` image URLs, permitting only minted `/api/assets/*` URLs and safe base64 raster data URIs).
6. **Filesystem write escape or symlink attack.** Workspace writes escaping workspace path rules, or symlink traversal bypassing `0600` secret/bridge token file validation.
7. **`~/.t3` isolation or zero-phone-home breach.** State, SQLite, or secrets resolving into stock `~/.t3` (or hardlinking to it), or production code making unrequested outbound requests to upstream/external telemetry or manifest hosts.
8. **Desktop shell boundary escape.** Exposing Tauri JS->Rust IPC to the cockpit origin, navigating the `hobotnica-desktop` webview outside the configured loopback scheme/port allowlist or local fallback pages, bypassing the `http`/`https`/`mailto` external URL scheme allowlist, or writing `desktop-webview` data into stock `~/.t3`.

## Out of scope / intended behavior

- **Full-access agents and terminals.** An authenticated local session or full-access agent intentionally has the OS user's filesystem and shell capabilities. Prompt injection that stays within the agent's granted runtime mode is a provider/model concern; bypassing Hobotnica's runtime-mode or subagent ceiling is in scope.
- **Same-OS-user local attacker.** An attacker already executing arbitrary code as the same OS user already owns the user's files, provider credentials, and `HOBOTNICA_HOME`. Another OS account on a multi-user machine is in scope if file permissions (`0700` state dir, `0600` secrets) fail to protect it.
- **Operator-chosen configuration.** Explicitly setting `HOBOTNICA_ALLOW_NON_LOOPBACK=1` or configuring custom provider binaries/arguments is an operator choice.

## Where enforcement lives

- **Local auth & sessions:** [`apps/server/src/security/LocalAuth.ts`](apps/server/src/security/LocalAuth.ts), [`apps/server/src/security/localAuthHttp.ts`](apps/server/src/security/localAuthHttp.ts), [`apps/server/src/security/ServerSecretStore.ts`](apps/server/src/security/ServerSecretStore.ts), [`apps/server/src/security/serverInternalPaths.ts`](apps/server/src/security/serverInternalPaths.ts)
- **Loopback, Host, & Origin guard:** [`apps/server/src/security/LoopbackGuard.ts`](apps/server/src/security/LoopbackGuard.ts)
- **Zero phone-home gate:** [`apps/server/src/security/noPhoneHome.test.ts`](apps/server/src/security/noPhoneHome.test.ts)
- **MCP auth, scopes, elicitation & subagent policy:** [`apps/server/src/mcp/McpHttpServer.ts`](apps/server/src/mcp/McpHttpServer.ts), [`apps/server/src/mcp/McpSessionRegistry.ts`](apps/server/src/mcp/McpSessionRegistry.ts), [`apps/server/src/mcp/McpToolAccess.ts`](apps/server/src/mcp/McpToolAccess.ts), [`apps/server/src/mcp/McpInvocationContext.ts`](apps/server/src/mcp/McpInvocationContext.ts), [`apps/server/src/mcp/McpClientInput.ts`](apps/server/src/mcp/McpClientInput.ts), [`apps/server/src/mcp/threadAccess.ts`](apps/server/src/mcp/threadAccess.ts), [`apps/server/src/mcp/linkOrigin.ts`](apps/server/src/mcp/linkOrigin.ts)
- **Signed assets, workspace paths & layout approvals:** [`apps/server/src/assets/AssetAccess.ts`](apps/server/src/assets/AssetAccess.ts), [`apps/server/src/assets/AssetSigner.ts`](apps/server/src/assets/AssetSigner.ts), [`apps/server/src/workspace/WorkspaceFileSystem.ts`](apps/server/src/workspace/WorkspaceFileSystem.ts), [`apps/server/src/workspace/WorkspacePaths.ts`](apps/server/src/workspace/WorkspacePaths.ts), [`apps/server/src/workspace/TaskFolders.ts`](apps/server/src/workspace/TaskFolders.ts)
- **ClaudeVille loopback bridge, portrait proxy & Hyprland focus:** [`apps/server/src/bridge/ClaudeVilleBridge.ts`](apps/server/src/bridge/ClaudeVilleBridge.ts), [`apps/server/src/http.ts`](apps/server/src/http.ts), [`apps/server/src/bridge/HyprlandFocus.ts`](apps/server/src/bridge/HyprlandFocus.ts)
- **Cockpit sanitization, CSP & iframe discipline:** [`apps/cockpit/src/markdown/sanitizeHtml.ts`](apps/cockpit/src/markdown/sanitizeHtml.ts), [`apps/cockpit/src/components/HtmlRenderFrame.tsx`](apps/cockpit/src/components/HtmlRenderFrame.tsx), [`apps/cockpit/src/styles/cssAudit.test.ts`](apps/cockpit/src/styles/cssAudit.test.ts), [`apps/server/src/http.ts`](apps/server/src/http.ts) (SPA and asset CSP headers)
- **Desktop shell (`apps/desktop`):** [`apps/desktop/src/main.rs`](apps/desktop/src/main.rs), [`apps/desktop/src/config.rs`](apps/desktop/src/config.rs), [`apps/desktop/tauri.conf.json`](apps/desktop/tauri.conf.json), [`apps/desktop/capabilities/default.json`](apps/desktop/capabilities/default.json)
- **Stock `~/.t3` isolation:** [`packages/shared/src/devHome.ts`](packages/shared/src/devHome.ts), [`apps/server/src/config.ts`](apps/server/src/config.ts), [`apps/desktop/src/config.rs`](apps/desktop/src/config.rs), [`packaging/linux/install-user-service.sh`](packaging/linux/install-user-service.sh), [`packaging/linux/hobotnica-open.sh`](packaging/linux/hobotnica-open.sh)

## Auditing and proving findings

- State the precondition and actor first (for example, unauthenticated loopback caller vs. delegated subagent vs. untrusted Markdown).
- Prove findings with a minimal failing test at the lowest layer (see [`AGENTS.md`](AGENTS.md#verifying-changes)). Never run proof-of-concept scripts against `~/.local/share/hobotnica` or `~/.t3`.
- When a security boundary changes, update this file in the same pull request.
