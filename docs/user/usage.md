# Usage and quotas

Hobotnica tracks per-provider subscription quota windows (when reported by the provider, such as Claude Code and Codex) and handles mid-turn usage-limit pauses cleanly.

## Quota micro-bars

When a provider reports active allowance windows (such as 5-hour session, 7-day weekly, or 30-day monthly limits):

- **Model Picker (`Alt+M`)**: Displays compact quota micro-bars (`5h`, `7d`, `30d`) with remaining percentage and a pace indicator tick.
- **Composer warning**: When any quota window drops into the warning threshold, a low-quota indicator highlights the tightest window right in the composer.

The picker shows the tightest session and weekly allowances for the highlighted model. The composer checks the selected model. For example, if Claude reports that Fable is out of weekly quota, Sonnet remains available while the shared limits have room. Automatic failover skips other versions and aliases that share the rejected allowance. A model limit that matches no catalog entry appears only in quota reports.

Pure API-key accounts generally do not report subscription quota windows.

## Usage-limit pauses and recovery

When a provider hits a rate or subscription limit mid-turn:

- The thread displays a **Limited** status badge in the Navigation Rail along with the exhausted window and reset time when reported by the provider.
- Once the limit resets, Hobotnica's usage-limit recovery worker can resume eligible waiting work automatically, or you can send a follow-up message once your allowance replenishes.
- When a delegated child fails on a usage limit with a known reset, `orchestrator_capabilities` lists that model under `modelBlocks` until the reset, and new delegations to it carry a warning. Hobotnica does not hold or reroute them.
- Token counts for active threads and subagents also appear in the **Fleet Rail** (`Alt+3`).

When Codex reports plan windows, Hobotnica uses those windows for delegation, failover, and retries. A separate monthly credit cap applies only when there are no plan windows. If several applicable windows are exhausted, the retry time is the latest of their resets. A missing reset leaves the snapshot’s retry time unknown.

## Quotas and failover settings

**Settings → Providers & Auth → Quotas & Failover** controls what happens when a thread hits a limit:

- **Automatic failover**: **Manual only** (the default), **Same provider driver**, or **Across eligible providers**. When enabled, a limited run continues on the next eligible instance from the **Failover chain** (`quotaFailoverChain` in `settings.json`). Hobotnica only picks a candidate that supports the run's permission mode, interaction mode, and workspace, and never retries the same exhausted quota under another instance name.
- **Resume limited threads after reset**: continues automatically when the provider reports a reset time (`autoResumeLimitedThreads`).
