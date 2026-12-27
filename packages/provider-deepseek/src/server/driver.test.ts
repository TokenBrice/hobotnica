import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ModelSelection,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@hobotnica/contracts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ModelCatalog from "@hobotnica/provider-core/server/ModelCatalog";
import type { ProviderAdapterV2SessionRuntime } from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import { layerDriverTest, makeTestTurnInput } from "@hobotnica/provider-testing/driverTest";
import { execScriptSource, writeFakeCli } from "@hobotnica/provider-testing/fakeCli";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { DeepSeekDriver } from "../server.ts";

const catalogLayer = Layer.succeed(ModelCatalog.ModelCatalog, {
  current: () => Effect.undefined,
  bundled: () => ({
    defaultChatModel: "offline",
    models: [
      {
        slug: "offline",
        name: "Bundled model",
        status: "current",
        capabilities: null,
        adapter: undefined,
        profileAdapter: undefined,
      },
    ],
  }),
});
const layerTest = Layer.merge(layerDriverTest(), catalogLayer);

const instanceId = ProviderInstanceId.make("deepseek-test");
const threadId = ThreadId.make("deepseek-test");
const selection: ModelSelection = { instanceId, model: "model-one" };
const openInput = (cwd: string) => ({
  threadId,
  providerSessionId: ProviderSessionId.make("deepseek-test"),
  modelSelection: selection,
  runtimePolicy: { cwd, runtimeMode: "approval-required", interactionMode: "default" } as const,
});

const startMockTurn = Effect.fn("DeepSeekTest.startMockTurn")(function* (
  runtime: ProviderAdapterV2SessionRuntime,
  input: ReturnType<typeof openInput>,
  providerThread: Effect.Success<ReturnType<ProviderAdapterV2SessionRuntime["ensureThread"]>>,
  ordinal: number,
) {
  return yield* runtime.startTurn(
    makeTestTurnInput({
      ...input,
      providerThread,
      id: input.threadId + "-" + ordinal,
      ordinal,
      now: yield* DateTime.now,
      projectId: "deepseek",
      title: "Check permissions",
    }),
  );
});

const homeCredentials =
  "version: 1\nrefs:\n  DEEPSEEK_API_KEY: other\n  OTHER_PROVIDER_KEY: retained\n";

const makeFixture = Effect.fn("DeepSeekTest.fixture")(function* (
  mode = "",
  enableUsagePatchPlugin = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped();
  const gitState = mode === "git-state";
  const stateDir = path.join(base, ".hobotnica", "dev");
  const home = gitState
    ? path.join(stateDir, "providers", "deepseek", Buffer.from(instanceId).toString("hex"))
    : path.join(base, "dsh-home");
  if (gitState) {
    yield* fs.makeDirectory(path.join(base, ".git"));
    yield* fs.writeFileString(path.join(base, ".git", "HEAD"), "ref: refs/heads/main");
  }
  if (mode === "home-credentials") {
    yield* fs.makeDirectory(home);
    yield* fs.writeFileString(path.join(home, ".credentials.yaml"), homeCredentials);
  }
  const cwd = path.join(base, "workspace");
  yield* fs.makeDirectory(cwd);
  const cli = writeFakeCli({
    directory: base,
    name: "mock-dsh",
    source: execScriptSource({
      scriptPath: yield* path.fromFileUrl(new URL("./testFixtures/dsh.mjs", import.meta.url)),
    }),
  });
  const host = yield* ProviderHost.ProviderHost;
  const instance = yield* DeepSeekDriver.create({
    instanceId,
    displayName: undefined,
    enabled: true,
    config: {
      ...DeepSeekDriver.defaultConfig(),
      binaryPath: cli,
      enableUsagePatchPlugin,
      ...(!gitState ? { dshHomePath: home } : {}),
    },
    environment: [
      {
        name: ProviderInstanceEnvironmentVariableName.make("DEEPSEEK_API_KEY"),
        value: "fixture-only",
        sensitive: true,
      },
      {
        name: ProviderInstanceEnvironmentVariableName.make("DSH_FIXTURE"),
        value: mode,
        sensitive: false,
      },
    ],
  }).pipe(
    Effect.provideService(ProviderHost.ProviderHost, {
      ...host,
      paths: { ...host.paths, stateDir },
      awaitServerReady: Effect.never,
    }),
  );
  return { instance, cwd, home, log: fs.readFileString(path.join(home, "requests.ndjson")) };
});

it.live("keeps the live model catalog and per-model options across passive refreshes", () =>
  Effect.gen(function* () {
    const { instance, cwd, log } = yield* makeFixture();
    const initial = yield* instance.snapshot.getSnapshot;
    assert.isFalse(DeepSeekDriver.defaultConfig().enableUsagePatchPlugin);
    assert.deepEqual(initial.supportedRuntimeModes, ["approval-required", "full-access"]);
    assert.deepEqual(
      initial.models.map(({ slug }) => slug),
      ["offline"],
    );
    const probed = yield* instance.snapshot.refresh;
    assert.equal(probed.version, "0.2.2-rc.5");
    assert.equal(probed.status, "ready");
    assert.deepEqual(
      (yield* log)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).method),
      ["--version"],
    );

    const discover = yield* instance.snapshot.streamChanges.pipe(
      Stream.filter(({ models }) => models.some(({ slug }) => slug === "model-one")),
      Stream.runHead,
      Effect.forkChild,
    );
    yield* instance.orchestrationAdapter.openSession(openInput(cwd));
    assert.equal((yield* Fiber.join(discover))._tag, "Some");
    const discovered = (yield* instance.snapshot.refresh).models;
    assert.deepEqual(
      discovered.map(({ slug, subProvider }) => [slug, subProvider]),
      [
        ['["alternate","model-one"]', "Alternate"],
        ["model-one", "DeepSeek"],
        ["model-two", "DeepSeek"],
      ],
    );
    assert.deepEqual(discovered[1]?.capabilities?.optionDescriptors?.[0], {
      id: "reasoning_effort",
      label: "Effort",
      currentValue: "_t3/empty",
      type: "select",
      role: "reasoning",
      options: [
        { id: "_t3/empty", label: "Provider default" },
        { id: "low", label: "Low" },
      ],
    });
    assert.deepEqual((yield* instance.snapshot.refresh).models, discovered);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("rejects extra roots and mismatched FD 3 session policy without admitting a prompt", () =>
  Effect.gen(function* () {
    const { instance, cwd, log } = yield* makeFixture();
    const base = openInput(cwd);
    const roots = yield* instance.orchestrationAdapter
      .openSession({
        ...base,
        runtimePolicy: {
          ...base.runtimePolicy,
          workspace: { folders: [], extraRoots: [cwd + "/extra"] },
        },
      })
      .pipe(Effect.flip);
    assert.include(roots.message, "single working directory");
    const bad = yield* Effect.scoped(
      instance.orchestrationAdapter.openSession({
        ...base,
        runtimePolicy: { ...base.runtimePolicy, cwd: cwd + "/bad-session" },
      }),
    ).pipe(Effect.flip);
    assert.deepInclude(bad, { _tag: "ProviderAdapterOpenSessionError" });
    assert.include(JSON.stringify(bad.cause), "does not match the requested pool");
    yield* instance.orchestrationAdapter.openSession(base);
    const requests = (yield* log)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).method);
    assert.deepEqual(requests, ["initialize", "session/new", "session/close", "session/new"]);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("retires a pooled process that never confirms slot readiness", () =>
  Effect.gen(function* () {
    const { instance, cwd, log } = yield* makeFixture("missing-slot");
    const error = yield* Effect.scoped(
      instance.orchestrationAdapter.openSession(openInput(cwd)),
    ).pipe(Effect.flip);
    assert.equal(error._tag, "ProviderAdapterOpenSessionError");
    assert.include(JSON.stringify(error.cause), "sideband failed");
    const requests = (yield* log)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).method);
    assert.deepEqual(requests, ["initialize"]);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("requires native history on exact resume and reports missing and changed workspaces", () =>
  Effect.gen(function* () {
    const { instance, cwd, log } = yield* makeFixture();
    const base = openInput(cwd);
    const fs = yield* FileSystem.FileSystem;
    const changed = cwd + "/changed";
    yield* fs.makeDirectory(changed);
    const native = yield* Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* instance.orchestrationAdapter.openSession(base);
        return (yield* runtime.ensureThread(base)).nativeThreadRef!.nativeId!;
      }),
    );
    for (const [id, workspace, message] of [
      [native, changed, "different working directory"],
      ["missing", cwd, "history is missing"],
    ] as const) {
      const error = yield* Effect.scoped(
        instance.orchestrationAdapter.openSession({
          ...base,
          initialNativeThreadId: id,
          requireInitialNativeThread: true,
          runtimePolicy: { ...base.runtimePolicy, cwd: workspace },
        }),
      ).pipe(Effect.flip);
      assert.include(error.message, message);
    }
    yield* instance.orchestrationAdapter.openSession(base);
    assert.lengthOf(
      (yield* log)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter(({ method }) => method === "initialize"),
      2,
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("opens with the dev state directory inside a Git worktree", () =>
  Effect.gen(function* () {
    const { instance, cwd } = yield* makeFixture("git-state");
    assert.equal((yield* instance.snapshot.refresh).status, "ready");
    yield* instance.orchestrationAdapter.openSession(openInput(cwd));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("accepts duplicate policy reports during model changes with a sibling session open", () =>
  Effect.gen(function* () {
    const { instance, cwd, log } = yield* makeFixture("repeat-session-policy");
    const first = openInput(cwd);
    const second = {
      ...first,
      threadId: ThreadId.make("sibling"),
      providerSessionId: ProviderSessionId.make("sibling"),
    };
    const a = yield* instance.orchestrationAdapter.openSession(first);
    const b = yield* instance.orchestrationAdapter.openSession(second);
    const aThread = yield* a.ensureThread(first);
    const bThread = yield* b.ensureThread(second);
    const modelTwo = { instanceId, model: "model-two" };
    for (const [runtime, input, thread, ordinal] of [
      [a, { ...first, modelSelection: modelTwo }, aThread, 1],
      [a, first, aThread, 2],
      [b, { ...second, modelSelection: modelTwo }, bThread, 1],
    ] as const) {
      yield* startMockTurn(runtime, input, thread, ordinal);
      const terminal = yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
        ),
        Stream.runHead,
      );
      assert.equal(
        terminal._tag === "Some" && terminal.value.type === "provider_turn.updated"
          ? terminal.value.providerTurn.turnTokenUsage?.usageStatus
          : undefined,
        "unavailable",
      );
    }
    const requests = (yield* log)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.lengthOf(
      requests.filter(({ method }) => method === "initialize"),
      1,
    );
    assert.lengthOf(
      requests.filter(({ method }) => method === "session/set_config_option"),
      3,
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live(
  "accounts for interleaved multi-turn prompts without charging a resumed autonomous turn",
  () =>
    Effect.gen(function* () {
      const { instance, cwd, home, log } = yield* makeFixture("usage", true);
      const fs = yield* FileSystem.FileSystem;
      const siblingCwd = cwd + "-sibling";
      yield* fs.makeDirectory(siblingCwd);
      const first = openInput(cwd);
      const second = {
        ...openInput(siblingCwd),
        threadId: ThreadId.make("usage-sibling"),
        providerSessionId: ProviderSessionId.make("usage-sibling"),
      };
      const nativeThreadId = "usage-resumed";
      yield* fs.writeFileString(
        home + "/" + nativeThreadId + ".json",
        JSON.stringify({
          id: nativeThreadId,
          cwd,
          model: JSON.stringify(["deepseek-official", "model-one"]),
          effort: "",
        }),
      );
      const a = yield* instance.orchestrationAdapter.openSession({
        ...first,
        initialNativeThreadId: nativeThreadId,
        requireInitialNativeThread: true,
      });
      const b = yield* instance.orchestrationAdapter.openSession(second);
      const aThread = yield* a.ensureThread(first);
      const bThread = yield* b.ensureThread(second);
      yield* startMockTurn(a, first, aThread, 1);
      yield* startMockTurn(b, second, bThread, 1);
      const [complete, partial] = yield* Effect.forEach(
        [a, b],
        (runtime) =>
          runtime.events.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
            ),
            Stream.runHead,
            Effect.map((terminal) =>
              terminal._tag === "Some" && terminal.value.type === "provider_turn.updated"
                ? terminal.value.providerTurn.turnTokenUsage
                : undefined,
            ),
          ),
        { concurrency: "unbounded" },
      );
      assert.deepEqual(complete, {
        hasSubagents: false,
        usageScope: "main_agent",
        usageStatus: "complete",
        inputTokens: 35,
        outputTokens: 8,
        cachedInputTokens: 20,
        cacheCreationTokens: 3,
        reasoningTokens: 1,
      });
      assert.deepEqual(partial, {
        hasSubagents: false,
        usageScope: "main_agent",
        usageStatus: "partial",
        inputTokens: 33,
        outputTokens: 5,
        cachedInputTokens: 20,
        cacheCreationTokens: 3,
      });
      const requests = (yield* log)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const prompts = requests.filter(({ method }) => method === "session/prompt");
      assert.lengthOf(prompts, 2);
      assert.equal(prompts[0].pid, prompts[1].pid);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

const readUsageTurn = (
  runtime: ProviderAdapterV2SessionRuntime,
  status: "running" | "completed" | "interrupted" | "cancelled",
) =>
  runtime.events.pipe(
    Stream.filter((event) => event.type === "provider_turn.updated"),
    Stream.map((event) => event.providerTurn),
    Stream.filter((turn) => turn.status === status),
    Stream.runHead,
    Effect.map((turn) =>
      turn._tag === "Some" ? turn.value : assert.fail("Missing provider turn"),
    ),
  );

it.live.each(["cancel", "release"] as const)(
  "retains accepted FD 3 steps when a prompt ends through %s",
  (stop) =>
    Effect.gen(function* () {
      const { instance, cwd, log } = yield* makeFixture("usage-cancel", true);
      const input = openInput(cwd);
      const scope = yield* Scope.fork(yield* Effect.scope);
      const runtime = yield* instance.orchestrationAdapter
        .openSession(input)
        .pipe(Effect.provideService(Scope.Scope, scope));
      const providerThread = yield* runtime.ensureThread(input);
      yield* startMockTurn(runtime, input, providerThread, 1);
      const started = yield* readUsageTurn(runtime, "running");
      yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        ),
        Stream.runHead,
      );
      // Admission of the sibling proves the earlier step was processed on the same FD 3 stream.
      const sibling = {
        ...input,
        threadId: ThreadId.make("usage-sibling"),
        providerSessionId: ProviderSessionId.make("usage-sibling"),
      };
      const other = yield* instance.orchestrationAdapter.openSession(sibling);
      yield* other.ensureThread(sibling);
      if (stop === "release") yield* Scope.close(scope, Exit.void);
      else yield* runtime.interruptTurn({ providerThread, providerTurnId: started.id });

      const stopped = yield* readUsageTurn(runtime, "interrupted");
      assert.equal(stopped.turnTokenUsage?.usageStatus, "partial");
      assert.equal(stopped.turnTokenUsage?.inputTokens, 33);
      assert.equal(stopped.turnTokenUsage?.outputTokens, 5);
      const requests = (yield* log)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.lengthOf(
        requests.filter(({ method }) => method === "initialize"),
        1,
      );
      if (stop === "cancel") {
        assert.lengthOf(
          requests.filter(({ method }) => method === "session/cancel"),
          1,
        );
        yield* startMockTurn(runtime, input, providerThread, 2);
        const next = yield* readUsageTurn(runtime, "completed");
        assert.equal(next.turnTokenUsage?.usageStatus, "complete");
        assert.equal(next.turnTokenUsage?.inputTokens, 33);
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

const readTerminal = (runtime: ProviderAdapterV2SessionRuntime) =>
  runtime.events.pipe(
    Stream.filter((event) => event.type === "turn.terminal"),
    Stream.runHead,
    Effect.map((terminal) =>
      terminal._tag === "Some" ? terminal.value : assert.fail("Missing terminal event"),
    ),
  );

it.live("fails a rejected prompt with DeepSeek's own redacted reason", () =>
  Effect.gen(function* () {
    const { instance, cwd } = yield* makeFixture("prompt-error");
    const input = openInput(cwd);
    const runtime = yield* instance.orchestrationAdapter.openSession(input);
    yield* startMockTurn(runtime, input, yield* runtime.ensureThread(input), 1);
    const terminal = yield* readTerminal(runtime);
    assert.equal(terminal.status, "failed");
    assert.deepEqual(terminal.failure, {
      class: "usage_limit",
      message: "402 Insufficient Balance for [redacted]",
      code: "402",
      retryable: false,
    });
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("retires a prompt DeepSeek leaves silent for 15 minutes", () =>
  Effect.gen(function* () {
    const { instance, cwd } = yield* makeFixture("usage-cancel", true);
    const input = openInput(cwd);
    const runtime = yield* instance.orchestrationAdapter.openSession(input);
    yield* startMockTurn(runtime, input, yield* runtime.ensureThread(input), 1);
    yield* runtime.events.pipe(
      Stream.filter(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      ),
      Stream.runHead,
    );
    const terminal = yield* readTerminal(runtime).pipe(Effect.forkChild);
    yield* TestClock.adjust("14 minutes");
    assert.isUndefined(terminal.pollUnsafe());
    yield* TestClock.adjust("1 minute");
    const { status, failure } = yield* Fiber.join(terminal);
    assert.equal(status, "failed");
    assert.include(failure?.message ?? "", "DeepSeek sent nothing for 15 minutes");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("accounts for the next prompt after cancellation before native admission", () =>
  Effect.gen(function* () {
    const { instance, cwd, log } = yield* makeFixture("usage-prestart", true);
    const input = openInput(cwd);
    const runtime = yield* instance.orchestrationAdapter.openSession(input);
    const thread = yield* runtime.ensureThread(input);
    yield* startMockTurn(runtime, input, thread, 1);
    const cancelled = yield* readUsageTurn(runtime, "cancelled");
    assert.equal(cancelled.turnTokenUsage?.usageStatus, "unavailable");
    yield* startMockTurn(runtime, input, thread, 2);
    const next = yield* readUsageTurn(runtime, "completed");
    assert.equal(next.turnTokenUsage?.usageStatus, "complete");
    assert.equal(next.turnTokenUsage?.inputTokens, 33);
    const requests = (yield* log)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const prompts = requests.filter(({ method }) => method === "session/prompt");
    assert.lengthOf(prompts, 2);
    assert.equal(prompts[0].sessionId, prompts[1].sessionId);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live(
  "retries MCP startup on new, replacement, and exact resume while keeping siblings open",
  () =>
    Effect.gen(function* () {
      const { instance, cwd, log } = yield* makeFixture("mcp-outage");
      const base = openInput(cwd);
      const sibling = {
        ...base,
        threadId: ThreadId.make("sibling"),
        providerSessionId: ProviderSessionId.make("sibling"),
      };
      const siblingRuntime = yield* instance.orchestrationAdapter.openSession(sibling);
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* mcp.set({
        environmentId: EnvironmentId.make("fixture"),
        threadId,
        providerInstanceId: instanceId,
        providerSessionId: "fixture-mcp",
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer fixture",
        browserToolsAvailable: false,
      });
      const native = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* instance.orchestrationAdapter.openSession(base);
          const initial = yield* runtime.ensureThread(base);
          const replacement = yield* runtime.ensureThread({ ...base, forceNewNativeThread: true });
          assert.notEqual(initial.nativeThreadRef?.nativeId, replacement.nativeThreadRef?.nativeId);
          return replacement.nativeThreadRef!.nativeId!;
        }),
      );
      const resumed = yield* instance.orchestrationAdapter.openSession({
        ...base,
        initialNativeThreadId: native,
        requireInitialNativeThread: true,
      });
      assert.equal((yield* resumed.ensureThread(base)).nativeThreadRef?.nativeId, native);
      yield* startMockTurn(siblingRuntime, sibling, yield* siblingRuntime.ensureThread(sibling), 1);
      const terminal = yield* siblingRuntime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.equal(terminal._tag === "Some" ? terminal.value.status : undefined, "completed");
      const requests = (yield* log)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const newSessions = requests.filter(({ method }) => method === "session/new");
      assert.deepEqual(
        newSessions.map(({ mcpCount }) => mcpCount),
        [0, 1, 0, 1, 0],
      );
      assert.deepEqual(
        newSessions.flatMap(({ mcpExposures }) => mcpExposures),
        ["deferred-proxy", "deferred-proxy"],
      );
      assert.equal(new Set(newSessions.map(({ pid }) => pid)).size, 1);
      const resumedSessions = requests.filter(({ method }) => method === "session/resume");
      assert.deepEqual(
        resumedSessions.map(({ sessionId, mcpCount }) => [sessionId, mcpCount]),
        [
          [native, 1],
          [native, 0],
        ],
      );
      assert.notEqual(resumedSessions[0]?.pid, resumedSessions[1]?.pid);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("uses pushed effort options when the model setter omits its configuration snapshot", () =>
  Effect.gen(function* () {
    const { instance, cwd, log } = yield* makeFixture("config-notification");
    const base = openInput(cwd);
    const runtime = yield* instance.orchestrationAdapter.openSession(base);
    const thread = yield* runtime.ensureThread(base);
    yield* startMockTurn(
      runtime,
      {
        ...base,
        modelSelection: {
          instanceId,
          model: "model-two",
          options: [{ id: "reasoning_effort", value: "max" }],
        },
      },
      thread,
      1,
    );
    const requests = (yield* log)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      requests
        .filter(({ method }) => method === "session/set_config_option")
        .map(({ configId }) => configId),
      ["model", "reasoning_effort"],
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("publishes only the two offered DSH approval actions and sends back Reject", () =>
  Effect.gen(function* () {
    const { instance, cwd } = yield* makeFixture("approval");
    const input = openInput(cwd);
    const runtime = yield* instance.orchestrationAdapter.openSession(input);
    const providerThread = yield* runtime.ensureThread(input);
    yield* startMockTurn(runtime, input, providerThread, 1);
    const [pending, approval] = yield* runtime.events.pipe(
      Stream.filter(
        (event) =>
          event.type === "runtime_request.updated" ||
          (event.type === "turn_item.updated" && event.turnItem.type === "approval_request"),
      ),
      Stream.take(2),
      Stream.runCollect,
    );
    if (
      pending?.type !== "runtime_request.updated" ||
      approval?.type !== "turn_item.updated" ||
      approval.turnItem.type !== "approval_request"
    )
      return assert.fail("Missing approval");
    assert.deepEqual(approval.turnItem.options, [
      { decision: "accept", label: "Allow once" },
      { decision: "decline", label: "Reject" },
    ]);
    yield* runtime.respondToRuntimeRequest({
      requestId: pending.runtimeRequest.id,
      decision: "decline",
    });
    const terminal = yield* runtime.events.pipe(
      Stream.filter((event) => event.type === "turn.terminal"),
      Stream.runHead,
    );
    assert.equal(terminal._tag === "Some" ? terminal.value.status : undefined, "completed");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("removes only the DeepSeek key from the copied home credentials", () =>
  Effect.gen(function* () {
    const { instance, cwd, home } = yield* makeFixture("home-credentials");
    yield* instance.orchestrationAdapter.openSession(openInput(cwd));
    const fs = yield* FileSystem.FileSystem;
    assert.equal(yield* fs.readFileString(home + "/.credentials.yaml"), homeCredentials);
    assert.equal(
      yield* fs.readFileString(home + "/runtime/credentials.yaml"),
      "version: 1\nrefs:\n  OTHER_PROVIDER_KEY: retained\n",
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
