# Security

Report security vulnerabilities privately via **GitHub Security Advisories** (the repository's **Security -> Advisories -> Report a vulnerability** flow). Please do not disclose vulnerabilities in public issues or pull requests until a fix has shipped. See [`.github/SECURITY.md`](.github/SECURITY.md) for disclosure expectations.

The rest of this document defines Hobotnica's threat model, trust boundaries, enforcement locations, and audit rules for maintainers and contributors. See [`docs/internals/04_environment-auth.md`](docs/internals/04_environment-auth.md) for auth mechanics, [`08_mcp-tools.md`](docs/internals/08_mcp-tools.md) for MCP tool authoring, and [`10_workspaces-verification.md`](docs/internals/10_workspaces-verification.md) for worktree mechanics. This file owns the trust model; those docs link here instead of restating it.

## Threat model

Hobotnica is a **local-first** server running as an OS user, bound strictly to loopback (`127.0.0.1`, default port `3873`) unless the operator explicitly opts in with `HOBOTNICA_ALLOW_NON_LOOPBACK=1`.

It is **not a sandbox**: it intentionally launches coding agents (every driver in `BUILT_IN_DRIVERS`: Codex, Claude Code, Antigravity, Grok, DeepSeek, and ACP providers) and interactive terminals with that OS user's filesystem and shell privileges. Security in Hobotnica is about:

- preventing unauthenticated or cross-origin callers on the machine or browser from obtaining a session,
- enforcing credential, scope, runtime-mode, and subagent boundaries on HTTP, WebSocket, and `/mcp` endpoints,
- preventing untrusted agent/Markdown/HTML output from executing scripts or loading remote images in the cockpit origin,
- keeping the native Linux/Wayland Tauri v2 desktop shell (`hobotnica-desktop`), which refuses any non-loopback or `https://` server URL, confined to the configured loopback scheme/port (allowing loopback host aliases `127.0.0.1`, `localhost`, and `[::1]` plus local fallback pages, with popup windows denied) with isolated `0700` WebKitGTK storage (`<HOBOTNICA_HOME>/desktop-webview`), `withGlobalTauri: false`, no IPC permissions for the fallback page, and an `http`/`https`/`mailto`-only `xdg-open` allowlist gated on main-frame user gestures,
- keeping local secrets, signed assets, and bridge tokens confined, and
- maintaining hard isolation from stock `~/.t3` and zero unrequested outbound calls.

## Principals

| Principal                                                                | How it gets in                                                                              | What it may do                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unauthenticated loopback caller                                          | Loopback HTTP (`127.0.0.1` / `localhost` / `[::1]`)                                         | Read public auth descriptor/session status (`GET /api/auth/session`) and exchange a valid single-use `#nonce=` launch URL or owner token for a session. On native Linux, loopback-only servers verify the TCP peer UID before the exchange.                                                                                                                                                     |
| Authenticated local client (cockpit browser or CLI)                      | Single-use launch nonce (`5m` TTL) -> HttpOnly session cookie, or `0600` owner bearer token | Full access to the local Hobotnica environment (equivalent to the OS user running the server), including the authenticated loopback portrait proxy (`/api/claudeville/status`, `/api/claudeville/portrait`).                                                                                                                                                                                    |
| Desktop shell (`hobotnica-desktop`)                                      | Native Linux/Wayland Tauri v2 shell loading the local loopback origin                       | Renders the cockpit in an isolated `0700` WebKitGTK data dir (`<HOBOTNICA_HOME>/desktop-webview`) with `withGlobalTauri: false` (zero JS->Rust IPC), navigation restricted to the configured loopback scheme/port (`127.0.0.1`/`localhost`/`[::1]`) and local fallback pages, popup windows denied, and an `http`/`https`/`mailto`-only `xdg-open` allowlist gated on main-frame user gestures. |
| Agent running inside a thread (`/mcp`)                                   | Per-thread bearer credential issued by `McpSessionRegistry`                                 | Call `/mcp` tools allowed by its capabilities, runtime-mode ceiling, live-caller check, and subagent policy (`hiddenFromSubagents`). Rejected on all non-`/mcp` routes.                                                                                                                                                                                                                         |
| Signed asset URL                                                         | Minted via authenticated `/api/assets/` flow                                                | Read one specific file pinned by device/inode identity until expiration.                                                                                                                                                                                                                                                                                                                        |
| ClaudeVille bridge peer (optional)                                       | Loopback-only HTTP + `0600` shared bearer token (`secrets/claudeville-bridge-token`)        | Exchange telemetry and trigger cockpit focus on loopback only. Upstream portrait reads (`/api/portrait*`) are loopback-only unauthenticated GETs and never carry the bridge token.                                                                                                                                                                                                              |
| Untrusted rendered content (Markdown, HTML renders, SVGs, preview pages) | Rendered in cockpit                                                                         | Must never execute script in the cockpit origin, break out of its iframe sandbox (`allow-same-origin` is forbidden), or load remote `http(s)://` images from Markdown.                                                                                                                                                                                                                          |

On Linux, `POST /api/auth/session` streams `/proc/net/tcp` and `/proc/net/tcp6` to verify
that the connecting TCP socket belongs to the server's UID **before** consuming a launch
nonce or checking an owner token. A missing or unverifiable peer fails closed. This check
is skipped with `HOBOTNICA_ALLOW_NON_LOOPBACK=1` and on WSL, where Windows browser
connections can arrive through a root-owned relay or have no matching Linux socket.

`hobotnica-open.sh` passes the launch URL to Node over stdin when adding a thread to the
fragment. Chrome receives the HTTP URL directly in `--app` so its `WM_CLASS` and Wayland
app ID remain stable for Hyprland. `xdg-open` and macOS `open` also receive the HTTP(S)
URL directly. This preserves `x-scheme-handler/http` routing on Linux and lets Snap and
Flatpak browsers open the URL without reading a private file. These arguments include
the single-use `#nonce=` fragment. Windows and WSL PowerShell launches read the script
containing the nonce from stdin, but the browser itself may still receive the URL in argv.

On a shared host, especially with `HOBOTNICA_ALLOW_NON_LOOPBACK=1` or WSL2, use
`hidepid=2` where supported to restrict access to other users' Linux process arguments,
or use `hobotnica-desktop` where available. The desktop shell mints its nonce over
the private control socket and keeps it out of process arguments.

Local-owner session cookies are host-scoped. Port-specific names keep each Hobotnica instance
from selecting another instance's cookie, but browsers still send cookies to other ports on
the same loopback host.

The `system.requestDrainAndRestart` and `system.cancelDrain` methods are available to
authenticated local-owner `/ws` sessions (browser cookie or owner bearer token). MCP credentials,
including delegated subagent credentials, cannot invoke them. A full-access process running as
the local OS user can read `owner-token.bin` and authenticate as the owner. Local release update commands run
from the OS CLI, and the restart path verifies both the service-managed environment flag and
systemd's MainPID before submitting a restart.

On Unix, `hobotnica open` and `hobotnica focus` send local owner
credentials over the `0600` control socket in the `0700` state directory. The socket shares
the regular HTTP Host and authentication checks. The CLI requires root- or user-owned socket
ancestors, with sticky permissions on any shared writable directory. HTTPS is the only TCP
transport for CLI owner credentials. The Linux desktop shell (`hobotnica-desktop`) opens only a
loopback `http://` origin and refuses `https://` or non-loopback targets. It verifies the socket
peer's UID and PID before reading the owner token, then sends the nonce to the runtime record's
exact advertised browser origin. HTTPS setups, such as a server behind a TLS proxy, use the
browser launcher (`HOBOTNICA_LAUNCHER=chrome`) or a browser and authenticate there.
The desktop checks paths against the lexical and resolved `.t3` directories under both
`$HOME` and the effective user's account home.

`hobotnica focus` uses only the Linux control socket. Its headless helper verifies the UID and
PID of the connected peer before the parent sends the owner token over stdin.
`POST /api/cockpit/focus` accepts owner or ClaudeVille bridge bearers, rejects all cookies,
and checks loopback and the 8 KiB body limit. Owner focus targets go only to visible
subscribers bound to an authenticated local owner WebSocket.

Operator gate runs and checkout status reads require a local owner WebSocket
session. An operator run reserves the checkout against provider startup. A PR action may auto-run an approved gate from MCP
only with the same live local full-access authority as a direct gate run.
Protected publishes bind verification to the candidate commit and populated
submodules. Forge-generated reverts are refused when PR creation requires
verification. If a branch moves around PR creation, the result preserves the
created PR identity and reports the head discrepancy or missing confirmation.
Protected merges require an immediate forge mutation with an atomic head comparison.

Below Full access, thread MCP callers need recorded approval for push hooks from an adapter
that displays Hobotnica's approval request. If the adapter cannot display that request,
consent is unavailable. Hobotnica skips the client prompt and keeps hooks off. An unsolicited
client acceptance remains unconfirmed and cannot enable hooks.

## Managed worktree mutations

`hobotnica_worktree_cleanup` requires a live local Full access / Default caller with the
worktree capability and an app-owned child. Cleanup requires an exclusive managed
checkout, an idle child, and clean, unlocked Git worktrees with verified administrative
back-pointers. A paused or active task on the parent prevents cleanup of that child.
Cleanup checks same-UID process working directories through Linux `/proc` and keeps
the checkout when process quiescence is unavailable or cannot be verified. A `/proc`
entry the server cannot inspect (an unreadable entry, or a same-UID entry whose `cwd`
is unreadable: a non-dumpable daemon or privileged helper) counts as not ours, because
every process Hobotnica spawns is a plain dumpable child whose entry and working
directory the server can read. Every other probe error still keeps the checkout.
Before any removal it proves the branch's work is on an independent ref: the recorded or
current integration ref, the parent thread's branch, or the source checkout's branch. The
work counts by ancestry, or by patch plus an exact tree-equivalence merge check against the
target tip so whitespace changes and reverted landings still refuse. If no local ref proves it,
cleanup fetches the remote default branch once. Untracked files, nested repositories or
worktrees, and unknown git-ignored files keep the checkout; only known generated dependency or
setup artifacts are removed unless the project's worktree rules keep any local files.
Cleanup skips project teardown commands. Optional branch deletion requires a recorded
creation proof and compares the inspected commit when deleting the ref.

Cleanup records a durable pending fence before touching disk. Send, provider startup,
and launch preparation read the fence under their workspace reservation before
recreating anything. Cleanup retains the task-folder record until removals are
reconciled, so an interrupted cleanup can resume using the original checkout records.
A completed request ID replays the stored result, including a refusal to remove a checkout.
A wave or task id batch cleans only the caller's own children, one at a time, with one receipt per
child, and rechecks the caller's authority before each receipt.

MCP `localPaths` can read named, recorded checkouts belonging to the caller's task folder. The folder must still match its stored
canonical root within the managed worktrees directory. Both the named and resolved
file path must stay within an allowed checkout, and other managed worktrees remain excluded.

## Secret requests

Literal answers stay out of orchestration events, diagnostic errors, traces, logs, and MCP
captures. The server accepts only literal values and rejects an answer that names a secret
provider. Multi-field writes use distinct HMAC handles bound to a durable answer
generation, thread, and project. Only a committed generation can be returned, and replay
requires every field handle to remain live. Thread settlement rechecks its generation under
the same lock used for answer storage, consumption, and expiry before revoking handles and files.

## Legacy secret provider references

Secret providers were removed, but a `settings.json` from an older build can still hold a
secret provider reference in a credential field or a provider instance's environment. The
server never reads one and never substitutes an inherited credential for it: an enabled
provider instance holding a reference stays unavailable, a text generator fails its request,
and GitHub refuses the host rather than falling back to `gh` or `GH_TOKEN`. The reference
stays in the file until the user enters a value in Settings.

## Delegated wave controls

An agent can stop its own wave only after the server checks the caller's runtime and interaction
modes against the affected descendants and the resolved modes of unlaunched seats. Deferred stop
effects retain that authority limit and recheck a paused child's modes under its lock before
committing cancellation. Mode-limited wave stops refuse descendants recorded in a linked
environment before linked environments were removed, because the local server cannot establish
authority over their modes. A seat cannot read its sibling seats' results. Batch and wave
inspection preserve completion delivery.

## Environment targets

MCP tools act only in this environment. No top-level tool takes an `environmentId`, and `/mcp`
refuses any argument a tool does not advertise, so a call that names another environment fails
instead of running here. `delegate_task` and `delegate_wave` refuse a foreign
`target.environmentId`. Threads a linked environment started before linked environments were
removed keep their `linkOrigin` fence.

## Delegated history

With `contextMode: "fork_latest_stable"`, delegation pins completed history before the
requesting run. Waves use the same pin for delayed seats. The server
revalidates every ancestor segment against rollback and started `/clear` boundaries
before submitting a handoff. If the history changes during a Codex capacity retry, the
server replaces the native session before resubmitting the brief. A child without eligible
history starts from its brief.

Delegated history uses portable handoffs. It includes finalized user and assistant text,
settled plan Markdown, and file paths after redacting credentials, secret references, and
materialized secret paths. Command I/O, tool payloads, runtime
requests, attachments, and raw errors are excluded before handoff budgeting and recovery
references are calculated. Timeline reads, search, and message lookup see the same filtered
history. Inherited Markdown media is authorized against the redacted message and the source
thread's roots, including when the child has its own worktree.

## Deferred ACP MCP discovery

Search activation lives in the authenticated provider credential and is cleared when that
credential is revoked. A new credential starts with a fresh list, including after restart.
The server checks discovery permissions on each list and checks tool permissions on each call.
List-change notifications are sent only on the authenticated search response that grew the list.

By owner decision, Grok, DeepSeek and GLM (through the ACP registry) use a fixed list plus the
`tool_search` and `tool_call` proxy by default. Other ACP agents, Antigravity included, list every
tool. The proxy changes what is listed, never what is allowed:

- `tool_call` exists only for in-thread requests that ask for the proxy mode. For any other caller it
  is not found.
- It dispatches through the MCP server as a call to the named tool. That call meets the target's
  visibility rule, exact argument schema, `McpToolAccess` declaration, read-only workspace check and
  approvals. It has no permissions of its own and grants none.
- It refuses to run `tool_call` or `tool_search`. A hidden or unknown target is not found.
- An approval card for `tool_call` names the target tool. Wherever the agent can approve a call once,
  "always allow" is dropped: agents store it by tool name, so it would cover every proxied tool.
- A client that cannot show an approval prompt gets a refusal from tools that need one.

## Full-history MCP search

The extended activity index uses a default-deny field allowlist. It stores bounded settled
plans, todo steps, file paths, recognized failure codes and classes, and generated command status
and exit-code text. Raw command input and output, provider diagnostics, reasoning, tool payloads,
question cards, and attachment data stay outside the index. The subagent index holds finalized
assistant and user-authored messages from locally attributed child threads.

Extended search filters authorized live threads and runs before selecting hits. A thread credential
can search its own thread and local descendants. Project-wide extended search requires a verified
local owner bearer. Dirty indexes are suppressed until reset after interrupted compaction.

## Local MCP file inputs

Below full access, HTML preview and publishing may read HTML and local images within the
calling provider's workspace. Attachment sends may copy regular files from the calling
thread's checkout or its own preview artifact directory. The destination's roots grant no
source-file access. A caller's enclosing checkout grants no access to other checkouts under a
managed worktree directory. The server checks canonical containment and rejects multiple links on
the open descriptor. External clients can still prepare and discard uploads they own.

Below full access, preview uploads must come from the caller's checkout, excluding other
managed worktrees. Every mode rejects server-internal and stock `~/.t3` paths and requires
regular files with a single hard link to prevent aliases to protected files. Playwright receives
bytes from validated file descriptors (under 50 MiB total). External preview hosts cannot
receive uploads.

## DeepSeek ACP pools

DeepSeek instances use private homes and separate shared processes for Supervised, Full access,
and delegated read-only sessions. A pooled process starts in a neutral owner-only directory. It uses
the DSH home when that path is outside Git and a private runtime directory otherwise. Each logical
ACP session supplies its own workspace and receives only its own MCP bearer
over an HTTP authorization header. Thread credentials stay out of the pooled process environment.

The runtime overlay and policy plugin are atomically installed as `0600` files in a verified
`0700` directory. DSH uses a private copy of the home credentials file with `DEEPSEEK_API_KEY`
removed so the configured instance key takes precedence. The ACP plugin depends on the policy
service at startup. In Supervised sessions,
the pre-execution hook requires approval outside its explicit allowlist, and a tool guard denies
unintercepted calls outside that list. The server requires confirmation on FD 3 before using the
slot and before admitting each session. The plugin reapplies and confirms the pool's actual preset,
sandbox, and approval policy for every new or resumed session.

Optional DeepSeek token accounting uses the same local FD 3 pipe. The plugin keeps the slot
incarnation in memory and writes only prompt, session and turn identifiers, counters, and an
end-reason kind. It correlates the newly claimed inbox message and uses the ACP response boundary
to account for every native turn in the prompt. Agent bash subprocesses do not inherit FD 3.
Malformed usage frames cannot satisfy policy admission.

Read-only delegates can run shell commands without approval and have network access. On Linux,
DSH's `bwrap` read-only profile confines local filesystem writes. Hobotnica also denies write-capable
MCP tools for read-only runs and credentials.
The overlay disables DSH's `session-log-deepseek` upload plugin. Local JSONL history remains available
for session resume.
The binary and operator-configured DSH home are within the server user's trust boundary.

## GLM ACP permissions

glm-acp-agent always runs in its `default` mode, so every edit and command reaches Hobotnica's ACP
client policy as a permission request. Its own bypass modes are never forwarded, and `auto` is not offered.

## Interactive HTML boards

- Inline and A/B compare frames use the same opaque-origin `allow-scripts allow-forms` sandbox. The frame bootstraps accept host messages only when `e.source === window.parent`, keeping sibling frames from changing each other's theme or selections. HTML render theme values reject CSS `url(` functions, including case and spacing variants. They also reject CSS escapes and comments.
- The Cockpit binds a `MessageChannel` port to the initial document for each host-initiated load and checks that the document is alive. Unexpected navigation revokes the port and resets live board readiness and selection. Restores send only item IDs and states over the document-bound bridge.
- Board labels and notes are untrusted render-authored text. The Cockpit disables feedback actions for 500 ms after selection changes and requires an explicit host button click against the displayed selection. Feedback quotes fence render-authored text and label its provenance. Operator notes remain outside that quote.

Each HTML preview gets a single-use Chromium process tree launched through Playwright, separate
from the preview automation browser, with a private temporary profile and an isolated browser
context. A prewarmed spare contains only a blank page and runs with a dead proxy. There is no
loopback SOCKS listener or TCP backlog while it is idle. The capture starts its own loopback
listener after claim and configures the isolated context to use it. The proxy blocks local
network destinations, including resolved addresses, and also covers service workers and popups,
which Playwright request routing misses. A CDP `Fetch` session serves the page and blocks
main-frame navigations. The browser, proxy, and profile are retired after the capture.

## Local media in Cockpit Markdown

The authenticated Cockpit mints `markdown-media` URLs only for a persisted, finalized
assistant message. Inherited messages use the source thread's workspace, active task-folder
worktrees, screenshot directory, and any Antigravity conversation artifact (`brain/<sessionId>`)
directories recorded for that source thread (including detached native subagents listed under
`<brain>/<sessionId>/.system_generated/subagents/`, while excluding `.system_generated/` itself).
The screenshot directory name hashes the exact authenticated thread ID. Legacy flat screenshots,
other threads' screenshot directories, and other conversations' Antigravity brain directories are
excluded.

The server checks canonical containment, a single hard link, and matching file extension and
magic bytes for raster images; audio and video files are not minted as inline `markdown-media`
assets. Signed URLs pin the exact file, device, inode,
revision, and validated MIME type. The server rechecks the link count and revision on the open
descriptor before serving a full or ranged response. The Cockpit leaves quoted Markdown,
user messages, plans, and tool output in the ordinary sanitizer path.

## Personal Linux workstation integrations

- **Linux launchers** `hobotnica.sh` and `hobotnica-open.sh` reject stock `.t3` paths under
  both `$HOME` and the OS account home. Both refuse to launch if they cannot canonicalize paths.
- **ClaudeVille authenticated POSTs** on Linux require the reverse established TCP
  tuple of the connected loopback socket in `/proc/net/tcp` or `/proc/net/tcp6`
  to belong to Hobotnica's UID before any HTTP bytes are sent. If verification
  fails, Hobotnica closes the socket. Each table is read asynchronously with a 4 MiB cap.
  IPv4 verification also works on hosts without `/proc/net/tcp6`. POST acknowledgements are capped at 64 KiB
  on all platforms.
- **Wayland presence and desktop notifications** are independently opt-in
  (`waylandPresence` for the status file; `desktopNotifications` defaults to `off`).
  The active-window check is read-only.
  Desktop alerts use an argv-only `notify-send` call with a fixed Hobotnica app
  name and desktop-entry hint. The icon is selected from local installed or
  Cockpit assets after rejecting paths into stock `~/.t3`, with a fixed theme-name
  fallback. Alert text is bounded, control- and bidi-stripped, and Pango-escaped.
  A focused Hobotnica window
  suppresses the alert. An Open action is dispatched through the absolute local
  launcher after checking that the request is still pending. The private status file includes
  the ID of the oldest thread needing attention. Hobotnica
  requires an owner-only `0700` runtime directory, rejects symlink directories,
  and checks the presence paths against the stock `~/.t3` boundary before writing.
  It creates a private `0600` temporary file using
  `O_CREAT | O_EXCL | O_NOFOLLOW` and atomically renames it to
  `$XDG_RUNTIME_DIR/hobotnica/status-<hash>.json`. Only a managed instance with
  `HOBOTNICA_SERVICE_MANAGED=1` maintains the stable `status.json` symlink. A
  development server with a Vite URL skips the stable link even if it inherits that flag.
- **Caelestia theme sync** watches the parent directory so atomic scheme-file
  replacements are observed, and reattaches when the scheme directory is replaced.
  It opens the scheme with `O_NOFOLLOW`, requires a
  regular file owned by the server's uid, and caps the scheme data at 64 KiB.
  Invalid, unsafe, non-dark, or unreadable palettes and palettes that fail WCAG AA
  contrast checks fall back to Nightrunner. Only normalized CSS color values reach
  the client. The desktop startup color is persisted via atomic rename in a
  `0600` `$HOBOTNICA_HOME/theme-bg` file. The desktop accepts a regular,
  non-symlink file containing exactly one lowercase RGB hex color.
- **Dictation** accepts loopback POSTs without cookies. The server creates the
  shared `0600` `dictation-bridge-token` when either Voice Mode or external
  dictation is enabled and validates the file on every request. A token holder
  can control microphone capture through `/api/integrations/dictation/control`
  (8 KiB limit) only while Voice Mode is enabled. The separate external
  dictation opt-in gates `/api/integrations/dictation/draft` (32 KiB limit).
  Drafts go to one visible, authenticated local-owner cockpit window and
  cannot request submission. Only a user action in Cockpit can queue a send.
  A local owner WebSocket may stop, cancel or skip cleanup for a CLI recording
  by its exact capture ID. WebSocket recordings stay scoped to the initiating
  connection. Neither endpoint is exposed through MCP.
  Speech recognition is loopback-only. Optional transcript cleanup requires
  recorded consent and a selected model. Only that selection receives the
  transcript, draft context and spelling hints, with no fallback provider.
- **GitHobotnica drafts** enter through loopback-only
  `POST /api/integrations/githobotnica/draft`. It rejects cookies even alongside
  a bearer and checks the dedicated `0600` `githobotnica-bridge-token` with the same
  private-file reader used by ClaudeVille and a timing-safe comparison. The body
  cap is 64 KiB. Worktree paths with control or format characters are rejected.
  An exact thread id must identify an eligible thread. A canonical
  worktree match can yield one thread or a chooser listing all matches. Archived,
  deleted, and fenced threads are excluded. PR comments are always flagged as
  untrusted external draft content for review before submission.

## In-scope vulnerabilities

A real security finding crosses one of these boundaries:

1. **Authentication or launch bypass.** Reaching a protected HTTP, WebSocket, or `/mcp` route without a valid credential; replaying a single-use launch nonce; bypassing `LoopbackGuard` `Host`, `Origin`, or peer-address checks.
2. **MCP scope, mode, or subagent escalation.** Calling an MCP tool without its declared access check in `McpToolAccess`; a browser cookie or browser `Origin` being accepted on `/mcp`; a delegated subagent invoking a `hiddenFromSubagents` tool or exceeding its parent's runtime-mode ceiling or `linkOrigin`. Resuming a capped task also enforces the runtime and interaction modes recorded when the capped attempt started.
3. **Revocation failure.** A revoked browser session or revoked MCP thread credential continuing to authenticate. (Documented exception: short-lived signed asset URLs remain valid until expiry.) Persisted browser sessions survive server restarts and owner-token rotation for up to 30 days, unless you log out or delete `secrets/sessions.json` while the server is stopped.
4. **Credential or secret exposure.** Owner tokens, session tokens, MCP credentials, provider secrets, or the ClaudeVille bridge token leaking into logs, traces, error responses, query strings (outside explicit single-use launch handoff), or world-readable files.
5. **Cockpit XSS, sandbox escape, or remote Markdown image loading.** Untrusted Markdown, SVG, favicon, or HTML render content running JavaScript in the cockpit's origin or gaining `allow-same-origin` access; or rendered Markdown loading remote `http(s)://` `<img src>` URLs (`isSafeCockpitImageSrc` in `apps/cockpit/src/markdown/sanitizeHtml.ts` blocks all remote `http(s)://` image URLs, permitting only minted `/api/assets/*` URLs and safe base64 raster data URIs).
6. **Filesystem write escape or symlink attack.** Workspace writes escaping workspace path rules, or symlink traversal bypassing `0600` secret/bridge token file validation.
7. **`~/.t3` isolation or zero-phone-home breach.** State, SQLite, or secrets resolving into stock `~/.t3` (or hardlinking to it), or production code making unrequested outbound requests to upstream/external telemetry or manifest hosts.
8. **Desktop shell boundary escape.** Exposing Tauri JS->Rust IPC to the cockpit origin, navigating the `hobotnica-desktop` webview outside the configured loopback scheme/port allowlist or local fallback pages, bypassing the `http`/`https`/`mailto` external URL scheme allowlist, or writing `desktop-webview` data into stock `~/.t3`.

Logout invalidates the browser session in memory before rewriting the persisted session file.
If persistence fails, the server returns an error and keeps the cookie so the browser can retry.
Until the rewrite succeeds, a restart can reload the revoked session from the last saved file.

## Out of scope / intended behavior

- **Full-access agents and terminals.** An authenticated local session or full-access agent intentionally has the OS user's filesystem and shell capabilities. Prompt injection that stays within the agent's granted runtime mode is a provider/model concern; bypassing Hobotnica's runtime-mode or subagent ceiling is in scope.
- **Same-OS-user local attacker.** An attacker already executing arbitrary code as the same OS user already owns the user's files, provider credentials, and `HOBOTNICA_HOME`. Another OS account on a multi-user machine is in scope if file permissions (`0700` state dir, `0600` secrets) fail to protect it.
- **Operator-chosen configuration.** Explicitly setting `HOBOTNICA_ALLOW_NON_LOOPBACK=1` or configuring custom provider binaries/arguments is an operator choice.

## Where enforcement lives

- **Local auth, sessions & owner control socket:** [`apps/server/src/security/LocalAuth.ts`](apps/server/src/security/LocalAuth.ts), [`apps/server/src/security/localAuthHttp.ts`](apps/server/src/security/localAuthHttp.ts), [`apps/server/src/security/ServerSecretStore.ts`](apps/server/src/security/ServerSecretStore.ts), [`apps/server/src/security/serverInternalPaths.ts`](apps/server/src/security/serverInternalPaths.ts), [`apps/server/src/cli/runningServer.ts`](apps/server/src/cli/runningServer.ts), [`apps/desktop/focus-peer/src/lib.rs`](apps/desktop/focus-peer/src/lib.rs), [`apps/desktop/src/local_server.rs`](apps/desktop/src/local_server.rs)
- **Loopback, Host, & Origin guard:** [`apps/server/src/security/LoopbackGuard.ts`](apps/server/src/security/LoopbackGuard.ts)
- **Zero phone-home gate:** [`apps/server/src/security/noPhoneHome.test.ts`](apps/server/src/security/noPhoneHome.test.ts)
- **MCP auth, scopes, exposure, elicitation & subagent policy:** [`apps/server/src/mcp/McpHttpServer.ts`](apps/server/src/mcp/McpHttpServer.ts), [`apps/server/src/mcp/McpSessionRegistry.ts`](apps/server/src/mcp/McpSessionRegistry.ts), [`apps/server/src/mcp/McpToolAccess.ts`](apps/server/src/mcp/McpToolAccess.ts), [`apps/server/src/mcp/McpInvocationContext.ts`](apps/server/src/mcp/McpInvocationContext.ts), [`apps/server/src/mcp/McpToolExposure.ts`](apps/server/src/mcp/McpToolExposure.ts), [`apps/server/src/mcp/McpClientInput.ts`](apps/server/src/mcp/McpClientInput.ts), [`apps/server/src/mcp/threadAccess.ts`](apps/server/src/mcp/threadAccess.ts), [`apps/server/src/mcp/linkOrigin.ts`](apps/server/src/mcp/linkOrigin.ts) ([authoring rules](docs/internals/08_mcp-tools.md))
- **Worktree mutations:** [`apps/server/src/workspace/TaskFolders.ts`](apps/server/src/workspace/TaskFolders.ts), [`apps/server/src/mcp/toolkits/worktree/handlers.ts`](apps/server/src/mcp/toolkits/worktree/handlers.ts)
- **Secret requests:** [`apps/server/src/secrets/SecretRequests.ts`](apps/server/src/secrets/SecretRequests.ts)
- **Full-history search index:** [`apps/server/src/orchestration-v2/extendedSearchIndex.ts`](apps/server/src/orchestration-v2/extendedSearchIndex.ts)
- **Signed assets, Markdown media & workspace paths:** [`apps/server/src/assets/AssetAccess.ts`](apps/server/src/assets/AssetAccess.ts), [`apps/server/src/assets/AssetSigner.ts`](apps/server/src/assets/AssetSigner.ts), [`apps/server/src/assets/MarkdownMedia.ts`](apps/server/src/assets/MarkdownMedia.ts), [`apps/server/src/workspace/WorkspacePaths.ts`](apps/server/src/workspace/WorkspacePaths.ts)
- **HTML preview browser:** [`apps/server/src/preview/PreviewBrowser.ts`](apps/server/src/preview/PreviewBrowser.ts), [`apps/server/src/mcp/PreviewAutomationBroker.ts`](apps/server/src/mcp/PreviewAutomationBroker.ts)
- **Provider isolation:** DeepSeek pools in [`packages/provider-deepseek/src/server/admission.ts`](packages/provider-deepseek/src/server/admission.ts), [`packages/provider-deepseek/src/server/overlays.ts`](packages/provider-deepseek/src/server/overlays.ts)
- **ClaudeVille bridge, portrait proxy, Hyprland focus & workstation integrations:** [`apps/server/src/bridge/ClaudeVilleBridge.ts`](apps/server/src/bridge/ClaudeVilleBridge.ts), [`apps/server/src/bridge/claudeVilleProtocol.ts`](apps/server/src/bridge/claudeVilleProtocol.ts), [`apps/server/src/bridge/loopbackPeerUid.ts`](apps/server/src/bridge/loopbackPeerUid.ts), [`apps/server/src/bridge/HyprlandFocus.ts`](apps/server/src/bridge/HyprlandFocus.ts), [`apps/server/src/bridge/WaylandPresenceService.ts`](apps/server/src/bridge/WaylandPresenceService.ts), [`apps/server/src/bridge/ThemeSyncService.ts`](apps/server/src/bridge/ThemeSyncService.ts), [`apps/server/src/bridge/GitHobotnicaDraft.ts`](apps/server/src/bridge/GitHobotnicaDraft.ts), [`apps/server/src/bridge/DictationDraft.ts`](apps/server/src/bridge/DictationDraft.ts), [`apps/server/src/bridge/draftBridge.ts`](apps/server/src/bridge/draftBridge.ts), [`apps/server/src/http.ts`](apps/server/src/http.ts)
- **Cockpit sanitization, CSP & iframe discipline:** [`apps/cockpit/src/markdown/sanitizeHtml.ts`](apps/cockpit/src/markdown/sanitizeHtml.ts), [`apps/cockpit/src/components/HtmlRenderFrame.tsx`](apps/cockpit/src/components/HtmlRenderFrame.tsx), [`apps/cockpit/src/styles/cssAudit.test.ts`](apps/cockpit/src/styles/cssAudit.test.ts), [`apps/server/src/http.ts`](apps/server/src/http.ts) (SPA and asset CSP headers)
- **Desktop shell (`apps/desktop`):** [`apps/desktop/src/main.rs`](apps/desktop/src/main.rs), [`apps/desktop/src/config.rs`](apps/desktop/src/config.rs), [`apps/desktop/src/navigation.rs`](apps/desktop/src/navigation.rs), [`apps/desktop/src/webview.rs`](apps/desktop/src/webview.rs), [`apps/desktop/tauri.conf.json`](apps/desktop/tauri.conf.json), [`apps/desktop/capabilities/default.json`](apps/desktop/capabilities/default.json)
- **Stock `~/.t3` isolation:** [`packages/shared/src/devHome.ts`](packages/shared/src/devHome.ts), [`apps/server/src/config.ts`](apps/server/src/config.ts), [`apps/desktop/src/config.rs`](apps/desktop/src/config.rs), [`packaging/linux/install-user-service.sh`](packaging/linux/install-user-service.sh), [`packaging/linux/hobotnica-open.sh`](packaging/linux/hobotnica-open.sh)

## Auditing and proving findings

- State the precondition and actor first (for example, unauthenticated loopback caller vs. delegated subagent vs. untrusted Markdown).
- Prove findings with a minimal failing test at the lowest layer (see [`AGENTS.md`](AGENTS.md#verifying-changes)). Never run proof-of-concept scripts against `~/.local/share/hobotnica` or `~/.t3`.
- When a security boundary changes, update this file in the same pull request.
