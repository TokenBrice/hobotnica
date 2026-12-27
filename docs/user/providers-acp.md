# ACP providers

Hobotnica runs any ACP-compatible coding agent installed on your machine as a local command, including **GLM / Z.AI** via `glm-acp-agent`. It never downloads agents: online [ACP Registry](https://agentclientprotocol.com/get-started/registry) downloads are disabled, so install the agent yourself and point Hobotnica at its executable. Built-in first-party drivers (**Codex**, **Claude**, **Antigravity**, **Grok**, and **DeepSeek**) have dedicated cards in **Settings → Providers & Auth** (`Ctrl+S`).

Hobotnica negotiates ACP v2 preview when supported and falls back to ACP v1 automatically. For `claude-agent-acp`, set `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=0` in the instance's environment overrides if you need ACP v1.

## GLM (Z.AI) via local ACP

Cockpit's **Settings → Providers & Auth** (`Ctrl+S`) includes a dedicated **GLM (Z.AI)** local ACP configuration card:

1. Install `glm-acp-agent`. Hobotnica finds it on `PATH` or under `$XDG_DATA_HOME/glm-acp-agent`, or at the absolute path in `HOBOTNICA_GLM_ACP_AGENT`; you can also set **Executable path** and optional **Extra args** on the card. When it finds the agent at startup or on **Refresh All**, Hobotnica adds a `glm-acp` instance once. If you delete that instance it stays deleted, and an existing `glm-acp` instance that belongs to another provider is left alone. A disabled `glm-acp` stays disabled; only a missing, non-executable, or moved executable path is repaired.
2. Give it your Z.AI GLM Coding Plan key: paste it into **`Z_AI_API_KEY`** on the card (stored as a secret), or set `Z_AI_API_KEY` (or `ZAI_API_KEY`) in the Hobotnica server environment. For the Linux user service, add an `Environment=` line via `systemctl --user edit hobotnica.service` and restart. Run `glm-acp-agent --setup` in a terminal only to configure the agent for standalone CLI use outside Hobotnica.
3. Optionally tune the limits. An empty field removes the setting.
   - **Max output tokens** (`ACP_GLM_MAX_TOKENS`, 1024-262144): `glm-acp-agent` gives `glm-5-turbo` a 128K context window and takes the output budget out of it, so keep 32768 (or leave the field empty) if you use `glm-5-turbo`. GLM-5.3 and GLM-5.4 have a 1M context window; 65536 to 98304 leaves room for long replies.
   - **Max turns per prompt** (`ACP_GLM_MAX_TURNS`, 1-1000): 250 suits long agentic tasks.
   - **Max concurrent subagents** (`maxConcurrentDelegatedSessions`, 1-64, default 3): how many delegated GLM tasks run at once on this instance. Adjust it to match your GLM Coding Plan subscription's live concurrency (for example 3 to 6). GLM does not enforce read-only access for `research` or `review` delegates, so a wave with several GLM seats sharing one checkout warns about concurrent edits; use `isolation: "worktree"` to avoid them.
4. Click **Save & Test**. The card turns red when the saved instance still fails its check and amber when it reports a warning, instead of reporting success. The key and model check runs in the background after the save; a disabled instance is saved without a check.

If a working agent times out during the readiness check (60 seconds by default), raise `HOBOTNICA_ACP_REGISTRY_PROBE_TIMEOUT_MS` (in milliseconds) in the server's environment and restart.

Saving changes and validates only the fields you edited: the instance's enabled state, its source (a registry instance stays on the registry), and other environment variables are kept. If another driver already owns the instance ID, the card explains the conflict and saves nothing. A second `acpRegistry` instance that runs `glm` or `glm-acp-agent` (or the `glm-acp-agent` registry agent) gets the same card under **Additional Providers**; its display name alone never makes it a GLM instance.

GLM reaches Hobotnica's MCP tools over HTTP, falling back to stdio for the rest of that native session when the agent cannot start, load, resume, or fork a session with an HTTP MCP server. Model probes and title or commit text generation run with a throwaway `ACP_GLM_SESSION_DIR`, so they never appear in the agent's own session history.

A key set in the instance's environment variables wins over the server's own and is stored as a secret; `ZAI_API_KEY` is passed to the agent as `Z_AI_API_KEY`. The thread's [permission mode](#permissions-and-terminals) alone controls GLM's permissions: the Model Picker hides GLM's own **Mode** selector, and the agent asks Hobotnica before every edit and command. GLM has no **Auto** mode: an **Auto** thread runs as **Supervised**, and a delegated task inheriting **Auto** runs as **Auto-accept edits**. Hobotnica's own MCP tools are authorized by its MCP server at `/mcp` under the same permission mode, not through these approval requests.

When a GLM turn fails, the turn shows Z.AI's own error instead of a generic "Internal error". A rate-limit 429 is marked retryable, and after one the instance's next prompts wait a few seconds (3, 8, 18, then at most 30 seconds while 429s continue; 429s from prompts sent together count once, waiting prompts go out half a second apart, and a Stop ends the wait). An exhausted quota window or an unpaid or expired plan shows as a usage limit and does not pause the instance. A 5-hour limit reset time without a zone is read as China Standard Time (UTC+8). Like other providers' reset times, it can hold that thread's queued automatic starts on the limited provider until then, and with automatic resume after usage limits on, Hobotnica can continue the thread at or after that time. A reply cut off at the output token limit suggests raising `ACP_GLM_MAX_TOKENS` or lowering `thought_level`. A turn the agent ended after losing its connection fails as retryable, and the next message continues the same session.

## Configure other local ACP commands

Configure other local ACP agents under `providerInstances` in `<hobotnica-home>/userdata/settings.json` (open directly via **Settings → General → System**) with the `acpRegistry` driver and `"source": "local"`:

- **Executable**: `commandPath` is the agent's executable path or name on `PATH`; `commandArgs` is a literal arguments array (no shell expansion). Agents are third-party code, so review an agent's source and license before adding it.
- **Registry entries**: an instance that names only a registry `agentId` cannot start, because Hobotnica does not download agents. Install the agent and set its `commandPath`.
- **Stock `~/.t3`**: Hobotnica refuses to run an executable that is inside the stock `~/.t3` directory or links into it, checked again right before each launch.
- **Environment variables**: Add required API keys in the instance's environment overrides (or the server's own environment).

Credentials stay in the agent's own store; changing a shared login stops running threads for that agent while keeping thread history.

## Models and commands

- **Models & options**: Reported automatically by the agent in the Model Picker (`Ctrl+G`). New threads start from the agent's own default for each option, such as GLM's `thought_level`; a level picked in one thread does not become the default for the next.
- **Commands**: Agent-advertised slash commands appear in the composer `/` menu.

## Silent agents

A prompt that sends nothing for 15 minutes, outside running tools, fails and the agent restarts. This applies to GLM and every other local ACP agent.

## Permissions and terminals

ACP agents enforce their own sandbox and approval rules. When an agent requests approval, Hobotnica answers according to the thread's [permission mode](./permission-modes.md):

- **Supervised**: Shows approval requests in the **Needs You** tray (`Ctrl+Shift+G`).
- **Auto-accept edits**: Auto-approves edits inside the thread's folders; asks for everything else.
- **Auto** and **Full access**: Approves automatically.

File reads and searches never wait for approval.

When an agent requests approval through `tool_call`, the approval card names the target tool when available. A standing grant can cover every tool behind that proxy, so Hobotnica offers one-time approval when the agent supports it. If the agent only accepts a standing grant, review its scope before approving.
