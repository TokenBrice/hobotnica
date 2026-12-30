import { layerTestSubagentActivity } from "./McpToolAccess.testkit.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  ThreadMetadataMcpUpdateResult,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer } from "effect/ai";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderAdapterRegistryTestkit from "../orchestration-v2/ProviderAdapterRegistry.testkit.ts";
import { makeSubagentChildThread } from "@hobotnica/provider-core/server/subagentProjection";
import * as ThreadForkService from "../orchestration-v2/ThreadForkService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadManagementServiceTestkit from "../orchestration-v2/ThreadManagementService.testkit.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { layerInProcessMcpServer } from "./McpHttpServer.testkit.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import { commands } from "../orchestration-v2/testkit/OrchestrationBuilders.ts";
import { configTest, makeStubAdapter } from "../testUtils/layers.ts";

// Threads a linked environment started keep its origin. Their agents drive this environment's real
// orchestrator through its real tools: what they start carries the origin, and they change only that.

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:link-origin");
const adapter = makeStubAdapter("No provider process needed for these commands");
const layerDatabase = SqliteTestkit.layerMemory;
const layerOrchestrator = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "link-origin" },
    ProviderAdapterRegistryTestkit.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);
const layerOrchestration = ThreadManagementServiceTestkit.layer.pipe(
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
);

/** Launches dispatch the real thread.create, and nothing more: no workspace, no run. */
const layerLaunches = Layer.effect(
  ThreadLaunch.ThreadLaunchService,
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    return ThreadLaunch.ThreadLaunchService.of({
      launch: (input: ThreadLaunch.ThreadLaunchInput) =>
        threads
          .dispatch({
            type: "thread.create",
            commandId: input.commandId,
            threadId: input.threadId!,
            projectId: input.projectId,
            title: input.title,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode ?? "default",
            branch: null,
            worktreePath: null,
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          })
          .pipe(
            Effect.flatMap(() => threads.getThreadProjection(input.threadId!)),
            Effect.map((projection) => ({
              threadId: input.threadId!,
              projection,
              resumed: false,
            })),
            Effect.orDie,
          ),
    } as unknown as ThreadLaunch.ThreadLaunchService["Service"]);
  }),
);

const layerTools = Layer.mergeAll(
  McpHttpServer.layerOrchestratorToolkit.pipe(Layer.provide(layerTestSubagentActivity)),
  McpHttpServer.layerThreadToolkit,
  McpHttpServer.layerProjectRegistration,
).pipe(
  Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(layerInProcessMcpServer),
  Layer.provide(layerLaunches),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  ),
  Layer.provide(
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([]),
    }),
  ),
  Layer.provide(
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                title: "t3code",
                workspaceRoot: "/p/t3code",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              })
            : Option.none(),
        ),
      create: (input) =>
        Effect.succeed({
          id: input.projectId,
          title: input.title,
          workspaceRoot: input.workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
          deletedAt: null,
        }),
      update: (input) =>
        Effect.succeed({
          id: input.projectId,
          title: input.title ?? "Untitled",
          workspaceRoot: "/p/t3code",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
          deletedAt: null,
        }),
    }),
  ),
  Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
  Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
  Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
  Layer.provide(
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
  ),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  Layer.provide(
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
      cloneRepository: (input) =>
        Effect.succeed({
          cwd: input.destinationPath,
          remoteUrl: "https://github.com/pingdotgg/t3code.git",
          repository: null,
        }),
    }),
  ),
  Layer.provide(configTest("t3-link-origin-").pipe(Layer.provide(NodeServices.layer))),
  Layer.provide(NodeServices.layer),
);

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "link-origin", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "link-origin", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const claudeCode: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:box"),
  requestNamespace: "client:claude-code",
  thread: undefined,
  client: { sessionId: "claude-code", label: "Claude Code", access: "full-access" },
  capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
  issuedAt: 0,
};

/** A thread the named link started, in the modes that link was paired with. */
const linkedThread = Effect.fn("test.linkedThread")(function* (
  sessionId: string,
  access: "auto" | "full-access",
  name: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${sessionId}:${name}`);
  yield* orchestrator.dispatch({
    ...commands.threadCreate({
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title: `${name} of ${sessionId}`,
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode: access,
    }),
    linkOrigin: { sessionId, label: `T3 Code · ${sessionId}`, access },
  });
  return threadId;
});

/** The running agent of a thread the named link started. */
const linkedCaller = Effect.fn("test.linkedCaller")(function* (
  sessionId: string,
  access: "auto" | "full-access",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = yield* linkedThread(sessionId, access, "agent");
  yield* orchestrator.dispatch(
    commands.messageDispatch({
      commandId: CommandId.make(`start:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}`),
      text: "Work for the link.",
    }),
  );
  return {
    ...claudeCode,
    requestNamespace: `provider:${sessionId}`,
    thread: {
      threadId,
      providerSessionId: `provider:${sessionId}`,
      providerInstanceId: instanceId,
    },
    client: undefined,
  } satisfies McpInvocationContext.McpInvocationScope;
});

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const failureCode = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { code: string }).code
    : undefined;
};

const launch = (
  scope: McpInvocationContext.McpInvocationScope,
  title: string,
  extra: Record<string, unknown> = {},
) =>
  call(scope, "hobotnica_thread_launch", {
    projectId,
    title,
    modelSelection: { instanceId, model: "gpt-5" },
    ...extra,
  }).pipe(
    Effect.map((result) => {
      assert.equal(result.isError, false, JSON.stringify(result.content));
      return (result.structuredContent as { threadId: ThreadId }).threadId;
    }),
  );

const usersOwnThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make("thread:users-own");
  yield* orchestrator.dispatch(
    commands.threadCreate({
      commandId: CommandId.make("create:users-own"),
      threadId,
      projectId,
      title: "The user's own",
      modelSelection: { instanceId, model: "gpt-5" }, // Within an `auto` link's modes, so only the fence decides.
      runtimeMode: "auto",
    }),
  );
  return threadId;
});

it.layer(Layer.provideMerge(layerTools, layerOrchestration))("work a link started", (it) => {
  it.effect("keeps its origin, and so does the work it derives", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const launched = yield* linkedThread("laptop", "auto", "source");
      const shell = yield* projections.getThreadShell(launched);
      assert.deepEqual(shell?.linkOrigin, {
        sessionId: "laptop",
        label: "T3 Code · laptop",
        access: "auto",
      });

      // A subagent of it and a fork of it are built from its thread, origin included.
      const thread = (yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.flatMap((threads) => threads.getThreadProjection(launched)),
      )).thread;
      const child = makeSubagentChildThread({
        parentThread: thread,
        childThreadId: ThreadId.make("thread:child"),
        parentNodeId: NodeId.make("node:child"),
        activeProviderThreadId: null,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5" },
        title: "Child",
        now: thread.createdAt,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.deepEqual(child.linkOrigin, shell?.linkOrigin);
      const fork = yield* ThreadForkService.ThreadForkServiceV2.pipe(
        Effect.flatMap((forks) =>
          forks.plan({
            sourceProjection: { thread },
            sourceRun: { id: RunId.make("run:source"), status: "completed" } as OrchestrationV2Run,
            sourceProviderThread: undefined,
            canonicalSourcePoint: { threadId: launched },
            transferId: ContextTransferId.make("transfer:fork"),
            targetThreadId: ThreadId.make("thread:fork"),
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: thread.createdAt,
          }),
        ),
        Effect.provide(ThreadForkService.layer),
      );
      assert.deepEqual(fork.targetThread.linkOrigin, shell?.linkOrigin);

      // An ordinary outside agent's launch is not a link's.
      const plain = yield* launch(claudeCode, "Started by Claude Code");
      assert.equal((yield* projections.getThreadShell(plain))?.linkOrigin, undefined);

      // Nor may it claim a parent in another environment.
      const claimed = yield* call(claudeCode, "hobotnica_thread_launch", {
        projectId,
        title: "Claims a parent",
        delegatedFrom: { environmentId: "environment-laptop", threadId: "thread:parent" },
      }).pipe(Effect.flip);
      assert.include(claimed.message, 'Unknown argument "delegatedFrom"');
    }),
  );

  it.effect("changes only that link's threads below full access", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const laptop = yield* linkedCaller("laptop", "auto");
      const desk = yield* linkedCaller("desk", "auto");
      const laptops = yield* linkedThread("laptop", "auto", "other");
      const rename = (scope: McpInvocationContext.McpInvocationScope, threadId: ThreadId) =>
        call(scope, "hobotnica_thread_update", {
          threadId,
          action: "rename",
          title: `Renamed by ${scope.requestNamespace}`,
        });

      // The link may change what it started.
      assert.equal((yield* rename(laptop, laptops)).isError, false);
      assert.equal(
        (yield* projections.getThreadShell(laptops))?.title,
        "Renamed by provider:laptop",
      );
      // Not the user's own thread, nor another link's.
      assert.equal(failureCode(yield* rename(laptop, users)), "capability_denied");
      assert.equal(failureCode(yield* rename(desk, laptops)), "capability_denied");
      assert.equal((yield* projections.getThreadShell(users))?.title, "The user's own");
      // An ordinary outside agent is not fenced.
      assert.equal((yield* rename(claudeCode, users)).isError, false);
      // Sends and interrupts are fenced the same way.
      for (const [name, args] of [
        ["hobotnica_thread_send", { message: "From the laptop." }],
        ["hobotnica_thread_interrupt", {}],
      ] as const) {
        const result = yield* call(laptop, name, { ...args, threadId: users });
        assert.equal(failureCode(result), "capability_denied", name);
      }

      // Reads are not fenced.
      const read = yield* call(laptop, "hobotnica_thread_read", { threadId: users });
      assert.equal(read.isError, false);
    }),
  );

  it.effect("replays a metadata command after its event is compacted", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* launch(claudeCode, "Before rename");
      const update = () =>
        call(claudeCode, "hobotnica_thread_update", {
          threadId,
          action: "rename",
          title: "First rename",
          clientRequestId: "rename:1",
        });
      const commandId = CommandId.make(
        `command:mcp:client%3Aclaude-code:thread-update:${encodeURIComponent(threadId)}:rename:rename%3A1`,
      );
      const decodeResult = Schema.decodeUnknownEffect(ThreadMetadataMcpUpdateResult);
      const original = yield* update();
      assert.equal(original.isError, false, JSON.stringify(original.content));
      const originalResult = yield* decodeResult(original.structuredContent);
      assert.include(originalResult, { commandId, title: "First rename" });

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename:after-original"),
        threadId,
        title: "Current title",
      });
      yield* sql`DELETE FROM orchestration_events WHERE command_id = ${commandId}`;

      const replay = yield* update();
      assert.equal(replay.isError, false, JSON.stringify(replay.content));
      assert.include(yield* decodeResult(replay.structuredContent), {
        commandId,
        sequence: originalResult.sequence,
        title: "Current title",
      });
    }),
  );

  it.effect("is not fenced when the link has full access, but still says where it came from", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const trusted = yield* linkedCaller("trusted", "full-access");
      const agent = yield* projections.getThreadShell(trusted.thread.threadId);
      assert.deepEqual(agent?.linkOrigin, {
        sessionId: "trusted",
        label: "T3 Code · trusted",
        access: "full-access",
      });

      const renamed = yield* call(trusted, "hobotnica_thread_update", {
        threadId: users,
        action: "rename",
        title: "Renamed from the desk",
      });
      assert.equal(renamed.isError, false, JSON.stringify(renamed.content));
      for (const [name, args] of [
        ["hobotnica_project_update", { projectId, title: "The desk's now" }],
        ["hobotnica_project_create", { title: "t3code", workspaceRoot: "/p/t3code" }],
      ] as const) {
        const changed = yield* call(trusted, name, args);
        assert.equal(changed.isError, false, `${name}: ${JSON.stringify(changed.content)}`);
      }
    }),
  );
});
