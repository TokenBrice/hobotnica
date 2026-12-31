import { MCP_TOOL_EXPOSURE_HEADER, type McpToolExposureMode } from "@hobotnica/shared/mcpApp";
import { ANTIGRAVITY_NATIVE_TOOL_INSTRUCTIONS } from "./acp/AntigravityAcpSupport.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import { hobotnicaAcpPromptWithInstructions } from "@hobotnica/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@hobotnica/provider-core/server/runtimeInstructions";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type IssueDetail,
  IssueUnavailableError,
  IssueTrackerKind,
  MessageId,
  type OrchestrationV2ChiefOfStaffScope,
  type OrchestrationV2Run,
  OrchestratorMcpCapabilitiesResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
  ThreadId,
  type ThreadIssueLink,
} from "@hobotnica/contracts";
import { McpProviderSessions } from "@hobotnica/provider-core/server/McpProviderSessions";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { vi } from "vite-plus/test";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../security/ServerSecretStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { GitManager } from "../git/GitManager.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { layerInProcessMcpServer } from "../mcp/McpHttpServer.testkit.ts";
import {
  McpInvocationContext,
  type McpInvocationScope,
  type McpThreadInvocationScope,
} from "../mcp/McpInvocationContext.ts";
import { layerTestSubagentActivity, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { McpSessionRegistry } from "../mcp/McpSessionRegistry.ts";
import * as McpToolExposure from "../mcp/McpToolExposure.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { makeThreadProjection } from "../mcp/OrchestratorMcpService.testkit.ts";
import { PreviewAutomationBroker } from "../mcp/PreviewAutomationBroker.ts";
import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/claudeQueryOptions.ts";
import { CLAUDE_READ_ONLY_HOBOTNICA_MCP_ALLOWED_TOOLS } from "../orchestration-v2/Adapters/ClaudeAdapterV2.mcp.ts";
import { CLAUDE_PROVIDER } from "../orchestration-v2/Adapters/claudeIdentity.ts";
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
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";
import budget from "./agentContextBudget.json" with { type: "json" };

// Registration only stores tool definitions, so the handlers' services are never called.

const toolHandlerServices = Layer.mergeAll(
  Layer.mock(AssetSigner)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({
    watchCredential: () => undefined,
    toolResultEpoch: () => Effect.succeed(0),
    recordToolResult: () => Effect.void,
  }),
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
  configTest("hobotnica-agent-context-budget-"),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  layerTestSettings(),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadIssueService)({ linkedThreads: () => Effect.succeed({ threads: [] }) }),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
).pipe(Layer.provideMerge(layerNodePlatform));

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");
const encodeCapabilitiesResult = Schema.encodeEffect(OrchestratorMcpCapabilitiesResult);

const expectBudgets = (
  entries: ReadonlyArray<readonly [label: string, measuredBytes: number, ceilingBytes: number]>,
) => {
  const failures = entries
    .filter(([, measuredBytes, ceilingBytes]) => measuredBytes > ceilingBytes)
    .map(([label, measuredBytes, ceilingBytes]) => {
      const delta = measuredBytes - ceilingBytes;
      return `${label}: measured ${measuredBytes} bytes vs ceiling ${ceilingBytes} bytes (delta +${delta} bytes)`;
    });
  expect(failures, failures.join("\n")).toEqual([]);
};

const expectWithinBudget = (label: string, measuredBytes: number, ceilingBytes: number) => {
  expectBudgets([[label, measuredBytes, ceilingBytes]]);
};

const claudeSystemAppend = (
  subagent = false,
  chiefOfStaffScope?: OrchestrationV2ChiefOfStaffScope,
) => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    subagent,
    chiefOfStaffScope,
    browserToolsAvailable: true,
    mcpServers: { hobotnica: { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContext = (
  subagent = false,
  chiefOfStaffScope?: OrchestrationV2ChiefOfStaffScope,
) =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high", subagent },
      { browser: true },
      chiefOfStaffScope,
    ),
  )
    .map((entry) => entry.value)
    .join("");

const layerAdvertisedTools = McpHttpServer.layerTools.pipe(
  Layer.provide(layerTestSubagentActivity),
  Layer.provideMerge(layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);

const acpInstructions = (
  harness: "ACP" | "Antigravity",
  subagent = false,
  proxiesHobotnicaMcp = false,
  chiefOfStaffScope?: OrchestrationV2ChiefOfStaffScope,
) => {
  const fallback = harness === "Antigravity" ? "none" : "shell";
  const prompt = hobotnicaAcpPromptWithInstructions({
    prompt: "",
    state: {
      interactionMode: "default",
      hasHobotnicaMcp: true,
      subagent,
      browserToolsAvailable: true,
      mcpFallback: fallback,
      proxiesHobotnicaMcp,
      ...(chiefOfStaffScope === undefined ? {} : { chiefOfStaffScope }),
    },
  }).split("\n\n<user_request>")[0]!;
  return [
    prompt,
    buildRuntimeInstructions({ harness, subagent }),
    ...(harness === "Antigravity" ? [ANTIGRAVITY_NATIVE_TOOL_INSTRUCTIONS] : []),
  ].join("\n\n");
};

const budgetCapabilityModel = (
  slug: string,
  name: string,
  options: ReadonlyArray<{
    readonly id: string;
    readonly values: ReadonlyArray<string>;
    readonly defaultValue?: string;
  }> = [],
): ServerProviderModel => ({
  slug,
  name,
  isCustom: false,
  capabilities:
    options.length === 0
      ? null
      : {
          optionDescriptors: options.map((option) => ({
            id: option.id,
            label: option.id,
            type: "select" as const,
            options: option.values.map((value) => ({
              id: value,
              label: value,
              ...(option.defaultValue === value ? { isDefault: true } : {}),
            })),
            ...(option.defaultValue === undefined ? {} : { currentValue: option.defaultValue }),
          })),
        },
});

const budgetCapabilitiesProviders = (): ReadonlyArray<ServerProvider> => {
  const checkedAt = "2026-01-01T00:00:00.000Z";
  const provider = (
    id: string,
    driver: string,
    displayName: string,
    models: ReadonlyArray<ServerProviderModel>,
  ): ServerProvider => ({
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make(driver),
    displayName,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models,
    slashCommands: [],
    skills: [],
    supportedRuntimeModes: ["approval-required", "full-access"],
  });
  return [
    provider("codex", "codex", "Codex", [
      budgetCapabilityModel("gpt-6.1-sol", "GPT-6.1 Sol", [
        {
          id: "reasoningEffort",
          values: ["low", "medium", "high", "xhigh"],
          defaultValue: "high",
        },
      ]),
      budgetCapabilityModel("gpt-6.1-mini", "GPT-6.1 Mini", [
        { id: "reasoningEffort", values: ["low", "medium", "high"], defaultValue: "medium" },
      ]),
    ]),
    provider(CLAUDE_PROVIDER, CLAUDE_PROVIDER, "Claude", [
      budgetCapabilityModel("claude-opus-5-5", "Claude Opus 5.5", [
        { id: "effort", values: ["low", "medium", "high", "max"], defaultValue: "high" },
      ]),
      budgetCapabilityModel("claude-sonnet-5-5", "Claude Sonnet 5.5", [
        { id: "effort", values: ["low", "medium", "high"], defaultValue: "medium" },
      ]),
    ]),
    provider("antigravity", "antigravity", "Antigravity", [
      budgetCapabilityModel("gemini-4-neon", "Gemini 4 Neon", [
        { id: "thinking", values: ["low", "medium", "high"], defaultValue: "high" },
      ]),
      budgetCapabilityModel("gemini-4-flash", "Gemini 4 Flash", [
        { id: "thinking", values: ["low", "medium"], defaultValue: "medium" },
      ]),
    ]),
    provider("grok", "grok", "Grok", [
      budgetCapabilityModel("grok-5-code", "Grok 5 Code", [
        { id: "reasoningEffort", values: ["low", "high"], defaultValue: "high" },
      ]),
    ]),
    provider("deepseek", "deepseek", "DeepSeek", [
      budgetCapabilityModel("deepseek-reasoner", "DeepSeek Reasoner"),
    ]),
  ];
};

const toolListBytes = (
  tools: ReadonlyArray<Pick<McpSchema.Tool, "name" | "description" | "inputSchema">>,
) =>
  utf8Bytes(
    JSON.stringify(
      tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    ),
  );

// Removed in v0.2.9; neither tools/list nor tools/call may expose them again.
const RETIRED_TOOLS = [
  "preview_recording",
  "hobotnica_worktree_add_repo",
  "hobotnica_checkpoint_diff",
  "hobotnica_verify_gate",
  "hobotnica_verify_gate_list",
] as const;

// Claude Code and Antigravity load these tools up front instead of behind ToolSearch or lazy wrappers.
it.effect("asks Claude Code and Antigravity to load exactly the direct tools up front", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const alwaysLoad = mcp.tools.filter(
      ({ tool }) =>
        tool._meta?.["anthropic/alwaysLoad"] !== undefined ||
        tool._meta?.["antigravity/alwaysLoad"] !== undefined,
    );
    for (const { tool } of alwaysLoad) {
      expect(tool._meta, tool.name).toEqual({
        "anthropic/alwaysLoad": true,
        "antigravity/alwaysLoad": true,
      });
    }
    expect(new Set(alwaysLoad.map(({ tool }) => tool.name))).toEqual(
      new Set(
        [...McpToolExposure.DIRECT_TOOLS, ...McpToolExposure.CHIEF_OF_STAFF_DIRECT_TOOLS].filter(
          (name) => name !== McpToolExposure.TOOL_SEARCH,
        ),
      ),
    );
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

it.effect("agent context stays within the committed budget", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    // The model sees these fields; annotations are protocol metadata, which toolListWireBytes counts.
    const advertisedTools = mcp.tools.map(({ tool }) => tool);
    expect(
      advertisedTools.flatMap(({ name, outputSchema }) =>
        outputSchema === undefined ? [] : [name],
      ),
      "outputSchema is unread and costs three times the rest of tools/list",
    ).toEqual([]);
    const measured = {
      claudeSystemAppendBytes: utf8Bytes(claudeSystemAppend()),
      codexAdditionalContextBytes: utf8Bytes(codexAdditionalContext()),
      antigravityInstructionsBytes: utf8Bytes(acpInstructions("Antigravity")),
      acpInstructionsBytes: utf8Bytes(acpInstructions("ACP")),
      claudeChildSystemAppendBytes: utf8Bytes(claudeSystemAppend(true)),
      codexChildAdditionalContextBytes: utf8Bytes(codexAdditionalContext(true)),
      antigravityChildInstructionsBytes: utf8Bytes(acpInstructions("Antigravity", true)),
      acpChildInstructionsBytes: utf8Bytes(acpInstructions("ACP", true)),
    };
    const wave = advertisedTools.find((tool) => tool.name === "delegate_wave");
    expect(wave).toBeDefined();
    expect(wave?.inputSchema).not.toHaveProperty("$defs");
    expect(JSON.stringify(wave?.inputSchema)).not.toContain("$ref");
    expectBudgets([
      ...(Object.keys(measured) as ReadonlyArray<keyof typeof measured>).map(
        (key) => [key, measured[key], budget[key]] as const,
      ),
      ["mcpToolListJsonBytes", toolListBytes(advertisedTools), budget.mcpToolListJsonBytes],
      // Grok, DeepSeek and GLM swap one line in for `tool_call`, within the same ceilings.
      [
        "acpInstructionsBytes (proxy)",
        utf8Bytes(acpInstructions("ACP", false, true)),
        budget.acpInstructionsBytes,
      ],
      [
        "acpChildInstructionsBytes (proxy)",
        utf8Bytes(acpInstructions("ACP", true, true)),
        budget.acpChildInstructionsBytes,
      ],
    ]);
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

// Only Chief of Staff threads pay this, on top of the ordinary ceilings above.
const CHIEF_OF_STAFF_MAX_EXTRA_BYTES = 1_000;
const CHIEF_OF_STAFF_MAX_EXTRA_TOOL_BYTES = 2_300;

it("a Chief of Staff thread adds one short section to the ordinary instructions", () => {
  for (const scope of ["project", "global"] as const) {
    expectBudgets([
      [
        `claude ${scope}`,
        utf8Bytes(claudeSystemAppend(false, scope)) - utf8Bytes(claudeSystemAppend()),
        CHIEF_OF_STAFF_MAX_EXTRA_BYTES,
      ],
      [
        `codex ${scope}`,
        utf8Bytes(codexAdditionalContext(false, scope)) - utf8Bytes(codexAdditionalContext()),
        CHIEF_OF_STAFF_MAX_EXTRA_BYTES,
      ],
      ...(["ACP", "Antigravity"] as const).map(
        (harness) =>
          [
            `${harness} ${scope}`,
            utf8Bytes(acpInstructions(harness, false, false, scope)) -
              utf8Bytes(acpInstructions(harness)),
            CHIEF_OF_STAFF_MAX_EXTRA_BYTES,
          ] as const,
      ),
    ]);
    expect(claudeSystemAppend(true, scope)).toBe(claudeSystemAppend(true));
    expect(codexAdditionalContext(true, scope)).toBe(codexAdditionalContext(true));
    expect(acpInstructions("ACP", true, false, scope)).toBe(acpInstructions("ACP", true));
  }
});

it.effect("orchestrator_capabilities result stays within the committed budget", () =>
  Effect.gen(function* () {
    const providers = budgetCapabilitiesProviders();
    const threadId = ThreadId.make("context-budget-capabilities");
    const shell = liveThreadShell(threadId);
    const scope: McpThreadInvocationScope = {
      environmentId: EnvironmentId.make("context-budget"),
      issuedAt: 1,
      requestNamespace: "context-budget-capabilities",
      capabilities: new Set(["orchestration"] as const),
      thread: {
        threadId,
        providerSessionId: "context-budget-capabilities",
        providerInstanceId: shell.providerInstanceId,
      },
      client: undefined,
    };
    const projection = makeThreadProjection({
      thread: {
        id: threadId,
        projectId: shell.projectId,
        title: shell.title,
        createdBy: shell.createdBy,
        creationSource: shell.creationSource,
        modelSelection: shell.modelSelection,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
      },
      runs: [],
      subagents: [],
    });
    const capabilitiesLayer = OrchestratorMcpService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          toolHandlerServices,
          layerTestSubagentActivity,
          Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed(providers) }),
          Layer.mock(ProviderAdapterRegistryV2)({
            list: () => Effect.succeed(providers.map(({ instanceId }) => instanceId)),
            get: (instanceId) =>
              Effect.succeed({
                instanceId,
                maxConcurrentDelegatedSessions: instanceId === "deepseek" ? 128 : 32,
              } as never),
          }),
          Layer.mock(ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            getThreadRecords: () => Effect.succeed(projection),
          }),
        ),
      ),
    );
    const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
      Effect.provide(capabilitiesLayer),
    );
    const result = yield* service.capabilities(scope);
    const encoded = yield* encodeCapabilitiesResult(result);
    const measured = utf8Bytes(JSON.stringify(encoded));
    expectWithinBudget("capabilitiesResultBytes", measured, budget.capabilitiesResultBytes);
  }),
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
    } satisfies McpInvocationScope;
    const threadScope = (
      provider: string,
      {
        subagent = false,
        forge = true,
        preview = true,
        deferred = false,
        issueTracker = true,
        outputSchema = false,
        chiefOfStaff = false,
      } = {},
    ) => {
      const session = [
        provider,
        subagent,
        forge,
        preview,
        deferred,
        issueTracker,
        outputSchema,
        ...(chiefOfStaff ? ["chief-of-staff"] : []),
      ].join("-");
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
          ...(preview ? (["preview"] as const) : []),
          ...(provider === CLAUDE_PROVIDER ? (["background-wait"] as const) : []),
        ] as const),
        forge,
        issueTracker,
        ...(subagent ? { submitOutput: outputSchema } : {}),
      } satisfies McpThreadInvocationScope;
    };
    const budgetScopes = {
      topLevelFull: threadScope(CLAUDE_PROVIDER),
      topLevelNoPreviewNoForge: threadScope("codex", {
        forge: false,
        preview: false,
        issueTracker: false,
      }),
      topLevelNoPreviewNoForgeWithTracker: threadScope("codex", {
        forge: false,
        preview: false,
      }),
      subagent: threadScope("codex", { subagent: true }),
      deferredFirstList: threadScope("codex", { deferred: true }),
    };
    const chiefOfStaff = threadScope(CLAUDE_PROVIDER, { chiefOfStaff: true });
    const trackerless = budgetScopes.topLevelNoPreviewNoForge;
    const tracked = budgetScopes.topLevelNoPreviewNoForgeWithTracker;
    const trackedProject = ProjectId.make(tracked.thread.threadId);
    const linkedIssue = {
      projectId: trackedProject,
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "owner/repo",
      key: "7",
      displayKey: "#7",
      title: "Stored issue",
      url: "https://github.com/owner/repo/issues/7",
      source: "agent",
      linkedAt: "2026-01-01T00:00:00.000Z",
    } satisfies ThreadIssueLink;
    const reviewer = {
      ...threadScope("deepseek", { subagent: true, outputSchema: true }),
      workspaceAccess: "read_only",
    } satisfies McpThreadInvocationScope;
    const claudeReviewer = {
      ...threadScope(CLAUDE_PROVIDER, { subagent: true, outputSchema: true }),
      workspaceAccess: "read_only",
    } satisfies McpThreadInvocationScope;
    const readOnlyRun = threadScope("deepseek", { subagent: true });
    const threadScopes = [
      reviewer,
      claudeReviewer,
      readOnlyRun,
      ...Object.values(budgetScopes),
      chiefOfStaff,
      ...BUILT_IN_DRIVERS.map((driver) => threadScope(driver.driverKind)),
      threadScope("codex", { subagent: true, issueTracker: false, outputSchema: true }),
    ].filter(
      (scope, index, all) =>
        all.findIndex((other) => other.requestNamespace === scope.requestNamespace) === index,
    );
    const credentials = new Map(
      threadScopes.map(
        ({ forge: _forge, issueTracker: _tracker, submitOutput: _output, ...credential }) =>
          [credential.requestNamespace, credential] as const,
      ),
    );
    const shellFor = (threadId: ThreadId) => ({
      ...liveThreadShell(threadId),
      providerInstanceId:
        credentials.get(threadId)?.thread.providerInstanceId ?? ProviderInstanceId.make("codex"),
      projectId: ProjectId.make(threadId),
      ...(threadId === trackerless.thread.threadId ? { issues: [linkedIssue] } : {}),
      ...(threadId === chiefOfStaff.thread.threadId
        ? { chiefOfStaffScope: "project" as const }
        : {}),
    });
    const scopeForProject = (projectId: ProjectId) =>
      threadScopes.find((scope) => String(scope.thread.threadId) === projectId);
    const getThreadShell = (threadId: ThreadId) => Effect.succeed(shellFor(threadId));
    const services = Layer.mergeAll(
      toolHandlerServices,
      Layer.mock(ProjectionStoreV2)({
        getThreadShell,
        getRun: (threadId, id) => {
          const thread = shellFor(threadId);
          return Effect.succeed({
            id,
            threadId,
            ordinal: 1,
            ...(threadId === readOnlyRun.thread.threadId
              ? { workspaceAccess: "read_only" as const }
              : {}),
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("context-budget"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: thread.createdAt,
            startedAt: thread.createdAt,
            completedAt: null,
            contextHandoffId: null,
            ...(scopeForProject(thread.projectId)?.submitOutput === true
              ? { outputSchema: { type: "object" } }
              : {}),
          } satisfies OrchestrationV2Run);
        },
      }),
      Layer.mock(ThreadManagementService)({ getThreadShell }),
      Layer.mock(OrchestratorV2)({ getThreadShell }),
      Layer.mock(PullRequestService)({
        servesProject: (projectId) => Effect.succeed(scopeForProject(projectId)?.forge !== false),
      }),
      Layer.mock(IssueService)({
        projectScope: (projectId) =>
          scopeForProject(projectId)?.issueTracker === false
            ? Effect.fail(new IssueUnavailableError({ reason: "tracker-unsupported" }))
            : Effect.succeed({
                projectId,
                tracker: linkedIssue.tracker,
                host: linkedIssue.host,
                scope: linkedIssue.scope,
              }),
        detail: (ref) => {
          expect(ref).toMatchObject({ projectId: trackedProject, key: linkedIssue.key });
          return Effect.succeed({
            ...ref,
            host: linkedIssue.host,
            title: linkedIssue.title,
            displayKey: linkedIssue.displayKey,
            url: linkedIssue.url,
            author: null,
            state: { category: "open", name: "open" },
            createdAt: linkedIssue.linkedAt,
            updatedAt: linkedIssue.linkedAt,
            closedAt: null,
            assignees: [],
            labels: [],
            commentCount: 0,
            projectTitle: "Tracked project",
            writable: true,
            capabilities: {
              create: true,
              edit: true,
              comment: true,
              labels: true,
              assignees: true,
              linkedPullRequests: false,
              events: false,
              search: true,
            },
            viewerPermissions: {
              setState: true,
              comment: true,
              edit: true,
              labels: true,
              assignees: true,
            },
            states: [],
            viewer: null,
            body: "",
            comments: [],
            commentsCursor: null,
            events: [],
            linkedPullRequests: [],
          } satisfies IssueDetail);
        },
      }),
      Layer.mock(ServerEnvironment)({ getEnvironmentId: Effect.succeed(environmentId) }),
      Layer.mock(LocalAuth)({
        verifyOwnerToken: (token) => Effect.succeed(token === outside.requestNamespace),
      }),
      Layer.mock(McpSessionRegistry)({
        resolve: (token) => {
          const scope = credentials.get(token);
          return Effect.succeed(
            scope === undefined
              ? undefined
              : {
                  ...scope,
                  toolExposure: { activated: new Set<string>(), revoked: false },
                },
          );
        },
      }),
    );
    // Outside callers cannot call tool_search. Capture the production search service for that scope too.
    using makeExposure = vi.spyOn(McpToolExposure, "make");
    const { http, toolNames } = yield* Effect.gen(function* () {
      const http = yield* HttpRouter.toHttpEffect(
        McpHttpServer.layer.pipe(Layer.provide(services), Layer.provide(layerTestSubagentActivity)),
      );
      const server = yield* McpServer.McpServer;
      return { http, toolNames: server.tools.map(({ tool }) => tool.name) };
    }).pipe(Effect.provide(McpServer.McpServer.layer));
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
    const request = (
      scope: McpInvocationScope,
      deferred: false | McpToolExposureMode,
      method: "tools/list" | "tools/call",
      params: Readonly<Record<string, unknown>> = {},
    ) =>
      http.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("http://127.0.0.1/mcp", {
              method: "POST",
              headers: {
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${scope.requestNamespace}`,
                "content-type": "application/json",
                "mcp-method": method,
                ...(method === "tools/call" && typeof params.name === "string"
                  ? { "mcp-name": params.name }
                  : {}),
                ...(deferred === false ? {} : { [MCP_TOOL_EXPOSURE_HEADER]: deferred }),
                "mcp-protocol-version": version,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method,
                params: {
                  ...params,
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

    const deferredList = (scope: McpInvocationScope, mode: McpToolExposureMode) =>
      request(scope, mode, "tools/list").pipe(
        Effect.flatMap((response) =>
          Effect.promise(() => HttpServerResponse.toWeb(response).json()),
        ),
        Effect.flatMap(decodeList),
        Effect.map(({ result }) => result.tools),
      );
    const callerBudgetChecks: Array<readonly [string, number, number]> = [];
    let ordinaryTools: typeof McpSchema.ListToolsResult.Type.tools = [];
    for (const scope of scopes) {
      const deferred = scope === budgetScopes.deferredFirstList;
      const response = yield* request(scope, deferred ? "deferred" : false, "tools/list");
      expect(response.status, scope.requestNamespace).toBe(200);
      const wireBody = yield* Effect.promise(() => HttpServerResponse.toWeb(response).text());
      const { result } = yield* decodeList(JSON.parse(wireBody));
      const listed = new Set(result.tools.map(({ name }) => name));
      for (const retired of RETIRED_TOOLS) expect(listed.has(retired), retired).toBe(false);
      for (const [name, budgetScope] of Object.entries(budgetScopes)) {
        if (scope === budgetScope) {
          callerBudgetChecks.push([
            `callerToolListJsonBytes.${name}`,
            toolListBytes(result.tools),
            budget.callerToolListJsonBytes[name as keyof typeof budgetScopes],
          ]);
          if (name === "topLevelFull") ordinaryTools = result.tools;
          if (name === "topLevelFull" || name === "deferredFirstList") {
            callerBudgetChecks.push([
              `toolListWireBytes.${name}`,
              utf8Bytes(wireBody),
              budget.toolListWireBytes[name],
            ]);
          }
        }
      }
      if (scope === chiefOfStaff) {
        for (const mode of ["full", "deferred", "deferred-proxy"] as const) {
          const ordinary =
            mode === "full" ? ordinaryTools : yield* deferredList(budgetScopes.topLevelFull, mode);
          const chief = mode === "full" ? result.tools : yield* deferredList(scope, mode);
          const label = `Chief of Staff ${mode} tool list`;
          expect(
            ordinary.some(({ name }) => name === "hobotnica_thread_launch"),
            mode,
          ).toBe(false);
          const launch = chief.find(({ name }) => name === "hobotnica_thread_launch");
          expect(launch?._meta, label).toEqual({
            "anthropic/alwaysLoad": true,
            "antigravity/alwaysLoad": true,
          });
          expect(
            chief.filter((tool) => tool !== launch),
            label,
          ).toEqual(ordinary);
          callerBudgetChecks.push([
            label,
            toolListBytes(chief) - toolListBytes(ordinary),
            CHIEF_OF_STAFF_MAX_EXTRA_TOOL_BYTES,
          ]);
        }
      }
      expect(listed.has("hobotnica_thread_launch")).toBe(
        scope === chiefOfStaff || scope === outside,
      );
      if (scope === outside) {
        const metaOf = (name: string) => result.tools.find((tool) => tool.name === name)?._meta;
        // It lists the launch tool as an optional one; tools direct for everyone keep their marks.
        expect(metaOf("hobotnica_thread_launch")).toBeUndefined();
        expect(metaOf("orchestrator_capabilities")).toEqual({
          "anthropic/alwaysLoad": true,
          "antigravity/alwaysLoad": true,
        });
      }
      expect(listed.has("tool_search")).toBe(deferred);
      if (deferred) {
        expect([...listed].sort()).toEqual([
          "delegate_task",
          "delegate_wave",
          "hobotnica_thread_wait",
          "orchestrator_capabilities",
          "request_secret",
          "send_to_user",
          "task_status",
          "tool_search",
        ]);
        const proxyList = yield* deferredList(scope, "deferred-proxy");
        expect(proxyList.map(({ name }) => name).sort()).toEqual(
          [...listed, "hobotnica_submit_output", "tool_call"].sort(),
        );
        // Two tools more than the relisting list, and never relisted: under a quarter of eager.
        callerBudgetChecks.push([
          "proxy tool list",
          toolListBytes(proxyList),
          Math.floor(budget.callerToolListJsonBytes.topLevelFull / 4),
        ]);
        continue;
      }
      const readOnly = scope === reviewer || scope === claudeReviewer || scope === readOnlyRun;
      if (readOnly) {
        for (const name of [
          "delegate_task",
          "delegate_wave",
          "task_status",
          "task_cancel",
          "task_resume",
          "request_secret",
          "hobotnica_thread_send",
          "preview_open",
          "link_pull_request",
          "pull_request_create",
          "create_issue",
        ]) {
          expect(listed.has(name), name).toBe(false);
        }
        for (const name of [
          "orchestrator_capabilities",
          "send_to_user",
          "hobotnica_thread_read",
          "hobotnica_pending_request",
          "preview_snapshot",
          "html_preview",
          "html_render",
        ]) {
          expect(listed.has(name), name).toBe(true);
        }
        const page = yield* deferredList(scope, "deferred");
        expect(page.map(({ name }) => name).sort()).toEqual([
          ...(scope === claudeReviewer ? ["hobotnica_background_wait"] : []),
          "hobotnica_thread_wait",
          "orchestrator_capabilities",
          "send_to_user",
          "tool_search",
        ]);
      }
      expect(listed.has("watch_pull_request")).toBe(scope.thread?.subagent !== true);
      // They take no threadId, so a client outside a thread could only fail them.
      for (const name of ["pull_request_read", "pull_request_list", "ci_logs"]) {
        expect(listed.has(name), name).toBe(scope.thread !== undefined && scope.forge !== false);
      }
      expect(listed.has("link_pull_request")).toBe(!readOnly);
      expect(listed.has("preview_status")).toBe(
        scope.thread !== undefined && scope.capabilities.has("preview"),
      );
      expect(listed.has("list_issues")).toBe(scope.issueTracker !== false);
      expect(listed.has("hobotnica_submit_output")).toBe(
        scope.thread !== undefined && scope.submitOutput !== false,
      );
      for (const name of [
        "hobotnica_project_create",
        "hobotnica_project_update",
        "hobotnica_project_delete",
        "hobotnica_project_clone",
        "hobotnica_thread_transfer",
        "hobotnica_thread_organize",
        "hobotnica_thread_configure",
        "hobotnica_queue",
      ]) {
        expect(listed.has(name), name).toBe(scope.thread?.subagent !== true);
      }
      expect(listed.has("hobotnica_worktree_cleanup")).toBe(
        scope.thread !== undefined && !scope.thread.subagent && scope.capabilities.has("worktree"),
      );
      expect(listed.has("hobotnica_worktree_handoff")).toBe(
        scope.thread !== undefined && !scope.thread.subagent,
      );
      expect(listed.has("hobotnica_attachment_prepare_upload")).toBe(scope.thread === undefined);
      expect(listed.has("hobotnica_attachment_discard")).toBe(scope.thread === undefined);
      expect(listed.has("hobotnica_thread_send_attachments")).toBe(!readOnly);
      expect(listed.has("hobotnica_background_wait")).toBe(
        scope.thread !== undefined && scope.capabilities.has("background-wait"),
      );
      const searched = new Set<string>();
      for (const name of toolNames) {
        const { tools: results } = yield* exposure
          .search(name)
          .pipe(
            Effect.provideService(
              McpInvocationContext,
              readOnly
                ? { ...scope, workspaceAccess: "read_only" }
                : scope === chiefOfStaff
                  ? { ...scope, discoveryThread: shellFor(chiefOfStaff.thread.threadId) }
                  : scope,
            ),
          );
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
    expectBudgets(callerBudgetChecks);
    // Claude pre-approves these for read-only runs, so each must be listed and get past access there.
    const listedToClaudeReviewer = yield* request(claudeReviewer, false, "tools/list").pipe(
      Effect.flatMap((response) => Effect.promise(() => HttpServerResponse.toWeb(response).json())),
      Effect.flatMap(decodeList),
    );
    const reviewerTools = new Set(listedToClaudeReviewer.result.tools.map(({ name }) => name));
    const readOnlyArguments: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
      hobotnica_background_wait: { taskId: "background-task" },
      hobotnica_thread_wait: { threadId: "context-budget-other" },
      hobotnica_thread_search: { query: "budget" },
      html_render: { html: "<p>Report</p>", title: "Report", height: 240 },
      send_to_user: { message: "Report" },
      hobotnica_submit_output: { json: "{}" },
    };
    for (const allowed of CLAUDE_READ_ONLY_HOBOTNICA_MCP_ALLOWED_TOOLS) {
      const name = allowed.replace(/^mcp__hobotnica__/, "");
      expect(reviewerTools.has(name), `${name} is listed to a read-only run`).toBe(true);
      const response = yield* request(claudeReviewer, false, "tools/call", {
        name,
        arguments: readOnlyArguments[name] ?? {},
      });
      const text = yield* Effect.promise(() => HttpServerResponse.toWeb(response).text());
      // Most then reach a mocked service and fail there; a refusal or a bad argument stops earlier.
      expect(JSON.parse(text), `${name}: ${text}`).toHaveProperty("result");
      expect(text, name).not.toContain("capability_denied");
    }
    {
      const name = "hobotnica_worktree_cleanup";
      const { tools: found } = yield* exposure
        .search(name)
        .pipe(Effect.provideService(McpInvocationContext, budgetScopes.deferredFirstList));
      expect(found[0]?.name).toBe(name);
      for (const scope of [budgetScopes.subagent, outside]) {
        const denied = yield* request(scope, false, "tools/call", { name, arguments: {} });
        expect(yield* Effect.promise(() => HttpServerResponse.toWeb(denied).json())).toMatchObject({
          error: { message: `Tool '${name}' not found` },
        });
      }
    }
    const outsideForge = yield* request(outside, false, "tools/call", {
      name: "pull_request_read",
      arguments: { number: 1 },
    });
    expect(
      yield* Effect.promise(() => HttpServerResponse.toWeb(outsideForge).json()),
    ).toMatchObject({ error: { message: "Tool 'pull_request_read' not found" } });
    const deniedWrite = yield* request(readOnlyRun, false, "tools/call", {
      name: "delegate_task",
      arguments: { task: "test" },
    });
    const deniedBody = yield* Effect.promise(() => HttpServerResponse.toWeb(deniedWrite).json());
    expect(deniedBody).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(deniedBody)).toContain("capability_denied");
    for (const scope of [tracked, trackerless]) {
      const response = yield* request(scope, false, "tools/call", {
        name: "tool_search",
        arguments: { query: "read_issue" },
      });
      const body = yield* Effect.promise(() => HttpServerResponse.toWeb(response).json());
      expect(body).toMatchObject({ result: { isError: false } });
      expect(JSON.stringify(body).includes('"name":"read_issue"')).toBe(scope === tracked);
    }
    const readIssue = yield* request(trackerless, false, "tools/call", {
      name: "read_issue",
      arguments: { projectId: trackedProject, key: linkedIssue.key },
    });
    const issueBody = yield* Effect.promise(() => HttpServerResponse.toWeb(readIssue).json());
    expect(issueBody, JSON.stringify(issueBody)).toMatchObject({
      result: {
        isError: false,
        structuredContent: { projectId: trackedProject, title: linkedIssue.title },
      },
    });
    const listThreadIssues = yield* request(trackerless, false, "tools/call", {
      name: "list_thread_issues",
    });
    const linksBody = yield* Effect.promise(() =>
      HttpServerResponse.toWeb(listThreadIssues).json(),
    );
    expect(linksBody, JSON.stringify(linksBody)).toMatchObject({
      result: {
        isError: false,
        structuredContent: { issues: [{ key: linkedIssue.key, url: linkedIssue.url }] },
      },
    });
    for (const name of [
      "link_pull_requests",
      "unlink_pull_requests",
      "unwatch_pull_request",
      "preview_resize",
      "preview_set_appearance",
      "preview_recording_start",
      "preview_recording_stop",
      "hobotnica_preview_list",
      ...RETIRED_TOOLS,
    ]) {
      const response = yield* request(budgetScopes.topLevelFull, false, "tools/call", {
        name,
        arguments: {},
      });
      const body = yield* Effect.promise(() => HttpServerResponse.toWeb(response).json());
      expect(body).toMatchObject({ error: { code: -32602, message: `Tool '${name}' not found` } });
    }
    const batchLink = yield* request(budgetScopes.topLevelFull, false, "tools/call", {
      name: "link_pull_request",
      arguments: { urls: ["not-a-pr"] },
    });
    const batchResult = yield* Effect.promise(() => HttpServerResponse.toWeb(batchLink).json());
    expect(batchResult, JSON.stringify(batchResult)).toMatchObject({
      result: { isError: false, structuredContent: { invalidUrls: ["not-a-pr"], linkedCount: 0 } },
    });
    const deniedWatch = yield* request(budgetScopes.subagent, false, "tools/call", {
      name: "watch_pull_request",
      arguments: { action: "unwatch", url: "https://github.com/owner/repo/pull/1" },
    });
    expect(yield* Effect.promise(() => HttpServerResponse.toWeb(deniedWatch).json())).toMatchObject(
      {
        error: { message: "Tool 'watch_pull_request' not found" },
      },
    );
  }),
);
