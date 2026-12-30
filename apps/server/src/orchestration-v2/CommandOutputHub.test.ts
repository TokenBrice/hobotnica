import { assert, describe, expect, it } from "@effect/vitest";
import {
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2CommandOutputFrame,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  TurnItemId,
  ThreadId,
} from "@hobotnica/contracts";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  normalizeTerminalOutput,
  TERMINAL_OUTPUT_TAIL_CHARS,
  type TerminalOutputState,
} from "@hobotnica/shared/terminalOutput";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EventSink from "./EventSink.ts";
import * as EventSinkTestkit from "./EventSink.testkit.ts";
import * as EventStoreTestkit from "./EventStore.testkit.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import { events, threadFixture } from "./testkit/OrchestrationBuilders.ts";

const layerTestDatabase = SqliteTestkit.layerMemory;
const layerTestStores = Layer.merge(EventStoreTestkit.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerTestDatabase),
);
const layerTestEventSink = EventSinkTestkit.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerTest = Layer.mergeAll(
  layerTestEventSink,
  IdAllocator.layer,
  CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerTestEventSink, layerTestStores))),
);

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const ITEM_ID = TurnItemId.make("turn-item:command");

function applyFrame(
  state: TerminalOutputState,
  frame: OrchestrationV2CommandOutputFrame,
): TerminalOutputState {
  return frame.kind === "replace"
    ? appendTerminalOutput({ ...EMPTY_TERMINAL_OUTPUT, truncated: frame.truncated }, frame.text)
    : appendTerminalOutput(state, frame.text);
}

const seedThread = Effect.gen(function* () {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const projectId = yield* idAllocator.allocate.project({ fixtureName: "command-output" });
  const threadId = yield* idAllocator.allocate.thread({ fixtureName: "command-output", projectId });
  const thread: OrchestrationV2AppThread = threadFixture({
    id: threadId,
    projectId,
    title: "Command output",
    modelSelection,
    branchPullRequest: null,
    activeOrderKey: null,
    createdAt: now,
  });
  yield* eventSink.write({
    events: [
      events.threadCreated({
        id: yield* idAllocator.allocate.event({ threadId }),
        threadId,
        occurredAt: now,
        payload: thread,
      }),
    ],
  });
  return threadId;
});

const writeCommandItem = (
  threadId: ThreadId,
  fields: Pick<
    Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
    "status" | "output" | "exitCode"
  > & {
    readonly driver?: ProviderDriverKind;
    readonly startedAt?: DateTime.Utc;
  },
) =>
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const { driver = CODEX_DRIVER, startedAt = yield* DateTime.now, ...itemFields } = fields;
    const settled = fields.status !== "running";
    const item: OrchestrationV2TurnItem = {
      id: ITEM_ID,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: { driver, nativeId: "tool-1", strength: "strong" },
      parentItemId: null,
      ordinal: 1,
      title: null,
      startedAt,
      completedAt: settled ? startedAt : null,
      updatedAt: startedAt,
      type: "command_execution",
      input: "yes | head -n 1000000",
      ...itemFields,
    };
    yield* eventSink.write({
      events: [
        events.turnItemUpdated({
          id: yield* idAllocator.allocate.event({ threadId }),
          threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: startedAt,
          payload: item,
        }),
      ],
    });
  });

const subscribeFrames = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const frames = yield* Queue.unbounded<OrchestrationV2CommandOutputFrame | "ended">();
    yield* hub.subscribe({ threadId, itemId: ITEM_ID }).pipe(
      Stream.runForEach((frame) => Queue.offer(frames, frame)),
      Effect.andThen(Queue.offer(frames, "ended")),
      Effect.forkScoped,
    );
    return frames;
  });

const takeFrame = (frames: Queue.Queue<OrchestrationV2CommandOutputFrame | "ended">) =>
  Queue.take(frames).pipe(
    Effect.filterOrElse(
      (frame) => !(frame === "ended"),
      (_frame) => Effect.die("command output stream ended early"),
    ),
  );

const layer = it.layer(layerTest);

layer("CommandOutputHub", (it) => {
  it.effect(
    "a late subscriber gets the running tail, then live appends, then the final output",
    () =>
      Effect.gen(function* () {
        const hub = yield* CommandOutputHub.CommandOutputHub;
        const threadId = yield* seedThread;
        yield* writeCommandItem(threadId, { status: "running" });
        yield* hub.append({
          threadId,
          itemId: ITEM_ID,
          chunk: "\u001b[32mbuilding\u001b[0m\n10%",
        });
        yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "\r55%\u001b[3" });

        const frames = yield* subscribeFrames(threadId);
        const first = yield* takeFrame(frames);
        assert.equal(first.kind, "replace");
        assert.isTrue(first.running);
        let client = applyFrame(EMPTY_TERMINAL_OUTPUT, first);
        assert.equal(client.text, "\u001b[0;32mbuilding\u001b[0m\n55%");

        yield* TestClock.adjust("1 second");
        yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "1m" });
        yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "\r100%\u001b[0m\ndone\n" });
        const append = yield* takeFrame(frames);
        assert.equal(append.kind, "append");
        client = applyFrame(client, append);
        assert.equal(
          client.text,
          normalizeTerminalOutput(
            "\u001b[32mbuilding\u001b[0m\n10%\r55%\u001b[31m\r100%\u001b[0m\ndone\n",
          ).text,
        );

        yield* TestClock.adjust("1 second");
        yield* writeCommandItem(threadId, {
          status: "completed",
          exitCode: 0,
          output: "building\n100%\ndone\n",
        });
        const final = yield* takeFrame(frames);
        assert.deepEqual(final, {
          kind: "replace",
          text: "building\n100%\ndone\n",
          truncated: false,
          running: false,
        });
        assert.equal(yield* Queue.take(frames), "ended");
      }),
  );

  it.effect("a row that is not a known command fails instead of waiting forever", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      const error = yield* hub
        .subscribe({ threadId, itemId: ITEM_ID })
        .pipe(Stream.runDrain, Effect.flip);
      assert.equal(error._tag, "OrchestrationV2CommandOutputError");
      assert.equal(error.message, "No such command.");
    }),
  );

  it.effect("a viewer whose command was evicted for newer ones is resynced, not appended to", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "abc" });
      const frames = yield* subscribeFrames(threadId);
      let client = applyFrame(EMPTY_TERMINAL_OUTPUT, yield* takeFrame(frames));
      assert.equal(client.text, "abc");
      for (let index = 0; index < 64; index += 1) {
        yield* hub.append({
          threadId,
          itemId: TurnItemId.make(`turn-item:other-${index}`),
          chunk: "x",
        });
      }
      yield* TestClock.adjust("1 second");
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "\rX" });
      const next = yield* takeFrame(frames);
      assert.equal(next.kind, "replace");
      client = applyFrame(client, next);
      assert.equal(client.text, "X");
    }),
  );

  it.effect("a finished command sends only its bounded final output", () =>
    Effect.gen(function* () {
      const threadId = yield* seedThread;
      const huge = Array.from({ length: 400_000 }, (_, index) => `line ${index}`).join("\n");
      yield* writeCommandItem(threadId, { status: "failed", exitCode: 1, output: huge });
      const frames = yield* subscribeFrames(threadId);
      const final = yield* takeFrame(frames);
      assert.equal(final.kind, "replace");
      assert.isFalse(final.running);
      assert.isTrue(final.truncated);
      assert.isAtMost(final.text.length, TERMINAL_OUTPUT_TAIL_CHARS);
      assert.isTrue(final.text.endsWith("line 399999"));
      const keptLineCount = final.text.split("\n").length;
      assert.equal(final.droppedLines, 400_000 - keptLineCount);
      assert.equal(yield* Queue.take(frames), "ended");
    }),
  );

  it.effect("a finished command whose output is one huge line still shows its tail", () =>
    Effect.gen(function* () {
      const threadId = yield* seedThread;
      const line = "x".repeat(TERMINAL_OUTPUT_TAIL_CHARS * 8);
      yield* writeCommandItem(threadId, {
        status: "completed",
        exitCode: 0,
        output: `${line}\n`,
      });
      const frames = yield* subscribeFrames(threadId);
      const final = yield* takeFrame(frames);
      assert.equal(final.kind, "replace");
      assert.isTrue(final.truncated);
      assert.isUndefined(final.droppedLines);
      assert.isTrue(final.text.includes("xxxx"));
      assert.isAtMost(final.text.length, TERMINAL_OUTPUT_TAIL_CHARS);
    }),
  );

  it.effect(
    "reports droppedLines on live append deltas, late replace snapshots, and finished tails",
    () =>
      Effect.gen(function* () {
        const hub = yield* CommandOutputHub.CommandOutputHub;
        const threadId = yield* seedThread;
        yield* writeCommandItem(threadId, { status: "running" });

        const earlyFrames = yield* subscribeFrames(threadId);
        const initial = yield* takeFrame(earlyFrames);
        assert.equal(initial.kind, "replace");
        assert.isFalse(initial.truncated);
        assert.isUndefined(initial.droppedLines);

        yield* TestClock.adjust("1 second");
        // Stream 8,000 short lines (~80 KiB > 64 KiB tail) across multiple chunks so the live tail truncates.
        const totalLines = 8_000;
        const batchSize = 1_000;
        for (let start = 0; start < totalLines; start += batchSize) {
          const chunk = Array.from(
            { length: batchSize },
            (_, offset) => `row-${String(start + offset).padStart(5, "0")}\n`,
          ).join("");
          yield* hub.append({ threadId, itemId: ITEM_ID, chunk });
        }
        const overflowFrame = yield* takeFrame(earlyFrames);
        assert.isTrue(overflowFrame.truncated);
        assert.isDefined(overflowFrame.droppedLines);
        assert.isAbove(overflowFrame.droppedLines!, 0);

        // Next small chunk emits a delta append frame carrying the current droppedLines count.
        yield* TestClock.adjust("1 second");
        yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "row-08000\n" });
        const appendFrame = yield* takeFrame(earlyFrames);
        assert.equal(appendFrame.kind, "append");
        assert.isTrue(appendFrame.truncated);
        assert.isDefined(appendFrame.droppedLines);
        assert.isAbove(appendFrame.droppedLines!, 0);

        // Late subscriber gets a replace snapshot with exact droppedLines.
        const lateFrames = yield* subscribeFrames(threadId);
        const lateSnapshot = yield* takeFrame(lateFrames);
        assert.equal(lateSnapshot.kind, "replace");
        assert.isTrue(lateSnapshot.truncated);
        assert.equal(lateSnapshot.droppedLines, appendFrame.droppedLines);

        // Interrupted command without persisted output finishes with the live tail's droppedLines.
        yield* TestClock.adjust("1 second");
        yield* hub.finish({ threadId, itemId: ITEM_ID });
        yield* writeCommandItem(threadId, { status: "interrupted" });
        const finalFrame = yield* takeFrame(lateFrames);
        assert.equal(finalFrame.kind, "replace");
        assert.isFalse(finalFrame.running);
        assert.isTrue(finalFrame.truncated);
        assert.equal(finalFrame.droppedLines, appendFrame.droppedLines);
        assert.equal(yield* Queue.take(lateFrames), "ended");
      }),
  );

  it.effect("an early Claude row's raw Bash result shows as its stdout and stderr", () =>
    Effect.gen(function* () {
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, {
        status: "completed",
        exitCode: 0,
        output: '{"stdout":"built","stderr":"1 warning","interrupted":false}',
        driver: CLAUDE_DRIVER,
        startedAt: DateTime.makeUnsafe("2026-10-03T12:00:00Z"),
      });
      const frames = yield* subscribeFrames(threadId);
      const final = yield* takeFrame(frames);
      assert.equal(final.text, "built\n1 warning");
    }),
  );

  it.effect("providers that only report output in item snapshots still stream", () =>
    Effect.gen(function* () {
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running", output: "step 1\n" });
      const frames = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(frames)).text, "step 1\n");
      yield* TestClock.adjust("1 second");
      yield* writeCommandItem(threadId, { status: "running", output: "step 1\nstep 2\n" });
      const update = yield* takeFrame(frames);
      assert.deepEqual(update, {
        kind: "replace",
        text: "step 1\nstep 2\n",
        truncated: false,
        running: true,
      });
    }),
  );

  it.effect("an interrupted command ends the stream with the output it printed", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "waiting for server\n" });
      const frames = yield* subscribeFrames(threadId);
      yield* takeFrame(frames);
      yield* TestClock.adjust("1 second");
      // Some providers omit stopped-command output; the live tail is released before the settled item persists.
      yield* hub.finish({ threadId, itemId: ITEM_ID });
      yield* writeCommandItem(threadId, { status: "interrupted" });
      const final = yield* takeFrame(frames);
      assert.deepEqual(final, {
        kind: "replace",
        text: "waiting for server\n",
        truncated: false,
        running: false,
      });
      assert.equal(yield* Queue.take(frames), "ended");
    }),
  );

  it.effect("a replacing delta resets a stale live tail without duplicating output", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "retained\n" });
      const existing = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(existing)).text, "retained\n");
      // Queue a throttled append so the replacement must clear it before flushing.
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "stale\n" });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "retained\nmore\n", replace: true });
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* takeFrame(existing), {
        kind: "replace",
        text: "retained\nmore\n",
        truncated: false,
        running: true,
      });
      const late = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(late)).text, "retained\nmore\n");
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "", replace: true });
      yield* TestClock.adjust("1 second");
      assert.equal((yield* takeFrame(existing)).text, "");
      assert.equal((yield* takeFrame(late)).text, "");
    }),
  );

  it.effect("recovers an evicted tail for existing and late viewers on the next append", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      const target = { threadId, itemId: ITEM_ID };
      yield* hub.append({ ...target, chunk: "start", replace: true });
      const existing = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(existing)).text, "start");
      let reads = 0;
      const snapshot = () => {
        reads++;
        return "start middle end";
      };
      yield* hub.append({ ...target, chunk: " middle", snapshot });
      assert.equal(reads, 0);
      for (let index = 0; index < 64; index++) {
        yield* hub.append({
          threadId,
          itemId: TurnItemId.make(`other-${index}`),
          chunk: "busy",
        });
      }
      yield* hub.append({ ...target, chunk: " end", snapshot });
      yield* TestClock.adjust("1 second");
      assert.equal((yield* takeFrame(existing)).text, "start middle end");
      const late = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(late)).text, "start middle end");
      assert.equal(reads, 1);
    }),
  );
});

const envelope =
  '{"stdout":"line 1\\n行 2 🚀","stderr":"é warning","interrupted":false,"requestId":"keep-me"}\n';

const commandItem = (driver: string, startedAt: string) =>
  ({
    id: TurnItemId.make("command"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: {
      driver: ProviderDriverKind.make(driver),
      nativeId: "tool-1",
      strength: "strong",
    },
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: DateTime.makeUnsafe(startedAt),
    completedAt: null,
    updatedAt: DateTime.makeUnsafe(startedAt),
    type: "command_execution",
    input: "node print-json.js",
    output: envelope,
  }) satisfies OrchestrationV2TurnItem;

describe("commandItemOutput", () => {
  it("unwraps an early Claude row's raw Bash result into stdout and stderr", () => {
    expect(
      CommandOutputHub.commandItemOutput(commandItem("claudeAgent", "2026-10-03T12:00:00Z")),
    ).toBe("line 1\n行 2 🚀\né warning");
  });

  it.each([
    ["codex", "2026-10-03T12:00:00Z"],
    ["claudeAgent", "2026-11-01T12:00:00Z"],
  ])("keeps literal JSON a %s command printed at %s", (driver, startedAt) => {
    expect(CommandOutputHub.commandItemOutput(commandItem(driver, startedAt))).toBe(envelope);
  });
});

it.effect("starts from a live update that overtook the read of the stored row", () => {
  const rowRead = Deferred.makeUnsafe<void>();
  const releaseRow = Deferred.makeUnsafe<void>();
  const updateHandled = Deferred.makeUnsafe<void>();
  // Holds the row read open, as a busy reader connection would, while the command prints more.
  const slowStore = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.map(ProjectionStore.ProjectionStoreV2, (delegate) =>
      ProjectionStore.ProjectionStoreV2.of({
        ...delegate,
        getTurnItem: (input) =>
          delegate.getTurnItem(input).pipe(
            Effect.tap(() => Deferred.succeed(rowRead, undefined)),
            Effect.tap(() => Deferred.await(releaseRow)),
          ),
      }),
    ),
  ).pipe(Layer.provide(layerTestStores));
  const observedSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.map(EventSink.EventSinkV2, (delegate) =>
      EventSink.EventSinkV2.of({
        ...delegate,
        // The reader pulls the next element only once it has handled the last.
        stream: (input) =>
          delegate
            .stream(input)
            .pipe(
              Stream.flatMap((stored) =>
                Stream.concat(
                  Stream.succeed(stored),
                  Stream.fromEffectDrain(Deferred.succeed(updateHandled, undefined)),
                ),
              ),
            ),
      }),
    ),
  ).pipe(Layer.provide(layerTestEventSink));
  return Effect.gen(function* () {
    const threadId = yield* seedThread;
    yield* writeCommandItem(threadId, { status: "running", output: "A" });
    const frames = yield* subscribeFrames(threadId);
    yield* Deferred.await(rowRead);
    yield* writeCommandItem(threadId, { status: "running", output: "AB" });
    yield* Deferred.await(updateHandled);
    yield* Deferred.succeed(releaseRow, undefined);
    assert.deepInclude(yield* takeFrame(frames), { kind: "replace", text: "AB", running: true });
    yield* writeCommandItem(threadId, { status: "completed", output: "ABC", exitCode: 0 });
    yield* TestClock.adjust("1 second");
    assert.deepInclude(yield* takeFrame(frames), { text: "ABC", running: false });
    assert.equal(yield* Queue.take(frames), "ended");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        layerTestEventSink,
        IdAllocator.layer,
        CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(observedSink, slowStore))),
      ),
    ),
  );
});
