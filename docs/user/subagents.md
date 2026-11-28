# Subagents and Fleet Rail

Hobotnica is built for parallel multi-agent orchestration—both subagents delegated through Hobotnica's orchestration tools (`delegate_task`) and provider-native subagents spawned internally by Claude, Codex, or Antigravity.

## Two kinds of subagents

| Type                          | How it starts                                                                                | Interactive?                                | Where approvals go                                           |
| ----------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------ |
| **Hobotnica-delegated child** | Parent calls `delegate_task` (can target another provider/model or an isolated Git worktree) | Yes—inspectable and steer/messageable       | Surfaces in the parent's **Needs You** tray (`Alt+U`)        |
| **Provider-native subagent**  | Spawned internally by Claude, Codex, or Antigravity                                          | Read-only—message the parent thread instead | Bubbles up to the parent's **Needs You** tray with its badge |

- **Permissions ceiling**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **Stopping**: Stopping a parent run also stops its active delegated subagents.
- **PR watching**: Subagents cannot watch pull requests—the parent thread owns PR watches.

## Fleet Rail, Live Child Inspector, and Council Compare

Cockpit provides dedicated spatial panels for steering parallel agent waves:

- **Delegation Wave Cards**: Inline timeline summaries show each wave of delegated agents, their live phase, and elapsed time. Enable **Show raw delegation tool calls in timeline** in **Settings → General** if you also want the underlying tool call rows.
- **Fleet Rail (`Alt+3`)**: Lists every subagent in the active thread grouped by wave, showing model/effort, current tool or activity snippet, token count, and status. Stop individual waves or click any agent to inspect it.
- **Live Child Inspector (`Alt+4`)**: Streams a selected subagent's timeline side-by-side with your main thread. On narrow/half-tile layouts (e.g. a 50% Hyprland tile), press `Alt+]` to toggle between Orchestrate and Inspect views.
- **Council Compare (`Alt+C`)**: Opens a side-by-side comparison of 2 or more subagent outputs. Press `Alt+P` while inspecting a child to pin/unpin it for comparison, and insert a Markdown compare digest straight into your main composer when you're ready to synthesize a decision.

## ClaudeVille loopback telemetry bridge

When running alongside ClaudeVille on Linux, Hobotnica streams live app-owned subagent telemetry (`hobotnica-telemetry.v1`) over loopback (`127.0.0.1:4000`, authenticated with `<hobotnica-home>/userdata/secrets/claudeville-bridge-token`).

- Provider-native child sessions are excluded from the bridge count; only app-owned orchestrated subagents are bridged.
- Check bridge status and test Hyprland window focus from **Settings → ClaudeVille Bridge** (see [Linux background service & Hyprland](./background-service.md#claudeville-bridge-and-t3-isolation)).
