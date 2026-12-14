import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeRequestId,
  ThreadId,
} from "@hobotnica/contracts";
import * as AcpSharedProcessPool from "@hobotnica/provider-acp/server/AcpSharedProcessPool";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
} from "@hobotnica/provider-acp/server/adapter";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as TestProviderHost from "@hobotnica/provider-testing/TestProviderHost";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { makeTurnInput } from "../orchestration-v2/Adapters/AcpAdapterV2.testkit.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventSinkTestkit from "../orchestration-v2/EventSink.testkit.ts";
import * as EventStoreTestkit from "../orchestration-v2/EventStore.testkit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistryTestkit from "../orchestration-v2/ProviderAdapterRegistry.testkit.ts";
import * as ProviderEventIngestor from "../orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";

const sqlite = SqliteTestkit.layerMemory;
const stores = Layer.merge(EventStoreTestkit.layer, ProjectionStore.layer).pipe(
  Layer.provide(sqlite),
);
const eventSink = EventSinkTestkit.layer.pipe(Layer.provide(Layer.merge(stores, sqlite)));
const mcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.make(),
).pipe(
  Layer.provide(
    Layer.merge(
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("acp-pool-integration")),
      }),
    ),
  ),
);
const deps = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer(),
  mcpRegistry,
  stores,
  eventSink,
  ProviderInstallationGate.layer,
  CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(stores, eventSink))),
  Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
    ingestNormalized: () => Effect.succeed([]),
  }),
).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

const decodeFrame = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optionalKey(Schema.String),
      result: Schema.optionalKey(Schema.Unknown),
      params: Schema.optionalKey(
        Schema.Struct({
          sessionId: Schema.optionalKey(Schema.String),
          mcpServers: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                type: Schema.String,
                headers: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
);
const sidebandFrame = Schema.decodeUnknownSync(
  Schema.Struct({
    type: Schema.String,
    sessionId: Schema.optionalKey(Schema.String),
  }),
);

it.live(
  "keeps two manager sessions on one child with distinct HTTP credentials and closes each once",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const node = yield* HostProcess.ExecutablePath;
      const home = yield* fs.makeTempDirectoryScoped({
        directory: "/tmp",
        prefix: "acp-managed-pool-",
      });
      const cwd = path.join(home, "cwd");
      yield* fs.makeDirectory(cwd, { mode: 0o700 });
      const logPath = path.join(home, "requests.ndjson");
      const instanceId = ProviderInstanceId.make("acp-pool-integration");
      const pool = yield* AcpSharedProcessPool.make(instanceId);
      const readied: Array<string> = [];
      const admitted: Array<string> = [];
      const key = {
        command: node,
        args: [
          yield* path.fromFileUrl(new URL("../../scripts/acp-mock-agent.ts", import.meta.url)),
        ],
        neutralSpawnCwd: cwd,
        stateHome: home,
        instanceOnlyEnv: {
          T3_ACP_MOCK_MULTI_SESSION: "1",
          T3_ACP_MOCK_FD3: "1",
          T3_ACP_MOCK_EARLY_UPDATE: "1",
          T3_ACP_MOCK_PERMISSION: "1",
          T3_ACP_REQUEST_LOG_PATH: logPath,
        },
        credentialsGeneration: 1,
        permissionPolicyKey: "approval-required",
        overlayHash: "mock",
        sideband: {
          compatibilityKey: "mock-v1",
          make: () => {
            const ready = Deferred.makeUnsafe<void>();
            const sessions = new Map<string, Deferred.Deferred<void>>();
            const admission = (id: string) => {
              const existing = sessions.get(id);
              if (existing !== undefined) return existing;
              const pending = Deferred.makeUnsafe<void>();
              sessions.set(id, pending);
              return pending;
            };
            return {
              onFrame: (raw: unknown) =>
                Effect.sync(() => {
                  const frame = sidebandFrame(raw);
                  if (frame.type === "slot_ready") {
                    readied.push(frame.type);
                    Deferred.doneUnsafe(ready, Effect.void);
                  } else if (frame.type === "session_policy" && frame.sessionId !== undefined) {
                    admitted.push(frame.sessionId);
                    Deferred.doneUnsafe(admission(frame.sessionId), Effect.void);
                  }
                }),
              awaitSlotReady: Deferred.await(ready),
              awaitSessionAdmitted: (id: string) =>
                Effect.suspend(() => Deferred.await(admission(id))),
            };
          },
        },
      } satisfies AcpSharedProcessPool.AcpSharedPoolKey;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: { command: node, entrypoint: undefined },
        flavor: {
          driver: ProviderDriverKind.make("acp"),
          capabilities: AcpProviderCapabilitiesV2,
          sharedPool: (policy) => ({
            key: { ...key, permissionPolicyKey: policy.runtimeMode },
            pool,
          }),
          makeRuntime: (input) => {
            assert.isUndefined(input.processEnvironment);
            return AcpSessionRuntime.make({ ...input, sharedPool: input.sharedPool! });
          },
        },
      });
      const layers = ProviderSessionManager.layerWithOptions().pipe(
        Layer.provide(ProviderAdapterRegistryTestkit.layerSingle(adapter)),
      );
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const sink = yield* EventSink.EventSinkV2;
        const mcp = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const modelSelection = { instanceId, model: "default" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: home,
        });
        const open = Effect.fnUntraced(function* (name: string) {
          const threadId = ThreadId.make(name);
          const providerSessionId = yield* ids.allocate.providerSession({
            providerInstanceId: instanceId,
            threadId,
          });
          yield* sink.write({
            events: [
              {
                id: yield* ids.allocate.event({ threadId }),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: {
                  id: threadId,
                  projectId: ProjectId.make("acp-pool-project"),
                  title: name,
                  createdBy: "user",
                  creationSource: "web",
                  providerInstanceId: instanceId,
                  modelSelection,
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  activeProviderThreadId: null,
                  lineage: {
                    rootThreadId: threadId,
                    parentThreadId: null,
                    relationshipToParent: null,
                  },
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: null,
                  deletedAt: null,
                },
              },
            ],
          });
          const runtime = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const thread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
          const credential = yield* mcp.read(threadId);
          assert.isDefined(credential);
          return {
            providerSessionId,
            runtime,
            thread,
            threadId,
            nativeId: thread.nativeThreadRef?.nativeId,
            credential: credential!,
          };
        });
        const [a, b] = yield* Effect.all([open("acp-pool-a"), open("acp-pool-b")], {
          concurrency: "unbounded",
        });
        assert.sameMembers(admitted, [a.nativeId, b.nativeId]);
        assert.lengthOf(readied, 1);
        assert.notEqual(a.nativeId, b.nativeId);
        const start = Effect.fnUntraced(function* (session: typeof a) {
          const pending = yield* Deferred.make<RuntimeRequestId>();
          const terminal = yield* Deferred.make<string>();
          yield* session.runtime.events.pipe(
            Stream.runForEach((event) => {
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
              ) {
                assert.equal(event.threadId, session.threadId);
                return Deferred.succeed(pending, event.runtimeRequest.id);
              }
              if (event.type === "turn.terminal") return Deferred.succeed(terminal, event.status);
              return Effect.void;
            }),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* session.runtime.startTurn(
            makeTurnInput({
              threadId: session.threadId,
              providerThread: session.thread,
              instanceId,
              runtimePolicy,
              now,
            }),
          );
          return { pending, terminal };
        });
        const first = yield* start(a);
        const second = yield* start(b);
        const firstRequest = yield* Deferred.await(first.pending);
        const secondRequest = yield* Deferred.await(second.pending);
        assert.notEqual(firstRequest, secondRequest);
        yield* a.runtime.respondToRuntimeRequest({ requestId: firstRequest, decision: "accept" });
        assert.equal(yield* Deferred.await(first.terminal), "completed");
        yield* manager.close(a.providerSessionId);
        assert.isTrue(yield* manager.isLive(b.providerSessionId));
        yield* b.runtime.respondToRuntimeRequest({ requestId: secondRequest, decision: "decline" });
        assert.equal(yield* Deferred.await(second.terminal), "completed");
        const reopened = yield* manager.open({
          threadId: a.threadId,
          providerSessionId: a.providerSessionId,
          modelSelection,
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            ...runtimePolicy,
            runtimeMode: "full-access",
          }),
          initialNativeThreadId: a.nativeId!,
          requireInitialNativeThread: true,
        });
        assert.equal(reopened.providerSession.status, "ready");
        assert.lengthOf(readied, 2);
        yield* manager.close(a.providerSessionId);
        yield* manager.close(b.providerSessionId);
        const log = (yield* fs.readFileString(logPath))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => decodeFrame(line));
        assert.lengthOf(
          log.filter(({ method }) => method === "initialize"),
          2,
        );
        assert.sameDeepMembers(
          log
            .filter(({ method }) => method === "session/new")
            .map(({ params }) => params?.mcpServers),
          [
            [
              {
                type: "http",
                headers: [{ name: "Authorization", value: a.credential.authorizationHeader }],
              },
            ],
            [
              {
                type: "http",
                headers: [{ name: "Authorization", value: b.credential.authorizationHeader }],
              },
            ],
          ],
        );
        assert.sameDeepMembers(
          log.filter(({ method }) => method === undefined).map(({ result }) => result),
          [
            { outcome: { outcome: "selected", optionId: "yes" } },
            { outcome: { outcome: "selected", optionId: "no" } },
          ],
        );
        const resumed = log.filter(({ method }) => method === "session/resume");
        assert.deepEqual(
          resumed.map(({ params }) => params?.sessionId),
          [a.nativeId],
        );
        assert.sameMembers(
          log
            .filter(({ method }) => method === "session/close")
            .map(({ params }) => params?.sessionId),
          [a.nativeId, a.nativeId, b.nativeId],
        );
      }).pipe(Effect.provide(layers));
    }).pipe(Effect.provide(deps)),
);
