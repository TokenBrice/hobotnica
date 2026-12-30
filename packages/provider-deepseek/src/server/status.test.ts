import { assert, it } from "@effect/vitest";
import type { ProviderCatalog } from "@hobotnica/provider-core/server/ModelCatalog";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Wire from "effect-acp/compat";
import { DeepSeekDriver } from "./driver.ts";
import {
  deepSeekLiveModels,
  deepSeekOfflineModels,
  deepSeekSnapshot,
  probeDeepSeek,
} from "./status.ts";

const route = (provider: string, slug: string) => JSON.stringify([provider, slug]);

it("omits deepseek-v4-pro from offline and live DeepSeek model lists", () => {
  const catalog: ProviderCatalog = {
    defaultChatModel: "deepseek-flash",
    models: [
      {
        slug: "deepseek-flash",
        name: "DeepSeek Flash",
        status: "current",
        capabilities: null,
        adapter: undefined,
        profileAdapter: undefined,
      },
      {
        slug: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        status: "current",
        capabilities: null,
        adapter: undefined,
        profileAdapter: undefined,
      },
    ],
  };

  const offline = deepSeekOfflineModels(catalog);
  assert.deepEqual(
    offline.map(({ slug }) => slug),
    ["deepseek-flash"],
  );

  const options: ReadonlyArray<Wire.SessionConfigOption> = [
    {
      id: "model",
      name: "Model",
      type: "select",
      category: "model",
      currentValue: route("deepseek-official", "deepseek-flash"),
      options: [
        {
          groupId: "deepseek-official",
          name: "DeepSeek",
          options: [
            { value: route("deepseek-official", "deepseek-flash"), name: "DeepSeek-V4.1-Flash" },
            { value: route("deepseek-official", "deepseek-v4-pro"), name: "DeepSeek-V4-Pro" },
          ],
        },
        {
          groupId: "deepseek-account",
          name: "DeepSeek Account",
          options: [
            { value: route("deepseek-account", "deepseek-v4-pro"), name: "DeepSeek-V4-Pro" },
            { value: route("deepseek-account", "deepseek-flash"), name: "DeepSeek-V4.1-Flash" },
          ],
        },
      ],
    },
  ];

  const live = deepSeekLiveModels(options, offline, offline);
  assert.deepEqual(
    live.map(({ slug }) => slug),
    ["deepseek-flash", route("deepseek-account", "deepseek-flash")],
  );
});

it("keeps exactly one default as live DeepSeek lists change", () => {
  const model = (slug: string, isDefault = false) => ({
    slug,
    name: slug,
    isCustom: false,
    ...(isDefault ? { isDefault } : {}),
    capabilities: null,
  });
  const options = (
    currentValue: string,
    ...values: ReadonlyArray<string>
  ): ReadonlyArray<Wire.SessionConfigOption> => [
    {
      id: "model",
      name: "Model",
      type: "select",
      category: "model",
      currentValue,
      options: values.map((value) => ({ value, name: value || "Provider default" })),
    },
  ];
  const defaults = (models: ReturnType<typeof deepSeekLiveModels>) =>
    models.filter(({ isDefault }) => isDefault).map(({ slug }) => slug);
  const offline = [model("deepseek-flash", true), model("other")];

  // The bundled default wins over DSH's own default entry and the session's model.
  const listed = deepSeekLiveModels(
    options("other", "", "other", "deepseek-flash"),
    offline,
    offline,
  );
  assert.deepEqual(defaults(listed), ["deepseek-flash"]);
  assert.deepEqual(defaults(deepSeekLiveModels(options("other", "", "other"), listed, offline)), [
    "default",
  ]);

  // Without either, the first live default survives later model switches.
  const custom = deepSeekLiveModels(options("a", "a", "b"), offline, offline);
  assert.deepEqual(defaults(custom), ["a"]);
  assert.deepEqual(defaults(deepSeekLiveModels(options("b", "a", "b"), custom, offline)), ["a"]);
  assert.deepEqual(defaults(deepSeekLiveModels(options("b", "b", "c"), custom, offline)), ["b"]);
});

it.effect("omits deepseek-v4-pro from snapshots even when listed as a custom model", () =>
  Effect.gen(function* () {
    const snapshot = yield* deepSeekSnapshot(
      {
        ...DeepSeekDriver.defaultConfig(),
        enabled: true,
        customModels: [
          "deepseek-v4-pro",
          { slug: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
          route("deepseek-official", "deepseek-v4-pro"),
          "custom-model",
        ],
      },
      [
        {
          slug: "deepseek-flash",
          name: "DeepSeek Flash",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
        {
          slug: "deepseek-v4-pro",
          name: "DeepSeek V4 Pro",
          isCustom: false,
          capabilities: null,
        },
      ],
    );
    assert.deepEqual(
      snapshot.models.map(({ slug }) => slug),
      ["deepseek-flash", "custom-model"],
    );
  }),
);

it.effect("probes a Windows .cmd shim through the shell", () =>
  Effect.gen(function* () {
    const spawned: Array<ChildProcess.Command> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        spawned.push(command);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode("dsh 1.2.3\n")),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    const probe = yield* probeDeepSeek("C:\\tools\\dsh.cmd", "C:\\work", {
      DEEPSEEK_API_KEY: "key",
      PATH: "C:\\tools",
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Platform, "win32"),
    );
    assert.equal(probe.version, "1.2.3");
    const [command] = spawned;
    assert.isTrue(command?._tag === "StandardCommand" && command.options.shell === true);
  }),
);
