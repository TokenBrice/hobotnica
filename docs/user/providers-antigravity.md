# Antigravity

Hobotnica runs Google's official Antigravity ACP agent (`AntigravityDriver`) on your machine, with a Hobotnica-managed CLI runtime and sign-in separate from your terminal or IDE.

## Set up Antigravity

1. Open **Settings → Providers & Auth** (`Ctrl+S`) and locate the **Antigravity** card.
2. Enable Antigravity and sign in using either:
   - **Use agy CLI sign-in**: Imports an existing local `agy` CLI login when detected on your machine.
   - **Sign in with Google**: Starts Google browser OAuth; if the callback does not finish automatically, paste the authorization code or redirect URL into the code field and click **Submit code**.
3. Wait for Hobotnica to verify sign-in and load the model catalog. Click **Refresh** anytime to re-probe.

- **Manual binary**: Install [Antigravity CLI](https://antigravity.google/docs/getting-started) and configure `binaryPath` to `agy` in `userdata/settings.json` if you prefer not to use the managed runtime (requires Antigravity **1.5.1+**, **1.5.12+** recommended).
- **Other sign-in methods**: In `userdata/settings.json`, Antigravity instances also support **Gemini Enterprise** (GCP project + location), **Gemini API key**, and **Agent Platform / Vertex AI** (API key or Application Default Credentials). Ambient `GEMINI_API_KEY` / Google env vars do not override the instance's configured method.

## Models, planning, and goals

- Google Gemini models and thinking levels come from your Antigravity account (third-party models are omitted so they run through their native providers).
- Use `/plan` for planning, `/compact` to summarize (if supported by your runtime), or `/clear` for a fresh session.
- **Native goals**: Send `/goal <objective>` when supported by your runtime. Use `/stop` (or the stop button) to interrupt, then tell Antigravity to stop pursuing it before starting new work.
- **Subagents**: Batched provider-native subagent activity appears read-only in the **Fleet Rail** (`Ctrl+D`). During a turn, an idle subagent returns to **Running** when a message or background task wakes it.
- **Max concurrent subagents**: Set `maxConcurrentDelegatedSessions` (`1`–`64`, default `32`) in the Antigravity instance config in `userdata/settings.json` to control how many delegated turns run at once on that instance. Excess seats wait durably in the outbox and show as **QUEUED** until a slot opens.
- When you move a thread to another worktree, Hobotnica opens a fresh Antigravity session with the thread history if the saved session belongs to the previous checkout.
- Antigravity creates empty `.gemini/skills` and `.agents/skills` directories in workspaces on start (untracked by Git).

### Skills and attachments

- **Project skills**: Loaded in priority order from `.gemini/skills`, `.agents/skills`, then `.agent/skills`.
- **Global skills**: Loaded from `~/.gemini/config/skills` or `~/.gemini/antigravity-cli/skills` (list `~/.agents/skills` in `~/.gemini/config/skills.json` or `.agents/skills.json` to include it).
- **Attachments**: Images and audio go directly to the model; PDFs and text files load as documents; videos and other files pass a saved file path (supported videos go natively to Gemini models).

## Multiple accounts and sign-out

Add a separate Antigravity instance under `providerInstances` in `userdata/settings.json` for each Google account (runtimes are shared on disk). Click **Sign out** on the Antigravity card in **Settings → Providers & Auth** to stop sessions and remove saved credentials while keeping thread history.

## Troubleshooting

- If Antigravity falls silent for 15 minutes outside active work, Hobotnica restarts the agent. The turn counts as complete only when the session log confirms the final reply you received and no tools remain to run. Otherwise, send a message to continue.
- If the connection drops or Antigravity returns a transient 404 after the model has replied, Hobotnica asks it to continue once on runtimes that support steering. Stop and quota errors prevent this retry.
- If saved media is invalid or exceeds Antigravity's request limit, the next message opens a fresh session with the thread history.
- Click **Refresh** on the Antigravity card (or **Refresh All** in **Settings → Providers & Auth**) to reload models and access.
- For `SUBSCRIPTION_REQUIRED` or account restriction errors, see [Google's account plans](https://antigravity.google/docs/plans).
