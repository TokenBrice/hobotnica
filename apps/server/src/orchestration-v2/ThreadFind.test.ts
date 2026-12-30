import { assert, it, describe } from "@effect/vitest";
import { searchableMessageSegments } from "@hobotnica/shared/threadFindText";
import {
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadHistoryPage,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as EventStore from "./EventStore.ts";
import * as EventStoreTestkit from "./EventStore.testkit.ts";
import {
  encodeThreadHistoryCursor,
  selectHistoryPageFromCursor,
  THREAD_HISTORY_PAGE_POLICY,
} from "./threadHistoryPaging.ts";
import { projectTurnItemForWire } from "./WireProjection.ts";
import {
  events as testEvents,
  messageFixture,
  runFixture,
  threadFixture,
} from "./testkit/OrchestrationBuilders.ts";

vi.mock("@hobotnica/shared/threadFindText", { spy: true });

const layerTest = Layer.mergeAll(
  EventStoreTestkit.layer,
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
  overrides: { readonly archivedAt?: DateTime.Utc; readonly deletedAt?: DateTime.Utc } = {},
): OrchestrationV2DomainEvent =>
  testEvents.threadCreated({
    id: `created:${threadId}`,
    providerInstanceId,
    occurredAt: at(0),
    payload: threadFixture({
      id: threadId,
      projectId,
      title: threadId,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      createdAt: at(0),
      archivedAt: overrides.archivedAt ?? null,
      deletedAt: overrides.deletedAt ?? null,
    }),
  });

const threadId = ThreadId.make("thread:find");
const projectId = ProjectId.make("project:find");
const runId = RunId.make("run:find");

function item(
  id: string,
  ordinal: number,
  text: string,
  kind: "user_message" | "assistant_message" | "proposed_plan" = "assistant_message",
  owner = threadId,
): Extract<
  OrchestrationV2TurnItem,
  { type: "user_message" | "assistant_message" | "proposed_plan" }
> {
  const base = {
    id: TurnItemId.make(id),
    threadId: owner,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at(100 - ordinal),
    completedAt: at(100 - ordinal),
    updatedAt: at(1),
  };
  if (kind === "proposed_plan")
    return { ...base, type: kind, planId: PlanId.make(id), markdown: text, streaming: false };
  if (kind === "user_message")
    return {
      ...base,
      type: kind,
      messageId: MessageId.make(id),
      text,
      inputIntent: "turn_start",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    };
  return { ...base, type: kind, messageId: MessageId.make(id), text, streaming: false };
}

function run(
  owner = threadId,
  id = runId,
  ordinal = 1,
  status: OrchestrationV2Run["status"] = "completed",
): Extract<OrchestrationV2DomainEvent, { type: "run.created" }> {
  return testEvents.runCreated({
    id: `run:${owner}:${id}:${status}`,
    occurredAt: at(1),
    payload: runFixture({
      id,
      threadId: owner,
      ordinal,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-6" },
      userMessageId: MessageId.make("prompt"),
      status,
      requestedAt: at(1),
      startedAt: at(1),
      completedAt: at(2),
    }),
  });
}

const commit = Effect.fn("ThreadFindTest.commit")(function* (
  events: readonly OrchestrationV2DomainEvent[],
) {
  const store = yield* EventStore.EventStoreV2;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.append({ events });
  yield* Effect.forEach(events, projection.apply, { discard: true });
});
const putItems = (items: readonly OrchestrationV2TurnItem[], version = "initial") =>
  commit(
    items.map((payload) =>
      testEvents.turnItemUpdated({
        id: `${payload.threadId}:${payload.id}:${version}`,
        threadId: payload.threadId,
        occurredAt: at(1),
        payload,
      }),
    ),
  );
const setup = Effect.gen(function* () {
  yield* createProject(projectId);
  yield* commit([thread(threadId, projectId), run()]);
  return yield* ProjectionStore.ProjectionStoreV2;
});

const tracePayloadLoads = () => {
  let batches = 0;
  const tracer = Tracer.make({
    span(options) {
      if (options.name === "ThreadFind.load") batches++;
      return new Tracer.NativeSpan(options);
    },
  });
  return { tracer, batches: () => batches };
};

describe("V2 thread find", () => {
  it.effect.each(["rendered text", "source text"] as const)(
    "does not retain rendered snapshots over the %s budget",
    (limit) =>
      Effect.gen(function* () {
        const projection = yield* setup;
        yield* putItems(
          Array.from({ length: 65 }, (_, i) =>
            item(
              `message:${i}`,
              i,
              limit === "rendered text"
                ? "needle ".repeat(2500)
                : `needle ![image](data:image/png;base64,${"a".repeat(35000)})`,
            ),
          ),
        );
        const loads = tracePayloadLoads();
        const first = yield* projection
          .searchThread({ threadId, query: "needle" })
          .pipe(Effect.withTracer(loads.tracer));
        const initialBatches = loads.batches();
        const second = yield* projection
          .searchThread({ threadId, query: "need" })
          .pipe(Effect.withTracer(loads.tracer));
        assert.equal(second.totalMatches, first.totalMatches);
        assert.equal(loads.batches(), initialBatches * 2);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "shares delegated visibility across nested history, Find, timeline and media lookup",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const middle = ThreadId.make("thread:middle");
        const child = ThreadId.make("thread:delegated");
        const nested = ThreadId.make("thread:nested");
        const middleRun = RunId.make("run:middle");
        const childRun = RunId.make("run:delegated");
        const secretRef = `secret-ref:${"a".repeat(32)}`;
        const secretFile = `userdata/secrets/files/${"b".repeat(32)}`;
        const absoluteSecretFile = `/private/state/secrets/files/${"c".repeat(32)}`;
        const fork = (id: ThreadId) => {
          const created = thread(id, projectId);
          if (created.type !== "thread.created") throw new Error("Expected thread creation");
          return created;
        };
        const rootAssistant = item(
          "inherited-message",
          2,
          `ancestral memory ![capture](/work/sk-abcdefghijkl.png) ${secretRef}`,
          "assistant_message",
        );
        const prompt = item("inherited-prompt", 1, `Remember this ${secretFile}`, "user_message");
        if (prompt.type !== "user_message") throw new Error("Expected user prompt");
        yield* putItems([
          {
            ...prompt,
            attachments: [
              {
                type: "image",
                id: "secret-artifact",
                name: "secret.png",
                mimeType: "image/png",
                sizeBytes: 72,
              },
            ],
          },
          rootAssistant,
          {
            ...item("hidden-command", 3, ""),
            type: "command_execution",
            input: "command-sentinel",
            output: "stdout-sentinel",
          },
          {
            ...item("hidden-tool", 4, ""),
            type: "dynamic_tool",
            toolName: "tool-sentinel",
            input: {},
            output: { secret: "raw-tool-sentinel" },
          },
          {
            ...item("hidden-request", 5, ""),
            type: "user_input_request",
            requestId: RuntimeRequestId.make("request-sentinel"),
            questions: [],
          },
          {
            ...item("hidden-error", 6, ""),
            type: "error",
            failure: {
              message: "error-sentinel",
              class: "provider_error",
              code: null,
              retryable: null,
            },
          },
          {
            ...item("hidden-partial", 7, ""),
            text: "partial-sentinel",
            type: "assistant_message",
            messageId: MessageId.make("hidden-partial"),
            streaming: true,
          },
          {
            ...item("files", 8, ""),
            type: "file_change",
            fileName: absoluteSecretFile,
            diffStr: "diff-sentinel".repeat(20_000),
          },
        ]);
        const middleThread = fork(middle);
        const childThread = fork(child);
        const nestedThread = fork(nested);
        yield* commit([
          {
            ...middleThread,
            payload: { ...middleThread.payload, forkedFrom: { type: "run", threadId, runId } },
          },
          run(middle, middleRun),
          {
            ...childThread,
            forkSourceRunIds: [middleRun],
            payload: {
              ...childThread.payload,
              forkedFrom: { type: "node", nodeId: NodeId.make("delegation") },
              contextForkSource: { threadId: middle, runId: middleRun },
              lineage: {
                rootThreadId: threadId,
                parentThreadId: middle,
                relationshipToParent: "subagent",
              },
            },
          },
          run(child, childRun),
          {
            ...nestedThread,
            payload: {
              ...nestedThread.payload,
              forkedFrom: { type: "run", threadId: child, runId: childRun },
            },
          },
        ]);
        yield* putItems([
          {
            ...item(
              "plan",
              1,
              `middle memory ${secretRef} ${absoluteSecretFile}`,
              "proposed_plan",
              middle,
            ),
            runId: middleRun,
          },
          { ...item("child", 1, "local answer", "assistant_message", child), runId: childRun },
        ]);

        const options = { limit: 50, view: "activity" } as const;
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        const observe = <A>(statement: Statement.Statement<A>) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        };
        const bounded = yield* projection
          .getTimelinePage(nested, { ...options, limit: 1 })
          .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
        assert.deepEqual(
          bounded.items.map(({ sourceItemId }) => sourceItemId),
          ["inherited-prompt"],
        );
        const payloadReads = () =>
          statements.filter(
            ([query]) =>
              query.includes("AS payload_json") &&
              query.includes("FROM orchestration_v2_projection_turn_items item JOIN json_each"),
          );
        assert.deepEqual(
          payloadReads().flatMap(([, params]) => params),
          [JSON.stringify([{ threadId, id: "inherited-prompt", delegated: true }])],
        );
        const unboundedReads = () =>
          statements.filter(([query]) => query.includes("SELECT turn_item_id, payload_json"));
        assert.isEmpty(unboundedReads());
        statements.length = 0;
        const count = yield* projection
          .getTimelinePage(nested, { ...options, limit: 0 })
          .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
        assert.equal(count.totalItems, 6);
        assert.isEmpty(payloadReads());
        assert.isEmpty(unboundedReads());
        statements.length = 0;
        const window = yield* projection
          .getThreadSnapshotWindow(child, {
            rowLimit: 1,
            anchorThreadId: threadId,
            anchorItemId: TurnItemId.make("inherited-message"),
          })
          .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
        assert.deepEqual(
          window.projection.visibleTurnItems.map(({ sourceItemId }) => sourceItemId),
          ["inherited-message"],
        );
        assert.isEmpty(unboundedReads());
        assert.deepEqual(
          statements
            .filter(([query]) => query.includes("CASE WHEN 1 AND item.type = 'file_change'"))
            .flatMap(([, params]) => params),
          [JSON.stringify([{ threadId, id: "inherited-message" }])],
        );
        const page = yield* projection.getTimelinePage(nested, options);
        const ids = page.items.map(({ sourceItemId }) => sourceItemId);
        assert.deepEqual(ids, [
          "inherited-prompt",
          "inherited-message",
          "files",
          "plan",
          "child",
          "turn-item:fork:thread:nested",
        ]);
        assert.equal(
          (yield* projection.getTimelinePage(nested, { ...options, limit: 0 })).totalItems,
          ids.length,
        );
        assert.deepEqual(
          (yield* projection.getTimelinePage(nested, {
            ...options,
            attachmentId: "secret-artifact",
          })).items,
          [],
        );
        for (const id of [
          "hidden-command",
          "hidden-tool",
          "hidden-request",
          "hidden-error",
          "hidden-partial",
        ]) {
          assert.deepEqual(
            (yield* projection.getTimelinePage(nested, { ...options, itemId: TurnItemId.make(id) }))
              .items,
            [],
          );
        }
        const assistant = yield* projection.getAssistantMessageItem(
          nested,
          MessageId.make("inherited-message"),
        );
        assert.include(assistant, { threadId, delegatedHistory: true });
        assert.isNull(
          yield* projection.getAssistantMessageItem(nested, MessageId.make("hidden-partial")),
        );
        assert.notInclude(JSON.stringify(page), "sentinel");
        assert.notInclude(JSON.stringify(assistant), "sk-abcdefghijkl");
        for (const secret of [
          secretRef,
          secretFile,
          absoluteSecretFile,
          ...["a", "b", "c"].map((char) => char.repeat(32)),
        ]) {
          assert.notInclude(JSON.stringify(page), secret);
          assert.notInclude(JSON.stringify(assistant), secret);
        }

        const localRuns = Array.from({ length: THREAD_HISTORY_PAGE_POLICY.maxUserTurns }, (_, i) =>
          run(nested, RunId.make(`run:nested:${i}`), i + 1),
        );
        yield* commit(localRuns);
        yield* putItems(
          localRuns.map(({ payload }, i) => ({
            ...item(`nested-local:${i}`, i + 1, "new local prompt", "user_message", nested),
            runId: payload.id,
          })),
        );
        const snapshot = yield* projection.getThreadSnapshotWindow(nested, {
          rowLimit: 20,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        });
        assert.equal(
          snapshot.projection.visibleTurnItems.at(-1)?.position,
          ids.length + localRuns.length - 1,
        );
        const history = yield* projection.getThreadHistoryPage(
          nested,
          encodeThreadHistoryCursor({
            snapshotSequence: snapshot.snapshotSequence,
            sourceThreadId: child,
            sourceItemId: "child",
            position: ids.indexOf(TurnItemId.make("child")),
          }),
        );
        assert.deepEqual(
          history.items.map(({ sourceItemId }) => sourceItemId),
          ids.slice(0, 4),
        );
        assert.notInclude(JSON.stringify(history), "sk-abcdefghijkl");
        const find = (query: string) =>
          projection.searchThread({ threadId: nested, query, includeMessageTools: true });
        assert.equal((yield* find("ancestral memory")).totalMatches, 1);
        assert.equal((yield* find("sentinel")).totalMatches, 0);
        assert.equal((yield* find("sk-abcdefghijkl")).totalMatches, 0);
        for (const char of ["a", "b", "c"]) {
          assert.equal((yield* find(char.repeat(32))).totalMatches, 0);
        }

        const delegatedThread = (yield* projection.getThreadRecords(child, [])).thread;
        const { items: filteredItems } = yield* projection.getDelegatedForkHistory(delegatedThread);
        const prepared = yield* Effect.gen(function* () {
          const service = yield* ContextHandoffService.ContextHandoffServiceV2;
          return yield* service.prepareProviderHandoff({
            threadId: child,
            targetRunId: childRun,
            transferId: ContextTransferId.make("transfer:delegated"),
            fromProviderThreadIds: [],
            toProviderThreadId: ProviderThreadId.make("provider-thread:delegated"),
            fromProviderInstanceId: providerInstanceId,
            toProviderInstanceId: providerInstanceId,
            coveredRunOrdinals: { from: 1, to: 1 },
            strategy: "full_thread_summary",
            items: filteredItems.map((row) =>
              row.type === "user_message" || row.type === "assistant_message"
                ? { ...row, text: `${row.text} ${"long history ".repeat(2_000)}` }
                : row,
            ),
            createdAt: at(3),
          });
        }).pipe(Effect.provide(ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer))));
        assert.include(prepared.history?.coverage, `threadId:"${child}"`);
        assert.notMatch(
          JSON.stringify(prepared),
          /sentinel|hidden-|secret-artifact|sk-abcdefghijkl/u,
        );
        assert.isAbove(prepared.history?.omittedItemIds?.length ?? 0, 0);
        for (const char of ["a", "b", "c"]) {
          assert.notInclude(JSON.stringify(filteredItems), char.repeat(32));
          assert.notInclude(JSON.stringify(prepared), char.repeat(32));
        }

        const rolledBack = run(threadId, runId, 1, "rolled_back");
        yield* commit([
          {
            ...rolledBack,
            type: "run.updated",
            payload: { ...rolledBack.payload, rolledBackAt: at(4) },
          },
        ]);
        assert.equal((yield* find("ancestral memory")).totalMatches, 0);
        assert.equal((yield* find("middle memory")).totalMatches, 1);
        assert.isNull(
          yield* projection.getAssistantMessageItem(nested, MessageId.make("inherited-message")),
        );
        const clear = run(middle, RunId.make("run:clear"), 2, "running");
        yield* commit([{ ...clear, payload: { ...clear.payload, freshContext: true } }]);
        assert.equal((yield* find("middle memory")).totalMatches, 0);
        assert.deepEqual(
          (yield* projection.getDelegatedForkHistory(
            (yield* projection.getThreadRecords(child, [])).thread,
          )).items,
          [],
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("finishes one snapshot while later searches include newly inserted matches", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("selected", 1, "snapshot needle"),
        item("last", 2, "snapshot last needle"),
      ]);
      yield* projection.searchThread({ threadId, query: "snapshot" });
      const frames = yield* projection.searchThreadStream({ threadId, query: "needle" }).pipe(
        Stream.tap((frame) =>
          frame.complete === false
            ? putItems([item("inserted", 0, "snapshot inserted needle")], "during-search")
            : Effect.void,
        ),
        Stream.runCollect,
      );
      assert.equal(frames.length, 2);
      assert.equal(frames[1]!.totalMatches, 2);
      assert.deepEqual(frames[1]!.match, frames[0]!.match);
      const updated = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "selected", occurrence: 0 },
      });
      assert.equal(updated.totalMatches, 3);
      assert.equal(updated.activeIndex, 1);
      assert.equal(updated.match?.entryId, "selected");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("returns bounded navigation counts around the selection, including wraparound", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems(
        Array.from({ length: 30 }, (_, i) =>
          item(`message:${i}`, i, "needle ".repeat((i % 3) + 1)),
        ),
      );
      const current = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "message:14", occurrence: 1 },
      });
      assert.equal(current.totalMatches, 60);
      assert.equal(current.activeIndex, 28);
      assert.equal(current.navigation?.length, 17);
      assert.deepEqual(
        current.navigation?.map((entry) => entry.entryId),
        Array.from({ length: 17 }, (_, i) => `message:${i + 6}`),
      );
      assert.deepEqual(
        current.navigation?.find((entry) => entry.entryId === "message:14"),
        {
          entryId: "message:14",
          runId,
          startIndex: 27,
          count: 3,
        },
      );
      const first = yield* projection.searchThread({ threadId, query: "needle" });
      assert.equal(first.navigation?.length, 17);
      assert.include(first.navigation?.map((entry) => entry.entryId) ?? [], "message:29");
      const empty = yield* projection.searchThread({ threadId, query: "absent" });
      assert.deepEqual(empty.navigation, []);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("returns no excerpts for a zero limit in either direction", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("one", 1, "needle"), item("two", 2, "needle")]);
      for (const bounds of [{}, { beforePosition: 10 }]) {
        const result = yield* projection.searchThread({
          threadId,
          query: "needle",
          page: { limit: 0, maxChars: 100, ...bounds },
        });
        assert.equal(result.totalMatches, 2);
        assert.deepEqual(result.page?.items, []);
        assert.deepEqual(result.navigation, []);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps navigation compact for a message with thousands of occurrences", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("many", 1, "needle ".repeat(5000))]);
      const result = yield* projection.searchThread({ threadId, query: "needle", index: 2000 });
      assert.equal(result.totalMatches, 5000);
      assert.equal(result.match?.occurrence, 2000);
      assert.deepEqual(result.navigation, [{ entryId: "many", runId, startIndex: 0, count: 5000 }]);
      assert.isBelow(JSON.stringify(result).length, 500);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("cycles relative to the current match when new matches are inserted", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("first", 10, "needle"),
        item("current", 20, "needle"),
        item("last", 30, "needle"),
      ]);
      const initial = yield* projection.searchThread({ threadId, query: "needle", index: 1 });
      assert.equal(initial.match?.entryId, "current");
      yield* putItems([
        item("new-before", 15, "needle"),
        item("new-after", 25, "needle"),
        item("new-last", 40, "needle"),
      ]);
      const start = { entryId: "current", occurrence: 0 };
      const refreshed = yield* projection.searchThread({ threadId, query: "needle", start });
      assert.equal(refreshed.totalMatches, 6);
      assert.equal(refreshed.activeIndex, 2);
      assert.equal(refreshed.match?.entryId, "current");
      const next = yield* projection.searchThread({ threadId, query: "needle", start, offset: 1 });
      assert.equal(next.match?.entryId, "new-after");
      const previous = yield* projection.searchThread({
        threadId,
        query: "needle",
        start,
        offset: -1,
      });
      assert.equal(previous.match?.entryId, "new-before");
      const end = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "last", occurrence: 0 },
        offset: 1,
      });
      assert.equal(end.match?.entryId, "new-last");
      const wrapped = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "new-last", occurrence: 0 },
        offset: 1,
      });
      assert.equal(wrapped.match?.entryId, "first");
      const backwards = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "first", occurrence: 0 },
        offset: -1,
      });
      assert.equal(backwards.match?.entryId, "new-last");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("searches visible rendered messages and plans in canonical item order", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("user", 1, "Check **the build**", "user_message"),
        item("assistant", 2, "check the build twice: check the build"),
        item("plan-item", 3, "# Check the build\nShip it", "proposed_plan"),
        item("url", 4, "[documentation](https://hidden.example/needle)"),
      ]);
      const matches = [];
      for (let index = 0; index < 4; index++) {
        const result = yield* projection.searchThread({
          threadId,
          query: "CHECK THE BUILD",
          index,
        });
        assert.equal(result.totalMatches, 4);
        matches.push(result.match);
      }
      assert.deepEqual(matches, [
        { entryId: "user", runId, occurrence: 0 },
        { entryId: "assistant", runId, occurrence: 0 },
        { entryId: "assistant", runId, occurrence: 1 },
        { entryId: "plan-item", runId, occurrence: 0 },
      ]);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "hidden.example" })).totalMatches,
        0,
      );
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "check", index: 99 })).activeIndex,
        3,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("matches decoded named entities and skips inert template content", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("entities", 1, "Meet at the caf&eacute; &mdash; na&iuml;ve plan"),
        item("template", 2, "shown <template>templated-needle</template> text"),
      ]);
      const count = (query: string) =>
        projection.searchThread({ threadId, query }).pipe(Effect.map((r) => r.totalMatches));
      assert.equal(yield* count("café"), 1);
      assert.equal(yield* count("naïve"), 1);
      assert.equal(yield* count("eacute"), 0);
      assert.equal(yield* count("templated-needle"), 0);
      assert.equal(yield* count("shown"), 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "loads message tools only in Find batches and positions pages across skipped rows",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        yield* putItems(
          Array.from({ length: 140 }, (_, i) =>
            i % 2 === 0
              ? item(`message-${i}`, i, "regular")
              : {
                  ...item(`tool-${i}`, i, ""),
                  type: "dynamic_tool" as const,
                  toolName: i === 3 ? "send_to_user" : "shell",
                  input: {},
                  output: { sentMessage: "needle" },
                },
          ),
        );
        const statements: string[] = [];
        const observe = <A>(statement: Statement.Statement<A>) => {
          statements.push(statement.compile()[0]);
          return Effect.succeed(statement);
        };
        const find = (includeMessageTools?: true) =>
          projection
            .searchThread({
              threadId,
              query: "needle",
              ...(includeMessageTools ? { includeMessageTools } : {}),
            })
            .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
        assert.equal((yield* find()).totalMatches, 0);
        assert.isFalse(
          statements.some((query) => query.includes("instr(item.payload_json, 'sentMessage')")),
        );
        assert.equal((yield* find(true)).totalMatches, 1);
        assert.isFalse(
          statements.some(
            (query) =>
              query.includes("WHERE turn_item_id =") &&
              query.includes("SELECT payload_json FROM orchestration_v2_projection_turn_items"),
          ),
        );
        const page = yield* projection
          .getTimelinePage(threadId, {
            view: "messages",
            itemTypes: ["assistant_message"],
            limit: 68,
            beforePosition: 139,
          })
          .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
        assert.deepEqual(
          page.items.map((row) => row.position),
          Array.from({ length: 68 }, (_, i) => i * 2 + 4),
        );
        assert.isTrue(page.hasEarlier);
        assert.isBelow(
          statements.filter((query) =>
            query.includes("COUNT(*) AS count FROM orchestration_v2_projection_turn_items"),
          ).length,
          4,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("skips the empty-response fallback the timeline hides beside an HTML render", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const shownRunId = RunId.make("run:shown");
      yield* commit([run(threadId, shownRunId, 2)]);
      yield* putItems([
        {
          ...item("render", 0, ""),
          type: "dynamic_tool",
          toolName: "html_render",
          input: {},
          output: { htmlRender: { attachmentId: "visual", title: "Result", height: 120 } },
        },
        item("hidden", 1, ""),
        { ...item("shown", 2, ""), runId: shownRunId },
      ]);
      const result = yield* projection.searchThread({ threadId, query: "empty" });
      assert.equal(result.totalMatches, 1);
      assert.equal(result.match?.entryId, "shown");
      const changed = yield* projection.searchThread({ threadId, query: "response" });
      assert.equal(changed.totalMatches, 1);
      assert.equal(changed.match?.entryId, "shown");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("searches displayed skill labels and invalidates parsed text when labels change", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("skill", 1, "Use $test-t3-app now")]);
      const input = {
        threadId,
        query: "T3 App Testing",
        skills: [{ name: "test-t3-app", displayName: "T3 App Testing" }],
      };
      assert.equal((yield* projection.searchThread(input)).totalMatches, 1);
      assert.equal((yield* projection.searchThread({ ...input, skills: [] })).totalMatches, 0);
      yield* putItems(
        [item("skill-plan", 2, "# Verify\nUse $test-t3-app now", "proposed_plan")],
        "plan",
      );
      assert.equal((yield* projection.searchThread(input)).totalMatches, 1);
      assert.equal(
        (yield* projection.searchThread({ ...input, query: "$test-t3-app" })).totalMatches,
        1,
      );
      assert.equal((yield* projection.searchThread({ ...input, query: "App" })).totalMatches, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("searches only the picture file chips visible in the viewer's theme", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item(
          "picture",
          1,
          '<picture><source media="(prefers-color-scheme: dark)" srcset="/workspace/repo/notes.ts#L42-L64"><img src="/workspace/repo/screenshot.png" alt="notes"></picture>',
        ),
        item(
          "fallback",
          2,
          '<picture><source media="(prefers-color-scheme: dark)" srcset="/workspace/repo/dark.png"><img src="/workspace/repo/fallback.ts#L42-L64" alt="notes"></picture>',
        ),
      ]);
      const dark = { threadId, query: "L42–64", theme: "dark" } as const;
      const light = { ...dark, theme: "light" } as const;
      const darkResult = yield* projection.searchThread(dark);
      assert.equal(darkResult.totalMatches, 1);
      assert.equal(darkResult.match?.entryId, "picture");
      assert.equal(
        (yield* projection.searchThread({ ...light, query: "notes.ts" })).totalMatches,
        0,
      );
      const lightResult = yield* projection.searchThread(light);
      assert.equal(lightResult.totalMatches, 1);
      assert.equal(lightResult.match?.entryId, "fallback");
      assert.equal((yield* projection.searchThread(dark)).match?.entryId, "picture");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refreshes file labels when the project cwd changes without a thread event", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* putItems([item("paths", 1, "[local](src/main.ts) [other](/elsewhere/src/main.ts)")]);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "project:find/src" })).totalMatches,
        1,
      );
      yield* sql`UPDATE projection_projects SET workspace_root = '/elsewhere'
        WHERE project_id = ${projectId}`;
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "project:find" })).totalMatches,
        0,
      );
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "main.ts" })).totalMatches,
        2,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("never mixes message versions when the searched thread changes during a scan", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const items = Array.from({ length: 260 }, (_, i) => item(`message:${i}`, i, "needle"));
      yield* putItems(items);
      const updated = items.map((item) =>
        item.type === "assistant_message" ? { ...item, text: "needle needle" } : item,
      );
      const [during] = yield* Effect.all(
        [
          projection.searchThread({ threadId, query: "needle" }),
          sql.withTransaction(putItems(updated, "concurrent")),
        ],
        { concurrency: "unbounded" },
      );
      assert.include([260, 520], during.totalMatches);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "needle" })).totalMatches,
        520,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("starts at the reading position and wraps when no later match exists", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("first", 1, "needle"),
        item("reading", 2, "needle above, needle below"),
        item("between", 3, "nothing"),
        item("last", 4, "needle"),
        item("end", 5, "nothing"),
      ]);
      const from = (entryId: string, occurrence = 0) =>
        projection.searchThread({ threadId, query: "needle", start: { entryId, occurrence } });
      assert.equal((yield* from("reading")).activeIndex, 1);
      const below = yield* from("reading", 1);
      assert.equal(below.activeIndex, 2);
      assert.equal(below.match?.occurrence, 1);
      assert.equal((yield* from("between")).match?.entryId, "last");
      assert.equal((yield* from("reading", 2)).activeIndex, 3);
      assert.equal((yield* from("end")).match?.entryId, "first");
      assert.equal((yield* from("missing")).activeIndex, 0);
      const explicit = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "last", occurrence: 0 },
        index: 1,
      });
      assert.equal(explicit.match?.entryId, "reading");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("finds matches beyond the recent history window", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const items = Array.from({ length: 520 }, (_, i) =>
        item(`message:${i}`, i + 1, i === 8 || i === 510 ? "sentinel" : "other message"),
      );
      yield* putItems(items);
      const loads = tracePayloadLoads();
      const first = yield* projection
        .searchThread({ threadId, query: "sentinel" })
        .pipe(Effect.withTracer(loads.tracer));
      assert.equal(loads.batches(), 5);
      const changed = yield* projection
        .searchThread({ threadId, query: "other message" })
        .pipe(Effect.withTracer(loads.tracer));
      assert.equal(changed.totalMatches, 518);
      assert.equal(changed.match?.entryId, "message:0");
      assert.equal(loads.batches(), 5);
      const last = yield* projection.searchThread({ threadId, query: "sentinel", index: 1 });
      assert.equal(first.totalMatches, 2);
      assert.equal(first.match?.entryId, "message:8");
      assert.equal(last.match?.entryId, "message:510");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps its caches while Find is in use and drops them after one idle minute", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("one", 1, "idle needle one"), item("two", 2, "idle needle two")]);
      const parses = () =>
        vi
          .mocked(searchableMessageSegments)
          .mock.calls.filter(([message]) => message.text.startsWith("idle needle")).length;
      const search = (query: string) => projection.searchThread({ threadId, query });
      // One idle minute passes inside this search. The later counts fail if it let the caches go.
      yield* projection.searchThreadStream({ threadId, query: "needle" }).pipe(
        Stream.tap((frame) =>
          frame.complete === false ? TestClock.adjust("1 minute") : Effect.void,
        ),
        Stream.runDrain,
      );
      assert.equal(parses(), 2);
      yield* TestClock.adjust("40 seconds");
      yield* search("idle");
      yield* TestClock.adjust("40 seconds");
      // A repeated query is answered from the completed scan and still counts as use.
      const repeated = yield* projection
        .searchThreadStream({ threadId, query: "needle" })
        .pipe(Stream.runCollect);
      assert.equal(repeated.length, 1);
      yield* TestClock.adjust("40 seconds");
      yield* search("one");
      assert.equal(parses(), 2);
      yield* TestClock.adjust("1 minute");
      yield* search("needle");
      assert.equal(parses(), 4);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("invalidates cached counts when streamed text changes or a run rolls back", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const original = item("streaming", 1, "needle");
      yield* putItems([original]);
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 1);
      if (original.type !== "assistant_message") return;
      yield* putItems([{ ...original, text: "needle needle", streaming: true }], "streaming");
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 2);
      assert.equal((yield* projection.searchThread({ threadId, query: "need" })).totalMatches, 2);
      const updated = run(threadId, runId, 1, "rolled_back");
      yield* commit([{ ...updated, type: "run.updated" }]);
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "does not search undispatched inputs, cancelled queue rows, or folded question answers",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const queuedRunId = RunId.make("queued:cancelled");
        const cancelled = run(threadId, queuedRunId, 2, "cancelled");
        yield* commit([{ ...cancelled, payload: { ...cancelled.payload, startedAt: null } }]);
        const queued = item("cancelled", 1, "needle", "user_message");
        if (queued.type !== "user_message") return;
        const answer = item("async-answer:question", 2, "needle", "user_message");
        const question: OrchestrationV2TurnItem = {
          ...item("question", 3, ""),
          type: "user_input_request",
          requestId: RuntimeRequestId.make("question"),
          questions: [],
          questionAnswer: { requestId: "question", answers: {}, attachmentsByQuestionId: {} },
        };
        yield* putItems([
          { ...queued, runId: queuedRunId, inputIntent: "queued_turn" },
          answer,
          question,
        ]);
        const event: OrchestrationV2DomainEvent = testEvents.messageUpdated({
          id: "undispatched",
          occurredAt: at(2),
          payload: messageFixture({
            id: MessageId.make("undispatched"),
            threadId,
            text: "needle",
            createdAt: at(2),
          }),
        });
        yield* commit([event]);
        const result = yield* projection.searchThread({ threadId, query: "needle" });
        assert.equal(result.totalMatches, 0);
        assert.isNull(result.match);
        assert.equal((yield* projection.searchThread({ threadId, query: "need" })).totalMatches, 0);
        yield* putItems([{ ...question, questionAnswer: undefined }], "unfolded");
        assert.equal((yield* projection.searchThread({ threadId, query: "need" })).totalMatches, 1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("finds an async answer that started a later run", () =>
    Effect.gen(function* () {
      yield* createProject(projectId);
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const queuedRun = RunId.make("run:queued");
      const answerRun = RunId.make("run:answer");
      yield* commit([
        thread(threadId, projectId),
        run(),
        run(threadId, queuedRun, 2),
        run(threadId, answerRun, 3),
      ]);
      const requestId = RuntimeRequestId.make("late");
      const question: OrchestrationV2TurnItem = {
        ...item("question", 1, ""),
        type: "user_input_request",
        requestId,
        questions: [],
        questionAnswer: { requestId, answers: {}, attachmentsByQuestionId: {} },
      };
      const items = [
        question,
        { ...item("queued", 2, "queued follow-up", "user_message"), runId: queuedRun },
        { ...item(`async-answer:${requestId}`, 3, "needle", "user_message"), runId: answerRun },
      ];
      yield* commit(
        items.map((payload) =>
          testEvents.turnItemUpdated({
            id: `${payload.id}:initial`,
            threadId,
            occurredAt: at(1),
            payload,
          }),
        ),
      );
      const result = yield* projection.searchThread({ threadId, query: "needle" });
      assert.equal(result.totalMatches, 1);
      assert.deepEqual(result.match, {
        entryId: `async-answer:${requestId}`,
        runId: answerRun,
        occurrence: 0,
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "searches inherited fork history through the fork boundary, using source item identities",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const parent = ThreadId.make("thread:parent");
        const laterRun = RunId.make("run:later");
        const parentRun = RunId.make("run:parent");
        yield* commit([
          thread(parent, projectId),
          run(parent, parentRun),
          run(parent, laterRun, 2),
        ]);
        yield* putItems([
          { ...item("inherited", 1, "needle", "assistant_message", parent), runId: parentRun },
          { ...item("after-fork", 2, "needle", "assistant_message", parent), runId: laterRun },
        ]);
        const child = thread(threadId, projectId);
        if (child.type !== "thread.created") return;
        yield* commit([
          {
            ...child,
            id: EventId.make("child:fork"),
            type: "thread.metadata-updated",
            payload: {
              ...child.payload,
              forkedFrom: { type: "run", threadId: parent, runId: parentRun },
            },
          },
        ]);
        yield* putItems([item("local", 1, "needle")]);
        const inherited = yield* projection.searchThread({ threadId, query: "needle" });
        assert.equal(inherited.totalMatches, 2);
        assert.equal(inherited.match?.entryId, "inherited");
        assert.equal(
          (yield* projection.searchThread({ threadId, query: "needle", index: 1 })).match?.entryId,
          "local",
        );
        assert.equal((yield* projection.searchThread({ threadId, query: "need" })).totalMatches, 2);
        const snapshot = yield* projection.getThreadSnapshot(threadId);
        const history = yield* projection.getThreadHistoryPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: snapshot.snapshotSequence,
            sourceThreadId: threadId,
            sourceItemId: "local",
            position: 2,
          }),
        );
        assert.deepEqual(
          history.items,
          snapshot.projection.visibleTurnItems
            .slice(0, -1)
            .map((row) => ({ ...row, item: projectTurnItemForWire(row.item) })),
        );
        assert.equal(history.items[0]?.sourceThreadId, parent);
        assert.equal(history.items.at(-1)?.item.type, "fork");
        yield* putItems(
          [{ ...item("inherited", 1, "gone", "assistant_message", parent), runId: parentRun }],
          "parent-update",
        );
        assert.equal(
          (yield* projection.searchThread({ threadId, query: "needle" })).totalMatches,
          1,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects deleted threads and keeps results scoped to their thread", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const other = ThreadId.make("thread:other");
      yield* commit([thread(other, projectId), run(other, RunId.make("run:other"))]);
      yield* putItems([
        item("shared-id", 1, "needle"),
        item("other-id", 1, "other text", "assistant_message", other),
      ]);
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 1);
      assert.equal(
        (yield* projection.searchThread({ threadId: other, query: "needle" })).totalMatches,
        0,
      );
      const deleted = thread(threadId, projectId, { deletedAt: at(3) });
      if (deleted.type !== "thread.created") return;
      yield* commit([{ ...deleted, id: EventId.make("deleted"), type: "thread.deleted" }]);
      const error = yield* Effect.flip(projection.searchThread({ threadId, query: "needle" }));
      assert.equal(error._tag, "ProjectionStoreThreadNotFoundError");
      const historyError = yield* Effect.flip(
        projection.getThreadHistoryPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId: "shared-id",
            position: 0,
          }),
        ),
      );
      assert.equal(historyError._tag, "ProjectionStoreThreadNotFoundError");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("invalidates a cached fork search when its empty source gains its first message", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const parent = ThreadId.make("thread:empty-parent");
      const parentRun = RunId.make("run:empty-parent");
      yield* commit([thread(parent, projectId), run(parent, parentRun)]);
      const child = thread(threadId, projectId);
      if (child.type !== "thread.created") return;
      yield* commit([
        {
          ...child,
          id: EventId.make("child:empty-fork"),
          type: "thread.metadata-updated",
          payload: {
            ...child.payload,
            forkedFrom: { type: "run", threadId: parent, runId: parentRun },
          },
        },
      ]);
      yield* putItems([item("local", 1, "needle")]);
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 1);
      yield* putItems([
        { ...item("inherited", 1, "needle", "assistant_message", parent), runId: parentRun },
      ]);
      const updated = yield* projection.searchThread({ threadId, query: "needle" });
      assert.equal(updated.totalMatches, 2);
      assert.equal(updated.match?.entryId, "inherited");
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("V2 history materialization", () => {
  it.effect(
    "combines history pages through a match's message identity without skipping intervening turns",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const items = Array.from({ length: 45 }, (_, turn) => [
          item(`user:${turn}`, turn * 3, `turn ${turn}`, "user_message"),
          {
            ...item(`answer:${turn}`, turn * 3 + 1, `answer ${turn}`),
            messageId: MessageId.make(`message:${turn}`),
          },
          {
            ...item(`tool:${turn}`, turn * 3 + 2, ""),
            type: "command_execution" as const,
            input: "pwd",
            output: "huge output".repeat(1000),
            exitCode: 0,
          },
        ]).flat();
        const endAnchor = item("cursor:end", items.length, "anchor");
        yield* putItems([...items, endAnchor]);
        const snapshot = yield* projection.getThreadSnapshot(threadId);
        const cursor = encodeThreadHistoryCursor({
          snapshotSequence: snapshot.snapshotSequence,
          sourceThreadId: threadId,
          sourceItemId: endAnchor.id,
          position: items.length,
        });
        const ordinary = yield* projection.getThreadHistoryPage(threadId, cursor);
        assert.equal(ordinary.items[0]?.sourceItemId, "user:25");
        const targeted = yield* projection.getThreadHistoryPage(threadId, cursor, "message:10");
        assert.equal(targeted.items[0]?.sourceItemId, "user:10");
        assert.deepEqual(
          targeted.items.map((row) => row.sourceItemId),
          items.slice(30).map((entry) => entry.id),
        );
        const conversation = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
          "message:10",
          true,
        );
        assert.equal(conversation.nextCursor, targeted.nextCursor);
        assert.equal(conversation.hasMoreHistory, targeted.hasMoreHistory);
        assert.deepEqual(
          conversation.items.map((row) => row.sourceItemId),
          targeted.items
            .filter((row) => row.item.type !== "command_execution")
            .map((row) => row.sourceItemId),
        );
        assert.equal(conversation.items.length, 70);
        assert.equal(targeted.items.length, 105);
        assert.isTrue(targeted.hasMoreHistory);
        const earlier = yield* projection.getThreadHistoryPage(threadId, targeted.nextCursor!);
        assert.deepEqual(
          earlier.items.map((row) => row.sourceItemId),
          items.slice(0, 30).map((entry) => entry.id),
        );
        assert.isFalse(earlier.hasMoreHistory);
        const capped = yield* projection.getThreadHistoryPage(threadId, cursor, "message:0");
        assert.equal(capped.items[0]?.sourceItemId, "user:5");
        const absent = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
          "another-thread-message",
        );
        assert.deepEqual(absent, ordinary);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("pages long turns without duplicating or skipping messages", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const items = Array.from({ length: 45 }, (_, turn) => [
        item(`user:${turn}`, turn * 3, `turn ${turn}`, "user_message"),
        {
          ...item(`steer:${turn}`, turn * 3 + 1, "steer", "user_message"),
          inputIntent: "steer" as const,
        },
        item(
          `answer:${turn}`,
          turn * 3 + 2,
          turn === 40 ? "large ".repeat(200_000) : `answer ${turn}`,
        ),
      ]).flat();
      const endAnchor = item("cursor:end", items.length, "anchor");
      yield* putItems([...items, endAnchor]);
      const snapshot = yield* projection.getThreadSnapshot(threadId);
      const rows = snapshot.projection.visibleTurnItems.map((row) => ({
        ...row,
        item: projectTurnItemForWire(row.item),
      }));
      let cursor: string | null = encodeThreadHistoryCursor({
        snapshotSequence: snapshot.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: endAnchor.id,
        position: items.length,
      });
      const collected: string[] = [];
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
        );
        assert.deepEqual(page, {
          snapshotSequence: snapshot.snapshotSequence,
          ...selectHistoryPageFromCursor({
            items: rows,
            cursor,
            snapshotSequence: snapshot.snapshotSequence,
          }),
        });
        // A turn larger than the byte budget is split, but only a lone oversized item may exceed it.
        assert.isTrue(
          page.items.length === 1 ||
            Buffer.byteLength(JSON.stringify(page.items), "utf8") <=
              THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
        );
        collected.unshift(...page.items.map((row) => String(row.sourceItemId)));
        cursor = page.nextCursor;
      }
      assert.deepEqual(
        collected,
        items.map((entry) => String(entry.id)),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("enforces fallback item and byte limits and always admits an oversized row", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const endAnchor = item("cursor:end", 80, "anchor");
      yield* putItems([
        ...Array.from({ length: 80 }, (_, ordinal) =>
          item(`row:${ordinal}`, ordinal, ordinal < 78 ? "small" : "large ".repeat(200_000)),
        ),
        endAnchor,
      ]);
      const snapshot = yield* projection.getThreadSnapshot(threadId);
      const rows = snapshot.projection.visibleTurnItems.map((row) => ({
        ...row,
        item: projectTurnItemForWire(row.item),
      }));
      let cursor: string | null = encodeThreadHistoryCursor({
        snapshotSequence: snapshot.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: endAnchor.id,
        position: 80,
      });
      const sizes: number[] = [];
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
        );
        assert.deepEqual(page, {
          snapshotSequence: snapshot.snapshotSequence,
          ...selectHistoryPageFromCursor({
            items: rows,
            cursor,
            snapshotSequence: snapshot.snapshotSequence,
          }),
        });
        sizes.push(page.items.length);
        cursor = page.nextCursor;
      }
      assert.deepEqual(sizes, [1, 1, 75, 3]);
    }).pipe(Effect.provide(layerTest)),
  );
});
