import * as NodeServices from "@effect/platform-node/NodeServices";
import { CodexSettings } from "@hobotnica/contracts";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as CodexErrors from "effect-codex-app-server/errors";

import {
  applyPreferredCodexDefaultModel,
  checkCodexProviderStatus,
  codexCustomEndpoint,
  codexRoutesSpendNativeQuota,
  makeCodexSkillsProbe,
  makeCodexAppServerHelper,
  probeCodexUsageLimits,
  shouldRefreshCodexProviderOnInterval,
  makePendingCodexProvider,
  mapCodexModelCapabilities,
} from "./CodexProvider.ts";

const decodeCodexSettings = Schema.decodeEffect(CodexSettings);

it.effect("reports a model refresh error when the entire Codex probe times out", () =>
  Effect.gen(function* () {
    const probeStarted = yield* Deferred.make<number>();
    const probe = yield* checkCodexProviderStatus(
      yield* decodeCodexSettings({}),
      ({ probeTimeoutMs }) =>
        Deferred.succeed(probeStarted, probeTimeoutMs).pipe(Effect.andThen(Effect.never)),
      {},
    ).pipe(Effect.forkScoped);
    yield* TestClock.adjust(yield* Deferred.await(probeStarted));
    const snapshot = yield* Fiber.join(probe);
    assert.isEmpty(snapshot.models);
    assert.isString(snapshot.modelRefreshError);
  }).pipe(Effect.provide(NodeServices.layer)),
);

function makeFakeCodexAppServers(
  account: unknown = { type: "chatgpt", email: "a@example.test", planType: "pro" },
) {
  const helpers: Array<{
    readonly codexHome: unknown;
    readonly crash: Effect.Effect<void>;
    readonly requests: Array<unknown>;
    closed: boolean;
  }> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const crash = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1)).pipe(
        Effect.andThen(Queue.end(output)),
        Effect.asVoid,
      );
      const helper = {
        codexHome: command._tag === "StandardCommand" ? command.options.env?.CODEX_HOME : undefined,
        crash,
        requests: [] as Array<unknown>,
        closed: false,
      };
      helpers.push(helper);
      yield* Effect.addFinalizer(() => Effect.sync(() => (helper.closed = true)));
      const respond = (id: unknown, result: unknown) =>
        Queue.offer(output, new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_000 + helpers.length),
        exitCode: Deferred.await(exited),
        exitStatus: Effect.map(Deferred.await(exited), (code) => ({
          _tag: "Exited" as const,
          code,
        })),
        isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
        kill: () => crash,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
              .split("\n")
              .filter(Boolean),
            (line) => {
              const frame = JSON.parse(line) as {
                readonly id?: number;
                readonly method: string;
                readonly params?: { readonly cwds: ReadonlyArray<string> };
              };
              if (frame.id === undefined) return Effect.void;
              if (frame.method === "initialize") {
                return respond(frame.id, {
                  codexHome: "/codex-home",
                  platformFamily: "unix",
                  platformOs: "linux",
                  userAgent: "codex/0.0.0",
                });
              }
              if (frame.method !== "skills/list") helper.requests.push(frame.method);
              if (frame.method === "account/read")
                return respond(frame.id, {
                  account,
                  requiresOpenaiAuth: true,
                });
              if (frame.method === "config/read")
                return respond(frame.id, { config: {}, origins: {} });
              if (frame.method === "account/rateLimits/read")
                return respond(frame.id, {
                  accountId: "workspace",
                  rateLimits: {
                    planType: "pro",
                    primary: { usedPercent: 37, windowDurationMins: 300 },
                  },
                });
              helper.requests.push(frame.params);
              return respond(frame.id, {
                data: (frame.params?.cwds ?? []).map((cwd) => ({
                  cwd,
                  errors: [],
                  skills: [
                    {
                      name: `skill-in-${cwd}`,
                      path: `${cwd}/SKILL.md`,
                      enabled: true,
                      description: "",
                      scope: "repo",
                    },
                  ],
                })),
              });
            },
            { discard: true },
          ),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { helpers, spawner };
}

it.effect.each(["managed", "native"])(
  "keeps the %s environment through the Codex version fallback",
  (mode) =>
    Effect.gen(function* () {
      const { helpers, spawner } = makeFakeCodexAppServers();
      const probes: string[] = [];
      const host = yield* HostProcess.Environment;
      const environment =
        mode === "managed" ? { PATH: host.PATH } : { ...host, OPENAI_API_KEY: "configured" };
      const failingSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("unexpected pipeline");
          const handle = yield* spawner.spawn(command);
          probes.push(command.args.includes("--version") ? "version" : "app-server");
          assert.isFalse(command.options.extendEnv);
          assert.strictEqual(command.options.env?.PATH, host.PATH);
          assert.strictEqual(
            command.options.env?.OPENAI_API_KEY,
            mode === "managed" ? undefined : "configured",
          );
          assert.strictEqual(command.options.env?.MISE_OFFLINE, "1");
          yield* helpers.at(-1)!.crash;
          return handle;
        }),
      );
      yield* checkCodexProviderStatus(
        yield* decodeCodexSettings({}),
        undefined,
        environment,
        mode === "managed" ? { status: "authenticated" } : undefined,
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failingSpawner));
      assert.deepStrictEqual(probes, ["app-server", "version"]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  {
    stop: "its owner closes",
    end: (owner: Scope.Closeable) => Scope.close(owner, Exit.void),
  },
  {
    stop: "the grace period ends",
    end: () => TestClock.adjust("1 minute"),
  },
])("lets a probed Codex finish startup work until $stop", ({ end }) =>
  Effect.gen(function* () {
    const { helpers, spawner } = makeFakeCodexAppServers(null);
    const encoder = new TextEncoder();
    // Another member of Codex's process group, such as git, is still running.
    const busySpawner = ChildProcessSpawner.make((command) =>
      command._tag === "StandardCommand" && command.command === "pgrep"
        ? Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(900_000_100),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(0),
              }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(encoder.encode("900000001\n900000050\n")),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          )
        : spawner.spawn(command),
    );
    const owner = yield* Scope.make();
    const snapshot = yield* checkCodexProviderStatus(
      yield* decodeCodexSettings({}),
      undefined,
      {},
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, busySpawner),
      Scope.provide(owner),
    );
    assert.strictEqual(snapshot.auth.status, "unauthenticated");
    assert.isFalse(helpers[0]?.closed);
    yield* end(owner);
    assert.isTrue(helpers[0]?.closed);
    yield* Scope.close(owner, Exit.void);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("uses only account, config and rate limits on a warm Codex helper", () =>
  Effect.gen(function* () {
    const { helpers, spawner } = makeFakeCodexAppServers();
    const helper = yield* makeCodexAppServerHelper().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const codexSettings = yield* decodeCodexSettings({});
    const probe = probeCodexUsageLimits({ helper, codexSettings, environment: {} });
    const result = yield* probe;
    assert.isDefined(result);
    assert.isTrue(
      result !== undefined &&
        "usageLimits" in result &&
        result.usageLimits.windows[0]?.usedPercent === 37,
    );
    yield* probe;
    assert.strictEqual(helpers.length, 1);
    assert.deepStrictEqual(
      helpers[0]?.requests,
      Array.from({ length: 2 }, () => [
        "account/read",
        "config/read",
        "account/rateLimits/read",
      ]).flat(),
    );
    yield* helper.invalidateAll;
    assert.isTrue(helpers[0]?.closed);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);

it.effect("skips healthy and signed-out Codex interval checks but recovers errors", () =>
  Effect.gen(function* () {
    const snapshot = yield* makePendingCodexProvider(yield* decodeCodexSettings({}));
    assert.isFalse(shouldRefreshCodexProviderOnInterval({ ...snapshot, status: "ready" }));
    assert.isFalse(
      shouldRefreshCodexProviderOnInterval({
        ...snapshot,
        status: "error",
        auth: { status: "unauthenticated" },
      }),
    );
    assert.isTrue(
      shouldRefreshCodexProviderOnInterval({
        ...snapshot,
        status: "error",
        auth: { status: "unknown" },
      }),
    );
  }),
);

it.effect("reuses one Codex skills helper per launch until it idles out", () =>
  Effect.gen(function* () {
    const { helpers, spawner } = makeFakeCodexAppServers();
    const providerScope = yield* Scope.make();
    const probe = yield* makeCodexSkillsProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Scope.provide(providerScope),
    );
    const read = (cwd: string, homePath = "/home-a") =>
      probe({ binaryPath: "codex", homePath, cwd, environment: {} }).pipe(
        Effect.map((skills) => skills.map((skill) => skill.name)),
      );

    assert.deepStrictEqual(yield* read("/alpha"), ["skill-in-/alpha"]);
    assert.deepStrictEqual(yield* read("/beta"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 1);
    assert.deepStrictEqual(helpers[0]!.requests, [
      { cwds: ["/alpha"], forceReload: true },
      { cwds: ["/beta"], forceReload: true },
    ]);

    // Another home is another launch identity; the previous helper retires at once.
    assert.deepStrictEqual(yield* read("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 2);
    assert.strictEqual(helpers[0]!.closed, true);
    assert.strictEqual(helpers[1]!.codexHome, "/home-b");

    // A helper that exits is replaced within the same read.
    yield* helpers[1]!.crash;
    assert.deepStrictEqual(yield* read("/beta", "/home-b"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 3);

    yield* TestClock.adjust("29 seconds");
    assert.strictEqual(helpers[2]!.closed, false);
    yield* TestClock.adjust("1 second");
    assert.strictEqual(helpers[2]!.closed, true);
    assert.deepStrictEqual(yield* read("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 4);

    yield* Scope.close(providerScope, Exit.void);
    assert.strictEqual(helpers[3]!.closed, true);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);

it("maps current Codex model capability fields", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: [],
    defaultReasoningEffort: "super-high",
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] },
    defaultServiceTier: "flex",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "Lower latency responses.",
      },
      {
        id: "flex",
        name: "Flex",
        description: "Lower-cost asynchronous routing.",
      },
    ],
    supportedReasoningEfforts: [
      {
        description: "Maximum reasoning",
        reasoningEffort: "super-high",
      },
    ],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [{ id: "super-high", label: "super-high", isDefault: true }],
      currentValue: "super-high",
    },
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard" },
        {
          id: "priority",
          label: "Fast",
          description: "Lower latency responses.",
        },
        {
          id: "flex",
          label: "Flex",
          description: "Lower-cost asynchronous routing.",
          isDefault: true,
        },
      ],
      currentValue: "flex",
    },
    {
      id: "cyberAccessProgram",
      label: "Cyber Access",
      type: "select",
      options: [
        { id: "standard", label: "Standard", isDefault: true },
        { id: "daybreakBlue", label: "Daybreak Blue" },
      ],
      currentValue: "standard",
    },
  ]);
});

it("uses standard routing when the catalog has no default service tier", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: ["fast"],
    defaultReasoningEffort: "medium",
    defaultServiceTier: null,
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "1.5x speed, increased usage",
      },
      {
        id: "ultrafast",
        name: "Ultrafast",
        description: "The fastest available responses for latency-sensitive work.",
      },
    ],
    supportedReasoningEfforts: [],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard", isDefault: true },
        {
          id: "priority",
          label: "Fast",
          description: "1.5x speed, increased usage",
        },
        {
          id: "ultrafast",
          label: "Ultrafast",
          description: "Even faster, more expensive",
        },
      ],
      currentValue: "default",
    },
  ]);
});

it("labels the persistent reasoning effort", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: [],
    defaultReasoningEffort: "medium",
    defaultServiceTier: null,
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    serviceTiers: [],
    supportedReasoningEfforts: [
      { description: "Balanced", reasoningEffort: "medium" },
      { description: "Keep working on long-running tasks", reasoningEffort: "persistent" },
    ],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors?.[0], {
    id: "reasoningEffort",
    label: "Reasoning",
    type: "select",
    options: [
      { id: "medium", label: "Medium", isDefault: true },
      { id: "persistent", label: "Persistent" },
    ],
    currentValue: "medium",
  });
});

it("marks the most preferred available model as default", () => {
  const models = applyPreferredCodexDefaultModel([
    { slug: "gpt-5.6-terra", name: "GPT-5.6-Terra", isCustom: false, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
  ]);

  assert.deepStrictEqual(
    models.map((model) => ({ slug: model.slug, isDefault: model.isDefault })),
    [
      { slug: "gpt-5.6-terra", isDefault: true },
      { slug: "gpt-5.4", isDefault: undefined },
    ],
  );
});

it("ranks qualified Codex models while preserving their wire ids", () => {
  const models = applyPreferredCodexDefaultModel([
    {
      slug: "openai.gpt-5.6-luna",
      name: "Luna",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
    { slug: "openai.gpt-5.6-sol", name: "Sol", isCustom: false, capabilities: null },
  ]);
  assert.deepStrictEqual(
    models.filter((model) => model.isDefault).map((model) => model.slug),
    ["openai.gpt-5.6-sol"],
  );
});

it("ignores custom models that shadow a preferred slug", () => {
  const models = applyPreferredCodexDefaultModel([
    { slug: "gpt-5.6-sol", name: "gpt-5.6-sol", isCustom: true, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
  ]);

  assert.deepStrictEqual(models.find((model) => model.isDefault)?.slug, "gpt-5.4");
});

it("reports native quota only for an OpenAI login on a native route", () => {
  const chatgpt = { type: "chatgpt", email: "a@example.com", planType: "pro" } as const;
  const hub = {
    model_provider: "hub",
    model_providers: { hub: { base_url: "https://hub.example.com/v1" } },
  };
  const cases = [
    ["default route", chatgpt, true, {}, true],
    ["openai base url", chatgpt, true, { openai_base_url: "https://chatgpt.com/x" }, true],
    ["openai proxy url", chatgpt, true, { openai_base_url: "https://proxy.example.com" }, false],
    ["custom provider", chatgpt, true, hub, false],
    ["unknown provider id", chatgpt, true, { model_provider: "missing" }, false],
    ["unreadable config", chatgpt, true, null, false],
    ["login not required", chatgpt, false, {}, false],
    ["api key", { type: "apiKey" }, true, {}, false],
  ] as const;
  for (const [name, account, requiresOpenaiAuth, config, expected] of cases) {
    assert.strictEqual(
      codexRoutesSpendNativeQuota({ account, requiresOpenaiAuth }, config),
      expected,
      name,
    );
  }
  // The custom endpoint is what a usage-limit hub is matched against.
  assert.strictEqual(codexCustomEndpoint(hub), "https://hub.example.com");
  assert.strictEqual(
    codexCustomEndpoint({ openai_base_url: "http://127.0.0.1:8317/v1" }),
    "http://127.0.0.1:8317",
  );
  assert.strictEqual(codexCustomEndpoint({ openai_base_url: "https://chatgpt.com/x" }), undefined);
  assert.strictEqual(codexCustomEndpoint({}), undefined);
});

it.effect(
  "directs missing Codex CLI probe errors to Settings → Providers & Auth and Settings → General → System",
  () =>
    Effect.gen(function* () {
      const snapshot = yield* checkCodexProviderStatus(
        yield* decodeCodexSettings({}),
        () =>
          Effect.fail(
            new CodexErrors.CodexAppServerSpawnError({
              command: "codex",
              cause: new Error("ENOENT"),
            }),
          ),
        {},
      );
      assert.strictEqual(snapshot.installed, false);
      assert.strictEqual(snapshot.status, "error");
      assert.include(snapshot.message ?? "", "Settings → Providers & Auth");
      assert.include(snapshot.message ?? "", "Settings → General → System");
      assert.notInclude(snapshot.message ?? "", "Settings → Providers →");
    }).pipe(Effect.provide(NodeServices.layer)),
);
