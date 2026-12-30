# CLI reference (`hobotnica`)

The `hobotnica` command runs the local server, mints launch URLs, focuses threads in the Cockpit, stages local releases, prepares the Linux headless preview browser, and compacts the SQLite database. Run `hobotnica --help` or `hobotnica <command> --help` for full flags.

See [Install Hobotnica](./install.md) for building `apps/server/dist/bin.mjs` or installing the Linux user service.

## Running and opening

| Command                                           | Description                                                                                                                                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hobotnica [cwd]` / `hobotnica start`             | Start a foreground server on loopback (`127.0.0.1`, default port `3873`) and open the Cockpit in your browser.                                                                                               |
| `hobotnica serve`                                 | Start headless and print a single-use launch URL.                                                                                                                                                            |
| `hobotnica open [--print] [--thread <thread-id>]` | Mint a fresh single-use `#nonce=` launch URL for the running server and open it (or print it with `--print`). `--thread` opens that thread.                                                                  |
| `hobotnica focus <thread-id>`                     | Linux only: focus a thread in the local Cockpit, opening a window if needed. It talks to the running server over its owner-only `local-control.sock`.                                                        |
| `hobotnica voice <action>`                        | Control dictation on the running server with `start`, `stop`, `toggle`, or `cancel`. Enable Voice Mode first. Use `--thread-id <id>` to target a draft on start and `--base-dir <dir>` to select the server. |
| `hobotnica help`                                  | Show command help.                                                                                                                                                                                           |

Common server flags (also configurable via `HOBOTNICA_*` environment variables):

- `--port <port>` / `HOBOTNICA_PORT` — Server port (default `3873`; automatic fallback when occupied in foreground mode).
- `--host <host>` / `HOBOTNICA_HOST` — Bind address (default `127.0.0.1`; non-loopback requires `HOBOTNICA_ALLOW_NON_LOOPBACK=1`). With that opt-in, open the Cockpit by IP address: the server answers only to the address it is bound to (any local interface address for `0.0.0.0` or `::`) and refuses hostnames other than `localhost` with `421`. Traffic is unencrypted HTTP, and the server logs a warning at startup. `/mcp` stays loopback-only, so bind to `0.0.0.0` rather than one address if agents need Hobotnica's tools.
- `--base-dir <path>` / `HOBOTNICA_HOME` — Data directory (default `~/.local/share/hobotnica`; stock `~/.t3` is rejected).
- `--no-browser` / `HOBOTNICA_NO_BROWSER` — Disable automatic browser opening.
- `--auto-bootstrap-project-from-cwd` / `HOBOTNICA_AUTO_BOOTSTRAP_PROJECT_FROM_CWD` — Register `cwd` as a project on startup when missing.
- `--log-websocket-events` (`--log-ws-events`) / `HOBOTNICA_LOG_WS_EVENTS` — Log outbound WebSocket traffic.

## Maintenance and host setup

| Command                   | Description                                                                                                     |
| ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `hobotnica doctor`        | Inspect `statev2.sqlite` size and reclaim unused disk space (`--dry-run`, `--fix`, `--base-dir`).               |
| `hobotnica browser setup` | One-time Linux host setup (AppArmor sandbox profile, shared libraries, fonts) for the headless preview browser. |

## Local releases

These commands manage built releases of the Linux user service under `<hobotnica-home>/releases`. They refuse to run against a development home. See [Linux packaging](../../packaging/linux/README.md#staged-releases) for the full flow.

| Command                                             | Description                                                                                                                                                                               |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hobotnica update stage [--from <ref-or-checkout>]` | Build a release from a Git ref (default `HEAD`) or another checkout and stage it without stopping the running server.                                                                     |
| `hobotnica update activate <sha>`                   | Stop the managed service, back up the database if migrations will run, switch to the staged release, and wait for it to serve. A failed start restores the previous release and database. |
| `hobotnica update rollback`                         | Return to the previously selected release. The database is kept unless the update ran migrations; then the pre-migration backup is restored and later changes are lost.                   |

Once a release is serving after an activation, restart, or rollback, the updater trims older files. A failed cleanup is logged and retried after the next one.

- **Database backups** in `<hobotnica-home>/backups`: keeps three, always including the one `hobotnica update rollback` needs. Copy a backup elsewhere to keep it longer.
- **Diagnostic copies** of the database replaced by a restore (`statev2.sqlite.failed-*`, beside the database): keeps the newest three. Only untouched directories carrying the updater's own marker file are removed. Copies made by older versions have no marker, so delete those yourself.
- **Unstamped baselines** (`releases/baseline-*-unstamped`, captured from a checkout build that has no build stamp): removed once no active, previous, staged, or rollback release refers to them. Staging a release also removes these.
