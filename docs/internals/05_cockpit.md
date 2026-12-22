# Cockpit

The cockpit ([`apps/cockpit`](../../apps/cockpit)) is a zero-Effect React, Tailwind, and Zustand
client that the server build bundles into `apps/server/dist/client/`. This doc owns its core runtime,
store, bundle, CSS, and bridge invariants. The five spatial lenses (Constellation, Synapse, Council,
Triage, Neural Grid) and timeline passage anchors are owned by
[11_cockpit-views.md](./11_cockpit-views.md). The trust model for rendered HTML, local media, and
auth lives in [SECURITY.md](../../SECURITY.md). Wire payload budgets live in
[16_performance-regressions.md](./16_performance-regressions.md).

## Runtime boundary

- **Zero Effect at runtime.** Cockpit source may `import type` from `@hobotnica/*`, but runtime
  imports from workspace packages are limited to the pure `@hobotnica/shared/*` modules listed in
  `COCKPIT_ALLOWED_SHARED_SOURCES` ([`cockpitAllowedShared.ts`](../../scripts/lib/cockpitAllowedShared.ts)).
  The root [`vite.config.ts`](../../vite.config.ts) turns that list into the cockpit's only
  `no-restricted-imports` exceptions and lints the listed shared files for Effect imports.
  [`smoke-installed-artifact.ts`](../../scripts/smoke-installed-artifact.ts) fails a build whose
  sourcemaps reference Effect or a shared module outside the list. Add a shared module to the list
  in the same change that first imports it, and only if it imports nothing from Effect.
- **Wire shapes are type-only.** The cockpit reads
  [`cockpitWireTypes.ts`](../../packages/contracts/src/cockpitWireTypes.ts) and never decodes with
  contracts schemas. Wire changes start in `packages/contracts` so server and cockpit stay aligned.
- **Wire types are generated, not mirrored.** Each `Wire*` alias in
  [`cockpitWireTypes.source.ts`](../../packages/contracts/scripts/cockpitWireTypes.source.ts) derives
  a JSON shape from a contract schema; [`generate-cockpit-wire-types.ts`](../../scripts/generate-cockpit-wire-types.ts)
  expands them with the TypeScript compiler API into
  [`cockpitWireTypes.gen.ts`](../../packages/contracts/src/cockpitWireTypes.gen.ts), which has zero
  imports and zero runtime code, so the cockpit typecheck never evaluates Effect types.
  `cockpitWireTypes.ts` only re-exports it as types and adds the generic RPC framing by hand.
  Never edit the generated file: `vp run generate:cockpit-wire-types` rewrites it, and
  `check:cockpit-wire-types` fails CI and `check:changed` when it is stale.

## Store and hydration

- **One store, narrow selectors.** [`cockpitStore.ts`](../../apps/cockpit/src/state/cockpitStore.ts)
  holds connection, shell, thread, and draft state. Components select narrow slices so streaming
  deltas and subagent telemetry do not re-render unrelated panels.
- **Shell state is a pure reducer.** [`shellReducer.ts`](../../apps/cockpit/src/state/shellReducer.ts)
  folds HTTP snapshots, stream items, and older-settled pages. Cursors only move forward, an
  enrichment-only snapshot (resolved repository identities with empty thread lists) never wipes
  threads, and a resync that shifts the older-settled cutoff resets per-project pagination.
  Enforced by [`shellReducer.test.ts`](../../apps/cockpit/src/state/shellReducer.test.ts).
- **`StoreRuntime.epoch` fences async continuations.** The store's shared `StoreRuntime.epoch`
  goes up on reset. Every async action captures the epoch before awaiting and drops its result
  when the epoch moved, so a reply from a previous session (provider auth writes, draft uploads,
  launches, session bootstrap) cannot land in the next one. New async store actions must follow the
  same pattern. Covered by [`cockpitStore.test.ts`](../../apps/cockpit/src/state/cockpitStore.test.ts).
- **Delegated task lifecycle is scoped to task identity.** Follow-ups may share a child thread.
  Reconcile observations for the same task using the owning task's update timestamp. At equal
  timestamps, settlement takes precedence. Source precedence is projection, live telemetry, then pages.
  Pause details and terminal outcomes come from the winning observation. Provider activity has its
  own clock and cannot settle or resume a task.

### Conversation ownership

The selected root and up to two other roots share one connection, shell and telemetry feed. Each subscribed root has its own controller, snapshot generation, cursor and history requests. Selection moves the same projection between the foreground and background slots. Only a released root loses its controller. An asynchronous result must still belong to that root and generation, including after a close and reopen of the same ID.

Resolve a pane's projection and actions from its explicit thread ID. Global shortcuts use the selected pane. A displayed board routes feedback through its producing thread. Expanded command tails share a reference-counted subscription by source thread and item, since inherited rows can appear in more than one pane. A new-thread draft has one unbound slot and a launch receipt must never replace a different conversation just because focus moved.

The per-window layout stores IDs and requested width in panes. Draft content remains in the existing per-thread store. Returning from attention validates the saved IDs against the current shell. The map and Grid use the same scoped fleet index. Roots, live children, paused tasks, unresolved owners and missing coverage must stay distinguishable.

## Drafts and launches

- **Drafts persist per thread.** [`localPersistence.ts`](../../apps/cockpit/src/state/localPersistence.ts)
  stores each composer draft under its own `hobotnica.cockpit.v2.draft:<threadId>` key, prunes by
  `updatedAtMs` rather than insertion order, and migrates the legacy single-record key without
  replacing per-key drafts. Empty drafts with no explicit choices are not persisted. Reset keeps
  persisted drafts and drops queued writes. Enforced by
  [`localPersistence.test.ts`](../../apps/cockpit/src/state/localPersistence.test.ts).
- **Launches are idempotent and replayable.** A new-thread launch is remembered per project before
  `orchestration.launchThread` is sent with retry. A retry marks the launch `mayHaveCommitted`; only
  a pre-acceptance error forgets it. Remembered launches replay after reconnect once the shell is
  ready, and [`ThreadLaunchService.ts`](../../apps/server/src/orchestration-v2/ThreadLaunchService.ts)
  answers a repeated launch with `resumed: true` instead of creating a second thread. The new-thread
  draft is cleared only when it still matches what was launched, so edits made meanwhile survive.
  Covered by [`cockpitStore.test.ts`](../../apps/cockpit/src/state/cockpitStore.test.ts).

## Bundle and lazy chunks

- **Gzip budgets.** Entry JS stays within 175 KB, entry CSS within 15 KB, the workspace chunk
  (`App-*`) within 35 KB JS and 3 KB CSS, and lazy `@pierre/words` within 95 KB. Enforced by
  [`cockpit-budgets.ts`](../../scripts/lib/cockpit-budgets.ts), which also fails when either lazy
  chunk is missing or joins the entry.
- **The entry stops at the auth gate.** `main.tsx` loads the workspace (`App.tsx`) only after
  `AuthGate` sees a signed-in session.
- **Heavy surfaces load on demand.** [`App.tsx`](../../apps/cockpit/src/App.tsx) loads the stream
  column, settings, palettes, compare views, and diff modals through `retryableLazy`
  ([`PanelErrorBoundary.tsx`](../../apps/cockpit/src/components/PanelErrorBoundary.tsx)). Markdown
  loads `@pierre/words` through [`wordsBridge.ts`](../../apps/cockpit/src/markdown/wordsBridge.ts) and
  syntax highlighting through [`highlightBridge.ts`](../../apps/cockpit/src/markdown/highlightBridge.ts).
  Never import these modules statically from code the entry chunk reaches.
- **Stale chunks never reload silently.** After an upgrade, a failed chunk load flushes unsaved
  drafts and raises a reload banner ([`chunkReloadGuard.ts`](../../apps/cockpit/src/state/chunkReloadGuard.ts),
  [`chunkReloadGuard.test.ts`](../../apps/cockpit/src/state/chunkReloadGuard.test.ts)).

## Interface language

Localize interface copy at render time. Keep identifiers, drafts, agent content, command payloads, provider output and stored records unchanged. Pass dynamic data through named substitutions. The English text is the fallback. The Serbian Cyrillic catalog loads on demand, including during startup for profiles that selected it. Use stable data attributes for selectors that drive behavior or layout, since visible and accessible labels change while components stay mounted.

## CSS and markup rules

[`cssAudit.test.ts`](../../apps/cockpit/src/styles/cssAudit.test.ts) scans every non-test cockpit
`.css`, `.ts`, and `.tsx` file, including lazily loaded stylesheets, and permanently rejects:

- `backdrop-filter` and `backdrop-blur*` everywhere, plus CSS `@keyframes`, `infinite` animations,
  and looping `animate-*` classes outside the lazy Overdrive stylesheet.
- `VITE_HTTP_URL` / `VITE_WS_URL` (dev is single-origin) and `allow-same-origin` in iframe sandboxes.
- `data:image/` URLs in component source, a `<textarea>` without `overflow-x-hidden`, hardcoded brand
  violet or warning amber outside tokens, and any Tailwind entry other than `tokens.css`.

### Motion policy

`backdrop-filter`, `backdrop-blur*`, and looping animations in `Stealth` and `Tactical` remain
permanently banned. Overdrive (`data-hud="overdrive"`) uses two explicitly audited motion tiers:

1. **Finite WAAPI event impulses** through [`triggerHudImpulse()`](../../apps/cockpit/src/state/hudImpulse.ts):
   - Compositor-only (`transform` and `opacity`), `<= 400ms` duration, `iterations: 1`, zero timers,
     and 0% idle CPU.
   - Triggered only on genuine state transitions (transmit launch, subagent wave fan-out, seat
     settlement, plan step advance, pane focus switch, approval arrival, command-fan target lock,
     triage strikes, and fault/collision events).
2. **Overdrive-only compositor-only GPU animations** in lazy [`hud-overdrive.css`](../../apps/cockpit/src/styles/hud-overdrive.css):
   - Loaded on demand by [`themeSync.ts`](../../apps/cockpit/src/state/themeSync.ts) only when
     `hudIntensity === "overdrive"` (zero bytes in entry CSS for `Stealth` and `Tactical`).
   - Enforced by [`cssAudit.test.ts`](../../apps/cockpit/src/styles/cssAudit.test.ts): every
     `@keyframes` block may animate only `transform` and `opacity`, every style rule is scoped under
     `[data-hud="overdrive"]`, and both `@media (prefers-reduced-motion: reduce)` (disabling all
     animations) and `@media (forced-colors: active)` are required.
   - Inside Constellation, the 60fps 2D Canvas loop additionally renders Overdrive photon
     data-packets, rotating active-system compass arcs, and attention shockwave rings while visible
     and motion is enabled.

## Escape arbitration

Escape handling is one arbiter, `arbitrateEscape`, defined inline in
[`App.tsx`](../../apps/cockpit/src/App.tsx). A capture-phase window listener registered once at mount
closes only the topmost overlay, a bubble-phase listener runs the panel cascade, and Escape forwarded
from a focused render frame goes through the same order. New overlays join the arbiter's order
instead of adding their own window Escape listener. Component-local popovers register with
[`pushEscapeLayer`](../../apps/cockpit/src/state/escapeLayers.ts); the arbiter closes them newest
first, beneath its modals and above the panel cascade. Enforced by
[`AppEscapeArbiter.test.tsx`](../../apps/cockpit/src/AppEscapeArbiter.test.tsx).

## HTML renders and local media

- **Board bridge.** [`HtmlRenderFrame.tsx`](../../apps/cockpit/src/components/HtmlRenderFrame.tsx)
  accepts window messages only when `event.source` is its own iframe. Board selection travels over a
  `MessageChannel` port bound to the first document of each host-initiated load: the first port wins,
  the frame pings it before marking it alive, and navigation revokes it. Message parsing,
  sanitizing, and size caps live in [`htmlRenderBridge.ts`](../../apps/cockpit/src/state/htmlRenderBridge.ts)
  ([`htmlRenderBridge.test.ts`](../../apps/cockpit/src/state/htmlRenderBridge.test.ts),
  [`HtmlRenderFrame.test.tsx`](../../apps/cockpit/src/components/HtmlRenderFrame.test.tsx)). Trust
  model: [Interactive HTML boards](../../SECURITY.md#interactive-html-boards).
- **Local media.** [`LocalMediaEmbed.tsx`](../../apps/cockpit/src/components/LocalMediaEmbed.tsx)
  never builds media URLs itself. It batches mint requests per message (32 paths per call), caches
  signed URLs until they expire (at most 45 minutes and 512 entries), and retries a rejected mint on
  reconnect ([`LocalMediaEmbed.test.tsx`](../../apps/cockpit/src/components/LocalMediaEmbed.test.tsx)).
  Only raster images are minted and rendered inline; video and audio Markdown references render as
  clickable file-open chips without minting URLs or mounting `<video>`/`<audio>` elements.
  Server checks: [Local media in Cockpit Markdown](../../SECURITY.md#local-media-in-cockpit-markdown).

## Project removal

- [`RemoveProjectConfirm.tsx`](../../apps/cockpit/src/components/RemoveProjectConfirm.tsx) sends
  `project.delete` through the store's `deleteProject`, adding `force` only when the project still
  has threads. The store then clears the removed project's selection, drafts, and subagent caches.
- [`ProjectService.ts`](../../apps/server/src/project/ProjectService.ts) refuses to remove the
  "No project" scratch workspace even with `force`, deletes child threads, and sweeps once more after
  `project.delete` commits so a launch that raced the cascade cannot orphan a thread
  ([`ProjectService.deletion.test.ts`](../../apps/server/src/project/ProjectService.deletion.test.ts)).
- [`ProjectMutation.ts`](../../apps/server/src/project/ProjectMutation.ts) refuses removal while the
  project's clone is still running and discards the clone record even when the caller disconnects
  mid-delete ([`ProjectMutation.test.ts`](../../apps/server/src/project/ProjectMutation.test.ts)).
