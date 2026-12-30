import {
  EnvironmentId,
  ProviderInstanceId,
  RunAttemptId,
  type ServerProviderModel,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import { TestClock } from "effect/testing";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { codexThreadLoadParams } from "./CodexAdapterV2.threads.ts";
import { buildCodexTurnStartParams, CODEX_THREAD_CONFIG } from "./codexTurnStart.ts";
import {
  CODEX_TEST_MODEL_SELECTION,
  CODEX_TEST_RUNTIME_POLICY,
  makeCodexTestTurnInput,
  makeCodexReplayTurn,
  codexReplayPreamble,
  makeCodexReplayTranscript,
  withReplayRequestId,
  withConfigReadBeforeTurnStart,
  makeCodexReplayHarness,
  BG_NATIVE_THREAD,
  BG_NATIVE_TURN,
  BG_COMMAND_ITEM,
  BG_PROMPT,
  backgroundCommandItem,
} from "./CodexAdapterV2.testkit.ts";
import { provideAdapterTestServices } from "./adapterTestServices.testkit.ts";

describe("CodexAdapterV2 post-settle continuation", () => {
  it.effect.each([
    { version: "0.180.0", enabled: false, feature: undefined },
    { version: "0.162.0", enabled: true, feature: true },
    { version: "0.163.0-alpha.1", enabled: true, feature: true },
    {
      version: "0.163.0",
      enabled: true,
      feature: { enabled: true, model_async_compact_threshold_percent: 85 },
    },
    {
      version: "0.180.0",
      enabled: true,
      feature: { enabled: true, model_async_compact_threshold_percent: 85 },
    },
  ])(
    "loads the catalog effort and background compaction ($version, $enabled)",
    ({ version, enabled, feature }) =>
      Effect.gen(function* () {
        const nativeThreadId = "load-settings";
        const nativeTurnId = "turn";
        const entries = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId,
          prompt: "work",
          effort: "medium",
          threadConfig: {
            model_reasoning_effort: "medium",
            ...(feature === undefined
              ? {}
              : {
                  "features.async_compaction": feature,
                  suppress_unstable_features_warning: true,
                }),
          },
          cliVersion: version,
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "load-settings",
            entries: [
              ...entries,
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          Effect.succeed<ReadonlyArray<ServerProviderModel>>([
            {
              slug: CODEX_TEST_MODEL_SELECTION.model,
              name: "Catalog test",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    type: "select",
                    options: [{ id: "medium", label: "Medium", isDefault: true }],
                    currentValue: "medium",
                  },
                ],
              },
            },
          ]),
          { backgroundCompaction: Effect.succeed(enabled) },
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("effort-attempt"),
            text: "work",
          }),
        );
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, "completed");
      }).pipe(provideAdapterTestServices),
  );

  it.effect("reloads the open thread with its effort when background compaction is enabled", () =>
    Effect.gen(function* () {
      let enabled = false;
      const nativeThreadId = "reload";
      const nativeTurnId = "turn";
      const entries = withConfigReadBeforeTurnStart(
        codexReplayPreamble({
          nativeThreadId,
          nativeTurnId,
          prompt: "work",
          cliVersion: "0.180.0",
          effort: "high",
        }),
      );
      const start = entries.findIndex(
        (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
      );
      const preamble = entries.slice(0, start);
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "reload-settings",
          entries: [
            ...preamble,
            {
              type: "expect_outbound",
              frame: { id: 6, method: "thread/unsubscribe", params: { threadId: nativeThreadId } },
            },
            { type: "emit_inbound", frame: { id: 6, result: { status: "unsubscribed" } } },
            {
              type: "emit_inbound",
              frame: { method: "thread/closed", params: { threadId: nativeThreadId } },
            },
            {
              type: "expect_outbound",
              frame: {
                id: 7,
                method: "thread/resume",
                params: {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  config: {
                    ...CODEX_THREAD_CONFIG,
                    model_reasoning_effort: "high",
                    "features.async_compaction": {
                      enabled: true,
                      model_async_compact_threshold_percent: 85,
                    },
                    suppress_unstable_features_warning: true,
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              frame: { id: 7, result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } } },
            },
            withReplayRequestId(entries[start]!, 8),
            withReplayRequestId(entries[start + 1]!, 8),
            ...entries.slice(start + 2),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { backgroundCompaction: Effect.sync(() => enabled), explicitConfigReads: true },
      );
      enabled = true;
      yield* harness.runtime.startTurn({
        ...makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("reload"),
          text: "work",
        }),
        modelSelection: {
          ...CODEX_TEST_MODEL_SELECTION,
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      });
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each(["terminal", "subagent"] as const)(
    "defers the compaction reload until the thread's background %s finishes",
    (work) =>
      Effect.gen(function* () {
        let enabled = false;
        const requests: Array<string> = [];
        const childThreadId = "deferred-reload-child";
        const childTurnId = "deferred-reload-child-turn";
        const notify = (method: string, params: unknown) => ({
          type: "emit_inbound" as const,
          label: method,
          frame: { method, params },
        });
        const exchange = (id: number, method: string, params: unknown, result: unknown) => [
          { type: "expect_outbound" as const, label: method, frame: { id, method, params } },
          { type: "emit_inbound" as const, label: method, frame: { id, result } },
        ];
        const turn = (
          id: string,
          status: "inProgress" | "completed",
          threadId = BG_NATIVE_THREAD,
        ) =>
          notify(status === "completed" ? "turn/completed" : "turn/started", {
            threadId,
            turn: makeCodexReplayTurn({ id, status }),
          });
        const command = (status: "inProgress" | "completed") =>
          notify(status === "completed" ? "item/completed" : "item/started", {
            item: backgroundCommandItem(status),
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            ...(status === "completed" ? { completedAtMs: 2 } : { startedAtMs: 1 }),
          });
        const preamble = withConfigReadBeforeTurnStart(
          codexReplayPreamble({
            nativeThreadId: BG_NATIVE_THREAD,
            nativeTurnId: BG_NATIVE_TURN,
            prompt: BG_PROMPT,
            cliVersion: "0.180.0",
          }),
        );
        const turnStart = preamble.findIndex(
          (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
        );
        const startTurn = (id: number, nativeTurnId: string) => [
          withReplayRequestId(preamble[turnStart]!, id),
          {
            type: "emit_inbound" as const,
            label: "turn/start",
            frame: {
              id,
              result: { turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }) },
            },
          },
          turn(nativeTurnId, "inProgress"),
        ];
        const readConfig = (id: number) =>
          exchange(
            id,
            "config/read",
            { cwd: "/workspace", includeLayers: false },
            { config: {}, origins: {} },
          );
        // Only a retained command makes the settled turn list its live terminals.
        const next = work === "terminal" ? 8 : 7;
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `deferred-reload-${work}`,
            entries: [
              ...preamble,
              ...(work === "terminal"
                ? [command("inProgress")]
                : [
                    notify("item/completed", {
                      item: {
                        type: "subAgentActivity",
                        id: "deferred-reload-spawn",
                        kind: "started",
                        agentThreadId: childThreadId,
                        agentPath: "/root/reload_agent",
                      },
                      threadId: BG_NATIVE_THREAD,
                      turnId: BG_NATIVE_TURN,
                      completedAtMs: 1,
                    }),
                    turn(childTurnId, "inProgress", childThreadId),
                  ]),
              turn(BG_NATIVE_TURN, "completed"),
              ...(work === "terminal"
                ? exchange(
                    7,
                    "thread/backgroundTerminals/list",
                    { threadId: BG_NATIVE_THREAD },
                    { data: [{ processId: "4242" }], nextCursor: null },
                  )
                : []),
              ...readConfig(next),
              ...startTurn(next + 1, "during-work"),
              turn("during-work", "completed"),
              work === "terminal"
                ? command("completed")
                : turn(childTurnId, "completed", childThreadId),
              ...readConfig(next + 2),
              ...exchange(
                next + 3,
                "thread/unsubscribe",
                { threadId: BG_NATIVE_THREAD },
                { status: "unsubscribed" },
              ),
              notify("thread/closed", { threadId: BG_NATIVE_THREAD }),
              ...exchange(
                next + 4,
                "thread/resume",
                {
                  threadId: BG_NATIVE_THREAD,
                  excludeTurns: true,
                  config: {
                    ...CODEX_THREAD_CONFIG,
                    "features.async_compaction": {
                      enabled: true,
                      model_async_compact_threshold_percent: 85,
                    },
                    suppress_unstable_features_warning: true,
                  },
                },
                { thread: { id: BG_NATIVE_THREAD, updatedAt: 1782622450 } },
              ),
              ...startTurn(next + 5, "after-work"),
              turn("after-work", "completed"),
            ],
          }),
          undefined,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { backgroundCompaction: Effect.sync(() => enabled), explicitConfigReads: true },
        );
        const startTurnAttempt = Effect.fnUntraced(function* (attempt: string) {
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(attempt),
              text: BG_PROMPT,
            }),
          );
        });
        const commandStatuses = () =>
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM
              ? [event.turnItem.status]
              : [],
          );

        yield* startTurnAttempt("before");
        yield* harness.awaitTerminal(1);
        assert.isTrue(yield* harness.hasPendingBackgroundWork);

        enabled = true;
        yield* startTurnAttempt("during");
        yield* harness.awaitTerminal(2);
        assert.notInclude(requests, "thread/unsubscribe");
        yield* harness.until(() =>
          work === "terminal"
            ? commandStatuses().at(-1) === "completed"
            : harness.subagentUpdates().at(-1)?.subagent.status === "completed",
        );
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        assert.notInclude(commandStatuses(), "interrupted");

        yield* startTurnAttempt("after");
        yield* harness.awaitTerminal(3);
        assert.lengthOf(
          requests.filter((method) => method === "thread/unsubscribe"),
          1,
        );
        assert.deepEqual(
          harness.terminalEvents().map(({ status }) => status),
          ["completed", "completed", "completed"],
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it("keeps Codex's own threshold with a custom blocking limit or unreadable config", () => {
    for (const config of [undefined, { model_auto_compact_token_limit: 100000 }]) {
      const params = codexThreadLoadParams({
        threadId: null,
        mcpSession: undefined,
        config,
        models: [],
        backgroundCompaction: true,
        supportsCompactionThreshold: true,
      });
      assert.equal(params.config["features.async_compaction"], true);
    }
  });

  const replayCompaction = ({ cliVersion, restore }: { cliVersion: string; restore: boolean }) =>
    Effect.gen(function* () {
      const nativeThreadId = "context-thread";
      const nativeTurnId = "context-turn";
      // An explicit Standard must reach Codex, or Codex falls back to Daybreak.
      const modelSelection = {
        ...CODEX_TEST_MODEL_SELECTION,
        options: [{ id: "cyberAccessProgram", value: "standard" }],
      };
      const params = yield* buildCodexTurnStartParams({
        nativeThreadId,
        codexInput: [{ type: "text", text: "work" }],
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        modelSelection,
        hasHobotnicaMcp: true,
        browserToolsAvailable: true,
        cyberAccess: { defaultProgram: "daybreakBlue" },
      });
      assert.include(
        params.additionalContext?.hobotnica_orchestration_01?.value ?? "",
        "delegate_task",
      );
      const entries = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId,
        prompt: "work",
        cliVersion,
      });
      const transcript = makeCodexReplayTranscript({
        scenario: "restore-context",
        entries: [
          ...entries.slice(0, 5),
          {
            type: "expect_outbound",
            label: "context turn",
            frame: { id: 3, method: "turn/start", params },
          },
          ...entries.slice(6),
          {
            type: "emit_inbound",
            label: "compacted",
            frame: {
              method: "item/completed",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                item: { type: "contextCompaction", id: "compact-context" },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "done",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
          ...(restore
            ? [
                {
                  type: "expect_outbound" as const,
                  label: "restore context",
                  frame: {
                    id: 4,
                    method: "thread/inject_items",
                    params: {
                      threadId: nativeThreadId,
                      items: Object.entries(params.additionalContext ?? {}).map(([key, entry]) => ({
                        type: "message",
                        role: "developer",
                        content: [{ type: "input_text", text: `<${key}>${entry.value}</${key}>` }],
                      })),
                    },
                  },
                },
                { type: "emit_inbound" as const, label: "restored", frame: { id: 4, result: {} } },
              ]
            : []),
        ],
      });
      // Codex queues items injected mid-turn as pending input and samples again.
      const wireOrder: Array<string> = [];
      const restoreRequested = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        undefined,
        (method) =>
          method === "thread/inject_items"
            ? Effect.sync(() => wireOrder.push(method)).pipe(
                Effect.andThen(Deferred.succeed(restoreRequested, undefined)),
              )
            : Effect.void,
        undefined,
        undefined,
        undefined,
        (method) =>
          Effect.sync(() => {
            if (method === "item/completed" || method === "turn/completed") wireOrder.push(method);
          }),
        Effect.succeed<ReadonlyArray<ServerProviderModel>>([
          {
            slug: modelSelection.model,
            name: modelSelection.model,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "cyberAccessProgram",
                  label: "Cyber Access",
                  type: "select",
                  options: [
                    { id: "standard", label: "Standard" },
                    { id: "daybreakBlue", label: "Daybreak Blue", isDefault: true },
                  ],
                  currentValue: "daybreakBlue",
                },
              ],
            },
          },
        ]),
      );
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test"),
        threadId: harness.threadId,
        providerSessionId: "context-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer test",
        browserToolsAvailable: true,
      });
      yield* harness.runtime.startTurn({
        ...makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("context-attempt"),
          text: "work",
        }),
        modelSelection,
      });
      yield* harness.firstTerminal;
      if (restore) yield* Deferred.await(restoreRequested);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      assert.deepEqual(wireOrder, [
        "item/completed",
        "turn/completed",
        ...(restore ? ["thread/inject_items"] : []),
      ]);
    }).pipe(provideAdapterTestServices);

  it.effect.each([
    { cliVersion: "0.170.0", restore: true },
    { cliVersion: "unknown", restore: true },
    { cliVersion: "0.171.0", restore: false },
    { cliVersion: "1.0.0", restore: false },
  ])("sends initial context and restores it only if lost by Codex $cliVersion", replayCompaction);

  it.effect("compacts Codex with the native RPC and completes the compaction turn", () =>
    Effect.gen(function* () {
      const nativeThreadId = "compact-thread";
      const nativeTurnId = "compact-turn";
      const item = { type: "contextCompaction", id: "compact-item" };
      const transcript = makeCodexReplayTranscript({
        scenario: "native-compaction",
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "unused" }).slice(0, 5),
          {
            type: "expect_outbound",
            label: "compact",
            frame: {
              id: 3,
              method: "thread/compact/start",
              params: { threadId: nativeThreadId },
            },
          },
          { type: "emit_inbound", label: "compact", frame: { id: 3, result: {} } },
          {
            type: "emit_inbound",
            label: "start",
            frame: {
              method: "turn/started",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
              },
            },
          },
          ...(["item/started", "item/completed"] as const).map((method) => ({
            type: "emit_inbound" as const,
            label: method,
            frame: { method, params: { threadId: nativeThreadId, turnId: nativeTurnId, item } },
          })),
          {
            type: "emit_inbound",
            label: "complete",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      assert.isDefined(harness.runtime.compactThread);
      yield* harness.runtime.compactThread!(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("compact-attempt"),
          text: "/compact",
        }),
      );
      yield* harness.firstTerminal;
      const items = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "compaction"
          ? [event.turnItem]
          : [],
      );
      assert.deepEqual(
        items.map((entry) => entry.status),
        ["running", "completed"],
      );
      assert.equal(items[0]?.id, items[1]?.id);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(provideAdapterTestServices),
  );

  it.effect("releases an acknowledged compaction with no native turn", () =>
    Effect.gen(function* () {
      const nativeThreadId = "compact-without-start";
      const nativeTurnId = "turn-after-compaction";
      const acknowledged = yield* Deferred.make<void>();
      const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: nativeThreadId,
          entries: [
            ...preamble.slice(0, 5),
            {
              type: "expect_outbound",
              frame: {
                id: 3,
                method: "thread/compact/start",
                params: { threadId: nativeThreadId },
              },
            },
            { type: "emit_inbound", label: "compact-ack", frame: { id: 3, result: {} } },
            ...preamble.slice(5).map((entry) => withReplayRequestId(entry, 4)),
          ],
        }),
        undefined,
        undefined,
        undefined,
        (entry) =>
          entry.label === "compact-ack" ? Deferred.succeed(acknowledged, undefined) : Effect.void,
      );
      const input = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("compact-no-native-turn"),
        text: "/compact",
      });
      const compact = yield* harness.runtime.compactThread!(input).pipe(
        Effect.exit,
        Effect.forkScoped,
      );
      yield* Deferred.await(acknowledged);
      yield* TestClock.adjust("2 minutes");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(compact)));
      yield* harness.runtime.startTurn({
        ...input,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("after-compaction"),
        message: { ...input.message, text: "Continue." },
      });
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId,
        ),
      );
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("resumes an unsubscribed thread on the next turn after compaction reload fails", () =>
    Effect.gen(function* () {
      let enabled = false;
      const nativeThreadId = "reload-retry";
      const nativeTurnId = "turn-reload-retry";
      const entries = withConfigReadBeforeTurnStart(
        codexReplayPreamble({
          nativeThreadId,
          nativeTurnId,
          prompt: "work",
          cliVersion: "0.180.0",
          effort: "high",
        }),
      );
      const start = entries.findIndex(
        (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
      );
      const preamble = entries.slice(0, start);
      const resumeParams = {
        threadId: nativeThreadId,
        excludeTurns: true,
        config: {
          ...CODEX_THREAD_CONFIG,
          model_reasoning_effort: "high",
          "features.async_compaction": {
            enabled: true,
            model_async_compact_threshold_percent: 85,
          },
          suppress_unstable_features_warning: true,
        },
      };
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "reload-resume-failure-retry",
          entries: [
            ...preamble,
            {
              type: "expect_outbound",
              frame: { id: 6, method: "thread/unsubscribe", params: { threadId: nativeThreadId } },
            },
            { type: "emit_inbound", frame: { id: 6, result: { status: "unsubscribed" } } },
            {
              type: "emit_inbound",
              frame: { method: "thread/closed", params: { threadId: nativeThreadId } },
            },
            {
              type: "expect_outbound",
              frame: { id: 7, method: "thread/resume", params: resumeParams },
            },
            {
              type: "emit_inbound",
              frame: { id: 7, error: { code: -32000, message: "transient resume failure" } },
            },
            // Second attempt re-applies the evicted thread name, reads config, and retries thread/resume without a second unsubscribe.
            {
              type: "expect_outbound",
              frame: {
                id: 8,
                method: "thread/name/set",
                params: { threadId: nativeThreadId, name: "Codex continuation test" },
              },
            },
            { type: "emit_inbound", frame: { id: 8, result: {} } },
            {
              type: "expect_outbound",
              frame: {
                id: 9,
                method: "config/read",
                params: { cwd: "/workspace", includeLayers: false },
              },
            },
            { type: "emit_inbound", frame: { id: 9, result: { config: {}, origins: {} } } },
            {
              type: "expect_outbound",
              frame: { id: 10, method: "thread/resume", params: resumeParams },
            },
            {
              type: "emit_inbound",
              frame: {
                id: 10,
                result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } },
              },
            },
            withReplayRequestId(entries[start]!, 11),
            withReplayRequestId(entries[start + 1]!, 11),
            ...entries.slice(start + 2),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { backgroundCompaction: Effect.sync(() => enabled), explicitConfigReads: true },
      );
      enabled = true;
      const turnInput = {
        ...makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("reload-attempt-1"),
          text: "work",
        }),
        modelSelection: {
          ...CODEX_TEST_MODEL_SELECTION,
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      };
      const firstExit = yield* harness.runtime.startTurn(turnInput).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(firstExit));
      yield* harness.runtime.startTurn({
        ...turnInput,
        attemptId: RunAttemptId.make("reload-attempt-2"),
      });
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("preserves updated_at when restoring external app context after compaction", () =>
    Effect.gen(function* () {
      const nativeThreadId = "restore-updated-at-thread";
      const nativeTurnId = "restore-updated-at-turn";
      const updatedAt = "2026-12-30T01:02:03.000Z";
      const appContext = [{ key: "mcp_app_item-1", text: "Pressed: green", updatedAt }];
      const params = yield* buildCodexTurnStartParams({
        nativeThreadId,
        codexInput: [{ type: "text", text: "work" }],
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        appContext,
      });
      const entries = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId,
        prompt: "work",
        cliVersion: "0.170.0",
      });
      const restored = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "restore-context-updated-at",
          entries: [
            ...entries.slice(0, 5),
            {
              type: "expect_outbound",
              label: "context turn",
              frame: { id: 3, method: "turn/start", params },
            },
            ...entries.slice(6),
            {
              type: "emit_inbound",
              frame: {
                method: "item/completed",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  item: { type: "contextCompaction", id: "compact-1" },
                },
              },
            },
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
            {
              type: "expect_outbound",
              frame: {
                id: 4,
                method: "thread/inject_items",
                params: {
                  threadId: nativeThreadId,
                  items: [
                    {
                      type: "message",
                      role: "user",
                      content: [
                        {
                          type: "input_text",
                          text: `<external_mcp_app_item-1 updated_at="${updatedAt}">Pressed: green</external_mcp_app_item-1>`,
                        },
                      ],
                    },
                  ],
                },
              },
            },
            { type: "emit_inbound", frame: { id: 4, result: {} } },
          ],
        }),
        undefined,
        (method) =>
          method === "thread/inject_items" ? Deferred.succeed(restored, undefined) : Effect.void,
      );
      yield* harness.runtime.startTurn({
        ...makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("restore-updated-at"),
          text: "work",
        }),
        appContext,
      });
      yield* harness.firstTerminal;
      yield* Deferred.await(restored);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );
});
