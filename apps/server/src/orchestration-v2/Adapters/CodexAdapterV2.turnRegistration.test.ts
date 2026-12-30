import { RunAttemptId } from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { makeCodexNotifications } from "./CodexAdapterV2.notifications.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";
import { makeCodexTurnRegistry } from "./CodexAdapterV2.turnRegistry.ts";
import type {
  ActiveCodexTurnContext,
  PendingCodexRootTurn,
  PendingCodexSubagentTurnStarted,
} from "./CodexAdapterV2.types.ts";
import {
  codexReplayPreamble,
  makeCodexReplayHarness,
  makeCodexReplayTranscript,
  makeCodexReplayTurn,
  makeCodexTestTurnInput,
} from "./CodexAdapterV2.testkit.ts";
import { provideAdapterTestServices } from "./adapterTestServices.testkit.ts";

const turnId = "native-turn-registration";
const threadId = "native-thread-registration";
const turn = { nativeTurnId: turnId } as unknown as ActiveCodexTurnContext;
const item = { type: "contextCompaction", id: "compaction-1" } as const;

const makeHarness = Effect.gen(function* () {
  const activeTurns = yield* Ref.make<ReadonlyMap<string, ActiveCodexTurnContext>>(new Map());
  const settledTurns = yield* Ref.make<ReadonlyMap<string, ActiveCodexTurnContext>>(new Map());
  const terminalized = yield* Ref.make<ReadonlySet<string>>(new Set());
  const pendingRootTurns = yield* Ref.make<ReadonlyMap<string, PendingCodexRootTurn>>(new Map());
  const pendingSubagentTurns = yield* Ref.make<
    ReadonlyMap<string, ReadonlyArray<PendingCodexSubagentTurnStarted>>
  >(new Map());
  const permit = yield* Semaphore.make(1);
  const compactions: Array<string> = [];
  const appendedDeltas: Array<string> = [];
  const finalized: Array<string> = [];
  const ops = {
    retryCapacityFailure: () => Effect.succeed(false),
    finalizeCodexTurn: (terminal: { readonly nativeTurnId: string; readonly status: string }) =>
      Effect.sync(() => void finalized.push(`${terminal.nativeTurnId}:${terminal.status}`)),
    completeProviderRetry: () => Effect.void,
    emitCompactionItem: (_context: unknown, _itemId: string, status: string) =>
      Effect.sync(() => void compactions.push(status)),
    agentMessageDeltas: {
      append: (payload: { readonly delta: string }) =>
        Effect.sync(() => void appendedDeltas.push(payload.delta)),
    },
  };
  const ctx = {
    adapter: { adapterOptions: { idAllocator: {} } },
    state: {
      activeTurns,
      settledTurns,
      pendingRootTurns,
      pendingSubagentTurns,
      terminalizedNonCompletedNativeTurns: terminalized,
      turnTerminalizationPermit: permit,
      threadsAwaitingContextRestore: yield* Ref.make(new Set<string>()),
      interruptingNativeTurns: yield* Ref.make(new Set<string>()),
      unknownOutcomeCommandItemsByTurn: new Map(),
    },
    ops,
  } as unknown as CodexSessionContext;
  const registry = makeCodexTurnRegistry(ctx);
  Object.assign(ops, registry);
  const reservePending = Effect.gen(function* () {
    const pending: PendingCodexRootTurn = {
      turnInput: {} as PendingCodexRootTurn["turnInput"],
      admitted: yield* Deferred.make<ActiveCodexTurnContext | undefined>(),
      earlyEvents: [],
    };
    yield* registry.reservePendingRootTurn(threadId, pending);
    return pending;
  });
  const admit = (pending: PendingCodexRootTurn) =>
    permit.withPermits(1)(
      Effect.gen(function* () {
        yield* Ref.set(activeTurns, new Map([[turnId, turn]]));
        yield* registry.clearPendingRootTurn(threadId, pending);
        for (const entry of pending.earlyEvents?.splice(0) ?? []) {
          if (entry.nativeTurnId === turnId) {
            yield* entry.replay();
          }
        }
        yield* Deferred.succeed(pending.admitted, turn);
      }),
    );
  return {
    activeTurns,
    settledTurns,
    terminalized,
    pendingRootTurns,
    pendingSubagentTurns,
    permit,
    compactions,
    appendedDeltas,
    finalized,
    registry,
    notifications: makeCodexNotifications(ctx),
    reservePending,
    admit,
  };
});

const started = { threadId, turnId, item, startedAtMs: 0 } as Parameters<
  CodexOps["onItemStarted"]
>[0];
const completed = { threadId, turnId, item, completedAtMs: 0 } as Parameters<
  CodexOps["onItemCompleted"]
>[0];

describe("Codex turn registration", () => {
  it.effect("an item that beats its turn buffers without blocking and applies in order", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      const pending = yield* h.reservePending;
      // Codex stdout is read serially: both notifications return immediately while start is pending.
      yield* h.notifications.onItemStarted(started);
      yield* h.notifications.onItemCompleted(completed);
      assert.deepEqual(h.compactions, []);
      yield* h.admit(pending);
      assert.deepEqual(h.compactions, ["running", "completed"]);
    }),
  );

  it.effect("a completed item that beats its turn buffers and replays on admission", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      const pending = yield* h.reservePending;
      yield* h.notifications.onItemCompleted(completed);
      assert.deepEqual(h.compactions, []);
      yield* h.admit(pending);
      assert.deepEqual(h.compactions, ["completed"]);
    }),
  );

  it.effect(
    "a lookup or late delta for an ended or unknown turn returns with zero yield spin",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* Ref.set(h.settledTurns, new Map([[turnId, turn]]));
        yield* Ref.set(h.terminalized, new Set(["native-turn-failed"]));
        let yields = 0;
        const counter = yield* Effect.yieldNow.pipe(
          Effect.andThen(Effect.sync(() => void yields++)),
          Effect.forever,
          Effect.forkChild,
        );
        assert.isUndefined(yield* h.registry.awaitActiveTurn(turnId));
        assert.isUndefined(yield* h.registry.awaitActiveTurn("native-turn-failed"));
        assert.isUndefined(yield* h.registry.awaitActiveTurn("native-turn-unknown"));
        yield* h.notifications.onAgentMessageDelta({
          threadId,
          turnId: "native-turn-unknown",
          itemId: "msg-late",
          delta: "stale chunk",
        });
        assert.deepEqual(h.appendedDeltas, []);
        assert.equal(yields, 0);
        yield* Fiber.interrupt(counter);
      }),
  );

  it.effect.each([
    { name: "without turn/started", includeTurnStarted: false },
    { name: "with turn/started", includeTurnStarted: true },
  ])(
    "finalizes a fast turn/completed arriving before turn/start resolves ($name)",
    ({ name, includeTurnStarted }) =>
      Effect.gen(function* () {
        const nativeThreadId = `fast-complete-thread-${includeTurnStarted ? "started" : "bare"}`;
        const nativeTurnId = `fast-complete-turn-${includeTurnStarted ? "started" : "bare"}`;
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId,
          prompt: "Quick answer",
        });
        const turnStartIdx = preamble.findIndex(
          (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
        );
        const turnStartRequest = preamble[turnStartIdx]!;
        const turnStartResponse = preamble[turnStartIdx + 1]!;
        const turnStartedNotification = preamble[turnStartIdx + 2]!;
        const earlyComplete = {
          type: "emit_inbound" as const,
          label: "early turn/completed",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
            },
          },
        };
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `fast-turn-completed-${name.replace(/\s+/g, "-")}`,
            entries: [
              ...preamble.slice(0, turnStartIdx),
              turnStartRequest,
              earlyComplete,
              ...(includeTurnStarted ? [turnStartedNotification] : []),
              turnStartResponse,
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`fast-complete-${includeTurnStarted}`),
            text: "Quick answer",
          }),
        );
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  const completeTurn = (id: string, status: "completed" | "interrupted") =>
    ({
      threadId,
      turn: makeCodexReplayTurn({ id, status }),
    }) as unknown as Parameters<CodexOps["onTurnCompleted"]>[0];
  const priorId = "native-turn-prior";

  it.effect.each([
    { name: "new then an unknown prior", order: [turnId, priorId], priorEnded: false },
    { name: "an unknown prior then new", order: [priorId, turnId], priorEnded: false },
    { name: "new then an ended prior", order: [turnId, priorId], priorEnded: true },
    { name: "an ended prior then new", order: [priorId, turnId], priorEnded: true },
  ])("finalizes only the admitted turn when completions arrive as $name", ({ order, priorEnded }) =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      if (priorEnded) yield* Ref.set(h.terminalized, new Set([priorId]));
      const pending = yield* h.reservePending;
      for (const id of order) {
        yield* h.notifications.onTurnCompleted(
          completeTurn(id, id === turnId ? "completed" : "interrupted"),
        );
      }
      assert.deepEqual(h.finalized, []);
      yield* Ref.set(h.activeTurns, new Map([[turnId, turn]]));
      const admit = h.permit.withPermits(1)(
        h.registry.admitPendingRootTurn(threadId, pending, { id: turnId }),
      );
      yield* admit;
      assert.deepEqual(h.finalized, [`${turnId}:completed`]);
      assert.equal((yield* Ref.get(h.pendingRootTurns)).size, 0);
      // The start has left, so its saved completions are gone with it.
      yield* admit;
      assert.deepEqual(h.finalized, [`${turnId}:completed`]);
    }),
  );

  it.effect("late completions of ended turns cannot push out the one the start needs", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      const ended = Array.from({ length: 64 }, (_, index) => `${priorId}-${index}`);
      yield* Ref.set(h.terminalized, new Set(ended.slice(0, 32)));
      yield* Ref.set(h.settledTurns, new Map(ended.slice(32).map((id) => [id, turn])));
      const pending = yield* h.reservePending;
      yield* h.notifications.onTurnCompleted(completeTurn(turnId, "completed"));
      for (const id of ended) {
        yield* h.notifications.onTurnCompleted(completeTurn(id, "interrupted"));
      }
      yield* Ref.set(h.activeTurns, new Map([[turnId, turn]]));
      yield* h.permit.withPermits(1)(
        h.registry.admitPendingRootTurn(threadId, pending, { id: turnId }),
      );
      assert.deepEqual(h.finalized, [`${turnId}:completed`]);
    }),
  );

  it.effect(
    "projects early command and compaction items arriving before turn/start response and turn/started",
    () =>
      Effect.gen(function* () {
        const nativeThreadId = "early-items-serial-thread";
        const nativeTurnId = "early-items-serial-turn";
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId,
          prompt: "Run early items",
        });
        const turnStartIdx = preamble.findIndex(
          (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
        );
        const turnStartRequest = preamble[turnStartIdx]!;
        const turnStartResponse = preamble[turnStartIdx + 1]!;
        const turnStartedNotification = preamble[turnStartIdx + 2]!;
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "early-items-before-turn-start-response",
            entries: [
              ...preamble.slice(0, turnStartIdx),
              turnStartRequest,
              {
                type: "emit_inbound",
                label: "early command started",
                frame: {
                  method: "item/started",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    startedAtMs: 1_782_622_441_000,
                    item: {
                      type: "commandExecution",
                      id: "early-cmd-1",
                      command: "echo hi",
                      cwd: "/work",
                      status: "inProgress",
                      commandActions: [],
                    },
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "early command completed",
                frame: {
                  method: "item/completed",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    completedAtMs: 1_782_622_441_500,
                    item: {
                      type: "commandExecution",
                      id: "early-cmd-1",
                      command: "echo hi",
                      cwd: "/work",
                      status: "completed",
                      exitCode: 0,
                      aggregatedOutput: "hi\n",
                      commandActions: [],
                    },
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "early compaction started",
                frame: {
                  method: "item/started",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    startedAtMs: 1_782_622_442_000,
                    item: { type: "contextCompaction", id: "early-compact-1" },
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "early compaction completed",
                frame: {
                  method: "item/completed",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    completedAtMs: 1_782_622_442_500,
                    item: { type: "contextCompaction", id: "early-compact-1" },
                  },
                },
              },
              turnStartResponse,
              turnStartedNotification,
              {
                type: "emit_inbound",
                label: "turn/completed",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("early-items-attempt"),
            text: "Run early items",
          }),
        );
        yield* harness.firstTerminal;
        const projected = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          (event.turnItem.type === "command_execution" || event.turnItem.type === "compaction")
            ? [[event.turnItem.type, event.turnItem.status]]
            : [],
        );
        assert.deepEqual(projected, [
          ["command_execution", "running"],
          ["command_execution", "completed"],
          ["compaction", "running"],
          ["compaction", "completed"],
        ]);
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );
});
