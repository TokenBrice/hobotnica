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

import { shouldPrepareLegacyImportHandoff } from "./Orchestrator.ts";

it("reissues imported context until a V2 run completes", () => {
  assert.isTrue(
    shouldPrepareLegacyImportHandoff({
      historyOrigin: "v1_import",
      hasCompletedRun: false,
      legacyImportItemCount: 2,
    }),
  );
  assert.isFalse(
    shouldPrepareLegacyImportHandoff({
      historyOrigin: "v1_import",
      hasCompletedRun: false,
      legacyImportItemCount: 2,
      hasNativeHistory: true,
    }),
  );
  assert.isFalse(
    shouldPrepareLegacyImportHandoff({
      historyOrigin: "v1_import",
      hasCompletedRun: true,
      legacyImportItemCount: 2,
    }),
  );
  assert.isFalse(
    shouldPrepareLegacyImportHandoff({
      historyOrigin: undefined,
      hasCompletedRun: false,
      legacyImportItemCount: 2,
    }),
  );
  assert.isFalse(
    shouldPrepareLegacyImportHandoff({
      historyOrigin: "v1_import",
      hasCompletedRun: false,
      legacyImportItemCount: 0,
    }),
  );
});

it("replays a turn checkpoint alongside a pre-migration run lifecycle payload", () => {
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
  const checkpoint = { state: "ready", repositoryCount: 1, changedRepositoryCount: 1 } as const;
  const codec = OrchestrationV2DomainEventJson;
  const recorded = Schema.decodeSync(codec)(
    Schema.encodeSync(codec)({
      ...base,
      type: "run.checkpoint.updated",
      payload: { runId, checkpoint },
    }),
  );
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
  const migrated = applyToProjection(projection, recorded);
  const historical = Schema.decodeSync(codec)(
    Schema.encodeSync(codec)({
      ...base,
      type: "run.updated",
      payload: run,
    }),
  );
  assert.deepEqual(applyToProjection(migrated, historical).runs[0]?.checkpoint, checkpoint);
});
