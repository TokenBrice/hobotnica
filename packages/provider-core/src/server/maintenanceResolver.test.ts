import { expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "node:path";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderLatestVersions from "./ProviderLatestVersions.ts";
import {
  createProviderVersionAdvisory,
  makeTargetedProviderUpdateAction,
  enrichProviderSnapshotWithVersionAdvisory,
  homebrewOwnershipFromCommandPath,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  makeProviderMaintenanceCapabilities,
  normalizeCommandPath,
  npmGlobalPrefixFromCommandPath,
  resolveLatestProviderVersion,
  resolvePackageManagedProviderMaintenance,
  resolveProviderMaintenanceCapabilitiesEffect,
  type PackageManagedProviderMaintenanceDefinition,
  type ProviderMaintenanceCapabilities,
} from "./maintenanceResolver.ts";
import { symlinksSupported } from "@hobotnica/shared/testing/symlinks";

const driver = (value: string) => ProviderDriverKind.make(value);
// Shell stubs use POSIX paths; Windows temp paths cannot split on colon.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const makeTempDir = Effect.fn("makeTempDir")(function* (name: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: `${name}-` }),
  );
});
const isNativeTestCommandPath =
  (expectedPathSegment: string) =>
  (commandPath: string): boolean =>
    normalizeCommandPath(commandPath).includes(expectedPathSegment);
const packageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("packageTool"),
  npmPackageName: "@example/package-tool",
  nativeUpdate: null,
});
const nativePackageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("nativePackageTool"),
  npmPackageName: "@example/native-package-tool",
  nativeUpdate: {
    args: ["update"],
    isCommandPath: isNativeTestCommandPath("/.local/bin/native-package-tool"),
  },
});
const miseToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("packageTool"),
  npmPackageName: "@example/package-tool",
  mise: { tool: "package-tool" },
  nativeUpdate: null,
});
const installedPackageToolProvider: ServerProvider = {
  instanceId: ProviderInstanceId.make("packageTool"),
  driver: driver("packageTool"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};
const manualPackageTool: ProviderMaintenanceCapabilities = {
  provider: driver("packageTool"),
  packageName: "@example/package-tool",
  update: null,
};

function writeExecutable(path: string) {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, "#!/bin/sh\n");
  NodeFS.chmodSync(path, 0o755);
}

function linkIntoPackage(tempDir: string, name: string, packageSegments: ReadonlyArray<string>) {
  const target = NodePath.join(tempDir, ...packageSegments, "bin", `${name}.js`);
  writeExecutable(target);
  const link = NodePath.join(tempDir, "bin", name);
  NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
  NodeFS.symlinkSync(target, link);
  return link;
}

const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("maintenance resolution should not spawn a process here"),
);

function stdoutSpawner(
  onSpawn: (command: string, args: ReadonlyArray<string>) => string,
  exitCodeOf: (args: ReadonlyArray<string>) => number = () => 0,
) {
  return ChildProcessSpawner.make((command) => {
    const { command: executable, args } = command as unknown as {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    };
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCodeOf(args))),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(exitCodeOf(args)),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(onSpawn(executable, args))),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

/** A `mise` answering `which` and `ls --json --installed [tool]`, recording each call. */
function miseSpawner(
  answers: {
    readonly which: string;
    readonly installed: Record<string, ReadonlyArray<unknown>>;
  },
  spawned: Array<ReadonlyArray<string>>,
) {
  return ChildProcessSpawner.make((command) => {
    const { command: executable, args } = command as unknown as {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    };
    spawned.push([executable, ...args]);
    let stdout = "";
    let exitCode = 0;
    if (args[0] === "which") {
      stdout = `${answers.which}\n`;
    } else if (args[0] === "ls") {
      // `mise ls --json <tool>` lists one tool's installs; without a tool, every tool's.
      // A registry short name also lists installs configured under a backend, like `npm:<pkg>`.
      const tool = args.slice(1).find((arg) => !arg.startsWith("-"));
      const configured = tool
        ? Object.keys(answers.installed).find((name) => name.replace(/^[^:]+:/, "") === tool)
        : undefined;
      stdout = JSON.stringify(
        tool
          ? (answers.installed[tool] ?? answers.installed[configured ?? ""] ?? [])
          : answers.installed,
      );
    } else {
      exitCode = 1;
    }
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

/**
 * A mise binary on its own PATH dir and an install of `package-tool` 1.0.0 in its data dir,
 * with the `latest` link mise keeps pointing at the newest install.
 */
function miseFixture(
  tempDir: string,
  options: {
    readonly misePresent?: boolean;
    readonly tool?: string;
    readonly dataDir?: string;
    /** The backend name the config requests the tool by, such as `npm:package-tool`. */
    readonly backend?: string;
  } = {},
) {
  const miseBinDir = NodePath.join(tempDir, "mise-bin");
  const misePath = NodePath.join(miseBinDir, "mise");
  if (options.misePresent !== false) writeExecutable(misePath);
  const toolDir = NodePath.join(
    options.dataDir ?? NodePath.join(tempDir, "mise"),
    "installs",
    options.backend ? options.backend.replace(/[:@/]+/g, "-") : "package-tool",
  );
  if (options.backend) {
    NodeFS.mkdirSync(toolDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(toolDir, ".mise.backend.toml"),
      `short = "${options.backend}"\nfull = "${options.backend}"\nexplicit_backend = true\n`,
    );
  }
  const latestDir = NodePath.join(toolDir, "latest");
  let installPath = "";
  let binaryPath = "";
  /** Installs `version` and points `latest` at it, as `mise upgrade` does. */
  const install = (version: string) => {
    installPath = NodePath.join(toolDir, version);
    binaryPath = NodePath.join(installPath, "bin", "package-tool");
    writeExecutable(binaryPath);
    if (symlinksSupported) {
      NodeFS.rmSync(latestDir, { force: true });
      NodeFS.symlinkSync(installPath, latestDir);
    }
    return binaryPath;
  };
  install("1.0.0");
  const installed = (
    install: { readonly requested_version?: string; readonly active?: boolean } = {},
  ) => ({
    [options.tool ?? options.backend ?? "package-tool"]: [
      { install_path: installPath, requested_version: "latest", active: true, ...install },
    ],
  });
  return {
    miseBinDir,
    misePath,
    get binaryPath() {
      return binaryPath;
    },
    latestBinaryPath: NodePath.join(latestDir, "bin", "package-tool"),
    install,
    installed,
  };
}

/** A mise shim: a link named for the tool that points at mise itself. */
function linkShim(tempDir: string, misePath: string, name: string) {
  const shimPath = NodePath.join(tempDir, "mise", "shims", name);
  NodeFS.mkdirSync(NodePath.dirname(shimPath), { recursive: true });
  NodeFS.symlinkSync(misePath, shimPath);
  return shimPath;
}

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  Layer.succeed(HostProcess.Environment, { PATH: "" }),
);

it.layer(layerTest)("providerMaintenance", (it) => {
  it.effect("prefers the installer's own latest version over the npm registry", () =>
    resolveLatestProviderVersion({ ...manualPackageTool, latestVersion: "1.2.0" }).pipe(
      Effect.provide(ProviderLatestVersions.layer),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() =>
          Effect.die("installer-reported latest should not make an HTTP request"),
        ),
      ),
      Effect.map((version) => {
        expect(version).toBe("1.2.0");
      }),
    ),
  );

  it.effect("returns null without remote HTTP or package-manager registry lookups offline", () =>
    resolveLatestProviderVersion(manualPackageTool).pipe(
      Effect.provide(ProviderLatestVersions.layer),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("offline resolver must not make HTTP requests")),
      ),
      Effect.map((version) => {
        expect(version).toBeNull();
      }),
    ),
  );

  it.effect("does not fetch latest provider versions when update checks are disabled", () =>
    enrichProviderSnapshotWithVersionAdvisory(
      { ...installedPackageToolProvider, installedVersion: "1.1.0" },
      manualPackageTool,
      { enableProviderUpdateChecks: false },
    ).pipe(
      Effect.provide(ProviderLatestVersions.layer),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() =>
          Effect.die("disabled provider update checks should not make an HTTP request"),
        ),
      ),
      Effect.map((provider) => {
        expect(provider.versionAdvisory).toMatchObject({
          status: "unknown",
          currentVersion: "1.1.0",
          latestVersion: null,
          checkedAt: "2026-04-10T00:00:00.000Z",
        });
      }),
    ),
  );

  it("pins the advertised stable version in a pnpm-global update command", () => {
    const advisoryFor = (
      maintenanceCapabilities: ReturnType<typeof makeProviderMaintenanceCapabilities>,
      latestVersion: string,
    ) =>
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: "1.0.0",
        latestVersion,
        maintenanceCapabilities,
      }).updateCommand;
    const pnpmTool = makeProviderMaintenanceCapabilities({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      updateExecutable: "pnpm",
      updateArgs: [
        "add",
        "-g",
        "--allow-build=@example/package-tool",
        "@example/package-tool@latest",
      ],
      updateLockKey: "pnpm-global",
    });

    expect(advisoryFor(pnpmTool, "1.1.0")).toBe(
      "pnpm add -g --allow-build=@example/package-tool @example/package-tool@1.1.0",
    );
    // A prerelease cannot be pinned safely, so pnpm keeps @latest.
    expect(advisoryFor(pnpmTool, "1.1.0-beta.1")).toBe(
      "pnpm add -g --allow-build=@example/package-tool @example/package-tool@latest",
    );
    // npm keeps @latest; its outdated probe already reports what that resolves to.
    expect(
      advisoryFor(
        makeProviderMaintenanceCapabilities({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          updateExecutable: "npm",
          updateArgs: ["install", "-g", "@example/package-tool@latest"],
          updateLockKey: "npm-global:/opt/node",
        }),
        "1.1.0",
      ),
    ).toBe("npm install -g @example/package-tool@latest");
  });

  it("names the install to update when it is behind but unowned", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: "2.1.110",
        latestVersion: "2.1.117",
        maintenanceCapabilities: {
          ...manualPackageTool,
          installPath: "/Applications/Tool.app/Contents/Resources/bin/package-tool",
        },
      }),
    ).toMatchObject({
      status: "behind_latest",
      latestVersion: "2.1.117",
      updateCommand: null,
      canUpdate: false,
      message:
        "Version 2.1.117 is out. Hobotnica runs /Applications/Tool.app/Contents/Resources/bin/package-tool; update it with the app or tool that installed it.",
    });
  });

  it("offers the update when an owned install is behind", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: "2.1.110",
        latestVersion: "2.1.117",
        maintenanceCapabilities: makeProviderMaintenanceCapabilities({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          updateExecutable: "npm",
          updateArgs: ["install", "-g", "@example/package-tool@latest"],
          updateLockKey: "npm-global:/usr/local",
        }),
      }),
    ).toMatchObject({
      status: "behind_latest",
      canUpdate: true,
      message: "Install the update now or review provider settings.",
    });
  });

  it.effect("stays manual-only when the binary cannot be located", () =>
    resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
      binaryPath: "package-tool",
      env: { PATH: "" },
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      Effect.map((capabilities) => {
        expect(capabilities).toEqual(manualPackageTool);
      }),
    ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "pins npm updates to the global prefix that owns the package and the provider's PATH",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-npm-capabilities");
        const link = linkIntoPackage(tempDir, "package-tool", [
          "lib",
          "node_modules",
          "@example",
          "package-tool",
        ]);
        // A version manager's Node, which only the provider's settings put on PATH.
        const providerEnv = { PATH: NodePath.join(tempDir, "bin") };

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          {
            binaryPath: link,
            env: providerEnv,
          },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect(capabilities).toEqual({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          latestVersion: null,
          update: {
            command: `npm install -g --prefix ${tempDir} --allow-scripts=@example/package-tool @example/package-tool@latest`,
            executable: "npm",
            args: [
              "install",
              "-g",
              "--prefix",
              tempDir,
              "--allow-scripts=@example/package-tool",
              "@example/package-tool@latest",
            ],
            lockKey: `npm-global:${normalizeCommandPath(tempDir)}`,
            env: providerEnv,
          },
        });
      }),
  );

  it("derives the npm prefix only from the global lib/node_modules layout", () => {
    expect(
      npmGlobalPrefixFromCommandPath(
        "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
        "@openai/codex",
      ),
    ).toBe("/usr/local");
    expect(
      npmGlobalPrefixFromCommandPath(
        "/usr/local/lib/node_modules/other/node_modules/@openai/codex/bin/codex.js",
        "@openai/codex",
      ),
    ).toBeNull();
    expect(
      npmGlobalPrefixFromCommandPath(
        "/lib/node_modules/@openai/codex/bin/codex.js",
        "@openai/codex",
      ),
    ).toBe("/");
    expect(
      npmGlobalPrefixFromCommandPath(
        "/work/app/node_modules/@openai/codex/bin/codex.js",
        "@openai/codex",
      ),
    ).toBeNull();
  });

  // The Windows Codex bin junction resolves into CODEX_HOME/packages/standalone/current/bin.
  it.effect("recognizes a Windows standalone install through its junctioned bin dir", () =>
    Effect.gen(function* () {
      const visiblePath =
        "C:\\Users\\Theo\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe";
      const realPath =
        "C:\\Users\\Theo\\.codex\\packages\\standalone\\releases\\0.120.0-x86_64\\bin\\codex.exe";
      const capabilities = yield* resolvePackageManagedProviderMaintenance(
        {
          provider: driver("codex"),
          npmPackageName: "@openai/codex",
          nativeUpdate: {
            args: ["update"],
            isCommandPath: isNativeTestCommandPath("/packages/standalone/"),
          },
        },
        {
          binaryPath: "codex",
          resolvedCommandPath: visiblePath,
          realCommandPath: realPath,
          env: {},
          platform: "win32",
        },
      ).pipe(Effect.provideService(HostProcess.Platform, "win32"));

      expect(capabilities.update).toMatchObject({
        executable: visiblePath,
        args: ["update"],
        lockKey: "codex-native",
      });
    }),
  );

  it.effect(
    "keeps an unrecognized install manual-only when the native updater requires its path",
    () =>
      Effect.gen(function* () {
        const systemPath =
          "/usr/local/lib/codex/releases/rust-v0.162.1-x86_64-unknown-linux-musl/bin/codex";
        const capabilities = yield* resolvePackageManagedProviderMaintenance(
          {
            provider: driver("codex"),
            npmPackageName: "@openai/codex",
            nativeUpdate: {
              args: ["update"],
              isCommandPath: isNativeTestCommandPath("/packages/standalone/"),
              requiresCommandPath: true,
            },
          },
          {
            binaryPath: "codex",
            resolvedCommandPath: "/usr/local/bin/codex",
            realCommandPath: systemPath,
            env: {},
            platform: "linux",
          },
        ).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        );

        expect(capabilities.update).toBeNull();
        expect(capabilities.installPath).toBe(systemPath);
      }),
  );

  const claudeUpdate = {
    provider: driver("claudeAgent"),
    npmPackageName: "@anthropic-ai/claude-code",
    nativeUpdate: {
      args: ["update"],
      isCommandPath: isNativeTestCommandPath("/.local/bin/claude"),
    },
  };
  const otherProviderUpdate = {
    provider: driver("nativePackageTool"),
    npmPackageName: "@example/native-package-tool",
    nativeUpdate: {
      args: ["update"],
      isCommandPath: isNativeTestCommandPath("/.local/bin/native-package-tool"),
    },
  };
  const resolveInstall = (input: {
    readonly definition: PackageManagedProviderMaintenanceDefinition;
    readonly resolved: string;
    readonly real: string;
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
  }) =>
    resolvePackageManagedProviderMaintenance(input.definition, {
      binaryPath: "claude",
      resolvedCommandPath: input.resolved,
      realCommandPath: input.real,
      env: input.env ?? {},
      platform: input.platform ?? "win32",
    }).pipe(
      Effect.provideService(HostProcess.Platform, input.platform ?? "win32"),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
    );
  it.effect.each([
    {
      name: "the default home",
      resolved: "/Users/theo/.vite-plus/bin/claude",
      real: "/Users/theo/.vite-plus/current/bin/vp",
      platform: "darwin",
    },
    {
      name: "the XDG home",
      resolved: "/home/theo/.local/share/vite-plus/bin/claude",
      real: "/home/theo/.local/share/vite-plus/current/bin/vp",
      platform: "linux",
    },
    {
      name: "the Windows home",
      resolved: "C:\\Users\\Theo\\AppData\\Local\\vite-plus\\bin\\claude.cmd",
      real: "C:\\Users\\Theo\\AppData\\Local\\vite-plus\\packages\\@anthropic-ai\\claude-code\\lib\\node_modules\\@anthropic-ai\\claude-code\\cli.js",
      platform: "win32",
    },
  ] as const)("updates a Vite+ global install in $name with vp", (fixture) =>
    Effect.gen(function* () {
      const capabilities = yield* resolveInstall({ definition: claudeUpdate, ...fixture });

      expect(capabilities.update).toMatchObject({
        command: "vp i -g @anthropic-ai/claude-code",
        lockKey: "vite-plus-global",
      });
    }),
  );

  // `vp env off` makes each shim run the next matching executable on PATH instead.
  it.effect.each([
    {
      name: "a system_first shim (VP_HOME layout) to a later install",
      vpHome: ".vite-plus",
      setVpHome: true,
      configs: { ".vite-plus": "system_first" },
      vitePlus: false,
    },
    {
      name: "a system_first shim (XDG layout) to a later install",
      vpHome: ".local/share/vite-plus",
      setVpHome: false,
      configs: { ".config/vite-plus": "system_first" },
      vitePlus: false,
    },
    {
      name: "a managed VP_HOME shim despite a system_first XDG config",
      vpHome: ".local/share/vite-plus",
      setVpHome: true,
      configs: { ".local/share/vite-plus": "managed", ".config/vite-plus": "system_first" },
      vitePlus: true,
    },
  ] as const)("updates through vp only for the install the shim runs: $name", (fixture) =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("vite-plus-system-first");
      const vpHome = NodePath.join(tempDir, fixture.vpHome);
      for (const [dir, shimMode] of Object.entries(fixture.configs)) {
        NodeFS.mkdirSync(NodePath.join(tempDir, dir), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(tempDir, dir, "config.json"),
          JSON.stringify({ shimMode }),
        );
      }
      const shim = NodePath.join(vpHome, "bin", "package-tool");
      writeExecutable(shim);
      const otherInstall = linkIntoPackage(NodePath.join(tempDir, "npm"), "package-tool", [
        "lib",
        "node_modules",
        "@example",
        "package-tool",
      ]);

      const capabilities = yield* packageToolUpdate
        .resolve({
          binaryPath: "package-tool",
          resolvedCommandPath: shim,
          realCommandPath: NodePath.join(vpHome, "current", "bin", "vp"),
          env: {
            ...(fixture.setVpHome ? { VP_HOME: vpHome } : {}),
            PATH: [NodePath.dirname(shim), NodePath.dirname(otherInstall)].join(":"),
          },
          platform: "linux",
        })
        .pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
          Effect.provide(NodeServices.layer),
        );

      expect(capabilities.update?.lockKey === "vite-plus-global").toBe(fixture.vitePlus);
    }),
  );

  it.effect("keeps a project folder named vite-plus manual-only", () =>
    Effect.gen(function* () {
      const capabilities = yield* resolveInstall({
        definition: claudeUpdate,
        resolved: "/work/vite-plus/bin/claude",
        real: "/work/vite-plus/node_modules/@anthropic-ai/claude-code/cli.js",
        platform: "linux",
      });

      expect(capabilities.update).toBeNull();
    }),
  );

  it.effect.each([
    {
      name: "a home-manager link in the native location",
      definition: claudeUpdate,
      resolved: "/home/me/.local/bin/claude",
      real: "/nix/store/0c2kbzqz3m0m4hcx2g7hq1n5wfs9a6xd-claude-code-with-bun/bin/claude",
    },
    {
      name: "another provider's profile link",
      definition: otherProviderUpdate,
      resolved: "/etc/profiles/per-user/me/bin/native-package-tool",
      real: "/nix/store/0c2kbzqz3m0m4hcx2g7hq1n5wfs9a6xd-native-package-tool-1.0.0/bin/native-package-tool",
    },
  ] as const)("keeps a Nix store install manual-only through $name", (fixture) =>
    Effect.gen(function* () {
      const capabilities = yield* resolveInstall({ ...fixture, platform: "linux" });

      expect(capabilities.update).toBeNull();
    }),
  );

  it.effect.skipIf(windowsHost)("upgrades a mise tool through a shim of a Nix-installed mise", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-nix-mise-shim");
      const mise = miseFixture(tempDir, { misePresent: false });
      const nixMise = "/nix/store/0c2kbzqz3m0m4hcx2g7hq1n5wfs9a6xd-mise-2026.1.0/bin/mise";
      const spawned: Array<ReadonlyArray<string>> = [];

      const capabilities = yield* resolvePackageManagedProviderMaintenance(
        {
          provider: driver("packageTool"),
          npmPackageName: "@example/package-tool",
          mise: { tool: "package-tool" },
          nativeUpdate: null,
        },
        {
          binaryPath: "package-tool",
          resolvedCommandPath: NodePath.join(tempDir, "mise", "shims", "package-tool"),
          realCommandPath: nixMise,
          env: { PATH: "" },
          platform: "linux",
        },
      ).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          miseSpawner({ which: mise.binaryPath, installed: mise.installed() }, spawned),
        ),
      );

      expect(capabilities.update).toMatchObject({
        executable: nixMise,
        args: ["upgrade", "package-tool"],
      });
    }),
  );

  it.effect("proves Windows npm ownership from the package manifest beside the shim", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-npm-windows-capabilities");
      const shim = NodePath.join(tempDir, "package-tool.cmd");
      NodeFS.mkdirSync(tempDir, { recursive: true });
      NodeFS.writeFileSync(shim, "@echo off\r\n");
      NodeFS.mkdirSync(NodePath.join(tempDir, "node_modules", "@example", "package-tool"), {
        recursive: true,
      });
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "node_modules", "@example", "package-tool", "package.json"),
        "{}",
      );

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: shim,
        env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      );

      expect(capabilities.update).toMatchObject({
        executable: "npm",
        args: ["install", "-g", "--prefix", tempDir, expect.any(String), expect.any(String)],
      });

      const script = NodePath.join(tempDir, "package-tool");
      writeExecutable(script);
      const posix = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: script,
        env: { PATH: "" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      );
      expect(posix.update).toBeNull();
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "switches to pnpm updates when the real path lives in pnpm's global store",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-pnpm-capabilities");
        const link = linkIntoPackage(tempDir, "package-tool", [
          ".local",
          "share",
          "pnpm",
          "global",
          "5",
          "node_modules",
          "@example",
          "package-tool",
        ]);

        const updateCommand = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
          resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
            binaryPath: link,
            env: { PATH: "" },
          }).pipe(
            Effect.map((capabilities) => capabilities.update),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
        const pnpmVersion = (version: string) =>
          stdoutSpawner((command, args) => {
            expect([command, ...args].join(" ")).toMatch(/pnpm(\.cmd)?"? --version$/);
            return `${version}
`;
          });

        expect(yield* updateCommand(pnpmVersion("11.1.3"))).toMatchObject({
          command: "pnpm add -g --allow-build=@example/package-tool @example/package-tool@latest",
          lockKey: "pnpm-global",
        });
        expect((yield* updateCommand(pnpmVersion("10.3.0")))?.command).toBe(
          "pnpm add -g @example/package-tool@latest",
        );
        expect((yield* updateCommand(noSpawn))?.command).toBe(
          "pnpm add -g @example/package-tool@latest",
        );
      }),
  );

  it.effect.skipIf(windowsHost)(
    "switches to bun updates when the resolved binary lives in bun's global bin",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-bun-capabilities");
        const bunBinDir = NodePath.join(tempDir, ".bun", "bin");
        writeExecutable(NodePath.join(bunBinDir, "package-tool"));

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          {
            binaryPath: "package-tool",
            env: { PATH: bunBinDir },
          },
        ).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        );

        expect(capabilities.update).toMatchObject({
          command: "bun i -g @example/package-tool@latest",
          lockKey: "bun-global",
        });
      }),
  );

  it.effect.skipIf(windowsHost)("switches to native updates and runs the resolved executable", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-native-capabilities");
      const nativeBinDir = NodePath.join(tempDir, ".local", "bin");
      const nativePath = NodePath.join(nativeBinDir, "native-package-tool");
      writeExecutable(nativePath);

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
        nativePackageToolUpdate,
        {
          binaryPath: "native-package-tool",
          env: {
            PATH: nativeBinDir,
            MISE_SHIMS_DIR: nativeBinDir,
            MISE_SYSTEM_SHIMS_DIR: nativeBinDir,
          },
        },
      ).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      );

      expect(capabilities).toEqual({
        provider: driver("nativePackageTool"),
        packageName: "@example/native-package-tool",
        update: {
          command: `${nativePath} update`,
          executable: nativePath,
          args: ["update"],
          lockKey: "nativePackageTool-native",
        },
      });
    }),
  );

  it.effect.each(["wrapper", "symlink", "custom-data"])(
    "keeps a mise-owned %s in a native install location manual-only",
    (launcher, { skip }) => {
      if (windowsHost || (launcher !== "wrapper" && !symlinksSupported)) skip();
      return Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-native-mise");
        const nativePath = NodePath.join(tempDir, ".local", "bin", "native-package-tool");
        if (launcher === "wrapper") {
          writeExecutable(nativePath);
          NodeFS.writeFileSync(
            nativePath,
            '#!/bin/sh\nexec mise x native-package-tool -- native-package-tool "$@"\n',
          );
        } else {
          const target = NodePath.join(
            tempDir,
            launcher === "custom-data" ? "managed-tools" : "mise",
            "installs",
            "native-package-tool",
            "1.0.0",
            "native-package-tool",
          );
          writeExecutable(target);
          NodeFS.mkdirSync(NodePath.dirname(nativePath), { recursive: true });
          NodeFS.symlinkSync(target, nativePath);
        }

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          nativePackageToolUpdate,
          {
            binaryPath: nativePath,
            env: {
              PATH: "",
              ...(launcher === "custom-data"
                ? { MISE_DATA_DIR: NodePath.join(tempDir, "managed-tools") }
                : {}),
            },
          },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect(capabilities.update).toBeNull();
      });
    },
  );

  it.effect.skipIf(!symlinksSupported || windowsHost)(
    "updates an npm-owned launcher in a native install location with npm",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-native-npm");
        const prefix = NodePath.join(tempDir, ".local");
        const packageBin = NodePath.join("node_modules", "@example", "native-package-tool", "bin");
        writeExecutable(NodePath.join(prefix, "lib", packageBin, "native-package-tool.exe"));
        const launcher = NodePath.join(prefix, "bin", "native-package-tool");
        NodeFS.mkdirSync(NodePath.dirname(launcher), { recursive: true });
        NodeFS.symlinkSync(
          NodePath.join("..", "lib", packageBin, "native-package-tool.exe"),
          launcher,
        );

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          nativePackageToolUpdate,
          { binaryPath: launcher, env: { PATH: "" } },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect(capabilities.update).toMatchObject({
          executable: "npm",
          args: expect.arrayContaining(["--prefix", prefix]),
          lockKey: `npm-global:${normalizeCommandPath(prefix)}`,
        });
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "prefers npm ownership over the Node keg the package lives under",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-homebrew-node-capabilities");
        const keg = NodePath.join(tempDir, "Cellar", "node", "22.1.0");
        const target = NodePath.join(
          keg,
          "lib",
          "node_modules",
          "@example",
          "package-tool",
          "bin",
          "package-tool.js",
        );
        writeExecutable(target);
        const link = NodePath.join(tempDir, "bin", "package-tool");
        NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
        NodeFS.symlinkSync(target, link);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          {
            binaryPath: link,
            env: { PATH: "" },
          },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect(capabilities.update).toMatchObject({
          executable: "npm",
          args: expect.arrayContaining(["--prefix", keg]),
          lockKey: `npm-global:${normalizeCommandPath(keg)}`,
        });
      }),
  );

  it("quotes copyable command words the shell would split", () => {
    const posix = makeProviderMaintenanceCapabilities({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      updateExecutable: "npm",
      updateArgs: [
        "install",
        "-g",
        "--prefix",
        "/Users/Jane Doe/.npm-global",
        "@example/package-tool@latest",
      ],
      updateLockKey: "npm-global",
      platform: "darwin",
    });
    expect(posix.update?.command).toBe(
      "npm install -g --prefix '/Users/Jane Doe/.npm-global' @example/package-tool@latest",
    );
    const windows = makeProviderMaintenanceCapabilities({
      provider: driver("packageTool"),
      packageName: null,
      updateExecutable: "C:\\Program Files\\Tool\\tool.exe",
      updateArgs: ["update"],
      updateLockKey: "tool",
      platform: "win32",
    });
    expect(windows.update?.command).toBe("& 'C:\\Program Files\\Tool\\tool.exe' update");
  });

  it.effect.skipIf(windowsHost)("carries the native updater's environment into the action", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-native-env");
      const nativePath = NodePath.join(tempDir, ".local", "bin", "native-package-tool");
      writeExecutable(nativePath);
      const resolver = makePackageManagedProviderMaintenanceResolver({
        provider: driver("nativePackageTool"),
        npmPackageName: "@example/native-package-tool",
        nativeUpdate: {
          args: ["update"],
          isCommandPath: isNativeTestCommandPath("/.local/bin/native-package-tool"),
          env: { TOOL_HOME: tempDir },
        },
      });

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(resolver, {
        binaryPath: nativePath,
        env: { PATH: "" },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

      expect(capabilities.update?.env).toEqual({ TOOL_HOME: tempDir });
    }),
  );

  it("recognizes Homebrew kegs and casks from the real executable path", () => {
    expect(
      homebrewOwnershipFromCommandPath("/opt/homebrew/Cellar/claude-code@latest/2.1.0/bin/claude"),
    ).toEqual({ kind: "formula", name: "claude-code@latest", prefix: "/opt/homebrew" });
    expect(homebrewOwnershipFromCommandPath("/usr/local/Caskroom/codex/0.148.0/codex")).toEqual({
      kind: "cask",
      name: "codex",
      prefix: "/usr/local",
    });
    expect(homebrewOwnershipFromCommandPath("/usr/local/bin/codex")).toBeNull();
    expect(homebrewOwnershipFromCommandPath("/srv/Cellar/claude/1.0.0/bin/claude")).toMatchObject({
      prefix: "/srv",
    });
  });

  it.effect.skipIf(windowsHost)(
    "stays manual-only when the keg is not under the resolved brew's prefix",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-homebrew-foreign-prefix");
        const brewBinDir = NodePath.join(tempDir, "brew-bin");
        writeExecutable(NodePath.join(brewBinDir, "brew"));
        const kegBinary = NodePath.join(
          tempDir,
          "elsewhere",
          "Cellar",
          "package-tool",
          "1.0.0",
          "bin",
          "package-tool",
        );
        writeExecutable(kegBinary);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          {
            binaryPath: kegBinary,
            env: { PATH: brewBinDir },
          },
        ).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stdoutSpawner(() => "/opt/homebrew\n"),
          ),
        );

        expect(capabilities).toEqual({
          ...manualPackageTool,
          installPath: NodeFS.realpathSync(kegBinary),
        });
      }),
  );

  it.effect.skipIf(windowsHost)(
    "disables one-click updates for explicit custom binary paths it cannot safely map",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-custom-capabilities");
        const customPath = NodePath.join(tempDir, "tools", "package-tool");
        writeExecutable(customPath);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          {
            binaryPath: customPath,
            env: { PATH: "" },
          },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect(capabilities).toEqual({
          ...manualPackageTool,
          installPath: NodeFS.realpathSync(customPath),
        });
      }),
  );

  it.effect.skipIf(windowsHost)(
    "falls back to the provider's own updater when no installer is proven",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-self-update-fallback");
        const customPath = NodePath.join(tempDir, "tools", "package-tool");
        writeExecutable(customPath);
        const selfUpdating = makePackageManagedProviderMaintenanceResolver({
          provider: driver("packageTool"),
          npmPackageName: "@example/package-tool",
          nativeUpdate: { args: ["update", "--self"] },
        });

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(selfUpdating, {
          binaryPath: customPath,
          env: { PATH: "" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(capabilities.update).toMatchObject({
          executable: customPath,
          args: ["update", "--self"],
          lockKey: "packageTool-native",
        });

        const misePath = NodePath.join(tempDir, "mise", "installs", "package-tool", "1.0.0", "bin");
        writeExecutable(NodePath.join(misePath, "package-tool"));
        const mise = yield* resolveProviderMaintenanceCapabilitiesEffect(selfUpdating, {
          binaryPath: NodePath.join(misePath, "package-tool"),
          env: { PATH: "" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(mise.update).toBeNull();

        // A mise command wrapper is a symlink to the mise binary, not to the tool.
        const miseBinary = NodePath.join(tempDir, "usr", "bin", "mise");
        writeExecutable(miseBinary);
        const wrapper = NodePath.join(
          tempDir,
          ".local",
          "share",
          "mise",
          "command-wrappers",
          "bin",
          "package-tool",
        );
        NodeFS.mkdirSync(NodePath.dirname(wrapper), { recursive: true });
        NodeFS.symlinkSync(miseBinary, wrapper);
        const viaWrapper = yield* resolveProviderMaintenanceCapabilitiesEffect(selfUpdating, {
          binaryPath: wrapper,
          env: { PATH: "" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(viaWrapper.update).toBeNull();
      }),
  );

  it.effect.each([
    { name: "its latest link", via: "latest" },
    { name: "a latest link in a custom data dir", via: "latest", dataDir: "data" },
    { name: "a shim", via: "shim" },
    // `mise upgrade package-tool` skips a tool configured by its backend name.
    { name: "a shim to a backend-configured install", via: "shim", backend: "npm:package-tool" },
  ])(
    "upgrades the mapped mise tool through $name requested as latest",
    (fixture) =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-upgrade");
        const mise = miseFixture(tempDir, {
          ...(fixture.dataDir ? { dataDir: NodePath.join(tempDir, fixture.dataDir) } : {}),
          ...(fixture.backend ? { backend: fixture.backend } : {}),
        });
        const upgradeTool = fixture.backend ?? "package-tool";
        const binaryPath =
          fixture.via === "latest"
            ? mise.latestBinaryPath
            : linkShim(tempDir, mise.misePath, "package-tool");
        const spawned: Array<ReadonlyArray<string>> = [];

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(miseToolUpdate, {
          binaryPath,
          env: { PATH: mise.miseBinDir },
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            miseSpawner({ which: mise.binaryPath, installed: mise.installed() }, spawned),
          ),
        );

        expect(capabilities.update).toMatchObject({
          command: `mise upgrade ${upgradeTool}`,
          executable: mise.misePath,
          args: ["upgrade", upgradeTool],
        });
        expect(spawned).toContainEqual([mise.misePath, "which", "package-tool"]);
        // Resolution proves ownership but never asks mise for releases.
        expect(spawned.some((args) => args[1] === "latest")).toBe(false);
      }),
    { skip: !symlinksSupported || windowsHost },
  );

  it.effect.each([
    { name: "a pinned version", installed: { requested_version: "1.0.0" } },
    { name: "an inactive install", installed: { active: false } },
    { name: "an install of another mise tool", tool: "other-tool" },
    { name: "an install mise which does not run", which: "elsewhere" },
    { name: "an install without mise on PATH", misePresent: false },
    { name: "a provider with no mise tool", definition: "unmapped" },
    { name: "a mise x wrapper", via: "wrapper" },
    { name: "a fixed version path", via: "versioned" },
    { name: "a version mise activate put on PATH", via: "activated" },
  ] as const)(
    "leaves $name manual-only",
    (fixture) =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-manual");
        const mise = miseFixture(tempDir, {
          misePresent: !("misePresent" in fixture),
          tool: "tool" in fixture ? fixture.tool : "package-tool",
        });
        let binaryPath = symlinksSupported ? mise.latestBinaryPath : mise.binaryPath;
        let path = mise.miseBinDir;
        if ("via" in fixture && fixture.via === "versioned") {
          binaryPath = mise.binaryPath;
        } else if ("via" in fixture && fixture.via === "activated") {
          binaryPath = "package-tool";
          path = [NodePath.dirname(mise.binaryPath), mise.miseBinDir].join(NodePath.delimiter);
        } else if ("via" in fixture) {
          binaryPath = NodePath.join(tempDir, "bin", "package-tool");
          NodeFS.mkdirSync(NodePath.dirname(binaryPath), { recursive: true });
          NodeFS.writeFileSync(
            binaryPath,
            '#!/bin/sh\nexec mise x package-tool -- package-tool "$@"\n',
          );
          NodeFS.chmodSync(binaryPath, 0o755);
        }
        const which =
          "which" in fixture
            ? NodePath.join(tempDir, "elsewhere", "package-tool")
            : mise.binaryPath;

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          "definition" in fixture ? packageToolUpdate : miseToolUpdate,
          { binaryPath, env: { PATH: path } },
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            miseSpawner(
              {
                which,
                installed: mise.installed("installed" in fixture ? fixture.installed : {}),
              },
              [],
            ),
          ),
        );

        expect(capabilities.update).toBeNull();
        expect(capabilities.lookupLatestVersion).toBeUndefined();
      }),
    { skip: windowsHost },
  );

  it.effect.skipIf(windowsHost)(
    "keeps the provider's own updater for an install mise does not own",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-native");
        const nativePath = NodePath.join(tempDir, ".local", "bin", "native-package-tool");
        writeExecutable(nativePath);
        const miseMappedNative = makePackageManagedProviderMaintenanceResolver({
          provider: driver("nativePackageTool"),
          npmPackageName: "@example/native-package-tool",
          mise: { tool: "native-package-tool" },
          nativeUpdate: {
            args: ["update"],
            isCommandPath: isNativeTestCommandPath("/.local/bin/native-package-tool"),
          },
        });

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(miseMappedNative, {
          binaryPath: nativePath,
          env: { PATH: "" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect(capabilities.update).toEqual({
          command: `${nativePath} update`,
          executable: nativePath,
          args: ["update"],
          lockKey: "nativePackageTool-native",
        });
      }),
  );

  it.effect.each([
    {
      name: "a mise tool whose upgrades are disabled",
      mise: { tool: "package-tool", upgrade: false },
    },
    { name: "a pinned mise tool", mise: { tool: "package-tool" }, pinned: true },
    {
      name: "an inactive version of a mise tool",
      mise: { tool: "package-tool" },
      inactive: true,
    },
    {
      name: "an inactive version of a mise tool whose upgrades are disabled",
      mise: { tool: "package-tool", upgrade: false },
      inactive: true,
    },
  ] as const)(
    "keeps $name in a custom data dir manual-only instead of running its own updater",
    (fixture) =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-custom-manual");
        const mise = miseFixture(tempDir, { dataDir: NodePath.join(tempDir, "data") });
        let binaryPath = mise.latestBinaryPath;
        let installed = mise.installed("pinned" in fixture ? { requested_version: "1.0.0" } : {});
        if ("inactive" in fixture) {
          // Configured to 1.0.0 while mise resolves its active 2.0.0 instead.
          binaryPath = mise.binaryPath;
          const inactive = { ...installed["package-tool"]![0]!, active: false };
          mise.install("2.0.0");
          installed = { "package-tool": [inactive, ...mise.installed()["package-tool"]!] };
        }
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          makePackageManagedProviderMaintenanceResolver({
            provider: driver("packageTool"),
            npmPackageName: "@example/package-tool",
            mise: fixture.mise,
            nativeUpdate: { args: ["upgrade"] },
          }),
          { binaryPath, env: { PATH: mise.miseBinDir } },
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            miseSpawner({ which: mise.binaryPath, installed }, []),
          ),
        );

        expect(capabilities.update).toBeNull();
      }),
    { skip: !symlinksSupported || windowsHost },
  );

  it.effect.skipIf(!symlinksSupported || windowsHost)(
    "updates an npm global under mise's Node with npm even when mise runs it",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-node-npm");
        const mise = miseFixture(tempDir);
        const nodePrefix = NodePath.join(tempDir, "mise", "installs", "node", "22.0.0");
        const binaryPath = NodePath.join(nodePrefix, "bin", "package-tool");
        const target = NodePath.join(
          nodePrefix,
          "lib",
          "node_modules",
          "@example",
          "package-tool",
          "bin",
          "package-tool.js",
        );
        writeExecutable(target);
        NodeFS.mkdirSync(NodePath.dirname(binaryPath), { recursive: true });
        NodeFS.symlinkSync(target, binaryPath);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(miseToolUpdate, {
          binaryPath,
          env: { PATH: mise.miseBinDir },
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            // mise resolves the npm global through its Node; no `package-tool` tool is installed.
            miseSpawner({ which: binaryPath, installed: {} }, []),
          ),
        );

        expect(capabilities.update?.args).toEqual([
          "install",
          "-g",
          "--prefix",
          NodeFS.realpathSync(nodePrefix),
          "--allow-scripts=@example/package-tool",
          "@example/package-tool@latest",
        ]);
      }),
  );

  it.effect.skipIf(!symlinksSupported || windowsHost)(
    "reports an unknown latest version for a mise tool without asking mise or npm",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-latest-unknown");
        const mise = miseFixture(tempDir);
        const spawned: Array<ReadonlyArray<string>> = [];
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(miseToolUpdate, {
          binaryPath: mise.latestBinaryPath,
          env: { PATH: mise.miseBinDir },
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            miseSpawner({ which: mise.binaryPath, installed: mise.installed() }, spawned),
          ),
        );
        expect(capabilities.update).toMatchObject({ args: ["upgrade", "package-tool"] });

        const enriched = yield* enrichProviderSnapshotWithVersionAdvisory(
          installedPackageToolProvider,
          capabilities,
          { enableProviderUpdateChecks: true },
        );
        expect(enriched.versionAdvisory).toMatchObject({
          status: "unknown",
          latestVersion: null,
        });
        expect(spawned.map(([, subcommand]) => subcommand)).not.toContain("latest");
      }).pipe(
        Effect.provide(ProviderLatestVersions.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("an offline mise must not fall back to npm")),
        ),
      ),
  );

  it.effect.skipIf(!symlinksSupported)("updates Yarn global installs with yarn", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-yarn-capabilities");
      const link = linkIntoPackage(tempDir, "package-tool", [
        ".config",
        "yarn",
        "global",
        "node_modules",
        "@example",
        "package-tool",
      ]);

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: link,
        env: { PATH: "" },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

      expect(capabilities.update).toMatchObject({
        command: "yarn global add @example/package-tool@latest",
        lockKey: "yarn-global",
      });
      expect(makeTargetedProviderUpdateAction(capabilities, "2.0.0")?.args).toEqual([
        "global",
        "add",
        "@example/package-tool@2.0.0",
      ]);
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "updates Volta installs only when Volta has the package",
    () =>
      Effect.gen(function* () {
        const voltaHome = NodePath.join(yield* makeTempDir("t3-volta-capabilities"), ".volta");
        const shim = NodePath.join(voltaHome, "bin", "volta-shim");
        writeExecutable(shim);
        const link = NodePath.join(voltaHome, "bin", "package-tool");
        NodeFS.symlinkSync(shim, link);
        const resolve = resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
          binaryPath: link,
          env: { PATH: "" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect((yield* resolve).update).toBeNull();
        NodeFS.mkdirSync(
          NodePath.join(voltaHome, "tools", "image", "packages", "@example", "package-tool"),
          { recursive: true },
        );
        expect((yield* resolve).update).toMatchObject({
          command: "volta install @example/package-tool@latest",
          lockKey: "volta",
        });
      }),
  );

  it.effect.each([
    { name: "Volta's script shim", script: "@echo off\r\nvolta run %~n0 %*\r\n", owned: true },
    {
      name: "a fixed-target wrapper",
      script: '#!/bin/bash\nvolta run node /other/opencode/index.js "$@"\n',
      owned: false,
    },
    {
      name: "an unreachable forwarding line",
      script: "@echo off\r\nexit /b 0\r\nvolta run %~n0 %*\r\n",
      owned: false,
    },
    {
      name: "Volta's bash shim without a final newline",
      script: '#!/bin/bash\nvolta run "$(basename $0)" "$@"',
      owned: true,
    },
  ])(
    "updates Windows Volta installs from $name only when Volta has the package",
    ({ script, owned }) =>
      Effect.gen(function* () {
        const voltaHome = NodePath.join(yield* makeTempDir("t3-volta-windows"), "Volta");
        const shim = NodePath.join(voltaHome, "bin", "package-tool.CMD");
        NodeFS.mkdirSync(NodePath.dirname(shim), { recursive: true });
        NodeFS.writeFileSync(shim, script);
        const resolve = resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
          binaryPath: shim,
          env: { PATH: "" },
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        );

        expect((yield* resolve).update).toBeNull();
        NodeFS.mkdirSync(
          NodePath.join(voltaHome, "tools", "image", "packages", "@example", "package-tool"),
          { recursive: true },
        );
        expect((yield* resolve).update).toEqual(
          owned
            ? expect.objectContaining({
                command: "volta install @example/package-tool@latest",
                lockKey: "volta",
              })
            : null,
        );
      }),
  );

  it.effect.skipIf(windowsHost)("upgrades with the keg's own brew when brew is not on PATH", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-homebrew-keg-brew");
      const brewPath = NodePath.join(tempDir, "bin", "brew");
      writeExecutable(brewPath);
      const kegBinary = NodePath.join(tempDir, "Cellar", "package-tool", "1.0.0", "bin", "tool");
      writeExecutable(kegBinary);

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: kegBinary,
        env: { PATH: "" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          stdoutSpawner((_command, args) => (args[0] === "--prefix" ? `${tempDir}\n` : "{}")),
        ),
      );

      expect(capabilities.update).toMatchObject({
        executable: brewPath,
        args: ["upgrade", "package-tool"],
        lockKey: "homebrew",
      });
    }),
  );

  it.effect.skipIf(windowsHost)("gives up on a package manager that ignores SIGTERM", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-homebrew-ignores-sigterm");
      const brewPath = NodePath.join(tempDir, "bin", "brew");
      writeExecutable(brewPath);
      const kegBinary = NodePath.join(tempDir, "Cellar", "package-tool", "1.0.0", "bin", "tool");
      writeExecutable(kegBinary);
      const answering = stdoutSpawner((_command, args) =>
        args[0] === "--prefix" ? `${tempDir}\n` : "{}",
      );
      const hung = yield* Deferred.make<void>();
      const killed: Array<unknown> = [];
      let spawns = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const handle = yield* answering.spawn(command);
          spawns += 1;
          if (spawns > 1) return handle;
          const forceKillAfter = ChildProcess.isStandardCommand(command)
            ? command.options.forceKillAfter
            : undefined;
          // Like the Node spawner: SIGTERM is ignored, so only the force kill ends the child.
          const terminate = (delay: typeof forceKillAfter) =>
            delay === undefined
              ? Effect.never
              : Effect.sleep(delay).pipe(Effect.andThen(Effect.sync(() => killed.push(delay))));
          yield* Effect.addFinalizer(() => terminate(forceKillAfter));
          yield* Deferred.succeed(hung, undefined);
          return ChildProcessSpawner.makeHandle({
            ...handle,
            exitCode: Effect.never,
            exitStatus: Effect.never,
            kill: (options) => Effect.asVoid(terminate(options?.forceKillAfter)),
            stdout: Stream.never,
          });
        }),
      );
      const resolve = resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: kegBinary,
        env: { PATH: "" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      const first = yield* Effect.forkChild(resolve, { startImmediately: true });
      yield* Deferred.await(hung);
      yield* TestClock.adjust("10 seconds");
      expect(killed).toEqual([]);
      yield* TestClock.adjust("1 second");
      expect(killed).toEqual(["1 second"]);
      yield* Fiber.join(first);

      expect((yield* resolve).update).toMatchObject({ executable: brewPath });
    }),
  );

  it.effect("starts a fresh read instead of joining the resolution already running", () =>
    Effect.gen(function* () {
      const releaseStale = yield* Deferred.make<void>();
      let resolutions = 0;
      const resolve = yield* makeCachedProviderMaintenanceResolution(
        Effect.suspend(() => {
          resolutions += 1;
          return resolutions === 1
            ? Deferred.await(releaseStale).pipe(Effect.as(manualPackageTool))
            : Effect.succeed(manualPackageTool);
        }),
      );

      const advisory = yield* Effect.forkChild(resolve(), { startImmediately: true });
      const fresh = yield* Effect.forkChild(resolve({ fresh: true }), { startImmediately: true });
      expect(resolutions).toBe(2);
      expect(fresh.pollUnsafe()).toBeDefined();
      yield* Deferred.succeed(releaseStale, undefined);
      expect(yield* Fiber.join(fresh)).toEqual(manualPackageTool);
      yield* Fiber.join(advisory);
    }),
  );

  it.effect("resolves again after the first read is interrupted", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      let resolutions = 0;
      const resolve = yield* makeCachedProviderMaintenanceResolution(
        Effect.suspend(() => {
          resolutions += 1;
          return resolutions === 1
            ? Effect.never
            : Deferred.await(release).pipe(Effect.as(manualPackageTool));
        }),
      );

      const first = yield* Effect.forkChild(resolve(), { startImmediately: true });
      yield* Fiber.interrupt(first);

      const owner = yield* Effect.forkChild(resolve(), { startImmediately: true });
      const waiter = yield* Effect.forkChild(resolve(), { startImmediately: true });
      yield* Fiber.interrupt(owner);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(waiter)).toEqual(manualPackageTool);
      expect(yield* resolve()).toEqual(manualPackageTool);
      expect(resolutions).toBe(2);
    }),
  );
});

it("pins only owned package-manager installs and preserves their execution context", () => {
  const capabilities = makeProviderMaintenanceCapabilities({
    provider: driver("codex"),
    packageName: "@openai/codex",
    updateExecutable: "npm",
    updateLockKey: "npm-global:/opt/node",
    updateArgs: [
      "install",
      "-g",
      "--prefix",
      "/opt/node",
      "--allow-scripts=@openai/codex",
      "@openai/codex@latest",
    ],
    env: { PATH: "/opt/node/bin" },
  });
  const pinned = makeTargetedProviderUpdateAction(capabilities, "2.0.0");
  expect(pinned).toMatchObject({
    executable: "npm",
    lockKey: capabilities.update?.lockKey,
    env: capabilities.update?.env,
    args: [
      "install",
      "-g",
      "--prefix",
      "/opt/node",
      "--allow-scripts=@openai/codex",
      "@openai/codex@2.0.0",
    ],
  });
  expect(pinned?.command).toContain("@openai/codex@2.0.0");
  for (const lockKey of ["codex-native", "homebrew", "manual"]) {
    expect(
      makeTargetedProviderUpdateAction(
        { ...capabilities, update: { ...capabilities.update!, lockKey } },
        "2.0.0",
      ),
    ).toBeNull();
  }
  expect(makeTargetedProviderUpdateAction(capabilities, "2.0.0; rm -rf /")).toBeNull();
});
