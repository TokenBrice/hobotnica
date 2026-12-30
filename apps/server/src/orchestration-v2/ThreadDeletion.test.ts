import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { applyToProjection, emptyProjection } from "./ProjectionStore.ts";
import { planThreadDeletion } from "./ThreadDeletion.ts";
import { layerTest } from "./runtimeLayer.testHelpers.testkit.ts";
import {
  commands,
  messageFixture,
  subagentFixture,
  threadFixture,
} from "./testkit/OrchestrationBuilders.ts";

const threadId = ThreadId.make("thread:delete-plan");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerThreadId = ProviderThreadId.make("provider-thread:delete-plan");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const createdAt = DateTime.makeUnsafe("2026-09-01T00:00:00.000Z");
const deletedAt = DateTime.makeUnsafe("2026-09-04T00:00:00.000Z");
const command = {
  type: "thread.delete" as const,
  commandId: CommandId.make("command:delete-plan"),
  threadId,
};

function makeProjection(): OrchestrationV2ThreadProjection {
  const base = emptyProjection({
    id: EventId.make("event:delete-plan-created"),
    type: "thread.created",
    threadId,
    occurredAt: createdAt,
    payload: threadFixture({
      id: threadId,
      projectId: ProjectId.make("project:delete-plan"),
      title: "Delete the thread",
      providerInstanceId,
      modelSelection,
      branch: "feature",
      worktreePath: "/workspace/feature",
      createdAt,
    }),
  });
  const runs: Array<OrchestrationV2Run> = (
    ["preparing", "queued", "starting", "running", "waiting", "completed"] as const
  ).map((status, index) => ({
    id: RunId.make(`run:delete-plan:${status}`),
    threadId,
    ordinal: index + 1,
    providerInstanceId,
    modelSelection,
    providerThreadId,
    userMessageId: MessageId.make(`message:delete-plan:${status}`),
    rootNodeId: NodeId.make(`node:delete-plan:${status}`),
    activeAttemptId: RunAttemptId.make(`attempt:delete-plan:${status}`),
    status,
    queuePosition: status === "queued" ? 1 : null,
    requestedAt: createdAt,
    startedAt: createdAt,
    completedAt: status === "completed" ? createdAt : null,
    checkpointId: null,
    contextHandoffId: null,
  }));
  return {
    ...base,
    runs,
    attempts: runs.map((run) => ({
      id: run.activeAttemptId!,
      runId: run.id,
      attemptOrdinal: 1,
      rootNodeId: run.rootNodeId!,
      providerInstanceId,
      providerThreadId,
      providerTurnId: null,
      reason: "initial",
      status: run.status === "completed" ? "completed" : "running",
      startedAt: createdAt,
      completedAt: run.completedAt,
    })),
    nodes: runs.map((run) => ({
      id: run.rootNodeId!,
      threadId,
      runId: run.id,
      parentNodeId: null,
      rootNodeId: run.rootNodeId!,
      kind: "root_turn",
      status: run.status === "completed" ? "completed" : "waiting",
      countsForRun: true,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: createdAt,
      completedAt: run.completedAt,
    })),
    runtimeRequests: ["pending", "resolved"].map((status) => ({
      id: RuntimeRequestId.make(`request:delete-plan:${status}`),
      nodeId: runs[3]!.rootNodeId!,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: status === "pending" ? "pending" : "resolved",
      responseCapability: { type: "message" },
      createdAt,
      resolvedAt: status === "resolved" ? createdAt : null,
    })),
  };
}

it.effect("cancels active work without reviving a run while disposing delegated completion", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const parentRun = base.runs.find((run) => run.status === "running")!;
    const queuedRun = base.runs.find((run) => run.status === "queued")!;
    const taskId = NodeId.make("task:delete-plan");
    const projection: OrchestrationV2ThreadProjection = {
      ...base,
      runs: base.runs.map((run) =>
        run.id === parentRun.id
          ? {
              ...run,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 3,
                delivery: { generation: 2, messageId: queuedRun.userMessageId, taskIds: [taskId] },
              },
            }
          : run,
      ),
      subagents: [
        subagentFixture({
          id: taskId,
          threadId,
          runId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId,
          prompt: "Inspect the project",
          completionDelivery: { state: "claimed", observedByRunId: null },
          status: "completed",
          result: "done",
          startedAt: createdAt,
          completedAt: createdAt,
          updatedAt: createdAt,
        }),
      ],
    };
    const plan = yield* planThreadDeletion({
      command,
      projection,
      attachmentIds: projection.messages.flatMap((message) =>
        message.attachments.map((attachment) => attachment.id),
      ),
      now: deletedAt,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
    });
    const deleted = plan.events.reduce(applyToProjection, projection);
    assert.deepEqual(deleted.thread.deletedAt, deletedAt);
    assert.equal(deleted.thread.worktreePath, "/workspace/feature");
    assert.isNull(projection.thread.deletedAt);
    for (const run of deleted.runs) {
      assert.equal(run.status, run.id.endsWith(":completed") ? "completed" : "cancelled");
      assert.deepEqual(run.completedAt, run.id.endsWith(":completed") ? createdAt : deletedAt);
    }
    for (const attempt of deleted.attempts) {
      assert.equal(
        attempt.status,
        attempt.runId.endsWith(":completed") ? "completed" : "cancelled",
      );
    }
    for (const node of deleted.nodes) {
      assert.equal(node.status, node.runId?.endsWith(":completed") ? "completed" : "cancelled");
    }
    const pending = deleted.runtimeRequests.find((request) => request.id.endsWith(":pending"))!;
    assert.equal(pending.status, "cancelled");
    assert.deepEqual(pending.responseCapability, {
      type: "not_resumable",
      reason: "The thread was deleted.",
    });
    assert.deepEqual(deleted.runtimeRequests[1], projection.runtimeRequests[1]);
    assert.deepEqual(deleted.runs.find((run) => run.id === parentRun.id)?.delegatedCompletion, {
      disposition: "disposed",
      nextGeneration: 3,
      delivery: null,
    });
    assert.equal(deleted.subagents[0]?.completionDelivery?.state, "disposed");
    const queuedRunUpdates = plan.events.filter(
      (event) => event.type === "run.updated" && event.payload.id === queuedRun.id,
    );
    assert.lengthOf(queuedRunUpdates, 1);
  }).pipe(Effect.provide(IdAllocator.layer)),
);

it.effect("queues provider and resource cleanup and preserves an earlier deletion timestamp", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const sourceId = ThreadId.make("thread:deleted-fork-source");
    const projection: OrchestrationV2ThreadProjection = {
      ...base,
      thread: {
        ...base.thread,
        deletedAt: createdAt,
        forkedFrom: { type: "run", threadId: sourceId, runId: RunId.make("retained-source-run") },
      },
      providerSessions: ["running", "stopped", "error"].map((status) => ({
        id: ProviderSessionId.make(`session:delete-plan:${status}`),
        driver,
        providerInstanceId,
        status: status === "running" ? "running" : status === "stopped" ? "stopped" : "error",
        cwd: "/workspace/feature",
        model: null,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt,
        updatedAt: createdAt,
        lastError: null,
      })),
      messages: [0, 1].map((index) =>
        messageFixture({
          id: MessageId.make(`message:attachment:${index}`),
          threadId,
          text: "Inspect this file",
          attachments: [
            {
              type: "file",
              id: "shared_file",
              name: "input.txt",
              mimeType: "text/plain",
              sizeBytes: 10,
            },
          ],
          createdAt,
        }),
      ),
    };
    const plan = yield* planThreadDeletion({
      command,
      projection,
      attachmentIds: projection.messages.flatMap((message) =>
        message.attachments.map((attachment) => attachment.id),
      ),
      now: deletedAt,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
    });
    const deleted = plan.events.reduce(applyToProjection, projection);
    assert.deepEqual(deleted.thread.deletedAt, createdAt);
    assert.deepEqual(
      deleted.providerSessions.map((session) => session.status),
      ["stopped"],
    );
    assert.deepEqual(
      plan.effects.map((effect) => effect.request),
      [
        {
          type: "provider-session.detach",
          providerSessionId: ProviderSessionId.make("session:delete-plan:running"),
          detail: "Thread deleted.",
          revokeMcpCredential: true,
        },
        {
          type: "provider-session.detach",
          providerSessionId: ProviderSessionId.make("session:delete-plan:error"),
          detail: "Thread deleted.",
          revokeMcpCredential: true,
        },
        { type: "preview.cleanup" },
        { type: "attachment.cleanup", attachmentIds: ["shared_file"] },
        { type: "thread-content.purge" },
      ],
    );
  }).pipe(Effect.provide(IdAllocator.layer)),
);

it.effect("queues the delegated child stop ahead of the purge, under the deleter's modes", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const child = subagentFixture({
      id: NodeId.make("task:delete-plan:child"),
      threadId,
      runId: base.runs[3]!.id,
      parentNodeId: base.runs[3]!.rootNodeId!,
      origin: "app_owned",
      createdBy: "agent",
      driver,
      providerInstanceId,
      childThreadId: ThreadId.make("thread:delete-plan:child"),
      prompt: "Inspect the project",
      status: "running",
      result: null,
      startedAt: createdAt,
      completedAt: null,
      updatedAt: createdAt,
    });
    const requests = (subagents: OrchestrationV2ThreadProjection["subagents"]) =>
      planThreadDeletion({
        command,
        projection: { ...base, subagents },
        attachmentIds: [],
        modeLimit: { runtimeMode: "approval-required", interactionMode: "plan" },
        now: deletedAt,
        idAllocator,
      }).pipe(Effect.map((plan) => plan.effects.map((effect) => effect.request)));

    assert.deepEqual(yield* requests([child]), [
      {
        type: "delegated-tasks.stop",
        modeLimit: { runtimeMode: "approval-required", interactionMode: "plan" },
        reason: "The parent thread was deleted.",
      },
      { type: "preview.cleanup" },
      { type: "thread-content.purge" },
    ]);
    // A provider's own subagent ends with the session the deletion detaches.
    assert.deepEqual(yield* requests([{ ...child, origin: "provider_native" }]), [
      { type: "preview.cleanup" },
      { type: "thread-content.purge" },
    ]);
  }).pipe(Effect.provide(IdAllocator.layer)),
);

it.effect("deleting a parent stops its running delegated children and no other thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sql = yield* SqlClient.SqlClient;
    const start = Effect.fnUntraced(function* (id: ThreadId) {
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`create:${id}`),
          threadId: id,
          projectId: ProjectId.make("project:delete-cascade"),
          title: id,
          modelSelection,
          worktreePath: "/tmp/delete-cascade",
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`send:${id}`),
          threadId: id,
          messageId: MessageId.make(`message:${id}`),
          text: "Work",
        }),
      );
    });
    const delegate = Effect.fnUntraced(function* (parentThreadId: ThreadId, task: string) {
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make(`delegate:${task}`),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const { subagents } = yield* orchestrator.getThreadProjection(parentThreadId);
      return subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
    });
    const runStatuses = (id: ThreadId) =>
      orchestrator
        .getThreadProjection(id)
        .pipe(Effect.map((projection) => projection.runs.map((run) => run.status)));

    const parentId = ThreadId.make("thread:delete-cascade:parent");
    const unrelatedId = ThreadId.make("thread:delete-cascade:unrelated");
    yield* start(parentId);
    yield* start(unrelatedId);
    const childId = yield* delegate(parentId, "child task");
    const grandchildId = yield* delegate(childId, "grandchild task");
    const unrelatedChildId = yield* delegate(unrelatedId, "unrelated task");
    // The runs count as started; only the deletion's own effects are left for the worker.
    for (const id of [parentId, childId, grandchildId, unrelatedId, unrelatedChildId]) {
      yield* outbox.cancelUnsettled({
        threadId: id,
        effectTypes: ["provider-turn.start", "thread-title.generate"],
        reason: "Fixture started turn",
      });
    }

    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete-cascade"),
      threadId: parentId,
    });
    yield* worker.drain();

    assert.deepEqual(yield* runStatuses(childId), ["interrupted"]);
    assert.deepEqual(yield* runStatuses(grandchildId), ["interrupted"]);
    assert.deepEqual(yield* runStatuses(unrelatedId), ["starting"]);
    assert.deepEqual(yield* runStatuses(unrelatedChildId), ["starting"]);
    // Only the parent is deleted; its children stay readable.
    assert.isNull((yield* orchestrator.getThreadProjection(childId)).thread.deletedAt);
    assert.isNotNull((yield* orchestrator.getThreadProjection(parentId)).thread.deletedAt);
    // The purge ran after the stop walk had read the task rows, then cleared its settled row.
    const effects = yield* sql<{ readonly effect_type: string; readonly status: string }>`
      SELECT effect_type, status FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${parentId}
        AND effect_type IN ('delegated-tasks.stop', 'thread-content.purge')
      ORDER BY rowid
    `;
    assert.deepEqual(
      effects.map((row) => ({ ...row })),
      [{ effect_type: "thread-content.purge", status: "succeeded" }],
    );
  }).pipe(Effect.provide(layerTest)),
);
