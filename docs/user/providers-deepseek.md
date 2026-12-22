# DeepSeek

Hobotnica runs DeepSeek through the local DeepSeek CLI (`dsh`) over ACP. The DeepSeek provider is off by default.

## Set up DeepSeek

1. On the machine running the Hobotnica server, install the CLI with `npm i -g @deepseek-ai/dsh`.
2. Open **Settings → Providers & Auth** (`Ctrl+S`) and enable **DeepSeek**.
3. Enter your key in the **`DEEPSEEK_API_KEY`** field and click **Save**. Hobotnica stores it as a secret in that instance's environment and refreshes the provider.

Hobotnica looks for the CLI in this order: the instance's **Binary path**, the `HOBOTNICA_DSH_BINARY` variable in the server's environment, then `dsh` on `PATH`. Set **Binary path** when Hobotnica runs as a `systemd --user` service with a different `PATH` than your shell. [Background service](./background-service.md)

## Accounts and homes

- Each DeepSeek instance gets a private DSH home under Hobotnica's state directory. Set **DeepSeek home (optional)** to use your own directory instead. It must be a private directory that you control.
- Hobotnica ignores `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`, and `DSH_*` variables inherited from the server environment, so one instance's key never leaks into another. Set them in an instance's **Environment** settings instead. `DSH_HOME`, `DSH_PERMISSION_MODE`, and `DSH_TELEMETRY_*` are reserved, and DSH telemetry is always disabled.
- Add more DeepSeek instances for separate accounts or keys. Each one keeps its own home, sessions, and credentials.

## Balance and daily spend

Open **Neural Grid** with `Ctrl+5` and select **DeepSeek**. If you use Caelestia’s local AI dashboard, the saved default DeepSeek instance can show the dashboard’s USD balance and estimated spend today. A different instance, a custom DeepSeek home or additional environment overrides can indicate another account, so Hobotnica leaves the balance unavailable in those cases.

Check [local dashboard readings](./usage.md#local-dashboard-readings) for freshness and top-ups. The cache supplies a display estimate only. Your provider remains the source for billing.

## Shared processes

DeepSeek sessions share a small pool of `dsh` processes instead of starting one process per thread. Supervised, Full access, and read-only delegated sessions use separate processes, and each session keeps its own workspace and credentials.

- **Sessions/proc** sets how many sessions one process hosts (default 32, up to 128).
- Each mode can start up to eight processes, so one instance runs up to eight times **Sessions/proc** delegated tasks at once, capped at 128.

## Usage patch plugin

Turn on **Usage patch plugin (opt-in exact token accounting)** to have Hobotnica install a small DSH plugin that reports exact token counts for every turn to Hobotnica. [Usage and quotas](./usage.md)

The plugin reports counters and identifiers only, never prompt or response text. Leave it off if you prefer an unmodified DSH runtime.

## Models and options

- Hobotnica lists the models DSH advertises (omitting `deepseek-v4-pro`), and you can switch models mid-thread.
- If two DSH providers advertise the same model name, Hobotnica prefers the official DeepSeek provider. Configure custom models in DSH first, then pick their provider-qualified entry.
- Hobotnica shows the reasoning effort levels DSH advertises for the selected model.

## Capabilities and limits

- DeepSeek supports **Supervised** and **Full access**. Other modes run as **Supervised**. [Permission modes](./permission-modes.md)
- Research and review delegates run read-only. On Linux, DSH's `bwrap` profile blocks file writes, and Hobotnica refuses write-capable MCP tools for those runs. Read-only delegates can still run shell commands and reach the network. [Subagents and Fleet Rail](./subagents.md)
- A DeepSeek session uses a single working directory. Threads with extra workspace folders, such as several repositories in a task folder created by an older Hobotnica version, cannot start on DeepSeek.
- Background text generation, such as thread titles and commit messages, automatically falls back to another enabled provider. [Text generation models](./text-generation.md)
- Hobotnica disables DSH's session log upload plugin. Local session history stays available so threads can resume.

## Troubleshooting

- A failed turn shows DeepSeek's own reason. An empty balance or a rate limit shows as a usage limit; a rejected key, an unavailable model, and a server error each say so.
- A prompt that sends nothing for 15 minutes, outside running tools, fails and the agent restarts.
- **"DeepSeek CLI (dsh) was not found"**: install the CLI, or set **Binary path** or `HOBOTNICA_DSH_BINARY` to the executable, then click **Refresh**.
- **"Set DEEPSEEK_API_KEY in this DeepSeek instance's environment"**: enter the key in DeepSeek settings. A key set only in your shell or the server environment is ignored.
- If DeepSeek settings report that the instance ID belongs to another driver, rename or remove that instance first.
