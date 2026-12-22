# Development

## First checkout

Install [Vite+](https://viteplus.dev/guide/) (`vp` provides the pinned Node version from `package.json`):

```sh
curl -fsSL https://vite.plus | bash
```

From the repository root:

```sh
vp i
vp run dev
```

If `vp` is installed only in the checkout (`node_modules/.bin/vp`, no global install), put it on `PATH` in each shell, from the repository root:

```sh
export PATH="$PWD/node_modules/.bin:$PATH"
```

Open the single-use `#nonce=` launch URL printed by the dev runner (the bare origin does not authenticate a new browser). Prefer a container? See [Dev container](./01_devcontainer.md).

## Running dev servers

- `vp run dev` (server + cockpit), `vp run dev:server`, `vp run dev:cockpit`.
- Pass flags directly after the task name, for example `vp run dev --dry-run` (print the resolved ports, home, and environment without starting anything), `--home-dir <path>`, `--browser`, `--port <port>`, `--host <host>`, `--dev-url <url>`, `--log-websocket-events`, `--auto-bootstrap-project-from-cwd`, or `--memory-limit-gb <n>` (Linux: stop the dev server when it and its children exceed this much RAM plus swap; defaults to half of RAM, at most 16; `0` turns it off; also `HOBOTNICA_DEV_MEMORY_LIMIT_GB`).
- **Ports per checkout:** The main checkout uses the default ports. A linked worktree adds an offset hashed from its path, so several worktrees can run dev at once; set `HOBOTNICA_PORT_OFFSET=<n>` or `HOBOTNICA_DEV_INSTANCE=<name>` to choose one. `vp run dev --dry-run` prints the ports it will use.
- **State and `~/.t3` isolation:** Development runs default to `<repo>/.hobotnica/dev` (and linked worktrees use `<worktree>/.hobotnica/dev`). The dev runner ignores an ambient `HOBOTNICA_HOME`; only `--home-dir` changes it. Runtime isolation guards (`StockT3HomeForbiddenError` in `packages/shared/src/devHome.ts`) refuse any path, symlink, or SQLite hardlink resolving into stock `~/.t3`. Never point a dev server at `~/.local/share/hobotnica` or `~/.t3`.
- **Single-origin dev proxy:** `vp run dev` runs the backend on port `13873` behind the cockpit Vite dev server on port `5833` and proxies `/api` and `/ws` single-origin. Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev.
- **Startup profiling:** `vp run profile:startup` captures the first 20 s of Node processes under `.hobotnica/startup-profiles/<timestamp>` (configurable via `HOBOTNICA_STARTUP_PROFILE_DIR`).

### Seeding a worktree dev database

`vp run migrate-dev-db --source <path-to-statev2.sqlite>` rebuilds the current worktree's `.hobotnica/dev` database from a pruned copy of another Hobotnica database (recent projects and stopped thread families; tune with `--projects` and `--threads-per-project`), then runs migrations. It never writes the source and refuses `~/.t3`; outside a linked worktree pass `--base-dir`. `--drop-resumable` instead removes, in place, the thread families a server started on that copy would resume. Invariants: [Dev database copies](../internals/09_persistence-migrations.md#dev-database-copies).

### Worktrees

A new worktree runs `node scripts/setup-worktree.ts` (the `runOnWorktreeCreate` script in [`hobotnica.json`](../../hobotnica.json)). It links the main checkout's `.env` and `.env.local` if they exist, uses the main checkout's `node_modules/.bin/vp` when `vp` is not on `PATH`, and links `.repos` to the main checkout's copy instead of cloning it, so run `vp run sync:repos` from the main checkout. While setup runs, `.hobotnica/setup-running` names its PID; wait for `.hobotnica/setup-done` or `.hobotnica/setup-failed` before running `vp i`.

A worktree that an agent creates below Full access skips `Setup Worktree` (see [Environment auth](../internals/04_environment-auth.md)), so it has no `node_modules` and no marker. Set it up from the worktree root:

```sh
HOBOTNICA_PROJECT_ROOT=<main-checkout> node scripts/setup-worktree.ts
```

### Replay provider

`vp run dev` registers `Replay (dev)` ([dev-replay-agent.ts](../../apps/server/scripts/dev-replay-agent.ts)), a local ACP agent that streams recorded transcripts without calling a paid model. Add scenarios under `SCENARIOS` pointing at a generic ACP fixture (`registry_transcript.ndjson`) or a file in `apps/server/scripts/dev-replay`.

## Checks

- Run `vp run check:changed` from a clean checkout before pushing `main` to run format, lint, knip, affected typechecks, nearby tests, audits, and docs parity. The `.vite-hooks/pre-push` hook reuses a passing result when the checked inputs are unchanged and the comparison tree matches the remote's `main`.
- Testing commands and conventions: [Testing](../internals/15_testing.md#running-tests).
- Focused iteration: `vp test run <files>`, `vp lint <files>`, `vp run --filter <pkg> typecheck`, `vp run knip:check`.
- Typechecking uses `effect-tsgo tsrs --noEmit` (`@effect/tsgo`).

## Building and verifying the production bundle

Build the server bundle (`apps/server/dist/bin.mjs`) and bundled cockpit static assets (`apps/server/dist/client/`):

```sh
vp run --filter hobotnica build
```

Run the installed-artifact smoke check against the built bundle:

```sh
TMPDIR=/tmp node scripts/smoke-installed-artifact.ts
# or: vp run smoke:artifact
```

To build the native Linux/Wayland Tauri v2 desktop shell (`apps/desktop`, `vp run desktop:build` -> `hobotnica-desktop`) and install the bundle as a `systemd --user` service with Chromium `--app` fallback and Hyprland rules, see [Linux packaging](../../packaging/linux/README.md).
