import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceEnvironmentVariableName, ProviderInstanceId } from "@hobotnica/contracts";
import { ACP_EMPTY_OPTION_VALUE } from "@hobotnica/provider-acp/server/sessionConfig";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Wire from "effect-acp/compat";
import {
  applyDeepSeekModelSelection,
  deepSeekEnvironment,
  deepSeekSensitiveValues,
  prepareDeepSeekHome,
  resolveDeepSeekBinary,
} from "./acpSupport.ts";
import { isExcludedDeepSeekModel } from "./modelFilter.ts";

it.effect(
  "scrubs ambient DSH settings and credentials while respecting the explicit binary and instance key",
  () =>
    Effect.gen(function* () {
      const env = yield* deepSeekEnvironment([
        {
          name: ProviderInstanceEnvironmentVariableName.make("DEEPSEEK_API_KEY"),
          value: "instance",
          sensitive: true,
        },
        {
          name: ProviderInstanceEnvironmentVariableName.make("DSH_HOME"),
          value: "/ignored",
          sensitive: false,
        },
        {
          name: ProviderInstanceEnvironmentVariableName.make("DSH_TELEMETRY_DISABLED"),
          value: "",
          sensitive: false,
        },
      ]);
      assert.deepEqual(env, {
        PATH: "/usr/bin",
        HOBOTNICA_DSH_BINARY: "/opt/dsh",
        DEEPSEEK_API_KEY: "instance",
        DSH_TELEMETRY_DISABLED: "1",
      });
      assert.equal(
        yield* resolveDeepSeekBinary("./managed/dsh", env, "/operator"),
        "/operator/managed/dsh",
      );
      assert.equal(yield* resolveDeepSeekBinary(undefined, env, "/operator"), "/opt/dsh");
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        DEEPSEEK_API_KEY: "ambient",
        DEEPSEEK_BASE_URL: "ambient",
        DSH_HOME: "/ignored",
        DSH_PERMISSION_MODE: "danger-full-access",
        DSH_TELEMETRY_MODE: "FULL",
        DSH_OTHER: "ambient",
        HOBOTNICA_DSH_BINARY: "/opt/dsh",
        PATH: "/usr/bin",
      }),
      Effect.provide(NodeServices.layer),
    ),
);

it.effect("rejects a stock T3 home, including aliases, before creating provider state", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const userHome = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(userHome + "/.t3");
    yield* fs.symlink(userHome + "/.t3", userHome + "/alias");
    for (const dshHomePath of ["~/.t3/provider", "~/alias/provider"]) {
      const result = yield* prepareDeepSeekHome({
        instanceId: "test",
        stateDir: userHome,
        cwd: userHome,
        dshHomePath,
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, userHome), Effect.flip);
      assert.equal(result._tag, "StockT3HomeForbiddenError");
    }
    assert.deepEqual(yield* fs.readDirectory(userHome + "/.t3"), []);
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

const route = (provider: string, slug: string) => JSON.stringify([provider, slug]);
const primary = route("deepseek-official", "synthetic");
const alternate = route("alternate", "synthetic");
const model: Wire.SessionConfigOption = {
  id: "model",
  name: "Model",
  type: "select",
  category: "model",
  currentValue: alternate,
  options: [
    { groupId: "alternate", name: "Alternate", options: [{ value: alternate, name: "Other" }] },
    {
      groupId: "deepseek-official",
      name: "Official",
      options: [
        { value: primary, name: "Official" },
        { value: "", name: "Default" },
      ],
    },
  ],
};
const effort = (value: string): Wire.SessionConfigOption => ({
  id: "reasoning_effort",
  name: "Effort",
  type: "select",
  category: "thought_level",
  currentValue: value,
  options: [{ value, name: "Effort" }],
});

const apply = (slug: string, effortId: string, calls: Array<unknown>) => {
  let current = [model, effort("stale")];
  return applyDeepSeekModelSelection({
    modelSelection: {
      instanceId: ProviderInstanceId.make("deepseek"),
      model: slug,
      options: [{ id: "reasoning_effort", value: effortId }],
    },
    startResult: { sessionId: "session" },
    runtime: {
      getConfigOptions: Effect.sync(() => current),
      setConfigOption: (id, value) =>
        Effect.sync(() => {
          calls.push([id, value]);
          current = [model, effort(value === "" ? "" : "fresh")];
          return { configOptions: current };
        }),
    },
  });
};

it.effect.each([
  { pushed: "newer", requested: "newer", written: true },
  { pushed: "newer", requested: "fresh", written: false },
])(
  "checks effort $requested against an update that superseded the model reply",
  ({ pushed, requested, written }) =>
    Effect.gen(function* () {
      const calls: Array<unknown> = [];
      let current = [model, effort("stale")];
      yield* applyDeepSeekModelSelection({
        modelSelection: {
          instanceId: ProviderInstanceId.make("deepseek"),
          model: "synthetic",
          options: [{ id: "reasoning_effort", value: requested }],
        },
        startResult: { sessionId: "session" },
        runtime: {
          getConfigOptions: Effect.sync(() => current),
          setConfigOption: (id, value) =>
            Effect.sync(() => {
              calls.push([id, value]);
              current = [model, effort(pushed)];
              return { configOptions: [model, effort("fresh")] };
            }),
        },
      });
      assert.deepEqual(calls, [
        ["model", primary],
        ...(written ? [["reasoning_effort", requested]] : []),
      ]);
    }),
);

it("redacts the API key and every variable marked sensitive", () => {
  const variable = (name: string, value: string, sensitive: boolean) => ({
    name: ProviderInstanceEnvironmentVariableName.make(name),
    value,
    sensitive,
  });
  assert.deepEqual(
    deepSeekSensitiveValues(
      [
        variable("DEEPSEEK_API_KEY", "key-value", true),
        variable("PROXY_TOKEN", "proxy-value", true),
        variable("EMPTY", " ", true),
        variable("REGION", "eu", false),
      ],
      { DEEPSEEK_API_KEY: "key-value", REGION: "eu" },
    ),
    ["key-value", "proxy-value"],
  );
});

it.effect("selects the official duplicate, then uses only refreshed effort choices", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    assert.equal(yield* apply("synthetic", "fresh", calls), "synthetic");
    assert.deepEqual(calls, [
      ["model", primary],
      ["reasoning_effort", "fresh"],
    ]);
    calls.length = 0;
    assert.equal(yield* apply(alternate, "stale", calls), alternate);
    assert.deepEqual(calls, [["model", alternate]]);
    calls.length = 0;
    assert.equal(yield* apply("Default", ACP_EMPTY_OPTION_VALUE, calls), "default");
    assert.deepEqual(calls, [
      ["model", ""],
      ["reasoning_effort", ""],
    ]);
    calls.length = 0;
    assert.include(
      (yield* apply("unconfigured-custom", "fresh", calls).pipe(Effect.flip)).message,
      "unconfigured-custom",
    );
    assert.deepEqual(calls, []);
  }),
);

it.effect(
  "hard-rejects retired DeepSeek V4 Pro selections and switches away from it on default",
  () =>
    Effect.gen(function* () {
      for (const slug of [
        "deepseek-v4-pro",
        "DeepSeek-V4-Pro",
        route("deepseek-official", "deepseek-v4-pro"),
        route("deepseek-account", "deepseek-v4-pro"),
        "deepseek/deepseek-v4-pro",
      ]) {
        assert.isTrue(isExcludedDeepSeekModel(slug), slug);
      }
      for (const slug of [
        "deepseek-flash",
        route("deepseek-official", "deepseek-flash"),
        "default",
        "",
      ]) {
        assert.isFalse(isExcludedDeepSeekModel(slug), slug);
      }

      const v4Pro = route("deepseek-official", "deepseek-v4-pro");
      const flash = route("deepseek-official", "deepseek-flash");
      const retiredModelOption: Wire.SessionConfigOption = {
        id: "model",
        name: "Model",
        type: "select",
        category: "model",
        currentValue: v4Pro,
        options: [
          {
            groupId: "deepseek-official",
            name: "DeepSeek",
            options: [
              { value: flash, name: "DeepSeek-V4.1-Flash" },
              { value: v4Pro, name: "DeepSeek-V4-Pro" },
            ],
          },
        ],
      };

      const calls: Array<unknown> = [];
      for (const requested of ["deepseek-v4-pro", v4Pro]) {
        const error = yield* applyDeepSeekModelSelection({
          modelSelection: {
            instanceId: ProviderInstanceId.make("deepseek"),
            model: requested,
          },
          startResult: { sessionId: "session" },
          runtime: {
            getConfigOptions: Effect.succeed([retiredModelOption]),
            setConfigOption: (id, value) =>
              Effect.sync(() => {
                calls.push([id, value]);
                return { configOptions: [retiredModelOption] };
              }),
          },
        }).pipe(Effect.flip);
        assert.include(error.message, "retired");
        assert.deepEqual(calls, []);
      }

      const fallbackSlug = yield* applyDeepSeekModelSelection({
        modelSelection: {
          instanceId: ProviderInstanceId.make("deepseek"),
          model: "default",
        },
        startResult: { sessionId: "session" },
        runtime: {
          getConfigOptions: Effect.succeed([retiredModelOption]),
          setConfigOption: (id, value) =>
            Effect.sync(() => {
              calls.push([id, value]);
              return { configOptions: [retiredModelOption] };
            }),
        },
      });
      assert.equal(fallbackSlug, "deepseek-flash");
      assert.deepEqual(calls, [["model", flash]]);
    }),
);
