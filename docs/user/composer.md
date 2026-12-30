# Messages and context

Use the Cockpit composer (`Ctrl+Space` to focus) to send prompts, attach images and files, pick models and reasoning options, invoke slash commands, and steer or queue follow-ups while an agent is working.

The attachment control and the permission switch sit at the left of each composer's lower bar. Check the project, thread and access level before sending. **Full Access** has an amber striped indicator. Each pane keeps its own permission choice.

## Quote an answer into another chat

With [multiple conversations open](./thread-sidebar.md#work-across-projects), choose **Quote into…** beside a completed assistant answer. You can select a passage first, choose the reply, or pick a fenced code block. Check the pane number, project, branch and thread title, then review the text and choose **Add to draft**. This appends a blockquote with its source. Your existing draft and attachments stay in place. You decide when to send.

The preview limits the length and filters some sensitive text. Check the excerpt yourself before sharing it across projects. You can undo the insertion from the source answer until the destination text changes.

## Send, queue, and steer

- **`Enter`** sends when idle and **queues** a follow-up while a run is active.
- **`Ctrl+Enter`** (`Cmd+Enter` on macOS) sends when idle. During a run it uses the action shown in the composer. **Steer** adds input to the current turn. **Interrupt & restart** (shown as **Restart** in a narrow pane) stops the turn and starts another attempt with your message, which can interrupt work in progress. If only **Queue** is available, both shortcuts queue.
- **`Shift+Enter`** inserts a newline.

The action depends on the active provider and your draft. Changing providers or attaching a file can require a restart. While the turn is starting or stopping, or if the provider cannot take the draft during a turn, the composer offers **Queue**. A fresh context (`/clear`), a separate structured result, and provider slash commands also need their own turn.

In the **Queue Tray** above the composer you can inspect, edit, reorder, or cancel queued messages. When a message can join the active run, the tray shows **Steer** or **Interrupt & restart**.

**Stop** and `/stop` show **Stopping** while the request is pending. A request alone does not confirm that the provider stopped. If the request fails, Cockpit shows the error. **Force stop** can leave a shared provider process running to protect other threads.

With Codex CLI 0.156.1 or later, a steer stays pending until Codex records the message. If you press **Stop** before Codex confirms delivery, the thread shows **Steer delivery not confirmed**. Check the conversation before resending.

If a steer is restarting a turn, **Stop** cancels the restart and asks the original provider to stop, even if you selected a different model. If the replacement has already started, **Stop** targets that turn. When the original turn ends first, Hobotnica also asks the provider to stop any remaining background work before marking the run stopped. If the provider stops responding, you can use **Force stop**.

With an empty composer, choose **Resume** to continue a stopped run without sending another message. This appears when the original provider instance supports native resume and no request is waiting for an answer. After a usage limit resets, you can also choose **Resume** beside the provider switch options. Typing or attaching a file brings back the usual send action.

If you stop an active run or the server restarts, queued messages pause in order until you resume or send a new message.
If the server stopped before it tried to deliver a steer, the steer joins the paused queue in its original place.
If delivery was in progress and the agent may have received it, the thread shows a notice. Check the conversation before resending.
Resuming a message whose workspace was already prepared skips setup and starts the turn in that workspace.

## Model picker and options

Open the Model Picker with `Ctrl+G` or click the model name between permissions and send.

- Pick across ready provider instances (**Claude**, **Codex**, **Antigravity**, **Grok**, **DeepSeek**, and configured **ACP** agents), or press `Ctrl+1`–`Ctrl+9` to pick a numbered visible model directly.
- Adjust reasoning effort and other options for the highlighted model. When there is room below a short list, the dial shows the selected effort within that model’s available levels. In Serbian, search for a built-in model by its Cyrillic display name or its original name.
- Choose **Default** or **Plan** in the picker, or type `/default` or `/plan`. A Plan indicator appears beside the model when Plan mode is active.
- Switch providers mid-thread while retaining the conversation context.
- Check provider-reported limits in the picker or open **Neural Grid** with `Ctrl+5` for [usage and quotas](./usage.md). The context meter shows how much of the conversation fits in the current context window.

## Attach images and files

Paste files, drop them onto the composer, or use **Attach files**. Pasting at least 16,000 characters or 250 lines of plain text creates a `pasted-text-<timestamp>.txt` attachment and leaves your draft in place. You can remove it before sending.

Uploads finish before the message can be sent.

- **Images**: Up to 10 MiB each, 80 MiB total per message. Click any image thumbnail in the timeline to open it in the lightbox viewer.
- **Other files** are stored in `userdata/attachments` and can be up to 50 MiB each. Provider and model limits still apply.

Hobotnica extracts text from Word (`.docx`), Excel (`.xlsx`) and PowerPoint (`.pptx`) files when possible. For RTF, OpenDocument (`.odt`, `.ods`, `.odp`), EPUB and Jupyter notebooks (`.ipynb`), the agent gets the original file path and needs its own tools to read the file.

## Read and copy Markdown

Hover over a completed Markdown code block or focus its controls. **Preview** renders the Markdown, and **Source** returns to the original text. On a table, **Copy text** aligns the columns with spaces. **Copy HTML** copies a formatted table with a plain-text alternative. Browsers without rich clipboard support copy the HTML source.

Use **Quote in reply** on a settled assistant reply, a proposed plan, or a diff hunk to insert the selected text (or excerpt) into the current thread's draft as a Markdown blockquote with an **Undo** option and without sending automatically.

## Built-in and provider slash commands

Type `/` at the start of the composer to filter built-in Cockpit commands and provider-advertised commands. Press `Tab` to complete the highlighted command text in the composer without running it; press `Enter` or click a command to apply a built-in command immediately:

| Command       | Behavior                                                                  |
| ------------- | ------------------------------------------------------------------------- |
| `/clear`      | Start the next turn with fresh provider context (keeping thread history). |
| `/plan`       | Switch interaction mode to **Plan**.                                      |
| `/default`    | Switch interaction mode to **Default**.                                   |
| `/stop`       | Interrupt the active run on this thread.                                  |
| `/fork`       | Fork this thread from the latest stable run into a new thread.            |
| `/settle`     | Move this thread to the **Settled** list.                                 |
| `/ultrathink` | Enable one-shot high-reasoning ("Ultrathink") mode for the next message.  |

Text after `/clear`, `/plan`, `/default`, or `/ultrathink` stays in the composer to send under the new setting. `/stop`, `/fork`, and `/settle` do not take a message.

Provider-specific slash commands (such as `/compact` or Claude/Antigravity skills) also appear in the `/` menu when advertised by the active provider, including commands defined in the current project.

> `/clear` resets provider conversation context and preserves repository files. Use `/fork` to continue from the latest stable run in a new thread.

## Mission plan

Click anywhere on the mission plan bar or press `Ctrl+T` to expand or collapse it. The numbered steps show progress and reported durations. When a long plan is open, the current objective stays visible as you scroll. Use the separate dismiss control to clear a completed plan.

## Goals

With Claude, Codex, and supported Antigravity runtimes, send `/goal <criteria>` so the agent keeps working across turns until the goal is satisfied (e.g. `/goal all tests in packages/contracts pass`).

## Answering approvals, questions, and secret requests

When an agent or any of its delegated subagents requires input, the **Needs You** tray appears above the composer (press `Ctrl+Shift+G` from anywhere to jump to the next pending item):

- **Approvals**: Approve once, approve for the session, or deny (with optional decline feedback when supported by the provider).
- **Questions**: Select single-choice or multi-select options, type a custom answer, or dismiss non-blocking questions. If attachments are enabled, you can paste files or screenshots into the question card.
- **Secret requests**: Enter sensitive values in a masked private card without exposing them to chat history or `localStorage` (see [Secrets](./secrets.md)).

In **Triage** (`Ctrl+4`), check the project, thread and request above the controls. If a request is removed or replaced while you are deciding, the next one waits for you to select it. Click its card, navigate with the arrow keys or choose **Select next request**. Press `Ctrl+Shift+S` to return to the conversation or Council review you left.
