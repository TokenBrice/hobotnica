import { assert, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as PlatformError from "effect/PlatformError";

import * as ServerSecretStore from "./ServerSecretStore.ts";
import { layerAt } from "./ServerSecretStore.testkit.ts";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";

const layerServerConfig = () => configTest("t3-secret-store-test-");

const layerServerSecretStore = () => Layer.provide(ServerSecretStore.layer, layerServerConfig());

const layerPermissionDeniedFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    return {
      ...fileSystem,
      readFile: (path) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "readFile",
            pathOrDescriptor: path,
            description: "Permission denied while reading secret file.",
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(layerNodePlatform));

const layerPermissionDeniedSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerPermissionDeniedFileSystem),
  );

const layerRenameFailureFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    return {
      ...fileSystem,
      rename: (from, to) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "rename",
            pathOrDescriptor: `${String(from)} -> ${String(to)}`,
            description: "Permission denied while persisting secret file.",
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(layerNodePlatform));

const layerRenameFailureSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerRenameFailureFileSystem),
  );

const layerConcurrentReadMissFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const readCountRef = yield* Ref.make(0);
    const readBarrier = yield* Deferred.make<void>();

    return {
      ...fileSystem,
      readFile: (path) =>
        /[\\/]session-signing-key\.bin$/.test(String(path))
          ? Ref.updateAndGet(readCountRef, (count) => count + 1).pipe(
              Effect.flatMap((count) => {
                if (count > 2) {
                  return fileSystem.readFile(path);
                }
                return Effect.gen(function* () {
                  if (count === 2) {
                    yield* Deferred.succeed(readBarrier, void 0);
                  }
                  yield* Deferred.await(readBarrier);
                  return yield* PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFile",
                    pathOrDescriptor: String(path),
                    description: "Secret file does not exist yet.",
                  });
                });
              }),
            )
          : fileSystem.readFile(path),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(layerNodePlatform));

const layerConcurrentCreateSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerConcurrentReadMissFileSystem),
  );

// Both callers read the empty secret before either repairs it, and the second removal of the
// secret file waits until the first caller has returned its key.
const layerConcurrentEmptyRepairFileSystem = (firstReturned: Deferred.Deferred<void>) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const readCountRef = yield* Ref.make(0);
      const removeCountRef = yield* Ref.make(0);
      const readBarrier = yield* Deferred.make<void>();
      const isSecretPath = (path: string) => /[\\/]session-signing-key\.bin$/.test(path);

      return {
        ...fileSystem,
        readFile: (path) =>
          isSecretPath(path)
            ? Ref.updateAndGet(readCountRef, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count > 2
                    ? fileSystem.readFile(path)
                    : Effect.gen(function* () {
                        if (count === 2) {
                          yield* Deferred.succeed(readBarrier, void 0);
                        }
                        yield* Deferred.await(readBarrier);
                        return yield* fileSystem.readFile(path);
                      }),
                ),
              )
            : fileSystem.readFile(path),
        remove: (path, options) =>
          isSecretPath(path)
            ? Ref.updateAndGet(removeCountRef, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count > 1 ? Deferred.await(firstReturned) : Effect.void,
                ),
                Effect.flatMap(() => fileSystem.remove(path, options)),
              )
            : fileSystem.remove(path, options),
      } satisfies FileSystem.FileSystem;
    }),
  ).pipe(Layer.provide(layerNodePlatform));

const layerConcurrentEmptyRepairSecretStore = (firstReturned: Deferred.Deferred<void>) =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerConcurrentEmptyRepairFileSystem(firstReturned)),
  );

it.layer(layerNodePlatform)("ServerSecretStore.layer", (it) => {
  it.effect("reuses an existing secret instead of regenerating it", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const first = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const second = yield* secretStore.getOrCreateRandom("session-signing-key", 32);

      assert.deepEqual(Array.from(second), Array.from(first));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("refuses a name that would leave the secrets directory", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const value = new TextEncoder().encode("planted");
      for (const name of ["marker-x/../session-signing-key", "marker-x\\..\\session-signing-key"]) {
        for (const write of [secretStore.create, secretStore.set]) {
          assert.equal((yield* write(name, value).pipe(Effect.flip))._tag, "SecretStoreNameError");
        }
        assert.equal((yield* secretStore.get(name).pipe(Effect.flip))._tag, "SecretStoreNameError");
        assert.equal(
          (yield* secretStore.remove(name).pipe(Effect.flip))._tag,
          "SecretStoreNameError",
        );
      }
      assert.isTrue(Option.isNone(yield* secretStore.get("session-signing-key")));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("replaces an empty persisted secret with a fresh random one", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      yield* secretStore.set("session-signing-key", new Uint8Array());

      const secret = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const persisted = yield* secretStore.get("session-signing-key");

      assert.equal(secret.byteLength, 32);
      assert.deepEqual(Array.from(Option.getOrThrow(persisted)), Array.from(secret));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("keeps the repaired secret when concurrent callers find it empty", () =>
    Effect.gen(function* () {
      const firstReturned = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        yield* secretStore.set("session-signing-key", new Uint8Array());
        const getOrCreate = secretStore
          .getOrCreateRandom("session-signing-key", 32)
          .pipe(Effect.tap(() => Deferred.succeed(firstReturned, void 0)));

        const [first, second] = yield* Effect.all([getOrCreate, getOrCreate], {
          concurrency: "unbounded",
        });
        const persisted = Option.getOrThrow(yield* secretStore.get("session-signing-key"));

        assert.deepEqual(Array.from(first), Array.from(persisted));
        assert.deepEqual(Array.from(second), Array.from(persisted));
      }).pipe(Effect.provide(layerConcurrentEmptyRepairSecretStore(firstReturned)));
    }),
  );

  it.effect("returns the persisted secret when concurrent creators race", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const [first, second] = yield* Effect.all(
        [
          secretStore.getOrCreateRandom("session-signing-key", 32),
          secretStore.getOrCreateRandom("session-signing-key", 32),
        ],
        { concurrency: "unbounded" },
      );
      const persisted = yield* secretStore.get("session-signing-key");
      const persistedBytes = Option.getOrThrow(persisted);

      assert.deepEqual(Array.from(first), Array.from(persistedBytes));
      assert.deepEqual(Array.from(second), Array.from(persistedBytes));
    }).pipe(Effect.provide(layerConcurrentCreateSecretStore())),
  );

  it.effect("propagates read failures other than missing-file errors", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const error = yield* Effect.flip(secretStore.getOrCreateRandom("session-signing-key", 32));

      assert.instanceOf(error, ServerSecretStore.SecretStoreReadError);
      assert.include(error.message, "Failed to read secret session-signing-key.");
      assert.instanceOf(error.cause, PlatformError.PlatformError);
      assert.equal((error.cause as PlatformError.PlatformError).reason._tag, "PermissionDenied");
    }).pipe(Effect.provide(layerPermissionDeniedSecretStore())),
  );

  it.effect("propagates write failures instead of treating them as success", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const error = yield* Effect.flip(
        secretStore.set("session-signing-key", Uint8Array.from([1, 2, 3])),
      );

      assert.instanceOf(error, ServerSecretStore.SecretStorePersistError);
      assert.include(error.message, "Failed to persist secret session-signing-key.");
      assert.instanceOf(error.cause, PlatformError.PlatformError);
      assert.equal((error.cause as PlatformError.PlatformError).reason._tag, "PermissionDenied");
    }).pipe(Effect.provide(layerRenameFailureSecretStore())),
  );

  it.effect(
    "refuses a symlinked secrets directory in both startup recovery and initialization",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "secret-symlink-dir-" });
        const target = path.join(root, "real-secrets");
        const symlink = path.join(root, "secrets-link");
        yield* fs.makeDirectory(target, { recursive: true, mode: 0o700 });
        yield* fs.symlink(target, symlink);

        const recoveryError = yield* ServerSecretStore.recoverRequestTemps(symlink).pipe(
          Effect.flip,
        );
        assert.instanceOf(recoveryError, ServerSecretStore.SecretStoreSecureError);

        const initError = yield* ServerSecretStore.ServerSecretStore.use(() => Effect.void).pipe(
          Effect.provide(layerAt(symlink)),
          Effect.flip,
        );
        assert.instanceOf(initError, ServerSecretStore.SecretStoreSecureError);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "reads only a safe existing secret for clients and leaves the disk unchanged",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "secret-read-only-" });
        const secretsDir = path.join(home, "secrets");
        const tokenPath = path.join(secretsDir, "owner-token.bin");
        const token = new Uint8Array(32).fill(7);
        const read = ServerSecretStore.makeReadOnlyAt(secretsDir).pipe(
          Effect.flatMap((store) => store.getOrCreateRandom("owner-token", 32)),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        const refusal = Effect.map(Effect.flip(read), (error) => error.message);
        const escaping = yield* ServerSecretStore.makeReadOnlyAt(secretsDir).pipe(
          Effect.flatMap((store) => store.getOrCreateRandom("../owner-token", 32)),
          Effect.flip,
        );
        assert.equal(escaping._tag, "SecretStoreNameError");

        assert.include(yield* refusal, "(missing)");
        assert.isFalse(yield* fs.exists(secretsDir));

        // makeAt would tighten this mode.
        yield* fs.makeDirectory(secretsDir);
        yield* fs.chmod(secretsDir, 0o750);
        assert.include(yield* refusal, "(missing)");
        assert.deepEqual(yield* fs.readDirectory(secretsDir), []);

        for (const size of [0, 31, 33]) {
          yield* fs.writeFile(tokenPath, new Uint8Array(size), { mode: 0o600 });
          assert.include(yield* refusal, "(not exactly 32 bytes long)");
          assert.equal((yield* fs.readFile(tokenPath)).byteLength, size);
        }

        yield* fs.writeFile(tokenPath, token);
        assert.deepEqual(yield* read, token);

        yield* fs.chmod(tokenPath, 0o640);
        assert.include(yield* refusal, "(accessible to other users)");
        yield* fs.chmod(tokenPath, 0o600);
        const otherUser = yield* read.pipe(
          Effect.provideService(HostProcess.UserId, 4_294_967_294),
          Effect.flip,
        );
        assert.include(otherUser.message, "(not owned by the current user)");

        // A stock ~/.t3 token must not be read through a link, whether to the file or its directory.
        const stockSecrets = path.join(home, ".t3", "secrets");
        yield* fs.makeDirectory(stockSecrets, { recursive: true });
        yield* fs.writeFile(path.join(stockSecrets, "owner-token.bin"), token, { mode: 0o600 });
        yield* fs.remove(tokenPath);
        yield* fs.symlink(path.join(stockSecrets, "owner-token.bin"), tokenPath);
        assert.include(yield* refusal, "(not a regular file)");
        assert.equal((yield* fs.stat(secretsDir)).mode & 0o777, 0o750);

        yield* fs.remove(secretsDir, { recursive: true });
        yield* fs.symlink(stockSecrets, secretsDir);
        assert.include(yield* refusal, "(unsafe secrets directory)");
      }),
  );
});
