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

Open the single-use `#nonce=` launch URL printed by the dev runner (the bare origin does not authenticate a new browser). Prefer a container? See [Dev container](./01_devcontainer.md).

## Running dev servers

- `vp run dev` (server + cockpit), `vp run dev:server`, `vp run dev:cockpit`.
- Pass flags directly after the task name (e.g. `vp run dev --home-dir /tmp/hobotnica-dev`, `--browser`).
- **State and `~/.t3` isolation:** Development runs default to `<repo>/.hobotnica/dev` (and linked worktrees use `<worktree>/.hobotnica/dev`). Runtime isolation guards (`StockT3HomeForbiddenError` in `packages/shared/src/devHome.ts`) refuse any path, symlink, or SQLite hardlink resolving into stock `~/.t3`. Never point a dev server at `~/.local/share/hobotnica` or `~/.t3`.
- **Single-origin dev proxy:** `vp run dev` runs the backend on port `13873` behind the cockpit Vite dev server on port `5833` and proxies `/api` and `/ws` single-origin. Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev.
- **Startup profiling:** `vp run profile:startup` captures the first 20 s of Node processes under `.hobotnica/startup-profiles/<timestamp>` (configurable via `HOBOTNICA_STARTUP_PROFILE_DIR`).

### Replay provider

`vp run dev` registers `Replay (dev)` ([dev-replay-agent.ts](../../apps/server/scripts/dev-replay-agent.ts)), a local ACP agent that streams recorded transcripts without calling a paid model. Add scenarios under `SCENARIOS` pointing at a generic ACP fixture (`registry_transcript.ndjson`) or a file in `apps/server/scripts/dev-replay`.

### Reusable dev credential

Only use this on a hostname where you trust every service (browsers share cookies across ports on the same hostname). Generate one secret once and put it in the gitignored `.env`:

```sh
openssl rand -hex 32
# Add to .env: HOBOTNICA_DEV_AUTH_TOKEN=<value>
```

Never commit or publish the token or startup URLs. Non-dev servers ignore it; see [environment auth](../internals/04_environment-auth.md#reusable-dev-credential).

## Checks

- `vp run check:changed` — CI's fast checks for your branch (format, lint, knip, affected typechecks, and nearby tests).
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

To install the built bundle as a Linux `systemd --user` service with the native Wayland Chromium launcher and Hyprland rules, see [Linux packaging](../../packaging/linux/README.md).
