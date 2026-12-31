# Working with threads

Use a separate thread for each task. Choose **New worktree** when a task needs its own Git branch and working directory so parallel agents do not collide; threads sharing a checkout share its branch, so Hobotnica blocks branch switches while one is running.

## Work across projects

Choose **Two** or **Three** on the bottom command strip to arrange independent conversations side by side. Select a thread from the library for each empty position. You can also use **Open beside** on a thread row or press `Shift+Enter` on a thread result in the Command Palette. The new conversation opens to the right of the selected one. If you already have three open, choose which one to replace. Choosing an open thread brings it into view.

Each conversation keeps its own draft, attachments, model, permissions, queue and reading position. Click inside a pane or focus its composer to select it. The active frame, Threads row, model picker and composer share a pane number and one, two or three slanted marks. Check the project, title and branch above your draft. The color follows the position when panes move. Shortcuts follow the selected pane. Closing a pane leaves its thread and any running work intact.

- **Focus** (`Ctrl+Shift+F`) isolates the selected conversation and reduces the visual effects. Open **Fleet** (`Ctrl+D`) or inspect an agent to keep a single conversation beside its agents. In a very narrow desktop tile the panel opens over the conversation. `Escape` closes the panel first. Choose **Exit focus** to restore your arrangement. This is separate from **Tool grouping** in **Settings → General → Interface**.
- Drag the vertical divider between open split panes (or focus it and use the arrow keys; double-click or press `Home` to reset) to adjust widths. Use `Ctrl+PageUp` / `Ctrl+PageDown` to cycle panes without losing composer or timeline focus, and `Alt+Up` / `Alt+Down` to step prompt-to-prompt in the active timeline. When the window narrows, use the numbered tabs to bring a hidden conversation back. Widen the window to see more of the same conversations at once. The palette also offers **Next pane** and **Previous pane**.
- **Threads** (`Ctrl+B`) opens the searchable library. It can sit beside your conversations when they have room. In a narrow window it opens over the workspace.
- Click **Command** at the lower left to open the fan, then choose Threads, Constellation, Neural Grid, Triage or Focus. You can also drag from the crest toward an action and release. Move back to the center to cancel. Use the arrow keys to move between commands and `Escape` to close.
- Use `Ctrl+3` to compare subagents or open the Council picker. Use `Ctrl+2` to return to the workspace. See [Fleet and Council](./subagents.md#fleet-rail-live-child-inspector-and-council-compare).

### Catch up on a busy conversation

While you work elsewhere, an open thread can show a count of new requests, replies or other updates on hidden pane tabs, plus an inline divider where those updates begin. The check mark clears that thread’s divider. It never answers a request or stops work.

The divider tracks changes in the current window. It does not certify that you read a message. When some activity falls outside the loaded history, load earlier messages for more context.

## Start a thread

- Click **New thread** in the Navigation Rail or run **New thread** from the Command Palette (`Ctrl+E`) to open a new thread draft.
- Pick a registered project (or add/clone one via **Add project**), choose **Local checkout** or **New worktree** (with base branch), select a model (`Ctrl+G`), and set [permission mode](./permission-modes.md).
- New threads inherit your configured defaults in **Settings → General → Defaults** (unless overridden by `hobotnica.json` / `t3.json` or project settings).
- While a new worktree is being created or running `runOnWorktreeCreate` scripts, the **Worktree Setup Strip** reports progress and lets you retry if preparation fails. If a parallel setup script fails, the agent continues. The notice shows the exit result. Select **Terminal output** to toggle the last few lines, or dismiss the notice.

## Navigation Rail and thread status

The Threads library on the left (`Ctrl+B` to collapse/expand, `Alt+1` or pressing `Ctrl+F` twice to focus search) organizes your projects and threads:

- The pane number and illuminated segment identify where each open conversation sits. **Plan** shows the completed steps and total for its visible mission plan. **Agents** counts active subagents separately. Dismissing a plan also hides its readout in Threads.
- **Project switcher**: Filter the rail to a single project or view all projects. Right-click a project in the switcher for **Select** or **Remove**; see [Remove a project](./project-settings.md#remove-a-project).
- **Status badges**: Each thread row shows live state—**Approval** or **Input** (needs attention), **Setting up**, **Goal**, **Working**, **Waiting**, **Limited** (quota exhausted), **Failed**, or **Done**—along with elapsed run time, active subagent count, provider icons, and linked GitHub PR status.
- Click **Approval**, **Input**, or **Paused** to review the matching item. A paused task opens in the thread that delegated it, even when another subagent started it. Click elsewhere on the row to open the listed thread.
- Press `Ctrl+Shift+G` to jump to the oldest pending approval, question, secret request, or paused task. Press `Ctrl+4` (or `Ctrl+Shift+4`) to open **Triage** and `Ctrl+Shift+S` to return to your original view.
- **Reorder threads** by dragging a row within **Active**. To move a row without dragging, right-click it and choose **Move to top**, **Move up**, or **Move down** when available.
- **Thread context menu** opens on right-click. Use it to rename a thread, settle it, open its workspace, or copy thread details.
- **Settle and fork**:
  - **Settle / Unsettle**: Move finished work to the **Settled** section (remains searchable; sending a new message or unsettling reactivates it, and any `runOnSettle` / `stopOnSettle` project scripts run). You can also send `/settle` in the composer.
  - **Fork**: Fork an existing thread from the latest stable run via the stream header or `/fork` in the composer.

### Chief of Staff threads

A **Chief of Staff** is a long-lived thread that hands work to other threads and reports back to you. Open the thread menu to give a thread the role or remove it. Only you can do this; agents cannot.

- **Scope**: You can have one Global Chief of Staff, plus one Project Chief of Staff in each project. Giving the role to another thread takes it from the current holder of the same scope. Subagents, side chats, workflow steps, and archived threads cannot hold it.
- **Pinned**: In the ungrouped list (**All Projects** or a single-project filter), when any Chief of Staff is visible Threads shows a **Chief of Staff** section at the top and, when regular threads are also visible, a **Sessions** section below it; neither header appears when no Chief of Staff is visible. The Global Chief of Staff always comes first with its **Global** marker and stays pinned when you filter to any project, with Project Chiefs of Staff directly below it. When you group by project, only the Global Chief of Staff sits in the top **Chief of Staff** section above the project sectors (with no **Sessions** header), while each Project Chief of Staff sits at the top of its own project sector, marked **CoS**. You cannot reorder Chief of Staff threads.
- **Missions**: The threads a Chief of Staff launched or currently watches are its missions, including watched threads it did not launch. Its row, and the header of its conversation, count them as **Live**, **Blocked**, **Failed** or **Watching**. **Watching** counts only watched missions that are otherwise quiet. A quiet mission that still watches threads of its own counts as live, and one stopped by a quota limit counts as failed. Click the count in Threads to show only that role's missions, or choose **Filter to missions from…** in the thread menu. The filter works together with the project filter; clear it from the chip above the list. Hover or focus a Chief of Staff or one of its missions to highlight the threads linked to it.
- **Settling**: It never settles automatically. You can still settle it yourself. Giving the role to a settled thread unsettles it.
- **Origin chip**: A thread launched by a Chief of Staff shows **From** and that thread's name. Click the chip to open the Chief of Staff.

See [Chief of Staff and async thread watches](./orchestration-playbook.md#chief-of-staff-and-async-thread-watches) for how these threads delegate.

### Return to earlier messages

Switching threads or pressing `Ctrl+Shift+S` brings back the thread’s draft and the row you were reading at the same offset. If a command finished and joined a group while you were away, the timeline returns to the group header. If the row is outside the loaded history, the timeline checks up to four earlier pages before falling back to the saved scroll position. Scroll, use a navigation key such as `Page Up`, or switch threads to cancel the search. You can still load older history manually.

Opening tool details pauses automatic scrolling. An expanded command stays open when it finishes, even as nearby commands group together. Scroll to the bottom or choose **Jump to latest** to follow new output again. Moving between visible agents with the arrow keys keeps automatic scrolling active.

You can check a reply and steer a run in **Focus** while the agents stay beside the conversation. This reading position is independent of the shortcut for returning from **Needs You**.

### Automatic settlement

Configure automatic settlement in **Settings → General → Projects** (`Ctrl+S`):

- **Auto-settle inactive threads after (days)**: Automatically settles idle threads after the configured number of days (leave blank to disable).
- **Auto-settle thread on PR merge**: Moves a thread to **Settled** automatically once its linked GitHub pull request merges. Active work, pending approvals/questions, and watched PRs block auto-settlement.

[Chief of Staff threads](#chief-of-staff-threads) are exempt from both.

## Loading long threads

Cockpit opens a recent window of the conversation and requests compact responses automatically. Choose **Load earlier history** at the top of the thread for older messages, or expand a finished turn’s work group to fetch its details. After a reconnect, Cockpit resumes from the last event it received or loads a fresh window if the gap is too large.

## Search threads and messages

- Press `Ctrl+F` to open the active pane's inline **Find in conversation** bar (with match stepping, a **Turns** outline, and **Errors** / **Files** jumpers). Press `Ctrl+F` a second time, click **All threads**, or press `Alt+1` to search across all active and settled threads in the Navigation Rail, or use the Command Palette (`Ctrl+E`).
- Select **Continue search** to check older history or see more matches. A search can be incomplete even when the first page has no matches. Changing the query or project starts a new search.
- Open the active thread's workspace directory in your preferred local editor from the stream header.

## Parallel subagents and spatial layout

When a thread spawns delegated or native subagents, Hobotnica adapts its spatial grid automatically:

- **Fleet Rail (`Ctrl+D`)**: Shows all subagents grouped by delegation wave, with live status, activity snippets, token counts, and quick review/stop actions.
- **Live Child Inspector (`Ctrl+Backquote`)**: Opens a subagent's live stream beside your main thread (and lets you message interactive delegated children).
- **Council Compare (`Ctrl+3`)**: Compares 2+ subagent outputs side-by-side (pin agents with `Ctrl+Shift+B` and insert a compare digest into your composer).
- **Half-tile split (`Ctrl+Shift+T`)**: Designed for side-by-side tiling window managers (such as Hyprland half-screen tiles), toggling smoothly between Orchestrate and Inspect views.

See [Subagents and Fleet Rail](./subagents.md) for full details.
