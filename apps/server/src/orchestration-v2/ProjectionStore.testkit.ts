import { assert } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  isLiveSubagentShell,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { runFixture, threadFixture, turnItemFixture } from "./testkit/OrchestrationBuilders.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 has this; @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

export const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory)),
  SqliteTestkit.layerMemory,
);
export const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
export const driver = ProviderDriverKind.make("codex");
export const providerInstanceId = modelSelection.instanceId;
export const encodeUnknownJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const traceSqlStatements = () => {
  const statements: Array<string> = [];
  const queryTransactions: Array<string | null> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") {
          statements.push(query);
          let parent = Option.getOrUndefined(span.parent);
          while (parent?._tag === "Span" && parent.name !== "sql.transaction") {
            parent = Option.getOrUndefined(parent.parent);
          }
          queryTransactions.push(parent?._tag === "Span" ? parent.spanId : null);
        }
      };
      return span;
    },
  });
  return { statements, tracer, queryTransactions };
};

/** The shell index flags every live shell and matches its shells on the fields subscriber trims read. */
export const assertShellIndexCoversShells = Effect.fnUntraced(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const snapshot = yield* store.getShellSnapshot();
  const shells = snapshot.threads;
  const index = yield* store.listActiveShellIndex();
  const iso = (value: DateTime.Utc | null | undefined) =>
    value == null ? null : DateTime.formatIso(value);
  const trimmed = (
    row: Pick<
      ProjectionStore.ActiveShellIndexEntry,
      "id" | "projectId" | "lineage" | "chiefOfStaffScope" | "settledOverride" | "settledAt"
    > & {
      readonly hasDelegatedFrom?: boolean | undefined;
      readonly delegatedFrom?: unknown;
    },
  ) => ({
    id: row.id,
    projectId: row.projectId,
    lineage: row.lineage,
    hasDelegatedFrom:
      row.hasDelegatedFrom !== undefined ? row.hasDelegatedFrom : row.delegatedFrom != null,
    chiefOfStaffScope: row.chiefOfStaffScope,
    settledOverride: row.settledOverride,
    settledAt: iso(row.settledAt),
  });
  assert.deepEqual(index.map(trimmed), shells.map(trimmed));
  shells.forEach((shell, position) => {
    if (isLiveSubagentShell(shell)) assert.isTrue(index[position]?.mayBeLive, shell.id);
  });
});

export const addRolledBackRecoveryCandidate = Effect.fn("addRolledBackRecoveryCandidate")(
  function* (suffix: string) {
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:${suffix}:rolled-back`);
    const runId = RunId.make(`run:${suffix}:rolled-back`);
    const rootNodeId = NodeId.make(`node:${suffix}:rolled-back`);
    const run = runFixture({
      id: runId,
      threadId,
      providerInstanceId,
      modelSelection,
      userMessageId: MessageId.make(`message:${suffix}:rolled-back`),
      rootNodeId,
      status: "running" as const,
      requestedAt: now,
      startedAt: now,
    });

    yield* projectionStore.apply({
      id: EventId.make(`event:${suffix}:thread-created`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: threadFixture({
        id: threadId,
        projectId: ProjectId.make(`project:${suffix}`),
        title: "Rolled-back recovery candidate",
        providerInstanceId,
        modelSelection,
        createdAt: now,
      }),
    });
    yield* projectionStore.apply({
      id: EventId.make(`event:${suffix}:run-created`),
      type: "run.created",
      threadId,
      runId,
      nodeId: rootNodeId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: run,
    });
    yield* projectionStore.apply({
      id: EventId.make(`event:${suffix}:item-running`),
      type: "turn-item.updated",
      threadId,
      runId,
      nodeId: rootNodeId,
      driver,
      occurredAt: now,
      payload: turnItemFixture({
        id: TurnItemId.make(`item:${suffix}:rolled-back`),
        threadId,
        runId,
        nodeId: rootNodeId,
        ordinal: 1,
        status: "running",
        title: "abandoned command",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "command_execution",
        input: "sleep 60",
      }),
    });
    yield* projectionStore.apply({
      id: EventId.make(`event:${suffix}:run-rolled-back`),
      type: "run.updated",
      threadId,
      runId,
      nodeId: rootNodeId,
      driver,
      occurredAt: now,
      payload: { ...run, status: "rolled_back", completedAt: now },
    });

    return threadId;
  },
);

export const addOrphanedRecoveryCandidate = Effect.fn("addOrphanedRecoveryCandidate")(function* (
  suffix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${suffix}:orphaned`);
  const runId = RunId.make(`run:${suffix}:missing`);
  const rootNodeId = NodeId.make(`node:${suffix}:orphaned`);

  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:thread-created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: threadFixture({
      id: threadId,
      projectId: ProjectId.make(`project:${suffix}`),
      title: "Orphaned recovery candidate",
      providerInstanceId,
      modelSelection,
      createdAt: now,
    }),
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:item-running`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: turnItemFixture({
      id: TurnItemId.make(`item:${suffix}:orphaned`),
      threadId,
      runId,
      nodeId: rootNodeId,
      ordinal: 1,
      status: "running",
      title: "orphaned command",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "sleep 60",
    }),
  });

  return threadId;
});

export const recordsAt = (second: number) =>
  DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, second));
export const recordsThreadCreated = (threadId: ThreadId) =>
  ({
    id: EventId.make(`event:${threadId}:created`),
    type: "thread.created",
    threadId,
    providerInstanceId,
    occurredAt: recordsAt(0),
    payload: threadFixture({
      id: threadId,
      projectId: ProjectId.make("project:records"),
      title: threadId,
      providerInstanceId,
      modelSelection,
      createdAt: recordsAt(0),
    }),
  }) as never;

export const queryPlan = Effect.fn("queryPlan")(function* (statement: string | undefined) {
  assert.isDefined(statement);
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`);
  return rows.map((row) => row.detail);
});

// SQLite's plan wording changes between versions, so only the index search, the keys it seeks
// and the absence of a temporary B-tree are pinned.
export const assertReadsThroughMessageOrdinalIndex = Effect.fn(
  "assertReadsThroughMessageOrdinalIndex",
)(function* (statement: string | undefined, keys: ReadonlyArray<string>) {
  const plan = yield* queryPlan(statement);
  const search = plan.find((detail) =>
    detail.includes("orchestration_v2_projection_turn_items_message_ordinal_idx"),
  );
  assert.isDefined(search, plan.join("\n"));
  for (const key of keys) assert.include(search, key);
  assert.isFalse(
    plan.some((detail) => detail.includes("TEMP B-TREE")),
    plan.join("\n"),
  );
});

export const assertProjectScopedShells = Effect.fn("assertProjectScopedShells")(function* (
  suffix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const projectId = ProjectId.make(`project:${suffix}:a`);
  const otherProjectId = ProjectId.make(`project:${suffix}:b`);
  const activeThreadId = ThreadId.make(`thread:${suffix}:a-active`);
  const archivedThreadId = ThreadId.make(`thread:${suffix}:a-archived`);
  const forkThreadId = ThreadId.make(`thread:${suffix}:a-fork`);
  const sourceThreadId = ThreadId.make(`thread:${suffix}:b-source`);
  const otherThreadId = ThreadId.make(`thread:${suffix}:b-other`);
  const sourceRunId = RunId.make(`run:${suffix}:b-source`);
  const sourceNodeId = NodeId.make(`node:${suffix}:b-source`);
  const createThread = (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly archived?: boolean;
    readonly forkedFromRunOf?: ThreadId;
  }) =>
    projectionStore.apply({
      id: EventId.make(`event:${input.threadId}:created`),
      type: "thread.created",
      threadId: input.threadId,
      occurredAt: now,
      payload: threadFixture({
        id: input.threadId,
        projectId: input.projectId,
        title: input.threadId,
        providerInstanceId,
        modelSelection,
        lineage:
          input.forkedFromRunOf === undefined
            ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
            : {
                parentThreadId: input.forkedFromRunOf,
                relationshipToParent: "fork",
                rootThreadId: input.forkedFromRunOf,
              },
        forkedFrom:
          input.forkedFromRunOf === undefined
            ? null
            : { type: "run", threadId: input.forkedFromRunOf, runId: sourceRunId },
        createdAt: now,
        archivedAt: input.archived === true ? now : null,
      }),
    });

  yield* createThread({ threadId: sourceThreadId, projectId: otherProjectId, archived: true });
  yield* createThread({ threadId: otherThreadId, projectId: otherProjectId });
  yield* createThread({ threadId: activeThreadId, projectId });
  yield* createThread({ threadId: archivedThreadId, projectId, archived: true });
  yield* createThread({ threadId: forkThreadId, projectId, forkedFromRunOf: sourceThreadId });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:source-run`),
    type: "run.created",
    threadId: sourceThreadId,
    runId: sourceRunId,
    nodeId: sourceNodeId,
    driver,
    occurredAt: now,
    payload: runFixture({
      id: sourceRunId,
      threadId: sourceThreadId,
      providerInstanceId,
      modelSelection,
      userMessageId: MessageId.make(`message:${suffix}:source-user`),
      rootNodeId: sourceNodeId,
      status: "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
    }),
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:source-item`),
    type: "turn-item.updated",
    threadId: sourceThreadId,
    runId: sourceRunId,
    occurredAt: now,
    payload: turnItemFixture({
      id: TurnItemId.make(`turn-item:${suffix}:source`),
      threadId: sourceThreadId,
      runId: sourceRunId,
      nodeId: null,
      ordinal: 1,
      status: "completed",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "assistant_message",
      messageId: MessageId.make(`message:${suffix}:source-assistant`),
      text: "Source answer",
      streaming: false,
    }),
  });

  const unscoped = yield* projectionStore.getShellSnapshot();
  const inProject = (thread: { readonly projectId: ProjectId }) => thread.projectId === projectId;
  const active = yield* projectionStore.getShellSnapshot({ projectId, location: "active" });
  assert.deepEqual(active.threads, unscoped.threads.filter(inProject));
  assert.deepEqual(active.archivedThreads, []);
  assert.sameMembers(
    active.threads.map((thread) => thread.id),
    [activeThreadId, forkThreadId],
  );
  const fork = active.threads.find((thread) => thread.id === forkThreadId);
  assert.isAbove(fork?.visibleItemCount ?? 0, 0);

  const all = yield* projectionStore.getShellSnapshot({ projectId });
  assert.deepEqual(all.threads, active.threads);
  assert.deepEqual(all.archivedThreads, unscoped.archivedThreads.filter(inProject));
  assert.sameMembers(
    all.archivedThreads.map((thread) => thread.id),
    [archivedThreadId],
  );
  const missingThreadId = ThreadId.make(`thread:${suffix}:missing`);
  const targeted = yield* projectionStore.getShellSnapshot({
    threadIds: [forkThreadId, archivedThreadId, missingThreadId],
  });
  for (const threadId of [forkThreadId, archivedThreadId, missingThreadId]) {
    assert.deepEqual(
      [...targeted.threads, ...targeted.archivedThreads].find((shell) => shell.id === threadId) ??
        null,
      yield* projectionStore.getThreadShell(threadId),
    );
  }
  return { projectId, activeThreadId, forkThreadId, otherThreadId };
});
