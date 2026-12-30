# Hobotnica

Hobotnica is a local-first GUI and event-sourced Node WebSocket server for orchestrating coding agents. The built-in providers are the drivers in `BUILT_IN_DRIVERS` ([builtInDrivers.ts](apps/server/src/provider/builtInDrivers.ts)).

## Workspace map

- `apps/server` (`hobotnica`) — Effect server: orchestration (`orchestration-v2`), providers (`provider/`), auth and loopback guard (`security/`), MCP (`mcp/`), ClaudeVille/Hyprland bridge (`bridge/`). See [02_effect-services.md](docs/internals/02_effect-services.md) and `apps/server/node_modules/effect/AGENTS.md`.
- `apps/cockpit` (`@hobotnica/cockpit`) — Zero-Effect React + Tailwind + Zustand UI, bundled into `apps/server/dist/client/`.
- `apps/desktop` (`hobotnica-desktop`) — Thin Linux/Wayland Tauri v2 shell with isolated WebKitGTK storage and zero JS→Rust IPC.
- `packages/contracts` — Effect/Schema wire contracts plus type-only `cockpitWireTypes.ts`.
- `packages/shared` — Runtime utilities with explicit subpath exports (no barrel).
- `packages/provider-*`, `effect-acp`, `effect-codex-app-server` — Providers, ACP/Codex bindings, test harnesses.
- `packages/source-control-*` — GitHub source control.
- `packaging/linux` — `systemd --user` unit, launchers, installer, Hyprland rules.
- `scripts/` — Dev runner, `check-changed.ts`, artifact smoke, worktree setup, release tooling.
- `.repos/` — Optional read-only reference repositories. Never edit or import from them; refresh with `vp run sync:repos` in the main checkout.

## Hard invariants and safety rules

1. **Never kill by pattern.** No `pkill -f`, `pgrep | kill`, or PIDs matched by path or worktree name: your own agent's argv contains this path. Kill only a PID captured at spawn, or the port owner from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your checkout.
2. **Never touch live state or stock `~/.t3`.** Never start a server against, write to, or clean up the live install in `~/.local/share/hobotnica/{userdata,releases,backups}/`, or the live server on `:3873`. Your own worktree and provider scratch dirs are fine. Never touch `~/.t3`; Hobotnica tooling refuses paths in it. Dev runs use `.hobotnica/dev` in the checkout.
3. **Never bake origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev or reference them in `apps/cockpit/src`. Dev is single-origin: Vite proxies `/api` and `/ws` to the backend (`13873` behind `5833`, plus a per-worktree offset; `vp run dev --dry-run` prints the ports).
4. **Zero phone-home.** Production code under `apps/`, `packages/`, `packaging/linux/`, and non-test `scripts/` makes no unrequested outbound calls: no telemetry, upstream services, or remote manifest/update hosts ([noPhoneHome.test.ts](apps/server/src/security/noPhoneHome.test.ts)).
5. **Process lifecycle.** Start dev servers and builds from your own shell so they exit with your session. Never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked.

## Cockpit hard rules (`apps/cockpit`)

- **Zero Effect runtime.** No runtime imports from `effect`, `@effect/*`, or `@hobotnica/*` outside the `@hobotnica/shared/*` subpaths in [cockpitAllowedShared.ts](scripts/lib/cockpitAllowedShared.ts); `import type` is fine.
- **Gzip budgets.** Entry JS 175 KB, entry CSS 15 KB, workspace chunk 35 KB JS and 3 KB CSS, lazy `@pierre/words` 95 KB: run `vp run check:cockpit-budgets` before pushing cockpit changes.
- **CSS/HTML.** `cssAudit.test.ts` enforces the [CSS and markup rules](docs/internals/05_cockpit.md#css-and-markup-rules) (no backdrop blur, looping animation, `data:image/`, or `allow-same-origin`; textareas get `overflow-x-hidden`).

## Environment quirks

- Set `TMPDIR=/tmp` for `smoke:artifact` and temp-heavy tests; add `--maxWorkers=4` on large runs.
- `vp` may exist only in the checkout. If not found, run `export PATH="$PWD/node_modules/.bin:$PATH"` from the repo root. Run `node -e` from the owning package (`effect` does not resolve from the root).
- Root `.ignore` hides generated schemas, lockfiles, `CHANGELOG.md`, and replay transcripts from `rg`; use `rg --no-ignore` for them.
- Worktree setup: if `.hobotnica/setup-running` names a live PID, wait for `.hobotnica/setup-done` or `.hobotnica/setup-failed` before `vp i`. An agent worktree created below Full access never runs `Setup Worktree`: with no marker and no `node_modules`, run `HOBOTNICA_PROJECT_ROOT=<main checkout> node scripts/setup-worktree.ts`.

## Verifying changes

- Start with `vp test run <file>` from the repo root, `vp run --filter <pkg> test`, `vp run --filter hobotnica typecheck`. Add `-t "<name>"` to filter.
- Before pushing, run `vp run check:changed`, not repo-wide `vp run -r test`. It covers format, lint, knip, affected typechecks and tests, docs parity, and desktop checks, but not the full server shards: add `--server-suite` for wide server changes and releases.
- After deleting code, run `vp run knip:check:production --prune`.
- Never raise `agentContextBudget.json` or a gzip budget to turn a check green: shrink first, and justify a deliberate raise with measured numbers in the PR.
- After changing server bundling, cockpit assets, CSS, or auth routes: `vp run build && TMPDIR=/tmp vp run smoke:artifact`. For `apps/desktop`: `vp run desktop:build`, `desktop:test`, `desktop:clippy`, `desktop:fmt:check`.
- Prove bug fixes with deterministic tests, following [15_testing.md](docs/internals/15_testing.md): `it.effect` on `TestClock`, drain workers or await events; no sleeps, polling, timeouts, or wall-clock assertions.
- `.vite-hooks/pre-push` runs `check:changed` on pushes to `main` and refuses unless the pushed commit is a clean `HEAD`; read the hook before approving a push-hooks prompt. A linked worktree without `.vite-hooks/_` silently skips hooks: run `vp config --no-agent` there.
- After a push to `main`, watch CI (`gh run list --branch main`, `gh run watch <id>`). Fix or revert a failure before landing anything else.

## Architecture and coding conventions

- **Effect services.** Server features are Effect services using `Effect.fn("Service.operation")` with thin HTTP/WebSocket handlers.
- **Contracts.** Wire changes go in `packages/contracts`; regenerate `cockpitWireTypes.gen.ts` with `vp run generate:cockpit-wire-types` (see the wire-contract-change skill).
- **Agents & MCP.** Expose agent capabilities through service methods and the narrowest `McpToolAccess` declaration, registered only in `McpHttpServer.ts`; follow the mcp-tool-change skill.
- **Providers.** Consider every driver in `BUILT_IN_DRIVERS` when changing provider-facing behavior.
- **Types & comments.** Prefer inferred types; no `any`. Comment only a constraint, external quirk, or invariant the code cannot express (1–4 lines).
- **React effects.** Use effects only to sync with external systems; derive in render and act in handlers (`hobotnica/no-unreasoned-state-sync`; see the cockpit-ui-change skill).
- **Lint traps.** No `—` in non-test strings/JSX; `-- <reason>` on every disable and `@effect-diagnostics` directive; `HostProcess`, not global `process`.
- **Security.** Read the matching [SECURITY.md](SECURITY.md#boundary-index) section before auditing or changing auth, loopback, MCP, assets, the desktop shell, or bridge boundaries.

## Repo skills

Procedures in [`.agents/skills`](.agents/skills/):

- [add-provider](.agents/skills/add-provider/SKILL.md) — add or rename a built-in provider driver.
- [wire-contract-change](.agents/skills/wire-contract-change/SKILL.md) — change a server to cockpit wire contract.
- [mcp-tool-change](.agents/skills/mcp-tool-change/SKILL.md) — add or change an MCP tool, its access rule, or its context cost.
- [cockpit-ui-change](.agents/skills/cockpit-ui-change/SKILL.md) — change cockpit components, styles, or copy.
- [release](.agents/skills/release/SKILL.md) — cut a release (only when asked).

## Documentation hygiene

Most code changes do not need internal doc updates.

- `docs/internals/` is for architectural decisions, cross-boundary constraints, and non-obvious invariants. No file catalogs, constant/field lists, or narrated control flow.
- Each invariant has one owner doc; link to it instead of restating it.
- When a documented invariant changes, update or remove the affected text in the same PR.
- When user-visible behavior changes (CLI, settings, shortcuts, `hobotnica.json`, providers), update `docs/user/` in the same PR; the `*.docs.test.ts` parity tests fail on drift.
- Keep plans, notes, and scratch files outside the worktree.

Before changing code, read the owner doc for each affected area in the [docs index](docs/README.md#working-on-hobotnica).

## Pull requests

- Never create a PR or run `git push` unless the developer explicitly asks.
- Use plain conventional commit titles (`fix(cockpit): avoid relayout when switching waves`).
- One problem per PR, with contracts, tests, and docs.
- Attach before/after screenshots (or a clip for motion) to PRs with visible UI changes; never commit them.
