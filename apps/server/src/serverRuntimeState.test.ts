import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ProcessRunner from "./processRunner.ts";
import * as ServerOwnership from "./serverOwnership.ts";
import * as ServerRuntimeState from "./serverRuntimeState.ts";
import { layerNodePlatform } from "./testUtils/layers.ts";

describe("server ownership", () => {
  const layerOwnership = Layer.mergeAll(
    ProcessRunner.layer,
    Layer.effect(
      HostProcess.HomeDirectory,
      Effect.gen(function* () {
        return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      }),
    ),
    Layer.succeed(HostProcess.Environment, {}),
  ).pipe(Layer.provideMerge(layerNodePlatform));
  const makeState = ServerRuntimeState.makePersistedServerRuntimeState({
    config: { host: undefined, devUrl: undefined },
    port: 3873,
  });

  it.effect("lets only one of two racing starts own a state directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-owner-race-" });
      const statePath = path.join(root, "server-runtime.json");
      const attempts = yield* Effect.all(
        [
          ServerOwnership.acquireServerOwnership(statePath).pipe(Effect.result),
          ServerOwnership.acquireServerOwnership(statePath).pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );
      assert.equal(attempts.filter((result) => result._tag === "Success").length, 1);
      const refused = attempts.find((result) => result._tag === "Failure");
      assert.equal(refused?.failure._tag, "ServerAlreadyRunningError");
    }).pipe(Effect.provide(layerOwnership)),
  );

  it.effect("refuses a second owner without touching its record, then allows a restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-owner-" });
      const statePath = path.join(root, "server-runtime.json");
      const state = yield* makeState;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const owner = yield* ServerOwnership.acquireServerOwnership(statePath);
          yield* owner.publish(state);
          const before = yield* fs.readFileString(statePath);
          const refused = yield* ServerOwnership.acquireServerOwnership(statePath).pipe(
            Effect.flip,
          );
          assert.equal(refused._tag, "ServerAlreadyRunningError");
          assert.include(refused.message, "do not delete it while a server is running");
          assert.equal(yield* fs.readFileString(statePath), before);
        }),
      );
      assert.isFalse(yield* fs.exists(statePath));
      yield* Effect.scoped(ServerOwnership.acquireServerOwnership(statePath));
    }).pipe(Effect.provide(layerOwnership)),
  );

  it.effect(
    "requires a live ownership lock and matching process start for a modern runtime record",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-live-owner-" });
        const statePath = path.join(root, "server-runtime.json");
        const procFs: FileSystem.FileSystem = {
          ...fs,
          readFileString: (file) => {
            if (file === `/proc/${process.pid}/stat`) {
              return Effect.succeed(`${process.pid} (test) S ${"0 ".repeat(18)}12345 0`);
            }
            if (file === "/proc/sys/kernel/random/boot_id") return Effect.succeed("test-boot\n");
            return fs.readFileString(file);
          },
        };
        yield* Effect.gen(function* () {
          const state = { ...(yield* makeState), ownerId: "unrelated-process" };
          assert.equal(state.processStartedAt, "test-boot:12345");
          yield* ServerRuntimeState.persistServerRuntimeState({ path: statePath, state });
          assert.isTrue(
            Option.isNone(yield* ServerRuntimeState.readLiveServerRuntimeState(statePath)),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* ServerOwnership.holdServerOwnershipLock(statePath);
              assert.deepEqual(
                Option.getOrThrow(yield* ServerRuntimeState.readLiveServerRuntimeState(statePath)),
                state,
              );
              yield* ServerRuntimeState.persistServerRuntimeState({
                path: statePath,
                state: { ...state, processStartedAt: "test-boot:12344" },
              });
              assert.isTrue(
                Option.isNone(yield* ServerRuntimeState.readLiveServerRuntimeState(statePath)),
              );
            }),
          );
          assert.isTrue(
            Option.isNone(yield* ServerRuntimeState.readLiveServerRuntimeState(statePath)),
          );
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, procFs),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
      }).pipe(Effect.provide(layerOwnership)),
  );

  it.effect("rejects locking stock ~/.t3 before creating directories or lock files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-owner-stock-" });
      const stockT3 = path.join(home, ".t3");
      const statePath = path.join(stockT3, "userdata", "server-runtime.json");

      const refused = yield* Effect.scoped(ServerOwnership.acquireServerOwnership(statePath)).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.flip,
      );
      assert.equal(refused._tag, "StockT3HomeForbiddenError");
      assert.isFalse(yield* fs.exists(stockT3));
    }).pipe(Effect.provide(layerOwnership)),
  );

  describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("lock file checks", () => {
    it.effect.each([
      ["acquireServerOwnership", "existing lock"],
      ["acquireServerOwnership", "new lock"],
      ["holdServerOwnershipLock", "existing lock"],
      ["holdServerOwnershipLock", "new lock"],
    ] as const)("%s refuses a lock replaced during acquisition of an %s", ([acquire, lock]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-owner-replaced-" });
        const statePath = path.join(root, "server-runtime.json");
        const lockPath = path.join(root, "server-owner.sqlite");
        const replacement = path.join(root, "replacement.sqlite");
        if (lock === "existing lock") yield* fs.writeFileString(lockPath, "");
        yield* fs.writeFileString(replacement, "");
        const exec = NodeSqlite.DatabaseSync.prototype.exec;
        const opened: NodeSqlite.DatabaseSync[] = [];
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(NodeSqlite.DatabaseSync.prototype, "exec").mockImplementationOnce(function (
              this: NodeSqlite.DatabaseSync,
              sql: string,
            ) {
              exec.call(this, sql);
              opened.push(this);
              NodeFS.renameSync(replacement, lockPath);
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const error = yield* Effect.scoped(ServerOwnership[acquire](statePath)).pipe(Effect.flip);
        assert.equal(error._tag, "ServerOwnershipError");
        assert.include(String(error.cause), "was replaced while its lock was being acquired");
        assert.lengthOf(opened, 1);
        assert.isFalse(opened[0]!.isOpen);
        assert.isFalse(yield* fs.exists(statePath));
        yield* fs.remove(`${lockPath}-journal`, { force: true });
        yield* Effect.scoped(ServerOwnership[acquire](statePath));
      }).pipe(Effect.provide(layerOwnership)),
    );

    it.effect.each([
      "unchanged",
      "unlink",
      "replace",
      // Root bypasses directory permissions, so chmod cannot force EACCES.
      ...(process.getuid?.() === 0 ? [] : (["stat error"] as const)),
    ] as const)("monitors ownership after %s", (operation) => {
      const messages: unknown[] = [];
      const warnings: unknown[] = [];
      const logger = Logger.make(({ message, logLevel }) =>
        (logLevel === "Warn" ? warnings : messages).push(message),
      );
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-owner-lost-" });
        const statePath = path.join(root, "server-runtime.json");
        const lockPath = path.join(root, "server-owner.sqlite");
        const replacement = path.join(root, "replacement.sqlite");
        yield* ServerOwnership.acquireServerOwnership(statePath);
        if (operation === "unlink") {
          yield* fs.remove(lockPath);
        } else if (operation === "replace") {
          yield* fs.writeFileString(replacement, "");
          yield* fs.rename(replacement, lockPath);
        }
        if (operation === "stat error") {
          yield* fs.chmod(root, 0);
          yield* TestClock.adjust("15 seconds").pipe(
            Effect.ensuring(fs.chmod(root, 0o700).pipe(Effect.orDie)),
          );
          assert.deepEqual(warnings, [
            [`Cannot check server ownership lock at ${lockPath} (EACCES).`],
          ]);
          yield* TestClock.adjust("5 seconds");
          assert.deepEqual(messages, []);
          yield* fs.remove(lockPath);
        }
        yield* TestClock.adjust("5 seconds");
        const expected =
          operation === "unchanged"
            ? []
            : [
                [
                  `Server ownership lock at ${lockPath} was deleted or replaced. Another server may now share this Hobotnica home. Stop any other server using this home, then restart this server. Do not delete server-owner.sqlite while a server is running.`,
                ],
              ];
        assert.deepEqual(messages, expected);
        if (operation !== "unchanged") {
          yield* fs.remove(`${lockPath}-journal`, { force: true });
          yield* Effect.scoped(ServerOwnership.acquireServerOwnership(statePath));
        }
        yield* TestClock.adjust("15 seconds");
        assert.deepEqual(messages, expected);
        assert.lengthOf(warnings, operation === "stat error" ? 1 : 0);
      }).pipe(
        Effect.provide(
          Layer.merge(layerOwnership, Logger.layer([logger], { mergeWithExisting: false })),
        ),
      );
    });
  });

  it.effect("refuses beside a live pre-lock server and ignores a stale record", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-owner-legacy-" });
      const statePath = path.join(root, "server-runtime.json");
      const state = yield* makeState;
      yield* ServerRuntimeState.persistServerRuntimeState({
        path: statePath,
        // Any record time after this process started proves the PID was not reused.
        state: { ...state, startedAt: "2100-01-01T00:00:00.000Z" },
      });
      const refused = yield* Effect.scoped(ServerOwnership.acquireServerOwnership(statePath)).pipe(
        Effect.flip,
      );
      assert.equal(refused._tag, "ServerAlreadyRunningError");
      yield* ServerRuntimeState.persistServerRuntimeState({
        path: statePath,
        state: { ...state, pid: 0 },
      });
      yield* Effect.scoped(ServerOwnership.acquireServerOwnership(statePath));
    }).pipe(Effect.provide(layerOwnership)),
  );

  it.effect("never removes a runtime record another server published", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-owner-cleanup-" });
      const statePath = path.join(root, "server-runtime.json");
      const state = yield* makeState;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const owner = yield* ServerOwnership.acquireServerOwnership(statePath);
          yield* owner.publish(state);
          yield* ServerRuntimeState.persistServerRuntimeState({
            path: statePath,
            state: { ...state, ownerId: "other-owner" },
          });
        }),
      );
      const remaining = yield* ServerRuntimeState.readPersistedServerRuntimeState(statePath);
      assert.equal(Option.getOrThrow(remaining).ownerId, "other-owner");
    }).pipe(Effect.provide(layerOwnership)),
  );
});

it.effect.each([
  [undefined, "http://127.0.0.1:3873"],
  ["0.0.0.0", "http://127.0.0.1:3873"],
  ["::", "http://[::1]:3873"],
  ["[::]", "http://[::1]:3873"],
  ["127.0.0.2", "http://127.0.0.2:3873"],
  ["192.168.1.42", "http://192.168.1.42:3873"],
] as const)("records a reachable origin for a server bound to %s", ([host, origin]) =>
  Effect.gen(function* () {
    const state = yield* ServerRuntimeState.makePersistedServerRuntimeState({
      config: { host, devUrl: undefined },
      port: 3873,
    });
    assert.equal(state.origin, origin);
  }).pipe(Effect.provide(layerNodePlatform)),
);

describe("publishRuntimeStateLoop", () => {
  const publisher = Effect.gen(function* () {
    const changes = yield* Queue.unbounded<string>();
    const attempts = yield* Queue.unbounded<string>();
    const failing = new Set<string>();
    const scope = yield* Scope.fork(yield* Effect.scope);
    const start = (initial: string) =>
      ServerRuntimeState.publishRuntimeStateLoop({
        initial,
        changes: Stream.fromQueue(changes),
        isSame: (left, right) => left === right,
        publish: (value) =>
          Queue.offer(attempts, value).pipe(
            Effect.andThen(failing.has(value) ? Effect.fail("disk full") : Effect.void),
          ),
      }).pipe(Scope.provide(scope));
    return { changes, attempts, failing, scope, start };
  });

  it.effect("retries a failed write with a growing delay until it lands", () =>
    Effect.gen(function* () {
      const { attempts, failing, start } = yield* publisher;
      failing.add("ready");
      // A failed first write must not hold up startup.
      yield* start("ready");
      assert.equal(yield* Queue.take(attempts), "ready");
      yield* TestClock.adjust("1 second");
      assert.equal(yield* Queue.take(attempts), "ready");
      yield* TestClock.adjust("1 second");
      assert.equal(yield* Queue.size(attempts), 0);
      failing.clear();
      yield* TestClock.adjust("1 second");
      assert.equal(yield* Queue.take(attempts), "ready");
      yield* TestClock.adjust("1 hour");
      assert.equal(yield* Queue.size(attempts), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("drops the pending retry of a state that a newer one replaced", () =>
    Effect.gen(function* () {
      const { attempts, changes, failing, start } = yield* publisher;
      failing.add("draining");
      yield* start("ready");
      assert.equal(yield* Queue.take(attempts), "ready");
      yield* Queue.offer(changes, "ready");
      yield* Queue.offer(changes, "draining");
      assert.equal(yield* Queue.take(attempts), "draining");
      yield* Queue.offer(changes, "stopped");
      assert.equal(yield* Queue.take(attempts), "stopped");
      yield* TestClock.adjust("1 hour");
      assert.equal(yield* Queue.size(attempts), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("stops retrying when its scope closes", () =>
    Effect.gen(function* () {
      const { attempts, failing, scope, start } = yield* publisher;
      failing.add("ready");
      yield* start("ready");
      yield* Queue.take(attempts);
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust("1 hour");
      assert.equal(yield* Queue.size(attempts), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("finishes a write that a newer state arrives during", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<string>();
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const written = yield* Queue.unbounded<string>();
      yield* ServerRuntimeState.publishRuntimeStateLoop({
        initial: "ready",
        changes: Stream.fromQueue(changes),
        isSame: (left, right) => left === right,
        publish: (value) =>
          (value === "draining"
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void
          ).pipe(Effect.andThen(Queue.offer(written, value)), Effect.asVoid),
      });
      yield* Queue.offer(changes, "draining");
      yield* Deferred.await(started);
      yield* Queue.offer(changes, "stopped");
      yield* Deferred.succeed(release, undefined);
      assert.deepEqual(yield* Queue.takeN(written, 3), ["ready", "draining", "stopped"]);
    }).pipe(Effect.scoped),
  );
});
