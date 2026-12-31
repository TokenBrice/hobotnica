import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  isLiveSubagentShell,
  MessageId,
  NodeId,
  ORCHESTRATOR_MCP_WATCHED_THREAD_NEXT,
  type OrchestrationV2NotificationSource,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import { checkpointWorkspace } from "@hobotnica/provider-testing/replayWorkspace";
import { formatThreadLink } from "@hobotnica/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/codexIdentity.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  type ProjectionRecordFilter,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderAdapterRegistryTestkit from "../orchestration-v2/ProviderAdapterRegistry.testkit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadWatchStore from "../orchestration-v2/ThreadWatchStore.ts";
import * as ThreadManagementServiceTestkit from "../orchestration-v2/ThreadManagementService.testkit.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import {
  layerOrchestratorWithDefaultMocks,
  makeThreadProjection,
} from "./OrchestratorMcpService.testkit.ts";
import {
  idleThreadProjection,
  liveThreadShell,
  waveFixture,
  waveFixtureReads,
} from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  commands as testCommands,
  events,
  runFixture,
  turnItemFixture,
  providerThreadFixture,
} from "../orchestration-v2/testkit/OrchestrationBuilders.ts";
import { makeDelegatedTaskLifecycleOracle } from "../orchestration-v2/testkit/delegatedTaskLifecycleOracle.ts";
import { layerOrchestratorService, makeScope } from "./OrchestratorMcpService.testkit.ts";

const lifecycleOracle = makeDelegatedTaskLifecycleOracle();

afterAll(lifecycleOracle.assertLegal);

describe("OrchestratorMcpService thread lookup", () => {
  const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
  const launched = liveThreadShell(ThreadId.make(`mcp:${bareId}`));
  const deletedLaunched = { ...launched, deletedAt: DateTime.makeUnsafe("2026-10-05T00:00:00Z") };
  const client = makeScope({
    environmentId: EnvironmentId.make("environment:thread-lookup"),
    requestNamespace: "client:thread-lookup",
    thread: undefined,
    client: { sessionId: "thread-lookup", label: "Claude Code", access: "full-access" },
  });
  const service = (
    shells: ReadonlyArray<OrchestrationV2ThreadShell>,
    sent: Ref.Ref<number>,
    overrides: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {},
  ) =>
    layerOrchestratorService.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
            sendToThread: () => Ref.update(sent, (count) => count + 1).pipe(Effect.as({} as never)),
            ...overrides,
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
    );
  const failuresFor = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const read = yield* mcp.readThread(client, { threadId: bareId }).pipe(Effect.flip);
        const send = yield* mcp
          .sendToThread(client, { threadId: bareId, message: "hello" })
          .pipe(Effect.flip);
        const wait = yield* mcp.waitForThread(client, { threadId: bareId }).pipe(Effect.flip);
        return { read, send, wait, sends: yield* Ref.get(sent) };
      }).pipe(Effect.provide(service(shells, sent)));
    });

  it.effect("routes child stop and interrupt through task cancellation", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      const child = {
        ...launched,
        lineage: { ...launched.lineage, relationshipToParent: "subagent" as const },
      };
      yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        for (const stop of [false, true]) {
          const error = yield* mcp
            .interruptThread(client, { threadId: child.id, stop })
            .pipe(Effect.flip);
          assert.equal(error.code, "invalid_request");
          assert.include(error.message, "task_cancel({ taskId })");
        }
      }).pipe(
        Effect.provide(
          service([child], sent, {
            getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(child)),
          }),
        ),
      );
    }),
  );

  it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
    Effect.gen(function* () {
      const { read, send, wait, sends } = yield* failuresFor([launched]);
      for (const error of [read, send, wait]) {
        assert.equal(error.code, "thread_not_found");
        assert.include(error.message, `mcp:${bareId}`);
      }
      assert.equal(sends, 0);
    }),
  );

  it.effect("points a pasted thread link at the thread it names", () =>
    Effect.gen(function* () {
      const delegated = liveThreadShell(ThreadId.make("thread:delegated-task:command%3Amcp%3Aabc"));
      const ref = { environmentId: client.environmentId, threadId: delegated.id };
      const sent = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        for (const link of [
          `hobotnica-thread://v2/${ref.environmentId}/${ref.threadId}`,
          formatThreadLink(ref, "Delegated task"),
          `https://app.hobotnica.local/threads/${encodeURIComponent(ref.environmentId)}/${encodeURIComponent(ref.threadId)}`,
        ]) {
          const read = yield* mcp
            .readThread(client, { threadId: ThreadId.make(link) })
            .pipe(Effect.flip);
          assert.equal(read.code, "thread_not_found");
          assert.include(read.message, `\`${delegated.id}\``);
          assert.include(read.message, "is a thread link");
          assert.notInclude(read.message, "no longer available");
        }
      }).pipe(Effect.provide(service([delegated], sent)));
    }),
  );

  it.effect.each(["decoded", "exact", "collision", "deleted", "foreign"] as const)(
    "resolves delegated reads with %s IDs",
    (scenario) =>
      Effect.gen(function* () {
        const decodedId = ThreadId.make("thread:delegated-task:command:mcp:abc");
        const canonical = liveThreadShell(
          ThreadId.make("thread:delegated-task:command%3Amcp%3Aabc"),
        );
        const literal = liveThreadShell(decodedId);
        const shells = [
          canonical,
          ...(scenario === "collision" ? [literal] : []),
          ...(scenario === "deleted" ? [{ ...literal, deletedAt: literal.createdAt }] : []),
        ];
        const expected = scenario === "collision" ? literal : canonical;
        const threadId =
          scenario === "exact"
            ? canonical.id
            : scenario === "foreign"
              ? ThreadId.make(
                  formatThreadLink(
                    {
                      environmentId: EnvironmentId.make("environment:elsewhere"),
                      threadId: canonical.id,
                    },
                    "Foreign",
                  ),
                )
              : decodedId;
        const sent = yield* Ref.make(0);
        const itemId = TurnItemId.make("item:delegated-read");
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const read = mcp.readThread(client, { threadId, itemId });
          if (scenario === "deleted" || scenario === "foreign") {
            const error = yield* read.pipe(Effect.flip);
            assert.equal(error.code, "thread_not_found");
            assert.equal(error.message, `Thread ${threadId} is no longer available.`);
            return;
          }
          const result = yield* read;
          assert.equal(result.thread?.threadId, expected.id);
          assert.equal(result.items[0]?.text, `Result from ${expected.id}`);
        }).pipe(
          Effect.provide(
            service(shells, sent, {
              getProjectThreadRecords: (input) => {
                assert.equal(input.threadId, expected.id);
                return Effect.succeed(idleThreadProjection(expected));
              },
              getRunCount: (id) => {
                assert.equal(id, expected.id);
                return Effect.succeed(0);
              },
              getThreadRecords: (id) => {
                assert.equal(id, expected.id);
                return Effect.succeed(idleThreadProjection(expected));
              },
              getTimelinePage: (id, options) => {
                assert.equal(id, expected.id);
                assert.equal(options?.itemId, itemId);
                return Effect.succeed({
                  items: [
                    {
                      position: 0,
                      visibility: "local",
                      sourceThreadId: id,
                      sourceItemId: itemId,
                      item: {
                        id: itemId,
                        type: "assistant_message",
                        threadId: id,
                        runId: null,
                        nodeId: null,
                        providerThreadId: null,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 0,
                        status: "completed",
                        title: null,
                        startedAt: null,
                        completedAt: expected.createdAt,
                        updatedAt: expected.createdAt,
                        messageId: MessageId.make("message:delegated-read"),
                        text: `Result from ${id}`,
                        streaming: false,
                      },
                    },
                  ],
                  totalItems: 1,
                  hasMore: false,
                  hasEarlier: false,
                });
              },
            }),
          ),
        );
      }),
  );

  it.effect("keeps the plain message for an id that matches nothing", () =>
    Effect.gen(function* () {
      const { read, send, wait } = yield* failuresFor([]);
      assert.equal(read.code, "thread_not_found");
      assert.equal(read.message, `Thread ${bareId} is no longer available.`);
      assert.equal(send.code, "thread_not_found");
      assert.equal(send.message, `Thread ${bareId} was not found.`);
      assert.equal(wait.code, "thread_not_found");
      assert.equal(wait.message, send.message);
    }),
  );

  it.effect("does not name an mcp: thread that was deleted", () =>
    Effect.gen(function* () {
      const { read, send, wait } = yield* failuresFor([deletedLaunched]);
      assert.equal(read.message, `Thread ${bareId} is no longer available.`);
      assert.equal(send.message, `Thread ${bareId} was not found.`);
      assert.equal(wait.message, send.message);
    }),
  );

  it.effect("tells an agent restarting a finished thread to start a new turn instead", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* mcp
          .sendToThread(client, { threadId: launched.id, message: "hello", mode: "restart" })
          .pipe(Effect.flip);
        assert.equal(error.code, "thread_not_sendable");
        assert.include(error.message, 'mode: "auto"');
        assert.include(error.message, '"queue"');
      }).pipe(
        Effect.provide(
          service([launched], sent, {
            getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(launched)),
            sendToThread: (input) =>
              Effect.fail(
                new ThreadManagementService.ThreadManagementNoSteerableRunError({
                  threadId: input.threadId,
                }),
              ),
          }),
        ),
      );
    }),
  );

  it.effect.each(["queued", "started"] as const)(
    "tells an agent that asked to queue how to deliver a %s message sooner",
    (delivery) =>
      Effect.gen(function* () {
        const target = liveThreadShell(ThreadId.make("thread:queue-target"));
        const callerThread = liveThreadShell(ThreadId.make("thread:queue-caller"));
        const chiefThread: OrchestrationV2ThreadShell = {
          ...liveThreadShell(ThreadId.make("thread:queue-chief")),
          chiefOfStaffScope: "project",
        };
        const scopeFor = (subagent: boolean, threadId = callerThread.id): McpInvocationScope => ({
          ...client,
          client: undefined,
          thread: {
            threadId,
            providerSessionId: "session:queue-caller",
            providerInstanceId: callerThread.providerInstanceId,
            ...(subagent ? { subagent } : {}),
          },
        });
        const sent = yield* Ref.make(0);
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const next = (
            scope: McpInvocationScope,
            extra: Partial<Parameters<typeof mcp.sendToThread>[1]> = {},
          ) =>
            mcp
              .sendToThread(scope, {
                threadId: target.id,
                message: "hello",
                mode: "queue",
                ...extra,
              })
              .pipe(Effect.map((result) => result.next));
          const promote = JSON.stringify({
            action: "promote_to_steer",
            threadId: target.id,
            queuedRunId: "run:queued",
          });
          const own = yield* next(scopeFor(false));
          const subagent = yield* next(scopeFor(true));
          // A Chief of Staff is told to queue its missions, so only a held one needs guidance.
          const mission = { watch: true, wakeGroup: "missions" };
          const chief = yield* next(scopeFor(false, chiefThread.id), mission);
          if (delivery === "queued") {
            assert.include(chief, promote);
            assert.isTrue(chief?.endsWith(ORCHESTRATOR_MCP_WATCHED_THREAD_NEXT));
          } else {
            assert.equal(chief, ORCHESTRATOR_MCP_WATCHED_THREAD_NEXT);
            assert.isUndefined(yield* next(scopeFor(false, chiefThread.id)));
          }
          if (delivery === "queued") {
            assert.include(own, promote);
            // hobotnica_queue is hidden from subagents.
            assert.notInclude(subagent, "hobotnica_queue");
          } else {
            assert.include(own, "had no effect");
          }
          for (const text of [own, subagent]) assert.include(text, "Omit `mode`");
          assert.isUndefined(yield* next(scopeFor(false), { mode: "auto" }));
          assert.isUndefined(yield* next(scopeFor(false), { freshContext: true }));
          assert.isUndefined(yield* next(scopeFor(false), { outputSchema: { type: "object" } }));
          assert.isUndefined(yield* next(scopeFor(false), { threadId: callerThread.id }));
        }).pipe(
          Effect.provide(
            service([target, callerThread, chiefThread], sent, {
              getThreadRecords: (id) =>
                Effect.succeed(
                  idleThreadProjection(id === chiefThread.id ? chiefThread : callerThread),
                ),
              getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(target)),
              sendToThread: () =>
                Effect.succeed({
                  run: { id: RunId.make("run:queued"), status: "queued" },
                  delivery,
                  dispatch: { sequence: 1, storedEvents: [] },
                } as never),
            }).pipe(
              Layer.provideMerge(
                ThreadWatchStore.layer.pipe(Layer.provide(SqliteTestkit.layerMemory)),
              ),
            ),
          ),
        );
      }),
  );

  describe("watched sends", () => {
    const target = liveThreadShell(ThreadId.make("thread:watch-target"));
    const callerThread = liveThreadShell(ThreadId.make("thread:watch-caller"));
    const childThread: OrchestrationV2ThreadShell = {
      ...liveThreadShell(ThreadId.make("thread:watch-child")),
      lineage: {
        rootThreadId: callerThread.id,
        parentThreadId: callerThread.id,
        relationshipToParent: "subagent",
      },
    };
    const caller: McpInvocationScope = {
      ...client,
      client: undefined,
      thread: {
        threadId: callerThread.id,
        providerSessionId: "session:watch-caller",
        providerInstanceId: callerThread.providerInstanceId,
      },
    };
    const flaggedChild: McpInvocationScope = {
      ...caller,
      thread: { ...caller.thread!, subagent: true },
    };
    const child: McpInvocationScope = {
      ...caller,
      thread: { ...caller.thread!, threadId: childThread.id },
    };
    const runId = RunId.make("run:watched");
    const shells = [target, callerThread, childThread];
    const layerService = (sent: Ref.Ref<number>) =>
      service(shells, sent, {
        getThreadRecords: (threadId) =>
          Effect.succeed(
            idleThreadProjection(shells.find((shell) => shell.id === threadId) ?? callerThread),
          ),
        getProjectThreadRecords: ({ threadId }) =>
          Effect.succeed(
            idleThreadProjection(shells.find((shell) => shell.id === threadId) ?? target),
          ),
        sendToThread: ({ mode }) =>
          Ref.update(sent, (count) => count + 1).pipe(
            Effect.as({
              run: { id: runId, status: "queued" },
              delivery: mode === "queue" ? "queued" : "started",
              dispatch: { sequence: 1, storedEvents: [] },
            } as never),
          ),
      });
    const layerWatches = ThreadWatchStore.layer.pipe(Layer.provide(SqliteTestkit.layerMemory));

    it.effect("saves one watch per run and tells the caller not to poll", () =>
      Effect.gen(function* () {
        const sent = yield* Ref.make(0);
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const watches = yield* ThreadWatchStore.ThreadWatchStore;
          const send = (input: Partial<Parameters<typeof mcp.sendToThread>[1]>) =>
            mcp.sendToThread(caller, { threadId: target.id, message: "hello", ...input });

          for (const input of [{}, { watch: false }]) {
            const plain = yield* send(input);
            assert.notProperty(plain, "watching");
            assert.notProperty(plain, "next");
          }
          assert.deepEqual(yield* watches.listActive(), []);

          const watched = yield* send({ watch: true });
          assert.isTrue(watched.watching);
          assert.equal(watched.next, ORCHESTRATOR_MCP_WATCHED_THREAD_NEXT);
          const watchId = `watch:send:${callerThread.id}:${target.id}:${runId}`;
          const saved = yield* watches.listActive();
          assert.lengthOf(saved, 1);
          assert.deepInclude(saved[0], {
            watchId,
            watcherThreadId: callerThread.id,
            targetThreadId: target.id,
            targetRunId: runId,
            wakeGroup: null,
            notifyOnBlocked: true,
            createdAt: "1970-01-01T00:00:00.000Z",
          });

          const queued = yield* send({ watch: true, mode: "queue" });
          assert.include(queued.next, '"action":"promote_to_steer"');
          assert.isTrue(queued.next?.endsWith(ORCHESTRATOR_MCP_WATCHED_THREAD_NEXT));
          assert.deepEqual(yield* watches.listActive(), saved);

          yield* watches.markSettledDelivered(watchId, saved[0]!.createdAt);
          assert.isFalse((yield* send({ watch: true })).watching);

          // A steered send joins the same run, and its wake group must still be kept.
          assert.isTrue((yield* send({ wakeGroup: "batch" })).watching);
          assert.isTrue((yield* send({ wakeGroup: "other" })).watching);
          assert.deepEqual(
            (yield* watches.listActive()).map((watch) => watch.wakeGroup).toSorted(),
            ["batch", "other"],
          );
        }).pipe(Effect.provide(layerService(sent).pipe(Layer.provideMerge(layerWatches))));
      }),
    );

    it.effect("watches when only a wakeGroup is given", () =>
      Effect.gen(function* () {
        const sent = yield* Ref.make(0);
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const watches = yield* ThreadWatchStore.ThreadWatchStore;
          const result = yield* mcp.sendToThread(caller, {
            threadId: target.id,
            message: "hello",
            wakeGroup: "batch",
          });
          assert.isTrue(result.watching);
          const group = yield* watches.listByWatcherGroup(callerThread.id, "batch");
          assert.deepEqual(
            group.map((watch) => watch.targetRunId),
            [runId],
          );
        }).pipe(Effect.provide(layerService(sent).pipe(Layer.provideMerge(layerWatches))));
      }),
    );

    it.effect("refuses a watch it cannot keep before sending", () =>
      Effect.gen(function* () {
        const sent = yield* Ref.make(0);
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const watches = yield* ThreadWatchStore.ThreadWatchStore;
          for (const [scope, input, message] of [
            [client, { watch: true }, "require a Hobotnica thread caller"],
            [client, { wakeGroup: "batch" }, "require a Hobotnica thread caller"],
            [caller, { watch: false, wakeGroup: "batch" }, "wakeGroup requires watch: true."],
            [caller, { watch: true, threadId: callerThread.id }, "cannot watch itself"],
            [caller, { watch: true, threadId: childThread.id }, "already wake their parent"],
            [flaggedChild, { watch: true }, "Delegated subagents cannot register thread watches."],
            [child, { wakeGroup: "batch" }, "Delegated subagents cannot register thread watches."],
          ] as const) {
            const error = yield* mcp
              .sendToThread(scope, { threadId: target.id, message: "hello", ...input })
              .pipe(Effect.flip);
            assert.equal(error.code, "invalid_request", message);
            assert.include(error.message, message);
          }
          assert.equal(yield* Ref.get(sent), 0);
          assert.deepEqual(yield* watches.listActive(), []);
        }).pipe(Effect.provide(layerService(sent).pipe(Layer.provideMerge(layerWatches))));
      }),
    );

    it.effect("refuses to watch on a server without a watch store", () =>
      Effect.gen(function* () {
        const sent = yield* Ref.make(0);
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const error = yield* mcp
            .sendToThread(caller, { threadId: target.id, message: "hello", watch: true })
            .pipe(Effect.flip);
          assert.equal(error.code, "orchestration_error");
          assert.equal(yield* Ref.get(sent), 0);
        }).pipe(Effect.provide(layerService(sent)));
      }),
    );
  });

  it.effect("refuses a clientRequestId already used for a different message", () =>
    Effect.gen(function* () {
      const target = liveThreadShell(ThreadId.make("thread:reused-key"));
      const sent = yield* Ref.make(0);
      let stored: string | undefined;
      let pruned = false;
      yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const send = (message: string) =>
          mcp.sendToThread(client, { threadId: target.id, message, clientRequestId: "k1" });
        const first = yield* send("Message A");
        assert.equal((yield* send("Message A")).runId, first.runId);
        const reused = yield* send("Message B").pipe(Effect.flip);
        assert.equal(reused.code, "invalid_request");
        assert.include(reused.message, "k1 was already used for a different message");
        // Without the first send's events there is nothing to compare, so the replay stands.
        pruned = true;
        assert.equal((yield* send("Message B")).runId, first.runId);
      }).pipe(
        Effect.provide(
          service([target], sent, {
            getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(target)),
            sendToThread: (input) => {
              const replayed = stored !== undefined;
              stored ??= input.text;
              return Effect.succeed({
                run: { id: RunId.make("run:sent"), status: "running" },
                delivery: "started",
                dispatch: {
                  sequence: 1,
                  ...(replayed ? { replayed } : {}),
                  storedEvents: pruned
                    ? []
                    : [
                        {
                          event: {
                            type: "message.updated",
                            payload: { id: input.messageId, text: stored },
                          },
                        },
                      ],
                },
              } as never);
            },
          }),
        ),
      );
    }),
  );

  it.effect("refuses waiting without orchestration capability before reading the target", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* mcp
          .waitForThread({ ...client, capabilities: new Set() }, { threadId: bareId })
          .pipe(Effect.flip);
        assert.equal(error.code, "capability_denied");
      }).pipe(
        Effect.provide(
          service([], sent, {
            getThreadShell: () => Effect.die("Unauthorized target access"),
          }),
        ),
      );
    }),
  );

  it.effect("waits on the caller's own thread without a separate shell lookup", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* mcp.waitForThread(
          {
            ...client,
            thread: {
              threadId: launched.id,
              providerSessionId: "provider-session:wait-self",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
          },
          { threadId: launched.id, untilDelegatedWorkSettled: true },
        );
        assert.deepEqual(result, {
          threadId: launched.id,
          runId: null,
          status: "idle",
          timedOut: false,
        });
      }).pipe(
        Effect.provide(
          service([], sent, {
            getThreadShell: () => Effect.die("Unexpected shell lookup for the caller"),
            getThreadRecords: () => Effect.succeed(idleThreadProjection(launched)),
            waitForThread: () =>
              Effect.succeed({ threadId: launched.id, run: null, timedOut: false }),
          }),
        ),
      );
    }),
  );
});

describe("OrchestratorMcpService thread read", () => {
  const at = DateTime.makeUnsafe(0);
  const client = makeScope({
    environmentId: EnvironmentId.make("environment:thread-read"),
    requestNamespace: "client:thread-read",
    thread: undefined,
    client: { sessionId: "thread-read", label: "Claude Code", access: "full-access" },
  });
  const itemBase = (threadId: ThreadId, id: TurnItemId, ordinal: number) => ({
    id,
    threadId,
    nodeId: null,
    ordinal,
    status: "completed" as const,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  });
  const timeline =
    (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
    (_id: ThreadId, options?: { readonly itemId?: TurnItemId }) =>
      Effect.succeed({
        items: items.flatMap((item, position) =>
          options?.itemId === undefined || options.itemId === item.id
            ? [
                {
                  position,
                  visibility: "local" as const,
                  sourceThreadId: item.threadId,
                  sourceItemId: item.id,
                  item,
                },
              ]
            : [],
        ),
        totalItems: items.length,
        hasMore: false,
        hasEarlier: false,
      });

  it.effect(
    "gives one item its full allowance and sends the ledgers with its first part only",
    () => {
      const threadId = ThreadId.make("thread:long-item");
      const itemId = TurnItemId.make("item:long");
      const text = "0123456789".repeat(2_500);
      const ledger = {
        runs: 1,
        wallMs: 1,
        turnCount: 1,
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 1,
        usageStatus: "complete" as const,
        pausedCount: 0,
        ackRuns: 0,
      };
      return Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const page = yield* mcp.readThread(client, { threadId });
        assert.equal(page.items[0]?.text, text.slice(0, 2_500));

        const first = yield* mcp.readThread(client, { threadId, itemId });
        assert.equal(first.items[0]?.text, text.slice(0, 20_000));
        assert.equal(first.items[0]?.nextTextOffset, 20_000);
        for (const read of [page, first]) {
          assert.deepEqual(read.runLedger, ledger);
          assert.deepEqual(read.waveRunLedgers, { "wave:one": ledger });
        }
        const short = yield* mcp.readThread(client, { threadId, itemId, maxCharsPerItem: 100 });
        assert.equal(short.items[0]?.text, text.slice(0, 100));

        const rest = yield* mcp.readThread(client, { threadId, itemId, textOffset: 20_000 });
        assert.equal(rest.items[0]?.text, text.slice(20_000));
        assert.isNull(rest.items[0]?.nextTextOffset);
        assert.equal(rest.thread?.threadId, threadId);
        assert.notProperty(rest, "runLedger");
        assert.notProperty(rest, "waveRunLedgers");
      }).pipe(
        Effect.provide(
          layerOrchestratorWithDefaultMocks({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            getProjectThreadRecords: () =>
              Effect.succeed(
                makeThreadProjection({
                  thread: { id: threadId },
                  runLedger: ledger,
                  waveRunLedgers: { "wave:one": ledger },
                }),
              ),
            getThreadRecords: () =>
              Effect.succeed(makeThreadProjection({ thread: { id: threadId } })),
            getRunCount: () => Effect.succeed(0),
            getTimelinePage: timeline([
              turnItemFixture({
                ...itemBase(threadId, itemId, 1),
                type: "assistant_message",
                runId: null,
                messageId: MessageId.make("message:long"),
                text,
                streaming: false,
              }),
            ]),
          }),
        ),
      );
    },
  );

  it.effect("keeps sibling results out of the notifications a wave seat reads", () => {
    const { caller, dispatcher, sibling, siblingFork, waveId } = waveFixture;
    const task = (shell: OrchestrationV2ThreadShell) =>
      shell.forkedFrom?.type === "node" ? shell.forkedFrom.nodeId : assert.fail("not a seat");
    const watched = (targetThreadId: ThreadId) => ({
      kind: "thread_watch" as const,
      watchId: `watch:${targetThreadId}`,
      targetThreadId,
      eventKind: "settled" as const,
    });
    const notice = (
      messageId: string,
      source: OrchestrationV2NotificationSource,
      seat: "body" | "summary" | "hidden",
      options: {
        readonly text?: string;
        readonly runId?: RunId | null;
        readonly detail?: string;
      } = {},
    ) => ({
      messageId: MessageId.make(messageId),
      itemId: IdAllocator.derive.userTurnItem({ messageId: MessageId.make(messageId) }),
      source,
      seat,
      text: `BODY ${messageId}`,
      runId: RunId.make(`run:${messageId}`),
      ...options,
    });
    const delegated = (...taskIds: ReadonlyArray<NodeId>) => ({
      kind: "delegated_task" as const,
      taskIds,
    });
    const notices = [
      notice("message:own-question", delegated(task(caller)), "body"),
      notice("message:unrelated-watch", watched(ThreadId.make("thread:unrelated")), "body"),
      notice("message:sibling-question", delegated(task(sibling)), "hidden"),
      notice("message:both-seats", delegated(task(caller), task(sibling)), "hidden"),
      notice(
        "message:sibling-thread",
        { ...delegated(NodeId.make("task:renamed")), childThreadId: sibling.id },
        "hidden",
      ),
      // These name no sibling task on their row, so only the body has to stay back.
      notice(`message:${waveId}:final`, delegated(), "summary", { text: "BODY Wave settled" }),
      notice("message:wake-group:run:batch", delegated(), "summary", {
        text: `BODY Wake group batch settled. ${task(sibling)}: done`,
      }),
      notice("message:fork-watch", watched(siblingFork.id), "summary"),
    ];
    // What every reader gets: no run leads to the message, a stored detail, a body that adds nothing.
    const plain = [
      notice("message:no-run", { kind: "system" }, "summary", { runId: null }),
      notice("message:detailed", { kind: "system" }, "summary", { detail: "Stored detail" }),
      notice("message:same", { kind: "system" }, "summary", { text: "Summary of message:same" }),
    ];
    const all = [...notices, ...plain];
    const messageFilters: Array<ProjectionRecordFilter | undefined> = [];
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const scopeOf = (threadId: ThreadId): McpInvocationScope => ({
        ...client,
        client: undefined,
        thread: {
          threadId,
          providerSessionId: `session:${threadId}`,
          providerInstanceId: caller.providerInstanceId,
        },
      });
      const expected = (row: (typeof all)[number], view: "body" | "summary") => {
        const summary = `Summary of ${row.messageId}`;
        return view === "body"
          ? `${summary}\n${row.text}`
          : row.detail === undefined
            ? summary
            : `${summary}\n${row.detail}`;
      };
      const read = (scope: McpInvocationScope, itemId?: TurnItemId) =>
        mcp
          .readThread(scope, {
            threadId: dispatcher.id,
            view: "activity",
            limit: 50,
            ...(itemId === undefined ? {} : { itemId }),
          })
          .pipe(Effect.map(({ items }) => items.map((item) => [item.itemId, item.text])));

      for (const [scope, viewOf] of [
        [scopeOf(caller.id), (row: (typeof all)[number]) => row.seat],
        [
          scopeOf(dispatcher.id),
          (row: (typeof all)[number]) => (plain.includes(row) ? row.seat : "body"),
        ],
        [client, (row: (typeof all)[number]) => (plain.includes(row) ? row.seat : "body")],
      ] as const) {
        const shown = all.flatMap((row) => {
          const view = viewOf(row);
          return view === "hidden" ? [] : [[row.itemId, expected(row, view)]];
        });
        assert.deepEqual(yield* read(scope), shown);
        for (const { itemId } of all)
          assert.deepEqual(
            yield* read(scope, itemId),
            shown.filter(([id]) => id === itemId),
            itemId,
          );
      }
      // Never the whole thread's messages.
      assert.isNotEmpty(messageFilters);
      for (const filter of messageFilters) {
        assert.deepEqual(filter?.messageRoles, ["user"]);
        assert.isNotEmpty(filter?.messageRunIds);
      }
    }).pipe(
      Effect.provide(
        layerOrchestratorWithDefaultMocks({
          ...waveFixtureReads,
          getThreadRecords: (threadId, fields, filter) => {
            if (!fields?.some((field) => field === "messages"))
              return Effect.succeed({
                ...idleThreadProjection(threadId === caller.id ? caller : dispatcher),
                subagents: (filter?.subagentIds ?? []).map((id) => ({ id, waveId })),
              } as never);
            messageFilters.push(filter);
            return Effect.succeed(
              makeThreadProjection({
                thread: { id: threadId },
                messages: all.flatMap(({ messageId: id, runId, text }) =>
                  runId !== null && filter?.messageRunIds?.includes(runId)
                    ? [{ id, runId, text }]
                    : [],
                ),
              }),
            );
          },
          getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(dispatcher)),
          getRunCount: () => Effect.succeed(0),
          getTimelinePage: timeline(
            all.map(({ itemId, messageId, runId, source, detail }, ordinal) =>
              turnItemFixture({
                ...itemBase(dispatcher.id, itemId, ordinal),
                type: "notification",
                runId,
                source,
                outcome: "completed",
                summary: `Summary of ${messageId}`,
                ...(detail === undefined ? {} : { detail }),
              }),
            ),
          ),
        }),
      ),
    );
  });
});

describe("OrchestratorMcpService thread list", () => {
  const client = makeScope({
    environmentId: EnvironmentId.make("environment:thread-list"),
    requestNamespace: "client:thread-list",
    thread: undefined,
    client: { sessionId: "thread-list", label: "Claude Code", access: "full-access" },
  });
  const shell = (id: string, projectId: string, waiting = false) => ({
    ...liveThreadShell(ThreadId.make(id)),
    projectId: ProjectId.make(projectId),
    status: "completed" as const,
    blockedOnThreadWait: waiting,
    pendingBackgroundTasks: waiting
      ? [
          {
            taskId: "task-subagent",
            kind: "subagent" as const,
            description: "Review the diff",
            parentTaskId: "task-parent",
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make("thread:b-child"),
          },
          { taskId: "task-tests", kind: "command" as const, awaited: true as const },
        ]
      : [],
  });
  const shells = [
    shell("thread:a-first", "project:a"),
    shell("thread:a-second", "project:a"),
    shell("thread:b-waiting", "project:b", true),
    {
      ...shell("thread:a-awaiting-command", "project:a"),
      activityRunStatus: null,
      pendingBackgroundTasks: [
        { taskId: "sleep-600", kind: "command" as const, awaited: true as const },
      ],
    },
    {
      ...shell("thread:c-settled", "project:c"),
      settledOverride: "settled" as const,
      settledAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z"),
    },
    {
      ...shell("thread:c-awaiting-command", "project:c"),
      activityRunStatus: null,
      pendingBackgroundTasks: [
        { taskId: "sleep-600", kind: "command" as const, awaited: true as const },
      ],
    },
  ];
  const shellRequests: Array<ReadonlyArray<ThreadId>> = [];
  const launchedRequests: Array<ReadonlyArray<ThreadId>> = [];
  const service = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          listProjectThreads: (input) =>
            Effect.succeed(
              shells.filter(
                (thread) => input.projectId === undefined || thread.projectId === input.projectId,
              ),
            ),
          listActiveShellIndex: () =>
            Effect.succeed(
              shells.map((thread) => ({
                ...thread,
                mayBeLive: isLiveSubagentShell(thread),
                hasRemoteTasks: false,
              })),
            ),
          getShellSnapshot: (options) => {
            const threadIds = options?.threadIds ?? shells.map((thread) => thread.id);
            shellRequests.push(threadIds);
            return Effect.succeed({
              threads: shells.filter((thread) => threadIds.includes(thread.id)),
            } as never);
          },
          getThreadRecords: (threadId) =>
            Effect.succeed(
              idleThreadProjection(shells.find((thread) => thread.id === threadId) ?? shells[0]!),
            ),
          countActiveLaunchedByThreadIds: (threadIds) => {
            launchedRequests.push(threadIds);
            return Effect.succeed(new Map([[ThreadId.make("thread:a-first"), 3]]));
          },
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            shells.some((thread) => thread.projectId === id)
              ? Effect.succeedSome({
                  id,
                  title: id,
                  workspaceRoot: `/projects/${id}`,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-18T00:00:00.000Z",
                  updatedAt: "2026-10-18T00:00:00.000Z",
                  deletedAt: null,
                })
              : Effect.succeedNone,
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      ),
    ),
  );

  it.effect("lists threads across every project with allProjects", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        projectId: ProjectId.make("project:a"),
      });
      assert.equal(listed.projectId, null);
      assert.includeMembers(
        listed.threads.map((thread) => thread.projectId),
        ["project:a", "project:b"],
      );
      const listedById = new Map(listed.threads.map((thread) => [thread.threadId, thread]));
      assert.deepStrictEqual(
        ["thread:a-first", "thread:b-waiting"].map((id) => {
          const thread = listedById.get(ThreadId.make(id));
          return [thread?.blockedOnThreadWait, thread?.pendingBackgroundTasks];
        }),
        [
          [false, []],
          [
            true,
            [
              {
                taskId: "task-subagent",
                kind: "subagent",
                description: "Review the diff",
                childThreadId: ThreadId.make("thread:b-child"),
              },
              { taskId: "task-tests", kind: "command", awaited: true },
            ],
          ],
        ],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("refuses a projectId that names no project", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp
        .listThreads(client, { projectId: ProjectId.make("project:missing") })
        .pipe(Effect.result);
      if (Result.isSuccess(listed)) {
        assert.fail(`listed threads for a missing project: ${JSON.stringify(listed.success)}`);
      }
      assert.equal(listed.failure.code, "invalid_request");
      assert.include(listed.failure.message, "not found");
    }).pipe(Effect.provide(service)),
  );

  it.effect("counts a thread holding awaited background work as live in the status filter", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        statuses: ["preparing", "queued", "starting", "running", "waiting"],
      });
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.threadId),
        ["thread:a-awaiting-command"],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("skips building shells for settled threads when every status filter is live", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      shellRequests.length = 0;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:c"),
        statuses: ["preparing", "queued", "starting", "running", "waiting"],
      });
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.threadId),
        ["thread:c-awaiting-command"],
      );
      assert.notInclude(shellRequests.flat(), ThreadId.make("thread:c-settled"));
    }).pipe(Effect.provide(service)),
  );

  it.effect("builds shells only for the threads on the page", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      shellRequests.length = 0;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        limit: 1,
      });
      assert.deepStrictEqual(
        [listed.threads.map((thread) => thread.threadId), listed.total, listed.nextCursor],
        [["thread:a-first"], 3, 1],
      );
      assert.deepStrictEqual(shellRequests, [[ThreadId.make("thread:a-first")]]);
    }).pipe(Effect.provide(service)),
  );

  it.effect("counts the runs each listed thread watches and the launches it has working", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const watches = yield* ThreadWatchStore.ThreadWatchStore;
      const watch = (watcher: string, target: string) =>
        watches.create({
          watchId: `watch:${watcher}:${target}`,
          watcherThreadId: ThreadId.make(watcher),
          targetThreadId: ThreadId.make(target),
          targetRunId: RunId.make(`run:${target}`),
          createdAt: "2026-10-18T00:00:00.000Z",
        });
      yield* watch("thread:a-first", "thread:b-waiting");
      yield* watch("thread:a-first", "thread:c-settled");
      yield* watch("thread:b-waiting", "thread:a-first");
      const ended = yield* watch("thread:c-settled", "thread:a-first");
      yield* watches.markSettledDelivered(ended.watchId, "2026-10-18T00:01:00.000Z");

      const agent: McpInvocationScope = {
        ...client,
        client: undefined,
        thread: {
          threadId: ThreadId.make("thread:a-first"),
          providerSessionId: "session:list-counts",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      };
      for (const scope of [client, agent]) {
        launchedRequests.length = 0;
        const { threads } = yield* mcp.listThreads(scope, { allProjects: true });
        assert.deepEqual(launchedRequests, [threads.map((row) => row.threadId)]);
        // Compares the keys, so a zero count must be absent rather than 0 or undefined.
        const counts = Object.fromEntries(
          threads.map((row) => [
            row.threadId,
            Object.fromEntries(Object.entries(row).filter(([key]) => key.startsWith("active"))),
          ]),
        );
        const listed = (id: string) => counts[ThreadId.make(id)];
        assert.deepEqual(listed("thread:a-first"), { activeWatchCount: 2, activeLaunchedCount: 3 });
        assert.deepEqual(listed("thread:b-waiting"), { activeWatchCount: 1 });
        assert.deepEqual(listed("thread:c-settled"), {});
      }

      launchedRequests.length = 0;
      const empty = yield* mcp.listThreads(client, { allProjects: true, titleContains: "nothing" });
      assert.deepEqual(empty.threads, []);
      assert.deepEqual(launchedRequests, []);
    }).pipe(
      Effect.provide(
        service.pipe(
          Layer.provideMerge(ThreadWatchStore.layer.pipe(Layer.provide(SqliteTestkit.layerMemory))),
        ),
      ),
    ),
  );

  it.effect("points a caller outside any thread at allProjects when it omits projectId", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const error = yield* mcp.listThreads(client, {}).pipe(Effect.flip);
      assert.equal(error.code, "target_required");
      assert.include(error.message, "allProjects");
    }).pipe(Effect.provide(service)),
  );
});

describe("OrchestratorMcpService thread lifecycle", () => {
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "gpt-5.4" };
  const threadId = ThreadId.make("thread:mcp-stop");
  const client = makeScope({
    environmentId: EnvironmentId.make("environment:mcp-stop"),
    requestNamespace: "client:mcp-stop",
    thread: undefined,
    client: { sessionId: "mcp-stop", label: "Claude Code", access: "full-access" },
  });

  // A provider whose turns run until they are interrupted.
  const liveAdapter = (cwd: string): ProviderAdapter.ProviderAdapterV2["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId: appThreadId }) =>
            Effect.succeed(
              providerThreadFixture({
                id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId,
                nativeThreadRef: { driver, nativeId: `native:${appThreadId}`, strength: "strong" },
                status: "idle",
                createdAt: now,
              }),
            ),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            }).pipe(Effect.asVoid),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  });

  const threadLayer = (cwd: string) => {
    const layerAdapters = ProviderAdapterRegistryTestkit.layerSingle(liveAdapter(cwd));
    const layerDatabase = SqliteTestkit.layerMemory;
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: "mcp-thread-stop" },
      layerAdapters,
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        wrapProjectionStore: lifecycleOracle.wrapProjectionStore,
      },
    );
    const layerThreads = ThreadManagementServiceTestkit.layer.pipe(
      Layer.provideMerge(layerOrchestrator),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    );
    return layerOrchestratorService.pipe(
      Layer.provideMerge(layerThreads),
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerAdapters,
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
    );
  };

  it.effect("lists a usage-limited thread as failed after cancelling a later queued run", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-thread-limit");
      yield* Effect.gen(function* () {
        const store = yield* ProjectionStoreV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator.dispatch(
          testCommands.threadCreate({
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("project:limit"),
            title: "Limited",
            modelSelection,
          }),
        );
        const now = yield* DateTime.now;
        const later = DateTime.add(now, { seconds: 1 });
        const runId = RunId.make("run:failed");
        const nodeId = NodeId.make("node:failed");
        const failed = runFixture({
          id: runId,
          threadId,
          modelSelection,
          rootNodeId: nodeId,
          userMessageId: MessageId.make("message:failed"),
          status: "failed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        });
        yield* store.apply(
          events.runCreated({ id: "failed", occurredAt: now, runId, nodeId, payload: failed }),
        );
        yield* store.apply(
          events.turnItemUpdated({
            id: "error",
            occurredAt: now,
            runId,
            nodeId,
            payload: turnItemFixture({
              id: TurnItemId.make("item:limit"),
              type: "error",
              threadId,
              runId,
              nodeId,
              ordinal: 1,
              status: "failed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: "usageLimitExceeded",
                retryable: null,
              },
            }),
          }),
        );
        const cancelled = RunId.make("run:cancelled");
        yield* store.apply(
          events.runCreated({
            id: "cancelled",
            occurredAt: later,
            runId: cancelled,
            payload: runFixture({
              id: cancelled,
              threadId,
              modelSelection,
              ordinal: 2,
              userMessageId: MessageId.make("message:cancelled"),
              status: "cancelled",
              requestedAt: now,
              startedAt: null,
              completedAt: later,
            }),
          }),
        );
        const failedPage = yield* service.listThreads(client, {
          allProjects: true,
          statuses: ["failed"],
        });
        assert.deepEqual(
          failedPage.threads.map((thread) => thread.threadId),
          [threadId],
        );
        const cancelledPage = yield* service.listThreads(client, {
          allProjects: true,
          statuses: ["cancelled"],
        });
        assert.equal(cancelledPage.total, 0);
      }).pipe(Effect.provide(threadLayer(cwd)));
    }),
  );

  it.effect("recovers a wake's whole message from the notification that summarizes it", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-notification-body");
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* threads.dispatch(
          testCommands.threadCreate({
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("project:notification"),
            title: "Watcher",
            modelSelection,
          }),
        );
        const summary = 'Thread "Audit" completed';
        const body = `Audit finished with these findings:\n${"finding ".repeat(1_000)}end`;
        yield* threads.dispatch({
          ...testCommands.messageDispatch({
            commandId: CommandId.make("wake"),
            threadId,
            messageId: MessageId.make("message:thread-watch:settled:watch:audit"),
            text: body,
            dispatchMode: { type: "queue_after_active" },
          }),
          createdBy: "agent",
          creationSource: "server",
          notification: {
            source: {
              kind: "thread_watch",
              watchId: "watch:audit",
              targetThreadId: ThreadId.make("thread:audit"),
              eventKind: "settled",
            },
            outcome: "completed",
            summary,
          },
        });
        const stored = (yield* threads.getThreadProjection(threadId)).turnItems.find(
          (item) => item.type === "notification",
        );
        assert.isDefined(stored);
        assert.notProperty(stored, "detail");
        assert.notInclude(JSON.stringify(stored), "finding");

        const page = yield* service.readThread(client, { threadId, view: "activity" });
        const row = page.items.find((item) => item.itemId === stored.id);
        assert.equal(row?.text, `${summary}\n${body}`.slice(0, 2_500));
        assert.equal(row?.nextTextOffset, 2_500);

        const whole = yield* service.readThread(client, { threadId, itemId: stored.id });
        assert.deepEqual(
          whole.items.map((item) => [item.type, item.text, item.textTruncated]),
          [["notification", `${summary}\n${body}`, false]],
        );
      }).pipe(Effect.provide(threadLayer(cwd)));
    }),
  );

  it.effect("lists Chief of Staff threads and what they launched, filtered before paging", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-chief-of-staff");
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const projectId = ProjectId.make("project:chief");
        const chief = ThreadId.make("thread:chief");
        const launchedIds = ["one", "two"].map((name) => ThreadId.make(`thread:launched-${name}`));
        const create = (id: ThreadId, launchedByThreadId?: ThreadId) =>
          threads.dispatch({
            ...testCommands.threadCreate({
              commandId: CommandId.make(`create:${id}`),
              threadId: id,
              projectId,
              title: id,
              modelSelection,
            }),
            ...(launchedByThreadId === undefined ? {} : { launchedByThreadId }),
          });
        yield* create(chief);
        yield* threads.dispatch({
          type: "thread.chief-of-staff.set",
          commandId: CommandId.make("chief"),
          threadId: chief,
          scope: "project",
        });
        for (const id of launchedIds) yield* create(id, chief);
        // Listed first, so filtering after paging would leave the first page empty.
        yield* create(ThreadId.make("thread:ordinary"));
        yield* threads.dispatch(
          testCommands.messageDispatch({
            commandId: CommandId.make("send"),
            threadId: launchedIds[0]!,
            messageId: MessageId.make("message:send"),
            text: "work",
            dispatchMode: { type: "start_immediately" },
          }),
        );

        const chiefs = yield* service.listThreads(client, {
          allProjects: true,
          chiefOfStaffOnly: true,
          limit: 1,
        });
        assert.deepEqual(
          chiefs.threads.map((row) => [row.threadId, row.chiefOfStaffScope]),
          [[chief, "project"]],
        );
        assert.deepEqual([chiefs.total, chiefs.nextCursor], [1, null]);

        const seen: Array<ThreadId> = [];
        for (const cursor of [0, 1]) {
          const page = yield* service.listThreads(client, {
            allProjects: true,
            launchedByThreadId: chief,
            limit: 1,
            cursor,
          });
          assert.deepEqual([page.total, page.nextCursor], [2, cursor === 0 ? 1 : null]);
          for (const row of page.threads) {
            assert.equal(row.launchedByThreadId, chief);
            assert.notProperty(row, "chiefOfStaffScope");
            seen.push(row.threadId);
          }
        }
        assert.sameMembers(seen, launchedIds);

        const everything = yield* service.listThreads(client, {
          allProjects: true,
          chiefOfStaffOnly: false,
        });
        assert.equal(everything.total, 4);
        const ordinary = everything.threads.find((row) => row.threadId === "thread:ordinary");
        assert.notProperty(ordinary, "launchedByThreadId");
        assert.deepEqual(
          everything.threads.flatMap((row) =>
            row.activeLaunchedCount === undefined ? [] : [[row.threadId, row.activeLaunchedCount]],
          ),
          [[chief, 1]],
        );

        const chiefRead = yield* service.readThread(client, { threadId: chief });
        assert.equal(chiefRead.thread?.chiefOfStaffScope, "project");
        assert.notProperty(chiefRead.thread, "launchedByThreadId");
        const launchedRead = yield* service.readThread(client, { threadId: launchedIds[0]! });
        assert.equal(launchedRead.thread?.launchedByThreadId, chief);

        assert.deepEqual([...(yield* threads.listChiefOfStaffByProject())], [[projectId, chief]]);
        assert.equal(
          yield* threads.findChiefOfStaffThreadId({ scope: "project", projectId }),
          chief,
        );
        assert.equal(yield* threads.countActiveLaunchedByThreadId(chief), 1);
        assert.deepEqual(
          yield* threads.countActiveLaunchedByThreadIds([chief, ...launchedIds]),
          new Map([[chief, 1]]),
        );
      }).pipe(Effect.provide(threadLayer(cwd)));
    }),
  );

  it.effect.each([
    {
      name: "a running turn",
      queued: false,
      stop: { reason: undefined, message: "Stopped by an agent" },
    },
    {
      name: "a running turn with a queued message",
      queued: true,
      stop: { reason: "Make room", message: "Stopped by an agent: Make room" },
    },
  ])(
    "hobotnica_thread_interrupt stop reports the run it interrupted on $name",
    ({ queued, stop }) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("mcp-thread-stop");
        const layerTest = threadLayer(cwd);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const send = (text: string, type: "start_immediately" | "queue_after_active") =>
            orchestrator.dispatch(
              testCommands.messageDispatch({
                commandId: CommandId.make(`send:${text}`),
                threadId,
                messageId: MessageId.make(`message:${text}`),
                text,
                dispatchMode: { type },
              }),
            );
          yield* orchestrator.dispatch(
            testCommands.threadCreate({
              commandId: CommandId.make("create"),
              threadId,
              projectId: ProjectId.make("project:mcp-stop"),
              title: "Stop",
              modelSelection,
              worktreePath: cwd,
            }),
          );
          const running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* send("work", "start_immediately");
          yield* worker.drain();
          yield* Fiber.join(running);
          if (queued) yield* send("later", "queue_after_active");
          const before = yield* orchestrator.getThreadProjection(threadId);
          const runningRun = before.runs.find((run) => run.status === "running")!;
          assert.equal(before.runs.filter((run) => run.status === "queued").length, queued ? 1 : 0);
          // A task the thread delegated, running when the thread is stopped.
          const childRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.threadId !== threadId &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const beforeDelegate = lifecycleOracle.observedEvents;
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId: threadId,
            parentRunId: runningRun.id,
            parentNodeId: runningRun.rootNodeId!,
            task: "child work",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          assert.isAbove(lifecycleOracle.observedEvents, beforeDelegate);
          const childThreadId = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!
            .childThreadId!;

          const stopped = yield* service.interruptThread(client, {
            threadId,
            stop: true,
            clientRequestId: "stop",
            ...(stop.reason === undefined ? {} : { reason: stop.reason }),
          });
          assert.deepEqual(stopped, {
            threadId,
            runId: runningRun.id,
            status: "interrupt_requested",
          });
          // An agent's Stop must not read as the user's, on its thread or a task it delegated.
          const interruptMessages = (id: ThreadId) =>
            orchestrator
              .getThreadProjection(id)
              .pipe(
                Effect.map(({ turnItems }) =>
                  turnItems.flatMap((item) =>
                    item.type === "run_interrupt_request" ? [item.message] : [],
                  ),
                ),
              );
          assert.deepEqual(yield* interruptMessages(threadId), [stop.message]);
          assert.deepEqual(yield* interruptMessages(childThreadId), [stop.message]);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "pre-checks descendant modes and remoteChild before stopping parent and passes stopDelegatedTasks=false",
    () =>
      Effect.gen(function* () {
        const callerId = ThreadId.make("thread:caller-limited");
        const parentId = ThreadId.make("thread:parent-supervised");
        const fullChildId = ThreadId.make("thread:child-full-access");
        const dispatched: Array<unknown> = [];
        const stoppedCalls: Array<unknown> = [];
        const callerScope = makeScope({
          environmentId: EnvironmentId.make("env:stop-check"),
          requestNamespace: "provider:stop-check",
          thread: {
            threadId: callerId,
            providerSessionId: "session:stop-check",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        });
        const callerShell = liveThreadShell(callerId, { runtimeMode: "approval-required" });
        const parentShell = liveThreadShell(parentId, { runtimeMode: "approval-required" });
        const fullChildShell = liveThreadShell(fullChildId, { runtimeMode: "full-access" });
        const limitedChildShell = liveThreadShell(fullChildId, {
          runtimeMode: "approval-required",
        });

        const mkRecords = (id: ThreadId, runtimeMode: "full-access" | "approval-required") =>
          Effect.succeed(
            makeThreadProjection({
              thread: { id, runtimeMode },
              runs: [{ id: RunId.make("run:active"), status: "running" }],
            }),
          );

        // 1. Elevated child blocks parent stop before any dispatch.
        const elevatedLayer = layerOrchestratorWithDefaultMocks({
          getThreadShell: (id) =>
            Effect.succeed(
              id === callerId
                ? callerShell
                : id === parentId
                  ? parentShell
                  : id === fullChildId
                    ? fullChildShell
                    : null,
            ),
          getThreadRecords: (id) =>
            mkRecords(id, id === fullChildId ? "full-access" : "approval-required"),
          getProjectThreadRecords: ({ threadId: id }) =>
            mkRecords(id, id === fullChildId ? "full-access" : "approval-required"),
          listAppOwnedChildThreadIds: (id) => Effect.succeed(id === parentId ? [fullChildId] : []),
          dispatch: (cmd) =>
            Effect.sync(() => {
              dispatched.push(cmd);
              return { sequence: 1, storedEvents: [] };
            }) as never,
          stopDelegatedTasks: (input) =>
            Effect.sync(() => {
              stoppedCalls.push(input);
            }),
        });
        const elevatedErr = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((svc) =>
            svc.interruptThread(callerScope, { threadId: parentId, stop: true }),
          ),
          Effect.flip,
          Effect.provide(elevatedLayer),
        );
        assert.equal(elevatedErr.code, "runtime_mode_escalation_denied");
        assert.deepEqual(dispatched, []);
        assert.deepEqual(stoppedCalls, []);

        // 2. Legacy remoteChild under a mode-limited caller blocks stop before any dispatch.
        const mkRemoteRecords = (id: ThreadId) =>
          Effect.succeed(
            makeThreadProjection({
              thread: {
                id,
                runtimeMode: "approval-required",
              },
              runs: [{ id: RunId.make("run:active"), status: "running" }],
              subagents:
                id === parentId
                  ? [
                      {
                        id: NodeId.make("task:remote"),
                        status: "running",
                        origin: "app_owned",
                        remoteChild: {
                          environmentId: EnvironmentId.make("env:remote"),
                          threadId: ThreadId.make("thread:remote"),
                          label: "Remote",
                        },
                      },
                    ]
                  : [],
            }),
          );
        const remoteLayer = layerOrchestratorWithDefaultMocks({
          getThreadShell: (id) =>
            Effect.succeed(id === callerId ? callerShell : id === parentId ? parentShell : null),
          getThreadRecords: mkRemoteRecords,
          getProjectThreadRecords: ({ threadId: id }) => mkRemoteRecords(id),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          dispatch: (cmd) =>
            Effect.sync(() => {
              dispatched.push(cmd);
              return { sequence: 1, storedEvents: [] };
            }) as never,
          stopDelegatedTasks: (input) =>
            Effect.sync(() => {
              stoppedCalls.push(input);
            }),
        });
        const remoteErr = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((svc) =>
            svc.interruptThread(callerScope, { threadId: parentId, stop: true }),
          ),
          Effect.flip,
          Effect.provide(remoteLayer),
        );
        assert.equal(remoteErr.code, "invalid_request");
        assert.include(remoteErr.message, "linked environment");
        assert.deepEqual(dispatched, []);
        assert.deepEqual(stoppedCalls, []);

        // 3. Permitted stop dispatches thread.stop with stopDelegatedTasks: false and calls stopDelegatedTasks once.
        const allowedLayer = layerOrchestratorWithDefaultMocks({
          getThreadShell: (id) =>
            Effect.succeed(
              id === callerId
                ? callerShell
                : id === parentId
                  ? parentShell
                  : id === fullChildId
                    ? limitedChildShell
                    : null,
            ),
          getThreadRecords: (id) => mkRecords(id, "approval-required"),
          getProjectThreadRecords: ({ threadId: id }) => mkRecords(id, "approval-required"),
          listAppOwnedChildThreadIds: (id) => Effect.succeed(id === parentId ? [fullChildId] : []),
          dispatch: (cmd) =>
            Effect.sync(() => {
              dispatched.push(cmd);
              return { sequence: 1, storedEvents: [] };
            }) as never,
          stopDelegatedTasks: (input) =>
            Effect.sync(() => {
              stoppedCalls.push(input);
            }),
        });
        yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((svc) =>
            svc.interruptThread(callerScope, { threadId: parentId, stop: true }),
          ),
          Effect.provide(allowedLayer),
        );
        assert.lengthOf(dispatched, 1);
        assert.deepInclude(dispatched[0] as Record<string, unknown>, {
          type: "thread.stop",
          threadId: parentId,
          stopDelegatedTasks: false,
        });
        assert.lengthOf(stoppedCalls, 1);
      }),
  );
});
