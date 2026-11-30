import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@hobotnica/contracts";
import { McpProviderSessions } from "@hobotnica/provider-core/server/McpProviderSessions";
import * as NodeSqliteClient from "@hobotnica/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { vi } from "vite-plus/test";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../security/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import {
  McpInvocationContext,
  type McpInvocationScope,
  type McpThreadInvocationScope,
} from "../mcp/McpInvocationContext.ts";
import { McpSessionRegistry } from "../mcp/McpSessionRegistry.ts";
import * as McpToolExposure from "../mcp/McpToolExposure.ts";
import { PreviewAutomationBroker } from "../mcp/PreviewAutomationBroker.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { WorktreeSetupRunner } from "../project/WorktreeSetupRunner.ts";
import { IssueService } from "../issue/IssueService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import { LocalAuth } from "../security/LocalAuth.ts";
import { layerTest as layerTestSettings } from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import { DocumentText } from "./DocumentText.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
import budget from "./agentContextBudget.json" with { type: "json" };

// Registration only stores tool definitions, so the handlers' services are never called.
import { VerificationOracleService } from "../vcs/VerificationOracleService.ts";

const toolHandlerServices = Layer.mergeAll(
  Layer.mock(AssetSigner)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({}),
  Layer.mock(OrchestratorV2)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(WorktreeSetupRunner)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestService)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(SecretRequests)({}),
  NodeSqliteClient.layer({ filename: ":memory:" }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-context-budget-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  layerTestSettings(),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
  Layer.mock(VerificationOracleService)({}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

const claudeSystemAppend = () => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    mcpServers: { hobotnica: { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContext = () =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
      { browser: true },
    ),
  )
    .map((entry) => entry.value)
    .join("");

const layerAdvertisedTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);

// Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
it.effect("only request_secret and send_to_user ask Claude Code to load them up front", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const alwaysLoad = mcp.tools
      .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
      .map(({ tool }) => [tool.name, tool._meta]);
    expect(alwaysLoad).toEqual([
      ["request_secret", { "anthropic/alwaysLoad": true }],
      ["send_to_user", { "anthropic/alwaysLoad": true }],
    ]);
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

it.effect("agent context stays within the committed budget", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    // The model sees these fields. outputSchema and annotations are protocol metadata.
    const advertisedTools = mcp.tools.map(({ tool }) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
    const measured = {
      claudeSystemAppendBytes: utf8Bytes(claudeSystemAppend()),
      codexAdditionalContextBytes: utf8Bytes(codexAdditionalContext()),
      mcpToolListJsonBytes: utf8Bytes(JSON.stringify(advertisedTools)),
    };
    const wave = advertisedTools.find((tool) => tool.name === "delegate_wave");
    expect(wave).toBeDefined();
    expect(
      JSON.stringify(wave?.inputSchema.properties?.synthesis).match(/WaveTaskTarget/g),
    ).toHaveLength(1);
    const verifyGate = advertisedTools.find((tool) => tool.name === "hobotnica_verify_gate");
    expect(verifyGate).toBeDefined();
    expect(utf8Bytes(JSON.stringify(verifyGate))).toBeLessThanOrEqual(620);
    expect(measured.claudeSystemAppendBytes).toBeLessThanOrEqual(budget.claudeSystemAppendBytes);
    expect(measured.codexAdditionalContextBytes).toBeLessThanOrEqual(
      budget.codexAdditionalContextBytes,
    );
    expect(measured.mcpToolListJsonBytes, JSON.stringify(measured)).toBeLessThanOrEqual(
      budget.mcpToolListJsonBytes,
    );
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

it.effect("exact-name search matches authenticated tools/list for each caller scope", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("context-budget");
    const outside = {
      environmentId,
      issuedAt: 1,
      requestNamespace: "local-owner-cli",
      capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues"] as const),
      thread: undefined,
      client: { sessionId: "local-owner-cli", label: "Hobotnica CLI", access: "full-access" },
      linkedEnvironments: false,
    } satisfies McpInvocationScope;
    const threadScope = (
      provider: string,
      subagent: boolean,
      forge: boolean,
      backgroundWait = provider === CLAUDE_PROVIDER,
    ) => {
      const session = `${provider}-${subagent}-${forge}-${backgroundWait}`;
      return {
        ...outside,
        requestNamespace: session,
        thread: {
          threadId: ThreadId.make(session),
          providerSessionId: session,
          providerInstanceId: ProviderInstanceId.make(provider),
          subagent,
        },
        client: undefined,
        capabilities: new Set([
          ...outside.capabilities,
          "preview",
          ...(backgroundWait ? (["background-wait"] as const) : []),
        ] as const),
        forge,
      } satisfies McpThreadInvocationScope;
    };
    const threadScopes = [
      ...[CLAUDE_PROVIDER, "codex", "antigravity", "acp"].map((provider) =>
        threadScope(provider, false, true),
      ),
      threadScope("codex", true, true),
      threadScope("codex", false, false),
      threadScope("codex", true, false),
    ];
    const credentials = new Map(threadScopes.map((scope) => [scope.requestNamespace, scope]));
    const services = Layer.mergeAll(
      toolHandlerServices,
      Layer.mock(ServerEnvironment)({ getEnvironmentId: Effect.succeed(environmentId) }),
      Layer.mock(LocalAuth)({
        verifyOwnerToken: (token) => Effect.succeed(token === outside.requestNamespace),
      }),
      Layer.mock(McpSessionRegistry)({
        resolve: (token) => Effect.succeed(credentials.get(token)),
      }),
    );
    // Outside callers cannot call tool_search. Capture the production search service for that scope too.
    using makeExposure = vi.spyOn(McpToolExposure, "make");
    const { http, toolNames } = yield* Effect.gen(function* () {
      const http = yield* HttpRouter.toHttpEffect(
        McpHttpServer.layer.pipe(Layer.provide(services)),
      );
      const server = yield* McpServer.McpServer;
      return { http, toolNames: server.tools.map(({ tool }) => tool.name) };
    }).pipe(Effect.provide(layerAdvertisedTools));
    const searchService = makeExposure.mock.results.at(-1);
    if (searchService?.type !== "return") {
      return yield* Effect.die("MCP search service was not installed.");
    }
    const exposure = searchService.value;

    const decodeList = Schema.decodeUnknownEffect(
      Schema.Struct({ result: McpSchema.ListToolsResult }),
    );
    const scopes: ReadonlyArray<McpInvocationScope> = [...threadScopes, outside];
    const version = "2026-07-28";
    for (const scope of scopes) {
      const response = yield* http.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("http://127.0.0.1/mcp", {
              method: "POST",
              headers: {
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${scope.requestNamespace}`,
                "content-type": "application/json",
                "mcp-method": "tools/list",
                "mcp-protocol-version": version,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/list",
                params: {
                  _meta: {
                    "io.modelcontextprotocol/protocolVersion": version,
                    "io.modelcontextprotocol/clientCapabilities": {},
                    "io.modelcontextprotocol/clientInfo": {
                      name: scope.thread?.providerInstanceId ?? "context-budget",
                      version: "1",
                    },
                  },
                },
              }),
            }),
          ),
        ),
      );
      expect(response.status, scope.requestNamespace).toBe(200);
      const { result } = yield* Effect.promise(() =>
        HttpServerResponse.toWeb(response).json(),
      ).pipe(Effect.flatMap(decodeList));
      const listed = new Set(result.tools.map(({ name }) => name));
      expect(listed.has("tool_search")).toBe(false);
      expect(listed.has("watch_pull_request")).toBe(scope.thread?.subagent !== true);
      expect(listed.has("pull_request_read")).toBe(scope.forge !== false);
      expect(listed.has("preview_status")).toBe(scope.thread !== undefined);
      expect(listed.has("hobotnica_background_wait")).toBe(
        scope.thread !== undefined && scope.capabilities.has("background-wait"),
      );
      const searched = new Set<string>();
      for (const name of toolNames) {
        const results = yield* exposure
          .search(scope.requestNamespace, name)
          .pipe(Effect.provideService(McpInvocationContext, scope));
        for (const tool of results) {
          expect(
            listed.has(tool.name),
            `${scope.requestNamespace} search(${name}) -> ${tool.name}`,
          ).toBe(true);
        }
        if (results.some((tool) => tool.name === name)) {
          searched.add(name);
        }
      }
      expect(searched, scope.requestNamespace).toEqual(listed);
    }
  }),
);
