# Outside agents

Connect external local MCP clients (such as Claude Code or Codex in your terminal) to your running Hobotnica server over loopback `/mcp`. Use `hobotnica focus <thread-id>` to bring a thread up in the local Cockpit on Linux.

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

## Search history

- `hobotnica_thread_search` checks a bounded part of history per call. When `incomplete` is true, repeat the same request with `cursor` set to `nextCursor`, even after an empty page. A thread may match in several parts of history. For extended scopes, `backfillIncomplete` means indexing is still pending. Repeat the search after indexing finishes.
- `hobotnica_thread_read` with `query` returns matching excerpts oldest first. While `hasMore` is true, repeat the query with `afterPosition` set to `nextPosition`. Each page includes up to 17 entries. `find.totalMatches` counts occurrences, so several may belong to one entry. For the full text, read the same thread with `itemId` and omit `query`. Reading excerpts leaves child task delivery pending.
