---
name: cockpit-ui-change
description: Procedure for changing Hobotnica cockpit UI (components, styles, copy, settings or keybindings) so Nightrunner tokens, the CSS audit, the i18n catalog, React effect rules, gzip budgets, Settings docs parity and PR screenshots stay aligned. Use when editing apps/cockpit/src components, styles or user-visible copy.
---

# Change cockpit UI

[05_cockpit.md](../../../docs/internals/05_cockpit.md) owns the cockpit rules; this is the order to apply them. Every step has a test or check that fails if you skip it.

1. **Tokens and CSS audit.** Use the Nightrunner tokens in [tokens.css](../../../apps/cockpit/src/styles/tokens.css) (surfaces, text, brand violet, warning amber) instead of raw colors. [cssAudit.test.ts](../../../apps/cockpit/src/styles/cssAudit.test.ts) rejects backdrop blur, looping animation, baked origins, image data URLs and `<textarea>` without `overflow-x-hidden`, and fails on any stylesheet class no non-test source references: delete the CSS with the markup that used it.
2. **Copy and i18n.** Wrap interface copy in the domain translator (`useT`/`getT` from [i18n](../../../apps/cockpit/src/i18n/index.ts)) and add the Serbian entry under [i18n/sr](../../../apps/cockpit/src/i18n/sr/). [catalog.test.ts](../../../apps/cockpit/src/i18n/catalog.test.ts) checks both ways: every literal `t(...)` has a catalog entry, and every catalog key is still referenced, so remove keys with the copy.
3. **Effects and measurement.** Derive in render and act in handlers. A state-sync effect needs `// oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- <why>`. Measure with [useElementSize.ts](../../../apps/cockpit/src/state/useElementSize.ts) and tick time with `useSharedClock` from [sharedClock.ts](../../../apps/cockpit/src/state/sharedClock.ts) instead of a new `ResizeObserver` or `setInterval`.
4. **Bundle budgets.** `vp run check:cockpit-budgets` checks gzip budgets for entry JS and CSS, the workspace chunk (`App-*`, 35 KB JS and 3 KB CSS) and lazy `@pierre/words`. Tailwind utilities land in entry CSS even when only a lazy view uses them; a lazy view's own `.css` file does not. Over budget, lazy-load the surface or cut code; never raise a budget without the measured size, the old limit and a reason in the PR.
5. **Settings and keybindings docs.** When Settings tabs or keybinding rows change, update [docs/user](../../../docs/user/) in the same change; [SettingsModal.docs.test.ts](../../../apps/cockpit/src/components/SettingsModal.docs.test.ts) fails on drift.
6. **Store tests.** Cover store and wire behavior in Node with `createCockpitStore(deps)` from [cockpitStore.ts](../../../apps/cockpit/src/state/cockpitStore.ts) and [FakeWebSocket.ts](../../../apps/cockpit/src/testUtils/FakeWebSocket.ts) instead of rendering the app.
7. **Screenshots.** Attach before/after screenshots (a short clip for motion or timing) to the PR description; never commit them.

## Verify

```sh
vp test run apps/cockpit/src/styles/cssAudit.test.ts apps/cockpit/src/i18n/catalog.test.ts apps/cockpit/src/components/SettingsModal.docs.test.ts
vp run check:changed
```

`check:changed` already builds and checks the cockpit budgets when cockpit files change; run `vp run check:cockpit-budgets` alone only while iterating on size.

After CSS or asset changes, also run `vp run build && TMPDIR=/tmp vp run smoke:artifact`.
