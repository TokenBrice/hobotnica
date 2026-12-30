import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NetService from "@hobotnica/shared/Net";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import {
  checkPortAvailabilityOnHosts,
  createDevRunnerEnv,
  findFirstAvailableOffset,
  resolveModePortOffsets,
  runDevRunnerWithInput,
} from "./dev-runner.ts";

const emptyConfigLayer = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));
const netServiceLayer = Layer.succeed(NetService.NetService, {
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(false),
  reserveLoopbackPort: () => Effect.succeed(49_152),
  findAvailablePort: (port) => Effect.succeed(port),
});

function mockProcess(exit: number | PlatformError.PlatformError) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode:
      typeof exit === "number"
        ? Effect.succeed(ChildProcessSpawner.ExitCode(exit))
        : Effect.fail(exit),
    exitStatus: Effect.map(
      typeof exit === "number"
        ? Effect.succeed(ChildProcessSpawner.ExitCode(exit))
        : Effect.fail(exit),
      (code) => ({ _tag: "Exited" as const, code }),
    ),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// The runner locks its home on disk, so tests never point it at a shared path.
const devServerHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-dev-runner-"));
afterAll(() => NodeFS.rmSync(devServerHome, { recursive: true, force: true }));

const devServerInput = {
  mode: "dev:server",
  t3Home: devServerHome,
  browser: undefined,
  autoBootstrapProjectFromCwd: undefined,
  logWebSocketEvents: undefined,
  host: undefined,
  port: 13_873,
  devUrl: undefined,
  dryRun: false,
  runArgs: ["--inspect", "secret-token-value"],
} as const;

it.layer(NodeServices.layer)("dev-runner", (it) => {
  describe("createDevRunnerEnv", () => {
    it.effect("emits HOBOTNICA_* runtime toggles and strips legacy T3CODE_* equivalents", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: {
            T3CODE_NO_BROWSER: "0",
            T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "1",
            T3CODE_LOG_WS_EVENTS: "1",
          },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: false,
          autoBootstrapProjectFromCwd: true,
          logWebSocketEvents: true,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.HOBOTNICA_NO_BROWSER, "1");
        assert.equal(env.HOBOTNICA_AUTO_BOOTSTRAP_PROJECT_FROM_CWD, "1");
        assert.equal(env.HOBOTNICA_LOG_WS_EVENTS, "1");
        assert.equal(env.T3CODE_NO_BROWSER, undefined);
        assert.equal(env.T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD, undefined);
        assert.equal(env.T3CODE_LOG_WS_EVENTS, undefined);
      }),
    );

    it.effect.each(["::1", "[::1]", "[::]"])(
      "routes both Vite proxies through IPv6 for %s",
      (host) =>
        Effect.gen(function* () {
          const env = yield* createDevRunnerEnv({
            ...devServerInput,
            mode: "dev",
            host,
            baseEnv: { VITEST: "true" },
            serverOffset: 0,
            webOffset: 0,
          });
          assert.equal(env.HOBOTNICA_HOST, host === "[::]" ? "::" : "::1");
          const result = NodeChildProcess.spawnSync(
            yield* HostProcess.ExecutablePath,
            [
              "--input-type=module",
              "--eval",
              'import config from "./vite.config.ts"; console.log(JSON.stringify(config.server.proxy))',
            ],
            {
              cwd: NodePath.resolve(import.meta.dirname, "../apps/cockpit"),
              env,
              encoding: "utf8",
            },
          );
          assert.equal(result.status, 0, result.stderr);
          const proxy = JSON.parse(result.stdout);
          assert.equal(proxy["/api"].target, "http://[::1]:13873");
          assert.equal(proxy["/ws"].target, "http://[::1]:13873");
        }),
    );

    it.effect("strips inherited service-launcher context", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: {
            T3_SERVICE_LAUNCHER_CONTEXT: '{"childVersion":"9.9.9"}',
            T3_BOOT_SERVICE_UNIT: "t3code.service",
          },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.T3_SERVICE_LAUNCHER_CONTEXT, undefined);
        assert.equal(env.T3_BOOT_SERVICE_UNIT, undefined);
      }),
    );

    it.effect(
      "strips inherited live hobotnica.service, systemd, bridge, and thread variables",
      () =>
        Effect.gen(function* () {
          const env = yield* createDevRunnerEnv({
            mode: "dev",
            baseEnv: {
              HOBOTNICA_SERVICE_MANAGED: "1",
              HOBOTNICA_MODE: "desktop",
              HOBOTNICA_ALLOW_NON_LOOPBACK: "1",
              HOBOTNICA_BOOTSTRAP_FD: "9",
              HOBOTNICA_URL: "http://127.0.0.1:3873",
              HOBOTNICA_CLAUDEVILLE_BRIDGE: "1",
              HOBOTNICA_CLAUDEVILLE_URL: "http://127.0.0.1:4000",
              HOBOTNICA_HYPRLAND_FOCUS: "1",
              HOBOTNICA_WAYLAND_PRESENCE: "1",
              HOBOTNICA_THREAD_ID: "thread-live-1",
              INVOCATION_ID: "systemd-invocation-id",
              SYSTEMD_EXEC_PID: "4242",
              KEEP_UNRELATED: "yes",
            },
            serverOffset: 0,
            webOffset: 0,
            t3Home: undefined,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          });

          for (const key of [
            "HOBOTNICA_SERVICE_MANAGED",
            "HOBOTNICA_MODE",
            "HOBOTNICA_ALLOW_NON_LOOPBACK",
            "HOBOTNICA_BOOTSTRAP_FD",
            "HOBOTNICA_URL",
            "HOBOTNICA_CLAUDEVILLE_BRIDGE",
            "HOBOTNICA_CLAUDEVILLE_URL",
            "HOBOTNICA_HYPRLAND_FOCUS",
            "HOBOTNICA_WAYLAND_PRESENCE",
            "HOBOTNICA_THREAD_ID",
            "INVOCATION_ID",
            "SYSTEMD_EXEC_PID",
          ]) {
            assert.equal(env[key], undefined, `expected ${key} to be stripped`);
          }
          assert.equal(env.KEEP_UNRELATED, "yes");
        }),
    );

    it("does not mutate process.env when imported as a module", () => {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "dev-runner-import-"));
      try {
        NodeFS.writeFileSync(
          NodePath.join(tempDir, ".env"),
          "DEV_RUNNER_IMPORT_SENTINEL=should_not_be_loaded\n",
          "utf8",
        );
        const runnerPath = NodePath.resolve(import.meta.dirname, "dev-runner.ts");
        const result = NodeChildProcess.spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `await import(${JSON.stringify(runnerPath)}); console.log(JSON.stringify(process.env.DEV_RUNNER_IMPORT_SENTINEL ?? null));`,
          ],
          { cwd: tempDir, encoding: "utf8" },
        );
        assert.equal(result.status, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout.trim()), null);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it.effect.each(["dev", "dev:cockpit", "dev:server"] as const)(
      "leaves client backend URLs and legacy single-origin flag unset in %s mode",
      (mode) =>
        Effect.gen(function* () {
          const env = yield* createDevRunnerEnv({
            mode,
            baseEnv: {
              VITE_HTTP_URL: "http://localhost:1234",
              VITE_WS_URL: "ws://localhost:1234",
              T3CODE_SINGLE_ORIGIN_DEV: "1",
            },
            serverOffset: 0,
            webOffset: 0,
            t3Home: undefined,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          });

          assert.equal(env.VITE_HTTP_URL, undefined);
          assert.equal(env.VITE_WS_URL, undefined);
          assert.equal(env.HOBOTNICA_PORT, "13873");
          assert.equal(env.T3CODE_PORT, undefined);
          assert.equal(env.T3CODE_SINGLE_ORIGIN_DEV, undefined);
        }),
    );

    it.effect.each(["dev", "dev:cockpit"] as const)("drops an inherited HOST in %s mode", (mode) =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode,
          baseEnv: { HOST: "0.0.0.0" },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.HOST, undefined);
      }),
    );

    it.effect(
      "drops inherited T3CODE_* launcher, desktop, and host vars from a parent T3 server",
      () =>
        Effect.gen(function* () {
          const env = yield* createDevRunnerEnv({
            mode: "dev",
            baseEnv: {
              T3CODE_HOME: "/home/user/.t3",
              T3CODE_PORT: "3773",
              T3CODE_HOST: "0.0.0.0",
              T3CODE_LAN: "true",
              T3CODE_CLI_PATH: "/home/user/.t3/bin/t3",
              T3CODE_DESKTOP_HOST_SCOPE: "desktop-scope",
              T3CODE_NPM_LAUNCHER_PATH: "/home/user/.npm/t3.mjs",
              T3CODE_BOOTSTRAP_FD: "42",
              T3CODE_MODE: "desktop",
            },
            serverOffset: 0,
            webOffset: 0,
            t3Home: undefined,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          });

          assert.equal(env.HOBOTNICA_PORT, "13873");
          assert.equal(env.HOBOTNICA_HOST, undefined);
          assert.equal(env.T3CODE_HOME, undefined);
          assert.equal(env.T3CODE_PORT, undefined);
          assert.equal(env.T3CODE_HOST, undefined);
          assert.equal(env.T3CODE_LAN, undefined);
          assert.equal(env.T3CODE_CLI_PATH, undefined);
          assert.equal(env.T3CODE_DESKTOP_HOST_SCOPE, undefined);
          assert.equal(env.T3CODE_NPM_LAUNCHER_PATH, undefined);
          assert.equal(env.T3CODE_BOOTSTRAP_FD, undefined);
          assert.equal(env.T3CODE_MODE, undefined);
        }),
    );
  });

  describe("cli", () => {
    it("ignores the parent T3 server's T3CODE_PORT and T3CODE_HOST", () => {
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/dev-runner.ts", "dev:server", "--dry-run"],
        {
          cwd: NodePath.resolve(import.meta.dirname, ".."),
          encoding: "utf8",
          env: {
            ...process.env,
            T3CODE_PORT: "3773",
            T3CODE_HOST: "0.0.0.0",
          },
        },
      );

      assert.equal(result.status, 0, result.stderr);
      const output = `${result.stdout}${result.stderr}`;
      assert.match(output, /serverPort=\d+ /);
      assert.notMatch(output, /serverPort=3773 /);
    });

    it("honors HOBOTNICA_PORT_OFFSET and falls back to legacy T3CODE_PORT_OFFSET", () => {
      const repoRoot = NodePath.resolve(import.meta.dirname, "..");
      const primary = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/dev-runner.ts", "dev:server", "--dry-run"],
        {
          cwd: repoRoot,
          encoding: "utf8",
          env: {
            ...process.env,
            HOBOTNICA_PORT_OFFSET: "200",
            T3CODE_PORT_OFFSET: "300",
          },
        },
      );
      assert.equal(primary.status, 0, primary.stderr);
      assert.include(`${primary.stdout}${primary.stderr}`, "source=HOBOTNICA_PORT_OFFSET=200");

      const legacy = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/dev-runner.ts", "dev:server", "--dry-run"],
        {
          cwd: repoRoot,
          encoding: "utf8",
          env: {
            ...process.env,
            HOBOTNICA_PORT_OFFSET: undefined,
            T3CODE_PORT_OFFSET: "201",
          },
        },
      );
      assert.equal(legacy.status, 0, legacy.stderr);
      assert.include(`${legacy.stdout}${legacy.stderr}`, "source=HOBOTNICA_PORT_OFFSET=201");

      const invalidOnly = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/dev-runner.ts", "dev:server", "--dry-run"],
        {
          cwd: repoRoot,
          encoding: "utf8",
          env: {
            ...process.env,
            HOBOTNICA_PORT_OFFSET: "not-a-number",
            T3CODE_PORT_OFFSET: undefined,
          },
        },
      );
      assert.notEqual(invalidOnly.status, 0);

      const invalidWithLegacy = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/dev-runner.ts", "dev:server", "--dry-run"],
        {
          cwd: repoRoot,
          encoding: "utf8",
          env: {
            ...process.env,
            HOBOTNICA_PORT_OFFSET: "not-a-number",
            T3CODE_PORT_OFFSET: "201",
          },
        },
      );
      assert.notEqual(invalidWithLegacy.status, 0);
    });
  });

  describe("findFirstAvailableOffset", () => {
    it.effect("advances until all required ports are available", () =>
      Effect.gen(function* () {
        const taken = new Set([13873, 5833, 13874, 5834]);
        const offset = yield* findFirstAvailableOffset({
          startOffset: 0,
          requireServerPort: true,
          requireWebPort: true,
          checkPortAvailability: (port) => Effect.succeed(!taken.has(port)),
        });

        assert.equal(offset, 2);
      }),
    );

    it.effect("skips browser-blocked web ports before probing availability", () =>
      Effect.gen(function* () {
        const probed: Array<{ port: number; role: string | undefined }> = [];
        const offset = yield* findFirstAvailableOffset({
          // 5833 + 733 = 6566, which browsers block as sane-port.
          startOffset: 733,
          requireServerPort: true,
          requireWebPort: true,
          checkPortAvailability: (port, role) => {
            probed.push({ port, role });
            return Effect.succeed(true);
          },
        });

        assert.equal(offset, 734);
        assert.deepStrictEqual(probed, [
          { port: 14_607, role: "server" },
          { port: 6567, role: "web" },
        ]);
      }),
    );

    it.effect("does not reject a server-only offset because its unused web port is blocked", () =>
      Effect.gen(function* () {
        const offset = yield* findFirstAvailableOffset({
          startOffset: 733,
          requireServerPort: true,
          requireWebPort: false,
          checkPortAvailability: () => Effect.succeed(true),
        });

        assert.equal(offset, 733);
      }),
    );

    it.effect.each(["EPERM", "EACCES"])(
      "stops at the first port when binding is denied with %s",
      (code) =>
        Effect.gen(function* () {
          let listenCalls = 0;
          const spy = vi.spyOn(NodeNet.Server.prototype, "listen").mockImplementation(function (
            this: NodeNet.Server,
          ) {
            listenCalls += 1;
            process.nextTick(() => this.emit("error", Object.assign(new Error(code), { code })));
            return this;
          });
          const exit = yield* findFirstAvailableOffset({
            startOffset: 0,
            requireServerPort: true,
            requireWebPort: true,
          }).pipe(
            Effect.provide(NetService.layer),
            Effect.exit,
            Effect.ensuring(Effect.sync(() => spy.mockRestore())),
          );

          assert.isTrue(exit._tag === "Failure");
          const cause = exit._tag === "Failure" ? Cause.pretty(exit.cause) : "";
          assert.notInclude(cause, "DevRunnerPortExhaustedError");
          assert.include(cause, code);
          assert.include(cause, "13873");
          assert.isBelow(listenCalls, 10);
        }),
    );
  });

  describe("checkPortAvailabilityOnHosts", () => {
    it.effect("checks overlapping hosts sequentially to avoid self-interference", () =>
      Effect.gen(function* () {
        let inFlightCount = 0;
        const calls: Array<[number, string]> = [];

        const available = yield* checkPortAvailabilityOnHosts(
          13_873,
          ["127.0.0.1", "0.0.0.0", "::"],
          (port, host) =>
            Effect.promise(async () => {
              calls.push([port, host]);
              inFlightCount += 1;
              const overlapped = inFlightCount > 1;
              await Promise.resolve();
              inFlightCount -= 1;
              return !overlapped;
            }),
        );

        assert.equal(available, true);
        assert.deepStrictEqual(calls, [
          [13_873, "127.0.0.1"],
          [13_873, "0.0.0.0"],
          [13_873, "::"],
        ]);
      }),
    );
  });

  describe("devPortProbeHosts", () => {
    it.effect("passes the port role so only the server port sees the bind host", () =>
      Effect.gen(function* () {
        const probed: Array<{ port: number; role: string | undefined }> = [];

        yield* resolveModePortOffsets({
          mode: "dev",
          startOffset: 0,
          explicitServerPort: undefined,
          hasExplicitDevUrl: false,
          checkPortAvailability: (port, role) => {
            probed.push({ port, role });
            return Effect.succeed(true);
          },
        });

        assert.deepStrictEqual(probed, [
          { port: 13_873, role: "server" },
          { port: 5833, role: "web" },
        ]);
      }),
    );
  });

  describe("resolveModePortOffsets", () => {
    it.effect.each(["dev", "dev:cockpit"] as const)(
      "reserves the explicit backend port in %s",
      (mode) =>
        Effect.gen(function* () {
          const probed: number[] = [];
          const offsets = yield* resolveModePortOffsets({
            mode,
            startOffset: 0,
            explicitServerPort: 5833,
            hasExplicitDevUrl: false,
            checkPortAvailability: (port) => {
              probed.push(port);
              return Effect.succeed(true);
            },
          });
          assert.equal(offsets.webOffset, 1);
          assert.deepStrictEqual(probed, [5834]);
        }),
    );

    it.effect("uses a shared fallback offset for dev mode", () =>
      Effect.gen(function* () {
        const taken = new Set([13873, 5833]);
        const offsets = yield* resolveModePortOffsets({
          mode: "dev",
          startOffset: 0,
          explicitServerPort: undefined,
          hasExplicitDevUrl: false,
          checkPortAvailability: (port) => Effect.succeed(!taken.has(port)),
        });

        assert.deepStrictEqual(offsets, { serverOffset: 1, webOffset: 1 });
      }),
    );

    it.effect("keeps server offset stable for dev:cockpit and only shifts web offset", () =>
      Effect.gen(function* () {
        const taken = new Set([5833]);
        const offsets = yield* resolveModePortOffsets({
          mode: "dev:cockpit",
          startOffset: 0,
          explicitServerPort: undefined,
          hasExplicitDevUrl: false,
          checkPortAvailability: (port) => Effect.succeed(!taken.has(port)),
        });

        assert.deepStrictEqual(offsets, { serverOffset: 0, webOffset: 1 });
      }),
    );

    it.effect("shifts only server offset for dev:server", () =>
      Effect.gen(function* () {
        const taken = new Set([13873]);
        const offsets = yield* resolveModePortOffsets({
          mode: "dev:server",
          startOffset: 0,
          explicitServerPort: undefined,
          hasExplicitDevUrl: false,
          checkPortAvailability: (port) => Effect.succeed(!taken.has(port)),
        });

        assert.deepStrictEqual(offsets, { serverOffset: 1, webOffset: 1 });
      }),
    );

    it.effect.each(["dev", "dev:cockpit"] as const)(
      "still requires an available browser-allowed web port when --dev-url is explicit in %s",
      (mode) =>
        Effect.gen(function* () {
          // 5833 + 167 = 6000 (X11 bad port) and 5833 + 168 = 6001 (busy), so offset advances to 169.
          const busy = new Set([6001]);
          const offsets = yield* resolveModePortOffsets({
            mode,
            startOffset: 167,
            explicitServerPort: undefined,
            hasExplicitDevUrl: true,
            checkPortAvailability: (port) => Effect.succeed(!busy.has(port)),
          });

          assert.equal(offsets.webOffset, 169);
          assert.equal(offsets.serverOffset, mode === "dev" ? 169 : 167);

          const exhausted = yield* resolveModePortOffsets({
            mode,
            startOffset: 0,
            explicitServerPort: undefined,
            hasExplicitDevUrl: true,
            checkPortAvailability: () => Effect.succeed(false),
          }).pipe(Effect.flip);
          assert.equal(exhausted._tag, "DevRunnerPortExhaustedError");
        }),
    );

    it.effect("bounds-checks serverOffset against MAX_PORT in dev:cockpit mode", () =>
      Effect.gen(function* () {
        // 13873 + 51663 = 65536 > 65535
        const outOfRange = yield* resolveModePortOffsets({
          mode: "dev:cockpit",
          startOffset: 51_663,
          explicitServerPort: undefined,
          hasExplicitDevUrl: false,
          checkPortAvailability: () => Effect.succeed(true),
        }).pipe(Effect.flip);
        assert.equal(outOfRange._tag, "DevRunnerPortExhaustedError");

        const withExplicitPort = yield* resolveModePortOffsets({
          mode: "dev:cockpit",
          startOffset: 51_663,
          explicitServerPort: 13_873,
          hasExplicitDevUrl: false,
          checkPortAvailability: () => Effect.succeed(true),
        });
        assert.deepStrictEqual(withExplicitPort, { serverOffset: 51_663, webOffset: 51_663 });
      }),
    );
  });

  describe("runDevRunnerWithInput", () => {
    it.effect("spawns dev mode for cockpit and server without no-op contracts filter", () => {
      let spawnedArgs: ReadonlyArray<string> = [];
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          spawnedArgs = (command as unknown as { readonly args: ReadonlyArray<string> }).args;
          return Effect.succeed(mockProcess(0));
        }),
      );

      return Effect.gen(function* () {
        yield* runDevRunnerWithInput({
          ...devServerInput,
          mode: "dev",
          runArgs: [],
        }).pipe(
          Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
          Effect.provideService(HostProcess.Platform, "linux"),
        );

        assert.deepStrictEqual(spawnedArgs, [
          "run",
          "--filter=@hobotnica/cockpit",
          "--filter=hobotnica",
          "--parallel",
          "dev",
        ]);
      }).pipe(Effect.scoped);
    });

    it.effect("preserves process spawn context and the exact platform cause", () => {
      const cause = PlatformError.systemError({
        _tag: "NotFound",
        module: "ChildProcess",
        method: "spawn",
        description: "vp was not found",
      });
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.fail(cause)),
      );

      return Effect.gen(function* () {
        const error = yield* runDevRunnerWithInput(devServerInput).pipe(
          Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.flip,
        );

        if (error._tag !== "DevRunnerProcessError") {
          assert.fail(`Unexpected error: ${error._tag}`);
        }
        assert.equal(error.operation, "spawn");
        assert.equal(error.mode, "dev:server");
        assert.equal(error.executable, "vp");
        assert.equal(error.argumentCount, 5);
        assert.equal(error.shell, false);
        assert.equal(error.cause, cause);
        assert.ok(!error.message.includes(cause.message));
        assert.notProperty(error, "args");
        assert.notInclude(error.message, "secret-token-value");
      });
    });

    it.effect("ignores an ambient T3CODE_HOME and defaults to repo .hobotnica/dev", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: { T3CODE_HOME: "/home/user/.t3" },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.T3CODE_HOME, undefined);
        assert.equal(
          env.HOBOTNICA_HOME,
          NodePath.resolve(import.meta.dirname, "..", ".hobotnica", "dev"),
        );
      }),
    );

    it.effect("expands a home-relative Hobotnica home and rejects ~/.t3", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homeFor = (t3Home: string) =>
          createDevRunnerEnv({
            mode: "dev",
            baseEnv: {},
            serverOffset: 0,
            webOffset: 0,
            t3Home,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, "/home/dev"),
            Effect.map((env) => env.HOBOTNICA_HOME),
          );

        assert.equal(yield* homeFor("~/hobotnica-dev"), path.join("/home/dev", "hobotnica-dev"));
        assert.equal(yield* homeFor("~"), "/home/dev");
        assert.equal(yield* homeFor("~\\hobotnica-dev"), path.join("/home/dev", "hobotnica-dev"));
        assert.equal(
          yield* homeFor("  ~/hobotnica-dev  "),
          path.join("/home/dev", "hobotnica-dev"),
        );
        assert.equal(
          yield* homeFor("~someone/hobotnica-dev"),
          path.resolve("~someone/hobotnica-dev"),
        );
        assert.equal(
          yield* homeFor("relative/hobotnica-dev"),
          path.resolve("relative/hobotnica-dev"),
        );
        assert.equal(yield* homeFor("/tmp/hobotnica-dev"), path.resolve("/tmp/hobotnica-dev"));

        for (const forbidden of ["~/.t3", "/home/dev/.t3/", "/home/dev/.t3/userdata"]) {
          const error = yield* homeFor(forbidden).pipe(Effect.flip);
          assert.equal(error._tag, "StockT3HomeForbiddenError");
        }
      }),
    );

    it.effect("rejects a specific non-loopback --host for browser dev modes", () => {
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.succeed(mockProcess(0))),
      );

      return Effect.gen(function* () {
        const error = yield* runDevRunnerWithInput({
          ...devServerInput,
          mode: "dev",
          port: undefined,
          host: "192.168.1.10",
        }).pipe(
          Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.flip,
        );

        if (error._tag !== "DevRunnerHostNotProxiableError") {
          assert.fail(`Unexpected error: ${error._tag}`);
        }
        assert.equal(error.mode, "dev");
        assert.equal(error.host, "192.168.1.10");
        assert.include(error.message, "0.0.0.0");
      });
    });

    it.effect("reports non-zero exits without manufacturing a cause", () => {
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.succeed(mockProcess(17))),
      );

      return Effect.gen(function* () {
        const error = yield* runDevRunnerWithInput(devServerInput).pipe(
          Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.flip,
        );

        if (error._tag !== "DevRunnerProcessExitError") {
          assert.fail(`Unexpected error: ${error._tag}`);
        }
        assert.equal(error.mode, "dev:server");
        assert.equal(error.executable, "vp");
        assert.equal(error.argumentCount, 5);
        assert.equal(error.shell, false);
        assert.equal(error.exitCode, 17);
        assert.ok(!("cause" in error));
        assert.notProperty(error, "args");
        assert.notInclude(error.message, "secret-token-value");
      });
    });

    describe("hobotnica home precedence", () => {
      const makeWorktree = Effect.acquireRelease(
        Effect.sync(() => {
          const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-devrunner-"));
          NodeFS.writeFileSync(
            NodePath.join(root, ".git"),
            "gitdir: /elsewhere/.git/worktrees/x\n",
          );
          return root;
        }),
        (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );

      const spawnedHome = (input: {
        readonly t3Home: string | undefined;
        readonly cwd: string;
        readonly ambientEnv?: NodeJS.ProcessEnv;
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              captured = (
                command as {
                  readonly options?: { readonly env?: Record<string, string | undefined> };
                }
              ).options?.env;
              return Effect.succeed(mockProcess(0));
            }),
          );

          yield* runDevRunnerWithInput({ ...devServerInput, t3Home: input.t3Home }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.WorkingDirectory, input.cwd),
            Effect.provideService(HostProcess.HomeDirectory, NodePath.join(input.cwd, "home")),
            Effect.provideService(HostProcess.Environment, input.ambientEnv ?? {}),
          );

          return captured?.HOBOTNICA_HOME;
        });

      it.effect("prefers an explicit --home-dir over the worktree default", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = yield* spawnedHome({
            t3Home: path.join(root, "explicit-home"),
            cwd: root,
            ambientEnv: { HOBOTNICA_HOME: path.join(root, "ambient-home") },
          });
          assert.equal(home, path.join(path.resolve(root), "explicit-home"));
        }).pipe(Effect.scoped),
      );

      it.effect("treats a blank --home-dir as unset rather than as a selection", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = yield* spawnedHome({
            t3Home: "   ",
            cwd: root,
            ambientEnv: { HOBOTNICA_HOME: path.join(root, "ambient-home") },
          });
          assert.equal(home, path.join(path.resolve(root), ".hobotnica", "dev"));
        }).pipe(Effect.scoped),
      );

      it.effect(
        "prefers the worktree .hobotnica/dev over ambient HOBOTNICA_HOME and T3CODE_HOME",
        () =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const root = yield* makeWorktree;
            const home = yield* spawnedHome({
              t3Home: undefined,
              cwd: root,
              ambientEnv: {
                HOBOTNICA_HOME: path.join(root, "ambient-home"),
                T3CODE_HOME: path.join(root, "stock-t3-home"),
              },
            });
            assert.equal(home, path.join(path.resolve(root), ".hobotnica", "dev"));
          }).pipe(Effect.scoped),
      );

      it.effect("never reads or seeds from stock ~/.t3 on first start", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = path.join(root, "home");
          const stockDb = path.join(home, ".t3", "userdata", "statev2.sqlite");
          NodeFS.mkdirSync(path.dirname(stockDb), { recursive: true });
          NodeFS.writeFileSync(stockDb, "stock-sentinel");

          const spawned: Array<ReadonlyArray<string>> = [];
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              spawned.push((command as unknown as { readonly args: ReadonlyArray<string> }).args);
              return Effect.succeed(mockProcess(0));
            }),
          );

          yield* runDevRunnerWithInput({ ...devServerInput, t3Home: undefined }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.WorkingDirectory, root),
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Environment, {}),
            Effect.scoped,
          );

          assert.isFalse(
            spawned.some((args) => args.some((arg) => arg.endsWith("migrate-dev-db.ts"))),
          );
          assert.equal(NodeFS.readFileSync(stockDb, "utf8"), "stock-sentinel");
        }).pipe(Effect.scoped),
      );

      it.effect("rejects --home-dir targeting ~/.t3 before locking", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = path.join(root, "home");
          NodeFS.mkdirSync(home, { recursive: true });
          const stockT3 = path.join(home, ".t3");
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.succeed(mockProcess(0))),
          );

          const fromFlag = yield* runDevRunnerWithInput({
            ...devServerInput,
            t3Home: stockT3,
          }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.WorkingDirectory, root),
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Environment, {}),
            Effect.flip,
          );
          assert.equal(fromFlag._tag, "StockT3HomeForbiddenError");
          assert.isFalse(NodeFS.existsSync(stockT3));
        }).pipe(Effect.scoped),
      );

      it.effect(
        "ignores ambient HOBOTNICA_HOME and T3CODE_HOME outside a worktree and defaults to repo .hobotnica/dev",
        () =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const root = yield* makeWorktree;
            const ambientHome = path.join(root, "ambient-prod-home");
            const home = yield* spawnedHome({
              t3Home: undefined,
              cwd: NodeOS.tmpdir(),
              ambientEnv: {
                HOBOTNICA_HOME: ambientHome,
                T3CODE_HOME: path.join(root, "ignored-t3-home"),
              },
            });
            assert.equal(home, NodePath.resolve(import.meta.dirname, "..", ".hobotnica", "dev"));
            assert.isFalse(NodeFS.existsSync(ambientHome));
          }).pipe(Effect.scoped),
      );
    });
  });
});
