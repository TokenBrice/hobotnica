import {
  EventId,
  NodeId,
  OrchestrationV2RpcSchemas,
  OrchestrationV2ThreadHistoryPage,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { describe, expect, it } from "@effect/vitest";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  encodeThreadHistoryCursor,
  THREAD_HISTORY_PAGE_BODY_BYTES,
  THREAD_HISTORY_PAGE_POLICY,
} from "./threadHistoryPaging.ts";
import { projectDomainEventForWire } from "./WireProjection.ts";

const OUTPUT_BYTES_PER_ROW = 8_192;
const NOW = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const THREAD_ID = ThreadId.make("thread-perf");

const PRE_OMISSION_COMMAND_EVENT_RPC_JSON_BYTES = 8_790;
const MAX_PROJECTED_COMMAND_EVENT_RPC_JSON_BYTES = 1_024;

const encodeThreadStreamItem = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2RpcSchemas.subscribeThread.output),
);

function encodedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function encodedThreadStreamChunkBytes(value: OrchestrationV2ThreadStreamItem): number {
  const response = {
    _tag: "Chunk",
    requestId: 0,
    values: [encodeThreadStreamItem(value)],
  } satisfies RpcMessage.ResponseChunkEncoded;
  return encodedBytes(response);
}

function makeCommandItem(
  index: number,
): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> {
  return {
    id: TurnItemId.make(`item-${index}`),
    type: "command_execution",
    threadId: THREAD_ID,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: index + 1,
    status: "completed",
    title: `Command ${index}`,
    input: `cmd-${index}`,
    output: "x".repeat(OUTPUT_BYTES_PER_ROW),
    exitCode: 0,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
  };
}

function makeTurnItemEvent(item: OrchestrationV2TurnItem): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(`event-${item.id}`),
    type: "turn-item.updated",
    threadId: THREAD_ID,
    occurredAt: NOW,
    payload: item,
  };
}

describe("thread transport payload budget", () => {
  it("omits command output from a live event without changing persisted source data", () => {
    const sourceItem = makeCommandItem(0);
    const sourceEvent = makeTurnItemEvent(sourceItem);
    const projectedEvent = projectDomainEventForWire(sourceEvent);
    const preOmissionStreamItem: OrchestrationV2ThreadStreamItem = {
      kind: "event",
      sequence: 1,
      event: sourceEvent,
    };
    const projectedStreamItem: OrchestrationV2ThreadStreamItem = {
      kind: "event",
      sequence: 1,
      event: projectedEvent,
    };

    const preOmissionRpcJsonBytes = encodedThreadStreamChunkBytes(preOmissionStreamItem);
    const projectedRpcJsonBytes = encodedThreadStreamChunkBytes(projectedStreamItem);

    expect(preOmissionRpcJsonBytes).toBe(PRE_OMISSION_COMMAND_EVENT_RPC_JSON_BYTES);
    expect(projectedRpcJsonBytes).toBeLessThanOrEqual(MAX_PROJECTED_COMMAND_EVENT_RPC_JSON_BYTES);
    expect(projectedRpcJsonBytes / preOmissionRpcJsonBytes).toBeLessThanOrEqual(0.1);
    expect(sourceItem).toHaveProperty("output", "x".repeat(OUTPUT_BYTES_PER_ROW));
    expect(projectedEvent.payload).not.toHaveProperty("output");
  });

  it.effect("bounds SQLite payloads and wire bytes while walking history exactly once", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const providerInstanceId = ProviderInstanceId.make("codex");
      yield* store.apply({
        id: EventId.make("event:history-budget:created"),
        type: "thread.created",
        threadId: THREAD_ID,
        occurredAt: NOW,
        payload: {
          id: THREAD_ID,
          projectId: ProjectId.make("project:history-budget"),
          title: "History budget",
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "web",
          createdAt: NOW,
          updatedAt: NOW,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const output = "é".repeat(32 * 1024);
      const items = Array.from({ length: 40 }, (_, index) => ({
        ...makeCommandItem(index),
        output,
      }));
      yield* sql.withTransaction(
        Effect.forEach(items, (item) => store.apply(makeTurnItemEvent(item)), { discard: true }),
      );
      const oversized = items[35]!;
      const fullOutput = "z".repeat(THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes + 1);
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_set(payload_json, '$.output', ${fullOutput})
        WHERE turn_item_id = ${oversized.id}`;
      const subagentId = NodeId.make("node:history-budget:subagent");
      const driver = ProviderDriverKind.make("codex");
      const subagentItem = items[37]!;
      yield* store.apply(
        makeTurnItemEvent({
          ...subagentItem,
          type: "subagent",
          subagentId,
          origin: "provider_native",
          driver,
          providerInstanceId,
          childThreadId: null,
          prompt: "Review",
          result: "Done",
        }),
      );
      yield* store.apply({
        id: EventId.make("event:history-budget:subagent"),
        type: "subagent.updated",
        threadId: THREAD_ID,
        occurredAt: NOW,
        payload: {
          id: subagentId,
          threadId: THREAD_ID,
          runId: null,
          parentNodeId: NodeId.make("node:history-budget:parent"),
          origin: "provider_native",
          driver,
          providerInstanceId,
          createdBy: "agent",
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Review",
          title: "Budgeted subagent",
          model: null,
          status: "completed",
          result: "Done",
          startedAt: NOW,
          completedAt: NOW,
          updatedAt: NOW,
        },
      });
      yield* sql`UPDATE orchestration_v2_projection_subagents
        SET payload_json = json_set(payload_json, '$.result', ${"é".repeat(240 * 1024)})
        WHERE subagent_id = ${subagentId}`;

      let cursor: string | null = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: THREAD_ID,
        sourceItemId: items.at(-1)!.id,
        position: 0,
        inclusive: true,
      });
      const ids: TurnItemId[] = [];
      const payloadReads: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const encodePage = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
      for (let pages = 0; cursor !== null; pages += 1) {
        expect(pages).toBeLessThan(items.length);
        payloadReads.length = 0;
        const page: OrchestrationV2ThreadHistoryPage = yield* store
          .getThreadHistoryPage(THREAD_ID, cursor)
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              const compiled = statement.compile();
              if (compiled[0].includes("WITH sizes AS")) payloadReads.push(compiled);
              return Effect.succeed(statement);
            }),
          );
        expect(encodedBytes(yield* encodePage(page))).toBeLessThanOrEqual(
          THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
        );
        expect(page.items.length).toBeLessThan(20);
        ids.unshift(...page.items.map((row) => row.sourceItemId));
        if (page.items.some((row) => row.sourceItemId === subagentItem.id)) {
          expect(page.subagents?.map((subagent) => subagent.id)).toEqual([subagentId]);
          expect(page.items.length).toBeLessThan(12);
        }
        const summary = page.items.find((row) => row.sourceItemId === oversized.id);
        if (summary !== undefined) {
          expect(summary.item).toMatchObject({ type: "command_execution", outputOmitted: true });
          expect(summary.item).not.toHaveProperty("output");
        }
        let rawBytes = 0;
        expect(payloadReads.length).toBeGreaterThan(0);
        for (const [query, parameters] of payloadReads) {
          const rows = yield* sql.unsafe<{ turn_item_id?: string; payload_json: string | null }>(
            query,
            parameters,
          );
          rawBytes += rows.reduce(
            (bytes, row) => bytes + Buffer.byteLength(row.payload_json ?? ""),
            0,
          );
          for (const row of rows) {
            if (row.turn_item_id === oversized.id) expect(row.payload_json).toBeNull();
          }
        }
        expect(rawBytes).toBeLessThanOrEqual(THREAD_HISTORY_PAGE_BODY_BYTES);
        cursor = page.nextCursor;
      }
      expect(ids).toEqual(items.map((item) => item.id));
      const detail = yield* store.getTurnItem({ threadId: THREAD_ID, itemId: oversized.id });
      expect(detail).toMatchObject({ type: "command_execution", output: fullOutput });
    }).pipe(
      Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    ),
  );
});
