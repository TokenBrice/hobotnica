# Subagents and Fleet Rail

Hobotnica runs two kinds of subagents:

- **Delegated children** start when a parent calls `delegate_task` or `delegate_wave`. They can use another provider, model, or worktree. You can inspect, steer, and message them.
- **Provider-native subagents** are spawned internally by the provider (for example Claude, Codex, or Antigravity). They are read-only: message the parent thread instead.

Approvals from both appear in the parent's **Needs You** tray (`Ctrl+Shift+G`).

- **Permission ceiling**: A delegated child never exceeds its parent's [permission mode](./permission-modes.md).
- **Read-only children** can inspect threads and report findings, but cannot delegate or cancel. Their tool lists omit write-only tools, and `orchestrator_capabilities` shows them models with `canRunChildTask` set to `false`.
- **Stopping** a parent run also stops its active delegated children.
- **Deleting** a parent thread also stops its active local delegated children. The child threads stay readable.
- **PR watching** belongs to the parent thread. Subagents cannot watch pull requests.

## Waves

A **wave** is a group of up to 100 tasks started together with `delegate_wave`. Each **seat** is one child run with its own provider, model, effort, permission mode, and isolation (shared checkout or its own worktree). The parent wakes when the wave settles, or earlier if it asked to. The [Orchestration playbook](./orchestration-playbook.md) covers wake policies, reading and acknowledging results, resuming paused tasks, and structured outputs.

## Team rosters

A **team roster** is a saved wave layout. Create rosters in **Settings → Teams & Rosters**, or check them into [`hobotnica.json`](./hobotnica-json.md) under `teamRosters` to share them with everyone using the repository. Each roster has a name, a list of `keywords`, and its seats. When a message mentions one of the keywords, the orchestrating agent can delegate across that roster's seats. A repository roster appears under its project in the tab; **Override locally** saves your own copy under the same ID.

## Delegation guidance

Delegation guidance is free text, up to 1,000 characters, that the orchestrating agent reads before it delegates:

- **Operator guidance**: set in **Settings → Teams & Rosters** under **Delegation guidance**. It applies to every project on the machine.
- **Project guidance**: set by the repository as `delegationGuidance` in [`hobotnica.json`](./hobotnica-json.md). It is read from the project's main checkout and carries the same trust as `AGENTS.md`.

`orchestrator_capabilities` returns them as `operatorGuidance` and `projectGuidance`. Operator guidance wins a conflict. Both are advisory, and an edit reaches a thread on its next call.

For a single task, include the following guidance in the parent request. You can also reuse it as project guidance.

> Check `orchestrator_capabilities.worktreeSetup` before assigning installs. In a wave, keep `sharedContext` to facts every seat needs. Omit logs, diffs and repeated digests. Give each `tasks` or roster `seatBriefs` entry a goal, allowed edits, worktree-relative paths and symbols, constraints, any open question and an acceptance check. Flag stale facts and their revision. Isolate concurrent writes.
>
> Ask each child to run scoped checks and required gates, then return outcome, paths, checks with exit status, risks and one next step if blocked. Preserve any required result schema.
>
> Follow `next` and grouped wakes. Fetch missing or truncated evidence before claiming a pass. Resume an eligible pause with `task_resume` using `taskId`, `expectedSourceRunId` from `pause.sourceRunId` and a new `clientRequestId`. Use a fresh `delegate_task` for independent review. Fix small issues yourself. Rerun affected checks and final gates on the integrated tree.

## Fleet Rail, Live Child Inspector, and Council Compare

- **Wave cards** in the timeline count each agent once and show requests and failures first. On wide panes, bars align start and end times, and a dashed segment is time spent waiting for you. Move with `j` and `k` or the arrow keys, and press Enter to inspect. To see the underlying tool calls, enable **Show raw delegation tool calls in timeline** in **Settings → General → Interface**.
- **Fleet Rail (`Ctrl+D`)** lists every subagent in the thread by wave, with model, effort, current activity, tokens, and status. It remembers each thread's filter, expanded waves, and scroll position.
- **Live Child Inspector (`Ctrl+Backquote`)** streams a subagent's timeline beside your main thread. On narrow layouts, `Ctrl+Shift+T` switches between Orchestrate and Inspect.
- **Council Compare (`Ctrl+3`)** opens reports side by side. Press `Ctrl+Shift+B` in the Inspector to pin or unpin a seat.

With no seat selected, the stage shows the wave's activity or results, outstanding decisions, and changed paths. Select a seat to inspect it, and close the inspector to return. Numbered marks use each seat's recorded index, including zero. **First blocker** and **Next blocker** jump to exceptions even when only part of the wave is visible. In a split workspace, open Fleet to see the stage and pin it beside the chats when space permits.

For the whole fleet, see [Constellation and Neural Grid](./constellation-and-grid.md).

### Comparing reviews

Use **Compare** for the displayed wave or **Compare pinned** for chosen seats. The verdict matrix summarizes reviews, and columns show individual reports. Blocking reviews open first, and findings are sorted by severity with the file, line, and proposed fix when supplied. **Split verdicts** flags an approval alongside a block or a request for changes.

Select a topic, open a seat's evidence, and use **Add to Synthesis** to collect findings. Council remembers your place and choices for this session; press `Ctrl+Shift+S` to return from the Inspector or Triage. It flags changed or missing reports and drops choices tied to outdated evidence.

**Copy Digest** and **Insert Digest** cover the whole selected round, including seats outside the visible columns, and name the seat and verdict on each finding. Open a seat first to include its detailed findings. The digest labels summary-only, unavailable, and truncated reports, and shortens large review tables to verdict totals and priority excerpts. **Insert Digest** previews the text and its destination. Confirming appends it to the draft without sending. You can also insert only the chosen findings or a remediation request.

Reviews without structured findings still count. Compare falls back to the report's Markdown or a short excerpt and says so.

### Reviewing and stopping agents

**Attention** shows agents waiting for you, paused tasks, and failures. Large waves first show up to 16 agents; choose **Show more** for the rest. Click **Review** or press `r` on a focused agent to open its **Needs You** item, and `Ctrl+Shift+S` to return.

**Stop** on one agent takes effect immediately. **Stop Wave** first confirms how many agents it affects, including paused agents and those hidden by the current filter. Completed agents are unaffected.

## ClaudeVille telemetry

When the [ClaudeVille bridge](./background-service.md#claudeville-bridge-and-t3-isolation) is on, Hobotnica streams delegated subagents to it over loopback. Provider-native subagents are excluded from its count.
