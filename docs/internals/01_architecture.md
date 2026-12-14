# Architecture

Hobotnica keeps all execution on the local host server (`apps/server`). The browser-based cockpit
(`apps/cockpit`) controls the server over authenticated loopback HTTP and WebSocket RPC without
importing Effect or duplicating server domain logic.

## Ownership boundaries

- **Server (`apps/server`).** Owns provider processes, Git worktrees, durable SQLite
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

- **Loopback, auth, and `~/.t3` isolation.** Loopback binding, `Host`/`Origin` enforcement,
  `local-control.sock`, and hard `~/.t3` path/hardlink refusal are owned by
  [04_environment-auth.md](./04_environment-auth.md) and [SECURITY.md](../../SECURITY.md).
- **Environment ID stability.** [`ServerEnvironment.ts`](../../apps/server/src/environment/ServerEnvironment.ts)
  publishes the environment ID atomically and retains repair state so concurrent initializers choose
  the same winner; do not sweep that recovery state as temp cleanup.

## Cockpit (`apps/cockpit`)

[05_cockpit.md](./05_cockpit.md) owns the zero-Effect runtime boundary, store hydration, bundle
budgets, CSS rules, and render bridge; [11_cockpit-views.md](./11_cockpit-views.md) owns the five
spatial lenses and timeline anchoring; [SECURITY.md](../../SECURITY.md) owns the sanitizer, iframe
sandbox, and local media trust rules.

## Server HTML previews

After the first capture, the server can prewarm one blank Chromium spare
([`headlessChrome.ts`](../../apps/server/src/htmlRender/headlessChrome.ts)). On Linux and macOS,
each browser runs in a verified process group; retirement closes over CDP first and then kills and
awaits the group even if the leader has already exited, holding its allocation until cleanup
finishes. On Windows, captures launch a fresh browser and retire through Playwright's
`browser.close()` without POSIX process-group signals. The spare expires when idle or over its
Linux process-tree RSS budget (defaults: 120 seconds and 512 MiB via
`HOBOTNICA_HTML_PREVIEW_IDLE_TTL_MS` and `HOBOTNICA_HTML_PREVIEW_IDLE_RSS_MIB`).

Preview measurements are cached by thread, inlined HTML, width, and appearance. Publishing
without an explicit height uses that thread's 728 px dark measurement when available. Interactive
browser previews (`preview_*` tools) are separate and owned by
[12_preview-automation.md](./12_preview-automation.md).

## Workstation bridge (`apps/server/src/bridge/`)

Opt-in and loopback-only services under [`apps/server/src/bridge/`](../../apps/server/src/bridge)
connect the server to the local Linux desktop (ClaudeVille telemetry/portraits, live Cockpit focus
and draft dispatch, Hyprland window focus, Waybar presence and desktop notifications, Caelestia
theme sync, and GitHobotnica draft intake). Their peer verification, bearer tokens, file-permission
checks, and size caps are owned by
[SECURITY.md](../../SECURITY.md#personal-linux-workstation-integrations) and
[04_environment-auth.md](./04_environment-auth.md#loopback-guard-and-local-sessions).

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
committed, not that provider or follow-up work finished. Never put external I/O in
command decisions or the database transaction. Effects tied to a lost provider process are retired
on recovery rather than replayed.

Delegated runs wait for admission from their target driver as pending outbox rows. Admission,
waves, quota routing, and drains are owned by
[orchestration mechanics](./06_orchestration.md).

The event log retains only a bounded replay window, so projections cannot be rebuilt from scratch
from the log. Retained events must remain decodable across upgrades: schema changes affect stored
history at startup, not just live RPC traffic.

## Full-history search

MCP extended search uses separate FTS5 indexes for settled activity and subagent messages, filled
inside projection writes and by a resumable backfill. Index maintenance is owned by
[persistence](./09_persistence-migrations.md#full-text-search-indexes); what may be indexed and who
may search it by [SECURITY.md](../../SECURITY.md#full-history-mcp-search).

## Turn completion

A provider turn ending and follow-up work settling (workspace refresh, PR sync) are separate
milestones. Late finalization must not keep the client showing provider work as active or extend
recorded provider duration.

A run records its terminal status when its provider turn ends. The same transaction schedules
finalization, which refreshes the run's workspace status and then rechecks the thread's queue.

An isolated delegate records its checkout reservation on the preparing run before Git creates it.
Its parent waits for the selected result run's workspace artifact while finalization is pending.
Finalization durably schedules a settlement recheck after success or exhaustion. If finalization
was never scheduled or ends without an artifact, settlement records the artifact as unavailable
and releases the parent.

A read-only delegated run (`workspaceAccess: "read_only"` on the run, set only where its target
driver declares it) skips the workspace refresh. A one-thread provider session opened read-only is
replaced before a writable turn reuses it.

Thread settlement is server-owned. Clients render persisted settlement state rather than deriving it
from local clocks or PR caches.

See the [glossary](./00_glossary.md) for shared terms and the
[development runbook](../operations/00_development.md) for setup and checks.
