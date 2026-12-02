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

## Cockpit rendering and sandboxing invariants (`apps/cockpit`)

- **Zero Effect runtime.** `apps/cockpit/src` permits runtime workspace imports only from the
  pure `@hobotnica/shared/*` subpaths allowlisted in the root Vite+ lint config.
  Wire shapes enter via type-only imports from
  [`cockpitWireTypes.ts`](../../packages/contracts/src/cockpitWireTypes.ts) (enforced by lint and
  verified against built `.map` sourcemaps by `smoke:artifact`).
- **Markdown and iframe confinement.** [`sanitizeHtml.ts`](../../apps/cockpit/src/markdown/sanitizeHtml.ts)
  blocks all remote `http(s)://` `<img src>` URLs, permitting only minted `/api/assets/*` URLs and
  safe base64 raster data URIs. Untrusted HTML renders stay inside sandboxed iframes without
  `allow-same-origin`, and client calls use single-origin relative paths (never baked origins).
- **Local Markdown media.** Finalized assistant messages can embed `markdown-media` assets from
  their owning thread's workspace, active task-folder worktrees, and per-thread screenshots.
  Inherited fork rows retain the source thread's roots. The server signs the validated media
  type and file revision, which are checked before range responses. Segments cache paths with
  their author trust level. React renders the signed media separately from sanitized HTML.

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

## ClaudeVille and Hyprland bridge (`apps/server/src/bridge/`)

- **Opt-in loopback telemetry.** Disabled by default (`HOBOTNICA_CLAUDEVILLE_BRIDGE=1` to enable).
  Outbound snapshots enforce a `240 KiB` trim target and `256 KiB` hard cap, authenticating over
  loopback with a `0600` shared bearer token (`userdata/secrets/claudeville-bridge-token`) validated
  with `lstat`/`open(O_NOFOLLOW)`/`fstat` so symlinks cannot bypass ownership or mode checks.
  Upstream portrait reads are loopback-only unauthenticated GETs and never carry the bridge token.
- **Hyprland focus dispatch.** Enabled via `HOBOTNICA_HYPRLAND_FOCUS=1`; validates window-class
  names, targets `hobotnica-desktop` and the Chromium fallback class, and uses Lua dispatch
  (`hl.dsp.focus`) on Hyprland `>= 0.57` with automatic fallback to legacy `focuswindow` on older
  releases.

## Settings ownership

Cockpit UI preferences (stream width, sidebar collapse, fleet/compare layout) live in browser
storage; server settings (providers, worktree defaults, auto-settlement, GitHub credentials) live on
the server in `userdata/settings.json` (with checked-in repo defaults in `hobotnica.json`, falling
back to `t3.json`).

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

Every agent-driven run of a delegated child (its first turn and later continuations) carries an
admission limit from its target driver, and its first `provider-turn.start` claim is its admission.
The outbox claims that start only while the run's provider instance has fewer in-flight delegated
turns (`starting` or `running`, never paused or settled) than the limit. Per instance, the oldest
start that is otherwise claimable goes first, so a start held back by its own thread does not stall
the instance. Waiting starts stay pending rows: they hold no worker slot, start no execution
timeout (which arms only once the turn runs), are not admitted during a drain or counted as its
blockers, and survive a restart. A person messaging the child clears the thread's binding; runs
already queued or running keep theirs.

The event log retains only a bounded replay window, so projections cannot be rebuilt from scratch
from the log. Retained events must remain decodable across upgrades: schema changes affect stored
history at startup, not just live RPC traffic.

## Full-history search

MCP extended search uses separate FTS5 indexes for settled activity and subagent messages.
A shared default-deny extractor materializes bounded search text within projection writes and
resumable backfill transactions. A scoped server fiber backfills historical rows in pages. Offline
compaction marks the indexes dirty before SQLite can renumber rowids and rebuilds them afterward.
Extended reads report incomplete history during backfill and suppress dirty indexes.

Thread credentials are scoped to their own thread and live locally attributed descendants.
Only a verified owner credential can search across a project. Visibility follows the canonical
source rows, so inherited fork history is searchable once and retained deleted sources stay hidden.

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
