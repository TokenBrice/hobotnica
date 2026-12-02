# Outside agents

Connect external local MCP clients (such as Claude Code or Codex in your terminal) to your running Hobotnica server over loopback `/mcp`, or drive threads directly from host shell scripts using `hobotnica thread`.

## Host scripts (`hobotnica thread`)

On the machine running your Hobotnica server, drive threads directly from the CLI. `hobotnica thread` reads the local owner token from `<hobotnica-home>/userdata/secrets/owner-token.bin` and calls `/mcp` on the running server through its owner-private `userdata/local-control.sock` (or a configured HTTPS origin), so the token never crosses plain loopback TCP:

```sh
id=$(hobotnica thread start . "Find why the tests are slow")
hobotnica thread send "$id" "Now fix it" --wait
hobotnica thread show "$id"
hobotnica thread list
```

- Pass `--worktree <base-ref>` (optionally with `--branch <name>`), `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- `--wait` prints the final reply and exits `1` on failure/stop or `2` when waiting for human input (approval, question, or secret). Add `--json` for structured JSON output including `threadId`, `runId`, and `status`.
- `hobotnica thread open <thread-id>` (or `hobotnica focus <thread-id>`) brings the thread up in the local Cockpit on Linux.
- Pass `--base-dir <path>` (or set `HOBOTNICA_HOME`) if your server uses a non-default data directory.

## Connecting local MCP clients to `/mcp`

The server exposes a Streamable HTTP MCP endpoint on loopback (`http://127.0.0.1:3873/mcp` by default, or the live `origin` recorded in `<hobotnica-home>/userdata/server-runtime.json`).

- **Authentication**: The durable local owner token is stored as 32 random bytes at `<hobotnica-home>/userdata/secrets/owner-token.bin` (mode `0600`). Base64url-encode those bytes (without padding) and pass them as an HTTP bearer header:
  ```text
  Authorization: Bearer <base64url-owner-token>
  ```
- **Security boundary**: `/mcp` rejects any request carrying a browser `Origin` header or a session cookie (`403`) before checking bearer credentials, and binds to loopback unless `HOBOTNICA_ALLOW_NON_LOOPBACK=1` is set.

## Available tools and limits

Tools that act on behalf of a running Hobotnica thread (`delegate_task`, `request_secret`, `html_render`, `html_preview`, `hobotnica_worktree_handoff`) only work for agents running **inside** Hobotnica.

- Outside callers use `hobotnica_thread_launch`, `hobotnica_thread_send`, `hobotnica_thread_wait`, `hobotnica_thread_read`, `hobotnica_thread_list`, `hobotnica_thread_search`, and `hobotnica_project_list` to run and inspect work.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `hobotnica_thread_list`).
