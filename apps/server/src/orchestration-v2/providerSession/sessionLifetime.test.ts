import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2ProviderThread,
  ProviderSessionId,
  ThreadId,
  ProviderThreadId,
  ProviderTurnId,
  ProviderDriverKind,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Ref from "effect/Ref";
import * as Deferred from "effect/Deferred";
import * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as KeyedLock from "../../lib/KeyedLock.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { makeReleaseRecords } from "./releaseRecords.ts";
import { makeSessionRuntime } from "./sessionRuntime.ts";
import { makeSessionEventPump } from "./sessionEventPump.ts";
import { busyTurnKey, makeSessionLifetime } from "./sessionLifetime.ts";
import type { LiveSessionEntry } from "./sessionTypes.ts";

const threadId = ThreadId.make("thread");
const providerSessionId = ProviderSessionId.make("shared");
const providerThreadId = ProviderThreadId.make("native");
const providerTurnId = ProviderTurnId.make("turn");
const driver = ProviderDriverKind.make("codex");
const makeEntry = Effect.gen(function* () {
  const runtime = { driver, providerSessionId, providerSession: { status: "ready" } };
  return {
    runtime,
    exposedRuntime: runtime,
    attachedThreadIds: new Set([threadId]),
    requestEventPermit: yield* Semaphore.make(1),
    loadedProviderThreadKeyByThread: new Map(),
  } as unknown as LiveSessionEntry;
});

it.effect("releases only the threads that did not reopen the shared session", () =>
  Effect.gen(function* () {
    const other = ThreadId.make("other");
    const old = { ...(yield* makeEntry), attachedThreadIds: new Set([threadId, other]) };
    const replacement = yield* makeEntry;
    const sessions = yield* Ref.make(new Map([[providerSessionId, replacement]]));
    const writes: unknown[] = [];
    const records = makeReleaseRecords({
      sessionOpen: yield* KeyedLock.make<ProviderSessionId>(),
      sessions,
      idAllocator: { allocate: { event: () => Effect.succeed("event") } },
      eventSink: {
        write: ({
          events,
        }: {
          events: { threadId: ThreadId; payload: { status: string; lastError: string } }[];
        }) =>
          Effect.sync(() => {
            for (const event of events)
              writes.push([event.threadId, event.payload.status, event.payload.lastError]);
          }),
      },
      projectionStore: { getThreadRecords: () => Effect.succeed({ runtimeRequests: [] }) },
    } as unknown as Parameters<typeof makeReleaseRecords>[0]);
    yield* records.writeReleaseRecords({
      entry: old,
      reason: "runtime_error",
      detail: "Runtime closed",
      releasedAt: yield* DateTime.now,
      releasedProviderThreads: [],
    });
    assert.deepEqual(writes, [[other, "error", "Runtime closed"]]);
  }),
);

it.effect("guards the first release write while opening the same session ID", () =>
  Effect.gen(function* () {
    const old = yield* makeEntry;
    const replacement = yield* makeEntry;
    const sessions = yield* Ref.make(new Map([[providerSessionId, replacement]]));
    const sessionOpen = yield* KeyedLock.make<ProviderSessionId>();
    const statuses: string[] = [];
    const writing = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const records = makeReleaseRecords({
      sessionOpen,
      sessions,
      idAllocator: { allocate: { event: () => Effect.succeed("event") } },
      eventSink: {
        write: ({ events }: { events: { payload: { status: string } }[] }) =>
          Effect.gen(function* () {
            if (events[0]?.payload.status === "error") {
              yield* Deferred.succeed(writing, undefined);
              yield* Deferred.await(finish);
            }
            statuses.push(...events.map((e) => e.payload.status));
          }),
      },
      projectionStore: { getThreadRecords: () => Effect.succeed({ runtimeRequests: [] }) },
    } as unknown as Parameters<typeof makeReleaseRecords>[0]);
    const release = records.writeReleaseRecords({
      entry: old,
      reason: "runtime_error",
      releasedAt: yield* DateTime.now,
      releasedProviderThreads: [],
    });
    yield* sessionOpen.withLock(providerSessionId, release);
    assert.deepEqual(statuses, []);
    yield* Ref.set(sessions, new Map());
    const releasing = yield* release.pipe(Effect.forkChild);
    yield* Deferred.await(writing);
    yield* Ref.set(sessions, new Map([[providerSessionId, replacement]]));
    const attaching = yield* sessionOpen
      .withLock(
        providerSessionId,
        records.writeProviderSessionEvents({
          runtime: replacement.runtime,
          threadIds: [threadId],
          type: "provider-session.attached",
          payload: replacement.runtime.providerSession,
        }),
      )
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(releasing);
    yield* Fiber.join(attaching);
    assert.deepEqual(statuses, ["error", "ready"]);
  }),
);

it.effect.each(["replacement", "detach"])("ignores an old resume completing after %s", (scenario) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const entry = yield* makeEntry;
    const providerThread = {
      id: providerThreadId,
      appThreadId: threadId,
      nativeThreadRef: null,
    } as OrchestrationV2ProviderThread;
    const runtime: typeof entry.runtime = {
      ...entry.runtime,
      resumeThread: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.as(providerThread),
        ),
    };
    const sessions = yield* Ref.make(new Map([[providerSessionId, { ...entry, runtime }]]));
    const service = makeSessionRuntime({
      sessions,
      threadAttachment: yield* KeyedLock.make<string>(),
      credentials: {},
      records: {},
      subscribers: { makeEventSubscription: () => Effect.never },
      lifetime: { holdThreadLoaded: () => Effect.void },
    } as unknown as Parameters<typeof makeSessionRuntime>[0]);
    const decorated = service.decorateRuntime(runtime, entry.eventSubscribers);
    const fiber = yield* decorated
      .resumeThread({ threadId, providerThread })
      .pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const next =
      scenario === "replacement"
        ? yield* makeEntry
        : { ...entry, runtime, attachedThreadIds: new Set<ThreadId>() };
    yield* Ref.set(sessions, new Map([[providerSessionId, next]]));
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(fiber);
    assert.equal(
      (yield* Ref.get(sessions)).get(providerSessionId)?.loadedProviderThreadKeyByThread.size,
      0,
    );
  }),
);

it.effect.each(["transient", "persistent", "settled", "timeout", "read failure"])(
  "rechecks a stalled provider retry after a failed Stop (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const published = yield* Queue.unbounded<void>();
      const released = yield* Deferred.make<void>();
      let attempts = 0;
      let reads = 0;
      const base = yield* makeEntry;
      const runtime = {
        ...base.runtime,
        events: Stream.fromQueue(queue),
        interruptTurn: () =>
          Effect.gen(function* () {
            attempts++;
            if (scenario === "timeout" && attempts === 1) {
              return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                driver,
                providerThreadId,
                providerTurnId,
                timeoutMs: 15_000,
              });
            }
            if (scenario === "read failure" || (scenario !== "persistent" && attempts === 2))
              return;
            return yield* new ProviderAdapter.ProviderAdapterInterruptError({
              driver,
              providerThreadId,
              providerTurnId,
              cause: "rejected",
            });
          }),
      };
      const entry: LiveSessionEntry = { ...base, runtime, exposedRuntime: runtime };
      const pump = makeSessionEventPump({
        layerScope: yield* Effect.scope,
        sessions: yield* Ref.make(new Map([[providerSessionId, entry]])),
        shutdownSignal: { received: false },
        projectionStore: {
          getProviderControlContext: () =>
            Effect.suspend(() => {
              reads++;
              return scenario === "read failure" && reads === 1
                ? Effect.fail("unavailable")
                : Effect.succeed({ providerThread: { id: providerThreadId } });
            }),
        },
        lifetime: {
          touchActivity: () => Effect.void,
          markIdle: () => Effect.void,
          releaseEntry: () => Deferred.succeed(released, undefined),
        },
        subscribers: { publishToSubscribers: () => Queue.offer(published, undefined) },
        records: {},
      } as unknown as Parameters<typeof makeSessionEventPump>[0]);
      yield* pump.startEventPump(entry, yield* Deferred.make<void>());
      const send = (status: string) =>
        Queue.offer(queue, {
          type: "turn_item.updated",
          driver,
          turnItem: {
            type: "error",
            status,
            providerThreadId,
            providerTurnId,
            threadId,
            retry: { attempt: 1, maxAttempts: 3 },
          },
        } as ProviderAdapter.ProviderAdapterV2Event).pipe(Effect.andThen(Queue.take(published)));
      yield* send("running");
      yield* TestClock.adjust("15 minutes");
      assert.equal(attempts, scenario === "read failure" ? 0 : 1);
      if (scenario === "settled") yield* send("completed");
      yield* TestClock.adjust("3 minutes");
      assert.equal(
        attempts,
        scenario === "persistent"
          ? 3
          : scenario === "settled" || scenario === "read failure"
            ? 1
            : 2,
      );
      assert.equal(yield* Deferred.isDone(released), scenario === "persistent");
    }),
);

it.effect("ignores a late terminal from a replaced runtime for the same busy turn", () =>
  Effect.gen(function* () {
    const old = yield* makeEntry;
    const replacement: LiveSessionEntry = {
      ...(yield* makeEntry),
      busyTurns: new Set<string>(),
      idleGeneration: 0,
      idleFiber: null,
      idleThreadUnloads: new Map(),
    };
    const sessions = yield* Ref.make(new Map([[String(providerSessionId), replacement]]));
    const lifetime = makeSessionLifetime({
      options: { idleTimeoutMs: 1000 },
      layerScope: yield* Effect.scope,
      sessions,
      credentials: {},
      subscribers: {},
      records: {},
    } as unknown as Parameters<typeof makeSessionLifetime>[0]);
    const key = busyTurnKey(providerThreadId, 1);
    yield* lifetime.markBusy(providerSessionId, key, replacement.runtime);
    yield* lifetime.markIdle(providerSessionId, providerThreadId, 1, old.runtime);
    const current = (yield* Ref.get(sessions)).get(providerSessionId)!;
    assert.isTrue(current.busyTurns.has(key));
    assert.isNull(current.idleFiber);
    yield* lifetime.markIdle(providerSessionId, providerThreadId, 1, replacement.runtime);
    const idle = (yield* Ref.get(sessions)).get(providerSessionId)!;
    assert.equal(idle.busyTurns.size, 0);
    assert.isNotNull(idle.idleFiber);
  }),
);

const minutesPastPinCap = 5 * 60;

it.effect.each([
  { work: "process-bound", endsWithProcess: true, delivery: undefined, capped: false },
  { work: "process-independent", endsWithProcess: undefined, delivery: undefined, capped: true },
  { work: "undelivered child", endsWithProcess: true, delivery: "pending", capped: true },
] as const)(
  "idle release past the four-hour pin cap with silent $work work (released: $capped)",
  ({ endsWithProcess, delivery, capped }) =>
    Effect.gen(function* () {
      const layerScope = yield* Effect.scope;
      const probes = yield* Queue.unbounded<void>();
      const closed = yield* Queue.unbounded<string>();
      const runtimeWork = yield* Ref.make(delivery === undefined);
      const base = yield* makeEntry;
      const runtime = {
        ...base.runtime,
        ...(endsWithProcess === undefined
          ? {}
          : { backgroundTasksEndWithProcess: endsWithProcess }),
        hasPendingBackgroundWork: Ref.get(runtimeWork).pipe(
          Effect.tap(() => Queue.offer(probes, undefined)),
        ),
      } as ProviderAdapter.ProviderAdapterV2SessionRuntime;
      const entry = {
        ...base,
        runtime,
        exposedRuntime: runtime,
        scope: yield* Scope.make(),
        busyTurns: new Set<string>(),
        idleGeneration: 0,
        idleFiber: null,
        pinnedSinceMs: null,
        mcpCredentialIdByThread: new Map(),
        idleThreadUnloads: new Map(
          delivery === undefined
            ? []
            : [
                [
                  providerThreadId,
                  {
                    threadId,
                    providerThread: { id: providerThreadId },
                    generation: 0,
                    fiber: null,
                  },
                ],
              ],
        ),
      } as unknown as LiveSessionEntry;
      const lifetime = makeSessionLifetime({
        options: { idleTimeoutMs: 60_000 },
        layerScope,
        sessions: yield* Ref.make(new Map([[String(providerSessionId), entry]])),
        threadAttachment: yield* KeyedLock.make<string>(),
        projectionStore: {
          getThreadRecords: (_threadId: ThreadId, fields: ReadonlyArray<string>) =>
            Effect.succeed({
              thread: { forkedFrom: null, lineage: { parentThreadId: ThreadId.make("parent") } },
              runs: [{ delegatedTaskId: "task" }],
              subagents: fields.includes("subagents")
                ? [
                    {
                      origin: "app_owned",
                      childThreadId: threadId,
                      status: "completed",
                      completionDelivery: { state: delivery },
                    },
                  ]
                : [],
            }),
        },
        credentials: {
          isMcpCredentialReserved: () => false,
          clearMcpSession: () => Effect.void,
        },
        subscribers: { failSubscribers: () => Effect.void },
        records: {
          readReleasedProviderThreads: () => Effect.succeed([]),
          writeReleaseRecords: ({ reason }: { readonly reason: string }) =>
            Queue.offer(closed, reason),
        },
      } as unknown as Parameters<typeof makeSessionLifetime>[0]);
      // Each idle check probes the runtime once, unless the session is already gone.
      const nextIdleCheck = TestClock.adjust("1 minute").pipe(
        Effect.andThen(
          Effect.raceFirst(
            Queue.take(probes).pipe(Effect.as("probed")),
            Queue.take(closed).pipe(Effect.map((reason) => `released: ${reason}`)),
          ),
        ),
      );

      yield* lifetime.scheduleIdleRelease(providerSessionId);
      let checks = 0;
      let outcome = "probed";
      while (outcome === "probed" && checks < minutesPastPinCap) {
        outcome = yield* nextIdleCheck;
        checks += 1;
      }
      if (capped) {
        assert.equal(outcome, "released: idle_timeout");
        // Pinned from the first check until the cap, not released early.
        assert.isAtLeast(checks, 4 * 60);
        return;
      }
      assert.equal(outcome, "probed");

      // The session goes idle once its work ends.
      yield* Ref.set(runtimeWork, false);
      assert.equal(yield* nextIdleCheck, "probed");
      assert.equal(yield* Queue.take(closed), "idle_timeout");
    }),
);

it.effect("an explicit shutdown still closes a session pinned by process-bound work", () =>
  Effect.gen(function* () {
    const closed = yield* Queue.unbounded<string>();
    const base = yield* makeEntry;
    const runtime = {
      ...base.runtime,
      backgroundTasksEndWithProcess: true,
      hasPendingBackgroundWork: Effect.succeed(true),
    } as ProviderAdapter.ProviderAdapterV2SessionRuntime;
    const sessions = yield* Ref.make(
      new Map([
        [
          String(providerSessionId),
          {
            ...base,
            runtime,
            exposedRuntime: runtime,
            scope: yield* Scope.make(),
            busyTurns: new Set<string>(),
            idleFiber: null,
            mcpCredentialIdByThread: new Map(),
          } as unknown as LiveSessionEntry,
        ],
      ]),
    );
    const lifetime = makeSessionLifetime({
      options: {},
      sessions,
      credentials: {},
      subscribers: { interruptSubscribers: () => Effect.void },
      records: {
        readReleasedProviderThreads: () => Effect.succeed([]),
        writeReleaseRecords: ({ reason }: { readonly reason: string }) =>
          Queue.offer(closed, reason),
      },
    } as unknown as Parameters<typeof makeSessionLifetime>[0]);

    yield* lifetime.releaseEntry({ providerSessionId, reason: "server_shutdown" });

    assert.equal(yield* Queue.take(closed), "server_shutdown");
    assert.equal((yield* Ref.get(sessions)).size, 0);
  }),
);
