# Performance regression checks

Wire payload budgets and startup profiling keep Hobotnica's server and cockpit responsive:

| Checks                 | Run                                                                        | Source                                                                       |
| :--------------------- | :------------------------------------------------------------------------- | :--------------------------------------------------------------------------- |
| Thread payload budgets | `vp test run apps/server/integration/transferBudgetV2.integration.test.ts` | [`apps/server/integration`](../../apps/server/integration) `TransferBudget*` |
| Cold start             | `vp run profile:startup`                                                   | [`scripts/profile-startup.mjs`](../../scripts/profile-startup.mjs)           |

## Wire and payload budgets

Payload budgets are enforced in
[`transferBudgetV2.integration.test.ts`](../../apps/server/integration/transferBudgetV2.integration.test.ts)
using the [same request options as Cockpit](../../packages/shared/src/orchestrationV2Transfer.ts)
and reported by [`TransferBudgetReport.integration.ts`](../../apps/server/integration/TransferBudgetReport.integration.ts).
Run it, and the tests beside the code you touch, whenever changing projection schemas, history
paging, shell synchronization, or thread state.

Core wire invariants:

- **Bounded windows.** Cold opens, history pages, and resume catch-ups enforce byte and row bounds
  before decoding full payloads, and exclude finished runs and duplicate message tables outside the
  active window.
- **No raw tool bodies on thread snapshots.** Raw command output, dynamic-tool result bodies, and
  inline file-change bodies are omitted at the wire boundary (explicit fetches retrieve full data on
  demand).
- **Live command output bypasses orchestration events.** Adapters stream raw command output to
  [`CommandOutputHub`](../../apps/server/src/orchestration-v2/CommandOutputHub.ts) ahead of event
  ingestion, and clients subscribe only while a command row is expanded. Never route output deltas
  through `turn_item.updated`—a busy command would flood the event store and stall every thread.
  An adapter that keeps streamed output out of stored rows implements `flushOutput`, which the
  session manager awaits (bounded) before Force stop settles those rows or a release drops the
  session's consumers.
- **Incremental shell sync.** Initial shells send active navigation rows only (omitting archived
  rows, idle subagents, and older settled threads), and resumes send deltas rather than full
  snapshots.

## Persistence and background work invariants

- Event-store sequence cursors and startup recovery candidate selection must seek indexes rather
  than scan retained history or decode completed threads just to discover no work remains.
- Trace and provider logs must use asynchronous, serialized writes and rotation—synchronous appends
  stall the server event loop on slow disks.
- Background awareness and settlement work must coalesce per thread and ignore high-frequency
  transcript/tool-output deltas.
- Recurring pollers ask [`BackgroundPolicy`](../../apps/server/src/background/BackgroundPolicy.ts)
  per scope. Without a connected Cockpit window nothing polls. A visible window satisfies only
  subscription-scoped VCS polling; provider usage refreshes and pull request discovery sweeps need
  the opt-in `performance` profile, which also lets hidden windows count, so an idle tab sends no
  unrequested requests. Startup backfill, post-turn refreshes, and opted-in auto-pull skip the policy.

## Cockpit rendering and bundle invariants

Zero-Effect runtime rules, gzip asset budgets, narrow Zustand selectors, and CSS/animation rules
are owned by [05_cockpit.md](./05_cockpit.md#bundle-and-lazy-chunks) and enforced by
[`smoke-installed-artifact.ts`](../../scripts/smoke-installed-artifact.ts) and
[`cssAudit.test.ts`](../../apps/cockpit/src/styles/cssAudit.test.ts).
