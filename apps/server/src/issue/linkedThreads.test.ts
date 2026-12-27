import { IssueTrackerKind } from "@hobotnica/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import { listLinkedIssueThreads } from "./linkedThreads.ts";

const encodePayload = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

it.effect("finds every thread linked to exactly one issue, newest activity first", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = (day: number) => `2026-11-0${day}T00:00:00.000Z`;
    const issue = { tracker: "linear", host: "linear.app", scope: "eng", key: "ENG-7" };
    const fixtures = [
      { id: "older", day: 1, issues: [issue] },
      { id: "newer", day: 2, issues: [{ ...issue, key: "ENG-8" }, issue] },
      { id: "settled", day: 3, issues: [issue], payload: { settledOverride: "settled" } },
      { id: "archived", day: 4, issues: [issue], archived: true },
      { id: "deleted", day: 5, issues: [issue], deleted: true },
      { id: "side-chat", day: 5, issues: [issue], payload: { lineage: { sideChat: true } } },
      { id: "other-key", day: 5, issues: [{ ...issue, key: "ENG-70" }] },
      { id: "other-scope", day: 5, issues: [{ ...issue, scope: "design" }] },
      { id: "other-tracker", day: 5, issues: [{ ...issue, tracker: "github" }] },
      { id: "unlinked", day: 5, issues: [] },
    ];
    for (const fixture of fixtures) {
      const payload = yield* encodePayload({ ...fixture.payload, issues: fixture.issues });
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${fixture.id}, 'project-1', ${fixture.id},
          ${at(1)}, ${at(fixture.day)}, ${fixture.archived ? at(fixture.day) : null},
          ${fixture.deleted ? at(fixture.day) : null}, ${payload}
        )
      `;
    }

    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const result = yield* listLinkedIssueThreads({
      tracker: IssueTrackerKind.make("linear"),
      host: "Linear.app",
      scope: "ENG",
      key: "ENG-7",
    }).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    expect(result.threads.map((thread) => [thread.id, thread.settled, thread.archivedAt])).toEqual([
      ["archived", false, at(4)],
      ["settled", true, null],
      ["newer", false, null],
      ["older", false, null],
    ]);
    expect(statements).toHaveLength(1);
    const [query, params] = statements[0]!;
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
      params,
    ))
      .map((row) => row.detail)
      .join("\n");
    expect(plan).toContain("orchestration_v2_projection_threads_issues_idx");
    expect(plan).not.toContain("TEMP B-TREE");
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);

it.effect("finds legacy rows stored as #9 when asked for 9, and the reverse", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const issue = { tracker: "github", host: "github.com", scope: "acme/app" };
    const fixtures = [
      { id: "legacy", day: 1, issues: [{ ...issue, key: "#9" }] },
      { id: "spaced", day: 2, issues: [{ ...issue, key: " # 9" }] },
      { id: "canonical", day: 3, issues: [{ ...issue, key: "9" }] },
      {
        id: "duplicate",
        day: 4,
        issues: [
          { ...issue, key: "9" },
          { ...issue, key: "#9" },
        ],
      },
      { id: "other", day: 5, issues: [{ ...issue, key: "#90" }] },
    ];
    for (const fixture of fixtures) {
      const payload = yield* encodePayload({ issues: fixture.issues });
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${fixture.id}, 'project-1', ${fixture.id},
          '2026-11-01T00:00:00.000Z', ${`2026-11-0${fixture.day}T00:00:00.000Z`}, NULL, NULL,
          ${payload}
        )
      `;
    }

    for (const key of ["9", "#9"]) {
      const result = yield* listLinkedIssueThreads({
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "acme/app",
        key,
      });
      expect(result.threads.map((thread) => thread.id)).toEqual([
        "duplicate",
        "canonical",
        "spaced",
        "legacy",
      ]);
    }
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);
