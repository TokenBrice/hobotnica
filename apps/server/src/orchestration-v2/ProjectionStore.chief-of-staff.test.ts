import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  ProjectId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "./ProjectionStore.ts";
import {
  layerTest,
  modelSelection,
  queryPlan,
  traceSqlStatements,
} from "./ProjectionStore.testkit.ts";
import { runFixture, threadFixture } from "./testkit/OrchestrationBuilders.ts";
import { threadShellFromProjection } from "./testkit/threadShellOracle.ts";

const at = DateTime.makeUnsafe("2026-10-01T12:00:00Z");
const projectA = ProjectId.make("project:a");
const projectB = ProjectId.make("project:b");
const launcher = ThreadId.make("thread:launcher");

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* store.apply({
    id: EventId.make(`event:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: at,
    payload: threadFixture({
      id: threadId,
      projectId: projectA,
      title: name,
      modelSelection,
      createdAt: at,
      ...overrides,
    }),
  });
  return threadId;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
  ordinal = 1,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  yield* store.apply({
    id: EventId.make(`event:${runId}`),
    type: "run.created",
    threadId,
    occurredAt: at,
    payload: runFixture({
      id: runId,
      threadId,
      ordinal,
      modelSelection,
      userMessageId: MessageId.make(`message:${runId}`),
      status,
      requestedAt: at,
    }),
  });
});

const damagePayload = Effect.fn(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{broken'
    WHERE thread_id = ${threadId}`;
});

it.effect("shells and active listings carry the Chief of Staff role and launch provenance", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    for (const [name, fields] of [
      ["plain", {}],
      ["project-chief", { chiefOfStaffScope: "project" }],
      ["global-chief", { chiefOfStaffScope: "global" }],
      ["launched", { launchedByThreadId: launcher }],
      ["launched-chief", { chiefOfStaffScope: "project", launchedByThreadId: launcher }],
    ] satisfies ReadonlyArray<readonly [string, Partial<OrchestrationV2AppThread>]>) {
      const threadId = yield* createThread(name, fields);
      const shell = yield* store.getThreadShell(threadId);
      assert.isNotNull(shell);
      assert.deepEqual(
        shell,
        threadShellFromProjection(yield* store.getThreadProjection(threadId)),
        name,
      );
      const entry = (yield* store.listActiveThreads()).find((row) => row.id === threadId);
      assert.isDefined(entry);
      for (const row of [shell, entry]) {
        // Compares the keys too, so an absent field must stay absent instead of undefined.
        assert.deepEqual(
          Object.fromEntries(
            Object.entries(row).filter(
              ([key]) => key === "chiefOfStaffScope" || key === "launchedByThreadId",
            ),
          ),
          fields,
          name,
        );
      }
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "the shell index names Chief of Staff threads, and older settled pages leave them out",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const settled = { settledOverride: "settled", settledAt: at } as const;
      const plain = yield* createThread("plain", settled);
      const project = yield* createThread("project", { ...settled, chiefOfStaffScope: "project" });
      const global = yield* createThread("global", { ...settled, chiefOfStaffScope: "global" });
      const damaged = yield* createThread("damaged", { chiefOfStaffScope: "project" });
      yield* damagePayload(damaged);

      const index = yield* store.listActiveShellIndex();
      assert.deepEqual(
        new Map(index.map((entry) => [entry.id, entry.chiefOfStaffScope])),
        new Map([
          [plain, undefined],
          [project, "project"],
          [global, "global"],
        ]),
      );
      assert.notProperty(
        index.find((entry) => entry.id === plain)!,
        "chiefOfStaffScope",
      );

      const before = { settledAt: DateTime.formatIso(DateTime.add(at, { minutes: 1 })) };
      assert.deepEqual((yield* store.listOlderSettledThreads({ before, limit: 25 })).threadIds, [
        plain,
      ]);
      assert.deepEqual((yield* store.listOlderSettledThreads({ before, limit: 0 })).counts, [
        { projectId: projectA, count: 1 },
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("finds the active thread holding each Chief of Staff scope", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const find = store.findChiefOfStaffThreadId;
    yield* createThread("plain");
    for (const [state, overrides] of [
      ["deleted", { deletedAt: at }],
      ["archived", { archivedAt: at }],
    ] as const) {
      yield* createThread(`${state}-project`, { chiefOfStaffScope: "project", ...overrides });
      yield* createThread(`${state}-global`, { chiefOfStaffScope: "global", ...overrides });
    }
    yield* damagePayload(yield* createThread("damaged", { chiefOfStaffScope: "project" }));
    assert.isNull(yield* find({ scope: "global" }));
    assert.isNull(yield* find({ scope: "project", projectId: projectA }));
    assert.deepEqual(yield* store.listChiefOfStaffByProject(), new Map());

    // The global chief lives in a project without holding that project's scope.
    const global = yield* createThread("global", { chiefOfStaffScope: "global" });
    assert.equal(yield* find({ scope: "global" }), global);
    assert.isNull(yield* find({ scope: "project", projectId: projectA }));
    assert.deepEqual(yield* store.listChiefOfStaffByProject(), new Map());

    const chiefA = yield* createThread("chief-a", { chiefOfStaffScope: "project" });
    const chiefB = yield* createThread("chief-b", {
      chiefOfStaffScope: "project",
      projectId: projectB,
    });
    assert.equal(yield* find({ scope: "global" }), global);
    assert.equal(yield* find({ scope: "project", projectId: projectA }), chiefA);
    assert.equal(yield* find({ scope: "project", projectId: projectB }), chiefB);
    assert.isNull(yield* find({ scope: "project", projectId: ProjectId.make("project:none") }));
    assert.deepEqual(
      yield* store.listChiefOfStaffByProject(),
      new Map([
        [projectA, chiefA],
        [projectB, chiefB],
      ]),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lists every active holder of a scope, oldest first", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const list = store.listChiefOfStaffThreadIds;
    const inA = { scope: "project", projectId: projectA } as const;
    assert.deepEqual(yield* list({ scope: "global" }), []);
    assert.deepEqual(yield* list(inA), []);

    const project = { chiefOfStaffScope: "project" } as const;
    const newest = yield* createThread("a-newest", {
      ...project,
      createdAt: DateTime.add(at, { minutes: 1 }),
    });
    const second = yield* createThread("c", project);
    const first = yield* createThread("b", project);
    const elsewhere = yield* createThread("elsewhere", { ...project, projectId: projectB });
    const globals = [
      yield* createThread("global-a", { chiefOfStaffScope: "global" }),
      yield* createThread("global-b", { chiefOfStaffScope: "global", projectId: projectB }),
    ];
    yield* createThread("deleted", { ...project, deletedAt: at });
    yield* createThread("archived", { ...project, archivedAt: at });
    yield* damagePayload(yield* createThread("damaged", project));

    assert.deepEqual(yield* list(inA), [first, second, newest]);
    assert.equal(yield* store.findChiefOfStaffThreadId(inA), first);
    assert.deepEqual(yield* list({ scope: "project", projectId: projectB }), [elsewhere]);
    assert.deepEqual(yield* list({ scope: "global" }), globals);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reports a failed Chief of Staff read as a projection store error", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP INDEX orchestration_v2_threads_cos_scope_idx`;
    yield* sql`DROP INDEX orchestration_v2_threads_launched_by_idx`;
    for (const error of [
      yield* store.findChiefOfStaffThreadId({ scope: "global" }).pipe(Effect.flip),
      yield* store.listChiefOfStaffThreadIds({ scope: "global" }).pipe(Effect.flip),
      yield* store.listChiefOfStaffByProject().pipe(Effect.flip),
      yield* store.countActiveLaunchedByThreadId(launcher).pipe(Effect.flip),
      yield* store.countActiveLaunchedByThreadIds([launcher]).pipe(Effect.flip),
    ]) {
      assert.equal(error._tag, "ProjectionStoreReadError");
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("counts the active threads a launcher still has working", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const launched = { launchedByThreadId: launcher };
    assert.equal(yield* store.countActiveLaunchedByThreadId(launcher), 0);

    yield* createThread("no-run", launched);
    for (const status of [
      "completed",
      "interrupted",
      "failed",
      "cancelled",
      "rolled_back",
    ] as const) {
      yield* createRun(yield* createThread(status, launched), status);
    }
    yield* createRun(yield* createThread("deleted", { ...launched, deletedAt: at }), "running");
    yield* createRun(yield* createThread("archived", { ...launched, archivedAt: at }), "running");
    yield* createRun(yield* createThread("not-launched"), "running");
    const other = ThreadId.make("thread:other-launcher");
    yield* createRun(yield* createThread("other", { launchedByThreadId: other }), "running");
    const damaged = yield* createThread("damaged", launched);
    yield* createRun(damaged, "running");
    yield* damagePayload(damaged);
    assert.equal(yield* store.countActiveLaunchedByThreadId(launcher), 0);
    assert.equal(yield* store.countActiveLaunchedByThreadId(other), 1);
    const launchers = [launcher, other, ThreadId.make("thread:launched-nothing")];
    const countAll = store.countActiveLaunchedByThreadIds;
    assert.deepEqual(yield* countAll(launchers), new Map([[other, 1]]));
    assert.deepEqual(yield* countAll([]), new Map());

    let expected = 0;
    for (const status of ["queued", "preparing", "starting", "running", "waiting"] as const) {
      yield* createRun(yield* createThread(status, launched), status);
      expected += 1;
      assert.equal(yield* store.countActiveLaunchedByThreadId(launcher), expected, status);
    }
    // A thread counts once, however many of its runs are active.
    yield* createRun(ThreadId.make("thread:running"), "queued", 2);
    assert.equal(yield* store.countActiveLaunchedByThreadId(launcher), expected);
    assert.deepEqual(
      yield* countAll(launchers),
      new Map([
        [launcher, expected],
        [other, 1],
      ]),
    );
    assert.deepEqual(yield* countAll([launcher]), new Map([[launcher, expected]]));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("Chief of Staff reads go through migration 020's partial indexes", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const scopeIndex = "orchestration_v2_threads_cos_scope_idx";
    const launchedIndex = "orchestration_v2_threads_launched_by_idx";
    for (const [read, index, seek] of [
      [store.findChiefOfStaffThreadId({ scope: "global" }).pipe(Effect.asVoid), scopeIndex, ""],
      [
        store
          .findChiefOfStaffThreadId({ scope: "project", projectId: projectA })
          .pipe(Effect.asVoid),
        scopeIndex,
        "project_id=?",
      ],
      [store.listChiefOfStaffThreadIds({ scope: "global" }).pipe(Effect.asVoid), scopeIndex, ""],
      [
        store
          .listChiefOfStaffThreadIds({ scope: "project", projectId: projectA })
          .pipe(Effect.asVoid),
        scopeIndex,
        "project_id=?",
      ],
      [store.listChiefOfStaffByProject().pipe(Effect.asVoid), scopeIndex, ""],
      [
        store.countActiveLaunchedByThreadId(launcher).pipe(Effect.asVoid),
        launchedIndex,
        "<expr>=?",
      ],
      [
        store
          .countActiveLaunchedByThreadIds([launcher, ThreadId.make("thread:other-launcher")])
          .pipe(Effect.asVoid),
        launchedIndex,
        "<expr>=?",
      ],
    ] as const) {
      const { statements, tracer } = traceSqlStatements();
      yield* read.pipe(Effect.withTracer(tracer));
      const plan = yield* queryPlan(statements.find((statement) => statement.includes(index)));
      assert.isTrue(
        plan.some((detail) => detail.includes(index) && detail.includes(seek)),
        plan.join("\n"),
      );
      assert.isFalse(
        plan.some((detail) => /^SCAN r\b/.test(detail)),
        plan.join("\n"),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);
