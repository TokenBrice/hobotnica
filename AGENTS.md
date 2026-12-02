# Hobotnica

Hobotnica is a local-first GUI and event-sourced Node WebSocket server for orchestrating coding agents. The built-in providers are the drivers in `BUILT_IN_DRIVERS` ([builtInDrivers.ts](apps/server/src/provider/builtInDrivers.ts)).

## Workspace map

- `apps/server` (`hobotnica`) — Effect server: orchestration (`orchestration-v2`), providers (`provider/`), auth and loopback guard (`security/`), MCP (`mcp/`), checkpoints, ClaudeVille/Hyprland bridge (`bridge/`). See `.repos/effect/LLMS.md`.
- `apps/cockpit` (`@hobotnica/cockpit`) — Zero-Effect React + Tailwind + Zustand UI, bundled into `apps/server/dist/client/`.
- `apps/desktop` (`hobotnica-desktop`) — Thin Linux/Wayland Tauri v2 shell with isolated WebKitGTK storage and zero JS→Rust IPC.
- `packages/contracts` — Effect/Schema wire contracts plus type-only `cockpitWireTypes.ts`.
- `packages/shared` — Runtime utilities with explicit subpath exports (no barrel).
- `packages/provider-*`, `effect-acp`, `effect-codex-app-server` — Providers, ACP/Codex bindings, test harnesses.
- `packages/secret-provider-*`, `source-control-*` — Secret stores and GitHub source control.
- `packaging/linux` — `systemd --user` unit, launchers, installer, Hyprland rules.
- `scripts/` — Dev runner, `check-changed.ts`, artifact smoke, worktree setup, release tooling.
- `.repos/` — Read-only reference repositories (in worktrees, a symlink to the main checkout's copy). Never edit or import from them; update them with `vp run sync:repos` in the main checkout.

## Hard invariants and safety rules

1. **Never kill by pattern.** No `pkill -f`, `pgrep | kill`, or PIDs matched by path or worktree name: your own agent's argv contains this path. Kill only a PID you captured at spawn, or the port owner from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your checkout.
2. **Never touch live state or stock `~/.t3`.** Never start a server against, write to, or clean up the live install in `~/.local/share/hobotnica/userdata/` (`statev2.sqlite*`, `server-owner.sqlite`, `settings.json`, `secrets/`, `keybindings.json`, `local-control.sock`), `~/.local/share/hobotnica/{releases,backups}/`, or the live server on `:3873`. Your worktree under `~/.local/share/hobotnica/worktrees/` and your provider's own scratch dirs are fine. Never touch `~/.t3`; the runtime, dev runner, installer, and launcher hard-fail on paths in it. Dev runs use `.hobotnica/dev` in the checkout.
3. **Never bake origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev or reference them in `apps/cockpit/src`. Dev is single-origin: Vite proxies `/api` and `/ws` to the backend (`13873` behind `5833`, plus a per-worktree offset; `vp run dev --dry-run` prints the ports).
4. **Zero phone-home.** Production code under `apps/`, `packages/`, `packaging/linux/`, and non-test `scripts/` makes no unrequested outbound calls: no telemetry, upstream services, or remote manifest/update hosts ([noPhoneHome.test.ts](apps/server/src/security/noPhoneHome.test.ts)).
5. **Process lifecycle.** Start dev servers and builds from your own shell so they exit with your session. Never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked.

## Cockpit hard rules (`apps/cockpit`)

- **Zero Effect runtime.** No runtime imports from `effect`, `@effect/*`, or `@hobotnica/*` outside the pure `@hobotnica/shared/*` subpaths allowlisted in the root `vite.config.ts` ([cockpitAllowedShared.ts](scripts/lib/cockpitAllowedShared.ts)); `import type` is fine.
- **Gzip budgets.** Entry JS `<= 175_000`, entry CSS `<= 15_000`, lazy `@pierre/words` `<= 95_000` bytes (`smoke:artifact`).
- **CSS/HTML.** No `backdrop-filter`/`backdrop-blur*`, `@keyframes`, or looping `animate-*`; every `<textarea>` has `overflow-x-hidden`; no `data:image/` URLs in any `.tsx` (`cssAudit.test.ts` scans them all, including `ProviderIcons`, `ProjectMonogram`, and `GitIcons`); no `allow-same-origin` on untrusted render iframes.

Details: [05_cockpit.md](docs/internals/05_cockpit.md).

## Environment quirks

- Set `TMPDIR=/tmp` for `smoke:artifact` and temp-heavy tests; add `--maxWorkers=4` on large runs.
- Outside `vp`, prepend `PATH="$PWD/node_modules/.bin:$PATH"` and run `node -e` from the owning package (`effect` does not resolve from the root).
- Worktree setup: if `.hobotnica/setup-running` names a live PID, wait for `.hobotnica/setup-done` or `.hobotnica/setup-failed` before `vp i`.

## Verifying changes

- Cold start: `vp test run <file>` from the repo root (it picks the package config), `vp run --filter <pkg> test`, `vp run --filter hobotnica typecheck`. Add `-t "<name>"` to filter.
- Before pushing, run `vp run check:changed`, not repo-wide `vp run -r test`. It runs format, lint, knip, affected typechecks, sibling tests, the audit tests, docs parity, and desktop checks. Server shards, server browser tests, and `build`/`smoke:artifact` run in CI or explicitly.
- After changing server bundling, cockpit assets, CSS, or auth routes: `vp run build && TMPDIR=/tmp vp run smoke:artifact`. For `apps/desktop`: `vp run desktop:build`, `desktop:test`, `desktop:clippy`, `desktop:fmt:check`.
- Prove bug fixes with deterministic tests, following [15_testing.md](docs/internals/15_testing.md): `it.effect` on `TestClock`, drain workers or await events; no sleeps, polling, timeouts, or wall-clock assertions.
- `.vite-hooks/pre-push` runs `check:changed` against the remote base on pushes to `main` and refuses unless the pushed commit is a clean `HEAD`. Below Full access, Hobotnica's PR tool asks before running push hooks; read the hook before approving.
- After pushing to `main`, watch CI (`gh run list --branch main`, `gh run watch <id>`). If it fails, stop the line: fix or revert before landing anything else.

## Architecture and coding conventions

- **Effect services.** Server features are Effect services using `Effect.fn("Service.operation")` with thin HTTP/WebSocket handlers.
- **Contracts.** Wire changes go in `packages/contracts`; regenerate `cockpitWireTypes.gen.ts` with `vp run generate:cockpit-wire-types` (see the wire-contract-change skill).
- **Agents & MCP.** Expose agent capabilities through service methods and `McpToolAccess` declarations (never raw MCP registration outside `McpHttpServer.ts`). Pick the narrowest declaration: writes refuse runs with `workspaceAccess: "read_only"`, and `writesEnvironment` handlers recheck after any wait. `McpToolExposure` defers tools outside `DIRECT_TOOLS` to `tool_search`. Per-thread credentials carry `subagent?: boolean` (`hiddenFromSubagents`), alongside `hiddenFromOutsideClients` and owner bearer auth. Prompt and tool edits are gated by `AgentContextBudget.test.ts` and `AgentInstructionsSmoke.test.ts`. See [08_mcp-tools.md](docs/internals/08_mcp-tools.md).
- **Providers.** Consider every driver in `BUILT_IN_DRIVERS` when changing provider-facing behavior.
- **Types & comments.** Prefer inferred types; no `any`. Comment only a constraint, external quirk, or invariant the code cannot express (1–4 lines).
- **React effects.** Use effects only to sync with external systems; derive in render and act in handlers. A remaining state-sync effect states its reason via `// oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- <why>`; effects that only pair listener add/remove, observe/disconnect, or timer set/clear, or focus a ref, need none.
- **Lint traps.** `hobotnica/no-em-dash-copy` (no `—` in non-test strings/JSX), `hobotnica/require-suppression-reason` (`-- <reason>` on every disable and `@effect-diagnostics` directive; unused disables fail), `hobotnica/no-low-value-comments`, `hobotnica/no-global-process-runtime` (use `HostProcess`), and Effect-LS (`nodeBuiltinImport`, `globalDate`, `globalConsole`, `processEnvInEffect`, `preferSchemaTaggedError`).
- **Security.** Read [SECURITY.md](SECURITY.md) before auditing or changing auth, loopback, MCP, assets, the desktop shell, or bridge boundaries.

## Repo skills

Procedures in [`.agents/skills`](.agents/skills/) (shared with Claude Code via `.claude/skills`):

- [add-provider](.agents/skills/add-provider/SKILL.md) — add or rename a built-in provider driver.
- [wire-contract-change](.agents/skills/wire-contract-change/SKILL.md) — change a server to cockpit wire contract.
- [release](.agents/skills/release/SKILL.md) — cut a release (only when asked).

## Documentation hygiene

Most code changes do not need internal doc updates.

- `docs/internals/` is for architectural decisions, cross-boundary constraints, and non-obvious invariants. No file catalogs, constant/field lists, or narrated control flow.
- Each invariant has one owner doc; link to it instead of restating it.
- When a documented invariant changes, update or remove the affected text in the same PR.
- When user-visible behavior changes (CLI, settings, shortcuts, `hobotnica.json`, providers), update `docs/user/` in the same PR. The `*.docs.test.ts` parity tests and [docs-parity.test.ts](scripts/docs-parity.test.ts) fail on drift and broken links.
- Keep plans, research notes, and scratch files outside the worktree.

Read the owner doc before changing code in its area. [docs/README.md](docs/README.md) indexes them all; the most used are [00_development.md](docs/operations/00_development.md), [01_architecture.md](docs/internals/01_architecture.md), [03_providers.md](docs/internals/03_providers.md), [04_environment-auth.md](docs/internals/04_environment-auth.md), [06_orchestration.md](docs/internals/06_orchestration.md), [09_persistence-migrations.md](docs/internals/09_persistence-migrations.md), [10_workspaces-verification.md](docs/internals/10_workspaces-verification.md), [16_performance-regressions.md](docs/internals/16_performance-regressions.md), and [packaging/linux/README.md](packaging/linux/README.md).

## Pull requests

- Never create a PR or run `git push` unless the developer explicitly asks.
- Use conventional commit titles in plain language (for example `fix(cockpit): avoid relayout when switching waves`).
- Keep each PR focused on one problem, including matching contracts, server/cockpit changes, tests, and any affected docs.
- Include before/after screenshots (or a short clip for motion/timing changes) on PRs with visible UI changes; never commit PR-only assets to the repo.
