import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { enrichProviderSnapshotWithVersionAdvisory } from "@hobotnica/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@hobotnica/provider-core/server/ProviderLatestVersions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { makeClaudeMaintenanceResolution } from "./ClaudeMaintenance.ts";

const snapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "2.1.314",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-31T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const fixture = Effect.fn("ClaudeMaintenance.test.fixture")(function* (
  install: "native" | "xdgNative" | "npm" | "wrapper" = "native",
  platform: NodeJS.Platform = "linux",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const binaryPath =
    install === "npm"
      ? path.join(directory, "lib/node_modules/@anthropic-ai/claude-code/cli.js")
      : path.join(directory, ".local/bin", platform === "win32" ? "claude.exe" : "claude");
  const realBinaryPath =
    install === "native" && platform !== "win32"
      ? path.join(directory, ".local/share/claude/versions/2.1.314")
      : install === "xdgNative"
        ? path.join(directory, "xdg/data/claude/versions/2.1.314")
        : binaryPath;
  yield* fs.makeDirectory(path.dirname(realBinaryPath), { recursive: true });
  yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
  yield* fs.chmod(realBinaryPath, 0o755);
  if (realBinaryPath !== binaryPath) {
    yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
    yield* fs.symlink(realBinaryPath, binaryPath);
  }
  return {
    directory,
    makeResolution: makeClaudeMaintenanceResolution({
      binaryPath,
      env: { PATH: "" },
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.die("offline Claude maintenance must not spawn remote version probes"),
        ),
      ),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  };
});

it.layer(NodeServices.layer)("ClaudeMaintenance", (it) => {
  it.effect.each([
    { name: "a native install", install: "native", lockKey: "claudeAgent-native" },
    {
      name: "a native install under XDG_DATA_HOME",
      install: "xdgNative",
      lockKey: "claudeAgent-native",
    },
    { name: "a wrapper script", install: "wrapper", lockKey: undefined },
  ] as const)("resolves local CLI ownership for $name without remote version lookups", (row) =>
    Effect.gen(function* () {
      const f = yield* fixture(row.install);
      const resolve = yield* f.makeResolution;
      const capabilities = yield* resolve();
      expect(capabilities.update?.lockKey).toBe(row.lockKey);

      const enriched = yield* enrichProviderSnapshotWithVersionAdvisory(
        snapshot,
        capabilities,
      ).pipe(Effect.provide(ProviderLatestVersions.layer));
      expect(enriched.versionAdvisory).toMatchObject({
        status: "unknown",
        currentVersion: "2.1.314",
        latestVersion: null,
      });
    }),
  );

  it.effect(
    "identifies npm-global installs locally without running npm outdated or HTTP fetches",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture("npm");
        const resolve = yield* f.makeResolution;
        const capabilities = yield* resolve();
        expect(capabilities.update?.lockKey).toMatch(/^npm-global:/);

        const enriched = yield* enrichProviderSnapshotWithVersionAdvisory(
          snapshot,
          capabilities,
        ).pipe(Effect.provide(ProviderLatestVersions.layer));
        expect(enriched.versionAdvisory).toMatchObject({
          status: "unknown",
          currentVersion: "2.1.314",
          latestVersion: null,
        });
      }),
  );
});
