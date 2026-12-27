import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import {
  checkGrokProviderStatus,
  grokSlashCommandsFromInitialize,
  parseGrokModelsCliOutput,
} from "./status.ts";

const loggedIn = `You are logged in with grok.com.
* grok-4.7 (default)
- grok-4.7-build-fast
- grok-4.6
- grok-4.5`;
const loggedOut = ["Not logged in. Run `grok login`.", "Not authenticated"] as const;

describe("parseGrokModelsCliOutput", () => {
  it("reads the account and model catalog in Grok 1.0.92 output", () => {
    const output = parseGrokModelsCliOutput(loggedIn);
    expect(output.authenticated).toBe(true);
    expect(output.models.map(({ slug, isDefault }) => [slug, isDefault])).toEqual([
      ["grok-4.7", true],
      ["grok-4.7-build-fast", undefined],
      ["grok-4.6", undefined],
      ["grok-4.5", undefined],
    ]);
  });

  it.each(loggedOut)("recognizes a logged-out CLI response %s", (response) => {
    expect(parseGrokModelsCliOutput(response)).toEqual({ authenticated: false, models: [] });
  });
});

it("keeps usable commands from initialize and filters unsupported commands", () => {
  const names = [
    "compact",
    "always-approve",
    "context",
    "session-info",
    "deep-research",
    "workflow",
    "goal",
  ];
  const commands = grokSlashCommandsFromInitialize({
    protocolVersion: 1,
    _meta: {
      availableCommands: names.map((name) => ({ name, description: `${name} description` })),
    },
  });
  expect(commands.map(({ name }) => name)).toEqual([
    "compact",
    "session-info",
    "deep-research",
    "workflow",
    "goal",
  ]);
});

const layerTest = Layer.merge(NodeServices.layer, SecureRandom.layerWebCrypto);
const settings = { enabled: true, binaryPath: "./grok", customModels: [] };
const unix = HostProcess.Platform.defaultValue() !== "win32";

const withProbeCli = (input: {
  readonly models?: string;
  readonly modelsExitCode?: number;
  readonly versionExitCode?: number;
  readonly modelState?: {
    readonly currentModelId: string;
    readonly availableModels: ReadonlyArray<{
      readonly modelId: string;
      readonly name: string;
      readonly _meta: Record<string, unknown>;
    }>;
  };
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const executable = path.join(cwd, "grok");
    yield* fs.writeFileString(
      executable,
      `#!/bin/sh
case "$1" in
  --version) printf 'grok 1.0.92\\n'; exit ${input.versionExitCode ?? 0} ;;
  models) printf '%s\\n' "$TEST_MODELS"; exit ${input.modelsExitCode ?? 0} ;;
  agent)
    [ -n "$TEST_MODEL_STATE" ] || exit 1
    exec "$TEST_NODE" --input-type=module -e '
      import { createInterface } from "node:readline";
      for await (const line of createInterface({ input: process.stdin })) {
        const { id } = JSON.parse(line);
        const modelState = JSON.parse(process.env.TEST_MODEL_STATE);
        console.log(JSON.stringify({
          jsonrpc: "2.0", id, result: { protocolVersion: 1, _meta: { modelState } },
        }));
        break;
      }
    ' ;;
  *) exit 1 ;;
esac
`,
    );
    yield* fs.chmod(executable, 0o755);
    return yield* checkGrokProviderStatus(
      settings,
      {
        HOME: cwd,
        GROK_HOME: cwd,
        TEST_MODELS: input.models ?? loggedIn,
        TEST_MODEL_STATE: input.modelState === undefined ? "" : JSON.stringify(input.modelState),
        TEST_NODE: yield* HostProcess.ExecutablePath,
      },
      cwd,
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest));

describe("checkGrokProviderStatus", () => {
  it.live("reports a missing CLI", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const status = yield* checkGrokProviderStatus(settings, {}, cwd);
      expect(status).toMatchObject({
        status: "error",
        installed: false,
        auth: { status: "unknown" },
      });
      expect(status.message).toContain("not installed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live.skipIf(!unix)("reports a non-zero version probe", () =>
    Effect.gen(function* () {
      const status = yield* withProbeCli({ versionExitCode: 1 });
      expect(status).toMatchObject({
        status: "error",
        installed: true,
        auth: { status: "unknown" },
      });
      expect(status.message).toContain("failed to run");
    }),
  );

  it.live.skipIf(!unix)("reports an unauthenticated CLI", () =>
    Effect.gen(function* () {
      const status = yield* withProbeCli({ models: loggedOut[0] });
      expect(status).toMatchObject({
        status: "error",
        installed: true,
        auth: { status: "unauthenticated" },
      });
      expect(status.message).toContain("grok login");
    }),
  );

  it.live.skipIf(!unix)("keeps CLI models and warns when ACP initialize fails", () =>
    Effect.gen(function* () {
      const status = yield* withProbeCli({});
      expect(status).toMatchObject({
        status: "warning",
        version: "1.0.92",
        auth: { status: "authenticated", type: "cached_token" },
      });
      expect(status.message).toContain("ACP initialize failed");
      expect(status.models.map(({ slug }) => slug)).toEqual([
        "grok-4.7",
        "grok-4.7-build-fast",
        "grok-4.6",
        "grok-4.5",
      ]);
    }),
  );

  it.live.skipIf(!unix)("discards model and login claims from a non-zero model probe", () =>
    Effect.gen(function* () {
      const status = yield* withProbeCli({ modelsExitCode: 1 });
      expect(status.auth.status).toBe("unknown");
      expect(status.models.map(({ slug }) => slug)).toEqual(["grok-build"]);
    }),
  );

  it.live.skipIf(!unix)(
    "publishes model-specific reasoning effort only when the model supports it",
    () =>
      Effect.gen(function* () {
        const version47Efforts = ["xhigh", "high", "medium", "low"].map((value) => ({ value }));
        const status = yield* withProbeCli({
          modelState: {
            currentModelId: "grok-4.7",
            availableModels: [
              {
                modelId: "grok-4.7",
                name: "Grok 4.7",
                _meta: { supportsReasoningEffort: true, reasoningEfforts: version47Efforts },
              },
              {
                modelId: "grok-4.5",
                name: "Grok 4.5",
                _meta: {
                  supportsReasoningEffort: true,
                  reasoningEfforts: version47Efforts.slice(1),
                },
              },
              {
                modelId: "grok-4.7-build-fast",
                name: "Grok 4.7 Build Fast",
                _meta: { supportsReasoningEffort: false, reasoningEfforts: version47Efforts },
              },
            ],
          },
        });
        expect(status.status).toBe("ready");
        expect(
          status.models.map(({ slug, capabilities }) => {
            const effort = capabilities?.optionDescriptors?.find(
              ({ id }) => id === "reasoningEffort",
            );
            return [
              slug,
              effort?.type === "select" ? effort.options.map(({ id }) => id) : undefined,
            ];
          }),
        ).toEqual([
          ["grok-4.7", ["low", "medium", "high", "xhigh"]],
          ["grok-4.5", ["low", "medium", "high"]],
          ["grok-4.7-build-fast", undefined],
        ]);
      }),
  );

  it.effect.each(["--version", "models"])("times out a hung %s probe", (hungProbe) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const spawningHungProbe = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const arg = ChildProcess.isStandardCommand(command) ? command.args[0] : undefined;
          if (arg !== "--version" && arg !== "models") {
            return yield* PlatformError.badArgument({
              module: "ChildProcess",
              method: "spawn",
              description: "Grok ACP is unavailable in the timeout test",
            });
          }
          if (arg === hungProbe) yield* Deferred.succeed(spawningHungProbe, undefined);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode:
              arg === hungProbe
                ? Effect.never
                : Effect.succeed(ChildProcessSpawner.ExitCode(arg === "--version" ? 0 : 1)),
            exitStatus: Effect.map(
              arg === hungProbe
                ? Effect.never
                : Effect.succeed(ChildProcessSpawner.ExitCode(arg === "--version" ? 0 : 1)),
              (code) => ({ _tag: "Exited" as const, code }),
            ),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(
              new TextEncoder().encode(arg === "--version" ? "grok 1.0.92" : loggedIn),
            ),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );
      const check = yield* checkGrokProviderStatus(settings, {}, path.resolve("test-base")).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );
      yield* Deferred.await(spawningHungProbe);
      yield* TestClock.adjust("10 seconds");
      const status = yield* Fiber.join(check);
      expect(status.auth.status).toBe("unknown");
      if (hungProbe === "--version") {
        expect(status.status).toBe("error");
        expect(status.message).toContain("timed out");
      } else {
        expect(status.status).toBe("warning");
        expect(status.models.map(({ slug }) => slug)).toEqual(["grok-build"]);
      }
    }).pipe(Effect.provide(layerTest)),
  );
});
