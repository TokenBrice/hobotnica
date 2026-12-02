# Architecture

Hobotnica keeps all execution on the local host server (`apps/server`). The browser-based cockpit
(`apps/cockpit`) controls the server over authenticated loopback HTTP and WebSocket RPC without
importing Effect or duplicating server domain logic.

## Ownership boundaries

- **Server (`apps/server`).** Owns provider processes, Git worktrees, checkpoints, durable SQLite
  state (`statev2.sqlite`), MCP tools (`/mcp`), GitHub integration, and loopback authentication.
- **Cockpit (`apps/cockpit`).** A zero-Effect React + Zustand single-page app served statically by
  `apps/server` (or via Vite proxy in dev). It maintains a lightweight client store fed by typed
  WebSocket subscriptions and HTTP endpoints.
- **Contracts (`packages/contracts`).** The typed wire boundary between server and cockpit
  (including browser-safe `cockpitWireTypes`). Subscriptions send only the state the cockpit needs.
- **Shared utilities (`packages/shared`).** Subpath-exported helpers, including runtime home
  isolation (`devHome.ts`), observability primitives, and settings normalization.
- **Providers (`packages/provider-*` and `apps/server/src/provider/Drivers`).** Provider-specific
  protocols and quirks stay behind an adapter. Orchestration and clients read declared capabilities,
  never provider names. See [providers](./03_providers.md).
- **Desktop shell (`apps/desktop`).** Thin Linux/Wayland Tauri v2 window (`hobotnica-desktop`)
  loading the local cockpit origin with isolated `0700` WebKitGTK storage (`desktop-webview`),
  `withGlobalTauri: false` (zero JS->Rust IPC), same-origin navigation lock, and Chromium `--app`
  fallback when not built.
- **Linux packaging (`packaging/linux`).** Opt-in `systemd --user` unit, `hobotnica-open` launcher
  (preferring `hobotnica-desktop` with isolated Chromium `--app` fallback), XDG desktop entry, and
  Hyprland Lua rules.

## Runtime home isolation and loopback boundary

- **Strict `~/.t3` isolation.** Production state lives under `~/.local/share/hobotnica/userdata`
  and `vp run dev` defaults to `<repo>/.hobotnica/dev/userdata`. `assertNotStockT3Home` and
  `assertNoStockSqliteHardlink` in [`devHome.ts`](../../packages/shared/src/devHome.ts) reject any
  path, symlink traversal, or SQLite hardlink pointing into stock `~/.t3` before creating directories
  or locks.
- **Loopback-first networking.** The server binds `127.0.0.1` (default port `3873`) and enforces
  loopback peer, `Host`, and `Origin` checks via [`LoopbackGuard`](../../apps/server/src/security/LoopbackGuard.ts).
  Binding a non-loopback address requires explicitly setting `HOBOTNICA_ALLOW_NON_LOOPBACK=1`.
- **Environment ID stability.** [`ServerEnvironment.ts`](../../apps/server/src/environment/ServerEnvironment.ts)
  publishes the environment ID atomically and retains repair state so concurrent initializers choose
  the same winner; do not sweep that recovery state as temp cleanup.

## Cockpit (`apps/cockpit`)

The cockpit imports no Effect runtime: wire shapes arrive as types from
[`cockpitWireTypes.ts`](../../packages/contracts/src/cockpitWireTypes.ts) and runtime workspace
imports are limited to allowlisted `@hobotnica/shared/*` subpaths. [Cockpit](./05_cockpit.md) owns
the store, hydration, bundle budgets, CSS rules, and render bridge; [SECURITY.md](../../SECURITY.md)
owns the sanitizer, iframe sandbox, and local media trust rules.

## Server HTML previews

After the first capture, the server can prewarm one blank Chromium spare. On Linux and macOS,
each browser has a dedicated process group. Retirement terminates the group even if the
leader has already exited, and holds its allocation until cleanup finishes. Windows launches
for each capture and uses taskkill for tree cleanup while the leader is still running. The
spare expires when idle or over its Linux process-tree RSS budget.
The defaults are 120 seconds and 512 MiB, configurable via
`HOBOTNICA_HTML_PREVIEW_IDLE_TTL_MS` and `HOBOTNICA_HTML_PREVIEW_IDLE_RSS_MIB`.

Preview measurements are cached by thread, inlined HTML, width, and appearance. Publishing
without an explicit height uses that thread's 728 px dark measurement when available.

## Workstation bridge (`apps/server/src/bridge/`)

Six services connect the server to the local Linux desktop. All are opt-in or loopback-only, and
their trust rules live in [SECURITY.md](../../SECURITY.md#personal-linux-workstation-integrations).

- [`ClaudeVilleBridge.ts`](../../apps/server/src/bridge/ClaudeVilleBridge.ts): opt-in
  (`HOBOTNICA_CLAUDEVILLE_BRIDGE=1`) loopback telemetry to ClaudeVille. Snapshots trim at 240 KiB
  with a 256 KiB hard cap and authenticate with the `0600` `userdata/secrets/claudeville-bridge-token`,
  read with `lstat`/`open(O_NOFOLLOW)`/`fstat`. Portrait reads are unauthenticated loopback GETs
  that never carry the token.
- [`CockpitUiCommandHub.ts`](../../apps/server/src/bridge/CockpitUiCommandHub.ts): delivers focus
  and draft-insert commands to connected Cockpit windows, with no replay.
- [`HyprlandFocus.ts`](../../apps/server/src/bridge/HyprlandFocus.ts): `HOBOTNICA_HYPRLAND_FOCUS=1`
  window focus. It validates class names and uses Lua dispatch on Hyprland `>= 0.57`, falling back
  to `focuswindow` on older releases.
- [`WaylandPresenceService.ts`](../../apps/server/src/bridge/WaylandPresenceService.ts): opt-in
  Waybar status file and desktop alerts.
- [`ThemeSyncService.ts`](../../apps/server/src/bridge/ThemeSyncService.ts): Caelestia scheme sync
  and provider theme colors.
- [`GitHobotnicaDraft.ts`](../../apps/server/src/bridge/GitHobotnicaDraft.ts): loopback-only draft
  intake from GitHobotnica.

## Settings ownership

Cockpit UI preferences (stream width, sidebar collapse, fleet/compare layout) live in browser
storage. Server settings live in `userdata/settings.json`, which
[`serverSettings.ts`](../../apps/server/src/serverSettings.ts) owns: it writes the file atomically,
moves secret fields into the secret store, and watches the directory so hand edits reload. Clients
change settings only through the settings RPCs, never by writing the file. Checked-in repository
defaults come from `hobotnica.json` (falling back to `t3.json`); see
[project files](./10_workspaces-verification.md#project-files).

## Durable intent and side effects

Orchestration state is decided as events, and persisted projections are the source of truth once
applied. The [orchestrator](../../apps/server/src/orchestration-v2/Orchestrator.ts) serializes
commands and decides events without doing I/O.
[EventSink](../../apps/server/src/orchestration-v2/EventSink.ts) commits events, persisted
projections, command receipts, and outbox effects in one database transaction, then notifies
subscribers.

The [effect worker](../../apps/server/src/orchestration-v2/EffectWorker.ts) runs side effects after
commit and feeds results back as commands. A command acknowledgement therefore means intent
committed, not that provider, checkpoint, or follow-up work finished. Never put external I/O in
command decisions or the database transaction. Effects tied to a lost provider process are retired
on recovery rather than replayed.

Delegated runs wait for admission from their target driver as pending outbox rows. Admission,
waves, quota routing, drains, and rewind barriers are owned by
[orchestration mechanics](./06_orchestration.md).

The event log retains only a bounded replay window, so projections cannot be rebuilt from scratch
from the log. Retained events must remain decodable across upgrades: schema changes affect stored
history at startup, not just live RPC traffic.

## Full-history search

MCP extended search uses separate FTS5 indexes for settled activity and subagent messages, filled
inside projection writes and by a resumable backfill. Index maintenance is owned by
[persistence](./09_persistence-migrations.md#full-text-search-indexes); what may be indexed and who
may search it by [SECURITY.md](../../SECURITY.md#full-history-mcp-search).

## Turn completion and checkpoints

A provider turn ending and follow-up work settling (checkpoints, diffs, PR sync) are separate
milestones. Late finalization must not keep the client showing provider work as active or extend
recorded provider duration.

A run records its terminal status when its provider turn ends. The same transaction marks its
checkpoint pending and schedules finalization. Provider work for that thread waits for finalization
to publish a checkpoint outcome. Display refresh can continue after that barrier clears.

An isolated delegate records its checkout reservation on the preparing run before Git creates it.
Its parent waits for the selected result run's workspace artifact while finalization is pending.
Finalization durably schedules a settlement recheck after success or exhaustion. If finalization
was never scheduled or ends without an artifact, settlement records the artifact as unavailable
and releases the parent.

A turn diff compares two Git-visible workspace snapshots. Threads using the same checkout can
contribute to each other's diffs. The checkpoint summary records observed overlap and whether the
second snapshot was taken after server restart.

A read-only delegated run (`workspaceAccess: "read_only"` on the run, set only where its target
driver declares it) records an empty baseline and publishes `skipped_read_only` instead of capturing.
A one-thread provider session opened read-only is replaced before a writable turn reuses it.
With no repositories it never pairs as a shared-checkout writer; restore guards still see it by
run status.

Checkpoints use hidden Git refs so workspace snapshots never add commits to the user's branch.
Reverting a checkpoint must coordinate workspace state with the provider conversation: if the
provider cannot roll back its conversation, reject the revert before touching the filesystem.

Thread settlement is server-owned. Clients render persisted settlement state rather than deriving it
from local clocks or PR caches.

See the [glossary](./00_glossary.md) for shared terms and the
[development runbook](../operations/00_development.md) for setup and checks.
