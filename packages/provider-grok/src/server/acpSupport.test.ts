import * as NodeServices from "@effect/platform-node/NodeServices";
import { execScriptSource, writeFakeCli } from "@hobotnica/provider-testing/fakeCli";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";

import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  applyGrokAcpModelSelection,
  grokAcpSpawnArgs,
  grokAnswerablePermissionOptions,
  grokApprovalOptions,
  grokSensitiveValues,
  makeGrokAcpRuntime,
  mergeGrokInstanceEnvironment,
  resolveGrokAcpBaseModelId,
  resolveGrokBinary,
  usesGrokApiKey,
} from "./acpSupport.ts";

describe("grokAcpSpawnArgs", () => {
  it("inherits the Grok CLI config when no Hobotnica runtime mode is set", () => {
    expect(grokAcpSpawnArgs()).toEqual(["agent", "stdio"]);
  });

  it("uses native Auto and Full access flags", () => {
    expect(grokAcpSpawnArgs("auto")).toEqual(["--permission-mode", "auto", "agent", "stdio"]);
    expect(grokAcpSpawnArgs("full-access")).toEqual(["agent", "--always-approve", "stdio"]);
  });

  it("forces Grok to ask when Hobotnica is Supervised", () => {
    expect(grokAcpSpawnArgs("approval-required")).toEqual([
      "--permission-mode",
      "default",
      "agent",
      "stdio",
    ]);
  });

  it("falls back to Supervised for Auto-accept edits", () => {
    expect(grokAcpSpawnArgs("auto-accept-edits")).toEqual(grokAcpSpawnArgs("approval-required"));
  });
});

it("allows the session-scoped approval without exposing persistent grants", () => {
  const option = {
    optionId: "allow-edits-session",
    kind: "allow_always",
    name: "Allow edits",
  } as const;
  const persistent = {
    optionId: "allow-always",
    kind: "allow_always",
    name: "Always allow",
  } as const;
  const request = {
    sessionId: "grok",
    toolCall: { toolCallId: "tool" },
    options: [persistent, option],
  };
  expect(grokApprovalOptions(request).map(({ decision }) => decision)).toEqual([
    "cancel",
    "acceptForSession",
  ]);
  expect(grokAnswerablePermissionOptions(request)).toEqual([option]);
  expect(
    grokApprovalOptions({ ...request, options: [persistent] }).map(({ decision }) => decision),
  ).toEqual(["cancel"]);
});

it.effect("isolates additional and API-key Grok homes while honoring explicit overrides", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const stateDir = path.resolve("state");
    const defaults = { instanceId: "grok", stateDir };
    const workstation = yield* mergeGrokInstanceEnvironment([], defaults);
    expect(usesGrokApiKey(workstation)).toBe(false);
    expect(workstation.GROK_HOME).toBe("workstation-home");
    const additional = yield* mergeGrokInstanceEnvironment([], {
      instanceId: "grok/team",
      stateDir,
    });
    expect(additional.GROK_HOME).toBe(
      path.join(stateDir, "providers", "grok", Buffer.from("grok/team", "utf8").toString("hex")),
    );
    const lowerVariant = yield* mergeGrokInstanceEnvironment([], {
      instanceId: "grok-aa",
      stateDir,
    });
    const upperVariant = yield* mergeGrokInstanceEnvironment([], {
      instanceId: "grok-Ga",
      stateDir,
    });
    expect(lowerVariant.GROK_HOME?.toLowerCase()).not.toBe(upperVariant.GROK_HOME?.toLowerCase());
    const apiKey = { name: "XAI_API_KEY", value: "instance-key", sensitive: true };
    const environment = yield* mergeGrokInstanceEnvironment([apiKey], defaults);
    expect(usesGrokApiKey(environment)).toBe(true);
    expect(environment.XAI_API_KEY).toBe("instance-key");
    expect(environment.GROK_HOME).toBe(
      path.join(stateDir, "providers", "grok", Buffer.from("grok", "utf8").toString("hex")),
    );
    const configured = yield* mergeGrokInstanceEnvironment(
      [apiKey, { name: "grok_home", value: "explicit-home", sensitive: false }],
      { ...defaults, instanceId: "other" },
    ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
    expect(configured.GROK_HOME).toBe("explicit-home");
  }).pipe(
    Effect.provideService(HostProcess.Environment, {
      XAI_API_KEY: "ambient-key",
      GROK_HOME: "workstation-home",
    }),
    Effect.provide(NodeServices.layer),
  ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "authenticates with the configured API key before opening an ACP session",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const requestLogPath = path.join(cwd, "requests.ndjson");
      const agentPath = yield* path.fromFileUrl(
        new URL("./testFixtures/grok-model-selection-agent.mjs", import.meta.url),
      );
      const binaryPath = writeFakeCli({
        directory: cwd,
        name: "grok",
        source: execScriptSource({ scriptPath: agentPath }),
      });
      const runtime = yield* makeGrokAcpRuntime({
        grokSettings: { binaryPath, customModels: [] },
        cwd,
        clientInfo: { name: "grok-test", version: "0.0.0" },
        environment: {
          HOME: cwd,
          GROK_HOME: cwd,
          XAI_API_KEY: "test-key",
          HOBOTNICA_ACP_REQUEST_LOG_PATH: requestLogPath,
        },
      });
      yield* runtime.start();
      const requests = (yield* fs.readFileString(requestLogPath))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown);
      expect(requests.slice(0, 3)).toEqual([
        expect.objectContaining({ method: "initialize" }),
        expect.objectContaining({ method: "authenticate", params: { methodId: "xai.api_key" } }),
        expect.objectContaining({ method: "session/new" }),
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeServices.layer, SecureRandom.layerWebCrypto)),
    ),
);

it.effect("collects sensitive instance variables and the API key as literal secrets", () =>
  Effect.sync(() => {
    expect(
      grokSensitiveValues(
        [
          { name: "PROXY_PASSWORD", value: "proxy-secret", sensitive: true },
          { name: "GROK_HOME", value: "/srv/grok", sensitive: false },
        ],
        { XAI_API_KEY: "plain-shaped-key", PATH: "/usr/bin" },
      ),
    ).toEqual(["proxy-secret", "plain-shaped-key"]);
  }),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "redacts the API key from a crashed agent's stderr",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const binaryPath = writeFakeCli({
        directory: cwd,
        name: "grok",
        source:
          "process.stdin.once('data', () => process.stderr.write(`401 Unauthorized: key ${process.env.XAI_API_KEY}\\n`, () => process.exit(1)));",
      });
      const runtime = yield* makeGrokAcpRuntime({
        grokSettings: { binaryPath, customModels: [] },
        cwd,
        clientInfo: { name: "grok-test", version: "0.0.0" },
        environment: { HOME: cwd, GROK_HOME: cwd, XAI_API_KEY: "plain-shaped-key" },
      });
      const error = yield* Effect.flip(runtime.start());
      expect(error).toMatchObject({
        _tag: "AcpProcessExitedError",
        stderr: "401 Unauthorized: key [redacted]",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeServices.layer, SecureRandom.layerWebCrypto)),
    ),
);

describe("applyGrokAcpModelSelection", () => {
  const makeRecordingRuntime = (failure?: EffectAcpErrors.AcpError) => {
    const modelCalls: Array<{
      modelId: string;
      meta?: { readonly [key: string]: unknown } | null;
    }> = [];
    const runtime = {
      setSessionModel: (modelId: string, meta?: { readonly [key: string]: unknown } | null) =>
        Effect.gen(function* () {
          modelCalls.push(meta === undefined ? { modelId } : { modelId, meta });
          if (failure) return yield* failure;
          return {};
        }),
    };
    return { runtime, modelCalls };
  };

  it.effect("calls session/set_model when the requested model differs from current", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      const result = yield* applyGrokAcpModelSelection({
        runtime,
        currentModelId: "grok-build",
        requestedModelId: "grok-mock-alt",
        mapError: (cause) => cause.message,
      });
      expect(modelCalls).toEqual([{ modelId: "grok-mock-alt" }]);
      expect(result).toBe("grok-mock-alt");
    }),
  );

  it.effect("applies reasoning effort through session/set_model metadata", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      const result = yield* applyGrokAcpModelSelection({
        runtime,
        currentModelId: "grok-4.6",
        currentReasoningEffort: "high",
        requestedModelId: "grok-4.6",
        requestedReasoningEffort: "xhigh",
        mapError: (cause) => cause.message,
      });
      expect(modelCalls).toEqual([{ modelId: "grok-4.6", meta: { reasoningEffort: "xhigh" } }]);
      expect(result).toBe("grok-4.6");
    }),
  );

  it.effect("drops malformed effort metadata instead of sending it", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      yield* applyGrokAcpModelSelection({
        runtime,
        currentModelId: "grok-4.6",
        currentReasoningEffort: "high",
        requestedModelId: "grok-4.6",
        requestedReasoningEffort: "not a token",
        mapError: (cause) => cause.message,
      });
      expect(modelCalls).toEqual([{ modelId: "grok-4.6" }]);
    }),
  );

  it.effect("skips set_model when requested matches current", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      const result = yield* applyGrokAcpModelSelection({
        runtime,
        currentModelId: "grok-build",
        requestedModelId: resolveGrokAcpBaseModelId("Default"),
        mapError: (cause) => cause.message,
      });
      expect(modelCalls).toEqual([]);
      expect(result).toBe("grok-build");
    }),
  );

  it.effect("keeps the session's current model when Default is requested", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      const result = yield* applyGrokAcpModelSelection({
        runtime,
        currentModelId: "grok-4.6",
        requestedModelId: resolveGrokAcpBaseModelId("Default"),
        availableModelIds: ["grok-build", "grok-4.6"],
        mapError: (cause) => cause.message,
      });
      expect(modelCalls).toEqual([]);
      expect(result).toBe("grok-4.6");
    }),
  );

  it.effect("switches back to an explicitly advertised grok-build model", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      const result = yield* applyGrokAcpModelSelection({
        runtime,
        currentModelId: "grok-4.6",
        requestedModelId: "grok-build",
        availableModelIds: ["grok-build", "grok-4.6"],
        mapError: (cause) => cause.message,
      });
      expect(modelCalls).toEqual([{ modelId: "grok-build" }]);
      expect(result).toBe("grok-build");
    }),
  );

  it.effect("applies reasoning to the current model when the product slug is requested", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      const result = yield* applyGrokAcpModelSelection({
        runtime,
        currentModelId: "grok-4.6",
        currentReasoningEffort: "high",
        requestedModelId: "grok-build",
        requestedReasoningEffort: "xhigh",
        mapError: (cause) => cause.message,
      });
      expect(modelCalls).toEqual([{ modelId: "grok-4.6", meta: { reasoningEffort: "xhigh" } }]);
      expect(result).toBe("grok-4.6");
    }),
  );
});

describe("resolveGrokBinary", () => {
  const withExecutables = <E>(
    test: (input: {
      pathBinary: string;
      grokHomeBinary: string;
      homeBinary: string;
      environment: NodeJS.ProcessEnv;
    }) => Effect.Effect<void, E, FileSystem.FileSystem | Path.Path>,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const home = path.join(root, "home");
      const grokHome = path.join(root, "install");
      const pathDir = path.join(root, "path");
      const filename = (yield* HostProcess.isWindows) ? "grok.exe" : "grok";
      const pathBinary = path.join(pathDir, filename);
      const grokHomeBinary = path.join(grokHome, "bin", filename);
      const homeBinary = path.join(home, ".grok", "bin", filename);
      for (const binary of [pathBinary, grokHomeBinary, homeBinary]) {
        yield* fs.makeDirectory(path.dirname(binary), { recursive: true });
        yield* fs.writeFileString(binary, "");
        yield* fs.chmod(binary, 0o755);
      }
      yield* test({
        pathBinary,
        grokHomeBinary,
        homeBinary,
        environment: { PATH: pathDir, HOME: home, GROK_HOME: grokHome },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

  it.effect("keeps an explicit binary path even when a default is available", () =>
    withExecutables(({ homeBinary, environment }) =>
      Effect.gen(function* () {
        expect(yield* resolveGrokBinary(homeBinary, environment)).toBe(homeBinary);
      }),
    ),
  );

  it.effect(
    "expands a configured home path and resolves relative paths from the trusted base",
    () =>
      withExecutables(({ environment }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const baseCwd = path.join(environment.HOME!, "server");
          expect(yield* resolveGrokBinary("  ~/custom/grok  ", environment, baseCwd)).toBe(
            path.join(environment.HOME!, "custom", "grok"),
          );
          expect(yield* resolveGrokBinary("~\\custom/grok", environment, baseCwd)).toBe(
            path.join(environment.HOME!, "custom", "grok"),
          );
          expect(yield* resolveGrokBinary("./bin/grok", environment, baseCwd)).toBe(
            path.join(baseCwd, "bin", "grok"),
          );
        }),
      ),
  );

  it.effect("prefers PATH over GROK_HOME and HOME", () =>
    withExecutables(({ pathBinary, environment }) =>
      Effect.gen(function* () {
        expect(yield* resolveGrokBinary("grok", environment)).toBe(pathBinary);
      }),
    ),
  );

  it.effect("looks under GROK_HOME when PATH has no Grok", () =>
    withExecutables(({ grokHomeBinary, environment }) =>
      Effect.gen(function* () {
        expect(yield* resolveGrokBinary(undefined, { ...environment, PATH: "" })).toBe(
          grokHomeBinary,
        );
      }),
    ),
  );

  it.effect(
    "falls back to HOME when GROK_HOME points to a directory instead of an executable",
    () =>
      withExecutables(({ grokHomeBinary, homeBinary, environment }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(grokHomeBinary);
          yield* fs.makeDirectory(grokHomeBinary);
          expect(yield* resolveGrokBinary("", { ...environment, PATH: "" })).toBe(homeBinary);
        }),
      ),
  );

  it.effect("uses the host home when the resolved environment has no HOME", () =>
    withExecutables(({ homeBinary, environment }) =>
      Effect.gen(function* () {
        expect(yield* resolveGrokBinary("grok", { PATH: "" })).toBe(homeBinary);
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, environment.HOME!)),
    ),
  );

  it.effect(
    "keeps locating the workstation GROK_HOME binary when the instance home is isolated",
    () =>
      withExecutables(({ grokHomeBinary, homeBinary, environment }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.remove(homeBinary);
          const isolatedHome = path.join(environment.HOME!, "isolated-grok-home");
          expect(
            yield* resolveGrokBinary(undefined, {
              PATH: "",
              HOME: environment.HOME,
              GROK_HOME: isolatedHome,
            }),
          ).toBe(grokHomeBinary);
        }).pipe(
          Effect.provideService(HostProcess.Environment, { GROK_HOME: environment.GROK_HOME }),
        ),
      ),
  );
});
