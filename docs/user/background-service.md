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

Use `--port <port>` to override the default port (`3873`), or `--no-enable` to write files without reloading or restarting the service. The installer creates:

- `~/.config/systemd/user/hobotnica.service`
- `~/.local/share/applications/hobotnica.desktop`
- `~/.local/share/icons/hicolor/scalable/apps/hobotnica.svg` and `~/.local/share/icons/hicolor/128x128/apps/hobotnica.png`
- `~/.local/bin/hobotnica` and `~/.local/bin/hobotnica-open`
- `~/.local/bin/hobotnica-desktop` and `~/.local/bin/hobotnica-focus-peer` (when built under `apps/desktop/target/release/`)

Enable and start the service on first install, then use the standard `systemctl --user` commands.

```bash
systemctl --user daemon-reload
systemctl --user enable --now hobotnica.service
systemctl --user status hobotnica.service
systemctl --user restart hobotnica.service
journalctl --user -u hobotnica.service -f
```

The unit sets `HOBOTNICA_SERVICE_MANAGED=1`, which makes startup logs show the connection address without logging a launch nonce. Use `hobotnica-open` or `hobotnica open --print` for a fresh launch URL.

## Upgrading the user service

Check out the new release, run `vp i`, and repeat the build and install steps above. Use the same `--port` and `HOBOTNICA_HOME` as the existing service. The installer backs up modified service and desktop files as `.bak` and gives later backups timestamped names. It reloads systemd and restarts the active service when the loaded unit path matches the installed file. Refresh the Cockpit to see the new version badge. Unexpired browser sessions and stored threads survive the restart.

If you use `--no-enable` or run the installer from a Hobotnica thread, run `systemctl --user daemon-reload && systemctl --user restart hobotnica.service` from a terminal when ready. If your installed Node path comes from a version manager, rerun the installer whenever that path changes. See [Linux packaging](../../packaging/linux/README.md#upgrading-hobotnica) for details.

To keep the service off the checkout you edit, stage builds instead: `hobotnica update stage`, install once with `./packaging/linux/install-user-service.sh --staged`, then `hobotnica update activate <sha>` (or `hobotnica update rollback`). A failed activation restores the previous release and database. See [Staged releases](../../packaging/linux/README.md#staged-releases) and the [CLI reference](./cli.md#local-releases).

## Launch the Cockpit window (`hobotnica-open`)

```bash
~/.local/bin/hobotnica-open
```

`hobotnica-open` honors `HOBOTNICA_LAUNCHER` (`auto`, `desktop`, or `chrome`; default `auto`):

- **`desktop` (default when `hobotnica-desktop` is built):** launches the native Wayland Tauri v2 shell (`class: hobotnica-desktop`) with an isolated WebKitGTK profile (`~/.local/share/hobotnica/desktop-webview`, overridable via `HOBOTNICA_WEBVIEW_DATA_DIR`), persistent `HttpOnly` cookies, single-instance focus, and automatic `#nonce=` minting over the verified `local-control.sock`. The shell only opens a loopback `http://` server and handles `--thread`, `hobotnica://thread/...` links, and `--needs-you` itself, without Node.js.
- **`chrome` (automatic fallback, or forced with `HOBOTNICA_LAUNCHER=chrome`):** runs Chromium with its own profile directory (`~/.local/share/hobotnica/chrome-profile`), `--profile-directory=Hobotnica`, and `--class=Hobotnica` (window class `chrome-127.0.0.1__-Hobotnica`), requesting a fresh `#nonce=` launch URL via `hobotnica open --print`.

Choose **Open oldest Needs You** from the tray or desktop entry, or run `hobotnica-open --needs-you`. Once signed in and synchronized, the Cockpit jumps to the oldest outstanding request. This works with Wayland presence turned off. If nothing needs you, the Cockpit keeps your current selection.

If you enable desktop notifications, requests that arrive while an alert is open share a follow-up alert. It counts only requests still pending and targets the oldest of them.

When using the Chrome fallback, control Wayland vs X11 selection with `HOBOTNICA_OZONE_PLATFORM` (`auto`, `wayland`, or `x11`; default `auto`):

- `auto`: uses native Wayland (`--ozone-platform=wayland --disable-features=Vulkan`) when `WAYLAND_DISPLAY` is set.
- `wayland`: forces native Wayland.
- `x11`: forces X11 / XWayland.

## Hyprland window rules and focus dispatch

When several Cockpit windows are visible, `hobotnica focus` targets the most recently focused one. Reconnecting a background window keeps that preference.

`hobotnica.service` binds to `graphical-session.target` so Hyprland session variables (`HYPRLAND_INSTANCE_SIGNATURE`, `WAYLAND_DISPLAY`) are inherited under UWSM-managed sessions. On non-UWSM setups, import them before `graphical-session.target` starts:

```bash
systemctl --user import-environment HYPRLAND_INSTANCE_SIGNATURE WAYLAND_DISPLAY
```

Include [`packaging/linux/hyprland-rules.lua`](../../packaging/linux/hyprland-rules.lua) from your Hyprland Lua config to tile Hobotnica beside ClaudeVille on Hyprland `>= 0.57`:

```lua
dofile("/path/to/hobotnica/packaging/linux/hyprland-rules.lua")
```

With `HOBOTNICA_HYPRLAND_FOCUS=1`, `POST /api/cockpit/focus` uses `hyprctl` to match `hobotnica-desktop`, Chrome or Chromium classes for the server's loopback port, and portless classes such as `chrome-127.0.0.1__-Hobotnica`. A portless class can match app windows from other Hobotnica instances on loopback. Override the target class or add environment variables (such as `Z_AI_API_KEY` for GLM ACP) using a systemd drop-in:

```bash
systemctl --user edit hobotnica.service
```

```ini
[Service]
Environment="HOBOTNICA_HYPRLAND_WINDOW_CLASS=Hobotnica"
```

## ClaudeVille bridge and `~/.t3` isolation

- **ClaudeVille loopback bridge**: Disabled by default in `hobotnica.service` (`HOBOTNICA_CLAUDEVILLE_BRIDGE=0`, `HOBOTNICA_CLAUDEVILLE_URL=http://127.0.0.1:4000`). Enable it with `Environment="HOBOTNICA_CLAUDEVILLE_BRIDGE=1"` via `systemctl --user edit hobotnica.service` if you run ClaudeVille locally; Hobotnica then creates a `0600` bearer token at `~/.local/share/hobotnica/userdata/secrets/claudeville-bridge-token`. Test focus/connectivity from **Settings → General → Integrations**.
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
