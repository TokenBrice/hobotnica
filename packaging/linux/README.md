# Hobotnica Linux Production Cutover

Opt-in `systemd --user`, native Wayland Tauri v2 desktop shell (`hobotnica-desktop`) with isolated Chrome `--app` fallback, XDG desktop entry, and Hyprland Lua window rules for running Hobotnica alongside ClaudeVille without touching stock `~/.t3`.

## 1. Build the server, cockpit, and desktop shell

```bash
vp run --filter hobotnica build
vp run desktop:build
```

The first command creates `apps/server/dist/bin.mjs` and bundles the cockpit UI under `apps/server/dist/client/`. The second builds the native Linux/Wayland Tauri v2 shell and the headless `hobotnica-focus-peer` helper under `apps/desktop/target/release/`. The launcher falls back to Chrome `--app` when the shell is unavailable.

For native tray support, install `libayatana-appindicator` or `libappindicator-gtk3`
on Arch, or `libayatana-appindicator3-1` on Debian. The installer warns if
`ldconfig` cannot find either runtime library.

## 2. Preview with `--dry-run`

```bash
./packaging/linux/install-user-service.sh --dry-run
```

Verify the rendered `hobotnica.service`, `hobotnica.desktop`, `ExecStart`, `PATH`, and target paths before writing anything. Use `--port <port>` if you want a port other than `3873`.

## 3. Install user service, launcher, desktop shell, and desktop entry

```bash
./packaging/linux/install-user-service.sh
```

This installs:

- `~/.config/systemd/user/hobotnica.service`
- `~/.local/share/applications/hobotnica.desktop`
- `~/.local/share/icons/hicolor/scalable/apps/hobotnica.svg`
- `~/.local/share/icons/hicolor/128x128/apps/hobotnica.png`
- `~/.local/bin/hobotnica`
- `~/.local/bin/hobotnica-open`
- `~/.local/bin/hobotnica-desktop` and `~/.local/bin/hobotnica-focus-peer` (when built)

The service and desktop entries follow `XDG_CONFIG_HOME` and `XDG_DATA_HOME`. Both icons follow `XDG_DATA_HOME`. If the hicolor cache already exists and `gtk-update-icon-cache` is available, the installer refreshes it. Pass `--no-enable` to install files without reloading or restarting the service.

## 4. Enable and start via `systemd --user`

```bash
systemctl --user daemon-reload && systemctl --user enable --now hobotnica.service
systemctl --user status hobotnica.service
journalctl --user -u hobotnica.service -f
```

Launch the Hobotnica cockpit window:

```bash
~/.local/bin/hobotnica-open
```

`hobotnica-open` honors `HOBOTNICA_LAUNCHER` (`auto`, `desktop`, or `chrome`; default `auto`):

- **`desktop` (default when `hobotnica-desktop` is built):** launches the native Wayland Tauri v2 shell (`class: hobotnica-desktop`) with an isolated WebKitGTK profile (`~/.local/share/hobotnica/desktop-webview`), persistent `HttpOnly` cookies, single-instance focus, and automatic `#nonce=` minting over the verified `local-control.sock`. The shell only opens a loopback `http://` server (`HOBOTNICA_URL`, or `HOBOTNICA_HOST` and `HOBOTNICA_PORT`). It validates `--thread`, `hobotnica://thread/...` links, and `--needs-you` itself, so this path does not need Node.js.
- **`chrome` (automatic fallback, or forced with `HOBOTNICA_LAUNCHER=chrome`):** launches Chromium with a dedicated user data dir (`~/.local/share/hobotnica/chrome-profile`), `--profile-directory=Hobotnica`, and `--class=Hobotnica`. The portless class `chrome-127.0.0.1__-Hobotnica` can apply to app windows on any loopback port. The launcher also requests a fresh single-use `#nonce=` launch URL via `hobotnica open --print` (falling back to `http://127.0.0.1:3873` if already signed in). This fallback still uses Node.js to mint that URL, decode thread links, and add the thread to the launch fragment.

`hobotnica-open --thread <id>` opens a specific thread. `hobotnica focus <id>`
first asks a visible local Cockpit to focus it.
It sends the request over the server's owner-private `<HOBOTNICA_HOME>/userdata/local-control.sock`;
the `hobotnica-focus-peer` helper checks the socket peer's UID and PID with `SO_PEERCRED`
against the live runtime record before the CLI hands over the owner token.
If no eligible window receives the request, the CLI opens the deep link.

The desktop entry offers **Open Cockpit** and **Open oldest Needs You**.
Install with `xdg-mime` available to register `hobotnica://thread/<percent-encoded-id>`
links. Encode the complete ID as one path segment, up to 512 decoded characters.
These links work with both the native shell and the Chromium fallback.

The tray offers **Show Hobotnica**, **Open oldest Needs You**, and **Quit**.
The tray, desktop entry and `hobotnica-open --needs-you` send the same one-time request
to the Cockpit. After authentication and synchronization, the Cockpit jumps to
the oldest outstanding item, even when Wayland presence is disabled.
With Wayland presence enabled, the tray badge and window title show the Needs You
state. Closing the native window hides it while the tray is initialized and a
D-Bus status notifier watcher is present. Closing quits the shell when there is
no watcher. Re-running `hobotnica-open` always restores a hidden window.
The shell saves its normal window size and maximized state in the private WebKitGTK
profile and restores them on the next launch.

### Wayland / Ozone platform selection for Chrome fallback (`HOBOTNICA_OZONE_PLATFORM`)

When using the Chrome fallback, `hobotnica-open` honors `HOBOTNICA_OZONE_PLATFORM` (`auto`, `wayland`, or `x11`; default `auto`):

- `auto` (default): when `WAYLAND_DISPLAY` is set, appends `--ozone-platform=wayland --disable-features=Vulkan` after wrapper flags so native Wayland overrides any `~/.config/chrome-flags.conf` forcing `--ozone-platform=x11`.
- `wayland`: always appends `--ozone-platform=wayland --disable-features=Vulkan`.
- `x11`: forces XWayland/X11 with `--ozone-platform=x11`.

**Upgrading from an earlier XWayland window:** if an older Hobotnica Chromium window is still open under XWayland, close that stale XWayland window once before relaunching `hobotnica-open` so Chromium starts a fresh native Wayland process with `--profile-directory=Hobotnica` instead of delegating to the running XWayland process.

## Upgrading Hobotnica

There are two ways to upgrade: rebuild the checkout the service runs from, or stage releases with `hobotnica update`.

1. Check out the release you want, install its dependencies with `vp i`, and rebuild with `vp run --filter hobotnica build`. Run `vp run desktop:build` if you use the native shell.
2. Rerun `./packaging/linux/install-user-service.sh` with the same `--port` and `HOBOTNICA_HOME` as your current install. The installer backs up modified service and desktop files as `.bak` and uses timestamped names for later backups. It runs `daemon-reload` and restarts the active service when the loaded unit path matches the installed file.
3. Check `systemctl --user status hobotnica.service` and refresh the Cockpit. Close and reopen the native shell if you rebuilt it.

Threads and unexpired browser sessions persist across restarts when the service uses the same data directory and port. Passing `--no-enable` or running from a Hobotnica thread (`HOBOTNICA_THREAD_ID` is set) skips both `daemon-reload` and restart. Run `systemctl --user daemon-reload && systemctl --user restart hobotnica.service` from a terminal when ready.

### Staged releases

`hobotnica update` keeps built releases under `<HOBOTNICA_HOME>/releases/<sha>` and points `releases/current` at the selected one, so the service no longer runs from a checkout you are editing:

```bash
hobotnica update stage                 # build HEAD of the current checkout
hobotnica update stage --from <ref>    # or another ref or checkout
./packaging/linux/install-user-service.sh --staged
hobotnica update activate <sha>
hobotnica update rollback              # back to the previous release and database
```

`--staged` renders the unit against `releases/current/dist/bin.mjs`; the installer also picks staged mode when `releases/current` exists and `HOBOTNICA_BIN` is not set. `stage` and the installer print the selected commit, the commit the bundle was built from, and the `hobotnica update activate <sha>` command while a staged release is not yet active. `activate` stops the service, backs up `statev2.sqlite` when the release adds migrations, and restores the previous release and database if the new one does not become ready. [Restarts and crash recovery](../../docs/internals/07_server-updates.md) covers the readiness and rollback rules.

The unit records the absolute Node.js path in `ExecStart`. Node.js 26.13.1 or newer is required. With a version manager such as mise, nvm, or Volta, keep that path available or rerun the installer after changing Node versions. A stable system Node path avoids this dependency.

## 5. Hyprland Lua window rules and focus dispatch

`hobotnica.service` is bound to `graphical-session.target` (`PartOf=graphical-session.target` / `WantedBy=graphical-session.target`) so Hyprland session variables are available on cold boot under UWSM-managed sessions. On non-UWSM Hyprland setups, make sure your session startup imports Hyprland's environment into systemd (`systemctl --user import-environment HYPRLAND_INSTANCE_SIGNATURE WAYLAND_DISPLAY`) before `graphical-session.target` starts so `hyprctl` focus dispatch can reach the active compositor instance.

Include `packaging/linux/hyprland-rules.lua` from `~/.config/hypr/hyprland.lua` to tile Hobotnica beside ClaudeVille on Hyprland `>= 0.57`:

```lua
dofile("/path/to/hobotnica/packaging/linux/hyprland-rules.lua")
```

After launching Hobotnica once, verify the window class:

```bash
hyprctl clients | grep -i hobotnica
```

By default, `POST /api/cockpit/focus` matches the native shell, Chrome or Chromium app classes that include the server's loopback port, and portless classes such as `chrome-127.0.0.1__-Hobotnica`. A portless class can match windows from other Hobotnica instances on loopback. When `HOBOTNICA_HYPRLAND_FOCUS=1`, the server uses Lua dispatch on Hyprland 0.57 and newer and legacy `focuswindow` dispatch on older releases. To override the target window class, set a systemd override.

```bash
systemctl --user edit hobotnica.service
```

```ini
[Service]
Environment="HOBOTNICA_HYPRLAND_WINDOW_CLASS=Hobotnica"
```

## 6. ClaudeVille coexistence and bridge token

The service leaves the loopback-only ClaudeVille bridge off by default (`HOBOTNICA_CLAUDEVILLE_BRIDGE=0`, `HOBOTNICA_CLAUDEVILLE_URL=http://127.0.0.1:4000`). To opt in, enable it via `systemctl --user edit hobotnica.service` (`Environment="HOBOTNICA_CLAUDEVILLE_BRIDGE=1"`). On first start with the bridge enabled, Hobotnica creates a `0600` shared bearer token at:

```text
~/.local/share/hobotnica/userdata/secrets/claudeville-bridge-token
```

If you install with a custom `HOBOTNICA_HOME`, `install-user-service.sh` writes that same `HOBOTNICA_HOME` into both `hobotnica.service` and `~/.local/bin/hobotnica-open`. Make sure ClaudeVille is pointed at the matching token path (`<HOBOTNICA_HOME>/userdata/secrets/claudeville-bridge-token`, or set `HOBOTNICA_CLAUDEVILLE_TOKEN_PATH` identically in both services). Verify permissions:

```bash
ls -la ~/.local/share/hobotnica/userdata/secrets/claudeville-bridge-token
```

## 7. Isolation from stock `~/.t3`

- State, SQLite DB, logs, secrets, WebKitGTK desktop profile (`desktop-webview`), and Chrome fallback profile all live under `HOBOTNICA_HOME=~/.local/share/hobotnica` with `UMask=0077` and `NoNewPrivileges=yes`.
- `install-user-service.sh`, `hobotnica-open`, `hobotnica-desktop`, and the server runtime all reject any `HOBOTNICA_HOME` (or installer XDG target) resolving into `~/.t3`.
- Provider CLI directories from `~/.t3` are excluded from the rendered service `PATH`.

## Workstation integrations

### Waybar and local notifications

Enable **Wayland / Hyprland presence** in Hobotnica's **Settings -> General -> Integrations**,
or set `HOBOTNICA_WAYLAND_PRESENCE=1` in a systemd user service override, to publish the local
Waybar and desktop-shell status file.

Desktop pop-up alerts are controlled independently by **Desktop notifications**
(`desktopNotifications` in `userdata/settings.json`, default `off`):

- `off`: no desktop notifications (Waybar and desktop-shell status still update when presence is enabled).
- `needs-you`: alerts only when a thread needs approval, user input, a secret, or has a paused task.
- `all`: alerts on operator requests as well as non-delegated run completions and wave completions.

The service inherits the graphical session's `HYPRLAND_INSTANCE_SIGNATURE` and D-Bus session
environment. Install `notify-send` from your distribution's libnotify package and
run a notification daemon to receive alerts. Alerts use the Hobotnica app name and
desktop entry. The icon preference is installed PNG, cockpit PNG, installed SVG,
cockpit SVG, then the `hobotnica` theme icon. Vite development uses the Cockpit
public directory when no bundled asset directory is available. A focused
Hobotnica window suppresses alerts.
Delegated child run completions are always quiet; in `all` mode, wave completions and
top-level runs generate alerts alongside operator requests. When the daemon and `notify-send`
support actions, **Open Hobotnica** opens the oldest request from the alert that
is still pending. Requests that arrive while another alert is open share a follow-up alert.
Presence adds no global shortcut.

Add `custom/hobotnica` to your Waybar modules. This example uses `jq` to translate
the presence status class into Waybar's `class` field:

```json
"custom/hobotnica": {
  "exec": "jq -c '{text, tooltip, class: .statusClass}' \"$XDG_RUNTIME_DIR/hobotnica/status.json\" 2>/dev/null || printf '%s\\n' '{\"text\":\"\",\"class\":\"hidden\"}'",
  "return-type": "json",
  "interval": 2,
  "on-click": "hobotnica-open --needs-you"
}
```

The managed service owns the `status.json` symlink. To show a development instance,
point its Waybar module at that instance's `status-<hash>.json` and set
`HOBOTNICA_HOME`, `HOBOTNICA_URL`, and `HOBOTNICA_PORT` for its click command. The status
contains counts, a drain indicator, and the oldest thread needing attention.
The status file is removed when presence is disabled or the server shuts down.

### Caelestia and GitHobotnica

Choose **Caelestia** as the theme preference to follow the local dark scheme in
`${XDG_STATE_HOME:-$HOME/.local/state}/caelestia/scheme.json`. If the scheme is
unavailable or fails contrast validation, the Cockpit and native startup background
fall back to Nightrunner, the default theme.

The Linux editor picker discovers the `githobotnica` executable on the server's PATH.
GitHobotnica receives the selected worktree and any branch, pull request, or thread
context. To send a draft back, use the dedicated bearer token the server creates at
`<HOBOTNICA_HOME>/userdata/secrets/githobotnica-bridge-token` (mode `0600`). Keep a
Cockpit window connected to receive the draft.
