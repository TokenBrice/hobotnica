import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
} from "@hobotnica/provider-acp/server/adapter";
import { checkpointWorkspace } from "@hobotnica/provider-testing/replayWorkspace";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ACP_TEST_DRIVER,
  bundledMockAgentPath,
  layerTest,
  makeMockRuntime,
  useBundledAcpAgents,
} from "./Adapters/AcpAdapterV2.testkit.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventStoreTestkit from "./EventStore.testkit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadManagementServiceTestkit from "./ThreadManagementService.testkit.ts";
import { commands } from "./testkit/OrchestrationBuilders.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

type Update = EffectAcpSchema.SessionUpdate;
type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];

const ROOT = "mock-session-1";
const CHILD = "worker-session";
const instanceId = ProviderInstanceId.make("acp-command-output");
const threadId = ThreadId.make("thread:acp-command-output");

const tool = (toolCallId: string, kind: "execute" | "other"): Update => ({
  sessionUpdate: "tool_call",
  toolCallId,
  title: toolCallId,
  kind,
  status: "in_progress",
});
const chunk = (toolCallId: string, text: string): Update => ({
  sessionUpdate: "tool_call_content_chunk",
  toolCallId,
  content: { type: "content", content: { type: "text", text } },
});
const completed = (toolCallId: string): Update => ({
  sessionUpdate: "tool_call_update",
  toolCallId,
  status: "completed",
});

type Emit = (sessionId: string, ...updates: ReadonlyArray<Update>) => Effect.Effect<void>;

/** Runs one turn of a pooled ACP session through the whole orchestrator, up to its first output. */
const withRunningTurn = <A, E>(
  onPrompt: (emit: Emit) => ReturnType<Runtime["prompt"]>,
  test: Effect.Effect<
    A,
    E,
    | Orchestrator.OrchestratorV2
    | ProviderSessionManager.ProviderSessionManagerV2
    | RunExecutionService.RunExecutionServiceV2
    | ThreadManagementService.ThreadManagementService
  >,
) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("acp-command-output");
    let notify: Parameters<Runtime["handleSessionUpdate"]>[0] = () => Effect.void;
    const emit: Emit = (sessionId, ...updates) =>
      Effect.forEach(updates, (update) => notify({ sessionId, update }), { discard: true }).pipe(
        Effect.orDie,
      );
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        extractSubagentUpdate: (toolCall) =>
          toolCall.toolCallId !== "worker"
            ? undefined
            : {
                nativeTaskId: "worker",
                prompt: "Work",
                title: "Worker",
                model: null,
                status: toolCall.status === "completed" ? "completed" : "running",
                childSessionId: CHILD,
                result: null,
              },
        makeRuntime: makeMockRuntime({
          childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          mockAgentPath: yield* bundledMockAgentPath,
          wrapRuntime: (runtime) => ({
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                notify = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            prompt: (_payload, options) =>
              (options?.dispatched === undefined
                ? Effect.void
                : Deferred.succeed(options.dispatched, undefined)
              ).pipe(Effect.andThen(onPrompt(emit))),
          }),
        }),
      },
    });
    const layerDatabase = SqliteTestkit.layerMemory;
    const layerLive = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          layerDatabase,
          EventStoreTestkit.layer.pipe(Layer.provide(layerDatabase)),
          EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "acp-command-output" },
            ProviderAdapterRegistryTestkit.layerFromAdapters([adapter]),
            { databaseLayer: layerDatabase, runEffectWorker: false },
          ),
        ),
      ),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    );
    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:acp-command-output"),
          title: "ACP command output",
          modelSelection: { instanceId, model: "default" },
          worktreePath: cwd,
        }),
      );
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("send"),
          threadId,
          messageId: MessageId.make("message:send"),
          text: "Build it",
        }),
      );
      yield* worker.drain();
      yield* Fiber.join(running);
      return yield* test;
    }).pipe(Effect.provide(layerLive));
  }).pipe(Effect.provide(layerTest));

const row = (items: ReadonlyArray<OrchestrationV2TurnItem>, nativeId: string) =>
  items.find((item) => item.nativeItemRef?.nativeId?.endsWith(nativeId) === true);

const childThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { subagents } = yield* orchestrator.getThreadProjection(threadId);
  const childThreadId = subagents[0]?.childThreadId;
  assert.isOk(childThreadId);
  return yield* orchestrator.getThreadProjection(childThreadId);
});

describe("ACP command output through the orchestrator", () => {
  useBundledAcpAgents();

  it.effect("Force stop stores streamed and held output of a session whose process lives on", () =>
    Effect.gen(function* () {
      const printed = yield* Deferred.make<void>();
      yield* withRunningTurn(
        (emit) =>
          emit(
            ROOT,
            tool("worker", "other"),
            tool("build", "execute"),
            chunk("build", "one\n"),
            chunk("build", "two\n"),
          ).pipe(
            Effect.andThen(
              emit(
                CHILD,
                tool("child-report", "other"),
                chunk("child-report", "x".repeat(16 * 1024)),
                chunk("child-report", "END"),
              ),
            ),
            Effect.andThen(Deferred.succeed(printed, undefined)),
            Effect.andThen(Effect.never),
          ),
        Effect.gen(function* () {
          yield* Deferred.await(printed);
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { outcome } = yield* threads.forceStopThread({ threadId });
          assert.notEqual(outcome, "killed");
          const { runs, turnItems } = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(runs[0]?.status, "interrupted");
          const build = row(turnItems, "build");
          assert.equal(build?.type === "command_execution" ? build.output : null, "one\ntwo\n");
          assert.equal(build?.status, "interrupted");
          const report = row((yield* childThread).turnItems, ":tool:child-report");
          assert.include(JSON.stringify(report), "xEND");
        }),
      );
    }),
  );

  it.effect("stops ingesting a run whose child ended without completing its tool", () =>
    Effect.gen(function* () {
      const finish = yield* Deferred.make<void>();
      yield* withRunningTurn(
        (emit) =>
          Deferred.await(finish).pipe(
            Effect.andThen(emit(ROOT, tool("worker", "other"))),
            Effect.andThen(emit(CHILD, tool("child-open", "other"), chunk("child-open", "a"))),
            Effect.andThen(emit(ROOT, completed("worker"))),
            Effect.as({ stopReason: "end_turn" as const }),
          ),
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const ended = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) => event.type === "run.updated" && event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.succeed(finish, undefined);
          yield* Fiber.join(ended);
          const { providerThreads } = yield* orchestrator.getThreadProjection(threadId);
          const providerSessionId = providerThreads[0]?.providerSessionId;
          assert.isOk(providerSessionId);
          // Returns once the run's consumer reached the end of its events or closed.
          yield* sessions.flushOutput(providerSessionId);
          assert.deepEqual(yield* runExecution.liveProviderWork, []);
          assert.equal(
            row((yield* childThread).turnItems, ":tool:child-open")?.status,
            "completed",
          );
        }),
      );
    }),
  );
});
