# Subagents and Fleet Rail

Hobotnica is built for parallel multi-agent orchestration—both subagents delegated through Hobotnica's orchestration tools (`delegate_task`) and provider-native subagents spawned internally by the provider (for example Claude, Codex, or Antigravity).

## Two kinds of subagents

| Type                          | How it starts                                                                                | Interactive?                                | Where approvals go                                           |
| ----------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------ |
| **Hobotnica-delegated child** | Parent calls `delegate_task` (can target another provider/model or an isolated Git worktree) | Yes—inspectable and steer/messageable       | Surfaces in the parent's **Needs You** tray (`Alt+U`)        |
| **Provider-native subagent**  | Spawned internally by Claude, Codex, or Antigravity                                          | Read-only—message the parent thread instead | Bubbles up to the parent's **Needs You** tray with its badge |

- **Permissions ceiling**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **Stopping**: Stopping a parent run also stops its active delegated subagents.
- **PR watching**: Subagents cannot watch pull requests—the parent thread owns PR watches.
- **Failed tasks**: A failed task result carries `failure` with the provider's failure class, code and whether it is retryable, read from the run that produced the result; it does not recommend a next step.
- **Request limits**: A delegated child that stops at its provider's per-turn request limit continues once automatically when its session can resume.

## Waves and team rosters

An agent can delegate several tasks at once as a **wave** with `delegate_wave`. Each **seat** in a wave is one child run with its own provider, model, effort, permission mode, and isolation (shared checkout or its own worktree). A wave holds up to 100 seats. `wakePolicy` decides when the parent hears back: `all_settled` wakes once every seat settles; `first_failure_or_all` also wakes once at the first seat that does not complete, so a failed seat can be replaced or inspected while the rest run; `each` wakes after each seat (up to 20 seats). Without `wakePolicy` a roster's own policy applies, otherwise `all_settled`. A seat that asks a question, or pauses without an automatic continuation, reports that separately while the wave runs; a seat that hits its per-turn request limit continues once on its own by default. Separate `delegate_task` calls can share a `wakeGroup` and wake the parent once, after every task in the group settles. The call returns each seat's index, label and status.

A `runOnWorktreeCreate` script ([`hobotnica-json.md`](./hobotnica-json.md)) runs in each new worktree a delegate gets, so briefs should leave install steps out. Some providers confine a worktree child's file tools to its own worktree, so pass file contents or in-worktree paths.

### Reading delegated results

A parent can use `task_status({ waveId, seatIndexes: [5, 0, 3] })` to compare up to eight distinct, zero-based seats in the requested order. Counts cover the whole wave. Omit `seatIndexes` to page through all seats, or use `task_status({ taskIds })` for up to 20 task IDs.

Batch and wave reads leave completion notifications pending. They return compact rows by default. Add `detail: true` for more fields. Each page fits 30,000 bytes including the text copy. If `nextCursor` has a value, repeat the same selection, order and detail with `cursor: nextCursor`.

Wave pages show a handle for accepted structured results over 1,500 bytes. It includes the source run and, for reviews, the verdict and available finding counts. A task too large for a batch page also gets an excerpt. Use `task_status({ waveId, seatIndex: 5 })` to read one seat within the page limit. Only `task_status({ taskId })` returns the full result regardless of size and acknowledges an individual completion.

### Team rosters

A **team roster** is a saved wave layout. Create rosters in **Settings → Teams & Rosters**, or check them into [`hobotnica.json`](./hobotnica-json.md) under `teamRosters` to share them with everyone using the repository. Each roster has a name, a list of `keywords`, and its seats. When a message mentions one of the keywords, the orchestrating agent can delegate across that roster's seats. A repository roster appears under its project in the tab; **Override locally** saves your own copy under the same ID.

### Delegation guidance

Delegation guidance is free text the orchestrating agent reads before it delegates. Two independent texts exist:

- **Operator guidance** (`operatorGuidance`): set in **Settings → Teams & Rosters** under **Delegation guidance**, up to 1,000 characters, saved with **Save guidance**. It applies to every project on the machine.
- **Project guidance** (`projectGuidance`): set by the repository as `delegationGuidance` in [`hobotnica.json`](./hobotnica-json.md), up to 1,000 characters. It is read from the project's main checkout and carries the same trust as `AGENTS.md`.

`orchestrator_capabilities` returns both, each absent when unset. On a conflict the operator guidance wins. Both are advisory: nothing is enforced and no warning is emitted. The texts are read on every call, so an edit reaches a thread on its next call to `orchestrator_capabilities`.

## Fleet Rail, Live Child Inspector, and Council Compare

Cockpit provides dedicated spatial panels for steering parallel agent waves:

- **Delegation Wave Cards**: Inline timeline summaries show each wave of delegated agents, their live phase, and elapsed time. Enable **Show raw delegation tool calls in timeline** in **Settings → General** if you also want the underlying tool call rows.
- **Fleet Rail (`Alt+3`)**: Lists every subagent in the active thread grouped by wave, showing model/effort, current tool or activity snippet, token count, and status. Stop individual waves or click any agent to inspect it.
- **Live Child Inspector (`Alt+4`)**: Streams a selected subagent's timeline side-by-side with your main thread. On narrow/half-tile layouts (e.g. a 50% Hyprland tile), press `Alt+]` to toggle between Orchestrate and Inspect views.
- **Council Compare (`Alt+C`)**: Opens a side-by-side comparison of 2 or more subagent outputs. Press `Alt+P` while inspecting a child to pin/unpin it for comparison, and insert a Markdown compare digest straight into your main composer when you're ready to synthesize a decision. Review seats return a structured verdict, so the verdict chips no longer depend on the report's wording; pass outputSchema: false to opt out.

## ClaudeVille loopback telemetry bridge

When running alongside ClaudeVille on Linux, Hobotnica streams live app-owned subagent telemetry (`hobotnica-telemetry.v1`) over loopback (`127.0.0.1:4000`, authenticated with `<hobotnica-home>/userdata/secrets/claudeville-bridge-token`).

- Provider-native child sessions are excluded from the bridge count; only app-owned orchestrated subagents are bridged.
- Check bridge status and test Hyprland window focus from **Settings → General → Integrations** (see [Linux background service & Hyprland](./background-service.md#claudeville-bridge-and-t3-isolation)).
