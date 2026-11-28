# ACP providers

Hobotnica can run any coding agent from the official [ACP Registry](https://agentclientprotocol.com/get-started/registry) or any local ACP-compatible command (including **GLM / Z.AI** via `glm-acp-agent`). Built-in first-party drivers (**Claude**, **Codex**, and **Antigravity**) have dedicated cards in **Settings → Providers & Auth** (`Ctrl+,`).

Hobotnica negotiates ACP v2 preview when supported and falls back to ACP v1 automatically. For `claude-agent-acp`, set `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=0` in the instance's environment overrides if you need ACP v1.

## GLM (Z.AI) via local ACP

Cockpit's **Settings → Providers & Auth** (`Ctrl+,`) includes a dedicated **GLM (Z.AI)** local ACP configuration card:

1. Install `glm-acp-agent` (auto-discovered on `PATH` or under `$XDG_DATA_HOME/glm-acp-agent`, or override with the absolute path in `HOBOTNICA_GLM_ACP_AGENT`, or set **Command path** and optional **Arguments** in Settings).
2. Provide `Z_AI_API_KEY` (or `ZAI_API_KEY`) in the Hobotnica server environment (for the Linux user service, add an `Environment=` line via `systemctl --user edit hobotnica.service` and restart).
3. Save and click **Refresh** to verify binary status and load models.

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

## Checkpoints

Checkpoint rollback is currently a server-side capability (not yet exposed as a rewind button in the Cockpit UI). When invoked on the server, it restores workspace files as usual; because generic ACP agents cannot rewind their own conversation state, the next turn starts a fresh session with the kept conversation history.
