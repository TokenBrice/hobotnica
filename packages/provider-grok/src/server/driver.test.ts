import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import * as TestProviderHost from "@hobotnica/provider-testing/TestProviderHost";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { GrokDriver } from "../server.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  SecureRandom.layerWebCrypto,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer({ runBackgroundWork: false }).pipe(Layer.provide(NodeServices.layer)),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
);
const instanceId = ProviderInstanceId.make("grok-test");
const defaultConfig = GrokDriver.defaultConfig();

it.effect("starts disabled with manual-only maintenance and no text generation", () =>
  Effect.gen(function* () {
    const instance = yield* GrokDriver.create({
      instanceId,
      displayName: undefined,
      enabled: defaultConfig.enabled,
      config: defaultConfig,
      environment: [],
    });
    expect(yield* instance.snapshot.getSnapshot).toMatchObject({
      instanceId,
      status: "disabled",
      supportsTextGeneration: false,
      skills: [],
    });
    expect(yield* instance.snapshot.resolveMaintenance()).toMatchObject({
      packageName: null,
      update: null,
    });
    const { cwd } = (yield* ProviderHost.ProviderHost).paths;
    const failure = yield* instance.textGeneration
      .generateThreadTitle({
        cwd,
        message: "Hello",
        modelSelection: { instanceId, model: "grok-build" },
      })
      .pipe(Effect.flip);
    expect(failure).toMatchObject({
      _tag: "TextGenerationError",
      operation: "generateThreadTitle",
      detail: "Grok does not support background text generation.",
    });
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("does not retry status probes on the background interval", () =>
  Effect.gen(function* () {
    const host = yield* ProviderHost.ProviderHost;
    let spawnCount = 0;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.sync(() => {
        spawnCount += 1;
      }).pipe(
        Effect.andThen(PlatformError.badArgument({ module: "ChildProcess", method: "spawn" })),
      ),
    );
    const instance = yield* GrokDriver.create({
      instanceId,
      displayName: undefined,
      enabled: true,
      config: { ...defaultConfig, binaryPath: "./missing-grok" },
      environment: [],
    }).pipe(
      Effect.provideService(ProviderHost.ProviderHost, {
        ...host,
        awaitServerReady: Effect.never,
        shouldRunBackgroundWork: () => Effect.succeed(true),
      }),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    expect((yield* instance.snapshot.refresh).status).toBe("error");
    expect(spawnCount).toBe(1);
    yield* TestClock.adjust(DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL);
    expect(spawnCount).toBe(1);
    yield* instance.snapshot.refresh;
    expect(spawnCount).toBe(2);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "passively probes the HOME installation and retries model listing once after token refresh",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const bin = path.join(home, ".grok", "bin");
      const executable = path.join(bin, "grok");
      const fixture = yield* path.fromFileUrl(
        new URL("./testFixtures/grok-model-selection-agent.mjs", import.meta.url),
      );
      const cliLog = path.join(home, "cli.log");
      const acpLog = path.join(home, "acp.ndjson");
      yield* fs.makeDirectory(bin, { recursive: true });
      yield* fs.writeFileString(
        executable,
        `#!/bin/sh
printf '%s %s %s %s\\n' "$*" "$GROK_DISABLE_AUTOUPDATER" "$MISE_OFFLINE" "$GROK_HOME" >> "$HOBOTNICA_CLI_LOG"
case "$1" in
  --version) printf 'grok 1.2.3\\n' ;;
  models)
    if [ -f "$HOME/refreshed" ]; then
      printf 'You are logged in\\n- grok-cli-fallback (default)\\n'
    else
      : > "$HOME/refreshed"
      printf 'Not logged in\\n'
    fi ;;
  agent|--permission-mode) exec "$HOBOTNICA_NODE" "$HOBOTNICA_GROK_FIXTURE" ;;
  *) exit 1 ;;
esac
`,
      );
      yield* fs.chmod(executable, 0o755);
      const host = yield* ProviderHost.ProviderHost;
      const grokHome = path.join(
        host.paths.stateDir,
        "providers",
        "grok",
        Buffer.from(instanceId).toString("hex"),
      );
      const instance = yield* GrokDriver.create({
        instanceId,
        displayName: "Grok test",
        enabled: true,
        config: defaultConfig,
        environment: Object.entries({
          HOME: home,
          PATH: "",
          MISE_OFFLINE: "0",
          GROK_DISABLE_AUTOUPDATER: "0",
          HOBOTNICA_NODE: yield* HostProcess.ExecutablePath,
          HOBOTNICA_GROK_FIXTURE: fixture,
          HOBOTNICA_GROK_REQUIRE_AUTH: "1",
          HOBOTNICA_CLI_LOG: cliLog,
          HOBOTNICA_ACP_REQUEST_LOG_PATH: acpLog,
        }).map(([name, value]) => ({ name, value, sensitive: false })),
      }).pipe(
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          awaitServerReady: Effect.never,
        }),
        Effect.provideService(HostProcess.Environment, { XAI_API_KEY: "ambient-credential" }),
      );
      expect(yield* instance.snapshot.getSnapshot).toMatchObject({
        status: "warning",
        supportsTextGeneration: false,
      });

      const snapshot = yield* instance.snapshot.refresh;
      expect(snapshot).toMatchObject({
        displayName: "Grok test",
        status: "ready",
        installed: true,
        version: "1.2.3",
        auth: { status: "authenticated", type: "cached_token" },
        supportsTextGeneration: false,
        skills: [],
      });
      expect(snapshot.usageLimits).toBeUndefined();
      expect(snapshot.models.map(({ slug }) => slug)).toEqual(["grok-4.6", "grok-4.6-fast"]);
      expect(snapshot.models[0]).toMatchObject({
        isDefault: true,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              currentValue: "xhigh",
              options: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
            },
          ],
        },
      });
      expect(snapshot.slashCommands.map(({ name }) => name)).toEqual(["compact", "review"]);
      expect((yield* fs.readFileString(cliLog)).trim().split("\n")).toEqual([
        `--version 1 1 ${grokHome}`,
        `models 1 1 ${grokHome}`,
        `models 1 1 ${grokHome}`,
        `agent stdio 1 1 ${grokHome}`,
      ]);
      const requests = (yield* fs.readFileString(acpLog))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown);
      expect(requests).toEqual([
        expect.objectContaining({
          method: "initialize",
          params: expect.objectContaining({ _meta: { clientType: "extension" } }),
        }),
      ]);

      yield* instance.orchestrationAdapter.openSession({
        threadId: ThreadId.make("grok-fallback-test"),
        providerSessionId: ProviderSessionId.make("grok-fallback-session"),
        modelSelection: { instanceId, model: "grok-build" },
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          cwd: home,
          runtimeMode: "approval-required",
          interactionMode: "default",
        }),
      });
      const launchLine = (yield* fs.readFileString(cliLog)).trim().split("\n").at(-1);
      expect(launchLine).toBe(`--permission-mode default agent stdio 0 0 ${grokHome}`);
      const sessionRequests = (yield* fs.readFileString(acpLog))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown);
      expect(sessionRequests).toContainEqual(
        expect.objectContaining({
          method: "authenticate",
          params: { methodId: "cached_token" },
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
