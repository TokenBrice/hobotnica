# Cockpit views and spatial lenses

Owns the engineering invariants of the five Cockpit lenses under
[`apps/cockpit/src/components/synaptic/`](../../apps/cockpit/src/components/synaptic)
(Constellation, Synapse, Council, Triage, Neural Grid), Overdrive motion policy, and timeline scroll
anchoring. Core store, bundle budgets, CSS rules, and Escape arbitration live in
[05_cockpit.md](./05_cockpit.md); sanitization and trust rules live in
[SECURITY.md](../../SECURITY.md).

## Constellation: canvas/SVG parity and topbar isolation

- **One scene graph, two renderers.** [`constellationScene.ts`](../../apps/cockpit/src/components/synaptic/constellation/constellationScene.ts)
  owns layout, orbital frames, and hit-testing.
  [`ConstellationField.tsx`](../../apps/cockpit/src/components/synaptic/constellation/ConstellationField.tsx)
  renders on `<canvas>` via [`constellationPainter.ts`](../../apps/cockpit/src/components/synaptic/constellation/constellationPainter.ts)
  and switches to SVG when Stealth HUD, `forced-colors`, or missing 2D canvas applies, preserving
  pan, zoom, hover orbit braking, selection anchors, and keyboard navigation
  ([`constellationScene.test.ts`](../../apps/cockpit/src/components/synaptic/constellation/constellationScene.test.ts),
  [`constellationPainter.test.ts`](../../apps/cockpit/src/components/synaptic/constellation/constellationPainter.test.ts),
  [`ConstellationField.test.tsx`](../../apps/cockpit/src/components/synaptic/constellation/ConstellationField.test.tsx),
  [`ConstellationView.test.tsx`](../../apps/cockpit/src/components/synaptic/ConstellationView.test.tsx)).
- **Entry-safe topbar readout.** [`constellationTopbarSummary.ts`](../../apps/cockpit/src/state/constellationTopbarSummary.ts)
  computes `orchestrators:activeAgents` in one memoized pass without importing the lazy
  Constellation or `fleetIndex` graph into the entry chunk. It deduplicates tasks across owners,
  excludes settled roots and archived projects, and retains active unowned subagents
  ([`constellationSelectors.test.ts`](../../apps/cockpit/src/state/constellationSelectors.test.ts),
  [`SynapticTopbar.test.tsx`](../../apps/cockpit/src/components/synaptic/SynapticTopbar.test.tsx)).

## Neural Grid: Caelestia boundary and provider capacity

- **Caelestia is display-only.** Live Caelestia theme tokens
  ([`themeSync.ts`](../../apps/cockpit/src/state/themeSync.ts)) and local dashboard quota readings
  ([`NeuralGridView.tsx`](../../apps/cockpit/src/components/synaptic/NeuralGridView.tsx),
  [`NeuralGridInspectors.tsx`](../../apps/cockpit/src/components/synaptic/NeuralGridInspectors.tsx))
  never affect server routing or failover ([Local quota display](./03_providers.md#local-quota-display)).
  Pre-mount cached tokens reject `url()`, bad keys, control chars, and non-6-digit hex, survive
  transient disconnects, and clear on Nightrunner/Obsidian selection or auth reset. Dashboard quota
  windows expire locally while disconnected
  ([`themeSync.test.ts`](../../apps/cockpit/src/state/themeSync.test.ts),
  [`NeuralGridView.test.tsx`](../../apps/cockpit/src/components/synaptic/NeuralGridView.test.tsx),
  [`cockpitStore.test.ts`](../../apps/cockpit/src/state/cockpitStore.test.ts)).
- **Unknown is not exhausted.** [`providerCapacity.ts`](../../apps/cockpit/src/components/synaptic/providerCapacity.ts)
  separates `unknown` and `refresh-failed` from `exhausted`, and `instanceCaptionOf` disambiguates
  multi-account instances sharing a driver. Roster preview and alternatives
  ([`RosterAlternatives.tsx`](../../apps/cockpit/src/components/synaptic/RosterAlternatives.tsx))
  edit only unsaved drafts and never reserve capacity
  ([`providerCapacity.test.ts`](../../apps/cockpit/src/components/synaptic/providerCapacity.test.ts),
  [`gridWorkload.test.ts`](../../apps/cockpit/src/components/synaptic/gridWorkload.test.ts),
  [`RosterAlternatives.test.tsx`](../../apps/cockpit/src/components/synaptic/RosterAlternatives.test.tsx)).

## Council Compare: view-only semantics, multi-round deltas, and cache isolation

- **Negation-guarded verdict and prose-blocker parsing.**
  [`councilReport.ts`](../../apps/cockpit/src/state/councilReport.ts) (verdicts and blocker denials),
  [`councilCompareHelpers.ts`](../../apps/cockpit/src/state/councilCompareHelpers.ts), and
  [`councilMatrix.ts`](../../apps/cockpit/src/state/councilMatrix.ts) strip negated phrases (such as
  `"no blockers"`, `"non-blocking"`, `"does not fail"`) before classifying verdicts or severities,
  and parse prose paragraphs under severity headings so prose-only blockers are never missed
  ([`councilCompareHelpers.test.ts`](../../apps/cockpit/src/state/councilCompareHelpers.test.ts),
  [`councilMatrix.test.ts`](../../apps/cockpit/src/state/councilMatrix.test.ts)).
- **`silent != pass` separation and lone-blocker focus.**
  [`councilMatrix.ts`](../../apps/cockpit/src/state/councilMatrix.ts) separates cell stances into
  `raised`, `explicit_pass`, and `silent` so unraised seats never inflate agreement or count as
  approval (`SILENT ≠ PASS` in [`CouncilReadingDesk.tsx`](../../apps/cockpit/src/components/synaptic/CouncilReadingDesk.tsx)
  and [`CouncilVerdictMatrix.tsx`](../../apps/cockpit/src/components/synaptic/CouncilVerdictMatrix.tsx)).
  `resolveDefaultCouncilFocus` prioritizes blockers (and lone blockers) ahead of minor divergences
  and shares one `{ seatKey, topicKey }` coordinate across Observatory, Matrix, and Raw Columns.
- **Multi-round `R1 -> R2` delta tracking.** When a thread has multiple council waves,
  [`CouncilCompare.tsx`](../../apps/cockpit/src/components/CouncilCompare.tsx) computes
  `computeCouncilRoundDelta` against the preceding round's cached reports and telemetry to classify
  topics as `resolved`, `persistent`, or `new` across waves without mutating prior rounds. Every view,
  Raw Columns included, queues the preceding round's missing reports after the current ones.
- **Two LRU caches.** [`councilSessionCache.ts`](../../apps/cockpit/src/state/councilSessionCache.ts)
  bounds memory (96 reports, 2M chars, 32 scopes). Reports are keyed by thread and subagent and
  dropped when their result changes. View state is keyed by `scopeKey` (wave or exact pinned seat
  set) so switching waves never bleeds topic, seat coordinate, columns, or scroll state;
  auth reset purges all scopes ([`councilSessionCache.test.ts`](../../apps/cockpit/src/state/councilSessionCache.test.ts)).

## Attention Triage: request-identity binding

- **Fail-closed inline and strike approvals.** [`approvalResolution.ts`](../../apps/cockpit/src/state/approvalResolution.ts)
  permits palette inline approvals and Triage `A`/`D` strikes
  ([`AttentionTriageView.tsx`](../../apps/cockpit/src/components/synaptic/AttentionTriageView.tsx))
  only when the hydrated projection proves a live, pending `command`, `file-change`, or `file-read`
  request with no `fullAccessOverride`, no `pushHooks`, no option warnings, and both `accept` and
  `decline`.
- **Signature-locked submission.** `matchesReviewedTarget` binds every submission to `baseSig`
  (row/thread/action) and `approvalSig` (item/runtime payload), rejecting resolved or replaced
  requests; Triage strikes additionally require the single-request deck to show that exact request
  alone ([`approvalResolution.test.ts`](../../apps/cockpit/src/state/approvalResolution.test.ts),
  [`AttentionTriageView.test.tsx`](../../apps/cockpit/src/components/synaptic/AttentionTriageView.test.tsx)).

## Passage anchors and follow-bottom

- **Block- and line-level anchors with subtree caches.** [`passageAnchor.ts`](../../apps/cockpit/src/state/passageAnchor.ts)
  anchors to the visible `data-scroll-anchor` item, inner block fingerprint, and code line (explicit
  rows or DOM `Range`). Bounded `MutationObserver` caches (16 subtrees, flushed via `takeRecords()`)
  avoid repeated text-node walks during streaming tail updates.
- **Hidden panes never clobber scroll.** [`useFollowBottom.ts`](../../apps/cockpit/src/state/useFollowBottom.ts)
  detects React `<Activity mode="hidden">` (`display: none`) via `isScrollerHidden`, pauses
  auto-follow on manual scroll or tool expansion, and loads up to four earlier pages when restoring
  an anchor ([`passageAnchor.test.ts`](../../apps/cockpit/src/state/passageAnchor.test.ts),
  [`useFollowBottom.test.tsx`](../../apps/cockpit/src/state/useFollowBottom.test.tsx)).

## Overdrive motion policy

`backdrop-filter`, `backdrop-blur*`, and looping animations in `Stealth` and `Tactical` remain
permanently banned ([CSS and markup rules](./05_cockpit.md#css-and-markup-rules)). Overdrive
(`data-hud="overdrive"`) uses two explicitly audited motion tiers:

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
