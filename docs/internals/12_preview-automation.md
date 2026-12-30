# Preview browser automation

Owns the engineering invariants of interactive browser previews:
[`PreviewManager`](../../apps/server/src/preview/Manager.ts),
[`ServerBrowser`](../../apps/server/src/preview/ServerBrowser.ts),
[`ServerBrowserContexts`](../../apps/server/src/preview/ServerBrowserContexts.ts),
[`ServerBrowserPage`](../../apps/server/src/preview/ServerBrowserPage.ts),
[`PreviewUpload`](../../apps/server/src/preview/PreviewUpload.ts),
[`PdfDocumentNavigation`](../../apps/server/src/preview/PdfDocumentNavigation.ts),
[`SessionControl`](../../apps/server/src/preview/SessionControl.ts),
[`PreviewAutomationBroker`](../../apps/server/src/mcp/PreviewAutomationBroker.ts), and the
[`preview` MCP toolkit](../../apps/server/src/mcp/toolkits/preview/handlers.ts).
Single-use headless HTML renders (`html_preview`/`html_render`) are separate and live in
[01_architecture.md](./01_architecture.md#server-html-previews) and
[SECURITY.md](../../SECURITY.md#headless-html-capture).

## Two-runtime model and broker routing

- **Server vs. desktop tabs.** [`Manager.ts`](../../apps/server/src/preview/Manager.ts) tracks
  `"server"` tabs (in-process Playwright Chromium, IDs suffixed `_${serverEpoch}`) alongside
  `"desktop"` client-hosted tabs. `ServerBrowser` connects as the preferred broker host
  (`SERVER_BROWSER_AUTOMATION_CLIENT_ID`), refuses explicit requests naming a tab it does not host
  instead of opening a server tab, and `PreviewAutomationBroker` never records a `"desktop"` tab
  from `status` as the thread's implicit server tab. `hobotnica_preview_close` routes `"server"`
  tabs through the broker and non-server tabs through `PreviewManager.close`
  ([`Manager.test.ts`](../../apps/server/src/preview/Manager.test.ts),
  [`ServerBrowser.test.ts`](../../apps/server/src/preview/ServerBrowser.test.ts)).
- **Thread-isolated host leases.** [`PreviewAutomationBroker.ts`](../../apps/server/src/mcp/PreviewAutomationBroker.ts)
  keys assignments by `(environmentId, providerSessionId, threadId)` (Codex shares sessions
  across threads) and binds each lease to `(connectionId, queue)`. Replacing a host invalidates its
  leases and fails pending requests immediately.
- **Shared server host is never evicted.** Action waits add `HOST_RESPONSE_GRACE_MS` (1s) so host
  timeout payloads arrive first. Expired timeouts disconnect unresponsive external hosts, never the
  shared `ServerBrowser` host or slow metadata reads (`updateCurrentTab: false`)
  ([`PreviewAutomationBroker.test.ts`](../../apps/server/src/mcp/PreviewAutomationBroker.test.ts)).

## `SessionControl` ownership and dialog fencing

- **Serialized turns.** [`SessionControl.ts`](../../apps/server/src/preview/SessionControl.ts)
  serializes mutating operations per tab, drains tracked navigations between them, and enforces
  owning-agent isolation (`agentMismatch`). Closing a tab bumps `generation`.
- **Observation of other agents' tabs.** Read-only calls (`status`, `snapshot`, `waitFor`) run via
  `control.observe` on another agent's tab; `evaluate` and mutating actions require ownership.
  Pending JS dialogs block non-dialog calls (`dialogPending`) until `preview_dialog`
  resolves them ([`SessionControl.test.ts`](../../apps/server/src/preview/SessionControl.test.ts),
  [`ServerBrowser.test.ts`](../../apps/server/src/preview/ServerBrowser.test.ts)).

## Ref lifetime and invalidation

- [`ServerBrowserPage.ts`](../../apps/server/src/preview/ServerBrowserPage.ts) keeps refs in a
  per-page `WeakMap` and emits `<generation>-<nativeRef>` tokens accepted only via
  `locator="aria-ref=<ref>"` on that page.
- Refs revoke on every new snapshot, `framenavigated`, `framedetached`, and any
  `SessionControl.generation` change (even when the DOM is unchanged). Stale or cross-tab refs fail
  closed ([`ServerBrowserPage.test.ts`](../../apps/server/src/preview/ServerBrowserPage.test.ts),
  [`ServerBrowserPage.browser.test.ts`](../../apps/server/src/preview/ServerBrowserPage.browser.test.ts)).

## Action + snapshot budget and `snapshotError`

- **Single turn, shared deadline.** `executeWithFollowUp` in `ServerBrowser.ts` runs `preview_act`
  or `preview_wait_for` and its follow-up `snapshot` inside one `SessionControl` turn under one
  deadline so nobody acts in between. The action reserves `followUpSnapshotReserveMs` (up to
  `2,500 ms`, capped at half the remaining budget) for the snapshot; `remainingMs` floors
  Playwright timeouts at `1 ms` (never `0`).
- **Text-only follow-up and `snapshotError` preservation.** Follow-up snapshots force
  `pixelsRequired: false` and pass through `boundSnapshotMetadata`. If the action succeeded and the
  follow-up snapshot fails, the call succeeds with `{ ...actionResult, snapshotError }` so callers
  never retry an already-applied side effect
  ([`ServerBrowser.test.ts`](../../apps/server/src/preview/ServerBrowser.test.ts),
  [`toolkits/preview/handlers.test.ts`](../../apps/server/src/mcp/toolkits/preview/handlers.test.ts)).

## Default `preview_snapshot` sections and retry semantics

- **Default sections.** [`toolkits/preview/handlers.ts`](../../apps/server/src/mcp/toolkits/preview/handlers.ts)
  defaults `sections` to `accessibilityTree`, `consoleEntries`, `networkEntries`, adding
  `visibleText` when scoped (`locator`/`selector`) and `actionTimeline` on `sinceLastSnapshot: true`
  (overridable via `sections`). Without `includeImage`/`save`, `pixelsRequired: false` skips pixel
  capture; `save: true` sets `fullScreenshot: true` to keep full resolution.
- **No blind retries.** The broker never replays timed-out calls. `ServerBrowserPage.ts` brackets
  tree capture with value reads, retrying transient capture failures only before the deadline and
  before a newer snapshot supersedes refs (never retrying post-timeout parse errors). Timed-out
  clicks probe whether the target still matches and report uncertainty before any retry
  ([`ServerBrowserPage.test.ts`](../../apps/server/src/preview/ServerBrowserPage.test.ts),
  [`ServerBrowserPage.browser.test.ts`](../../apps/server/src/preview/ServerBrowserPage.browser.test.ts),
  [`ServerBrowser.browser.test.ts`](../../apps/server/src/preview/ServerBrowser.browser.test.ts)).
