# Keybindings

Hobotnica's Cockpit binds global keyboard shortcuts to physical key positions (`event.code` for digits and symbols, layout-aware letters), keeping navigation chords consistent across QWERTY, AZERTY, and other keyboard layouts.

Open **Settings → Keybindings** (`Ctrl+,`) anytime to view the shortcut reference.

> Note: On macOS, `Cmd` works wherever `Ctrl` is listed below.

## Cockpit workspace shortcuts

| Shortcut        | Key code       | Action                                                                                            |
| --------------- | -------------- | ------------------------------------------------------------------------------------------------- |
| `Ctrl+K`        | `KeyK`         | Open or close the Command Palette (search threads and quick actions)                              |
| `Ctrl+,`        | `Comma`        | Open or close Settings                                                                            |
| `Ctrl+B`        | `KeyB`         | Toggle Threads beside or over your conversations                                                  |
| `Alt+M`         | `KeyM`         | Open the Model Picker                                                                             |
| `Ctrl+1-9`      | `Digit1`–`9`   | Select a numbered visible model while the Model Picker is open                                    |
| `Alt+1`         | `Digit1`       | Focus the Navigation Rail search input (expanding or opening if hidden)                           |
| `Alt+2`         | `Digit2`       | Focus the Composer (returning from Compare or Inspect mode on narrow tiles)                       |
| `Alt+3`         | `Digit3`       | Toggle Fleet for the selected conversation                                                        |
| `Alt+4`         | `Digit4`       | Focus or toggle the **Live Child Inspector**                                                      |
| `Alt+Q`         | `KeyQ`         | Open Constellation                                                                                |
| `Alt+W`         | `KeyW`         | Return to the workspace                                                                           |
| `Alt+E`         | `KeyE`         | Open Neural Grid                                                                                  |
| `Alt+A`         | `KeyA`         | Open Triage                                                                                       |
| `Alt+Y`         | `KeyY`         | Approve the highlighted request in the palette's `!ap` results when an inline action is available |
| `Alt+D`         | `KeyD`         | Deny the highlighted inline request in the palette's `!ap` results                                |
| `Alt+Shift+1-5` | `Digit1`–`5`   | Switch **Synaptic OS lens** (Constellation, Synapse, Council, Triage, Neural Grid)                |
| `Alt+T`         | `KeyT`         | Toggle the task list / run control bar                                                            |
| `Alt+]`         | `BracketRight` | Toggle Half-tile Split between Orchestrate and Inspect views                                      |
| `Alt+C`         | `KeyC`         | Toggle **Council** (compare eligible seats or show the picker)                                    |
| `Alt+P`         | `KeyP`         | Pin or unpin the inspected subagent for Council Compare                                           |
| `Alt+U`         | `KeyU`         | Jump to the oldest **Needs You** approval, question, or secret request                            |
| `Alt+I`         | `KeyI`         | Open the **Attention Inbox**: every pending approval, question, and secret request                |
| `Alt+R`         | `KeyR`         | Return to the thread you were in before jumping to a Needs You item                               |
| `Enter`         | `Enter`        | Send message (or queue while a run is active)                                                     |
| `Ctrl+Enter`    | `Enter`        | Steer, interrupt and restart, or queue as shown in the composer (send when idle)                  |
| `Shift+Enter`   | `Enter`        | Insert a newline in the Composer or open the selected palette thread beside the current one       |
| `Esc`           | `Escape`       | Dismiss the topmost dialog, fan or drawer, return to chat, or exit Focus                          |

## Keyboard focus behavior

- Opening Settings (`Ctrl+,`), Add Project, or the Command Palette (`Ctrl+K`) traps `Tab` focus inside the modal and restores focus to your previous element on close.
- Inside Settings, use `ArrowUp` / `ArrowDown` (or `Home` / `End`) on the section tablist to switch tabs (`Providers & Auth`, `General`, `Teams & Rosters`, `Keybindings`).
- `Escape` inside an editable input/textarea does not dismiss background panels until you close any active modal or overlay first.

## Linux desktop shell shortcuts (`hobotnica-desktop`)

When running inside the native Wayland Tauri v2 shell (`apps/desktop`), additional shell-level bindings apply:

- **Zoom**: `Ctrl++` / `Ctrl+=` zooms in, `Ctrl+-` zooms out, `Ctrl+0` resets zoom, and `Ctrl+Scroll` adjusts zoom smoothly (persisted per WebKitGTK profile).
- **DevTools**: `F12` or `Ctrl+Shift+I` toggles WebKitGTK developer tools when launched with `HOBOTNICA_DESKTOP_DEVTOOLS=1`.
- **Guarded browser shortcuts**: `Ctrl+W`, `Ctrl+R`, `Alt+Left`, and `Alt+Right` are blocked to prevent accidental window closes, reloads, or history navigation (`Ctrl+Shift+R` remains available).

## Custom keybindings

Cockpit shortcuts are fixed in-app and cannot be remapped. Hobotnica no longer reads `<hobotnica-home>/userdata/keybindings.json`; an existing file is left in place and ignored.
