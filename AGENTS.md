# Hobotnica

Hobotnica is a local-first GUI and event-sourced Node WebSocket server for orchestrating coding agents (Claude Code, Codex, Antigravity, and ACP providers).

## Workspace map

- `apps/server` (`hobotnica`) — Effect-based HTTP/WebSocket server, event-sourced orchestration (`orchestration-v2`), provider drivers (`provider/Drivers/`), local auth & loopback guard (`security/`), MCP server (`mcp/`), checkpointing, and the ClaudeVille/Hyprland bridge (`bridge/`). Also reference `.repos/effect/LLMS.md`.
- `apps/cockpit` (`@hobotnica/cockpit`) — Lightweight, zero-Effect React + Tailwind + Zustand cockpit UI, bundled into `apps/server/dist/client/` during build.
- `apps/desktop` (`hobotnica-desktop`) — Thin Linux/Wayland Tauri v2 desktop shell loading the local loopback server with isolated WebKitGTK storage and zero JS→Rust IPC.
- `packages/contracts` — Effect/Schema wire contracts plus type-only cockpit wire definitions (`cockpitWireTypes.ts`). No heavy runtime logic.
- `packages/shared` — Shared runtime utilities with explicit subpath exports (no barrel).
- `packages/provider-*`, `packages/effect-acp`, `packages/effect-codex-app-server` — Provider core, ACP/Codex protocol bindings, and testing harnesses.
- `packages/secret-provider-*`, `packages/source-control-*` — Secret store and source control (GitHub) definitions and drivers.
- `packaging/linux` — `systemd --user` service template, `hobotnica-open.sh`, `install-user-service.sh`, XDG desktop entry, and Hyprland Lua rules.
- `scripts/` — `dev-runner.ts`, `check-changed.ts`, `smoke-installed-artifact.ts`, `setup-worktree.ts`, and helper tooling.
- `.repos/` — Vendored read-only reference repositories. Never edit or import from them (`vp run sync:repos` updates them).

## Hard invariants and safety rules

1. **Never kill by pattern.** Never run `pkill -f`, `pgrep | kill`, or kill PIDs matched by path or worktree name — your own agent process has this path in its argv. Kill only a PID you captured at spawn, or the port owner from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your checkout.
2. **Never touch live state or stock `~/.t3`.** Never start a server against, write to, or clean up `~/.local/share/hobotnica` or `~/.t3`. Hobotnica's runtime, dev runner, installer, and launcher hard-fail if any path resolves into `~/.t3` or hardlinks to a stock `~/.t3` SQLite DB. Dev runs automatically use `.hobotnica/dev` inside the checkout.
3. **Never bake origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev or reference them in `apps/cockpit/src`. Dev is single-origin: Vite proxies `/api` and `/ws` to the local backend (`13873` behind `5833`).
4. **Zero phone-home.** Production code under `apps/`, `packages/`, `packaging/linux/`, and non-test `scripts/` must not call external upstream services, telemetry endpoints, or remote manifest/update hosts (`apps/server/src/security/noPhoneHome.test.ts` enforces the blocklist).
5. **Process lifecycle.** Start dev servers and builds from your own shell so they exit with your session — never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless explicitly requested.

## Cockpit budgets and rendering rules (`apps/cockpit`)

All cockpit changes are audited by `scripts/smoke-installed-artifact.ts`, `apps/cockpit/src/styles/cssAudit.test.ts`, and `apps/cockpit/src/components/ProviderIcons.test.tsx`:

- **Zero Effect runtime.** Never import runtime code from `effect`, `@effect/*`, or `@hobotnica/*` in `apps/cockpit/src` outside the verified pure zero-Effect `@hobotnica/shared/*` subpaths allowlisted in `vite.config.ts` (`import type` is allowed; enforced by lint, and `smoke:artifact` scans built `.map` sourcemaps for `effect`/`@effect`).
- **Strict gzip budgets.** Keep built assets within:
  - `entryJsGz <= 175 KB` (`175_000` bytes)
  - `entryCssGz <= 15 KB` (`15_000` bytes)
  - Lazy `@pierre/words` chunk `pierreWordsGz <= 95 KB` (`95_000` bytes, never eagerly loaded in the entry chunk)
- **No expensive or unsafe CSS/HTML.**
  - No `backdrop-filter` or Tailwind `backdrop-blur*`.
  - No `@keyframes`, infinite animations, or looping Tailwind classes (`animate-spin`, `animate-pulse`, `animate-bounce`, `animate-ping`).
  - Every `<textarea>` must include `overflow-x-hidden` (`cssAudit.test.ts` enforces this against fractional zoom scrollbars).
  - No baked `data:image/` URLs in icon/component source (`ProviderIcons.tsx`, `ProjectMonogram.tsx`).
  - No `allow-same-origin` on untrusted HTML render iframe sandboxes.

## Environment quirks

- Set `TMPDIR=/tmp` when running `smoke:artifact` or temp-heavy tests if the default temp directory is constrained, and bound Vitest concurrency with `--maxWorkers=4` on large runs.
- Server and workspace typechecking runs through `effect-tsgo tsrs --noEmit` (`vp run typecheck`).
- Outside `vp`, prepend `PATH="$PWD/node_modules/.bin:$PATH"` and run `node -e` snippets from the owning package directory (`effect` does not resolve from the repo root).
- Worktree setup: wait if `.hobotnica/setup-running` names a live PID before running `vp i` (setup finishes with `.hobotnica/setup-done` or `.hobotnica/setup-failed`).

## Verifying changes

- Before pushing, run `vp run check:changed` (do not run repo-wide `vp run -r test` unless asked). It runs format, lint, `knip:check:files` and `knip:check:exports`, affected typechecks, sibling tests plus `AgentContextBudget`, `cssAudit`, `noPhoneHome`, and desktop checks; full server shards, server browser tests, and `build`/`smoke:artifact` run in CI or explicitly.
- Iterate on focused tests with `vp test run <files>` (add `-t "<name>"` or `--maxWorkers=4`), and run `vp run typecheck` and `vp run build` as needed.
- After modifying server bundling, cockpit assets, CSS, or auth routes, run `vp run build && TMPDIR=/tmp vp run smoke:artifact`. Note that `vp run build` covers JS apps only; for `apps/desktop`, run `vp run desktop:build`, `vp run desktop:test`, `vp run desktop:clippy`, and `vp run desktop:fmt:check`.
- Prove bug fixes with deterministic tests using `TestClock` (no sleeps, polling loops, or wall-clock assertions).

## Architecture and coding conventions

- **Effect services.** Server features are Effect services using `Effect.fn("Service.operation")` with thin HTTP/WebSocket transport handlers.
- **Contracts.** Wire changes go in `packages/contracts` (updating `cockpitWireTypes.ts` for type-only cockpit use) so server and cockpit stay aligned.
- **Agents & MCP.** Expose agent capabilities through service methods and `McpToolAccess` declarations (never raw MCP registration outside `McpHttpServer.ts`). Per-thread credentials carry `subagent?: boolean` (enforced via `hiddenFromSubagents`), alongside `hiddenFromOutsideClients` and local owner bearer auth; prompt and tool edits are gated by `AgentContextBudget.test.ts` and `AgentInstructionsSmoke.test.ts`.
- **Providers.** Consider every active provider driver (Claude Code, Codex, Antigravity, ACP) when changing provider-facing behavior.
- **Types & comments.** Prefer inferred types over annotations; avoid `any`. Default to no comments; write one only for a constraint, external quirk, or invariant the code cannot express (1–4 lines max).
- **React effects.** Use effects only to synchronize with external systems; derive in render and act in handlers. Any remaining state-sync effect must state its reason via `// oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- <why>`; an effect that only pairs listener add/remove, observer observe/disconnect, or timer set/clear, or focuses a DOM ref, needs none.
- **Lint & static guardrails.** Avoid traps enforced by oxlint and Effect-LS: `hobotnica/no-em-dash-copy` (no `—` in non-test strings/JSX), `hobotnica/require-suppression-reason` (`-- <reason>` mandatory; unused disables fail lint), `hobotnica/no-low-value-comments`, `hobotnica/no-global-process-runtime` (use `HostProcess`), and Effect-LS rules (`nodeBuiltinImport`, `globalDate`, `globalConsole`, `processEnvInEffect`, `preferSchemaTaggedError`).
- **Security.** Review the security doc below before auditing or changing auth, loopback, MCP, asset, desktop shell, or bridge boundaries.

## Documentation hygiene

Most code changes do not need internal doc updates.

- `docs/internals/` is for architectural decisions, cross-boundary constraints, and non-obvious invariants. Do not maintain file catalogs, enumerate constants/fields, or narrate control flow that reading the code already shows.
- When a documented invariant changes, update or remove the affected text in the same PR.
- Keep temporary plans, research notes, and scratch files outside the worktree — never commit them.

### Internal docs by area

Read the matching doc before changing code in that area:

| Area                            | Read first                                                                                               |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Development setup & dev runner  | [00_development.md](docs/operations/00_development.md)                                                   |
| Observability & tracing         | [04_observability.md](docs/operations/04_observability.md)                                               |
| Linux packaging & desktop shell | [packaging/linux/README.md](packaging/linux/README.md)                                                   |
| Architecture & orchestration    | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md) |
| Server Effect services & errors | [02_effect-services.md](docs/internals/02_effect-services.md)                                            |
| Providers & ACP                 | [03_providers.md](docs/internals/03_providers.md)                                                        |
| Auth, MCP, assets & security    | [04_environment-auth.md](docs/internals/04_environment-auth.md), [SECURITY.md](SECURITY.md)              |
| Server updates & crash recovery | [07_server-updates.md](docs/internals/07_server-updates.md)                                              |
| Writing & reviewing tests       | [15_testing.md](docs/internals/15_testing.md)                                                            |
| Wire budgets, metrics & perf    | [16_performance-regressions.md](docs/internals/16_performance-regressions.md)                            |
| Repo & package scripts          | [17_scripts.md](docs/internals/17_scripts.md)                                                            |

## Pull requests

- Never create a PR or run `git push` unless the developer explicitly asks.
- Use conventional commit titles in plain language (for example `fix(cockpit): avoid relayout when switching waves`).
- Keep each PR focused on one problem, including matching contracts, server/cockpit changes, tests, and any affected docs.
- Include before/after screenshots (or a short clip for motion/timing changes) on PRs with visible UI changes; never commit PR-only assets to the repo.
