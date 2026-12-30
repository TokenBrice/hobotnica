# Orchestration playbook

Tool contracts and patterns for running multi-agent tasks and waves through `orchestrator_capabilities`, `delegate_task`, `delegate_wave`, `task_status`, `task_resume`, and `task_cancel`. See [Subagents and Fleet Rail](./subagents.md) for rosters, guidance, and the Cockpit panels.

## Targets and worktree setup

- Call `orchestrator_capabilities` once per thread before delegating, and again only on errors or when switching providers. It lists instances, models, options, and `worktreeSetup`.
- Omitted target fields inherit from the parent thread. Permission mode is always capped at the parent's. Set `target.options` when a seat needs a specific reasoning level or provider option.
- For concurrent edits, set `isolation: "worktree"` so each writing seat gets its own checkout.
- `worktreeSetup` names the project's [setup script](./hobotnica-json.md) and says whether it runs alongside the child (`parallel`), must succeed first (`blocking`), or is `skipped` under the caller's permissions. When it runs, leave install steps out of the brief. Services marked `stopOnSettle` are not included.
- Some providers confine a worktree child's file tools to its own worktree, so pass worktree-relative paths or inline excerpts.

## Wake semantics

- **Waves** take a `wakePolicy`. Without one the roster's policy applies, otherwise `all_settled`.
  - `all_settled`: wakes the parent once every seat settles.
  - `first_failure_or_all`: also wakes once at the first seat that does not complete, so you can inspect or replace it while the rest run.
  - `each` (up to 20 seats): wakes after every seat.
- **Separate `delegate_task` calls** can share a `wakeGroup` to wake the parent once, after the whole group settles.
- A seat that asks a question, or pauses without an automatic continuation, reports that separately.
- **Follow `next` instead of polling.** End your turn and let the server wake you.
- **Wave notices** are capped at 16,000 UTF-8 bytes. When space is tight, the notice lists verdict counts, puts blockers and failure reasons first, and explains how to fetch individual seats.
- A failed task result carries `failure` with the provider's failure class, code, and whether it is retryable. It does not recommend a next step.

## Reading results and acknowledging them

| Call                                              | Returns                                                                  | Acknowledges the completion?                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `task_status({ taskId })`                         | One full result                                                          | Yes                                                                           |
| `task_status({ waveId, seatIndex })`              | One seat's full result, regardless of size                               | No                                                                            |
| `task_status({ waveId, seatIndexes: [5, 0, 3] })` | Up to eight seats, in that order; omit `seatIndexes` to page through all | No                                                                            |
| `task_status({ taskIds })`                        | Up to 20 tasks                                                           | No                                                                            |
| `hobotnica_thread_read`                           | Transcript pages                                                         | Only when a page without `query` shows a direct child's complete final result |

- Seat indexes start at zero, and counts always cover the whole wave.
- Batch and wave reads return compact rows; add `detail: true` for more fields. Pages fit 30,000 bytes. When `nextCursor` has a value, repeat the same call with `cursor: nextCursor`.
- Wave pages replace a structured result over 1,500 bytes with a handle that names the source run and, for reviews, the verdict and finding counts. Fetch the seat for the rest.
- `hobotnica_thread_read` with `query` returns excerpts and never acknowledges. Neither does a page that truncates the final result.

## Pauses and `task_resume`

- A child that hits its provider's per-turn request limit continues once by default when its session can resume (`maxAutoContinuations: 0` turns this off).
- When a child stays paused, inspect the pause and resume an eligible one with `task_resume`, passing `taskId`, `expectedSourceRunId` set to `pause.sourceRunId`, and a fresh `clientRequestId`.
- To drop or replace a child, call `task_cancel`, not `hobotnica_thread_interrupt`. For a new review pass, launch a fresh `delegate_task` instead of messaging the old child.

## Structured outputs (16 KB cap)

- Pass `outputSchema` (JSON Schema) when the parent needs machine-readable output. Seats with `role: "review"` request a verdict schema unless `outputSchema: false` is set.
- The child submits through `hobotnica_submit_output`, capped at **16,000 UTF-8 bytes** of compact JSON. Read-only and plan-mode children can submit too.
- A rejected submission returns the exact mismatch so the child can fix it in the same turn.
