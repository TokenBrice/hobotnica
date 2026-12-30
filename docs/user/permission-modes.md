# Permission modes

Permission modes control when an agent must ask for your approval before running commands or editing files. Set the mode per thread from the composer's **Permissions** pill, or set the default for new threads in **Settings → General → Defaults** (`Ctrl+S`).

| Mode                  | Behavior                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| **Supervised**        | Requests approval for commands and file changes (`approval-required`).                             |
| **Auto-accept edits** | Approves file edits automatically; commands and other actions may still ask (`auto-accept-edits`). |
| **Auto**              | Uses the provider's automatic review to approve routine actions and ask about risky ones (`auto`). |
| **Full access**       | Runs commands and edits without approval prompts (`full-access`).                                  |

Permission modes never stop an agent from asking clarifying questions. Subagent approval requests bubble up into the parent thread's **Needs You** tray with the subagent's badge so you can approve without leaving your main conversation (`Ctrl+Shift+G`).

## Git push hooks below Full access

Below **Full access**, Hobotnica's built-in pull request tool needs your approval each time a push would run local Git hooks (`pre-push`, `reference-transaction`, or `hook.<name>.command`). The prompt names the branch and the hook files or commands.

- Declining cancels the push. There is no "always allow" option.
- In Plan mode, Hobotnica's pull request, CI rerun, and issue tools refuse every change, so no prompt appears. Agents can still read and link pull requests and issues.
- For MCP calls from a thread, the provider adapter must show Hobotnica's prompt and record your approval. If the adapter cannot show it, Hobotnica skips the prompt and leaves hooks off. An unsolicited acceptance from the client does not count as your approval.
- If the MCP client lacks prompt support, Hobotnica pushes without running hooks and informs the agent.
- Direct shell commands (`git push`, `gh pr create`) follow the provider's normal command approval rules instead.

## Provider differences

Providers enforce permissions differently, and some read-only actions proceed even in **Supervised**:

- **Auto mode**: Supported by Codex, Claude, Grok, and Antigravity (account-dependent; falls back to Supervised if unavailable). Providers without an equivalent fall back to asking, except ACP agents (below).
- **Claude**: In **Auto**, asks about actions its review leaves open (unavailable if disabled in Claude settings or by the model). In **Full access**, Claude's own settings can still require approval or block dangerous removals. When denying an approval, you can supply decline feedback directly to that agent or subagent.
- **Codex**: In **Full access**, skips dangerous-command prompts, though managed network restrictions can still prompt unless commands were allowed for the session.
- **Antigravity**: May still send native approval prompts in **Full access**.
- **Grok**: Supports **Supervised**, **Auto**, and **Full access**. **Auto-accept edits** runs as **Supervised**.
- **DeepSeek**: Supports **Supervised** and **Full access**. Other modes run as **Supervised**.
- **ACP providers**: Hobotnica answers their approval requests according to the selected mode, and **Auto** approves them all like **Full access**; see [ACP permissions](./providers-acp.md#permissions-and-terminals).

See the [provider guides](./install.md#providers) for provider-specific setup and limits.
