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
      });

      const resolved = yield* catalog.resolve(localSettings, rootDirectory, instanceEnv);
      expect(resolved).toEqual({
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
      });
    }).pipe(Effect.provide(layerOffline("linux", { PATH: "" }))),
  );

  it.effect("refuses a launcher whose real path is inside stock ~/.t3 at spawn time", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-local-t3-" }),
      );
      // A temp home stands in for the user's; the real ~/.t3 is never touched.
      const homeDir = path.join(root, "home");
      const writeExecutable = Effect.fnUntraced(function* (filePath: string) {
        yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
        yield* fileSystem.writeFileString(filePath, "#!/bin/sh\nexit 0\n");
        yield* fileSystem.chmod(filePath, 0o755);
      });
      const stockTarget = path.join(homeDir, ".t3", "bin", "glm-acp-agent");
      const safeTarget = path.join(root, "opt", "glm-acp-agent");
      yield* writeExecutable(stockTarget);
      yield* writeExecutable(safeTarget);
      const launchers = path.join(root, "launchers");
      yield* fileSystem.makeDirectory(launchers, { recursive: true });
      const stockLauncher = path.join(launchers, "glm-acp-agent");
      const safeLauncher = path.join(launchers, "glm");
      yield* fileSystem.symlink(stockTarget, stockLauncher);
      yield* fileSystem.symlink(safeTarget, safeLauncher);

      const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog();
      const local = (commandPath: string) =>
        decodeAcpRegistrySettings({ source: "local", commandPath });
      const withHome = Effect.provideService(HostProcess.HomeDirectory, homeDir);
      for (const commandPath of [stockLauncher, stockTarget]) {
        const inspectError = yield* Effect.flip(catalog.inspect(local(commandPath)).pipe(withHome));
        expect(inspectError.reason).toBe("runner_unavailable");
        expect(inspectError.detail).toContain("~/.t3");
        const resolveError = yield* Effect.flip(
          catalog.resolve(local(commandPath), root).pipe(withHome),
        );
        expect(resolveError.reason).toBe("runner_unavailable");
      }
      const resolved = yield* catalog.resolve(local(safeLauncher), root).pipe(withHome);
      expect(resolved.spawn.command).toBe(safeLauncher);
    }).pipe(Effect.scoped, Effect.provide(layerOffline("linux", { PATH: "" }))),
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

  it.effect("rejects a Windows launcher whose real path is a .cmd/.bat wrapper", () =>
    Effect.gen(function* () {
      const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog();
      const localSettings = decodeAcpRegistrySettings({
        source: "local",
        commandPath: "C:\\tools\\glm.exe",
      });
      const inspectError = yield* Effect.flip(catalog.inspect(localSettings));
      expect(inspectError.detail).toContain("Windows batch wrapper");
      const resolveError = yield* Effect.flip(catalog.resolve(localSettings, "C:\\work"));
      expect(resolveError.detail).toContain("Windows batch wrapper");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodePath.layerWin32,
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.HomeDirectory, "C:\\Users\\me"),
          Layer.succeed(SpawnExecutableResolution, async (command) => command),
          Layer.succeed(
            FileSystem.FileSystem,
            FileSystem.makeNoop({ realPath: () => Effect.succeed("C:\\tools\\glm.cmd") }),
          ),
        ),
      ),
    ),
  );

  it.effect("reports why the ~/.t3 check refused, not only a stock-home path", () =>
    Effect.gen(function* () {
      const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog();
      const error = yield* Effect.flip(
        catalog.resolve(
          decodeAcpRegistrySettings({ source: "local", commandPath: "/opt/glm/glm-acp-agent" }),
          "/work",
        ),
      );
      expect(error.reason).toBe("runner_unavailable");
      expect(error.detail).toContain("cannot determine home directory");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.HomeDirectory, ""),
          Layer.succeed(SpawnExecutableResolution, async (command) => command),
        ),
      ),
    ),
  );

  it.effect("refuses registry-only sources offline", () =>
    Effect.gen(function* () {
      const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog();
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

  it.effect("defaults source to local and treats registry + commandPath as local", () =>
    Effect.gen(function* () {
      const defaults = decodeAcpRegistrySettings({});
      expect(defaults.source).toBe("local");
      expect(defaults.commandArgs).toEqual([]);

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
      });

      const resolved = yield* catalog.resolve(legacyGlmSettings, rootDirectory);
      expect(resolved).toEqual({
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
