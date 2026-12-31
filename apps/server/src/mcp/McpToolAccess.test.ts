import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import { OrchestratorProjectionError } from "../orchestration-v2/orchestrator/errors.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { layerInProcessMcpServer } from "./McpHttpServer.testkit.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { liveThreadShell, waveFixture, waveFixtureReads } from "./McpToolAccess.testkit.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as PullRequestMcpService from "./PullRequestMcpService.ts";
import * as IssuesHandlers from "./toolkits/issues/handlers.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as PullRequestsHandlers from "./toolkits/pullRequests/handlers.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as OrchestratorV2 from "../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProjectId } from "@hobotnica/contracts";

const supervisedThreadId = ThreadId.make("thread:supervised");
const planThreadId = ThreadId.make("thread:plan");
const fullAccessThreadId = ThreadId.make("thread:full-access");
const fullAccessPlanThreadId = ThreadId.make("thread:full-access-plan");
const linkedThreadId = ThreadId.make("thread:linked");
const fullAccessLinkedThreadId = ThreadId.make("thread:linked-full-access");
const endedThreadId = ThreadId.make("thread:ended");
const backgroundThreadId = ThreadId.make("thread:background");
const oldProviderThreadId = ThreadId.make("thread:old-provider-background");
const archivedThreadId = ThreadId.make("thread:archived-background");
const unknownOwnerThreadId = ThreadId.make("thread:unknown-background-owner");

const backgroundShell = (threadId: ThreadId, providerInstanceId: ProviderInstanceId) => ({
  ...liveThreadShell(threadId, { activeRunId: null }),
  pendingBackgroundTasks: [
    { taskId: "task:background", kind: "subagent" as const, providerInstanceId },
  ],
});

const shells = new Map([
  [supervisedThreadId, liveThreadShell(supervisedThreadId, { runtimeMode: "approval-required" })],
  [
    planThreadId,
    liveThreadShell(planThreadId, { runtimeMode: "approval-required", interactionMode: "plan" }),
  ],
  [fullAccessThreadId, liveThreadShell(fullAccessThreadId)],
  [fullAccessPlanThreadId, liveThreadShell(fullAccessPlanThreadId, { interactionMode: "plan" })],
  [
    linkedThreadId,
    {
      ...liveThreadShell(linkedThreadId, { runtimeMode: "auto" }),
      linkOrigin: { sessionId: "laptop", label: "Laptop", access: "auto" as const },
    },
  ],
  // A full-access link's agents can do anything this environment's user can.
  [
    fullAccessLinkedThreadId,
    {
      ...liveThreadShell(fullAccessLinkedThreadId),
      linkOrigin: { sessionId: "desk", label: "Desk", access: "full-access" as const },
    },
  ],
  [endedThreadId, liveThreadShell(endedThreadId, { activeRunId: null })],
  [backgroundThreadId, backgroundShell(backgroundThreadId, ProviderInstanceId.make("codex"))],
  [oldProviderThreadId, backgroundShell(oldProviderThreadId, ProviderInstanceId.make("claude"))],
  [
    archivedThreadId,
    {
      ...backgroundShell(archivedThreadId, ProviderInstanceId.make("codex")),
      archivedAt: liveThreadShell(archivedThreadId).updatedAt,
    },
  ],
  [
    unknownOwnerThreadId,
    {
      ...liveThreadShell(unknownOwnerThreadId, { activeRunId: null }),
      pendingBackgroundTasks: [{ taskId: "task:unknown", kind: "subagent" as const }],
    },
  ],
]);

const threadCaller = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const clientCaller = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Code", access },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const probe = {
  success: Schema.Struct({ ran: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
};
const ProbeToolkit = Toolkit.make(
  Tool.make("reads", probe),
  Tool.make("reads_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("acts_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("reports_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("writes", probe),
  Tool.make("writes_with_capability", probe),
  Tool.make("writes_threads", {
    ...probe,
    parameters: Schema.Struct({ threadId: Schema.optional(ThreadId) }),
  }),
  Tool.make("starts_threads", {
    ...probe,
    parameters: Schema.Struct({
      runtimeMode: Schema.optional(RuntimeMode),
      interactionMode: Schema.optional(ProviderInteractionMode),
    }),
  }),
  Tool.make("writes_environment", probe),
);
const ran = Effect.succeed({ ran: "ran" });
const probeHandlers: McpToolAccess.Handlers<typeof ProbeToolkit.tools> = {
  reads: McpToolAccess.reads(() => ran),
  reads_as_caller: McpToolAccess.readsAsCaller(() => ran),
  acts_as_caller: McpToolAccess.actsAsCaller(() => ran),
  reports_as_caller: McpToolAccess.reportsAsCaller(() => ran),
  writes: McpToolAccess.writes(() => ran),
  writes_with_capability: McpToolAccess.writesWithCapability(() => ran),
  writes_threads: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    () => ran,
  ),
  starts_threads: McpToolAccess.startsThreads(
    (input) => input,
    (_, { runtimeMode, interactionMode, linkOrigin }) =>
      Effect.succeed({
        ran: `${runtimeMode}/${interactionMode}${linkOrigin === undefined ? "" : ` for ${linkOrigin.sessionId}`}`,
      }),
  ),
  writes_environment: McpToolAccess.writesEnvironment(() => ran),
};
const layerProbeHandlers = McpToolAccess.toLayer(ProbeToolkit, probeHandlers);

const unchecked = () => ran;

// `@ts-expect-error` fails the build if one ever compiles. Never called.
export const refusedAtCompileTime = () => {
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a handler that skips its declaration
    reads: unchecked,
  });
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a declaration's fields copied onto an unchecked handler
    reads: Object.assign(
      unchecked,
      McpToolAccess.reads(() => ran),
    ),
  });
  // @ts-expect-error a declaration built outside McpToolAccess
  McpToolAccess.Declaration.make(unchecked);
  // @ts-expect-error a declaration constructed directly
  new McpToolAccess.Declaration(unchecked); // oxlint-disable-line eslint/no-new -- This type-contract test checks direct construction.
  // @ts-expect-error a handlers layer built outside McpToolAccess
  McpToolAccess.HandlersLayer.make(Layer.empty);
  // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- the deliberately unchecked handlers layer has unknown error and context types
  McpHttpServer.toolkitRegistration(
    ProbeToolkit,
    // @ts-expect-error a handlers layer that skipped `McpToolAccess.toLayer`
    ProbeToolkit.toLayer({
      reads: unchecked,
      reads_as_caller: unchecked,
      acts_as_caller: unchecked,
      reports_as_caller: unchecked,
      writes: unchecked,
      writes_with_capability: unchecked,
      writes_threads: unchecked,
      starts_threads: unchecked,
      writes_environment: unchecked,
    }),
  );
};

const probeServer = (threads: Layer.Layer<ThreadManagement.ThreadManagementService>) =>
  Layer.merge(
    McpHttpServer.toolkitRegistration(ProbeToolkit, layerProbeHandlers),
    McpHttpServer.layerToolSearch.pipe(
      Layer.provide(
        Layer.sync(McpToolAccess.Discovery, (): McpToolAccess.Discovery["Service"] => new Map()),
      ),
    ),
  ).pipe(Layer.provideMerge(layerInProcessMcpServer), Layer.provideMerge(threads));

const decodeOutcome = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([Schema.Struct({ ran: Schema.String }), Schema.Struct({ code: Schema.String })]),
  ),
);

const call = (
  tool: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown> = {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: tool, arguments: args })),
    Effect.flatMap(({ content }) =>
      decodeOutcome(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.map((outcome) => ("code" in outcome ? outcome.code : outcome.ran)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const supervised = threadCaller(supervisedThreadId);
const plan = threadCaller(planThreadId);
const fullAccess = threadCaller(fullAccessThreadId);
const ended = threadCaller(endedThreadId);
const background = threadCaller(backgroundThreadId);
const oldProviderBackground = threadCaller(oldProviderThreadId);
const archivedBackground = threadCaller(archivedThreadId);
const unknownOwnerBackground = threadCaller(unknownOwnerThreadId);
const mismatchedProvider = {
  ...background,
  thread: { ...background.thread!, providerInstanceId: ProviderInstanceId.make("claude") },
};
const supervisedClient = clientCaller("approval-required");
const fullAccessClient = clientCaller("full-access");
const readOnlyRun = { ...fullAccess, workspaceAccess: "read_only" } as const;
const fullAccessPlan = threadCaller(fullAccessPlanThreadId);
const linked = threadCaller(linkedThreadId);
const fullAccessLinked = threadCaller(fullAccessLinkedThreadId);
/** The caller as `tools/list` sees it, with its thread's shell read for discovery. */
const discovering = (
  scope: McpInvocationContext.McpInvocationScope,
): McpInvocationContext.McpInvocationScope => ({
  ...scope,
  discoveryThread: shells.get(scope.thread!.threadId)!,
});
const previewOnly = { ...fullAccess, capabilities: new Set(["preview"] as const) };

it("lists only permitted branches without assuming a target thread", () => {
  const readOnly = discovering(readOnlyRun);
  for (const tool of [
    "acts_as_caller",
    "writes",
    "writes_with_capability",
    "writes_threads",
    "starts_threads",
    "writes_environment",
  ] as const) {
    expect(probeHandlers[tool].discoverable(readOnly), tool).toBe(false);
  }
  expect(probeHandlers.reads.discoverable(readOnly)).toBe(true);
  expect(probeHandlers.reports_as_caller.discoverable(readOnly)).toBe(true);

  const fenced = discovering(linked);
  expect(probeHandlers.writes_with_capability.discoverable(fenced)).toBe(false);
  expect(probeHandlers.writes.discoverable(fenced)).toBe(false);
  expect(probeHandlers.writes_threads.discoverable(fenced)).toBe(true);
  expect(probeHandlers.starts_threads.discoverable(fenced)).toBe(true);
  expect(probeHandlers.writes_with_capability.discoverable(discovering(fullAccessLinked))).toBe(
    true,
  );

  for (const scope of [discovering(plan), discovering(fullAccessPlan)]) {
    expect(probeHandlers.writes_with_capability.discoverable(scope)).toBe(false);
    expect(probeHandlers.writes_environment.discoverable(scope)).toBe(false);
    expect(probeHandlers.writes_threads.discoverable(scope)).toBe(true);
    expect(probeHandlers.reads.discoverable(scope)).toBe(true);
  }
  expect(probeHandlers.writes_with_capability.discoverable(discovering(supervised))).toBe(true);
  expect(probeHandlers.writes_with_capability.discoverable(supervisedClient)).toBe(true);
  expect(probeHandlers.writes_environment.discoverable(fullAccessClient)).toBe(true);
});

it.effect("plan mode hides exactly the forge and issue writes, keeping reads and links", () =>
  Effect.gen(function* () {
    const discovery: McpToolAccess.Discovery["Service"] = new Map();
    yield* Layer.build(
      Layer.merge(
        McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer),
        McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer),
      ),
    ).pipe(Effect.scoped, Effect.provideService(McpToolAccess.Discovery, discovery));
    const listed = (scope: McpInvocationContext.McpInvocationScope) =>
      [...discovery].flatMap(([name, discoverable]) => (discoverable(scope) ? [name] : []));
    const inPlan = new Set(listed(discovering(fullAccessPlan)));
    expect(
      listed(discovering(fullAccess))
        .filter((name) => !inPlan.has(name))
        .sort(),
    ).toEqual([
      "ci_rerun",
      "comment_on_issue",
      "create_issue",
      "pull_request_create",
      "pull_request_merge",
      "pull_request_respond",
      "pull_request_review",
      "pull_request_update",
      "set_issue_state",
    ]);
    for (const kept of [
      "link_issue",
      "unlink_issue",
      "link_pull_request",
      "unlink_pull_request",
      "read_issue",
      "pull_request_read",
    ]) {
      expect(inPlan.has(kept), kept).toBe(true);
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(PullRequestMcpService.PullRequestMcpService)({}),
        Layer.mock(IssueService.IssueService)({}),
        Layer.mock(ThreadIssueService.ThreadIssueService)({}),
        Layer.mock(OrchestratorV2.OrchestratorV2)({}),
      ),
    ),
  ),
);

it.effect.each([
  ["reads", ended, {}, "ran"],
  ["reads", supervisedClient, {}, "ran"],
  ["reads", readOnlyRun, {}, "ran"],

  ["acts_as_caller", readOnlyRun, {}, "capability_denied"],
  ["reports_as_caller", readOnlyRun, {}, "ran"],
  ["reports_as_caller", ended, {}, "parent_not_active"],
  ["writes", readOnlyRun, {}, "capability_denied"],
  ["writes_threads", readOnlyRun, { threadId: supervisedThreadId }, "capability_denied"],
  ["starts_threads", readOnlyRun, {}, "capability_denied"],
  ["writes_environment", readOnlyRun, {}, "capability_denied"],

  ["reads_as_caller", ended, {}, "ran"],
  ["acts_as_caller", supervised, {}, "ran"],
  ["acts_as_caller", ended, {}, "parent_not_active"],
  ["acts_as_caller", background, {}, "ran"],
  ["acts_as_caller", oldProviderBackground, {}, "parent_not_active"],
  ["acts_as_caller", mismatchedProvider, {}, "parent_not_active"],
  ["acts_as_caller", archivedBackground, {}, "parent_not_active"],
  ["acts_as_caller", unknownOwnerBackground, {}, "parent_not_active"],

  ["writes", supervised, {}, "ran"],
  ["writes", ended, {}, "parent_not_active"],
  ["writes", background, {}, "ran"],
  ["writes", oldProviderBackground, {}, "parent_not_active"],
  ["writes", supervisedClient, {}, "ran"],
  ["writes", previewOnly, {}, "capability_denied"],
  ["writes_environment", previewOnly, {}, "capability_denied"],

  ["writes_with_capability", previewOnly, {}, "ran"],
  ["writes_with_capability", readOnlyRun, {}, "capability_denied"],
  ["writes_with_capability", plan, {}, "capability_denied"],
  ["writes_with_capability", fullAccessPlan, {}, "capability_denied"],
  ["writes_with_capability", supervised, {}, "ran"],
  ["writes_with_capability", supervisedClient, {}, "ran"],
  ["writes_with_capability", ended, {}, "parent_not_active"],
  ["writes", linked, {}, "capability_denied"],
  ["writes_with_capability", linked, {}, "capability_denied"],
  ["writes_environment", linked, {}, "capability_denied"],
  ["writes", fullAccessLinked, {}, "ran"],
  ["writes_with_capability", fullAccessLinked, {}, "ran"],
  ["writes_environment", fullAccessLinked, {}, "ran"],

  ["writes_threads", supervised, {}, "ran"],
  ["writes_threads", supervised, { threadId: planThreadId }, "ran"],
  [
    "writes_threads",
    supervised,
    { threadId: fullAccessThreadId },
    "runtime_mode_escalation_denied",
  ],
  ["writes_threads", linked, {}, "ran"],
  ["writes_threads", linked, { threadId: supervisedThreadId }, "capability_denied"],
  ["writes_threads", fullAccessPlan, {}, "ran"],
  ["writes_threads", plan, { threadId: supervisedThreadId }, "interaction_mode_escalation_denied"],
  ["writes_threads", fullAccess, { threadId: supervisedThreadId }, "ran"],
  ["writes_threads", ended, { threadId: supervisedThreadId }, "parent_not_active"],
  ["writes_threads", supervisedClient, { threadId: supervisedThreadId }, "ran"],
  [
    "writes_threads",
    supervisedClient,
    { threadId: fullAccessThreadId },
    "runtime_mode_escalation_denied",
  ],
  ["writes_threads", supervised, { threadId: "thread:missing" }, "ran"],

  ["starts_threads", supervised, {}, "approval-required/default"],
  ["starts_threads", supervised, { runtimeMode: "full-access" }, "runtime_mode_escalation_denied"],
  ["starts_threads", linked, {}, "auto/default for laptop"],
  ["starts_threads", plan, {}, "approval-required/plan"],
  ["starts_threads", plan, { interactionMode: "default" }, "interaction_mode_escalation_denied"],
  ["starts_threads", fullAccess, { runtimeMode: "auto", interactionMode: "plan" }, "auto/plan"],
  ["starts_threads", ended, {}, "parent_not_active"],
  ["starts_threads", supervisedClient, {}, "approval-required/default"],
  ["starts_threads", supervisedClient, { runtimeMode: "auto" }, "runtime_mode_escalation_denied"],
  ["starts_threads", fullAccessClient, { runtimeMode: "full-access" }, "full-access/default"],

  ["writes_environment", fullAccess, {}, "ran"],
  ["writes_environment", supervised, {}, "capability_denied"],
  ["writes_environment", plan, {}, "capability_denied"],
  ["writes_environment", fullAccessClient, {}, "ran"],
  ["writes_environment", supervisedClient, {}, "capability_denied"],
] as const)("%s from %o with %o: %s", ([tool, scope, args, expected]) =>
  Effect.gen(function* () {
    expect(yield* call(tool, scope, args)).toBe(expected);
    // `tool_call` grants nothing: a thread's proxied call meets the same rule.
    if (scope.thread !== undefined) {
      expect(yield* call("tool_call", scope, { name: tool, arguments: args })).toBe(expected);
    }
  }).pipe(
    Effect.provide(
      probeServer(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
        }),
      ),
    ),
  ),
);

it.effect("a sibling seat in a higher mode is refused as missing, never by its modes", () =>
  Effect.gen(function* () {
    const seat = threadCaller(waveFixture.caller.id);
    for (const threadId of ["missing", waveFixture.sibling.id, waveFixture.siblingFork.id]) {
      expect(yield* call("writes_threads", seat, { threadId }), threadId).toBe("thread_not_found");
    }
    for (const threadId of [waveFixture.dispatcher.id, waveFixture.caller.id]) {
      expect(yield* call("writes_threads", seat, { threadId }), threadId).toBe("ran");
    }
    // Outside the wave, the same target is still refused by its modes.
    expect(
      yield* call("writes_threads", supervisedClient, { threadId: waveFixture.sibling.id }),
    ).toBe("runtime_mode_escalation_denied");
  }).pipe(
    Effect.provide(
      probeServer(Layer.mock(ThreadManagement.ThreadManagementService)(waveFixtureReads)),
    ),
  ),
);

it("refuses a declaration or handlers layer that only wears another's fields", () => {
  const copiedDeclaration = Object.assign(
    unchecked,
    McpToolAccess.reads(() => ran),
  );
  expect(() =>
    McpToolAccess.toLayer(ProbeToolkit, {
      ...probeHandlers,
      // @ts-expect-error a declaration's fields copied onto an unchecked handler
      reads: copiedDeclaration,
    }),
  ).toThrow(TypeError);
  const copiedLayer = Object.assign(Layer.empty, layerProbeHandlers);
  expect(() => McpToolAccess.HandlersLayer.layer(copiedLayer)).toThrow(TypeError);
});

it.effect("refuses a change when the calling thread cannot be read", () =>
  call("writes", supervised).pipe(
    Effect.map((outcome) => expect(outcome).toBe("orchestration_error")),
    Effect.provide(
      probeServer(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.fail(new OrchestratorProjectionError({ threadId, cause: "unreadable" })),
        }),
      ),
    ),
  ),
);

it.effect("shares two history permits across tools so a burst leaves readers for Cockpit", () =>
  Effect.gen(function* () {
    let running = 0;
    let mostRunning = 0;
    const read = () =>
      Effect.gen(function* () {
        mostRunning = Math.max(mostRunning, ++running);
        yield* Effect.yieldNow;
        running--;
        return { ran: "ran" };
      });
    const HistoryToolkit = Toolkit.make(Tool.make("list", probe), Tool.make("search", probe));
    const built = yield* HistoryToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(
          McpToolAccess.toLayer(HistoryToolkit, {
            list: McpToolAccess.readsHistory(read),
            search: McpToolAccess.readsHistory(read),
          }),
        ),
      ),
    );
    yield* Effect.forEach(
      ["list", "search", "list", "search", "list", "search"] as const,
      (tool) => built.handle(tool, {}).pipe(Stream.unwrap, Stream.runDrain),
      { concurrency: "unbounded", discard: true },
    );
    expect(mostRunning).toBe(2);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccessClient),
    Effect.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
  ),
);

// Discovery hides these tools. The handler must refuse on its own if that ever changes.
it.effect.each(["reads_as_caller", "acts_as_caller"] as const)(
  "%s refuses an outside client behind discovery",
  (tool) =>
    Effect.gen(function* () {
      const built = yield* ProbeToolkit;
      const { result } = yield* built
        .handle(tool, {})
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
      expect(result).toMatchObject({ code: "thread_credential_required" });
    }).pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerProbeHandlers)),
      Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccessClient),
      Effect.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
    ),
);

it.effect("refuses to build a thread-bound tool that outside clients would be offered", () =>
  Effect.gen(function* () {
    const CallerToolkit = Toolkit.make(Tool.make("reads_as_caller", probe));
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(
        McpToolAccess.toLayer(CallerToolkit, {
          reads_as_caller: McpToolAccess.readsAsCaller(() => ran),
        }),
      ),
    ).pipe(Effect.scoped, Effect.exit);
    expect(Exit.isFailure(built) && Cause.pretty(built.cause)).toContain(
      "reads_as_caller acts as its calling thread",
    );
  }),
);

it("fails ambient visibility predicates closed when no McpInvocationContext is bound", () => {
  expect(McpInvocationContext.hiddenFromSubagents()).toBe(false);
  expect(McpInvocationContext.hiddenFromOutsideClients(mcpClient.initializePayload)).toBe(false);
  expect(McpInvocationContext.hiddenFromThreads()).toBe(false);
  expect(McpInvocationContext.hiddenFromNonChiefOfStaffThreads()).toBe(false);
  expect(McpInvocationContext.hiddenWithoutForge()).toBe(false);
  expect(McpInvocationContext.hiddenWithoutWorktree(mcpClient.initializePayload)).toBe(false);
  expect(McpInvocationContext.hiddenWithoutBackgroundWait(mcpClient.initializePayload)).toBe(false);
  expect(McpInvocationContext.hiddenWithoutPreview(mcpClient.initializePayload)).toBe(false);
  expect(McpInvocationContext.submitOutputVisible(mcpClient.initializePayload)).toBe(false);
});

it.effect("offers thread launch to outside clients and Chief of Staff threads only", () =>
  Effect.gen(function* () {
    const chief = {
      ...fullAccess,
      discoveryThread: {
        ...liveThreadShell(fullAccessThreadId),
        chiefOfStaffScope: "project" as const,
      },
    };
    const offered = (scope: McpInvocationContext.McpInvocationScope) =>
      Effect.sync(McpInvocationContext.hiddenFromNonChiefOfStaffThreads).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      );

    expect(yield* offered(fullAccessClient)).toBe(true);
    expect(yield* offered(chief)).toBe(true);
    expect(yield* offered({ ...chief, thread: { ...chief.thread!, subagent: true } })).toBe(false);
    expect(yield* offered(discovering(fullAccess))).toBe(false);
    // Without its shell the thread's role is unknown.
    expect(yield* offered(fullAccess)).toBe(false);
    expect(
      McpInvocationContext.isThreadOnlyPredicate(
        McpInvocationContext.hiddenFromNonChiefOfStaffThreads,
      ),
    ).toBe(false);
  }),
);

it.effect(
  "refuses hobotnica_background_wait directly when background-wait capability is absent",
  () => {
    let waited = 0;
    const services = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer),
      Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(liveThreadShell(fullAccessThreadId)),
        awaitBackgroundTasks: () =>
          Effect.sync(() => {
            waited += 1;
            return { matched: [], unmatched: [] };
          }),
      }),
    );
    return Effect.gen(function* () {
      const built = yield* OrchestratorToolkit;
      const { result } = yield* built
        .handle("hobotnica_background_wait", { taskId: "bg-1" })
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
      expect(result).toMatchObject({
        _tag: "McpCapabilityUnavailableError",
        capability: "background-wait",
      });
      expect(waited).toBe(0);
    }).pipe(
      Effect.provide(services),
      Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccess),
    );
  },
);

it.effect("refuses hobotnica_project_delete directly when invoked by a subagent", () => {
  let deleted = 0;
  const subagentFullAccess: McpInvocationContext.McpInvocationScope = {
    ...fullAccess,
    thread: { ...fullAccess.thread!, subagent: true },
  };
  const services = Layer.mergeAll(
    McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer),
    NodeCrypto.layer,
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(liveThreadShell(fullAccessThreadId)),
    }),
    Layer.mock(ProjectService.ProjectService)({
      delete: () =>
        Effect.sync(() => {
          deleted += 1;
        }) as never,
    }),
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "",
      isScratchProject: () => Effect.succeed(false),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    ServerSettings.layerTest(),
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  );
  return Effect.gen(function* () {
    const built = yield* ProjectToolkit;
    const { result } = yield* built
      .handle("hobotnica_project_delete", { projectId: ProjectId.make("project:1") })
      .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
    expect(result).toMatchObject({ code: "capability_denied" });
    expect(deleted).toBe(0);
  }).pipe(
    Effect.provide(services),
    Effect.provideService(McpInvocationContext.McpInvocationContext, subagentFullAccess),
  );
});
