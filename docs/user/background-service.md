# Running Hobotnica in the background (Linux)

Hobotnica includes opt-in `systemd --user` packaging, a thin native Wayland Tauri v2 desktop shell (`hobotnica-desktop`) with an isolated Chromium `--app` fallback, an XDG desktop entry, and Hyprland Lua window rules under [`packaging/linux/`](../../packaging/linux/README.md).

## Install the user service

Build the server and Cockpit bundle first (plus the optional desktop shell via `vp run desktop:build`), preview the rendered unit files with `--dry-run`, then install:

```bash
vp run --filter hobotnica build
vp run desktop:build   # optional: builds apps/desktop/target/release/hobotnica-desktop
./packaging/linux/install-user-service.sh --dry-run
./packaging/linux/install-user-service.sh
```

Use `--port <port>` to override the default port (`3873`), or `--no-enable` to write the files without enabling the service yet. The installer creates:

- `~/.config/systemd/user/hobotnica.service`
- `~/.local/share/applications/hobotnica.desktop`
- `~/.local/bin/hobotnica-open`
- `~/.local/bin/hobotnica-desktop` (when `apps/desktop/target/release/hobotnica-desktop` is built)

Manage the service with standard `systemctl --user` commands:

```bash
systemctl --user status hobotnica.service
systemctl --user restart hobotnica.service
journalctl --user -u hobotnica.service -f
```

## Launch the Cockpit window (`hobotnica-open`)

```bash
~/.local/bin/hobotnica-open
```

`hobotnica-open` honors `HOBOTNICA_LAUNCHER` (`auto`, `desktop`, or `chrome`; default `auto`):

- **`desktop` (default when `hobotnica-desktop` is built):** launches the native Wayland Tauri v2 shell (`class: hobotnica-desktop`) with an isolated WebKitGTK profile (`~/.local/share/hobotnica/desktop-webview`, overridable via `HOBOTNICA_WEBVIEW_DATA_DIR`), persistent `HttpOnly` cookies, single-instance focus, and automatic `#nonce=` minting via `hobotnica open --print`.
- **`chrome` (automatic fallback, or forced with `HOBOTNICA_LAUNCHER=chrome`):** runs Chromium with its own profile directory (`~/.local/share/hobotnica/chrome-profile`), `--profile-directory=Hobotnica`, and `--class=Hobotnica` (window class `chrome-127.0.0.1__-Hobotnica`), requesting a fresh `#nonce=` launch URL via `hobotnica open --print`.

When using the Chrome fallback, control Wayland vs X11 selection with `HOBOTNICA_OZONE_PLATFORM` (`auto`, `wayland`, or `x11`; default `auto`):

- `auto`: uses native Wayland (`--ozone-platform=wayland --disable-features=Vulkan`) when `WAYLAND_DISPLAY` is set.
- `wayland`: forces native Wayland.
- `x11`: forces X11 / XWayland.

## Hyprland window rules and focus dispatch

`hobotnica.service` binds to `graphical-session.target` so Hyprland session variables (`HYPRLAND_INSTANCE_SIGNATURE`, `WAYLAND_DISPLAY`) are inherited under UWSM-managed sessions. On non-UWSM setups, import them before `graphical-session.target` starts:

```bash
systemctl --user import-environment HYPRLAND_INSTANCE_SIGNATURE WAYLAND_DISPLAY
```

Include [`packaging/linux/hyprland-rules.lua`](../../packaging/linux/hyprland-rules.lua) from your Hyprland Lua config to tile Hobotnica beside ClaudeVille on Hyprland `>= 0.57`:

```lua
dofile("/path/to/hobotnica/packaging/linux/hyprland-rules.lua")
```

With `HOBOTNICA_HYPRLAND_FOCUS=1`, `POST /api/cockpit/focus` matches both `hobotnica-desktop` and `chrome-127.0.0.1__-Hobotnica` by default via `hyprctl`. Override the target class or add environment variables (such as `Z_AI_API_KEY` for GLM ACP) using a systemd drop-in:

```bash
systemctl --user edit hobotnica.service
```

```ini
[Service]
Environment="HOBOTNICA_HYPRLAND_WINDOW_CLASS=Hobotnica"
```

## ClaudeVille bridge and `~/.t3` isolation

- **ClaudeVille loopback bridge**: Disabled by default in `hobotnica.service` (`HOBOTNICA_CLAUDEVILLE_BRIDGE=0`, `HOBOTNICA_CLAUDEVILLE_URL=http://127.0.0.1:4000`). Enable it with `Environment="HOBOTNICA_CLAUDEVILLE_BRIDGE=1"` via `systemctl --user edit hobotnica.service` if you run ClaudeVille locally; Hobotnica then creates a `0600` bearer token at `~/.local/share/hobotnica/userdata/secrets/claudeville-bridge-token`. Test focus/connectivity from **Settings → ClaudeVille Bridge**.
- **Strict `~/.t3` isolation**: State, SQLite DB, logs, secrets, WebKitGTK profile, and Chrome profile all live under `HOBOTNICA_HOME=~/.local/share/hobotnica` with `UMask=0077` and `NoNewPrivileges=yes`. The installer, desktop shell, launcher, and server runtime reject any `HOBOTNICA_HOME` resolving into stock `~/.t3`, and exclude `~/.t3` paths from the rendered service `PATH`.

## Reclaim database space

Hobotnica automatically prunes superseded internal history while keeping conversations. To inspect database size and compact `statev2.sqlite` offline, stop the running server first and run:

```bash
systemctl --user stop hobotnica.service
hobotnica doctor --dry-run
hobotnica doctor          # Interactive repair
hobotnica doctor --fix    # Non-interactive recommended repairs
systemctl --user start hobotnica.service
```

- Pass `--base-dir <path>` (or set `HOBOTNICA_HOME`) for a non-default data directory.
- Compaction rewrites the database file and requires free disk space of roughly 2× the active database size.
