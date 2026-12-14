# Subagents and Fleet Rail

Hobotnica is built for parallel multi-agent orchestration—both subagents delegated through Hobotnica's orchestration tools (`delegate_task`) and provider-native subagents spawned internally by the provider (for example Claude, Codex, or Antigravity).

## Two kinds of subagents

| Type                          | How it starts                                                                                | Interactive?                                | Where approvals go                                           |
| ----------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------ |
| **Hobotnica-delegated child** | Parent calls `delegate_task` (can target another provider/model or an isolated Git worktree) | Yes—inspectable and steer/messageable       | Surfaces in the parent's **Needs You** tray (`Ctrl+Shift+G`) |
| **Provider-native subagent**  | Spawned internally by Claude, Codex, or Antigravity                                          | Read-only—message the parent thread instead | Bubbles up to the parent's **Needs You** tray with its badge |

- **Permissions ceiling**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **Read-only delegates** can inspect threads and report findings with `send_to_user` or, when requested, `hobotnica_submit_output`. Tool lists and search omit write-only tools, including delegation and cancellation. Tools with both read and write actions still allow reads. `orchestrator_capabilities` reports what the caller can do, so a read-only delegate can see the model catalog with `canRunChildTask` set to `false`.
- **Stopping**: Stopping a parent run also stops its active delegated subagents.
- **PR watching**: Subagents cannot watch pull requests—the parent thread owns PR watches.
- **Failed tasks**: A failed task result carries `failure` with the provider's failure class, code and whether it is retryable, read from the run that produced the result; it does not recommend a next step.
- **Request limits**: A delegated child that stops at its provider's per-turn request limit continues once automatically when its session can resume.

## Waves and team rosters

An agent can delegate several tasks at once as a **wave** with `delegate_wave`. Each **seat** in a wave is one child run with its own provider, model, effort, permission mode, and isolation (shared checkout or its own worktree). A wave holds up to 100 seats. `wakePolicy` decides when the parent hears back: `all_settled` wakes once every seat settles; `first_failure_or_all` also wakes once at the first seat that does not complete, so a failed seat can be replaced or inspected while the rest run; `each` wakes after each seat (up to 20 seats). Without `wakePolicy` a roster's own policy applies, otherwise `all_settled`. A seat that asks a question, or pauses without an automatic continuation, reports that separately while the wave runs; a seat that hits its per-turn request limit continues once on its own by default. Separate `delegate_task` calls can share a `wakeGroup` and wake the parent once, after every task in the group settles. The call returns each seat's index, label and status.

The parent receives a wave notice of up to 16,000 UTF-8 bytes. When space is tight, the notice identifies each seat by wave ID and seat index, lists verdict counts and the seats behind them, and prioritizes blocking findings and failure reasons. A notice that omits detail explains how to retrieve individual seats or a selection of up to eight.

Before writing a worktree brief, check `orchestrator_capabilities.worktreeSetup`. It names the project's [setup script](./hobotnica-json.md) and reports whether it runs alongside the child (`parallel`), must succeed first (`blocking`), or is `skipped` under the caller's permissions. Omit duplicate installation steps when setup runs. Long-running services marked `stopOnSettle` are excluded from this guidance. Some providers confine a worktree child's file tools to its own worktree, so pass file contents or in-worktree paths.

### Reading delegated results

A parent can use `task_status({ waveId, seatIndexes: [5, 0, 3] })` to compare up to eight distinct, zero-based seats in the requested order. Counts cover the whole wave. Omit `seatIndexes` to page through all seats, or use `task_status({ taskIds })` for up to 20 task IDs.

Batch and wave reads leave completion notifications pending. They return compact rows by default. Add `detail: true` for more fields. Each page fits 30,000 bytes including the text copy. If `nextCursor` has a value, repeat the same selection, order and detail with `cursor: nextCursor`.

Wave pages show a handle for accepted structured results over 1,500 bytes. It includes the source run and, for reviews, the verdict and available finding counts. A task too large for a batch page also gets an excerpt. `task_status({ waveId, seatIndex: 5 })` returns that seat's full result, the same as `task_status({ taskId })`, regardless of size. Only `task_status({ taskId })` acknowledges an individual completion.

### Team rosters

A **team roster** is a saved wave layout. Create rosters in **Settings → Teams & Rosters**, or check them into [`hobotnica.json`](./hobotnica-json.md) under `teamRosters` to share them with everyone using the repository. Each roster has a name, a list of `keywords`, and its seats. When a message mentions one of the keywords, the orchestrating agent can delegate across that roster's seats. A repository roster appears under its project in the tab; **Override locally** saves your own copy under the same ID.

### Delegation guidance

Delegation guidance is free text the orchestrating agent reads before it delegates. Two independent texts exist:

- **Operator guidance** (`operatorGuidance`): set in **Settings → Teams & Rosters** under **Delegation guidance**, up to 1,000 characters, saved with **Save guidance**. It applies to every project on the machine.
- **Project guidance** (`projectGuidance`): set by the repository as `delegationGuidance` in [`hobotnica.json`](./hobotnica-json.md), up to 1,000 characters. It is read from the project's main checkout and carries the same trust as `AGENTS.md`.

`orchestrator_capabilities` returns both, each absent when unset. On a conflict the operator guidance wins. Both are advisory: nothing is enforced and no warning is emitted. The texts are read on every call, so an edit reaches a thread on its next call to `orchestrator_capabilities`.

For a single task, include the following guidance in the parent request. You can also reuse it as project guidance.

> Check `orchestrator_capabilities.worktreeSetup` before assigning installs. In a wave, keep `sharedContext` to facts every seat needs. Omit logs, diffs and repeated digests. Give each `tasks` or roster `seatBriefs` entry a goal, allowed edits, worktree-relative paths and symbols, constraints, any open question and an acceptance check. Flag stale facts and their revision. Isolate concurrent writes.
>
> Ask each child to run scoped checks and required gates, then return outcome, paths, checks with exit status, risks and one next step if blocked. Preserve any required result schema.
>
> Follow `next` and grouped wakes. Fetch missing or truncated evidence before claiming a pass. Resume an eligible pause with `task_resume` using `taskId`, `expectedSourceRunId` from `pause.sourceRunId` and a new `clientRequestId`. Use a fresh `delegate_task` for independent review. Fix small issues yourself. Rerun affected checks and final gates on the integrated tree.

## Follow a conversation in Constellation

Open **Command → Constellation** or press `Ctrl+1`. Constellation fills the canvas with a live star map of your orchestrating threads: each star core is an orchestrator with its repository tag, and its subagents orbit around it. Actively working or thinking subagents glide along concentric rings with luminous wakes, while blocked or paused agents halt as amber beacons and failures halt in rose. Nested delegates orbit their parent satellite as sub-moons, and orchestrators in the same repository connect via subtle dotted sightlines. Hovering a star system brakes its orbit for easy clicking; drag empty space to pan, scroll to zoom, use the arrow keys to move between orchestrators and subagents, and press `0` (or **Reset view**) to return to the fitted camera. When Stealth or forced colors are active, or canvas is unavailable, the same star map renders in SVG with pan, zoom and keyboard navigation intact.

Use the floating corner controls to switch between **Live**, **All** and **Settled** threads, or toggle the **Cards** layout. When viewing older work, use **Load older threads** if the list is partial. Select a **+N** mark to list omitted subagents and choose one to inspect. Open **Triage** with `Ctrl+4` for the full attention queue, or start a new conversation from **New** in the bottom command strip.

Selecting a star, subagent or shared edit chord opens a floating inspector card with a leader line back to the mark; double-clicking opens the thread or subagent directly in the workspace, and `Escape` or clicking empty space dismisses the card. **Return to pane** reveals an open chat, while **Open beside** brings a thread into the split workspace (or asks which pane to replace when all three are in use). Selecting a mark alone leaves the chat layout untouched.

- Select a seat to inspect it, review an outstanding request or pin it for comparison. Selecting its provider opens **Neural Grid**.
- Choose **Locate wave** in the execution stage to review completed results on the star map. **Leave review** restores the previous scope.
- **Shared edit path** means more than one agent reported writing the same path. Check their working directories before assuming a conflict. Separate worktrees may have files with identical names.

## Check provider load and plan a roster

Open **Neural Grid** from Command or press `Ctrl+5`. Under **Live load**, select a provider to trace the conversations using it. Select a conversation to see its providers instead. Root runs and active child seats are counted separately. Paused work, missing data and seats without an identifiable provider have separate indicators. Use **Open beside** to bring a conversation into the workspace.

Quota gauges show the amount remaining in the named window. An unknown quota does not imply that the provider has run out. Check the [source, age and reset information](./usage.md#local-dashboard-readings). Configured failover order is a policy. The available recovery choices for a limited thread depend on the current server offer.

Select a project and **Roster preview** to see how the seats of a saved team would be distributed. Review parallelism, access, workspace isolation, inherited choices and quota warnings. Only providers with planned seats appear on the routes. Check the other providers in the rack below. A preview does not reserve capacity or start work. Save local changes before using the roster in a draft. For a shared ID, a local roster takes precedence over the project definition.

Select a warning or choose **Compare alternatives** on a planned seat. The preview shows how changing its provider or model would affect the assignment, effort, options and checks. For repeated seats, the default changes one seat and leaves its siblings alone. Choose the whole group explicitly to move it together. **Apply to draft** changes only the unsaved roster. Review the result and save it separately. A project roster can be copied to a local override. The repository file stays unchanged.

Choose **Diagnostics** beside a warning to find the affected instance, including when two accounts share a driver. **Connection** opens that instance in Settings. **Limits** opens the shared failover settings. Closing Settings returns to the same Grid draft. You can also expand Diagnostics directly to refresh providers and check runtime or release details.

## Fleet Rail, Live Child Inspector, and Council Compare

The execution stage distinguishes the selected wave from the total fleet for the thread. With no seat selected, its wave report shows activity or results, outstanding decisions and changed paths. Select a seat to inspect it. Close the inspector to return to the same wave. In a split workspace, open Fleet to see the stage and pin it beside the chats when space permits.

The numbered marks use each seat’s recorded index, including zero. An older seat with no number keeps its title. A blocking review, a failed run and an approval request have different symbols and labels. Use **First blocker** or **Next blocker** to reach an exception even when only part of the wave is visible. In Focus, expand the routine steps when you need their details.

Use **Compare** for the displayed wave or **Compare pinned** for your chosen seats. The verdict matrix summarizes reviews. Switch to columns to examine individual reports. A comparison digest goes into the owning conversation’s draft.

Cockpit provides dedicated spatial panels for steering parallel agent waves:

- **Delegation Wave Cards**: Each agent counts once. Expand the summary to see requests and failures first. On wide panes the bars align start and end times across agents. A dashed segment shows time waiting for your decision. Move between assignments with `j` and `k` or the arrow keys, then press Enter to inspect one. The card stays open while a row has focus. Enable **Show raw delegation tool calls in timeline** in **Settings → General → Interface** if you also want the underlying tool call rows.
- **Fleet Rail (`Ctrl+D`)**: Lists every subagent in the active thread grouped by wave, showing model/effort, current tool or activity snippet, token count, and status. When every agent uses the same model and effort, Fleet shows them once in the wave header. Click an agent to inspect it. Fleet remembers each thread’s filter, expanded waves, and scroll position when you return.
- **Live Child Inspector (`Ctrl+Backquote`)**: Streams a selected subagent's timeline side-by-side with your main thread. On narrow/half-tile layouts (e.g. a 50% Hyprland tile), press `Ctrl+Shift+T` to toggle between Orchestrate and Inspect views.
- **Council Compare (`Ctrl+3`)** opens subagent reports side by side. Press `Ctrl+Shift+B` in the Inspector to pin or unpin a seat for comparison.

### Comparing reviews

Select a topic and open the evidence for a seat. Use **Add to Synthesis** to choose findings. During this session, Council remembers your topic, position, open columns and choices for the wave or exact set of compared seats. When you open a report in the Inspector or visit Triage, press `Ctrl+Shift+S` to return. Council flags changed or missing reports and drops choices tied to outdated evidence.

Compare opens blocking reviews first when choosing its initial columns. Open any seat to load its full review. Findings appear in severity order, with blockers first, followed by major and minor issues. Each row includes the file, line and proposed fix when supplied. **Split verdicts** flags an approval alongside a block or a request for changes. The original reports stay available in their columns.

**Copy Digest** and **Insert Digest** cover the selected round, including seats outside the visible columns. The digest names the seat and verdict on each finding, even when two reviewers disagree about the same line. Open a seat before copying or inserting to include its detailed findings. The digest labels summary-only, unavailable and truncated reports. When a large review table would crowd out the evidence, the digest switches to verdict totals and priority excerpts. **Insert Digest** opens a preview. Check the destination and source before confirming. You can also preview just the chosen findings or a remediation request from the synthesis buffer. If the contents change during review, check the updated draft first. Confirmation appends Markdown to the existing draft without sending it.

Review tasks request structured results by default. If a custom schema supplies only a verdict, Compare still counts the full Markdown report when available and marks the structured findings unavailable. With `outputSchema: false`, Compare uses the report's Markdown headings or a short excerpt.

### Reviewing and stopping agents

Wave counts show each agent once, even if it has several requests. **Attention** shows agents waiting for you, paused tasks, and failures. Large waves initially show up to 16 agents, prioritizing the inspected agent and those needing attention. Choose **Show more** to see the rest.

Click **Review** or press `r` on a focused agent to open its **Needs You** item. Press `Ctrl+Shift+S` to return. Use `j` and `k` to move between visible agents.

**Stop** on an individual agent takes effect immediately. **Stop Wave** asks you to confirm the number of agents affected, including paused agents and those hidden by the current filter. Completed agents are unaffected.

## ClaudeVille loopback telemetry bridge

When running alongside ClaudeVille on Linux, Hobotnica streams live app-owned subagent telemetry (`hobotnica-telemetry.v1`) over loopback (`127.0.0.1:4000`, authenticated with `<hobotnica-home>/userdata/secrets/claudeville-bridge-token`).

- Provider-native child sessions are excluded from the bridge count; only app-owned orchestrated subagents are bridged.
- Check bridge status and test Hyprland window focus from **Settings → General → Integrations** (see [Linux background service & Hyprland](./background-service.md#claudeville-bridge-and-t3-isolation)).
