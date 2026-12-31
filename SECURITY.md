# Security

Report security vulnerabilities privately via **GitHub Security Advisories** (**Security -> Advisories -> Report a vulnerability**). Do not disclose them in public issues or pull requests until a fix has shipped. Disclosure expectations are in [`.github/SECURITY.md`](.github/SECURITY.md).

This file owns Hobotnica's trust model. Mechanics live in the internal docs for [auth](docs/internals/04_environment-auth.md), [MCP tools](docs/internals/08_mcp-tools.md), and [worktrees](docs/internals/10_workspaces-verification.md), which link here instead of restating it.

## Boundary index

Read [Principals](#principals), then only the boundary you are changing:

- [Auth and loopback](#auth-and-loopback): sessions, owner token, control socket, launch nonces
- [Signed assets](#signed-assets) and [Markdown media](#local-media-in-cockpit-markdown)
- [MCP boundaries](#mcp-boundaries): [Chief of Staff threads](#chief-of-staff-threads), [worktree mutations](#managed-worktree-mutations), [secrets](#secret-requests), [waves](#delegated-wave-controls), [history](#delegated-history), [search](#full-history-mcp-search), [file inputs](#local-mcp-file-inputs)
- [Provider processes](#provider-processes): DeepSeek pools, GLM permissions
- [Preview and bridge](#preview-and-bridge): HTML boards and capture, [Linux integrations](#personal-linux-workstation-integrations)
- [In-scope vulnerabilities](#in-scope-vulnerabilities) and [enforcement files](#where-enforcement-lives)

## Threat model

Hobotnica is a **local-first** server running as an OS user, bound strictly to loopback (`127.0.0.1`, default port `3873`) unless the operator explicitly opts in with `HOBOTNICA_ALLOW_NON_LOOPBACK=1`.

It is **not a sandbox**: it intentionally launches coding agents (every driver in `BUILT_IN_DRIVERS`) and interactive terminals with that OS user's filesystem and shell privileges. Its security goals are:

- preventing unauthenticated or cross-origin callers on the machine or browser from obtaining a session,
- enforcing credential, runtime-mode, and subagent boundaries on HTTP, WebSocket, and `/mcp` endpoints,
- preventing untrusted agent/Markdown/HTML output from executing scripts or loading remote images in the cockpit origin,
- confining the desktop shell, local secrets, signed assets, and bridge tokens, and
- maintaining hard isolation from stock `~/.t3` and zero unrequested outbound calls.

## Principals

- **Unauthenticated loopback caller** (HTTP on `127.0.0.1`, `localhost`, or `[::1]`): may read the public auth descriptor and session status (`GET /api/auth/session`), and exchange a valid single-use `#nonce=` launch URL or owner token for a session.
- **Authenticated local client** (cockpit browser or CLI): uses an HttpOnly session cookie from a single-use launch nonce (5 minute TTL), or the `0600` owner bearer token. Either one is the local owner, with full access as the server's OS user, including the loopback portrait proxy (`/api/claudeville/status`, `/api/claudeville/portrait`). Local sessions have no narrower scopes: a protected route answers `401` without a valid credential.
- **Desktop shell** (`hobotnica-desktop`, native Linux/Wayland Tauri v2): renders the cockpit in an isolated `0700` WebKitGTK data directory (`<HOBOTNICA_HOME>/desktop-webview`) with `withGlobalTauri: false`, zero JS->Rust IPC, and no IPC permissions for the fallback page. It refuses `https://` or non-loopback server URLs. Navigation stays on the configured loopback scheme and port (`127.0.0.1`, `localhost`, `[::1]`) and local fallback pages, popup windows are denied, and `xdg-open` accepts only `http`, `https`, and `mailto` from main-frame user gestures.
- **Agent inside a thread** (`/mcp`): uses a per-thread bearer credential from `McpSessionRegistry` to call the `/mcp` tools its capabilities, runtime-mode ceiling, live-caller check, and subagent policy (`hiddenFromSubagents`) allow. Rejected on every other route.
- **Chief of Staff thread** (`/mcp`): an agent thread the local owner gave the `project` or `global` role. It keeps that thread's credential and limits, and may also start top-level threads [within its launch scope](#chief-of-staff-threads).
- **Outside MCP client** (`/mcp`): uses the owner bearer token, so it holds the local owner's full authority.
- **Signed asset URL** (minted by the authenticated `/api/assets/` flow): reads one file pinned by device/inode identity until expiry. A workspace HTML page's URL also serves [its folder subtree](#signed-assets).
- **ClaudeVille bridge peer** (optional; loopback HTTP plus the `0600` `secrets/claudeville-bridge-token`): exchanges telemetry and triggers cockpit focus on loopback only. Upstream portrait reads (`/api/portrait*`) are loopback-only unauthenticated GETs verified by peer UID on Linux (never carrying the bridge token).
- **Untrusted rendered content** (Markdown, HTML renders, SVGs, preview pages): must never execute script in the cockpit origin, break out of its iframe sandbox (`allow-same-origin` is forbidden), or load remote `http(s)://` images from Markdown.

## Auth and loopback

`/mcp`, `/api/cockpit/focus`, and the bridge routes accept only loopback peers, even with `HOBOTNICA_ALLOW_NON_LOOPBACK=1`. `LoopbackGuard` matches `/mcp` and `/ws` with the HTTP router's own normalized path matcher, and `/mcp` rechecks the loopback guard on the matched route so alternate path spellings cannot bypass peer, `Origin`, or cookie checks. Binding to a non-default `127.0.0.0/8` IP admits only that actively-bound loopback literal in `Host` and `Origin` (shared with CORS), never arbitrary hostnames.

On Linux, `POST /api/auth/session` streams `/proc/net/tcp` and `/proc/net/tcp6` to verify that the connecting TCP socket belongs to the server's UID **before** consuming a launch nonce or checking an owner token. A missing or unverifiable peer fails closed. This check is skipped with `HOBOTNICA_ALLOW_NON_LOOPBACK=1` and on WSL, where a Windows browser may have no matching Linux socket.

`hobotnica-open.sh` passes the launch URL to Node over stdin when adding a thread to the fragment. Browsers still receive the URL, with its single-use `#nonce=` fragment, in argv, because Chrome's `--app` and OS URL handlers need it there. Windows and WSL launches read only the PowerShell script from stdin. On a shared host, use `hidepid=2` where supported, or `hobotnica-desktop`, which mints its nonce over the private control socket and keeps it out of argv.

Session cookies are host-scoped. Port-specific names keep instances from selecting each other's cookie, but browsers still send cookies to other ports on the same loopback host.

`system.requestDrainAndRestart` and `system.cancelDrain` are available to local-owner `/ws` sessions. MCP credentials, including delegated subagent credentials, cannot invoke them. Release updates run from the OS CLI, and the restart path verifies both the service-managed environment flag and systemd's MainPID before submitting a restart.

On Unix, `hobotnica open` and `hobotnica focus` send owner credentials over the `0600` control socket in the `0700` state directory, under the regular HTTP Host and authentication checks. The CLI requires root- or user-owned socket ancestors, with sticky permissions on any shared writable directory, and HTTPS is its only TCP transport for owner credentials. The desktop shell and the headless `hobotnica focus` helper verify the socket peer's UID and PID before the owner token is read or sent. The desktop then sends its nonce only to the runtime record's exact advertised browser origin; HTTPS setups, such as a server behind a TLS proxy, authenticate in a browser (`HOBOTNICA_LAUNCHER=chrome`). Request rules for the socket and `POST /api/cockpit/focus` are in [Environment authentication](docs/internals/04_environment-auth.md#loopback-guard-and-local-sessions).

Logout invalidates the session in memory before rewriting the session file. If the rewrite fails, the server returns an error and keeps the cookie for a retry; until it succeeds, a restart can reload the revoked session.

`LocalAuth` trusts `sessions.json` only as a server-owned, single-link, `0600` regular file within 64 KiB. An owned regular file that fails those checks is moved to `sessions.json.rejected-*` and its sessions are never trusted; symlinks, special files, and other users' files are refused outright.

## Signed assets

A signed asset URL is a bearer credential for one canonical file until it expires. The URL of a workspace HTML page also serves the styles, scripts, images, media, fonts, and pages in its folder and below, excluding hidden files and escaping symlinks. See [the mechanics](docs/internals/04_environment-auth.md#the-environment-is-the-filesystem-boundary).

### Local media in Cockpit Markdown

The authenticated Cockpit mints `markdown-media` URLs only for a persisted, finalized assistant message. Inherited messages use the source thread's workspace, active task-folder worktrees, screenshot directory, and any Antigravity conversation artifact (`brain/<sessionId>`) directories recorded for that source thread (including detached native subagents listed under its `.system_generated/subagents/`, but not `.system_generated/` itself). The screenshot directory name hashes the exact authenticated thread ID. Legacy flat screenshots, other threads' screenshot directories, and other conversations' Antigravity brain directories are excluded.

The server checks canonical containment, a single hard link, and matching file extension and magic bytes for raster images; audio and video files are not minted as inline `markdown-media` assets. Signed URLs pin the exact file, device, inode, revision, and validated MIME type, and the server rechecks the link count and revision on the open descriptor before serving a full or ranged response. The Cockpit leaves quoted Markdown, user messages, plans, and tool output in the ordinary sanitizer path.

## MCP boundaries

Below Full access, thread MCP callers need recorded approval for push hooks from an adapter that displays Hobotnica's approval request. If the adapter cannot display it, Hobotnica skips the client prompt and keeps hooks off. An unsolicited client acceptance remains unconfirmed and cannot enable hooks.

If a branch moves around PR creation, the result keeps the PR identity and reports the head discrepancy or missing confirmation. A PR write pinned to an expected head refuses a head that already moved, and GitHub merges compare the head atomically in the merge mutation.

### Chief of Staff threads

Only an authenticated local owner grants or removes the role, with the `thread.chief-of-staff.set`
command over `/ws`. No `/mcp` tool can set it, so an agent cannot promote itself or another thread.

The role belongs to one thread. Launched threads, forks, and subagents never inherit it. Deleting the
thread clears it, and so does an `adopt-folder` move to another project when the scope is `project`.

A thread without the role cannot use `hobotnica_thread_launch`. `hobotnica_thread_transfer(action:"fork")`
is separate: it needs no role and grants none. A `project` Chief of Staff can launch threads only in
its own project, and a `global` one only in its own project or Scratch. Each launch needs an initial
message or attachments, so it starts a run that counts toward the cap: a Chief of Staff can have at
most 12 active launched threads (queued or running, not archived). A semaphore runs Chief of Staff
launches one at a time, and each rechecks the caller, its role, project, modes, and cap just before it
dispatches. The commit does not check again, so removing the role during a dispatch does not stop it.

`McpToolAccess.startsThreads` caps the runtime and interaction modes of every launch at the caller's
own, so a Chief of Staff in plan mode launches only plan-mode threads. Below Full access, the resolved
model selection, including a project default, cannot set an agent mode the caller does not already hold.

An active Chief of Staff can also [clean up managed worktrees](#managed-worktree-mutations) of threads it launched.
The role grants no approval authority: approvals stay human-only, and a Chief of Staff can answer
only pending questions. The role's instructions guide the agent and enforce none of these limits.

A thread watch (`ThreadWatchStore.ts`, `ThreadWatchReactor.ts`) durably records that one thread wants to
be woken when another's run settles or blocks. Any top-level thread can register one for a thread within
its modes; delegated subagents cannot. The watcher owns the row: it survives the target's deletion and
purge, and goes when the watcher is purged. Deleting or archiving the watcher stops its wakes. A wake is a
queued server notification that runs in the watcher's own modes. Evaluating a new watch drops the
registering call's `DispatchModeLimit` for that delivery only. A wake about an approval only reports it
and never grants the right to answer.

### Managed worktree mutations

`hobotnica_worktree_cleanup` requires a live local Full access / Default caller with the worktree capability. It can clean up its app-owned children. An active project or global [Chief of Staff](#chief-of-staff-threads) can also name a top-level thread it launched (`launchedByThreadId === callerId`) by `threadId`. An earlier launcher cannot clean up a thread that now holds a Chief of Staff role.

Both paths require an idle target, an exclusive managed checkout, and clean, unlocked Git worktrees with verified administrative back-pointers. An active outgoing thread watch blocks cleanup so the watcher can receive its wake. A paused or active task on the parent prevents cleanup of that child.

A checkout is exclusive when every other thread recorded on its path, archived ones included, is a finished subagent that shares it: it records the same path and reaches the target through subagent parents only. Each such subagent, however deeply nested, must pass the target's own inactivity checks, and its parent must hold a matching settled task row for it (a provider's own subagent may instead rest as `idle`, and requires every ancestor outside the checkout to be deleted with no live session or pending work). Any other thread on the path or inside the checkout keeps it, idle or not: forks, side chats, siblings, parents, and Chiefs of Staff. A thread that shares only the branch name, including a subagent with its own worktree, keeps the branch.

Cleanup checks same-UID process working directories through Linux `/proc` and keeps the checkout when that check is unavailable or fails. An entry the server cannot inspect (hidden, or same-UID with an unreadable `cwd`) counts as not ours, because every process Hobotnica spawns is a dumpable child it can read.

Before any removal, cleanup proves the branch's work is on an independent ref. It checks the recorded or current integration ref, the branch of a parent or launcher in the same project, and the source checkout's branch, fetching the remote default branch once if no local ref proves it. [Worktree tools fail closed](docs/internals/10_workspaces-verification.md#worktree-tools-fail-closed) owns the proof. Untracked files, nested repositories or worktrees, and unknown git-ignored files keep the checkout. Only known generated dependency or setup artifacts are removed unless the project's worktree rules keep any local files. Cleanup skips project teardown commands. Optional branch deletion requires a recorded creation proof and compares the inspected commit when deleting the ref.

Cleanup verifies ownership and inactivity under the dispatch locks of the caller, the target, every subagent sharing the checkout, and each intermediate ancestor in their lineage, and records a [durable fence](docs/internals/10_workspaces-verification.md#workspace-fences) before removal. One commit fences the target and those subagents, and refuses if a non-sharer binding appeared while waiting for locks. Progress and completion writes never retire additional subagents; only an explicitly authorized fence opening or retry can. The fence retires a thread: it accepts no more messages, and cannot be resumed, forked, have settle scripts started, or have its checkout restored. A subagent that joins the checkout after the fence stops the next removal or branch deletion. Cleanup keeps the task-folder record until removals are reconciled.

Cleanup checks the launcher's active Chief of Staff role when opening or expanding the fence and before each checkout or branch removal. A demoted launcher can still record progress and completion for an existing pending fence without retiring new subagents. While the fence is pending, only the local owner can use `thread.delete` on the launched thread, and only if its launcher is missing, deleted, archived, or no longer holds the role.

A completed request ID replays the stored result, including a refusal. A wave or task id batch cleans only the caller's own children, one at a time, with one receipt per child, and rechecks the caller's authority before each receipt.

MCP `localPaths` can read named, recorded checkouts belonging to the caller's task folder. The folder must still match its stored canonical root within the managed worktrees directory, and both the named and resolved path must stay within an allowed checkout.

### Secret requests

Literal answers stay out of orchestration events, diagnostic errors, traces, logs, and MCP
captures. The server accepts only literal values and rejects an answer that names a secret
provider. Multi-field writes use distinct HMAC handles bound to a durable answer
generation, thread, and project. Only a committed generation can be returned, and replay
requires every field handle to remain live. Thread settlement rechecks its generation under
the same lock used for answer storage, consumption, and expiry before revoking handles and files.

### Legacy secret provider references

Secret providers were removed, but an older `settings.json` can still hold a secret provider
reference in a credential field or a provider instance's environment. The server never reads one or
substitutes an inherited credential for it: an enabled provider instance holding a reference stays
unavailable, a text generator fails its request, and GitHub refuses the host rather than falling back
to `gh` or `GH_TOKEN`. The reference stays in the file until the user enters a value in Settings.

### Delegated wave controls

An agent can stop its own wave only after the server checks the caller's runtime and interaction
modes against the affected descendants and the resolved modes of unlaunched seats. Deferred stop
effects retain that authority limit and recheck a paused child's modes under its lock before
committing cancellation. Mode-limited wave stops refuse descendants recorded in a linked
environment before linked environments were removed, because the local server cannot establish
authority over their modes. A seat cannot read its sibling seats' results.

### Environment targets

MCP tools act only in this environment. No top-level tool takes an `environmentId`, and `/mcp`
refuses any argument a tool does not advertise, so a call that names another environment fails
instead of running here. `delegate_task` and `delegate_wave` refuse a foreign
`target.environmentId`. Threads a linked environment started before linked environments were
removed keep their `linkOrigin` fence.

### Delegated history

With `contextMode: "fork_latest_stable"`, delegation pins completed history before the
requesting run. Waves use the same pin for delayed seats. The server
revalidates every ancestor segment against rollback and started `/clear` boundaries
before submitting a handoff. If the history changes during a Codex capacity retry, the
server replaces the native session before resubmitting the brief.

The handoff includes finalized user and assistant text,
settled plan Markdown, and file paths after redacting credentials, secret references, and
materialized secret paths. Command I/O, tool payloads, runtime
requests, attachments, and raw errors are excluded before handoff budgeting and recovery
references are calculated. Timeline reads, search, and message lookup see the same filtered
history. Inherited Markdown media is authorized against the redacted message and the source
thread's roots, including when the child has its own worktree.

### Deferred ACP MCP discovery

Search activation lives in the authenticated provider credential and is cleared when that
credential is revoked. A new credential starts with a fresh list, including after restart.
The server checks discovery permissions on each list and checks tool permissions on each call.
List-change notifications are sent only on the authenticated search response that grew the list.

By owner decision, Grok, DeepSeek and GLM (through the ACP registry) use a fixed list plus the
`tool_search` and `tool_call` proxy by default. Other ACP agents, Antigravity included, list every
tool. The proxy changes what is listed, never what is allowed:

- `tool_call` exists only for in-thread requests that ask for the proxy mode; other callers get not found.
- It dispatches through the MCP server as a call to the named tool, which meets the target's visibility
  rule, exact argument schema, `McpToolAccess` declaration, read-only workspace check and approvals. It
  has no permissions of its own.
- It refuses to run `tool_call` or `tool_search`. A hidden or unknown target is not found.
- An approval card for `tool_call` names the target tool. Wherever the agent can approve a call once,
  "always allow" is dropped: agents store it by tool name, so it would cover every proxied tool.
- A client that cannot show an approval prompt gets a refusal from tools that need one.

### Full-history MCP search

The extended activity index uses a default-deny field allowlist. It stores bounded settled
plans, todo steps, file paths, recognized failure codes and classes, and generated command status
and exit-code text. Raw command input and output, provider diagnostics, reasoning, tool payloads,
question cards, and attachment data stay outside the index. The subagent index holds finalized
assistant and user-authored messages from locally attributed child threads.

Extended search filters authorized live threads and runs before selecting hits. A thread credential
can search its own thread and local descendants. Project-wide extended search requires a verified
local owner bearer. Dirty indexes are suppressed until reset after interrupted compaction.

### Local MCP file inputs

Below full access, HTML preview and publishing may read HTML and local images within the calling
provider's workspace. Attachment sends may copy regular files from the calling thread's checkout or
its own preview artifact directory; the destination's roots grant no source-file access. A caller's
enclosing checkout grants no access to other checkouts under a managed worktree directory. The server
checks canonical containment and rejects multiple links on the open descriptor. External clients can
still prepare and discard uploads they own.

Below full access, preview uploads must come from the caller's checkout, excluding other managed
worktrees. Every mode rejects server-internal and stock `~/.t3` paths and requires single-link regular
files. Playwright receives bytes from validated file descriptors (under 50 MiB total). External
preview hosts cannot receive uploads.

## Provider processes

### DeepSeek ACP pools

DeepSeek instances use private homes and separate shared processes for Supervised, Full access,
and delegated read-only sessions. A pooled process starts in a neutral owner-only directory: the DSH
home when that path is outside Git, a private runtime directory otherwise. Each logical ACP session
supplies its own workspace and receives only its own MCP bearer over an HTTP authorization header;
thread credentials stay out of the pooled process environment.

The runtime overlay and policy plugin are atomically installed as `0600` files in a verified
`0700` directory. DSH uses a private copy of the home credentials file with `DEEPSEEK_API_KEY`
removed so the configured instance key takes precedence. In Supervised sessions, the pre-execution
hook requires approval outside its explicit allowlist, and a tool guard denies unintercepted calls
outside that list. The server requires confirmation on FD 3 before using the slot and before
admitting each session, and the plugin reapplies and confirms the pool's actual preset, sandbox, and
approval policy for every new or resumed session.

Optional token accounting uses the same FD 3 pipe. It writes only prompt, session and turn
identifiers, counters, and an end-reason kind. Agent bash subprocesses do not inherit FD 3, and
malformed usage frames cannot satisfy policy admission.

Read-only delegates can run shell commands without approval and have network access. On Linux,
DSH's `bwrap` read-only profile confines local filesystem writes. Hobotnica also denies write-capable
MCP tools for read-only runs and credentials.
The overlay disables DSH's `session-log-deepseek` upload plugin.
The binary and operator-configured DSH home are trusted.

### GLM ACP permissions

glm-acp-agent always runs in its `default` mode, so every edit and command reaches Hobotnica's ACP
client policy as a permission request. Its own bypass modes are never forwarded, and `auto` is not offered.

## Preview and bridge

### Interactive HTML boards

- Inline and A/B compare frames use the same opaque-origin `allow-scripts allow-forms` sandbox. The frame bootstraps accept host messages only when `e.source === window.parent`, keeping sibling frames from changing each other's theme or selections. HTML render theme values reject CSS `url(` functions in any case or spacing, CSS escapes, and comments.
- The Cockpit binds a `MessageChannel` port to the initial document for each host-initiated load and checks that the document is alive. Unexpected navigation revokes the port and resets live board readiness and selection. Restores send only item IDs and states over the document-bound bridge.
- Board labels and notes are untrusted render-authored text. The Cockpit disables feedback actions for 500 ms after selection changes and requires an explicit host button click against the displayed selection. Feedback quotes fence and label render-authored text; operator notes stay outside the quote.

### Headless HTML capture

Each HTML preview gets a single-use Chromium process tree, separate from the preview automation browser, with a private temporary profile and an isolated browser context. A prewarmed spare holds only a blank page behind a dead proxy; the capture starts its own loopback SOCKS listener after claim. The proxy blocks local network destinations, including resolved addresses, and also covers service workers and popups, which Playwright request routing misses. A CDP `Fetch` session serves the page and blocks main-frame navigations.

### Personal Linux workstation integrations

- **Linux launchers** `hobotnica.sh` and `hobotnica-open.sh` reject stock `.t3` paths under both `$HOME` and the OS account home, and refuse to launch if they cannot canonicalize paths.
- **ClaudeVille authenticated POSTs** on Linux require the reverse established TCP tuple of the connected loopback socket in `/proc/net/tcp` or `/proc/net/tcp6` to belong to Hobotnica's UID before any HTTP bytes are sent; otherwise Hobotnica closes the socket. Tables are streamed with a 4,096-byte cap per row. POST acknowledgements are capped at 64 KiB on all platforms.
- **Wayland presence and desktop notifications** are independently opt-in (`waylandPresence` for the status file; `desktopNotifications` defaults to `off`). The active-window check is read-only.
  - Alerts use an argv-only `notify-send` call with a fixed app name and desktop-entry hint. The icon comes from local assets outside stock `~/.t3`, or a fixed theme name. Alert text is bounded, control- and bidi-stripped, and Pango-escaped. A focused Hobotnica window suppresses the alert. An Open action uses the absolute local launcher after checking that the request is still pending.
  - The status file includes the ID of the oldest thread needing attention. It requires an owner-only, non-symlink `0700` runtime directory outside stock `~/.t3`. Hobotnica creates a `0600` temporary file with `O_CREAT | O_EXCL | O_NOFOLLOW` and atomically renames it to `$XDG_RUNTIME_DIR/hobotnica/status-<hash>.json`. Only a managed instance with `HOBOTNICA_SERVICE_MANAGED=1` maintains the stable `status.json` symlink; a development server with a Vite URL skips it even if it inherits that flag.
- **Caelestia theme sync** opens the scheme with `O_NOFOLLOW`, requires a regular file owned by the server's uid, and caps the data at 64 KiB. Palettes that are invalid, unsafe, unreadable, non-dark, or below WCAG AA contrast fall back to Nightrunner. Only normalized CSS color values reach the client. The desktop startup color is written atomically to a `0600` `$HOBOTNICA_HOME/theme-bg` file; the desktop accepts only a regular, non-symlink file containing exactly one lowercase RGB hex color.
- **Dictation** accepts loopback POSTs without cookies. The server creates the shared `0600` `dictation-bridge-token` when either Voice Mode or external dictation is enabled and validates the file on every request. Neither endpoint is exposed through MCP. Only a user action in Cockpit can queue a send.
  - With Voice Mode enabled, a token holder can control microphone capture through `/api/integrations/dictation/control` (8 KiB request limit). Each `voice_control` transcript is capped at 64 KiB and follows the owner window pinned at capture start, even when hidden. On disconnect the server can hold up to eight undelivered insertions in memory for up to five minutes for a reconnecting or newly focused owner window. A local owner WebSocket may stop, cancel or skip cleanup for a CLI recording by its exact capture ID. WebSocket recordings stay scoped to the initiating connection. The explicit microphone test works with Voice Mode off and reports levels without transcription.
  - External dictation requires a separate opt-in. `/api/integrations/dictation/draft` caps the entire request at 32 KiB and delivers only to a visible owner window, without holding text for reconnection.
  - Speech recognition uses a direct loopback dispatcher for HTTP and WebSocket traffic, bypassing environment proxies. Port `:0` is rejected. Recognition prompts can contain dictionary, project and configured provider, model and team roster hints, but exclude draft context. Optional cleanup requires consent bound to the provider instance, model and backing endpoint. Only that recipient can receive the transcript, optional draft context and spelling hints for cleanup. There is no fallback provider.
- **GitHobotnica drafts** enter through loopback-only `POST /api/integrations/githobotnica/draft`. It rejects cookies even alongside a bearer, caps the body at 64 KiB, and checks the dedicated `0600` `githobotnica-bridge-token` with ClaudeVille's private-file reader and a timing-safe comparison. Worktree paths with control or format characters are rejected. An exact thread id must identify an eligible thread; a canonical worktree match can yield one thread or a chooser listing all matches. Archived, deleted, and fenced threads are excluded. PR comments are always flagged as untrusted external content for review.

## In-scope vulnerabilities

A real security finding crosses one of these boundaries:

1. **Authentication or launch bypass.** Reaching a protected HTTP, WebSocket, or `/mcp` route without a valid credential; replaying a single-use launch nonce; bypassing `LoopbackGuard` `Host`, `Origin`, or peer-address checks.
2. **MCP access, mode, or subagent escalation.** Calling an MCP tool without its declared access check in `McpToolAccess`; a browser cookie or browser `Origin` being accepted on `/mcp`; a delegated subagent invoking a `hiddenFromSubagents` tool or exceeding its parent's runtime-mode ceiling or `linkOrigin`. Resuming a capped task also enforces the runtime and interaction modes recorded when the capped attempt started.
3. **Revocation failure.** A revoked browser session or MCP thread credential continuing to authenticate. (Documented exception: short-lived signed asset URLs remain valid until expiry.) Persisted browser sessions survive server restarts and owner-token rotation for up to 30 days, unless you log out or delete `secrets/sessions.json` while the server is stopped.
4. **Credential or secret exposure.** Owner tokens, session tokens, MCP credentials, provider secrets, or the ClaudeVille bridge token leaking into logs, traces, error responses, query strings (outside explicit single-use launch handoff), or world-readable files.
5. **Cockpit XSS, sandbox escape, or remote Markdown image loading.** Untrusted Markdown, SVG, favicon, or HTML render content running JavaScript in the cockpit's origin or gaining `allow-same-origin` access; or rendered Markdown loading remote images (`isSafeCockpitImageSrc` permits only minted `/api/assets/*` URLs and safe base64 raster data URIs).
6. **Filesystem write escape or symlink attack.** Workspace writes escaping workspace path rules, or symlink traversal bypassing `0600` secret/bridge token file validation.
7. **`~/.t3` isolation or zero-phone-home breach.** State, SQLite, or secrets resolving into stock `~/.t3` (or hardlinking to it), or production code making unrequested outbound requests to upstream/external telemetry or manifest hosts.
8. **Desktop shell boundary escape.** Exposing Tauri IPC to the cockpit origin, leaving the navigation or external URL scheme allowlist in [Principals](#principals), or writing `desktop-webview` data into stock `~/.t3`.

## Out of scope / intended behavior

- **Full-access agents and terminals.** A local session or full-access agent intentionally has the OS user's filesystem and shell access, so it can read `owner-token.bin` and authenticate as the owner. Prompt injection that stays within the agent's granted runtime mode is a provider/model concern; bypassing Hobotnica's runtime-mode or subagent ceiling is in scope.
- **Same-OS-user local attacker.** Code already running as the same OS user owns the user's files, provider credentials, and `HOBOTNICA_HOME`. Another OS account is in scope if file permissions (`0700` state dir, `0600` secrets) fail to protect it.
- **Operator-chosen configuration.** Explicitly setting `HOBOTNICA_ALLOW_NON_LOOPBACK=1` or configuring custom provider binaries/arguments is an operator choice.

## Where enforcement lives

- **Local auth, sessions & owner control socket:** in [`apps/server/src/security/`](apps/server/src/security): `LocalAuth.ts`, `localAuthHttp.ts`, `loopbackPeerUid.ts`, `ServerSecretStore.ts`, `serverInternalPaths.ts`; plus [`runningServer.ts`](apps/server/src/cli/runningServer.ts), [`focus-peer`](apps/desktop/focus-peer/src/lib.rs), [`local_server.rs`](apps/desktop/src/local_server.rs)
- **Loopback, Host, & Origin guard:** [`LoopbackGuard.ts`](apps/server/src/security/LoopbackGuard.ts)
- **Zero phone-home gate:** [`noPhoneHome.test.ts`](apps/server/src/security/noPhoneHome.test.ts)
- **MCP auth, exposure & subagent policy:** in [`apps/server/src/mcp/`](apps/server/src/mcp): `McpHttpServer.ts`, `mcpAuthMiddleware.ts`, `mcpArgumentGuard.ts`, `McpSessionRegistry.ts`, `McpToolAccess.ts`, `McpInvocationContext.ts`, `McpToolExposure.ts`, `McpClientInput.ts`, `threadAccess.ts`, `threadLaunch.ts`, `linkOrigin.ts` ([authoring rules](docs/internals/08_mcp-tools.md))
- **Thread watches:** in [`apps/server/src/orchestration-v2/`](apps/server/src/orchestration-v2): `ThreadWatchStore.ts`, `ThreadWatchReactor.ts`
- **Worktree mutations:** [`TaskFolders.ts`](apps/server/src/workspace/TaskFolders.ts), [`taskFolderCleanupMerged.ts`](apps/server/src/workspace/taskFolderCleanupMerged.ts), [`worktree/handlers.ts`](apps/server/src/mcp/toolkits/worktree/handlers.ts)
- **Secret requests:** [`SecretRequests.ts`](apps/server/src/secrets/SecretRequests.ts)
- **Full-history search index:** [`extendedSearchIndex.ts`](apps/server/src/orchestration-v2/extendedSearchIndex.ts)
- **Assets & workspace paths:** in [`apps/server/src/assets/`](apps/server/src/assets): `AssetAccess.ts`, `AssetSigner.ts`, `MarkdownMedia.ts`; plus [`WorkspacePaths.ts`](apps/server/src/workspace/WorkspacePaths.ts)
- **Interactive preview automation:** [`PreviewBrowser.ts`](apps/server/src/preview/PreviewBrowser.ts), [`PreviewUpload.ts`](apps/server/src/preview/PreviewUpload.ts), [`PreviewAutomationBroker.ts`](apps/server/src/mcp/PreviewAutomationBroker.ts)
- **Headless HTML capture:** in [`apps/server/src/htmlRender/`](apps/server/src/htmlRender): `HtmlRender.ts`, `publicProxy.ts`, `headlessChrome.ts`, `warmChromePool.ts`
- **Provider isolation:** DeepSeek pools in [`admission.ts`](packages/provider-deepseek/src/server/admission.ts), [`overlays.ts`](packages/provider-deepseek/src/server/overlays.ts)
- **Bridge & workstation integrations:** in [`apps/server/src/bridge/`](apps/server/src/bridge): `ClaudeVilleBridge.ts`, `claudeVilleProtocol.ts`, `HyprlandFocus.ts`, `WaylandPresenceService.ts`, `ThemeSyncService.ts`, `GitHobotnicaDraft.ts`, `DictationDraft.ts`, `draftBridge.ts`; routes in [`http.ts`](apps/server/src/http.ts)
- **Cockpit sanitization, CSP & iframe discipline:** [`sanitizeHtml.ts`](apps/cockpit/src/markdown/sanitizeHtml.ts), [`HtmlRenderFrame.tsx`](apps/cockpit/src/components/HtmlRenderFrame.tsx), [`cssAudit.test.ts`](apps/cockpit/src/styles/cssAudit.test.ts), [`http.ts`](apps/server/src/http.ts) (SPA and asset CSP headers)
- **Desktop shell:** in [`apps/desktop/`](apps/desktop): `src/main.rs`, `src/config.rs`, `src/navigation.rs`, `src/webview.rs`, `tauri.conf.json`, `capabilities/default.json`
- **Stock `~/.t3` isolation:** [`devHome.ts`](packages/shared/src/devHome.ts), [`config.ts`](apps/server/src/config.ts), [`config.rs`](apps/desktop/src/config.rs), [`install-user-service.sh`](packaging/linux/install-user-service.sh), [`hobotnica-open.sh`](packaging/linux/hobotnica-open.sh)

## Auditing and proving findings

- State the precondition and the actor ([principal](#principals)) first.
- Prove findings with a minimal failing test at the lowest layer (see [`AGENTS.md`](AGENTS.md#verifying-changes)). Never run proof-of-concept scripts against `~/.local/share/hobotnica` or `~/.t3`.
- When a security boundary changes, update this file in the same PR.
