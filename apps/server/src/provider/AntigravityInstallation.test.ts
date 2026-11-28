import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";

const serverContents = "antigravity runtime\n";
const releaseId = "1".repeat(64);
const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const hostPlatform: NodeJS.Platform =
  HostProcess.Platform.defaultValue() === "win32" ? "win32" : "linux";
const executableName = hostPlatform === "win32" ? "agy.exe" : "antigravity";

const writeRelease = Effect.fn("test.writeAntigravityRelease")(function* (
  managedDirectory: string,
  release: { readonly releaseId: string; readonly version: string; readonly name: string },
  active = true,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(managedDirectory, "versions", release.releaseId);
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(path.join(directory, release.name), serverContents, { mode: 0o755 });
  yield* fs.writeFileString(
    path.join(directory, ".install-complete.json"),
    encodeJsonString({
      releaseId: release.releaseId,
      version: release.version,
      executable: { name: release.name, bytes: Buffer.byteLength(serverContents) },
    }),
  );
  if (active) {
    yield* fs.writeFileString(
      path.join(managedDirectory, "active.json"),
      encodeJsonString({ releaseId: release.releaseId }),
    );
  }
});

const makeHarness = Effect.fn("test.makeAntigravityInstallation")(function* (
  options: {
    readonly baseDir?: string;
    readonly path?: string;
    readonly previous?: boolean;
    readonly manifest?: Effect.Effect<ModelManifest.ModelManifestData>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir =
    options.baseDir ?? (yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-agy-test-" }));
  const arch = "x64" as const;
  const managedDirectory = path.join(
    baseDir,
    "tools",
    "antigravity-acp",
    `${hostPlatform}-${arch}`,
  );
  if (options.baseDir === undefined && hostPlatform !== "win32") {
    const versionsDir = path.join(managedDirectory, "versions");
    yield* Effect.addFinalizer(() =>
      fs.readDirectory(versionsDir).pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(entries, (entry) =>
            fs.chmod(path.join(versionsDir, entry), 0o700).pipe(Effect.ignore),
          ),
        ),
        Effect.ignore,
      ),
    );
  }
  if (options.previous) {
    yield* writeRelease(managedDirectory, {
      releaseId,
      version: "1.5.5",
      name: executableName,
    });
  }
  const installation = yield* AntigravityInstallation.makeAntigravityInstallation({
    baseDir,
  }).pipe(
    Effect.provideService(ModelManifest.ModelManifest, {
      current: options.manifest ?? Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      forceRefresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refreshOnDemand: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refreshInBackground: Effect.void,
    }),
    Effect.provideService(HostProcess.Platform, hostPlatform),
    Effect.provideService(HostProcess.Architecture, arch),
    Effect.provideService(HostProcess.Environment, { PATH: options.path ?? "" }),
  );
  return { installation, fs, path, baseDir, managedDirectory };
});

it.layer(NodeServices.layer)("AntigravityInstallation (offline)", (it) => {
  it.effect(
    "resolves local agy on PATH and custom binaryPath overrides without network calls",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-agy-path-" });
        const binDir = path.join(baseDir, "bin");
        yield* fs.makeDirectory(binDir, { recursive: true });
        const agyName = hostPlatform === "win32" ? "agy.exe" : "agy";
        const agyBinary = path.join(binDir, agyName);
        yield* fs.writeFileString(agyBinary, "#!/bin/sh\n", { mode: 0o755 });

        const { installation } = yield* makeHarness({ baseDir, path: binDir });
        const fromPath = yield* installation.resolve();
        expect(fromPath).toEqual({
          executablePath: agyBinary,
          source: "path",
          version: null,
          managedVersionDirectory: null,
        });

        const fromOverride = yield* installation.resolve(agyBinary);
        expect(fromOverride).toEqual({
          executablePath: agyBinary,
          source: "override",
          version: null,
          managedVersionDirectory: null,
        });

        const missingOverride = yield* installation
          .resolve(path.join(binDir, "missing-agy"))
          .pipe(Effect.flip);
        expect(missingOverride.operation).toBe("resolve");
      }),
  );

  it.effect("resolves an existing managed runtime, enforces leases, and removes cleanly", () =>
    Effect.gen(function* () {
      const { installation, fs, path, managedDirectory } = yield* makeHarness({ previous: true });
      const resolved = yield* installation.resolve();
      expect(resolved.source).toBe("managed");
      expect(resolved.version).toBe("1.5.5");
      expect(resolved.executablePath).toBe(
        path.join(managedDirectory, "versions", releaseId, executableName),
      );
      expect((yield* installation.state).installedVersion).toBe("1.5.5");
      expect((yield* installation.state).canRemove).toBe(true);

      const leaseScope = yield* Scope.make();
      yield* installation.acquire().pipe(Scope.provide(leaseScope));
      const busyRemove = yield* installation.remove().pipe(Effect.flip);
      expect(busyRemove.operation).toBe("remove");
      yield* Scope.close(leaseScope, Exit.void);

      const protectedError = yield* installation
        .remove([resolved.executablePath])
        .pipe(Effect.flip);
      expect(protectedError.operation).toBe("remove");

      yield* installation.remove();
      expect(yield* fs.exists(managedDirectory)).toBe(false);
      expect((yield* installation.state).installedVersion).toBeNull();
      expect((yield* installation.state).canRemove).toBe(false);
    }),
  );

  it.effect("disables online start and checkForUpdate cleanly offline", () =>
    Effect.gen(function* () {
      const { installation } = yield* makeHarness();
      yield* installation.checkForUpdate;
      const startError = yield* installation.start.pipe(Effect.flip);
      expect(startError._tag).toBe("AntigravityInstallationError");
      expect(startError.operation).toBe("start");
      expect(startError.detail).toContain("disabled");

      const cancelError = yield* installation.cancel("op-1").pipe(Effect.flip);
      expect(cancelError.operation).toBe("cancel");
    }),
  );

  it.effect("rejects withdrawn managed versions using the bundled manifest", () =>
    Effect.gen(function* () {
      const { installation } = yield* makeHarness({
        previous: true,
        manifest: Effect.succeed({
          ...ModelManifest.BUNDLED_MODEL_MANIFEST,
          compatibility: [
            {
              driver: "antigravity",
              hobotnicaRange: ">=0.0.0",
              ranges: [{ range: "<=1.5.5", status: "broken" }],
            },
          ],
        } as ModelManifest.ModelManifestData),
      });
      const error = yield* installation.resolve().pipe(Effect.flip);
      expect(error.operation).toBe("resolve");
      expect(error.detail).toContain("no longer works");
    }),
  );
});
