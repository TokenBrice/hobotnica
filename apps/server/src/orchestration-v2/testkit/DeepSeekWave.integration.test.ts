import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  ThreadId,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import { DeepSeekDriver } from "@hobotnica/provider-deepseek/server";
import * as TestProviderHost from "@hobotnica/provider-testing/TestProviderHost";
import { checkpointWorkspace } from "@hobotnica/provider-testing/replayWorkspace";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as MessageHandlers from "../../mcp/toolkits/message/handlers.ts";
import { MessageToolkit } from "../../mcp/toolkits/message/tools.ts";
import { WorktreeToolkit } from "../../mcp/toolkits/worktree/tools.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { VerificationOracleService } from "../../vcs/VerificationOracleService.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";
import * as WaveCoordinator from "../WaveCoordinator.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("deepseek");
const modelSelection = { instanceId, model: "model-one" };
const parentId = ThreadId.make("deepseek-wave");
const dispatchMessage = (
  threadId: ThreadId,
  key: string,
  text: string,
  createdBy: "user" | "agent",
) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(key),
  messageId: MessageId.make(key),
  threadId,
  text,
  createdBy,
  creationSource: createdBy === "user" ? ("web" as const) : ("mcp" as const),
  attachments: [],
  dispatchMode: { type: "start_immediately" as const },
});

const waitForRun = Effect.fn("DeepSeekWave.waitForRun")(function* (
  threadId: ThreadId,
  ordinal: number,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const terminal = yield* orchestrator.streamStoredEvents.pipe(
    Stream.filterMap(({ event }) =>
      event.type === "run.updated" &&
      event.threadId === threadId &&
      event.payload.ordinal === ordinal &&
      (event.payload.status === "completed" ||
        event.payload.status === "failed" ||
        event.payload.status === "cancelled" ||
        event.payload.status === "interrupted")
        ? Result.succeed(event.payload)
        : Result.failVoid,
    ),
    Stream.runHead,
  );
  const run = Option.getOrThrow(terminal);
  assert.equal(
    run.status,
    "completed",
    JSON.stringify((yield* orchestrator.getThreadProjection(threadId)).turnItems),
  );
  return run;
});

const assertReadOnlyMcpGate = Effect.fn("DeepSeekWave.assertReadOnlyMcpGate")(
  function* (child: ThreadId, takeover?: Effect.Effect<void, Orchestrator.OrchestratorV2Error>) {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const registry = yield* McpSessionRegistry.__testing.make().pipe(
      Effect.provideService(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("wave-test")),
        getDescriptor: Effect.die("Unused in wave test"),
      }),
    );
    const parent = (yield* registry.issue({ threadId: parentId, providerInstanceId: instanceId }))
      .config.authorizationHeader;
    const issueChild = (workspaceAccess?: "read_only") =>
      registry
        .issue({
          threadId: child,
          providerInstanceId: instanceId,
          subagent: true,
          ...(workspaceAccess === undefined ? {} : { workspaceAccess }),
        })
        .pipe(Effect.map(({ config }) => config.authorizationHeader));
    const readOnly = yield* issueChild("read_only");
    const toolkit = Toolkit.make(
      WorktreeToolkit.tools.hobotnica_verify_gate,
      Tool.make("write_probe", {
        description: "Checks workspace write authority.",
        success: Schema.String,
        failure: OrchestratorMcpFailure,
        failureMode: "return",
        dependencies: [McpInvocationContext, ThreadManagementService.ThreadManagementService],
      }),
    );
    const gateReached = "Verification gate handler reached";
    const layerServer = McpHttpServer.layerMcpTransport(
      McpHttpServer.toolkitRegistration(
        toolkit,
        McpToolAccess.toLayer(toolkit, {
          hobotnica_verify_gate: McpToolAccess.writesEnvironment(() =>
            McpToolAccess.checkVerificationWrite.pipe(
              Effect.andThen(
                new OrchestratorMcpFailure({ code: "invalid_request", message: gateReached }),
              ),
            ),
          ),
          write_probe: McpToolAccess.writes(() => Effect.succeed("Write handler reached")),
        }),
      ).pipe(Layer.merge(McpHttpServer.toolkitRegistration(MessageToolkit, MessageHandlers.layer))),
    ).pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projections)),
      Layer.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: orchestrator.getThreadShell,
        }),
      ),
      Layer.provide(Layer.mock(VerificationOracleService)({})),
      Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
    );
    yield* HttpRouter.serve(layerServer, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.build,
    );
    const http = yield* HttpClient.HttpClient;
    const call = (authorization: string, name: string, args: object = {}) =>
      http
        .post("/mcp", {
          headers: {
            authorization,
            accept: "application/json, text/event-stream",
            "mcp-method": "tools/call",
            "mcp-name": name,
            "mcp-protocol-version": "2026-07-28",
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name,
                arguments: args,
                _meta: {
                  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                  "io.modelcontextprotocol/clientCapabilities": {},
                  "io.modelcontextprotocol/clientInfo": { name: "wave-test", version: "1" },
                },
              },
            }),
            "application/json",
          ),
        })
        .pipe(Effect.flatMap((response) => response.text));
    const rejected = yield* call(readOnly, "hobotnica_verify_gate", { gate: "check" });
    assert.notInclude(rejected, gateReached);
    assert.match(rejected, /not (available|found)|unknown tool|read-only/i);
    assert.include(yield* call(yield* issueChild(), "write_probe"), "read-only workspace access");
    if (takeover === undefined) {
      assert.include(yield* call(parent, "hobotnica_verify_gate", { gate: "check" }), gateReached);
      assert.include(yield* call(parent, "write_probe"), "Write handler reached");
      assert.include(
        yield* call(readOnly, "send_to_user", { message: "Review finding" }),
        "Review finding",
      );
    } else {
      yield* takeover;
      const writable = yield* issueChild();
      assert.include(yield* call(readOnly, "write_probe"), "read-only workspace access");
      assert.include(yield* call(writable, "write_probe"), "Write handler reached");
      assert.include(
        yield* call(writable, "hobotnica_verify_gate", { gate: "check" }),
        gateReached,
      );
    }
  },
  Effect.scoped,
  Effect.provide(NodeHttpServer.layerTest),
);

it.live(
  "shares a read-only wave pool, resumes history after restart, and moves a human takeover to a writable pool",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped();
      const workspace = yield* checkpointWorkspace("deepseek-wave");
      const home = path.join(temp, "dsh-home");
      const binary = path.join(temp, "mock-dsh");
      const fixture = new URL(
        "./server/testFixtures/dsh.mjs",
        import.meta.resolve("@hobotnica/provider-deepseek/server"),
      );
      yield* fs.copyFile(yield* path.fromFileUrl(fixture), binary);
      yield* fs.chmod(binary, 0o700);
      const config = {
        ...DeepSeekDriver.defaultConfig(),
        enabled: true,
        binaryPath: binary,
        dshHomePath: home,
      };
      const settings = ServerSettings.layerTest({
        continueThreadsAfterServerUpdate: false,
        providerInstances: {
          [instanceId]: { driver: DeepSeekDriver.driverKind, enabled: true, config },
        },
      });
      const takeoverOpening = yield* Deferred.make<void>();
      const finishTakeover = yield* Deferred.make<void>();
      const registry = ProviderAdapterRegistry.layerFromAdaptersEffect(
        DeepSeekDriver.create({
          instanceId,
          displayName: undefined,
          config,
          enabled: true,
          environment: [
            {
              name: ProviderInstanceEnvironmentVariableName.make("DEEPSEEK_API_KEY"),
              value: "fixture",
              sensitive: true,
            },
          ],
        }).pipe(
          Effect.map(({ orchestrationAdapter }) => [
            {
              ...orchestrationAdapter,
              openSession: (input) =>
                input.threadId !== parentId && input.runtimePolicy.workspaceAccess === undefined
                  ? Deferred.succeed(takeoverOpening, undefined).pipe(
                      Effect.andThen(Deferred.await(finishTakeover)),
                      Effect.andThen(orchestrationAdapter.openSession(input)),
                    )
                  : orchestrationAdapter.openSession(input),
            },
          ]),
        ),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            ModelManifest.layerTest,
            TestProviderHost.layer({ runBackgroundWork: false }),
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      );
      const database = SqlitePersistence.layerFromPath(path.join(temp, "state.sqlite")).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const scenario = { name: "deepseek-wave", runtimePolicyOverride: { cwd: workspace } };
      const options = {
        databaseLayer: database,
        serverSettingsLayer: settings,
        captureTurnCheckpoints: true,
      };
      const harness = (restarted: boolean) =>
        Layer.merge(
          ProviderReplayHarness.layerWithRegistry(scenario, registry, {
            ...options,
            runEffectWorker: restarted,
            recoverOnStartup: restarted,
          }),
          database,
        );

      const { child, native } = yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("deepseek-wave-parent"),
            threadId: parentId,
            projectId: ProjectId.make("deepseek-wave"),
            createdBy: "user",
            creationSource: "web",
            title: "Review parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            worktreePath: null,
            branch: null,
          });
          yield* orchestrator.dispatch(
            dispatchMessage(parentId, "parent-prompt", "Review this project", "user"),
          );
          const parentRun = (yield* orchestrator.getThreadRecords(parentId, ["runs"])).runs[0]!;
          const { wave } = yield* orchestrator.dispatch({
            type: "wave.request",
            commandId: CommandId.make("deepseek-review-wave"),
            parentThreadId: parentId,
            clientRequestId: "deepseek-review-wave",
            fingerprint: "deepseek-review-wave",
            manifest: {
              parentRunId: parentRun.id,
              parentNodeId: parentRun.rootNodeId!,
              rosterName: "Review",
              wakePolicy: "all_settled",
              maxParallel: 2,
              seats: ["First", "Second"].map((label) => ({
                label,
                brief: "Review the proposed changes",
                modelSelection,
                runtimeMode: "full-access" as const,
                interactionMode: "default" as const,
                workspaceAccess: "read_only" as const,
              })),
            },
          });
          const children = yield* Effect.forEach([0, 1], (seatIndex) =>
            orchestrator
              .dispatch({
                type: "wave.member.launch",
                commandId: WaveCoordinator.waveSeatCommandId(wave!.waveId, seatIndex),
                parentThreadId: parentId,
                waveId: wave!.waveId,
                seatIndex,
                finalAttempt: true,
              })
              .pipe(
                Effect.map(
                  ({ storedEvents }) =>
                    storedEvents.find(({ event }) => event.type === "thread.created")!.event
                      .threadId,
                ),
              ),
          );
          yield* assertReadOnlyMcpGate(children[0]!);
          yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
          const runs = yield* Effect.forEach(children, (threadId) => waitForRun(threadId, 1));
          const sql = yield* SqlClient.SqlClient;
          for (const run of runs) {
            assert.equal(run.workspaceAccess, "read_only");
            const checkpoint = yield* sql<{ manifest_json: string }>`SELECT manifest_json
          FROM orchestration_v2_turn_checkpoints WHERE run_id = ${run.id}`;
            assert.lengthOf(checkpoint, 1);
            assert.deepInclude(JSON.parse(checkpoint[0]!.manifest_json), {
              reason: "skipped_read_only",
              repositories: [],
            });
          }
          const child = children[0]!;
          const projection = yield* orchestrator.getThreadProjection(child);
          const providerThread = projection.providerThreads.find(
            ({ nativeThreadRef }) => nativeThreadRef !== null,
          );
          assert.deepInclude(providerThread?.contextUsage, { usedTokens: 18, maxTokens: 1234 });
          return { child, native: providerThread!.nativeThreadRef!.nativeId };
        }).pipe(Effect.provide(harness(false))),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch(
            dispatchMessage(child, "delegate-followup", "Review one more detail", "agent"),
          );
          const review = yield* waitForRun(child, 2);
          assert.equal(review.workspaceAccess, "read_only");
          yield* assertReadOnlyMcpGate(
            child,
            orchestrator
              .dispatch(dispatchMessage(child, "human-takeover", "Now make the change", "user"))
              .pipe(Effect.andThen(Deferred.await(takeoverOpening))),
          ).pipe(Effect.ensuring(Deferred.succeed(finishTakeover, undefined)));
          assert.isUndefined((yield* waitForRun(child, 3)).workspaceAccess);
          assert.isUndefined(
            (yield* orchestrator.getThreadRecords(child, [])).thread.workspaceAccess,
          );
        }).pipe(Effect.provide(harness(true))),
      );

      const requests = (yield* fs.readFileString(path.join(home, "requests.ndjson")))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const readonlySlots = requests.filter(
        ({ method, preset }) => method === "initialize" && preset === "read-only-never",
      );
      assert.lengthOf(readonlySlots, 2);
      assert.notEqual(readonlySlots[0].pid, readonlySlots[1].pid);
      assert.lengthOf(
        requests.filter(
          ({ method, pid }) => method === "session/new" && pid === readonlySlots[0].pid,
        ),
        2,
      );
      assert.deepEqual(
        requests
          .filter(({ method, sessionId }) => method === "session/resume" && sessionId === native)
          .map(({ preset }) => preset),
        ["read-only-never", "danger-full-access"],
      );
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);
