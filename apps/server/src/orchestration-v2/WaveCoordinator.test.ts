import { layerTestSubagentActivity } from "../mcp/McpToolAccess.testkit.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  GitCommandError,
  EventId,
  EnvironmentId,
  type OrchestrationV2Run,
  isDelegatedAppThread,
  isTerminalDelegatedTaskStatus,
  type ServerProvider,
  TeamRoster,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ContextTransferId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  OrchestratorMcpDelegateWaveInput,
  type OrchestratorMcpWaveStatusResult,
  OrchestratorMcpTaskStatusResult,
  OrchestrationV2WaveSeat,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Subagent,
  type DelegatedStructuredResult,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { ChildProcessSpawner } from "effect/process";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as Tracer from "effect/Tracer";
import { McpSchema, McpServer } from "effect/ai";

import { McpInvocationContext, type McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { layerInProcessMcpServer } from "../mcp/McpHttpServer.testkit.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { callToolResultBytes, toolResultBytes } from "../mcp/orchestrator/resultFormat.ts";
import { stableCommandId } from "../mcp/orchestrator/access.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as OrchestratorHandlers from "../mcp/toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import * as ThreadMcpHandlers from "../mcp/toolkits/thread/handlers.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadManagementServiceTestkit from "./ThreadManagementService.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import { DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS } from "./DelegatedAdmission.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProjectionStoreReadError } from "./projection/errors.ts";
import { threadShellFromProjection } from "./testkit/threadShellOracle.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import { rootTurnRunning } from "./ProviderTurnStartService.testkit.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { matchedRosterContext } from "./MatchedRosterContext.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import { REVIEW_OUTPUT_SCHEMA, outputInstructions } from "./runOutput.ts";
import * as SubagentActivityHub from "./SubagentActivityHub.ts";
import * as WaveCoordinator from "./WaveCoordinator.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  commands,
  events,
  messageFixture,
  subagentFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";
import { makeDelegatedTaskLifecycleOracle } from "./testkit/delegatedTaskLifecycleOracle.ts";
import { GLM_PRODUCTION_FAILURES } from "./testkit/glmFailureFixtures.ts";
import { truncateUtf8Head } from "./storageCaps.ts";
import { makeStubAdapter } from "../testUtils/layers.ts";

const lifecycleOracle = makeDelegatedTaskLifecycleOracle();
afterAll(lifecycleOracle.assertLegal);

// The agent-facing text of an automatic continuation, pinned here rather than imported.
const AUTO_CONTINUATION_PROMPT =
  "You reached the request limit for one turn. Finish the remaining work with as few tool calls as you can, then reply with your final report. If you cannot finish, report what is done and what remains.";

const encodeCapabilities = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const decodeSeatTarget = Schema.decodeEffect(
  Schema.fromJsonString(
    OrchestrationV2WaveSeat.mapFields(({ brief: _brief, ...target }) => target),
  ),
);
const altInstanceId = ProviderInstanceId.make("claudeAgent");
const adapter = makeStubAdapter("Wave tests settle recorded runs without provider processes");
const altAdapter = {
  ...adapter,
  instanceId: altInstanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const readOnlyInstanceId = ProviderInstanceId.make("read-only-pool");
const readOnlyAdapter = {
  ...adapter,
  instanceId: readOnlyInstanceId,
  maxConcurrentDelegatedSessions: 128,
  defaultReadOnlyForResearchDelegates: true,
} as ProviderAdapter.ProviderAdapterV2["Service"];

const glmInstanceId = ProviderInstanceId.make("glm-acp");
const glmAdapter = {
  ...adapter,
  instanceId: glmInstanceId,
  driver: ProviderDriverKind.make("acpRegistry"),
  maxConcurrentDelegatedSessions: 3,
} as ProviderAdapter.ProviderAdapterV2["Service"];

const admissionInstanceId = ProviderInstanceId.make("admission-pool");
const admissionAdapter = {
  ...adapter,
  instanceId: admissionInstanceId,
  maxConcurrentDelegatedSessions: 4,
} as ProviderAdapter.ProviderAdapterV2["Service"];

const nestedInstanceId = ProviderInstanceId.make("nested-pool");
const nestedAdapter = {
  ...admissionAdapter,
  instanceId: nestedInstanceId,
} as ProviderAdapter.ProviderAdapterV2["Service"];

const swarmCodexInstanceId = ProviderInstanceId.make("swarm-codex");
const swarmClaudeInstanceId = ProviderInstanceId.make("swarm-claude");
const swarmAntigravityInstanceId = ProviderInstanceId.make("swarm-antigravity");
const swarmCodexAdapter = {
  ...adapter,
  instanceId: swarmCodexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  maxConcurrentDelegatedSessions: 32,
} as ProviderAdapter.ProviderAdapterV2["Service"];
const swarmClaudeAdapter = {
  ...adapter,
  instanceId: swarmClaudeInstanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  maxConcurrentDelegatedSessions: 32,
} as ProviderAdapter.ProviderAdapterV2["Service"];
const swarmAntigravityAdapter = {
  ...adapter,
  instanceId: swarmAntigravityInstanceId,
  driver: ProviderDriverKind.make("antigravity"),
  maxConcurrentDelegatedSessions: 32,
} as ProviderAdapter.ProviderAdapterV2["Service"];

const database = SqliteTestkit.layerMemory;
const settingsLayer = ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false });
const adapters = ProviderAdapterRegistryTestkit.layerFromAdapters([
  adapter,
  altAdapter,
  readOnlyAdapter,
  admissionAdapter,
  nestedAdapter,
  swarmCodexAdapter,
  swarmClaudeAdapter,
  swarmAntigravityAdapter,
]);
const harness = ProviderReplayHarness.layerWithRegistry({ name: "durable-wave" }, adapters, {
  databaseLayer: database,
  runEffectWorker: false,
  serverSettingsLayer: settingsLayer,
  wrapProjectionStore: lifecycleOracle.wrapProjectionStore,
});

/** A fresh runtime over the live stores, with one armed projection read failing like a storage error. */
const makeReadFault = () => {
  type Read = Parameters<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>;
  let armed: ((read: Readonly<Read>) => boolean) | undefined;
  let fired = 0;
  const wrap = (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ): ProjectionStore.ProjectionStoreV2Shape => ({
    ...store,
    getThreadRecords: (threadId, fields, filter) =>
      Effect.suspend(() => {
        if (armed === undefined || !armed([threadId, fields, filter]))
          return store.getThreadRecords(threadId, fields, filter);
        armed = undefined;
        fired++;
        return Effect.fail(new ProjectionStoreReadError({ threadId }));
      }),
  });
  return {
    get fired() {
      return fired;
    },
    arm: (matches: (read: Readonly<Read>) => boolean) => {
      armed = matches;
      fired = 0;
    },
    runtime: (name: string) =>
      ProviderReplayHarness.layerWithRegistry({ name }, adapters, {
        databaseLayer: database,
        runEffectWorker: false,
        serverSettingsLayer: settingsLayer,
        wrapProjectionStore: (store) => lifecycleOracle.wrapProjectionStore(wrap(store)),
      }),
  };
};

const layerOver = (runtime: typeof harness) => {
  const storage = Layer.mergeAll(
    SubagentActivityHub.layer.pipe(Layer.provideMerge(runtime)),
    Layer.mergeAll(CommandReceiptStore.layer, ProjectionMaintenance.layer).pipe(
      Layer.provide(database),
    ),
    database,
  );
  return ProviderRuntimeRecoveryService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        storage,
        settingsLayer,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(Layer.merge(storage, settingsLayer)),
  );
};
const layerTest = layerOver(harness);

const seed = Effect.fn("WaveTest.seed")(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch(
    commands.threadCreate({
      commandId: CommandId.make(`command:${name}:create`),
      threadId,
      projectId: ProjectId.make("project:durable-wave"),
      title: "Wave parent",
      modelSelection,
    }),
  );
  yield* orchestrator.dispatch(
    commands.messageDispatch({
      commandId: CommandId.make(`command:${name}:message`),
      messageId: MessageId.make(`message:${name}:prompt`),
      threadId,
      text: "Start a wave",
    }),
  );
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const run = projection.runs[0]!;
  assert.isNotNull(run.rootNodeId);
  return { threadId, runId: run.id, rootNodeId: run.rootNodeId! };
});

const request = (
  parent: Effect.Success<ReturnType<typeof seed>>,
  key: string,
  wakePolicy: "all_settled" | "first_failure_or_all" | "each",
  count: number,
  maxParallel = count,
) => ({
  type: "wave.request" as const,
  commandId: CommandId.make(`command:${parent.threadId}:${key}`),
  parentThreadId: parent.threadId,
  clientRequestId: key,
  fingerprint: key,
  manifest: {
    parentRunId: parent.runId,
    parentNodeId: parent.rootNodeId,
    rosterName: "Review Council",
    wakePolicy,
    maxParallel,
    seats: Array.from({ length: count }, (_, index) => ({
      label: `Reviewer ${index + 1}`,
      brief: `Seat ${index + 1} brief`,
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
    })),
  },
});

const launch = Effect.fn("WaveTest.launch")(function* (
  parentThreadId: ThreadId,
  waveId: string,
  seatIndex: number,
  finalAttempt = true,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.dispatch({
    type: "wave.member.launch",
    commandId: WaveCoordinator.waveSeatCommandId(waveId, seatIndex),
    parentThreadId,
    waveId,
    seatIndex,
    finalAttempt,
  });
});

const finish = Effect.fn("WaveTest.finish")(function* (
  threadId: ThreadId,
  status: "completed" | "interrupted" | "failed" | "cancelled" | "rolled_back" = "completed",
  recorded?: Deferred.Deferred<void>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
  const run = runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      events.runUpdated({
        id: `event:${run.id}:${status}`,
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status, completedAt: now },
      }),
    ],
  });
  if (recorded !== undefined) yield* Deferred.succeed(recorded, undefined);
  yield* orchestrator.recoverDelegatedTask(threadId, { completedRunId: run.id });
});

/** A wave page member's full (`detail: true`) task result, or undefined for a compact row, handle or no task. */
const fullTask = (member: OrchestratorMcpWaveStatusResult["members"][number] | undefined) =>
  member?.task !== null && member?.task !== undefined && "childNodeId" in member.task
    ? member.task
    : undefined;

// The byte cap A7 fixes for a compact row's summary.
const COMPACT_SUMMARY_BYTES = 600;

/** A wave page member's compact task row, or undefined for a full record, handle or no task. */
const compactTask = (member: OrchestratorMcpWaveStatusResult["members"][number] | undefined) =>
  member?.task !== null &&
  member?.task !== undefined &&
  "childThreadId" in member.task &&
  !("childNodeId" in member.task)
    ? member.task
    : undefined;

/** Every member of the wave, read page by page in full, checking each whole tool result stays bounded. */
const pageWave = Effect.fn("WaveTest.pageWave")(function* (
  mcp: OrchestratorMcpService.OrchestratorMcpService["Service"],
  scope: McpInvocationScope,
  waveId: string,
) {
  const members: Array<OrchestratorMcpWaveStatusResult["members"][number]> = [];
  let cursor: string | undefined;
  do {
    const page = yield* mcp.taskStatus(scope, {
      waveId,
      detail: true,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (!("members" in page)) throw new Error("Expected a wave page");
    assert.isAtMost(callToolResultBytes(page), 30_000);
    assert.isAtLeast(page.members.length, 1);
    members.push(...page.members);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return members;
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "wave-page-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "wave-page-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const decodeStatus = Schema.decodeUnknownEffect(OrchestratorMcpTaskStatusResult);

const statusReader = Effect.fn("WaveTest.statusReader")(function* (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  parentId: ThreadId,
) {
  const server = yield* McpServer.McpServer.pipe(
    Effect.provide(
      McpHttpServer.toolkitRegistration(OrchestratorToolkit, OrchestratorHandlers.layer).pipe(
        Layer.provideMerge(layerInProcessMcpServer),
        Layer.provide(makeMcpLayer(orchestrator)),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: orchestrator.getThreadRecords,
            getThreadShell: orchestrator.getThreadShell,
            getWave: orchestrator.getWave,
          }),
        ),
      ),
    ),
  );
  return Effect.fn("WaveTest.readStatus")(function* (input: Record<string, unknown>) {
    const result = yield* server
      .callTool({
        name: "task_status",
        arguments: input,
      })
      .pipe(
        Effect.provideService(McpInvocationContext, mcpScope(parentId)),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    assert.isFalse(result.isError);
    assert.isAtMost(Buffer.byteLength(JSON.stringify(result), "utf8"), 30_000);
    const page = result.structuredContent;
    const [text] = result.content;
    assert.deepEqual(text?.type === "text" ? JSON.parse(text.text) : undefined, page);
    return yield* decodeStatus(page);
  });
});

const finishWithOutput = Effect.fn("WaveTest.finishWithOutput")(function* (
  threadId: ThreadId,
  text: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
  const run = runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      events.messageUpdated({
        id: `event:${run.id}:output`,
        runId: run.id,
        occurredAt: now,
        payload: messageFixture({
          id: MessageId.make(`message:${run.id}:output`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          role: "assistant",
          text,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
        }),
      }),
    ],
  });
  yield* finish(threadId);
});

it.effect.each(
  (
    [
      "ready",
      "large diffstat",
      "clean",
      "git failure",
      "absent",
      "queued cancellation",
      "checkpointless interrupt",
      "exhausted",
    ] as const
  ).flatMap((outcome) => [false, true].map((wave) => ({ outcome, wave }))),
)("settles the first $outcome workspace result for wave=$wave", ({ outcome, wave }) =>
  Effect.gen(function* () {
    const branch = "hbt/child/ordered-result";
    const cwd = "/child-checkout";
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    const clean = outcome === "clean";
    const ready = clean || outcome === "ready" || outcome === "large diffstat";
    const hasFinalizer = ready || outcome === "git failure" || outcome === "exhausted";
    const retryRecovery = wave && (outcome === "ready" || outcome === "exhausted");
    const diffStat =
      outcome === "large diffstat" ? "src/界.ts | 5 +++++\n".repeat(80) : "README.md | 2 ++";
    const finalizationGitLayer = Layer.mock(GitVcsDriver.GitVcsDriver)({
      resolveCommit: () => Effect.succeed({ commitSha: head }),
      execute: ({ args, maxOutputBytes, appendTruncationMarker }) => {
        if (outcome === "exhausted") return Effect.die("Finalizer failed unexpectedly");
        if (outcome === "git failure")
          return Effect.fail(
            new GitCommandError({
              operation: "capture",
              command: "git",
              cwd,
              detail: "Git checkout is unavailable",
            }),
          );
        if (args[0] === "diff" && outcome === "large diffstat") {
          assert.equal(maxOutputBytes, 1024);
          assert.isTrue(appendTruncationMarker);
          assert.isAbove(Buffer.byteLength(diffStat), 1024);
        }
        const stdout =
          new Map([
            ["rev-parse", ""],
            ["symbolic-ref", branch],
            ["rev-list", "2"],
            ["--no-optional-locks", clean ? "" : "?? new.txt\0"],
            ["diff", diffStat],
          ]).get(args[0]!) ?? "";
        return Effect.succeed({
          stdout,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          exitCode: ChildProcessSpawner.ExitCode(0),
        });
      },
    });
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: `workspace-${outcome}-${wave}` },
      ProviderAdapterRegistryTestkit.layerFromAdapters([adapter]),
      { databaseLayer: database, runEffectWorker: false, finalizationGitLayer },
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("ordered-artifact");
      const workspaceStrategy = { type: "worktree" as const, baseRef: "main", baseCommitSha: base };
      let child: ThreadId;
      let waveId: string | undefined;
      if (wave) {
        const command = request(parent, "workspace", "all_settled", 1);
        const result = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: [
              {
                ...command.manifest.seats[0]!,
                workspaceStrategy,
                workspaceReservationDirectory: "/worktrees",
              },
            ],
          },
        });
        waveId = result.wave!.waveId;
        child = childId(yield* launch(parent.threadId, waveId, 0));
      } else {
        const admitted = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("command:ordered-artifact:child"),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "Prepare a standalone checkout",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
          completionWake: "always",
          workspaceStrategy,
          workspaceReservationDirectory: "/worktrees",
        });
        child = admitted.storedEvents.find(({ event }) => event.type === "thread.created")!.event
          .threadId;
      }
      const { thread, runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const run = runs[0]!;
      assert.equal(run.status, "preparing");
      assert.isNull(thread.branch);
      assert.isNull(thread.worktreePath);
      assert.match(
        run.workspacePreparation?.branch ?? "",
        /^hbt\/child\/[a-z0-9-]+-[a-f0-9]{16}$/u,
      );
      assert.match(
        run.workspacePreparation?.type === "worktree"
          ? (run.workspacePreparation.reservationPath ?? "")
          : "",
        /^\/worktrees\/child-[a-f0-9]{16}$/u,
      );
      const preparation = yield* outbox.get(
        `effect:${waveId === undefined ? "command:ordered-artifact:child" : WaveCoordinator.waveSeatCommandId(waveId, 0)}:prepare`,
      );
      assert.deepEqual(Option.getOrThrow(preparation).request, {
        type: "run.workspace.prepare",
        runId: run.id,
      });
      if (hasFinalizer) {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:ordered-artifact:bind"),
          threadId: child,
          branch,
          worktreePath: cwd,
        });
      }
      const now = yield* DateTime.now;
      const finalizeId = `effect:run.finalize:${run.id}`;
      if (outcome === "absent") {
        yield* orchestrator.dispatch({
          type: "prepared-run.fail",
          commandId: CommandId.make("command:ordered-artifact:fail"),
          threadId: child,
          runId: run.id,
          failure: { class: "unknown", message: "No worktree", code: null, retryable: false },
        });
      } else if (outcome === "queued cancellation" || outcome === "checkpointless interrupt") {
        if (outcome === "queued cancellation") {
          yield* sink.write({
            events: [
              events.runUpdated({
                id: `event:${run.id}:test-queue`,
                threadId: child,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "queued", queueHeld: true },
              }),
            ],
          });
        }
        yield* orchestrator.dispatch({
          type: outcome === "queued cancellation" ? "queued-run.cancel" : "run.interrupt",
          commandId: CommandId.make("command:ordered-artifact:cancel"),
          threadId: child,
          runId: run.id,
        });
        assert.isTrue(Option.isNone(yield* outbox.get(finalizeId)));
      } else {
        yield* sink.writeWithEffects({
          events: [
            events.runUpdated({
              id: `event:${run.id}:test-terminal`,
              threadId: child,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            }),
          ],
          effects: [
            {
              id: finalizeId,
              commandId: CommandId.make("command:ordered-artifact:finalize"),
              threadId: child,
              request: {
                type: "run.finalize",
                runId: run.id,
                scopeId: CheckpointScopeId.make("scope:test"),
              },
            },
          ],
        });
      }
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: run.id });
      if (hasFinalizer) {
        const before = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents", "runs"]);
        assert.isUndefined(before.subagents[0]?.workspace);
        assert.isTrue(
          before.subagents[0]?.status === "running" || before.subagents[0]?.status === "pending",
        );
        assert.isUndefined(before.runs[0]?.delegatedCompletion?.delivery?.waveNotice);
        const task = before.subagents[0]!;
        const status = yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
          mcp.taskStatus(mcpScope(parent.threadId), { taskId: task.id }),
        ).pipe(
          Effect.provide(makeMcpLayer(orchestrator).pipe(Layer.provide(layerTestSubagentActivity))),
        );
        assert.deepInclude(status, {
          status: "running",
          workState: "working",
          summary: null,
          latestTerminalRunId: null,
          latestTerminalStatus: null,
        });
        assert.deepEqual(
          (yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"])).subagents[0]
            ?.completionDelivery,
          task.completionDelivery,
        );
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE effect_id != ${finalizeId}`;
        if (outcome === "exhausted") {
          yield* sql`UPDATE orchestration_v2_effect_outbox SET attempt_count = 4 WHERE effect_id = ${finalizeId}`;
        }
        assert.isTrue(yield* worker.runOnce());
        assert.equal(
          Option.getOrThrow(yield* outbox.get(finalizeId)).status,
          outcome === "exhausted" ? "failed" : "succeeded",
        );
        const recheckId = `effect:run.finalize.recheck:${run.id}`;
        assert.equal(Option.getOrThrow(yield* outbox.get(recheckId)).status, "pending");
        if (retryRecovery) {
          yield* sql`
            CREATE TRIGGER fail_first_workspace_settlement
            BEFORE UPDATE ON orchestration_v2_projection_subagents
            WHEN NEW.status = 'completed'
            BEGIN SELECT RAISE(ABORT, 'transient child settlement write failure'); END
          `;
          assert.isTrue(yield* worker.runOnce());
          const retry = Option.getOrThrow(yield* outbox.get(recheckId));
          assert.equal(retry.status, "pending");
          assert.equal(retry.attemptCount, 1);
          assert.include(retry.lastError ?? "", "transient child settlement write failure");
          assert.notEqual(
            (yield* sink.waves!.find(parent.threadId, { waveId: waveId! }))?.status,
            "settled",
          );
          yield* sql`DROP TRIGGER fail_first_workspace_settlement`;
          yield* TestClock.adjust("100 millis");
        }
        assert.isTrue(yield* worker.runOnce());
        assert.equal(Option.getOrThrow(yield* outbox.get(recheckId)).status, "succeeded");
      }
      const record = yield* orchestrator.getThreadRecords(child, ["runs"]);

      const result = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents", "runs"]);
      const workspace = result.subagents[0]?.workspace;
      assert.deepEqual(workspace, record.runs[0]?.workspace);
      if (ready) {
        assert.equal(workspace?.status, "ready");
        if (workspace?.status !== "ready") return yield* Effect.die("Missing ready workspace");
        assert.isAtMost(Buffer.byteLength(workspace.diffStat, "utf8"), 1024);
        assert.isTrue(workspace.diffStat.isWellFormed());
        assert.isTrue(diffStat.startsWith(workspace.diffStat));
        assert.deepInclude(workspace, {
          status: "ready",
          branch,
          worktreePath: cwd,
          baseCommitSha: base,
          headCommitSha: head,
          commitCount: 2,
          dirtyFileCount: clean ? 0 : 1,
        });
      } else {
        assert.equal(workspace?.status, "unavailable");
      }
      if (waveId !== undefined) {
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.status, "settled");
        assert.include(
          result.runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text,
          JSON.stringify(workspace),
        );
      } else {
        const origin = result.runs.find((row) => row.id === parent.runId)!;
        const delivery = origin.delegatedCompletion?.delivery;
        assert.deepEqual(delivery?.taskIds, [result.subagents[0]!.id]);
        const firstWake = yield* deliver(origin, false);
        const parentRecords = yield* orchestrator.getThreadRecords(parent.threadId, ["messages"]);
        assert.include(
          parentRecords.messages.find((msg) => msg.id === firstWake)?.text,
          JSON.stringify(workspace),
        );
      }
    }).pipe(Effect.provide(Layer.merge(runtime, database)));
  }),
);

const capRun = Effect.fn("WaveTest.capRun")(function* (
  threadId: ThreadId,
  text: string,
  options?: {
    readonly deferPause?: boolean;
    readonly toolStatus?: "failed" | "cancelled";
    readonly evidence?: { readonly turnCount?: number; readonly turnLimit?: number };
    /** Ends the run with this provider failure instead of a resumable request cap. */
    readonly failure?: OrchestrationV2ProviderFailure;
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { thread, runs, providerThreads, attempts } = yield* orchestrator.getThreadRecords(
    threadId,
    ["runs", "providerThreads", "attempts"],
  );
  const run = runs.at(-1)!;
  const providerThread = providerThreads.find((thread) => thread.id === run.providerThreadId)!;
  const attempt = attempts.find((attempt) => attempt.id === run.activeAttemptId)!;
  const startedAt = yield* DateTime.now;
  yield* TestClock.adjust("250 millis");
  const now = yield* DateTime.now;
  const event = {
    threadId,
    runId: run.id,
    occurredAt: now,
  };
  yield* sink.write({
    ...(options?.deferPause === true
      ? { commandId: CommandId.make(`command:runtime-reconcile:test:${run.id}`) }
      : {}),
    events: [
      {
        ...event,
        id: EventId.make(`event:${run.id}:native-session`),
        type: "provider-thread.updated",
        payload: {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "capped-native-session",
            strength: "strong",
          },
        },
      },
      {
        ...event,
        id: EventId.make(`event:${run.id}:capped-text`),
        type: "message.updated",
        payload: messageFixture({
          id: MessageId.make(`message:${run.id}:partial`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          role: "assistant",
          text,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
        }),
      },
      {
        ...event,
        id: EventId.make(`event:${run.id}:cap`),
        type: "turn-item.updated",
        payload: turnItemFixture({
          id: TurnItemId.make(`item:${run.id}:cap`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          ordinal: 2,
          status: "failed",
          title: "Request limit reached",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure: options?.failure ?? {
            class: "turn_limit_reached",
            code: "max_turn_requests",
            message: "Request limit reached",
            retryable: null,
            turnLimit: {
              canContinueInSession: true,
              ...(options?.evidence ?? { turnCount: 9, turnLimit: 9 }),
            },
          },
        }),
      },
      {
        ...event,
        id: EventId.make(`event:${run.id}:attempt`),
        type: "run-attempt.updated",
        payload: {
          ...attempt,
          status: "failed",
          startedAt,
          completedAt: now,
          startedModes: {
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
          },
        },
      },
      ...(options?.toolStatus === undefined
        ? []
        : [
            {
              ...event,
              id: EventId.make(`event:${run.id}:incomplete-tool`),
              type: "turn-item.updated" as const,
              payload: {
                id: TurnItemId.make(`item:${run.id}:incomplete-tool`),
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 3,
                status: options.toolStatus,
                title: "Unfinished tool work",
                startedAt,
                completedAt: now,
                updatedAt: now,
                type: "dynamic_tool" as const,
                toolName: "Review",
                input: {},
              },
            },
          ]),
      {
        ...event,
        id: EventId.make(`event:${run.id}:capped`),
        type: "run.updated",
        payload: { ...run, status: "failed", startedAt, completedAt: now },
      },
    ],
  });
  if (options?.deferPause !== true)
    yield* orchestrator.recoverDelegatedTask(threadId, { completedRunId: run.id });
  return run;
});

const childId = (result: Orchestrator.OrchestratorV2DispatchResult) => {
  const event = result.storedEvents.find(
    ({ event }) => event.type === "wave.member.launched",
  )?.event;
  assert.equal(event?.type, "wave.member.launched");
  if (event?.type !== "wave.member.launched") throw new Error("Missing wave launch");
  return event.payload.childThreadId;
};

/** Delegates one task with the given automatic budget and returns its child thread. */
const delegatedChild = Effect.fn("WaveTest.delegatedChild")(function* (
  parent: Effect.Success<ReturnType<typeof seed>>,
  name: string,
  maxAutoContinuations: number,
  completionWake: "settled_only" | "always" = "settled_only",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const task = `Review the change (${name})`;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make(`command:${parent.threadId}:${name}`),
    parentThreadId: parent.threadId,
    parentRunId: parent.runId,
    parentNodeId: parent.rootNodeId,
    task,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake,
    createdBy: "agent",
    creationSource: "mcp",
    maxAutoContinuations,
  });
  const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
  return subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
});

const taskOfChild = (parentThreadId: ThreadId, childThreadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
    return subagents.find((task) => task.childThreadId === childThreadId)!;
  });

const pauseNotices = (parentThreadId: ThreadId, taskId: NodeId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { messages } = yield* orchestrator.getThreadRecords(parentThreadId, ["messages"]);
    return messages.filter((message) =>
      message.id.startsWith(`message:delegated-task-pause:${encodeURIComponent(taskId)}:`),
    );
  });

const runsOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs;
  });

/** Ends a thread's first run like its provider would, which lets the run-end reaction run. */
const endFirstRun = Effect.fn("WaveTest.endFirstRun")(function* (threadId: ThreadId) {
  const sink = yield* EventSink.EventSinkV2;
  const run = (yield* runsOf(threadId))[0]!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      events.runUpdated({
        id: EventId.make(`event:${threadId}:ended`),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      }),
    ],
  });
});

/** Resolves once the run-end reaction has started the given queued run. */
const runStarted = (runId: RunId) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    // Read before forking, so an event written before the fiber first runs is replayed, not missed.
    const afterSequence = yield* sink.latestSequence();
    return yield* sink.stream({ afterSequence }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status !== "queued",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  });

/**
 * The automatic attempt reads the parent's task row twice before the failure record re-reads it,
 * so the third such read is the one that must fail.
 */
const recordReadMatcher = (parentThreadId: ThreadId, taskId: NodeId) => {
  let reads = 0;
  return ([threadId, fields, filter]: Readonly<
    Parameters<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>
  >) => {
    if (
      threadId !== parentThreadId ||
      fields.length !== 1 ||
      fields[0] !== "subagents" ||
      filter?.subagentIds?.[0] !== taskId
    )
      return false;
    return ++reads === 3;
  };
};

const deliver = Effect.fn("WaveTest.deliver")(function* (run: OrchestrationV2Run, accept = true) {
  const { generation, messageId, taskIds } = run.delegatedCompletion!.delivery!;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch(
    commands.messageDispatch({
      commandId: CommandId.make(`command:wake:${messageId}`),
      threadId: run.threadId,
      messageId,
      text: "Completion notification",
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      delegatedCompletion: { parentRunId: run.id, generation, taskIds },
    }),
  );
  if (accept) {
    yield* orchestrator.dispatch({
      type: "notification.delivery.accept",
      commandId: CommandId.make(`command:accept:${messageId}`),
      threadId: run.threadId,
      messageId,
    });
  }
  return messageId;
});

const mcpScope = (parentThreadId: ThreadId) =>
  ({
    environmentId: EnvironmentId.make("wave-cap"),
    requestNamespace: "wave-cap",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "session:turn-cap",
      providerInstanceId: instanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"] as const),
    issuedAt: 1,
  }) satisfies McpInvocationScope;

const makeMcpLayer = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  target: ProviderAdapter.ProviderAdapterV2["Service"] = adapter,
  getThreadRecords: Orchestrator.OrchestratorV2["Service"]["getThreadRecords"] = orchestrator.getThreadRecords,
) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords,
          getUsageLimitObservations: () => Effect.succeed([]),
          getWave: orchestrator.getWave,
          recoverDelegatedTask: orchestrator.recoverDelegatedTask,
          delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
          isTaskTimeoutClaimed: orchestrator.isTaskTimeoutClaimed,
          dispatch: orchestrator.dispatch,
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          hasReceipt: () => Effect.succeed(false),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            {
              instanceId: target.instanceId,
              driver: target.driver,
              enabled: true,
              installed: true,
              version: "test",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00.000Z",
              models: [
                { slug: modelSelection.model, name: "GPT", isCustom: false, capabilities: null },
              ],
              supportedRuntimeModes: ["full-access"],
              slashCommands: [],
              skills: [],
            },
          ]),
        }),
        ProviderAdapterRegistryTestkit.layerFromAdapters([target]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        settingsLayer,
      ),
    ),
  );

it.effect(
  "freezes the parent digest for wave seats without changing wave order or child identity",
  () =>
    Effect.gen(function* () {
      const instances = [instanceId];
      const adapters = ProviderAdapterRegistryTestkit.layerFromAdapters([adapter]);
      const settings = ServerSettings.layerTest({});
      const snapshots = (spent: readonly ProviderInstanceId[]) =>
        Effect.gen(function* () {
          const checkedAt = DateTime.formatIso(yield* DateTime.now);
          return instances.map((id): ServerProvider => ({
            instanceId: id,
            driver: adapter.driver,
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt,
            models: [
              { slug: modelSelection.model, name: "GPT", isCustom: false, capabilities: null },
            ],
            supportedRuntimeModes: ["full-access"],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "primary",
                  label: "Raw Account Name person@example.test",
                  kind: "session",
                  usedPercent: spent.includes(id) ? 100 : 50,
                },
                { id: "individual", label: "Individual", kind: "other", usedPercent: 100 },
              ],
            },
          }));
        });
      const providers = yield* Ref.make(yield* snapshots([]));
      const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Ref.get(providers),
        runtimeModeLimits: () => Effect.succeed([]),
      });
      const cwd = "/wave-quota";
      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: "wave-quota", runtimePolicyOverride: { cwd } },
        adapters,
        {
          databaseLayer: database,
          runEffectWorker: false,
          serverSettingsLayer: settings,
          providerRegistryLayer: registry,
        },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sql = yield* SqlClient.SqlClient;
        const parent = yield* seed("wave-quota");
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            OrchestratorMcpService.layer.pipe(
              Layer.provide(layerTestSubagentActivity),
              Layer.provide(
                Layer.mergeAll(
                  NodeCrypto.layer,
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadRecords: orchestrator.getThreadRecords,
                    getUsageLimitObservations: () => Effect.succeed([]),
                    replayDelegatedTaskRequest: orchestrator.replayDelegatedTaskRequest,
                    hasReceipt: (commandId) =>
                      receipts.getByCommandId(commandId).pipe(
                        Effect.map(Option.isSome),
                        Effect.orElseSucceed(() => false),
                      ),
                    delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
                    isTaskTimeoutClaimed: orchestrator.isTaskTimeoutClaimed,
                    getWave: orchestrator.getWave,
                    dispatch: orchestrator.dispatch,
                    assertProviderInstanceEnabled: () => Effect.void,
                    isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                  }),
                  registry,
                  adapters,
                  settings,
                  Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
                  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
                  Layer.mock(GitVcsDriver.GitVcsDriver)({}),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                ),
              ),
            ),
          ),
        );
        const scope = mcpScope(parent.threadId);
        const capabilities = yield* mcp.capabilities(scope);
        assert.include(
          capabilities.providers.find((provider) => provider.providerInstanceId === instanceId),
          { remainingPercent: 50 },
        );
        const encodedCapabilities = yield* encodeCapabilities(capabilities);
        assert.notInclude(encodedCapabilities, "Raw Account Name");
        assert.notInclude(encodedCapabilities, "person@example.test");
        const input = {
          clientRequestId: "balanced",
          sharedContext: "Base v1. Setup complete. Return paths, check results and risks.",
          contextMode: "parent_digest" as const,
          maxParallel: 1,
          tasks: [
            { task: "Edit only ledger.test.ts. Assert duplicate usage leaves 800 uncached." },
            {
              task: "Read only. Trace cached counts in Popover.tsx.",
              target: { driverKind: adapter.driver },
            },
            { task: "Read only. Check links in README.md." },
            {
              task: "Read only. Check units in usage.md.",
              target: { providerInstanceId: instanceId },
            },
          ],
        };
        const recordedAt = yield* DateTime.now;
        const digestItem = {
          id: TurnItemId.make("item:parent-digest"),
          threadId: parent.threadId,
          runId: parent.runId,
          nodeId: parent.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 50,
          status: "completed" as const,
          title: null,
          startedAt: recordedAt,
          completedAt: recordedAt,
          updatedAt: recordedAt,
        };
        const writeActivity = (suffix: string, text: string) =>
          sink.write({
            events: [
              {
                id: EventId.make(`event:digest:assistant:${suffix}`),
                type: "turn-item.updated",
                threadId: parent.threadId,
                occurredAt: recordedAt,
                payload: {
                  ...digestItem,
                  type: "assistant_message",
                  messageId: MessageId.make("message:digest"),
                  text,
                  streaming: false,
                },
              },
              {
                id: EventId.make(`event:digest:command:${suffix}`),
                type: "turn-item.updated",
                threadId: parent.threadId,
                occurredAt: recordedAt,
                payload: {
                  ...digestItem,
                  id: TurnItemId.make("item:parent-shell"),
                  ordinal: 51,
                  type: "command_execution",
                  input: "shell-secret",
                  output: "stdout-secret",
                },
              },
            ],
          });
        const parentRun = (yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]))
          .runs[0]!;
        const historical = [
          {
            id: RunId.make("run:digest-before-clear"),
            ordinal: 1,
            status: "completed" as const,
            text: "Private pre-clear context",
          },
          {
            id: RunId.make("run:digest-rolled-back"),
            ordinal: 3,
            status: "rolled_back" as const,
            text: "Private rolled-back context",
          },
        ];
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:digest:clear"),
              type: "run.updated",
              threadId: parent.threadId,
              occurredAt: recordedAt,
              payload: { ...parentRun, ordinal: 2, freshContext: true },
            },
            ...historical.flatMap(({ id, ordinal, status, text }) => [
              {
                id: EventId.make(`event:${id}`),
                type: "run.updated" as const,
                threadId: parent.threadId,
                occurredAt: recordedAt,
                payload: { ...parentRun, id, ordinal, status, completedAt: recordedAt },
              },
              {
                id: EventId.make(`event:item:${id}`),
                type: "turn-item.updated" as const,
                threadId: parent.threadId,
                occurredAt: recordedAt,
                payload: {
                  ...digestItem,
                  id: TurnItemId.make(`item:${id}`),
                  runId: id,
                  ordinal: 48 + ordinal,
                  type: "assistant_message" as const,
                  messageId: MessageId.make(`message:${id}`),
                  text,
                  streaming: false,
                },
              },
            ]),
          ],
        });
        yield* writeActivity("first", "Frozen parent progress");
        const { waveId } = yield* mcp.delegateWave(scope, input);
        const members = sink.waves!.memberDetails(waveId);
        const assertBriefs = (briefs: ReadonlyArray<string | null>) => {
          assert.deepEqual(
            briefs.map((brief) => brief?.split("\n\nParent conversation digest:")[0]),
            input.tasks.map(
              ({ task }) => `${task}\n\nShared wave context:\n${input.sharedContext}`,
            ),
          );
          for (const brief of briefs) {
            assert.include(brief, "Frozen parent progress");
            assert.notInclude(brief, "Later parent progress");
            assert.notInclude(brief, "shell-secret");
            assert.notInclude(brief, "stdout-secret");
            assert.notInclude(brief, "Private pre-clear context");
            assert.notInclude(brief, "Private rolled-back context");
          }
        };
        assertBriefs((yield* members).map(({ resolved_brief }) => resolved_brief));
        yield* writeActivity("later", "Later parent progress");
        const targets = (yield* members).map(({ resolved_target_json }) => resolved_target_json);
        const decoded = yield* Effect.forEach(targets, (target) => decodeSeatTarget(target));
        assert.deepEqual(
          decoded.map(({ modelSelection }) => modelSelection.instanceId),
          [instanceId, instanceId, instanceId, instanceId],
        );
        assert.deepEqual(
          (yield* members).map(({ status }) => status),
          ["scheduled", "queued", "queued", "queued"],
        );
        const first = childId(yield* launch(parent.threadId, waveId, 0));
        assert.isEmpty((yield* launch(parent.threadId, waveId, 1)).storedEvents);
        yield* TestClock.adjust("1 minute");
        yield* Ref.set(providers, yield* snapshots([instanceId]));
        assert.equal((yield* mcp.delegateWave(scope, input)).waveId, waveId);
        assertBriefs((yield* members).map(({ resolved_brief }) => resolved_brief));
        assert.deepEqual(
          (yield* members).map(({ resolved_target_json }) => resolved_target_json),
          targets,
        );
        yield* finish(first);
        const releaseId = `effect:${waveId}:seat:1`;
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE effect_id != ${releaseId}`;
        assert.isTrue(yield* worker.runOnce());
        const second = (yield* members)[1]!.thread_id!;
        const readSelection = (id: ThreadId) =>
          orchestrator
            .getThreadRecords(id, [])
            .pipe(Effect.map(({ thread }) => thread.modelSelection));
        assert.equal((yield* readSelection(second)).instanceId, instanceId);
        yield* sql`
        UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost-worker'
        WHERE effect_id = ${releaseId}
      `;
        assert.equal((yield* outbox.reconcileAfterProcessLoss()).requeued, 1);
        assert.isTrue(yield* worker.runOnce());
        assert.equal((yield* members)[1]!.thread_id, second);
        assert.lengthOf((yield* orchestrator.getThreadProjection(parent.threadId)).subagents, 2);

        yield* finish(second);
        for (const seat of [2, 3])
          yield* finish(childId(yield* launch(parent.threadId, waveId, seat)));
        assert.include(yield* sink.waves!.find(parent.threadId, { waveId }), {
          status: "settled",
          settled_members: 4,
        });

        yield* Ref.set(providers, yield* snapshots([]));
        const standalone = {
          clientRequestId: "quota-standalone",
          task: "Independently recheck ledger.test.ts on v2. Verify the new total.",
          role: "review" as const,
          contextMode: "parent_digest" as const,
          target: { providerInstanceId: instanceId },
        };
        const task = yield* mcp.delegateTask(scope, standalone);
        assert.equal(task.providerInstanceId, instanceId);
        assert.notInclude(
          (yield* members).map((row) => row.thread_id),
          task.childThreadId,
        );
        const records = yield* orchestrator.getThreadRecords(task.childThreadId!, ["messages"]);
        assert.include(records.messages[0]?.text, standalone.task);
        assert.notInclude(records.messages[0]?.text, input.sharedContext);
        assert.include(records.messages[0]?.text, "Later parent progress");
        assert.notInclude(records.messages[0]?.text, "shell-secret");
        assert.notInclude(records.messages[0]?.text, "stdout-secret");
        yield* writeActivity("after-standalone", "Unrelated newer progress");
        assert.equal((yield* mcp.delegateTask(scope, standalone)).taskId, task.taskId);
        for (const changed of [
          { task: "A different brief" },
          { outputSchema: { type: "null" } },
          { target: { providerInstanceId: instanceId, model: modelSelection.model } },
        ]) {
          const conflict = yield* mcp
            .delegateTask(scope, { ...standalone, ...changed })
            .pipe(Effect.flip);
          assert.equal(conflict.code, "invalid_request");
          assert.include(conflict.message, "different input");
        }
        const replayed = yield* orchestrator.getThreadRecords(task.childThreadId!, ["messages"]);
        assert.deepEqual(replayed.messages, records.messages);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            runtime,
            database,
            settings,
            CommandReceiptStore.layer.pipe(Layer.provide(database)),
          ),
        ),
      );
    }),
);

it.effect(
  "keeps a committed automatic continuation when the cleanup after its commit fails once",
  () => {
    const fault = makeReadFault();
    const layer = layerOver(fault.runtime("auto-resume-cleanup"));
    return Effect.gen(function* () {
      const parent = yield* seed("auto-resume-cleanup");
      const child = yield* delegatedChild(parent, "cleanup", 1);
      // A resume's commit is followed by one read of the parent's command projection.
      fault.arm(
        ([threadId, fields]) => threadId === parent.threadId && fields.includes("providerSessions"),
      );
      const source = yield* capRun(child, "Partial report");
      assert.equal(fault.fired, 1);
      const task = yield* taskOfChild(parent.threadId, child);
      assert.equal(task.status, "running");
      assert.isFalse(task.autoResumePending);
      assert.equal(task.remainingAutoContinuations, 0);
      assert.equal(task.pause?.remainingContinuations, 2);
      const runs = yield* runsOf(child);
      assert.lengthOf(runs, 2);
      assert.notEqual(runs[1]!.id, source.id);
      assert.isEmpty(yield* pauseNotices(parent.threadId, task.id));
      yield* finish(child);
      assert.equal((yield* taskOfChild(parent.threadId, child)).status, "completed");
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([true, false])(
  "leaves an automatic resume pending while its failure cannot be confirmed, then settles it once (stopped=%s)",
  (stopped) => {
    const fault = makeReadFault();
    const layer = layerOver(fault.runtime(`auto-resume-unconfirmed-${stopped}`));
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const name = `unconfirmed-${stopped}`;
      const parent = yield* seed(`auto-resume-${name}`);
      const child = yield* delegatedChild(parent, name, 1);
      const task = yield* taskOfChild(parent.threadId, child);
      const { thread: parentThread } = yield* orchestrator.getThreadRecords(parent.threadId, []);
      const projectProvider = (enabled: boolean) =>
        settings.updateSettings({
          projectSettingsOverrides: {
            [parentThread.projectId]: { providerInstances: { [instanceId]: { enabled } } },
          },
        });
      const notices = () => pauseNotices(parent.threadId, task.id);
      // The attempt is refused for the disabled provider, and its record read fails.
      const source = yield* capRun(child, "Partial report", { deferPause: true });
      yield* projectProvider(false);
      fault.arm(recordReadMatcher(parent.threadId, task.id));
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: source.id });
      assert.equal(fault.fired, 1);
      const pending = yield* taskOfChild(parent.threadId, child);
      assert.equal(pending.workState, "paused");
      assert.isTrue(pending.autoResumePending);
      assert.isEmpty(yield* notices());
      // While the resume is pending, a wake upgrade offers nothing.
      yield* orchestrator.dispatch({
        type: "delegated_task.wake-policy",
        commandId: CommandId.make(`command:${name}:wake-policy`),
        parentThreadId: parent.threadId,
        taskId: task.id,
        completionWake: "always",
      });
      assert.isEmpty(yield* notices());
      // Nothing retries a pending resume on its own, so the provider can come back first:
      // a disabled one would hold the parent's queue and hide the reaction's progress.
      yield* projectProvider(true);
      // So does the parent run's end. A queued agent message is released and started by that
      // reaction after its pause-wake offer, which makes the offer observable.
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`command:${name}:barrier`),
          messageId: MessageId.make(`message:${name}:barrier`),
          threadId: parent.threadId,
          text: "Continue",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        }),
      );
      const barrier = (yield* runsOf(parent.threadId)).at(-1)!;
      assert.equal(barrier.status, "queued");
      const barrierStarted = yield* runStarted(barrier.id);
      yield* endFirstRun(parent.threadId);
      yield* Fiber.join(barrierStarted);
      assert.isEmpty(yield* notices());
      if (stopped)
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`command:${name}:child-stop`),
          threadId: child,
        });
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.recoverDelegatedTasks;
      const after = yield* taskOfChild(parent.threadId, child);
      const runs = yield* runsOf(child);
      const recorded = yield* notices();
      assert.equal(after.remainingAutoContinuations, stopped ? 1 : 0);
      assert.equal(after.pause?.remainingContinuations, stopped ? 3 : 2);
      assert.isFalse(after.autoResumePending);
      if (stopped) {
        // A Stop that reached the capped run ends automatic eligibility for good.
        assert.lengthOf(runs, 1);
        assert.equal(after.workState, "paused");
        assert.lengthOf(recorded, 1);
        // The primary was never cancelled, so the second offer kept its id and replayed.
        assert.equal(
          recorded[0]!.id,
          `message:delegated-task-pause:${encodeURIComponent(task.id)}:${encodeURIComponent(source.id)}`,
        );
      } else {
        assert.lengthOf(runs, 2);
        assert.equal(after.status, "running");
        const { messages } = yield* orchestrator.getThreadRecords(child, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: [runs[1]!.id],
        });
        assert.lengthOf(messages, 1);
        assert.equal(messages[0]!.text, AUTO_CONTINUATION_PROMPT);
        assert.isEmpty(recorded);
      }
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "delivers one pause wake after an upgrade from a pending v0.3.4 pause whose notice was cancelled",
  () => {
    const fault = makeReadFault();
    const layer = layerOver(fault.runtime("auto-resume-reoffer"));
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const parent = yield* seed("auto-resume-reoffer");
      // An upgraded wake policy is what lets a pause notice queue behind a live parent run.
      const child = yield* delegatedChild(parent, "reoffer", 1, "always");
      const task = yield* taskOfChild(parent.threadId, child);
      const { thread: parentThread } = yield* orchestrator.getThreadRecords(parent.threadId, []);
      const projectProvider = (enabled: boolean) =>
        settings.updateSettings({
          projectSettingsOverrides: {
            [parentThread.projectId]: { providerInstances: { [instanceId]: { enabled } } },
          },
        });
      // A cancelled notice's message stays in the transcript, so only a live notice counts.
      const notices = () =>
        Effect.gen(function* () {
          const { messages, runs } = yield* orchestrator.getThreadRecords(parent.threadId, [
            "messages",
            "runs",
          ]);
          const cancelled = new Set(
            runs.filter((run) => run.status === "cancelled").map((run) => run.id),
          );
          return messages.filter(
            (message) =>
              message.id.startsWith(
                `message:delegated-task-pause:${encodeURIComponent(task.id)}:`,
              ) && !(message.runId !== null && cancelled.has(message.runId)),
          );
        });
      // v0.3.4 recorded no failure: the row stayed pending and its notice was queued.
      const source = yield* capRun(child, "Partial report", { deferPause: true });
      yield* projectProvider(false);
      fault.arm(recordReadMatcher(parent.threadId, task.id));
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: source.id });
      assert.isTrue((yield* taskOfChild(parent.threadId, child)).autoResumePending);
      const primary = MessageId.make(
        `message:delegated-task-pause:${encodeURIComponent(task.id)}:${encodeURIComponent(source.id)}`,
      );
      // v0.3.4 dispatched the notice as a system message under the primary id.
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`command:system:${primary}`),
          messageId: primary,
          threadId: parent.threadId,
          text: "A delegated task paused.",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      // This build drops a notice for a pending pause, so the queued message gains v0.3.4's notice.
      const { messages: queuedMessages } = yield* orchestrator.getThreadRecords(
        parent.threadId,
        ["messages"],
        { messageIds: [primary] },
      );
      const notice = queuedMessages.find((message) => message.id === primary)!;
      const noticedAt = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:reoffer:primary-notice"),
            type: "message.updated" as const,
            threadId: parent.threadId,
            occurredAt: noticedAt,
            payload: {
              ...notice,
              notification: {
                source: {
                  kind: "delegated_task" as const,
                  taskIds: [task.id],
                  childThreadId: child,
                },
                outcome: "updated" as const,
                summary: "Delegated task paused",
              },
            },
          },
        ],
      });
      // Pass 1: the record read fails again, so the row stays pending and the sweep cancels the notice.
      fault.arm(recordReadMatcher(parent.threadId, task.id));
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal(fault.fired, 1);
      assert.isTrue((yield* taskOfChild(parent.threadId, child)).autoResumePending);
      assert.equal(
        (yield* runsOf(parent.threadId)).find((run) => run.userMessageId === primary)!.status,
        "cancelled",
      );
      assert.isEmpty(yield* notices());
      // Pass 2: the refusal is recorded and one notice is queued under the replacement id.
      yield* orchestrator.recoverDelegatedTasks;
      const replacement = MessageId.make(`${primary}:reoffer`);
      const recorded = yield* taskOfChild(parent.threadId, child);
      assert.equal(recorded.workState, "paused");
      assert.isFalse(recorded.autoResumePending);
      const afterRecord = yield* notices();
      assert.lengthOf(afterRecord, 1);
      assert.equal(afterRecord[0]!.id, replacement);
      // A third pass and a wake upgrade neither add a notice nor cancel the queued replacement.
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.dispatch({
        type: "delegated_task.wake-policy",
        commandId: CommandId.make("command:reoffer:wake-policy"),
        parentThreadId: parent.threadId,
        taskId: task.id,
        completionWake: "always",
      });
      const replacementRun = (yield* runsOf(parent.threadId)).find(
        (run) => run.userMessageId === replacement,
      )!;
      assert.equal(replacementRun.status, "queued");
      assert.lengthOf(yield* notices(), 1);
      // Ending the parent run offers once more: the receipt replays and the replacement starts.
      // A disabled provider would hold the queue, so it comes back first.
      yield* projectProvider(true);
      const replacementStarted = yield* runStarted(replacementRun.id);
      yield* endFirstRun(parent.threadId);
      yield* Fiber.join(replacementStarted);
      const runs = yield* runsOf(parent.threadId);
      const delivered = runs.filter(
        (run) =>
          run.userMessageId?.startsWith("message:delegated-task-pause:") &&
          run.status !== "cancelled",
      );
      assert.lengthOf(delivered, 1);
      assert.equal(delivered[0]!.id, replacementRun.id);
      assert.equal(delivered[0]!.userMessageId, replacement);
      assert.notEqual(delivered[0]!.status, "queued");
      assert.equal(runs.find((run) => run.userMessageId === primary)!.status, "cancelled");
      assert.lengthOf(yield* notices(), 1);
    }).pipe(Effect.provide(layer));
  },
);

it.layer(layerTest)("durable wave coordinator", (it) => {
  it.effect(
    "keeps one ledger row across late accounting, duplicate terminal events, rollback, and event pruning",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const sql = yield* SqlClient.SqlClient;
        const parent = yield* seed("run-ledger");
        const { runs, attempts, messages } = yield* orchestrator.getThreadRecords(parent.threadId, [
          "runs",
          "attempts",
          "messages",
        ]);
        const run = runs[0]!;
        const attempt = attempts[0]!;
        const prompt = messages.find((message) => message.id === run.userMessageId)!;
        const startedAt = yield* DateTime.now;
        yield* TestClock.adjust("2 seconds");
        const completedAt = yield* DateTime.now;
        const scope = { threadId: parent.threadId, runId: run.id, occurredAt: completedAt };
        const finished = { ...run, status: "completed" as const, startedAt, completedAt };
        const turn = {
          id: ProviderTurnId.make("turn:run-ledger"),
          providerThreadId: attempt.providerThreadId,
          nodeId: parent.rootNodeId,
          runAttemptId: attempt.id,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed" as const,
          startedAt,
          completedAt,
          tokenUsage: { usedTokens: 999_999, updatedAt: DateTime.formatIso(completedAt) },
        };
        yield* sink.write({
          events: [
            {
              ...scope,
              type: "run.updated",
              id: EventId.make("event:ledger:terminal"),
              payload: finished,
            },
            {
              ...scope,
              type: "message.updated",
              id: EventId.make("event:ledger:child-wake"),
              payload: {
                ...prompt,
                delegatedCompletion: { parentRunId: run.id, generation: 1, taskIds: [] },
              },
            },
            {
              ...scope,
              type: "message.updated",
              id: EventId.make("event:ledger:ack"),
              payload: {
                ...prompt,
                id: MessageId.make("message:ledger:ack"),
                role: "assistant",
                text: "Thanks!",
                createdBy: "agent",
                creationSource: "provider",
                updatedAt: completedAt,
              },
            },
          ],
        });
        const totals = orchestrator
          .getThreadRecords(parent.threadId, ["runLedger"])
          .pipe(Effect.map(({ runLedger }) => runLedger));
        assert.deepEqual(yield* totals, {
          runs: 1,
          wallMs: 2000,
          turnCount: null,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          usageStatus: "unknown",
          pausedCount: 0,
          ackRuns: 1,
        });
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make("event:ledger:usage-partial"),
              type: "provider-turn.updated",
              payload: {
                ...turn,
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "partial",
                  hasSubagents: false,
                  outputTokens: 8,
                },
              },
            },
          ],
        });
        assert.deepInclude(yield* totals, {
          runs: 1,
          turnCount: 1,
          inputTokens: null,
          outputTokens: 8,
          usageStatus: "partial",
        });
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make("event:ledger:usage-unavailable"),
              type: "provider-turn.updated",
              payload: {
                ...turn,
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "unavailable",
                  hasSubagents: false,
                },
              },
            },
          ],
        });
        assert.deepInclude(yield* totals, {
          outputTokens: 8,
          inputTokens: null,
          usageStatus: "partial",
        });
        yield* sink.write({
          events: [
            {
              ...scope,
              type: "run.updated",
              id: EventId.make("event:ledger:duplicate-terminal"),
              payload: finished,
            },
            {
              ...scope,
              id: EventId.make("event:ledger:usage-complete"),
              type: "provider-turn.updated",
              payload: {
                ...turn,
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "complete",
                  hasSubagents: false,
                  inputTokens: 40,
                  cachedInputTokens: 12,
                  outputTokens: 8,
                },
              },
            },
          ],
        });
        assert.deepInclude(yield* totals, {
          runs: 1,
          turnCount: 1,
          inputTokens: 40,
          cachedInputTokens: 12,
          outputTokens: 8,
          usageStatus: "complete",
        });
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make("event:ledger:late-context"),
              type: "provider-turn.updated",
              payload: turn,
            },
          ],
        });
        assert.deepInclude(yield* totals, { inputTokens: 40, usageStatus: "complete" });
        yield* TestClock.adjust("1 second");
        const rolledBackAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              ...scope,
              occurredAt: rolledBackAt,
              id: EventId.make("event:ledger:rolled-back"),
              type: "run.updated",
              payload: { ...finished, status: "rolled_back", completedAt: rolledBackAt },
            },
          ],
        });
        assert.deepEqual(
          yield* sql`SELECT status, completed_at, duration_ms FROM orchestration_v2_run_ledger WHERE run_id = ${run.id}`,
          [
            {
              status: "rolled_back",
              completed_at: DateTime.formatIso(rolledBackAt),
              duration_ms: 3000,
            },
          ],
        );
        yield* maintenance.pruneEventStore();
        yield* TestClock.adjust("2 hours");
        assert.isAbove((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
        assert.deepInclude(yield* totals, { runs: 1, inputTokens: 40, wallMs: 3000, ackRuns: 0 });
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("command:ledger:delete"),
          threadId: parent.threadId,
        });
        yield* maintenance.purgeDeletedThread(parent.threadId);
        assert.deepEqual(
          yield* sql`SELECT run_id FROM orchestration_v2_run_ledger WHERE thread_id = ${parent.threadId}`,
          [],
        );
      }),
  );

  it.effect.each(["observed", "unobserved"] as const)(
    "reconciles a blocking wait's %s pause before returning the wake policy",
    (observed) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed(`blocking-pause-${observed}`);
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`command:blocking-pause-${observed}`),
          createdBy: "agent",
          creationSource: "mcp",
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          modelSelection,
          task: "Pause before reporting",
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "settled_only",
        });
        const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
        const child = subagents[0]!.childThreadId!;
        const beforePause = lifecycleOracle.observedEvents;
        const source = yield* capRun(child, "Waiting on a decision");
        assert.isAbove(lifecycleOracle.observedEvents, beforePause);
        const task = (yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]))
          .subagents[0]!;
        assert.equal(task.pause?.sourceRunId, source.id);
        const pauseMessages = orchestrator
          .getThreadRecords(parent.threadId, ["messages"])
          .pipe(
            Effect.map(({ messages }) =>
              messages.filter((message) => message.id.startsWith("message:delegated-task-pause:")),
            ),
          );
        assert.isEmpty(yield* pauseMessages);
        const upgrade = {
          type: "delegated_task.wake-policy" as const,
          commandId: CommandId.make(`command:blocking-pause-${observed}:upgrade`),
          parentThreadId: parent.threadId,
          taskId: task.id,
          completionWake: "always" as const,
          ...(observed === "observed" ? { observedPauseRunId: source.id } : {}),
        };
        yield* orchestrator.dispatch(upgrade);
        const repeatedUpgrade = {
          ...upgrade,
          commandId: CommandId.make(`command:blocking-pause-${observed}:upgrade-again`),
        };
        assert.isEmpty((yield* orchestrator.dispatch(repeatedUpgrade)).storedEvents);
        assert.isTrue((yield* orchestrator.dispatch(repeatedUpgrade)).replayed);
        yield* orchestrator.recoverDelegatedTasks;
        assert.lengthOf(yield* pauseMessages, observed === "observed" ? 0 : 1);
      }),
  );

  it.effect("surfaces each GLM production failure on the child and in the parent's wave", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("glm-failures");
      const cases = [
        GLM_PRODUCTION_FAILURES.rateLimited,
        GLM_PRODUCTION_FAILURES.maxTokens,
        GLM_PRODUCTION_FAILURES.turnLimit,
        GLM_PRODUCTION_FAILURES.connectionLost,
      ];
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "glm-failures", "all_settled", cases.length),
      );
      const waveId = wave!.waveId;
      const children: Array<ThreadId> = [];
      for (const [seatIndex, failure] of cases.entries()) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        yield* capRun(child, "Partial GLM report", { failure });
        children.push(child);
      }

      // The child keeps the adapter's exact failure, retryable flag included.
      for (const [index, child] of children.entries()) {
        const { runs, turnItems } = yield* orchestrator.getThreadRecords(child, [
          "runs",
          "turnItems",
        ]);
        assert.equal(runs.at(-1)?.status, "failed");
        const failureItem = turnItems.find((item) => item.type === "error");
        assert.deepEqual(
          failureItem?.type === "error" ? failureItem.failure : undefined,
          cases[index],
        );
      }

      const members = yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
        pageWave(mcp, mcpScope(parent.threadId), waveId),
      ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
      const tasks = members.map(fullTask);
      // The request cap pauses for a continuation; the other three settle as failed.
      assert.deepEqual(
        members.map(({ status }) => status),
        ["failed", "failed", "running", "failed"],
      );
      assert.deepEqual(
        tasks.map((task) => task?.status),
        ["failed", "failed", "paused", "failed"],
      );
      for (const index of [0, 1, 3]) {
        // The parent reads the adapter's own diagnostic, never a bare "Internal error".
        assert.equal(tasks[index]?.summary, cases[index]!.message);
        const { class: failureClass, code, retryable } = cases[index]!;
        assert.deepEqual(tasks[index]?.failure, { class: failureClass, code, retryable });
      }
      // A paused seat reports no failure.
      assert.notProperty(tasks[2]!, "failure");
      assert.include(tasks[1]?.summary ?? "", "ACP_GLM_MAX_TOKENS");
      assert.deepEqual(
        tasks[2]?.pause && {
          reason: tasks[2].pause.reason,
          canContinueInSession: tasks[2].pause.canContinueInSession,
          partialSummary: tasks[2].pause.partialSummary,
        },
        { reason: "turn_limit", canContinueInSession: false, partialSummary: "Partial GLM report" },
      );
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(waveId)).map((member) => member.status),
        ["failed", "failed", "running", "failed"],
      );
      assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 3);
    }),
  );

  it.effect.each(["pending", "completed"] as const)(
    "rejects resuming an otherwise continuable task when cleanup is %s",
    (status) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed(`resume-fenced-${status}`);
        const { wave } = yield* orchestrator.dispatch(request(parent, "fenced", "all_settled", 1));
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const run = yield* capRun(child, "Partial report");
        const {
          subagents: [task],
        } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
        assert.equal(task?.workState, "paused");
        assert.isTrue(task?.pause?.canContinueInSession);
        yield* sink.write({
          commandId: CommandId.make(`command:resume-fenced:${status}:state`),
          events: [
            {
              id: EventId.make(`event:resume-fenced:${status}:state`),
              type: "thread.worktree-cleanup.updated",
              threadId: child,
              occurredAt: yield* DateTime.now,
              payload: {
                worktreeCleanupState: {
                  status,
                  root: "/managed/fenced",
                  deleteBranch: false,
                  checkouts: [],
                  branches: [],
                },
              },
            },
          ],
        });
        const rejected = yield* orchestrator
          .dispatch({
            type: "thread.delegatedTask.resume",
            commandId: CommandId.make(`command:resume-fenced:${status}:resume`),
            threadId: parent.threadId,
            taskId: task!.id,
            expectedSourceRunId: run.id,
          })
          .pipe(Effect.flip);
        assert.match(
          String("cause" in rejected ? rejected.cause : rejected.message),
          /workspace is fenced for cleanup/,
        );
        assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);
      }),
  );

  it.effect.each(["observed", "structured", "review", "undelivered continuation"] as const)(
    "uses durable delivery after a child ends with %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const key = `pre-finalization-${mode.replaceAll(" ", "-")}`;
        const parent = yield* seed(key);
        if (mode === "review") {
          // The review role gives the child the built-in verdict schema, which it never submits.
          yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
            mcp.delegateTask(mcpScope(parent.threadId), {
              clientRequestId: key,
              task: "Return the verdict.",
              role: "review",
            }),
          ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
        } else {
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`command:${key}:child`),
            parentThreadId: parent.threadId,
            parentRunId: parent.runId,
            parentNodeId: parent.rootNodeId,
            task: "Return the result.",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
            completionWake: "always",
            ...(mode === "structured" ? { outputSchema: { type: "object" } } : {}),
          });
        }
        const readParent = orchestrator.getThreadRecords(parent.threadId, [
          "subagents",
          "runs",
          "messages",
        ]);
        const task = (yield* readParent).subagents[0]!;
        const child = task.childThreadId!;
        // Keep this read before finalization. The test explicitly recovers the child below.
        const status = OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
          mcp.taskStatus(mcpScope(parent.threadId), { taskId: task.id }),
        ).pipe(
          Effect.provide(
            makeMcpLayer({ ...orchestrator, recoverDelegatedTask: () => Effect.void }),
          ),
        );
        const resume = (sourceRunId: RunId, retry: string) =>
          orchestrator.dispatch({
            type: "thread.delegatedTask.resume",
            commandId: CommandId.make(`command:${key}:resume:${retry}`),
            threadId: parent.threadId,
            taskId: task.id,
            expectedSourceRunId: sourceRunId,
          });
        let capRunId: RunId | undefined;
        if (mode === "undelivered continuation") {
          assert.isUndefined(task.executionTimeoutMs);
          const capped = yield* capRun(child, "Partial output.", { deferPause: true });
          capRunId = capped.id;
          yield* orchestrator.recoverDelegatedTask(child, { completedRunId: capRunId });
          assert.deepInclude(yield* status, { status: "paused", workState: "paused" });
          yield* resume(capRunId, "first");
        }

        const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
        const run = runs.at(-1)!;
        const now = yield* DateTime.now;
        const failed = capRunId !== undefined;
        yield* sink.write({
          commandId: CommandId.make(`command:runtime-reconcile:test:${key}`),
          events: [
            ...(failed
              ? []
              : [
                  events.messageUpdated({
                    id: `event:${key}:report`,
                    runId: run.id,
                    occurredAt: now,
                    payload: messageFixture({
                      id: MessageId.make(`message:${key}:report`),
                      threadId: child,
                      runId: run.id,
                      role: "assistant",
                      text: "Final report.",
                      createdAt: now,
                    }),
                  }),
                ]),
            events.runUpdated({
              id: `event:${key}:run-ended`,
              threadId: child,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: failed ? "failed" : "completed", completedAt: now },
            }),
          ],
        });
        const response = yield* status;
        assert.deepInclude(response, {
          status: mode === "observed" ? "completed" : "running",
          workState: mode === "observed" ? "result_available" : "working",
          summary: mode === "observed" ? "Final report." : null,
          latestTerminalRunId: failed ? null : run.id,
          latestTerminalStatus: failed ? null : "completed",
          resultContextTransferId: null,
        });
        if (mode === "structured" || mode === "review")
          assert.isUndefined(response.structuredResult);
        const observed = { state: "acknowledged", observedByRunId: parent.runId } as const;
        assert.deepEqual(
          (yield* readParent).subagents[0]?.completionDelivery,
          mode === "observed" ? observed : task.completionDelivery,
        );
        yield* orchestrator.recoverDelegatedTask(child, { completedRunId: run.id });
        if (capRunId !== undefined) {
          assert.equal((yield* status).status, "paused");
          yield* resume(capRunId, "retry");
          yield* finishWithOutput(child, "Final report.");
        }
        if (mode === "observed") yield* finish(parent.threadId);
        const settled = yield* readParent;
        assert.equal(settled.subagents[0]?.status, "completed");
        if (mode === "observed") {
          assert.deepEqual(settled.subagents[0]?.completionDelivery, observed);
          assert.isNull(
            settled.runs.find((run) => run.id === parent.runId)?.delegatedCompletion?.delivery ??
              null,
          );
          assert.isFalse(
            settled.messages.some((message) => message.delegatedCompletion !== undefined),
          );
        } else {
          assert.deepEqual(
            settled.runs.find((run) => run.id === parent.runId)?.delegatedCompletion?.delivery
              ?.taskIds,
            [task.id],
          );
          const finished = yield* status;
          assert.deepInclude(finished, {
            status: "completed",
            workState: "result_available",
            summary: "Final report.",
          });
          if (mode === "structured" || mode === "review")
            assert.deepEqual(finished.structuredResult, { status: "missing", sourceRunId: null });
          if (mode === "review") {
            // A missing verdict starts no continuation: the child keeps the one run and its schema.
            const childRecords = yield* orchestrator.getThreadRecords(child, ["runs"]);
            assert.lengthOf(childRecords.runs, 1);
            assert.deepEqual(childRecords.runs[0]?.outputSchema, REVIEW_OUTPUT_SCHEMA);
            assert.equal(finished.summary, "Final report.");
          }
        }
      }),
  );

  it.effect(
    "keeps a capped seat outstanding, makes resume idempotent, and permits a retry after startup failure",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const hub = yield* SubagentActivityHub.SubagentActivityHub;
        const parent = yield* seed("manual-turn-cap");
        const { wave } = yield* orchestrator.dispatch(request(parent, "manual", "all_settled", 1));
        const waveId = wave!.waveId;
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        const source = yield* capRun(child, "Partial report", {
          deferPause: true,
          evidence: { turnCount: 9 },
        });
        const getTask = orchestrator
          .getThreadRecords(parent.threadId, ["subagents"])
          .pipe(Effect.map(({ subagents }) => subagents[0]!));
        const status = (task: OrchestrationV2Subagent) =>
          OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
            mcp.taskStatus(mcpScope(parent.threadId), { taskId: task.id }),
          ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
        const inFlight = yield* status(yield* getTask);
        assert.equal(inFlight.status, "running");
        assert.isNull(inFlight.latestTerminalRunId);
        yield* orchestrator.recoverDelegatedTask(child, { completedRunId: source.id });
        const paused = yield* getTask;
        assert.equal((yield* status(paused)).status, "paused");
        assert.equal(paused.workState, "paused");
        assert.deepInclude(paused.pause, {
          sourceRunId: source.id,
          requiredNativeSessionId: "capped-native-session",
          canContinueInSession: true,
          partialSummary: "Partial report",
          turnCount: 9,
        });
        assert.isUndefined(paused.pause?.turnLimit);
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 0);
        yield* orchestrator.recoverDelegatedTask(child);
        const snapshot = yield* orchestrator.getThreadSnapshot(parent.threadId);
        const pauseWakes = snapshot.projection.messages.filter((message) =>
          message.id.startsWith("message:delegated-task-pause:"),
        );
        assert.lengthOf(pauseWakes, 1);
        assert.include(
          pauseWakes[0]!.text,
          JSON.stringify({
            taskId: paused.id,
            childThreadId: child,
            sourceRunId: source.id,
            reason: "turn_limit",
            partialSummary: "Partial report",
            partialSummaryTruncated: false,
            canContinueInSession: true,
            remainingContinuations: paused.pause!.remainingContinuations,
          }),
        );
        const pauseRun = snapshot.projection.runs.find(
          (run) => run.userMessageId === pauseWakes[0]!.id,
        )!;
        assert.equal(pauseRun.status, "queued");
        assert.equal(snapshot.projection.waveRunLedgers?.[waveId]?.pausedCount, 1);
        assert.equal(threadShellFromProjection(snapshot.projection).pendingOperatorActionCount, 1);
        assert.equal(
          (yield* orchestrator.getThreadShell(parent.threadId))?.pendingOperatorActionCount,
          1,
        );
        yield* hub.ingestDomainEvent({
          type: "delegated_task.paused",
          id: EventId.make("event:test-turn-cap-telemetry"),
          threadId: parent.threadId,
          occurredAt: yield* DateTime.now,
          payload: paused,
        });
        assert.deepInclude((yield* hub.getSnapshot({ parentThreadId: parent.threadId }))[0], {
          workState: "paused",
          phase: "interrupted",
        });
        const reconnected = yield* Effect.gen(function* () {
          const restored = yield* SubagentActivityHub.SubagentActivityHub;
          return yield* restored.getSnapshot({ parentThreadId: parent.threadId });
        }).pipe(Effect.provide(Layer.fresh(SubagentActivityHub.layer)));
        assert.equal(reconnected[0]?.pause?.sourceRunId, source.id);
        const command = {
          type: "thread.delegatedTask.resume" as const,
          commandId: CommandId.make("command:manual-turn-cap:resume"),
          threadId: parent.threadId,
          taskId: paused.id,
          expectedSourceRunId: source.id,
        };
        const unrelated = yield* seed("unrelated-turn-cap-parent");
        assert.isDefined(
          yield* orchestrator
            .dispatch({
              ...command,
              commandId: CommandId.make("command:manual-turn-cap:wrong-parent"),
              threadId: unrelated.threadId,
            })
            .pipe(Effect.flip),
        );
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const childRecords = yield* orchestrator.getThreadRecords(child, ["runs"]);
        assert.equal(childRecords.runs.find(({ id }) => id === source.id)?.status, "failed");
        const worktreePath = "/managed/capped-seat";
        const branch = "capped-seat";
        yield* sink.write({
          commandId: CommandId.make("command:manual-turn-cap:workspace"),
          events: [
            {
              id: EventId.make("event:manual-turn-cap:workspace"),
              type: "thread.metadata-updated",
              threadId: child,
              occurredAt: yield* DateTime.now,
              payload: { ...childRecords.thread, worktreePath, branch },
            },
          ],
        });
        const pending = {
          status: "pending",
          root: worktreePath,
          deleteBranch: false,
          checkouts: [],
          branches: [],
        } as const;
        const { cleanup, resume } = yield* executor.withLock(
          parent.threadId,
          Effect.gen(function* () {
            const cleanup = yield* orchestrator
              .dispatch({
                type: "thread.worktree-cleanup.record",
                commandId: CommandId.make("command:manual-turn-cap:cleanup"),
                parentThreadId: parent.threadId,
                threadId: child,
                expectedWorktreePath: worktreePath,
                expectedBranch: branch,
                state: pending,
              })
              .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
            assert.notInclude(yield* executor.activeKeys, child);
            const resume = yield* orchestrator
              .dispatch(command)
              .pipe(Effect.forkChild({ startImmediately: true }));
            return { cleanup, resume };
          }),
        );
        const rejected = yield* Fiber.join(cleanup);
        assert.match(
          String("cause" in rejected ? rejected.cause : rejected.message),
          /parent still has a paused or active task/,
        );
        const receiptStore = yield* CommandReceiptStore.CommandReceiptStoreV2;
        assert.isTrue(
          Option.isNone(
            yield* receiptStore.getByCommandId(CommandId.make("command:manual-turn-cap:cleanup")),
          ),
        );
        const resumed = yield* Fiber.join(resume);
        const repeated = yield* orchestrator.dispatch(command);
        assert.isTrue(repeated.replayed);
        assert.equal(resumed.sequence, repeated.sequence);
        assert.equal(
          (yield* orchestrator.getThreadRecords(parent.threadId, ["runs"])).runs.find(
            (run) => run.id === pauseRun.id,
          )?.status,
          "cancelled",
        );
        // A crash between the resume and queued wake cancellation leaves the old queue row.
        yield* sink.write({
          commandId: CommandId.make("command:runtime-reconcile:test:queued-pause-wake"),
          events: [
            events.runUpdated({
              id: "event:manual-turn-cap:old-pause-wake",
              threadId: parent.threadId,
              runId: pauseRun.id,
              occurredAt: yield* DateTime.now,
              payload: pauseRun,
            }),
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        assert.equal(
          (yield* orchestrator.getThreadRecords(parent.threadId, ["runs"])).runs.find(
            (run) => run.id === pauseRun.id,
          )?.status,
          "cancelled",
        );
        const [first, successor] = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs;
        assert.equal(first?.id, source.id);
        assert.equal(successor?.requiredNativeSessionId, "capped-native-session");
        const crashedAt = yield* DateTime.now;
        yield* sink.write({
          commandId: CommandId.make("command:runtime-reconcile:test:server-restart"),
          events: [
            events.runUpdated({
              id: `event:${successor!.id}:server-restart`,
              threadId: child,
              runId: successor!.id,
              occurredAt: crashedAt,
              payload: { ...successor!, status: "cancelled", completedAt: crashedAt },
            }),
          ],
        });
        yield* continueRestartedRun({ threadId: child, sourceRunId: successor!.id }).pipe(
          Effect.provide(
            Layer.merge(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: orchestrator.getThreadRecords,
                dispatch: orchestrator.dispatch,
                recoverDelegatedTask: orchestrator.recoverDelegatedTask,
                isTaskTimeoutClaimed: orchestrator.isTaskTimeoutClaimed,
              }),
              ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
            ),
          ),
        );
        const restarted = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.at(-1)!;
        assert.deepInclude(restarted, {
          status: "starting",
          restartContinuationOfRunId: successor!.id,
          requiredNativeSessionId: "capped-native-session",
          turnLimitContinuationOfRunId: source.id,
          turnLimitContinuationModes: paused.pause!.startedModes!,
        });
        assert.equal((yield* getTask).status, "running");
        yield* sink.write({
          commandId: CommandId.make("command:runtime-reconcile:test:startup-failed"),
          events: [
            events.runUpdated({
              id: `event:${restarted.id}:restart-startup-failed`,
              threadId: child,
              runId: restarted.id,
              occurredAt: crashedAt,
              payload: { ...restarted, status: "failed", completedAt: crashedAt },
            }),
          ],
        });
        const pendingStartupFailure = yield* status(yield* getTask);
        assert.equal(pendingStartupFailure.status, "running");
        assert.isNull(pendingStartupFailure.latestTerminalRunId);
        yield* orchestrator.recoverDelegatedTask(child, { completedRunId: restarted.id });
        assert.deepEqual((yield* getTask).pause, {
          ...paused.pause!,
          occurrenceRunId: restarted.id,
        });
        assert.equal((yield* getTask).workState, "paused");
        yield* orchestrator.recoverDelegatedTask(child);
        const afterStartupFailure = (yield* orchestrator.getThreadSnapshot(parent.threadId))
          .projection;
        const freshPauseWakes = afterStartupFailure.messages.filter(
          (message) =>
            message.id.startsWith("message:delegated-task-pause:") &&
            message.id !== pauseWakes[0]!.id,
        );
        assert.lengthOf(freshPauseWakes, 1);
        assert.include(freshPauseWakes[0]!.text, `"sourceRunId":"${source.id}"`);
        assert.equal(
          afterStartupFailure.runs.find((run) => run.userMessageId === freshPauseWakes[0]!.id)
            ?.status,
          "queued",
        );
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 0);
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = mcpScope(parent.threadId);
          const input = {
            taskId: paused.id,
            expectedSourceRunId: source.id,
            clientRequestId: "retry",
          };
          const started = yield* mcp.resumeTask(scope, input);
          const duplicate = yield* mcp.resumeTask(scope, input);
          assert.equal(duplicate.childRunId, started.childRunId);
          assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 4);
        }).pipe(Effect.provide(makeMcpLayer(orchestrator)));
        yield* finish(child);
        assert.equal((yield* getTask).status, "completed");
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.status, "settled");
        assert.equal(
          (yield* orchestrator.getThreadSnapshot(parent.threadId)).projection.waveRunLedgers?.[
            waveId
          ]?.pausedCount,
          0,
        );
        assert.equal(
          (yield* orchestrator.getThreadShell(parent.threadId))?.pendingOperatorActionCount,
          0,
        );

        const snapshotSent = yield* Deferred.make<void>();
        const lateLedger = yield* subscribeOrchestrationV2Thread({
          threadId: parent.threadId,
          acceptRunLedgerUpdates: true,
        }).pipe(
          Effect.provide(
            Layer.merge(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadSnapshot: orchestrator.getThreadSnapshot,
                getThreadRecords: orchestrator.getThreadRecords,
                streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
                streamRunLedgerChanges: orchestrator.streamRunLedgerChanges,
              }),
              Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
            ),
          ),
          Effect.flatMap((stream) =>
            stream.pipe(
              Stream.tap((item) =>
                item.kind === "snapshot" ? Deferred.succeed(snapshotSent, undefined) : Effect.void,
              ),
              // The snapshot carried the ledger, so the first item is the next change to it.
              Stream.filter((item) => item.kind === "run-ledger"),
              Stream.runHead,
            ),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(snapshotSent);
        const now = yield* DateTime.now;
        const providerTurnId = ProviderTurnId.make("turn:late-capped-seat-accounting");
        yield* sink.write({
          events: [
            events.providerTurnUpdated({
              id: "event:late-capped-seat-accounting",
              threadId: child,
              runId: source.id,
              occurredAt: now,
              payload: {
                id: providerTurnId,
                nodeId: source.rootNodeId!,
                providerThreadId: source.providerThreadId!,
                runAttemptId: source.activeAttemptId,
                ordinal: 1,
                nativeTurnRef: null,
                status: "failed",
                startedAt: now,
                completedAt: now,
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "partial",
                  hasSubagents: false,
                  outputTokens: 42,
                },
              },
            }),
          ],
        });
        const update = Option.getOrThrow(yield* Fiber.join(lateLedger));
        assert.deepInclude(update.waveRunLedgers[waveId], { outputTokens: 42, pausedCount: 0 });
      }),
  );

  it.effect.each(["runtime", "interaction"] as const)(
    "rechecks %s authority for auto and manual continuation, then stops on repeated output after recovery",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed(`turn-cap-${mode}`);
        const waveCommand = request(parent, "auto", "all_settled", 1);
        const { wave } = yield* orchestrator.dispatch({
          ...waveCommand,
          manifest: {
            ...waveCommand.manifest,
            seats: waveCommand.manifest.seats.map((seat) => ({ ...seat, maxAutoContinuations: 2 })),
          },
        });
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const narrowed =
          mode === "runtime"
            ? ({ type: "thread.runtime-mode.set", runtimeMode: "approval-required" } as const)
            : ({ type: "thread.interaction-mode.set", interactionMode: "plan" } as const);
        const elevated =
          mode === "runtime"
            ? ({ type: "thread.runtime-mode.set", runtimeMode: "full-access" } as const)
            : ({ type: "thread.interaction-mode.set", interactionMode: "default" } as const);
        yield* orchestrator.dispatch({
          ...narrowed,
          commandId: CommandId.make(`command:turn-cap-${mode}:parent-mode`),
          threadId: parent.threadId,
        });
        const first = yield* capRun(child, "Same partial report");
        const getTask = orchestrator
          .getThreadRecords(parent.threadId, ["subagents"])
          .pipe(Effect.map(({ subagents }) => subagents[0]!));
        const getPauses = orchestrator
          .getThreadRecords(parent.threadId, ["messages"])
          .pipe(
            Effect.map(({ messages }) =>
              messages.filter((message) => message.id.startsWith("message:delegated-task-pause:")),
            ),
          );
        const getRuns = orchestrator
          .getThreadRecords(child, ["runs"])
          .pipe(Effect.map(({ runs }) => runs));
        const task = yield* getTask;
        const resume = (key: string) =>
          orchestrator.dispatch({
            type: "thread.delegatedTask.resume",
            commandId: CommandId.make(`command:turn-cap-${mode}:${key}`),
            threadId: parent.threadId,
            taskId: task.id,
            expectedSourceRunId: first.id,
          });
        assert.equal(task.workState, "paused");
        assert.equal(task.remainingAutoContinuations, 2);
        // The narrowed parent refused the automatic attempt, and that one refusal is recorded.
        assert.equal(task.autoResumePending, false);
        assert.equal(task.pause?.sourceRunId, first.id);
        assert.equal(task.pause?.turnLimit, 9);
        assert.equal(task.pause?.turnCount, 9);
        assert.lengthOf(yield* getRuns, 1);
        assert.lengthOf(yield* getPauses, 1);
        yield* orchestrator.recoverDelegatedTask(child);
        assert.isFalse((yield* getTask).autoResumePending);
        assert.lengthOf(yield* getPauses, 1);
        // Restoring the modes does not revive the recorded refusal.
        yield* orchestrator.dispatch({
          ...elevated,
          commandId: CommandId.make(`command:turn-cap-${mode}:parent-restored`),
          threadId: parent.threadId,
        });
        yield* orchestrator.recoverDelegatedTasks;
        assert.lengthOf(yield* getRuns, 1);
        assert.isFalse((yield* getTask).autoResumePending);
        assert.lengthOf(yield* getPauses, 1);
        // A manual resume still rechecks the parent's limit.
        yield* orchestrator.dispatch({
          ...narrowed,
          commandId: CommandId.make(`command:turn-cap-${mode}:parent-narrowed-again`),
          threadId: parent.threadId,
        });
        yield* orchestrator.dispatch({
          ...narrowed,
          threadId: child,
          commandId: CommandId.make(`command:turn-cap-${mode}:child-narrow-before-elevation`),
        });
        yield* orchestrator.dispatch({
          ...elevated,
          threadId: child,
          commandId: CommandId.make(`command:turn-cap-${mode}:child-elevated-while-paused`),
        });
        const rejected = yield* resume("manual").pipe(Effect.flip);
        assert.equal(rejected._tag, "OrchestratorThreadAboveModeLimitError");
        assert.lengthOf(yield* getRuns, 1);
        yield* orchestrator.dispatch({
          ...narrowed,
          commandId: CommandId.make(`command:turn-cap-${mode}:child-mode`),
          threadId: child,
        });
        yield* resume("manual-allowed");
        const resumed = yield* getRuns;
        assert.lengthOf(resumed, 2);
        // A manual resume without a prompt keeps the earlier text.
        const { messages } = yield* orchestrator.getThreadRecords(child, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: [resumed[1]!.id],
        });
        assert.equal(messages[0]?.text, "Continue the delegated task from where you stopped.");
        const second = yield* capRun(child, "Same partial report", {
          toolStatus: mode === "runtime" ? "failed" : "cancelled",
          evidence: { turnLimit: 9 },
        });
        yield* orchestrator.recoverDelegatedTasks;
        const stopped = yield* getTask;
        assert.equal(stopped.workState, "paused");
        // Repeated output with an unfinished tool made no progress, so the budget left stays.
        assert.equal(stopped.remainingAutoContinuations, 2);
        assert.equal(stopped.pause?.sourceRunId, second.id);
        assert.equal(stopped.pause?.turnLimit, 9);
        assert.isUndefined(stopped.pause?.turnCount);
        assert.isFalse(stopped.autoResumePending);
        assert.lengthOf(yield* getRuns, 2);
        assert.lengthOf(yield* getPauses, 2);
        yield* orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make(`command:turn-cap-${mode}:cancel`),
          threadId: parent.threadId,
          runId: parent.runId,
          subagentId: task.id,
        });
        assert.equal((yield* getTask).status, "cancelled");
        assert.equal(
          (yield* orchestrator.getThreadSnapshot(parent.threadId)).projection.waveRunLedgers?.[
            wave!.waveId
          ]?.pausedCount,
          0,
        );
        const sink = yield* EventSink.EventSinkV2;
        assert.equal(
          (yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId }))?.status,
          "settled",
        );
      }),
  );

  it.effect(
    "continues a capped seat once with the built-in prompt and leaves every other pause to the parent",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const settings = yield* ServerSettings.ServerSettingsService;
        const parent = yield* seed("auto-continuation");
        const waveCommand = request(parent, "auto", "all_settled", 4);
        const budgets = [1, 1, 0, 1];
        const { wave } = yield* orchestrator.dispatch({
          ...waveCommand,
          manifest: {
            ...waveCommand.manifest,
            seats: waveCommand.manifest.seats.map((seat, index) => ({
              ...seat,
              maxAutoContinuations: budgets[index]!,
            })),
          },
        });
        const waveId = wave!.waveId;
        const seat = (index: number) =>
          launch(parent.threadId, waveId, index).pipe(Effect.map(childId));
        const resumable = yield* seat(0);
        const unresumable = yield* seat(1);
        const noBudget = yield* seat(2);
        const disabled = yield* seat(3);
        const taskOf = (childThreadId: ThreadId) =>
          orchestrator
            .getThreadRecords(parent.threadId, ["subagents"])
            .pipe(
              Effect.map(({ subagents }) =>
                subagents.find((task) => task.childThreadId === childThreadId)!,
              ),
            );
        const runsOf = (childThreadId: ThreadId) =>
          orchestrator
            .getThreadRecords(childThreadId, ["runs"])
            .pipe(Effect.map(({ runs }) => runs));
        const pauseMessages = (taskId: NodeId) =>
          orchestrator
            .getThreadRecords(parent.threadId, ["messages"])
            .pipe(
              Effect.map(({ messages }) =>
                messages.filter((message) =>
                  message.id.startsWith(
                    `message:delegated-task-pause:${encodeURIComponent(taskId)}:`,
                  ),
                ),
              ),
            );

        // A resumable first cap continues once, with the built-in prompt and no pause wake.
        const source = yield* capRun(resumable, "Partial report");
        const continued = yield* taskOf(resumable);
        assert.equal(continued.status, "running");
        assert.isFalse(continued.autoResumePending);
        assert.equal(continued.remainingAutoContinuations, 0);
        assert.equal(continued.pause?.remainingContinuations, 2);
        const runs = yield* runsOf(resumable);
        assert.lengthOf(runs, 2);
        const continuation = runs.find((run) => run.id !== source.id)!;
        const { messages } = yield* orchestrator.getThreadRecords(resumable, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: [continuation.id],
        });
        assert.lengthOf(messages, 1);
        assert.equal(messages[0]!.text, AUTO_CONTINUATION_PROMPT);
        assert.isEmpty(yield* pauseMessages(continued.id));

        // A cap the session cannot resume from is the parent's to handle.
        yield* capRun(unresumable, "Partial report", {
          failure: GLM_PRODUCTION_FAILURES.turnLimit,
        });
        const stuck = yield* taskOf(unresumable);
        assert.equal(stuck.workState, "paused");
        assert.isFalse(stuck.autoResumePending);
        assert.equal(stuck.remainingAutoContinuations, 1);
        assert.lengthOf(yield* runsOf(unresumable), 1);
        assert.lengthOf(yield* pauseMessages(stuck.id), 1);

        // So is a cap on a seat without an automatic budget.
        yield* capRun(noBudget, "Partial report");
        const manual = yield* taskOf(noBudget);
        assert.equal(manual.workState, "paused");
        assert.isFalse(manual.autoResumePending);
        assert.isUndefined(manual.remainingAutoContinuations);
        assert.lengthOf(yield* runsOf(noBudget), 1);
        assert.lengthOf(yield* pauseMessages(manual.id), 1);

        // An attempt refused for a disabled provider is recorded, and is not retried later.
        const capped = yield* capRun(disabled, "Partial report", { deferPause: true });
        const { thread: parentThread } = yield* orchestrator.getThreadRecords(parent.threadId, []);
        const projectProvider = (enabled: boolean) =>
          settings.updateSettings({
            projectSettingsOverrides: {
              [parentThread.projectId]: { providerInstances: { [instanceId]: { enabled } } },
            },
          });
        yield* projectProvider(false);
        yield* orchestrator.recoverDelegatedTask(disabled, { completedRunId: capped.id });
        const refused = yield* taskOf(disabled);
        assert.equal(refused.workState, "paused");
        assert.isFalse(refused.autoResumePending);
        assert.equal(refused.remainingAutoContinuations, 1);
        assert.equal(refused.pause?.remainingContinuations, 3);
        assert.lengthOf(yield* runsOf(disabled), 1);
        assert.lengthOf(yield* pauseMessages(refused.id), 1);
        yield* projectProvider(true);
        yield* orchestrator.recoverDelegatedTasks;
        assert.lengthOf(yield* runsOf(disabled), 1);
        assert.isFalse((yield* taskOf(disabled)).autoResumePending);
        assert.lengthOf(yield* pauseMessages(refused.id), 1);

        // The continued run's own cap is final: one wake, and nothing more runs.
        yield* capRun(resumable, "More of the report");
        const final = yield* taskOf(resumable);
        assert.equal(final.workState, "paused");
        assert.isFalse(final.autoResumePending);
        assert.equal(final.pause?.sourceRunId, continuation.id);
        assert.equal(final.pause?.remainingContinuations, 2);
        assert.equal(final.remainingAutoContinuations, 0);
        assert.lengthOf(yield* runsOf(resumable), 2);
        assert.lengthOf(yield* pauseMessages(final.id), 1);
      }),
  );

  it.effect.each(["nothing", "a verdict"] as const)(
    "continues a capped MCP review seat once with its verdict instructions and reports %s",
    (submitted) => {
      const prompts: Array<{ readonly runId: RunId; readonly text: string }> = [];
      // A provider that accepts each turn, records its prompt and then stays quiet.
      const promptAdapter = {
        ...adapter,
        openSession: (session: ProviderAdapter.ProviderAdapterV2OpenSessionInput) =>
          Effect.gen(function* () {
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            const now = yield* DateTime.now;
            return {
              instanceId,
              driver: adapter.driver,
              providerSessionId: session.providerSessionId,
              providerSession: {
                id: session.providerSessionId,
                driver: adapter.driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: session.runtimePolicy.cwd ?? ".",
                model: session.modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: () => Effect.die("unused"),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.sync(() => prompts.push({ runId: turn.runId, text: turn.message.text })),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
          }),
      } as ProviderAdapter.ProviderAdapterV2["Service"];
      const key = `review-cap-${submitted.replaceAll(" ", "-")}`;
      // Provided fresh below: a nested provide would reuse this suite's memoized worker, which
      // opens no provider session.
      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: key },
        ProviderAdapterRegistryTestkit.layerFromAdapters([promptAdapter]),
        {
          databaseLayer: database,
          runEffectWorker: false,
          serverSettingsLayer: settingsLayer,
          wrapProjectionStore: lifecycleOracle.wrapProjectionStore,
        },
      );
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(makeMcpLayer(orchestrator, promptAdapter)),
        );
        const parent = yield* seed(key);
        const scope = mcpScope(parent.threadId);
        // No maxAutoContinuations, outputSchema or wakePolicy: the MCP defaults carry the seat.
        const { waveId } = yield* mcp.delegateWave(scope, {
          clientRequestId: "review-cap",
          tasks: [{ task: "Review the change", title: "Reviewer", role: "review" }],
        });
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        const verdict = {
          verdict: "changes",
          summary: "Two majors",
          blockersCount: 0,
          majorsCount: 2,
          minorsCount: 0,
          findings: [
            { priority: "major", issue: "First gap" },
            { priority: "major", issue: "Second gap" },
          ],
        };
        const source = (yield* runsOf(child))[0]!;
        if (submitted === "a verdict") {
          yield* orchestrator.dispatch({
            type: "run.output.submit",
            commandId: CommandId.make(`command:${parent.threadId}:verdict`),
            threadId: child,
            runId: source.id,
            value: verdict,
          });
        }
        yield* capRun(child, "Partial review");

        // The first resumable cap continues by itself, and the review default reaches both runs.
        const task = yield* taskOfChild(parent.threadId, child);
        assert.equal(task.status, "running");
        assert.isFalse(task.autoResumePending);
        assert.equal(task.remainingAutoContinuations, 0);
        assert.isEmpty(yield* pauseNotices(parent.threadId, task.id));
        const runs = yield* runsOf(child);
        assert.lengthOf(runs, 2);
        const continuation = runs[1]!;
        assert.deepEqual(source.outputSchema, REVIEW_OUTPUT_SCHEMA);
        assert.deepEqual(continuation.outputSchema, REVIEW_OUTPUT_SCHEMA);

        // Only the continuation's start is left to run, so it is the turn the provider receives.
        yield* sql`
          UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'
          WHERE NOT (
            effect_type = 'provider-turn.start'
            AND json_extract(payload_json, '$.runId') = ${continuation.id}
          )
        `;
        assert.isTrue(yield* worker.runOnce());
        assert.lengthOf(prompts, 1);
        assert.equal(prompts[0]!.runId, continuation.id);
        assert.isTrue(
          prompts[0]!.text.endsWith(
            `${AUTO_CONTINUATION_PROMPT}\n\n${outputInstructions(REVIEW_OUTPUT_SCHEMA)}`,
          ),
        );

        // The continued child ends without submitting, so the seat settles and wakes the parent once.
        yield* finishWithOutput(child, "The report in prose.");
        const readParent = orchestrator.getThreadRecords(parent.threadId, ["subagents", "runs"]);
        const getParentRun = readParent.pipe(
          Effect.map(({ runs: parentRuns }) => parentRuns.find((run) => run.id === parent.runId)!),
        );
        // A verdict accepted before the cap outlives the capped run; without one it is missing.
        const structuredResult: DelegatedStructuredResult =
          submitted === "a verdict"
            ? { status: "accepted", sourceRunId: source.id, value: verdict }
            : { status: "missing", sourceRunId: null };
        const settled = yield* readParent;
        assert.equal(settled.subagents[0]?.status, "completed");
        assert.deepEqual(settled.subagents[0]?.structuredResult, structuredResult);
        const status = yield* mcp.taskStatus(scope, { taskId: task.id });
        assert.equal(status.status, "completed");
        assert.deepEqual(status.structuredResult, structuredResult);
        const cohort = (yield* getParentRun).delegatedCompletion;
        assert.equal(cohort?.delivery?.waveNotice?.id, `${waveId}:final`);
        yield* orchestrator.recoverDelegatedTask(child);
        assert.deepEqual((yield* getParentRun).delegatedCompletion, cohort);
        yield* deliver(yield* getParentRun);
        const { messages } = yield* orchestrator.getThreadRecords(parent.threadId, ["messages"]);
        assert.lengthOf(
          messages.filter((message) => message.delegatedCompletion?.waveNoticeId !== undefined),
          1,
        );
        assert.isEmpty(yield* pauseNotices(parent.threadId, task.id));
      }).pipe(Effect.provide(Layer.fresh(layerOver(runtime))));
    },
  );

  it.effect("refuses a paused supervised child's elevation even under a full-access parent", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("supervised-cap");
      const waveCommand = request(parent, "supervised", "all_settled", 1);
      const { wave } = yield* orchestrator.dispatch({
        ...waveCommand,
        manifest: {
          ...waveCommand.manifest,
          seats: waveCommand.manifest.seats.map((seat) => ({
            ...seat,
            runtimeMode: "approval-required",
          })),
        },
      });
      const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
      const first = yield* capRun(child, "Partial supervised report");
      const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
      const task = subagents[0]!;
      assert.equal(task.pause?.startedModes?.runtimeMode, "approval-required");
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        threadId: child,
        commandId: CommandId.make("command:supervised-cap:elevate"),
        runtimeMode: "full-access",
      });
      const command = {
        taskId: task.id,
        expectedSourceRunId: first.id,
      };
      const rejected = yield* orchestrator
        .dispatch({
          ...command,
          type: "thread.delegatedTask.resume",
          threadId: parent.threadId,
          commandId: CommandId.make("command:supervised-cap:resume"),
        })
        .pipe(Effect.flip);
      assert.equal(rejected._tag, "OrchestratorThreadAboveModeLimitError");
      const mcpError = yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
        mcp.resumeTask(mcpScope(parent.threadId), { ...command, clientRequestId: "elevated" }),
      ).pipe(Effect.provide(makeMcpLayer(orchestrator)), Effect.flip);
      assert.isDefined(mcpError);
      assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);
    }),
  );

  it.effect("keeps wave pauses and continuation allowance off a new follow-up task", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("followup-cap");
      const waveCommand = request(parent, "followup", "all_settled", 1);
      const { wave } = yield* orchestrator.dispatch({
        ...waveCommand,
        manifest: {
          ...waveCommand.manifest,
          seats: waveCommand.manifest.seats.map((seat) => ({ ...seat, maxAutoContinuations: 2 })),
        },
      });
      const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
      yield* capRun(child, "Partial report");
      yield* finish(child);
      const task = (yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]))
        .subagents[0]!;
      assert.equal(task.remainingAutoContinuations, 1);
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:followup-cap:child-followup"),
          threadId: child,
          messageId: MessageId.make("message:followup-cap:child-followup"),
          text: "Review the next section.",
        }),
      );
      const followup = (yield* orchestrator.getThreadRecords(parent.threadId, [
        "subagents",
      ])).subagents.find((candidate) => candidate.id !== task.id);
      assert.isDefined(followup);
      assert.isUndefined(followup?.remainingAutoContinuations);
      assert.isUndefined(followup?.pause);
      assert.isUndefined(followup?.cappedOutputDigest);
      assert.isUndefined(followup?.autoResumePending);
    }),
  );

  it.effect(
    "expands local roster briefs and names an unavailable seat before admitting anything",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed("roster-admission");
        const scope = {
          environmentId: EnvironmentId.make("environment:wave"),
          requestNamespace: "provider-session:wave",
          thread: {
            threadId: parent.threadId,
            providerSessionId: "session:wave",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        } satisfies McpInvocationScope;
        const provider: ServerProvider = {
          instanceId,
          driver: adapter.driver,
          enabled: true,
          installed: true,
          version: "test",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: [
            {
              slug: modelSelection.model,
              name: modelSelection.model,
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    type: "select",
                    role: "reasoning",
                    options: [
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "Extra High" },
                    ],
                  },
                  {
                    id: "serviceTier",
                    label: "Service Tier",
                    type: "select",
                    options: [
                      { id: "default", label: "Default" },
                      { id: "priority", label: "Priority" },
                    ],
                  },
                ],
              },
            },
            {
              slug: "pinned-model",
              name: "pinned-model",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    type: "select",
                    role: "reasoning",
                    options: [
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "Extra High" },
                    ],
                  },
                  {
                    id: "serviceTier",
                    label: "Service Tier",
                    type: "select",
                    options: [
                      { id: "default", label: "Default" },
                      { id: "priority", label: "Priority" },
                    ],
                  },
                ],
              },
            },
          ],
          slashCommands: [],
          skills: [],
        };
        const altProvider: ServerProvider = {
          ...provider,
          instanceId: altInstanceId,
          driver: altAdapter.driver,
          models: [
            {
              ...provider.models[0]!,
              slug: "alt-model",
              name: "alt-model",
            },
          ],
        };
        // GLM does not enforce read-only access; the pool does.
        const glmProvider: ServerProvider = {
          ...provider,
          instanceId: glmInstanceId,
          driver: glmAdapter.driver,
          models: [{ ...provider.models[0]!, slug: "glm-5.4", name: "GLM-5.4" }],
        };
        const readOnlyProvider: ServerProvider = {
          ...provider,
          instanceId: readOnlyInstanceId,
          models: [{ ...provider.models[0]!, slug: "pool-model", name: "pool-model" }],
        };
        const providers = Effect.succeed([provider, altProvider, glmProvider, readOnlyProvider]);
        const now = yield* DateTime.now;
        const admittedCommit = "a".repeat(40);
        let head = admittedCommit;
        const { thread: parentThread } = yield* orchestrator.getThreadRecords(parent.threadId, []);
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:wave-roster:branch"),
              type: "thread.metadata-updated",
              threadId: parent.threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...parentThread,
                branch: "main",
                modelSelection: {
                  ...parentThread.modelSelection,
                  options: [{ id: "serviceTier", value: "priority" }],
                },
              },
            },
          ],
        });
        const workspaceProject = {
          id: parentThread.projectId,
          title: "Wave repository",
          workspaceRoot: "/wave-repository",
          defaultModelSelection: null,
          scripts: [],
          createdAt: DateTime.formatIso(now),
          updatedAt: DateTime.formatIso(now),
          deletedAt: null,
        };
        const parentShell = (yield* orchestrator.getThreadShell(parent.threadId))!;
        let archivedBusy = false;
        const usageLimitObservations: Array<ProjectionStore.ProjectionUsageLimitObservation> = [];
        const rosters = [
          {
            id: "review",
            name: "Review Council",
            keywords: ["review"],
            seats: [
              {
                id: "seat",
                label: "Reviewer",
                count: 2,
                briefTemplate: "{{seatLabel}}: {{brief}}",
                outputSchema: { type: "object" },
              },
            ],
          },
          {
            id: "council",
            name: "Model Council",
            keywords: ["model council"],
            seats: [
              {
                id: "seat-1",
                count: 2,
                target: {
                  providerInstanceId: altInstanceId,
                  model: "alt-model",
                  options: [
                    { id: "reasoningEffort", value: "high" },
                    { id: "serviceTier", value: "priority" },
                  ],
                },
              },
            ],
          },
          {
            id: "legacy-literal",
            name: "Legacy Literal",
            keywords: ["legacy literal"],
            seats: [
              {
                id: "seat-1",
                label: "Reviewer",
                briefTemplate: "Review dependencies",
              },
              {
                id: "seat-2",
                label: "Cleared",
                target: {
                  providerInstanceId: instanceId,
                  model: modelSelection.model,
                  options: [],
                },
              },
            ],
          },
          {
            id: "inherited-provider",
            name: "Inherited Provider",
            keywords: ["inherited provider"],
            seats: [
              {
                id: "seat-1",
                target: {
                  model: "pinned-model",
                  options: [{ id: "reasoningEffort", value: "high" }],
                },
              },
              {
                id: "seat-2",
                target: {
                  providerInstanceId: instanceId,
                  model: modelSelection.model,
                  options: [],
                },
              },
            ],
          },
        ];
        const live = OrchestratorMcpService.layer.pipe(
          Layer.provide(layerTestSubagentActivity),
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: orchestrator.getThreadRecords,
                dispatch: orchestrator.dispatch,
                hasReceipt: () => Effect.succeed(false),
                assertProviderInstanceEnabled: () => Effect.void,
                getWave: orchestrator.getWave,
                getUsageLimitObservations: () => Effect.succeed(usageLimitObservations),
                getShellSnapshot: () =>
                  Effect.sync(() => ({
                    schemaVersion: 2,
                    snapshotSequence: 0,
                    threads: [
                      {
                        ...parentShell,
                        title: "Delegating parent",
                        activityRunStatus: "running" as const,
                      },
                    ],
                    archivedThreads: archivedBusy
                      ? [
                          {
                            ...parentShell,
                            id: ThreadId.make("thread:archived-shared"),
                            title: "Archived active sibling",
                            activityRunStatus: "running" as const,
                            archivedAt: now,
                          },
                        ]
                      : [],
                  })),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: providers,
                refreshInstance: () => providers,
                refreshWorkspaceSnapshot: () => providers,
              }),
              ProviderAdapterRegistryTestkit.layerFromAdapters([
                adapter,
                altAdapter,
                glmAdapter,
                readOnlyAdapter,
              ]),
              Layer.mock(ProjectService.ProjectService)({
                workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
                getById: () => Effect.succeedSome(workspaceProject),
                snapshot: Effect.succeed({
                  projects: [workspaceProject],
                  updatedAt: workspaceProject.updatedAt,
                }),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                isNonGitProject: () => Effect.succeed(false),
                worktreesDirectory: Effect.succeed("/worktrees"),
              }),
              Layer.mock(GitVcsDriver.GitVcsDriver)({
                resolveCommit: () => Effect.sync(() => ({ commitSha: head })),
                execute: () =>
                  Effect.succeed({
                    exitCode: 0 as never,
                    stdout: "/wave-repository\n",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  }),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              ServerSettings.layerTest({ teamRosters: rosters }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const wrongLength = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "wrong-length",
              roster: "review",
              seatBriefs: ["one"],
            })
            .pipe(Effect.flip);
          assert.include(wrongLength.message, "requires 2 seatBriefs");
          const wrongTaskLength = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "wrong-task-length",
              roster: "council",
              tasks: [{ task: "only one" }],
            })
            .pipe(Effect.flip);
          assert.include(wrongTaskLength.message, "requires 2 tasks");
          const unavailable = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "unavailable",
              tasks: [
                { task: "Review" },
                { task: "Review", title: "Unavailable", target: { model: "absent-model" } },
              ],
            })
            .pipe(Effect.flip);
          assert.equal(unavailable.code, "model_unavailable");
          assert.include(unavailable.message, 'seatIndex 1 "Unavailable"');
          assert.notInclude(unavailable.message, "Seat 2");
          assert.isUndefined(
            yield* sink.waves!.find(parent.threadId, { clientRequestId: "unavailable" }),
          );

          const shared = yield* mcp.delegateWave(scope, {
            clientRequestId: "shared",
            roster: "review",
            brief: "read the diff",
          });
          assert.lengthOf(shared.warnings ?? [], 1);
          assert.include(shared.warnings?.[0], 'Use isolation: "worktree"');
          assert.notInclude(shared.warnings?.[0], "Delegating parent");
          for (const role of ["research", "review"] as const) {
            const result = yield* mcp.delegateWave(scope, {
              clientRequestId: `read-only-${role}`,
              tasks: [
                { task: "Inspect", role },
                { task: "Review", role },
              ],
            });
            // The default driver does not enforce read-only access, so its seats can still write.
            assert.include(result.warnings?.[0], 'Use isolation: "worktree"');
            const targets = yield* Effect.forEach(
              yield* sink.waves!.memberDetails(result.waveId),
              ({ resolved_target_json }) => decodeSeatTarget(resolved_target_json),
            );
            // Requested only; the orchestrator applies it where the target driver opts in.
            assert.deepEqual(
              targets.map(({ workspaceAccess }) => workspaceAccess),
              ["read_only", "read_only"],
            );
          }
          // A multi-seat GLM review sharing the checkout warns; an enforcing driver's does not.
          const glmReview = yield* mcp.delegateWave(scope, {
            clientRequestId: "glm-review",
            tasks: [
              { task: "Review A", role: "review", target: { providerInstanceId: glmInstanceId } },
              { task: "Review B", role: "review", target: { providerInstanceId: glmInstanceId } },
            ],
          });
          assert.lengthOf(glmReview.warnings ?? [], 1);
          assert.include(
            glmReview.warnings?.[0],
            "2 wave seats can share this checkout concurrently (seatIndex 0, seatIndex 1).",
          );
          const enforcedReview = yield* mcp.delegateWave(scope, {
            clientRequestId: "enforced-review",
            tasks: [
              {
                task: "Review A",
                role: "review",
                target: { providerInstanceId: readOnlyInstanceId },
              },
              {
                task: "Review B",
                role: "review",
                target: { providerInstanceId: readOnlyInstanceId },
              },
            ],
          });
          assert.isUndefined(enforcedReview.warnings);
          // Only the seat that can write counts toward concurrent sharing.
          const mixedEnforced = yield* mcp.delegateWave(scope, {
            clientRequestId: "mixed-enforced-review",
            tasks: [
              {
                task: "Review A",
                role: "review",
                target: { providerInstanceId: readOnlyInstanceId },
              },
              { task: "Review B", role: "review", target: { providerInstanceId: glmInstanceId } },
            ],
          });
          assert.isUndefined(mixedEnforced.warnings);
          const mixedThree = yield* mcp.delegateWave(scope, {
            clientRequestId: "mixed-three-review",
            tasks: [
              {
                task: "Review A",
                role: "review",
                target: { providerInstanceId: readOnlyInstanceId },
              },
              { task: "Review B", role: "review", target: { providerInstanceId: glmInstanceId } },
              { task: "Review C", role: "review", target: { providerInstanceId: glmInstanceId } },
            ],
          });
          assert.lengthOf(mixedThree.warnings ?? [], 1);
          assert.include(
            mixedThree.warnings?.[0],
            "2 wave seats can share this checkout concurrently (seatIndex 1, seatIndex 2).",
          );
          assert.notInclude(mixedThree.warnings?.[0], "seatIndex 0");
          const wide = yield* mcp.delegateWave(scope, {
            clientRequestId: "wide-research",
            tasks: Array.from({ length: 60 }, (_, index) => ({
              task: `Inspect area ${index + 1}`,
              role: "research" as const,
            })),
          });
          assert.equal(wide.memberCount, 60);
          assert.lengthOf(wide.warnings ?? [], 1);
          assert.include(
            wide.warnings?.[0],
            "60 wave seats can share this checkout concurrently (seatIndex 0, seatIndex 1, seatIndex 2 and 57 more).",
          );
          assert.notInclude(wide.warnings?.[0], "seatIndex 3");

          // An observed usage-limit reset warns once per instance and model, listing its seats.
          const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
          usageLimitObservations.push({
            providerInstanceId: instanceId,
            model: modelSelection.model,
            limitedUntil: resetAt,
          });
          const limitWarning = `${instanceId}/${modelSelection.model} hit its usage limit and resets at ${resetAt}. Delegations to it will likely fail before then; pick another target.`;
          // One seat at a time shares no checkout, so the limit warning stands alone.
          const fiveLimited = yield* mcp.delegateWave(scope, {
            clientRequestId: "limited-five",
            maxParallel: 1,
            tasks: Array.from({ length: 5 }, (_, index) => ({ task: `Inspect area ${index + 1}` })),
          });
          assert.deepEqual(fiveLimited.warnings, [
            `seatIndex 0, seatIndex 1, seatIndex 2 and 2 more: ${limitWarning}`,
          ]);
          const labelled = yield* mcp.delegateWave(scope, {
            clientRequestId: "limited-labelled",
            maxParallel: 1,
            tasks: [{ task: "Review auth", title: "Review auth" }, { task: "Review B" }],
          });
          assert.deepEqual(labelled.warnings, [
            `seatIndex 0 "Review auth", seatIndex 1: ${limitWarning}`,
          ]);
          // Only the seats on the limited model are listed.
          const mixedLimited = yield* mcp.delegateWave(scope, {
            clientRequestId: "limited-mixed",
            maxParallel: 1,
            tasks: [
              { task: "Review A" },
              {
                task: "Review B",
                target: { providerInstanceId: altInstanceId, model: "alt-model" },
              },
              { task: "Review C" },
            ],
          });
          assert.deepEqual(mixedLimited.warnings, [`seatIndex 0, seatIndex 2: ${limitWarning}`]);
          // A replay returns the admitted wave without computing a warning again.
          const replayed = yield* mcp.delegateWave(scope, {
            clientRequestId: "limited-five",
            maxParallel: 1,
            tasks: Array.from({ length: 5 }, (_, index) => ({ task: `Inspect area ${index + 1}` })),
          });
          assert.isUndefined(replayed.warnings);
          assert.equal(replayed.waveId, fiveLimited.waveId);
          usageLimitObservations.length = 0;
          const tooWide = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "too-wide",
              tasks: Array.from({ length: 101 }, () => ({ task: "Inspect" })),
            })
            .pipe(Effect.flip);
          assert.equal(tooWide.code, "invalid_request");
          assert.include(tooWide.message, "1 to 100 expanded seats");
          const eachTooWide = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "each-too-wide",
              wakePolicy: "each",
              tasks: Array.from({ length: 21 }, () => ({ task: "Inspect", role: "research" })),
            })
            .pipe(Effect.flip);
          assert.equal(eachTooWide.code, "invalid_request");
          assert.include(eachTooWide.message, 'wakePolicy "each" allows at most 20 seats');
          assert.isUndefined(
            yield* sink.waves!.find(parent.threadId, { clientRequestId: "each-too-wide" }),
          );
          const eachTwenty = yield* mcp.delegateWave(scope, {
            clientRequestId: "each-twenty",
            wakePolicy: "each",
            tasks: Array.from({ length: 20 }, () => ({ task: "Inspect", role: "research" })),
          });
          assert.equal(eachTwenty.memberCount, 20);
          const heavy = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "heavy-briefs",
              tasks: Array.from({ length: 100 }, (_, index) => ({
                task: `${index} ${"x".repeat(25_000)}`,
              })),
            })
            .pipe(Effect.flip);
          assert.equal(heavy.code, "invalid_request");
          assert.include(heavy.message, "2000000 UTF-8 bytes");
          assert.isUndefined(
            yield* sink.waves!.find(parent.threadId, { clientRequestId: "heavy-briefs" }),
          );
          const sharedContext = "s".repeat(20_000);
          const sharedContextWave = yield* mcp.delegateWave(scope, {
            clientRequestId: "shared-context",
            tasks: [{ task: "Inspect" }],
            sharedContext,
          });
          const sharedContextMembers = yield* sink.waves!.memberDetails(sharedContextWave.waveId);
          assert.include(
            sharedContextMembers[0]?.resolved_brief,
            `Shared wave context:\n${sharedContext}`,
          );
          const sharedContextTooHeavy = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "shared-context-too-heavy",
              tasks: Array.from({ length: 100 }, () => ({ task: "Inspect" })),
              sharedContext: "x".repeat(32_000),
            })
            .pipe(Effect.flip);
          assert.equal(sharedContextTooHeavy.code, "invalid_request");
          assert.include(sharedContextTooHeavy.message, "2000000 UTF-8 bytes");
          const mixed = yield* mcp.delegateWave(scope, {
            clientRequestId: "mixed-roles",
            tasks: [
              { task: "Inspect", role: "research" },
              { task: "Edit", role: "implementation" },
            ],
          });
          assert.include(mixed.warnings?.[0], 'Use isolation: "worktree"');
          archivedBusy = true;
          const checkout = yield* mcp.delegateWave(scope, {
            clientRequestId: "one-shared-seat",
            tasks: [{ task: "Review the repository" }],
          });
          assert.lengthOf(checkout.warnings ?? [], 1);
          assert.include(checkout.warnings?.[0], "Archived active sibling");
          assert.notInclude(checkout.warnings?.[0], "Delegating parent");
          const sharedTask = yield* mcp.delegateTask(scope, {
            task: "Review in the current checkout",
            clientRequestId: "shared-single-task",
          });
          assert.deepEqual(sharedTask.warnings, checkout.warnings);
          // A GLM review seat beside an enforcing one still hears about the busy checkout.
          const busyMixed = yield* mcp.delegateWave(scope, {
            clientRequestId: "busy-mixed-review",
            tasks: [
              {
                task: "Review A",
                role: "review",
                target: { providerInstanceId: readOnlyInstanceId },
              },
              { task: "Review B", role: "review", target: { providerInstanceId: glmInstanceId } },
            ],
          });
          assert.deepEqual(busyMixed.warnings, checkout.warnings);
          const sharedContextV2 = "Base changed to v2. Verify stale v1 assumptions.";
          const seatBriefs = ["Check ledger.test.ts", "Check usage.md"];
          const individual = yield* mcp.delegateWave(scope, {
            clientRequestId: "individual",
            roster: "review",
            sharedContext: sharedContextV2,
            seatBriefs,
          });
          const sharedMembers = yield* sink.waves!.memberDetails(shared.waveId);
          assert.deepEqual(
            sharedMembers.map((row) => row.resolved_brief),
            ["Reviewer: read the diff", "Reviewer: read the diff"],
          );
          assert.deepEqual(
            sharedMembers.map((row) => row.label),
            ["read the diff", "read the diff"],
          );
          const sharedChild = childId(yield* launch(parent.threadId, shared.waveId, 0));
          const sharedChildRecord = yield* orchestrator.getThreadRecords(sharedChild, ["runs"]);
          assert.equal(sharedChildRecord.thread.title, "read the diff");
          assert.deepEqual(sharedChildRecord.runs[0]?.outputSchema, { type: "object" });
          const badSchema = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "bad-schema",
              roster: "review",
              tasks: [
                { task: "Inspect" },
                { task: "Inspect", outputSchema: { description: "a".repeat(32_000) } },
              ],
            })
            .pipe(Effect.flip);
          assert.equal(badSchema.code, "invalid_request");
          assert.include(
            badSchema.message,
            "seatIndex 1: The output schema is larger than 32000 characters.",
          );
          assert.include(badSchema.message, "32000");
          assert.isUndefined(
            yield* sink.waves!.find(parent.threadId, { clientRequestId: "bad-schema" }),
          );
          const unusableSchema = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "unusable-schema",
              roster: "review",
              tasks: [
                { task: "Inspect", target: { model: "absent-model" } },
                { task: "Inspect", outputSchema: { type: "invalid" } },
              ],
            })
            .pipe(Effect.flip);
          assert.equal(unusableSchema.code, "invalid_request");
          assert.include(
            unusableSchema.message,
            "seatIndex 1: The output schema is not a usable JSON Schema.",
          );
          assert.isUndefined(
            yield* sink.waves!.find(parent.threadId, { clientRequestId: "unusable-schema" }),
          );
          const overridden = yield* mcp.delegateWave(scope, {
            clientRequestId: "override-schema",
            roster: "review",
            tasks: [
              { task: "Inspect", outputSchema: { type: "null" }, executionTimeoutMs: 1_000 },
              { task: "Inspect" },
            ],
          });
          const overrideLaunch = yield* launch(parent.threadId, overridden.waveId, 0);
          const overrideChild = childId(overrideLaunch);
          const timedSeat = overrideLaunch.storedEvents.flatMap(({ event }) =>
            event.type === "subagent.updated" ? [event.payload] : [],
          )[0]!;
          assert.equal(timedSeat.executionTimeoutMs, 1_000);
          const {
            runs: [overrideRun],
            attempts: [overrideAttempt],
          } = yield* orchestrator.getThreadRecords(overrideChild, ["runs", "attempts"]);
          assert.deepEqual(overrideRun?.outputSchema, { type: "null" });
          // The review role implies the built-in verdict schema; an explicit schema or `false` wins.
          const seatSchema = (waveId: string, seatIndex: number) =>
            Effect.gen(function* () {
              const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
              const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
              yield* finish(child);
              return runs[0]?.outputSchema;
            });
          const reviewSchemas = yield* mcp.delegateWave(scope, {
            clientRequestId: "review-schema-defaults",
            tasks: [
              { task: "Review A", role: "review" },
              { task: "Review B", role: "review", outputSchema: { type: "null" } },
              { task: "Review C", role: "review", outputSchema: false },
              { task: "Research D", role: "research" },
            ],
          });
          assert.deepEqual(yield* seatSchema(reviewSchemas.waveId, 0), REVIEW_OUTPUT_SCHEMA);
          assert.deepEqual(yield* seatSchema(reviewSchemas.waveId, 1), { type: "null" });
          assert.isUndefined(yield* seatSchema(reviewSchemas.waveId, 2));
          assert.isUndefined(yield* seatSchema(reviewSchemas.waveId, 3));
          const rosterSchemas = yield* mcp.delegateWave(scope, {
            clientRequestId: "review-schema-roster",
            roster: "review",
            tasks: [
              { task: "Inspect", role: "review" },
              { task: "Inspect", role: "review", outputSchema: false },
            ],
          });
          // The roster seat's schema outlives the role; only `false` drops it.
          assert.deepEqual(yield* seatSchema(rosterSchemas.waveId, 0), { type: "object" });
          assert.isUndefined(yield* seatSchema(rosterSchemas.waveId, 1));

          const projection = yield* ProjectionStore.ProjectionStoreV2;
          const timeouts = yield* projection.taskTimeouts;
          const startedAt = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:roster-timeout:run:${overrideRun!.id}`),
                type: "run.updated",
                threadId: overrideChild,
                occurredAt: startedAt,
                payload: { ...overrideRun!, status: "running", startedAt },
              },
              {
                id: EventId.make(`event:roster-timeout:attempt:${overrideAttempt!.id}`),
                type: "run-attempt.updated",
                threadId: overrideChild,
                occurredAt: startedAt,
                payload: { ...overrideAttempt!, status: "running", startedAt },
              },
              rootTurnRunning(overrideChild, overrideAttempt!, 1, startedAt),
            ],
          });
          yield* orchestrator.startTaskTimeouts;
          yield* TestClock.adjust(999);
          assert.lengthOf(yield* timeouts.deadlines, 1);
          assert.deepEqual(yield* timeouts.claimed, []);
          yield* TestClock.adjust(1);
          const { subagents } = yield* orchestrator.getThreadRecords(
            parent.threadId,
            ["subagents"],
            {
              subagentIds: [timedSeat.id],
            },
          );
          assert.deepInclude(subagents[0], {
            status: "cancelled",
            cancellationReason: "execution_timeout",
          });

          yield* finish(sharedChild);
          const individualMembers = yield* sink.waves!.memberDetails(individual.waveId);
          assert.deepEqual(
            individualMembers.map((row) => row.resolved_brief),
            seatBriefs.map(
              (brief) => `Reviewer: ${brief}\n\nShared wave context:\n${sharedContextV2}`,
            ),
          );
          assert.deepEqual(
            individualMembers.map((row) => row.label),
            seatBriefs,
          );
          const legacyLiteralBrief = yield* mcp.delegateWave(scope, {
            clientRequestId: "legacy-literal-brief",
            roster: "legacy-literal",
            brief: "check workspace",
          });
          const legacyLiteralBriefMembers = yield* sink.waves!.memberDetails(
            legacyLiteralBrief.waveId,
          );
          assert.deepEqual(
            legacyLiteralBriefMembers.map((row) => row.label),
            ["check workspace", null],
          );
          const legacyNoTemplateChild = childId(
            yield* launch(parent.threadId, legacyLiteralBrief.waveId, 1),
          );
          const legacyNoTemplateRecord = yield* orchestrator.getThreadRecords(
            legacyNoTemplateChild,
            [],
          );
          assert.equal(legacyNoTemplateRecord.thread.title, "check workspace");
          yield* finish(legacyNoTemplateChild);
          const legacyLiteralExplicit = yield* mcp.delegateWave(scope, {
            clientRequestId: "legacy-literal-explicit",
            roster: "legacy-literal",
            tasks: [{ task: "Audit OAuth flow" }, { task: "Verify token refresh" }],
          });
          assert.deepEqual(
            (yield* sink.waves!.memberDetails(legacyLiteralExplicit.waveId)).map(
              (row) => row.resolved_brief,
            ),
            ["Audit OAuth flow", "Verify token refresh"],
          );
          const orchestratorDefined = yield* mcp.delegateWave(scope, {
            clientRequestId: "orchestrator-defined",
            roster: "council",
            tasks: [
              {
                title: "Auth audit",
                role: "review",
                isolation: "worktree",
                task: "Check auth invariants",
                target: {
                  options: [{ id: "reasoningEffort", value: "xhigh" }],
                },
              },
              {
                title: "Perf check",
                role: "research",
                task: "Profile startup",
              },
            ],
          });
          const orchestratorMembers = yield* sink.waves!.memberDetails(orchestratorDefined.waveId);
          assert.deepEqual(
            orchestratorMembers.map((row) => row.label),
            ["Auth audit", "Perf check"],
          );
          assert.deepEqual(
            orchestratorMembers.map((row) => row.resolved_brief),
            [
              "Act as the review sub-agent for this task.\n\nCheck auth invariants",
              "Act as the research sub-agent for this task.\n\nProfile startup",
            ],
          );
          const councilFirst = childId(
            yield* launch(parent.threadId, orchestratorDefined.waveId, 0),
          );
          const councilFirstRecord = yield* orchestrator.getThreadRecords(councilFirst, ["runs"]);
          assert.equal(councilFirstRecord.thread.title, "Auth audit");
          assert.equal(councilFirstRecord.thread.modelSelection.instanceId, altInstanceId);
          assert.equal(councilFirstRecord.thread.modelSelection.model, "alt-model");
          assert.deepEqual(councilFirstRecord.thread.modelSelection.options, [
            { id: "reasoningEffort", value: "xhigh" },
            { id: "serviceTier", value: "priority" },
          ]);
          assert.equal(councilFirstRecord.runs[0]?.workspacePreparation?.type, "worktree");
          yield* finish(councilFirst);
          const inheritedProviderWave = yield* mcp.delegateWave(scope, {
            clientRequestId: "inherited-provider-merge",
            roster: "inherited-provider",
            tasks: [
              {
                task: "Keep pinned model when restating effective provider",
                target: { providerInstanceId: instanceId },
              },
              {
                task: "Keep roster option reset when overriding effort",
                target: { options: [{ id: "reasoningEffort", value: "xhigh" }] },
              },
            ],
          });
          const inheritedFirst = childId(
            yield* launch(parent.threadId, inheritedProviderWave.waveId, 0),
          );
          const inheritedFirstRecord = yield* orchestrator.getThreadRecords(inheritedFirst, []);
          assert.equal(inheritedFirstRecord.thread.modelSelection.instanceId, instanceId);
          assert.equal(inheritedFirstRecord.thread.modelSelection.model, "pinned-model");
          assert.deepEqual(inheritedFirstRecord.thread.modelSelection.options, [
            { id: "reasoningEffort", value: "high" },
          ]);
          yield* finish(inheritedFirst);
          const inheritedSecond = childId(
            yield* launch(parent.threadId, inheritedProviderWave.waveId, 1),
          );
          const inheritedSecondRecord = yield* orchestrator.getThreadRecords(inheritedSecond, []);
          assert.equal(inheritedSecondRecord.thread.modelSelection.instanceId, instanceId);
          assert.equal(inheritedSecondRecord.thread.modelSelection.model, modelSelection.model);
          assert.deepEqual(inheritedSecondRecord.thread.modelSelection.options, [
            { id: "reasoningEffort", value: "xhigh" },
          ]);
          yield* finish(inheritedSecond);
          const decodeWaveInput = Schema.decodeUnknownEffect(OrchestratorMcpDelegateWaveInput);
          const reorderedFirst = yield* mcp.delegateWave(
            scope,
            yield* decodeWaveInput({
              clientRequestId: "reordered-options",
              tasks: [
                {
                  task: "Check options",
                  target: { options: { serviceTier: "priority", reasoningEffort: "high" } },
                },
              ],
            }),
          );
          const reorderedRetry = yield* mcp.delegateWave(
            scope,
            yield* decodeWaveInput({
              clientRequestId: "reordered-options",
              tasks: [
                {
                  task: "Check options",
                  target: { options: { reasoningEffort: "high", serviceTier: "priority" } },
                },
              ],
            }),
          );
          assert.equal(reorderedRetry.waveId, reorderedFirst.waveId);
          const pinned = yield* mcp.delegateWave(scope, {
            clientRequestId: "pinned-worktree",
            maxParallel: 1,
            tasks: [
              { task: "Review A", isolation: "worktree" },
              { task: "Review B", isolation: "worktree" },
            ],
          });
          const first = childId(yield* launch(parent.threadId, pinned.waveId, 0));
          head = "b".repeat(40);
          yield* finish(first);
          const second = childId(yield* launch(parent.threadId, pinned.waveId, 1));
          const secondRun = (yield* orchestrator.getThreadRecords(second, ["runs"])).runs[0];
          assert.include(secondRun?.workspacePreparation, {
            type: "worktree",
            baseRef: "main",
            baseCommitSha: admittedCommit,
            startFromOrigin: false,
          });
          const capabilities = yield* mcp.capabilities(scope);
          assert.deepEqual(
            capabilities.rosters?.map(({ id, seatCount, seats }) => ({ id, seatCount, seats })),
            [
              { id: "review", seatCount: 2, seats: [{ count: 2 }] },
              {
                id: "council",
                seatCount: 2,
                seats: [
                  {
                    count: 2,
                    providerInstanceId: altInstanceId,
                    model: "alt-model",
                    options: [
                      { id: "reasoningEffort", value: "high" },
                      { id: "serviceTier", value: "priority" },
                    ],
                  },
                ],
              },
              {
                id: "legacy-literal",
                seatCount: 2,
                seats: [
                  { count: 1 },
                  {
                    count: 1,
                    providerInstanceId: instanceId,
                    model: modelSelection.model,
                    options: [],
                  },
                ],
              },
              {
                id: "inherited-provider",
                seatCount: 2,
                seats: [
                  {
                    count: 1,
                    model: "pinned-model",
                    options: [{ id: "reasoningEffort", value: "high" }],
                  },
                  {
                    count: 1,
                    providerInstanceId: instanceId,
                    model: modelSelection.model,
                    options: [],
                  },
                ],
              },
            ],
          );
          yield* finish(parent.threadId);
          const sharedReplayMembers = (yield* sink.waves!.members(shared.waveId)).map(
            ({ seat_index, label, status, task_id, thread_id }) => ({
              seatIndex: seat_index,
              ...(label === null ? {} : { label }),
              status,
              ...(task_id === null ? {} : { taskId: task_id }),
              ...(thread_id === null ? {} : { childThreadId: thread_id }),
            }),
          );
          assert.deepEqual(
            yield* mcp.delegateWave(scope, {
              clientRequestId: "shared",
              roster: "review",
              brief: "read the diff",
            }),
            {
              waveId: shared.waveId,
              memberCount: shared.memberCount,
              members: sharedReplayMembers,
            },
          );
        }).pipe(Effect.provide(live));
      }),
  );

  it.effect("pins filtered context once for delayed seats", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const first = yield* seed("wave-context-pin");
      const empty = request(first, "empty-context", "all_settled", 1);
      const emptyCommand = {
        ...empty,
        manifest: { ...empty.manifest, forkLatestStable: true as const },
      };
      const { wave: fallback } = yield* orchestrator.dispatch(emptyCommand);
      assert.include(fallback?.warnings?.[0], "task brief only");
      assert.deepEqual((yield* orchestrator.dispatch(emptyCommand)).wave, fallback);

      yield* finish(first.threadId);
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:wave-context-pin:requester"),
          messageId: MessageId.make("message:wave-context-pin:requester"),
          threadId: first.threadId,
          text: "Active parent prompt",
        }),
      );
      const parent = (yield* orchestrator.getThreadRecords(first.threadId, ["runs"])).runs.at(-1)!;
      const parentScope = { ...first, runId: parent.id, rootNodeId: parent.rootNodeId! };
      const wave = request(parentScope, "delayed", "each", 3, 1);
      const worktree = yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:wave-context-pin:worktree"),
        parentThreadId: first.threadId,
        parentRunId: parent.id,
        parentNodeId: parent.rootNodeId!,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
        createdBy: "agent",
        creationSource: "mcp",
        task: "Work on an isolated checkout",
        forkLatestStable: true,
      });
      const created = worktree.storedEvents.find(
        ({ event }) => event.type === "thread.created",
      )?.event;
      if (created?.type !== "thread.created") throw new Error("Expected the worktree child");
      const worktreeChild = created.threadId;
      const prepared = yield* orchestrator.getThreadRecords(worktreeChild, [
        "runs",
        "contextTransfers",
      ]);
      assert.equal(prepared.runs[0]?.status, "preparing");
      const pendingFork = prepared.contextTransfers.find(
        ({ mode }) => mode === "delegated_portable",
      );
      assert.include(pendingFork, { status: "pending", targetRunId: prepared.runs[0]!.id });
      assert.isTrue(
        worktree.storedEvents.some(
          ({ event }) =>
            event.type === "context-transfer.created" && event.payload.id === pendingFork?.id,
        ),
      );
      yield* orchestrator.dispatch({
        type: "prepared-run.release",
        commandId: CommandId.make("command:wave-context-pin:release-worktree"),
        threadId: worktreeChild,
        runId: prepared.runs[0]!.id,
      });
      assert.include(
        (yield* orchestrator.getThreadRecords(worktreeChild, [
          "contextTransfers",
        ])).contextTransfers.find(({ id }) => id === pendingFork?.id),
        {
          status: "pending",
        },
      );
      const { wave: accepted } = yield* orchestrator.dispatch({
        ...wave,
        manifest: { ...wave.manifest, forkLatestStable: true },
      });
      const waveId = accepted!.waveId;
      const primary = childId(yield* launch(first.threadId, waveId, 0));
      const pinned = { threadId: first.threadId, runId: first.runId };
      const primaryRecords = yield* orchestrator.getThreadRecords(primary, [
        "contextTransfers",
        "providerThreads",
      ]);
      assert.deepEqual(primaryRecords.thread.contextForkSource, pinned);
      assert.equal(primaryRecords.thread.lineage.relationshipToParent, "subagent");
      assert.isTrue(isDelegatedAppThread(primaryRecords.thread));
      assert.notExists(primaryRecords.thread.delegatedFrom);
      assert.equal(primaryRecords.thread.forkedFrom?.type, "node");
      assert.isTrue(primaryRecords.providerThreads.every(({ forkedFrom }) => forkedFrom === null));
      assert.sameMembers(
        primaryRecords.contextTransfers.map(({ type }) => type),
        ["subagent_spawn", "fork"],
      );
      const pinnedHistory = yield* store.getDelegatedForkHistory(primaryRecords.thread);
      assert.deepEqual(
        pinnedHistory.items.map(({ runId }) => runId),
        [first.runId],
      );
      // Children with the same pin reuse one sanitized history, although the parent's wave and
      // task events advanced its stream between their reads.
      const worktreeThread = (yield* orchestrator.getThreadRecords(worktreeChild, [])).thread;
      assert.strictEqual(
        (yield* store.getDelegatedForkHistory(worktreeThread)).items,
        pinnedHistory.items,
      );
      // Sibling seats share one rendered handoff body; each names its own thread for recovery.
      const handoffs = yield* ContextHandoffService.ContextHandoffServiceV2.pipe(
        Effect.provide(
          ContextHandoffService.layer.pipe(
            Layer.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
          ),
        ),
      );
      const handoffFor = (seat: string) =>
        Effect.gen(function* () {
          return yield* handoffs.prepareProviderHandoff({
            threadId: ThreadId.make(`thread:wave-seat-${seat}`),
            targetRunId: RunId.make(`run:wave-seat-${seat}`),
            transferId: ContextTransferId.make(`transfer:wave-seat-${seat}`),
            fromProviderThreadIds: [],
            toProviderThreadId: ProviderThreadId.make(`provider-thread:wave-seat-${seat}`),
            fromProviderInstanceId: instanceId,
            toProviderInstanceId: instanceId,
            coveredRunOrdinals: pinnedHistory.coveredRunOrdinals,
            strategy: "full_thread_summary",
            items: pinnedHistory.items,
            createdAt: yield* DateTime.now,
          });
        });
      const [seatA, seatB] = [yield* handoffFor("01"), yield* handoffFor("02")];
      assert.strictEqual(seatA.history?.messages, seatB.history?.messages);
      assert.include(seatA.summaryText, "thread:wave-seat-01");
      assert.notInclude(seatA.summaryText, "thread:wave-seat-02");
      assert.include(seatB.summaryText, "thread:wave-seat-02");
      assert.notInclude(seatB.summaryText, "<hobotnica-handoff-thread>");
      const sink = yield* EventSink.EventSinkV2;
      // A change to an item of a pinned run is read again.
      const pinnedItem = (yield* orchestrator.getThreadRecords(first.threadId, [
        "turnItems",
      ])).turnItems.find((item) => item.runId === first.runId)!;
      yield* sink.write({
        events: [
          events.turnItemUpdated({
            id: "event:wave-context-pin:pinned-item",
            threadId: first.threadId,
            runId: first.runId,
            occurredAt: DateTime.add(yield* DateTime.now, { seconds: 1 }),
            payload: {
              ...pinnedItem,
              updatedAt: DateTime.add(yield* DateTime.now, { seconds: 1 }),
            },
          }),
        ],
      });
      const refreshed = yield* store.getDelegatedForkHistory(worktreeThread);
      assert.notStrictEqual(refreshed.items, pinnedHistory.items);
      assert.deepEqual(
        refreshed.items.map(({ runId }) => runId),
        [first.runId],
      );
      const stable = (yield* orchestrator.getThreadRecords(first.threadId, ["runs"])).runs[0]!;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          events.runUpdated({
            id: "event:wave-context-pin:rollback",
            threadId: first.threadId,
            runId: stable.id,
            occurredAt: now,
            payload: { ...stable, status: "rolled_back", rolledBackAt: now },
          }),
        ],
      });
      yield* finish(primary);
      for (const seat of [1, 2]) {
        const child = childId(yield* launch(first.threadId, waveId, seat));
        const records = yield* orchestrator.getThreadRecords(child, ["contextTransfers"]);
        assert.deepEqual(records.thread.contextForkSource, pinned);
        assert.deepEqual(yield* store.getForkSourceRunIds(child), [first.runId]);
        assert.deepEqual((yield* store.getDelegatedForkHistory(records.thread)).items, []);
        assert.include(
          records.contextTransfers.find(({ mode }) => mode === "delegated_portable"),
          {
            status: "pending",
            resolution: null,
          },
        );
        yield* finish(child);
      }
      const settled = yield* orchestrator.getWave(first.threadId, waveId);
      assert.equal(settled?.wave.status, "settled");
      assert.sameMembers(settled?.members.map(({ status }) => status) ?? [], [
        "completed",
        "completed",
        "completed",
      ]);
    }),
  );

  it.effect("gives forks and brief-only tasks their own lineage from a delegated child", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const parent = yield* seed("delegated-child-lineage");
      yield* finish(parent.threadId);
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:delegated-child-lineage:request"),
          messageId: MessageId.make("message:delegated-child-lineage:request"),
          threadId: parent.threadId,
          text: "Delegate a task",
        }),
      );
      const { childThreadId: child } = yield* mcp.delegateTask(mcpScope(parent.threadId), {
        clientRequestId: "child-lineage",
        task: "Child conversation",
        contextMode: "fork_latest_stable",
        target: { providerInstanceId: instanceId },
      });
      const childProjection = yield* store.getThreadProjection(child!);
      const childRun = childProjection.runs[0]!;
      assert.equal(childProjection.thread.contextForkSource?.runId, parent.runId);
      const { childThreadId: briefOnly } = yield* mcp.delegateTask(mcpScope(child!), {
        clientRequestId: "brief-only-lineage",
        task: "Brief-only nested task",
        contextMode: "none",
        target: { providerInstanceId: instanceId },
      });
      const briefTimeline = yield* store.getThreadProjection(briefOnly!);
      assert.isUndefined(briefTimeline.thread.contextForkSource);
      assert.deepEqual(
        briefTimeline.visibleTurnItems.map(({ sourceThreadId }) => sourceThreadId),
        [briefOnly],
      );
      yield* finish(briefOnly!);
      yield* finish(child!);
      const ordinaryFork = ThreadId.make("thread:delegated-child-lineage:ordinary-fork");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("command:delegated-child-lineage:ordinary-fork"),
        sourceThreadId: child!,
        targetThreadId: ordinaryFork,
        sourcePoint: { type: "run", runId: childRun.id },
        createdBy: "user",
        creationSource: "web",
      });
      const ordinaryTimeline = yield* store.getThreadProjection(ordinaryFork);
      assert.isUndefined(ordinaryTimeline.thread.contextForkSource);
      assert.isTrue(
        ordinaryTimeline.visibleTurnItems.some(
          ({ item }) =>
            item.type === "user_message" &&
            item.threadId === child &&
            item.runId === childRun.id &&
            item.text.includes("Child conversation"),
        ),
      );
    }),
  );

  it.effect("inspects a wave without claiming delivery and keeps sibling results private", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("inspect-wave");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const { wave } = yield* orchestrator.dispatch(request(parent, "inspect", "each", 3, 1));
      const waveId = wave!.waveId;
      const first = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(first);
      const second = childId(yield* launch(parent.threadId, waveId, 1));
      yield* finish(second);
      const third = childId(yield* launch(parent.threadId, waveId, 2));
      const { wave: unrelated } = yield* orchestrator.dispatch(
        request(parent, "unrelated", "each", 1),
      );
      const unrelatedWaveId = unrelated!.waveId;
      const other = childId(yield* launch(parent.threadId, unrelatedWaveId, 0));
      yield* finish(other);
      const lookup = yield* orchestrator.getWave(parent.threadId, waveId);
      const firstId = lookup!.members[0]!.task_id!;
      const secondId = lookup!.members[1]!.task_id!;
      const otherId = (yield* orchestrator.getWave(parent.threadId, unrelatedWaveId))!.members[0]!
        .task_id!;
      const records = orchestrator.getThreadRecords(parent.threadId, ["runs", "subagents"]);
      const before = yield* records;
      const delivery = before.runs.find(({ id }) => id === parent.runId)?.delegatedCompletion
        ?.delivery;
      assert.isDefined(delivery?.waveNotice);
      assert.isFalse(delivery?.waveNotice?.summaryTruncated);
      assert.notInclude(
        delivery?.waveNotice?.text,
        "Use task_status with taskId for full results.",
      );

      const one = yield* mcp.taskStatus(scope, { taskIds: [firstId] });
      const batch = yield* mcp.taskStatus(scope, { taskIds: [secondId, firstId] });
      assert.deepEqual("tasks" in one && one.tasks.map(({ taskId }) => taskId), [firstId]);
      assert.deepEqual("tasks" in batch && batch.tasks.map(({ taskId }) => taskId), [
        secondId,
        firstId,
      ]);
      const waveStatus = yield* mcp.taskStatus(scope, { waveId });
      assert.deepEqual("members" in waveStatus && waveStatus.members.map(({ status }) => status), [
        "completed",
        "completed",
        "running",
      ]);

      // The last seat once read its settled siblings as a synthesis seat; no seat can now.
      const lastScope = mcpScope(third);
      for (const input of [
        { taskId: firstId },
        { taskIds: [secondId, firstId] },
        { waveId, seatIndexes: [1, 0] },
        { waveId },
        { waveId: unrelatedWaveId },
        { taskIds: [firstId, otherId] },
      ]) {
        assert.equal(
          (yield* mcp.taskStatus(lastScope, input).pipe(Effect.flip)).code,
          "task_not_found",
        );
      }
      assert.equal(
        (yield* mcp.taskStatus(mcpScope(first), { taskId: secondId }).pipe(Effect.flip)).code,
        "task_not_found",
      );
      assert.deepEqual(yield* records, before);
    }),
  );

  it.effect("reads a wave by its clientRequestId and returns the canonical id", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-alias-read");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "alias-read", "all_settled", 3, 1),
      );
      const waveId = wave!.waveId;
      const first = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(first);
      const second = childId(yield* launch(parent.threadId, waveId, 1));
      yield* finish(second);
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const byAlias = yield* mcp.taskStatus(scope, { waveId: "alias-read" });
      const byId = yield* mcp.taskStatus(scope, { waveId });
      if (!("members" in byAlias) || !("members" in byId)) throw new Error("Expected wave pages");
      assert.equal(byAlias.waveId, waveId);
      assert.deepEqual(byAlias.members, byId.members);
    }),
  );

  it.effect("pages an alias-issued cursor with both the alias and the canonical id", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-alias-cursor");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "alias-cursor", "all_settled", 9),
      );
      const waveId = wave!.waveId;
      for (let seatIndex = 0; seatIndex < 9; seatIndex++) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        yield* finish(child);
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const compact = yield* mcp.taskStatus(scope, { waveId: "alias-cursor" });
      assert.isTrue(
        "members" in compact && compact.members.length === 9 && compact.nextCursor === null,
      );
      const first = yield* mcp.taskStatus(scope, { waveId: "alias-cursor", detail: true });
      if (!("members" in first) || first.members.length !== 8)
        throw new Error("Expected first page");
      const cursor = "nextCursor" in first ? first.nextCursor : null;
      assert.isString(cursor);
      const byAlias = yield* mcp.taskStatus(scope, {
        waveId: "alias-cursor",
        cursor: cursor!,
        detail: true,
      });
      const byId = yield* mcp.taskStatus(scope, { waveId, cursor: cursor!, detail: true });
      assert.deepEqual(byAlias, byId);
      if (!("members" in byId) || byId.members.length !== 1) throw new Error("Expected final page");
    }),
  );

  it.effect("prefers an exact wave id over a matching clientRequestId", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-alias-precedence");
      const { wave: waveA } = yield* orchestrator.dispatch(
        request(parent, "precedence-a", "all_settled", 1),
      );
      const waveAId = waveA!.waveId;
      const { wave: waveB } = yield* orchestrator.dispatch({
        ...request(parent, "precedence-b", "all_settled", 1),
        clientRequestId: waveAId,
      });
      assert.notEqual(waveAId, waveB!.waveId);
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const read = yield* mcp.taskStatus(scope, { waveId: waveAId });
      if (!("members" in read)) throw new Error("Expected a wave page");
      assert.equal(read.waveId, waveAId);
    }),
  );

  it.effect("scopes a clientRequestId read to the caller's thread", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parentA = yield* seed("wave-alias-scope-a");
      const parentB = yield* seed("wave-alias-scope-b");
      yield* orchestrator.dispatch(request(parentB, "other-thread-key", "all_settled", 1));
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const error = yield* mcp
        .taskStatus(mcpScope(parentA.threadId), { waveId: "other-thread-key" })
        .pipe(Effect.flip);
      assert.equal(error.code, "task_not_found");
      assert.equal(
        error.message,
        "No accessible wave with id or clientRequestId other-thread-key.",
      );
    }),
  );

  it.effect.each([true, false])(
    "reads one seat losslessly when it fits the cap (detail: %s)",
    (detail) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed(`wave-seat-lossless-${detail}`);
        const command = request(parent, `seat-lossless-${detail}`, "all_settled", 1);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: command.manifest.seats.map((seat) => ({
              ...seat,
              outputSchema: { type: "object" },
            })),
          },
        });
        const waveId = wave!.waveId;
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
        yield* orchestrator.dispatch({
          type: "run.output.submit",
          commandId: CommandId.make(`command:seat-lossless:${detail}:submit`),
          threadId: child,
          runId: runs[0]!.id,
          value: { findings: "f".repeat(2_000) },
        });
        yield* finishWithOutput(child, "s".repeat(4_000));
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(makeMcpLayer(orchestrator)),
        );
        const scope = mcpScope(parent.threadId);
        // A seat read ignores `detail`.
        const seat = yield* mcp.taskStatus(scope, { waveId, seatIndex: 0, detail });
        if (!("members" in seat)) throw new Error("Expected a wave page");
        const task = fullTask(seat.members[0]);
        assert.isDefined(task);
        const single = yield* mcp.taskStatus(scope, { taskId: task!.taskId });
        const { next: _, ...withoutNext } = single;
        assert.deepEqual(task, withoutNext);
        assert.isUndefined(task?.summaryTruncated);
        assert.deepInclude(task?.structuredResult, {
          status: "accepted",
          value: { findings: "f".repeat(2_000) },
        });
      }),
  );

  it.effect("reads an over-cap seat in full, exactly like task_status({ taskId })", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-seat-over-cap");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "seat-over-cap", "all_settled", 1),
      );
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      const result = `${"s".repeat(16_000)}\nledger.test.ts failed (exit 1)`;
      yield* finishWithOutput(child, result);
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const seat = yield* mcp.taskStatus(scope, { waveId, seatIndex: 0 });
      if (!("members" in seat)) throw new Error("Expected a wave page");
      const task = fullTask(seat.members[0]);
      assert.equal(task?.summary, result);
      assert.isUndefined(task?.summaryTruncated);
      assert.isFalse("next" in seat);
      assert.deepEqual(task, yield* mcp.taskStatus(scope, { taskId: task!.taskId }));
    }),
  );

  it.effect("reads queued, out-of-range, and purged seats", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const parent = yield* seed("wave-seat-edges");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "seat-edges", "all_settled", 2, 1),
      );
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const queued = yield* mcp.taskStatus(scope, { waveId, seatIndex: 1 });
      if (!("members" in queued)) throw new Error("Expected a wave page");
      assert.isNull(queued.members[0]!.task);
      assert.equal(queued.members[0]!.status, "queued");
      const selected = yield* mcp.taskStatus(scope, { waveId, seatIndexes: [1, 0] });
      if (!("members" in selected)) throw new Error("Expected selected seats");
      assert.deepEqual(
        selected.members.map(({ seatIndex }) => seatIndex),
        [1, 0],
      );
      assert.isNull(selected.members[0]?.task);
      const past = yield* mcp.taskStatus(scope, { waveId, seatIndex: 7 }).pipe(Effect.flip);
      assert.equal(past.code, "invalid_request");
      assert.equal(past.message, `Wave ${waveId} has seatIndex 0 to 1.`);
      yield* finish(child);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:seat-edges:delete"),
        threadId: child,
      });
      yield* maintenance.purgeDeletedThread(child);
      const purged = yield* mcp.taskStatus(scope, { waveId, seatIndex: 0 }).pipe(Effect.flip);
      assert.equal(purged.code, "task_not_found");
      const deleted = yield* mcp
        .taskStatus(scope, { waveId, seatIndexes: [1, 0] })
        .pipe(Effect.flip);
      assert.equal(deleted.code, "task_not_found");
      assert.equal(purged.message, `seatIndex 0 of wave ${waveId} was deleted with its thread.`);
    }),
  );

  it.effect("does not claim completion delivery when reading one seat", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-seat-delivery");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "seat-delivery", "all_settled", 1),
      );
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(child);
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const records = orchestrator.getThreadRecords(parent.threadId, ["runs", "subagents"]);
      const before = yield* records;
      const seat = yield* mcp.taskStatus(scope, { waveId, seatIndex: 0 });
      if (!("members" in seat) || seat.members[0]!.task === null) {
        throw new Error("Expected a launched seat");
      }
      assert.deepEqual(yield* records, before);
    }),
  );

  it.effect.each(["active", "queued", "nested"] as const)(
    "checks all wave stop authority before mutation (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed(`wave-cancel-${scenario}`);
        const command = request(parent, "stop-authority", "all_settled", 3, 1);
        const narrow = { interactionMode: "plan", runtimeMode: "approval-required" } as const;
        const { wave } = yield* orchestrator.dispatch(
          scenario === "nested"
            ? {
                ...command,
                manifest: {
                  ...command.manifest,
                  seats: command.manifest.seats.map((seat) => ({ ...seat, ...narrow })),
                },
              }
            : command,
        );
        const waveId = wave!.waveId;
        const first = childId(yield* launch(parent.threadId, waveId, 0));
        if (scenario === "nested") {
          yield* finish(first);
          yield* finish(childId(yield* launch(parent.threadId, waveId, 1)));
          const last = childId(yield* launch(parent.threadId, waveId, 2));
          const { runs } = yield* orchestrator.getThreadRecords(last, ["runs"]);
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("command:wave-cancel-nested-task"),
            createdBy: "agent",
            creationSource: "mcp",
            parentThreadId: last,
            parentRunId: runs[0]!.id,
            parentNodeId: runs[0]!.rootNodeId!,
            modelSelection,
            task: "Nested work",
            ...narrow,
          });
          const { subagents } = yield* orchestrator.getThreadRecords(last, ["subagents"]);
          yield* orchestrator.dispatch({
            type: "thread.interaction-mode.set",
            commandId: CommandId.make("command:wave-cancel-nested-default"),
            threadId: subagents[0]!.childThreadId!,
            interactionMode: "default",
          });
        } else if (scenario === "queued") {
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("command:wave-cancel-narrow-active"),
            threadId: first,
            runtimeMode: "approval-required",
          });
        } else {
          // Launch the remaining primary before narrowing the caller so only active work needs checking.
          yield* finish(first);
          const second = childId(yield* launch(parent.threadId, waveId, 1));
          yield* finish(second);
          yield* launch(parent.threadId, waveId, 2);
        }
        const change =
          scenario === "nested"
            ? ({ type: "thread.interaction-mode.set", interactionMode: "plan" } as const)
            : ({ type: "thread.runtime-mode.set", runtimeMode: "approval-required" } as const);
        yield* orchestrator.dispatch({
          ...change,
          commandId: CommandId.make(`command:wave-cancel-${scenario}:narrow-parent`),
          threadId: parent.threadId,
        });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(makeMcpLayer(orchestrator)),
        );
        const scope = mcpScope(parent.threadId);
        const read = orchestrator.getWave(parent.threadId, waveId);
        const before = yield* read;
        const denied = yield* mcp
          .cancelTask(scope, { waveId: "stop-authority", clientRequestId: "stop-c1" })
          .pipe(Effect.flip);
        assert.equal(
          denied.code,
          scenario === "nested"
            ? "interaction_mode_escalation_denied"
            : "runtime_mode_escalation_denied",
        );
        assert.deepEqual(yield* read, before);
        yield* orchestrator.dispatch({
          ...(scenario === "nested"
            ? ({ type: "thread.interaction-mode.set", interactionMode: "default" } as const)
            : ({ type: "thread.runtime-mode.set", runtimeMode: "full-access" } as const)),
          commandId: CommandId.make(`command:wave-cancel-${scenario}:restore-parent`),
          threadId: parent.threadId,
        });
        assert.deepEqual(
          yield* mcp.cancelTask(scope, { waveId: "stop-authority", clientRequestId: "stop-c1" }),
          { waveId, status: "cancel_requested" },
        );
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const canonicalStop = stableCommandId({
          scope,
          requestKey: "stop-c1",
          operation: `cancel-wave:${waveId}`,
        });
        const aliasStop = stableCommandId({
          scope,
          requestKey: "stop-c1",
          operation: "cancel-wave:stop-authority",
        });
        assert.isTrue(Option.isSome(yield* receipts.getByCommandId(canonicalStop)));
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(aliasStop)));
        // The canonical id reuses the same wave.stop command id when the request key matches.
        assert.deepEqual(yield* mcp.cancelTask(scope, { waveId, clientRequestId: "stop-c1" }), {
          waveId,
          status: "cancel_requested",
        });
        assert.isTrue(Option.isSome(yield* receipts.getByCommandId(canonicalStop)));
        const after = yield* read;
        assert.equal(after?.wave.status, "stopping");
        if (scenario === "queued")
          assert.deepEqual(
            after?.members.map(({ status }) => status),
            ["running", "cancelled", "cancelled"],
          );
      }),
  );

  it.effect.each([
    "preflight remote",
    "settled preflight remote",
    "late remote",
    "settled late remote",
    "settled follow-up",
    "elevated pause",
    "authorized pause",
    "queued turn",
  ] as const)("stops only authorized wave work (%s)", (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const parent = yield* seed(`wave-stop-worker:${scenario}`);
      const modes = { runtimeMode: "approval-required", interactionMode: "default" } as const;
      const settledSeat = scenario.startsWith("settled");
      const command = request(parent, "stop-worker", "each", settledSeat ? 2 : 1);
      const { wave } = yield* orchestrator.dispatch({
        ...command,
        manifest: {
          ...command.manifest,
          seats: command.manifest.seats.map((seat) => ({ ...seat, ...modes })),
        },
      });
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      if (settledSeat) yield* launch(parent.threadId, waveId, 1);
      const {
        runs: [childRun],
      } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const readWave = orchestrator.getWave(parent.threadId, waveId);
      const taskId = (yield* readWave)!.members[0]!.task_id!;
      const settleSeat = Effect.gen(function* () {
        yield* finish(child);
        const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
        const task = subagents.find(({ id }) => id === taskId)!;
        const now = yield* DateTime.now;
        const scope = { threadId: parent.threadId, runId: parent.runId, occurredAt: now };
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make(`event:wave-stop-worker:${scenario}:task-settled`),
              type: "subagent.updated",
              nodeId: taskId,
              payload: { ...task, status: "completed", completedAt: now, updatedAt: now },
            },
            {
              ...scope,
              id: EventId.make(`event:wave-stop-worker:${scenario}:seat-settled`),
              type: "wave.member.settled",
              payload: { waveId, seatIndex: 0, status: "completed" },
            },
          ],
        });
      });
      // A task recorded before linked environments were removed still runs there.
      const addRemote = Effect.gen(function* () {
        const now = yield* DateTime.now;
        const remoteTaskId = NodeId.make(`node:wave-stop-worker:${scenario}:remote`);
        const at = { threadId: child, runId: childRun!.id, nodeId: remoteTaskId, occurredAt: now };
        yield* sink.write({
          events: [
            {
              ...at,
              id: EventId.make(`event:wave-stop-worker:${scenario}:remote-node`),
              type: "node.updated",
              payload: {
                id: remoteTaskId,
                threadId: child,
                runId: childRun!.id,
                parentNodeId: childRun!.rootNodeId!,
                rootNodeId: childRun!.rootNodeId!,
                kind: "subagent",
                status: "running",
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
            {
              ...at,
              id: EventId.make(`event:wave-stop-worker:${scenario}:remote-task`),
              type: "subagent.updated",
              payload: subagentFixture({
                id: remoteTaskId,
                threadId: child,
                runId: childRun!.id,
                parentNodeId: childRun!.rootNodeId!,
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: modelSelection.instanceId,
                remoteChild: {
                  environmentId: EnvironmentId.make("environment:wave-stop-worker"),
                  threadId: ThreadId.make("thread:wave-stop-worker:remote"),
                  label: "Linked environment",
                },
                prompt: "Work on a linked environment",
                model: modelSelection.model,
                modelSelection,
                status: "running",
                startedAt: now,
                updatedAt: now,
              }),
            },
          ],
        });
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`command:wave-stop-worker:${scenario}:narrow-parent`),
        threadId: parent.threadId,
        runtimeMode: modes.runtimeMode,
      });
      const stopId = CommandId.make(`command:wave-stop-worker:${scenario}:stop`);
      const stop = orchestrator
        .dispatch({
          type: "wave.stop",
          commandId: stopId,
          threadId: parent.threadId,
          waveId,
        })
        .pipe(Effect.provideService(DispatchModeLimit, modes));

      let nested: ThreadId | undefined;
      if (scenario === "settled follow-up") {
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("command:wave-stop-worker:nested"),
          createdBy: "agent",
          creationSource: "mcp",
          parentThreadId: child,
          parentRunId: childRun!.id,
          parentNodeId: childRun!.rootNodeId!,
          modelSelection,
          task: "Nested work from the wave seat",
          ...modes,
        });
        const { subagents } = yield* orchestrator.getThreadRecords(child, ["subagents"]);
        nested = subagents[0]!.childThreadId!;
        yield* settleSeat;
        assert.equal((yield* readWave)?.members[0]?.status, "completed");
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:wave-stop-worker:follow-up"),
            messageId: MessageId.make("message:wave-stop-worker:follow-up"),
            threadId: child,
            text: "Unrelated follow-up",
          }),
        );
      }

      if (scenario.endsWith("preflight remote")) {
        yield* addRemote;
        if (settledSeat) yield* settleSeat;
        const before = yield* readWave;
        if (settledSeat)
          assert.deepEqual(
            before?.members.map(({ status }) => status),
            ["completed", "running"],
          );
        const denied = yield* stop.pipe(Effect.flip);
        assert.include(userFacingDispatchErrorMessage(denied), "linked environment");
        assert.deepEqual(yield* readWave, before);
        return;
      }
      if (scenario === "elevated pause" || scenario === "authorized pause")
        yield* capRun(child, "Partial report");
      const parentTasks = orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
      const before = yield* parentTasks;
      yield* stop;

      if (scenario.endsWith("late remote")) {
        yield* addRemote;
        if (settledSeat) {
          yield* settleSeat;
          assert.equal((yield* readWave)?.members[0]?.status, "completed");
        }
      }
      if (scenario === "elevated pause") {
        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`command:wave-stop-worker:${scenario}:raise-child`),
          threadId: child,
          runtimeMode: "full-access",
        });
      }
      if (scenario === "queued turn") {
        for (const label of ["delegated", "unrelated"]) {
          const queued = yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`command:wave-stop-worker:${scenario}:${label}`),
              messageId: MessageId.make(`message:wave-stop-worker:${label}`),
              threadId: child,
              text: label,
              dispatchMode: { type: "queue_after_active" },
            }),
          );
          const recorded = queued.storedEvents.find(({ event }) => event.type === "run.created");
          assert.equal(
            recorded?.event.type === "run.created" && recorded.event.payload.status,
            "queued",
          );
          if (recorded?.event.type === "run.created" && label === "delegated") {
            yield* sink.write({
              events: [
                {
                  ...recorded.event,
                  type: "run.updated",
                  id: EventId.make(`event:wave-stop-worker:${scenario}:bind-queued`),
                  payload: { ...recorded.event.payload, delegatedTaskId: taskId },
                },
              ],
            });
          }
        }
      }
      const effectId = `effect:${stopId}:delegated-tasks.stop`;
      const effect = Option.getOrThrow(yield* outbox.get(effectId));
      const stopRequest = effect.request;
      if (stopRequest.type !== "delegated-tasks.stop")
        return assert.fail("Expected a deferred stop");
      const execute = ThreadManagementService.ThreadManagementService.use((threads) =>
        threads.stopDelegatedTasks({
          threadId: effect.threadId,
          commandId: effect.commandId,
          waveId: stopRequest.waveId,
        }),
      ).pipe(
        Effect.provide(
          ThreadManagementServiceTestkit.layer.pipe(Layer.provide(CommandReceiptStore.layer)),
        ),
        Effect.provideService(DispatchModeLimit, stopRequest.modeLimit),
      );
      if (scenario === "settled follow-up") {
        const childRuns = orchestrator.getThreadRecords(child, ["runs"]);
        const before = (yield* childRuns).runs.at(-1);
        assert.equal(before?.userMessageId, "message:wave-stop-worker:follow-up");
        const nestedRuns = orchestrator.getThreadRecords(nested!, ["runs"]);
        const nestedBefore = (yield* nestedRuns).runs.at(-1);
        yield* execute;
        assert.deepEqual((yield* childRuns).runs.at(-1), before);
        assert.isDefined(nestedBefore);
        assert.equal((yield* nestedRuns).runs.at(-1)?.status, "interrupted");
        return;
      }
      if (scenario === "queued turn" || scenario === "authorized pause") yield* execute;
      else {
        const denied = yield* execute.pipe(Effect.flip);
        if (scenario.endsWith("late remote"))
          assert.include(userFacingDispatchErrorMessage(denied), "linked environment");
        else assert.equal(denied._tag, "OrchestratorThreadAboveModeLimitError");
      }
      if (scenario.endsWith("late remote")) {
        const {
          subagents: [remote],
        } = yield* orchestrator.getThreadRecords(child, ["subagents"]);
        assert.equal(remote?.status, "running");
        assert.isUndefined(remote?.remoteChild?.stopCount);
      } else if (scenario === "elevated pause") {
        const after = yield* parentTasks;
        assert.equal(after.subagents[0]?.workState, "paused");
        assert.equal(after.subagents[0]?.status, before.subagents[0]?.status);
        assert.equal((yield* readWave)?.wave.settled_members, 0);
      } else if (scenario === "authorized pause") {
        assert.equal((yield* parentTasks).subagents[0]?.status, "cancelled");
        assert.equal((yield* readWave)?.members[0]?.status, "cancelled");
      } else {
        const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
        assert.equal(runs.find((run) => run.delegatedTaskId === taskId)?.status, "cancelled");
        const unrelated = runs.find(
          (run) => run.userMessageId === "message:wave-stop-worker:unrelated",
        );
        assert.equal(unrelated?.status, "queued");
        assert.isTrue(unrelated?.queueHeld);
      }
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each([8_000, 8_001])(
    "reports paused summary truncation at %i UTF-16 code units",
    (length) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed(`pause-truncation:${length}`);
        const { wave } = yield* orchestrator.dispatch(request(parent, "excerpt", "each", 1));
        const waveId = wave!.waveId;
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        const output = "a" + "b".repeat(length - 1);
        const source = yield* capRun(child, output);
        const taskId = (yield* orchestrator.getWave(parent.threadId, waveId))!.members[0]!.task_id!;
        const task = yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
          mcp.taskStatus(mcpScope(parent.threadId), { taskId }),
        ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
        const truncated = length > 8_000;
        assert.equal(task.summary, output.slice(-8_000));
        assert.equal(task.summaryTruncated, truncated);
        assert.equal(task.pause?.sourceRunId, source.id);
        const { messages } = yield* orchestrator.getThreadRecords(parent.threadId, ["messages"]);
        const wake = messages.find((message) =>
          message.id.startsWith("message:delegated-task-pause:"),
        );
        assert.include(wake?.text, `"sourceRunId":"${source.id}"`);
        assert.include(wake?.text, `"partialSummaryTruncated":${truncated}`);
        assert.equal(wake?.text.includes("hobotnica_thread_read"), truncated);
      }),
  );

  it.effect("keeps the source of a short summary when a later cap has no output", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("pause-empty-output");
      const { wave } = yield* orchestrator.dispatch(request(parent, "excerpt", "each", 1));
      const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
      const first = yield* capRun(child, "Short partial report");
      const taskId = (yield* orchestrator.getWave(parent.threadId, wave!.waveId))!.members[0]!
        .task_id!;
      yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
        mcp.resumeTask(mcpScope(parent.threadId), {
          taskId,
          expectedSourceRunId: first.id,
          clientRequestId: "resume-short-summary",
        }),
      ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
      const second = yield* capRun(child, "");
      const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
      assert.deepInclude(subagents.find(({ id }) => id === taskId)?.pause, {
        sourceRunId: second.id,
        partialSummary: "Short partial report",
        partialSummaryTruncated: false,
        partialSummarySourceRunId: first.id,
      });
    }),
  );

  it.effect("reports compact live activity on a task and its wave", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const hub = yield* SubagentActivityHub.make().pipe(
        Effect.provide(
          Layer.mock(EventSink.EventSinkV2)({
            latestSequence: () => Effect.succeed(0),
            pausedDelegatedTasks: Effect.succeed([]),
            stream: () => Stream.empty,
          }),
        ),
      );
      const parent = yield* seed("wave-telemetry");
      const { wave } = yield* orchestrator.dispatch(request(parent, "telemetry", "each", 1));
      const waveId = wave!.waveId;
      const launched = yield* launch(parent.threadId, waveId, 0);
      const child = childId(launched);
      for (const { event } of launched.storedEvents) yield* hub.ingestDomainEvent(event);
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const run = runs[0]!;
      const now = yield* DateTime.now;
      const items = [
        { type: "command_execution", input: "echo example" },
        {
          type: "file_change",
          fileName: "first.ts",
          changes: Array.from({ length: 10 }, (_, index) => ({
            path: `file-${index}.ts`,
            operation: "update",
          })),
        },
        {
          type: "file_search",
          pattern: "search expression",
          results: [{ fileName: "file-8.ts" }, { fileName: "first.ts" }],
        },
        ...Array.from({ length: 2 }, (_, group) => ({
          type: "file_search" as const,
          results: Array.from({ length: 4 }, (_, index) => ({
            fileName: `read-${group * 4 + index}.ts`,
          })),
        })),
        ...Array.from({ length: 16 }, (_, index) => ({
          type: "command_execution" as const,
          input: `echo ${index}`,
        })),
      ] as const;
      for (const [index, item] of items.entries()) {
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("session:wave-status"),
          providerInstanceId: instanceId,
          threadId: child,
          event: {
            type: "turn_item.updated",
            driver: ProviderDriverKind.make("codex"),
            turnItem: {
              id: TurnItemId.make(`item:wave-status-tool:${index}`),
              threadId: child,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: index + 1,
              status: "running",
              title: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              ...item,
            },
          },
        });
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
        Effect.provideService(SubagentActivityHub.SubagentActivityHub, hub),
      );
      const scope = mcpScope(parent.threadId);
      const taskId = (yield* orchestrator.getWave(parent.threadId, waveId))!.members[0]!.task_id!;
      const task = yield* mcp.taskStatus(scope, { taskId });
      assert.deepInclude(task.telemetry, {
        phase: "tool_running",
        activeToolName: "command_execution",
        toolCallCount: items.length,
      });
      assert.deepEqual(
        task.telemetry!.workingSet,
        Array.from({ length: 8 }, (_, index) => `read-${7 - index}.ts`),
      );
      const detailed = yield* mcp.taskStatus(scope, { waveId, detail: true });
      assert.deepEqual(
        "members" in detailed && fullTask(detailed.members[0])?.telemetry,
        task.telemetry,
      );
      // The default page row skips the telemetry overlay.
      const compact = yield* mcp.taskStatus(scope, { waveId });
      const row = "members" in compact ? compactTask(compact.members[0]) : undefined;
      assert.deepEqual(
        { status: row?.status, workState: row?.workState, summary: row?.summary },
        { status: task.status, workState: task.workState, summary: task.summary },
      );
      assert.notProperty(row ?? {}, "telemetry");
      assert.notProperty(row ?? {}, "childNodeId");
    }),
  );

  it.effect("admits 100 seats and refuses an oversized roster", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("wave-capacity");
      const command = request(parent, "capacity", "all_settled", 100);
      const { wave } = yield* orchestrator.dispatch(command);
      assert.equal(wave?.memberCount, 100);
      assert.deepEqual(
        (yield* sink.waves!.members(wave!.waveId)).map(({ status }) => status),
        Array.from({ length: 100 }, () => "scheduled"),
      );
      assert.deepEqual((yield* orchestrator.dispatch(command)).wave, wave);
      const oversized = command.manifest.seats.map((seat) => ({
        ...seat,
        brief: "x".repeat(25_000),
      }));
      const rejected = yield* Effect.exit(
        orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("command:wave-capacity:oversized"),
          clientRequestId: "oversized",
          fingerprint: "oversized",
          manifest: { ...command.manifest, seats: oversized },
        }),
      );
      assert.isTrue(Exit.isFailure(rejected));
    }),
  );

  it.effect("bounds delegate_wave members and counts the omitted rest", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-members-capacity");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const wave = yield* mcp.delegateWave(mcpScope(parent.threadId), {
        clientRequestId: "members",
        maxParallel: 1,
        tasks: Array.from({ length: 100 }, (_, index) => ({
          task: `Seat ${index + 1}`,
          title: "x".repeat(512),
        })),
      });
      assert.equal(wave.memberCount, 100);
      const members = wave.members!;
      assert.equal(members[0]?.status, "scheduled");
      assert.equal(members[0]?.label, "x".repeat(45) + "…");
      assert.deepEqual(
        members.slice(1).map(({ status }) => status),
        Array.from({ length: members.length - 1 }, () => "queued"),
      );
      for (const member of members) {
        assert.isUndefined(member.taskId);
        assert.isUndefined(member.childThreadId);
        assert.isAtMost(Buffer.byteLength(member.label ?? "", "utf8"), 48);
      }
      assert.isAtMost(toolResultBytes(members), 16_000);
      assert.isAbove(wave.membersOmitted ?? 0, 0);
      assert.equal(members.length + (wave.membersOmitted ?? 0), 100);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("omits the label key of an unlabelled delegate_wave member", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-member-unlabelled");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const wave = yield* mcp.delegateWave(mcpScope(parent.threadId), {
        clientRequestId: "unlabelled",
        tasks: [{ task: "Inspect" }],
      });
      assert.deepEqual(wave.members, [{ seatIndex: 0, status: "scheduled" }]);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("replays delegate_wave members with a launched seat's live handles", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-member-launched");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const input = {
        clientRequestId: "launched",
        maxParallel: 1,
        tasks: [{ task: "First", title: "first" }, { task: "Second" }],
      };
      const created = yield* mcp.delegateWave(scope, input);
      const first = childId(yield* launch(parent.threadId, created.waveId, 0));
      const taskId = (yield* orchestrator.getWave(parent.threadId, created.waveId))!.members[0]!
        .task_id!;
      const replayed = yield* mcp.delegateWave(scope, input);
      assert.deepEqual(replayed.members, [
        { seatIndex: 0, label: "first", status: "running", taskId, childThreadId: first },
        { seatIndex: 1, status: "queued" },
      ]);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each([
    { error: `Simulated ${"rejection ".repeat(12)}end`, recorded: true },
    { error: " \n\u200b ", recorded: false },
  ])("reports why a rejected final launch has no taskId (recorded: $recorded)", (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("wave-member-rejected");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const input = {
        clientRequestId: "rejected",
        tasks: [{ task: "Inspect", title: "A label past the 48 byte limit of ".repeat(4).trim() }],
      };
      const created = yield* mcp.delegateWave(scope, input);
      const launchId = `effect:${created.waveId}:seat:0`;
      yield* sql`
        UPDATE orchestration_v2_effect_outbox
        SET status = 'succeeded'
        WHERE thread_id = ${parent.threadId} AND effect_id != ${launchId}
      `;
      yield* sql`UPDATE orchestration_v2_effect_outbox SET attempt_count = 4 WHERE effect_id = ${launchId}`;
      yield* sink.commitRejectedCommand({
        commandId: WaveCoordinator.waveSeatCommandId(created.waveId, 0),
        threadId: parent.threadId,
        commandType: "wave.member.launch",
        rejectedAt: yield* DateTime.now,
        error: scenario.error,
      });
      assert.isTrue(yield* worker.runOnce());
      const reason = scenario.recorded ? { launchFailureReason: scenario.error } : {};
      const label = input.tasks[0]!.title;
      const recorded = yield* orchestrator.getWave(parent.threadId, created.waveId);
      assert.equal(recorded!.members[0]!.label, label);
      const replayed = yield* mcp.delegateWave(scope, input);
      assert.deepEqual(replayed.members, [
        { seatIndex: 0, label: truncateUtf8Head(label, 48, "…"), status: "failed", ...reason },
      ]);
      const read = yield* statusReader(orchestrator, parent.threadId);
      for (const detail of [false, true]) {
        const page = yield* read({ waveId: created.waveId, detail });
        if (!("members" in page)) throw new Error("Expected a wave page");
        assert.deepEqual(page.members, [
          {
            seatIndex: 0,
            label: truncateUtf8Head(label, 96, "…"),
            status: "failed",
            ...reason,
            task: null,
          },
        ]);
      }
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      const notice = runs[0]!.delegatedCompletion!.delivery!.waveNotice!.text;
      assert.include(notice, scenario.recorded ? scenario.error : "Seat did not launch.");
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("drops a purged seat from delegate_wave members without counting it omitted", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const parent = yield* seed("wave-member-purged");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const input = {
        clientRequestId: "purged",
        maxParallel: 1,
        tasks: [
          { task: "First", title: "first" },
          { task: "Second", title: "second" },
        ],
      };
      const created = yield* mcp.delegateWave(scope, input);
      const first = childId(yield* launch(parent.threadId, created.waveId, 0));
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:wave-member-purged:delete"),
        threadId: first,
      });
      yield* maintenance.purgeDeletedThread(first);
      const replayed = yield* mcp.delegateWave(scope, input);
      assert.deepEqual(
        replayed.members?.map(({ seatIndex }) => seatIndex),
        [1],
      );
      assert.isUndefined(replayed.membersOmitted);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each([
    { seats: 50, outputBytes: 2_000, detail: true },
    { seats: 50, outputBytes: 40_000, detail: true },
    { seats: 100, outputBytes: 2_000, detail: true },
    { seats: 100, outputBytes: 40_000, detail: true },
    { seats: 50, outputBytes: 2_000, detail: false },
    { seats: 50, outputBytes: 40_000, detail: false },
    { seats: 100, outputBytes: 2_000, detail: false },
    { seats: 100, outputBytes: 40_000, detail: false },
  ])(
    "pages a $seats-seat wave with $outputBytes-byte outputs (detail: $detail), loading only each page",
    ({ seats, outputBytes, detail }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const parent = yield* seed(`wave-pages-${seats}-${outputBytes}-${detail}`);
        const command = request(parent, `pages-${detail}`, "all_settled", seats);
        // A compact row replaces an accepted value too large to inline with its handle.
        const acceptedValue = { findings: "f".repeat(2_000) };
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          ...(detail
            ? {}
            : {
                manifest: {
                  ...command.manifest,
                  seats: command.manifest.seats.map((seat, index) =>
                    index === 0 ? { ...seat, outputSchema: { type: "object" } } : seat,
                  ),
                },
              }),
        });
        const waveId = wave!.waveId;
        const children: Array<ThreadId> = [];
        const firstRunId: Array<RunId> = [];
        for (let seatIndex = 0; seatIndex < seats - 1; seatIndex++) {
          const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
          children.push(child);
          if (!detail && seatIndex === 0) {
            const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
            firstRunId.push(runs[0]!.id);
            yield* orchestrator.dispatch({
              type: "run.output.submit",
              commandId: CommandId.make(`command:wave-pages-${seats}-${outputBytes}:output`),
              threadId: child,
              runId: runs[0]!.id,
              value: acceptedValue,
            });
          }
          yield* finishWithOutput(child, `seat-${seatIndex}:${"r".repeat(outputBytes)}`);
        }
        const last = childId(yield* launch(parent.threadId, waveId, seats - 1));
        children.push(last);
        const taskIds = (yield* orchestrator.getWave(parent.threadId, waveId))!.members.map(
          ({ task_id }) => task_id!,
        );
        const reads = yield* Ref.make<
          Array<{
            threadId: ThreadId;
            fields: ReadonlyArray<string>;
            filter: ProjectionStore.ProjectionRecordFilter | undefined;
          }>
        >([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            makeMcpLayer(orchestrator, adapter, (threadId, fields, filter) =>
              Ref.update(reads, (all) => [...all, { threadId, fields, filter }]).pipe(
                Effect.andThen(orchestrator.getThreadRecords(threadId, fields, filter)),
              ),
            ),
          ),
        );
        const pageAll = Effect.fn("WaveTest.pageAll")(function* (caller: ThreadId) {
          const pages: Array<OrchestratorMcpWaveStatusResult> = [];
          let cursor: string | undefined;
          do {
            yield* Ref.set(reads, []);
            const page = yield* mcp.taskStatus(mcpScope(caller), {
              waveId,
              detail,
              ...(cursor === undefined ? {} : { cursor }),
            });
            assert.isTrue("members" in page);
            if (!("members" in page)) throw new Error("Expected a wave page");
            assert.isAtMost(callToolResultBytes(page), 30_000);
            assert.isAtLeast(page.members.length, 1);
            assert.isAtMost(page.members.length, detail ? 8 : 100);
            if (!detail && page.nextCursor != null) assert.isAbove(page.members.length, 8);
            // A page reads its own members and, at most, the member that starts the next page.
            const read = [
              ...page.members.map(({ seatIndex }) => seatIndex),
              ...(page.nextCursor == null ? [] : [Number(page.nextCursor.split(".")[0])]),
            ];
            const pageTasks = new Set(read.map((seatIndex) => taskIds[seatIndex]));
            const pageChildren = new Set(read.map((seatIndex) => children[seatIndex]));
            for (const read of yield* Ref.get(reads)) {
              if (read.threadId === parent.threadId && read.fields.includes("subagents")) {
                const ids = read.filter?.subagentIds;
                assert.isDefined(ids);
                for (const id of ids ?? []) assert.isTrue(pageTasks.has(id));
              } else if (read.threadId !== caller && read.threadId !== parent.threadId) {
                assert.isTrue(pageChildren.has(read.threadId), `read ${read.threadId}`);
              }
            }
            pages.push(page);
            cursor = page.nextCursor ?? undefined;
          } while (cursor !== undefined);
          return pages;
        });

        const owned = yield* pageAll(parent.threadId);
        const ownedMembers = owned.flatMap(({ members }) => members);
        assert.deepEqual(
          ownedMembers.map(({ seatIndex }) => seatIndex),
          Array.from({ length: seats }, (_, index) => index),
        );
        assert.deepEqual(owned[0]?.counts, {
          total: seats,
          pending: 1,
          completed: seats - 1,
          failed: 0,
          cancelled: 0,
          interrupted: 0,
          skipped: 0,
        });
        for (const member of ownedMembers.slice(0, seats - 1)) {
          const summary = (detail ? fullTask(member) : compactTask(member))?.summary ?? "";
          assert.isTrue(summary.startsWith(`seat-${member.seatIndex}:`));
          const summaryBytes = Buffer.byteLength(summary, "utf8");
          // 600 and 1,500 are byte caps; a cut lands a few bytes under, before "...".
          assert.isAtMost(summaryBytes, detail ? 1_500 : COMPACT_SUMMARY_BYTES);
          assert.isAbove(summaryBytes, detail ? 1_400 : COMPACT_SUMMARY_BYTES - 8);
          assert.isTrue(member.task?.summaryTruncated);
        }
        if (!detail) {
          const first = compactTask(ownedMembers[0]);
          assert.deepEqual(first?.structuredResult, {
            status: "accepted",
            sourceRunId: firstRunId[0]!,
            valueOmitted: true,
          });
          for (const member of ownedMembers.slice(1, seats - 1)) {
            assert.notProperty(compactTask(member) ?? {}, "structuredResult");
            assert.notProperty(compactTask(member) ?? {}, "telemetry");
            assert.notProperty(compactTask(member) ?? {}, "childNodeId");
          }
          assert.include(owned[0]?.next ?? "", "task_status({ waveId, seatIndex })");
        }
        assert.include(owned[0]?.next, "task_status({ taskId })");
        // The next page keeps the mode of the read that issued the cursor.
        for (const page of owned) {
          if (page.nextCursor === null) continue;
          assert.include(
            page.next ?? "",
            detail
              ? "call task_status({ waveId, cursor: nextCursor, detail: true })."
              : "call task_status({ waveId, cursor: nextCursor }).",
          );
          assert.include(page.next ?? "", "detail: true");
          assert.include(page.next ?? "", "seatIndexes");
        }
        assert.notInclude(owned.at(-1)?.next ?? "", "cursor: nextCursor");
        assert.isNull(owned.at(-1)?.nextCursor);
        const full = yield* mcp.taskStatus(mcpScope(parent.threadId), {
          taskId: taskIds[0]!,
        });
        assert.isAbove(Buffer.byteLength(full.summary ?? "", "utf8"), 1_500);

        const otherCursor = `10.${owned[0]!.nextCursor!.split(".")[1] === "00000000" ? "11111111" : "00000000"}`;
        const lastCursor = `${seats - 1}.${owned[0]!.nextCursor!.split(".")[1]}`;
        const lastPage = yield* mcp.taskStatus(mcpScope(parent.threadId), {
          waveId,
          cursor: lastCursor,
        });
        assert.deepEqual(
          "members" in lastPage && lastPage.members.map(({ seatIndex }) => seatIndex),
          [seats - 1],
        );
        const ownSeat = yield* mcp
          .taskStatus(mcpScope(last), { waveId, cursor: lastCursor })
          .pipe(Effect.flip);
        assert.equal(ownSeat.code, "task_not_found");
        const { wave: other } = yield* orchestrator.dispatch(
          request(parent, "other-pages", "all_settled", 1),
        );
        for (const [selection, message] of [
          [{ waveId, cursor: "not-a-cursor" }, "does not belong"],
          [{ waveId, cursor: otherCursor }, "does not belong"],
          [{ waveId: other!.waveId, cursor: owned[0]!.nextCursor! }, "does not belong"],
          [{ taskId: taskIds[0]!, cursor: owned[0]!.nextCursor! }, "only with waveId"],
          [{ taskIds: [taskIds[0]!], cursor: owned[0]!.nextCursor! }, "does not belong"],
        ] as const) {
          const error = yield* mcp
            .taskStatus(mcpScope(parent.threadId), selection)
            .pipe(Effect.flip);
          assert.equal(error.code, "invalid_request");
          assert.include(error.message, message);
        }

        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`command:wave-pages-${seats}-${outputBytes}-${detail}:delete`),
          threadId: children[0]!,
        });
        yield* maintenance.purgeDeletedThread(children[0]!);
        const afterDelete = yield* pageAll(parent.threadId);
        assert.deepEqual(
          afterDelete.flatMap(({ members }) => members.map(({ seatIndex }) => seatIndex)),
          Array.from({ length: seats - 1 }, (_, index) => index + 1),
        );
        assert.equal(afterDelete[0]?.counts?.total, seats - 1);
        assert.equal(afterDelete[0]?.counts?.completed, seats - 2);
        assert.isTrue(
          (detail
            ? fullTask(afterDelete[0]?.members[0])
            : compactTask(afterDelete[0]?.members[0])
          )?.summary?.startsWith("seat-1:"),
        );
        // A cursor issued before the deletion still resumes where it pointed.
        const resumed = yield* mcp.taskStatus(mcpScope(parent.threadId), {
          waveId,
          cursor: owned[1]!.nextCursor!,
        });
        assert.deepEqual(
          "members" in resumed && resumed.members[0]?.seatIndex,
          owned[2]?.members[0]?.seatIndex,
        );
        assert.equal("counts" in resumed && resumed.counts?.total, seats - 1);

        yield* finishWithOutput(last, `seat-${seats - 1}:${"r".repeat(outputBytes)}`);
        const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        const cohort = runs.find(({ id }) => id === parent.runId)?.delegatedCompletion;
        const notice = [cohort?.delivery?.waveNotice, ...(cohort?.pendingWaveNotices ?? [])].find(
          (candidate) => candidate?.id === `${waveId}:final`,
        );
        assert.isDefined(notice);
        assert.isTrue(notice?.summaryTruncated);
        assert.isAtMost(Buffer.byteLength(notice?.text ?? "", "utf8"), 16_000);
        const [heading, counts, ...seatLines] = (notice?.text ?? "").split("\n");
        assert.include(
          heading,
          "Page with task_status({ waveId }). Add seatIndexes for up to 8 seats or use task_status({ waveId, seatIndex }) for one full result.",
        );
        assert.deepEqual(JSON.parse(counts!), {
          waveId,
          counts: { total: seats, completed: seats },
        });
        assert.deepEqual(
          seatLines.map((line) => JSON.parse(line)),
          Array.from({ length: seats }, (_, seatIndex) => ({
            seatIndex,
            label: `Reviewer ${seatIndex + 1}`,
            status: "completed",
          })),
        );
      }),
  );

  it.effect("keeps a member with an oversized result or label inside its page budget", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-page-oversized");
      const command = request(parent, "oversized-member", "all_settled", 12);
      const { wave } = yield* orchestrator.dispatch({
        ...command,
        manifest: {
          ...command.manifest,
          seats: command.manifest.seats.map((seat, index) => ({
            ...seat,
            ...(index === 1 ? { label: "界".repeat(20_000) } : {}),
            outputSchema: { type: "object" },
          })),
        },
      });
      const waveId = wave!.waveId;
      const verdict = {
        verdict: "changes",
        blockersCount: 1,
        majorsCount: 2,
        minorsCount: 3,
      } as const;
      const structured = { ...verdict, findings: "f".repeat(12_000) };
      const escaped = '"'.repeat(2_400);
      const runIds: Array<RunId> = [];
      for (let seatIndex = 0; seatIndex < 12; seatIndex++) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
        runIds.push(runs[0]!.id);
        yield* orchestrator.dispatch({
          type: "run.output.submit",
          commandId: CommandId.make(`command:wave-page-oversized:${seatIndex}`),
          threadId: child,
          runId: runs[0]!.id,
          value: seatIndex === 0 ? structured : { findings: "none" },
        });
        yield* finishWithOutput(
          child,
          seatIndex === 4
            ? escaped
            : seatIndex === 3
              ? "🙂".repeat(5_000)
              : `seat-${seatIndex}:${"s".repeat(29_000)}`,
        );
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const members = yield* pageWave(mcp, scope, waveId);
      assert.deepEqual(
        members.map(({ seatIndex }) => seatIndex),
        Array.from({ length: 12 }, (_, index) => index),
      );
      const [first, second, third, emoji] = members;
      const handle = {
        status: "accepted",
        sourceRunId: runIds[0]!,
        valueOmitted: true,
        verdict,
      } as const;
      assert.deepEqual(fullTask(first)?.structuredResult, handle);
      const readStatus = yield* statusReader(orchestrator, parent.threadId);
      const detailed = yield* readStatus({ waveId, detail: true });
      if (!("members" in detailed)) throw new Error("Expected a wave page");
      assert.deepEqual(fullTask(detailed.members[0])?.structuredResult, handle);
      const selected = yield* readStatus({ waveId, seatIndexes: [11, 0, 4] });
      if (!("members" in selected)) throw new Error("Expected selected seats");
      assert.deepEqual(
        selected.members.map(({ seatIndex }) => seatIndex),
        [11, 0, 4],
      );
      assert.equal(selected.counts?.total, 12);
      assert.deepEqual(compactTask(selected.members[1])?.structuredResult, handle);

      const escapedId = members[4]!.task!.taskId;
      const taskIds = [escapedId, escapedId, first!.task!.taskId];
      const before = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
      const returned: NodeId[] = [];
      let cursor: string | undefined;
      do {
        const page = yield* readStatus({ taskIds, detail: true, ...(cursor ? { cursor } : {}) });
        if (!("tasks" in page)) throw new Error("Expected a batch page");
        assert.lengthOf(page.tasks, 1);
        if (returned.length === 0) {
          assert.isDefined(page.nextCursor);
          const mismatched = yield* mcp
            .taskStatus(scope, {
              taskIds: taskIds.toReversed(),
              detail: true,
              cursor: page.nextCursor!,
            })
            .pipe(Effect.flip);
          assert.equal(mismatched.code, "invalid_request");
        }
        const row = page.tasks[0]!;
        assert.property(row, "childRunId");
        if (row.taskId === escapedId) assert.equal(row.summary, escaped);
        else assert.deepEqual(row.structuredResult, handle);
        returned.push(row.taskId);
        assert.isAtMost(returned.length, taskIds.length);
        cursor = page.nextCursor ?? undefined;
        if (cursor !== undefined) assert.include(page.next, "cursor: nextCursor");
      } while (cursor !== undefined);
      assert.deepEqual(returned, taskIds);
      assert.deepEqual(
        yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]),
        before,
      );
      assert.isTrue(first?.task?.summaryTruncated);
      assert.isTrue(fullTask(first)?.summary?.startsWith("seat-0:"));
      assert.isAtMost(Buffer.byteLength(second?.label ?? "", "utf8"), 96);
      assert.isTrue(second?.task?.summaryTruncated);
      assert.deepInclude(fullTask(third)?.structuredResult, {
        status: "accepted",
        value: { findings: "none" },
      });
      const excerpt = fullTask(emoji)?.summary ?? "";
      assert.isTrue(excerpt.isWellFormed());
      assert.isTrue(excerpt.endsWith("🙂..."));
      assert.isAtMost(Buffer.byteLength(excerpt, "utf8"), 1_500);
      const full = yield* mcp.taskStatus(scope, { taskId: first!.task!.taskId });
      assert.deepInclude(full.structuredResult, { status: "accepted", value: structured });

      // Compact rows: a large accepted value becomes a handle and a small one stays inline.
      const compactMembers: Array<OrchestratorMcpWaveStatusResult["members"][number]> = [];
      for (let cursor: string | undefined; ;) {
        const page = yield* mcp.taskStatus(scope, {
          waveId,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (!("members" in page)) throw new Error("Expected a wave page");
        assert.isAtMost(callToolResultBytes(page), 30_000);
        compactMembers.push(...page.members);
        cursor = page.nextCursor ?? undefined;
        if (cursor === undefined) break;
      }
      const compactRows = compactMembers.map(compactTask);
      assert.deepEqual(
        compactRows.map((row) => row?.status),
        Array(12).fill("completed"),
      );
      assert.deepEqual(compactRows[0]?.structuredResult, handle);
      assert.isTrue(compactRows[0]?.summaryTruncated);
      assert.deepEqual(compactRows[2]?.structuredResult, {
        status: "accepted",
        sourceRunId: runIds[2]!,
        value: { findings: "none" },
      });
      assert.isAtMost(Buffer.byteLength(compactMembers[1]?.label ?? "", "utf8"), 96);
      assert.isTrue(compactRows[1]?.summaryTruncated);
      assert.isTrue(compactRows[3]?.summary?.endsWith("🙂..."));
      assert.isAtMost(
        Buffer.byteLength(compactRows[3]?.summary ?? "", "utf8"),
        COMPACT_SUMMARY_BYTES,
      );
      for (const row of compactRows) {
        assert.notProperty(row ?? {}, "telemetry");
        assert.notProperty(row ?? {}, "latestTerminalSummary");
      }
    }),
  );

  it.effect("keeps every member's task handle when a long request ID fills the page", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-page-long-ids");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "界".repeat(256), "all_settled", 3),
      );
      const waveId = wave!.waveId;
      for (let seatIndex = 0; seatIndex < 3; seatIndex++) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        yield* finishWithOutput(child, `seat-${seatIndex}:${"界".repeat(10_000)}`);
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const taskIds = (yield* orchestrator.getWave(parent.threadId, waveId))!.members.map(
        ({ task_id }) => task_id!,
      );
      assert.isAbove(Buffer.byteLength(taskIds[0]!, "utf8"), 2_000);
      const members = yield* pageWave(mcp, mcpScope(parent.threadId), waveId);
      assert.deepEqual(
        members.map(({ task }) => task?.taskId),
        taskIds,
      );
      assert.isTrue(members.every(({ task }) => task?.summaryTruncated === true));

      const readStatus = yield* statusReader(orchestrator, parent.threadId);
      for (const seatIndexes of [undefined, [2, 0]]) {
        let cursor: string | undefined;
        const seen: number[] = [];
        do {
          const page = yield* readStatus({
            waveId,
            ...(seatIndexes ? { seatIndexes } : {}),
            ...(cursor ? { cursor } : {}),
          });
          if (!("members" in page)) throw new Error("Expected a wave page");
          seen.push(...page.members.map((member) => member.seatIndex));
          assert.isAtMost(seen.length, 3);
          cursor = page.nextCursor ?? undefined;
          if (cursor && seatIndexes) assert.include(page.next, "seatIndexes");
        } while (cursor !== undefined);
        assert.deepEqual(seen, seatIndexes ?? [0, 1, 2]);
      }
    }),
  );

  it.effect("ends with an empty page when every seat left behind a cursor is purged", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const parent = yield* seed("wave-page-purged-tail");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "purged-tail", "all_settled", 9),
      );
      const waveId = wave!.waveId;
      const children: Array<ThreadId> = [];
      for (let seatIndex = 0; seatIndex < 9; seatIndex++) {
        children.push(childId(yield* launch(parent.threadId, waveId, seatIndex)));
        yield* finishWithOutput(children[seatIndex]!, `seat-${seatIndex}`);
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const first = yield* mcp.taskStatus(mcpScope(parent.threadId), { waveId, detail: true });
      assert.isTrue("members" in first && first.members.length === 8);
      const cursor = "nextCursor" in first ? first.nextCursor : null;
      assert.isString(cursor);

      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:wave-page-purged-tail:delete"),
        threadId: children[8]!,
      });
      yield* maintenance.purgeDeletedThread(children[8]!);
      const tail = yield* mcp.taskStatus(mcpScope(parent.threadId), {
        waveId,
        cursor: cursor!,
      });
      assert.deepInclude(tail, { members: [], nextCursor: null });
      assert.isFalse("next" in tail);
      assert.deepEqual("counts" in tail ? tail.counts : undefined, {
        total: 8,
        pending: 0,
        completed: 8,
        failed: 0,
        cancelled: 0,
        interrupted: 0,
        skipped: 0,
      });
    }),
  );

  it.effect("stays within the page cap when nested request IDs outgrow a task handle", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-page-nested-ids");
      let nested = "界".repeat(256);
      for (let depth = 0; depth < 4; depth++) nested = encodeURIComponent(nested);
      const { wave } = yield* orchestrator.dispatch(request(parent, nested, "all_settled", 2));
      const waveId = wave!.waveId;
      for (let seatIndex = 0; seatIndex < 2; seatIndex++) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        yield* finishWithOutput(child, `seat-${seatIndex}`);
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const [taskId] = (yield* orchestrator.getWave(parent.threadId, waveId))!.members.map(
        ({ task_id }) => task_id!,
      );
      const handle = { taskId, status: "completed", summaryTruncated: true };
      assert.isAbove(callToolResultBytes({ waveId, members: [{ task: handle }] }), 30_000);
      const members = yield* pageWave(mcp, mcpScope(parent.threadId), waveId);
      assert.deepEqual(
        members.map(({ seatIndex, status, task }) => [seatIndex, status, task]),
        [
          [0, "completed", null],
          [1, "completed", null],
        ],
      );
      const first = yield* mcp.taskStatus(mcpScope(parent.threadId), { waveId });
      assert.include("next" in first ? first.next : "", "seatIndex 0 has a task ID too long");

      const oversized = yield* orchestrator.dispatch(
        request(parent, nested.repeat(3), "all_settled", 1),
      );
      const invalid = yield* mcp
        .taskStatus(mcpScope(parent.threadId), {
          waveId: oversized.wave!.waveId,
          seatIndexes: [0],
        })
        .pipe(Effect.flip);
      assert.equal(invalid.code, "invalid_request");
    }),
  );

  it.effect(
    "returns at once when a delegate waits on a same-instance child queued behind its own slot",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [nestedInstanceId]: { driver: nestedAdapter.driver, enabled: true },
          },
        });
        const parent = yield* seed("nested-wait");
        const command = request(parent, "nested-wait", "all_settled", 5);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: command.manifest.seats.map((seat) => ({
              ...seat,
              modelSelection: { instanceId: nestedInstanceId, model: "gpt-5.4" },
            })),
          },
        });
        const children: Array<ThreadId> = [];
        for (let seatIndex = 0; seatIndex < 5; seatIndex++) {
          children.push(childId(yield* launch(parent.threadId, wave!.waveId, seatIndex)));
        }
        while (Option.isSome(yield* outbox.claimNext({ workerId: "nested-wait" }))) {
          // Admit what the instance allows, as the effect worker would.
        }
        const scope = {
          ...mcpScope(children[0]!),
          thread: { ...mcpScope(children[0]!).thread, providerInstanceId: nestedInstanceId },
        };
        // Waiting here would hold the delegate's slot while its child waits for one.
        const result = yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* mcp.delegateTask(scope, {
            task: "Check the nested edge case",
            mode: "wait",
            target: { providerInstanceId: nestedInstanceId },
          });
        }).pipe(Effect.provide(makeMcpLayer(orchestrator, nestedAdapter)));
        assert.isFalse(isTerminalDelegatedTaskStatus(result.status));
        const nested = yield* orchestrator.getThreadRecords(result.childThreadId!, ["runs"]);
        assert.isTrue(yield* outbox.awaitsDelegatedAdmission(nested.runs[0]!.id));
      }),
  );

  it.effect(
    "binds read-only access only where the target opts in and clears it when a person replies",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [readOnlyInstanceId]: { driver: readOnlyAdapter.driver, enabled: true },
          },
        });
        const parent = yield* seed("read-only");
        const command = request(parent, "read-only", "all_settled", 2);
        const [writable, readable] = command.manifest.seats;
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: [
              { ...writable!, workspaceAccess: "read_only" as const },
              {
                ...readable!,
                workspaceAccess: "read_only" as const,
                modelSelection: { instanceId: readOnlyInstanceId, model: "gpt-5.4" },
              },
            ],
          },
        });
        const codexChild = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const pooledChild = childId(yield* launch(parent.threadId, wave!.waveId, 1));
        const codex = (yield* orchestrator.getThreadRecords(codexChild, [])).thread;
        const pooled = (yield* orchestrator.getThreadRecords(pooledChild, [])).thread;
        // A driver that has not opted in, such as Codex review seats, stays writable.
        assert.isUndefined(codex.workspaceAccess);
        assert.equal(codex.delegatedAdmissionLimit, DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS);
        assert.equal(pooled.workspaceAccess, "read_only");
        assert.equal(pooled.delegatedAdmissionLimit, 128);
        const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
        assert.deepEqual(
          subagents.map(({ childThreadId, workspaceAccess }) => [childThreadId, workspaceAccess]),
          [
            [codexChild, undefined],
            [pooledChild, "read_only"],
          ],
        );

        const pooledRun = (yield* orchestrator.getThreadRecords(pooledChild, ["runs"])).runs[0]!;
        assert.equal(pooledRun.workspaceAccess, "read_only");
        assert.equal(pooledRun.delegatedAdmissionLimit, 128);
        const codexRun = (yield* orchestrator.getThreadRecords(codexChild, ["runs"])).runs[0]!;
        assert.isUndefined(codexRun.workspaceAccess);

        // A read-only delegate's own Codex child is decided afresh, so it stays writable.
        const grandchild = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("command:read-only:grandchild"),
          parentThreadId: pooledChild,
          parentRunId: pooledRun.id,
          parentNodeId: pooledRun.rootNodeId!,
          task: "Fix what the review found",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceAccess: "read_only",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const grandchildId = grandchild.storedEvents.find(
          ({ event }) => event.type === "thread.created",
        )!.event.threadId;
        const grandchildRecords = yield* orchestrator.getThreadRecords(grandchildId, ["runs"]);
        assert.isUndefined(grandchildRecords.thread.workspaceAccess);
        assert.isUndefined(grandchildRecords.runs[0]!.workspaceAccess);
        assert.equal(
          grandchildRecords.thread.delegatedAdmissionLimit,
          DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS,
        );

        // An agent follow-up queued on the read-only delegate, then moved to Codex:
        // the follow-up starts on Codex, so it is writable and takes Codex's admission limit.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:read-only:follow-up"),
            messageId: MessageId.make("message:read-only:follow-up"),
            threadId: pooledChild,
            createdBy: "agent",
            creationSource: "mcp",
            text: "Also review the migration",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const queued = (yield* orchestrator.getThreadRecords(pooledChild, ["runs"])).runs[1]!;
        assert.deepInclude(queued, { status: "queued", workspaceAccess: "read_only" });
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("command:read-only:switch"),
          threadId: pooledChild,
          runId: queued.id,
          text: "Also review the migration",
          modelSelection,
        });
        const sink = yield* EventSink.EventSinkV2;
        const finishedAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            events.runUpdated({
              id: "event:read-only:first-finished",
              threadId: pooledChild,
              runId: pooledRun.id,
              occurredAt: finishedAt,
              payload: { ...pooledRun, status: "completed", completedAt: finishedAt },
            }),
          ],
        });
        yield* orchestrator.resumeQueuedRun(pooledChild);
        const switched = (yield* orchestrator.getThreadRecords(pooledChild, ["runs"])).runs[1]!;
        assert.equal(switched.status, "starting");
        assert.equal(switched.providerInstanceId, instanceId);
        assert.isUndefined(switched.workspaceAccess);
        assert.equal(switched.delegatedAdmissionLimit, DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS);

        yield* finish(pooledChild);
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:read-only:takeover"),
            messageId: MessageId.make("message:read-only:takeover"),
            threadId: pooledChild,
            text: "Now fix it yourself",
          }),
        );
        const released = yield* orchestrator.getThreadRecords(pooledChild, ["runs"]);
        assert.isUndefined(released.thread.workspaceAccess);
        assert.isUndefined(released.thread.delegatedAdmissionLimit);
        // The person's turn is writable and ungated; the delegated run keeps what it ran with.
        const delegatedRun = released.runs[0];
        const personRun = released.runs.at(-1);
        assert.equal(delegatedRun!.workspaceAccess, "read_only");
        assert.isUndefined(personRun!.workspaceAccess);
        assert.isUndefined(personRun!.delegatedAdmissionLimit);
      }),
  );

  it.effect(
    "holds launched seat starts beyond the instance limit without arming their timeouts",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [admissionInstanceId]: { driver: admissionAdapter.driver, enabled: true },
          },
        });
        const limit = admissionAdapter.maxConcurrentDelegatedSessions!;
        const parent = yield* seed("admission");
        const command = request(parent, "admission", "all_settled", 60);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: command.manifest.seats.map((seat) => ({
              ...seat,
              modelSelection: { instanceId: admissionInstanceId, model: "gpt-5.4" },
              executionTimeoutMs: 600_000,
            })),
          },
        });
        assert.equal(wave?.memberCount, 60);
        const children: Array<ThreadId> = [];
        for (let seatIndex = 0; seatIndex < 60; seatIndex++) {
          children.push(childId(yield* launch(parent.threadId, wave!.waveId, seatIndex)));
        }
        const { thread } = yield* orchestrator.getThreadRecords(children[0]!, []);
        assert.equal(thread.delegatedAdmissionLimit, limit);
        // Claiming everything claimable stands in for the effect worker; nothing waits in a slot.
        const claimStarts = Effect.gen(function* () {
          const started: Array<ThreadId> = [];
          while (true) {
            const next = yield* outbox.claimNext({ workerId: "admission-test" });
            if (Option.isNone(next)) return started;
            if (
              next.value.request.type === "provider-turn.start" &&
              children.includes(next.value.threadId)
            )
              started.push(next.value.threadId);
          }
        });
        assert.deepEqual(yield* claimStarts, children.slice(0, limit));

        yield* TestClock.adjust("2 hours");
        const timeouts = yield* sql<{ readonly remaining_ms: number; readonly timeout_at: null }>`
          SELECT remaining_ms, timeout_at FROM orchestration_v2_projection_task_timeouts
          WHERE child_thread_id IN ${sql.in(children.slice(limit))}
        `;
        assert.lengthOf(timeouts, 60 - limit);
        for (const row of timeouts)
          assert.deepEqual(row, { remaining_ms: 600_000, timeout_at: null });

        // A person replying to the next queued seat does not let its delegated start skip ahead.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:admission:takeover"),
            messageId: MessageId.make("message:admission:takeover"),
            threadId: children[limit]!,
            text: "Also check the edge cases",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const takenOver = yield* orchestrator.getThreadRecords(children[limit]!, ["runs"]);
        assert.isUndefined(takenOver.thread.delegatedAdmissionLimit);
        assert.equal(takenOver.runs[0]!.delegatedAdmissionLimit, limit);
        assert.deepEqual(yield* claimStarts, []);

        yield* finish(children[3]!);
        assert.deepEqual(yield* claimStarts, [children[limit]]);
        yield* finish(children[0]!, "failed");
        yield* finish(children[1]!, "cancelled");
        assert.deepEqual(yield* claimStarts, [children[limit + 1], children[limit + 2]]);
      }),
  );

  it.effect(
    "admits a 45-seat cross-family wave without queuing and queues only seats above a family's 32 cap",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [swarmCodexInstanceId]: { driver: swarmCodexAdapter.driver, enabled: true },
            [swarmClaudeInstanceId]: { driver: swarmClaudeAdapter.driver, enabled: true },
            [swarmAntigravityInstanceId]: {
              driver: swarmAntigravityAdapter.driver,
              enabled: true,
            },
          },
        });
        const parent = yield* seed("cross-family-swarm");
        const families = [
          { instanceId: swarmCodexInstanceId, model: "gpt-5.4" },
          { instanceId: swarmClaudeInstanceId, model: "claude-opus-4-6" },
          { instanceId: swarmAntigravityInstanceId, model: "gemini-neon" },
        ] as const;
        const command = request(parent, "cross-family-45", "all_settled", 45);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: command.manifest.seats.map((seat, index) => ({
              ...seat,
              modelSelection: families[Math.floor(index / 15)]!,
            })),
          },
        });
        const children: Array<ThreadId> = [];
        for (let seatIndex = 0; seatIndex < 45; seatIndex++) {
          children.push(childId(yield* launch(parent.threadId, wave!.waveId, seatIndex)));
        }
        const awaitingIn = (targets: ReadonlySet<ThreadId>) =>
          outbox.listThreadsAwaitingDelegatedAdmission.pipe(
            Effect.map((queued) => [...queued].filter((id) => targets.has(id))),
          );
        const firstSet = new Set(children);
        assert.deepEqual(yield* awaitingIn(firstSet), []);

        const claimStarts = (targets: ReadonlySet<ThreadId>) =>
          Effect.gen(function* () {
            const started: Array<ThreadId> = [];
            while (true) {
              const next = yield* outbox.claimNext({ workerId: "cross-family-test" });
              if (Option.isNone(next)) return started;
              if (
                next.value.request.type === "provider-turn.start" &&
                targets.has(next.value.threadId)
              )
                started.push(next.value.threadId);
            }
          });
        assert.deepEqual([...(yield* claimStarts(firstSet))].sort(), [...children].sort());

        // Overflowing one family past 32 queues only its excess seats; other families stay open.
        const secondCommand = request(parent, "cross-family-overflow", "all_settled", 20);
        const { wave: secondWave } = yield* orchestrator.dispatch({
          ...secondCommand,
          manifest: {
            ...secondCommand.manifest,
            seats: secondCommand.manifest.seats.map((seat, index) => ({
              ...seat,
              modelSelection: index < 19 ? families[1] : families[2],
            })),
          },
        });
        const secondChildren: Array<ThreadId> = [];
        for (let seatIndex = 0; seatIndex < 20; seatIndex++) {
          secondChildren.push(
            childId(yield* launch(parent.threadId, secondWave!.waveId, seatIndex)),
          );
        }
        const secondSet = new Set(secondChildren);
        const secondClaude = secondChildren.slice(0, 19);
        const secondAntigravity = secondChildren.slice(19);
        // 15 Claude seats are already in flight, so 17 more admit (reaching 32) and 2 wait.
        assert.deepEqual(yield* awaitingIn(secondSet), secondClaude.slice(17));
        assert.deepEqual(
          [...(yield* claimStarts(secondSet))].sort(),
          [...secondClaude.slice(0, 17), ...secondAntigravity].sort(),
        );
        assert.deepEqual(yield* awaitingIn(secondSet), secondClaude.slice(17));
      }),
  );

  // Waves admitted with a synthesis seat before it was removed still settle and wake the parent.
  it.effect.each(["waiting", "waiting-each", "scheduled", "stopped"] as const)(
    "settles a legacy synthesis seat %s before the upgrade without launching it",
    (phase) =>
      Effect.gen(function* () {
        const wakePolicy = phase === "waiting-each" ? "each" : "all_settled";
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed(`legacy-synthesis-${phase}`);
        const waveId = `wave:legacy-synthesis-${phase}`;
        const now = yield* DateTime.now;
        const scope = { threadId: parent.threadId, runId: parent.runId, occurredAt: now };
        const seat = request(parent, "legacy", "all_settled", 1).manifest.seats[0]!;
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make(`event:${waveId}:created`),
              type: "wave.created",
              payload: {
                waveId,
                clientRequestId: `legacy-synthesis-${phase}`,
                fingerprint: `legacy-synthesis-${phase}`,
                maxParallel: 1,
                wakePolicy,
                parentNodeId: parent.rootNodeId,
                synthesisStartPolicy: "all_settled",
                members: [
                  { ...seat, seatId: `${waveId}:0` },
                  { ...seat, label: "Combine", brief: "Synthesize", seatId: `${waveId}:1` },
                ],
              },
            },
          ],
        });
        const statuses = () =>
          Effect.map(sink.waves!.members(waveId), (rows) => rows.map(({ status }) => status));
        assert.deepEqual(yield* statuses(), ["scheduled", "waiting"]);
        if (phase === "scheduled") {
          // The primary settled and the synthesis launch was queued before the upgrade.
          yield* sink.write({
            events: [
              {
                ...scope,
                id: EventId.make(`event:${waveId}:primary`),
                type: "wave.member.settled",
                payload: { waveId, seatIndex: 0, status: "completed" },
              },
              {
                ...scope,
                id: EventId.make(`event:${waveId}:synthesis`),
                type: "wave.synthesis.updated",
                payload: { waveId, seatIndex: 1, status: "scheduled" },
              },
            ],
          });
          assert.deepEqual(yield* statuses(), ["completed", "scheduled"]);
          yield* launch(parent.threadId, waveId, 1);
        } else {
          const primary = childId(yield* launch(parent.threadId, waveId, 0));
          if (phase === "stopped") {
            yield* orchestrator.dispatch({
              type: "wave.stop",
              commandId: CommandId.make(`command:${waveId}:stop`),
              threadId: parent.threadId,
              waveId,
            });
            assert.deepEqual(yield* statuses(), ["running", "cancelled"]);
          }
          yield* finish(primary, phase === "stopped" ? "cancelled" : "completed");
        }
        assert.deepEqual(yield* statuses(), [
          phase === "stopped" ? "cancelled" : "completed",
          "cancelled",
        ]);
        const rows = yield* sink.waves!.memberDetails(waveId);
        assert.isNull(rows[1]!.task_id);
        assert.deepInclude(yield* sink.waves!.find(parent.threadId, { waveId }), {
          status: "settled",
          settled_members: 2,
        });
        const { runs, subagents } = yield* orchestrator.getThreadRecords(parent.threadId, [
          "runs",
          "subagents",
        ]);
        assert.isFalse(subagents.some((task) => task.title === "Combine"));
        const cohort = runs.find(({ id }) => id === parent.runId)?.delegatedCompletion;
        const notices = [cohort?.delivery?.waveNotice, ...(cohort?.pendingWaveNotices ?? [])];
        assert.deepEqual(
          notices.flatMap((notice) => (notice === undefined ? [] : [notice.id])),
          phase === "stopped"
            ? []
            : wakePolicy === "each"
              ? [`${waveId}:0`, `${waveId}:1`]
              : [`${waveId}:final`],
        );
      }),
  );

  it.effect("holds the wave across task_resume until the resumed seat settles", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("wave-pause");
      const { wave } = yield* orchestrator.dispatch(request(parent, "pause", "all_settled", 2, 1));
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      const source = yield* capRun(child, "Partial primary result");
      const getTask = orchestrator
        .getThreadRecords(parent.threadId, ["subagents"])
        .pipe(Effect.map(({ subagents }) => subagents[0]!));
      const paused = yield* getTask;
      assert.equal(paused.workState, "paused");
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "queued");
      yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
        mcp.resumeTask(mcpScope(parent.threadId), {
          taskId: paused.id,
          expectedSourceRunId: source.id,
          clientRequestId: "resume",
        }),
      ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
      assert.equal((yield* getTask).status, "running");
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "queued");
      yield* finish(child);
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "scheduled");
    }),
  );

  it.effect("settles a paused primary when rollback removes its resumable run", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("wave-rollback-pause");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "rollback-pause", "all_settled", 2, 1),
      );
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      yield* capRun(child, "Partial primary result");
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "queued");
      yield* finish(child, "rolled_back");
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(waveId)).map(({ status }) => status),
        ["interrupted", "scheduled"],
      );
    }),
  );

  it.effect("requeues a lost delayed-seat lease and settles a rolled-back seat once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("wave-replay");
      const { wave } = yield* orchestrator.dispatch(request(parent, "replay", "all_settled", 2, 1));
      const waveId = wave!.waveId;
      yield* finish(parent.threadId);
      yield* finish(childId(yield* launch(parent.threadId, waveId, 0)));
      const effectId = `effect:${waveId}:seat:1`;
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost-worker' WHERE effect_id = ${effectId}`;
      yield* recovery.recover;
      assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "pending");
      const child = childId(yield* launch(parent.threadId, waveId, 1));
      assert.isTrue((yield* launch(parent.threadId, waveId, 1)).replayed);
      yield* finish(child, "rolled_back");
      yield* orchestrator.recoverDelegatedTask(child);
      assert.deepInclude(yield* sink.waves!.find(parent.threadId, { waveId }), {
        status: "settled",
        settled_members: 2,
        failed_members: 1,
      });
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "interrupted");
    }),
  );

  it.effect(
    "admits six members once and only reserves a consolidated wake after the last one settles",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed("all-settled");
        const command = request(parent, "six", "all_settled", 6);
        const { wave } = yield* orchestrator.dispatch(command);
        assert.isDefined(wave);
        const waveId = wave!.waveId;
        assert.deepEqual((yield* orchestrator.dispatch(command)).wave, wave);
        const conflict = yield* orchestrator
          .dispatch({ ...command, fingerprint: "different" })
          .pipe(Effect.flip);
        assert.include(userFacingDispatchErrorMessage(conflict), "different input");
        const children = yield* Effect.forEach(command.manifest.seats, (_, index) =>
          launch(parent.threadId, waveId, index).pipe(Effect.map(childId)),
        );
        yield* TestClock.adjust("1 second");
        for (const child of children.slice(0, 5)) yield* finish(child);
        const getParentRun = orchestrator
          .getThreadRecords(parent.threadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.find((run) => run.id === parent.runId)!));
        assert.isUndefined((yield* getParentRun).delegatedCompletion);
        yield* finish(children[5]!);
        const cohort = (yield* getParentRun).delegatedCompletion;
        assert.equal(cohort?.nextGeneration, 2);
        assert.equal(cohort?.delivery?.waveNotice?.id, `${waveId}:final`);
        assert.include(cohort?.delivery?.waveNotice?.text, "settled (6 members)");
        for (const child of children) assert.include(cohort?.delivery?.waveNotice?.text, child);
        yield* orchestrator.recoverDelegatedTask(children[5]!);
        assert.deepEqual((yield* getParentRun).delegatedCompletion, cohort);
        yield* deliver(yield* getParentRun);
        const { messages } = yield* orchestrator.getThreadRecords(parent.threadId, ["messages"]);
        const wakes = messages.filter(
          (message) => message.delegatedCompletion?.waveNoticeId !== undefined,
        );
        assert.lengthOf(wakes, 1);
        assert.equal(wakes[0]?.text, cohort?.delivery?.waveNotice?.text);
        assert.deepEqual(
          (yield* sink.waves!.memberDetails(waveId)).map((member) => member.status),
          Array.from({ length: 6 }, () => "completed"),
        );
      }),
  );

  it.effect("rejects checkout overrides on shared tasks and wave seats", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("checkout-overrides");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      for (const override of [
        { branch: "feature" },
        { baseRef: "main", isolation: "shared" as const },
      ]) {
        const task = { task: "Check the branch", ...override };
        for (const error of [
          yield* mcp.delegateTask(scope, task).pipe(Effect.flip),
          yield* mcp.delegateWave(scope, { tasks: [task] }).pipe(Effect.flip),
        ]) {
          assert.equal(error.code, "invalid_request");
          assert.include(error.message, 'isolation: "worktree"');
        }
      }
      assert.isEmpty(
        (yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"])).subagents,
      );
    }),
  );

  it.effect("cancelling a settled task leaves the follow-up and its descendants alone", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("cancel-old");
      const { wave } = yield* orchestrator.dispatch(request(parent, "old", "all_settled", 1));
      const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
      yield* finish(child);
      const taskId = (yield* orchestrator.getWave(parent.threadId, wave!.waveId))!.members[0]!
        .task_id!;
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: parent.threadId,
          threadId: child,
          commandId: CommandId.make("command:cancel-old:follow-up"),
          messageId: MessageId.make("message:cancel-old:follow-up"),
          text: "Check again",
        }),
      );
      const before = yield* orchestrator.getThreadRecords(child, ["runs", "turnItems"]);
      assert.isDefined(before.runs.at(-1)?.delegatedTaskId);
      assert.notEqual(before.runs.at(-1)?.delegatedTaskId, taskId);
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId: parent.threadId,
        taskId,
        command: {
          type: "thread.stop",
          threadId: child,
          commandId: CommandId.make("command:cancel-old"),
        },
        stopDescendants: () => Effect.die("stopped the follow-up's children"),
      });
      assert.deepEqual(yield* orchestrator.getThreadRecords(child, ["runs", "turnItems"]), before);
    }),
  );

  it.effect.each([true, false])(
    "refreshes wave counts and statuses after recovering a lost completion (single seat %s)",
    (single) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed(`repair-wave-${single}`);
        const { wave } = yield* orchestrator.dispatch(request(parent, "repair", "all_settled", 1));
        const waveId = wave!.waveId;
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        const run = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs[0]!;
        const now = yield* DateTime.now;
        yield* sink.write({
          commandId: CommandId.make(`command:runtime-reconcile:repair-wave-${single}`),
          events: [
            events.runUpdated({
              id: `event:repair-wave-${single}`,
              threadId: child,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            }),
          ],
        });
        assert.equal(
          (yield* orchestrator.getWave(parent.threadId, waveId))!.wave.settled_members,
          0,
        );
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(makeMcpLayer(orchestrator)),
        );
        const page = yield* mcp.taskStatus(mcpScope(parent.threadId), {
          waveId,
          ...(single ? { seatIndex: 0 } : {}),
        });
        if (!("members" in page)) throw new Error("Expected a wave page");
        assert.equal(page.status, "settled");
        assert.equal(page.counts?.pending, 0);
        assert.equal(page.counts?.completed, 1);
        assert.equal(page.members[0]?.status, "completed");
        assert.equal(page.members[0]?.task?.status, "completed");
      }),
  );

  it.effect("only reserves the final notice when the last seat is the first failure", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("final-failure");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "two", "first_failure_or_all", 2),
      );
      const waveId = wave!.waveId;
      yield* finish(childId(yield* launch(parent.threadId, waveId, 0)));
      yield* finish(childId(yield* launch(parent.threadId, waveId, 1)), "failed");
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      const cohort = runs.find((run) => run.id === parent.runId)?.delegatedCompletion;
      assert.equal(cohort?.delivery?.waveNotice?.id, `${waveId}:final`);
      assert.isEmpty(cohort?.pendingWaveNotices ?? []);
    }),
  );

  it.effect(
    "reserves one early failure and queues one final notice across competing completion reactions",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed("early-failure");
        const { wave } = yield* orchestrator.dispatch(
          request(parent, "two", "first_failure_or_all", 2),
        );
        const waveId = wave!.waveId;
        const first = childId(yield* launch(parent.threadId, waveId, 0));
        const second = childId(yield* launch(parent.threadId, waveId, 1));
        yield* finish(first, "interrupted");
        yield* Effect.all([orchestrator.recoverDelegatedTask(first), finish(second, "failed")], {
          concurrency: "unbounded",
        });
        const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        const cohort = runs.find((run) => run.id === parent.runId)?.delegatedCompletion;
        assert.equal(cohort?.delivery?.waveNotice?.id, `${waveId}:0`);
        assert.include(cohort?.delivery?.waveNotice?.text, "interrupted");
        assert.deepEqual(
          cohort?.pendingWaveNotices?.map(({ id }) => id),
          [`${waveId}:final`],
        );
        yield* deliver(runs.find((run) => run.id === parent.runId)!);
        const updated = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        yield* deliver(updated.runs.find((run) => run.id === parent.runId)!);
        const { messages } = yield* orchestrator.getThreadRecords(parent.threadId, ["messages"]);
        assert.deepEqual(
          messages
            .toSorted(
              (left, right) =>
                (left.delegatedCompletion?.generation ?? 0) -
                (right.delegatedCompletion?.generation ?? 0),
            )
            .flatMap((message) => message.delegatedCompletion?.waveNoticeId ?? []),
          [`${waveId}:0`, `${waveId}:final`],
        );
      }),
  );

  it.effect("counts an interruption once when cancellation races provider completion", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("cancel-race");
      const { wave } = yield* orchestrator.dispatch(request(parent, "cancel", "all_settled", 1));
      const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
      const [member] = yield* sink.waves!.memberDetails(wave!.waveId);
      const locked = yield* Deferred.make<void>();
      const completeRecorded = yield* Deferred.make<void>();
      const cancelling = yield* Effect.forkScoped(
        orchestrator.cancelDelegatedTask({
          parentThreadId: parent.threadId,
          taskId: member!.task_id!,
          command: {
            type: "thread.stop",
            commandId: CommandId.make("command:cancel-race:stop"),
            threadId: child,
          },
          stopDescendants: () =>
            Deferred.succeed(locked, undefined).pipe(
              Effect.andThen(Deferred.await(completeRecorded)),
            ),
        }),
      );
      yield* Deferred.await(locked);
      const completing = yield* Effect.forkScoped(finish(child, "completed", completeRecorded));
      yield* Fiber.join(cancelling);
      yield* Fiber.join(completing);
      const persisted = yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId });
      assert.equal(persisted?.settled_members, 1);
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(wave!.waveId)).map((seat) => seat.status),
        ["interrupted"],
      );
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      assert.equal(runs[0]?.delegatedCompletion?.nextGeneration, 2);
    }),
  );

  it.effect("holds a seat while its child has a committed nested wave", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("descendants");
      const outerRequest = request(parent, "outer", "all_settled", 2, 1);
      const outputSchema = { type: ["object", "null"] };
      const { wave: outer } = yield* orchestrator.dispatch({
        ...outerRequest,
        manifest: {
          ...outerRequest.manifest,
          seats: outerRequest.manifest.seats.map((seat) => ({ ...seat, outputSchema })),
        },
      });
      const child = childId(yield* launch(parent.threadId, outer!.waveId, 0));
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const { id: runId, rootNodeId, delegatedTaskId } = runs[0]!;
      assert.isDefined(delegatedTaskId);
      assert.deepEqual(runs[0]?.outputSchema, outputSchema);
      yield* orchestrator.dispatch({
        type: "run.output.submit",
        commandId: CommandId.make("command:outer:initial-output"),
        threadId: child,
        runId,
        value: null,
      });
      const { wave: inner } = yield* orchestrator.dispatch(
        request(
          {
            threadId: child,
            runId,
            rootNodeId: rootNodeId!,
          },
          "inner",
          "all_settled",
          1,
        ),
      );
      yield* finish(child);
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child));
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(outer!.waveId)).map((member) => member.status),
        ["running", "queued"],
      );
      const grandchild = childId(yield* launch(child, inner!.waveId, 0));
      yield* finish(grandchild);
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: runId });
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child));
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(outer!.waveId)).map((member) => member.status),
        ["running", "queued"],
      );
      const source = yield* orchestrator.getThreadRecords(child, ["runs"]);
      yield* deliver(source.runs[0]!, false);
      const afterDelivery = yield* orchestrator.getThreadRecords(child, ["runs"]);
      assert.lengthOf(afterDelivery.runs, 2);
      const wake = afterDelivery.runs.at(-1)!;
      assert.equal(wake.delegatedTaskId, delegatedTaskId);
      assert.deepEqual(wake.outputSchema, outputSchema);
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child));
      yield* sink.write({
        events: [
          events.runUpdated({
            id: "event:inner-wave-report-start",
            threadId: child,
            runId: wake.id,
            occurredAt: yield* DateTime.now,
            payload: { ...wake, status: "running", startedAt: yield* DateTime.now },
          }),
          events.messageUpdated({
            id: "event:inner-wave-report-response",
            runId: wake.id,
            occurredAt: yield* DateTime.now,
            payload: messageFixture({
              id: MessageId.make("message:inner-wave-report-response"),
              threadId: child,
              runId: wake.id,
              nodeId: wake.rootNodeId,
              role: "assistant",
              createdBy: "agent",
              creationSource: "provider",
              text: "The inner wave found two issues.",
              createdAt: yield* DateTime.now,
            }),
          }),
        ],
      });
      const verdict = { verdict: "approve", summary: "Two minor issues", minorsCount: 2 } as const;
      yield* orchestrator.dispatch({
        type: "run.output.submit",
        commandId: CommandId.make("command:outer:wake-output"),
        threadId: child,
        runId: wake.id,
        value: verdict,
      });
      yield* finish(child);
      assert.isFalse(yield* orchestrator.delegatedTaskResultPending(child));
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(outer!.waveId)).map((member) => member.status),
        ["completed", "scheduled"],
      );
      const before = yield* orchestrator.getThreadRecords(parent.threadId, [
        "subagents",
        "turnItems",
      ]);
      const accepted = { status: "accepted", sourceRunId: wake.id, value: verdict } as const;
      assert.equal(before.subagents[0]?.result, "The inner wave found two issues.");
      assert.deepEqual(before.subagents[0]?.structuredResult, accepted);
      const item = before.turnItems.find((item) => item.type === "subagent");
      assert.deepEqual(item?.structuredVerdict, verdict);
      const secondChild = childId(yield* launch(parent.threadId, outer!.waveId, 1));
      yield* finish(secondChild);
      const after = yield* orchestrator.getThreadRecords(parent.threadId, ["runs", "subagents"]);
      assert.deepEqual(after.subagents[1]?.structuredResult, {
        status: "missing",
        sourceRunId: null,
      });
      const wakeText = after.runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text ?? "";
      assert.include(wakeText, JSON.stringify(accepted));
      assert.include(wakeText, '"structuredResult":{"status":"missing","sourceRunId":null}');
    }),
  );

  it.effect("replays a queued seat after process loss and launches it after its parent ended", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recoveryService = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("restart");
      const { wave } = yield* orchestrator.dispatch(request(parent, "serial", "all_settled", 2, 1));
      const waveId = wave!.waveId;
      const first = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(parent.threadId);
      yield* finish(first);
      yield* sql`
        UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost-worker'
        WHERE effect_id = ${`effect:${waveId}:seat:1`}
      `;
      const recovery = yield* recoveryService.recover;
      assert.equal(recovery.requeuedEffects, 1);
      const second = childId(yield* launch(parent.threadId, waveId, 1));
      yield* finish(second);
      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.deepEqual(
        projection.subagents.map((task) => task.completionWake),
        ["wave_barrier", "wave_barrier"],
      );
      assert.include(
        projection.runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text,
        "settled (2 members)",
      );
      yield* deliver(projection.runs[0]!);
      const { turnItems } = yield* orchestrator.getThreadRecords(parent.threadId, ["turnItems"]);
      const notifications = turnItems.filter((item) => item.type === "notification");
      assert.lengthOf(notifications, 1);
      assert.equal(notifications[0]?.outcome, "completed");
      assert.equal(notifications[0]?.summary, "2 delegated tasks finished: Reviewer 1, Reviewer 2");
    }),
  );

  it.effect(
    "names the batch cleanup call in the final wave notice when a seat holds a worktree",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed("cleanup-hint");
        const { wave } = yield* orchestrator.dispatch(request(parent, "hint", "all_settled", 1));
        const waveId = wave!.waveId;
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        yield* finish(parent.threadId);
        const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
        const run = runs.at(-1)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              type: "run.workspace-artifact.updated",
              id: EventId.make("event:cleanup-hint-workspace"),
              threadId: child,
              runId: run.id,
              occurredAt: now,
              payload: {
                runId: run.id,
                workspace: {
                  status: "ready",
                  branch: "hbt/child/hint",
                  worktreePath: "/worktrees/hint",
                  baseCommitSha: "a".repeat(40),
                  headCommitSha: "b".repeat(40),
                  commitCount: 1,
                  dirtyFileCount: 0,
                  diffStat: "0 files",
                },
              },
            },
          ],
        });
        yield* finish(child);
        const projection = yield* orchestrator.getThreadProjection(parent.threadId);
        const notice = projection.runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text ?? "";
        assert.include(notice, "1 settled seat still holds worktrees.");
        assert.include(notice, waveId);
      }),
  );

  it.effect(
    "resends an unaccepted wave wake with its original message after runtime recovery",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const parent = yield* seed("wake-recovery");
        const { wave } = yield* orchestrator.dispatch(request(parent, "notice", "all_settled", 1));
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        yield* finish(parent.threadId);
        yield* finish(child);
        const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        const messageId = yield* deliver(
          runs.find((run) => run.id === parent.runId)!,
          false,
        );
        const wake = (yield* orchestrator.getThreadRecords(parent.threadId, ["runs"])).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
        assert.equal(wake.status, "starting");
        yield* recovery.recover;
        yield* orchestrator.recoverDelegatedTasks;
        const projection = yield* orchestrator.getThreadProjection(parent.threadId);
        assert.equal(projection.runs.find((run) => run.id === wake.id)?.status, "starting");
        assert.lengthOf(
          projection.messages.filter(
            (message) => message.delegatedCompletion?.waveNoticeId !== undefined,
          ),
          1,
        );
        const effects = yield* outbox.listByCommandId(
          CommandId.make(`command:restart-resend:${wake.id}`),
        );
        assert.deepEqual(
          effects.map((effect) => [effect.status, effect.request.type]),
          [["pending", "provider-turn.start"]],
        );
      }),
  );

  it.effect("cancels scheduled and unlaunched seats once when the parent stops", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("stop-seats");
      const { wave } = yield* orchestrator.dispatch(request(parent, "stop", "each", 3, 1));
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop-seats:stop"),
        threadId: parent.threadId,
      });
      yield* launch(parent.threadId, wave!.waveId, 0);
      const durable = yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId });
      assert.equal(durable?.settled_members, 3);
      assert.equal(durable?.status, "settled");
    }),
  );

  it.effect("surfaces a live wave question for the parent while the member is unfinished", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const hub = yield* SubagentActivityHub.SubagentActivityHub;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("question");
      const { wave } = yield* orchestrator.dispatch(request(parent, "ask", "all_settled", 1));
      const launched = yield* launch(parent.threadId, wave!.waveId, 0);
      const child = childId(launched);
      for (const { event } of launched.storedEvents) yield* hub.ingestDomainEvent(event);
      const run = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs[0]!;
      const now = yield* DateTime.now;
      const id = RuntimeRequestId.make("request:wave-question");
      yield* hub.ingestDomainEvent({
        id: EventId.make("event:wave-question"),
        type: "runtime-request.updated",
        threadId: child,
        runId: run.id,
        occurredAt: now,
        payload: {
          id,
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("session:wave-question"),
          },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const [entry] = yield* hub.getSnapshot({ parentThreadId: parent.threadId });
      assert.deepEqual(
        entry?.pendingActions.map((action) => [action.requestId, action.audience]),
        [[id, "parent"]],
      );
      assert.equal(
        (yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId }))?.settled_members,
        0,
      );
    }),
  );

  it.effect.each(["open", "settled"] as const)(
    "answers a message-based question when the delegated task is %s",
    (taskState) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed(`answer-${taskState}`);
        const waveRequest = request(parent, "ask", "all_settled", 1);
        const outputSchema = { type: "string", enum: ["blue"] };
        const { wave } = yield* orchestrator.dispatch({
          ...waveRequest,
          manifest: {
            ...waveRequest.manifest,
            seats: waveRequest.manifest.seats.map((seat) => ({ ...seat, outputSchema })),
          },
        });
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const records = orchestrator.getThreadRecords(child, ["runs"]);
        const source = (yield* records).runs[0]!;
        assert.isDefined(source.delegatedTaskId);
        if (taskState === "settled") yield* finish(child);
        const now = yield* DateTime.now;
        const nodeId = NodeId.make(`node:question-${taskState}`);
        const id = RuntimeRequestId.make(`request:answer-${taskState}`);
        const scope = { threadId: child, runId: source.id, nodeId, occurredAt: now };
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make(`event:${id}:request`),
              type: "runtime-request.updated",
              payload: {
                id,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              ...scope,
              id: EventId.make(`event:${id}:item`),
              type: "turn-item.updated",
              payload: turnItemFixture({
                id: TurnItemId.make(`item:${id}`),
                type: "user_input_request",
                threadId: child,
                runId: source.id,
                nodeId,
                ordinal: 0,
                status: "waiting",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                requestId: id,
                questions: [
                  { id: "color", header: "Color", question: "Which color?", options: [] },
                ],
              }),
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`command:${id}:answer`),
          threadId: child,
          requestId: id,
          answers: { color: "blue" },
        });
        const answer = (yield* records).runs.find(
          (run) => run.userMessageId === MessageId.make(`async-answer:${id}`),
        )!;
        if (taskState === "settled") {
          assert.isDefined(answer.delegatedTaskId);
          assert.notEqual(answer.delegatedTaskId, source.delegatedTaskId);
          assert.isUndefined(answer.outputSchema);
          return;
        }
        assert.equal(answer.status, "queued");
        assert.equal(answer.delegatedTaskId, source.delegatedTaskId);
        assert.deepEqual(answer.outputSchema, outputSchema);
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make(`event:${id}:source-completed`),
              type: "run.updated",
              payload: { ...source, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTask(child, { completedRunId: source.id });
        assert.equal((yield* orchestrator.getThreadShell(child))?.activeRunId, answer.id);

        yield* Effect.gen(function* () {
          const toolkit = yield* ThreadToolkit;
          const result = yield* toolkit.handle("hobotnica_submit_output", { json: '"blue"' });
          yield* Stream.runDrain(result);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              McpToolAccess.HandlersLayer.layer(ThreadMcpHandlers.layer),
              ThreadManagementServiceTestkit.layer.pipe(Layer.provide(CommandReceiptStore.layer)),
              NodeCrypto.layer,
            ),
          ),
          Effect.provideService(McpInvocationContext, mcpScope(child)),
        );
        assert.equal(
          (yield* records).runs.find((run) => run.id === answer.id)?.output?.value,
          "blue",
        );
      }),
  );

  it.effect.each(["runtime", "interaction", "provider"] as const)(
    "settles a queued seat refused by the parent's current %s settings",
    (kind) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const settings = yield* ServerSettings.ServerSettingsService;
        const parent = yield* seed(`changed-${kind}`);
        const { wave } = yield* orchestrator.dispatch(
          request(parent, "queued", "all_settled", 2, 1),
        );
        const waveId = wave!.waveId;
        const first = childId(yield* launch(parent.threadId, waveId, 0));
        const { thread } = yield* orchestrator.getThreadRecords(parent.threadId, []);
        if (kind === "provider") {
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [thread.projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
            },
          });
        } else {
          const command =
            kind === "runtime"
              ? ({ type: "thread.runtime-mode.set", runtimeMode: "approval-required" } as const)
              : ({ type: "thread.interaction-mode.set", interactionMode: "plan" } as const);
          yield* orchestrator.dispatch({
            ...command,
            commandId: CommandId.make(`command:changed-${kind}:mode`),
            threadId: parent.threadId,
          });
        }
        yield* finish(first);
        yield* launch(parent.threadId, waveId, 1, false);
        if (kind === "provider") {
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [thread.projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
            },
          });
        }
        assert.deepEqual(
          (yield* sink.waves!.memberDetails(waveId)).map(({ status, thread_id }) => [
            status,
            thread_id,
          ]),
          [
            ["completed", first],
            ["failed", null],
          ],
        );
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.status, "settled");
        const run = yield* (yield* ProjectionStore.ProjectionStoreV2).getRun(
          parent.threadId,
          parent.runId,
        );
        assert.include(
          run?.delegatedCompletion?.delivery?.waveNotice?.text,
          '"label":"Reviewer 2","status":"failed"',
        );
        const reason =
          kind === "provider"
            ? "The provider for this project is disabled."
            : "A wave seat exceeds the parent thread's current mode.";
        assert.include(run?.delegatedCompletion?.delivery?.waveNotice?.text, reason);
        const page = yield* (yield* statusReader(orchestrator, parent.threadId))({ waveId });
        if (!("members" in page)) throw new Error("Expected a wave page");
        assert.deepEqual(page.members[1], {
          seatIndex: 1,
          label: "Reviewer 2",
          status: "failed",
          launchFailureReason: reason,
          task: null,
        });
      }),
  );

  it.effect.each(["unavailable provider", "infrastructure failure", "no recorded reason"] as const)(
    "wakes on the first failure with why its seat did not launch (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const parent = yield* seed(`launch-reason-${scenario.replaceAll(" ", "-")}`);
        const command = request(parent, "reasons", "first_failure_or_all", 2);
        const missing = ProviderInstanceId.make("codex_missing");
        // Enabled in settings, but no adapter is registered for it.
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [missing]: { driver: ProviderDriverKind.make("codex"), enabled: true },
          },
        });
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: command.manifest.seats.map((seat, index) =>
              scenario === "unavailable provider" && index === 0
                ? { ...seat, modelSelection: { ...seat.modelSelection, instanceId: missing } }
                : seat,
            ),
          },
        });
        const waveId = wave!.waveId;
        let summary = "Seat did not launch.";
        if (scenario === "no recorded reason") {
          // A seat settled before reasons were recorded.
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:launch-reason:old"),
                type: "wave.member.settled",
                threadId: parent.threadId,
                runId: parent.runId,
                occurredAt: yield* DateTime.now,
                payload: { waveId, seatIndex: 0, status: "failed" },
              },
            ],
          });
        } else {
          if (scenario === "infrastructure failure") {
            yield* sql`
              CREATE TRIGGER fail_seat_launch BEFORE UPDATE ON orchestration_v2_projection_wave_members
              WHEN NEW.status = 'running' BEGIN SELECT RAISE(ABORT, 'secret /path'); END
            `;
            assert.isTrue(Exit.isFailure(yield* Effect.exit(launch(parent.threadId, waveId, 0))));
            yield* sql`DROP TRIGGER fail_seat_launch`;
            yield* orchestrator.dispatch({
              type: "wave.member.launch",
              commandId: CommandId.make(`${WaveCoordinator.waveSeatCommandId(waveId, 0)}:failed`),
              parentThreadId: parent.threadId,
              waveId,
              seatIndex: 0,
              launchFailed: true,
            });
            summary = "Every launch attempt failed. The server log has the cause.";
          } else {
            yield* launch(parent.threadId, waveId, 0);
            summary = "Provider codex_missing is unavailable.";
          }
          const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
          const notice = runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text ?? "";
          assert.include(notice, "reported its first failure");
          assert.equal(JSON.parse(notice.split("\n")[1]!).summary, summary);
        }
        yield* finish(childId(yield* launch(parent.threadId, waveId, 1)));
        const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        const cohort = runs[0]?.delegatedCompletion;
        const final = [cohort?.delivery?.waveNotice, ...(cohort?.pendingWaveNotices ?? [])].find(
          (notice) => notice?.id === `${waveId}:final`,
        );
        const [seat] = final!.text
          .split("\n")
          .slice(1)
          .map((line) => JSON.parse(line));
        assert.deepInclude(seat, { label: "Reviewer 1", status: "failed", summary });
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it("bounds a launch failure reason to one line", () => {
    const reason = WaveCoordinator.boundLaunchFailureReason(
      `first\n\tsecond\u0000\u202e ${"é".repeat(300)}`,
    );
    assert.isTrue(reason?.startsWith("first second é"));
    assert.isAtMost(Buffer.byteLength(reason ?? "", "utf8"), 240);
    assert.isNull(WaveCoordinator.boundLaunchFailureReason(" \n\u0000\u200b"));
  });

  it.effect("settles a rejected final launch attempt before retiring its outbox effect", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("exhausted-launch");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "rejected", "all_settled", 2, 1),
      );
      const waveId = wave!.waveId;
      const launchId = `effect:${waveId}:seat:0`;
      yield* sql`
        UPDATE orchestration_v2_effect_outbox
        SET status = 'succeeded'
        WHERE thread_id = ${parent.threadId} AND effect_id != ${launchId}
      `;
      yield* sql`
        UPDATE orchestration_v2_effect_outbox SET attempt_count = 4 WHERE effect_id = ${launchId}
      `;
      yield* sink.commitRejectedCommand({
        commandId: WaveCoordinator.waveSeatCommandId(waveId, 0),
        threadId: parent.threadId,
        commandType: "wave.member.launch",
        rejectedAt: yield* DateTime.now,
        error: "Simulated final launch rejection",
      });
      assert.isTrue(yield* worker.runOnce());
      assert.equal(Option.getOrThrow(yield* outbox.get(launchId)).status, "failed");
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(waveId)).map(({ status }) => status),
        ["failed", "scheduled"],
      );
      yield* finish(childId(yield* launch(parent.threadId, waveId, 1)));
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      const notice = runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text ?? "";
      assert.include(notice, '"label":"Reviewer 1","status":"failed"');
      const [rejectedSeat] = notice
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        {
          seatIndex: rejectedSeat.seatIndex,
          taskId: rejectedSeat.taskId,
          status: rejectedSeat.status,
          summary: rejectedSeat.summary,
        },
        {
          seatIndex: 0,
          taskId: null,
          status: "failed",
          summary: "Simulated final launch rejection",
        },
      );
      assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 2);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("leaves the label key out of the final notice of a wave whose seats have none", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("unlabelled-wave");
      const command = request(parent, "unlabelled", "all_settled", 2);
      const { wave } = yield* orchestrator.dispatch({
        ...command,
        manifest: {
          ...command.manifest,
          seats: command.manifest.seats.map(
            ({ brief, modelSelection, runtimeMode, interactionMode }) => ({
              brief,
              modelSelection,
              runtimeMode,
              interactionMode,
            }),
          ),
        },
      });
      const waveId = wave!.waveId;
      for (const seatIndex of [0, 1]) {
        yield* finish(childId(yield* launch(parent.threadId, waveId, seatIndex)));
      }
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      const notice = runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text ?? "";
      const rows = notice
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        rows.map(({ seatIndex, status }) => [seatIndex, status]),
        [
          [0, "completed"],
          [1, "completed"],
        ],
      );
      for (const row of rows) {
        assert.isString(row.taskId);
        assert.notProperty(row, "label");
      }
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each(["pending", "running"] as const)(
    "retains a preparing seat across restart with its prepare effect %s",
    (beforeRestart) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const sql = yield* SqlClient.SqlClient;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const parent = yield* seed(`preparation-${beforeRestart}`);
        const command = request(parent, "worktree", "all_settled", 1);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: [
              {
                ...command.manifest.seats[0]!,
                workspaceStrategy: { type: "worktree", baseRef: "main" },
              },
            ],
          },
        });
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const effectId = `effect:${WaveCoordinator.waveSeatCommandId(wave!.waveId, 0)}:prepare`;
        const before = yield* orchestrator.getThreadRecords(child, ["runs"]);
        assert.equal(before.runs[0]?.status, "preparing");
        if (beforeRestart === "running") {
          yield* sql`
          UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost-worker'
          WHERE effect_id = ${effectId}
        `;
          yield* orchestrator.dispatch({
            type: "prepared-run.progress",
            commandId: CommandId.make("preparation-was-forked"),
            threadId: child,
            runId: before.runs[0]!.id,
            phase: "worktree",
          });
        }
        yield* recovery.recover;
        const recorded = Option.getOrThrow(yield* outbox.get(effectId));
        assert.equal(recorded.status, "pending");
        assert.deepEqual(recorded.request, {
          type: "run.workspace.prepare",
          runId: before.runs[0]!.id,
        });
        const after = yield* orchestrator.getThreadRecords(child, ["runs"]);
        assert.equal(after.runs[0]?.status, "preparing");
        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make(`release-${beforeRestart}`),
          threadId: child,
          runId: after.runs[0]!.id,
        });
        yield* finish(child);
        const sink = yield* EventSink.EventSinkV2;
        assert.equal(
          (yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId }))?.status,
          "settled",
        );
      }),
  );

  it.effect("counts a worktree preparation failure once and admits the next scheduled seat", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("failed-launch");
      const command = request(parent, "prepare", "all_settled", 2, 1);
      const [first, second] = command.manifest.seats;
      const { wave } = yield* orchestrator.dispatch({
        ...command,
        manifest: {
          ...command.manifest,
          seats: [{ ...first!, workspaceStrategy: { type: "worktree", baseRef: "HEAD" } }, second!],
        },
      });
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const runId = runs[0]!.id;
      const failPreparation = {
        type: "prepared-run.fail" as const,
        commandId: CommandId.make("command:failed-launch:prepare-fail"),
        threadId: child,
        runId,
        failure: {
          class: "unknown" as const,
          message: "Worktree unavailable",
          code: null,
          retryable: false,
        },
      };
      yield* orchestrator.dispatch(failPreparation);
      yield* orchestrator.dispatch(failPreparation);
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: runId });
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(waveId)).map((member) => member.status),
        ["failed", "scheduled"],
      );
      yield* finish(childId(yield* launch(parent.threadId, waveId, 1)));
      assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 2);
    }),
  );

  it.effect("purges the child brief and removes the wave manifest when the parent is deleted", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("wave-purge");
      const { wave } = yield* orchestrator.dispatch(request(parent, "purge", "all_settled", 2, 1));
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(child);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:wave-purge:delete-child"),
        threadId: child,
      });
      yield* maintenance.purgeDeletedThread(child);
      const [first, second] = yield* sink.waves!.memberDetails(waveId);
      assert.isNull(first?.resolved_brief);
      assert.isNull(first?.thread_id);
      assert.isString(second?.resolved_brief);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:wave-purge:delete-parent"),
        threadId: parent.threadId,
      });
      yield* maintenance.purgeDeletedThread(parent.threadId);
      assert.isUndefined(yield* sink.waves!.find(parent.threadId, { waveId }));
      assert.isEmpty(yield* sink.waves!.memberDetails(waveId));
    }),
  );

  it.effect(
    "keeps two explicit waves and an ordinary sibling distinct on both telemetry paths",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const hub = yield* SubagentActivityHub.SubagentActivityHub;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const parent = yield* seed("fleet-parity");
        const one = yield* orchestrator.dispatch(request(parent, "one", "each", 1));
        const two = yield* orchestrator.dispatch(request(parent, "two", "each", 1));
        const first = yield* launch(parent.threadId, one.wave!.waveId, 0);
        const second = yield* launch(parent.threadId, two.wave!.waveId, 0);
        const sibling = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("command:fleet-parity:sibling"),
          createdBy: "agent",
          creationSource: "mcp",
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          modelSelection,
          task: "An ordinary sibling",
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        for (const { event } of [
          ...first.storedEvents,
          ...second.storedEvents,
          ...sibling.storedEvents,
        ]) {
          yield* hub.ingestDomainEvent(event);
        }
        const live = yield* hub.getSnapshot({ parentThreadId: parent.threadId });
        const reconnect = yield* projections.listThreadSubagentsPage({
          threadId: parent.threadId,
          limit: 10,
        });
        const membership = (
          entries: ReadonlyArray<
            Pick<OrchestrationV2Subagent, "rosterName" | "seatIndex"> & { waveId: string | null }
          >,
        ) =>
          entries
            .map(({ waveId, rosterName, seatIndex }) => [waveId, rosterName, seatIndex])
            .sort();
        assert.deepEqual(membership(live), membership(reconnect.subagents));
        assert.lengthOf(new Set(live.map((entry) => entry.waveId)), 3);
      }),
  );
});

it("keeps roster hints out of suppressed prompts and respects local replacements", () => {
  const local = {
    id: "review",
    name: "Local",
    keywords: ["council"],
    seats: [{ id: "seat", label: "Review" }],
  };
  const repo = { ...local, name: "Repo", keywords: ["audit"] };
  assert.equal(matchedRosterContext({ text: "audit" }, [local], [repo]), "");
  assert.equal(
    matchedRosterContext({ text: "council", suppressedRosterIds: ["review"] }, [local], [repo]),
    "",
  );
  assert.include(
    matchedRosterContext({ text: "council" }, [local], [repo]),
    "<hobotnica_matched_rosters>",
  );
});

it("bounds the serialized roster hint and rejects invalid roster contracts", () => {
  const decode = Schema.decodeUnknownSync(TeamRoster);
  const roster = {
    id: "review",
    name: "Review",
    keywords: ["review"],
    seats: [{ id: "seat", label: "Reviewer" }],
  };
  const repo = Array.from({ length: 12 }, (_, index) =>
    decode({ ...roster, id: `review-${index}-`.padEnd(64, "a"), keywords: [`review${index}`] }),
  );
  const hint = matchedRosterContext(
    { text: repo.map(({ keywords }) => keywords[0]).join(" ") },
    [],
    repo,
  );
  assert.include(hint, repo[0]!.id);
  assert.notInclude(hint, repo.at(-1)!.id);
  assert.isAtMost(new TextEncoder().encode(hint).length, 600);
  assert.isTrue(hint.endsWith("</hobotnica_matched_rosters>"));
  for (const id of ["", "a".repeat(65), "</hobotnica_matched_rosters>"]) {
    assert.throws(() => decode({ ...roster, id }));
  }
  assert.throws(() => decode({ ...roster, name: "a".repeat(101) }));
  assert.throws(() =>
    decode({ ...roster, seats: [{ ...roster.seats[0], count: 100 }, roster.seats[0]] }),
  );
  assert.doesNotThrow(() => decode({ ...roster, seats: [{ ...roster.seats[0], count: 100 }] }));
  assert.doesNotThrow(() => decode({ ...roster, seats: [{ id: "seat-1", count: 2 }] }));
});

it("validates the mutually exclusive wave inputs at the MCP schema boundary", () => {
  const decode = Schema.decodeUnknownSync(OrchestratorMcpDelegateWaveInput);
  const key = { clientRequestId: "request" };
  assert.doesNotThrow(() => decode({ ...key, tasks: [{ task: "Review" }] }));
  assert.doesNotThrow(() => decode({ ...key, roster: "review", brief: "Review" }));
  assert.doesNotThrow(() => decode({ ...key, roster: "review", seatBriefs: ["Review"] }));
  assert.doesNotThrow(() =>
    decode({
      ...key,
      roster: "review",
      tasks: [{ task: "Review", title: "Auth audit", role: "review" }],
    }),
  );
  assert.throws(() => decode({ ...key, roster: "review" }));
  assert.throws(() =>
    decode({ ...key, roster: "review", brief: "Review", tasks: [{ task: "Review" }] }),
  );
  assert.throws(() =>
    decode({ ...key, roster: "review", seatBriefs: ["Review"], tasks: [{ task: "Review" }] }),
  );
  assert.throws(() => decode({ ...key, roster: "review", seatBriefs: [] }));
  assert.throws(() => decode({ ...key, roster: "review", brief: "Review", maxParallel: 0 }));
  assert.equal(decode({ ...key, tasks: [{ task: "Review" }] }).maxAutoContinuations ?? 0, 0);
  assert.equal(
    decode({ ...key, tasks: [{ task: "Review" }], maxAutoContinuations: 2 }).maxAutoContinuations,
    2,
  );
  assert.throws(() => decode({ ...key, tasks: [{ task: "Review" }], maxAutoContinuations: 3 }));
  // The seat ceiling lives in the service, so the advertised schema stays inside its byte budget.
  assert.doesNotThrow(() =>
    decode({ ...key, tasks: Array.from({ length: 101 }, () => ({ task: "Review" })) }),
  );
  // Synthesis seats were removed, so a stale client's field is dropped, not admitted.
  assert.notProperty(
    decode({
      ...key,
      tasks: [{ task: "Review" }],
      synthesis: { task: "Summarize", startPolicy: "all_succeeded" },
    }),
    "synthesis",
  );
});

it.effect(
  "routes WaveCoordinator reads to the reader connection while a writer holds the database",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), "wave-reader.sqlite");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const waves = yield* WaveCoordinator.make;
        const threadId = ThreadId.make("thread:wave-reader");

        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const writer = yield* sql
          .withTransaction(
            sql`SELECT 1`.pipe(
              Effect.andThen(Deferred.succeed(held, undefined)),
              Effect.andThen(Deferred.await(release)),
            ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(held);

        const spans: Array<Tracer.Span> = [];
        const observe: Statement.Transformer = (statement, _sql, _fiber, span) => {
          const [query] = statement.compile();
          if (/orchestration_v2_projection_wave/.test(query)) {
            spans.push(span);
          }
          return Effect.succeed(statement);
        };

        yield* Effect.gen(function* () {
          assert.isUndefined(yield* waves.find(threadId, { waveId: "wave:missing" }));
          assert.deepEqual(yield* waves.active(threadId), []);
          assert.isFalse(yield* waves.hasOutstanding(threadId));
          assert.deepEqual(yield* waves.members("wave:missing"), []);
          assert.isUndefined(yield* waves.seat("wave:missing", 0));
        }).pipe(
          Effect.provideService(Statement.CurrentTransformer, observe),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
        );

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(writer);

        assert.equal(spans.length, 5);
        assert.isTrue(spans.every((span) => span.attributes.get("db.connection") === "reader"));
      }).pipe(Effect.provide(SqlitePersistence.layerFromPath(filename)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
