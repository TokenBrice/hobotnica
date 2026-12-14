# Glossary

Shared vocabulary across Hobotnica. Architecture and lifecycle constraints belong in the
[architecture](./01_architecture.md).

## Workspace and conversation

| Term                                | Meaning                                                                                                                                                                                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environment                         | One running Hobotnica server and the local machine, credentials, workspace access, and state it owns.                                                                                                                                                                                                         |
| Cockpit                             | The browser-based React UI (`apps/cockpit`) connected to the server over authenticated HTTP/WebSocket.                                                                                                                                                                                                        |
| Desktop shell (`hobotnica-desktop`) | Thin Linux/Wayland Tauri v2 shell (`apps/desktop`) loading the local cockpit origin with isolated WebKitGTK storage and zero JS->Rust IPC.                                                                                                                                                                    |
| Project                             | A server-local workspace record rooted at a directory.                                                                                                                                                                                                                                                        |
| Workspace root                      | The project's base filesystem directory on the host.                                                                                                                                                                                                                                                          |
| Worktree                            | A separate Git checkout a thread can use instead of the project's main checkout.                                                                                                                                                                                                                              |
| Task folder                         | The unit of checkout for a worktree thread: one folder holding the project's worktree (older folders may also hold other repositories), recorded by `TaskFolderStore`. See [workspaces](./10_workspaces-verification.md#task-folders).                                                                        |
| Thread                              | The durable conversation and work history for a project. Survives provider process exits.                                                                                                                                                                                                                     |
| Turn                                | One user-to-agent cycle (a run). Provider work can end before finalization work settles.                                                                                                                                                                                                                      |
| `local-control.sock`                | The owner-private Unix socket in the `0700` state directory that the CLI and desktop use for owner-credential calls. See [environment auth](./04_environment-auth.md).                                                                                                                                        |
| Constellation                       | The Cockpit star-map lens (`Ctrl+1`) showing live orchestrators, orbiting subagents, and shared-edit chords. See [cockpit views](./11_cockpit-views.md).                                                                                                                                                      |
| Synapse (workspace)                 | The Cockpit conversation lens (`Ctrl+2`) holding up to three side-by-side thread panes, Fleet Rail, and Live Child Inspector.                                                                                                                                                                                 |
| Council                             | The Cockpit comparison lens (`Ctrl+3`) displaying a verdict matrix, evidence drawer, and side-by-side seat columns for a wave or pinned seats. See [cockpit views](./11_cockpit-views.md).                                                                                                                    |
| Triage                              | The Cockpit attention lens (`Ctrl+4` or `Ctrl+Shift+4`) listing every pending approval, question, secret request, paused task, and stalled seat across live threads. See [cockpit views](./11_cockpit-views.md).                                                                                              |
| Neural Grid                         | The Cockpit provider-load and roster-planning lens (`Ctrl+5`) showing live seat distribution, quotas, and saved-roster previews. See [cockpit views](./11_cockpit-views.md).                                                                                                                                  |
| Hobotnica home                      | The base data directory (`~/.local/share/hobotnica` in production, `<repo>/.hobotnica/dev` in `vp run dev`). State lives under `userdata` (`<repo>/.hobotnica/dev/userdata` under `vp run dev`; `<home>/dev` only occurs when running the server directly with `--dev-url` and no explicit `HOBOTNICA_HOME`). |

## Orchestration

| Term                    | Meaning                                                                                                                                                              |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command                 | A request to change domain state. Accepting it means intent committed, not that side effects finished.                                                               |
| Event                   | A persisted fact produced by a command.                                                                                                                              |
| Orchestrator            | The service that serializes commands and decides their events from current state, without I/O.                                                                       |
| Projection / read model | A persisted view of current state, committed in the same transaction as the events that change it.                                                                   |
| Command receipt         | A durable record of a command's result, used to make retries idempotent.                                                                                             |
| Outbox effect           | Side-effect intent committed with the events, such as starting a provider turn or finalizing a run.                                                                  |
| Effect worker           | The worker that runs outbox effects after commit and feeds their results back as commands.                                                                           |
| Wave                    | A batch of delegated child runs started together with `delegate_wave`, up to 100 seats. See [orchestration](./06_orchestration.md#delegation-waves-and-wake-groups). |
| Seat                    | One member of a wave: its own target provider, model, modes, and isolation.                                                                                          |
| Team roster             | A saved wave layout (name, keywords, seats) from settings or `hobotnica.json` `teamRosters`.                                                                         |
| Wake group              | Delegations that share one parent wake: the parent is woken once, after the whole group settles.                                                                     |
| Drain                   | A server-wide hold on new provider starts so running work can finish before a restart or handoff. Drains hold; they never kill.                                      |
| Quota failover          | Continuing a limited run on another eligible instance from the configured failover chain.                                                                            |

## Providers

| Term              | Meaning                                                                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Provider          | The agent runtime Hobotnica controls: a driver in `BUILT_IN_DRIVERS` (Codex, Claude Code, Antigravity, Grok, DeepSeek) or an ACP agent. |
| Driver            | The integration for a provider kind.                                                                                                    |
| Provider instance | One configured provider, with its own settings and lifecycle. Multiple instances can use the same driver.                               |
| Adapter           | The boundary translating a provider's native protocol into Hobotnica operations and events.                                             |
| Session           | The provider runtime attached to a thread. A session can be stopped and resumed without deleting the thread.                            |
| Runtime mode      | The thread's permission policy. See [permission modes](../user/permission-modes.md).                                                    |
| Interaction mode  | How the agent approaches the task, such as planning (`plan` vs `default`). Separate from permission policy.                             |
| Workspace access  | A run's `workspaceAccess`: `"read_only"` runs (such as research delegates on drivers that support it) cannot use write MCP tools.       |
