# Visual replies (HTML renders)

Agents can render self-contained HTML visuals—charts, diagrams, tables, image collages, and mockups—inline in a Hobotnica Cockpit thread via the `html_preview` and `html_render` MCP tools.

## How visual replies work

Ask an agent for a visual (for example, "show this breakdown as a chart" or "mock up the new header layout"). The rendered page appears inline above the agent's reply inside a sandboxed iframe (`HtmlRenderFrame`) isolated from your Cockpit session:

- **Opaque sandbox & link confirmation**: Rendered HTML runs in a sandboxed opaque origin with no access to your Hobotnica cookies or RPC socket. External link clicks from inside the frame are always gated behind an explicit confirmation prompt in the Cockpit.
- **Cockpit theme integration**: Hobotnica passes its theme variables (`--background`, `--foreground`, `--card`, `--chart-1`..`--chart-6`, etc.) so visuals match the Cockpit palette automatically.
- **Local images**: Local images referenced by absolute path are embedded when published so renders stay intact even if the original files move or are deleted.
- **Keyboard shortcuts**: Cockpit shortcuts (such as `Ctrl+G` and `Ctrl+E`) forward cleanly out of the rendered frame.

## Interactive decision and variant boards

Add `data-hbt-choice="<id>"` to each option and give each option a stable, unique ID. Set
`data-hbt-label` to choose the feedback label. Without it, the board uses the option's
`aria-label`, trimmed text, or ID in that order.

Click, Enter, or Space cycles an option from neutral to picked to rejected and back to neutral.
Shift+click toggles rejection directly. Links and form controls nested in a choice keep their
normal behavior.

Custom boards can call `window.hobotnicaBoard.setSelection({ items })` with up to 64 items.
Each item has an `id`, `label`, `state` (`pick`, `reject`, `like`, or `note`), and optional
`note`. Every `id` must be unique. Keep IDs within 64 characters, labels within 120, notes within 240, and
the whole `items` array within 16,384 bytes as UTF-8 JSON. The Cockpit ignores a selection that
breaks these limits.
`window.hobotnicaBoard.getSelection()` returns the current `{ items }`. Listen for
`hobotnica:board-sync` on `window` to apply a restored selection. Its `detail.items` contain
only IDs and states.

The Cockpit displays the selection for review. A person must click **Insert into draft** or
**Send feedback** in the Cockpit before the selection is used in a conversation.

## Linux headless preview browser setup

Before publishing an HTML render, agents verify the output using `html_preview`, which launches a local headless Chromium/Chrome binary (`HOBOTNICA_BROWSER_EXECUTABLE`, or system `chromium` / `google-chrome`).

With `save: true`, `html_preview` also writes the PNG to the server's browser artifacts directory and returns its `screenshotPath`, so an agent can attach or reuse the image. Saving needs write access, so a read-only run can preview but not save.

On Ubuntu 23.10+ or minimal Linux hosts where Chromium's user-namespace sandbox or shared libraries are missing, run the one-time setup helper:

```bash
sudo hobotnica browser setup
```

This installs the AppArmor profile for Chromium's sandbox plus required libraries and fonts. Never run the Hobotnica server as `root`; if sandboxing is impossible in your container, set `HOBOTNICA_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

- **Network restrictions**: Previews can load public CDN assets but block private/local-network IPs. If a local proxy with fake-IP DNS causes CDN loads to fail, inline the resource or bypass fake-IP for that host.
