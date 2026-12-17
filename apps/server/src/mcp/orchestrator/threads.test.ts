import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { turnItemFixture } from "../../orchestration-v2/testkit/OrchestrationBuilders.ts";
import { OrchestratorMcpService } from "../OrchestratorMcpService.ts";
import {
  layerOrchestratorWithDefaultMocks,
  makeContextTransfer,
  makeScope,
  makeThreadProjection,
  makeThreadShell,
} from "../OrchestratorMcpService.testkit.ts";

const parentId = ThreadId.make("parent");
const scope = makeScope({
  environmentId: EnvironmentId.make("env"),
  requestNamespace: "provider-session:test",
  thread: {
    threadId: parentId,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
});

it.effect("rejects self-waits unless waiting for delegated work to settle", () =>
  Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    const refused = yield* service.waitForThread(scope, { threadId: parentId }).pipe(Effect.flip);
    assert.equal(refused.code, "invalid_request");
    assert.include(refused.message, "untilDelegatedWorkSettled: true");
    const allowed = yield* service.waitForThread(scope, {
      threadId: parentId,
      untilDelegatedWorkSettled: true,
    });
    assert.isFalse(allowed.timedOut);
  }).pipe(
    Effect.provide(
      layerOrchestratorWithDefaultMocks({
        getThreadRecords: () => Effect.succeed(makeThreadProjection({ thread: { id: parentId } })),
        waitForThread: (input) => {
          assert.isTrue(input.untilDelegatedWorkSettled);
          return Effect.succeed({ threadId: parentId, run: null, timedOut: false });
        },
      }),
    ),
  ),
);

it.effect("hydrates only the selected historical matches", () => {
  const rows = Array.from({ length: 50 }, (_, i) =>
    makeThreadShell({
      id: ThreadId.make(`thread:${i}`),
      status: i % 2 ? "completed" : "failed",
    }),
  );
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    const page = yield* service.listThreads(scope, {
      allProjects: true,
      statuses: ["completed"],
      limit: 1,
      cursor: 2,
    });
    assert.equal(page.total, 25);
    assert.equal(page.nextCursor, 3);
    assert.equal(page.threads[0]?.threadId, rows[5]?.id);
  }).pipe(
    Effect.provide(
      layerOrchestratorWithDefaultMocks({
        getThreadRecords: () => Effect.succeed(makeThreadProjection({ thread: { id: parentId } })),
        listProjectThreads: () => Effect.succeed(rows),
        listActiveShellIndex: () =>
          Effect.succeed(rows.map((row) => ({ ...row, mayBeLive: false, hasRemoteTasks: false }))),
        getInactiveThreadStatuses: () =>
          Effect.succeed(new Map(rows.map((row) => [row.id, row.status]))),
        getShellSnapshot: (input) => {
          assert.deepEqual(input?.threadIds, [rows[5]!.id]);
          return Effect.succeed({ threads: [rows[5]!] } as never);
        },
      }),
    ),
  );
});

it.effect("acknowledges the returned report when a later queued turn finished silently", () => {
  const id = ThreadId.make("child");
  const taskId = NodeId.make("task");
  const report = RunId.make("run:report");
  const silent = RunId.make("run:silent");
  const at = DateTime.makeUnsafe(0);
  const item = turnItemFixture({
    type: "assistant_message",
    id: TurnItemId.make("item"),
    threadId: id,
    runId: report,
    messageId: MessageId.make("message"),
    nodeId: null,
    ordinal: 1,
    status: "completed",
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    text: "Report",
    streaming: false,
  });
  const parent = makeThreadProjection({
    thread: { id: parentId },
    subagents: [
      {
        id: taskId,
        status: "completed",
        result: item.text,
        childThreadId: id,
        completionDelivery: { state: "pending" },
      },
    ],
  });
  const shell = makeThreadShell({
    id,
    lineage: { rootThreadId: parentId, parentThreadId: parentId, relationshipToParent: "subagent" },
  });
  const child = makeThreadProjection({
    thread: { id, lineage: shell.lineage, forkedFrom: { type: "node", nodeId: taskId } },
    runs: [report, silent].map((id, i) => ({
      id,
      ordinal: i + 1,
      status: "completed" as const,
      startedAt: at,
      completedAt: at,
    })),
    turnItems: [item],
    contextTransfers: [
      makeContextTransfer({
        type: "subagent_result",
        sourceThreadId: id,
        targetThreadId: parentId,
        sourcePoint: { runId: silent },
      }),
    ],
  });
  const acknowledged: Array<NodeId> = [];
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService;
    const page = yield* service.readThread(scope, { threadId: id, omitHeader: true });
    assert.equal(page.items[0]?.text, item.text);
    assert.deepEqual(acknowledged, [taskId]);
  }).pipe(
    Effect.provide(
      layerOrchestratorWithDefaultMocks({
        getThreadShell: () => Effect.succeed(shell),
        getProjectThreadRecords: () => Effect.succeed(child),
        getThreadRecords: (threadId, _fields, filter) =>
          Effect.succeed(
            threadId === parentId
              ? parent
              : {
                  ...child,
                  turnItems: filter?.turnItemRunIds?.includes(report) ? [item] : [],
                },
          ),
        getTimelinePage: () =>
          Effect.succeed({
            items: [
              { item, position: 0, visibility: "local", sourceThreadId: id, sourceItemId: item.id },
            ],
            totalItems: 1,
            hasMore: false,
            hasEarlier: false,
          }),
        dispatch: (command) => {
          if (command.type === "delegated_task.completion-delivery.acknowledge")
            acknowledged.push(command.taskId);
          return Effect.succeed({ sequence: 1, storedEvents: [] });
        },
      }),
    ),
  );
});
