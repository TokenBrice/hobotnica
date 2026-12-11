# Messages and context

Use the Cockpit composer (`Alt+2` to focus) to send prompts, attach images and files, pick models and reasoning options, invoke slash commands, and steer or queue follow-ups while an agent is working.

## Send, queue, and steer

- **`Enter`**: Sends your message immediately when the thread is idle, or **queues** it for the next turn while a run is active.
- **`Ctrl+Enter`** (`Cmd+Enter` on macOS): **Steers** the active run immediately (when supported by the provider), or sends when idle.
- **`Shift+Enter`**: Inserts a newline.

Queued messages appear in the **Queue Tray** above the composer so you can inspect, edit, promote to steer, or cancel queued items before they run.

If you stop an active run or the server restarts, queued messages pause in order until you resume or send a new message.
If the server stopped before it tried to deliver a steer, the steer joins the paused queue in its original place.
If delivery was in progress and the agent may have received it, the thread shows a notice. Check the conversation before resending.
Resuming a message whose workspace was already prepared skips setup and starts the turn in that workspace.

If a steer is restarting a turn, **Stop** cancels the restart and asks the original provider to stop, even if you selected a different model. The run stays active until the provider confirms the turn ended. If the provider stops responding, you can use **Force stop**.

## Model picker and options

Open the Model Picker from the composer toolbar or press `Alt+M`:

- Pick across ready provider instances (**Claude**, **Codex**, **Antigravity**, and configured **ACP** agents), or press `Ctrl+1`–`Ctrl+9` to pick a numbered visible model directly.
- Adjust provider-advertised options (such as reasoning effort or thinking level) and **Interaction mode** (`Default` vs `Plan`).
- Switch providers mid-thread—Hobotnica hands off conversation context seamlessly.
- When a provider reports subscription limits, quota micro-bars appear in the picker and a warning indicator appears in the composer when a window runs low (see [Usage and quotas](./usage.md)).

## Attach images and files

Paste screenshots or pick files from the composer toolbar to upload them to the server before sending:

- **Images**: Up to 10 MiB each, 80 MiB total per message. Click any image thumbnail in the timeline to open it in the lightbox viewer.
- **Other files**: Uploaded to the server's attachment store (`userdata/attachments`) rather than copied into your repository tree. Wait for uploads to finish before sending; provider and model size/type limits still apply.

## Built-in and provider slash commands

Type `/` at the start of the composer to filter built-in Cockpit commands and provider-advertised commands:

| Command       | Behavior                                                                  |
| ------------- | ------------------------------------------------------------------------- |
| `/clear`      | Start the next turn with fresh provider context (keeping thread history). |
| `/plan`       | Switch interaction mode to **Plan**.                                      |
| `/default`    | Switch interaction mode to **Default**.                                   |
| `/stop`       | Interrupt the active run on this thread.                                  |
| `/fork`       | Fork this thread from the latest stable run into a new thread.            |
| `/settle`     | Move this thread to the **Settled** list.                                 |
| `/ultrathink` | Enable one-shot high-reasoning ("Ultrathink") mode for the next message.  |

Provider-specific slash commands (such as `/compact` or Claude/Antigravity skills) also appear in the `/` menu when advertised by the active provider.

> `/clear` resets provider conversation context and preserves repository files. Use `/fork` to continue from the latest stable run in a new thread.

## Goals

With Claude, Codex, and supported Antigravity runtimes, send `/goal <criteria>` so the agent keeps working across turns until the goal is satisfied (e.g. `/goal all tests in packages/contracts pass`).

## Answering approvals, questions, and secret requests

When an agent or any of its delegated subagents requires input, the **Needs You** tray appears above the composer (press `Alt+U` from anywhere to jump to the next pending item):

- **Approvals**: Approve once, approve for the session, or deny (with optional decline feedback when supported by the provider).
- **Questions**: Select single-choice or multi-select options, type a custom answer, or dismiss non-blocking questions.
- **Secret requests**: Enter sensitive values in a masked private card without exposing them to chat history or `localStorage` (see [Secrets](./secrets.md)).
