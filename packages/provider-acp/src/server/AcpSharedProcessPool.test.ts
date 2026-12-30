import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { AcpTransportError } from "effect-acp/errors";
import { acpRequestIdentity } from "effect-acp/protocol";

import * as Pool from "./AcpSharedProcessPool.ts";
import * as Runtime from "./AcpSessionRuntime.ts";

interface Frame {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: { readonly sessionId?: string; readonly cwd?: string };
  readonly result?: unknown;
}

const initialized = {
  protocolVersion: 1,
  authMethods: [],
  agentCapabilities: {
    mcpCapabilities: { http: true },
    sessionCapabilities: { close: {}, resume: {} },
  },
};
const initialize = { protocolVersion: 2, clientInfo: { name: "test", version: "0" } };
const setup = { cwd: "/project", mcpServers: [] };
const prompt = [{ type: "text", text: "hello" }] as const;
const cancelled = { outcome: { outcome: "cancelled" } };
const selected = { outcome: { outcome: "selected", optionId: "yes" } } as const;

const makePeer = Effect.fnUntraced(function* (serial: number) {
  const incoming = yield* Queue.unbounded<Uint8Array>();
  const fd3 = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const stderr = yield* Queue.unbounded<Uint8Array>();
  const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const encoder = new TextEncoder();
  const send = (frame: object) =>
    Queue.offer(incoming, encoder.encode(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n"));
  return {
    serial,
    /** Set before `exited` to end the process by a signal. */
    signal: undefined as ChildProcess.Signal | undefined,
    /** Holds a stopping process open until this completes. */
    kill: Effect.void as Effect.Effect<void>,
    incoming,
    fd3,
    stderr,
    exited,
    send,
    reply: (request: Frame, result: unknown) => send({ id: request.id, result }),
    error: (request: Frame) => send({ id: request.id, error: { code: -32603, message: "failed" } }),
    update: (sessionId: string, text: string) =>
      send({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        },
      }),
    permission: (id: string | number, sessionId: string) =>
      send({
        id,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "same-tool-id" },
          options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
        },
      }),
  };
});

type Peer = Effect.Success<ReturnType<typeof makePeer>>;
type Exchange = { readonly peer: Peer; readonly request: Frame };
type Reply = (exchange: Exchange) => Effect.Effect<void>;

const makeFixture = Effect.fnUntraced(function* (
  reply?: Reply,
  options?: Parameters<typeof Pool.make>[1],
  beforeReady?: (peer: Peer) => Effect.Effect<void>,
  platform: NodeJS.Platform = "freebsd",
) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "acp-pool-" });
  const cwd = home + "/cwd";
  yield* fs.makeDirectory(cwd, { mode: 0o700 });
  const key = {
    command: "/mock/acp",
    args: [],
    stateHome: home,
    neutralSpawnCwd: cwd,
    instanceOnlyEnv: {
      PATH: "/usr/bin",
      API_KEY: "instance-value",
      HOBOTNICA_THREAD_ID: "must-not-reach-child",
      HOBOTNICA_ACP_MCP_AUTHORIZATION: "must-not-reach-child",
    },
    credentialsGeneration: 1,
    permissionPolicyKey: "supervised",
    overlayHash: "overlay",
  } satisfies Pool.AcpSharedPoolKey;
  const poolScope = yield* Scope.make();
  const spawned: Array<Peer> = [];
  const requests = yield* Queue.unbounded<Exchange>();
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected a standard command");
      assert.equal(command.options.cwd, cwd);
      assert.isFalse(command.options.extendEnv);
      assert.deepEqual(command.options.env, { PATH: "/usr/bin", API_KEY: "instance-value" });
      const peer = yield* makePeer(spawned.length + 1);
      spawned.push(peer);
      const stop = Effect.suspend(() => peer.kill).pipe(
        Effect.andThen(Deferred.succeed(peer.exited, ChildProcessSpawner.ExitCode(0))),
      );
      yield* Effect.addFinalizer(() => stop);
      yield* beforeReady?.(peer) ?? Effect.void;
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_000 + peer.serial),
        exitCode: Deferred.await(peer.exited),
        exitStatus: Effect.map(
          Deferred.await(peer.exited),
          (code): ChildProcessSpawner.ExitStatus =>
            peer.signal === undefined
              ? { _tag: "Exited", code }
              : { _tag: "Signaled", signal: peer.signal },
        ),
        isRunning: Deferred.isDone(peer.exited).pipe(Effect.map((done) => !done)),
        kill: () => stop.pipe(Effect.asVoid),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((bytes: Uint8Array) => {
          const request = JSON.parse(new TextDecoder().decode(bytes)) as Frame;
          return reply?.({ peer, request }) ?? Queue.offer(requests, { peer, request });
        }),
        stdout: Stream.fromQueue(peer.incoming),
        stderr: Stream.fromQueue(peer.stderr).pipe(
          Stream.interruptWhen(Deferred.await(peer.exited)),
        ),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: (fd) => {
          assert.equal(fd, 3);
          assert.deepEqual(command.options.additionalFds, { fd3: { type: "output" } });
          return Stream.fromQueue(peer.fd3);
        },
      });
    }),
  );
  const pool = yield* Pool.make("instance", options).pipe(
    Effect.provideService(Scope.Scope, poolScope),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  const scopes = new Set<Scope.Closeable>();
  yield* Effect.addFinalizer(() =>
    Scope.close(poolScope, Exit.void).pipe(
      Effect.andThen(
        Effect.forEach(scopes, (scope) => Scope.close(scope, Exit.void), { discard: true }),
      ),
    ),
  );
  const inLeaseScope = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      scopes.add(scope);
      const value = yield* effect.pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HostProcess.Platform, platform),
      );
      return { value, scope };
    });
  const acquire = (
    poolKey: Pool.AcpSharedPoolKey = key,
    options: Parameters<Pool.AcpSharedProcessPool["acquire"]>[1]["options"] = {},
    onTermination: Parameters<Pool.AcpSharedProcessPool["acquire"]>[1]["onTermination"] = () =>
      Effect.void,
  ) => inLeaseScope(pool.acquire(poolKey, { initialize, options, onTermination }));
  const runtime = (
    poolKey: Pool.AcpSharedPoolKey = key,
    options?: Partial<Runtime.AcpSessionRuntimeOptions>,
  ) =>
    inLeaseScope(
      Runtime.make({
        ...setup,
        spawn: { command: "unused", args: [] },
        sharedPool: { pool, key: poolKey },
        clientInfo: initialize.clientInfo,
        ...options,
      }).pipe(Effect.provide(NodeCrypto.layer)),
    );
  const take = (method: string) =>
    Queue.take(requests).pipe(
      Effect.tap(({ request }) => Effect.sync(() => assert.equal(request.method, method))),
    );
  return { key, pool, poolScope, acquire, runtime, spawned, spawner, requests, take };
});

const completeOpen = Effect.fnUntraced(function* (
  fixture: Effect.Success<ReturnType<typeof makeFixture>>,
  lease: Pool.PooledAcpSessionLease,
  id: string,
  cold = false,
) {
  const opening = yield* lease.client.agent.createSession(setup).pipe(Effect.forkChild);
  if (cold) {
    const request = yield* fixture.take("initialize");
    yield* request.peer.reply(request.request, initialized);
  }
  const { peer, request } = yield* fixture.take("session/new");
  yield* peer.reply(request, { sessionId: id });
  assert.equal((yield* Fiber.join(opening)).sessionId, id);
  return peer;
});

it.effect("opens 50 concurrent sessions on two slots and routes updates and approvals", () =>
  Effect.gen(function* () {
    let nextId = 0;
    let initializations = 0;
    const opened = yield* Queue.unbounded<string>();
    const startPrompts = yield* Deferred.make<void>();
    const responses = yield* Queue.unbounded<Exchange>();
    const fixture = yield* makeFixture(({ peer, request }) =>
      Effect.gen(function* () {
        if (request.method === "initialize") {
          initializations++;
          yield* peer.reply(request, initialized);
        } else if (request.method === "session/new") {
          const id = `session-${++nextId}`;
          yield* peer.update(id, "early");
          yield* peer.reply(request, { sessionId: id });
        } else if (request.method === "session/prompt") {
          const id = request.params!.sessionId!;
          yield* peer.update(id, id);
          yield* peer.permission(id, id);
          yield* peer.reply(request, { stopReason: "end_turn" });
        } else if (request.method === "session/close") {
          yield* peer.reply(request, {});
        } else {
          yield* Queue.offer(responses, { peer, request });
        }
      }),
    );
    const fanout = yield* Effect.forEach(
      Array.from({ length: 50 }),
      () =>
        Effect.gen(function* () {
          const seen: Array<string> = [];
          const approval = yield* Deferred.make<string>();
          const acknowledged = yield* Deferred.make<string>();
          const { value: lease, scope } = yield* fixture.acquire(fixture.key, {
            onOutgoingResponse: (id) => Deferred.succeed(acknowledged, id).pipe(Effect.asVoid),
          });
          yield* lease.client.handleSessionUpdate(({ sessionId }) =>
            Effect.sync(() => {
              seen.push(sessionId);
            }),
          );
          yield* lease.client.handleSessionUpdate(({ sessionId }) =>
            Effect.sync(() => {
              seen.push(sessionId);
            }),
          );
          yield* lease.client.handleRequestPermission(({ sessionId }, context) =>
            Deferred.succeed(approval, sessionId).pipe(
              Effect.tap(() => Effect.sync(() => assert.equal(context.requestId, sessionId))),
              Effect.as(selected),
            ),
          );
          const { sessionId } = yield* lease.client.agent.createSession(setup);
          yield* Queue.offer(opened, sessionId);
          yield* Deferred.await(startPrompts);
          yield* lease.client.agent.prompt({ sessionId, prompt });
          assert.equal(yield* Deferred.await(approval), sessionId);
          assert.equal(yield* Deferred.await(acknowledged), sessionId);
          assert.deepEqual(seen, [sessionId, sessionId, sessionId, sessionId]);
          yield* Scope.close(scope, Exit.void);
        }),
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.forkChild);
    const held = yield* Queue.takeN(opened, 50);
    assert.equal(new Set(held).size, 50);
    assert.lengthOf(fixture.spawned, 2);
    assert.equal(initializations, 2);
    yield* Deferred.succeed(startPrompts, undefined);
    yield* Fiber.join(fanout);
    const approved = yield* Queue.takeN(responses, 50);
    assert.equal(new Set(approved.map(({ request }) => request.id)).size, 50);
    assert.isTrue(
      approved.every(({ request }) => JSON.stringify(request.result) === JSON.stringify(selected)),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("projects updates before returning an agent-reported prompt failure", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const { value: lease } = yield* fixture.acquire();
    const peer = yield* completeOpen(fixture, lease, "a", true);
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* lease.client.handleSessionUpdate(() =>
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
    );
    const failed = yield* lease.client.agent
      .prompt({ sessionId: "a", prompt })
      .pipe(Effect.flip, Effect.forkChild);
    const { request } = yield* fixture.take("session/prompt");
    yield* peer.update("a", "partial reply");
    yield* Deferred.await(entered);
    yield* peer.error(request);
    yield* TestClock.adjust(0);
    assert.isUndefined(failed.pollUnsafe());
    yield* Deferred.succeed(release, undefined);
    assert.equal((yield* Fiber.join(failed))._tag, "AcpRequestError");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("isolates callbacks and log backpressure, and drains after either close failure", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture(undefined, { maxProcessesPerKey: 1 });
    const slowLog = yield* Deferred.make<void>();
    const enteredLog = yield* Deferred.make<void>();
    const answer = yield* Deferred.make<typeof selected>();
    const pending = yield* Queue.unbounded<string>();
    const acks = yield* Queue.unbounded<{ owner: string; id: string }>();
    const logOwners: Array<string> = [];
    const { value: a } = yield* fixture.acquire(fixture.key, {
      protocolLogging: {
        logIncoming: true,
        logger: () =>
          Deferred.succeed(enteredLog, undefined).pipe(Effect.andThen(Deferred.await(slowLog))),
      },
      onOutgoingResponse: (id) => Queue.offer(acks, { owner: "a", id }).pipe(Effect.asVoid),
    });
    const { value: b } = yield* fixture.acquire(fixture.key, {
      protocolLogging: {
        logIncoming: true,
        logger: (event) =>
          Effect.sync(() => {
            logOwners.push(JSON.stringify(event.payload));
          }),
      },
      onOutgoingResponse: (id) => Queue.offer(acks, { owner: "b", id }).pipe(Effect.asVoid),
    });
    const { value: c } = yield* fixture.acquire();
    const earlyA: Array<string> = [];
    const earlyB: Array<string> = [];
    yield* a.client.handleSessionUpdate(({ sessionId }) =>
      Effect.sync(() => {
        earlyA.push(sessionId);
      }),
    );
    yield* b.client.handleSessionUpdate(({ sessionId }) =>
      Effect.sync(() => {
        earlyB.push(sessionId);
      }),
    );
    yield* a.client.handleRequestPermission((_, { requestId }) =>
      Queue.offer(pending, requestId).pipe(Effect.andThen(Deferred.await(answer))),
    );
    yield* b.client.handleRequestPermission((_, { requestId }) =>
      Queue.offer(pending, requestId).pipe(Effect.andThen(Deferred.await(answer))),
    );
    const opens = yield* Effect.all(
      [
        a.client.agent.createSession({ ...setup, cwd: "/a" }),
        b.client.agent.createSession({ ...setup, cwd: "/b" }),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    const init = yield* fixture.take("initialize");
    yield* init.peer.reply(init.request, initialized);
    const first = yield* fixture.take("session/new");
    const second = yield* fixture.take("session/new");
    const peer = first.peer;
    yield* peer.update("a", "early-a");
    yield* peer.update("b", "early-b");
    for (const { request } of [second, first])
      yield* peer.reply(request, { sessionId: request.params!.cwd!.slice(1) });
    yield* Fiber.join(opens);
    assert.deepEqual(earlyA, ["a"]);
    assert.deepEqual(earlyB, ["b"]);
    yield* Deferred.await(enteredLog);
    yield* completeOpen(fixture, c, "c");
    yield* peer.permission(17, "a");
    yield* peer.permission("b-permission", "b");
    assert.sameMembers(yield* Queue.takeN(pending, 2), [acpRequestIdentity(17), "b-permission"]);
    yield* peer.permission(18, "unbound");
    assert.deepInclude((yield* Queue.take(fixture.requests)).request, {
      id: 18,
      result: cancelled,
    });
    const projectionBlocked = yield* Deferred.make<void>();
    const resumeProjection = yield* Deferred.make<void>();
    yield* b.client.handleSessionUpdate(() =>
      Deferred.succeed(projectionBlocked, undefined).pipe(
        Effect.andThen(Deferred.await(resumeProjection)),
      ),
    );
    yield* peer.update("b", "projection blocked");
    yield* Deferred.await(projectionBlocked);
    yield* Deferred.succeed(answer, selected);
    const replies = yield* Queue.takeN(fixture.requests, 2);
    assert.sameMembers(
      replies.map(({ request }) => request.id),
      [17, "b-permission"],
    );
    assert.sameDeepMembers(yield* Queue.takeN(acks, 2), [
      { owner: "a", id: acpRequestIdentity(17) },
      { owner: "b", id: "b-permission" },
    ]);
    yield* Deferred.succeed(resumeProjection, undefined);

    const aClose = yield* a.closeSession().pipe(Effect.flip, Effect.forkChild);
    yield* fixture.take("session/close");
    const bClose = yield* b.closeSession().pipe(Effect.flip, Effect.forkChild);
    const closeB = yield* fixture.take("session/close");
    yield* peer.error(closeB.request);
    assert.equal((yield* Fiber.join(bClose))._tag, "AcpRequestError");
    yield* TestClock.adjust("10 seconds");
    assert.equal((yield* Fiber.join(aClose))._tag, "AcpTransportError");
    assert.include((yield* fixture.acquire().pipe(Effect.flip)).message, "pool is full");
    for (const sessionId of ["a", "b"]) {
      const { value: fresh } = yield* fixture.acquire({ ...fixture.key, credentialsGeneration: 2 });
      const resume = yield* fresh.client.agent
        .resumeSession({ ...setup, sessionId })
        .pipe(Effect.flip, Effect.forkChild);
      if (sessionId === "a") {
        const replacementInit = yield* fixture.take("initialize");
        yield* replacementInit.peer.reply(replacementInit.request, initialized);
      }
      assert.include((yield* Fiber.join(resume)).message, "fenced");
    }

    const survivor = yield* c.client.agent
      .prompt({ sessionId: "c", prompt })
      .pipe(Effect.forkChild);
    const sent = yield* fixture.take("session/prompt");
    yield* peer.reply(sent.request, { stopReason: "end_turn" });
    assert.equal((yield* Fiber.join(survivor)).stopReason, "end_turn");
    assert.isFalse(yield* Deferred.isDone(peer.exited));
    assert.isFalse(
      logOwners.some((entry) => entry.includes("early-a") || entry.includes('"requestId":17')),
    );
    const closing = yield* c.closeSession().pipe(Effect.forkChild);
    const closeC = yield* fixture.take("session/close");
    yield* peer.reply(closeC.request, {});
    yield* Fiber.join(closing);
    yield* Deferred.await(peer.exited);
    yield* Deferred.succeed(slowLog, undefined);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("holds opening and closing capacity and awaits a cross-key close before resume", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture(undefined, {
      maxSessionsPerProcess: 1,
      maxProcessesPerKey: 1,
    });
    const { value: first } = yield* fixture.acquire();
    const opening = yield* first.client.agent.createSession(setup).pipe(Effect.forkChild);
    const init = yield* fixture.take("initialize");
    yield* init.peer.reply(init.request, initialized);
    const create = yield* fixture.take("session/new");
    assert.include((yield* fixture.acquire().pipe(Effect.flip)).message, "pool is full");
    yield* create.peer.reply(create.request, { sessionId: "native" });
    yield* Fiber.join(opening);

    const rotated = { ...fixture.key, credentialsGeneration: 2, permissionPolicyKey: "full" };
    const { value: duplicate } = yield* fixture.acquire(rotated);
    const denied = yield* duplicate.client.agent
      .resumeSession({ ...setup, sessionId: "native" })
      .pipe(Effect.flip, Effect.forkChild);
    const newInit = yield* fixture.take("initialize");
    yield* newInit.peer.reply(newInit.request, initialized);
    assert.include((yield* Fiber.join(denied)).message, "already active");
    yield* duplicate.closeSession();

    const closing = yield* first.closeSession().pipe(Effect.forkChild);
    const close = yield* fixture.take("session/close");
    assert.include((yield* fixture.acquire().pipe(Effect.flip)).message, "pool is full");
    const { value: replacement } = yield* fixture.acquire(rotated);
    const resume = yield* replacement.client.agent
      .resumeSession({ ...setup, sessionId: "native" })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    assert.isUndefined(resume.pollUnsafe());
    assert.equal(yield* Queue.size(fixture.requests), 0);
    yield* close.peer.reply(close.request, {});
    const resumed = yield* fixture.take("session/resume");
    assert.notEqual(resumed.peer, close.peer);
    yield* resumed.peer.reply(resumed.request, {});
    yield* Fiber.join(resume);
    yield* Fiber.join(closing);
    yield* first.closeSession();
    assert.equal(yield* Queue.size(fixture.requests), 0);
    assert.lengthOf(fixture.spawned, 2);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("cleans up a late abandoned open and fences its ID when cleanup fails", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture(undefined, {
      maxSessionsPerProcess: 2,
      maxProcessesPerKey: 1,
    });
    const { value: sibling } = yield* fixture.acquire();
    const peer = yield* completeOpen(fixture, sibling, "healthy", true);
    const { value: abandoned } = yield* fixture.acquire();
    const observed: Array<string> = [];
    yield* abandoned.client.handleSessionUpdate(({ sessionId }) =>
      Effect.sync(() => {
        observed.push(sessionId);
      }),
    );
    const opening = yield* abandoned.client.agent.createSession(setup).pipe(Effect.forkChild);
    const create = yield* fixture.take("session/new");
    yield* peer.update("late", "discard");
    yield* Fiber.interrupt(opening);
    assert.include((yield* fixture.acquire().pipe(Effect.flip)).message, "pool is full");
    yield* peer.reply(create.request, { sessionId: "late" });
    const cleanup = yield* fixture.take("session/close");
    assert.equal(cleanup.request.params?.sessionId, "late");
    yield* peer.error(cleanup.request);
    yield* abandoned.closeSession().pipe(Effect.flip);
    assert.deepEqual(observed, []);
    assert.isFalse(yield* Deferred.isDone(peer.exited));
    const { value: rotated } = yield* fixture.acquire({ ...fixture.key, overlayHash: "next" });
    const tryResume = yield* rotated.client.agent
      .resumeSession({ ...setup, sessionId: "late" })
      .pipe(Effect.flip, Effect.forkChild);
    const init = yield* fixture.take("initialize");
    yield* init.peer.reply(init.request, initialized);
    assert.include((yield* Fiber.join(tryResume)).message, "fenced");

    const closing = yield* sibling.closeSession().pipe(Effect.forkChild);
    const close = yield* fixture.take("session/close");
    yield* close.peer.reply(close.request, {});
    yield* Fiber.join(closing);
    yield* Deferred.await(peer.exited);
    const { value: recovered } = yield* fixture.acquire({ ...fixture.key, overlayHash: "next" });
    const resume = yield* recovered.client.agent
      .resumeSession({ ...setup, sessionId: "late" })
      .pipe(Effect.forkChild);
    const pending = yield* fixture.take("session/resume");
    yield* pending.peer.reply(pending.request, {});
    yield* Fiber.join(resume);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("cancels an interrupted acquisition and resets the idle grace when reused", () =>
  Effect.gen(function* () {
    const spawning = yield* Deferred.make<Peer>();
    const ready = yield* Deferred.make<void>();
    const fixture = yield* makeFixture(
      undefined,
      { maxProcessesPerKey: 1, maxSessionsPerProcess: 1 },
      (peer) => Deferred.succeed(spawning, peer).pipe(Effect.andThen(Deferred.await(ready))),
    );
    const first = yield* fixture.acquire().pipe(Effect.forkChild);
    const peer = yield* Deferred.await(spawning);
    assert.include((yield* fixture.acquire().pipe(Effect.flip)).message, "pool is full");
    yield* Fiber.interrupt(first);
    yield* TestClock.adjust("59 seconds");
    yield* Deferred.succeed(ready, undefined);
    const { value: second } = yield* fixture.acquire();
    yield* TestClock.adjust("1 second");
    assert.isFalse(yield* Deferred.isDone(peer.exited));
    assert.lengthOf(fixture.spawned, 1);
    yield* second.closeSession();
    yield* TestClock.adjust("60 seconds");
    yield* Deferred.await(peer.exited);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("retries failed initialize and settles callers when the pool shuts down", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    let callbacks = 0;
    const onInitialized = () =>
      Effect.sync(() => {
        callbacks++;
      });
    const { value: a } = yield* fixture.runtime(fixture.key, { onInitialized });
    const { value: b } = yield* fixture.runtime(fixture.key, { onInitialized });
    const failed = yield* a.initialize().pipe(Effect.flip, Effect.forkChild);
    const error = yield* fixture.take("initialize");
    yield* error.peer.error(error.request);
    assert.equal((yield* Fiber.join(failed))._tag, "AcpRequestError");
    const retry = yield* Effect.all([a.initialize(), b.initialize()], {
      concurrency: "unbounded",
    }).pipe(Effect.forkChild);
    const initializing = yield* fixture.take("initialize");
    yield* initializing.peer.reply(initializing.request, initialized);
    yield* Fiber.join(retry);
    assert.equal(callbacks, 2);
    assert.lengthOf(fixture.spawned, 1);

    const { value: next } = yield* fixture.acquire({ ...fixture.key, credentialsGeneration: 2 });
    const interrupted = yield* next.client.agent
      .initialize(initialize)
      .pipe(Effect.flip, Effect.forkChild);
    const pending = yield* fixture.take("initialize");
    yield* Scope.close(fixture.poolScope, Exit.void);
    assert.include((yield* Fiber.join(interrupted)).message, "shutting down");
    assert.isTrue(yield* Deferred.isDone(pending.peer.exited));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("isolates cancel timeout and retains capacity until its close settles", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture(undefined, {
      maxProcessesPerKey: 1,
      maxSessionsPerProcess: 2,
    });
    const { value: a } = yield* fixture.runtime();
    const { value: b } = yield* fixture.runtime();
    const first = yield* a.start().pipe(Effect.forkChild);
    const init = yield* fixture.take("initialize");
    yield* init.peer.reply(init.request, initialized);
    const startA = yield* fixture.take("session/new");
    yield* startA.peer.reply(startA.request, { sessionId: "a" });
    yield* Fiber.join(first);
    const second = yield* b.start().pipe(Effect.forkChild);
    const startB = yield* fixture.take("session/new");
    yield* startB.peer.reply(startB.request, { sessionId: "b" });
    yield* Fiber.join(second);
    const stalled = yield* a.prompt({ prompt }).pipe(Effect.exit, Effect.forkChild);
    yield* fixture.take("session/prompt");
    const cancel = yield* a.cancel.pipe(Effect.flip, Effect.forkChild);
    const stopping = yield* fixture.take("session/cancel");
    assert.equal(stopping.request.params?.sessionId, "a");
    yield* TestClock.adjust("15 seconds");
    const close = yield* fixture.take("session/close");
    assert.equal(close.request.params?.sessionId, "a");
    assert.include((yield* fixture.runtime().pipe(Effect.flip)).message, "pool is full");
    const healthy = yield* b.prompt({ prompt }).pipe(Effect.forkChild);
    const sent = yield* fixture.take("session/prompt");
    assert.equal(sent.request.params?.sessionId, "b");
    yield* sent.peer.reply(sent.request, { stopReason: "end_turn" });
    assert.equal((yield* Fiber.join(healthy)).stopReason, "end_turn");
    yield* close.peer.reply(close.request, {});
    assert.include((yield* Fiber.join(cancel)).message, "did not finish cancellation");
    assert.isTrue(Exit.isFailure(yield* Fiber.join(stalled)));
    assert.isFalse(yield* Deferred.isDone(init.peer.exited));
    yield* fixture.runtime();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("waits for slot and session sideband admission and expires early updates", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const ready = yield* Deferred.make<void>();
    const admitted = yield* Deferred.make<string>();
    const startedAdmission = yield* Deferred.make<void>();
    const frames = yield* Queue.unbounded<unknown>();
    const key = {
      ...fixture.key,
      sideband: {
        compatibilityKey: "test-gated",
        make: () => ({
          onFrame: (frame: unknown) => Queue.offer(frames, frame).pipe(Effect.asVoid),
          awaitSlotReady: Deferred.await(ready),
          awaitSessionAdmitted: (id: string) =>
            Deferred.succeed(startedAdmission, undefined).pipe(
              Effect.andThen(Deferred.await(admitted)),
              Effect.tap((expected) => Effect.sync(() => assert.equal(id, expected))),
              Effect.asVoid,
            ),
        }),
      },
    };
    const { value: ungated } = yield* fixture.acquire();
    const plain = yield* completeOpen(fixture, ungated, "ungated", true);
    const { value: lease } = yield* fixture.acquire(key);
    const notifications: Array<string> = [];
    yield* lease.client.handleSessionUpdate(({ sessionId }) =>
      Effect.sync(() => {
        notifications.push(sessionId);
      }),
    );
    const opening = yield* lease.client.agent.createSession(setup).pipe(Effect.forkChild);
    const init = yield* fixture.take("initialize");
    assert.notEqual(init.peer, plain);
    yield* init.peer.reply(init.request, initialized);
    const encoder = new TextEncoder();
    yield* Queue.offer(init.peer.fd3, encoder.encode('{"type":"slot_'));
    yield* Queue.offer(init.peer.fd3, encoder.encode('ready"}\n{"sessionId":"new"}\n'));
    assert.deepEqual(yield* Queue.takeN(frames, 2), [{ type: "slot_ready" }, { sessionId: "new" }]);
    assert.equal(yield* Queue.size(fixture.requests), 0);
    yield* Deferred.succeed(ready, undefined);

    const create = yield* fixture.take("session/new");
    yield* create.peer.update("new", "too old");
    yield* create.peer.permission("early-perm", "new");
    assert.deepEqual((yield* Queue.take(fixture.requests)).request.result, cancelled);
    yield* TestClock.adjust("5 seconds");
    yield* create.peer.reply(create.request, { sessionId: "new" });
    yield* Deferred.await(startedAdmission);
    yield* lease.client.agent.prompt({ sessionId: "new", prompt }).pipe(Effect.flip);
    assert.isUndefined(opening.pollUnsafe());
    yield* Deferred.succeed(admitted, "new");
    yield* Fiber.join(opening);
    assert.deepEqual(notifications, []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("settles two leases, an opening lease and pending approvals when a slot crashes", () =>
  Effect.gen(function* () {
    const stderrSeen = yield* Deferred.make<void>();
    const fixture = yield* makeFixture(undefined, {
      onSlotStderr: () => Deferred.succeed(stderrSeen, undefined).pipe(Effect.asVoid),
    });
    const failures = yield* Queue.unbounded<string>();
    const termination = (label: string) => (error: Error) =>
      Effect.sync(() => {
        assert.equal(error.message, "ACP process exited after signal SIGSEGV\nlogin [redacted]");
        assert.notInclude(JSON.stringify(error), "instance-value");
      }).pipe(Effect.andThen(Queue.offer(failures, label)), Effect.asVoid);
    const { value: a } = yield* fixture.acquire(fixture.key, {}, termination("a"));
    const failedApproval = yield* Deferred.make<string>();
    const { value: b } = yield* fixture.acquire(
      fixture.key,
      {
        onOutgoingResponseFailure: (id) => Deferred.succeed(failedApproval, id).pipe(Effect.asVoid),
      },
      termination("b"),
    );
    const { value: openingLease } = yield* fixture.acquire(fixture.key, {}, termination("opening"));
    const { value: other } = yield* fixture.acquire(
      { ...fixture.key, overlayHash: "other" },
      {},
      termination("other"),
    );
    const peer = yield* completeOpen(fixture, a, "a", true);
    yield* completeOpen(fixture, b, "b");
    const otherPeer = yield* completeOpen(fixture, other, "other", true);
    yield* Queue.offer(peer.stderr, new TextEncoder().encode("login instance-value\n"));
    yield* Deferred.await(stderrSeen);

    const permissionFinished = yield* Deferred.make<void>();
    const permissionStarted = yield* Deferred.make<void>();
    yield* b.client.handleRequestPermission(() =>
      Deferred.succeed(permissionStarted, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(Deferred.succeed(permissionFinished, undefined)),
      ),
    );
    yield* peer.permission(42, "b");
    yield* Deferred.await(permissionStarted);
    const pending = yield* a.client.agent
      .prompt({ sessionId: "a", prompt })
      .pipe(Effect.flip, Effect.forkChild);
    yield* fixture.take("session/prompt");
    const opening = yield* openingLease.client.agent
      .createSession(setup)
      .pipe(Effect.flip, Effect.forkChild);
    yield* fixture.take("session/new");
    peer.signal = "SIGSEGV";
    yield* Deferred.succeed(peer.exited, ChildProcessSpawner.ExitCode(1));
    for (const error of [yield* Fiber.join(pending), yield* Fiber.join(opening)]) {
      assert.equal(error._tag, "AcpProcessExitedError");
      assert.include(error.message, "after signal SIGSEGV\nlogin [redacted]");
    }
    yield* Deferred.await(permissionFinished);
    assert.equal(yield* Deferred.await(failedApproval), acpRequestIdentity(42));
    assert.sameMembers(yield* Queue.takeN(failures, 3), ["a", "b", "opening"]);
    const survived = yield* other.client.agent
      .prompt({ sessionId: "other", prompt })
      .pipe(Effect.forkChild);
    let sent = yield* Queue.take(fixture.requests);
    if (sent.request.id === 42) {
      assert.deepEqual(sent.request.result, cancelled);
      sent = yield* fixture.take("session/prompt");
    }
    assert.equal(sent.request.method, "session/prompt");
    yield* otherPeer.reply(sent.request, { stopReason: "end_turn" });
    assert.equal((yield* Fiber.join(survived)).stopReason, "end_turn");
    assert.equal(yield* Queue.size(failures), 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects non-private directories and symlinked spawn paths before spawning", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const fs = yield* FileSystem.FileSystem;
    const publicCwd = fixture.key.stateHome + "/public";
    const link = fixture.key.stateHome + "/link";
    const worktree = fixture.key.stateHome + "/worktree";
    yield* fs.makeDirectory(publicCwd, { mode: 0o755 });
    yield* fs.symlink(fixture.key.neutralSpawnCwd, link);
    yield* fs.makeDirectory(worktree, { mode: 0o700 });
    yield* fs.writeFileString(worktree + "/.git", "gitdir: /example");
    for (const neutralSpawnCwd of [publicCwd, link, worktree]) {
      const error = yield* fixture.acquire({ ...fixture.key, neutralSpawnCwd }).pipe(Effect.flip);
      assert.equal(error._tag, "AcpSpawnError");
    }
    assert.lengthOf(fixture.spawned, 0);
    const linkedParent = fixture.key.stateHome + "/linked-parent";
    yield* fs.symlink(fixture.key.stateHome, linkedParent);
    yield* fixture.acquire({ ...fixture.key, neutralSpawnCwd: linkedParent + "/cwd" });
    assert.lengthOf(fixture.spawned, 1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects client-wide RPCs and closes only the lease whose callback fails", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const failed = yield* Deferred.make<void>();
    const { value: a } = yield* fixture.acquire(fixture.key, {}, () =>
      Deferred.succeed(failed, undefined).pipe(Effect.asVoid),
    );
    const { value: b } = yield* fixture.acquire();
    const peer = yield* completeOpen(fixture, a, "a", true);
    yield* completeOpen(fixture, b, "b");
    const called = yield* Deferred.make<void>();
    yield* a.client.handleUnknownExtRequest(() => Deferred.succeed(called, undefined));
    yield* a.client.handleMcpConnect(() =>
      Deferred.succeed(called, undefined).pipe(
        Effect.andThen(Effect.die("Unexpected MCP connection")),
      ),
    );
    yield* peer.send({ id: 1, method: "_test/extension", params: {} });
    yield* peer.send({ id: 2, method: "mcp/connect", params: {} });
    const rejected = yield* Queue.takeN(fixture.requests, 2);
    assert.sameMembers(
      rejected.map(({ request }) => request.id),
      [1, 2],
    );
    assert.isTrue(rejected.every(({ request }) => "error" in request));
    assert.isFalse(yield* Deferred.isDone(called));

    yield* a.client.handleSessionUpdate(() => Effect.die("projection failed"));
    yield* peer.update("a", "trigger");
    yield* Deferred.await(failed);
    const close = yield* fixture.take("session/close");
    assert.equal(close.request.params?.sessionId, "a");
    yield* close.peer.reply(close.request, {});
    yield* a.closeSession();
    const promptB = yield* b.client.agent.prompt({ sessionId: "b", prompt }).pipe(Effect.forkChild);
    const sent = yield* fixture.take("session/prompt");
    yield* sent.peer.reply(sent.request, { stopReason: "end_turn" });
    assert.equal((yield* Fiber.join(promptB)).stopReason, "end_turn");
    assert.isFalse(yield* Deferred.isDone(peer.exited));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("caps early session updates by byte size and count", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const { value: lease } = yield* fixture.acquire();
    const received: Array<string> = [];
    yield* lease.client.handleSessionUpdate(({ update }) =>
      Effect.sync(() => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          received.push(update.content.text);
        }
      }),
    );
    const call = yield* lease.client.agent.createSession(setup).pipe(Effect.forkChild);
    const init = yield* fixture.take("initialize");
    yield* init.peer.reply(init.request, initialized);
    const { peer, request } = yield* fixture.take("session/new");
    for (let index = 0; index < 260; index++) yield* peer.update("bounded", String(index));
    yield* peer.update("bounded", "x".repeat(256 * 1024));
    yield* peer.reply(request, { sessionId: "bounded" });
    yield* Fiber.join(call);
    assert.deepEqual(
      received,
      Array.from({ length: 256 }, (_, index) => String(index + 4)),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects authentication and non-HTTP MCP on pooled slots", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const { value: lease } = yield* fixture.acquire();
    const stdio = yield* lease.client.agent
      .createSession({
        ...setup,
        mcpServers: [{ name: "stdio", command: "unused" }],
      })
      .pipe(Effect.flip);
    assert.equal(stdio._tag, "AcpRequestError");
    assert.equal(yield* Queue.size(fixture.requests), 0);
    const call = yield* lease.client.agent.createSession(setup).pipe(Effect.flip, Effect.forkChild);
    const init = yield* fixture.take("initialize");
    yield* init.peer.reply(init.request, {
      ...initialized,
      authMethods: [{ id: "mock-auth", name: "Mock authentication" }],
    });
    assert.include((yield* Fiber.join(call)).message, "empty authMethods");
    assert.equal(yield* Queue.size(fixture.requests), 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("projects the preceding tool call before evaluating its permission request", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const projectionStarted = yield* Deferred.make<void>();
    const completeProjection = yield* Deferred.make<void>();
    const permissionStarted = yield* Deferred.make<void>();
    const { value: lease } = yield* fixture.acquire(fixture.key, {
      onIncomingRequest: () => Deferred.succeed(permissionStarted, undefined).pipe(Effect.asVoid),
    });
    const peer = yield* completeOpen(fixture, lease, "owner", true);
    yield* lease.client.handleSessionUpdate(({ update }) =>
      update.sessionUpdate === "tool_call"
        ? Deferred.succeed(projectionStarted, undefined).pipe(
            Effect.andThen(Deferred.await(completeProjection)),
          )
        : Effect.void,
    );
    yield* lease.client.handleRequestPermission(() => Effect.succeed(selected));
    yield* peer.send({
      method: "session/update",
      params: {
        sessionId: "owner",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "same-tool-id",
          title: "Edit",
          kind: "edit",
          locations: [{ path: "/outside/workspace" }],
        },
      },
    });
    yield* Deferred.await(projectionStarted);
    yield* peer.permission("wait-for-tool-call", "owner");
    yield* TestClock.adjust("1 second");
    assert.isFalse(yield* Deferred.isDone(permissionStarted));
    assert.equal(yield* Queue.size(fixture.requests), 0);
    yield* Deferred.succeed(completeProjection, undefined);
    yield* Deferred.await(permissionStarted);
    assert.deepInclude((yield* Queue.take(fixture.requests)).request, {
      id: "wait-for-tool-call",
      result: selected,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["session/new", "session/resume"] as const)(
  "%s timeout drains the slot and closes the late response in wire order",
  (method) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture(undefined, {
        maxSessionsPerProcess: 2,
        maxProcessesPerKey: 1,
      });
      const { value: sibling } = yield* fixture.acquire();
      const peer = yield* completeOpen(fixture, sibling, "healthy", true);
      const { value: slow, scope } = yield* fixture.acquire();
      const nativeId = "late-session";
      const opening = yield* (
        method === "session/new"
          ? slow.client.agent.createSession(setup).pipe(Effect.asVoid)
          : slow.client.agent.resumeSession({ ...setup, sessionId: nativeId }).pipe(Effect.asVoid)
      ).pipe(Effect.flip, Effect.forkChild);
      const pending = yield* fixture.take(method);
      yield* TestClock.adjust("90 seconds");
      assert.include((yield* Fiber.join(opening)).message, "setup timed out");
      yield* Scope.close(scope, Exit.void);
      assert.equal(yield* Queue.size(fixture.requests), 0);
      assert.include((yield* fixture.acquire().pipe(Effect.flip)).message, "pool is full");
      const crossing =
        method === "session/resume"
          ? yield* Effect.gen(function* () {
              const { value: next } = yield* fixture.acquire({
                ...fixture.key,
                credentialsGeneration: 2,
              });
              return yield* next.client.agent.resumeSession({ ...setup, sessionId: nativeId });
            }).pipe(Effect.forkChild)
          : undefined;
      if (crossing !== undefined) {
        const init = yield* fixture.take("initialize");
        yield* init.peer.reply(init.request, initialized);
        yield* TestClock.adjust("1 second");
        assert.isUndefined(crossing.pollUnsafe());
        assert.equal(yield* Queue.size(fixture.requests), 0);
      }
      const closing = yield* slow.closeSession().pipe(Effect.forkChild);
      yield* peer.reply(pending.request, method === "session/new" ? { sessionId: nativeId } : {});
      const late = yield* fixture.take("session/close");
      assert.equal(late.request.params?.sessionId, nativeId);
      yield* peer.reply(late.request, {});
      yield* Fiber.join(closing);
      if (crossing !== undefined) {
        const resumed = yield* fixture.take("session/resume");
        assert.notEqual(resumed.peer, peer);
        yield* resumed.peer.reply(resumed.request, {});
        yield* Fiber.join(crossing);
      }
      assert.isFalse(yield* Deferred.isDone(peer.exited));

      const finishing = yield* sibling.closeSession().pipe(Effect.forkChild);
      const close = yield* fixture.take("session/close");
      assert.equal(close.request.params?.sessionId, "healthy");
      yield* peer.reply(close.request, {});
      yield* Fiber.join(finishing);
      yield* Deferred.await(peer.exited);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("retires an unanswered setup once it times out without a healthy sibling", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const { value: lease } = yield* fixture.acquire();
    const call = yield* lease.client.agent.createSession(setup).pipe(Effect.flip, Effect.forkChild);
    const init = yield* fixture.take("initialize");
    yield* init.peer.reply(init.request, initialized);
    yield* fixture.take("session/new");
    yield* TestClock.adjust("90 seconds");
    assert.include((yield* Fiber.join(call)).message, "setup timed out");
    yield* Deferred.await(init.peer.exited);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("retires a slot after initialize times out", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const { value: lease } = yield* fixture.acquire();
    const first = yield* lease.client.agent
      .initialize(initialize)
      .pipe(Effect.flip, Effect.forkChild);
    const { peer } = yield* fixture.take("initialize");
    yield* TestClock.adjust("90 seconds");
    assert.include((yield* Fiber.join(first)).message, "initialize timed out");
    yield* Deferred.await(peer.exited);
    const { value: next } = yield* fixture.acquire();
    const replacement = yield* next.client.agent.initialize(initialize).pipe(Effect.forkChild);
    const init = yield* fixture.take("initialize");
    assert.notEqual(init.peer, peer);
    yield* init.peer.reply(init.request, initialized);
    yield* Fiber.join(replacement);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("releases the fence after the agent rejects a resume and retries on the same slot", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture(undefined, {
      maxSessionsPerProcess: 2,
      maxProcessesPerKey: 1,
    });
    const { value: sibling } = yield* fixture.acquire();
    const peer = yield* completeOpen(fixture, sibling, "sibling", true);
    const { value: first } = yield* fixture.acquire();
    const input = { ...setup, sessionId: "retry" };
    const rejected = yield* first.client.agent
      .resumeSession(input)
      .pipe(Effect.flip, Effect.forkChild);
    const prior = yield* fixture.take("session/resume");
    yield* peer.error(prior.request);
    assert.equal((yield* Fiber.join(rejected))._tag, "AcpRequestError");
    yield* first.closeSession();
    assert.equal(yield* Queue.size(fixture.requests), 0);
    const { value: next } = yield* fixture.acquire();
    const retry = yield* next.client.agent.resumeSession(input).pipe(Effect.forkChild);
    const request = yield* fixture.take("session/resume");
    assert.equal(request.peer, peer);
    yield* peer.reply(request.request, {});
    yield* Fiber.join(retry);
    assert.isFalse(yield* Deferred.isDone(peer.exited));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "oversized frame", frame: "x".repeat(64 * 1024 + 1), eof: false, phase: "readiness" },
  { name: "invalid JSON", frame: "invalid\n", eof: false, phase: "readiness" },
  { name: "unexpected EOF", frame: "", eof: true, phase: "readiness" },
  { name: "truncated frame", frame: '{"type":', eof: true, phase: "admission" },
])("settles the $phase waiter after FD 3 $name", ({ frame, eof, phase }) =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const admission = yield* Deferred.make<void>();
    const { value: lease } = yield* fixture.acquire({
      ...fixture.key,
      sideband: {
        compatibilityKey: "failure-test",
        make: () => ({
          onFrame: () => Effect.void,
          awaitSlotReady: phase === "readiness" ? Effect.never : Effect.void,
          awaitSessionAdmitted: () =>
            Deferred.succeed(admission, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      },
    });
    const start = yield* lease.client.agent
      .createSession(setup)
      .pipe(Effect.flip, Effect.forkChild);
    const { peer, request } = yield* fixture.take("initialize");
    yield* peer.reply(request, initialized);
    if (phase === "admission") {
      const create = yield* fixture.take("session/new");
      yield* peer.reply(create.request, { sessionId: "awaiting-admission" });
      yield* Deferred.await(admission);
    }
    if (frame.length > 0) yield* Queue.offer(peer.fd3, new TextEncoder().encode(frame));
    if (eof) yield* Queue.end(peer.fd3);
    assert.include((yield* Fiber.join(start)).message, "sideband failed");
    yield* Deferred.await(peer.exited);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps sideband callback failures and their causes at slot scope", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const marker = "test-secret-from-one-sideband-frame";
    const errors = yield* Queue.unbounded<Error>();
    const key = {
      ...fixture.key,
      sideband: {
        compatibilityKey: "failing-callback",
        make: () => ({
          onFrame: () => Effect.die(new Error(marker, { cause: new Error(marker) })),
        }),
      },
    };
    const onTermination = (error: Error) => Queue.offer(errors, error).pipe(Effect.asVoid);
    const { value: a } = yield* fixture.acquire(key, {}, onTermination);
    const { value: b } = yield* fixture.acquire(key, {}, onTermination);
    const peer = yield* completeOpen(fixture, a, "a", true);
    yield* completeOpen(fixture, b, "b");
    const awaiting = yield* b.client.agent
      .prompt({ sessionId: "b", prompt })
      .pipe(Effect.flip, Effect.forkChild);
    yield* fixture.take("session/prompt");
    yield* Queue.offer(peer.fd3, new TextEncoder().encode("{}\n"));
    const exposed = [yield* Fiber.join(awaiting), ...(yield* Queue.takeN(errors, 2))];
    for (const error of exposed) {
      assert.include(error.message, "sideband failed");
      assert.notInclude(JSON.stringify(error), marker);
      assert.isUndefined(error.cause);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects per-session stdout transforms and stderr handlers before pooled spawn", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    for (const options of [
      { transformStdout: (stream) => stream },
      { onStderr: () => Effect.void },
    ] satisfies ReadonlyArray<Partial<Runtime.AcpSessionRuntimeOptions>>) {
      const error = yield* fixture.runtime(fixture.key, options).pipe(Effect.flip);
      assert.include(error.message, "per-session stdout transforms or stderr handlers");
    }
    assert.lengthOf(fixture.spawned, 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("uses the pool owner's service context for a physical slot", () =>
  Effect.gen(function* () {
    const observed = yield* Deferred.make<NodeJS.Platform>();
    const fixture = yield* makeFixture(undefined, undefined, () =>
      HostProcess.Platform.pipe(Effect.flatMap((platform) => Deferred.succeed(observed, platform))),
    );
    yield* fixture.acquire().pipe(Effect.provideService(HostProcess.Platform, "linux"));
    assert.equal(yield* Deferred.await(observed), "freebsd");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "bounds resume waiting on an unanswered collector while a sibling keeps the slot alive",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const { value: healthy } = yield* fixture.acquire();
      const peer = yield* completeOpen(fixture, healthy, "healthy", true);
      const { value: slow } = yield* fixture.acquire();
      const input = { ...setup, sessionId: "unanswered" };
      const opening = yield* slow.client.agent
        .resumeSession(input)
        .pipe(Effect.flip, Effect.forkChild);
      yield* fixture.take("session/resume");
      yield* TestClock.adjust("90 seconds");
      assert.include((yield* Fiber.join(opening)).message, "setup timed out");

      const { value: next } = yield* fixture.acquire({ ...fixture.key, credentialsGeneration: 2 });
      const warming = yield* next.client.agent.initialize(initialize).pipe(Effect.forkChild);
      const init = yield* fixture.take("initialize");
      yield* init.peer.reply(init.request, initialized);
      yield* Fiber.join(warming);
      const retry = yield* next.client.agent
        .resumeSession(input)
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust(0);
      yield* TestClock.adjust("89 seconds");
      assert.isUndefined(retry.pollUnsafe());
      assert.equal(yield* Queue.size(fixture.requests), 0);
      yield* TestClock.adjust("1 second");
      assert.isDefined(retry.pollUnsafe());
      assert.include((yield* Fiber.join(retry)).message, "fenced pending process exit");
      assert.equal(yield* Queue.size(fixture.requests), 0);
      assert.isFalse(yield* Deferred.isDone(peer.exited));

      const closing = yield* healthy.closeSession().pipe(Effect.forkChild);
      const close = yield* fixture.take("session/close");
      assert.equal(close.request.params?.sessionId, "healthy");
      yield* peer.reply(close.request, {});
      yield* Fiber.join(closing);
      yield* Deferred.await(peer.exited);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([undefined, " "])(
  "retires the slot when an undecodable session update has ID %j",
  (sessionId) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const { value: lease } = yield* fixture.acquire();
      const peer = yield* completeOpen(fixture, lease, "owner", true);
      const call = yield* lease.client.agent
        .prompt({ sessionId: "owner", prompt })
        .pipe(Effect.flip, Effect.forkChild);
      yield* fixture.take("session/prompt");
      const marker = "private-malformed-notification";
      yield* peer.send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "unroutable-tool",
            locations: [{ path: 7 }],
            rawInput: marker,
          },
        },
      });
      const error = yield* Fiber.join(call);
      assert.include(error.message, "session/update could not be routed");
      assert.notInclude(JSON.stringify(error), marker);
      assert.isUndefined(error.cause);
      yield* Deferred.await(peer.exited);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["failure", "defect"] as const)(
  "sanitizes a slot readiness %s for both initialize waiters",
  (kind) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const readinessStarted = yield* Deferred.make<void>();
      const releaseReadiness = yield* Deferred.make<void>();
      const marker = "private-readiness-cause";
      const nested = new Error(marker, { cause: new Error(marker) });
      const key = {
        ...fixture.key,
        sideband: {
          compatibilityKey: "readiness-failure",
          make: () => ({
            onFrame: () => Effect.void,
            awaitSlotReady: Deferred.succeed(readinessStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseReadiness)),
              Effect.andThen(
                kind === "failure"
                  ? Effect.fail(new AcpTransportError({ detail: marker, cause: nested }))
                  : Effect.die(nested),
              ),
            ),
          }),
        },
      };
      const { value: a } = yield* fixture.acquire(key);
      const { value: b } = yield* fixture.acquire(key);
      const first = yield* a.client.agent
        .initialize(initialize)
        .pipe(Effect.flip, Effect.forkChild);
      const init = yield* fixture.take("initialize");
      yield* init.peer.reply(init.request, initialized);
      yield* Deferred.await(readinessStarted);
      const second = yield* b.client.agent
        .initialize(initialize)
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("1 second");
      assert.isUndefined(first.pollUnsafe());
      assert.isUndefined(second.pollUnsafe());
      assert.equal(yield* Queue.size(fixture.requests), 0);

      yield* Deferred.succeed(releaseReadiness, undefined);
      for (const error of [yield* Fiber.join(first), yield* Fiber.join(second)]) {
        assert.equal(error._tag, "AcpTransportError");
        assert.notInclude(error.message, marker);
        assert.notInclude(JSON.stringify(error), marker);
        assert.isUndefined(error.cause);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("detaches lease workers from a long-lived caller scope when spawn fails", () =>
  Effect.gen(function* () {
    const spawning = yield* Deferred.make<void>();
    const failSpawn = yield* Deferred.make<void>();
    const fixture = yield* makeFixture(undefined, undefined, () =>
      Deferred.succeed(spawning, undefined).pipe(
        Effect.andThen(Deferred.await(failSpawn)),
        Effect.andThen(Effect.die("mock spawn failed")),
      ),
    );
    const callerScope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(callerScope, Exit.void));
    const acquiring = yield* fixture.pool
      .acquire(fixture.key, {
        initialize,
        options: {},
        onTermination: () => Effect.void,
      })
      .pipe(Effect.provideService(Scope.Scope, callerScope), Effect.flip, Effect.forkChild);
    yield* Deferred.await(spawning);
    assert.equal(callerScope.state._tag, "Open");
    yield* Deferred.succeed(failSpawn, undefined);
    const error = yield* Fiber.join(acquiring);
    assert.equal(error._tag, "AcpSpawnError");
    assert.equal(error.cause instanceof Error && error.cause.message, "mock spawn failed");
    assert.equal(callerScope.state._tag, "Empty");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("starts and stops a pooled session on macOS, which cannot track descendants", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture(undefined, undefined, undefined, "darwin");
    const { value: lease } = yield* fixture.acquire();
    const peer = yield* completeOpen(fixture, lease, "a", true);
    yield* Scope.close(fixture.poolScope, Exit.void);
    assert.isTrue(yield* Deferred.isDone(peer.exited));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("never shares a process between keys that differ only in state home", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const stateHome = fixture.key.stateHome + "/other-home";
    yield* (yield* FileSystem.FileSystem).makeDirectory(stateHome);
    yield* fixture.acquire();
    yield* fixture.acquire();
    yield* fixture.acquire({ ...fixture.key, stateHome });
    assert.lengthOf(fixture.spawned, 2);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("waits for a stopping process instead of reporting a full pool", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture(undefined, { maxProcessesPerKey: 1 });
    const { value: first } = yield* fixture.acquire();
    const opening = yield* first.client.agent
      .createSession(setup)
      .pipe(Effect.flip, Effect.forkChild);
    yield* fixture.take("initialize");
    const peer = fixture.spawned[0]!;
    const gone = yield* Deferred.make<void>();
    peer.kill = Deferred.await(gone);
    yield* TestClock.adjust("90 seconds");
    assert.include((yield* Fiber.join(opening)).message, "timed out");

    const next = yield* fixture.acquire().pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    assert.isUndefined(next.pollUnsafe());
    assert.lengthOf(fixture.spawned, 1);
    yield* Deferred.succeed(gone, undefined);
    yield* Fiber.join(next);
    assert.lengthOf(fixture.spawned, 2);

    yield* Fiber.join(yield* fixture.acquire().pipe(Effect.forkChild));
    assert.lengthOf(fixture.spawned, 2);
  }).pipe(Effect.provide(NodeServices.layer)),
);
