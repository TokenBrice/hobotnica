import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { SpawnExecutableResolution } from "@hobotnica/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";

const decodeAcpRegistrySettings = Schema.decodeSync(AcpRegistrySettings);

function layerOffline(
  platform: NodeJS.Platform = "linux",
  environment: NodeJS.ProcessEnv = process.env,
) {
  return Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(HostProcess.Platform, platform),
    Layer.succeed(HostProcess.Environment, environment),
  );
}

describe("AcpRegistrySupport (local offline)", () => {
  it.effect("resolves a local command on the selected environment without any registry", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDirectory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-local-" });
      const binDirectory = path.join(rootDirectory, "bin");
      const executable = path.join(binDirectory, "glm-acp-agent");
      yield* fileSystem.makeDirectory(binDirectory, { recursive: true });
      yield* fileSystem.writeFileString(executable, "#!/bin/sh\nexit 0\n");
      yield* fileSystem.chmod(executable, 0o755);

      const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog();
      const localSettings = decodeAcpRegistrySettings({
        source: "local",
        commandPath: "glm-acp-agent",
        commandArgs: ["--stdio"],
      });
      const instanceEnv = { PATH: binDirectory, ZAI_API_KEY: "test-key" };

      expect(yield* catalog.inspect(localSettings, instanceEnv)).toEqual({
        status: "ready",
        agentId: "glm-acp-agent",
        version: null,
        distribution: "local",
      });

      const resolved = yield* catalog.resolve(localSettings, rootDirectory, instanceEnv);
      expect(resolved).toEqual({
        distribution: "local",
        spawn: {
          command: executable,
          args: ["--stdio"],
          cwd: rootDirectory,
          env: instanceEnv,
          shell: false,
        },
      });
    }).pipe(Effect.provide(layerOffline("linux", { PATH: "" }))),
  );

  it.effect("resolves a local executable path and inherits the host environment", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDirectory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-local-" });
      const executable = path.join(rootDirectory, "glm");
      yield* fileSystem.writeFileString(executable, "#!/bin/sh\nexit 0\n");
      yield* fileSystem.chmod(executable, 0o755);

      const hostEnv = { PATH: rootDirectory, CUSTOM_FLAG: "1" };
      const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog().pipe(
        Effect.provideService(HostProcess.Environment, hostEnv),
      );
      const localSettings = decodeAcpRegistrySettings({
        source: "local",
        commandPath: executable,
        commandArgs: ["acp"],
      });

      expect(yield* catalog.inspect(localSettings)).toEqual({
        status: "ready",
        agentId: executable,
        version: null,
        distribution: "local",
      });

      const resolved = yield* catalog.resolve(localSettings, rootDirectory);
      expect(resolved.spawn).toEqual({
        command: executable,
        args: ["acp"],
        cwd: rootDirectory,
        env: hostEnv,
        shell: false,
      });
    }).pipe(Effect.provide(layerOffline("linux", { PATH: "" }))),
  );

  it.effect("reports unconfigured, missing, or non-executable local commands", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDirectory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-local-" });
      const nonExecutable = path.join(rootDirectory, "not-exec");
      yield* fileSystem.writeFileString(nonExecutable, "#!/bin/sh\nexit 0\n");
      yield* fileSystem.chmod(nonExecutable, 0o644);

      const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog();
      const emptySettings = decodeAcpRegistrySettings({ source: "local", commandPath: "  " });
      expect(yield* catalog.inspect(emptySettings)).toEqual({ status: "unconfigured" });
      const emptyResolveError = yield* Effect.flip(catalog.resolve(emptySettings, rootDirectory));
      expect(emptyResolveError.reason).toBe("agent_not_configured");

      const missingSettings = decodeAcpRegistrySettings({
        source: "local",
        commandPath: "does-not-exist-glm",
      });
      expect(yield* catalog.inspect(missingSettings, { PATH: rootDirectory })).toEqual({
        status: "missing_runner",
        version: null,
        distribution: "local",
      });
      const missingResolveError = yield* Effect.flip(
        catalog.resolve(missingSettings, rootDirectory, { PATH: rootDirectory }),
      );
      expect(missingResolveError.reason).toBe("runner_unavailable");

      const nonExecSettings = decodeAcpRegistrySettings({
        source: "local",
        commandPath: nonExecutable,
      });
      expect(yield* catalog.inspect(nonExecSettings, { PATH: rootDirectory })).toEqual({
        status: "missing_runner",
        version: null,
        distribution: "local",
      });
    }).pipe(Effect.provide(layerOffline("linux", { PATH: "" }))),
  );

  it.effect("rejects Windows .cmd/.bat wrappers for local commands", () =>
    Effect.gen(function* () {
      const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog();
      const localSettings = decodeAcpRegistrySettings({
        source: "local",
        commandPath: "C:\\tools\\glm.cmd",
      });

      const inspectError = yield* Effect.flip(catalog.inspect(localSettings));
      expect(inspectError.reason).toBe("runner_unavailable");
      expect(inspectError.detail).toContain("Windows batch wrapper");

      const resolveError = yield* Effect.flip(catalog.resolve(localSettings, "C:\\work"));
      expect(resolveError.reason).toBe("runner_unavailable");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodePath.layerWin32,
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(SpawnExecutableResolution, async (command) => command),
        ),
      ),
    ),
  );

  it.effect("disables online registry operations cleanly offline", () =>
    Effect.gen(function* () {
      const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog();
      expect(yield* catalog.search({ query: "glm" })).toEqual({ agents: [] });
      expect(yield* catalog.refreshIndex()).toBe(false);
      yield* catalog.invalidateIndex();
      expect(yield* catalog.uninstallManagedBinary({ agentId: "glm-acp-agent" })).toEqual({
        agentId: "glm-acp-agent",
        removed: false,
      });
      expect(
        yield* AcpRegistrySupport.acpRegistryManagedBinaryDirectories({
          cacheDir: "/tmp/cache",
          toolsDir: "/tmp/tools",
          platform: "linux",
          architecture: "x64",
        }),
      ).toEqual([]);

      const prepareError = yield* Effect.flip(catalog.prepare({ agentId: "glm-acp-agent" }));
      expect(prepareError.reason).toBe("registry_unavailable");

      const unconfiguredRegistry = decodeAcpRegistrySettings({ source: "registry", agentId: "" });
      expect(yield* catalog.inspect(unconfiguredRegistry)).toEqual({ status: "unconfigured" });

      const registrySettings = decodeAcpRegistrySettings({
        source: "registry",
        agentId: "glm-acp-agent",
      });
      const inspectError = yield* Effect.flip(catalog.inspect(registrySettings));
      expect(inspectError.reason).toBe("registry_unavailable");

      const resolveError = yield* Effect.flip(catalog.resolve(registrySettings, "/tmp"));
      expect(resolveError.reason).toBe("registry_unavailable");
    }).pipe(Effect.provide(layerOffline("linux", { PATH: "" }))),
  );

  it.effect(
    "defaults source to local, exposes commandArgs in form metadata, and treats registry + commandPath as local",
    () =>
      Effect.gen(function* () {
        const defaults = decodeAcpRegistrySettings({});
        expect(defaults.source).toBe("local");
        expect(defaults.commandArgs).toEqual([]);

        const schemaAnnotations = Schema.resolveAnnotations(AcpRegistrySettings);
        expect(schemaAnnotations?.providerSettingsFormSchema?.order).toContain("commandArgs");
        const commandArgsAnnotations = Schema.resolveAnnotationsKey(
          AcpRegistrySettings.fields.commandArgs,
        );
        expect(commandArgsAnnotations?.providerSettingsForm?.hidden).not.toBe(true);

        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "acp-legacy-glm-",
        });
        const executable = path.join(rootDirectory, "glm-acp-agent");
        yield* fileSystem.writeFileString(executable, "#!/bin/sh\nexit 0\n");
        yield* fileSystem.chmod(executable, 0o755);

        const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog();
        const legacyGlmSettings = decodeAcpRegistrySettings({
          source: "registry",
          agentId: "glm-acp-agent",
          commandPath: executable,
          commandArgs: ["--acp"],
        });

        expect(yield* catalog.inspect(legacyGlmSettings)).toEqual({
          status: "ready",
          agentId: "glm-acp-agent",
          version: null,
          distribution: "local",
        });

        const resolved = yield* catalog.resolve(legacyGlmSettings, rootDirectory);
        expect(resolved).toEqual({
          distribution: "local",
          spawn: {
            command: executable,
            args: ["--acp"],
            cwd: rootDirectory,
            env: { PATH: "" },
            shell: false,
          },
        });
      }).pipe(Effect.provide(layerOffline("linux", { PATH: "" }))),
  );
});
