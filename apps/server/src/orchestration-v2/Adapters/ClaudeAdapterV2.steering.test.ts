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
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { makeClaudeSteering } from "./ClaudeAdapterV2.turns.ts";
import type { ClaudeSessionContext } from "./ClaudeAdapterV2.session.ts";
import type { ActiveClaudeTurnContext } from "./ClaudeAdapterV2.types.ts";
import { ClaudeAgentSdkQueryRunnerError } from "./claudeQueryErrors.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../../provider/ClaudeModelCatalog.ts";
import { provideAdapterTestServices } from "./adapterTestServices.testkit.ts";
import {
  claudeSdkFrame,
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
