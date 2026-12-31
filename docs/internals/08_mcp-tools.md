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
- Every toolkit is registered with `toolkitRegistration(Toolkit, Handlers.layer)` (or an image-tool
  registration) wired into `layerTools` in
  [`McpHttpServer.ts`](../../apps/server/src/mcp/McpHttpServer.ts) (with `layerToolSearch` merged
  at the transport layer), listed in `SERVER_MCP_TOOLKITS` in
  [`McpHttpServer.testkit.ts`](../../apps/server/src/mcp/McpHttpServer.testkit.ts), and mirrored in `KNOWN_HOBOTNICA_TOOLS`
  in [`mcpIdentity.ts`](../../packages/shared/src/mcpIdentity.ts). `McpHttpServer.ts` is the only
  file allowed to touch Effect's `McpServer`; the `hobotnica/no-raw-mcp-registration` rule
  ([`no-raw-mcp-registration.ts`](../../oxlint-plugin-hobotnica/rules/no-raw-mcp-registration.ts))
  fails lint anywhere else, because a raw registration skips the access checks below.

## Access declarations

[`McpToolAccess.ts`](../../apps/server/src/mcp/McpToolAccess.ts) is the only way to build a handler.
`Declaration` has a private constructor guarded by a module token, so a handler cannot be forged by
copying another declaration's fields ([`McpToolAccess.test.ts`](../../apps/server/src/mcp/McpToolAccess.test.ts):
"refuses a declaration or handlers layer that only wears another's fields"). Pick the narrowest
declaration:

| Declaration                       | Use for                                                            | In plan mode           |
| --------------------------------- | ------------------------------------------------------------------ | ---------------------- |
| `reads`, `readsAsCaller`          | Reads; `AsCaller` requires a thread caller.                        | Allowed                |
| `readsHistory`                    | Reads that scan thread history, two at a time across all callers.  | Allowed                |
| `actsAsCaller`, `reportsAsCaller` | Changes to the calling thread itself.                              | Allowed                |
| `writes`                          | Changes owned by no thread.                                        | Allowed                |
| `writesWithCapability`            | Forge and issue tracker writes, gated by a handler capability.     | Refused                |
| `writesThreads`, `startsThreads`  | Changes to or creation of other threads within the caller's modes. | Plan-mode threads only |
| `writesEnvironment`               | Changes to the checkout or environment (worktrees, repositories).  | Refused                |
| `either`                          | One tool with two rules per call.                                  | Per branch             |

- **`readsHistory` protects the Cockpit.** A burst of history reads could occupy every SQLite reader,
  so they share two permits.
- **Read-only runs cannot write.** Write declarations refuse a run whose `workspaceAccess` is
  `"read_only"`. `reportsAsCaller` alone skips the check, because reporting on the caller's own
  thread (`send_to_user`, `html_render`) does not touch the checkout. `Tool.Readonly` does not change
  this: an `actsAsCaller` tool annotated read-only is still hidden from and refused to those runs, so
  every tool Claude pre-approves for them must be listed and callable there.
- **Plan mode cannot write outside Hobotnica.** `writesWithCapability` hides the nine forge and issue
  writes from a plan-mode thread and refuses their calls. Linking (`link_pull_request`, `link_issue`)
  uses `writesThread` and keeps working.
- **Discovery follows the declarations.** Each HTTP server collects the discovery rules while
  building its handlers. Listing and search apply them to the current request before deferred
  activation. A mixed tool stays visible when either branch is available. Discovery can use the
  caller's modes and link fence, but liveness, target, and argument checks belong to invocation.
- **`writesEnvironment` rechecks after waits.** The handler receives the check effect and must run
  it again after any wait, since the caller's modes can change meanwhile.
- **Visibility does not replace access.** `McpSchema.EnabledWhen` with `hiddenFromSubagents`,
  `hiddenFromOutsideClients`, or capability predicates
  ([`McpInvocationContext.ts`](../../apps/server/src/mcp/McpInvocationContext.ts)) hides a tool from
  `tools/list` and answers `tools/call` with not found. The declaration still enforces access on
  every call. Building a handlers layer fails when a thread-bound tool would be
  offered to outside clients ("refuses to build a thread-bound tool that outside clients would be
  offered").
- **A role-gated tool needs both checks.** `hiddenFromNonChiefOfStaffThreads` hides
  `hobotnica_thread_launch` from threads without the role, using the role read for the request. The
  handler runs one Chief of Staff launch at a time and, holding that turn, reloads the caller and
  checks its role, target, and launch cap again before it dispatches, because the owner can remove
  the role mid-call. A role removed after that check does not stop the launch. The limits are in
  [Chief of Staff threads](../../SECURITY.md#chief-of-staff-threads).

For `hobotnica_thread_launch`, omitting `workspaceStrategy` allows a shared checkout when Git
has no suitable base. An explicit `{ type: "worktree" }` requires isolation. MCP resolves the
omitted `baseRef` from the current branch (or a detached commit for a Chief of Staff) before
dispatch and refuses the launch if it cannot. The command and event schemas still require a ref.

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
The push-hooks prompt in [`PullRequestMcpService.ts`](../../apps/server/src/mcp/PullRequestMcpService.ts)
is the reference use.

## Deferred listing

[`McpToolExposure.ts`](../../apps/server/src/mcp/McpToolExposure.ts) serves clients that send the
`hobotnica-tool-exposure: deferred` header (and accept event streams). They first list only the permitted subset of
`DIRECT_TOOLS` (`orchestrator_capabilities`, `delegate_task`, `task_status`, `delegate_wave`,
`hobotnica_thread_wait`, `hobotnica_background_wait`, `request_secret`, `send_to_user`, and
`tool_search`). A successful `tool_search` stages up to 10 matches, which are listed from then on
for that credential. Activation is cleared when the credential is revoked.

`hobotnica-tool-exposure: deferred-proxy` serves agents that never relist. Their list is fixed:
`DIRECT_TOOLS`, `tool_call`, and `hobotnica_submit_output`, which output requests name directly.
`tool_search` returns each unlisted match's `inputSchema` (within a byte cap after the first match), and
`tool_call` runs the match by name.

Both modes add `CHIEF_OF_STAFF_DIRECT_TOOLS` (`hobotnica_thread_launch`) for eligible Chief of Staff
threads. Listing uses the role on the current request. Searching for launch neither activates it
for later requests nor repeats its schema for proxy clients.

- **`tool_call` must dispatch through `McpServer.callTool`.** The nested call then passes the
  target's visibility, decoding, `McpToolAccess` declaration, span and result capture. Never call a
  target's handler directly ([`McpToolAccess.test.ts`](../../apps/server/src/mcp/McpToolAccess.test.ts)
  runs the access matrix both ways).
- **Both direct sets carry `anthropic/alwaysLoad` and `antigravity/alwaysLoad`.**
  [`McpHttpServer.ts`](../../apps/server/src/mcp/McpHttpServer.ts) marks these tools at registration.
  Claude Code and Antigravity load only the visible subset up front. The launch tool's visibility
  check keeps its schema out of ordinary and subagent sessions
  ([`AgentContextBudget.test.ts`](../../apps/server/src/provider/AgentContextBudget.test.ts)).
- Keep a tool out of `DIRECT_TOOLS` unless almost every session needs it before searching; each
  direct tool costs every deferring session context.
- Write descriptions and parameter names that search can match: names score highest, then parameter
  names, then description words. Matches under half the best score are dropped, and `totalMatches`
  says when more than 10 remain. Add a word agents use for a tool family to `SYNONYMS` in
  `McpToolExposure.ts`, not to a description every session pays for.

Enforced by [`McpHttpServer.test.ts`](../../apps/server/src/mcp/McpHttpServer.test.ts) ("lists
optional tools to a deferring client only after tool_search loads them"). Trust rules:
[Deferred ACP MCP discovery](../../SECURITY.md#deferred-acp-mcp-discovery).

## Structured outputs (`hobotnica_submit_output`)

When a run declares an `outputSchema` (up to `MAX_SCHEMA_CHARS` = 32,000 characters, validated in
[`runOutput.ts`](../../apps/server/src/orchestration-v2/runOutput.ts)), the turn prompt instructs
the agent to call `hobotnica_submit_output` with `json` text matching that schema.

- **Read-only callers can answer.** `hobotnica_submit_output` uses `reportsAsCaller` and
  `McpInvocationContext.submitOutputVisible`, so read-only and plan-mode runs can submit output
  without checkout write access while runs not asked for a result do not list it.
- **16 KB delegated cap and resubmit loop.** Delegated results are capped at
  `MAX_DELEGATED_RESULT_BYTES` (`16,000` UTF-8 bytes as compact JSON). Invalid JSON, schema
  mismatches (checked with `onExcessProperty: "error"`), or oversized payloads return a descriptive
  `invalid_request` failure naming what did not fit so the agent can fix and resubmit in the same
  turn.
- **Owed-run rule.** In [`ThreadManagementService.ts`](../../apps/server/src/orchestration-v2/ThreadManagementService.ts)
  (`submitRunOutput`), if the active run did not request output, submission can satisfy the newest
  started non-delegated run that completed without output, provided no `/clear` context boundary
  intervened; a stopped run always refuses late submissions.
  Proven by [`runOutput.test.ts`](../../apps/server/src/orchestration-v2/runOutput.test.ts),
  [`ThreadManagementService.test.ts`](../../apps/server/src/orchestration-v2/ThreadManagementService.test.ts),
  and [`WaveCoordinator.settlement-recovery.test.ts`](../../apps/server/src/orchestration-v2/WaveCoordinator.settlement-recovery.test.ts).

## Context budget workflow

Tool schemas and agent instructions are paid for in every session, so they are budgeted.
Results are paid for on every call: a caller inside a thread gets thread and project rows without
unset or default fields, while outside clients keep every field.

- [`AgentContextBudget.test.ts`](../../apps/server/src/provider/AgentContextBudget.test.ts) measures
  each provider's injected instructions and the advertised tool list against ceilings in
  [`agentContextBudget.json`](../../apps/server/src/provider/agentContextBudget.json), including
  per-caller lists (full, subagent, and the deferred first list). `check:changed` runs it when
  server code is affected.
- When a change exceeds a ceiling, shorten descriptions or schemas first. Raise a ceiling only for a
  deliberate addition, in the same change, and say why in the PR.
- [`AgentInstructionsSmoke.test.ts`](../../apps/server/src/provider/AgentInstructionsSmoke.test.ts)
  requires every advertised tool to have a non-empty description and valid JSON Schema.
- **`tools/list` carries no `outputSchema`.** Effect derives one from each `success` schema, which
  made up three quarters of the response. `withAdvertisedSchemas` drops it, and `toolListWireBytes`
  caps the whole response body, protocol metadata included.
