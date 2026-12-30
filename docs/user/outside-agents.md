# Outside agents

Connect external local MCP clients (such as Claude Code or Codex in your terminal) to your running Hobotnica server over loopback `/mcp`. Use `hobotnica focus <thread-id>` to bring a thread up in the local Cockpit on Linux.

## Connecting local MCP clients to `/mcp`

The server exposes a Streamable HTTP MCP endpoint on loopback (`http://127.0.0.1:3873/mcp` by default, or the live `origin` recorded in `<hobotnica-home>/userdata/server-runtime.json`).

- **Authentication**: The durable local owner token is stored as 32 random bytes at `<hobotnica-home>/userdata/secrets/owner-token.bin` (mode `0600`). Base64url-encode those bytes (without padding) and pass them as an HTTP bearer header:
  ```text
  Authorization: Bearer <base64url-owner-token>
  ```
- **Security boundary**: `/mcp` rejects any request carrying a browser `Origin` header or a session cookie (`403`) before checking bearer credentials. It answers loopback clients only, even when `HOBOTNICA_ALLOW_NON_LOOPBACK=1` opens the rest of the server.
- **Full authority**: The owner token acts as you across every project and thread, not just one. Give it only to clients you trust, and never commit or paste it into a prompt.

## Available tools by toolkit

Outside clients authenticate with the owner bearer token and pass `projectId` or `threadId` explicitly (or `allProjects: true` on `hobotnica_thread_list`). Tools available to outside clients:

| Toolkit              | Outside-callable tools                                                                                                                                                                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Projects**         | `hobotnica_project_list`, `hobotnica_project_read`, `hobotnica_project_create`, `hobotnica_project_update`, `hobotnica_project_delete`, `hobotnica_project_clone`, `hobotnica_thread_launch`                                                                                                                                   |
| **Threads**          | `hobotnica_thread_list`, `hobotnica_thread_read`, `hobotnica_thread_update`, `hobotnica_thread_send`, `hobotnica_thread_wait`, `hobotnica_thread_interrupt`, `hobotnica_thread_organize`, `hobotnica_thread_configure`, `hobotnica_thread_transfer`, `hobotnica_thread_search`, `hobotnica_queue`, `hobotnica_pending_request` |
| **Attachments**      | `hobotnica_attachment_prepare_upload`, `hobotnica_attachment_discard`, `hobotnica_thread_send_attachments`                                                                                                                                                                                                                     |
| **Pull requests**    | `link_pull_request`, `unlink_pull_request`, `list_thread_pull_requests`, `watch_pull_request`                                                                                                                                                                                                                                  |
| **Issues**           | `list_issues`, `read_issue`, `create_issue`, `comment_on_issue`, `set_issue_state`, `link_issue`, `unlink_issue`, `list_thread_issues`                                                                                                                                                                                         |
| **Worktrees & info** | `hobotnica_worktree_list`, `orchestrator_capabilities`                                                                                                                                                                                                                                                                         |

Tools that act on behalf of a running Hobotnica thread only work **inside** Hobotnica and are hidden from outside clients: delegation and waves (`delegate_task`, `delegate_wave`, `task_status`, `task_resume`, `task_cancel`, `hobotnica_background_wait`), `request_secret`, `send_to_user`, `hobotnica_submit_output`, HTML renders (`html_preview`, `html_render`), interactive browser previews (`preview_status`, `preview_open`, `preview_navigate`, `preview_snapshot`, `preview_act`, `preview_evaluate`, `preview_wait_for`, `preview_configure`, `preview_dialog`, `hobotnica_preview_close`), caller-scoped worktree actions (`hobotnica_worktree_status`, `hobotnica_worktree_handoff`, `hobotnica_worktree_cleanup`), pull request and CI work on the thread's branch (`pull_request_list`, `pull_request_read`, `pull_request_create`, `pull_request_update`, `pull_request_respond`, `pull_request_review`, `pull_request_merge`, `ci_logs`, `ci_rerun`), and the tool-loading helpers `tool_search` and `tool_call`.

## Search history

- `hobotnica_thread_search` checks a bounded part of history per call. When `incomplete` is true, repeat the same request with `cursor` set to `nextCursor`, even after an empty page. A thread may match in several parts of history. For extended scopes, `backfillIncomplete` means indexing is still pending. Repeat the search after indexing finishes.
- `hobotnica_thread_read` with `query` returns matching excerpts oldest first. While `hasMore` is true, repeat the query with `afterPosition` set to `nextPosition`. Each page includes up to 17 entries. `find.totalMatches` counts occurrences, so several may belong to one entry. For the full text, read the same thread with `itemId` and omit `query`. Reading excerpts leaves child task delivery pending.
