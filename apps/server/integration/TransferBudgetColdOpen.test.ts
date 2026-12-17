import { ProviderDriverKind, TurnItemId } from "@hobotnica/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { events, turnItemFixture } from "../src/orchestration-v2/testkit/OrchestrationBuilders.ts";
import {
  buildBoundedThreadProjection,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "../src/orchestration-v2/threadHistoryPaging.ts";
import { projectThreadProjectionForWire } from "../src/orchestration-v2/WireProjection.ts";
import * as SqliteTestkit from "../src/persistence/Sqlite.testkit.ts";
import { threadCreated, THREAD_ID } from "./TransferBudgetV2Fixture.integration.ts";

it.effect("bounds raw JSON fetched before projecting a large cold-open window", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const created = threadCreated(ProviderDriverKind.make("codex"));
    yield* store.apply(created);
    const now = created.occurredAt;
    const text = "x".repeat(32 * 1024);
    for (let ordinal = 1; ordinal <= 128; ordinal++) {
      yield* store.apply(
        events.turnItemUpdated({
          id: `large-${ordinal}`,
          occurredAt: now,
          payload: turnItemFixture({
            id: TurnItemId.make(`large-${ordinal}`),
            threadId: THREAD_ID,
            runId: null,
            nodeId: null,
            ordinal,
            status: "completed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "reasoning",
            text,
            streaming: false,
          }),
        }),
      );
    }
    const reads: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const snapshot = yield* store
      .getThreadSnapshotWindow(THREAD_ID, {
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      })
      .pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          const compiled = statement.compile();
          if (
            compiled[0].trimStart().startsWith("SELECT item.rowid AS item_rowid, item.payload_json")
          )
            reads.push(compiled);
          return Effect.succeed(statement);
        }),
      );
    // Replay the exact payload reads against the unchanged fixture, measuring before decoding.
    let rawBytes = 0;
    for (const [query, params] of reads) {
      const [row] = yield* sql.unsafe<{ bytes: number }>(
        `SELECT COALESCE(SUM(octet_length(payload_json)), 0) AS bytes FROM (${query})`,
        params,
      );
      rawBytes += row!.bytes;
    }
    const bounded = buildBoundedThreadProjection({
      snapshotSequence: snapshot.snapshotSequence,
      projection: projectThreadProjectionForWire(snapshot.projection),
    });
    const rows = bounded.projection.visibleTurnItems;
    assert.equal(rows.at(-1)?.item.ordinal, 128);
    assert.isAtLeast(rows.length, 14);
    assert.isAtLeast(rawBytes, text.length * rows.length);
    assert.isBelow(rawBytes, 640 * 1024);
    const older = yield* store.getThreadHistoryPage(THREAD_ID, bounded.historyCursor!);
    assert.equal(older.items.at(-1)?.item.ordinal, rows[0]!.item.ordinal - 1);
  }).pipe(
    Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory))),
  ),
);
