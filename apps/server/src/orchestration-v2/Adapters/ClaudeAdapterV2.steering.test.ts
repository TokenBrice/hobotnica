import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  MessageId,
  type OrchestrationV2ProviderThread,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { makeClaudeSteering } from "./ClaudeAdapterV2.turns.ts";
import type { ClaudeSessionContext } from "./ClaudeAdapterV2.session.ts";
import type { ActiveClaudeTurnContext } from "./ClaudeAdapterV2.types.ts";
import { ClaudeAgentSdkQueryRunnerError } from "./claudeQueryErrors.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../../provider/ClaudeModelCatalog.ts";
import { provideAdapterTestServices } from "./adapterTestServices.testkit.ts";
import {
  claudeSdkFrame,
  encodeJsonString,
  lastProviderTurn,
  makeAssistantTextFrame,
  makeClaudeTestTurnInput,
  makeResultFrame,
  makeWakeHarnessWithOptions,
  WAKE_NATIVE_SESSION,
} from "./ClaudeAdapterV2.testkit.ts";

const threadId = ThreadId.make("thread-steer-race");
const providerTurnId = ProviderTurnId.make("provider-turn-steer-race");

const makeHarness = Effect.fnUntraced(function* (input: {
  readonly streamEnded?: boolean;
  readonly onPending?: (turn: ActiveClaudeTurnContext) => void;
  /** Runs while a settlement waits for the frame lock. */
  readonly beforeSettle?: (turn: ActiveClaudeTurnContext) => void;
  readonly offer: (
    turn: ActiveClaudeTurnContext,
    onQueued: () => void,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
}) {
  const statuses: Array<string> = [];
  const finalized: Array<SDKResultMessage | undefined> = [];
  let offers = 0;
  const turn = {
    providerTurnId,
    steersClosed: false,
    steerUuids: new Set(),
    pendingSteers: new Map(),
    heldResult: undefined,
    input: {
      modelSelection: { instanceId: "claude", model: "claude-opus-5-6" },
      runtimePolicy: { cwd: null },
    },
  } as unknown as ActiveClaudeTurnContext;
  const query = {
    nativeThreadId: "native-steer-race",
    streamEnded: input.streamEnded ?? false,
    query: {
      offer: (_message: unknown, onQueued: () => void) =>
        Effect.suspend(() => {
          offers += 1;
          return input.offer(turn, onQueued);
        }),
    },
  };
  const ctx = {
    adapter: {
      loadModelCatalog: Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
      random: { uuidV4: () => Effect.succeed("00000000-0000-4000-8000-000000000001") },
      userInvocableSkills: () => Effect.succeed([]),
      reportedContextWindows: new Map(),
      spawner: {},
      path: {},
      fileSystem: {},
      attachmentsDir: "/unused",
    },
    state: {
      queryContext: yield* Ref.make(query),
      activeTurn: yield* Ref.make(turn),
      steeredTurns: yield* Ref.make(new Set()),
      pdfBudgets: new Map(),
      deliveredAppContext: new Map(),
    },
    ops: {
      settleExclusively: (settle: Effect.Effect<void>) =>
        Effect.sync(() => input.beforeSettle?.(turn)).pipe(Effect.andThen(settle)),
      persistAttachmentBudget: () => Effect.void,
      scheduleSteerBackgroundMoves: () => Effect.void,
      emitSteerStatus: (_turn: unknown, _messageId: unknown, status: string) =>
        Effect.sync(() => {
          statuses.push(status);
          if (status === "pending") input.onPending?.(turn);
        }),
      finalizeActiveTurn: (requested: { readonly result?: SDKResultMessage }) =>
        Effect.sync(() => void finalized.push(requested.result)),
    },
  } as unknown as ClaudeSessionContext;
  const steer = makeClaudeSteering(ctx).steerTurn({
    threadId,
    runId: RunId.make("run-steer-race"),
    providerThread: {
      id: ProviderThreadId.make("provider-thread-steer-race"),
    } as OrchestrationV2ProviderThread,
    providerTurnId,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make("message-steer-race"),
      text: "Steer",
      attachments: [],
    },
  });
  return { turn, steer, statuses, finalized, offers: () => offers };
});

const offerFailure = new ClaudeAgentSdkQueryRunnerError({
  method: "offer",
  cause: new Error("closed"),
});

describe("ClaudeAdapterV2 steering races", () => {
  it.effect("never offers a steer whose turn started finalizing while it was announced", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        // finalizeActiveTurn closes steering before it flushes text and drains pendingSteers.
        onPending: (turn) => {
          turn.steersClosed = true;
        },
        offer: () => Effect.void,
      });
      const error = yield* Effect.flip(harness.steer);
      assert.equal(error._tag, "ProviderAdapterSteerDeclinedError");
      assert.equal(harness.offers(), 0);
      // Finalization still finds the steer and settles it exactly once.
      assert.equal(harness.turn.pendingSteers.size, 1);
      assert.deepEqual(harness.statuses, ["pending"]);
    }),
  );

  it.effect("leaves a failed offer's steer to a finalization already under way", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        offer: (turn) =>
          Effect.suspend(() => {
            turn.steersClosed = true;
            return Effect.fail(offerFailure);
          }),
      });
      yield* Effect.flip(harness.steer);
      assert.equal(harness.turn.pendingSteers.size, 1);
      assert.deepEqual(harness.statuses, ["pending"]);
    }),
  );

  it.effect("keeps a queued steer registered when its offer is interrupted while logging", () =>
    Effect.gen(function* () {
      const logging = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        offer: (turn, onQueued) =>
          Effect.sync(() => {
            turn.heldResult = { type: "result" } as SDKResultMessage;
            onQueued();
          }).pipe(
            Effect.andThen(Deferred.succeed(logging, undefined)),
            Effect.andThen(Effect.never),
          ),
      });
      const steering = yield* harness.steer.pipe(Effect.forkChild);
      yield* Deferred.await(logging);
      yield* Fiber.interrupt(steering);
      // Claude still runs it, so its outcome decides the status and the held result.
      assert.equal(harness.turn.pendingSteers.size, 1);
      assert.deepEqual(harness.statuses, ["pending"]);
      assert.deepEqual(harness.finalized, []);
    }),
  );

  it.effect("ends the turn on the result held for a steer whose offer fails", () =>
    Effect.gen(function* () {
      const held = { type: "result" } as SDKResultMessage;
      const harness = yield* makeHarness({
        offer: (turn) =>
          Effect.suspend(() => {
            turn.heldResult = held;
            return Effect.fail(offerFailure);
          }),
      });
      yield* Effect.flip(harness.steer);
      assert.equal(harness.turn.pendingSteers.size, 0);
      assert.deepEqual(harness.statuses, ["pending", "completed"]);
      assert.deepEqual(harness.finalized, [held]);
    }),
  );

  it.effect("leaves a held result to a frame that settles the turn first", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        offer: (turn) =>
          Effect.suspend(() => {
            turn.heldResult = { type: "result" } as SDKResultMessage;
            return Effect.fail(offerFailure);
          }),
        beforeSettle: (turn) => {
          turn.steersClosed = true;
        },
      });
      yield* Effect.flip(harness.steer);
      assert.deepEqual(harness.finalized, []);
    }),
  );
});

const makeSteerableTurn = Effect.fnUntraced(function* (
  options?: Parameters<typeof makeWakeHarnessWithOptions>[0],
) {
  const harness = yield* makeWakeHarnessWithOptions(options);
  const startTurn = Effect.fnUntraced(function* (attemptId: string) {
    const input = makeClaudeTestTurnInput({
      threadId: harness.threadId,
      providerThread: harness.providerThread,
      now: yield* DateTime.now,
      attemptId: RunAttemptId.make(attemptId),
      text: "Run the slow build.",
      attachments: [],
    });
    yield* harness.runtime.startTurn(input);
    yield* harness.until(() => harness.events.some((e) => e.type === "provider_turn.updated"));
    return input;
  });
  const input = yield* startTurn("attempt-steering");
  const turnId = lastProviderTurn(harness.events)!.id;
  const steer = (id: string) =>
    harness.runtime.steerTurn({
      threadId: harness.threadId,
      runId: input.runId,
      providerThread: harness.providerThread,
      providerTurnId: turnId,
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(id),
        text: `Steer ${id}`,
        attachments: [],
      },
    });
  const steerStatuses = () =>
    harness.events.flatMap((event) =>
      event.type === "steer.updated" ? [`${event.messageId}:${event.status}`] : [],
    );
  const interrupt = harness.runtime.interruptTurn({
    providerThread: harness.providerThread,
    providerTurnId: turnId,
  });
  return { harness, startTurn, steer, steerStatuses, interrupt };
});

const echoing = (frame: SDKMessage, uuid: string) =>
  claudeSdkFrame({ ...frame, user_message_uuid: uuid });

const lifecycle = (uuid: string, state: string) =>
  claudeSdkFrame({
    type: "command_lifecycle",
    command_uuid: uuid,
    state,
    uuid: `lifecycle-${state}-${uuid}`,
    session_id: WAKE_NATIVE_SESSION,
  });

describe("ClaudeAdapterV2 steers around a turn's end", () => {
  it.effect("continues when Claude aborts for a steer that waited behind a held result", () =>
    Effect.gen(function* () {
      const { harness, steer, steerStatuses } = yield* makeSteerableTurn();
      yield* steer("first");
      yield* steer("second");
      const [prompt, first, second] = [0, 1, 2].map(harness.promptUuid) as [string, string, string];
      for (const frame of [
        echoing(makeResultFrame({ uuid: "result-prompt", result: "Built." }), prompt),
        lifecycle(first, "started"),
        echoing(
          makeResultFrame({
            uuid: "result-first",
            result: "",
            terminalReason: "aborted_streaming",
          }),
          first,
        ),
        lifecycle(second, "started"),
        makeAssistantTextFrame({ uuid: "reply-second", text: "Second steer reply." }),
        echoing(makeResultFrame({ uuid: "result-second", result: "Second steer reply." }), second),
      ]) {
        yield* harness.offerAndWait(frame);
      }
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      assert.isTrue(
        harness.events.some(
          (event) =>
            event.type === "message.updated" && event.message.text === "Second steer reply.",
        ),
      );
      assert.deepEqual(steerStatuses(), [
        "first:pending",
        "second:pending",
        "first:completed",
        "second:completed",
      ]);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("ends the turn once when a steer fails after Claude's result arrived", () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<void>();
      const refuse = yield* Deferred.make<void>();
      let offers = 0;
      const { harness, startTurn, steer } = yield* makeSteerableTurn({
        offer: () =>
          Effect.suspend(() =>
            ++offers === 2
              ? Deferred.succeed(offered, undefined).pipe(
                  Effect.andThen(Deferred.await(refuse)),
                  Effect.andThen(Effect.fail(offerFailure)),
                )
              : Effect.void,
          ),
      });
      const steering = yield* steer("late").pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(offered);
      yield* harness.offerAndWait(makeResultFrame({ uuid: "result-held", result: "Built." }));
      assert.lengthOf(harness.terminalEvents(), 0);
      yield* Deferred.succeed(refuse, undefined);
      yield* Fiber.join(steering);
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");

      yield* startTurn("attempt-after-failed-steer");
      yield* harness.offerAndWait(makeResultFrame({ uuid: "result-next", result: "Next." }));
      yield* Queue.take(harness.terminalReceipts);
      assert.lengthOf(harness.terminalEvents(), 2);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("refuses a turn while another is still opening Claude", () =>
    Effect.gen(function* () {
      const renaming = yield* Deferred.make<void>();
      const renamed = yield* Deferred.make<void>();
      const harness = yield* makeWakeHarnessWithOptions({
        renameSession: () =>
          Deferred.succeed(renaming, undefined).pipe(Effect.andThen(Deferred.await(renamed))),
      });
      const now = yield* DateTime.now;
      const startTurn = (attemptId: string) =>
        harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make(attemptId),
            text: "Go.",
            title: "Opening",
            nativeThreadHasTurns: true,
            attachments: [],
          }),
        );
      const first = yield* startTurn("attempt-opening-1").pipe(Effect.forkChild);
      yield* Deferred.await(renaming);
      const refused = yield* Effect.flip(startTurn("attempt-opening-2"));
      assert.propertyVal(refused.cause, "reason", "previous_turn_active");

      yield* Deferred.succeed(renamed, undefined);
      yield* Fiber.join(first);
      yield* harness.offerAndWait(makeResultFrame({ uuid: "result-opening-1", result: "Done." }));
      yield* Queue.take(harness.terminalReceipts);
      yield* startTurn("attempt-opening-3");
      assert.lengthOf(harness.offeredMessages, 2);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("declines a steer once Claude's process is gone", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ offer: () => Effect.void, streamEnded: true });
      const error = yield* Effect.flip(harness.steer);
      assert.equal(error._tag, "ProviderAdapterSteerDeclinedError");
      assert.equal(harness.offers(), 0);
      assert.deepEqual(harness.statuses, []);
    }),
  );
});

const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;

// Where Claude keeps this session's transcript, in a config directory of its own.
const makeSavedTranscript = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-steer-stop-" });
  const projectDir = path.join(configDir, "projects", "-workspace");
  yield* fileSystem.makeDirectory(projectDir, { recursive: true });
  const file = path.join(projectDir, `${WAKE_NATIVE_SESSION}.jsonl`);
  yield* fileSystem.writeFileString(file, "");
  return {
    environment: { CLAUDE_CONFIG_DIR: configDir },
    file,
    write: (content: string) => fileSystem.writeFileString(file, content),
  };
});

const removedFromQueue = (commandUuid: string, reason: string) =>
  encodeJsonString({ type: "queue-operation", operation: "remove", commandUuid, reason });

describe("ClaudeAdapterV2 steers Claude read before Stop", () => {
  // Stop can beat the SDK echo even though the next process resumes the steer.
  it.effect.each([true, false])(
    "only confirms steers with a complete record (tail starts on a line boundary: %s)",
    (atBoundary) =>
      Effect.gen(function* () {
        const transcript = yield* makeSavedTranscript;
        const { harness, steer, steerStatuses, interrupt } = yield* makeSteerableTurn({
          environment: transcript.environment,
          close: (messages) => Queue.shutdown(messages),
        });
        yield* harness.offerAndWait(
          echoing(
            makeAssistantTextFrame({ uuid: "reviewing", text: "Reviewing." }),
            harness.promptUuid(0),
          ),
        );
        yield* steer("recorded");
        yield* steer("queued");
        const absorbed = removedFromQueue(harness.promptUuid(1), "absorbed_mid_turn");
        const cancelled = removedFromQueue(harness.promptUuid(2), "cancelled");
        const tail = `${absorbed}\n${cancelled}\n`.padEnd(TRANSCRIPT_TAIL_BYTES);
        // A one-byte indent puts the cut inside a line whose suffix still parses as JSON.
        yield* transcript.write(`{"type":"user"}\n${atBoundary ? "" : " "}${tail}`);

        yield* interrupt;
        assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
        assert.deepEqual(steerStatuses().slice(2), [
          `recorded:${atBoundary ? "completed" : "cancelled"}`,
          "queued:cancelled",
        ]);
        const notices = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
            ? [event.turnItem.message ?? ""]
            : [],
        );
        assert.lengthOf(notices, atBoundary ? 1 : 2);
        assert.include(notices.at(-1), "Steer queued");
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("a stalled transcript open cannot block Stop", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const transcript = yield* makeSavedTranscript;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { harness, steer, steerStatuses, interrupt } = yield* makeSteerableTurn({
        environment: transcript.environment,
        close: (messages) => Queue.shutdown(messages),
        fileSystem: {
          ...fileSystem,
          open: (path, options) =>
            path === transcript.file
              ? Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.uninterruptible,
                  Effect.andThen(fileSystem.open(path, options)),
                )
              : fileSystem.open(path, options),
        },
      });
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      yield* steer("unread");
      const stop = yield* interrupt.pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      assert.lengthOf(harness.terminalEvents(), 0);
      yield* TestClock.adjust("500 millis");
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
      yield* Fiber.join(stop);
      assert.deepEqual(steerStatuses(), ["unread:pending", "unread:cancelled"]);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each(["closed", "live"] as const)(
    "confirms an absorbed steer when a retry-budget stop fails the turn (%s)",
    (mode) =>
      Effect.gen(function* () {
        const transcript = yield* makeSavedTranscript;
        const interruptSent = yield* Deferred.make<void>();
        const { harness, steer, steerStatuses } = yield* makeSteerableTurn({
          environment: transcript.environment,
          interrupt: Deferred.succeed(interruptSent, undefined).pipe(Effect.asVoid),
          ...(mode === "closed"
            ? { close: (messages: Queue.Queue<SDKMessage>) => Queue.shutdown(messages) }
            : {}),
        });
        yield* steer("recorded");
        yield* steer("queued");
        yield* transcript.write(
          `${removedFromQueue(harness.promptUuid(1), "absorbed_mid_turn")}\n`,
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "api_retry",
            attempt: 1,
            max_retries: 10,
            retry_delay_ms: 600,
            error_status: 503,
            error: "server_error",
            uuid: "retry-before-stop",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* TestClock.adjust("10 minutes");
        yield* Deferred.await(interruptSent);
        if (mode === "live") {
          yield* Queue.offer(
            harness.sdkMessages,
            makeResultFrame({ uuid: "stopped-result", result: "" }),
          );
        }
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.code, "api_error_503");
        // Nothing can read the other steer once the process exits, so it runs as the next turn.
        assert.deepEqual(steerStatuses().slice(2), [
          "recorded:completed",
          ...(mode === "live" ? ["queued:cancelled"] : []),
        ]);
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );
});
