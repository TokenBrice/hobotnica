import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ProviderSessionId,
  ProviderDriverKind,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner, ExitCode } from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../../config.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerSecretStore from "../../security/ServerSecretStore.ts";
import { describeWorkerAttempt, makeWorkerAttempts } from "./AttemptMetadata.ts";
import { makeWorkerReplay } from "./Replay.ts";
import * as Identity from "./Identity.ts";
import { makeJournal } from "./Journal.ts";
import * as Registry from "./Registry.ts";
import * as Scope from "./Scope.ts";
import { connectWorker, listenWorker } from "./Transport.ts";
import { forwardWorkerEvents } from "./Entry.ts";
import { runProviderWorkerHost, WorkerCommand, WorkerReply } from "./Host.ts";

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const instance = ProviderInstanceId.make("provisioned-codex");
const worker = {
  version: Identity.protocolVersion,
  hobotnicaHome: "/srv/isolated-hobotnica",
  providerInstanceId: instance,
  workerIncarnationId: "a0123456789bcdef",
} satisfies Identity.WorkerIdentity;
const secret = Buffer.alloc(32, 23);

it("opts in only for an exact codex entry", () => {
  for (const value of [undefined, "", "claude", "CODEX", "codex-agent", "off"]) {
    assert.isFalse(Identity.codexWorkerEnabled(value));
  }
  assert.isTrue(Identity.codexWorkerEnabled("codex"));
  assert.isTrue(Identity.codexWorkerEnabled("acp, codex ,claude"));
});

it.live("journals consecutive events, prunes committed entries and poisons overflow", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(yield* fs.makeTempDirectoryScoped(), "journal");
    const journal = yield* makeJournal(directory, {
      maxEvents: 2,
      secrets: ["known-local-secret"],
    });
    assert.equal(yield* journal.append({ text: "Bearer my-token and known-local-secret" }), 1);
    assert.equal(yield* journal.append({ accessToken: "opaque", text: "approval arrived" }), 2);
    const first = yield* journal.replay(0, 2);
    assert.deepEqual(
      first.map((line) => JSON.parse(line)),
      [
        { seq: 1, event: { text: "[REDACTED] and [REDACTED]" } },
        { seq: 2, event: { accessToken: "[REDACTED]", text: "approval arrived" } },
      ],
    );
    assert.equal((yield* fs.lstat(path.join(directory, "2.json"))).mode & 0o777, 0o600);

    yield* journal.acknowledge(1);
    assert.equal((yield* Effect.flip(journal.replay(0, 2))).reason, "invalid-sequence");
    assert.equal(yield* journal.append({ text: "stream continued" }), 3);
    const backlog = yield* journal.replay(1, 2);
    assert.deepEqual(
      backlog.map((line) => JSON.parse(line).seq),
      [2, 3],
    );
    assert.deepEqual(yield* journal.replay(1, 1), backlog.slice(0, 1));
    assert.deepEqual(yield* journal.replay(2, 1), backlog.slice(1));
    assert.deepEqual(yield* journal.replay(3, 1), []);
    const overflow = yield* Effect.flip(journal.append({ text: "detached worker overflow" }));
    assert.equal(overflow.reason, "overflow");
    assert.equal((yield* Effect.flip(journal.replay(1, 2))).reason, "overflow");
    assert.equal((yield* fs.lstat(path.join(directory, "overflow"))).mode & 0o777, 0o600);

    const byteLimited = yield* makeJournal(path.join(directory, "bytes"), {
      maxBytes: 32,
      secrets: [],
    });
    assert.equal(
      (yield* Effect.flip(byteLimited.append({ text: "x".repeat(32) }))).reason,
      "overflow",
    );
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("authenticates both peers before serving a request on the private Unix socket", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const runtime = yield* fs.makeTempDirectoryScoped({
      directory: "/dev/shm",
      prefix: "hb-worker-",
    });
    const privateDirectory = yield* Identity.socketDirectory(runtime);
    const endpoint = yield* Identity.workerSocketPath(privateDirectory, worker.workerIncarnationId);
    assert.equal(privateDirectory, `${runtime}/hobotnica/workers`);
    assert.isAtMost(Buffer.byteLength(endpoint), 100);
    yield* listenWorker({
      endpoint,
      identity: worker,
      secret,
      serve: (port) => port.read(Schema.String).pipe(Effect.flatMap((value) => port.write(value))),
    });
    assert.equal((yield* fs.lstat(endpoint)).mode & 0o777, 0o600);
    const request = (identity: Identity.WorkerIdentity, key: Uint8Array) =>
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* connectWorker({ endpoint, identity, secret: key });
          yield* connection.write("approval retained");
          return yield* connection.read(Schema.String);
        }),
      );
    assert.isTrue(yield* Effect.isFailure(request(worker, Buffer.alloc(32, 42))));
    assert.isTrue(
      yield* Effect.isFailure(request({ ...worker, hobotnicaHome: "/wrong-home" }, secret)),
    );
    assert.equal(yield* request(worker, secret), "approval retained");
    assert.equal(yield* request(worker, secret), "approval retained");
    assert.isTrue(yield* Effect.isFailure(Identity.socketDirectory("/tmp")));
    assert.isTrue(
      yield* Effect.isFailure(
        Identity.workerSocketPath(`/${"ø".repeat(45)}`, worker.workerIncarnationId),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("consumes a private launch file and refuses symlink socket cleanup", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const launch = `${directory}/launch.bin`;
    yield* fs.writeFile(launch, secret, { mode: 0o600 });
    const symlink = `${directory}/socket`;
    yield* fs.symlink(launch, symlink);
    assert.isTrue(yield* Effect.isFailure(Identity.unlinkWorkerSocket(symlink)));
    assert.isTrue(yield* Effect.isFailure(Identity.readLaunchSecret(symlink)));
    assert.deepEqual(Buffer.from(yield* Identity.readLaunchSecret(launch)), secret);
    assert.isFalse(yield* fs.exists(launch));
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("keeps a worker process alive through reconnect and writes each response once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const node = yield* HostProcess.ExecutablePath;
    const runtime = yield* fs.makeTempDirectoryScoped({
      directory: "/dev/shm",
      prefix: "hb-worker-",
    });
    const directory = yield* Identity.socketDirectory(runtime);
    const endpoint = yield* Identity.workerSocketPath(directory, worker.workerIncarnationId);
    const state = yield* fs.makeTempDirectoryScoped();
    const launch = path.join(state, "launch.bin");
    const writes = path.join(state, "response-writes");
    yield* fs.writeFile(launch, secret, { mode: 0o600 });
    const triggers = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const spawner = yield* ChildProcessSpawner;
    const host = yield* spawner.spawn(
      ChildProcess.make(
        node,
        [
          path.join(import.meta.dirname, "fixtures/host.ts"),
          runtime,
          endpoint,
          launch,
          path.join(state, "journal"),
          writes,
          JSON.stringify(worker),
        ],
        { stdin: { stream: Stream.fromQueue(triggers) } },
      ),
    );
    const readiness = yield* host.all.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead);
    assert.equal(Option.getOrUndefined(readiness), "ready");
    assert.isFalse(yield* fs.exists(launch));
    const call = (command: typeof WorkerCommand.Type) =>
      Effect.scoped(
        Effect.gen(function* () {
          const port = yield* connectWorker({ endpoint, identity: worker, secret });
          yield* port.write(command);
          return yield* port.read(WorkerReply);
        }),
      );
    const before = yield* call({ type: "attach" });
    assert.equal(before.type, "attached");
    if (before.type !== "attached") return;
    assert.deepEqual(yield* call({ type: "read", lease: before.lease, after: 0 }), {
      type: "events",
      events: [{ seq: 1, event: { type: "environment", envInherited: "false" } }],
    });
    yield* call({ type: "ack", lease: before.lease, through: 1 });
    yield* call({ type: "disconnect", lease: before.lease });
    yield* Queue.offer(triggers, Buffer.from("approval while detached\n"));

    const after = yield* call({ type: "attach" });
    assert.equal(after.type, "attached");
    if (after.type !== "attached") return;
    assert.deepEqual(yield* call({ type: "read", lease: before.lease, after: 1 }), {
      type: "refused",
      reason: "fenced",
    });
    assert.deepEqual(yield* call({ type: "read", lease: after.lease, after: 1 }), {
      type: "events",
      events: [
        { seq: 2, event: { type: "approval", text: "approval while detached", runOrdinal: 7 } },
      ],
    });
    const requestId = RuntimeRequestId.make("request:approve");
    const answer = { type: "respond", requestId, response: { decision: "approve" } } as const;
    assert.deepEqual(yield* call({ ...answer, lease: after.lease }), { type: "ok" });
    assert.deepEqual(yield* call({ type: "read", lease: after.lease, after: 2 }), {
      type: "events",
      events: [{ seq: 3, event: { type: "response-written", requestId } }],
    });
    yield* call({ type: "ack", lease: after.lease, through: 3 });
    assert.isTrue(yield* fs.exists(path.join(state, "journal", "3.json")));

    const restarted = yield* call({ type: "attach" });
    assert.equal(restarted.type, "attached");
    if (restarted.type !== "attached") return;
    assert.deepEqual(restarted.writtenResponses, [requestId]);
    assert.deepEqual(yield* call({ ...answer, lease: restarted.lease }), { type: "ok" });
    assert.equal(yield* fs.readFileString(writes), `${requestId}\n`);
    assert.deepEqual(yield* call({ type: "stop", lease: restarted.lease }), { type: "ok" });
    yield* Queue.end(triggers);
    assert.equal(yield* host.exitCode, 0);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live.each([false, true])(
  "drains queued frames and reports the terminal cause (failure: %s)",
  (failed) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runtimeDir = yield* fs.makeTempDirectoryScoped({
        directory: "/dev/shm",
        prefix: "hb-worker-",
      });
      const endpoint = yield* Identity.socketDirectory(runtimeDir).pipe(
        Effect.flatMap((directory) =>
          Identity.workerSocketPath(directory, worker.workerIncarnationId),
        ),
      );
      const state = yield* fs.makeTempDirectoryScoped();
      const launchSecret = path.join(state, "launch.bin");
      yield* fs.writeFile(launchSecret, secret, { mode: 0o600 });
      const ready = yield* Deferred.make<void>();
      const releaseJournal = yield* Deferred.make<void>();
      const queue = yield* Queue.unbounded<
        unknown,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      const terminal = {
        type: "turn.terminal",
        driver: ProviderDriverKind.make("codex"),
        providerThreadId: ProviderThreadId.make("provider-thread:drain"),
        providerTurnId: ProviderTurnId.make("provider-turn:drain"),
        runOrdinal: 1,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      } satisfies ProviderAdapter.ProviderAdapterV2Event;
      const eventFailure = new ProviderAdapter.ProviderAdapterEventStreamError({
        driver: terminal.driver,
        providerSessionId: ProviderSessionId.make("provider-session:drain"),
        cause: new Error("Native exit with bearer private-value"),
      });
      yield* runProviderWorkerHost({
        endpoint,
        identity: worker,
        runtimeDir,
        launchSecret,
        journalDirectory: path.join(state, "journal"),
        redactedValues: ["private-value"],
        ready: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        open: Effect.succeed({
          events: Stream.unwrap(
            Deferred.await(releaseJournal).pipe(Effect.as(Stream.fromQueue(queue))),
          ),
          respond: () => Effect.die("Ended worker accepted a response."),
          invoke: () => Effect.die("Ended worker accepted an invocation."),
        }),
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(ready);
      yield* forwardWorkerEvents(
        failed
          ? Stream.concat(Stream.succeed(terminal), Stream.fail(eventFailure))
          : Stream.succeed(terminal),
        queue,
      );
      const call = (command: typeof WorkerCommand.Type) =>
        Effect.scoped(
          Effect.gen(function* () {
            const port = yield* connectWorker({ endpoint, identity: worker, secret });
            yield* port.write(command);
            return yield* port.read(WorkerReply);
          }),
        );
      const attached = yield* call({ type: "attach" });
      if (attached.type !== "attached") return assert.fail("Expected a worker lease.");
      assert.equal(attached.availableThrough, 0);
      yield* Deferred.succeed(releaseJournal, undefined);
      assert.deepEqual(yield* call({ type: "read", lease: attached.lease, after: 0 }), {
        type: "events",
        events: [{ seq: 1, event: terminal }],
      });
      const ended = yield* call({ type: "read", lease: attached.lease, after: 1 });
      assert.equal(ended.type, "ended");
      if (ended.type !== "ended") return;
      if (failed) {
        assert.include(JSON.stringify(ended.cause), "Native exit");
        assert.notInclude(JSON.stringify(ended.cause), "private-value");
      } else {
        assert.deepEqual(ended, { type: "ended" });
      }

      const adopted = yield* call({ type: "attach" });
      if (adopted.type !== "attached") return assert.fail("Expected an ended worker lease.");
      assert.equal(adopted.availableThrough, 1);
      assert.deepEqual(yield* call({ type: "read", lease: adopted.lease, after: 0 }), {
        type: "events",
        events: [{ seq: 1, event: terminal }],
      });
      assert.deepEqual(yield* call({ type: "ack", lease: adopted.lease, through: 1 }), {
        type: "ok",
      });
      assert.deepEqual(yield* call({ type: "read", lease: adopted.lease, after: 1 }), ended);
      assert.deepEqual(
        yield* call({ type: "invoke", lease: adopted.lease, operation: "startTurn" }),
        {
          type: "refused",
          reason: "journal",
        },
      );
      assert.deepEqual(
        yield* call({
          type: "respond",
          lease: adopted.lease,
          requestId: RuntimeRequestId.make("request:late"),
          response: {},
        }),
        { type: "refused", reason: "journal" },
      );
      yield* call({ type: "stop", lease: adopted.lease });
    }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect("requires an inactive scope and a readable, empty cgroup", () =>
  Effect.gen(function* () {
    const unit = `${Scope.scopePrefix("/example/state")}${worker.workerIncarnationId}.scope`;
    let before = `LoadState=loaded\nActiveState=active\nControlGroup=/app.slice/${unit}\n`;
    let after = `LoadState=loaded\nActiveState=inactive\nControlGroup=/app.slice/${unit}\n`;
    let stopped = false;
    let populated = "1";
    const output = (stdout: string) => ({
      code: ExitCode(0),
      stdout,
      stderr: "",
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: (input) =>
        Effect.sync(() => {
          if (input.args[1] === "stop") {
            stopped = true;
            return output("");
          }
          return output(stopped ? after : before);
        }),
    });
    const fs = FileSystem.makeNoop({
      readFileString: (file) =>
        file.endsWith("cgroup.controllers")
          ? Effect.succeed("cpu memory")
          : populated === "unreadable"
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: file,
                  description: "Unreadable cgroup state",
                }),
              )
            : Effect.succeed(`populated ${populated}\n`),
    });
    yield* Effect.gen(function* () {
      const scope = yield* Scope.WorkerScope;
      assert.isTrue(yield* Effect.isFailure(scope.fence(unit)));
      stopped = false;
      populated = "unreadable";
      assert.isTrue(yield* Effect.isFailure(scope.fence(unit)));
      stopped = false;
      populated = "0";
      after = after.replace("inactive", "active");
      assert.isTrue(yield* Effect.isFailure(scope.fence(unit)));
      stopped = false;
      after = after.replace("ActiveState=active", "ActiveState=inactive");
      yield* scope.fence(unit);
      before = "LoadState=not-found\nActiveState=inactive\nControlGroup=\n";
      after = before;
      stopped = false;
      populated = "1";
      assert.isTrue(yield* Effect.isFailure(scope.fence(unit, `/app.slice/${unit}`)));
      assert.isTrue(yield* Effect.isFailure(scope.fence(unit)));
      populated = "0";
      yield* scope.fence(unit, `/app.slice/${unit}`);
    }).pipe(
      Effect.provide(Scope.layerFromRunner),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
    );
  }).pipe(Effect.provide(platform)),
);

it.live("fences persisted and discovered units for only the canonical state directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const runtime = yield* fs.makeTempDirectoryScoped({
      directory: "/dev/shm",
      prefix: "hb-worker-",
    });
    const prefix = Scope.scopePrefix(yield* fs.realPath(config.stateDir));
    const discovered = `${prefix}0123456789abcdef.scope`;
    const unrelated = `${Scope.scopePrefix("/another/server")}0123456789abcdef.scope`;
    const calls: string[] = [];
    let allowEmpty = false;
    const scope = Scope.WorkerScope.of({
      expectedControlGroup: (unit) => Effect.succeed(`/app.slice/${unit}`),
      list: () => Effect.succeed([discovered, unrelated]),
      launch: () => Effect.void,
      fence: (unit) =>
        Effect.sync(() => calls.push(unit)).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              allowEmpty
                ? Effect.void
                : Effect.fail(new Scope.WorkerScopeError({ operation: "fence", unit })),
            ),
          ),
        ),
    });
    const prepared = yield* Registry.WorkerRegistry.use((registry) =>
      Effect.gen(function* () {
        const preparation = yield* registry.prepareLaunch(instance, runtime);
        const recorded = yield* registry.recordProcess(preparation.record, process.pid);
        assert.match(recorded.process.start, /^[a-f0-9-]+:\d+$/u);
        return preparation;
      }),
    ).pipe(
      Effect.provide(Registry.layerWithScope),
      Effect.provideService(Scope.WorkerScope, scope),
      Effect.provideService(HostProcess.Environment, {
        XDG_RUNTIME_DIR: runtime,
        HOBOTNICA_PROVIDER_WORKER_PILOT: "codex",
      }),
    );
    assert.equal((yield* fs.lstat(prepared.recordPath)).mode & 0o777, 0o600);
    assert.equal((yield* fs.lstat(prepared.launchSecret)).mode & 0o777, 0o600);
    yield* Effect.gen(function* () {
      const registry = yield* Registry.WorkerRegistry;
      assert.isFalse(registry.enabled);
      assert.isTrue(yield* Effect.isFailure(registry.prepareLaunch(instance, runtime)));
      assert.isTrue(yield* Effect.isFailure(registry.fenceLeftovers()));
      assert.isTrue(yield* fs.exists(prepared.recordPath));
      assert.isFalse(yield* fs.exists(prepared.launchSecret));
      allowEmpty = true;
      yield* registry.fenceLeftovers();
      assert.isFalse(yield* fs.exists(prepared.recordPath));
      assert.deepEqual(calls, [prepared.record.unit, prepared.record.unit, discovered]);
    }).pipe(
      Effect.provide(Registry.layerWithScope),
      Effect.provideService(Scope.WorkerScope, scope),
      Effect.provideService(HostProcess.Environment, { XDG_RUNTIME_DIR: runtime }),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest("/example", { prefix: "hb-worker-state-" })),
        Layer.provideMerge(platform),
      ),
    ),
  ),
);

it.live("blocks pilot launches when orphan discovery fails with no persisted workers", () =>
  Effect.gen(function* () {
    const registry = yield* Registry.WorkerRegistry;
    assert.isTrue(registry.enabled);
    assert.isTrue(yield* Effect.isFailure(registry.fenceLeftovers()));
    const error = yield* registry.launch(instance).pipe(Effect.flip);
    assert.deepInclude(error, { operation: "list" });
  }).pipe(
    Effect.provide(Registry.layerWithScope),
    Effect.provideService(
      Scope.WorkerScope,
      Scope.WorkerScope.of({
        expectedControlGroup: () => Effect.die("Failed discovery must block launch"),
        list: (unit) => Effect.fail(new Scope.WorkerScopeError({ operation: "list", unit })),
        launch: () => Effect.die("Failed discovery must block launch"),
        fence: () => Effect.die("No scope was discovered"),
      }),
    ),
    Effect.provideService(HostProcess.Environment, { HOBOTNICA_PROVIDER_WORKER_PILOT: "codex" }),
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest("/example", { prefix: "hb-worker-discovery-" })),
        Layer.provideMerge(platform),
      ),
    ),
  ),
);

it.effect(
  "leaves a question frame unacknowledged when shutdown skips or interrupts its transaction",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const replay = yield* makeWorkerReplay("shutdown", sink);
      yield* sql`CREATE TABLE test_worker_questions (id INTEGER PRIMARY KEY)`;
      const persisted = yield* Deferred.make<void>();
      let stopping = true;
      const acks: number[] = [];
      const recordQuestion = sql`INSERT INTO test_worker_questions VALUES (1)`.pipe(Effect.asVoid);
      const acknowledge = Effect.sync(() => {
        acks.push(1);
      });
      const skipped = yield* replay
        .commitFrame(1, recordQuestion, acknowledge, () => stopping)
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.isTrue((yield* Fiber.await(skipped))._tag === "Failure");
      assert.equal(yield* replay.read, 0);
      assert.deepEqual(acks, []);

      stopping = false;
      const interrupted = yield* replay
        .commitFrame(
          1,
          recordQuestion.pipe(
            Effect.andThen(Deferred.succeed(persisted, undefined)),
            Effect.andThen(Effect.never),
          ),
          acknowledge,
          () => stopping,
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(persisted);
      stopping = true;
      yield* Fiber.interrupt(interrupted);
      assert.equal(yield* replay.read, 0);
      assert.deepEqual(yield* sql`SELECT id FROM test_worker_questions`, []);
      assert.deepEqual(acks, []);

      stopping = false;
      const replacement = yield* makeWorkerReplay("shutdown", sink);
      yield* replacement.commitFrame(1, recordQuestion, acknowledge, () => stopping);
      assert.equal(yield* replacement.read, 1);
      assert.deepEqual(yield* sql`SELECT id FROM test_worker_questions`, [{ id: 1 }]);
      assert.deepEqual(acks, [1]);
    }).pipe(
      Effect.provide(
        EventSink.layer.pipe(
          Layer.provide(Layer.merge(EventStore.layer, ProjectionStore.layer)),
          Layer.provideMerge(Sqlite.layerMemory),
        ),
      ),
    ),
);

it("describes only minimal adoption metadata and prunes acknowledged terminal attempts", () => {
  const attempts = makeWorkerAttempts();
  const input = {
    threadId: ThreadId.make("thread:attempt"),
    runId: RunId.make("run:attempt"),
    attemptId: RunAttemptId.make("attempt:active"),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    providerThread: { id: ProviderThreadId.make("provider-thread:attempt"), title: "hidden" },
    message: { text: "not attach metadata".repeat(100_000), attachments: ["private payload"] },
    runtimePolicy: {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/example",
      approvalPolicy: "internal",
    },
  } as const;
  const upcoming = { ...input, attemptId: RunAttemptId.make("attempt:next") };
  attempts.record(input, describeWorkerAttempt(input));
  attempts.record(upcoming, describeWorkerAttempt(upcoming));
  assert.deepEqual(attempts.describe()[0], {
    threadId: input.threadId,
    runId: input.runId,
    attemptId: input.attemptId,
    providerTurnOrdinal: input.providerTurnOrdinal,
    runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/example" },
  });
  assert.isBelow(Buffer.byteLength(JSON.stringify(attempts.describe())), 1024);
  attempts.journaled(
    {
      type: "provider_turn.updated",
      providerTurn: {
        runAttemptId: input.attemptId,
        id: "first",
        status: "running",
      },
    },
    1,
  );
  attempts.journaled(
    {
      type: "turn.terminal",
      providerThreadId: input.providerThread.id,
      providerTurnId: "first",
      runOrdinal: 1,
    },
    2,
  );
  attempts.acknowledge(1);
  assert.equal(attempts.size(), 2);
  attempts.acknowledge(2);
  assert.deepEqual(attempts.describe(), [describeWorkerAttempt(upcoming)]);
});
