import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as CodexInstallation from "./CodexInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";

const hostPlatform: NodeJS.Platform =
  HostProcess.Platform.defaultValue() === "win32" ? "win32" : "linux";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const writeManagedRelease = Effect.fn("test.writeManagedCodex")(function* (
  baseDir: string,
  version: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exe = hostPlatform === "win32" ? "codex.exe" : "codex";
  const hostExe = hostPlatform === "win32" ? "codex-code-mode-host.exe" : "codex-code-mode-host";
  const rgExe = hostPlatform === "win32" ? "rg.exe" : "rg";
  const managedRoot = path.join(baseDir, "tools", "codex");
  const versionDir = path.join(managedRoot, version);
  yield* fs.makeDirectory(path.join(versionDir, "bin"), { recursive: true });
  yield* fs.makeDirectory(path.join(versionDir, "codex-path"), { recursive: true });
  for (const rel of [
    path.join("bin", exe),
    path.join("bin", hostExe),
    path.join("codex-path", rgExe),
  ]) {
    const file = path.join(versionDir, rel);
    yield* fs.writeFileString(file, "#!/bin/sh\n", { mode: 0o755 });
  }
  yield* fs.writeFileString(
    path.join(versionDir, "codex-package.json"),
    encodeJson({
      layoutVersion: 1,
      version,
      target: "x86_64-unknown-linux-musl",
      entrypoint: `bin/${exe}`,
    }),
  );
  yield* fs.writeFileString(
    path.join(versionDir, ".install-complete.json"),
    encodeJson({
      version,
      target: "x86_64-unknown-linux-musl",
      sha256: "a".repeat(64),
    }),
  );
  yield* fs.writeFileString(path.join(managedRoot, "active.json"), encodeJson({ version }));
  return path.join(versionDir, "bin", exe);
});

const makeHarness = Effect.fn("test.makeCodexInstallation")(function* (
  input: {
    readonly baseDir?: string;
    readonly local?: {
      readonly version: string;
      readonly appServerFails?: boolean;
      readonly versionFails?: boolean;
    };
    readonly managedVersion?: string;
    readonly manifest?: ModelManifest.ModelManifestData;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir =
    input.baseDir ?? (yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-codex-install-" }));
  const localDirectory = `${baseDir}/local`;
  const localBinaryPath = `${localDirectory}/codex${hostPlatform === "win32" ? ".exe" : ""}`;
  const probeLog = `${baseDir}/local-probes.txt`;
  if (input.local && !(yield* fs.exists(localBinaryPath))) {
    yield* fs.makeDirectory(localDirectory, { recursive: true });
    yield* fs.writeFileString(
      localBinaryPath,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${probeLog}'\ncase "$1" in\n--version) ${input.local.versionFails ? "exit 1" : `printf '%s\\n' 'codex-cli ${input.local.version}'`};;\napp-server) exit ${input.local.appServerFails ? "1" : "0"};;\nesac\n`,
      { mode: 0o755 },
    );
  }
  if (input.managedVersion) {
    yield* writeManagedRelease(baseDir, input.managedVersion);
  }
  const installation = yield* CodexInstallation.makeCodexInstallation({ baseDir }).pipe(
    Effect.provideService(ModelManifest.ModelManifest, {
      current: input.manifest ?? ModelManifest.BUNDLED_MODEL_MANIFEST,
    }),
    Effect.provideService(HostProcess.Platform, hostPlatform),
    Effect.provideService(HostProcess.Architecture, "x64"),
    Effect.provideService(HostProcess.Environment, {
      PATH: input.local ? localDirectory : "",
    }),
  );
  return { installation, fs, baseDir, localBinaryPath, probeLog };
});

it.layer(NodeServices.layer)("CodexInstallation (offline)", (it) => {
  it.effect.skipIf(hostPlatform === "win32")("retries a failed check without a binary change", () =>
    Effect.gen(function* () {
      const { installation, localBinaryPath, fs, baseDir } = yield* makeHarness({
        local: { version: "0.156.1" },
      });
      const marker = `${baseDir}/ready`;
      yield* fs.writeFileString(
        localBinaryPath,
        `#!/bin/sh\n[ -f '${marker}' ] || exit 1\necho 'codex-cli 0.156.1'\n`,
      );
      yield* installation.resolve().pipe(Effect.flip);
      yield* fs.writeFileString(marker, "");
      expect((yield* installation.resolve()).source).toBe("local");
    }),
  );
  it.effect.each(["0.156.0", "0.156.1", "0.157.0"])(
    "reuses local Codex %s on PATH without downloading",
    (version) =>
      Effect.gen(function* () {
        const { installation, localBinaryPath } = yield* makeHarness({ local: { version } });
        const resolved = yield* installation.resolve();
        expect(resolved).toEqual({
          executablePath: localBinaryPath,
          source: "local",
          version,
          managedVersionDirectory: null,
        });
        const started = yield* installation.start;
        expect(started.phase).toBe("succeeded");
        expect(started.source).toBe("local");
        expect(started.installedVersion).toBe(version);
      }),
  );

  it.effect(
    "fails start cleanly offline when no local Codex exists and checkForUpdate is a no-op",
    () =>
      Effect.gen(function* () {
        const { installation } = yield* makeHarness();
        yield* installation.checkForUpdate;
        const error = yield* installation.start.pipe(Effect.flip);
        expect(error._tag).toBe("CodexInstallationError");
        expect(error.operation).toBe("start");
        expect(error.detail).toContain("disabled");

        const cancelError = yield* installation.cancel("op-1").pipe(Effect.flip);
        expect(cancelError.operation).toBe("cancel");
      }),
  );

  it.effect(
    "resolves an existing managed Codex release offline without auto-downloading updates",
    () =>
      Effect.gen(function* () {
        const { installation, fs } = yield* makeHarness({ managedVersion: "0.156.1" });
        const resolved = yield* installation.resolve();
        expect(resolved.source).toBe("managed");
        expect(resolved.version).toBe("0.156.1");
        expect((yield* installation.state).installedVersion).toBe("0.156.1");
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
        expect(yield* fs.exists(installation.managedDirectory)).toBe(false);
      }),
  );
});
