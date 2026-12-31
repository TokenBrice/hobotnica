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

## Chief of Staff and async thread watches

A [Chief of Staff thread](./thread-sidebar.md#chief-of-staff-threads) starts and follows top-level threads, which appear in the Threads library and can be steered like any other. Work flows down in stages:

1. The Global Chief of Staff sends a mission to a repo's Project Chief of Staff with `hobotnica_thread_send`.
2. The Project Chief of Staff launches one top-level Orchestrator thread per implementation with `hobotnica_thread_launch`.
3. Each Orchestrator runs its own subagents with `delegate_task` or `delegate_wave`.

**Launching.** Among agents running in threads, only a Chief of Staff can call `hobotnica_thread_launch`.

- A `project` Chief of Staff launches only in its own project. A `global` one launches in its own project or Scratch.
- Each launch needs a message or attachments. It gets a new worktree by default, its own folder in Scratch, or the shared checkout when the project has no commit.
- A Chief of Staff can have at most 12 active launched threads. Launched threads do not inherit the role.

**Watching.** `watch: true` wakes the calling thread when the watched run settles or gets blocked. It is the default when a Chief of Staff launches a thread, and optional on `hobotnica_thread_send` for any top-level thread. Delegated subagents cannot watch threads. Wakes are queued behind the watcher's current turn, and watches survive a server restart.

- **Settled** means the run, its subagents, and the watches that hold its result have finished. A [pull request watch](./source-control.md#agent-pr-tools-and-watching) holds it only while awaited:
  - **Awaited**: checks are still running, or the agent started the watch with `until: "merged"`. The outer thread watch settles only after the checks finish or the pull request merges.
  - **Passive**: every check has finished and the pull request waits for a person. The pull request watch stays on, but the thread can settle before the merge.
- **Blocked** means the thread has a pending question or approval. The watcher may answer a question when your instructions make the answer clear. Approvals stay with you, in **Triage**.
- **`wakeGroup`** combines the settlement wakes of several watches into one. Questions and approvals do not wait for the group.
- As with subagents, end the turn instead of polling.

**Finding threads.** `hobotnica_project_list` returns each project's `chiefOfStaffThreadId`, and `globalChiefOfStaffThreadId` when a Global Chief of Staff exists. `hobotnica_thread_list` filters by `chiefOfStaffOnly` or `launchedByThreadId`; add `allProjects: true` to look beyond the current project, and pass `nextCursor` as `cursor` for the next page. Its rows can include two counts, each left out when zero:

- `activeWatchCount`: runs the thread is still watching.
- `activeLaunchedCount`: threads it launched that still have a queued or active run.

**Cleaning up.** Once a launched Orchestrator is idle and its work is merged, the Chief of Staff can remove its worktree by calling `hobotnica_worktree_cleanup` with the Orchestrator's `threadId`. The Chief of Staff needs Full access in Default mode, and a worktree with unmerged or uncommitted work is kept. Subagents that shared the Orchestrator's worktree must be finished too; any other thread using that worktree keeps it. Cleanup retires the Orchestrator and those subagents: you can still read them, but they accept no further messages, so launch a new thread for follow-up work.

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
