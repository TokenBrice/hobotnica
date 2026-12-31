import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ChiefOfStaffScope,
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentTelemetryFrame,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import { LiveStreamBufferError } from "../lib/LiveStreamBudget.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProjectionStoreSetupError } from "./projection/errors.ts";
import { threadShellFromProjection } from "./testkit/threadShellOracle.ts";
import * as SubagentActivityHub from "./SubagentActivityHub.ts";
import { planProgressFromSteps } from "./subagentDiagnostics.ts";
import {
  messageFixture,
  providerThreadFixture,
  runFixture,
  threadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");
const SESSION_1 = ProviderSessionId.make("psession-1");

function makeSubagentRecord(
  overrides: Partial<OrchestrationV2Subagent> & {
    readonly id: NodeId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2Subagent {
  const now = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");
  return {
    id: overrides.id,
    threadId: overrides.threadId,
    runId: overrides.runId ?? RunId.make("run-1"),
    parentNodeId: overrides.parentNodeId ?? NodeId.make("node-root"),
    origin: overrides.origin ?? "app_owned",
    createdBy: "agent",
    driver: overrides.driver ?? CLAUDE_DRIVER,
    providerInstanceId: overrides.providerInstanceId ?? CLAUDE_INSTANCE,
    providerThreadId: overrides.providerThreadId ?? null,
    childThreadId: overrides.childThreadId ?? null,
    nativeTaskRef: null,
    prompt: overrides.prompt ?? "Inspect module and report findings",
    title: overrides.title ?? "Researcher",
    model: overrides.model ?? "claude-sonnet-4-5",
    status: overrides.status ?? "running",
    result: overrides.result ?? null,
    startedAt: overrides.startedAt === undefined ? now : overrides.startedAt,
    completedAt: overrides.completedAt ?? null,
    updatedAt: overrides.updatedAt ?? now,
    ...(overrides.modelSelection === undefined ? {} : { modelSelection: overrides.modelSelection }),
    ...(overrides.progress === undefined ? {} : { progress: overrides.progress }),
    ...(overrides.executionTimeoutMs === undefined
      ? {}
      : { executionTimeoutMs: overrides.executionTimeoutMs }),
    ...(overrides.cancellationReason === undefined
      ? {}
      : { cancellationReason: overrides.cancellationReason }),
    ...(overrides.cancelledRunId === undefined ? {} : { cancelledRunId: overrides.cancelledRunId }),
  };
}

describe("SubagentActivityHub", () => {
  it.effect(
    "keys app_owned by childThreadId and provider_native by subagentId without colliding with the parent root",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const parentId = ThreadId.make("thread-parent");
        const childId = ThreadId.make("thread-child-app");
        const nativeSubId = NodeId.make("sub-native-1");
        const appSubId = NodeId.make("sub-app-1");
        const now = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");

        // Parent root thread receives provider thread + tool activity
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CODEX_INSTANCE,
          threadId: parentId,
          event: {
            type: "provider_thread.updated",
            driver: CODEX_DRIVER,
            providerThread: providerThreadFixture({
              id: ProviderThreadId.make("pt-parent"),
              driver: CODEX_DRIVER,
              providerInstanceId: CODEX_INSTANCE,
              providerSessionId: SESSION_1,
              appThreadId: parentId,
              nativeThreadRef: {
                driver: CODEX_DRIVER,
                nativeId: "native-parent-session",
                strength: "strong",
              },
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              contextUsage: null,
              createdAt: now,
            }),
          },
        });

        // Spawn provider_native child (childThreadId: null) + app_owned child (childThreadId: childId)
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: nativeSubId,
              threadId: parentId,
              origin: "provider_native",
              childThreadId: null,
              title: "Native Explorer",
            }),
          },
        });
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: appSubId,
              threadId: parentId,
              origin: "app_owned",
              childThreadId: childId,
              title: "App Worker",
            }),
          },
        });

        // Tool item emitted for the provider_native child carries threadId=parentId, nodeId=nativeSubId
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "turn_item.updated",
            driver: CLAUDE_DRIVER,
            turnItem: turnItemFixture({
              id: TurnItemId.make("item-native-edit"),
              threadId: parentId,
              runId: RunId.make("run-1"),
              nodeId: nativeSubId,
              ordinal: 1,
              status: "running",
              title: "Edit hub",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "file_change",
              fileName: "/workspace/src/app.ts",
            }),
          },
        });

        const all = yield* hub.getSnapshot();
        assert.equal(all.length, 3);

        const expectedNativeKey = SubagentActivityHub.nativeSubagentEntryKey(parentId, nativeSubId);
        const parentEntry = all.find((entry) => entry.key === parentId);
        const nativeEntry = all.find((entry) => entry.key === expectedNativeKey);
        const appEntry = all.find((entry) => entry.key === childId);

        assert.isDefined(parentEntry);
        assert.equal(parentEntry?.origin, "root");
        assert.equal(parentEntry?.nativeSessionId, "native-parent-session");
        assert.equal(parentEntry?.workingSet.length, 0);

        assert.isDefined(nativeEntry);
        assert.equal(nativeEntry?.origin, "provider_native");
        assert.equal(nativeEntry?.owningThreadId, parentId);
        assert.equal(nativeEntry?.childThreadId, null);
        assert.equal(nativeEntry?.phase, "tool_running");
        assert.equal(nativeEntry?.activeToolName, "file_change");
        assert.deepStrictEqual(
          nativeEntry?.workingSet.map((w) => ({ path: w.path, op: w.op, source: w.source })),
          [{ path: "/workspace/src/app.ts", op: "edit", source: "push" }],
        );

        assert.isDefined(appEntry);
        assert.equal(appEntry?.origin, "app_owned");
        assert.equal(appEntry?.subagentId, appSubId);
        assert.equal(appEntry?.childThreadId, childId);

        // Filtered snapshot for parentThreadId excludes the root itself and returns both subagents
        const filtered = yield* hub.getSnapshot({ parentThreadId: parentId });
        assert.deepStrictEqual(
          filtered.map((entry) => entry.key).toSorted(),
          [expectedNativeKey, childId].toSorted(),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "assigns first-class waveId per contiguous delegation burst and increments on parent assistant text",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const parentId = ThreadId.make("thread-wave-parent");
        const runId = RunId.make("run-wave-1");
        const now = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");

        // Wave 1 burst: two subagents spawned together
        for (const id of ["sub-w1-a", "sub-w1-b"]) {
          yield* hub.ingestProviderEvent({
            providerSessionId: SESSION_1,
            providerInstanceId: CLAUDE_INSTANCE,
            threadId: parentId,
            runId,
            event: {
              type: "subagent.updated",
              driver: CLAUDE_DRIVER,
              subagent: makeSubagentRecord({
                id: NodeId.make(id),
                threadId: parentId,
                runId,
                origin: "provider_native",
              }),
            },
          });
        }

        // Native child writes assistant text -> must NOT bump parent's wave!
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          runId,
          event: {
            type: "message.updated",
            driver: CLAUDE_DRIVER,
            message: messageFixture({
              id: MessageId.make("msg-native-child"),
              threadId: parentId,
              runId,
              nodeId: NodeId.make("sub-w1-a"),
              role: "assistant",
              text: "Child intermediate note",
              createdBy: "agent",
              creationSource: "provider",
              createdAt: now,
            }),
          },
        });

        // Third subagent still in Wave 1
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          runId,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: NodeId.make("sub-w1-c"),
              threadId: parentId,
              runId,
              origin: "provider_native",
            }),
          },
        });

        // Parent orchestrator writes non-empty assistant text between bursts -> closes wave 1
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CODEX_INSTANCE,
          threadId: parentId,
          runId,
          event: {
            type: "message.updated",
            driver: CODEX_DRIVER,
            message: messageFixture({
              id: MessageId.make("msg-parent-between-waves"),
              threadId: parentId,
              runId,
              nodeId: NodeId.make("node-root"),
              role: "assistant",
              text: "Synthesizing wave 1 findings, launching verification wave.",
              createdBy: "agent",
              creationSource: "provider",
              createdAt: now,
            }),
          },
        });

        // Wave 2 burst
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          runId,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: NodeId.make("sub-w2-a"),
              threadId: parentId,
              runId,
              origin: "provider_native",
            }),
          },
        });

        const overlay = yield* hub.getOverlayForThread(parentId);
        assert.equal(overlay.get("sub-w1-a")?.waveId, "run-wave-1:wave-1");
        assert.equal(overlay.get("sub-w1-b")?.waveId, "run-wave-1:wave-1");
        assert.equal(overlay.get("sub-w1-c")?.waveId, "run-wave-1:wave-1");
        assert.equal(overlay.get("sub-w2-a")?.waveId, "run-wave-1:wave-2");
      }).pipe(Effect.scoped),
  );

  it.effect("closes a delegation burst on parent text that lands during a project lookup", () => {
    const parentId = ThreadId.make("thread-wave-lookup");
    const runId = RunId.make("run-wave-lookup");
    const projectId = ProjectId.make("project-wave-lookup");
    const now = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");
    const project = {
      id: projectId,
      title: "Lookup Project",
      workspaceRoot: "/workspace/lookup",
      defaultModelSelection: null,
      scripts: [],
      createdAt: DateTime.formatIso(now),
      updatedAt: DateTime.formatIso(now),
    };
    return Effect.gen(function* () {
      const lookupHeld = yield* Deferred.make<void>();
      const releaseLookup = yield* Deferred.make<void>();
      let lookups = 0;
      const hub = yield* SubagentActivityHub.make().pipe(
        Effect.provide(
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([]),
            getShell: () =>
              Effect.gen(function* () {
                lookups += 1;
                // The first lookup caches the parent without a project name; the second is child A's.
                if (lookups === 1) return Option.none();
                if (lookups === 2) {
                  yield* Deferred.succeed(lookupHeld, undefined);
                  yield* Deferred.await(releaseLookup);
                }
                return Option.some(project);
              }),
          }),
        ),
      );
      const delegate = (id: string) =>
        hub.ingestDomainEvent({
          id: EventId.make(`evt-${id}`),
          type: "subagent.updated",
          threadId: parentId,
          runId,
          occurredAt: now,
          payload: makeSubagentRecord({
            id: NodeId.make(id),
            threadId: parentId,
            runId,
            origin: "provider_native",
          }),
        });

      yield* hub.ingestDomainEvent({
        id: EventId.make("evt-wave-lookup-parent"),
        type: "thread.created",
        threadId: parentId,
        occurredAt: now,
        payload: threadFixture({
          createdBy: "user",
          creationSource: "web",
          id: parentId,
          projectId,
          title: "Parent",
          providerInstanceId: CODEX_INSTANCE,
          modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: now,
        }),
      });

      const childA = yield* delegate("child-a").pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(lookupHeld);
      yield* hub.ingestProviderEvent({
        providerSessionId: SESSION_1,
        providerInstanceId: CODEX_INSTANCE,
        threadId: parentId,
        runId,
        event: {
          type: "message.updated",
          driver: CODEX_DRIVER,
          message: messageFixture({
            id: MessageId.make("msg-parent-during-lookup"),
            threadId: parentId,
            runId,
            nodeId: NodeId.make("node-root"),
            role: "assistant",
            text: "First delegation is out; starting the next one.",
            createdBy: "agent",
            creationSource: "provider",
            createdAt: now,
          }),
        },
      });
      assert.isUndefined(childA.pollUnsafe());
      yield* Deferred.succeed(releaseLookup, undefined);
      yield* Fiber.join(childA);
      yield* delegate("child-b");

      const overlay = yield* hub.getOverlayForThread(parentId);
      assert.equal(overlay.get("child-a")?.projectName, "Lookup Project");
      assert.equal(overlay.get("child-a")?.waveId, `${runId}:wave-1`);
      assert.equal(overlay.get("child-b")?.waveId, `${runId}:wave-2`);
    }).pipe(Effect.scoped);
  });

  it.effect(
    "enforces bounded capacity without ever evicting active entries or entries with pendingActions",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make({ maxEntries: 4 });
        const parentId = ThreadId.make("thread-evict");

        // 2 active entries + 1 settled entry WITH pending action + 3 settled evictable entries
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: NodeId.make("active-1"),
              threadId: parentId,
              status: "running",
            }),
          },
        });
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: NodeId.make("pending-action-entry"),
              threadId: parentId,
              status: "completed",
              completedAt: DateTime.makeUnsafe("2026-11-27T00:00:01.000Z"),
            }),
          },
        });
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "runtime_request.updated",
            driver: CLAUDE_DRIVER,
            threadId: parentId,
            runtimeRequest: {
              id: RuntimeRequestId.make("req-hold"),
              nodeId: NodeId.make("pending-action-entry"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: SESSION_1 },
              createdAt: DateTime.makeUnsafe("2026-11-27T00:00:02.000Z"),
              resolvedAt: null,
            },
          },
        });

        for (let i = 1; i <= 4; i++) {
          yield* hub.ingestProviderEvent({
            providerSessionId: SESSION_1,
            providerInstanceId: CLAUDE_INSTANCE,
            threadId: parentId,
            event: {
              type: "subagent.updated",
              driver: CLAUDE_DRIVER,
              subagent: makeSubagentRecord({
                id: NodeId.make(`settled-${i}`),
                threadId: parentId,
                status: "completed",
                completedAt: DateTime.makeUnsafe(`2026-11-27T00:00:1${i}.000Z`),
              }),
            },
          });
        }

        const snapshot = yield* hub.getSnapshot();
        const keys = new Set(snapshot.map((entry) => entry.key));
        assert.equal(snapshot.length, 4);
        assert.isTrue(keys.has(SubagentActivityHub.nativeSubagentEntryKey(parentId, "active-1")));
        assert.isTrue(
          keys.has(SubagentActivityHub.nativeSubagentEntryKey(parentId, "pending-action-entry")),
        );
        assert.isFalse(keys.has(SubagentActivityHub.nativeSubagentEntryKey(parentId, "settled-1")));
        assert.isFalse(keys.has(SubagentActivityHub.nativeSubagentEntryKey(parentId, "settled-2")));
        assert.isTrue(keys.has(SubagentActivityHub.nativeSubagentEntryKey(parentId, "settled-3")));
        assert.isTrue(keys.has(SubagentActivityHub.nativeSubagentEntryKey(parentId, "settled-4")));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "throttles cockpit subscribers at 250ms while bridge subscribers edge-flush immediately on approvals and terminal events",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make({
          cockpitThrottleMs: 250,
          bridgeThrottleMs: 125,
        });
        const parentId = ThreadId.make("thread-cadence");
        const subId = NodeId.make("sub-cadence-1");
        const now = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");

        const cockpitFrames = yield* Queue.unbounded<OrchestrationV2SubagentTelemetryFrame>();
        const bridgeFrames = yield* Queue.unbounded<OrchestrationV2SubagentTelemetryFrame>();

        const cockpitFiber = yield* hub.subscribe({ parentThreadId: parentId }).pipe(
          Stream.runForEach((frame) => Queue.offer(cockpitFrames, frame)),
          Effect.forkScoped,
        );
        const bridgeFiber = yield* hub.subscribeBridge().pipe(
          Stream.runForEach((frame) => Queue.offer(bridgeFrames, frame)),
          Effect.forkScoped,
        );

        yield* TestClock.adjust(0);
        // Both receive initial snapshots immediately
        assert.equal((yield* Queue.take(cockpitFrames)).type, "snapshot");
        assert.equal((yield* Queue.take(bridgeFrames)).type, "snapshot");

        // First subagent start -> edge event: bridge flushes immediately, cockpit waits 250ms!
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({ id: subId, threadId: parentId, status: "running" }),
          },
        });
        yield* TestClock.adjust(0);

        const bridgeStart = yield* Queue.take(bridgeFrames);
        assert.equal(bridgeStart.type, "upsert");
        assert.equal(yield* Queue.size(cockpitFrames), 0);

        // Plan progress update (non-edge) -> bridge throttles 125ms
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "plan.updated",
            driver: CLAUDE_DRIVER,
            plan: {
              id: PlanId.make("plan-1"),
              threadId: parentId,
              runId: RunId.make("run-1"),
              nodeId: subId,
              status: "active",
              kind: "todo_list",
              steps: [
                { id: "s1", text: "Read files", status: "completed" },
                { id: "s2", text: "Write tests", status: "running" },
              ],
            },
          },
        });
        yield* TestClock.adjust(50);
        assert.equal(yield* Queue.size(bridgeFrames), 0);
        assert.equal(yield* Queue.size(cockpitFrames), 0);

        // Secret request opens (strictly redacted) -> edge event! Bridge flushes immediately even during 125ms cooldown!
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "turn_item.updated",
            driver: CLAUDE_DRIVER,
            turnItem: turnItemFixture({
              id: TurnItemId.make("item-secret-1"),
              threadId: parentId,
              runId: RunId.make("run-1"),
              nodeId: subId,
              ordinal: 2,
              status: "waiting",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "secret_request",
              label: "API Key",
              reason: "Needed for integration call",
              placeholder: "sk-live-secret-placeholder",
              secretStatus: "pending",
            }),
          },
        });
        yield* TestClock.adjust(0);
        const bridgeSecret = yield* Queue.take(bridgeFrames);
        assert.equal(bridgeSecret.type, "upsert");
        if (bridgeSecret.type === "upsert") {
          const entry = bridgeSecret.entries[0]!;
          assert.equal(entry.phase, "awaiting_approval");
          assert.equal(entry.pendingActions.length, 1);
          assert.equal(entry.pendingActions[0]?.kind, "secret");
          assert.equal(entry.pendingActions[0]?.audience, "operator");
          assert.equal(entry.pendingActions[0]?.summary, "API Key");
          // Strictly redacted: placeholder/reason must never leak into summary
          assert.isFalse(
            JSON.stringify(entry.pendingActions).includes("sk-live-secret-placeholder"),
          );
        }

        // Advance past 250ms total -> cockpit receives one coalesced upsert with latest state
        yield* TestClock.adjust(210);
        const cockpitUpsert = yield* Queue.take(cockpitFrames);
        assert.equal(cockpitUpsert.type, "upsert");
        if (cockpitUpsert.type === "upsert") {
          assert.equal(cockpitUpsert.entries[0]?.planProgress?.completed, 1);
          assert.equal(cockpitUpsert.entries[0]?.planProgress?.total, 2);
          assert.equal(cockpitUpsert.entries[0]?.phase, "awaiting_approval");
        }

        yield* Fiber.interrupt(cockpitFiber);
        yield* Fiber.interrupt(bridgeFiber);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "populates batched activeSubagentCount and pendingOperatorActionCount on thread shells and paginates getThreadSubagents",
    () => {
      const layerDb = SqliteTestkit.layerMemory;
      const layerStore = ProjectionStore.layer.pipe(Layer.provide(layerDb));
      return Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = DateTime.makeUnsafe("2026-11-27T01:00:00.000Z");
        const projectId = ProjectId.make("project-shell-counters");
        const threadId = ThreadId.make("thread-shell-counters");
        const runId = RunId.make("run-shell-counters");

        yield* store.apply({
          id: EventId.make("evt-t1"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: threadFixture({
            id: threadId,
            projectId,
            title: "Parent thread",
            providerInstanceId: CODEX_INSTANCE,
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            createdAt: now,
          }),
        });

        yield* store.apply({
          id: EventId.make("evt-r1"),
          type: "run.created",
          threadId,
          runId,
          occurredAt: now,
          payload: runFixture({
            id: runId,
            threadId,
            providerInstanceId: CODEX_INSTANCE,
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            userMessageId: MessageId.make("msg-1"),
            rootNodeId: NodeId.make("node-root"),
            status: "running",
            requestedAt: now,
            startedAt: now,
          }),
        });

        // 2 active subagents + 1 completed subagent
        for (const [idx, status] of [
          [1, "running" as const],
          [2, "waiting" as const],
          [3, "completed" as const],
        ] as const) {
          yield* store.apply({
            id: EventId.make(`evt-sub-${idx}`),
            type: "subagent.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: makeSubagentRecord({
              id: NodeId.make(`sub-page-${idx}`),
              threadId,
              runId,
              status,
              startedAt: DateTime.makeUnsafe(`2026-11-27T01:00:0${idx}.000Z`),
              updatedAt: DateTime.makeUnsafe(`2026-11-27T01:00:0${idx}.000Z`),
            }),
          });
        }

        // 1 pending approval runtime request + 1 waiting secret_request turn item = 2 operator actions
        yield* store.apply({
          id: EventId.make("evt-req-1"),
          type: "runtime-request.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("rreq-op-1"),
            nodeId: NodeId.make("node-root"),
            providerTurnId: ProviderTurnId.make("pturn-1"),
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "live", providerSessionId: SESSION_1 },
            createdAt: now,
            resolvedAt: null,
          },
        });
        yield* store.apply({
          id: EventId.make("evt-secret-1"),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make("item-secret-op-1"),
            threadId,
            runId,
            nodeId: NodeId.make("node-root"),
            ordinal: 1,
            status: "waiting",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "secret_request",
            label: "Deploy token",
            reason: "Push image",
            secretStatus: "pending",
          }),
        });

        const snapshot = yield* store.getShellSnapshot();
        const shellFromBatch = snapshot.threads.find((t) => t.id === threadId);
        assert.equal(shellFromBatch?.activeSubagentCount, 2);
        assert.equal(shellFromBatch?.pendingOperatorActionCount, 2);

        const singleShell = yield* store.getThreadShell(threadId);
        assert.equal(singleShell?.activeSubagentCount, 2);
        assert.equal(singleShell?.pendingOperatorActionCount, 2);

        // Paginate subagents with limit 2
        const page1 = yield* store.listThreadSubagentsPage({ threadId, limit: 2 });
        assert.equal(page1.subagents.length, 2);
        assert.isNotNull(page1.nextCursor);
        assert.deepStrictEqual(
          page1.subagents.map((s) => s.id),
          ["sub-page-3", "sub-page-2"],
        );

        const page2 = yield* store.listThreadSubagentsPage({
          threadId,
          cursor: page1.nextCursor!,
          limit: 2,
        });
        assert.equal(page2.subagents.length, 1);
        assert.isNull(page2.nextCursor);
        assert.deepStrictEqual(
          page2.subagents.map((s) => s.id),
          ["sub-page-1"],
        );
      }).pipe(Effect.provide(Layer.mergeAll(layerDb, layerStore)));
    },
  );

  it.effect(
    "isolates provider_native subagents sharing the same subagentId across distinct parent threads",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const parentA = ThreadId.make("thread-parent-A");
        const parentB = ThreadId.make("thread-parent-B");
        const runA = RunId.make("run-A");
        const runB = RunId.make("run-B");
        const sharedSubId = NodeId.make("sub-1");
        const now = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");

        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentA,
          runId: runA,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: sharedSubId,
              threadId: parentA,
              runId: runA,
              origin: "provider_native",
              childThreadId: null,
              title: "Worker A",
            }),
          },
        });
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentB,
          runId: runB,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: sharedSubId,
              threadId: parentB,
              runId: runB,
              origin: "provider_native",
              childThreadId: null,
              title: "Worker B",
            }),
          },
        });

        // Tool item on parentA's sub-1 must only update parentA's entry.
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentA,
          runId: runA,
          event: {
            type: "turn_item.updated",
            driver: CLAUDE_DRIVER,
            turnItem: turnItemFixture({
              id: TurnItemId.make("item-parent-a-tool"),
              threadId: parentA,
              runId: runA,
              nodeId: sharedSubId,
              ordinal: 1,
              status: "running",
              title: "Run tests",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "command_execution",
              input: "vp test run",
            }),
          },
        });

        const snapshot = yield* hub.getSnapshot();
        assert.equal(snapshot.length, 2);

        const entryA = snapshot.find(
          (entry) => entry.key === SubagentActivityHub.nativeSubagentEntryKey(parentA, sharedSubId),
        );
        const entryB = snapshot.find(
          (entry) => entry.key === SubagentActivityHub.nativeSubagentEntryKey(parentB, sharedSubId),
        );
        assert.isDefined(entryA);
        assert.isDefined(entryB);
        assert.equal(entryA?.owningThreadId, parentA);
        assert.equal(entryB?.owningThreadId, parentB);
        assert.equal(entryA?.waveId, "run-A:wave-1");
        assert.equal(entryB?.waveId, "run-B:wave-1");
        assert.equal(entryA?.phase, "tool_running");
        assert.equal(entryB?.phase, "thinking");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "does not create phantom starting entries for idle threads and resolves cached metadata and dynamic project names when real work begins",
    () => {
      const layerDb = SqliteTestkit.layerMemory;
      const layerProjects = ProjectStore.layer.pipe(Layer.provide(layerDb));
      return Effect.gen(function* () {
        const projectStore = yield* ProjectStore.ProjectStoreV2;
        const hub = yield* SubagentActivityHub.make();
        const now = DateTime.makeUnsafe("2026-11-27T02:00:00.000Z");
        const lateProjectId = ProjectId.make("project-created-after-boot");

        // Create a project AFTER hub boot to verify dynamic on-demand projectName resolution.
        yield* projectStore.apply({
          sequence: 1,
          eventId: EventId.make("evt-proj-late"),
          type: "project.created",
          aggregateKind: "project",
          aggregateId: lateProjectId,
          occurredAt: DateTime.formatIso(now),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId: lateProjectId,
            title: "Dynamic Project",
            workspaceRoot: "/workspace/dynamic",
            defaultModelSelection: null,
            scripts: [],
            createdAt: DateTime.formatIso(now),
            updatedAt: DateTime.formatIso(now),
          },
        });

        // Create and rename 300 idle threads with no runs.
        for (let i = 0; i < 300; i += 1) {
          const threadId = ThreadId.make(`thread-idle-${i}`);
          const baseThread = threadFixture({
            createdBy: "user" as const,
            creationSource: "web" as const,
            id: threadId,
            projectId: lateProjectId,
            title: `Idle Thread ${i}`,
            providerInstanceId: CODEX_INSTANCE,
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            worktreePath: `/workspace/dynamic/wt-${i}`,
            createdAt: now,
          });
          yield* hub.ingestDomainEvent({
            id: EventId.make(`evt-idle-create-${i}`),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: baseThread,
          });
          yield* hub.ingestDomainEvent({
            id: EventId.make(`evt-idle-rename-${i}`),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: { ...baseThread, title: `Renamed Idle ${i}` },
          });
        }

        // Zero phantom active entries exist!
        assert.equal((yield* hub.getSnapshot()).length, 0);

        // When real work starts on thread-idle-299, it inherits cached title, model, cwd, and dynamic projectName.
        const activeThreadId = ThreadId.make("thread-idle-299");
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-run-start-299"),
          type: "run.updated",
          threadId: activeThreadId,
          runId: RunId.make("run-299"),
          occurredAt: now,
          payload: runFixture({
            id: RunId.make("run-299"),
            threadId: activeThreadId,
            providerInstanceId: CODEX_INSTANCE,
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            userMessageId: MessageId.make("msg-299"),
            rootNodeId: NodeId.make("node-root-299"),
            status: "running",
            requestedAt: now,
            startedAt: now,
          }),
        });

        const waveTime = DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 1_000);
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-wave-create-299"),
          type: "wave.created",
          threadId: activeThreadId,
          runId: RunId.make("run-299"),
          occurredAt: waveTime,
          payload: {
            waveId: "wave-299",
            clientRequestId: "wave-client-299",
            fingerprint: "fingerprint",
            rosterName: "Schema Review",
            maxParallel: 1,
            wakePolicy: "all_settled",
            parentNodeId: NodeId.make("node-root-299"),
            members: [
              {
                seatId: "reviewer",
                brief: "Review schemas.",
                modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            ],
          },
        });

        const snapshot = yield* hub.getSnapshot();
        assert.equal(snapshot.length, 1);
        const entry = snapshot[0]!;
        assert.equal(entry.key, activeThreadId);
        assert.equal(entry.title, "Renamed Idle 299");
        assert.equal(entry.model, "gpt-5.4");
        assert.equal(entry.cwd, "/workspace/dynamic/wt-299");
        assert.equal(entry.projectName, "Dynamic Project");
        assert.equal(entry.phase, "thinking");
        assert.equal(entry.rosterName, "Schema Review");
        assert.equal(entry.lastTurnActivityAtMs, DateTime.toEpochMillis(now));
        assert.equal(entry.updatedAtMs, DateTime.toEpochMillis(waveTime));

        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-wave-settle-299"),
          type: "wave.settled",
          threadId: activeThreadId,
          occurredAt: waveTime,
          payload: { waveId: "wave-299" },
        });
        assert.equal((yield* hub.getSnapshot())[0]?.rosterName, undefined);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layerDb, layerProjects)));
    },
  );

  it.effect(
    "ignores lagging EventSink runtime-request pending events after live tap already resolved them",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const threadId = ThreadId.make("thread-staleness");
        const reqId = RuntimeRequestId.make("req-stale-1");
        const createdAt = DateTime.makeUnsafe("2026-11-27T03:00:00.000Z");
        const resolvedAt = DateTime.makeUnsafe("2026-11-27T03:00:05.000Z");

        // 1. Live tap delivers pending request
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId,
          event: {
            type: "runtime_request.updated",
            driver: CLAUDE_DRIVER,
            threadId,
            runtimeRequest: {
              id: reqId,
              nodeId: NodeId.make("node-root"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: SESSION_1 },
              createdAt,
              resolvedAt: null,
            },
          },
        });
        assert.equal((yield* hub.getSnapshot())[0]?.phase, "awaiting_approval");
        assert.equal((yield* hub.getSnapshot())[0]?.pendingActions.length, 1);

        // 2. Live tap delivers resolved request
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId,
          event: {
            type: "runtime_request.updated",
            driver: CLAUDE_DRIVER,
            threadId,
            runtimeRequest: {
              id: reqId,
              nodeId: NodeId.make("node-root"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "resolved",
              responseCapability: { type: "live", providerSessionId: SESSION_1 },
              createdAt,
              resolvedAt,
            },
          },
        });
        assert.equal((yield* hub.getSnapshot())[0]?.phase, "thinking");
        assert.equal((yield* hub.getSnapshot())[0]?.pendingActions.length, 0);

        // 3. Lagging EventSink delivers stale pending event for the same request -> MUST BE IGNORED
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-lagging-pending"),
          type: "runtime-request.updated",
          threadId,
          occurredAt: createdAt,
          payload: {
            id: reqId,
            nodeId: NodeId.make("node-root"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "live", providerSessionId: SESSION_1 },
            createdAt,
            resolvedAt: null,
          },
        });

        const afterLag = (yield* hub.getSnapshot())[0]!;
        assert.equal(afterLag.phase, "thinking");
        assert.equal(afterLag.pendingActions.length, 0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps entry active on non-fatal error turn items and clears supersedes on subsequent updates",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const parentId = ThreadId.make("thread-minor-parent");
        const childId = ThreadId.make("thread-minor-child");
        const subId = NodeId.make("sub-minor-1");
        const now = DateTime.makeUnsafe("2026-11-27T04:00:00.000Z");
        const later = DateTime.makeUnsafe("2026-11-27T04:00:02.000Z");

        // Start native without childThreadId -> migrates to childId with supersedes
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: subId,
              threadId: parentId,
              origin: "provider_native",
              childThreadId: null,
              updatedAt: now,
            }),
          },
        });
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: subId,
              threadId: parentId,
              origin: "provider_native",
              childThreadId: childId,
              updatedAt: later,
            }),
          },
        });
        const migrated = (yield* hub.getSnapshot()).find((e) => e.key === childId);
        assert.equal(
          migrated?.supersedes,
          SubagentActivityHub.nativeSubagentEntryKey(parentId, subId),
        );

        // Non-fatal error turn item updates label and clears supersedes, but does NOT mark terminal failed!
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: childId,
          event: {
            type: "turn_item.updated",
            driver: CLAUDE_DRIVER,
            turnItem: turnItemFixture({
              id: TurnItemId.make("item-nonfatal-error"),
              threadId: childId,
              runId: RunId.make("run-1"),
              nodeId: null,
              ordinal: 1,
              status: "failed",
              startedAt: later,
              completedAt: later,
              updatedAt: later,
              type: "error",
              failure: {
                class: "usage_limit",
                message: "Temporary rate limit, retrying",
                code: null,
                retryable: true,
              },
            }),
          },
        });

        const afterErrorItem = (yield* hub.getSnapshot()).find((e) => e.key === childId)!;
        assert.equal(afterErrorItem.phase, "thinking");
        assert.isNull(afterErrorItem.completedAtMs);
        assert.equal(afterErrorItem.currentActivityLabel, "Temporary rate limit, retrying");
        assert.isUndefined(afterErrorItem.supersedes);

        // Terminal turn failure marks phase failed
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: childId,
          event: {
            type: "turn.terminal",
            driver: CLAUDE_DRIVER,
            providerThreadId: ProviderThreadId.make("pt-minor"),
            providerTurnId: ProviderTurnId.make("pturn-minor"),
            runOrdinal: 1,
            failureItemOrdinal: 2,
            status: "failed",
            failure: {
              class: "provider_error",
              message: "Fatal turn failure",
              code: null,
              retryable: false,
            },
            threadDisposition: "reusable",
          },
        });
        const afterTerminal = (yield* hub.getSnapshot()).find((e) => e.key === childId)!;
        assert.equal(afterTerminal.phase, "failed");
        assert.isNotNull(afterTerminal.completedAtMs);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "computes deterministic waveId in ProjectionStore.listThreadSubagentsPage and matches rolled_back shell counter parity",
    () => {
      const layerDb = SqliteTestkit.layerMemory;
      const layerStore = ProjectionStore.layer.pipe(Layer.provide(layerDb));
      return Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = DateTime.makeUnsafe("2026-11-27T05:00:00.000Z");
        const projectId = ProjectId.make("project-wave-parity");
        const threadId = ThreadId.make("thread-wave-parity");
        const runLive = RunId.make("run-wave-live");
        const runRolledBack = RunId.make("run-wave-rolledback");

        yield* store.apply({
          id: EventId.make("evt-wp-thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: threadFixture({
            id: threadId,
            projectId,
            title: "Wave parity thread",
            providerInstanceId: CODEX_INSTANCE,
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            createdAt: now,
          }),
        });

        for (const [runId, ordinal, status] of [
          [runLive, 1, "running" as const],
          [runRolledBack, 2, "rolled_back" as const],
        ] as const) {
          yield* store.apply({
            id: EventId.make(`evt-wp-run-${ordinal}`),
            type: "run.created",
            threadId,
            runId,
            occurredAt: now,
            payload: runFixture({
              id: runId,
              threadId,
              ordinal,
              providerInstanceId: CODEX_INSTANCE,
              modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
              userMessageId: MessageId.make(`msg-wp-${ordinal}`),
              rootNodeId: NodeId.make(`node-wp-root-${ordinal}`),
              status,
              requestedAt: now,
              startedAt: now,
              completedAt: status === "rolled_back" ? now : null,
            }),
          });
        }

        // Wave 1: sub-1 (ordinal 1), sub-2 (ordinal 2), child assistant message (ordinal 3, must NOT split wave!)
        // Parent assistant message (ordinal 4, splits wave!)
        // Wave 2: sub-3 (ordinal 5)
        // Rolled-back active subagent: sub-rb (on runRolledBack, must NOT count in activeSubagentCount!)
        const subSpecs = [
          { id: "sub-wp-1", runId: runLive, ordinal: 1, sec: "01", status: "completed" as const },
          { id: "sub-wp-2", runId: runLive, ordinal: 2, sec: "02", status: "running" as const },
          { id: "sub-wp-3", runId: runLive, ordinal: 5, sec: "05", status: "completed" as const },
          {
            id: "sub-wp-rb",
            runId: runRolledBack,
            ordinal: 6,
            sec: "06",
            status: "running" as const,
          },
        ];

        for (const spec of subSpecs) {
          const ts = DateTime.makeUnsafe(`2026-11-27T05:00:${spec.sec}.000Z`);
          yield* store.apply({
            id: EventId.make(`evt-wp-sub-${spec.id}`),
            type: "subagent.updated",
            threadId,
            runId: spec.runId,
            occurredAt: ts,
            payload: makeSubagentRecord({
              id: NodeId.make(spec.id),
              threadId,
              runId: spec.runId,
              status: spec.status,
              startedAt: ts,
              updatedAt: ts,
            }),
          });
          yield* store.apply({
            id: EventId.make(`evt-wp-item-${spec.id}`),
            type: "turn-item.updated",
            threadId,
            runId: spec.runId,
            occurredAt: ts,
            payload: turnItemFixture({
              id: TurnItemId.make(`item-wp-${spec.id}`),
              threadId,
              runId: spec.runId,
              nodeId: NodeId.make(spec.id),
              ordinal: spec.ordinal,
              status: spec.status,
              title: spec.id,
              startedAt: ts,
              completedAt: spec.status === "completed" ? ts : null,
              updatedAt: ts,
              type: "subagent",
              subagentId: NodeId.make(spec.id),
              origin: "app_owned",
              driver: CLAUDE_DRIVER,
              providerInstanceId: CLAUDE_INSTANCE,
              childThreadId: null,
              prompt: "Do task",
              result: null,
            }),
          });
        }

        // Child assistant_message at ordinal 3 (nodeId = sub-wp-1) must NOT split wave 1
        yield* store.apply({
          id: EventId.make("evt-wp-child-msg"),
          type: "turn-item.updated",
          threadId,
          runId: runLive,
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make("item-wp-child-msg"),
            threadId,
            runId: runLive,
            nodeId: NodeId.make("sub-wp-1"),
            ordinal: 3,
            status: "completed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make("msg-wp-child"),
            text: "Child intermediate note",
            streaming: false,
          }),
        });

        // Parent assistant_message at ordinal 4 (nodeId = node-wp-root-1) DOES split wave 1 -> wave 2
        yield* store.apply({
          id: EventId.make("evt-wp-parent-msg"),
          type: "turn-item.updated",
          threadId,
          runId: runLive,
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make("item-wp-parent-msg"),
            threadId,
            runId: runLive,
            nodeId: NodeId.make("node-wp-root-1"),
            ordinal: 4,
            status: "completed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make("msg-wp-parent"),
            text: "Synthesizing wave 1 and starting wave 2.",
            streaming: false,
          }),
        });

        // Deterministic waveId survives across pagination without live hub!
        const page1 = yield* store.listThreadSubagentsPage({ threadId, limit: 2 });
        const page2 = yield* store.listThreadSubagentsPage({
          threadId,
          cursor: page1.nextCursor!,
          limit: 10,
        });
        const allRows = [...page1.subagents, ...page2.subagents];
        const waveById = new Map(allRows.map((row) => [row.id, row.waveId]));
        assert.equal(waveById.get(NodeId.make("sub-wp-1")), `${runLive}:wave-1`);
        assert.equal(waveById.get(NodeId.make("sub-wp-2")), `${runLive}:wave-1`);
        assert.equal(waveById.get(NodeId.make("sub-wp-3")), `${runLive}:wave-2`);
        assert.equal(waveById.get(NodeId.make("sub-wp-rb")), `${runRolledBack}:wave-1`);

        // Shell counter parity: both SQL batched shell AND in-memory threadShellFromProjection exclude rolled_back subagents!
        const batchShell = (yield* store.getShellSnapshot()).threads.find((t) => t.id === threadId);
        const singleShell = yield* store.getThreadShell(threadId);
        const projection = yield* store.getThreadProjection(threadId);
        const inMemoryShell = threadShellFromProjection(projection);
        assert.equal(batchShell?.activeSubagentCount, 1);
        assert.equal(singleShell?.activeSubagentCount, 1);
        assert.equal(inMemoryShell.activeSubagentCount, 1);
      }).pipe(Effect.provide(Layer.mergeAll(layerDb, layerStore)));
    },
  );

  it.effect(
    "tracks unbounded toolCallCount, effort, bounded failure diagnostics, and bounded plan steps preview",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const parentId = ThreadId.make("thread-diag-parent");
        const childId = ThreadId.make("thread-diag-child");
        const subId = NodeId.make("sub-diag-1");
        const now = DateTime.makeUnsafe("2026-11-28T00:00:00.000Z");

        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: subId,
              threadId: parentId,
              origin: "app_owned",
              childThreadId: childId,
              modelSelection: {
                instanceId: CLAUDE_INSTANCE,
                model: "claude-opus-5-5",
                options: [{ id: "reasoningEffort", value: "xhigh" }],
              },
            }),
          },
        });

        // 20 distinct tool calls (> 16 workingSet cap), with repeated updates for the same item id.
        for (let i = 1; i <= 20; i += 1) {
          const itemId = TurnItemId.make(`item-tool-${i}`);
          for (const status of ["running", "completed"] as const) {
            yield* hub.ingestProviderEvent({
              providerSessionId: SESSION_1,
              providerInstanceId: CLAUDE_INSTANCE,
              threadId: childId,
              event: {
                type: "turn_item.updated",
                driver: CLAUDE_DRIVER,
                turnItem: turnItemFixture({
                  id: itemId,
                  threadId: childId,
                  runId: RunId.make("run-1"),
                  nodeId: null,
                  ordinal: i,
                  status,
                  title: `Edit file ${i}`,
                  startedAt: now,
                  completedAt: status === "completed" ? now : null,
                  updatedAt: now,
                  type: "file_change",
                  fileName: `/workspace/file-${i}.ts`,
                }),
              },
            });
          }
        }

        // 15 plan steps including skipped & failed plus an oversized step text (> 80 chars).
        const longStepText = `Investigate ${"very-long-step-description-".repeat(5)}end`;
        const steps = [
          { id: "s1", text: "Read codebase", status: "completed" as const },
          { id: "s2", text: longStepText, status: "running" as const },
          { id: "s3", text: "Skip legacy path", status: "skipped" as const },
          { id: "s4", text: "Broken lint check", status: "failed" as const },
          ...Array.from({ length: 11 }, (_, idx) => ({
            id: `s${idx + 5}`,
            text: `Pending task ${idx + 5}`,
            status: "pending" as const,
          })),
        ];
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: childId,
          event: {
            type: "plan.updated",
            driver: CLAUDE_DRIVER,
            plan: {
              id: PlanId.make("plan-diag"),
              threadId: childId,
              runId: RunId.make("run-1"),
              nodeId: NodeId.make("node-child"),
              status: "active",
              kind: "todo_list",
              steps,
            },
          },
        });

        // Terminal failure with oversized failure message (> 240 chars)
        const longFailureMessage = `Upstream failure: ${"details ".repeat(60)}`;
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: childId,
          event: {
            type: "turn.terminal",
            driver: CLAUDE_DRIVER,
            providerThreadId: ProviderThreadId.make("pt-diag"),
            providerTurnId: ProviderTurnId.make("pturn-diag"),
            runOrdinal: 1,
            failureItemOrdinal: 25,
            status: "failed",
            failure: {
              class: "provider_error",
              message: longFailureMessage,
              code: "500",
              retryable: false,
            },
            threadDisposition: "reusable",
          },
        });

        const entry = (yield* hub.getSnapshot()).find((e) => e.key === childId);
        assert.isDefined(entry);
        assert.equal(entry?.effort, "xhigh");
        assert.equal(entry?.workingSet.length, 16);
        assert.equal(entry?.toolCallCount, 20);
        // Counts both completed and skipped steps as finished (1 completed + 1 skipped = 2).
        assert.equal(entry?.planProgress?.completed, 2);
        assert.equal(entry?.planProgress?.total, 15);
        assert.equal(entry?.planProgress?.steps?.length, 12);
        assert.equal(entry?.planProgress?.steps?.[0]?.status, "completed");
        assert.isAtMost(entry?.planProgress?.steps?.[1]?.text.length ?? 999, 80);
        assert.equal(entry?.planProgress?.steps?.[2]?.status, "skipped");
        assert.equal(entry?.planProgress?.steps?.[3]?.status, "failed");
        assert.equal(entry?.failureClass, "provider_error");
        assert.isNotNull(entry?.failureSummary);
        assert.isAtMost(entry?.failureSummary?.length ?? 999, 240);

        // When a plan has >12 steps and the running step is step 14 (index 13), the 12-step window slides to include it!
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: childId,
          event: {
            type: "plan.updated",
            driver: CLAUDE_DRIVER,
            plan: {
              id: PlanId.make("plan-diag-late-running"),
              threadId: childId,
              runId: RunId.make("run-1"),
              nodeId: NodeId.make("node-child"),
              status: "active",
              kind: "todo_list",
              steps: Array.from({ length: 16 }, (_, idx) => ({
                id: `late-${idx + 1}`,
                text: `Step ${idx + 1}`,
                status:
                  idx < 12
                    ? ("completed" as const)
                    : idx === 12
                      ? ("skipped" as const)
                      : idx === 13
                        ? ("running" as const)
                        : ("pending" as const),
              })),
            },
          },
        });
        const lateRunningEntry = (yield* hub.getSnapshot()).find((e) => e.key === childId);
        assert.equal(lateRunningEntry?.planProgress?.completed, 13);
        assert.equal(lateRunningEntry?.planProgress?.total, 16);
        assert.equal(lateRunningEntry?.planProgress?.currentStep, "Step 14");
        assert.equal(lateRunningEntry?.planProgress?.steps?.length, 12);
        assert.isTrue(
          lateRunningEntry?.planProgress?.steps?.some(
            (step) => step.text === "Step 14" && step.status === "running",
          ),
        );
        assert.equal(lateRunningEntry?.planProgress?.steps?.[0]?.text, "Step 5");
        assert.equal(lateRunningEntry?.planProgress?.steps?.at(-1)?.text, "Step 16");

        // When no step is running, the 12-step window slides to include the first incomplete step (step 15).
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: childId,
          event: {
            type: "plan.updated",
            driver: CLAUDE_DRIVER,
            plan: {
              id: PlanId.make("plan-diag-late-pending"),
              threadId: childId,
              runId: RunId.make("run-1"),
              nodeId: NodeId.make("node-child"),
              status: "active",
              kind: "todo_list",
              steps: Array.from({ length: 16 }, (_, idx) => ({
                id: `pend-${idx + 1}`,
                text: `Task ${idx + 1}`,
                status: idx < 14 ? ("completed" as const) : ("pending" as const),
              })),
            },
          },
        });
        const latePendingEntry = (yield* hub.getSnapshot()).find((e) => e.key === childId);
        assert.equal(latePendingEntry?.planProgress?.completed, 14);
        assert.equal(latePendingEntry?.planProgress?.currentStep, "Task 15");
        assert.equal(latePendingEntry?.planProgress?.steps?.length, 12);
        assert.isTrue(
          latePendingEntry?.planProgress?.steps?.some(
            (step) => step.text === "Task 15" && step.status === "pending",
          ),
        );

        // Also verify effort extraction for `effort` and `thought_level` options.
        const childEffortId = ThreadId.make("thread-diag-effort-opt");
        const childThoughtId = ThreadId.make("thread-diag-thought-opt");
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: parentId,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: NodeId.make("sub-diag-effort"),
              threadId: parentId,
              origin: "app_owned",
              childThreadId: childEffortId,
              modelSelection: {
                instanceId: CLAUDE_INSTANCE,
                model: "claude-opus-5-5",
                options: [{ id: "effort", value: "max" }],
              },
            }),
          },
        });
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CODEX_INSTANCE,
          threadId: parentId,
          event: {
            type: "subagent.updated",
            driver: CODEX_DRIVER,
            subagent: makeSubagentRecord({
              id: NodeId.make("sub-diag-thought"),
              threadId: parentId,
              origin: "app_owned",
              childThreadId: childThoughtId,
              modelSelection: {
                instanceId: CODEX_INSTANCE,
                model: "gpt-5.4",
                options: [{ id: "thought_level", value: "medium" }],
              },
            }),
          },
        });
        const allEntries = yield* hub.getSnapshot();
        assert.equal(allEntries.find((e) => e.key === childEffortId)?.effort, "max");
        assert.equal(allEntries.find((e) => e.key === childThoughtId)?.effort, "medium");
      }).pipe(Effect.scoped),
  );

  it.effect("labels a native child with the model and level it ran on, not the parent's", () =>
    Effect.gen(function* () {
      const hub = yield* SubagentActivityHub.make();
      const driver = ProviderDriverKind.make("antigravity");
      const instanceId = ProviderInstanceId.make("antigravity");
      const parentId = ThreadId.make("thread-agy-parent");
      const childId = ThreadId.make("thread-agy-native-child");
      const subId = NodeId.make("sub-agy-native");
      const now = DateTime.makeUnsafe("2026-12-02T00:00:00.000Z");
      const childThread = (modelSelection: {
        readonly model: string;
        readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
      }) =>
        hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: instanceId,
          threadId: parentId,
          event: {
            type: "app_thread.created",
            driver,
            appThread: threadFixture({
              createdBy: "agent",
              creationSource: "provider",
              id: childId,
              projectId: ProjectId.make("project-agy"),
              title: "Meme Illustrator",
              providerInstanceId: instanceId,
              modelSelection: { instanceId, ...modelSelection },
              lineage: {
                parentThreadId: parentId,
                relationshipToParent: "subagent",
                rootThreadId: parentId,
              },
              createdAt: now,
            }),
          },
        });
      const subagent = (executed?: { readonly model: string; readonly level: string }) =>
        hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: instanceId,
          threadId: parentId,
          event: {
            type: "subagent.updated",
            driver,
            subagent: {
              ...makeSubagentRecord({
                id: subId,
                threadId: parentId,
                origin: "provider_native",
                driver,
                providerInstanceId: instanceId,
                childThreadId: childId,
                title: "Meme Illustrator",
              }),
              model: null,
              ...(executed === undefined
                ? {}
                : {
                    executedModel: executed.model,
                    modelSelection: {
                      instanceId,
                      model: executed.model,
                      options: [{ id: "thought_level", value: executed.level }],
                    },
                  }),
            },
          },
        });
      const entry = () =>
        hub.getSnapshot().pipe(Effect.map((all) => all.find((e) => e.key === childId)));

      yield* childThread({ model: "gemini-4-neon" });
      yield* subagent();
      assert.deepInclude(yield* entry(), {
        origin: "provider_native",
        model: "gemini-4-neon",
        effort: null,
      });

      // The executed selection rides on the subagent; the child thread still says the launch model.
      yield* subagent({ model: "gemini-4-hydrogen", level: "high" });
      assert.deepInclude(yield* entry(), { model: "gemini-4-hydrogen", effort: "high" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "enriches ProjectionStore.listThreadSubagentsPage with persisted effort, toolCallCount, failure diagnostics, planProgress.steps, and tokenUsage",
    () => {
      const layerDb = SqliteTestkit.layerMemory;
      const layerStore = ProjectionStore.layer.pipe(Layer.provide(layerDb));
      return Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = DateTime.makeUnsafe("2026-11-28T02:00:00.000Z");
        const projectId = ProjectId.make("project-page-diag");
        const parentId = ThreadId.make("thread-page-diag-parent");
        const childId = ThreadId.make("thread-page-diag-child");
        const runId = RunId.make("run-page-diag");
        const subId = NodeId.make("sub-page-diag-1");

        const createThread = (
          id: ThreadId,
          parentThreadId: ThreadId | null,
          options?: ReadonlyArray<{ readonly id: string; readonly value: string }>,
        ) =>
          store.apply({
            id: EventId.make(`evt-pd-t-${id}`),
            type: "thread.created",
            threadId: id,
            occurredAt: now,
            payload: threadFixture({
              createdBy: parentThreadId === null ? "user" : "agent",
              creationSource: parentThreadId === null ? "web" : "mcp",
              id,
              projectId,
              title: parentThreadId === null ? "Parent" : "Child",
              providerInstanceId: CODEX_INSTANCE,
              modelSelection: {
                instanceId: CODEX_INSTANCE,
                model: "gpt-5.4",
                ...(options === undefined ? {} : { options }),
              },
              lineage: {
                parentThreadId,
                relationshipToParent: parentThreadId === null ? null : "subagent",
                rootThreadId: parentId,
              },
              createdAt: now,
            }),
          });

        yield* createThread(parentId, null);
        yield* createThread(childId, parentId, [{ id: "effort", value: "high" }]);

        yield* store.apply({
          id: EventId.make("evt-pd-sub"),
          type: "subagent.updated",
          threadId: parentId,
          runId,
          occurredAt: now,
          payload: makeSubagentRecord({
            id: subId,
            threadId: parentId,
            runId,
            origin: "app_owned",
            childThreadId: childId,
            status: "failed",
            result: "Fallback summary",
            startedAt: now,
            updatedAt: now,
            completedAt: now,
          }),
        });

        for (let i = 1; i <= 3; i += 1) {
          yield* store.apply({
            id: EventId.make(`evt-pd-tool-${i}`),
            type: "turn-item.updated",
            threadId: childId,
            runId: RunId.make("run-child-1"),
            occurredAt: now,
            payload: turnItemFixture({
              id: TurnItemId.make(`ti-pd-tool-${i}`),
              threadId: childId,
              runId: RunId.make("run-child-1"),
              nodeId: NodeId.make("node-child-root"),
              ordinal: i,
              status: "completed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "command_execution",
              input: `echo ${i}`,
            }),
          });
        }

        const earlier = DateTime.makeUnsafe("2026-11-28T01:59:00.000Z");
        yield* store.apply({
          id: EventId.make("evt-pd-err-old"),
          type: "turn-item.updated",
          threadId: childId,
          runId: RunId.make("run-child-1"),
          occurredAt: earlier,
          payload: turnItemFixture({
            id: TurnItemId.make("ti-pd-err-old"),
            threadId: childId,
            runId: RunId.make("run-child-1"),
            nodeId: NodeId.make("node-child-root"),
            ordinal: 3,
            status: "failed",
            startedAt: earlier,
            completedAt: earlier,
            updatedAt: earlier,
            type: "error",
            failure: {
              class: "provider_error",
              message: "Older transient failure",
              code: "502",
              retryable: true,
            },
          }),
        });

        yield* store.apply({
          id: EventId.make("evt-pd-err"),
          type: "turn-item.updated",
          threadId: childId,
          runId: RunId.make("run-child-1"),
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make("ti-pd-err"),
            threadId: childId,
            runId: RunId.make("run-child-1"),
            nodeId: NodeId.make("node-child-root"),
            ordinal: 4,
            status: "failed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "error",
            failure: {
              class: "usage_limit",
              message: "Quota exhausted on child worker",
              code: "429",
              retryable: true,
            },
          }),
        });

        yield* store.apply({
          id: EventId.make("evt-pd-plan-old"),
          type: "plan.updated",
          threadId: childId,
          runId: RunId.make("run-child-1"),
          occurredAt: earlier,
          payload: {
            id: PlanId.make("plan-pd-child-old"),
            threadId: childId,
            runId: RunId.make("run-child-1"),
            nodeId: NodeId.make("node-child-root"),
            status: "superseded",
            kind: "todo_list",
            steps: [{ id: "old-1", text: "Stale step", status: "pending" }],
          },
        });

        yield* store.apply({
          id: EventId.make("evt-pd-plan"),
          type: "plan.updated",
          threadId: childId,
          runId: RunId.make("run-child-1"),
          occurredAt: now,
          payload: {
            id: PlanId.make("plan-pd-child"),
            threadId: childId,
            runId: RunId.make("run-child-1"),
            nodeId: NodeId.make("node-child-root"),
            status: "active",
            kind: "todo_list",
            steps: [
              { id: "s1", text: "Analyze", status: "completed" },
              { id: "s2", text: "Deploy", status: "failed" },
              { id: "s3", text: "Cleanup", status: "skipped" },
            ],
          },
        });

        yield* store.apply({
          id: EventId.make("evt-pd-pturn-old"),
          type: "provider-turn.updated",
          threadId: childId,
          occurredAt: earlier,
          payload: {
            id: ProviderTurnId.make("pturn-pd-0"),
            providerThreadId: ProviderThreadId.make("pt-pd-1"),
            nodeId: NodeId.make("node-child-root"),
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: earlier,
            completedAt: earlier,
            tokenUsage: {
              usedTokens: 1000,
              inputTokens: 800,
              outputTokens: 200,
              updatedAt: "2026-11-28T01:59:00.000Z",
            },
          },
        });

        yield* store.apply({
          id: EventId.make("evt-pd-pturn"),
          type: "provider-turn.updated",
          threadId: childId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make("pturn-pd-1"),
            providerThreadId: ProviderThreadId.make("pt-pd-1"),
            nodeId: NodeId.make("node-child-root"),
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal: 2,
            status: "failed",
            startedAt: now,
            completedAt: now,
            tokenUsage: {
              usedTokens: 4200,
              inputTokens: 3000,
              outputTokens: 1200,
              cachedInputTokens: 500,
              updatedAt: "2026-11-28T02:00:00.000Z",
            },
          },
        });

        const page = yield* store.listThreadSubagentsPage({ threadId: parentId, limit: 10 });
        assert.equal(page.subagents.length, 1);
        const row = page.subagents[0]!;
        assert.equal(row.effort, "high");
        assert.equal(row.toolCallCount, 3);
        assert.equal(row.failureClass, "usage_limit");
        assert.equal(row.failureSummary, "Quota exhausted on child worker");
        assert.deepStrictEqual(row.planProgress, {
          completed: 2,
          total: 3,
          currentStep: null,
          steps: [
            { text: "Analyze", status: "completed" },
            { text: "Deploy", status: "failed" },
            { text: "Cleanup", status: "skipped" },
          ],
        });
        assert.deepStrictEqual(row.tokenUsage, {
          inputTokens: 3000,
          outputTokens: 1200,
          cachedInputTokens: 500,
          totalTokens: 4200,
        });
      }).pipe(Effect.provide(Layer.mergeAll(layerDb, layerStore)));
    },
  );

  it.effect(
    "populates bounded pendingOperatorActions on thread shells (excluding parent-audience questions and capping at 8)",
    () => {
      const layerDb = SqliteTestkit.layerMemory;
      const layerStore = ProjectionStore.layer.pipe(Layer.provide(layerDb));
      return Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = DateTime.makeUnsafe("2026-11-28T01:00:00.000Z");
        const projectId = ProjectId.make("project-op-actions");
        const rootThreadId = ThreadId.make("thread-op-root");
        const subThreadId = ThreadId.make("thread-op-sub");
        const rootRunId = RunId.make("run-op-root");
        const subRunId = RunId.make("run-op-sub");

        const createThread = (id: ThreadId, parentThreadId: ThreadId | null) =>
          store.apply({
            id: EventId.make(`evt-t-${id}`),
            type: "thread.created",
            threadId: id,
            occurredAt: now,
            payload: threadFixture({
              createdBy: parentThreadId === null ? "user" : "agent",
              creationSource: parentThreadId === null ? "web" : "mcp",
              id,
              projectId,
              title: parentThreadId === null ? "Root" : "Subagent",
              providerInstanceId: CODEX_INSTANCE,
              modelSelection: {
                instanceId: CODEX_INSTANCE,
                model: "gpt-5.4",
                options: [{ id: "thought_level", value: "high" }],
              },
              runtimeMode: "approval-required",
              lineage: {
                parentThreadId,
                relationshipToParent: parentThreadId === null ? null : "subagent",
                rootThreadId,
              },
              createdAt: now,
            }),
          });

        const createRun = (threadId: ThreadId, runId: RunId) =>
          store.apply({
            id: EventId.make(`evt-r-${runId}`),
            type: "run.created",
            threadId,
            runId,
            occurredAt: now,
            payload: runFixture({
              id: runId,
              threadId,
              providerInstanceId: CODEX_INSTANCE,
              modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
              userMessageId: MessageId.make(`msg-${runId}`),
              rootNodeId: NodeId.make(`node-${runId}`),
              status: "running",
              requestedAt: now,
              startedAt: now,
            }),
          });

        yield* createThread(rootThreadId, null);
        yield* createThread(subThreadId, rootThreadId);
        yield* createRun(rootThreadId, rootRunId);
        yield* createRun(subThreadId, subRunId);

        // Root thread: 1 oldest waiting pending secret + 1 operator question + 8 newer approvals + 1 already-saved secret = 10 operator actions (capped to oldest 8)
        const sTs = DateTime.makeUnsafe("2026-11-28T01:00:01.000Z");
        yield* store.apply({
          id: EventId.make("evt-ti-root-secret"),
          type: "turn-item.updated",
          threadId: rootThreadId,
          runId: rootRunId,
          occurredAt: sTs,
          payload: turnItemFixture({
            id: TurnItemId.make("ti-root-secret"),
            threadId: rootThreadId,
            runId: rootRunId,
            nodeId: NodeId.make(`node-${rootRunId}`),
            ordinal: 1,
            status: "waiting",
            startedAt: sTs,
            completedAt: null,
            updatedAt: sTs,
            type: "secret_request",
            label: "NPM_TOKEN",
            reason: "Publish package",
            placeholder: "npm_secret_placeholder",
            secretStatus: "pending",
          }),
        });
        yield* store.apply({
          id: EventId.make("evt-ti-root-secret-saved"),
          type: "turn-item.updated",
          threadId: rootThreadId,
          runId: rootRunId,
          occurredAt: sTs,
          payload: turnItemFixture({
            id: TurnItemId.make("ti-root-secret-saved"),
            threadId: rootThreadId,
            runId: rootRunId,
            nodeId: NodeId.make(`node-${rootRunId}`),
            ordinal: 2,
            status: "waiting",
            startedAt: sTs,
            completedAt: null,
            updatedAt: sTs,
            type: "secret_request",
            label: "ALREADY_SAVED",
            reason: "Already handled",
            secretStatus: "saved",
          }),
        });
        const qTs = DateTime.makeUnsafe("2026-11-28T01:00:02.000Z");
        yield* store.apply({
          id: EventId.make("evt-rr-root-q"),
          type: "runtime-request.updated",
          threadId: rootThreadId,
          runId: rootRunId,
          occurredAt: qTs,
          payload: {
            id: RuntimeRequestId.make("rreq-root-q"),
            nodeId: NodeId.make(`node-${rootRunId}`),
            providerTurnId: ProviderTurnId.make("pt-1"),
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "live", providerSessionId: SESSION_1 },
            createdAt: qTs,
            resolvedAt: null,
          },
        });
        yield* store.apply({
          id: EventId.make("evt-ti-root-q"),
          type: "turn-item.updated",
          threadId: rootThreadId,
          runId: rootRunId,
          occurredAt: qTs,
          payload: turnItemFixture({
            id: TurnItemId.make("ti-root-q"),
            threadId: rootThreadId,
            runId: rootRunId,
            nodeId: NodeId.make(`node-${rootRunId}`),
            ordinal: 3,
            status: "waiting",
            startedAt: qTs,
            completedAt: null,
            updatedAt: qTs,
            type: "user_input_request",
            requestId: RuntimeRequestId.make("rreq-root-q"),
            questions: [
              { id: "q1", header: "Target env", question: "Staging or prod?", options: [] },
            ],
          }),
        });
        for (let i = 1; i <= 6; i += 1) {
          const ts = DateTime.makeUnsafe(`2026-11-28T01:00:${String(i + 2).padStart(2, "0")}.000Z`);
          const reqId = RuntimeRequestId.make(`rreq-root-${i}`);
          yield* store.apply({
            id: EventId.make(`evt-rr-root-${i}`),
            type: "runtime-request.updated",
            threadId: rootThreadId,
            runId: rootRunId,
            occurredAt: ts,
            payload: {
              id: reqId,
              nodeId: NodeId.make(`node-${rootRunId}`),
              providerTurnId: ProviderTurnId.make("pt-1"),
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: SESSION_1 },
              createdAt: ts,
              resolvedAt: null,
            },
          });
          yield* store.apply({
            id: EventId.make(`evt-ti-root-${i}`),
            type: "turn-item.updated",
            threadId: rootThreadId,
            runId: rootRunId,
            occurredAt: ts,
            payload: turnItemFixture({
              id: TurnItemId.make(`ti-appr-${i}`),
              threadId: rootThreadId,
              runId: rootRunId,
              nodeId: NodeId.make(`node-${rootRunId}`),
              ordinal: i + 3,
              status: "waiting",
              startedAt: ts,
              completedAt: null,
              updatedAt: ts,
              type: "approval_request",
              requestId: reqId,
              requestKind: "command",
              prompt: i === 1 ? `Run ${"long-command-".repeat(20)}` : `Approve command ${i}`,
            }),
          });
        }
        for (let q = 2; q <= 3; q += 1) {
          const ts = DateTime.makeUnsafe(`2026-11-28T01:00:${String(q + 8).padStart(2, "0")}.000Z`);
          yield* store.apply({
            id: EventId.make(`evt-rr-root-q${q}`),
            type: "runtime-request.updated",
            threadId: rootThreadId,
            runId: rootRunId,
            occurredAt: ts,
            payload: {
              id: RuntimeRequestId.make(`rreq-root-q${q}`),
              nodeId: NodeId.make(`node-${rootRunId}`),
              providerTurnId: ProviderTurnId.make("pt-1"),
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: SESSION_1 },
              createdAt: ts,
              resolvedAt: null,
            },
          });
        }

        // Subagent thread: 1 parent-audience user_input (MUST BE EXCLUDED) + 1 operator approval (INCLUDED)
        const subApprTs = DateTime.makeUnsafe("2026-11-28T01:00:10.000Z");
        yield* store.apply({
          id: EventId.make("evt-rr-sub-q"),
          type: "runtime-request.updated",
          threadId: subThreadId,
          runId: subRunId,
          occurredAt: qTs,
          payload: {
            id: RuntimeRequestId.make("rreq-sub-q"),
            nodeId: NodeId.make(`node-${subRunId}`),
            providerTurnId: ProviderTurnId.make("pt-sub"),
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "live", providerSessionId: SESSION_1 },
            createdAt: qTs,
            resolvedAt: null,
          },
        });
        yield* store.apply({
          id: EventId.make("evt-rr-sub-appr"),
          type: "runtime-request.updated",
          threadId: subThreadId,
          runId: subRunId,
          occurredAt: subApprTs,
          payload: {
            id: RuntimeRequestId.make("rreq-sub-appr"),
            nodeId: NodeId.make(`node-${subRunId}`),
            providerTurnId: ProviderTurnId.make("pt-sub"),
            nativeRequestRef: null,
            kind: "file-change",
            status: "pending",
            responseCapability: { type: "live", providerSessionId: SESSION_1 },
            createdAt: subApprTs,
            resolvedAt: null,
          },
        });

        const snapshot = yield* store.getShellSnapshot();
        const rootBatch = snapshot.threads.find((t) => t.id === rootThreadId)!;
        const rootSingle = (yield* store.getThreadShell(rootThreadId))!;
        const rootInMem = threadShellFromProjection(yield* store.getThreadProjection(rootThreadId));

        for (const shell of [rootBatch, rootSingle, rootInMem]) {
          assert.equal(shell.pendingOperatorActionCount, 10);
          assert.equal(shell.pendingOperatorActions?.length, 8);
          assert.equal(shell.pendingRuntimeRequest?.id, "rreq-root-1");
          // Chronological oldest-first order (keeps oldest secret + oldest question + 6 approvals; drops rreq-root-q2 & rreq-root-q3).
          assert.deepStrictEqual(shell.pendingOperatorActions?.[0], {
            kind: "secret",
            id: "ti-root-secret",
            summary: "NPM_TOKEN",
            createdAt: "2026-11-28T01:00:01.000Z",
          });
          assert.deepStrictEqual(shell.pendingOperatorActions?.[1], {
            kind: "question",
            id: "rreq-root-q",
            summary: "Target env",
            createdAt: "2026-11-28T01:00:02.000Z",
          });
          assert.equal(shell.pendingOperatorActions?.[2]?.id, "rreq-root-1");
          assert.equal(shell.pendingOperatorActions?.[2]?.kind, "approval");
          assert.isAtMost(shell.pendingOperatorActions?.[2]?.summary.length ?? 999, 160);
          assert.equal(shell.pendingOperatorActions?.[7]?.id, "rreq-root-6");
          assert.isFalse(
            JSON.stringify(shell.pendingOperatorActions).includes("npm_secret_placeholder"),
          );
        }

        const subBatch = snapshot.threads.find((t) => t.id === subThreadId)!;
        const subSingle = (yield* store.getThreadShell(subThreadId))!;
        const subInMem = threadShellFromProjection(yield* store.getThreadProjection(subThreadId));
        for (const shell of [subBatch, subSingle, subInMem]) {
          assert.equal(shell.pendingOperatorActionCount, 1);
          assert.deepStrictEqual(shell.pendingOperatorActions, [
            {
              kind: "approval",
              id: "rreq-sub-appr",
              summary: "Approval required (file-change)",
              createdAt: "2026-11-28T01:00:10.000Z",
            },
          ]);
        }
      }).pipe(Effect.provide(Layer.mergeAll(layerDb, layerStore)));
    },
  );

  it("planProgressFromSteps handles 0 steps, >12 all-completed steps, and early failed + late pending step", () => {
    // 1. Empty plan (0 steps)
    assert.deepStrictEqual(planProgressFromSteps([]), {
      completed: 0,
      total: 0,
      currentStep: null,
      steps: [],
    });

    // 2. All-completed >12 steps -> returns last 12 steps with null currentStep
    const allCompleted = Array.from({ length: 16 }, (_, idx) => ({
      text: `Step ${idx}`,
      status: "completed" as const,
    }));
    const completedProgress = planProgressFromSteps(allCompleted);
    assert.equal(completedProgress.completed, 16);
    assert.equal(completedProgress.total, 16);
    assert.isNull(completedProgress.currentStep);
    const completedSteps = completedProgress.steps ?? [];
    assert.equal(completedSteps.length, 12);
    assert.equal(completedSteps[0]?.text, "Step 4");
    assert.equal(completedSteps.at(-1)?.text, "Step 15");

    // 3. 16-step plan with step 0 failed and step 14 pending -> anchors window on active pending step 14
    const earlyFailLatePending = Array.from({ length: 16 }, (_, idx) => ({
      text: `Step ${idx}`,
      status:
        idx === 0 ? ("failed" as const) : idx >= 14 ? ("pending" as const) : ("completed" as const),
    }));
    const anchored = planProgressFromSteps(earlyFailLatePending);
    assert.equal(anchored.completed, 13);
    assert.equal(anchored.total, 16);
    assert.equal(anchored.currentStep, "Step 14");
    const anchoredSteps = anchored.steps ?? [];
    assert.equal(anchoredSteps.length, 12);
    assert.isTrue(
      anchoredSteps.some((step) => step.text === "Step 14" && step.status === "pending"),
    );
  });

  it.effect(
    "propagates executionTimeoutMs and cancellationReason and clears cancellationReason on pause",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const parentId = ThreadId.make("thread-parent-timeout");
        const childId = ThreadId.make("thread-child-timeout");
        const subId = NodeId.make("sub-timeout-1");
        const t0 = DateTime.makeUnsafe("2026-11-28T02:00:00.000Z");
        const t1 = DateTime.makeUnsafe("2026-11-28T02:05:00.000Z");
        const t2 = DateTime.makeUnsafe("2026-11-28T02:06:00.000Z");

        const base = makeSubagentRecord({
          id: subId,
          threadId: parentId,
          origin: "app_owned",
          childThreadId: childId,
          title: "Timed Worker",
          executionTimeoutMs: 1_200_000,
          cancellationReason: "execution_timeout",
          cancelledRunId: RunId.make("run-child-1"),
          status: "running",
          updatedAt: t0,
        });
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-sub-timeout-mark"),
          type: "subagent.updated",
          threadId: parentId,
          occurredAt: t0,
          payload: base,
        });
        const marked = (yield* hub.getSnapshot()).find((entry) => entry.key === childId)!;
        assert.equal(marked.executionTimeoutMs, 1_200_000);
        assert.equal(marked.cancellationReason, "execution_timeout");
        assert.deepStrictEqual(marked.lifecycle, {
          phase: "stopping_for_timeout",
          atMs: DateTime.toEpochMillis(t0),
        });

        const { cancellationReason: _dropped, cancelledRunId: _oldRun, ...pausedBase } = base;
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-sub-timeout-pause"),
          type: "delegated_task.paused",
          threadId: parentId,
          occurredAt: t1,
          payload: {
            ...pausedBase,
            status: "waiting",
            workState: "paused",
            pause: {
              sourceRunId: RunId.make("run-child-1"),
              reason: "execution_timeout",
              partialSummary: "Halfway",
              requiredNativeSessionId: "native-1",
              canContinueInSession: true,
              remainingContinuations: 3,
            },
            updatedAt: t1,
          },
        });
        const paused = (yield* hub.getSnapshot()).find((entry) => entry.key === childId)!;
        assert.equal(paused.phase, "interrupted");
        assert.equal(paused.workState, "paused");
        assert.equal(paused.executionTimeoutMs, 1_200_000);
        assert.isUndefined(paused.cancellationReason);
        assert.equal(paused.pause?.reason, "execution_timeout");

        const frames = yield* Queue.unbounded<OrchestrationV2SubagentTelemetryFrame>();
        yield* hub.subscribeBridge().pipe(
          Stream.runForEach((frame) => Queue.offer(frames, frame)),
          Effect.forkScoped,
        );
        assert.equal((yield* Queue.take(frames)).type, "snapshot");
        const run = runFixture({
          id: RunId.make("run-child-2"),
          threadId: childId,
          modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
          userMessageId: MessageId.make("resume-message"),
          status: "starting",
          requestedAt: t2,
        });
        yield* hub.ingestDomainEvent({
          id: EventId.make("resume-child-start"),
          type: "run.created",
          threadId: childId,
          runId: run.id,
          occurredAt: t2,
          payload: run,
        });
        yield* TestClock.adjust(0);
        assert.equal(yield* Queue.size(frames), 0);
        const intermediate = (yield* hub.getSnapshot()).find((entry) => entry.key === childId)!;
        assert.equal(intermediate.phase, "starting");
        assert.deepStrictEqual(intermediate.lifecycle, {
          phase: "paused",
          atMs: DateTime.toEpochMillis(t1),
        });
        assert.deepStrictEqual(intermediate.pause, paused.pause);
        assert.isNull(intermediate.completedAtMs);

        yield* hub.ingestDomainEvent({
          id: EventId.make("resume-parent-commit"),
          type: "subagent.updated",
          threadId: parentId,
          occurredAt: t2,
          payload: { ...pausedBase, status: "running", updatedAt: t2 },
        });
        const resumed = yield* Queue.take(frames);
        assert.equal(resumed.type, "upsert");
        if (resumed.type !== "upsert") throw new Error("Expected resume upsert");
        assert.deepStrictEqual(resumed.entries[0]?.lifecycle, {
          phase: "working",
          atMs: DateTime.toEpochMillis(t2),
        });
        assert.isUndefined(resumed.entries[0]?.pause);

        yield* hub.ingestDomainEvent({
          id: EventId.make("resume-old-run-interrupted"),
          type: "run.updated",
          threadId: childId,
          runId: RunId.make("run-child-1"),
          occurredAt: t2,
          payload: {
            ...run,
            id: RunId.make("run-child-1"),
            status: "interrupted",
            completedAt: t1,
          },
        });
        const late = (yield* hub.getSnapshot()).find((entry) => entry.key === childId)!;
        assert.deepStrictEqual(late.lifecycle, resumed.entries[0]?.lifecycle);
        assert.isUndefined(late.pause);
        assert.isNull(late.completedAtMs);

        yield* hub.ingestDomainEvent({
          id: EventId.make("resume-old-provider-turn"),
          type: "provider-turn.updated",
          threadId: childId,
          occurredAt: t2,
          payload: {
            id: ProviderTurnId.make("old-provider-turn"),
            providerThreadId: ProviderThreadId.make("child-provider-thread"),
            nodeId: NodeId.make("child-root"),
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: t0,
            completedAt: t1,
          },
        });
        const lateTurn = (yield* hub.getSnapshot()).find((entry) => entry.key === childId)!;
        assert.deepStrictEqual(lateTurn.lifecycle, late.lifecycle);
        assert.isUndefined(lateTurn.pause);
        assert.isNull(lateTurn.completedAtMs);

        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-sub-timeout-cancel"),
          type: "subagent.updated",
          threadId: parentId,
          occurredAt: t2,
          payload: {
            ...pausedBase,
            status: "cancelled",
            cancellationReason: "execution_timeout",
            completedAt: t2,
            updatedAt: t2,
          },
        });
        const cancelled = (yield* hub.getSnapshot()).find((entry) => entry.key === childId)!;
        assert.equal(cancelled.phase, "interrupted");
        assert.isUndefined(cancelled.workState);
        assert.equal(cancelled.executionTimeoutMs, 1_200_000);
        assert.equal(cancelled.cancellationReason, "execution_timeout");
        assert.isUndefined(cancelled.pause);
        assert.deepStrictEqual(cancelled.lifecycle, {
          phase: "settled",
          outcome: "cancelled",
          atMs: DateTime.toEpochMillis(t2),
        });

        const followupId = NodeId.make("followup-task");
        yield* hub.ingestDomainEvent({
          id: EventId.make("followup-task"),
          type: "subagent.updated",
          threadId: parentId,
          occurredAt: t2,
          payload: { ...pausedBase, id: followupId, startedAt: t2, updatedAt: t2 },
        });
        yield* hub.ingestDomainEvent({
          id: EventId.make("old-task-acknowledged"),
          type: "subagent.updated",
          threadId: parentId,
          occurredAt: t2,
          payload: {
            ...pausedBase,
            status: "cancelled",
            completedAt: t2,
            updatedAt: DateTime.makeUnsafe("2026-11-28T02:07:00.000Z"),
            completionDelivery: { state: "acknowledged", observedByRunId: run.id },
          },
        });
        const followup = (yield* hub.getSnapshot()).find((entry) => entry.key === childId)!;
        assert.equal(followup.subagentId, followupId);
        assert.equal(followup.lifecycle?.phase, "working");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "marks provider_native idle subagents completed while keeping app_owned held-idle subagents starting",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const parentId = ThreadId.make("thread-native-idle-parent");
        const nativeChildId = ThreadId.make("thread-native-idle-child");
        const appChildId = ThreadId.make("thread-app-idle-child");
        const nativeSubId = NodeId.make("sub-native-hydrogen");
        const appSubId = NodeId.make("sub-app-held");
        const antigravityDriver = ProviderDriverKind.make("antigravity");
        const antigravityInstance = ProviderInstanceId.make("antigravity");
        const t0 = DateTime.makeUnsafe("2026-12-09T01:00:00.000Z");
        const t1 = DateTime.makeUnsafe("2026-12-09T01:01:00.000Z");
        const t2 = DateTime.makeUnsafe("2026-12-09T01:01:02.000Z");

        const nativeBase = {
          ...makeSubagentRecord({
            id: nativeSubId,
            threadId: parentId,
            origin: "provider_native",
            driver: antigravityDriver,
            providerInstanceId: antigravityInstance,
            childThreadId: nativeChildId,
            title: "Portrait Gen Claude Opus B",
            startedAt: t0,
            updatedAt: t0,
          }),
          executedModel: "gemini-4-hydrogen",
          modelSelection: {
            instanceId: antigravityInstance,
            model: "gemini-4-hydrogen",
            options: [{ id: "thought_level", value: "high" }],
          },
        };

        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: antigravityInstance,
          threadId: parentId,
          event: { type: "subagent.updated", driver: antigravityDriver, subagent: nativeBase },
        });
        // Active tool runs on the child before it finishes.
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: antigravityInstance,
          threadId: nativeChildId,
          event: {
            type: "turn_item.updated",
            driver: antigravityDriver,
            turnItem: {
              id: TurnItemId.make("item-gen-img"),
              threadId: nativeChildId,
              runId: null,
              nodeId: NodeId.make("node-child-root"),
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 101,
              status: "running",
              title: "generate_image",
              startedAt: t0,
              completedAt: null,
              updatedAt: t0,
              type: "dynamic_tool",
              toolName: "generate_image",
              input: {},
              output: null,
            },
          },
        });
        assert.deepInclude(
          (yield* hub.getSnapshot()).find((entry) => entry.key === nativeChildId),
          { phase: "tool_running", activeToolName: "generate_image" },
        );

        // Even with the same updatedAt timestamp as running, provider_native idle outranks running.
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: antigravityInstance,
          threadId: parentId,
          event: {
            type: "subagent.updated",
            driver: antigravityDriver,
            subagent: {
              ...nativeBase,
              status: "idle",
              result: "Generated portrait.png and sent path to parent.",
              completedAt: t0,
              updatedAt: t0,
            },
          },
        });
        assert.deepInclude(
          (yield* hub.getSnapshot()).find((entry) => entry.key === nativeChildId),
          {
            phase: "completed",
            activeToolName: null,
            completedAtMs: DateTime.toEpochMillis(t0),
            model: "gemini-4-hydrogen",
            effort: "high",
          },
        );

        // A trailing assistant message or lagging sink running event must not reopen phase to active.
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: antigravityInstance,
          threadId: nativeChildId,
          event: {
            type: "message.updated",
            driver: antigravityDriver,
            message: messageFixture({
              id: MessageId.make("msg-trailing-reply"),
              threadId: nativeChildId,
              runId: null,
              nodeId: NodeId.make("node-child-root"),
              role: "assistant",
              text: "Image generated and saved path sent to the parent agent.",
              createdBy: "agent",
              creationSource: "provider",
              createdAt: t1,
              updatedAt: t1,
            }),
          },
        });
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-lagging-running"),
          type: "subagent.updated",
          threadId: parentId,
          occurredAt: t2,
          payload: { ...nativeBase, status: "running", updatedAt: t2, completedAt: null },
        });
        assert.deepInclude(
          (yield* hub.getSnapshot()).find((entry) => entry.key === nativeChildId),
          {
            phase: "completed",
            activeToolName: null,
            latestSnippet: "Image generated and saved path sent to the parent agent.",
            completedAtMs: DateTime.toEpochMillis(t0),
          },
        );

        // An app_owned queue-held follow-up with status "idle" stays starting.
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-app-idle"),
          type: "subagent.updated",
          threadId: parentId,
          occurredAt: t0,
          payload: makeSubagentRecord({
            id: appSubId,
            threadId: parentId,
            origin: "app_owned",
            childThreadId: appChildId,
            title: "Held follow-up",
            status: "idle",
            startedAt: t0,
            completedAt: null,
            updatedAt: t0,
          }),
        });
        assert.deepInclude(
          (yield* hub.getSnapshot()).find((entry) => entry.key === appChildId),
          { phase: "starting", completedAtMs: null },
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "hydrates active and resumed delegated subagents across restarts and routes live child activity to the parent",
    () =>
      Effect.gen(function* () {
        const layerDb = SqliteTestkit.layerMemory;
        const layerStore = ProjectionStore.layer.pipe(Layer.provide(layerDb));
        yield* Effect.gen(function* () {
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const projectId = ProjectId.make("proj-restart-hydration");
          const parentId = ThreadId.make("thread-parent-restart");
          const activeChildId = ThreadId.make("thread-child-active-restart");
          const settledChildId = ThreadId.make("thread-child-settled-restart");
          const rootOtherId = ThreadId.make("thread-unrelated-root");
          const activeSubId = NodeId.make("sub-active-restart");
          const settledSubId = NodeId.make("sub-settled-restart");
          const claudeSelection = {
            instanceId: CLAUDE_INSTANCE,
            model: "claude-opus-4-6",
            options: [{ id: "effort", value: "high" }],
          } as const;

          const t0 = DateTime.makeUnsafe("2026-12-09T14:00:00.000Z");
          const t1 = DateTime.makeUnsafe("2026-12-09T14:15:50.000Z");
          const t2 = DateTime.makeUnsafe("2026-12-09T14:16:00.000Z");
          const t3 = DateTime.makeUnsafe("2026-12-09T14:16:15.000Z");

          let seq = 0;
          const nextEventId = () => {
            seq += 1;
            return EventId.make(`evt-restart-seed-${seq}`);
          };

          yield* store.apply({
            id: nextEventId(),
            type: "thread.created",
            threadId: parentId,
            occurredAt: t0,
            payload: threadFixture({
              id: parentId,
              projectId,
              title: "FS-VISUALS",
              providerInstanceId: CLAUDE_INSTANCE,
              modelSelection: claudeSelection,
              createdAt: t0,
              updatedAt: t0,
            }),
          });
          yield* store.apply({
            id: nextEventId(),
            type: "thread.created",
            threadId: activeChildId,
            occurredAt: t0,
            payload: threadFixture({
              id: activeChildId,
              projectId,
              title: "E1 Wasp fix",
              providerInstanceId: CLAUDE_INSTANCE,
              modelSelection: claudeSelection,
              worktreePath: "/tmp/wt-e1",
              lineage: {
                rootThreadId: parentId,
                parentThreadId: parentId,
                relationshipToParent: "subagent",
              },
              createdAt: t0,
              updatedAt: t0,
            }),
          });
          yield* store.apply({
            id: nextEventId(),
            type: "thread.created",
            threadId: settledChildId,
            occurredAt: t0,
            payload: threadFixture({
              id: settledChildId,
              projectId,
              title: "E0 Settled sibling",
              providerInstanceId: CLAUDE_INSTANCE,
              modelSelection: claudeSelection,
              lineage: {
                rootThreadId: parentId,
                parentThreadId: parentId,
                relationshipToParent: "subagent",
              },
              createdAt: t0,
              updatedAt: t0,
            }),
          });
          yield* store.apply({
            id: nextEventId(),
            type: "subagent.updated",
            threadId: parentId,
            occurredAt: t0,
            payload: {
              ...makeSubagentRecord({
                id: activeSubId,
                threadId: parentId,
                origin: "app_owned",
                childThreadId: activeChildId,
                title: "E1 Wasp fix",
                model: "claude-opus-4-6",
                status: "running",
                startedAt: t0,
                updatedAt: t0,
              }),
              waveId: "wave-21",
              rosterName: "Wave 21",
              seatIndex: 0,
            },
          });
          yield* store.apply({
            id: nextEventId(),
            type: "subagent.updated",
            threadId: parentId,
            occurredAt: t0,
            payload: {
              ...makeSubagentRecord({
                id: settledSubId,
                threadId: parentId,
                origin: "app_owned",
                childThreadId: settledChildId,
                title: "E0 Settled sibling",
                status: "completed",
                startedAt: t0,
                completedAt: t1,
                updatedAt: t1,
              }),
              waveId: "wave-20",
              seatIndex: 0,
            },
          });
          yield* store.apply({
            id: nextEventId(),
            type: "turn-item.updated",
            threadId: activeChildId,
            runId: RunId.make("run-e1-1"),
            occurredAt: t0,
            payload: turnItemFixture({
              id: TurnItemId.make("item-e1-tool-1"),
              threadId: activeChildId,
              runId: RunId.make("run-e1-1"),
              nodeId: NodeId.make("node-e1-1"),
              type: "command_execution",
              status: "completed",
              input: "vitest",
              ordinal: 1,
              startedAt: t0,
              completedAt: t0,
              updatedAt: t0,
            }),
          });
          yield* store.apply({
            id: nextEventId(),
            type: "turn-item.updated",
            threadId: activeChildId,
            runId: RunId.make("run-e1-1"),
            occurredAt: t1,
            payload: turnItemFixture({
              id: TurnItemId.make("item-e1-tool-2"),
              threadId: activeChildId,
              runId: RunId.make("run-e1-1"),
              nodeId: NodeId.make("node-e1-1"),
              type: "file_change",
              status: "completed",
              fileName: "src/wasp.ts",
              ordinal: 2,
              startedAt: t1,
              completedAt: t1,
              updatedAt: t1,
            }),
          });
          yield* store.apply({
            id: nextEventId(),
            type: "provider-turn.updated",
            threadId: activeChildId,
            occurredAt: t1,
            payload: {
              id: ProviderTurnId.make("pturn-e1-1"),
              providerThreadId: ProviderThreadId.make("pthread-e1-1"),
              nodeId: NodeId.make("node-e1-1"),
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              tokenUsage: {
                usedTokens: 129_000,
                inputTokens: 100_000,
                outputTokens: 29_000,
                updatedAt: "2026-12-09T14:15:50.000Z",
              },
              startedAt: t0,
              completedAt: null,
            },
          });

          // Advance TestClock to restart time (16m after launch, 10s after last persisted child activity).
          yield* TestClock.setTime(DateTime.toEpochMillis(t2));
          let lookupCalls = 0;
          const mockSink = Layer.mock(EventSink.EventSinkV2)({
            latestSequence: () => Effect.succeed(seq),
            openDelegatedTasks: store.listOpenDelegatedTasks,
            findDelegatedTaskByChildThread: (childThreadId) => {
              lookupCalls += 1;
              return store.findDelegatedTaskByChildThread(childThreadId);
            },
            stream: () => Stream.empty,
          });
          const hub = yield* SubagentActivityHub.make({ cockpitThrottleMs: 0 }).pipe(
            Effect.provide(mockSink),
          );

          // Startup hydration loads only open delegated tasks under parentThreadId with real activity stats.
          const initialParentEntries = yield* hub.getSnapshot({ parentThreadId: parentId });
          assert.equal(initialParentEntries.length, 1);
          assert.deepInclude(initialParentEntries[0], {
            key: activeChildId,
            subagentId: activeSubId,
            owningThreadId: parentId,
            parentThreadId: parentId,
            childThreadId: activeChildId,
            origin: "app_owned",
            waveId: "wave-21",
            rosterName: "Wave 21",
            seatIndex: 0,
            effort: "high",
            cwd: "/tmp/wt-e1",
            toolCallCount: 2,
            startedAtMs: DateTime.toEpochMillis(t0),
            updatedAtMs: DateTime.toEpochMillis(t1),
          });
          assert.equal(initialParentEntries[0]?.tokenUsage?.totalTokens, 129_000);
          const initialOverlay = yield* hub.getOverlayForThread(parentId);
          assert.isDefined(initialOverlay.get(activeChildId));

          const received = yield* Queue.unbounded<OrchestrationV2SubagentTelemetryFrame>();
          const subFiber = yield* hub.subscribe({ parentThreadId: parentId }).pipe(
            Stream.runForEach((frame) => Queue.offer(received, frame)),
            Effect.forkScoped,
          );
          const snapshotFrame = yield* Queue.take(received);
          assert.equal(snapshotFrame.type, "snapshot");
          if (snapshotFrame.type === "snapshot") {
            assert.equal(snapshotFrame.entries.length, 1);
          }

          // Simulate restart recovery on activeChildId: old run interrupted -> continuation run -> new tool & reply.
          yield* TestClock.setTime(DateTime.toEpochMillis(t3));
          yield* hub.ingestDomainEvent({
            id: EventId.make("evt-old-run-interrupted"),
            type: "run.updated",
            threadId: activeChildId,
            occurredAt: t2,
            payload: runFixture({
              id: RunId.make("run-e1-1"),
              threadId: activeChildId,
              providerInstanceId: CLAUDE_INSTANCE,
              modelSelection: claudeSelection,
              userMessageId: MessageId.make("msg-e1-u1"),
              status: "interrupted",
              requestedAt: t0,
              startedAt: t0,
              completedAt: t2,
            }),
          });
          yield* hub.ingestDomainEvent({
            id: EventId.make("evt-recovery-run-running"),
            type: "run.updated",
            threadId: activeChildId,
            occurredAt: t3,
            payload: runFixture({
              id: RunId.make("run-e1-2"),
              threadId: activeChildId,
              providerInstanceId: CLAUDE_INSTANCE,
              modelSelection: claudeSelection,
              userMessageId: MessageId.make("msg-e1-u2"),
              status: "running",
              requestedAt: t3,
              startedAt: t3,
            }),
          });
          yield* hub.ingestProviderEvent({
            providerSessionId: SESSION_1,
            providerInstanceId: CLAUDE_INSTANCE,
            threadId: activeChildId,
            event: {
              type: "turn_item.updated",
              driver: CLAUDE_DRIVER,
              turnItem: turnItemFixture({
                id: TurnItemId.make("item-e1-tool-3"),
                threadId: activeChildId,
                runId: RunId.make("run-e1-2"),
                nodeId: NodeId.make("node-e1-2"),
                type: "file_change",
                status: "running",
                fileName: "REPORT.md",
                ordinal: 3,
                startedAt: t3,
                completedAt: null,
                updatedAt: t3,
              }),
            },
          });
          yield* hub.ingestProviderEvent({
            providerSessionId: SESSION_1,
            providerInstanceId: CLAUDE_INSTANCE,
            threadId: activeChildId,
            event: {
              type: "message.updated",
              driver: CLAUDE_DRIVER,
              message: messageFixture({
                id: MessageId.make("msg-e1-live"),
                threadId: activeChildId,
                runId: RunId.make("run-e1-2"),
                nodeId: NodeId.make("node-e1-2"),
                role: "assistant",
                text: "Writing REPORT.md.",
                createdBy: "agent",
                creationSource: "provider",
                createdAt: t3,
                updatedAt: t3,
              }),
            },
          });

          const firstUpsert = yield* Queue.take(received);
          assert.equal(firstUpsert.type, "upsert");
          const liveEntry = (yield* hub.getSnapshot({ parentThreadId: parentId })).find(
            (entry) => entry.key === activeChildId,
          );
          assert.deepInclude(liveEntry, {
            owningThreadId: parentId,
            parentThreadId: parentId,
            origin: "app_owned",
            phase: "tool_running",
            activeToolName: "file_change",
            latestSnippet: "Writing REPORT.md.",
            toolCallCount: 3,
            startedAtMs: DateTime.toEpochMillis(t0),
            updatedAtMs: DateTime.toEpochMillis(t3),
            completedAtMs: null,
          });

          // Lazy lookup hydrates a previously settled app_owned child when a follow-up starts after restart.
          const lookupsBeforeSettled = lookupCalls;
          yield* hub.ingestDomainEvent({
            id: EventId.make("evt-settled-child-followup"),
            type: "run.created",
            threadId: settledChildId,
            occurredAt: t3,
            payload: runFixture({
              id: RunId.make("run-e0-2"),
              threadId: settledChildId,
              providerInstanceId: CLAUDE_INSTANCE,
              modelSelection: claudeSelection,
              userMessageId: MessageId.make("msg-e0-u2"),
              status: "starting",
              requestedAt: t3,
              startedAt: t3,
            }),
          });
          assert.equal(lookupCalls, lookupsBeforeSettled + 1);
          const resumedSibling = (yield* hub.getSnapshot({ parentThreadId: parentId })).find(
            (entry) => entry.key === settledChildId,
          );
          assert.deepInclude(resumedSibling, {
            owningThreadId: parentId,
            parentThreadId: parentId,
            origin: "app_owned",
            phase: "starting",
            updatedAtMs: DateTime.toEpochMillis(t3),
          });

          // An unrelated root thread caches its negative lookup and does not re-query SQLite.
          const lookupsBeforeRoot = lookupCalls;
          yield* hub.ingestDomainEvent({
            id: EventId.make("evt-root-other-run"),
            type: "run.created",
            threadId: rootOtherId,
            occurredAt: t3,
            payload: runFixture({
              id: RunId.make("run-root-1"),
              threadId: rootOtherId,
              providerInstanceId: CLAUDE_INSTANCE,
              modelSelection: claudeSelection,
              userMessageId: MessageId.make("msg-root-u1"),
              status: "running",
              requestedAt: t3,
              startedAt: t3,
            }),
          });
          assert.equal(lookupCalls, lookupsBeforeRoot + 1);
          yield* hub.ingestDomainEvent({
            id: EventId.make("evt-root-other-run-2"),
            type: "run.updated",
            threadId: rootOtherId,
            occurredAt: t3,
            payload: runFixture({
              id: RunId.make("run-root-1"),
              threadId: rootOtherId,
              providerInstanceId: CLAUDE_INSTANCE,
              modelSelection: claudeSelection,
              userMessageId: MessageId.make("msg-root-u1"),
              status: "completed",
              requestedAt: t3,
              startedAt: t3,
              completedAt: t3,
            }),
          });
          assert.equal(lookupCalls, lookupsBeforeRoot + 1);

          yield* Fiber.interrupt(subFiber);
        }).pipe(Effect.provide(layerStore));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "promotes a misclassified root placeholder entry to app_owned when subagent thread metadata arrives",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const projectId = ProjectId.make("proj-promote");
        const parentId = ThreadId.make("thread-promote-parent");
        const childId = ThreadId.make("thread-promote-child");
        const t0 = DateTime.makeUnsafe("2026-12-09T14:20:00.000Z");
        const claudeSelection = {
          instanceId: CLAUDE_INSTANCE,
          model: "claude-opus-4-6",
        } as const;

        // Run event arrives before thread metadata or subagent registration -> placeholder root entry.
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-promote-run"),
          type: "run.created",
          threadId: childId,
          occurredAt: t0,
          payload: runFixture({
            id: RunId.make("run-promote-1"),
            threadId: childId,
            providerInstanceId: CLAUDE_INSTANCE,
            modelSelection: claudeSelection,
            userMessageId: MessageId.make("msg-promote-u1"),
            status: "running",
            requestedAt: t0,
            startedAt: t0,
          }),
        });
        assert.equal((yield* hub.getSnapshot({ parentThreadId: parentId })).length, 0);

        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-promote-meta"),
          type: "thread.metadata-updated",
          threadId: childId,
          occurredAt: t0,
          payload: threadFixture({
            id: childId,
            projectId,
            title: "Promoted child",
            providerInstanceId: CLAUDE_INSTANCE,
            modelSelection: claudeSelection,
            lineage: {
              rootThreadId: parentId,
              parentThreadId: parentId,
              relationshipToParent: "subagent",
            },
            createdAt: t0,
            updatedAt: t0,
          }),
        });
        const promoted = yield* hub.getSnapshot({ parentThreadId: parentId });
        assert.equal(promoted.length, 1);
        assert.deepInclude(promoted[0], {
          key: childId,
          owningThreadId: parentId,
          parentThreadId: parentId,
          childThreadId: childId,
          origin: "app_owned",
          title: "Promoted child",
        });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "marks delegated seats awaiting admission on startup and clears them once admitted",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const t0 = DateTime.makeUnsafe("2026-12-09T14:00:00.000Z");
        const t1 = DateTime.makeUnsafe("2026-12-09T14:01:00.000Z");
        yield* TestClock.setTime(DateTime.toEpochMillis(t0));

        const projectId = ProjectId.make("proj-admission");
        const parentId = ThreadId.make("thread-admission-parent");
        const firstId = ThreadId.make("thread-admission-1");
        const secondId = ThreadId.make("thread-admission-2");
        const firstRunId = RunId.make("run-admission-1");
        const secondRunId = RunId.make("run-admission-2");
        const codexSelection = { instanceId: CODEX_INSTANCE, model: "gpt-6.3-astra" };

        const seedSeat = (threadId: ThreadId, runId: RunId, title: string, status: string) =>
          Effect.gen(function* () {
            yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
            VALUES (${runId}, ${threadId}, 1, 'codex', 'codex', ${status}, '2026-12-09T14:00:00.000Z',
              '{"delegatedAdmissionLimit":1}')
          `;
            if (status === "starting") {
              yield* outbox.enqueue([
                {
                  id: `start:${runId}`,
                  commandId: CommandId.make(`cmd:start:${runId}`),
                  threadId,
                  request: { type: "provider-turn.start", runId },
                },
              ]);
            }
            return {
              subagent: makeSubagentRecord({
                id: NodeId.make(`sub:${threadId}`),
                threadId: parentId,
                childThreadId: threadId,
                driver: CODEX_DRIVER,
                providerInstanceId: CODEX_INSTANCE,
                model: "gpt-6.3-astra",
                modelSelection: codexSelection,
                title,
                status: "running",
                startedAt: t0,
                updatedAt: t0,
              }),
              childThread: threadFixture({
                id: threadId,
                projectId,
                title,
                providerInstanceId: CODEX_INSTANCE,
                modelSelection: codexSelection,
                lineage: {
                  rootThreadId: parentId,
                  parentThreadId: parentId,
                  relationshipToParent: "subagent",
                },
                createdAt: t0,
                updatedAt: t0,
              }),
              lastActivityAtMs: DateTime.toEpochMillis(t0),
              toolCallCount: 0,
              tokenUsage: null,
            };
          });

        const first = yield* seedSeat(firstId, firstRunId, "Seat 1", "running");
        const second = yield* seedSeat(secondId, secondRunId, "Seat 2", "starting");
        const mockSink = Layer.mock(EventSink.EventSinkV2)({
          latestSequence: () => Effect.succeed(1),
          openDelegatedTasks: Effect.succeed([first, second]),
          stream: () => Stream.empty,
        });

        const hub = yield* SubagentActivityHub.make({ cockpitThrottleMs: 0 }).pipe(
          Effect.provide(mockSink),
        );

        // On hydration, Seat 2 is queued behind Seat 1 even though its durable subagent row says running.
        const initial = yield* hub.getSnapshot({ parentThreadId: parentId });
        const byKey = new Map(initial.map((entry) => [entry.key, entry]));
        assert.isUndefined(byKey.get(firstId)?.awaitingAdmission);
        assert.equal(byKey.get(secondId)?.phase, "starting");
        assert.equal(byKey.get(secondId)?.awaitingAdmission, true);

        const frames = yield* Queue.unbounded<OrchestrationV2SubagentTelemetryFrame>();
        const subFiber = yield* hub.subscribe({ parentThreadId: parentId }).pipe(
          Stream.runForEach((frame) => Queue.offer(frames, frame)),
          Effect.forkScoped,
        );
        const snapshot = yield* Queue.take(frames);
        assert.equal(snapshot.type, "snapshot");

        // Completing Seat 1 frees the slot and drops awaitingAdmission on Seat 2.
        yield* TestClock.setTime(DateTime.toEpochMillis(t1));
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${firstRunId}`;
        yield* outbox.notifyAvailable();

        let cleared = false;
        while (!cleared) {
          const frame = yield* Queue.take(frames);
          if (frame.type !== "upsert") continue;
          const updated = frame.entries.find((entry) => entry.key === secondId);
          if (updated !== undefined && updated.awaitingAdmission === undefined) {
            assert.equal(updated.phase, "starting");
            cleared = true;
          }
        }
        yield* Fiber.interrupt(subFiber);
      }).pipe(
        Effect.scoped,
        Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory))),
      ),
  );
});

describe("SubagentActivityHub domain event stream", () => {
  const parentId = ThreadId.make("thread-resubscribe");
  const overflow = new EventSink.EventSinkStreamError({
    cause: new LiveStreamBufferError({ message: "Live stream buffer overflowed." }),
  });
  const task = (name: string, status: OrchestrationV2Subagent["status"] = "running") =>
    makeSubagentRecord({
      id: NodeId.make(`task-${name}`),
      threadId: parentId,
      childThreadId: ThreadId.make(`child-${name}`),
      status,
    });
  const stored = (sequence: number, payload: OrchestrationV2Subagent) =>
    ({
      sequence,
      commandId: null,
      event: {
        id: EventId.make(`event:resubscribe:${sequence}`),
        type: "subagent.updated",
        threadId: parentId,
        occurredAt: payload.updatedAt,
        payload,
      },
    }) as unknown as Stream.Success<ReturnType<EventSink.EventSinkV2["Service"]["stream"]>>;

  it.effect("resumes after the last applied event when the live buffer overflows", () =>
    Effect.gen(function* () {
      const starts: Array<number> = [];
      let hydrations = 0;
      const subagent = task("during-gap");
      const delegatedDuringGap = {
        subagent,
        childThread: threadFixture({
          id: subagent.childThreadId!,
          projectId: ProjectId.make("project-resubscribe"),
          title: "During gap",
          providerInstanceId: CLAUDE_INSTANCE,
          modelSelection: { instanceId: CLAUDE_INSTANCE, model: "claude-sonnet-4-5" },
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
          createdAt: subagent.updatedAt,
          updatedAt: subagent.updatedAt,
        }),
        lastActivityAtMs: DateTime.toEpochMillis(subagent.updatedAt),
        toolCallCount: 0,
        tokenUsage: null,
      };
      const resumed = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const layerSink = Layer.mock(EventSink.EventSinkV2)({
        latestSequence: () => Effect.succeed(10),
        // The second read sees a task delegated while the stream was down.
        openDelegatedTasks: Effect.sync(() => (++hydrations === 1 ? [] : [delegatedDuringGap])),
        stream: (options) => {
          starts.push(options?.afterSequence ?? 0);
          return starts.length === 1
            ? Stream.make(stored(11, task("before"))).pipe(Stream.concat(Stream.fail(overflow)))
            : Stream.make(stored(12, task("after"))).pipe(
                // Pulled only once the event before it was applied.
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(resumed, undefined)).pipe(Stream.drain),
                ),
                Stream.concat(Stream.never),
                Stream.ensuring(Deferred.succeed(interrupted, undefined)),
              );
        },
      });

      const keys = yield* Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make({ cockpitThrottleMs: 0 }).pipe(
          Effect.provide(layerSink),
        );
        yield* Deferred.await(resumed);
        return (yield* hub.getSnapshot({ parentThreadId: parentId })).map((entry) => entry.key);
      }).pipe(Effect.scoped);

      assert.deepEqual(starts, [10, 11]);
      assert.sameMembers(keys, ["child-before", "child-during-gap", "child-after"]);
      // Closing the hub's scope ends the resumed stream.
      yield* Deferred.await(interrupted);
    }),
  );

  it.effect("backs off from an event that keeps failing, then skips to the latest one", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      let latest = 10;
      const layerSink = Layer.mock(EventSink.EventSinkV2)({
        latestSequence: () => Effect.sync(() => latest),
        openDelegatedTasks: Effect.succeed([]),
        stream: (options) =>
          Stream.fromEffect(Queue.offer(starts, options?.afterSequence ?? 0)).pipe(
            Stream.drain,
            Stream.concat(options?.afterSequence === 50 ? Stream.never : Stream.fail(overflow)),
          ),
      });
      yield* SubagentActivityHub.make({ cockpitThrottleMs: 0 }).pipe(Effect.provide(layerSink));
      assert.equal(yield* Queue.take(starts), 10);
      latest = 50;
      yield* TestClock.adjust("999 millis");
      assert.equal(yield* Queue.size(starts), 0);
      yield* TestClock.adjust("1 millis");
      assert.equal(yield* Queue.take(starts), 10);
      yield* TestClock.adjust("2 seconds");
      assert.equal(yield* Queue.take(starts), 10);
      yield* TestClock.adjust("4 seconds");
      assert.equal(yield* Queue.take(starts), 50);
    }).pipe(Effect.scoped),
  );

  it.effect("waits between rapid failures even when each one applied an event", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      const layerSink = Layer.mock(EventSink.EventSinkV2)({
        latestSequence: () => Effect.succeed(10),
        openDelegatedTasks: Effect.succeed([]),
        stream: (options) => {
          const from = options?.afterSequence ?? 0;
          return Stream.fromEffect(Queue.offer(starts, from)).pipe(
            Stream.drain,
            Stream.concat(Stream.make(stored(from + 1, task(`burst-${from + 1}`)))),
            Stream.concat(Stream.fail(overflow)),
          );
        },
      });
      yield* SubagentActivityHub.make({ cockpitThrottleMs: 0 }).pipe(Effect.provide(layerSink));
      // The first failure resumes at once; the next ones come too soon after it.
      assert.equal(yield* Queue.take(starts), 10);
      assert.equal(yield* Queue.take(starts), 11);
      yield* TestClock.adjust("499 millis");
      assert.equal(yield* Queue.size(starts), 0);
      yield* TestClock.adjust("1 millis");
      assert.equal(yield* Queue.take(starts), 12);
      yield* TestClock.adjust("499 millis");
      assert.equal(yield* Queue.size(starts), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("drops tasks that ended in a skipped range, and skips only once it can check", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      const stillOpen = {
        subagent: task("open"),
        childThread: threadFixture({
          id: ThreadId.make("child-open"),
          projectId: ProjectId.make("project-resubscribe"),
          title: "Open",
          providerInstanceId: CLAUDE_INSTANCE,
          modelSelection: { instanceId: CLAUDE_INSTANCE, model: "claude-sonnet-4-5" },
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
          createdAt: task("open").updatedAt,
          updatedAt: task("open").updatedAt,
        }),
        lastActivityAtMs: DateTime.toEpochMillis(task("open").updatedAt),
        toolCallCount: 0,
        tokenUsage: null,
      };
      let readable = true;
      let latest = 10;
      const layerSink = Layer.mock(EventSink.EventSinkV2)({
        latestSequence: () => Effect.sync(() => latest),
        openDelegatedTasks: Effect.suspend(() =>
          readable
            ? Effect.succeed([stillOpen])
            : Effect.fail(new ProjectionStoreSetupError({ cause: "locked" })),
        ),
        stream: (options) =>
          Stream.fromEffect(Queue.offer(starts, options?.afterSequence ?? 0)).pipe(
            Stream.drain,
            Stream.concat(options?.afterSequence === 50 ? Stream.never : Stream.fail(overflow)),
          ),
      });
      const hub = yield* SubagentActivityHub.make({ cockpitThrottleMs: 0 }).pipe(
        Effect.provide(layerSink),
      );
      assert.equal(yield* Queue.take(starts), 10);
      yield* hub.ingestDomainEvent(stored(9, task("ended")).event);
      const keys = hub
        .getSnapshot({ parentThreadId: parentId })
        .pipe(Effect.map((entries) => entries.map((entry) => entry.key)));
      assert.sameMembers([...(yield* keys)], ["child-open", "child-ended"]);

      latest = 50;
      readable = false;
      yield* TestClock.adjust("1 seconds");
      assert.equal(yield* Queue.take(starts), 10);
      yield* TestClock.adjust("2 seconds");
      assert.equal(yield* Queue.take(starts), 10);
      yield* TestClock.adjust("4 seconds");
      // The stored tasks were unreadable, so the cursor and the entries stay.
      assert.equal(yield* Queue.take(starts), 10);
      assert.sameMembers([...(yield* keys)], ["child-open", "child-ended"]);

      readable = true;
      yield* TestClock.adjust("8 seconds");
      assert.equal(yield* Queue.take(starts), 50);
      assert.deepEqual(yield* keys, ["child-open"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "preserves tool_running across concurrent tools, subagent updates, mid-command reasoning, and uses active command labels",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make({ cockpitThrottleMs: 0 });
        const owner = ThreadId.make("thread-tool-liveness-owner");
        const child = ThreadId.make("thread-tool-liveness-child");
        const runId = RunId.make("run-tool-liveness");
        const subId = NodeId.make("sub-tool-liveness");
        const t0 = DateTime.makeUnsafe("2026-11-27T05:00:00.000Z");

        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: owner,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: subId,
              threadId: owner,
              childThreadId: child,
              runId,
              status: "running",
              startedAt: t0,
              updatedAt: t0,
            }),
          },
        });

        // Start a long test command whose ACP presentation title is the generic "Ran command".
        const testCmdId = TurnItemId.make("item-long-tests");
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: child,
          event: {
            type: "turn_item.updated",
            driver: CLAUDE_DRIVER,
            turnItem: turnItemFixture({
              id: testCmdId,
              threadId: child,
              runId,
              nodeId: null,
              ordinal: 1,
              status: "running",
              title: "Ran command",
              startedAt: t0,
              completedAt: null,
              updatedAt: t0,
              type: "command_execution",
              input: "vp test run apps/cockpit",
            }),
          },
        });

        const getChild = () =>
          hub
            .getSnapshot({ parentThreadId: owner })
            .pipe(Effect.map((list) => list.find((entry) => entry.key === child)));

        let entry = yield* getChild();
        assert.equal(entry?.phase, "tool_running");
        assert.equal(entry?.activeToolName, "command_execution");
        assert.equal(entry?.currentActivityLabel, "Run vp test run apps/cockpit");

        // A concurrent fast tool starting and completing must not clear the still-running test command.
        const fastSearchId = TurnItemId.make("item-fast-search");
        const t1 = DateTime.makeUnsafe("2026-11-27T05:00:02.000Z");
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: child,
          event: {
            type: "turn_item.updated",
            driver: CLAUDE_DRIVER,
            turnItem: turnItemFixture({
              id: fastSearchId,
              threadId: child,
              runId,
              nodeId: null,
              ordinal: 2,
              status: "running",
              title: "Search tests",
              startedAt: t1,
              completedAt: null,
              updatedAt: t1,
              type: "file_search",
              pattern: "flatline",
            }),
          },
        });
        const t2 = DateTime.makeUnsafe("2026-11-27T05:00:03.000Z");
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: child,
          event: {
            type: "turn_item.updated",
            driver: CLAUDE_DRIVER,
            turnItem: turnItemFixture({
              id: fastSearchId,
              threadId: child,
              runId,
              nodeId: null,
              ordinal: 2,
              status: "completed",
              title: "Search tests",
              startedAt: t1,
              completedAt: t2,
              updatedAt: t2,
              type: "file_search",
              pattern: "flatline",
            }),
          },
        });

        entry = yield* getChild();
        assert.equal(entry?.phase, "tool_running");
        assert.equal(entry?.activeToolName, "command_execution");
        assert.equal(entry?.currentActivityLabel, "Run vp test run apps/cockpit");

        // A subagent.updated heartbeat while the command runs must keep phase = "tool_running".
        const t3 = DateTime.makeUnsafe("2026-11-27T05:00:05.000Z");
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: owner,
          event: {
            type: "subagent.updated",
            driver: CLAUDE_DRIVER,
            subagent: makeSubagentRecord({
              id: subId,
              threadId: owner,
              childThreadId: child,
              runId,
              status: "running",
              startedAt: t0,
              updatedAt: t3,
            }),
          },
        });
        entry = yield* getChild();
        assert.equal(entry?.phase, "tool_running");
        assert.equal(entry?.activeToolName, "command_execution");

        // A brief reasoning item while the command runs returns to tool_running once it finishes.
        const reasoningId = TurnItemId.make("item-mid-reasoning");
        const t4 = DateTime.makeUnsafe("2026-11-27T05:00:06.000Z");
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: child,
          event: {
            type: "turn_item.updated",
            driver: CLAUDE_DRIVER,
            turnItem: turnItemFixture({
              id: reasoningId,
              threadId: child,
              runId,
              nodeId: null,
              ordinal: 3,
              status: "running",
              title: "Reasoning",
              startedAt: t4,
              completedAt: null,
              updatedAt: t4,
              type: "reasoning",
              text: "Waiting for test suite",
              streaming: true,
            }),
          },
        });
        entry = yield* getChild();
        assert.equal(entry?.phase, "thinking");
        assert.equal(entry?.activeToolName, "command_execution");

        const t5 = DateTime.makeUnsafe("2026-11-27T05:00:07.000Z");
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: child,
          event: {
            type: "turn_item.updated",
            driver: CLAUDE_DRIVER,
            turnItem: turnItemFixture({
              id: reasoningId,
              threadId: child,
              runId,
              nodeId: null,
              ordinal: 3,
              status: "completed",
              title: "Reasoning",
              startedAt: t4,
              completedAt: t5,
              updatedAt: t5,
              type: "reasoning",
              text: "Waiting for test suite",
              streaming: false,
            }),
          },
        });
        entry = yield* getChild();
        assert.equal(entry?.phase, "tool_running");
        assert.equal(entry?.activeToolName, "command_execution");
        assert.equal(entry?.currentActivityLabel, "Run vp test run apps/cockpit");

        // Completing the last active tool transitions back to thinking with activeToolName cleared.
        const t6 = DateTime.makeUnsafe("2026-11-27T05:02:00.000Z");
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CLAUDE_INSTANCE,
          threadId: child,
          event: {
            type: "turn_item.updated",
            driver: CLAUDE_DRIVER,
            turnItem: turnItemFixture({
              id: testCmdId,
              threadId: child,
              runId,
              nodeId: null,
              ordinal: 1,
              status: "completed",
              title: "Ran command",
              startedAt: t0,
              completedAt: t6,
              updatedAt: t6,
              type: "command_execution",
              input: "vp test run apps/cockpit",
            }),
          },
        });
        entry = yield* getChild();
        assert.equal(entry?.phase, "thinking");
        assert.isNull(entry?.activeToolName);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refreshes lastTurnActivityAtMs on throttled command_output.delta without creating phantom entries",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-27T06:00:00.000Z"));
        const hub = yield* SubagentActivityHub.make({ cockpitThrottleMs: 0 });
        const owner = ThreadId.make("thread-delta-owner");
        const child = ThreadId.make("thread-delta-child");
        const unknown = ThreadId.make("thread-delta-unknown");
        const runId = RunId.make("run-delta");
        const itemId = TurnItemId.make("item-delta-cmd");

        // Streaming output for an untracked thread never spawns a phantom entry.
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CODEX_INSTANCE,
          threadId: unknown,
          event: {
            type: "command_output.delta",
            driver: CODEX_DRIVER,
            threadId: unknown,
            itemId,
            chunk: "ignored\n",
          },
        });
        assert.deepEqual(yield* hub.getSnapshot(), []);

        const t0 = yield* DateTime.now;
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CODEX_INSTANCE,
          threadId: owner,
          event: {
            type: "subagent.updated",
            driver: CODEX_DRIVER,
            subagent: makeSubagentRecord({
              id: NodeId.make("sub-delta"),
              threadId: owner,
              childThreadId: child,
              runId,
              driver: CODEX_DRIVER,
              providerInstanceId: CODEX_INSTANCE,
              status: "running",
              startedAt: t0,
              updatedAt: t0,
            }),
          },
        });
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CODEX_INSTANCE,
          threadId: child,
          event: {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            turnItem: turnItemFixture({
              id: itemId,
              threadId: child,
              runId,
              nodeId: null,
              ordinal: 1,
              status: "running",
              startedAt: t0,
              completedAt: null,
              updatedAt: t0,
              type: "command_execution",
              input: "vitest run",
            }),
          },
        });

        const readActivity = () =>
          hub
            .getSnapshot({ parentThreadId: owner })
            .pipe(Effect.map((list) => list.find((entry) => entry.key === child)));

        const t0Ms = DateTime.toEpochMillis(t0);
        assert.equal((yield* readActivity())?.lastTurnActivityAtMs, t0Ms);

        // Chunks inside the 10-second throttle window do not bump telemetry.
        yield* TestClock.adjust("5 seconds");
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CODEX_INSTANCE,
          threadId: child,
          event: {
            type: "command_output.delta",
            driver: CODEX_DRIVER,
            threadId: child,
            itemId,
            chunk: "PASS a.test.ts\n",
          },
        });
        assert.equal((yield* readActivity())?.lastTurnActivityAtMs, t0Ms);

        // Crossing the 10-second window refreshes both lastTurnActivityAtMs and updatedAtMs.
        yield* TestClock.adjust("5 seconds");
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CODEX_INSTANCE,
          threadId: child,
          event: {
            type: "command_output.delta",
            driver: CODEX_DRIVER,
            threadId: child,
            itemId,
            chunk: "PASS b.test.ts\n",
          },
        });
        const refreshed = yield* readActivity();
        assert.equal(refreshed?.lastTurnActivityAtMs, t0Ms + 10_000);
        assert.equal(refreshed?.updatedAtMs, t0Ms + 10_000);

        // Once terminal, late command_output.delta chunks do not mutate the settled entry.
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CODEX_INSTANCE,
          threadId: child,
          event: {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: ProviderThreadId.make("pt-delta"),
            providerTurnId: ProviderTurnId.make("pturn-delta"),
            runOrdinal: 1,
            status: "completed",
            threadDisposition: "reusable",
            failure: null,
          },
        });
        const settledAt = (yield* readActivity())?.lastTurnActivityAtMs;
        yield* TestClock.adjust("30 seconds");
        yield* hub.ingestProviderEvent({
          providerSessionId: SESSION_1,
          providerInstanceId: CODEX_INSTANCE,
          threadId: child,
          event: {
            type: "command_output.delta",
            driver: CODEX_DRIVER,
            threadId: child,
            itemId,
            chunk: "late flush\n",
          },
        });
        assert.equal((yield* readActivity())?.lastTurnActivityAtMs, settledAt);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "handles prepared-run retry, protects active run ownership from late/queued runs, and ignores post-delete cancellations",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make({
          cockpitThrottleMs: 0,
          bridgeThrottleMs: 0,
        });
        const t0 = DateTime.makeUnsafe("2026-06-15T12:00:00.000Z");
        const t1 = DateTime.makeUnsafe("2026-06-15T12:00:05.000Z");
        const t2 = DateTime.makeUnsafe("2026-06-15T12:00:10.000Z");
        const t3 = DateTime.makeUnsafe("2026-06-15T12:00:15.000Z");
        const t4 = DateTime.makeUnsafe("2026-06-15T12:00:20.000Z");
        const threadId = ThreadId.make("thread-run-ownership");
        const projectId = ProjectId.make("project-run-ownership");

        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-own-thread"),
          type: "thread.created",
          threadId,
          occurredAt: t0,
          payload: threadFixture({
            id: threadId,
            projectId,
            title: "Run ownership root",
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            createdAt: t0,
            updatedAt: t0,
          }),
        });

        // 1. Failed run -> prepared-run.retry reopens the same run id to preparing -> running.
        const run1 = runFixture({
          id: RunId.make("run-own-1"),
          threadId,
          ordinal: 1,
          userMessageId: MessageId.make("msg-own-1"),
          modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
          status: "failed",
          requestedAt: t0,
          completedAt: t0,
        });
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-own-r1-failed"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: t0,
          payload: run1,
        });
        assert.equal(
          (yield* hub.getSnapshot()).find((entry) => entry.key === threadId)?.phase,
          "failed",
        );

        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-own-r1-retry"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: t1,
          payload: { ...run1, status: "preparing", completedAt: null },
        });
        const retried = (yield* hub.getSnapshot()).find((entry) => entry.key === threadId)!;
        assert.equal(retried.phase, "starting");
        assert.isNull(retried.completedAtMs);

        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-own-r1-running"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: t1,
          payload: { ...run1, status: "running", startedAt: t1, completedAt: null },
        });
        assert.equal(
          (yield* hub.getSnapshot()).find((entry) => entry.key === threadId)?.phase,
          "thinking",
        );

        // 2. Queued run 2 and cancelled queued run 2 must not clobber active run 1's phase/model.
        const run2Queued = runFixture({
          id: RunId.make("run-own-2-queued"),
          threadId,
          ordinal: 2,
          userMessageId: MessageId.make("msg-own-2"),
          modelSelection: { instanceId: CLAUDE_INSTANCE, model: "claude-opus-4-6" },
          status: "queued",
          requestedAt: t2,
        });
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-own-r2-queued"),
          type: "run.created",
          threadId,
          runId: run2Queued.id,
          occurredAt: t2,
          payload: run2Queued,
        });
        let current = (yield* hub.getSnapshot()).find((entry) => entry.key === threadId)!;
        assert.equal(current.phase, "thinking");
        assert.equal(current.model, "gpt-5.4");

        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-own-r2-cancelled"),
          type: "run.updated",
          threadId,
          runId: run2Queued.id,
          occurredAt: t2,
          payload: { ...run2Queued, status: "cancelled", completedAt: t2 },
        });
        current = (yield* hub.getSnapshot()).find((entry) => entry.key === threadId)!;
        assert.equal(current.phase, "thinking");
        assert.equal(current.model, "gpt-5.4");
        assert.isNull(current.completedAtMs);

        // 3. Real run 3 starts; a late run 1 completion/update must not overwrite run 3.
        const run3 = runFixture({
          id: RunId.make("run-own-3"),
          threadId,
          ordinal: 3,
          userMessageId: MessageId.make("msg-own-3"),
          modelSelection: { instanceId: CLAUDE_INSTANCE, model: "claude-sonnet-4-6" },
          status: "running",
          requestedAt: t3,
          startedAt: t3,
        });
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-own-r3-running"),
          type: "run.updated",
          threadId,
          runId: run3.id,
          occurredAt: t3,
          payload: run3,
        });
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-own-r1-late-completed"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: t3,
          payload: { ...run1, status: "completed", startedAt: t1, completedAt: t3 },
        });
        current = (yield* hub.getSnapshot()).find((entry) => entry.key === threadId)!;
        assert.equal(current.phase, "thinking");
        assert.equal(current.model, "claude-sonnet-4-6");
        assert.isNull(current.completedAtMs);

        // 4. ThreadDeletion emits thread.deleted followed by run.updated (cancelled); entry must stay gone.
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-own-deleted"),
          type: "thread.deleted",
          threadId,
          occurredAt: t4,
          payload: threadFixture({
            id: threadId,
            projectId,
            title: "Run ownership root",
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            createdAt: t0,
            updatedAt: t4,
            deletedAt: t4,
          }),
        });
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-own-r3-delete-cancel"),
          type: "run.updated",
          threadId,
          runId: run3.id,
          occurredAt: t4,
          payload: { ...run3, status: "cancelled", completedAt: t4 },
        });
        assert.isUndefined((yield* hub.getSnapshot()).find((entry) => entry.key === threadId));
      }).pipe(Effect.scoped),
  );
});

describe("SubagentActivityHub Chief of Staff role", () => {
  const now = DateTime.makeUnsafe("2026-12-30T00:00:00.000Z");
  const projectId = ProjectId.make("project-chief");

  const thread = (
    id: ThreadId,
    scope?: OrchestrationV2ChiefOfStaffScope,
    overrides: Partial<Parameters<typeof threadFixture>[0]> = {},
  ) =>
    threadFixture({
      id,
      projectId,
      title: `Title of ${id}`,
      modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
      createdAt: now,
      ...(scope === undefined ? {} : { chiefOfStaffScope: scope }),
      ...overrides,
    });
  const threadEvent = (
    type: "thread.created" | "thread.metadata-updated" | "thread.chief-of-staff-updated",
    payload: ReturnType<typeof thread>,
  ) => ({
    id: EventId.make(`evt-${type}-${payload.id}-${payload.chiefOfStaffScope ?? "none"}`),
    type,
    threadId: payload.id,
    occurredAt: now,
    payload,
  });
  const runEvent = (threadId: ThreadId, model = "gpt-5.4") => {
    const run = runFixture({
      id: RunId.make(`run-${threadId}`),
      threadId,
      userMessageId: MessageId.make(`msg-${threadId}`),
      modelSelection: { instanceId: CODEX_INSTANCE, model },
      status: "running",
      requestedAt: now,
      startedAt: now,
    });
    return {
      id: EventId.make(`evt-${run.id}`),
      type: "run.updated" as const,
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: run,
    };
  };

  it.effect(
    "flushes a promotion, scope switch, replacement and removal to the bridge at once",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const first = ThreadId.make("thread-chief-first");
        const second = ThreadId.make("thread-chief-second");
        for (const id of [first, second]) {
          yield* hub.ingestDomainEvent(threadEvent("thread.created", thread(id)));
          yield* hub.ingestDomainEvent(runEvent(id, "gpt-5.4-run-override"));
        }

        const frames = yield* Queue.unbounded<OrchestrationV2SubagentTelemetryFrame>();
        yield* hub.subscribeBridge().pipe(
          Stream.runForEach((frame) => Queue.offer(frames, frame)),
          Effect.forkScoped,
        );
        yield* TestClock.adjust(0);
        yield* Queue.clear(frames);

        // The clock never moves, so a throttled frame would still be waiting when the queue is read.
        const pushedRoles = Effect.fnUntraced(function* (
          type: "thread.metadata-updated" | "thread.chief-of-staff-updated",
          ...changes: ReadonlyArray<ReturnType<typeof thread>>
        ) {
          for (const payload of changes) yield* hub.ingestDomainEvent(threadEvent(type, payload));
          yield* TestClock.adjust(0);
          const entries = (yield* Queue.clear(frames)).flatMap((frame) =>
            frame.type === "upsert" ? frame.entries : [],
          );
          if (type === "thread.chief-of-staff-updated") {
            for (const entry of entries) assert.equal(entry.model, "gpt-5.4-run-override");
          }
          return Object.fromEntries(
            entries.map((entry) => [
              entry.key,
              "chiefOfStaffScope" in entry ? entry.chiefOfStaffScope : "absent",
            ]),
          );
        });

        const role = "thread.chief-of-staff-updated";
        assert.deepEqual(yield* pushedRoles(role, thread(first, "project")), {
          [first]: "project",
        });
        assert.deepEqual(yield* pushedRoles(role, thread(first, "global")), { [first]: "global" });
        assert.deepEqual(yield* pushedRoles(role, thread(first), thread(second, "global")), {
          [first]: "absent",
          [second]: "global",
        });
        assert.deepEqual(yield* pushedRoles(role, thread(second)), { [second]: "absent" });
        // A repeated event changes nothing, so it pushes nothing.
        assert.deepEqual(yield* pushedRoles(role, thread(second)), {});

        // Moving a project's Chief of Staff to another project drops the role in a metadata event.
        yield* pushedRoles(role, thread(first, "project"));
        assert.deepEqual(yield* pushedRoles("thread.metadata-updated", thread(first)), {
          [first]: "absent",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("keeps the role of an idle untracked thread for its next activity", () =>
    Effect.gen(function* () {
      const hub = yield* SubagentActivityHub.make();
      const uncached = ThreadId.make("thread-chief-uncached");
      const promoted = ThreadId.make("thread-chief-promoted");
      const demoted = ThreadId.make("thread-chief-demoted");
      yield* hub.ingestDomainEvent(threadEvent("thread.created", thread(promoted)));
      yield* hub.ingestDomainEvent(threadEvent("thread.created", thread(demoted, "global")));
      for (const payload of [
        thread(uncached, "project"),
        thread(demoted),
        thread(promoted, "global"),
      ]) {
        yield* hub.ingestDomainEvent(threadEvent("thread.chief-of-staff-updated", payload));
      }
      assert.deepEqual(yield* hub.getSnapshot(), []);

      for (const id of [uncached, promoted, demoted]) {
        yield* hub.ingestDomainEvent(runEvent(id));
      }
      const entries = new Map((yield* hub.getSnapshot()).map((entry) => [entry.key, entry]));
      assert.equal(entries.size, 3);
      assert.equal(entries.get(uncached)?.chiefOfStaffScope, "project");
      assert.equal(entries.get(uncached)?.title, `Title of ${uncached}`);
      assert.equal(entries.get(promoted)?.chiefOfStaffScope, "global");
      assert.notProperty(entries.get(demoted), "chiefOfStaffScope");
    }).pipe(Effect.scoped),
  );

  const providerThreadEvent = (threadId: ThreadId) => ({
    providerSessionId: SESSION_1,
    providerInstanceId: CODEX_INSTANCE,
    threadId,
    event: {
      type: "provider_thread.updated" as const,
      driver: CODEX_DRIVER,
      providerThread: providerThreadFixture({
        id: ProviderThreadId.make(`pt-${threadId}`),
        driver: CODEX_DRIVER,
        providerInstanceId: CODEX_INSTANCE,
        providerSessionId: SESSION_1,
        appThreadId: threadId,
        nativeThreadRef: { driver: CODEX_DRIVER, nativeId: "native-chief", strength: "strong" },
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        contextUsage: null,
        createdAt: now,
      }),
    },
  });
  const project = {
    id: projectId,
    title: "Chief Project",
    workspaceRoot: "/workspace/chief",
    defaultModelSelection: null,
    scripts: [],
    createdAt: DateTime.formatIso(now),
    updatedAt: DateTime.formatIso(now),
  };

  it.effect("hydrates a thread created before the hub started from the projection", () => {
    const chief = ThreadId.make("thread-chief-stored");
    const unknown = ThreadId.make("thread-chief-unknown");
    const reads: Array<ThreadId> = [];
    return Effect.gen(function* () {
      const hub = yield* SubagentActivityHub.make();
      yield* hub.ingestProviderEvent(providerThreadEvent(chief));
      yield* hub.ingestDomainEvent(runEvent(chief));
      yield* hub.ingestProviderEvent(providerThreadEvent(unknown));

      const entries = new Map((yield* hub.getSnapshot()).map((entry) => [entry.key, entry]));
      assert.deepInclude(entries.get(chief), {
        origin: "root",
        chiefOfStaffScope: "global",
        title: `Title of ${chief}`,
        projectName: "Chief Project",
        cwd: "/workspace/chief-worktree",
        model: "gpt-5.4",
        effort: "high",
        nativeSessionId: "native-chief",
      });
      assert.isNull(entries.get(unknown)?.title);
      assert.notProperty(entries.get(unknown), "chiefOfStaffScope");
      assert.deepEqual(reads, [chief, unknown]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            findThread: (id) =>
              Effect.sync(() => {
                reads.push(id);
                return id === chief
                  ? thread(chief, "global", {
                      worktreePath: "/workspace/chief-worktree",
                      modelSelection: {
                        instanceId: CODEX_INSTANCE,
                        model: "gpt-5.4",
                        options: [{ id: "reasoningEffort", value: "high" }],
                      },
                    })
                  : null;
              }),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([]),
            getShell: () => Effect.succeedSome(project),
          }),
        ),
      ),
    );
  });

  it.effect.each([
    { heldLookup: "thread", tracked: false },
    { heldLookup: "thread", tracked: true },
    { heldLookup: "project", tracked: false },
    { heldLookup: "project", tracked: true },
  ] as const)(
    "keeps a role change that lands during the $heldLookup lookup (tracked meanwhile: $tracked)",
    ({ heldLookup, tracked }) =>
      Effect.gen(function* () {
        const chief = ThreadId.make(`thread-chief-race-${heldLookup}`);
        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let holds = 0;
        const hold = (lookup: typeof heldLookup) =>
          Effect.suspend(() =>
            lookup === heldLookup && ++holds === 1
              ? Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
          );
        const hub = yield* SubagentActivityHub.make().pipe(
          Effect.provide(
            Layer.merge(
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                findThread: (id) => hold("thread").pipe(Effect.as(thread(id, "project"))),
              }),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                listShells: () => Effect.succeed([]),
                getShell: () => hold("project").pipe(Effect.as(Option.some(project))),
              }),
            ),
          ),
        );

        const slow = yield* hub
          .ingestProviderEvent(providerThreadEvent(chief))
          .pipe(Effect.forkChild);
        yield* Deferred.await(held);
        yield* hub.ingestDomainEvent(threadEvent("thread.chief-of-staff-updated", thread(chief)));
        if (tracked) yield* hub.ingestDomainEvent(runEvent(chief));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(slow);

        const [entry, ...rest] = yield* hub.getSnapshot();
        assert.deepEqual(rest, []);
        assert.notProperty(entry, "chiefOfStaffScope");
        assert.deepInclude(entry, {
          phase: tracked ? "thinking" : "starting",
          nativeSessionId: "native-chief",
          projectName: "Chief Project",
        });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "populates cwd from ProjectStore.workspaceRoot for non-worktree threads, refreshes on adopt-folder and TTL expiry, and backfills from provider-session domain events",
    () => {
      const hqProjectId = ProjectId.make("project-hq");
      const cvProjectId = ProjectId.make("project-claudeville");
      const rogerId = ThreadId.make("thread-roger");
      const worktreeId = ThreadId.make("thread-wt");
      const sessionFallbackId = ThreadId.make("thread-session-fallback");
      const hqShell = {
        id: hqProjectId,
        title: "hq",
        workspaceRoot: "/home/user/git/hq",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      };
      let currentHqRoot = hqShell.workspaceRoot;
      let currentHqTitle = hqShell.title;
      const cvShell = {
        id: cvProjectId,
        title: "claude-ville",
        workspaceRoot: "/home/user/git/claude-ville",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      };

      return Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const bridgeQueue = yield* Queue.unbounded<OrchestrationV2SubagentTelemetryFrame>();
        yield* hub.subscribeBridge().pipe(
          Stream.runForEach((frame) => Queue.offer(bridgeQueue, frame)),
          Effect.forkScoped,
        );
        yield* TestClock.adjust(1);
        const initialSnapshot = yield* Queue.take(bridgeQueue);
        assert.equal(initialSnapshot.type, "snapshot");

        // 1. Cold-start hydration of an idle non-worktree Global CoS (ROGER in hq) inherits workspaceRoot.
        yield* hub.ingestProviderEvent(providerThreadEvent(rogerId));
        yield* hub.ingestDomainEvent(runEvent(rogerId));

        const afterStart = new Map((yield* hub.getSnapshot()).map((entry) => [entry.key, entry]));
        assert.deepInclude(afterStart.get(rogerId), {
          origin: "root",
          chiefOfStaffScope: "global",
          projectName: "hq",
          cwd: "/home/user/git/hq",
          nativeSessionId: "native-chief",
        });

        // 2. Worktree thread still prefers thread.worktreePath over project.workspaceRoot.
        yield* hub.ingestDomainEvent(
          threadEvent(
            "thread.created",
            thread(worktreeId, "project", {
              projectId: hqProjectId,
              worktreePath: "/home/user/.local/share/hobotnica/worktrees/hq/feat-1",
            }),
          ),
        );
        yield* hub.ingestDomainEvent(runEvent(worktreeId));
        const afterWorktree = new Map(
          (yield* hub.getSnapshot()).map((entry) => [entry.key, entry]),
        );
        assert.equal(
          afterWorktree.get(worktreeId)?.cwd,
          "/home/user/.local/share/hobotnica/worktrees/hq/feat-1",
        );

        // 3. adopt-folder moves the thread to claude-ville with worktreePath: null -> immediately replaces cwd & projectName.
        yield* hub.ingestDomainEvent(
          threadEvent(
            "thread.metadata-updated",
            thread(worktreeId, undefined, {
              projectId: cvProjectId,
              worktreePath: null,
            }),
          ),
        );
        const afterAdopt = new Map((yield* hub.getSnapshot()).map((entry) => [entry.key, entry]));
        assert.deepInclude(afterAdopt.get(worktreeId), {
          projectName: "claude-ville",
          cwd: "/home/user/git/claude-ville",
        });

        // 4. Project workspaceRoot/title rename refreshes after PROJECT_NAME_CACHE_TTL_MS on next run.
        currentHqRoot = "/home/user/git/hq-renamed";
        currentHqTitle = "hq-renamed";
        yield* TestClock.adjust("65 seconds");
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-run-roger-refresh"),
          type: "run.updated",
          threadId: rogerId,
          runId: RunId.make("run-roger-refresh"),
          occurredAt: DateTime.makeUnsafe("2026-12-30T00:02:00.000Z"),
          payload: runFixture({
            id: RunId.make("run-roger-refresh"),
            threadId: rogerId,
            ordinal: 2,
            userMessageId: MessageId.make("msg-roger-refresh"),
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            status: "running",
            requestedAt: DateTime.makeUnsafe("2026-12-30T00:02:00.000Z"),
            startedAt: DateTime.makeUnsafe("2026-12-30T00:02:00.000Z"),
          }),
        });
        const afterRefresh = new Map((yield* hub.getSnapshot()).map((entry) => [entry.key, entry]));
        assert.deepInclude(afterRefresh.get(rogerId), {
          projectName: "hq-renamed",
          cwd: "/home/user/git/hq-renamed",
        });

        // 5. provider-session.attached / provider-session.updated domain events populate sessionMeta
        // and backfill cwd when no project workspaceRoot exists, without overwriting existing cwd.
        const attachedSession = {
          id: ProviderSessionId.make("ps-domain-attached"),
          driver: CODEX_DRIVER,
          providerInstanceId: CODEX_INSTANCE,
          status: "ready" as const,
          cwd: "/workspace/from-provider-session",
          model: "gpt-5.4",
          capabilities: CodexProviderCapabilitiesV2,
          extensionStatuses: [],
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        yield* hub.ingestDomainEvent(runEvent(sessionFallbackId));
        assert.isNull(
          (yield* hub.getSnapshot()).find((entry) => entry.key === sessionFallbackId)?.cwd,
        );
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-ps-attached-fallback"),
          type: "provider-session.attached",
          threadId: sessionFallbackId,
          providerInstanceId: CODEX_INSTANCE,
          occurredAt: now,
          payload: attachedSession,
        });
        assert.equal(
          (yield* hub.getSnapshot()).find((entry) => entry.key === sessionFallbackId)?.cwd,
          "/workspace/from-provider-session",
        );
        // Must NOT overwrite ROGER's authoritative workspaceRoot with a pooled/neutral session cwd.
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-ps-updated-roger"),
          type: "provider-session.updated",
          threadId: rogerId,
          providerInstanceId: CODEX_INSTANCE,
          occurredAt: now,
          payload: { ...attachedSession, cwd: "/tmp/neutral-pool-dir" },
        });
        assert.equal(
          (yield* hub.getSnapshot()).find((entry) => entry.key === rogerId)?.cwd,
          "/home/user/git/hq-renamed",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              findThread: (id) =>
                Effect.succeed(
                  id === rogerId
                    ? thread(rogerId, "global", { projectId: hqProjectId, worktreePath: null })
                    : null,
                ),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listShells: () => Effect.succeed([hqShell, cvShell]),
              getShell: (id) =>
                Effect.sync(() =>
                  id === hqProjectId
                    ? Option.some({
                        ...hqShell,
                        title: currentHqTitle,
                        workspaceRoot: currentHqRoot,
                      })
                    : id === cvProjectId
                      ? Option.some(cvShell)
                      : Option.none(),
                ),
            }),
          ),
        ),
      );
    },
  );

  it.effect(
    "prevents lost updates during async project refresh, reconciles multiple threads and native subagents after a single TTL expiry, and overwrites provisional session cwd once project lookup recovers",
    () => {
      const sharedProjectId = ProjectId.make("project-shared");
      const flakyProjectId = ProjectId.make("project-flaky");
      const threadAId = ThreadId.make("thread-shared-a");
      const threadBId = ThreadId.make("thread-shared-b");
      const threadWtId = ThreadId.make("thread-shared-wt");
      const flakyThreadId = ThreadId.make("thread-flaky");
      const nativeSubId = NodeId.make("sub-native-under-a");

      let sharedTitle = "alpha";
      let sharedRoot = "/home/user/git/alpha";
      let flakyAvailable = false;
      let gateShellLookup: Deferred.Deferred<void> | null = null;
      let lookupStarted: Deferred.Deferred<void> | null = null;

      const makeShell = (id: ProjectId, title: string, workspaceRoot: string) => ({
        id,
        title,
        workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      });

      const makeRun = (id: ThreadId, ordinal: number, atIso: string) => ({
        id: EventId.make(`evt-run-${id}-${ordinal}`),
        type: "run.updated" as const,
        threadId: id,
        runId: RunId.make(`run-${id}-${ordinal}`),
        occurredAt: DateTime.makeUnsafe(atIso),
        payload: runFixture({
          id: RunId.make(`run-${id}-${ordinal}`),
          threadId: id,
          ordinal,
          userMessageId: MessageId.make(`msg-${id}-${ordinal}`),
          modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
          status: "running",
          requestedAt: DateTime.makeUnsafe(atIso),
          startedAt: DateTime.makeUnsafe(atIso),
        }),
      });

      return Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();

        // Seed two non-worktree threads + one worktree thread in sharedProject, plus a native subagent under threadA.
        yield* hub.ingestDomainEvent(
          threadEvent(
            "thread.created",
            thread(threadAId, undefined, { projectId: sharedProjectId }),
          ),
        );
        yield* hub.ingestDomainEvent(
          threadEvent(
            "thread.created",
            thread(threadBId, undefined, { projectId: sharedProjectId }),
          ),
        );
        yield* hub.ingestDomainEvent(
          threadEvent(
            "thread.created",
            thread(threadWtId, undefined, {
              projectId: sharedProjectId,
              worktreePath: "/home/user/worktrees/alpha-wt",
            }),
          ),
        );
        yield* hub.ingestDomainEvent(makeRun(threadAId, 1, "2026-12-30T00:00:01.000Z"));
        yield* hub.ingestDomainEvent(makeRun(threadBId, 1, "2026-12-30T00:00:02.000Z"));
        yield* hub.ingestDomainEvent(makeRun(threadWtId, 1, "2026-12-30T00:00:03.000Z"));
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-native-sub-a"),
          type: "subagent.updated",
          threadId: threadAId,
          runId: RunId.make(`run-${threadAId}-1`),
          occurredAt: now,
          payload: {
            id: nativeSubId,
            threadId: threadAId,
            runId: RunId.make(`run-${threadAId}-1`),
            parentNodeId: NodeId.make("node-parent-a"),
            origin: "provider_native",
            createdBy: "agent",
            driver: CODEX_DRIVER,
            providerInstanceId: CODEX_INSTANCE,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Investigate",
            title: "Native Worker",
            model: "gpt-5.4",
            status: "running",
            result: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        });

        const beforeRename = new Map((yield* hub.getSnapshot()).map((e) => [e.key, e]));
        assert.equal(beforeRename.get(threadAId)?.cwd, "/home/user/git/alpha");
        assert.equal(beforeRename.get(threadBId)?.cwd, "/home/user/git/alpha");
        assert.equal(beforeRename.get(threadWtId)?.cwd, "/home/user/worktrees/alpha-wt");
        const nativeEntryBefore = [...beforeRename.values()].find(
          (e) => e.subagentId === nativeSubId,
        );
        assert.equal(nativeEntryBefore?.cwd, "/home/user/git/alpha");
        assert.equal(nativeEntryBefore?.projectName, "alpha");

        // 1. Rename/move sharedProject and expire the 60s TTL, suspending getShell on a Deferred.
        // While threadA's run.updated awaits getShell, a concurrent provider-thread.updated attaches
        // nativeSessionId="native-concurrent-1" -> must NOT be overwritten when run.updated commits!
        sharedTitle = "alpha-v2";
        sharedRoot = "/home/user/git/alpha-v2";
        yield* TestClock.adjust("65 seconds");
        gateShellLookup = yield* Deferred.make<void>();
        lookupStarted = yield* Deferred.make<void>();

        const runAFiber = yield* hub
          .ingestDomainEvent(makeRun(threadAId, 2, "2026-12-30T00:02:00.000Z"))
          .pipe(Effect.forkScoped);
        yield* Deferred.await(lookupStarted);

        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-pt-concurrent"),
          type: "provider-thread.updated",
          threadId: threadAId,
          providerInstanceId: CODEX_INSTANCE,
          occurredAt: DateTime.makeUnsafe("2026-12-30T00:02:00.500Z"),
          payload: providerThreadFixture({
            id: ProviderThreadId.make("pt-concurrent-a"),
            driver: CODEX_DRIVER,
            providerInstanceId: CODEX_INSTANCE,
            appThreadId: threadAId,
            nativeThreadRef: {
              driver: CODEX_DRIVER,
              nativeId: "native-concurrent-1",
              strength: "strong",
            },
            status: "active",
            createdAt: now,
            updatedAt: DateTime.makeUnsafe("2026-12-30T00:02:00.500Z"),
          }),
        });

        yield* Deferred.succeed(gateShellLookup, undefined);
        gateShellLookup = null;
        lookupStarted = null;
        yield* Fiber.join(runAFiber);

        // 2. threadB and threadWt run consecutively while the project cache is now FRESH.
        // threadB must still reconcile to alpha-v2; threadWt must keep its explicit worktreePath!
        yield* hub.ingestDomainEvent(makeRun(threadBId, 2, "2026-12-30T00:02:01.000Z"));
        yield* hub.ingestDomainEvent(makeRun(threadWtId, 2, "2026-12-30T00:02:02.000Z"));

        const afterRename = new Map((yield* hub.getSnapshot()).map((e) => [e.key, e]));
        assert.deepInclude(afterRename.get(threadAId), {
          nativeSessionId: "native-concurrent-1",
          projectName: "alpha-v2",
          cwd: "/home/user/git/alpha-v2",
        });
        assert.deepInclude(afterRename.get(threadBId), {
          projectName: "alpha-v2",
          cwd: "/home/user/git/alpha-v2",
        });
        assert.deepInclude(afterRename.get(threadWtId), {
          projectName: "alpha-v2",
          cwd: "/home/user/worktrees/alpha-wt",
        });
        // Native subagent owned by threadA also reconciled immediately.
        const nativeEntryAfter = [...afterRename.values()].find(
          (e) => e.subagentId === nativeSubId,
        );
        assert.deepInclude(nativeEntryAfter, {
          projectName: "alpha-v2",
          cwd: "/home/user/git/alpha-v2",
        });

        // 3. Initial getShell failure -> provider-session.attached fills provisional shared-session cwd
        // -> getShell recovers -> next run immediately overwrites provisional cwd with authoritative workspaceRoot!
        yield* hub.ingestDomainEvent(
          threadEvent(
            "thread.created",
            thread(flakyThreadId, undefined, { projectId: flakyProjectId, worktreePath: null }),
          ),
        );
        yield* hub.ingestDomainEvent(makeRun(flakyThreadId, 1, "2026-12-30T00:02:05.000Z"));
        yield* hub.ingestDomainEvent({
          id: EventId.make("evt-ps-flaky"),
          type: "provider-session.attached",
          threadId: flakyThreadId,
          providerInstanceId: CODEX_INSTANCE,
          occurredAt: DateTime.makeUnsafe("2026-12-30T00:02:05.500Z"),
          payload: {
            id: ProviderSessionId.make("ps-shared-opener"),
            driver: CODEX_DRIVER,
            providerInstanceId: CODEX_INSTANCE,
            status: "ready",
            cwd: "/home/user/git/wrong-opener-workspace",
            model: "gpt-5.4",
            capabilities: CodexProviderCapabilitiesV2,
            extensionStatuses: [],
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        });
        assert.equal(
          (yield* hub.getSnapshot()).find((e) => e.key === flakyThreadId)?.cwd,
          "/home/user/git/wrong-opener-workspace",
        );

        // ProjectStore recovers; even without waiting 60s, missing cache triggers retry and overwrites provisional cwd.
        flakyAvailable = true;
        yield* hub.ingestDomainEvent(makeRun(flakyThreadId, 2, "2026-12-30T00:02:06.000Z"));
        const afterRecovery = (yield* hub.getSnapshot()).find((e) => e.key === flakyThreadId);
        assert.deepInclude(afterRecovery, {
          projectName: "flaky-recovered",
          cwd: "/home/user/git/flaky-recovered",
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              findThread: () => Effect.succeed(null),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listShells: () =>
                Effect.succeed([makeShell(sharedProjectId, sharedTitle, sharedRoot)]),
              getShell: (id) =>
                Effect.gen(function* () {
                  if (id === sharedProjectId) {
                    if (lookupStarted !== null) {
                      yield* Deferred.succeed(lookupStarted, undefined);
                    }
                    if (gateShellLookup !== null) {
                      yield* Deferred.await(gateShellLookup);
                    }
                    return Option.some(makeShell(sharedProjectId, sharedTitle, sharedRoot));
                  }
                  if (id === flakyProjectId) {
                    return flakyAvailable
                      ? Option.some(
                          makeShell(
                            flakyProjectId,
                            "flaky-recovered",
                            "/home/user/git/flaky-recovered",
                          ),
                        )
                      : Option.none();
                  }
                  return Option.none();
                }),
            }),
          ),
        ),
      );
    },
  );
});
