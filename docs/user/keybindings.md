# Keybindings

Hobotnica's Cockpit binds global keyboard shortcuts to physical key positions (`event.code` for digits and symbols, layout-aware letters), keeping navigation chords consistent across QWERTY, AZERTY, and other keyboard layouts.

Open **Settings → Keybindings** (`Ctrl+,`) anytime to view the shortcut reference and open `userdata/keybindings.json` in your editor.

> Note: On macOS, `Cmd` works wherever `Ctrl` is listed below.

## Cockpit workspace shortcuts

| Shortcut      | Key code       | Action                                                                          |
| ------------- | -------------- | ------------------------------------------------------------------------------- |
| `Ctrl+K`      | `KeyK`         | Open or close the Command Palette (search threads and quick actions)            |
| `Ctrl+,`      | `Comma`        | Open or close Settings                                                          |
| `Ctrl+B`      | `KeyB`         | Collapse/expand the Navigation Rail (or toggle overlay on narrow widths)        |
| `Alt+M`       | `KeyM`         | Open the Model Picker                                                           |
| `Ctrl+1..9`   | `Digit1`–`9`   | Select a numbered visible model while the Model Picker is open                  |
| `Alt+1`       | `Digit1`       | Focus the Navigation Rail search input (expanding or opening if hidden)         |
| `Alt+2`       | `Digit2`       | Focus the Composer (returning from Compare or Inspect mode on narrow tiles)     |
| `Alt+3`       | `Digit3`       | Toggle and focus the **Fleet Rail** (subagents for the active thread)           |
| `Alt+4`       | `Digit4`       | Focus or toggle the **Live Child Inspector**                                    |
| `Alt+]`       | `BracketRight` | Toggle Half-tile Split between Orchestrate and Inspect views                    |
| `Alt+C`       | `KeyC`         | Toggle **Council Compare** (when 2+ subagents are available)                    |
| `Alt+P`       | `KeyP`         | Pin or unpin the inspected subagent for Council Compare                         |
| `Alt+U`       | `KeyU`         | Jump to the next **Needs You** approval, question, or secret request            |
| `Enter`       | `Enter`        | Send message (or queue while a run is active)                                   |
| `Ctrl+Enter`  | `Enter`        | Steer an active run immediately (or send when idle)                             |
| `Shift+Enter` | `Enter`        | Insert a newline in the Composer                                                |
| `Escape`      | `Escape`       | Cascade close: modal → palette → nav overlay → Compare → Inspector → Fleet Rail |

## Keyboard focus behavior

- Opening Settings (`Ctrl+,`), Add Project, or the Command Palette (`Ctrl+K`) traps `Tab` focus inside the modal and restores focus to your previous element on close.
- Inside Settings, use `ArrowUp` / `ArrowDown` (or `Home` / `End`) on the section tablist to switch tabs (`Providers & Auth`, `General`, `Keybindings`, `ClaudeVille Bridge`).
- `Escape` inside an editable input/textarea does not dismiss background panels until you close any active modal or overlay first.

## Server `keybindings.json`

The server also reads and validates `<hobotnica-home>/userdata/keybindings.json` (accessible via **Open keybindings.json** in **Settings → Keybindings**). Validation issues appear directly in the Keybindings settings tab.

Each rule in `keybindings.json` is an object with `key`, `command`, and an optional `when` expression:

```json
[{ "key": "mod+k", "command": "commandPalette.toggle" }]
```

Invalid entries are ignored while valid rules and defaults remain active.
