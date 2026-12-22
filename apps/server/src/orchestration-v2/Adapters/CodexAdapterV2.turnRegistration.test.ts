import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { makeCodexNotifications } from "./CodexAdapterV2.notifications.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";
import { makeCodexTurnRegistry } from "./CodexAdapterV2.turnRegistry.ts";
import type { ActiveCodexTurnContext } from "./CodexAdapterV2.types.ts";

const turnId = "native-turn-registration";
const threadId = "native-thread-registration";
const turn = { nativeTurnId: turnId } as unknown as ActiveCodexTurnContext;
const item = { type: "contextCompaction", id: "compaction-1" } as const;

const makeHarness = Effect.gen(function* () {
  const activeTurns = yield* Ref.make<ReadonlyMap<string, ActiveCodexTurnContext>>(new Map());
  const settledTurns = yield* Ref.make<ReadonlyMap<string, ActiveCodexTurnContext>>(new Map());
  const terminalized = yield* Ref.make<ReadonlySet<string>>(new Set());
  const permit = yield* Semaphore.make(1);
  const compactions: Array<string> = [];
  const ops = {
    completeProviderRetry: () => Effect.void,
    emitCompactionItem: (_context: unknown, _itemId: string, status: string) =>
      Effect.sync(() => void compactions.push(status)),
  };
  const ctx = {
    adapter: { adapterOptions: { idAllocator: {} } },
    state: {
      activeTurns,
      settledTurns,
      terminalizedNonCompletedNativeTurns: terminalized,
      turnTerminalizationPermit: permit,
      threadsAwaitingContextRestore: yield* Ref.make(new Set<string>()),
      unknownOutcomeCommandItemsByTurn: new Map(),
    },
    ops,
  } as unknown as CodexSessionContext;
  const registry = makeCodexTurnRegistry(ctx);
  Object.assign(ops, registry);
  return {
    activeTurns,
    settledTurns,
    terminalized,
    permit,
    compactions,
    registry,
    notifications: makeCodexNotifications(ctx),
    register: permit.withPermits(1)(Ref.set(activeTurns, new Map([[turnId, turn]]))),
  };
});

const started = { threadId, turnId, item, startedAtMs: 0 } as Parameters<
  CodexOps["onItemStarted"]
>[0];
const completed = { threadId, turnId, item, completedAtMs: 0 } as Parameters<
  CodexOps["onItemCompleted"]
>[0];

describe("Codex turn registration", () => {
  it.effect("an item that beats its turn lets the turn register, then applies in order", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      // Codex stdout is read serially, so the completion is handled after the start.
      const items = yield* h.notifications
        .onItemStarted(started)
        .pipe(Effect.andThen(h.notifications.onItemCompleted(completed)), Effect.forkChild);
      yield* Effect.yieldNow;
      yield* h.register;
      yield* Fiber.join(items);
      assert.deepEqual(h.compactions, ["running", "completed"]);
    }),
  );

  it.effect("a completed item that beats its turn lets the turn register", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      const items = yield* Effect.forkChild(h.notifications.onItemCompleted(completed));
      yield* Effect.yieldNow;
      yield* h.register;
      yield* Fiber.join(items);
      assert.deepEqual(h.compactions, ["completed"]);
    }),
  );

  it.effect("a lookup for a turn that already ended does not wait for it", () =>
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
      assert.isBelow(yields, 10);
      yield* Fiber.interrupt(counter);
    }),
  );
});
