# Authoring MCP tools

Hobotnica's MCP server exposes orchestration, worktree, pull request, preview, and thread tools to
provider sessions and approved outside clients. This doc owns how tools are declared, gated, listed,
and budgeted. Credential kinds, bearer scopes, and the threat model live in
[04_environment-auth.md](./04_environment-auth.md) and [SECURITY.md](../../SECURITY.md).

## Where a tool lives

- A toolkit is a folder under [`apps/server/src/mcp/toolkits`](../../apps/server/src/mcp/toolkits)
  with `tools.ts` (`Tool.make` definitions, schemas, and annotations) and `handlers.ts` (one
  `McpToolAccess` declaration per tool). Handlers stay thin and call a service method that holds the
  logic, as [`toolkits/worktree/handlers.ts`](../../apps/server/src/mcp/toolkits/worktree/handlers.ts)
  does with `WorktreeMcpService`.
- Every toolkit is registered once in `SERVER_MCP_TOOLKITS` in
  [`McpHttpServer.ts`](../../apps/server/src/mcp/McpHttpServer.ts). That file is the only place
  allowed to touch Effect's `McpServer`; the `hobotnica/no-raw-mcp-registration` rule
  ([`no-raw-mcp-registration.ts`](../../oxlint-plugin-hobotnica/rules/no-raw-mcp-registration.ts))
  fails lint anywhere else, because a raw registration skips the access checks below.

## Access declarations

[`McpToolAccess.ts`](../../apps/server/src/mcp/McpToolAccess.ts) is the only way to build a handler.
`Declaration` has a private constructor guarded by a module token, so a handler cannot be forged by
copying another declaration's fields ([`McpToolAccess.test.ts`](../../apps/server/src/mcp/McpToolAccess.test.ts):
"refuses a declaration or handlers layer that only wears another's fields"). Pick the narrowest
declaration:

| Declaration                       | Use for                                                                  |
| --------------------------------- | ------------------------------------------------------------------------ |
| `reads`, `readsAsCaller`          | Reads; `AsCaller` requires a thread caller.                              |
| `actsAsCaller`, `reportsAsCaller` | Changes to the calling thread itself.                                    |
| `writes`, `writesWithCapability`  | Changes owned by no thread, optionally gated by a handler capability.    |
| `writesThreads`, `startsThreads`  | Changes to or creation of other threads within the caller's modes.       |
| `writesEnvironment`               | Changes to the checkout or environment (worktrees, gates, repositories). |
| `either`                          | One tool with two rules per call.                                        |

- **Read-only runs and clients cannot write.** Write declarations refuse a run whose
  `workspaceAccess` is `"read_only"` and an outside client approved for read-only access.
  `reportsAsCaller` alone skips the workspace check, because reporting on the caller's own thread
  does not touch the checkout.
- **Discovery follows the declarations.** Each HTTP server collects the discovery rules while
  building its handlers. Listing and search apply them to the current request before deferred
  activation. A mixed tool stays visible when either branch is available. Discovery can use the
  caller's modes and link fence, but liveness, target, and argument checks belong to invocation.
- **`writesEnvironment` rechecks after waits.** The handler receives the check effect and must run
  it again after any wait, since the caller's modes can change meanwhile.
- **Visibility is an annotation, not a check.** `McpSchema.EnabledWhen` with `hiddenFromSubagents`,
  `hiddenFromOutsideClients`, or capability predicates controls listing only; the declaration still
  enforces access on every call. Building a handlers layer fails when a thread-bound tool would be
  offered to outside clients ("refuses to build a thread-bound tool that outside clients would be
  offered").

## Refused commands

A decision that refuses a command fails with `reject(command, reason, cause)` from
[`orchestrator/errors.ts`](../../apps/server/src/orchestration-v2/orchestrator/errors.ts), where
`reason` is `invalid`, `not_found`, `conflict`, or `busy`. MCP tools map that reason to a failure
`code` and `retryable` only through `dispatchRejectionFailure` in
[`threadAccess.ts`](../../apps/server/src/mcp/threadAccess.ts), never by matching cause text
([`threadAccess.test.ts`](../../apps/server/src/mcp/threadAccess.test.ts)).

## Asking the person mid-call

[`McpClientInput.ts`](../../apps/server/src/mcp/McpClientInput.ts) lets a handler ask for approval
through MCP elicitation. `askApproval` returns `"accepted"`, `"declined"`, `"unconfirmed"`,
`"asked"`, or `"unavailable"`. A sessionless client receives the request as the call's answer
(`"asked"`) and calls the tool again with the reply, which the handler reads with `answered`. Treat
`"unconfirmed"` as no approval: the client claimed acceptance for a request Hobotnica did not show.
The push-hooks prompt in [`toolkits/pullRequests/handlers.ts`](../../apps/server/src/mcp/toolkits/pullRequests/handlers.ts)
is the reference use.

## Deferred listing

[`McpToolExposure.ts`](../../apps/server/src/mcp/McpToolExposure.ts) serves clients that send the
`hobotnica-tool-exposure: deferred` header (and accept event streams). They first list only the permitted subset of
`DIRECT_TOOLS` (`orchestrator_capabilities`, `delegate_task`, `task_status`, `delegate_wave`,
`hobotnica_thread_wait`, `hobotnica_background_wait`, `request_secret`, `send_to_user`, and
`tool_search`). The same set carries `anthropic/alwaysLoad`, so Claude Code loads it up front. A successful
`tool_search` stages up to 10 matches, which are listed from then on for that credential.
Activation is cleared when the credential is revoked.

- Keep a tool out of `DIRECT_TOOLS` unless almost every session needs it before searching; each
  direct tool costs every deferring session context.
- Write descriptions and parameter names that search can match: names score highest, then parameter
  names, then description words.

Enforced by [`McpHttpServer.test.ts`](../../apps/server/src/mcp/McpHttpServer.test.ts) ("lists
optional tools to a deferring client only after tool_search loads them") and
[`AcpDeferredTools.test.ts`](../../apps/server/src/mcp/AcpDeferredTools.test.ts). Trust rules:
[Deferred ACP MCP discovery](../../SECURITY.md#deferred-acp-mcp-discovery).

## Context budget workflow

Tool schemas and agent instructions are paid for in every session, so they are budgeted.

- [`AgentContextBudget.test.ts`](../../apps/server/src/provider/AgentContextBudget.test.ts) measures
  each provider's injected instructions and the advertised tool list against ceilings in
  [`agentContextBudget.json`](../../apps/server/src/provider/agentContextBudget.json), including
  per-caller lists (full, subagent, and the deferred first list). `check:changed` always runs it.
- When a change exceeds a ceiling, shorten descriptions or schemas first. Raise a ceiling only for a
  deliberate addition, in the same change, and say why in the PR.
- [`AgentInstructionsSmoke.test.ts`](../../apps/server/src/provider/AgentInstructionsSmoke.test.ts)
  requires every advertised tool to have a non-empty description and valid JSON Schema.
