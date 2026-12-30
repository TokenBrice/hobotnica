# Environment authentication and isolation

Hobotnica enforces a local, loopback-only trust boundary by default. See
[SECURITY.md](../../SECURITY.md) for the overall threat model.

## Loopback guard and local sessions

- **Loopback-only binding.** By default, the server binds strictly to `127.0.0.1` (default port
  `3873`) and refuses non-loopback `--host` / `HOBOTNICA_HOST` values unless
  `HOBOTNICA_ALLOW_NON_LOOPBACK=1` is explicitly set. Other `127.0.0.0/8` loopback addresses are
  allowed without the opt-in.
- **Request-level loopback guard.** [`LoopbackGuard.ts`](../../apps/server/src/security/LoopbackGuard.ts)
  checks every HTTP and WebSocket request:
  - Matches guarded routes (`/mcp`, `/mcp/*`, `/ws`) using `HttpRouter`'s own `FindMyWay` path
    matcher so case, extra slashes, percent-encoding, or path parameters cannot bypass `/mcp`
    loopback/header enforcement or `/ws` cookie-auth `Origin` requirements.
  - Rejects non-loopback peer addresses (`403`) unless `HOBOTNICA_ALLOW_NON_LOOPBACK=1`. `/mcp`,
    `/api/cockpit/focus`, and the bridge routes reject them even then.
  - Requires a loopback `Host` header matching the server's bound port (or configured dev ports),
    rejecting DNS-rebinding attempts with `421 Misdirected Request`. An actively-bound
    `127.0.0.0/8` IP literal is admitted without `HOBOTNICA_ALLOW_NON_LOOPBACK=1`; the non-loopback
    opt-in adds only the IP literal the server is bound to (for a wildcard bind, each current local
    interface address) to the accepted `Host` and `Origin` values. Hostnames stay refused, because
    a rebound name is exactly what a malicious page would send.
  - Validates `Origin` against allowed loopback origins (plus `HOBOTNICA_DEV_ALLOWED_ORIGINS` in
    dev) via `LoopbackGuard.isAllowedOrigin` (shared with HTTP CORS so guard and CORS never
    diverge), rejecting `null` origins and requiring `Origin` on cookie-authenticated WebSocket
    upgrades and mutating HTTP methods.
- **Local owner token and browser sessions.** [`LocalAuth.ts`](../../apps/server/src/security/LocalAuth.ts)
  and [`localAuthHttp.ts`](../../apps/server/src/security/localAuthHttp.ts) manage two credential
  types:
  1. **Owner bearer token** (`userdata/secrets/owner-token.bin`, mode `0600`; 32 raw bytes,
     base64url-encoded when sent as a bearer token): durable per-home secret used by local CLI
     commands (`hobotnica open`, `hobotnica focus`) and local MCP clients.
  2. **Browser session cookie** (`HttpOnly`, `SameSite=Strict`, port-scoped name, 30-day TTL):
     issued when the cockpit exchanges either a single-use 5-minute launch nonce (`#nonce=` printed
     by startup or `hobotnica open`) or the owner token via the auth endpoint. Launch nonces are
     consumed atomically on first use and stripped from the URL fragment. Session hashes are
     persisted atomically (`0600`) under `userdata/secrets/sessions.json` so server restarts preserve
     active browser sessions without storing raw session tokens on disk. Before reading or writing,
     `LocalAuth` verifies `sessions.json` via `lstat` as a server-owned, single-link, `0600` regular
     file of at most 64 KiB. An owned regular file that fails those checks is renamed aside to
     `sessions.json.rejected-<timestamp>` (with a directory sync) and treated as absent so browser
     login is never blocked permanently; symlinks, non-regular files, and files owned by another
     user are refused outright.

- **Owner-private control channel.** On Unix, the server listens on `local-control.sock` in its
  `0700` state directory and publishes the `0600` socket path in `server-runtime.json`. The
  server holds the ownership lock through socket cleanup. Requests share the regular HTTP routes,
  including Host checks and route authentication. The CLI checks the live lock for lock-aware
  records and uses the private socket or configured HTTPS for owner credentials. The Linux desktop
  matches the socket peer to the runtime record before it reads the token and mints a launch nonce.

- **Cockpit focus.** `POST /api/cockpit/focus` accepts the owner bearer or the revocable
  ClaudeVille bridge bearer on loopback or the owner-private Unix listener. It rejects cookie
  headers and caps the body at 8 KiB before decoding it. Owner requests check that the target
  exists and queue only to a visible WebSocket subscriber with a local-owner or local-browser
  subject. Visibility and focus updates are bound to that same authenticated connection. The
  Linux `hobotnica focus` helper matches the connected socket's UID and PID before the CLI sends
  the owner token through its private pipe. A confirmed `202` means no eligible window received
  the command and allows the CLI to open a deep link.

## MCP clients (`/mcp`)

`/mcp` re-runs `LoopbackGuard` (`allowNonLoopback: false`) on the matched route itself as
defense-in-depth and rejects any request carrying a browser `Origin` header or a session cookie
(`403`) before it evaluates bearer credentials. Inside-thread agents use per-session credentials from
`McpSessionRegistry`; outside host tools use the owner bearer. Per-tool access declarations,
visibility annotations, and exposure rules are owned by
[Authoring MCP tools](./08_mcp-tools.md); the principals and their limits by
[SECURITY.md](../../SECURITY.md#principals).

After authentication, a `POST /mcp` body over 16 MiB gets `413`. The limit is higher than the 1 MiB
of other API routes because a valid `delegate_wave` call carries 2 MB of briefs before JSON escaping.

## Worktree setup scripts and Git push-hook approvals

- **An agent's own worktree runs the project's setup script only in Full access.** The script comes
  from the project folder's `hobotnica.json` (or `t3.json` fallback) and runs as the server's OS
  user, so for an agent's own worktree request a thread below Full access gets the worktree without
  it.
- **A repository's push hooks run for an agent below Full access only as a person approved them.**
  `pull_request_create` pushes as the server's OS user, and Git would run the checkout's `pre-push`
  and `reference-transaction` hooks, which the agent may have written. A thread below Full access
  runs every Git command of that call with hooks off (`-c core.hooksPath=/dev/null` and
  `hook.<name>.enabled=false`), except the push itself once a person approves the hooks by a digest
  of their contents. The driver re-reads the hooks right before starting the push; if they changed,
  nothing is pushed and the user is asked again.
  - The approved push runs with a temporary `push-hooks` directory under the server's state
    directory holding launchers only for the approved hooks, and verifies a probe script can execute
    there before calling Git.
  - The tool asks via MCP elicitation
    ([`McpClientInput.ts`](../../apps/server/src/mcp/McpClientInput.ts)) at most three times; a
    decline pushes nothing, and a client that cannot be asked pushes with hooks off. The Claude and
    Codex adapters never auto-answer Hobotnica's own push-hook elicitation requests regardless of
    session approvals.

## Runtime home isolation (`~/.t3` guard)

Hobotnica enforces hard filesystem isolation from stock `~/.t3` so it can coexist safely on the same
machine without mutating or locking stock state:

- [`devHome.ts`](../../packages/shared/src/devHome.ts) validates every derived server path before
  any `mkdir`, `chmod`, or lock creation via `assertNotStockT3Home` (resolving symlinks and dangling
  symlinks hop-by-hop) and `assertNoStockSqliteHardlink` (comparing `(dev, ino)` against stock
  SQLite and WAL/SHM files).
- The Linux desktop checks both the environment and effective UID account home. It checks
  lexical paths and resolved symlinks for the WebKit profile, owner token, runtime record, and
  control socket before using those paths. Launch fails closed if the account home is unavailable.
- Any match fails immediately with `StockT3HomeForbiddenError`.

## The environment is the filesystem boundary

Projects are organizational boundaries, not filesystem sandboxes. `filesystem:read` permits reading
any file the server's OS user can read (for example, artifacts an agent writes in a temp directory);
relative paths remain constrained to the workspace root by
[`WorkspacePaths.ts`](../../apps/server/src/workspace/WorkspacePaths.ts).

Signed asset URLs are bearer credentials for a single canonical file, rechecked by device/inode
identity on serve ([`AssetAccess.ts`](../../apps/server/src/assets/AssetAccess.ts)). They never
grant access to sibling files, with one exception: the URL of an HTML page opened from a workspace
also serves the files that page loads (styles, scripts, images, media, fonts, and other pages) from
the page's own folder and the folders below it, excluding hidden files and symlinks escaping that
folder. For each preview request, the server opens the canonical file and keeps its descriptor
in the request scope through response transmission. HTML transformations, ranged dependency
reads, and response metadata all use that descriptor. Revoking `filesystem:read` after minting
does not revoke an issued URL before its expiry. Signed Markdown media also pins the validated
MIME type and file revision and rechecks the single-link requirement on serve.
