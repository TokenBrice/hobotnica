import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  OrchestrationV2DomainEventJson,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { applyToProjection } from "./ProjectionStore.ts";

it("replays historical turn checkpoint events as no-ops", () => {
  const threadId = ThreadId.make("thread");
  const runId = RunId.make("run");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const occurredAt = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
  const run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "codex" },
    providerThreadId: null,
    userMessageId: MessageId.make("message"),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: occurredAt,
    startedAt: occurredAt,
    completedAt: occurredAt,
    contextHandoffId: null,
  } satisfies OrchestrationV2Run;
  const base = { threadId, runId, occurredAt, id: EventId.make("event") };
  const codec = OrchestrationV2DomainEventJson;
  const decodeRecorded = Schema.decodeUnknownSync(codec);
  const recorded = [
    decodeRecorded({
      ...base,
      occurredAt: "2026-01-01T00:00:00.000Z",
      type: "run.checkpoint.updated",
      payload: {
        runId,
        checkpoint: { state: "pending", repositoryCount: 1, changedRepositoryCount: 0 },
      },
    }),
    decodeRecorded({
      ...base,
      occurredAt: "2026-01-01T00:00:00.000Z",
      type: "thread.checkpoint-operation.updated",
      payload: {
        checkpointOperation: {
          requestId: "request",
          kind: "rewind",
          phase: "repair_required",
          targetId: runId,
        },
      },
    }),
  ];
  const projection = {
    thread: { id: threadId, updatedAt: occurredAt },
    updatedAt: occurredAt,
    runs: [run],
    attempts: [],
    visibleTurnItems: [],
    turnItems: [],
    nodes: [],
    subagents: [],
  } as unknown as OrchestrationV2ThreadProjection;
  for (const event of recorded) {
    assert.strictEqual(applyToProjection(projection, event), projection);
  }
});
