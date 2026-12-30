# Running Hobotnica in the background (Linux)

Day-to-day operation of the `systemd --user` service. [Install Hobotnica](./install.md#linux-user-service-desktop-shell-and-wayland-launcher) covers the first install; [Linux packaging](../../packaging/linux/README.md) covers the unit, launcher options, Hyprland rules, and Waybar.

## Manage the service

```bash
systemctl --user status hobotnica.service
systemctl --user restart hobotnica.service
journalctl --user -u hobotnica.service -f
```

Startup logs show the connection address but never a launch nonce. Run `hobotnica-open` or `hobotnica open --print` for a fresh launch URL.

To set environment variables (such as `Z_AI_API_KEY` for GLM ACP), run `systemctl --user edit hobotnica.service`, add `Environment="NAME=value"` lines under `[Service]`, and restart.

## Upgrading the user service

Check out the new release, run `vp i`, rebuild, and rerun the installer with the same `--port` and `HOBOTNICA_HOME`. It restarts the active service. Refresh the Cockpit to see the new version badge. Threads and unexpired browser sessions survive.

If you pass `--no-enable` or run the installer from a Hobotnica thread, finish from a terminal with `systemctl --user daemon-reload && systemctl --user restart hobotnica.service`. Rerun the installer whenever a version manager moves your Node path. See [Upgrading Hobotnica](../../packaging/linux/README.md#upgrading-hobotnica).

To keep the service off the checkout you edit, use [staged releases](../../packaging/linux/README.md#staged-releases). A failed activation restores the previous release and database by itself. `hobotnica update rollback` is for a release that started but misbehaves:

- If the update ran no migrations, rollback keeps the current database.
- If it ran migrations, rollback restores the pre-migration backup. Anything written since the update is lost.

## Launch the Cockpit window

`hobotnica-open` opens the native desktop shell when it is built and an isolated Chromium window otherwise. Set `HOBOTNICA_LAUNCHER` to `desktop` or `chrome` to choose.

Choose **Open oldest Needs You** from the tray or desktop entry, or run `hobotnica-open --needs-you`, to jump to the oldest outstanding request. This works with Wayland presence turned off. If nothing needs you, the Cockpit keeps your current selection.

`hobotnica focus <thread-id>` targets the most recently focused visible Cockpit window. Reconnecting a background window keeps that preference. See [Hyprland rules and focus dispatch](../../packaging/linux/README.md#5-hyprland-lua-window-rules-and-focus-dispatch) for compositor setup.

## ClaudeVille bridge and `~/.t3` isolation

- **ClaudeVille bridge**: Off by default. Set `HOBOTNICA_CLAUDEVILLE_BRIDGE=1` to enable it, then test it from **Settings → General → Integrations**. See [bridge token setup](../../packaging/linux/README.md#6-claudeville-coexistence-and-bridge-token).
- **`~/.t3` isolation**: All state lives under `HOBOTNICA_HOME` (default `~/.local/share/hobotnica`). The installer, launcher, desktop shell, and server refuse any path that resolves into stock `~/.t3`.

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
