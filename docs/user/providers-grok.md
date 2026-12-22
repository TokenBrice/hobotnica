# Grok Build

Hobotnica runs Grok Build through the local CLI using `grok agent stdio`. The Grok provider is off by default.

## Set up Grok Build

1. On the machine running the Hobotnica server, install the Grok Build CLI with
   `npm install -g @xai-official/grok`. [Official installation options](https://docs.x.ai/build/overview)
2. Run `grok login` on that machine. For a headless or remote host, use `grok login --device-auth`.
   If you use an API key, set `XAI_API_KEY` in the Grok provider's **Environment** settings.
   [Authentication options](https://docs.x.ai/build/enterprise#authentication)
3. Open **Settings → Providers & Auth** (`Ctrl+S`), enable **Grok**, and click **Refresh**.

Hobotnica can find `grok` on `PATH`, at `$GROK_HOME/bin/grok`, or at `~/.grok/bin/grok`. The home-directory paths are useful when Hobotnica runs as a `systemd --user` service with a different `PATH` than your shell. Set **Binary path** to use a specific executable.

Additional Grok instances and instances configured with `XAI_API_KEY` get their own `GROK_HOME` under Hobotnica's state directory. Set `GROK_HOME` in an instance's **Environment** settings to choose its directory. The default instance uses your workstation's Grok home when configured for `grok login`.

## Search X in threads and delegated tasks

Grok Build ACP sessions expose native X (Twitter) search tools when your account has access. Select Grok for a thread and ask it to look up posts, or ask an agent to delegate the research to Grok with `delegate_task`. You can also select Grok for a seat in a team roster in **Settings → Teams & Rosters**. [Subagents and Fleet Rail](./subagents.md)

## Capabilities and limits

- Hobotnica discovers models and the reasoning effort levels (`reasoningEffort`) advertised by Grok Build.
- **Max concurrent subagents**: Set `maxConcurrentDelegatedSessions` (`1`–`64`, default `32`) in the Grok instance config in `userdata/settings.json` to control how many delegated turns run at once on that instance. Excess seats wait durably in the outbox and show as **QUEUED** until a slot opens.
- Grok supports **Supervised**, **Auto**, and **Full access**. **Auto-accept edits** (`auto-accept-edits`) runs as **Supervised**. [Permission modes](./permission-modes.md)
- The **Plan** toggle is unavailable for Grok threads.
- Background text generation, such as thread titles and commit messages, automatically falls back to another enabled provider. [Text generation models](./text-generation.md)
- Hobotnica does not fetch Grok subscription quotas remotely or discover Grok skills for the composer's `$` menu.
- Update the CLI manually with `grok update`. [Grok CLI reference](https://docs.x.ai/build/cli/reference)

## Troubleshooting

A prompt that sends nothing for 15 minutes, outside running tools, fails and the agent restarts.

If a startup check times out, set `HOBOTNICA_GROK_PROBE_TIMEOUT_MS=60000` in the Hobotnica server's environment, restart the server, and refresh Grok in Settings.
