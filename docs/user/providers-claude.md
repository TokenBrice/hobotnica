# Claude

Hobotnica drives your local Claude Code installation (`ClaudeDriver`), login, skills, and plugins. See [Provider setup](./install.md#providers) for initial installation (`claude auth login`).

## Multiple accounts and presets

Isolate separate Claude accounts or router presets with distinct `CLAUDE_CONFIG_DIR` directories:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add a second Claude instance under `providerInstances` in `<hobotnica-home>/userdata/settings.json` (accessible via **Settings → General → System**) pointing its config directory to `~/.claude_personal` (leave empty for the default directory). Always use `CLAUDE_CONFIG_DIR` rather than `HOME` so system keychain paths stay intact.

- Existing threads can only switch between Claude instances sharing the same config directory.
- Put API keys and endpoint overrides in the instance's environment variables (not launch arguments).
- Paths in `--settings` and `--append-system-prompt-file` expand `~` to the host's home directory; other relative paths resolve from the thread's workspace.

## Compact long conversations

- **Auto-compact threshold**: Configure auto-compact token thresholds (`100000`–`1000000`) in the Claude instance config in `userdata/settings.json` to trigger summarization earlier without changing the model's context window.
- **Manual compaction**: Send `/compact` in chat.
- **Idle compaction (at least 200,000 tokens)**: Configure idle compaction behavior in `userdata/settings.json` (when you return, before the prompt cache expires, or disabled).

## Steering, usage limits, and tasks

- When a background task needs you to do something like sign in, Claude can mark it for your attention. After the turn ends, the thread shows **Input**. In **Triage** → **Questions**, look for **Action needed** and choose **Open thread** to see the instructions.
- Claude uses `delegate_task` for cross-provider work and `delegate_wave` for batches. Each child appears in the [Fleet Rail](./subagents.md). In sessions connected to Hobotnica's MCP, the external `codex`, `glm`, and `deepseek` MCP helpers can still list, wait for, and stop jobs started earlier.
- **Max concurrent subagents**: Set `maxConcurrentDelegatedSessions` (`1`–`64`, default `32`) in the Claude instance config in `userdata/settings.json` to control how many delegated turns run at once on that instance. Excess seats wait durably in the outbox and show as **QUEUED** until a slot opens.
- **Steering**: When you steer (`Ctrl+Enter`), Hobotnica immediately asks Claude to move running shell commands and subagents to the background, so Claude can read your message while the work continues. The thread keeps waiting for the moved work. Other tools, and commands that later calls depend on, finish first. If Claude exits or drops the message, Hobotnica queues it for the next turn.
- **Usage limits**: Mid-turn limit hits mark the thread **Limited** with the window and reset time; see [Usage and quotas](./usage.md).
- **Auto mode**: Uses Claude Code's native auto mode (disabled if `disableAutoMode` is set in Claude's managed, user, or project settings). See [Permission modes](./permission-modes.md).
- **Probe timeouts**: If Claude readiness checks time out on a slower host, set `HOBOTNICA_CLAUDE_PROBE_TIMEOUT_MS=60000` in the server environment and restart.

## Skills and MCP authentication

- **Skills**: Loaded from `<CLAUDE_CONFIG_DIR>/skills`, the project's `.claude/skills` (config dir wins on name collisions), and enabled Claude plugins (e.g. `plugin:review`). Send `disable-model-invocation` skills one per message.
- **MCP OAuth**: When a Claude MCP server requires sign-in, authenticate it in Claude Code. Connectors added on `claude.ai` authenticate there.

## OpenRouter and local routers

Create a separate Claude instance in `userdata/settings.json` with its own config directory (e.g. `~/.claude_openrouter`, after running `/logout` if it had a cached Anthropic login) and set environment variables:

| Variable               | Value                       |
| ---------------------- | --------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api` |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key     |
| `ANTHROPIC_API_KEY`    | Explicitly empty (`""`)     |

Add unlisted OpenRouter models via `customModels` in that instance's config. See the [OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration) or [Claude Code Router](https://github.com/musistudio/claude-code-router) for local router setup.
