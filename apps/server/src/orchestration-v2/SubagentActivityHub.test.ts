import { assert, describe, it } from "@effect/vitest";
import {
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
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentTelemetryFrame,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as SubagentActivityHub from "./SubagentActivityHub.ts";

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
    ...(overrides.progress === undefined ? {} : { progress: overrides.progress }),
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
            providerThread: {
              id: ProviderThreadId.make("pt-parent"),
              driver: CODEX_DRIVER,
              providerInstanceId: CODEX_INSTANCE,
              providerSessionId: SESSION_1,
              appThreadId: parentId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: CODEX_DRIVER,
                nativeId: "native-parent-session",
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              contextUsage: null,
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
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
            turnItem: {
              id: TurnItemId.make("item-native-edit"),
              threadId: parentId,
              runId: RunId.make("run-1"),
              nodeId: nativeSubId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: "Edit hub",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "file_change",
              fileName: "/workspace/src/app.ts",
            },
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
            message: {
              id: MessageId.make("msg-native-child"),
              threadId: parentId,
              runId,
              nodeId: NodeId.make("sub-w1-a"),
              role: "assistant",
              text: "Child intermediate note",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: now,
              updatedAt: now,
            },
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
            message: {
              id: MessageId.make("msg-parent-between-waves"),
              threadId: parentId,
              runId,
              nodeId: NodeId.make("node-root"),
              role: "assistant",
              text: "Synthesizing wave 1 findings, launching verification wave.",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: now,
              updatedAt: now,
            },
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
            turnItem: {
              id: TurnItemId.make("item-secret-1"),
              threadId: parentId,
              runId: RunId.make("run-1"),
              nodeId: subId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "waiting",
              title: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "secret_request",
              label: "API Key",
              reason: "Needed for integration call",
              placeholder: "sk-live-secret-placeholder",
              secretStatus: "pending",
            },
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
      const layerDb = SqlitePersistence.layerMemory;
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
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: "Parent thread",
            providerInstanceId: CODEX_INSTANCE,
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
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
        });

        yield* store.apply({
          id: EventId.make("evt-r1"),
          type: "run.created",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: CODEX_INSTANCE,
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            providerThreadId: null,
            userMessageId: MessageId.make("msg-1"),
            rootNodeId: NodeId.make("node-root"),
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            contextHandoffId: null,
          },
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
          payload: {
            id: TurnItemId.make("item-secret-op-1"),
            threadId,
            runId,
            nodeId: NodeId.make("node-root"),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "secret_request",
            label: "Deploy token",
            reason: "Push image",
            secretStatus: "pending",
          },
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
            turnItem: {
              id: TurnItemId.make("item-parent-a-tool"),
              threadId: parentA,
              runId: runA,
              nodeId: sharedSubId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: "Run tests",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "command_execution",
              input: "vp test run",
            },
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
      const layerDb = SqlitePersistence.layerMemory;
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
          const baseThread = {
            createdBy: "user" as const,
            creationSource: "web" as const,
            id: threadId,
            projectId: lateProjectId,
            title: `Idle Thread ${i}`,
            providerInstanceId: CODEX_INSTANCE,
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            branch: null,
            worktreePath: `/workspace/dynamic/wt-${i}`,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          };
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
          payload: {
            id: RunId.make("run-299"),
            threadId: activeThreadId,
            ordinal: 1,
            providerInstanceId: CODEX_INSTANCE,
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            providerThreadId: null,
            userMessageId: MessageId.make("msg-299"),
            rootNodeId: NodeId.make("node-root-299"),
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            contextHandoffId: null,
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
            turnItem: {
              id: TurnItemId.make("item-nonfatal-error"),
              threadId: childId,
              runId: RunId.make("run-1"),
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: null,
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
            },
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
      const layerDb = SqlitePersistence.layerMemory;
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
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: "Wave parity thread",
            providerInstanceId: CODEX_INSTANCE,
            modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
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
            payload: {
              id: runId,
              threadId,
              ordinal,
              providerInstanceId: CODEX_INSTANCE,
              modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
              providerThreadId: null,
              userMessageId: MessageId.make(`msg-wp-${ordinal}`),
              rootNodeId: NodeId.make(`node-wp-root-${ordinal}`),
              activeAttemptId: null,
              status,
              requestedAt: now,
              startedAt: now,
              completedAt: status === "rolled_back" ? now : null,
              contextHandoffId: null,
            },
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
            payload: {
              id: TurnItemId.make(`item-wp-${spec.id}`),
              threadId,
              runId: spec.runId,
              nodeId: NodeId.make(spec.id),
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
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
            },
          });
        }

        // Child assistant_message at ordinal 3 (nodeId = sub-wp-1) must NOT split wave 1
        yield* store.apply({
          id: EventId.make("evt-wp-child-msg"),
          type: "turn-item.updated",
          threadId,
          runId: runLive,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item-wp-child-msg"),
            threadId,
            runId: runLive,
            nodeId: NodeId.make("sub-wp-1"),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 3,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make("msg-wp-child"),
            text: "Child intermediate note",
            streaming: false,
          },
        });

        // Parent assistant_message at ordinal 4 (nodeId = node-wp-root-1) DOES split wave 1 -> wave 2
        yield* store.apply({
          id: EventId.make("evt-wp-parent-msg"),
          type: "turn-item.updated",
          threadId,
          runId: runLive,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item-wp-parent-msg"),
            threadId,
            runId: runLive,
            nodeId: NodeId.make("node-wp-root-1"),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 4,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make("msg-wp-parent"),
            text: "Synthesizing wave 1 and starting wave 2.",
            streaming: false,
          },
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
        const inMemoryShell = ProjectionStore.threadShellFromProjection(projection);
        assert.equal(batchShell?.activeSubagentCount, 1);
        assert.equal(singleShell?.activeSubagentCount, 1);
        assert.equal(inMemoryShell.activeSubagentCount, 1);
      }).pipe(Effect.provide(Layer.mergeAll(layerDb, layerStore)));
    },
  );
});
