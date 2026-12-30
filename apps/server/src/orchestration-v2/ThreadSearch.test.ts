import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationSearchThreadsInput,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2SearchThreadsInput,
  type ThreadLinkedPullRequest,
} from "@hobotnica/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Statement from "effect/sql/Statement";
import * as SqlClient from "effect/sql/SqlClient";
import { serializeAssistantCitation } from "@hobotnica/shared/testing/assistantCitations";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@hobotnica/shared/composerContextReferences";
import { EXACT_PHRASE_GAP } from "../lib/paletteSearch.ts";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import { extendedSearchSources, runExtendedSearchBackfill } from "./extendedSearchIndex.ts";
import { rebuildMessageSearch } from "./messageSearchIndex.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";
import {
  events as testEvents,
  messageFixture,
  providerThreadFixture,
  runFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

const layerTest = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer,
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqliteTestkit.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const thread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: {
    readonly archivedAt?: DateTime.Utc;
    readonly deletedAt?: DateTime.Utc;
    readonly subagentOf?: ThreadId;
    readonly sideChatOf?: ThreadId;
    readonly forkOf?: ThreadId;
    readonly workflowStep?: boolean;
    readonly delegated?: boolean;
    readonly title?: string;
    readonly forkRun?: { threadId: ThreadId; runId: RunId };
    readonly settledAt?: DateTime.Utc;
    readonly linkedPullRequest?: ThreadLinkedPullRequest;
    readonly branchPullRequest?: ThreadLinkedPullRequest;
  } = {},
): OrchestrationV2DomainEvent =>
  testEvents.threadCreated({
    id: `created:${threadId}`,
    threadId,
    providerInstanceId,
    occurredAt: at(0),
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title: overrides.title ?? threadId,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      linkedPullRequest: overrides.linkedPullRequest ?? null,
      branchPullRequest: overrides.branchPullRequest ?? null,
      activeProviderThreadId: null,
      lineage: overrides.subagentOf
        ? {
            parentThreadId: overrides.subagentOf,
            relationshipToParent: "subagent",
            rootThreadId: overrides.subagentOf,
          }
        : overrides.sideChatOf
          ? {
              parentThreadId: overrides.sideChatOf,
              relationshipToParent: "fork",
              rootThreadId: overrides.sideChatOf,
              sideChat: true,
            }
          : {
              parentThreadId: overrides.forkOf ?? null,
              relationshipToParent: overrides.forkOf === undefined ? null : "fork",
              rootThreadId: overrides.forkOf ?? threadId,
              ...(overrides.workflowStep === true ? { workflowStep: true } : {}),
            },
      ...(overrides.delegated === true
        ? {
            delegatedFrom: {
              environmentId: EnvironmentId.make("env:remote"),
              threadId: ThreadId.make("thread:remote-parent"),
              title: "Remote parent",
            },
          }
        : {}),
      forkedFrom: overrides.forkRun === undefined ? null : { type: "run", ...overrides.forkRun },
      createdAt: at(0),
      updatedAt: at(0),
      archivedAt: overrides.archivedAt ?? null,
      settledOverride: overrides.settledAt === undefined ? null : "settled",
      settledAt: overrides.settledAt ?? null,
      lastVisitedAt: null,
      deletedAt: overrides.deletedAt ?? null,
    },
  });

const message = (
  threadId: ThreadId,
  id: string,
  role: "user" | "assistant" | "system",
  text: string,
  options: {
    readonly minute?: number;
    readonly streaming?: boolean;
    readonly createdBy?: "user" | "agent";
    readonly runId?: RunId;
  } = {},
): OrchestrationV2DomainEvent =>
  testEvents.messageUpdated({
    id: `message:${id}`,
    providerInstanceId,
    occurredAt: at(options.minute ?? 1),
    payload: messageFixture({
      createdBy: options.createdBy ?? (role === "user" ? "user" : "agent"),
      creationSource: role === "user" ? "web" : "provider",
      id: MessageId.make(id),
      threadId,
      runId: options.runId ?? null,
      role,
      text,
      streaming: options.streaming ?? false,
      createdAt: at(options.minute ?? 1),
    }),
  });

// The prefix and suffix are hidden selection context, not text the reader sees.
const quote = serializeAssistantCitation({
  version: 1,
  environmentId: EnvironmentId.make("environment:local"),
  threadId: ThreadId.make("thread:quoted"),
  messageId: MessageId.make("quoted-answer"),
  text: "A lighthouse guides ships safely through the darkness.",
  comment: "what are you talking about",
  start: 0,
  end: 54,
  prefix: "beacon01",
  suffix: "harbor",
});

it.effect.each([true, false])(
  "ThreadSearch excludes bootstrap text before the hit and candidate limits (indexed: %s)",
  (indexed) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:attachments");
      const threadId = ThreadId.make("thread:attachments");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(threadId, project),
          message(threadId, "ordinary", "user", "Review the attached files in context", {
            minute: 1,
          }),
          message(threadId, "attachment", "user", ATTACHMENT_ONLY_BOOTSTRAP_PROMPT, { minute: 2 }),
          message(
            threadId,
            "ultrathink",
            "user",
            `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
            { minute: 3 },
          ),
        ],
        projections.apply,
        { discard: true },
      );
      if (!indexed) {
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_update`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_delete`;
        yield* sql`DROP TABLE orchestration_v2_message_search`;
      }
      assert.deepEqual((yield* search.search({ query: "conversation context" })).matches, []);
      assert.deepEqual((yield* search.search({ query: "ultrathink" })).matches, []);
      assert.deepEqual(
        (yield* search.search({ query: "attached files" })).matches.map((match) => [
          match.messageId,
          match.snippet,
        ]),
        [[MessageId.make("ordinary"), "Review the attached files in context"]],
      );
      for (const text of [
        ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
        `uLtRaThInK:\r\n\t\u00a0${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
      ]) {
        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${indexed ? 10_000 : 2000})
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
          SELECT 'attachment-limit:' || i, ${threadId}, 'user', 0,
            ${DateTime.formatIso(at(5))}, ${DateTime.formatIso(at(5))}, json_object('text', ${text})
          FROM n
        `;
        assert.deepEqual(
          (yield* search.search({ query: "context" })).matches.map((match) => match.messageId),
          [MessageId.make("ordinary")],
        );
        yield* sql`
          DELETE FROM orchestration_v2_projection_messages WHERE message_id LIKE 'attachment-limit:%'
        `;
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("ThreadSearch excludes legacy placeholders still in the index", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const search = yield* ThreadSearch.ThreadSearch;
    const sql = yield* SqlClient.SqlClient;
    const project = ProjectId.make("project:legacy-attachments");
    const threadId = ThreadId.make("thread:legacy-attachments");
    yield* createProject(project);
    // Simulate the pre-upgrade trigger, which indexed attachment placeholders.
    yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      BEGIN
        INSERT INTO orchestration_v2_message_search (rowid, text)
        VALUES (new.rowid, json_extract(new.payload_json, '$.text'));
      END
    `;
    yield* Effect.forEach(
      [
        thread(threadId, project),
        message(threadId, "ordinary", "user", "Review the attached files in context"),
        message(threadId, "attachment", "user", ATTACHMENT_ONLY_BOOTSTRAP_PROMPT),
        message(
          threadId,
          "ultrathink",
          "user",
          `uLtRaThInK:\r\n\t\u00a0${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
        ),
      ],
      projections.apply,
      { discard: true },
    );
    assert.lengthOf(
      yield* sql`SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH '"context"'`,
      3,
    );
    assert.deepEqual((yield* search.search({ query: "conversation context" })).matches, []);
    assert.deepEqual((yield* search.search({ query: "ultrathink" })).matches, []);
    assert.deepEqual(
      (yield* search.search({ query: "context" })).matches.map((match) => match.messageId),
      [MessageId.make("ordinary")],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("ThreadSearch", (it) => {
  it.effect("reads the newest hits without sorting all of them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const match of ['"needle"', null]) {
        const plan = yield* sql<{
          readonly detail: string;
        }>`EXPLAIN QUERY PLAN ${ThreadSearch.messageHitsQuery(sql, { match, substrings: "[]", shortSpellings: "[]", hitLimit: 2000, through: 50000, after: 30000, projectIds: null, excludedThreadIds: "[]", includeAsyncAnswers: false, includeArchived: false })}`;
        assert.isFalse(
          plan.some((row) => row.detail.includes("TEMP B-TREE")),
          plan.map((row) => row.detail).join("\n"),
        );
        if (match !== null) {
          assert.lengthOf(
            plan.filter((row) =>
              row.detail.startsWith("SEARCH messages USING INTEGER PRIMARY KEY"),
            ),
            1,
            plan.map((row) => row.detail).join("\n"),
          );
        }
        // A cancelled run can hold tens of thousands of items; scanning them per hit took 50 s.
        assert.isTrue(
          plan.some(
            (row) =>
              row.detail.includes("orchestration_v2_projection_turn_items_message_ordinal_idx") &&
              row.detail.includes("<expr>=?"),
          ),
          plan.map((row) => row.detail).join("\n"),
        );
      }
    }),
  );

  it.effect("returns one finished user or assistant match per active thread", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search");
      const deletedProject = ProjectId.make("project:search-deleted");
      yield* createProject(project);
      yield* createProject(deletedProject);
      yield* Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
        projects.apply({
          sequence: 0,
          eventId: EventId.make("deleted:project"),
          aggregateKind: "project",
          aggregateId: deletedProject,
          occurredAt: DateTime.formatIso(at(2)),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.deleted",
          payload: { projectId: deletedProject, deletedAt: DateTime.formatIso(at(2)) },
        }),
      );

      const both = ThreadId.make("thread:both");
      const assistantOnly = ThreadId.make("thread:assistant");
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        thread(both, project),
        message(both, "both-assistant", "assistant", "needle from the answer", { minute: 3 }),
        message(both, "both-user-old", "user", "older needle question", { minute: 1 }),
        message(both, "both-user-new", "user", "newer needle question", { minute: 2 }),
        thread(assistantOnly, project),
        message(assistantOnly, "assistant-only", "assistant", "needle in an answer"),
        message(assistantOnly, "assistant-streaming", "user", "needle still typing", {
          streaming: true,
        }),
        message(assistantOnly, "assistant-system", "system", "needle system prompt"),
        thread(ThreadId.make("thread:archived"), project, {
          title: "Archived roadmap",
          archivedAt: at(1),
        }),
        message(ThreadId.make("thread:archived"), "archived", "user", "needle archived"),
        thread(ThreadId.make("thread:deleted"), project, { deletedAt: at(1) }),
        message(ThreadId.make("thread:deleted"), "deleted", "user", "needle deleted"),
        thread(ThreadId.make("thread:orphaned"), deletedProject),
        message(ThreadId.make("thread:orphaned"), "orphaned", "user", "needle orphaned"),
      ];
      yield* Effect.forEach(events, projections.apply, { discard: true });

      const result = yield* search.search({ query: "NEEDLE", limit: 20 });
      assert.deepEqual(
        result.matches
          .map((match) => [match.threadId, match.source, match.snippet, match.messageId])
          .toSorted(([left], [right]) => String(left).localeCompare(String(right))),
        [
          [assistantOnly, "assistant", "needle in an answer", "assistant-only"],
          [both, "user", "newer needle question", "both-user-new"],
        ],
      );
      for (const [query, source] of [
        ["needle", "user"],
        ["roadmap", "title"],
      ] as const) {
        const normal = yield* search.searchThreads({ query });
        const withArchived = yield* search.searchThreads({ query, includeArchived: true });
        assert.isFalse(normal.matches.some((match) => match.threadId === "thread:archived"));
        assert.equal(
          withArchived.matches.find((match) => match.threadId === "thread:archived")?.source,
          source,
        );
      }
      assert.lengthOf((yield* search.search({ query: "needle", limit: 1 })).matches, 1);
      assert.deepEqual((yield* search.search({ query: "ne%le" })).matches, []);
    }),
  );

  it.effect("matches the readable text of quotes and their comments", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-citation");
      const threadId = ThreadId.make("thread:citation");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(threadId, project),
          message(threadId, "citation", "user", `${quote} quiet silver lantern`),
        ],
        projections.apply,
        { discard: true },
      );
      const snippets = (query: string) =>
        Effect.map(search.search({ query }), (result) =>
          result.matches
            .filter((match) => match.threadId === threadId)
            .map((match) => match.snippet),
        );

      const readable =
        "A lighthouse guides ships safely through the darkness. Comment: what are you talking about quiet silver lantern";
      assert.deepEqual(yield* snippets("what are you talking about"), [
        `…${readable.slice(readable.indexOf("the darkness"))}`,
      ]);
      assert.deepEqual(yield* snippets("ships safely through"), [readable]);
      assert.deepEqual(yield* snippets("beacon01"), []);
      assert.deepEqual(yield* snippets("harbor"), []);

      yield* projections.apply(message(threadId, "citation", "user", "quiet silver lantern"));
      assert.deepEqual(yield* snippets("what are you talking about"), []);
      assert.deepEqual(yield* snippets("lantern"), ["quiet silver lantern"]);
    }),
  );

  it.effect("finds accented, CJK, and apostrophe words of a quote through the index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-citation-index");
      const threadId = ThreadId.make("thread:citation-index");
      // The stored link percent-encodes these words; the index must hold them as they read.
      const encodedQuote = serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment:local"),
        threadId: ThreadId.make("thread:quoted"),
        messageId: MessageId.make("quoted-answer"),
        text: "The kittiwake's résumé mentions 灯台の光 twice.",
        comment: "naïve question в логах",
        start: 0,
        end: 44,
        prefix: "",
        suffix: "",
      });
      yield* createProject(project);
      yield* Effect.forEach(
        [thread(threadId, project), message(threadId, "citation-index", "user", encodedQuote)],
        projections.apply,
        { discard: true },
      );
      const index = yield* sql`
        SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
      `;
      assert.lengthOf(index, 1);
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

      for (const query of [
        "kittiwake's",
        "kittiwake’s",
        "résumé",
        "灯台の光",
        "naïve",
        "логах в",
      ]) {
        assert.deepEqual(yield* threadIds(query), [threadId], query);
      }
      // `t3 doctor` rebuilds the index after VACUUM; quotes must still read.
      yield* rebuildMessageSearch(sql);
      assert.deepEqual(yield* threadIds("résumé"), [threadId]);

      yield* projections.apply(message(threadId, "citation-index", "user", "plain words"));
      assert.deepEqual(yield* threadIds("résumé"), []);
      assert.deepEqual(yield* threadIds("plain"), [threadId]);
    }),
  );

  it.effect("indexes a message when it finishes streaming and follows later edits", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-sync");
      const threadId = ThreadId.make("thread:sync");
      yield* createProject(project);
      yield* projections.apply(thread(threadId, project));
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

      yield* projections.apply(
        message(threadId, "sync", "assistant", String.raw`[draft\_file](private)`, {
          streaming: true,
        }),
      );
      assert.deepEqual(yield* threadIds("draft"), []);

      const sql = yield* SqlClient.SqlClient;
      const stored = sql`SELECT search_text FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}`;
      assert.deepEqual(yield* stored, [{ search_text: null }]);
      const prefix = "[".repeat(16_384) + "\n";
      yield* projections.apply(
        message(threadId, "sync", "assistant", prefix + String.raw`![finished\_file](private)`),
      );
      assert.deepEqual(yield* stored, [{ search_text: prefix + "finished_file" }]);
      assert.deepEqual(yield* threadIds("finished"), [threadId]);

      yield* projections.apply(message(threadId, "sync", "assistant", "edited reply"));
      assert.deepEqual(yield* threadIds("finished"), []);
      assert.deepEqual(yield* threadIds("edited"), [threadId]);
    }),
  );

  it.effect("matches inside identifiers and skips hidden threads and short tokens", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-tokens");
      const parent = ThreadId.make("thread:tokens-parent");
      const subagent = ThreadId.make("thread:tokens-subagent");
      const sideChat = ThreadId.make("thread:tokens-side-chat");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(parent, project),
          message(parent, "parent", "user", "Rename ThreadSearchService before shipping"),
          thread(subagent, project, { subagentOf: parent }),
          message(subagent, "subagent", "assistant", "ThreadSearchService renamed"),
          thread(sideChat, project, { sideChatOf: parent, title: "ThreadSearchService question" }),
          message(sideChat, "side-chat", "user", "Why rename ThreadSearchService?"),
        ],
        projections.apply,
        { discard: true },
      );

      const result = yield* search.search({ query: "search servi" });
      assert.deepEqual(
        result.matches.map((match) => [match.threadId, match.snippet]),
        [[parent, "Rename ThreadSearchService before shipping"]],
      );
      // "ab" alone cannot use the index; with a longer token it narrows the hits.
      assert.deepEqual((yield* search.search({ query: "ab" })).matches, []);
      assert.lengthOf((yield* search.search({ query: "renam be" })).matches, 1);
      assert.lengthOf((yield* search.search({ query: "renam ab" })).matches, 0);
    }),
  );

  it.effect("indexes neither subagent messages nor rewrites that keep the text", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("project:search-index-writes");
      const parent = ThreadId.make("thread:index-parent");
      const subagent = ThreadId.make("thread:index-subagent");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(parent, project),
          message(parent, "index-parent", "assistant", "parent answer"),
          thread(subagent, project, { subagentOf: parent }),
          message(subagent, "index-subagent", "assistant", "subagent answer"),
        ],
        projections.apply,
        { discard: true },
      );
      const indexedThreads = sql<{ readonly threadId: string }>`
        SELECT messages.thread_id AS "threadId"
        FROM orchestration_v2_message_search AS search
        INNER JOIN orchestration_v2_projection_messages AS messages
          ON messages.rowid = search.rowid
        WHERE messages.thread_id IN (${parent}, ${subagent})
      `.pipe(Effect.map((rows) => rows.map((row) => row.threadId)));
      assert.deepEqual(yield* indexedThreads, [parent]);

      // total_changes counts trigger writes, so 1 means the index was untouched.
      const changes = sql<{ readonly n: number }>`SELECT total_changes() AS n`.pipe(
        Effect.map(([row]) => row?.n ?? 0),
      );
      const before = yield* changes;
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.updatedAt', '2026-09-27T01:00:00.000Z')
        WHERE message_id = 'index-parent'
      `;
      assert.strictEqual((yield* changes) - before, 1);
      assert.deepEqual(yield* indexedThreads, [parent]);
    }),
  );
});

it.layer(layerTest)("ThreadSearch filters before it ranks", (it) => {
  it.effect("orders message matches by when they were written, not by row order", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:written");
      yield* createProject(project);
      const recent = ThreadId.make("thread:written-recent");
      const imported = ThreadId.make("thread:written-imported");
      // An imported history lands after newer messages in row order.
      yield* Effect.forEach(
        [
          thread(recent, project),
          message(recent, "written-recent", "user", "kestrel deploy notes", { minute: 30 }),
          thread(imported, project),
          message(imported, "written-imported", "user", "kestrel deploy notes", { minute: 1 }),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "kestrel" });
      assert.deepEqual(
        matches.map((match) => match.threadId),
        [recent, imported],
      );
    }),
  );

  it.effect("ranks a thread about the word above a passing mention", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:about");
      yield* createProject(project);
      const about = ThreadId.make("thread:about-osprey");
      const mention = ThreadId.make("thread:mention-osprey");
      yield* Effect.forEach(
        [
          thread(about, project),
          ...Array.from({ length: 12 }, (_, index) =>
            message(about, `about-osprey-${index}`, "assistant", `osprey step ${index}`, {
              minute: 2,
            }),
          ),
          thread(mention, project),
          message(mention, "mention-osprey", "user", "also check osprey", { minute: 5 }),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "osprey" });
      assert.deepEqual(
        matches.map((match) => [match.threadId, match.hits]),
        [
          [about, 12],
          [mention, 1],
        ],
      );
    }),
  );

  it.effect("counts a thread's hits at its best match only", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:best-hits");
      yield* createProject(project);
      const clarks = ThreadId.make("thread:clarks");
      const larks = ThreadId.make("thread:lark-many");
      yield* Effect.forEach(
        [
          thread(clarks, project),
          message(clarks, "clarks-lark", "user", "Lark once", { minute: 3 }),
          ...Array.from({ length: 31 }, (_, index) =>
            message(clarks, `clarks-${index}`, "assistant", "Clark the plan", { minute: 3 }),
          ),
          thread(larks, project),
          ...Array.from({ length: 8 }, (_, index) =>
            message(larks, `lark-many-${index}`, "assistant", "Lark again", { minute: 3 }),
          ),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "lark" });
      assert.deepEqual(
        matches.map((match) => [match.threadId, match.hits]),
        [
          [larks, 8],
          [clarks, 1],
        ],
      );
    }),
  );

  it.effect("finds a visible match behind hundreds of hidden or narrower hits", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:crowded");
      const parent = ThreadId.make("thread:crowded-parent");
      const subagent = ThreadId.make("thread:crowded-subagent");
      const older = ThreadId.make("thread:crowded-older");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(parent, project),
          thread(subagent, project, { subagentOf: parent }),
          thread(older, project),
          ...Array.from({ length: 450 }, (_, index) =>
            message(subagent, `subagent-${index}`, "assistant", "needle needle"),
          ),
          ...Array.from({ length: 450 }, (_, index) =>
            message(older, `older-${index}`, "assistant", "pnpm 11 pnpm"),
          ),
          message(parent, "parent-needle", "user", "a needle in a long haystack of other words"),
          // Agent-written notices in user messages are not indexed, so they never read as "You".
          message(older, "older-notice", "user", "needle update from a watched pull request", {
            createdBy: "agent",
          }),
          message(parent, "parent-pnpm", "user", "moved the repo to pnpm 12 today"),
        ],
        projections.apply,
        { discard: true },
      );

      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      assert.deepEqual(yield* threadIds("needle"), [parent]);
      assert.deepEqual(yield* threadIds("pnpm 12"), [parent]);
    }),
  );

  it.effect("finds a query in double quotes only where its words are together", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:exact");
      const together = ThreadId.make("thread:exact-together");
      const wrapped = ThreadId.make("thread:exact-wrapped");
      const apart = ThreadId.make("thread:exact-apart");
      const apartText = `missing notes. ${"Other words. ".repeat(8)}The osprey files`;
      // Wrapped as far apart as the matcher accepts: the index must still read it.
      const wrappedText = ["still missing", "osprey", "files"].join(
        `\n${" ".repeat(EXACT_PHRASE_GAP - 1)}`,
      );
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(together, project),
          message(together, "exact-together", "user", "the Missing osprey files turned up"),
          message(together, "exact-short-word", "user", "an osprey is back"),
          thread(wrapped, project),
          message(wrapped, "exact-wrapped", "assistant", wrappedText),
          thread(apart, project),
          message(apart, "exact-apart", "user", apartText),
        ],
        projections.apply,
        { discard: true },
      );
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      assert.sameMembers(yield* threadIds("missing osprey files"), [together, wrapped, apart]);
      assert.sameMembers(yield* threadIds('"missing osprey files"'), [together, wrapped]);
      // Newer messages with the words apart, or close but not together, do not hide the phrase:
      // the first would fill the candidates the index reads, the second the hits it returns.
      const addNewer = (id: string, text: string, count: number) => sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT ${id} || i, ${apart}, 'user', 0,
          ${DateTime.formatIso(at(5))}, ${DateTime.formatIso(at(5))}, json_object('text', ${text})
        FROM n
      `;
      yield* addNewer("exact-close:", "missing the osprey files", 2000);
      // Nor when the index can read only one of the phrase's words.
      assert.sameMembers(yield* threadIds('"osprey is"'), [together]);
      yield* addNewer("exact-apart:", apartText, 10_000);
      assert.sameMembers(yield* threadIds('"missing osprey files"'), [together, wrapped]);
    }),
  );

  it.effect("keeps a thread picked for the query when the limit cuts", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:plover");
      const busy = ThreadId.make("thread:plover-busy");
      const picked = ThreadId.make("thread:plover-picked");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(busy, project),
          message(busy, "plover-1", "user", "plover notes", { minute: 3 }),
          message(busy, "plover-2", "user", "more plover notes", { minute: 4 }),
          thread(picked, project),
          message(picked, "plover-old", "user", "one plover mention", { minute: 1 }),
        ],
        projections.apply,
        { discard: true },
      );
      const threadIds = () =>
        search
          .search({ query: "plover", limit: 1 })
          .pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      assert.deepEqual(yield* threadIds(), [busy]);
      // A pick at time 0 would read as no pick.
      yield* TestClock.adjust("1 day");
      const at = DateTime.toEpochMillis(yield* DateTime.now);
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.opens', json(${JSON.stringify({
          openedAt: at,
          score: 1,
          picks: [{ query: "plover", at }],
        })}))
        WHERE thread_id = ${picked}
      `;
      assert.deepEqual(yield* threadIds(), [picked]);
    }),
  );

  it.effect("leaves out answers in their question card and turns the thread hides", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:answers");
      const asked = ThreadId.make("thread:answers");
      const rewound = ThreadId.make("thread:rewound");
      const queued = ThreadId.make("thread:queued");
      const stopped = ThreadId.make("thread:stopped");
      const recovered = ThreadId.make("thread:recovered");
      const restarted = ThreadId.make("thread:restarted");
      const run = (owner: ThreadId, status: "rolled_back" | "cancelled", started = true) =>
        ({
          id: EventId.make(`run:${owner}`),
          type: "run.created",
          threadId: owner,
          runId: RunId.make(`run:${owner}`),
          nodeId: NodeId.make(`node:${owner}`),
          providerInstanceId,
          occurredAt: at(2),
          payload: runFixture({
            id: RunId.make(`run:${owner}`),
            threadId: owner,
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
            userMessageId: MessageId.make(`${owner}:prompt`),
            rootNodeId: NodeId.make(`node:${owner}`),
            status,
            requestedAt: at(1),
            startedAt: started ? at(1) : null,
            completedAt: at(2),
          }),
        }) satisfies OrchestrationV2DomainEvent;
      const shown = (owner: ThreadId, id: string, as: "turn_start" | "queued_turn" | "reply") =>
        ({
          id: EventId.make(`item:${id}`),
          type: "turn-item.updated",
          threadId: owner,
          occurredAt: at(2),
          payload: {
            id: TurnItemId.make(id),
            threadId: owner,
            runId: RunId.make(`run:${owner}`),
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: at(1),
            completedAt: at(1),
            updatedAt: at(1),
            messageId: MessageId.make(id),
            text: "",
            ...(as === "reply"
              ? { type: "assistant_message", streaming: false }
              : {
                  type: "user_message",
                  inputIntent: as,
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                }),
          },
        }) satisfies OrchestrationV2DomainEvent;
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(asked, project),
          message(asked, "async-answer:request-1", "user", "use the albatross drive"),
          thread(rewound, project),
          run(rewound, "rolled_back"),
          message(rewound, "rewound-reply", "assistant", "the albatross drive is ready", {
            runId: RunId.make(`run:${rewound}`),
          }),
          thread(queued, project),
          run(queued, "cancelled", false),
          message(queued, "queued-prompt", "user", "then mount the albatross drive", {
            runId: RunId.make(`run:${queued}`),
          }),
          // A queued prompt usually has no item; an edited one has a queued item.
          message(queued, "requeued-prompt", "user", "then eject the albatross drive", {
            runId: RunId.make(`run:${queued}`),
          }),
          shown(queued, "requeued-prompt", "queued_turn"),
          // A stopped turn keeps its prompt and whatever the agent already said.
          thread(stopped, project),
          run(stopped, "cancelled"),
          message(stopped, "stopped-prompt", "user", "format the albatross drive", {
            runId: RunId.make(`run:${stopped}`),
          }),
          shown(stopped, "stopped-prompt", "turn_start"),
          thread(recovered, project),
          run(recovered, "cancelled"),
          message(recovered, "recovered-reply", "assistant", "the albatross drive is formatted", {
            runId: RunId.make(`run:${recovered}`),
          }),
          shown(recovered, "recovered-reply", "reply"),
          // A restart cancels a turn that already took its queued prompt.
          thread(restarted, project),
          run(restarted, "cancelled"),
          message(restarted, "delivered-prompt", "user", "then label the albatross drive", {
            runId: RunId.make(`run:${restarted}`),
          }),
          shown(restarted, "delivered-prompt", "queued_turn"),
        ],
        projections.apply,
        { discard: true },
      );
      assert.deepEqual(
        (yield* search.search({ query: "albatross" })).matches
          .map((match) => match.messageId)
          .sort(),
        [
          MessageId.make("delivered-prompt"),
          MessageId.make("recovered-reply"),
          MessageId.make("stopped-prompt"),
        ],
      );
      const mcp = yield* search.searchThreads({ query: "albatross", includeAsyncAnswers: true });
      assert.include(
        mcp.matches.map((match) => match.messageId),
        MessageId.make("async-answer:request-1"),
      );
    }),
  );

  it.effect("matches messages as they read, with links as their text", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:heron");
      const labeled = ThreadId.make("thread:heron-label");
      const addressOnly = ThreadId.make("thread:heron-address");
      const mention = ThreadId.make("thread:heron-mention");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(labeled, project),
          message(labeled, "heron-label", "assistant", "See [the heron plan](https://x.dev/a) now"),
          thread(addressOnly, project),
          message(addressOnly, "heron-address", "user", "Read [this](https://heron.dev/b)"),
          thread(mention, project),
          message(
            mention,
            "heron-mention",
            "user",
            String.raw`Fix [\_\_init\_\_.py](pkg/__init__.py), [\_café\_.py](pkg/_caf%C3%A9_.py), [\~\~draft\~\~.md](./notes/~~draft~~.md), [&#91;TODO&#93;.md](notes/%5BTODO%5D.md), and [\&#91;lit\&#93;.md](./notes/%26%2391;lit%26%2393;.md)`,
          ),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "heron" });
      assert.deepEqual(
        matches.map((match) => [match.threadId, match.snippet]),
        [[labeled, "See the heron plan now"]],
      );
      for (const query of [
        "__init__.py",
        "_café_.py",
        "~~draft~~.md",
        "[TODO",
        "[TODO].md",
        "&#91;lit&#93;.md",
      ]) {
        const mentions = yield* search.search({ query });
        assert.deepEqual(
          mentions.matches.map((match) => [match.threadId, match.snippet.includes(query)]),
          [[mention, true]],
        );
      }
      assert.deepEqual((yield* search.search({ query: "[lit" })).matches, []);
    }),
  );

  it.effect("grades large messages in bounded batches across one ranking window", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:batch");
      const id = ThreadId.make("thread:batch");
      yield* createProject(project);
      yield* projections.apply(thread(id, project));
      yield* projections.apply(message(id, "earliest", "user", "distinct phrase"));
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 36)
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT 'batch-' || i, ${id}, 'assistant', 0, ${DateTime.formatIso(at(5))},
          ${DateTime.formatIso(at(5))}, json_object('text', ${"x".repeat(64 * 1024)} || ' distinct phrase')
        FROM n
      `;
      let batches = 0;
      const result = yield* search.search({ query: '"distinct phrase"' }).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          const [query, params] = statement.compile();
          if (!query.includes("AS message_text")) return Effect.succeed(statement);
          batches++;
          return Effect.succeed(
            sql.unsafe(
              `SELECT * FROM (
            SELECT *, sum(octet_length(message_text)) OVER () AS bytes FROM (${query})
          ) WHERE CASE WHEN bytes > 1048576 THEN json_extract('batch too large', '$') ELSE 1 END`,
              params,
            ),
          );
        }),
      );
      assert.isAtLeast(batches, 3);
      assert.equal(result.matches[0]?.messageId, "earliest");
      assert.equal(result.matches[0]?.hits, 37);
      assert.isUndefined(result.nextCursor);
    }),
  );

  it.effect("reads at most the newest 10,000 index hits, however many the filters drop", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:kestrel");
      const old = ThreadId.make("thread:kestrel-old");
      const busy = ThreadId.make("thread:kestrel-busy");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(old, project, { title: "Older" }),
          message(old, "kestrel-old", "user", "kestrel ci is red"),
          thread(busy, project, { title: "Busy" }),
        ],
        projections.apply,
        { discard: true },
      );
      const insertBusy = (count: number) => sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT 'kestrel-busy-' || i, ${busy}, 'assistant', 0, ${DateTime.formatIso(at(5))},
          ${DateTime.formatIso(at(5))}, json_object('text', 'kestrel packages')
        FROM n
      `;
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      yield* insertBusy(9_999);
      assert.deepEqual(yield* threadIds("kestrel ci"), [old]);
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ${busy}`;
      yield* insertBusy(10_000);
      const query = "kestrel ci";
      const first = yield* search.search({ query });
      assert.deepEqual(first.matches, []);
      assert.isTrue(first.incomplete);
      assert.isDefined(first.nextCursor);
      const last = yield* search.search({ query, cursor: first.nextCursor! });
      assert.deepEqual(
        last.matches.map((hit) => hit.threadId),
        [old],
      );
      assert.isUndefined(last.nextCursor);
      const mcp = yield* search.searchThreads({ query });
      assert.isTrue(mcp.incomplete);
      assert.deepEqual(
        (yield* search.searchThreads({ query, cursor: mcp.nextCursor! })).matches.map(
          (hit) => hit.threadId,
        ),
        [old],
      );
      const popular = yield* search.search({ query: "kestrel" });
      assert.equal(popular.matches[0]?.hits, 2000);
      assert.isTrue(popular.incomplete);
      assert.equal(
        (yield* search.search({ query: "kestrel", cursor: popular.nextCursor! })).matches[0]?.hits,
        2000,
      );
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ${busy}`;
      yield* insertBusy(20_000);
      yield* sql`UPDATE orchestration_v2_extended_search_backfill SET needs_reset = 1`;
      yield* sql`DELETE FROM orchestration_v2_message_search`;
      const fallback = yield* search.search({ query });
      assert.deepEqual(fallback.matches, []);
      assert.isTrue(fallback.incomplete);
      assert.deepEqual(
        (yield* search.search({ query, cursor: fallback.nextCursor! })).matches.map(
          (hit) => hit.threadId,
        ),
        [old],
      );
      assert.deepEqual(
        (yield* search.searchThreads({ query, cursor: fallback.nextCursor! })).matches.map(
          (hit) => hit.threadId,
        ),
        [old],
      );
    }),
  );
});

it.effect.each([true, false])(
  "ThreadSearch narrows Cyrillic and accent-folded Latin short words before the hit limit (indexed: %s)",
  (indexed) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:short-limit");
      const older = ThreadId.make("thread:short-older");
      const olderFrench = ThreadId.make("thread:short-older-french");
      const newer = ThreadId.make("thread:short-newer");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(older, project),
          message(older, "older", "user", "В логах ошибка"),
          thread(olderFrench, project),
          message(olderFrench, "older-french", "user", "École fermée à Lyon"),
          thread(newer, project),
        ],
        projections.apply,
        { discard: true },
      );
      if (!indexed) {
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_update`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_delete`;
        yield* sql`DROP TABLE orchestration_v2_message_search`;
      }
      // More newer hits for the long word than one read holds, none with the short one.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT 'short-newer-' || i || '-' || word, ${newer}, 'assistant', 0,
          ${DateTime.formatIso(at(5))}, ${DateTime.formatIso(at(5))}, json_object('text', text)
        FROM n, (SELECT 'ru' AS word, 'ошибка здесь' AS text UNION ALL SELECT 'fr', 'fermée ici')
      `;
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      assert.deepEqual(yield* threadIds("ошибка в"), [older]);
      assert.deepEqual(yield* threadIds("fermée ec"), [olderFrench]);
    }).pipe(Effect.provide(layerTest)),
);

// A two-character CJK word is too short for the index, so it scans even with the index.
it.effect.each([true, false])(
  "ThreadSearch finds a curly apostrophe for a straight one and back (indexed: %s)",
  (indexed) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:apostrophes");
      const curly = ThreadId.make("thread:apostrophe-curly");
      const straight = ThreadId.make("thread:apostrophe-straight");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(curly, project),
          message(curly, "apostrophe-curly", "user", "部署 the gannet\u2019s nest"),
          thread(straight, project),
          message(straight, "apostrophe-straight", "user", "部署 a kittiwake's nest"),
        ],
        projections.apply,
        { discard: true },
      );
      if (!indexed) {
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_update`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_delete`;
        yield* sql`DROP TABLE orchestration_v2_message_search`;
      }
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      for (const query of ["gannet's", "部署 gannet's"]) {
        assert.deepEqual(yield* threadIds(query), [curly], query);
      }
      for (const query of ["kittiwake\u2019s", "部署 kittiwake\u2019s"]) {
        assert.deepEqual(yield* threadIds(query), [straight], query);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("ThreadSearch short words outside ASCII", (it) => {
  it.effect("finds them in any case or accent, with or without the index", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:short-non-ascii");
      const russian = ThreadId.make("thread:short-russian");
      const french = ThreadId.make("thread:short-french");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(russian, project),
          message(russian, "russian", "user", "В логах ошибка"),
          thread(french, project),
          message(french, "french", "user", "École fermée à Lyon"),
          message(french, "french-shout", "user", "Météo école"),
          message(french, "romanian", "user", "Școala închisă"),
          message(french, "vietnamese", "user", "Hồ Chí Minh"),
        ],
        projections.apply,
        { discard: true },
      );
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

      const assertMatches = Effect.gen(function* () {
        assert.deepEqual(yield* threadIds("ошибка в"), [russian]);
        assert.deepEqual(yield* threadIds("fermée éc"), [french]);
        assert.deepEqual(yield* threadIds("ecole fermée"), [french]);
        assert.deepEqual(yield* threadIds("école me"), [french]);
        assert.deepEqual(yield* threadIds("închisă sc"), [french]);
        assert.deepEqual(yield* threadIds("chí ho"), [french]);
        // They still narrow: a word the message lacks rules it out.
        assert.deepEqual(yield* threadIds("ошибка я"), []);
        assert.deepEqual(yield* threadIds("fermée ce"), []);
      });
      yield* assertMatches;
      yield* sql`DROP TABLE orchestration_v2_message_search`;
      yield* assertMatches;
    }),
  );
});

it.layer(layerTest)("ThreadSearch across scripts and without the index", (it) => {
  it.effect(
    "matches Korean, Japanese, and two-character Chinese words, and whole short words",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;
        const project = ProjectId.make("project:scripts");
        const threadId = ThreadId.make("thread:scripts");
        const drafts = ThreadId.make("thread:drafts");
        const addresses = ThreadId.make("thread:addresses");
        yield* createProject(project);
        yield* Effect.forEach(
          [
            thread(threadId, project),
            message(threadId, "korean", "user", "검색 기능을 고쳐 주세요"),
            message(threadId, "japanese", "user", "がんばって検索します"),
            message(threadId, "chinese", "user", "明天部署到生产环境"),
            message(threadId, "fts", "assistant", "the FTS index is ready"),
            thread(drafts, project),
            message(drafts, "drafts", "assistant", "saved two drafts and shifts"),
            message(threadId, "camel", "assistant", "Configure enableFTS today"),
            message(threadId, "accented", "user", "Review Résumé indexing"),
            thread(addresses, project),
            message(addresses, "addresses", "user", "This addresses Résumé indexing"),
          ],
          projections.apply,
          { discard: true },
        );
        const threadIds = (query: string) =>
          search
            .search({ query })
            .pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

        // Short words must start a word, which camelCase and accented words do.
        for (const query of ["검색 기능", "がんばって", "部署", "fts", "enable"]) {
          assert.deepEqual(yield* threadIds(query), [threadId], query);
        }
        // "res" inside "addresses" does not hide the accented word after it.
        assert.sameMembers(yield* threadIds("res"), [threadId, addresses]);
        // A word beats the same letters inside a longer word, even in an older message.
        const trust = ThreadId.make("thread:trust");
        const rust = ThreadId.make("thread:rust");
        yield* Effect.forEach(
          [
            thread(rust, project),
            message(rust, "rust", "assistant", "Rust rewrite notes"),
            thread(trust, project),
            message(trust, "trust", "user", "We trust the build"),
          ],
          projections.apply,
          { discard: true },
        );
        const { matches } = yield* search.search({ query: "rust" });
        assert.deepEqual(
          matches.map((match) => [match.threadId, (match.quality ?? 1) <= 0.3]),
          [
            [rust, false],
            [trust, true],
          ],
        );
        // Without the index (an SQLite build without FTS5 trigrams) search scans instead.
        yield* sql`DROP TABLE orchestration_v2_message_search`;
        assert.deepEqual(yield* threadIds("検索"), [threadId]);
        assert.deepEqual(yield* threadIds("fts"), [threadId]);
      }),
  );
});

it.layer(layerTest)("ThreadSearch.searchOlderSettled", (it) => {
  it.effect("returns older settled title matches in scope, then older message hits", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:kestrel");
      const other = ProjectId.make("project:kestrel-other");
      yield* createProject(project);
      yield* createProject(other);
      const id = (name: string) => ThreadId.make(`thread:kestrel-${name}`);
      const old = at(10);
      yield* Effect.forEach(
        [
          thread(id("old"), project, { title: "Kestrel nest", settledAt: old }),
          thread(id("recent"), project, { title: "Kestrel nest", settledAt: at(50) }),
          thread(id("open"), project, { title: "Kestrel nest" }),
          thread(id("child"), project, { title: "Kestrel nest", subagentOf: id("old") }),
          thread(id("workflow-step"), project, {
            title: "Kestrel nest",
            settledAt: old,
            workflowStep: true,
          }),
          thread(id("delegated"), project, {
            title: "Kestrel nest",
            settledAt: old,
            delegated: true,
          }),
          thread(id("elsewhere"), other, { title: "Kestrel nest", settledAt: old }),
          thread(id("note"), project, { title: "Unrelated", settledAt: old }),
          thread(id("workflow-note"), project, {
            title: "Unrelated",
            settledAt: old,
            workflowStep: true,
          }),
          thread(id("delegated-note"), project, {
            title: "Unrelated",
            settledAt: old,
            delegated: true,
          }),
          thread(id("new-note"), project, { title: "Unrelated", settledAt: at(50) }),
          thread(id("archived"), project, {
            title: "Kestrel nest",
            settledAt: old,
            archivedAt: old,
          }),
          thread(id("archived-note"), project, {
            title: "Unrelated",
            settledAt: old,
            archivedAt: old,
          }),
        ],
        projections.apply,
        { discard: true },
      );
      const before = DateTime.formatIso(at(30));
      const messageThreadIds = [
        id("new-note"),
        id("note"),
        id("workflow-note"),
        id("delegated-note"),
        id("archived-note"),
        id("old"),
      ];
      assert.sameMembers(
        [
          ...(yield* search.searchOlderSettled({ query: "kestrel", before, messageThreadIds }))
            .threadIds,
        ],
        [id("old"), id("elsewhere"), id("note")],
      );
      // The scope applies to titles and message hits; message hits follow the titles in order.
      assert.deepEqual(
        (yield* search.searchOlderSettled({
          query: "kestrel",
          before,
          projectIds: [project],
          messageThreadIds: [id("elsewhere"), ...messageThreadIds],
        })).threadIds,
        [id("old"), id("note")],
      );
      // A palette also matches the environment's name.
      assert.include(
        (yield* search.searchOlderSettled({
          query: "laptop unrelated",
          before,
          environmentLabel: "Laptop",
          messageThreadIds: [],
        })).threadIds,
        id("note"),
      );
    }),
  );

  it.effect("matches the branch and linked pull requests, like the palette", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:heron");
      yield* createProject(project);
      const pullRequest = (number: number): ThreadLinkedPullRequest => ({
        projectId: project,
        repository: "acme/heron",
        number,
        url: `https://github.com/acme/heron/pull/${number}`,
      });
      const branch = ThreadId.make("thread:heron-branch");
      const linked = ThreadId.make("thread:heron-linked");
      yield* Effect.forEach(
        [
          thread(branch, project, {
            title: "Heron",
            settledAt: at(10),
            branchPullRequest: pullRequest(4101),
          }),
          thread(linked, project, {
            title: "Heron",
            settledAt: at(10),
            linkedPullRequest: pullRequest(4202),
          }),
        ],
        projections.apply,
        { discard: true },
      );
      const find = (query: string) =>
        search.searchOlderSettled({
          query,
          before: DateTime.formatIso(at(30)),
          messageThreadIds: [],
        });
      assert.deepEqual((yield* find("#4101")).threadIds, [branch]);
      assert.deepEqual((yield* find("acme/heron#4202")).threadIds, [linked]);
    }),
  );
});

it.layer(layerTest)("ThreadSearch.searchThreadsWithOlderSettledRows", (it) => {
  it.effect("adds older settled rows to message hits, or alone for titles only", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:plover");
      yield* createProject(project);
      const old = ThreadId.make("thread:plover-old");
      const recent = ThreadId.make("thread:plover-recent");
      yield* Effect.forEach(
        [
          thread(old, project, { title: "Plover nest", settledAt: at(10) }),
          thread(recent, project, { title: "Plover nest", settledAt: at(50) }),
          message(recent, "plover-note", "user", "a plover note", { minute: 2 }),
        ],
        projections.apply,
        { discard: true },
      );
      const run = (request: Pick<OrchestrationV2SearchThreadsInput, "titlesOnly" | "cursor">) =>
        ThreadSearch.searchThreadsWithOlderSettledRows({
          request: { query: "plover", olderSettledBefore: DateTime.formatIso(at(30)), ...request },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }),
          latestSequence: Effect.succeed(7),
        });
      const withMessages = yield* run({});
      assert.deepEqual(
        withMessages.matches.map((match) => match.threadId),
        [recent],
      );
      assert.equal(withMessages.snapshotSequence, 7);
      assert.deepEqual(
        withMessages.threads?.map((row) => row.id),
        [old],
      );
      const titles = yield* run({ titlesOnly: true });
      assert.deepEqual(titles.matches, []);
      assert.deepEqual(
        titles.threads?.map((row) => row.id),
        [old],
      );
      for (let i = 0; i < 16; i++) {
        yield* projections.apply(
          thread(ThreadId.make(`plover-${i}`), project, {
            title: `Plover ${i}`,
            settledAt: at(10),
          }),
        );
      }
      const first = yield* run({});
      assert.isTrue(first.incomplete);
      const second = yield* run({ cursor: first.nextCursor! });
      assert.isUndefined(second.nextCursor);
      assert.equal(new Set([...first.threads!, ...second.threads!].map((row) => row.id)).size, 17);
      // Without the cut it is the plain message search.
      assert.isUndefined(
        (yield* ThreadSearch.searchThreadsWithOlderSettledRows({
          request: { query: "plover" },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }),
          latestSequence: Effect.succeed(7),
        })).threads,
      );
    }),
  );

  it.effect(
    "filters message hits by projectIds before ranking and capping so another project cannot crowd them out",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;
        const projectA = ProjectId.make("project:kittiwake-a");
        const projectB = ProjectId.make("project:kittiwake-b");
        yield* createProject(projectA);
        yield* createProject(projectB);
        const matchInB = ThreadId.make("thread:kittiwake-b");
        yield* Effect.forEach(
          [
            thread(matchInB, projectB, { title: "Unrelated B", settledAt: at(5) }),
            message(matchInB, "kittiwake-b-msg", "assistant", "mentions kittiwake once", {
              minute: 1,
            }),
            ...Array.from({ length: 25 }, (_, index) => {
              const id = ThreadId.make(`thread:kittiwake-a-${index}`);
              return [
                thread(id, projectA, { title: `Unrelated A ${index}` }),
                message(id, `kittiwake-a-${index}-1`, "user", "kittiwake report", {
                  minute: 10 + index,
                }),
                message(id, `kittiwake-a-${index}-2`, "user", "kittiwake follow-up", {
                  minute: 40 + index,
                }),
              ];
            }).flat(),
          ],
          projections.apply,
          { discard: true },
        );

        const run = (request: {
          readonly projectIds?: ReadonlyArray<ProjectId>;
          readonly olderSettledBefore?: string;
        }) =>
          ThreadSearch.searchThreadsWithOlderSettledRows({
            request: { query: "kittiwake", limit: 25, ...request },
            search: search.search,
            searchOlderSettled: search.searchOlderSettled,
            sql,
            readThreads: (threadIds) =>
              projections.readShellSnapshot({ location: "active", threadIds }),
            latestSequence: Effect.succeed(9),
          });

        // Baseline: globally, Project A's 25 stronger matches fill the entire limit of 25.
        const globalHits = yield* run({});
        assert.lengthOf(globalHits.matches, 25);
        assert.notInclude(
          globalHits.matches.map((match) => match.threadId),
          matchInB,
        );

        // Scoped to Project B: message search filters by projectIds before ranking and LIMIT.
        const scoped = yield* run({ projectIds: [projectB] });
        assert.deepEqual(
          scoped.matches.map((match) => match.threadId),
          [matchInB],
        );

        // Scoped with olderSettledBefore also carries the matching older settled shell from Project B.
        const scopedWithOlder = yield* run({
          projectIds: [projectB],
          olderSettledBefore: DateTime.formatIso(at(30)),
        });
        assert.deepEqual(
          scopedWithOlder.matches.map((match) => match.threadId),
          [matchInB],
        );
        assert.deepEqual(
          scopedWithOlder.threads?.map((row) => row.id),
          [matchInB],
        );
      }),
  );

  it.effect(
    "excludes workflowStep and delegatedFrom hidden threads before message search ranking and limit",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const project = ProjectId.make("project:hidden-ranking");
        yield* createProject(project);

        const visibleThread = ThreadId.make("thread:visible-target");
        yield* projections.apply(thread(visibleThread, project, { title: "Normal thread" }));
        yield* projections.apply(
          message(visibleThread, "msg-visible", "user", "mentions puffin once", { minute: 1 }),
        );

        // 25 stronger matches inside hidden workflowStep / delegatedFrom threads in the same project.
        for (let idx = 0; idx < 25; idx += 1) {
          const hiddenId = ThreadId.make(`thread:hidden-rank-${idx}`);
          yield* projections.apply(
            thread(
              hiddenId,
              project,
              idx % 2 === 0
                ? { title: `Hidden ${idx}`, workflowStep: true }
                : { title: `Hidden ${idx}`, delegated: true },
            ),
          );
          yield* projections.apply(
            message(hiddenId, `msg-hidden-${idx}`, "user", "puffin puffin puffin", {
              minute: 10 + idx,
            }),
          );
        }

        const result = yield* search.search({
          query: "puffin",
          limit: 25,
          projectIds: [project],
        });
        assert.deepEqual(
          result.matches.map((match) => match.threadId),
          [visibleThread],
        );
      }),
  );
});

it.layer(layerTest)("ThreadSearch.searchThreads", (it) => {
  it.effect("keeps room for a message-only thread behind many titled ones", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:petrel");
      yield* createProject(project);
      const messageOnly = ThreadId.make("thread:petrel-message");
      yield* Effect.forEach(
        [
          thread(messageOnly, project),
          // The oldest message, so a cut taken before titles drop would lose it.
          message(messageOnly, "petrel-old", "user", "a petrel note", { minute: 1 }),
          ...Array.from({ length: 50 }, (_, index) => {
            const id = ThreadId.make(`thread:petrel-${index}`);
            return [
              thread(id, project, { title: `Petrel ${index}` }),
              message(id, `petrel-${index}`, "user", "petrel again", { minute: 2 }),
            ];
          }).flat(),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.searchThreads({ query: "petrel", limit: 5 });
      assert.include(
        matches.map((match) => match.threadId),
        messageOnly,
      );
    }),
  );

  it.effect("leaves a wave seat's siblings out before it ranks, limits and pages", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const projectId = ProjectId.make("project:wave-search");
      yield* createProject(projectId);
      const dispatcher = ThreadId.make("thread:wave-dispatcher");
      const sibling = ThreadId.make("thread:wave-sibling");
      const titledFork = ThreadId.make("thread:wave-titled-fork");
      const messageFork = ThreadId.make("thread:wave-message-fork");
      const others = [1, 2].map((index) => ThreadId.make(`thread:wave-other-${index}`));
      yield* Effect.forEach(
        [
          thread(dispatcher, projectId, { title: "Dispatcher" }),
          thread(sibling, projectId, { subagentOf: dispatcher }),
          thread(titledFork, projectId, { forkOf: sibling, title: "Dunlin" }),
          // A fork of a fork is still the sibling's work.
          thread(messageFork, projectId, { forkOf: titledFork, title: "Fork" }),
          ...others.flatMap((id, index) => [
            thread(id, projectId, { title: "Unrelated" }),
            message(id, `dunlin-other-${index}`, "user", "a dunlin note", { minute: index + 1 }),
          ]),
          message(messageFork, "dunlin-fork", "user", "dunlin dunlin", { minute: 8 }),
          message(dispatcher, "message:wave:w:final", "user", "dunlin sibling result", {
            minute: 9,
          }),
        ],
        projections.apply,
        { discard: true },
      );
      const request = { query: "dunlin", projectId };
      const threadIds = (result: {
        readonly matches: ReadonlyArray<ThreadSearch.ThreadSearchHit>;
      }) => result.matches.map((match) => match.threadId);
      assert.sameMembers(threadIds(yield* search.searchThreads(request)), [
        dispatcher,
        titledFork,
        messageFork,
        ...others,
      ]);
      const hidden = { threadIds: [sibling], messagePrefixes: ["message:wave:w:"] };
      const all = yield* search.searchThreads({ ...request, hidden });
      assert.sameMembers(threadIds(all), others);
      assert.isUndefined(all.nextCursor);
      const first = yield* search.searchThreads({ ...request, hidden, limit: 1 });
      const second = yield* search.searchThreads({
        ...request,
        hidden,
        limit: 1,
        cursor: first.nextCursor!,
      });
      assert.deepEqual([...first.matches, ...second.matches], all.matches);
      assert.isUndefined(second.nextCursor);
      // Another wave's notice in the same thread stays visible.
      assert.include(
        threadIds(
          yield* search.searchThreads({
            ...request,
            hidden: { threadIds: [], messagePrefixes: ["message:wave:w2:"] },
          }),
        ),
        dispatcher,
      );
    }),
  );

  it.effect("leaves titled threads out before the hit limit", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:hit-limit");
      const messageOnly = ThreadId.make("thread:grebe-message");
      const titled = ThreadId.make("thread:grebe-titled");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(messageOnly, project, { title: "Unrelated" }),
          message(messageOnly, "grebe-old", "user", "a grebe note", { minute: 1 }),
          thread(titled, project, { title: "Grebe" }),
        ],
        projections.apply,
        { discard: true },
      );
      // Newer hits than one read holds, all in the titled thread.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT 'grebe-titled-' || i, ${titled}, 'assistant', 0, ${DateTime.formatIso(at(5))},
          ${DateTime.formatIso(at(5))}, json_object('text', 'grebe again')
        FROM n
      `;
      const { matches } = yield* search.searchThreads({ query: "grebe", limit: 5 });
      assert.include(
        matches.map((match) => match.threadId),
        messageOnly,
      );
    }),
  );

  it.effect("ranks title matches like the palette, then message matches, within one project", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:titles");
      const otherProject = ProjectId.make("project:titles-other");
      yield* createProject(project);
      yield* createProject(otherProject);
      const wordStart = ThreadId.make("thread:word-start");
      const midWord = ThreadId.make("thread:mid-word");
      const messageOnly = ThreadId.make("thread:message-only");
      const elsewhere = ThreadId.make("thread:elsewhere");
      yield* Effect.forEach(
        [
          thread(midWord, project, { title: "Fix oauth redirect" }),
          thread(wordStart, project, { title: "Clean up auth tokens" }),
          thread(messageOnly, project, { title: "Unrelated" }),
          message(messageOnly, "message-only", "user", "the auth flow broke again"),
          thread(elsewhere, otherProject, { title: "Auth everywhere" }),
        ],
        projections.apply,
        { discard: true },
      );

      // Stronger message hits in another project must not use up this project's limit.
      yield* Effect.forEach(
        Array.from({ length: 55 }, (_, index) => {
          const busy = ThreadId.make(`thread:elsewhere-${index}`);
          return [
            thread(busy, otherProject),
            message(busy, `elsewhere-${index}`, "user", "auth auth auth"),
          ];
        }).flat(),
        projections.apply,
        { discard: true },
      );
      const result = yield* search.searchThreads({ query: "auth", projectId: project, limit: 3 });
      assert.deepEqual(
        result.matches.map((match) => [match.threadId, match.source]),
        [
          [wordStart, "title"],
          [midWord, "title"],
          [messageOnly, "user"],
        ],
      );
      const one = yield* search.searchThreads({ query: "auth", projectId: project, limit: 1 });
      const two = yield* search.searchThreads({
        query: "auth",
        projectId: project,
        limit: 1,
        cursor: one.nextCursor!,
      });
      const three = yield* search.searchThreads({
        query: "auth",
        projectId: project,
        limit: 1,
        cursor: two.nextCursor!,
      });
      assert.deepEqual([...one.matches, ...two.matches, ...three.matches], result.matches);
      assert.isUndefined(three.nextCursor);
      // With one slot, an exact title keeps it.
      assert.deepEqual(
        (yield* search.searchThreads({ query: "auth", projectId: project, limit: 1 })).matches.map(
          (match) => match.threadId,
        ),
        [wordStart],
      );
      // Exact matching finds nothing, so one typo is forgiven.
      assert.deepEqual(
        (yield* search.searchThreads({ query: "tokesn", projectId: project })).matches.map(
          (match) => match.title,
        ),
        ["Clean up auth tokens"],
      );
    }),
  );
});

it.effect("starts snippets a few words before the match so one line shows it", () =>
  Effect.sync(() => {
    const snippet = (text: string, word: string) =>
      ThreadSearch.buildSearchSnippet(text, text.indexOf(word));
    const long = `${"lead ".repeat(60)}the NEEDLE sits here ${"tail ".repeat(60)}`;
    const cut = snippet(long, "NEEDLE");
    assert.isAtMost(cut.length, 240);
    assert.match(cut, /^…(lead ){2,4}the NEEDLE sits here/);
    assert.isTrue(cut.endsWith("…"));
    // Whitespace collapses only in the shown part, so the offset still lands.
    assert.match(snippet(`${"word\n\n  ".repeat(60)}un café`, "café"), /un café$/);
    // A cut never splits an emoji's surrogate pair.
    assert.notMatch(
      snippet(`x${"🚀".repeat(200)}needle`, "needle"),
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
    );
    assert.equal(snippet(`needle${" ".repeat(473)}🚀 tail`, "needle"), "needle 🚀…");
    // Emphasis and code marks go, as the thread shows the text.
    assert.equal(
      ThreadSearch.buildSearchSnippet("Use **bold** and `code` here", 0),
      "Use bold and code here",
    );
    assert.equal(ThreadSearch.buildSearchSnippet("Call __init__ first", 0), "Call __init__ first");
    // Short text still moves a late match into view.
    assert.equal(snippet(`${"word ".repeat(20)}needle`, "needle"), "…word word word word needle");
  }),
);

it.effect("searches on the reader worker while the writer is busy", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-search-" });
    const layerFile = Layer.mergeAll(
      ThreadSearch.layer,
      ProjectionStore.layer,
      ProjectStore.layer,
    ).pipe(
      Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"))),
      Layer.provide(NodeServices.layer),
    );

    yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:search-reader");
      const threadId = ThreadId.make("thread:reader");
      yield* createProject(project);
      yield* Effect.forEach(
        [thread(threadId, project), message(threadId, "reader", "user", "needle on the reader")],
        projections.apply,
        { discard: true },
      );

      const writerHeld = yield* Deferred.make<void>();
      const releaseWriter = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(writerHeld, undefined).pipe(
            Effect.andThen(Deferred.await(releaseWriter)),
          ),
        ),
      );
      yield* Deferred.await(writerHeld);
      const result = yield* search.search({ query: "needle" });
      yield* Deferred.succeed(releaseWriter, undefined);
      yield* Fiber.join(writer);

      assert.deepEqual(
        result.matches.map((match) => match.threadId),
        [threadId],
      );
    }).pipe(Effect.provide(layerFile));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.layer(layerTest)("MCP extended history search", (it) => {
  it.effect(
    "filters local lineage and visibility before FTS and short scans, then merges corpora",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const project = ProjectId.make("extended-project");
        const environmentId = EnvironmentId.make("local");
        const id = (name: string) => ThreadId.make(`extended-${name}`);
        const parent = id("parent");
        const child = id("child");
        const grandchild = id("grandchild");
        const sibling = id("sibling");
        const unrelated = id("unrelated");
        const archived = id("archived");
        const foreign = id("foreign");
        const fork = id("fork");
        const run = RunId.make("origin-run");
        const stem = "保留 needle";
        const args = { projectId: project, environmentId, callerThreadId: child };
        const activity = (threadId: ThreadId, item: string, runId: RunId | null = null) =>
          projections.apply({
            id: EventId.make(item),
            type: "turn-item.updated",
            threadId,
            occurredAt: at(2),
            payload: turnItemFixture({
              id: TurnItemId.make(item),
              threadId,
              runId,
              nodeId: null,
              ordinal: 1,
              status: "completed",
              title: "private title",
              startedAt: at(1),
              completedAt: at(2),
              updatedAt: at(2),
              type: "file_change",
              fileName: `${stem} ${item}.ts`,
              diffStr: "private diff",
            }),
          });
        yield* createProject(project);
        for (const event of [
          thread(parent, project),
          thread(child, project, { subagentOf: parent }),
          thread(grandchild, project, { subagentOf: child }),
          thread(sibling, project, { subagentOf: parent }),
          thread(unrelated, project, { title: stem }),
          thread(archived, project, { subagentOf: child, archivedAt: at(2) }),
          thread(foreign, project, { subagentOf: child, delegated: true }),
          thread(fork, project, { forkRun: { threadId: parent, runId: run } }),
        ])
          yield* projections.apply(event);

        yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${run}, ${parent}, 1, 'codex', 'completed', '2026-09-27', '{}'),
          ('rolled', ${child}, 1, 'codex', 'rolled_back', '2026-09-27', '{}'),
          ('queued', ${child}, 2, 'codex', 'queued', '2026-09-27', '{}'),
          ('cancelled', ${child}, 3, 'codex', 'cancelled', '2026-09-27', '{"startedAt":null}')
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json)
        VALUES ('origin', ${parent}, ${run}, 'node', 'codex', ${child}, 'app_owned', 'completed', '2026-09-27', '{}')
      `;
        for (const event of [
          message(parent, "legacy", "user", `${stem} legacy`, { runId: run }),
          message(child, "child", "assistant", `${stem} child`),
          message(grandchild, "async-answer:grandchild", "user", `${stem} grandchild`),
          message(sibling, "sibling", "assistant", `${stem} sibling`, { minute: 5 }),
          message(archived, "archived", "assistant", `${stem} archived`),
          message(foreign, "foreign", "assistant", `${stem} foreign`, { minute: 5 }),
          message(unrelated, "unrelated", "user", `${stem} unrelated`, { minute: 5 }),
          message(child, "rolled", "assistant", stem, { runId: RunId.make("rolled"), minute: 5 }),
          message(child, "queued", "user", stem, { runId: RunId.make("queued"), minute: 5 }),
          message(child, "cancelled", "user", stem, { runId: RunId.make("cancelled"), minute: 5 }),
        ])
          yield* projections.apply(event);
        yield* activity(child, "child-file");
        yield* activity(sibling, "a-sibling-file");
        yield* activity(parent, "parent-file", run);
        yield* activity(child, "a-rolled-file", RunId.make("rolled"));

        for (const query of ["needle", "保留"]) {
          const result = yield* search.searchExtended({
            ...args,
            query,
            scope: "subagents",
            limit: 2,
          });
          assert.equal(result.backfillIncomplete, true);
          assert.deepEqual(
            result.matches.map((match) => match.threadId),
            [grandchild, child],
          );
          assert.deepEqual(
            (yield* search.searchExtended({ ...args, query, scope: "activity", limit: 1 })).matches,
            [
              {
                source: "activity",
                activityKind: "file_change",
                threadId: child,
                projectId: project,
                title: child,
                snippet: `${stem} child-file.ts`,
                turnItemId: TurnItemId.make("child-file"),
              },
            ],
          );
          const all = yield* search.searchExtended({ ...args, query, scope: "all" });
          assert.isTrue(
            all.matches.every((match) => match.threadId === child || match.threadId === grandchild),
          );
        }
        yield* runExtendedSearchBackfill();
        const owner = {
          ...args,
          callerThreadId: null,
          scope: "activity" as const,
          query: "parent-file",
        };
        // /clear rotates the provider's native conversation without deleting app-thread history.
        const providerThreadId = ProviderThreadId.make("provider:clear");
        const driver = ProviderDriverKind.make("claudeAgent");
        for (const nativeId of ["before-clear", "after-clear"]) {
          yield* projections.apply({
            id: EventId.make(nativeId),
            type: "provider-thread.updated",
            threadId: parent,
            providerInstanceId,
            occurredAt: at(3),
            payload: providerThreadFixture({
              id: providerThreadId,
              driver,
              providerInstanceId,
              appThreadId: parent,
              nativeThreadRef: { driver, nativeId, strength: "strong" },
              status: "active",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              createdAt: at(1),
              updatedAt: at(3),
            }),
          });
        }
        const canonical = yield* search.searchExtended(owner);
        assert.isUndefined(canonical.backfillIncomplete);
        assert.deepEqual(
          canonical.matches.map((match) => match.threadId),
          [parent],
        );
        const all = yield* search.searchExtended({
          ...args,
          callerThreadId: parent,
          query: "needle",
          scope: "all",
          limit: 3,
        });
        assert.deepEqual(
          all.matches.map((match) => match.source),
          ["user", "activity", "subagent"],
        );
        const complete = yield* search.searchExtended({
          ...args,
          callerThreadId: parent,
          query: "needle",
          scope: "all",
        });
        assert.isTrue(all.incomplete);
        const more = yield* search.searchExtended({
          ...args,
          callerThreadId: parent,
          query: "needle",
          scope: "all",
          cursor: all.nextCursor!,
        });
        assert.deepEqual([...all.matches, ...more.matches], complete.matches);
        assert.isUndefined(more.nextCursor);
        const shortAll = yield* search.searchExtended({
          ...args,
          callerThreadId: parent,
          query: "保留",
          scope: "all",
          limit: 3,
        });
        assert.deepEqual(
          shortAll.matches.map((match) => match.source),
          ["user", "activity", "subagent"],
        );
        yield* sql`UPDATE orchestration_v2_extended_search_backfill SET needs_reset = 1`;
        const fallback = yield* search.searchExtended({
          ...args,
          callerThreadId: parent,
          query: "needle",
          scope: "all",
          limit: 3,
        });
        assert.equal(fallback.backfillIncomplete, true);
        assert.deepEqual(
          fallback.matches.map((match) => match.threadId),
          [parent],
        );
        yield* runExtendedSearchBackfill();
        const archivedMatches = yield* search.searchExtended({
          ...args,
          query: "needle",
          scope: "subagents",
          includeArchived: true,
        });
        assert.include(
          archivedMatches.matches.map((match) => match.threadId),
          archived,
        );

        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'rolled_back' WHERE run_id = ${run}`;
        assert.deepEqual(
          (yield* search.searchExtended({ ...args, query: "needle", scope: "subagents" })).matches,
          [],
        );
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${run}`;
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-09-27' WHERE thread_id = ${parent}`;
        assert.deepEqual((yield* search.searchExtended(owner)).matches, []);
        assert.deepEqual(
          (yield* search.searchExtended({ ...args, query: "needle", scope: "subagents" })).matches,
          [],
        );
      }),
  );

  it.effect("checks cancelled-run message delivery before limiting subagent results", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("cancelled-delivery");
      const parent = ThreadId.make("delivery-parent");
      const child = ThreadId.make("delivery-child");
      const runId = RunId.make("started-then-cancelled");
      yield* createProject(project);
      yield* projections.apply(thread(parent, project));
      yield* projections.apply(thread(child, project, { subagentOf: parent }));
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${runId}, ${child}, 1, 'codex', 'cancelled', ${DateTime.formatIso(at(1))},
          json_object('startedAt', ${DateTime.formatIso(at(1))}))
      `;
      yield* projections.apply(
        message(child, "delivered", "assistant", "recovery details", { runId }),
      );
      yield* projections.apply(
        message(child, "undelivered", "assistant", "recovery details", { runId, minute: 2 }),
      );
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('delivery-item', ${child}, ${runId}, 1, 'assistant_message', 'completed',
          ${DateTime.formatIso(at(1))}, '{"messageId":"delivered"}')
      `;
      for (const limit of [1, 2]) {
        const result = yield* search.searchExtended({
          environmentId: EnvironmentId.make("local"),
          callerThreadId: child,
          projectId: project,
          scope: "subagents",
          query: "recovery",
          limit,
        });
        assert.deepEqual(
          result.matches.map((hit) => hit.source === "subagent" && hit.messageId),
          [MessageId.make("delivered")],
        );
      }
    }),
  );

  it.effect("searches root titles with absent and explicitly null delegation", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("root-candidates");
      const absent = ThreadId.make("absent-delegation");
      const explicitNull = ThreadId.make("null-delegation");
      yield* createProject(project);
      yield* projections.apply(thread(absent, project, { title: "Root Audit Alpha" }));
      yield* projections.apply(thread(explicitNull, project, { title: "Root Audit Beta" }));
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.delegatedFrom', NULL)
        WHERE thread_id = ${explicitNull}
      `;
      const result = yield* search.searchExtended({
        environmentId: EnvironmentId.make("local"),
        callerThreadId: null,
        projectId: project,
        scope: "all",
        query: "root audit",
      });
      assert.sameMembers(
        result.matches.map((hit) => hit.threadId),
        [absent, explicitNull],
      );
      assert.isTrue(result.matches.every((hit) => hit.source === "title"));
    }),
  );

  it.effect("pages through non-phrase and tied candidates and uses the exact match offset", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("phrase-page");
      const parent = ThreadId.make("phrase-parent");
      const child = ThreadId.make("phrase-child");
      const lead = "Long introduction. ".repeat(32);
      const text = `${lead}release notes`;
      yield* createProject(project);
      yield* projections.apply(thread(parent, project));
      yield* projections.apply(thread(child, project, { subagentOf: parent }));
      yield* projections.apply(message(child, "older-phrase", "assistant", text));
      yield* projections.apply(
        message(child, "newer-reordered", "assistant", "notes before release", { minute: 2 }),
      );
      for (let index = 0; index < 32; index++) {
        yield* projections.apply(
          message(child, `newer-separated-${index}`, "assistant", "release before notes", {
            minute: 2,
          }),
        );
      }
      const result = yield* search.searchExtended({
        environmentId: EnvironmentId.make("local"),
        callerThreadId: child,
        projectId: project,
        scope: "subagents",
        query: '"release notes"',
        limit: 1,
      });
      assert.deepInclude(result.matches[0], {
        messageId: MessageId.make("older-phrase"),
        snippet: ThreadSearch.buildSearchSnippet(text, lead.length),
      });
      assert.lengthOf(result.matches, 1);
    }),
  );

  it.effect("reads only the searched threads' rows, through their index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const planOf = (query: Statement.Statement<unknown>) =>
        sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN ${query}`.pipe(
          Effect.map((rows) => rows.map(({ detail }) => detail)),
        );
      for (const { table, index } of extendedSearchSources) {
        const candidates = yield* planOf(
          ThreadSearch.extendedCandidatesQuery(sql, { table, threadIds: "[]", through: 50_000 }),
        );
        assert.isTrue(
          candidates.some((detail) =>
            /^SEARCH hits USING COVERING INDEX \S+ \(thread_id=\?/u.test(detail),
          ),
          candidates.join("\n"),
        );
        for (const match of ['"needle"', ""]) {
          const window = yield* planOf(
            sql`SELECT hits.payload_json FROM ${sql(table)} AS hits
              WHERE ${ThreadSearch.extendedWindowCondition(sql, { index, match, ids: [9, 5] })}`,
          );
          assert.isTrue(
            window.includes("SEARCH hits USING INTEGER PRIMARY KEY (rowid=?)"),
            window.join("\n"),
          );
        }
      }
    }),
  );

  it.effect("finds a thread's matches behind other threads' rows and its own unmatched rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("extended-window");
      const [parent, child, sibling] = ["parent", "child", "sibling"].map((name) =>
        ThreadId.make(`window-${name}`),
      ) as [ThreadId, ThreadId, ThreadId];
      yield* createProject(project);
      yield* projections.apply(thread(parent, project));
      yield* projections.apply(thread(child, project, { subagentOf: parent }));
      yield* projections.apply(thread(sibling, project, { subagentOf: parent }));
      const rows = (threadId: ThreadId, prefix: string, count: number, text: string | null) => sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, extended_search_text)
        SELECT ${prefix} || printf('%05d', i), ${threadId}, i, 'file_change', 'completed',
          '2026-09-27', '{}', ${text}
        FROM n
      `;
      const find = (
        query: string,
        limit: number,
        cursor?: OrchestrationSearchThreadsInput["cursor"],
      ) =>
        search.searchExtended({
          environmentId: EnvironmentId.make("local"),
          callerThreadId: child,
          projectId: project,
          scope: "activity",
          query,
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        });
      const ids = (matches: ReadonlyArray<object>) =>
        matches.map((match) => ("turnItemId" in match ? String(match.turnItemId) : ""));

      yield* rows(child, "old", 60, "needle 保留");
      yield* rows(child, "own-noise", 4_500, null);
      yield* rows(sibling, "sibling", 9_000, "needle 保留");
      for (const query of ["needle", "保留"]) {
        const first = yield* find(query, 7);
        assert.lengthOf(first.matches, 7);
        const seen = ids(first.matches);
        let cursor = first.nextCursor;
        // A new match and a different limit leave the remaining pages of a cursor unchanged.
        yield* rows(child, `new-${query}`, 1, "needle 保留");
        for (let page = 0; cursor !== undefined; page++) {
          assert.isBelow(page, 10);
          const next = yield* find(query, page % 2 === 0 ? 20 : 9, cursor);
          assert.isAbove(next.matches.length, 0);
          seen.push(...ids(next.matches));
          cursor = next.nextCursor;
        }
        assert.lengthOf(new Set(seen), seen.length);
        assert.lengthOf(
          seen.filter((id) => id.startsWith("old")),
          60,
        );
        assert.isTrue(seen.every((id) => id.startsWith("old") || id.startsWith("new")));
      }
      const absent = yield* find("absent", 5);
      assert.isEmpty(absent.matches);
      assert.isUndefined(absent.nextCursor);

      // Past the work cap a page may be empty, but its cursor still reaches the older matches.
      yield* rows(child, "deep-noise", 40_000, null);
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id LIKE 'new-%'`;
      const capped = yield* find("needle", 100);
      assert.isEmpty(capped.matches);
      assert.isDefined(capped.nextCursor);
      assert.lengthOf((yield* find("needle", 100, capped.nextCursor)).matches, 60);
    }),
  );

  it.effect("searches only Markdown labels in extended FTS and snippets", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("extended-markdown");
      const parent = ThreadId.make("markdown-parent");
      const child = ThreadId.make("markdown-child");
      const markdown = `[Plainlabel](https://example.test/plaindestination/${"x".repeat(1200)}) [Titledlabel](https://example.test/titleddestination "hidden title") [file\\_name](https://example.test/(v1)/privatepath) ![Imagelabel](pic.png)`;
      yield* createProject(project);
      yield* projections.apply(thread(parent, project));
      yield* projections.apply(thread(child, project, { subagentOf: parent }));
      yield* projections.apply(message(child, "markdown-message", "assistant", markdown));
      yield* projections.apply({
        id: EventId.make("markdown-plan"),
        type: "turn-item.updated",
        threadId: child,
        occurredAt: at(1),
        payload: turnItemFixture({
          id: TurnItemId.make("markdown-plan"),
          threadId: child,
          runId: null,
          nodeId: null,
          ordinal: 1,
          status: "completed",
          startedAt: at(1),
          completedAt: at(1),
          updatedAt: at(1),
          type: "proposed_plan",
          planId: PlanId.make("markdown-plan"),
          markdown,
          streaming: false,
        }),
      });
      const query = (term: string, scope: "activity" | "subagents") =>
        search.searchExtended({
          environmentId: EnvironmentId.make("local"),
          callerThreadId: child,
          projectId: project,
          scope,
          query: term,
        });
      for (const scope of ["activity", "subagents"] as const) {
        for (const [label, expectedSnippet] of [
          ["plainlabel", "Plainlabel Titledlabel file_name Imagelabel"],
          ["titledlabel", "Plainlabel Titledlabel file_name Imagelabel"],
          ["file_name", "Plainlabel Titledlabel file_name Imagelabel"],
          ["imagelabel", "…Titledlabel file_name Imagelabel"],
        ] as const) {
          const result = yield* query(label, scope);
          assert.deepEqual(
            result.matches.map((hit) => hit.snippet),
            [expectedSnippet],
            `${scope} ${label}`,
          );
        }
        for (const destination of [
          "plaindestination",
          "titleddestination",
          "hidden title",
          "privatepath",
        ]) {
          assert.deepEqual((yield* query(destination, scope)).matches, []);
        }
      }
    }),
  );

  it.effect("reconciles existing message rows when thread classification changes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("extended-reconcile");
      const parent = ThreadId.make("reconcile-parent");
      const child = ThreadId.make("reconcile-child");
      yield* createProject(project);
      yield* sql.withTransaction(projections.apply(thread(parent, project)));
      yield* sql.withTransaction(projections.apply(thread(child, project)));
      yield* sql.withTransaction(
        projections.apply(message(child, "reconcile", "assistant", "needle\0safe")),
      );
      const hits = sql`SELECT rowid FROM orchestration_v2_subagent_message_search
        WHERE orchestration_v2_subagent_message_search MATCH '"needle safe"'`;
      assert.lengthOf(yield* hits, 0);
      yield* sql.withTransaction(projections.apply(thread(child, project, { subagentOf: parent })));
      assert.lengthOf(yield* hits, 1);
      yield* sql.withTransaction(projections.apply(thread(child, project)));
      assert.lengthOf(yield* hits, 0);
    }),
  );
});

it.effect.each([
  [5, 2],
  [2, 5],
] as const)("pages every match once when the limit changes from %i to %i", ([first, then]) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const search = yield* ThreadSearch.ThreadSearch;
    const project = ProjectId.make("project:mixed-pages");
    yield* createProject(project);
    const titled = Array.from({ length: 12 }, (_, index) =>
      ThreadId.make(`thread:titled-${index}`),
    );
    const mentioned = Array.from({ length: 9 }, (_, index) =>
      ThreadId.make(`thread:mentioned-${index}`),
    );
    yield* Effect.forEach(
      [
        ...titled.map((id) => thread(id, project, { title: `Plover ${id}` })),
        ...mentioned.flatMap((id) => [
          thread(id, project, { title: "Unrelated" }),
          message(id, `message:${id}`, "user", "a plover note"),
        ]),
      ],
      projections.apply,
      { discard: true },
    );
    const seen: Array<ThreadId> = [];
    let cursor: OrchestrationSearchThreadsInput["cursor"];
    let limit: number = first;
    do {
      const page = yield* search.searchThreads({
        query: "plover",
        limit,
        ...(cursor === undefined ? {} : { cursor }),
      });
      seen.push(...page.matches.map((match) => match.threadId));
      cursor = page.nextCursor ?? undefined;
      limit = then;
    } while (cursor !== undefined && seen.length <= 21);
    assert.deepEqual(seen.toSorted(), [...titled, ...mentioned].toSorted());
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves out an unreadable thread and still finds every other one", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const search = yield* ThreadSearch.ThreadSearch;
    const project = ProjectId.make("project:unreadable");
    yield* createProject(project);
    const readable = ThreadId.make("thread:readable");
    const unreadable = ThreadId.make("thread:unreadable");
    yield* Effect.forEach(
      [readable, unreadable].flatMap((id) => [
        thread(id, project),
        message(id, `message:${id}`, "user", "dunlin 漢字 note"),
      ]),
      projections.apply,
      { discard: true },
    );
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{not json'
      WHERE thread_id = ${unreadable}`;
    // The indexed search, the scan a two-character word falls back to, and the titles.
    for (const query of ["dunlin", "漢字", "readable"]) {
      const { matches } = yield* search.searchThreads({ query });
      assert.deepEqual(
        matches.map((match) => match.threadId),
        [readable],
        query,
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ends when threads name each other as their parent", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const search = yield* ThreadSearch.ThreadSearch;
    const project = ProjectId.make("project:cycle");
    yield* createProject(project);
    const root = ThreadId.make("thread:cycle-root");
    const child = ThreadId.make("thread:cycle-child");
    yield* projections.apply(thread(root, project, { forkOf: child }));
    yield* projections.apply(thread(child, project, { subagentOf: root }));
    yield* projections.apply(message(child, "cycle", "assistant", "turnstone report"));
    const { matches } = yield* search.searchExtended({
      environmentId: EnvironmentId.make("local"),
      callerThreadId: root,
      projectId: project,
      scope: "subagents",
      query: "turnstone",
    });
    assert.deepEqual(
      matches.map((match) => match.threadId),
      [child],
    );
  }).pipe(Effect.provide(layerTest)),
);
