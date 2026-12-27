import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import { layerIdAllocator } from "./ProviderOrchestrationAdapterInfrastructure.ts";

it.effect("finds legacy subagent thread IDs with an indexed range search and reuses them", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const stored = {
      driver: ProviderDriverKind.make("claudeAgent"),
      nativeThreadId: "parent:task-1",
    };
    const legacyId = IdAllocator.deriveThreadFromProviderThread(stored);
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title,
        created_at, updated_at, payload_json
      ) VALUES (
        ${legacyId}, 'project-1', 'Subagent',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}'
      )
    `;
    const lookups: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const ids = yield* IdAllocator.IdAllocatorV2.pipe(
      Effect.provide(layerIdAllocator),
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        lookups.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );

    assert.lengthOf(lookups, 1);
    const [query, params] = lookups[0]!;
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
      params,
    );
    assert.match(
      plan.map((row) => row.detail).join("\n"),
      /SEARCH orchestration_v2_projection_threads .*thread_id>\? AND thread_id<\?/,
    );
    assert.strictEqual(ids.derive.subagentThread(stored), legacyId);
    assert.match(
      ids.derive.subagentThread({ ...stored, nativeThreadId: "parent:task-2" }),
      /^thread:subagent:[0-9a-f]{16}$/,
    );
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);
