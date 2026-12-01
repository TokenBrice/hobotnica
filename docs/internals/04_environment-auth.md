# Environment authentication and isolation

Hobotnica enforces a local, loopback-only trust boundary by default. See
[SECURITY.md](../../SECURITY.md) for the overall threat model.

## Loopback guard and local sessions

- **Loopback-only binding.** By default, the server binds strictly to `127.0.0.1` (default port
  `3873`) and refuses non-loopback `--host` / `HOBOTNICA_HOST` values unless
  `HOBOTNICA_ALLOW_NON_LOOPBACK=1` is explicitly set.
- **Request-level loopback guard.** [`LoopbackGuard.ts`](../../apps/server/src/security/LoopbackGuard.ts)
  checks every HTTP and WebSocket request:
  - Rejects non-loopback peer addresses (`403`) unless `HOBOTNICA_ALLOW_NON_LOOPBACK=1`.
  - Requires a loopback `Host` header matching the server's bound port (or configured dev ports),
    rejecting DNS-rebinding attempts with `421 Misdirected Request`.
  - Validates `Origin` against allowed loopback origins (plus `HOBOTNICA_DEV_ALLOWED_ORIGINS` in
    dev), rejecting `null` origins and requiring `Origin` on cookie-authenticated WebSocket
    upgrades and mutating HTTP methods.
- **Local owner token and browser sessions.** [`LocalAuth.ts`](../../apps/server/src/security/LocalAuth.ts)
  and [`localAuthHttp.ts`](../../apps/server/src/security/localAuthHttp.ts) manage two credential
  types:
  1. **Owner bearer token** (`userdata/secrets/owner-token.bin`, mode `0600`; 32 raw bytes,
     base64url-encoded when sent as a bearer token): durable per-home secret used by local CLI
     commands (`hobotnica open`, `hobotnica focus`, `hobotnica project`, `hobotnica thread`) and local MCP clients.
  2. **Browser session cookie** (`HttpOnly`, `SameSite=Strict`, port-scoped name, 30-day TTL):
     issued when the cockpit exchanges either a single-use 5-minute launch nonce (`#nonce=` printed
     by startup or `hobotnica open`) or the owner token via the auth endpoint. Launch nonces are
     consumed atomically on first use and stripped from the URL fragment. Session hashes are
     persisted atomically (`0600`) under `userdata/secrets/sessions.json` so server restarts preserve
     active browser sessions without storing raw session tokens on disk.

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

- `/mcp` rejects any request carrying a browser `Origin` header or a session cookie (`403`) before
  evaluating bearer credentials.
- Inside-thread agents receive per-session bearer credentials from `McpSessionRegistry`. Outside
  host tools (such as `hobotnica thread` or a local MCP client) authenticate with the local owner
  bearer token (`Authorization: Bearer <owner-token>`).
- Every MCP tool statically declares its access level in
  [`McpToolAccess.ts`](../../apps/server/src/mcp/McpToolAccess.ts), and thread-only tools still
  refuse outside callers in handlers—hiding from tool listings is only discovery.
- Compatibility aliases keep their original access rules. The server omits them from both
  discovery methods while accepting direct calls during the compatibility window.

## Worktree layout and Git push-hook approvals

- **A project's worktree layout commands run only as a person approved them.** `worktreeLayout`
  commands come from the project folder's `hobotnica.json` (or `t3.json` fallback) and run as the
  server's OS user, so each runs only after a client session holding `terminal:operate` approved its
  exact text for that project. [`TaskFolders.ts`](../../apps/server/src/workspace/TaskFolders.ts) is
  the only place they run and checks the approval and who asked at every run. Custom lint checks
  keep layout-approval writes out of MCP tools and other server modules. For an agent's own
  worktree request, a thread below Full access gets neither these commands nor the project's setup
  script, approved or not.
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
relative paths and writes remain constrained by
[`WorkspaceFileSystem.ts`](../../apps/server/src/workspace/WorkspaceFileSystem.ts).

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
