import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ModelSelection,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as AcpErrors from "effect-acp/errors";

import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { layerDriverTest, makeTestTurnInput } from "@hobotnica/provider-testing/driverTest";
import { GrokSettings } from "../settings.ts";
import { makeGrokAdapterV2 } from "./adapter.ts";
import { grokSteering } from "./xaiAcpExtension.ts";

const layerTest = layerDriverTest({ runBackgroundWork: true });

const DEFAULT_GROK_SETTINGS = Schema.decodeSync(GrokSettings)({});
const instanceId = ProviderInstanceId.make("grok");
const select = (model: string, reasoningEffort?: string): ModelSelection => ({
  instanceId,
  model,
  ...(reasoningEffort === undefined
    ? {}
    : { options: [{ id: "reasoningEffort", value: reasoningEffort }] }),
});

const ModelRequest = Schema.Struct({
  method: Schema.String,
  params: Schema.Struct({
    modelId: Schema.optional(Schema.String),
    configId: Schema.optional(Schema.String),
    value: Schema.optional(Schema.String),
    _meta: Schema.optional(Schema.Struct({ reasoningEffort: Schema.optional(Schema.String) })),
  }),
});
const decodeModelRequest = Schema.decodeUnknownSync(Schema.fromJsonString(ModelRequest));

/** The model and effort writes Grok received, in wire order. */
function modelWrites(logContents: string): ReadonlyArray<string> {
  return logContents
    .split("\n")
    .filter(
      (line) =>
        line.includes('"session/set_model"') || line.includes('"session/set_config_option"'),
    )
    .map((line) => {
      const { method, params } = decodeModelRequest(line);
      return method === "session/set_model"
        ? `set_model ${params.modelId}${params._meta?.reasoningEffort ? ` effort=${params._meta.reasoningEffort}` : ""}`
        : `set_config_option ${params.configId}=${params.value}`;
    });
}

/**
 * Opens a Grok session on the first selection, then runs one turn per later
 * selection on the same live session. Returns the model and effort writes each
 * step sent.
 */
const writesPerSelection = (
  selections: ReadonlyArray<ModelSelection>,
  agentEnvironment: Readonly<Record<string, string>>,
  wrapRuntime: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"] = (runtime) => runtime,
  onTerminal?: (
    event: Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }>,
  ) => void,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "hobotnica-grok-effort-",
    });
    const requestLogPath = path.join(directory, "requests.ndjson");
    yield* fileSystem.writeFileString(requestLogPath, "");
    const agentPath = yield* path.fromFileUrl(
      new URL("./testFixtures/grok-model-selection-agent.mjs", import.meta.url),
    );
    const adapter = yield* makeGrokAdapterV2({
      instanceId,
      settings: DEFAULT_GROK_SETTINGS,
      environment: {},
      baseCwd: directory,
      hostPlatform: yield* HostProcess.Platform,
      selfInvocation: yield* resolveSelfInvocation(),
      makeRuntime: (runtimeInput) =>
        Effect.gen(function* () {
          const context = yield* Layer.build(
            AcpSessionRuntime.layer({
              ...runtimeInput,
              spawn: {
                command: yield* HostProcess.ExecutablePath,
                args: [agentPath],
                cwd: runtimeInput.cwd,
                env: { ...agentEnvironment, HOBOTNICA_ACP_REQUEST_LOG_PATH: requestLogPath },
              },
              authMethodId: "cached_token",
            }),
          );
          return wrapRuntime(
            yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
              Effect.provide(context),
            ),
          );
        }),
    });
    const threadId = ThreadId.make("grok-effort-thread");
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: directory,
    });
    const [first, ...rest] = selections;
    if (first === undefined) return [];
    const writes: Array<ReadonlyArray<string>> = [];
    const step = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const before = modelWrites(yield* fileSystem.readFileString(requestLogPath)).length;
        const result = yield* effect;
        writes.push(modelWrites(yield* fileSystem.readFileString(requestLogPath)).slice(before));
        return result;
      });
    const runtime = yield* step(
      adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("grok-effort-session"),
        modelSelection: first,
        runtimePolicy,
      }),
    );
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: first,
      runtimePolicy,
    });
    const now = yield* DateTime.now;
    for (const [index, modelSelection] of rest.entries()) {
      const ordinal = index + 1;
      const started = yield* step(
        runtime
          .startTurn(
            makeTestTurnInput({
              threadId,
              id: `${threadId}:${ordinal}`,
              ordinal,
              providerThread,
              modelSelection,
              runtimePolicy,
              now,
              projectId: "grok-effort-project",
              title: "Grok effort",
              text: "hello",
            }),
          )
          .pipe(Effect.exit),
      );
      // A turn whose configuration failed never sent its prompt.
      if (started._tag === "Failure") continue;
      const terminal = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      if (terminal._tag === "Some") onTerminal?.(terminal.value);
    }
    return writes;
  }).pipe(Effect.scoped, Effect.provide(layerTest));

it.effect("gives Grok the Hobotnica tools behind the tool_call proxy", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("grok-mcp-thread");
    yield* (yield* McpProviderSessions.McpProviderSessions).set({
      environmentId: EnvironmentId.make("grok-mcp"),
      threadId,
      providerSessionId: "grok-mcp-session",
      providerInstanceId: instanceId,
      endpoint: "http://127.0.0.1:1/mcp",
      authorizationHeader: "Bearer grok-mcp",
      browserToolsAvailable: false,
    });
    const mcpServers: Array<unknown> = [];
    const adapter = yield* makeGrokAdapterV2({
      instanceId,
      settings: DEFAULT_GROK_SETTINGS,
      environment: {},
      baseCwd: "/workspace",
      hostPlatform: yield* HostProcess.Platform,
      selfInvocation: yield* resolveSelfInvocation(),
      makeRuntime: (runtimeInput) => {
        mcpServers.push(...runtimeInput.mcpServers);
        return Effect.die("the MCP servers are all this test needs");
      },
    });
    yield* adapter
      .openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("grok-mcp-provider-session"),
        modelSelection: select("grok-4.6"),
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
        }),
      })
      .pipe(Effect.exit);
    assert.lengthOf(mcpServers, 1);
    assert.deepInclude((mcpServers[0] as { env: ReadonlyArray<unknown> }).env, {
      name: "HOBOTNICA_ACP_MCP_TOOL_EXPOSURE",
      value: "deferred-proxy",
    });
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("fails a Grok turn when its context window is exhausted", () =>
  Effect.gen(function* () {
    const terminals: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
    yield* writesPerSelection(
      [select("grok-4.6"), select("grok-4.6")],
      { HOBOTNICA_GROK_MOCK_PROTOCOL: "1" },
      (runtime) => ({
        ...runtime,
        prompt: () => Effect.succeed({ stopReason: "context_window_exceeded" }),
      }),
      (event) => terminals.push(event),
    );
    assert.lengthOf(terminals, 1);
    assert.nestedInclude(terminals[0], {
      status: "failed",
      "failure.code": "context_window_exceeded",
    });
  }),
);

it.effect("retires a prompt Grok leaves silent for 15 minutes", () =>
  Effect.gen(function* () {
    const terminals: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
    const prompted = yield* Deferred.make<void>();
    const turn = yield* writesPerSelection(
      [select("grok-4.6"), select("grok-4.6")],
      { HOBOTNICA_GROK_MOCK_PROTOCOL: "1" },
      (runtime) => ({
        ...runtime,
        prompt: (_payload, options) =>
          Effect.gen(function* () {
            if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
            yield* Deferred.succeed(prompted, undefined);
            return yield* Effect.never;
          }),
      }),
      (event) => terminals.push(event),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(prompted);
    yield* TestClock.adjust("14 minutes");
    assert.lengthOf(terminals, 0);
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(turn);
    assert.lengthOf(terminals, 1);
    assert.nestedInclude(terminals[0], {
      status: "failed",
      "failure.message":
        "Grok sent nothing for 15 minutes, so Hobotnica stopped the turn and restarted the agent. Send a message to continue.",
    });
  }),
);

describe("Grok reasoning effort", () => {
  // Grok's session starts at xhigh on grok-4.6. grok-4.6-fast offers only
  // high and low, and resets to high when a switch carries no effort.
  const selections = [
    select("grok-4.6", "low"),
    select("grok-4.6", "high"),
    select("grok-4.6"),
    select("grok-4.6", "high"),
    select("grok-4.6-fast", "xhigh"),
    select("grok-4.6", "low"),
  ];

  it.live("protocol 1 carries the selected effort on session/set_model", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* writesPerSelection(selections, { HOBOTNICA_GROK_MOCK_PROTOCOL: "1" }),
        [
          ["set_model grok-4.6 effort=low"],
          ["set_model grok-4.6 effort=high"],
          [],
          ["set_model grok-4.6 effort=high"],
          ["set_model grok-4.6-fast"],
          ["set_model grok-4.6 effort=low"],
        ],
      );
    }),
  );

  it.live("newer protocols write the session's own reasoning_effort option", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* writesPerSelection(selections, { HOBOTNICA_GROK_MOCK_PROTOCOL: "2" }),
        [
          ["set_config_option reasoning_effort=low"],
          ["set_config_option reasoning_effort=high"],
          [],
          [],
          ["set_config_option model=grok-4.6-fast"],
          ["set_config_option model=grok-4.6", "set_config_option reasoning_effort=low"],
        ],
      );
    }),
  );

  it.live("an effort Grok refuses keeps the model switch and opens the session", () =>
    Effect.gen(function* () {
      const refused = [select("grok-4.6-fast", "low")];
      assert.deepEqual(
        yield* writesPerSelection(refused, {
          HOBOTNICA_GROK_MOCK_PROTOCOL: "1",
          HOBOTNICA_GROK_MOCK_REJECT_EFFORT: "low",
        }),
        [["set_model grok-4.6-fast effort=low", "set_model grok-4.6-fast"]],
      );
      assert.deepEqual(
        yield* writesPerSelection(refused, {
          HOBOTNICA_GROK_MOCK_PROTOCOL: "2",
          HOBOTNICA_GROK_MOCK_REJECT_EFFORT: "low",
        }),
        [["set_config_option model=grok-4.6-fast", "set_config_option reasoning_effort=low"]],
      );
    }),
  );

  it.live.each(["1", "2"])("protocol %s propagates a reasoning-effort rate limit", (protocol) =>
    Effect.gen(function* () {
      const error = yield* writesPerSelection([select("grok-4.6", "low")], {
        HOBOTNICA_GROK_MOCK_PROTOCOL: protocol,
        HOBOTNICA_GROK_MOCK_REJECT_EFFORT: "low",
        HOBOTNICA_GROK_MOCK_REJECT_EFFORT_CODE: "-32003",
      }).pipe(Effect.flip);
      assert.nestedInclude(error, { "cause._tag": "AcpRequestError", "cause.code": -32003 });
    }),
  );

  it.live.each(["1", "2"])("protocol %s can switch back to an advertised grok-build", (protocol) =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* writesPerSelection(
          [select("grok-4.6-fast"), select("Default"), select("grok-build")],
          {
            HOBOTNICA_GROK_MOCK_PROTOCOL: protocol,
            HOBOTNICA_GROK_MOCK_ADVERTISE_BUILD: "1",
          },
        ),
        protocol === "1"
          ? [["set_model grok-4.6-fast"], [], ["set_model grok-build"]]
          : [["set_config_option model=grok-4.6-fast"], [], ["set_config_option model=grok-build"]],
      );
    }),
  );

  it.live("protocol 1 resends the model after a timed-out switch lands late", () =>
    Effect.gen(function* () {
      let timeOutNextSwitch = true;
      // The agent applies the switch, but its reply misses the deadline.
      const lateSwitch = (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"]) => ({
        ...runtime,
        setSessionModel: (
          ...args: Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["setSessionModel"]>
        ) =>
          runtime.setSessionModel(...args).pipe(
            Effect.flatMap((response) => {
              if (!timeOutNextSwitch) return Effect.succeed(response);
              timeOutNextSwitch = false;
              return Effect.fail(
                new AcpErrors.AcpTransportError({
                  operation: "call-rpc",
                  method: "session/set_model",
                  detail: "session/set_model timed out waiting for RPC response",
                  cause: undefined,
                }),
              );
            }),
          ),
      });
      assert.deepEqual(
        yield* writesPerSelection(
          [select("grok-4.6"), select("grok-4.6-fast"), select("grok-4.6")],
          { HOBOTNICA_GROK_MOCK_PROTOCOL: "1" },
          lateSwitch,
        ),
        [[], ["set_model grok-4.6-fast"], ["set_model grok-4.6"]],
      );
    }),
  );

  it.live("protocol 2 resends a cached model after a timed-out switch lands late", () =>
    Effect.gen(function* () {
      // The agent applies the switch, but its reply misses the deadline, so the cached
      // model option still names the previous model.
      let staleModel: string | undefined;
      const lateSwitch = (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"]) => ({
        ...runtime,
        getConfigOptions: runtime.getConfigOptions.pipe(
          Effect.map((options) =>
            staleModel === undefined
              ? options
              : options.map((option) =>
                  option.type === "select" && option.category === "model"
                    ? { ...option, currentValue: staleModel ?? option.currentValue }
                    : option,
                ),
          ),
        ),
        setModel: (model: string) =>
          Effect.gen(function* () {
            const cached = staleModel;
            staleModel = undefined;
            if (cached !== undefined) return yield* runtime.setModel(model);
            const before = (yield* runtime.getConfigOptions).find(
              (option) => option.type === "select" && option.category === "model",
            );
            yield* runtime.setModel(model);
            staleModel = before?.type === "select" ? before.currentValue : undefined;
            return yield* new AcpErrors.AcpTransportError({
              operation: "call-rpc",
              method: "session/set_config_option",
              detail: "session/set_config_option timed out waiting for RPC response",
              cause: undefined,
            });
          }),
      });
      assert.deepEqual(
        yield* writesPerSelection(
          [select("grok-4.6"), select("grok-4.6-fast"), select("grok-4.6")],
          { HOBOTNICA_GROK_MOCK_PROTOCOL: "2" },
          lateSwitch,
        ),
        [[], ["set_config_option model=grok-4.6-fast"], ["set_config_option model=grok-4.6"]],
      );
    }),
  );

  it.live("protocol 2 can switch to grok-build advertised only in live configOptions", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* writesPerSelection([select("grok-4.6-fast"), select("grok-build")], {
          HOBOTNICA_GROK_MOCK_PROTOCOL: "2",
          HOBOTNICA_GROK_MOCK_ADVERTISE_BUILD: "config_only",
        }),
        [["set_config_option model=grok-4.6-fast"], ["set_config_option model=grok-build"]],
      );
    }),
  );
});

it.effect("a steer reaches Grok as an interjection that carries its images", () =>
  Effect.gen(function* () {
    const requests: Array<{ readonly method: string; readonly params: unknown }> = [];
    let reply: unknown = { result: { status: "queued" } };
    const runtime = {
      request: (method: string, params: unknown) => {
        requests.push({ method, params });
        return Effect.succeed(reply);
      },
    } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
    const image = { type: "image", data: "aGk=", mimeType: "image/png" } as const;

    assert.isUndefined(yield* grokSteering.send(runtime, "session-1", "Look at this", [image]));
    yield* grokSteering.send(runtime, "session-1", "Text only", []);
    assert.deepEqual(requests, [
      {
        method: "_x.ai/interject",
        params: { sessionId: "session-1", text: "Look at this", content: [image] },
      },
      { method: "_x.ai/interject", params: { sessionId: "session-1", text: "Text only" } },
    ]);

    reply = { result: { status: "rejected" } };
    const refused = yield* grokSteering.send(runtime, "session-1", "Late", []).pipe(Effect.flip);
    assert.strictEqual(refused._tag, "AcpRequestError");
  }),
);

it.effect("fails a steer whose interjection Grok never answers", () =>
  Effect.gen(function* () {
    const runtime = {
      request: () => Effect.never,
    } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
    const steer = yield* grokSteering
      .send(runtime, "session-1", "Look at this", [])
      .pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("29 seconds");
    assert.isUndefined(steer.pollUnsafe());
    yield* TestClock.adjust("1 second");
    assert.deepInclude(yield* Fiber.join(steer), {
      _tag: "AcpTransportError",
      operation: "call-rpc",
      method: "_x.ai/interject",
    });
  }),
);

describe("GrokAdapterV2 maxConcurrentDelegatedSessions", () => {
  const decodeSettings = Schema.decodeUnknownExit(GrokSettings);

  it("omits the override by default and enforces the 1-64 integer range", () => {
    const base = decodeSettings({});
    assert.isTrue(Exit.isSuccess(base));
    if (Exit.isSuccess(base)) {
      assert.isFalse(Object.hasOwn(base.value, "maxConcurrentDelegatedSessions"));
    }
    for (const valid of [1, 32, 64]) {
      const decoded = decodeSettings({ maxConcurrentDelegatedSessions: valid });
      assert.isTrue(Exit.isSuccess(decoded));
      if (Exit.isSuccess(decoded)) {
        assert.equal(decoded.value.maxConcurrentDelegatedSessions, valid);
      }
    }
    for (const invalid of [0, -1, 65, 1.5]) {
      assert.isTrue(Exit.isFailure(decodeSettings({ maxConcurrentDelegatedSessions: invalid })));
    }
  });

  it.effect("defaults adapter admission to 32 and honors a configured override", () =>
    Effect.gen(function* () {
      const hostPlatform = yield* HostProcess.Platform;
      const selfInvocation = yield* resolveSelfInvocation();
      const makeAdapter = (maxConcurrentDelegatedSessions?: number) =>
        makeGrokAdapterV2({
          instanceId,
          settings: {
            ...DEFAULT_GROK_SETTINGS,
            ...(maxConcurrentDelegatedSessions === undefined
              ? {}
              : { maxConcurrentDelegatedSessions }),
          },
          environment: {},
          baseCwd: "/workspace",
          hostPlatform,
          selfInvocation,
          makeRuntime: () => Effect.die("unused"),
        });

      assert.equal((yield* makeAdapter()).maxConcurrentDelegatedSessions, 32);
      assert.equal((yield* makeAdapter(64)).maxConcurrentDelegatedSessions, 64);
    }).pipe(Effect.provide(layerTest)),
  );
});
