# ACP providers

Hobotnica can run any coding agent from the official [ACP Registry](https://agentclientprotocol.com/get-started/registry) or any local ACP-compatible command (including **GLM / Z.AI** via `glm-acp-agent`). Built-in first-party drivers (**Codex**, **Claude**, **Antigravity**, **Grok**, and **DeepSeek**) have dedicated cards in **Settings → Providers & Auth** (`Ctrl+,`).

Hobotnica negotiates ACP v2 preview when supported and falls back to ACP v1 automatically. For `claude-agent-acp`, set `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=0` in the instance's environment overrides if you need ACP v1.

## GLM (Z.AI) via local ACP

Cockpit's **Settings → Providers & Auth** (`Ctrl+,`) includes a dedicated **GLM (Z.AI)** local ACP configuration card:

1. Install `glm-acp-agent` (auto-discovered on `PATH` or under `$XDG_DATA_HOME/glm-acp-agent`, or override with the absolute path in `HOBOTNICA_GLM_ACP_AGENT`, or set **Executable path** and optional **Extra args** such as `--max-turns 250` in Settings).
2. Paste your Z.AI key into **API key** on the card, or provide `Z_AI_API_KEY` (or `ZAI_API_KEY`) in the Hobotnica server environment (for the Linux user service, add an `Environment=` line via `systemctl --user edit hobotnica.service` and restart).
3. Pick the **Endpoint**: **GLM Coding Plan** (the default), **Z.AI Balance API**, or a custom HTTPS URL (`http://` only for a proxy on `localhost`, never with a user name or password). Choosing a preset saves its URL in `ACP_GLM_BASE_URL`, so a server-wide value cannot override it. Optionally set **Max output tokens** (`ACP_GLM_MAX_TOKENS`, 1024-262144), **Max turns per prompt** (`ACP_GLM_MAX_TURNS`, 1-1000), and **Max concurrent subagents** (1-64, default 3; 12-25 suits the Balance API). An empty field removes the setting.
4. Click **Save & Test**. The card turns red when the saved instance still fails its check and amber when it reports a warning, instead of reporting success. The key and model check runs in the background after the save; a disabled instance is saved without a check.

Saving changes and validates only the fields you edited: the instance's enabled state, its source (a registry instance stays on the registry), and other environment variables are kept. If another driver already owns the instance ID, the card explains the conflict and saves nothing. A second `acpRegistry` instance that runs `glm` or `glm-acp-agent` (or the `glm-acp-agent` registry agent) gets the same card under **Additional Providers**; its display name alone never makes it a GLM instance.

GLM reaches Hobotnica's MCP tools over HTTP, falling back to stdio for the rest of that native session when the agent cannot start, load, resume, or fork a session with an HTTP MCP server. Model probes and title or commit text generation run with a throwaway `ACP_GLM_SESSION_DIR`, so they never appear in the agent's own session history.

A key set in the instance's environment variables wins over the server's own and is stored as a secret; `ZAI_API_KEY` is passed to the agent as `Z_AI_API_KEY`. The thread's [permission mode](#permissions-and-terminals) alone controls GLM's permissions: the Model Picker hides GLM's own **Mode** selector, and the agent asks Hobotnica before every edit and command. GLM has no **Auto** mode: an **Auto** thread runs as **Supervised**, and a delegated task inheriting **Auto** runs as **Auto-accept edits**. Hobotnica's own MCP tools are authorized by its MCP server at `/mcp` under the same permission mode, not through these approval requests.

When a GLM turn fails, the turn shows Z.AI's own error instead of a generic "Internal error". A rate-limit 429 is marked retryable, and after one the instance's next prompts wait a few seconds (3, 8, 18, then at most 30 seconds while 429s continue; 429s from prompts sent together count once, waiting prompts go out half a second apart, and a Stop ends the wait). An exhausted quota window or an unpaid or expired plan shows as a usage limit and does not pause the instance. A reply cut off at the output token limit suggests raising `ACP_GLM_MAX_TOKENS` or lowering `thought_level`. A turn the agent ended after losing its connection fails as retryable, and the next message continues the same session. A GLM prompt that sends nothing for 15 minutes, outside running tools, fails and the agent restarts.

## Configure ACP Registry or custom local ACP commands

Configure additional ACP Registry agents or local ACP commands under `providerInstances` in `<hobotnica-home>/userdata/settings.json` (open directly via **Settings → General → Open settings.json in editor**):

- **ACP Registry agents**: Install under `<hobotnica-home>/tools/<agent-id>/<version>/` with SHA-256 verification when provided. Registry agents are third-party code—review an agent's source and license before adding it.
- **Local ACP commands**: Specify the executable path/name and literal arguments array (no shell expansion).
- **Environment variables**: Add required API keys in the instance's environment overrides (or the server's own environment).

Credentials stay in the agent's own store; changing a shared login stops running threads for that agent while keeping thread history.

## Models and commands

- **Models & options**: Reported automatically by the agent in the Model Picker (`Alt+M`).
- **Commands**: Agent-advertised slash commands appear in the composer `/` menu.

## Permissions and terminals

ACP agents enforce their own sandbox and approval rules. When an agent requests approval, Hobotnica answers according to the thread's [permission mode](./permission-modes.md):

- **Supervised**: Shows approval requests in the **Needs You** tray (`Alt+U`).
- **Auto-accept edits**: Auto-approves edits inside the thread's folders; asks for everything else.
- **Auto** and **Full access**: Approves automatically.

File reads and searches never wait for approval.
