# Hobotnica Linux Production Cutover

Opt-in `systemd --user`, native Wayland Tauri v2 desktop shell (`hobotnica-desktop`) with isolated Chrome `--app` fallback, XDG desktop entry, and Hyprland Lua window rules for running Hobotnica alongside ClaudeVille without touching stock `~/.t3`.

## 1. Build the server, cockpit, and desktop shell

```bash
vp run --filter hobotnica build
vp run desktop:build
```

The first command creates `apps/server/dist/bin.mjs` and bundles the cockpit UI under `apps/server/dist/client/`. The second builds the native Linux/Wayland Tauri v2 shell at `apps/desktop/target/release/hobotnica-desktop` (optional: if omitted, `hobotnica-open` falls back to Chrome `--app`).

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
- `~/.local/bin/hobotnica-open`
- `~/.local/bin/hobotnica-desktop` (when `apps/desktop/target/release/hobotnica-desktop` is built)

Pass `--no-enable` to install files for manual inspection without acting on service enablement.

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

- **`desktop` (default when `hobotnica-desktop` is built):** launches the native Wayland Tauri v2 shell (`class: hobotnica-desktop`) with an isolated WebKitGTK profile (`~/.local/share/hobotnica/desktop-webview`), persistent `HttpOnly` cookies, single-instance focus, and automatic `#nonce=` minting via `hobotnica open --print`.
- **`chrome` (automatic fallback, or forced with `HOBOTNICA_LAUNCHER=chrome`):** launches Chromium with a dedicated user data dir (`~/.local/share/hobotnica/chrome-profile`), `--profile-directory=Hobotnica`, and `--class=Hobotnica`, producing the unique window class `chrome-127.0.0.1__-Hobotnica`. It also requests a fresh single-use `#nonce=` launch URL via `hobotnica open --print` (falling back to `http://127.0.0.1:3873` if already signed in).

### Wayland / Ozone platform selection for Chrome fallback (`HOBOTNICA_OZONE_PLATFORM`)

When using the Chrome fallback, `hobotnica-open` honors `HOBOTNICA_OZONE_PLATFORM` (`auto`, `wayland`, or `x11`; default `auto`):

- `auto` (default): when `WAYLAND_DISPLAY` is set, appends `--ozone-platform=wayland --disable-features=Vulkan` after wrapper flags so native Wayland overrides any `~/.config/chrome-flags.conf` forcing `--ozone-platform=x11`.
- `wayland`: always appends `--ozone-platform=wayland --disable-features=Vulkan`.
- `x11`: forces XWayland/X11 with `--ozone-platform=x11`.

**Upgrading from an earlier XWayland window:** if an older Hobotnica Chromium window is still open under XWayland, close that stale XWayland window once before relaunching `hobotnica-open` so Chromium starts a fresh native Wayland process with `--profile-directory=Hobotnica` instead of delegating to the running XWayland process.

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

By default, `POST /api/cockpit/focus` matches both `hobotnica-desktop` and `chrome-127.0.0.1__-Hobotnica` when `HOBOTNICA_HYPRLAND_FOCUS=1`. On Hyprland `>= 0.57`, the server automatically dispatches via Lua (`hyprctl dispatch 'hl.dsp.focus({ window = "class:^(hobotnica-desktop|chrome-127\\\\.0\\\\.0\\\\.1__-Hobotnica)$" })'`), falling back to legacy `hyprctl dispatch focuswindow` on older releases. To override the target window class, set a systemd override:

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
