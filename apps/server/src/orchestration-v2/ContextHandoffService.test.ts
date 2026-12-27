import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  MessageId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { makeTestAppThread } from "@hobotnica/provider-testing/driverTest";
import { type HandoffHistoryItem, ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";
import { turnItemFixture } from "./testkit/OrchestrationBuilders.ts";

const layerTest = ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer));

function runlessMessageItem(
  input:
    | {
        readonly role: "user";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      }
    | {
        readonly role: "assistant";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      },
): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const base = {
    id: TurnItemId.make(`turn-item:${input.id}`),
    threadId: ThreadId.make("thread:handoff-fixture"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: MessageId.make(`message:${input.id}`),
    text: input.text,
  };
  return input.role === "user"
    ? {
        ...base,
        createdBy: "user",
        creationSource: "server",
        type: "user_message",
        inputIntent: "turn_start",
        attachments: [],
      }
    : {
        ...base,
        type: "assistant_message",
        streaming: false,
      };
}

it.effect("caps the side chat context block without summarizing discarded parent history", () =>
  Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread:side-chat-parent");
    let summarizedItems = 0;
    const parentItems = Array.from({ length: 60 }, (_, index) => ({
      ...runlessMessageItem({
        role: index % 2 === 0 ? "user" : "assistant",
        id: `parent-${index}`,
        text: `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`,
        ordinal: index,
      }),
      get text() {
        summarizedItems++;
        return `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`;
      },
    }));
    const service = yield* ContextHandoffService.ContextHandoffServiceV2;
    const handoff = yield* service.prepareSideChatContext({
      parentThreadId,
      threadId: ThreadId.make("thread:side-chat"),
      targetRunId: RunId.make("run:side-chat"),
      transferId: ContextTransferId.make("transfer:side-chat"),
      toProviderThreadId: ProviderThreadId.make("provider-thread:side-chat"),
      fromProviderInstanceId: ProviderInstanceId.make("codex"),
      toProviderInstanceId: ProviderInstanceId.make("codex"),
      coveredRunOrdinals: { from: 1, to: 1 },
      parentItems,
      createdAt: DateTime.makeUnsafe(0),
    });
    const context = handoff.summaryText;
    assert.isBelow(summarizedItems, parentItems.length);

    assert.include(context, "- Earlier items truncated.");
    assert.notInclude(context, "item-0 ");
    assert.include(context, "- Assistant: item-59 ");
    assert.isAtMost(context.length, 8_000);
    assert.isTrue(context.isWellFormed());
    assert.isTrue(
      context.endsWith(
        `Use hobotnica_thread_read on thread ${parentThreadId} to see the main thread's live state.`,
      ),
    );

    const framingOnly = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [],
    });
    assert.isTrue(framingOnly.startsWith("You are in a side chat beside the main thread."));
    assert.notInclude(framingOnly, "Main thread activity");

    const multiFilePatch = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [
        turnItemFixture({
          id: TurnItemId.make("turn-item:patch"),
          threadId: parentThreadId,
          runId: null,
          nodeId: null,
          ordinal: 60,
          status: "completed",
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(0),
          type: "file_change",
          fileName: "src/a.ts",
          changes: [
            { operation: "update", path: "src/a.ts" },
            { operation: "add", path: "src/b.ts" },
            { operation: "update", path: "src/new.ts", oldPath: "src/old.ts" },
          ],
        }),
      ],
    });
    assert.include(multiFilePatch, "- File change: src/a.ts, src/b.ts, src/new.ts");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("caps command output and marks usage-limit resumes in a provider handoff", () =>
  Effect.gen(function* () {
    const limited = RunId.make("run:limited");
    const resumed = RunId.make("run:resumed");
    const steer = clearUserItem("steer", clearSourceId, resumed, "Also fix the docs", 3);
    const items = [
      clearUserItem("goal", clearSourceId, limited, "Fix the export", 1),
      clearUserItem("resume", clearSourceId, resumed, "Continue where you left off.", 2),
      steer,
      turnItemFixture({
        id: TurnItemId.make("turn-item:command"),
        threadId: clearSourceId,
        runId: resumed,
        nodeId: null,
        ordinal: 4,
        status: "completed",
        startedAt: null,
        completedAt: null,
        updatedAt: clearNow,
        type: "command_execution",
        input: "vp test",
        output: "x".repeat(20_000) + "2 passed",
      }),
    ];
    const run = {
      ...clearRun(resumed, clearSourceId, 2),
      userMessageId: MessageId.make("message:resume"),
    };
    const service = yield* ContextHandoffService.ContextHandoffServiceV2;
    const prepare = (runs: ReadonlyArray<OrchestrationV2Run>) =>
      service.prepareProviderHandoff({
        threadId: clearSourceId,
        targetRunId: RunId.make("run:target"),
        transferId: null,
        fromProviderThreadIds: [],
        toProviderThreadId: ProviderThreadId.make("pt:target"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("claude"),
        coveredRunOrdinals: { from: 1, to: 2 },
        strategy: "full_thread_summary",
        items,
        runs,
        createdAt: clearNow,
      });
    // The same items array is cached per run state, so an untagged run comes first.
    const untagged = yield* prepare([run]);
    assert.isTrue(untagged.history?.messages.every((message) => !message.usageLimitResume));
    const handoff = yield* prepare([
      clearRun(limited, clearSourceId, 1),
      { ...run, usageLimitContinuationOfRunId: limited },
    ]);
    assert.deepEqual(
      handoff.history?.messages
        .filter((message) => message.usageLimitResume)
        .map((message) => message.itemId),
      [TurnItemId.make("turn-item:resume")],
    );
    const command = handoff.history?.messages.find(
      (message) => message.kind === "command_execution",
    );
    assert.isTrue(command?.text.endsWith("2 passed"));
    assert.isBelow(command?.text.length ?? 0, 2_100);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("counts unread tool rows as omitted and records how far they cover each run", () =>
  Effect.gen(function* () {
    const runId = RunId.make("run:long");
    const service = yield* ContextHandoffService.ContextHandoffServiceV2;
    const unread = (ordinal: number) => ({
      id: TurnItemId.make(`unread:${ordinal}`),
      runId,
      ordinal,
      unread: true as const,
    });
    const { history } = yield* service.prepareProviderHandoff({
      threadId: clearSourceId,
      targetRunId: RunId.make("run:target"),
      transferId: null,
      fromProviderThreadIds: [],
      toProviderThreadId: ProviderThreadId.make("pt:target"),
      fromProviderInstanceId: ProviderInstanceId.make("codex"),
      toProviderInstanceId: ProviderInstanceId.make("claude"),
      coveredRunOrdinals: { from: 1, to: 1 },
      strategy: "full_thread_summary",
      items: [clearUserItem("goal", clearSourceId, runId, "Fix it", 1), unread(2), unread(5)],
      runs: [clearRun(runId, clearSourceId, 1)],
      createdAt: clearNow,
    });
    assert.equal(history?.messages.length, 1);
    assert.equal(history?.omittedItems, 2);
    assert.deepEqual(history?.omittedItemIds, []);
    assert.deepEqual(history?.omittedRuns, [{ runId, throughOrdinal: 5 }]);
  }).pipe(Effect.provide(layerTest)),
);

it("covers the run range of a very long delta", () => {
  const runs = [
    { id: RunId.make("run:long-delta-early"), ordinal: 2 },
    { id: RunId.make("run:long-delta-late"), ordinal: 5 },
  ];
  const items = Array.from({ length: 150_000 }, (_, index) => ({
    runId: runs[index % 2]!.id,
  }));

  assert.deepEqual(
    ContextHandoffService.visibleDeltaRunOrdinals({ runs }, [...items, { runId: null }]),
    { from: 2, to: 5 },
  );
});

it.effect("inherited history stops at a missing fork ancestor", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const threadId = ThreadId.make("thread:fork-of-missing");
    const thread: OrchestrationV2AppThread = {
      ...makeTestAppThread({
        threadId,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default" },
        now,
        projectId: "project:fork-of-missing",
        title: "Fork of a missing thread",
      }),
      forkedFrom: {
        type: "run",
        threadId: ThreadId.make("thread:missing-ancestor"),
        runId: RunId.make("run:missing-ancestor"),
      },
    };
    const items = yield* ContextHandoffService.readInheritedHandoffItems(
      {
        getBoundedHandoffItems: () => Effect.succeed([]),
        getForkSourceRunIds: () => Effect.succeed([]),
        getThreadRecords: (missing) =>
          Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: missing })),
      },
      thread,
    );
    assert.deepEqual(items, []);
  }),
);

const clearNow = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const clearAncestorId = ThreadId.make("thread:ancestor-before-clear");
const clearSourceId = ThreadId.make("thread:source-with-clear");
const clearAncestorRunId = RunId.make("run:ancestor-1");

function clearRun(id: RunId, threadId: ThreadId, ordinal: number, freshContext?: boolean) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    providerThreadId: ProviderThreadId.make(`pt:${id}`),
    userMessageId: MessageId.make(`msg:${id}`),
    rootNodeId: null as never,
    activeAttemptId: null,
    status: "completed" as const,
    queuePosition: null,
    requestedAt: clearNow,
    startedAt: clearNow,
    completedAt: clearNow,
    checkpointId: null,
    contextHandoffId: null,
    ...(freshContext ? { freshContext: true } : {}),
  };
}

function clearUserItem(
  id: string,
  threadId: ThreadId,
  runId: RunId,
  text: string,
  ordinal: number,
  scheduledTaskId?: string,
) {
  return {
    ...runlessMessageItem({ role: "user", id, text, ordinal }),
    threadId,
    runId,
    ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
  } as OrchestrationV2TurnItem;
}

function clearThread(
  id: ThreadId,
  forkedFrom: OrchestrationV2AppThread["forkedFrom"],
): OrchestrationV2AppThread {
  return {
    ...makeTestAppThread({
      threadId: id,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default" },
      now: clearNow,
      projectId: "project:clear-fork",
      title: id,
    }),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: clearAncestorId },
    forkedFrom,
  };
}

/** Portable fork history of a source forked from an ancestor, through its last run. */
const readClearFork = Effect.fn(function* (
  sourceRuns: ReadonlyArray<ReturnType<typeof clearRun>>,
  sourceItems: ReadonlyArray<HandoffHistoryItem>,
) {
  const sourceThread = clearThread(clearSourceId, {
    type: "run",
    threadId: clearAncestorId,
    runId: clearAncestorRunId,
  });
  const fork = clearThread(ThreadId.make("thread:clear-fork"), {
    type: "run",
    threadId: clearSourceId,
    runId: sourceRuns.at(-1)!.id,
  });
  const store = {
    getForkSourceRunIds: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearSourceId ? [clearAncestorRunId] : sourceRuns.map((run) => run.id),
      ),
    getBoundedHandoffItems: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearAncestorId
          ? [clearUserItem("anc", clearAncestorId, clearAncestorRunId, "ancestor history", 1)]
          : sourceItems,
      ),
    getThreadRecords: (threadId: ThreadId) =>
      Effect.succeed(
        (threadId === clearAncestorId
          ? {
              thread: clearThread(clearAncestorId, null),
              runs: [clearRun(clearAncestorRunId, clearAncestorId, 1)],
              attempts: [],
            }
          : {
              thread: sourceThread,
              runs: sourceRuns,
              attempts: [],
            }) as never,
      ),
  };
  const items = yield* ContextHandoffService.readForkHistoryItems(
    store as never,
    { thread: sourceThread, runs: sourceRuns, attempts: [] } as never,
    sourceRuns.at(-1)!,
    fork,
  );
  return items.map((item) =>
    "unread" in item ? item.id : item.type === "user_message" ? item.text : "",
  );
});

it.effect("portable fork history stops at /clear (freshContext) and drops ancestor history", () =>
  Effect.gen(function* () {
    const before = RunId.make("run:source-1");
    const clear = RunId.make("run:source-2-clear");
    const texts = yield* readClearFork(
      [clearRun(before, clearSourceId, 1), clearRun(clear, clearSourceId, 2, true)],
      [
        clearUserItem("old", clearSourceId, before, "before clear", 1),
        { id: TurnItemId.make("unread:before"), runId: before, ordinal: 2, unread: true },
        clearUserItem("new", clearSourceId, clear, "after clear", 3),
        { id: TurnItemId.make("unread:after"), runId: clear, ordinal: 4, unread: true },
      ],
    );
    assert.deepEqual(texts, ["after clear", "unread:after"]);
  }),
);

it.effect("portable fork history keeps history past a restarted scheduled fresh run", () =>
  Effect.gen(function* () {
    const before = RunId.make("run:source-1");
    const scheduled = RunId.make("run:source-2-scheduled");
    const after = RunId.make("run:source-3");
    // A steering restart points userMessageId at the steer, which carries no scheduledTaskId.
    const scheduledRun = {
      ...clearRun(scheduled, clearSourceId, 2, true),
      userMessageId: MessageId.make("message:steer"),
    };
    const texts = yield* readClearFork(
      [clearRun(before, clearSourceId, 1), scheduledRun, clearRun(after, clearSourceId, 3)],
      [
        clearUserItem("old", clearSourceId, before, "before schedule", 1),
        clearUserItem("sched", clearSourceId, scheduled, "scheduled prompt", 2, "task-1"),
        clearUserItem("steer", clearSourceId, scheduled, "steer", 3),
        clearUserItem("new", clearSourceId, after, "after schedule", 4),
      ],
    );
    assert.deepEqual(texts, [
      "ancestor history",
      "before schedule",
      "scheduled prompt",
      "steer",
      "after schedule",
    ]);
  }),
);

it("omits unfinished messages and sanitizes the parent digest", () => {
  const item = runlessMessageItem({
    role: "assistant",
    id: "digest",
    text: "finished secret-ref:0123456789abcdef0123456789abcdef",
    ordinal: 1,
  });
  if (item.type !== "assistant_message") throw new Error("Expected an assistant item");
  const digest = ContextHandoffService.makeParentDigest({
    runs: [],
    attempts: [],
    turnItems: [
      item,
      {
        ...item,
        id: TurnItemId.make("partial"),
        ordinal: 2,
        text: "partial",
        phase: "partial_answer",
      },
      {
        ...item,
        id: TurnItemId.make("unfinished"),
        ordinal: 3,
        text: "unfinished",
        status: "running",
      },
    ],
  });
  assert.include(digest, "finished [redacted]");
  assert.notInclude(digest, "partial");
  assert.notInclude(digest, "unfinished");
});

it.effect("pins only completed runs before the requester above the latest started clear", () =>
  Effect.gen(function* () {
    const prior = RunId.make("run:prior");
    const rolledBack = RunId.make("run:rolled-back");
    const requested = RunId.make("run:requesting");
    const queued = RunId.make("run:queued");
    const runs = [
      clearRun(prior, clearSourceId, 1),
      { ...clearRun(rolledBack, clearSourceId, 2), status: "rolled_back" },
      { ...clearRun(requested, clearSourceId, 3), status: "running" },
      { ...clearRun(queued, clearSourceId, 4, true), status: "queued", startedAt: null },
    ] as const;
    const store = {
      getThreadRecords: () => Effect.succeed({ runs, turnItems: [] } as never),
    };
    assert.isNull(yield* ContextHandoffService.pinDelegatedFork(store, clearSourceId, 1));
    assert.deepEqual(yield* ContextHandoffService.pinDelegatedFork(store, clearSourceId, 3), {
      threadId: clearSourceId,
      runId: prior,
      runIds: [prior],
    });
    const clearing = {
      getThreadRecords: () =>
        Effect.succeed({
          runs: [runs[0], runs[1], { ...runs[2], freshContext: true }, runs[3]],
          turnItems: [clearUserItem("clear", clearSourceId, requested, "Request after clear", 3)],
        } as never),
    };
    assert.isNull(yield* ContextHandoffService.pinDelegatedFork(clearing, clearSourceId, 3));
  }),
);
