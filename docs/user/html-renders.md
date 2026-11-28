# Visual replies (HTML renders)

Agents can render self-contained HTML visuals—charts, diagrams, tables, image collages, and mockups—inline in a Hobotnica Cockpit thread via the `html_preview` and `html_render` MCP tools.

## How visual replies work

Ask an agent for a visual (for example, "show this breakdown as a chart" or "mock up the new header layout"). The rendered page appears inline above the agent's reply inside a sandboxed iframe (`HtmlRenderFrame`) isolated from your Cockpit session:

- **Opaque sandbox & link confirmation**: Rendered HTML runs in a sandboxed opaque origin with no access to your Hobotnica cookies or RPC socket. External link clicks from inside the frame are always gated behind an explicit confirmation prompt in the Cockpit.
- **Cockpit theme integration**: Hobotnica passes its theme variables (`--background`, `--foreground`, `--card`, `--chart-1`..`--chart-6`, etc.) so visuals match the Cockpit palette automatically.
- **Local images**: Local images referenced by absolute path are embedded when published so renders stay intact even if the original files move or are deleted.
- **Keyboard shortcuts**: Cockpit shortcuts (such as `Alt+M` and `Ctrl+K`) forward cleanly out of the rendered frame.

## Linux headless preview browser setup

Before publishing an HTML render, agents verify the output using `html_preview`, which launches a local headless Chromium/Chrome binary (`HOBOTNICA_BROWSER_EXECUTABLE`, or system `chromium` / `google-chrome`).

On Ubuntu 23.10+ or minimal Linux hosts where Chromium's user-namespace sandbox or shared libraries are missing, run the one-time setup helper:

```bash
sudo hobotnica browser setup
```

This installs the AppArmor profile for Chromium's sandbox plus required libraries and fonts. Never run the Hobotnica server as `root`; if sandboxing is impossible in your container, set `HOBOTNICA_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

- **Network restrictions**: Previews can load public CDN assets but block private/local-network IPs. If a local proxy with fake-IP DNS causes CDN loads to fail, inline the resource or bypass fake-IP for that host.
