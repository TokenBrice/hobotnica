# CLI reference (`hobotnica`)

The `hobotnica` command runs the local server, mints launch URLs, focuses threads in the Cockpit, manages projects and threads, stages local releases, prepares the Linux headless preview browser, and compacts the SQLite database. Run `hobotnica --help` or `hobotnica <command> --help` for full flags.

See [Install Hobotnica](./install.md) for building `apps/server/dist/bin.mjs` or installing the Linux user service.

## Running and opening

| Command                                           | Description                                                                                                                                           |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hobotnica [cwd]` / `hobotnica start`             | Start a foreground server on loopback (`127.0.0.1`, default port `3873`) and open the Cockpit in your browser.                                        |
| `hobotnica serve`                                 | Start headless and print a single-use launch URL. A QR code is shown for non-loopback binds in a terminal.                                            |
| `hobotnica open [--print] [--thread <thread-id>]` | Mint a fresh single-use `#nonce=` launch URL for the running server and open it (or print it with `--print`). `--thread` opens that thread.           |
| `hobotnica focus <thread-id>`                     | Linux only: focus a thread in the local Cockpit, opening a window if needed. It talks to the running server over its owner-only `local-control.sock`. |
| `hobotnica help`                                  | Show command help.                                                                                                                                    |

Common server flags (also configurable via `HOBOTNICA_*` environment variables):

- `--port <port>` / `HOBOTNICA_PORT` — Server port (default `3873`; automatic fallback when occupied in foreground mode).
- `--host <host>` / `HOBOTNICA_HOST` — Bind address (default `127.0.0.1`; non-loopback requires `HOBOTNICA_ALLOW_NON_LOOPBACK=1`).
- `--base-dir <path>` / `HOBOTNICA_HOME` — Data directory (default `~/.local/share/hobotnica`; stock `~/.t3` is rejected).
- `--no-browser` / `HOBOTNICA_NO_BROWSER` — Disable automatic browser opening.
- `--auto-bootstrap-project-from-cwd` / `HOBOTNICA_AUTO_BOOTSTRAP_PROJECT_FROM_CWD` — Register `cwd` as a project on startup when missing.
- `--log-websocket-events` (`--log-ws-events`) / `HOBOTNICA_LOG_WS_EVENTS` — Log outbound WebSocket traffic.

## Projects and threads

| Command                                            | Description                                                                                                                                                                                                                                                                 |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hobotnica project add <path> [--title] [--track]` | Register a workspace directory as a project (unarchives if previously archived; repeat `--track <folder>` for external folders).                                                                                                                                            |
| `hobotnica project rename <project> <title>`       | Rename an active project by ID or workspace path.                                                                                                                                                                                                                           |
| `hobotnica project remove <project> [--force]`     | Remove a project (`--force` deletes its threads too).                                                                                                                                                                                                                       |
| `hobotnica thread list`                            | List threads on the running server (`--json`).                                                                                                                                                                                                                              |
| `hobotnica thread start <project> <message>`       | Launch a new thread (`--worktree <base-ref>`, `--branch`, `--title`, `--generate-title`, `--provider`, `--model`, `--option`, `--output-schema <file>`, `--wait`, `--json`; pass `-` to read stdin). See [Host scripts](./outside-agents.md#host-scripts-hobotnica-thread). |
| `hobotnica thread send <thread-id> <message>`      | Send a follow-up message to an existing thread (`--output-schema <file>`, `--wait`, `--json`, `-` for stdin).                                                                                                                                                               |
| `hobotnica thread show <thread-id>`                | Inspect a thread's metadata and recent messages (`--messages <n>`, default `10`; `--json`).                                                                                                                                                                                 |
| `hobotnica thread open <thread-id>`                | Same as `hobotnica focus`: focus the thread in the local Cockpit.                                                                                                                                                                                                           |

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
| `hobotnica update rollback`                         | Return to the previously selected release and restore its pre-migration database backup.                                                                                                  |
