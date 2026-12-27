# Codex settings

Open **Settings → Providers & Auth → Connections** and find **Codex**. The **Background compaction** switch applies to all Codex accounts and is off by default. Turn it on to let Codex shorten context while a turn runs. Open threads pick up a change at the start of their next turn.

On Codex 0.163.0 and later, Hobotnica asks Codex to start at 85% of the context window. Older versions and configurations with a custom `model_auto_compact_token_limit` use the native threshold. Turning the switch off leaves your own Codex configuration in control.

For login and model options, see [Codex](./providers-codex.md). For the other Settings tabs, see [Cockpit Settings tabs](./project-settings.md#cockpit-settings-tabs).
