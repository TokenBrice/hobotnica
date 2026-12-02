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
| `writesOwnerWork`                 | Work run for the environment owner, such as workflow runs.               |
| `writesEnvironment`               | Changes to the checkout or environment (worktrees, gates, repositories). |
| `either`                          | One tool with two rules per call.                                        |

- **Read-only runs and clients cannot write.** Write declarations refuse a run whose
  `workspaceAccess` is `"read_only"` and an outside client approved for read-only access.
  `reportsAsCaller` alone skips the workspace check, because reporting on the caller's own thread
  does not touch the checkout.
- **`writesEnvironment` rechecks after waits.** The handler receives the check effect and must run
  it again after any wait, since the caller's modes can change meanwhile. Verification tools add
  `checkVerificationWrite`, which requires a live local Full access thread in Default mode
  (`hasVerificationAuthority` in [`McpInvocationContext.ts`](../../apps/server/src/mcp/McpInvocationContext.ts)).
- **Visibility is an annotation, not a check.** `McpSchema.EnabledWhen` with `hiddenFromSubagents`,
  `hiddenFromOutsideClients`, or capability predicates controls listing only; the declaration still
  enforces access on every call. Building a handlers layer fails when a thread-bound tool would be
  offered to outside clients ("refuses to build a thread-bound tool that outside clients would be
  offered").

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
`hobotnica-tool-exposure: deferred` header (and accept event streams). They first list only
`DIRECT_TOOLS` (`orchestrator_capabilities`, `delegate_task`, `task_status`, `delegate_wave`,
`hobotnica_thread_wait`, `request_secret`, `send_to_user`, and `tool_search`). A successful
`tool_search` stages up to 10 matches, which are listed from then on for that credential.
Activation is cleared when the credential is revoked and never applies to worker runs.

- Keep a tool out of `DIRECT_TOOLS` unless almost every session needs it before searching; each
  direct tool costs every deferring session context.
- Write descriptions and parameter names that search can match: names score highest, then parameter
  names, then description words.

Enforced by [`McpHttpServer.test.ts`](../../apps/server/src/mcp/McpHttpServer.test.ts) ("lists
optional tools to a deferring client only after tool_search loads them") and
[`AcpDeferredTools.test.ts`](../../apps/server/src/mcp/AcpDeferredTools.test.ts). Trust rules:
[Deferred ACP MCP discovery](../../SECURITY.md#deferred-acp-mcp-discovery).

## Worker retries and write claims

Provider workers can repeat a tool call after a server restart. [`WorkerToolCalls.ts`](../../apps/server/src/mcp/WorkerToolCalls.ts)
decides what may run again:

- A call is safely retryable only if annotated `Tool.Idempotent` and either `Tool.Readonly` or not
  `Tool.OpenWorld` (`isSafeWorkerToolRetry`).
- Any other call needs the worker's invocation ID header (`x-hobotnica-worker-invocation-id`) and
  claims a one-shot secret-store record keyed by run, tool, payload, and invocation. A second claim
  fails, and the call returns `server_restarted_outcome_unknown` instead of acting twice.
- Annotate honestly: marking a side-effecting tool idempotent lets a restart repeat it.

Enforced by [`WorkerToolCalls.test.ts`](../../apps/server/src/mcp/WorkerToolCalls.test.ts) ("blocks
an ambiguous PR response across a restart and admits an idempotent read").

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
