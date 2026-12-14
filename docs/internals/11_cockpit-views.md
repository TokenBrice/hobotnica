# Cockpit views and spatial lenses

Owns the engineering invariants of the five Cockpit lenses under
[`apps/cockpit/src/components/synaptic/`](../../apps/cockpit/src/components/synaptic)
(Constellation, Synapse, Council, Triage, Neural Grid) and timeline scroll anchoring. Core store,
bundle budgets, CSS rules, and Escape arbitration live in [05_cockpit.md](./05_cockpit.md);
sanitization and trust rules live in [SECURITY.md](../../SECURITY.md).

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

## Council Compare: cache isolation and stale-evidence drops

- **Scope-keyed LRU caches.** [`councilSessionCache.ts`](../../apps/cockpit/src/state/councilSessionCache.ts)
  bounds memory (96 reports, 2M chars, 32 scopes) keyed by explicit `scopeKey` (wave or exact
  pinned seat set) so switching waves never bleeds topic, columns, or scroll state; auth reset
  purges all scopes ([`councilSessionCache.test.ts`](../../apps/cockpit/src/state/councilSessionCache.test.ts)).
- **Stale picks retire explicitly.** Saved picks pin each seat's `metaFp` and FNV-1a `contentHash`.
  [`CouncilVerdictMatrix.tsx`](../../apps/cockpit/src/components/synaptic/CouncilVerdictMatrix.tsx)
  flags changed or missing reports and removes stale finding IDs from store picks so digests cannot
  cite superseded evidence
  ([`CouncilVerdictMatrix.test.tsx`](../../apps/cockpit/src/components/synaptic/CouncilVerdictMatrix.test.tsx)).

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
