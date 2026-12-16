# Usage and quotas

Hobotnica tracks per-provider subscription quota windows (when reported by the provider, such as Claude Code and Codex) and handles mid-turn usage-limit pauses cleanly.

## Quota micro-bars

When a provider reports active allowance windows (such as 5-hour session, 7-day weekly, or 30-day monthly limits):

- **Model Picker (`Ctrl+G`)**: Displays compact quota micro-bars (`5h`, `7d`, `30d`) with remaining percentage and a pace indicator tick.
- **Neural Grid** (`Ctrl+5`) shows remaining quotas beside provider loads. Select a provider for individual windows, reset times and the age of the report.

The picker shows the tightest session and weekly allowances for the highlighted model. For example, if Claude reports that Fable is out of weekly quota, Sonnet remains available while the shared limits have room. Automatic failover skips other versions and aliases that share the rejected allowance. A model limit that matches no catalog entry appears only in quota reports.

Pure API-key accounts generally do not report subscription quota windows.

**Providers ready** describes provider health. A ready provider can still have an exhausted allowance. Provider cards show each window separately with a passive elapsed-time pace tick and flag **Low quota** at 20% or less remaining. An unknown balance or a failed refresh is different from a confirmed zero. Check the timestamp before acting on a cached value. Grid marks readings six hours old or older as stale.

In the **Roster workbench**, follow a runtime or connection warning to **Diagnostics** to check the account, or [compare alternatives for the planned seat](./constellation-and-grid.md#check-provider-load-and-plan-a-roster). Estimates cannot guarantee capacity. Changing the preview leaves all running agents on their current providers.

## Local dashboard readings

If a provider has no applicable quota report, Neural Grid can use your Caelestia dashboard's existing local cache at `~/.cache/ai-usage-widget/usage-state.json`. The Grid inspector identifies these readings as **Caelestia**. All percentages in the Grid are **remaining**, so 0% used on the dashboard means 100% left.

- Antigravity has separate five-hour and weekly allowances for Gemini and for Claude/GPT. The inspector shows both families. The overview shows the Google allowance for Gemini and Gemma. Roster checks use the requested model family.
- Grok reports its weekly allowance. GLM uses the Z.AI five-hour and weekly allowances.
- DeepSeek shows a USD balance and estimated spend since the dashboard’s first reading today. At local midnight, the daily figure clears until the dashboard reports a new baseline. If the dashboard flags a top-up, the display indicates it instead of estimating spend from the balance change.

Readings are limited to the matching default local instances. A missing or invalid cache leaves the quota unknown. Each reading expires at its reset or, without a reset time, after the window duration. All readings expire within seven days. Hobotnica reads this file locally, makes no additional provider requests and never uses dashboard readings to choose an automatic failover.

## Usage-limit pauses and recovery

When a provider hits a rate or subscription limit mid-turn:

- The thread displays a **Limited** status badge in the Navigation Rail along with the exhausted window and reset time when reported by the provider.
- Once the limit resets, Hobotnica's usage-limit recovery worker can resume eligible waiting work automatically, or you can send a follow-up message once your allowance replenishes.
- When a delegated child fails on a usage limit with a known reset, `orchestrator_capabilities` lists that model under `modelBlocks` until the reset, and new delegations to it carry a warning. Hobotnica does not hold or reroute them.
- Token counts for active threads and subagents also appear in the **Fleet Rail** (`Ctrl+D`).

When Codex reports plan windows, Hobotnica uses those windows for delegation, failover, and retries. A separate monthly credit cap applies only when there are no plan windows. If several applicable windows are exhausted, the retry time is the latest of their resets. A missing reset leaves the snapshot’s retry time unknown.

## Quotas and failover settings

**Settings → Providers & Auth → Limits & routing** controls what happens when a thread hits a limit:

- **Automatic failover**: **Manual only** (the default), **Same provider driver**, or **Across eligible providers**. When enabled, a limited run continues on the next eligible instance from the **Failover chain** (`quotaFailoverChain` in `settings.json`). Hobotnica only picks a candidate that supports the run's permission mode, interaction mode, and workspace, and never retries the same exhausted quota under another instance name.
- **Resume limited threads after reset**: continues automatically when the provider reports a reset time (`autoResumeLimitedThreads`).
