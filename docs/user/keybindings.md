# Keybindings

Open **Settings → Keybindings** with `Ctrl+S` for the in-app reference. The five views use the first five keys of the number row, including on AZERTY. Letter shortcuts follow the active Latin layout and use physical keys on Cyrillic layouts.

## Cockpit workspace shortcuts

| Shortcut         | Action                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `Ctrl+1`         | Open Constellation                                                                                |
| `Ctrl+2`         | Return to the conversation workspace                                                              |
| `Ctrl+3`         | Open Council to compare seats or choose a wave                                                    |
| `Ctrl+4`         | Open Triage                                                                                       |
| `Ctrl+5`         | Open Neural Grid                                                                                  |
| `Ctrl+B`         | Show or hide Threads                                                                              |
| `Ctrl+E`         | Open or close the Command Palette                                                                 |
| `Ctrl+S`         | Open or close Settings. With unsaved edits, use `Esc` to review the discard prompt                |
| `Ctrl+F`         | Find in the active conversation; press `Ctrl+F` again (or `Alt+1`) for Threads library search     |
| `Ctrl+Space`     | Focus the selected conversation’s composer                                                        |
| `Ctrl+D`         | Toggle Fleet for the selected conversation                                                        |
| `Ctrl+Backquote` | Focus or toggle the Live Child Inspector using the key to the left of 1                           |
| `Ctrl+G`         | Open the Model Picker                                                                             |
| `Ctrl+1-9`       | Choose a numbered visible model while the picker is open                                          |
| `Ctrl+T`         | Expand or collapse the mission plan                                                               |
| `Ctrl+Shift+F`   | Enter or exit Focus for the selected conversation                                                 |
| `Ctrl+Shift+T`   | Switch between Orchestrate and Inspect in a half-width tile                                       |
| `Ctrl+Shift+B`   | Pin or unpin the inspected seat for Council Compare                                               |
| `Ctrl+Shift+G`   | Jump to the oldest Needs You item                                                                 |
| `Ctrl+Shift+4`   | Open Triage (attention queue)                                                                     |
| `Ctrl+Shift+S`   | Return to the work you left for a Needs You item                                                  |
| `Ctrl+Shift+A`   | Approve the highlighted request in the palette’s `!ap` results when an inline action is available |
| `Ctrl+Shift+D`   | Deny the highlighted inline request in the palette’s `!ap` results                                |
| `Ctrl+PageUp`    | Switch to the previous open split pane (keeps composer or timeline focus)                         |
| `Ctrl+PageDown`  | Switch to the next open split pane (keeps composer or timeline focus)                             |
| `Alt+Up/Down`    | Step between prompts in the active conversation timeline                                          |
| `Enter`          | Send a message or queue it while a run is active                                                  |
| `Ctrl+Enter`     | Send or steer the draft as shown. With an empty draft, send the first queued message if available |
| `Shift+Enter`    | Insert a newline in the composer or open a palette thread beside the current one                  |
| `Esc`            | Dismiss the topmost dialog, popover, fan or drawer, return to chat, or exit Focus                 |

In the composer, `Ctrl+Enter` (`Cmd+Enter` on macOS) sends a draft when idle. During a run it uses **Steer**, **Interrupt & restart**, or **Queue** as shown. With no text or attachments, it uses the first queued message’s **Start**, **Steer**, or **Interrupt & restart** action. A blocked message stays first. The shortcut never skips ahead.

The Model Picker has priority over view shortcuts. Close it with `Escape` to use the number row for navigation again. In a browser, some shortcuts may be reserved for tabs or other browser commands.

**Legacy aliases:** Previous shortcuts still work alongside the primary bindings above. Use `Alt+Shift+1` through `Alt+Shift+5` or `Alt+Q`, `Alt+W`, `Alt+C`, `Alt+A`, and `Alt+E` for the five views (a second `Alt+C` returns from Council); `Ctrl+K` / `Meta+K` for the Command Palette; `Ctrl+,` / `Meta+,` for Settings; `Meta+B` for Threads; `Alt+M` for the Model Picker; `Alt+1`–`Alt+4` for Search, Composer, Fleet, and Inspector; `Alt+T`, `Alt+]`, `Alt+P`, `Alt+U`, `Alt+I`, and `Alt+R` for Plan, Half-tile Split, Pin, Oldest Needs You, Triage, and Return; and `Alt+Y` / `Alt+D` for inline palette approval and denial.

## Keyboard focus behavior

- Opening Settings (`Ctrl+S`), Add Project, or the Command Palette (`Ctrl+E`) traps `Tab` focus inside the modal and restores focus to your previous element on close.
- Inside Settings, use `ArrowUp` / `ArrowDown` (or `Home` / `End`) on the section tablist to switch tabs (`Providers & Auth`, `General`, `Teams & Rosters`, `Voice`, `Keybindings`).
- `Escape` inside an editable input/textarea does not dismiss background panels until you close any active modal or overlay first.

## Linux desktop shell shortcuts (`hobotnica-desktop`)

When running inside the native Wayland Tauri v2 shell (`apps/desktop`), additional shell-level bindings apply:

- **Zoom**: `Ctrl++` / `Ctrl+=` zooms in, `Ctrl+-` zooms out, `Ctrl+0` resets zoom, and `Ctrl+Scroll` adjusts zoom smoothly (persisted per WebKitGTK profile).
- **DevTools**: `F12` or `Ctrl+Shift+I` toggles WebKitGTK developer tools when launched with `HOBOTNICA_DESKTOP_DEVTOOLS=1`.
- **Guarded browser shortcuts**: `Ctrl+W`, `Ctrl+R`, `Alt+Left`, and `Alt+Right` are blocked to prevent accidental window closes, reloads, or history navigation (`Ctrl+Shift+R` remains available).

## Custom keybindings

Cockpit shortcuts are fixed in-app and cannot be remapped. Hobotnica no longer reads `<hobotnica-home>/userdata/keybindings.json`; an existing file is left in place and ignored.
