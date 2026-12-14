# Orchestration playbook

Practical patterns for running reliable multi-agent tasks and waves through Hobotnica's orchestration tools (`orchestrator_capabilities`, `delegate_task`, `delegate_wave`, `task_status`, `task_resume`, and `task_cancel`). See [Subagents and Fleet Rail](./subagents.md) for the Cockpit panels and [Constellation and Neural Grid](./constellation-and-grid.md) for live fleet monitoring.

## Target inheritance and worktree setup

- Call `orchestrator_capabilities` once per thread before delegating (and again only on errors or when switching providers). Inspect available instances, models, options, and `worktreeSetup`.
- Omitted target fields inherit from the parent thread, while permission mode is always capped at the parent's runtime mode ceiling. Specify `target.options` explicitly when a seat needs a specific reasoning level or provider option.
- For concurrent edits, set `isolation: "worktree"` so each writing seat gets its own checkout. Check `orchestrator_capabilities.worktreeSetup` before writing a brief: when setup runs (`blocking` or `parallel`), omit duplicate dependency-install steps from the child prompt. Remember that worktree children may have their file tools confined to their own worktree, so pass worktree-relative paths or inline excerpts.
- Keep `sharedContext` in `delegate_wave` to facts every seat needs, and put per-seat goals, edit scope, paths, and verification commands in `tasks` or roster `seatBriefs`.

## Wake semantics

- **Grouped wakes reduce churn.** Pass the same `wakeGroup` across separate `delegate_task` calls, or choose a wave `wakePolicy`:
  - `all_settled` (default when a roster sets none): wakes the parent once every seat settles.
  - `first_failure_or_all`: wakes once on the first seat that fails, cancels, or stops without completing, and again once the rest settle.
  - `each` (up to 20 seats): wakes after every seat settles.
- **Follow `next` instead of polling.** When a delegation is running, follow the returned `next` instruction and end your turn to wait for the server's wake instead of polling `task_status` in a loop.
- **Wave notice budget.** Wave completion notices are capped at 16,000 UTF-8 bytes. When truncated, the notice lists verdict counts, prioritizes blockers and failure reasons, and explains how to fetch individual seats.

## `task_status` vs. `hobotnica_thread_read`

- Use `task_status({ taskId })` to inspect and **acknowledge** an individual delegated completion.
- Use `task_status({ waveId, seatIndexes: [...] })` (up to 8 seats) or `task_status({ taskIds })` (up to 20 tasks) for batch comparison. Batch and wave reads return compact rows (add `detail: true` for more fields, follow `nextCursor` across 30,000-byte pages) and **leave individual completion notifications pending**.
- Use `task_status({ waveId, seatIndex })` to fetch one seat's full result (including structured outputs over 1,500 bytes that wave pages summarize as handles).
- Use `hobotnica_thread_read` when you need the underlying thread transcript or searched excerpts (`query` + `afterPosition`); reading a thread never acknowledges delegated task delivery.

## Pauses and `task_resume`

- A delegated child that hits its provider's per-turn request limit continues automatically once by default (`0` disables automatic continuation).
- When a child pauses without an automatic continuation (for example after exhausting its automatic budget or hitting an execution timeout), inspect the pause payload and resume eligible pauses with `task_resume`, passing:
  - `taskId`,
  - `expectedSourceRunId` set to `pause.sourceRunId`, and
  - a fresh `clientRequestId`.
- If a child is no longer needed or is being replaced, call `task_cancel` (never `hobotnica_thread_interrupt`). For a new review pass or re-check, launch a fresh `delegate_task` rather than messaging an old review child with `hobotnica_thread_send`.

## Structured outputs (16 KB cap)

- Pass `outputSchema` (JSON Schema) on `delegate_task` or `delegate_wave` when the parent needs machine-readable output. Seats with `role: "review"` request a verdict schema by default unless `outputSchema: false` is set.
- The child submits its result via `hobotnica_submit_output` with compact JSON text capped at **16,000 UTF-8 bytes**. Read-only and plan-mode children can still call `hobotnica_submit_output`.
- If a submission fails schema validation or exceeds 16,000 bytes, the tool returns the exact mismatch so the child can fix and resubmit in the same turn.
