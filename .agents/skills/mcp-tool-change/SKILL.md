---
name: mcp-tool-change
description: Procedure for adding, renaming or changing a Hobotnica MCP tool, its schema, description or access rule, so the toolkit, McpToolAccess declaration, McpHttpServer registration, deferred listing, instruction smoke tests and agent context budget stay aligned. Use when editing apps/server/src/mcp/toolkits or McpToolExposure.ts.
---

# Change an MCP tool

[08_mcp-tools.md](../../../docs/internals/08_mcp-tools.md) owns the rules; this is the order to apply them. Every step has a test that fails if you skip it.

1. **Toolkit.** Define the tool in its toolkit's `tools.ts` under [apps/server/src/mcp/toolkits](../../../apps/server/src/mcp/toolkits/) (`Tool.make`, schema, annotations). Keep the handler thin: put the logic in a service method.
2. **Access declaration.** In the toolkit's `handlers.ts`, build the handler with the narrowest [McpToolAccess.ts](../../../apps/server/src/mcp/McpToolAccess.ts) declaration (`reads` before `readsAsCaller` before any `writes*`; `readsHistory` for reads that scan thread history, so a burst leaves SQLite readers for the Cockpit). `actsAsCaller` is a write declaration: it refuses read-only runs even when the tool is annotated `Tool.Readonly`. Write declarations refuse `workspaceAccess: "read_only"`; a `writesEnvironment` handler reruns its check after every wait. Visibility predicates (`hiddenFromSubagents`, `hiddenFromOutsideClients` in [McpInvocationContext.ts](../../../apps/server/src/mcp/McpInvocationContext.ts), set with `EnabledWhen`) apply to both `tools/list` and `tools/call`, but never replace the access declaration.
3. **Registration.** Register a new toolkit with `toolkitRegistration(Toolkit, Handlers.layer)` (or an image-tool registration) wired into `layerTools` in [McpHttpServer.ts](../../../apps/server/src/mcp/McpHttpServer.ts) (the only file allowed to touch `McpServer`, enforced by `hobotnica/no-raw-mcp-registration`), list the toolkit in `SERVER_MCP_TOOLKITS` in [McpHttpServer.testkit.ts](../../../apps/server/src/mcp/McpHttpServer.testkit.ts), and add every tool name to `KNOWN_HOBOTNICA_TOOLS` in [mcpIdentity.ts](../../../packages/shared/src/mcpIdentity.ts).
4. **Claude read-only allowlist.** Any change to `Tool.Readonly` on a tool in the core read-only toolkits (`OrchestratorToolkit`, `ThreadToolkit`, `WorktreeToolkit`, `ProjectToolkit`, `PreviewStandardToolkit.tools.preview_status`, `HtmlToolkit`, `MessageToolkit`) must update `CLAUDE_READ_ONLY_HOBOTNICA_MCP_ALLOWED_TOOLS` in [ClaudeAdapterV2.mcp.ts](../../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.mcp.ts).
5. **Deferred listing.** Leave the tool out of `DIRECT_TOOLS` in [McpToolExposure.ts](../../../apps/server/src/mcp/McpToolExposure.ts) unless almost every session needs it before `tool_search`: [McpHttpServer.ts](../../../apps/server/src/mcp/McpHttpServer.ts) also marks each direct tool `anthropic/alwaysLoad` and `antigravity/alwaysLoad`, so it costs every session context. Give it a searchable name, parameter names and description.
6. **Instruction smoke.** Run [AgentInstructionsSmoke.test.ts](../../../apps/server/src/provider/AgentInstructionsSmoke.test.ts); it requires a non-empty description and valid JSON Schema for every advertised tool, and pins wording other tools rely on. Update instruction text in `@hobotnica/provider-core` when the tool changes how agents should work.
7. **Context budget.** Run [AgentContextBudget.test.ts](../../../apps/server/src/provider/AgentContextBudget.test.ts). When it fails, shorten descriptions and schemas first. Raise a ceiling in [agentContextBudget.json](../../../apps/server/src/provider/agentContextBudget.json) only for a deliberate addition, and only after writing down the measured value, the old ceiling, and why the bytes are worth paying in every session; put that justification in the PR. Never bump it to make a red test green.

## Verify

```sh
vp test run apps/server/src/mcp/McpToolAccess.test.ts apps/server/src/mcp/McpHttpServer.test.ts apps/server/src/mcp/mcpIdentityGate.test.ts apps/server/src/mcp/mcpDocs.docs.test.ts
vp test run apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.permissions-mcp.test.ts
vp test run apps/server/src/provider/AgentInstructionsSmoke.test.ts apps/server/src/provider/AgentContextBudget.test.ts
vp run check:changed
```

When the tool's wire shape reaches the cockpit, also follow [wire-contract-change](../wire-contract-change/SKILL.md).
