import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ExitCode } from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../../config.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerSecretStore from "../../security/ServerSecretStore.ts";
import * as Fencing from "./Fencing.ts";
import * as Scope from "./Scope.ts";

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const instance = ProviderInstanceId.make("provisioned-codex");
const incarnation = "a0123456789bcdef";

it.effect("requires an inactive scope and a readable, empty cgroup", () =>
  Effect.gen(function* () {
    const unit = `${Scope.scopePrefix("/example/state")}${incarnation}.scope`;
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

const recordingScope = (input: {
  readonly discovered: ReadonlyArray<string>;
  readonly fenced: Array<string>;
  readonly fenceFails?: () => boolean;
}) =>
  Scope.WorkerScope.of({
    expectedControlGroup: (unit) => Effect.succeed(`/app.slice/${unit}`),
    list: () => Effect.succeed(input.discovered),
    fence: (unit) =>
      Effect.sync(() => input.fenced.push(unit)).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            input.fenceFails?.() === true
              ? Effect.fail(new Scope.WorkerScopeError({ operation: "fence", unit }))
              : Effect.void,
          ),
        ),
      ),
  });

// Writes the on-disk state a v0.2.8 server kept for a live, adoptable Codex worker.
const writeLegacyWorker = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const runtime = yield* fs.makeTempDirectoryScoped({ directory: "/dev/shm", prefix: "hb-fence-" });
  yield* fs.chmod(runtime, 0o700);
  const workers = path.join(runtime, "hobotnica", "workers");
  yield* fs.makeDirectory(workers, { recursive: true, mode: 0o700 });
  yield* fs.chmod(path.join(runtime, "hobotnica"), 0o700);
  const unit = `${Scope.scopePrefix(yield* fs.realPath(config.stateDir))}${incarnation}.scope`;
  const directory = path.join(config.stateDir, "provider-workers");
  yield* fs.makeDirectory(directory, { mode: 0o700 });
  const recordPath = path.join(directory, `worker-${incarnation}.json`);
  yield* fs.writeFileString(
    recordPath,
    JSON.stringify({
      identity: {
        version: 3,
        hobotnicaHome: config.baseDir,
        providerInstanceId: instance,
        workerIncarnationId: incarnation,
      },
      unit,
      controlGroup: `/app.slice/${unit}`,
      endpoint: path.join(workers, `${incarnation}.sock`),
      process: { pid: process.pid, start: "boot:1" },
    }),
    { mode: 0o600 },
  );
  const launchSecret = path.join(directory, `launch-${incarnation}.bin`);
  yield* fs.writeFile(launchSecret, new Uint8Array(32), { mode: 0o600 });
  const journal = path.join(directory, `journal-${incarnation}`);
  yield* fs.makeDirectory(journal, { mode: 0o700 });
  yield* secrets.set(`provider-worker-${incarnation}`, new Uint8Array(32).fill(7));
  yield* secrets.set("codex-worker-mcp-credentials-v1", new TextEncoder().encode("{}"));
  return { runtime, unit, recordPath, launchSecret, journal };
});

const stateLayer = (prefix: string) =>
  ServerSecretStore.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest("/example", { prefix })),
    Layer.provideMerge(platform),
  );

it.live("fences a live v0.2.8 worker instead of adopting it even with the pilot opted in", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const legacy = yield* writeLegacyWorker;
    const prefix = Scope.scopePrefix(yield* fs.realPath(config.stateDir));
    const discovered = `${prefix}0123456789abcdef.scope`;
    const unrelated = `${Scope.scopePrefix("/another/server")}0123456789abcdef.scope`;
    const fenced: Array<string> = [];
    const leftovers = yield* Fencing.WorkerFencing.use((fencing) => fencing.fenceLeftovers).pipe(
      Effect.provide(Fencing.layerWithScope),
      Effect.provideService(
        Scope.WorkerScope,
        recordingScope({ discovered: [legacy.unit, discovered, unrelated], fenced }),
      ),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, {
        XDG_RUNTIME_DIR: legacy.runtime,
        HOBOTNICA_PROVIDER_WORKER_PILOT: "codex",
      }),
    );
    assert.deepEqual(fenced, [legacy.unit, discovered]);
    assert.deepEqual([...leftovers.instances], [instance]);
    assert.isFalse(yield* fs.exists(legacy.launchSecret));
    assert.isTrue(yield* fs.exists(legacy.recordPath));
    yield* leftovers.acknowledge;
    for (const file of [legacy.recordPath, legacy.launchSecret, legacy.journal]) {
      assert.isFalse(yield* fs.exists(file), file);
    }
    assert.isTrue(Option.isNone(yield* secrets.get(`provider-worker-${incarnation}`)));
    assert.isTrue(Option.isNone(yield* secrets.get("codex-worker-mcp-credentials-v1")));
  }).pipe(Effect.scoped, Effect.provide(stateLayer("hb-worker-fence-"))),
);

it.live("keeps a recorded worker and fails startup fencing while its scope stays populated", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const legacy = yield* writeLegacyWorker;
    const fenced: Array<string> = [];
    let populated = true;
    const fencing = Fencing.WorkerFencing.use((service) => service.fenceLeftovers).pipe(
      Effect.provide(Fencing.layerWithScope),
      Effect.provideService(
        Scope.WorkerScope,
        recordingScope({ discovered: [], fenced, fenceFails: () => populated }),
      ),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { XDG_RUNTIME_DIR: legacy.runtime }),
    );
    assert.isTrue(yield* Effect.isFailure(fencing));
    assert.isTrue(yield* fs.exists(legacy.recordPath));
    assert.isFalse(yield* fs.exists(legacy.launchSecret));
    populated = false;
    const settled = yield* fencing;
    assert.deepEqual([...settled.instances], [instance]);
    assert.deepEqual(fenced, [legacy.unit, legacy.unit]);
    yield* settled.acknowledge;
    assert.isFalse(yield* fs.exists(legacy.recordPath));
  }).pipe(Effect.scoped, Effect.provide(stateLayer("hb-worker-fence-retry-"))),
);

it.live("tolerates an unreachable user manager only when no worker was recorded", () =>
  Effect.gen(function* () {
    const fencing = Fencing.WorkerFencing.use((service) => service.fenceLeftovers).pipe(
      Effect.provide(Fencing.layerWithScope),
      Effect.provideService(
        Scope.WorkerScope,
        Scope.WorkerScope.of({
          expectedControlGroup: () => Effect.die("No scope was discovered"),
          list: (unit) => Effect.fail(new Scope.WorkerScopeError({ operation: "list", unit })),
          fence: () => Effect.die("No scope was discovered"),
        }),
      ),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { DBUS_SESSION_BUS_ADDRESS: "unix:path=/x" }),
    );
    assert.equal((yield* fencing).instances.size, 0);
    yield* writeLegacyWorker;
    assert.isTrue(yield* Effect.isFailure(fencing));
  }).pipe(Effect.scoped, Effect.provide(stateLayer("hb-worker-fence-discovery-"))),
);

it.live("keeps a fenced worker's record until recovery acknowledges it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const legacy = yield* writeLegacyWorker;
    const fenced: Array<string> = [];
    const fencing = Fencing.WorkerFencing.use((service) => service.fenceLeftovers).pipe(
      Effect.provide(Fencing.layerWithScope),
      Effect.provideService(Scope.WorkerScope, recordingScope({ discovered: [], fenced })),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { XDG_RUNTIME_DIR: legacy.runtime }),
    );
    // Recovery failed after the first fence: the next boot still knows the fenced instance.
    yield* fencing;
    assert.isTrue(yield* fs.exists(legacy.recordPath));
    assert.isTrue(yield* fs.exists(legacy.journal));
    const retried = yield* fencing;
    assert.deepEqual([...retried.instances], [instance]);
    assert.deepEqual(fenced, [legacy.unit, legacy.unit]);

    yield* retried.acknowledge;
    assert.isFalse(yield* fs.exists(legacy.recordPath));
    assert.isFalse(yield* fs.exists(legacy.journal));
    assert.equal((yield* fencing).instances.size, 0);
  }).pipe(Effect.scoped, Effect.provide(stateLayer("hb-worker-fence-acknowledge-"))),
);
