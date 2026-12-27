# Codex

Run OpenAI Codex in Hobotnica (`CodexDriver`) using your local Codex CLI login or ChatGPT sign-in.

## Set up Codex

Install [Codex CLI](https://developers.openai.com/codex/cli) on your machine and sign in:

```bash
codex login
```

Hobotnica watches `auth.json` for sign-in changes, even when login creates or replaces the Codex home. Use **Settings → Providers & Auth** (`Ctrl+S`) to refresh the CLI version, sign-in status and model list manually.

For local ChatGPT logins, **Providers & Auth → Limits & routing → Refresh Codex limits** updates quota reports without checking installations or rediscovering models. Healthy Codex instances no longer start an app-server on every health interval.

If provider readiness checks time out on a slower machine, set `HOBOTNICA_CODEX_PROBE_TIMEOUT_MS=60000` in the server environment (or systemd unit drop-in) and restart.

## Use multiple accounts

Configure multiple Codex CLI logins under `providerInstances` in `<hobotnica-home>/userdata/settings.json` (open via **Settings → General → System**) using a **shadow home** so work and personal accounts can continue the same threads:

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | `CODEX_HOME` path | Shadow home path    |
| -------------- | ----------------- | ------------------- |
| Codex Work     | `~/.codex`        | _(leave empty)_     |
| Codex Personal | `~/.codex`        | `~/.codex_personal` |

- Both instances must share the same `CODEX_HOME` path. Keep the shadow directory fresh—don't copy your full Codex home into it.
- The shadow account needs file-based credential storage (`auth.json`); see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).
- Use a separate `CODEX_HOME` path (no shadow home) if you want completely isolated sessions.

To switch accounts mid-thread, pick another compatible Codex instance sharing the same `CODEX_HOME` path from the Model Picker (`Ctrl+G`).

## Features and options

- **Reasoning effort** follows your choice in the Model Picker (`Ctrl+G`) on new, resumed and forked threads. Without a selection, Hobotnica uses the model’s catalog default when available.
- **Background compaction** is off by default and applies to all Codex accounts. Enable it under **Settings → Providers & Auth → Connections → Codex** to let Codex shorten context while a turn runs; open threads pick up a change at the start of their next turn. On Codex 0.163.0 and later without a custom `model_auto_compact_token_limit`, Hobotnica starts compacting at 85% of the context window. Turning the switch off leaves your own Codex configuration in control.
- **Image generation**: Supported when your Codex version, model, and account allow it. If disabled in Codex config, add `-c features.image_generation=true` to the instance's launch arguments (or `HOBOTNICA_CODEX_LAUNCH_ARGS`) for new sessions.
- **GPT-6.3 Astra context windows** give orchestrators 750,000 usable tokens and Hobotnica subagents 500,000, including tasks from linked environments. Hobotnica accounts for Codex's 5% reserve when it starts, resumes, or forks a thread. Switching into or out of Astra 6.3 reloads the thread to apply the new window. Other models keep their Codex defaults.
- **Delegated tasks** launched by `delegate_task` or `delegate_wave` use the instance's `delegatedContextWindow` override when set. Set it to `100000`–`1000000` in the Codex instance config in `userdata/settings.json`. This value goes directly to `model_context_window` before Codex's reserve and applies to all models.
- **Native Codex subagents** started with `spawn_agent` inherit the parent's window. Set `subagent_default_context_limits = true` under `[features]` in `config.toml` to use the model's default instead.
- **Max concurrent subagents**: Set `maxConcurrentDelegatedSessions` (`1`–`64`, default `32`) in the Codex instance config in `userdata/settings.json` to control how many delegated turns run at once on that instance. Excess seats wait durably in the outbox and show as **QUEUED** until a slot opens.
- **Async questions**: Codex can ask a non-blocking question while continuing to work; answer in the **Needs You** tray (`Ctrl+Shift+G`) or dismiss it without sending.
- **App access approvals**: Respond to external app access requests directly in the **Needs You** tray.
- **Daybreak**: Models with cyber access programs expose a **Cyber Access** option (`Standard` or `Daybreak`, initialized from `daybreak = true` in `config.toml`).
- **Usage limits**: Quota micro-bars appear in the Model Picker (`Ctrl+G`), and mid-turn limit hits mark the thread **Limited** with the exhausted window and reset time (see [Usage and quotas](./usage.md)).
- **Feedback to OpenAI**: Send `/feedback <description>` in an existing Codex thread to upload conversation and Codex logs to OpenAI.
