// @effect-diagnostics nodeBuiltinImport:off -- A captured subprocess handle lets the test crash the controller without killing its worker.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { Scope as importScope } from "effect/Scope";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { assert, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProviderInstanceId, RunId } from "@hobotnica/contracts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { makeWorkerToolCallGuard } from "../../mcp/WorkerToolCalls.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Recovery from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as RunExecution from "../../orchestration-v2/RunExecutionService.ts";
import * as ServerSecretStore from "../../security/ServerSecretStore.ts";
import * as Client from "./Client.ts";
import { adoptWorkers } from "./Adoption.ts";
import { AdoptedWork, FencedWorkerInstances } from "./AdoptedWork.ts";
import { protocolVersion } from "./Identity.ts";
import { decodeRecord, WorkerJournalLimits, WorkerRegistry } from "./Registry.ts";
import { fromWire } from "./RuntimeWire.ts";
import { WorkerScope, WorkerScopeError } from "./Scope.ts";

import { controllerLayers, nodeLayers, startRun, threadId } from "./fixtures/controllerLayers.ts";

const configLayer = ServerConfig.layerTest("/example", { prefix: "hb-worker-runtime-" });
const controllerMessage = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("launch"),
      unit: Schema.String,
      command: Schema.String,
      args: Schema.Array(Schema.String),
      cwd: Schema.String,
    }),
    Schema.Struct({ type: Schema.Literal("fence"), unit: Schema.String }),
    Schema.Struct({ type: Schema.Literal("ready"), runId: RunId }),
  ]),
);

const decodeDescription = Schema.decodeUnknownEffect(
  Schema.Struct({ providerSession: Schema.Unknown }),
);

const stopCommandId = CommandId.make("stop-worker-before-restart");
const scenario = (
  mode: "overflow" | "crash" | "stop" | "exit" | "mid-turn-exit" | "previous-version",
) =>
  Effect.gen(function* () {
    const overflow = mode === "overflow";
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* HostProcess.Environment;
    const node = yield* HostProcess.ExecutablePath;
    const config = yield* ServerConfig.ServerConfig;
    const scope = yield* Effect.scope;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = yield* fs.makeTempDirectoryScoped({ directory: "/dev/shm", prefix: "hbwp-" });
    const fakeCodex = path.join(config.baseDir, "fake-codex.mjs");
    const codexHome = path.join(config.baseDir, "codex-home");
    yield* fs.makeDirectory(codexHome);
    yield* fs.copyFile(path.join(import.meta.dirname, "fixtures/codex.mjs"), fakeCodex);
    yield* fs.chmod(fakeCodex, 0o700);
    yield* fs.writeFileString(config.environmentIdPath, "worker-test-environment\n");
    const environment = {
      ...host,
      XDG_RUNTIME_DIR: directory,
      HOBOTNICA_PROVIDER_WORKER_PILOT: "codex",
      HOBOTNICA_TEST_CODEX_CONTROL: config.baseDir,
    };
    const units = new Map<string, ChildProcessSpawner.ChildProcessHandle>();
    let scopeReadable = true;
    const scopeController = WorkerScope.of({
      expectedControlGroup: (unit) => Effect.succeed(`/app.slice/${unit}`),
      list: () => Effect.sync(() => [...units.keys()]),
      launch: ({ unit, command, args, cwd }) =>
        spawner.spawn(ChildProcess.make(command, [...args], { cwd, env: environment })).pipe(
          Effect.provideService(importScope, scope),
          Effect.tap((handle) => Effect.sync(() => units.set(unit, handle))),
          Effect.tap((handle) =>
            handle.stderr.pipe(
              Stream.decodeText(),
              Stream.runForEach((line) => Effect.logError("worker fixture", line)),
              Effect.forkIn(scope),
            ),
          ),
          Effect.asVoid,
          Effect.mapError((cause) => new WorkerScopeError({ operation: "launch", unit, cause })),
        ),
      fence: Effect.fn("ProviderWorkerRuntime.testFence")(function* (unit) {
        if (!scopeReadable) return yield* new WorkerScopeError({ operation: "fence", unit });
        const handle = units.get(unit);
        if (handle === undefined) return;
        yield* handle.kill().pipe(Effect.ignore);
        yield* handle.exitCode.pipe(Effect.ignore);
        units.delete(unit);
      }),
    });
    const layers = controllerLayers({ config, fakeCodex, codexHome, scopeController });
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const claim = makeWorkerToolCallGuard(secrets);
    const claimRun = (runId: RunId) => claim("active", runId)("write", {}, Context.empty(), "1");
    const claims = (files: string[]) => files.filter((file) => file.startsWith("worker-mcp-call-"));
    const verifiesClaims =
      overflow || mode === "exit" || mode === "mid-turn-exit" || mode === "previous-version";
    const durableMcp = McpSessionRegistry.layerProduction.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeHttpServer.layerTest,
          Layer.succeed(ServerSecretStore.ServerSecretStore, secrets),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("worker-test-environment")),
            getDescriptor: Effect.die("Unused descriptor"),
          }),
        ),
      ),
    );
    const start = Effect.gen(function* () {
      const run = yield* startRun(config.baseDir);
      if (verifiesClaims) assert.isTrue(yield* claimRun(run.id));
      if (mode === "stop") {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: stopCommandId,
          threadId,
          runId: run.id,
        });
      }
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const surviving = yield* sessions.disconnectWorkers!;
      if (verifiesClaims) {
        const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
        const result = yield* recovery
          .reconcile("shutdown")
          .pipe(Effect.provideService(AdoptedWork, surviving));
        assert.equal(result.terminalizedRuns, 0);
      }
      return run.id;
    });
    const crashController = Effect.gen(function* () {
      const ready = yield* Deferred.make<RunId, WorkerScopeError>();
      const tasks = yield* FiberSet.make<void>();
      const task = yield* FiberSet.runtime(tasks)();
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.fork(
            path.join(import.meta.dirname, "fixtures/controller.ts"),
            [config.baseDir],
            { env: environment, stdio: ["ignore", "ignore", "inherit", "ipc"] },
          ),
        ),
        (child) =>
          Effect.sync(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          }),
      );
      child.on("message", (message: unknown) => {
        const decoded = controllerMessage(message);
        if (Option.isNone(decoded)) return;
        const data = decoded.value;
        if (data.type === "launch")
          task(
            scopeController.launch(data).pipe(
              Effect.catchTags({
                WorkerScopeError: (error) => Deferred.fail(ready, error).pipe(Effect.asVoid),
              }),
            ),
          );
        else if (data.type === "fence") task(scopeController.fence(data.unit).pipe(Effect.ignore));
        else task(Deferred.succeed(ready, data.runId).pipe(Effect.asVoid));
      });
      const exited = yield* Deferred.make<string | null>();
      child.once("exit", (_code, signal) =>
        task(
          Deferred.succeed(exited, signal).pipe(
            Effect.andThen(
              Deferred.fail(
                ready,
                new WorkerScopeError({ operation: "launch", unit: "controller-fixture" }),
              ),
            ),
            Effect.asVoid,
          ),
        ),
      );
      child.on("error", (cause) =>
        task(
          Deferred.fail(
            ready,
            new WorkerScopeError({ operation: "launch", unit: "controller-fixture", cause }),
          ).pipe(Effect.asVoid),
        ),
      );
      const runId = yield* Deferred.await(ready);
      assert.isTrue(child.kill("SIGKILL"));
      assert.equal(yield* Deferred.await(exited), "SIGKILL");
      return runId;
    });
    const adopt = Effect.gen(function* () {
      const adoption = yield* adoptWorkers({
        registry: yield* WorkerRegistry,
        projections: yield* ProjectionStore.ProjectionStoreV2,
        sessions: yield* ProviderSessionManager.ProviderSessionManagerV2,
        runs: yield* RunExecution.RunExecutionServiceV2,
        mcpSessions: yield* McpProviderSessions.McpProviderSessions,
        mcpRegistry: yield* McpSessionRegistry.McpSessionRegistry,
      });
      assert.equal(adoption.adopted.size, 1);
      const recovered = yield* (yield* Recovery.ProviderRuntimeRecoveryService).recover.pipe(
        Effect.provideService(AdoptedWork, adoption.adopted),
      );
      assert.equal(recovered.terminalizedRuns, 0);
      return adoption;
    });
    const resume = (runId: import("@hobotnica/contracts").RunId) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const adoption = yield* adopt;
        const continued = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "assistant_message" &&
              event.payload.text === "before after",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        const question = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime-request.updated" && event.payload.status === "pending",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* adoption.replay;
        assert.isTrue(Option.isSome(yield* Fiber.join(question)));
        assert.isTrue(Option.isSome(yield* Fiber.join(continued)));
        const pending = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(pending.runs[0]?.id, runId);
        assert.equal(pending.runs[0]?.ordinal, 1);
        assert.equal(pending.runtimeRequests.length, 1);
        const request = pending.runtimeRequests[0]!;
        const commandId = CommandId.make("answer-worker-pilot");
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId,
          threadId,
          requestId: request.id,
          answers: { color: ["blue"] },
        });
        const claimed = Option.getOrThrow(
          yield* outbox.claimNext({ workerId: "before-server-loss" }),
        );
        assert.equal(claimed.request.type, "runtime-request.respond");
        const sessionId = pending.providerSessions[0]!.id;
        const session = Option.getOrThrow(yield* sessions.get(sessionId));
        yield* session.respondToRuntimeRequest({
          requestId: request.id,
          answers: { color: ["blue"] },
        });
        yield* sessions.disconnectWorkers!;
        return claimed.id;
      });
    const complete = (effectId: string) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const adoption = yield* adopt;
        assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "succeeded");
        yield* adoption.replay;
        const completed = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* fs.writeFileString(path.join(config.baseDir, "signal-finish"), "");
        assert.isTrue(Option.isSome(yield* Fiber.join(completed)));
        assert.equal((yield* orchestrator.getThreadProjection(threadId)).runs[0]?.ordinal, 1);
        const writes = yield* fs.readFileString(path.join(config.baseDir, "codex-answers.jsonl"));
        assert.equal(writes.trim().split("\n").length, 1);
      });
    const provideServer = <A, E, R>(program: Effect.Effect<A, E, R>) =>
      program.pipe(
        Effect.provide(Layer.merge(layers, durableMcp)),
        Effect.provideService(HostProcess.Environment, environment),
        Effect.provideService(WorkerJournalLimits, overflow ? { maxEvents: 12 } : undefined),
        Effect.provideService(HostProcess.Arguments, [
          node,
          path.join(import.meta.dirname, "../../bin.ts"),
        ]),
      );
    const runId = yield* mode === "crash" ? crashController : provideServer(start);
    assert.equal(units.size, 1);
    const persisted = yield* fs.readDirectory(config.secretsDir);
    const [runClaim] = claims(persisted);
    if (verifiesClaims) {
      assert.isDefined(runClaim);
      assert.isFalse(yield* claimRun(runId));
    }
    const workerSecret = persisted.find((name) => name.startsWith("provider-worker-"));
    assert.isDefined(workerSecret);
    const auth = yield* fs.readFile(path.join(config.secretsDir, workerSecret!));
    const childEnvironment = yield* fs.readFileString(path.join(config.baseDir, "codex-env.json"));
    assert.isFalse(childEnvironment.includes(Buffer.from(auth).toString("hex")));
    assert.isFalse(childEnvironment.includes(Buffer.from(auth).toString("base64url")));
    const workersDir = path.join(directory, "hobotnica/workers");
    const entries = yield* fs.readDirectory(workersDir);
    const socket = entries.find((name) => name.endsWith(".sock"));
    assert.isDefined(socket);
    assert.isAtMost(Buffer.byteLength(path.join(workersDir, socket!)), 100);
    const broker = entries.find((name) => name.startsWith("hobotnica-token-"));
    assert.isDefined(broker);
    const brokerSocket = path.join(workersDir, broker!, "s");
    assert.isAtMost(Buffer.byteLength(brokerSocket), 100);
    assert.equal((yield* fs.lstat(brokerSocket)).mode & 0o777, 0o600);
    const workers = path.join(config.stateDir, "provider-workers");
    if (overflow || mode === "previous-version") {
      if (overflow) {
        const journal = (yield* fs.readDirectory(workers)).find((name) =>
          name.startsWith("journal-"),
        );
        assert.isDefined(journal);
        const exhausted = yield* fs.watch(path.join(workers, journal!)).pipe(
          Stream.filter((event) => path.basename(event.path) === "overflow"),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* fs.writeFileString(path.join(config.baseDir, "signal-overflow"), "");
        assert.isTrue(Option.isSome(yield* Fiber.join(exhausted)));
      } else {
        const filename = path.join(workers, `worker-${socket!.slice(0, -".sock".length)}.json`);
        const record = yield* fs.readFileString(filename).pipe(Effect.flatMap(decodeRecord));
        yield* fs.writeFileString(
          filename,
          JSON.stringify({
            ...record,
            identity: { ...record.identity, version: protocolVersion - 1 },
          }),
        );
      }
      yield* provideServer(
        Effect.gen(function* () {
          const registry = yield* WorkerRegistry;
          const tryAdopt = adoptWorkers({
            registry,
            projections: yield* ProjectionStore.ProjectionStoreV2,
            sessions: yield* ProviderSessionManager.ProviderSessionManagerV2,
            runs: yield* RunExecution.RunExecutionServiceV2,
            mcpSessions: yield* McpProviderSessions.McpProviderSessions,
            mcpRegistry: yield* McpSessionRegistry.McpSessionRegistry,
          });
          scopeReadable = false;
          assert.isTrue(yield* Effect.isFailure(tryAdopt));
          assert.isTrue(yield* Effect.isFailure(registry.launch(ProviderInstanceId.make("codex"))));
          assert.equal(units.size, 1);
          scopeReadable = true;
          const adoption = yield* tryAdopt;
          assert.equal(adoption.adopted.size, 0);
          assert.equal(units.size, 0);
          const fenced = yield* registry.fencedInstances;
          const recovery = yield* (yield* Recovery.ProviderRuntimeRecoveryService).recover.pipe(
            Effect.provideService(FencedWorkerInstances, fenced),
          );
          assert.equal(recovery.terminalizedRuns, 1);
          const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
            threadId,
          );
          assert.equal(projection.runs[0]?.status, "interrupted");
          assert.equal(projection.runs[0]?.id, runId);
          assert.notInclude(yield* fs.readDirectory(config.secretsDir), runClaim);
        }),
      );
      return;
    }
    if (mode === "exit" || mode === "mid-turn-exit") {
      const midTurn = mode === "mid-turn-exit";
      const finalStatus = midTurn ? "interrupted" : "completed";
      const file = (yield* fs.readDirectory(workers)).find((name) =>
        /^worker-.*\.json$/u.test(name),
      );
      assert.isDefined(file);
      const record = yield* fs
        .readFileString(path.join(workers, file!))
        .pipe(Effect.flatMap(decodeRecord));
      const probe = yield* Client.connect(record, auth);
      const { runtime } = yield* Client.runtime(
        probe,
        fromWire((yield* decodeDescription(probe.attached.description)).providerSession),
        { stop: () => Effect.undefined },
        record,
      );
      const worker = Client.getWorkerSession(runtime)!;
      yield* fs.writeFileString(path.join(config.baseDir, `signal-${mode}`), "");
      const frames = yield* Stream.runCollect(worker.frames(probe.attached.availableThrough));
      assert.deepEqual(
        frames.flatMap(({ event }) => (event?.type === "turn.terminal" ? [event.status] : [])),
        midTurn ? [] : ["completed"],
      );
      // Leave every frame unacknowledged so the next controller adopts the ended process.
      yield* probe.disconnect;
      const otherRun = RunId.make("run:still-active");
      assert.isTrue(yield* claim("other", otherRun)("write", {}, Context.empty(), "1"));
      const watcherReady = yield* Deferred.make<void>();
      const cleaned = yield* fs
        .watch(config.secretsDir, {
          onReady: () => Deferred.doneUnsafe(watcherReady, Exit.void),
        })
        .pipe(
          Stream.filter((event) => path.basename(event.path) === runClaim),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Deferred.await(watcherReady);
      yield* provideServer(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const adoption = yield* adopt;
          const completed = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === runId &&
                event.payload.status === finalStatus,
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          const released = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-session.updated" &&
                event.payload.status === (midTurn ? "error" : "stopped"),
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* adoption.replay;
          assert.isTrue(Option.isSome(yield* Fiber.join(completed)));
          assert.isTrue(Option.isSome(yield* Fiber.join(released)));
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(projection.runs[0]?.status, finalStatus);
          if (!midTurn) assert.equal(projection.providerSessions[0]?.lastError, null);
          assert.isTrue(Option.isSome(yield* Fiber.join(cleaned)));
          const remaining = claims(yield* fs.readDirectory(config.secretsDir));
          assert.lengthOf(remaining, 1);
          assert.notInclude(remaining, runClaim);
          assert.isFalse(yield* claim("other", otherRun)("write", {}, Context.empty(), "1"));
        }),
      );
      return;
    }
    if (mode === "stop") {
      yield* provideServer(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const adoption = yield* adopt;
          const interrupt = (yield* outbox.listByCommandId(stopCommandId)).find(
            (effect) => effect.request.type === "provider-turn.interrupt",
          );
          assert.equal(interrupt?.status, "pending");
          const stopped = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === runId &&
                event.payload.status === "interrupted",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* adoption.replay;
          yield* worker.drain();
          assert.isTrue(Option.isSome(yield* Fiber.join(stopped)));
          assert.equal(
            yield* fs.readFileString(path.join(config.baseDir, "codex-interrupts")),
            "pilot-native-turn\n",
          );
        }),
      );
      return;
    }
    yield* fs.writeFileString(path.join(config.baseDir, "signal-approval"), "");
    const effectId = yield* provideServer(resume(runId));
    yield* provideServer(complete(effectId));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerSecretStore.layer.pipe(Layer.provideMerge(configLayer), Layer.provideMerge(nodeLayers)),
    ),
  );

it.live("preserves a real Codex run and its stream after the controller is killed", () =>
  scenario("crash"),
);
it.live("fences an overflowed real Codex worker before startup recovery", () =>
  scenario("overflow"),
);

it.live("delivers a pending Stop to the real Codex worker adopted after restart", () =>
  scenario("stop"),
);

it.live("adopts and releases a worker after its app-server exited with unread frames", () =>
  scenario("exit"),
);

it.live("interrupts a run when its app-server exits cleanly before the turn ends", () =>
  scenario("mid-turn-exit"),
);

it.live("fences a previous-version worker and clears claims after recovery settles its run", () =>
  scenario("previous-version"),
);
