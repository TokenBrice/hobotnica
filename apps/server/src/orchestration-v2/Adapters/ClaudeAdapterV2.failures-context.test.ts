import * as NodePath from "node:path";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { beforeEach, vi } from "vite-plus/test";
import {
  MessageId,
  type ModelSelection,
  OrchestrationV2ProviderTurnTokenUsage,
  ProviderInstanceId,
  RunAttemptId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Scheduler from "effect/Scheduler";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { claudeProviderTurnTokenUsage, claudeTurnOutcomeFromResult } from "./claudeTurnResult.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import {
  DEFAULT_CLAUDE_SETTINGS,
  CLAUDE_TEST_MODEL_SELECTION,
  CLAUDE_TEST_RUNTIME_POLICY,
  makeClaudeTestTurnInput,
  WAKE_NATIVE_SESSION,
  WAKE_ASSISTANT_TEXT,
  claudeSdkFrame,
  makeAssistantTextFrame,
  makeAssistantErrorFrame,
  makeResultFrame,
  turnOneResult,
  wakeAssistant,
  wakeTurnInit,
  yieldTicks,
  makeWakeHarnessWithOptions,
  makeWakeHarness,
  usageSnapshotFrame,
  zeroUsage,
  startScheduleWakeupTurn,
} from "./ClaudeAdapterV2.testkit.ts";
import { provideAdapterTestServices } from "./adapterTestServices.testkit.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const sdk = await importOriginal<typeof ClaudeSdk>();
  return { ...sdk, query: vi.fn(sdk.query), resolveSettings: vi.fn() };
});

beforeEach(() => {
  vi.mocked(ClaudeSdk.resolveSettings).mockReset().mockResolvedValue({
    effective: {},
    provenance: {},
    sources: [],
  });
});

const decodeProviderTurnTokenUsage = Schema.decodeSync(OrchestrationV2ProviderTurnTokenUsage);

describe("ClaudeAdapterV2 context usage", () => {
  it.each([
    { fiveMinute: 300, oneHour: 0, expiresAt: "2026-08-29T00:05:00.000Z" },
    { fiveMinute: 0, oneHour: 300, expiresAt: "2026-08-29T01:00:00.000Z" },
    { fiveMinute: 100, oneHour: 200, expiresAt: "2026-08-29T00:05:00.000Z" },
    { fiveMinute: 0, oneHour: 0, expiresAt: undefined },
  ])("dates cache expiry from request start for $fiveMinute/$oneHour tokens", (sample) => {
    const usage = claudeProviderTurnTokenUsage(
      {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 200_000,
        cache_creation: {
          ephemeral_1h_input_tokens: sample.oneHour,
          ephemeral_5m_input_tokens: sample.fiveMinute,
        },
      },
      null,
      "2026-08-29T00:03:00.000Z",
      "",
      DateTime.makeUnsafe("2026-08-29T00:00:00.000Z"),
    );
    assert.strictEqual(usage.promptCacheExpiresAt, sample.expiresAt);
  });

  it("counts missing, negative, or non-finite usage fields as zero", () => {
    const partialUsage = claudeProviderTurnTokenUsage(
      {
        input_tokens: 1_200,
        cache_creation_input_tokens: Number.NaN,
        cache_read_input_tokens: -5,
        output_tokens: undefined,
      },
      200_000,
      "2026-08-29T00:03:00.000Z",
    );
    assert.deepEqual(decodeProviderTurnTokenUsage(partialUsage), {
      usedTokens: 1_200,
      maxTokens: 200_000,
      inputTokens: 1_200,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      updatedAt: "2026-08-29T00:03:00.000Z",
    });
  });
});

describe("ClaudeAdapterV2 background wake turns", () => {
  it.effect.each([
    { stop: "never", restart: false },
    { stop: "queued", restart: false },
    { stop: "queued", restart: true },
    { stop: "expiring", restart: true },
  ] as const)(
    "settles an unyielded idle compact once (stop: $stop, restart: $restart)",
    ({ stop, restart }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(0);
        const offered = yield* Deferred.make<Effect.Effect<boolean>>();
        const closed = yield* Deferred.make<void>();
        const harness = yield* makeWakeHarnessWithOptions({
          freshQueueOnReopen: true,
          close: (messages) =>
            Queue.shutdown(messages).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
          offer: (_message, beforeYield) =>
            beforeYield === undefined
              ? Effect.void
              : Deferred.succeed(offered, beforeYield).pipe(Effect.asVoid),
        });
        const turn = (ordinal: number, text: string) =>
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: DateTime.makeUnsafe(0),
            attemptId: RunAttemptId.make(`queued-compact-${ordinal}`),
            text,
            attachments: [],
            providerTurnOrdinal: ordinal,
          });
        yield* harness.runtime.compactThread!({
          ...turn(1, "/compact"),
          maintenanceExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(100)),
        });
        yield* harness.until(() =>
          harness.events.some((event) => event.type === "provider_turn.updated"),
        );
        const started = harness.events.find((event) => event.type === "provider_turn.updated")!;
        yield* TestClock.adjust(100);
        const interrupt = harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: started.providerTurn.id,
          requestRuntimeRestart: restart,
        });
        const beforeYield = yield* Deferred.await(offered);
        if (stop === "queued") yield* interrupt;
        if (stop === "expiring") {
          const expiry = yield* beforeYield.pipe(
            Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
            Effect.forkChild,
          );
          yield* harness.until(() =>
            harness.events.some(
              (event) =>
                event.type === "provider_turn.updated" && event.providerTurn.status === "failed",
            ),
          );
          assert.lengthOf(harness.terminalEvents(), 0);
          yield* interrupt;
          assert.isFalse(yield* Fiber.join(expiry));
        } else {
          assert.isFalse(yield* beforeYield);
        }
        assert.equal(yield* Deferred.isDone(closed), restart);
        assert.isFalse(yield* beforeYield);
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.providerTurnId, started.providerTurn.id);
        assert.equal(terminal.runOrdinal, 1);
        if (stop === "queued") {
          assert.equal(terminal.status, "interrupted");
        } else {
          assert.equal(terminal.status, "failed");
          assert.deepInclude(terminal.failure, {
            code: "expired_before_dispatch",
            retryable: false,
          });
        }

        yield* harness.runtime.startTurn(turn(2, "Continue normally"));
        assert.equal(harness.processQueues.length, restart ? 2 : 1);
        assert.include(
          JSON.stringify(harness.offeredMessages[1]?.message.content),
          "Continue normally",
        );
        yield* harness.offerAndWait(turnOneResult);
        assert.deepInclude(yield* Queue.take(harness.terminalReceipts), { status: "completed" });
        assert.equal(harness.terminalEvents().length, 2);
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each(
    (["aborted_tools", "aborted_streaming"] as const).flatMap((terminalReason) =>
      [
        { steered: false, queryExits: false },
        { steered: true, queryExits: false },
        { steered: true, queryExits: true },
      ].map((scenario) => ({ terminalReason, ...scenario })),
    ),
  )("handles $terminalReason (steered=$steered, exits=$queryExits)", (scenario) =>
    Effect.gen(function* () {
      const { terminalReason, steered, queryExits } = scenario;
      const harness = yield* makeWakeHarness;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attemptId = RunAttemptId.make("attempt-steering-abort");
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId,
        text: "Audit the settings pages.",
        attachments: [],
      });
      yield* harness.runtime.startTurn(input);
      if (steered) {
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CLAUDE_PROVIDER,
            nativeTurnId: `turn:${attemptId}`,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-steering-abort"),
            text: "Include the hierarchy mock.",
            attachments: [],
          },
        });
        assert.equal(harness.offeredMessages[1]?.priority, "next");
      }
      const partialText = "The audit covers the `integ";
      if (!queryExits)
        yield* Queue.offer(
          harness.sdkMessages,
          makeAssistantTextFrame({
            uuid: "00000000-0000-4000-8000-000000000900",
            text: partialText,
          }),
        );
      yield* harness.offerAndWait(
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000901",
          result: "",
          terminalReason,
          usage: {
            input_tokens: 600,
            output_tokens: 40,
            cache_creation_input_tokens: 500,
            cache_read_input_tokens: 2000,
          },
        }),
      );
      if (queryExits) {
        yield* Queue.shutdown(harness.sdkMessages);
      } else if (steered) {
        yield* Queue.offer(harness.sdkMessages, wakeAssistant);
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000902",
            result: "Audit finished after the steer.",
            usage: {
              input_tokens: 3,
              output_tokens: 6,
              cache_creation_input_tokens: 2347,
              cache_read_input_tokens: 9455,
            },
          }),
        );
      }
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, queryExits ? "failed" : steered ? "completed" : "interrupted");
      if (steered && !queryExits && terminalReason === "aborted_streaming") {
        // The steer cut this reply off mid-stream; it must not read as a finished answer.
        const partial = harness.events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === partialText,
        );
        assert.equal(
          partial?.type === "turn_item.updated" ? partial.turnItem.status : undefined,
          "interrupted",
        );
      }
      if (steered) {
        if (!queryExits)
          assert.isTrue(
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message" &&
                event.turnItem.text === WAKE_ASSISTANT_TEXT,
            ),
          );
        const completed = harness.events.findLast(
          (event) => event.type === "provider_turn.updated",
        );
        assert.deepEqual(
          completed?.type === "provider_turn.updated"
            ? completed.providerTurn.turnTokenUsage
            : undefined,
          {
            usageScope: "main_agent",
            usageStatus: queryExits ? "partial" : "complete",
            hasSubagents: false,
            inputTokens: queryExits ? 3100 : 603 + 2847 + 11455,
            outputTokens: queryExits ? 40 : 46,
            cachedInputTokens: queryExits ? 2000 : 11455,
            cacheCreationTokens: queryExits ? 500 : 2847,
            ...(queryExits ? {} : { models: ["claude-sonnet-4-6"] }),
          },
        );
      }
      assert.lengthOf(harness.terminalEvents(), 1);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("announces usage-limit pauses once per window and again on a new turn", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      const resetsAt = Math.floor(DateTime.toEpochMillis(now) / 1000) + 7_200;
      const limit = (rateLimitType: "five_hour" | "seven_day" = "five_hour") =>
        claudeSdkFrame({
          type: "rate_limit_event",
          rate_limit_info: { status: "rejected", rateLimitType, resetsAt },
          uuid: "00000000-0000-4000-8000-000000000601",
          session_id: WAKE_NATIVE_SESSION,
        });
      const start = (ordinal: number) =>
        harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make(`attempt-claude-limit-${ordinal}`),
            providerTurnOrdinal: ordinal,
            text: "Continue.",
            attachments: [],
          }),
        );
      yield* start(1);
      yield* Queue.offer(harness.sdkMessages, limit());
      const pause = (yield* Queue.take(harness.systemNoticeReceipts)).turnItem;
      assert.equal(pause.type, "system_notice");
      if (pause.type !== "system_notice") return;
      assert.equal(
        pause.message,
        "Claude usage limit reached. This turn is paused until the 5-hour limit resets in 2h.",
      );
      assert.lengthOf(harness.terminalEvents(), 0);
      yield* Queue.offerAll(harness.sdkMessages, [
        limit(),
        limit("seven_day"),
        limit(),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000602",
          result: "Recovered.",
        }),
      ]);
      yield* Queue.take(harness.terminalReceipts);
      const notices = () =>
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
            ? [event.turnItem]
            : [],
        );
      assert.lengthOf(notices(), 2);
      yield* start(2);
      yield* Queue.offerAll(harness.sdkMessages, [
        limit(),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000603",
          result: "Done.",
        }),
      ]);
      yield* Queue.take(harness.terminalReceipts);
      assert.lengthOf(notices(), 3);
      assert.notEqual(notices()[0]?.id, notices()[2]?.id);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("keeps a later future-window event-supplied Claude reset over the embedded reset", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-embedded-limit-event"),
          text: "Continue.",
          attachments: [],
        }),
      );
      yield* Queue.offerAll(harness.sdkMessages, [
        claudeSdkFrame({
          type: "rate_limit_event",
          rate_limit_info: {
            status: "rejected",
            rateLimitType: "future_window",
            resetsAt: 1791807600,
          },
          uuid: "00000000-0000-4000-8000-000000000683",
          session_id: WAKE_NATIVE_SESSION,
        }),
        makeAssistantErrorFrame({
          uuid: "00000000-0000-4000-8000-000000000684",
          error: "rate_limit",
          apiErrorParams: {
            rate_limit_info: {
              status: "rejected",
              rateLimitType: "five_hour",
              resetsAt: 1791804000,
            },
          },
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000685",
          result: "Usage limit reached.",
          isError: true,
          apiErrorStatus: 429,
          terminalReason: "api_error",
        }),
      ]);
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(terminal.failure.class, "usage_limit");
      assert.equal(terminal.failure.resetAt, "2026-10-12T12:20:00.000Z");
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    {
      name: "an unflagged result with surrounding whitespace",
      isError: false,
      result: "  API Error: 400 Request rejected by a safeguard.\n",
      expected: "API Error: 400 Request rejected by a safeguard.",
    },
    {
      name: "a secret crossing the truncation boundary",
      isError: true,
      result: `API Error: 400 ${"x".repeat(440)} {"token":"${"synthetic-secret".repeat(100)}"} ${"y".repeat(100)}`,
      expected: `API Error: 400 ${"x".repeat(440)} {"token":"[REDACTED]"} `.padEnd(500, "y"),
    },
    {
      name: "an emoji crossing the truncation boundary",
      isError: true,
      result: `API Error: 400 ${"x".repeat(484)}\u{1F680} rejected by the upstream provider`,
      expected: `API Error: 400 ${"x".repeat(484)}`,
    },
    {
      name: "ordinary assistant text",
      isError: true,
      result: "I found three files.",
      expected: "Claude gave up after repeated API errors.",
    },
    {
      name: "a listed non-diagnostic error",
      isError: true,
      result: "API Error: 400 Request rejected.",
      errors: ["[ede_diagnostic] internal detail", "Tool execution failed: EACCES"],
      expected: "Tool execution failed: EACCES",
    },
    {
      name: "an HTTP 529 overload",
      isError: true,
      result: "API Error: 529 Specific overload detail.",
      apiErrorStatus: 529,
      expected: "Claude API is overloaded (529). Try again shortly.",
    },
    {
      name: "an HTTP 429 rate limit",
      isError: true,
      result: "API Error: 429 Specific rate limit detail.",
      apiErrorStatus: 429,
      expected: "Claude API rate limit reached. Try again later.",
    },
    {
      name: "a different terminal reason",
      isError: true,
      result: "API Error: 400 Request rejected.",
      terminalReason: "prompt_too_long" as const,
      expected:
        "Claude stopped: the prompt exceeds the model's context window. Run /compact or start a new thread.",
    },
    ...[
      {
        name: "a model version error rewritten by a custom endpoint",
        baseUrl: "https://gateway.example.test/v1",
        installed: "2.1.322",
        expected:
          "The custom API endpoint gateway.example.test reported Claude Code 2.1.280, but this session runs Claude Code 2.1.322. Running claude update will not fix this; the endpoint or a proxy behind it rewrote the version.",
      },
      { name: "a model version error without a custom endpoint", installed: "2.1.322" },
      {
        name: "a model version error from a Claude Code still below the required version",
        baseUrl: "https://gateway.example.test/v1",
        installed: "2.1.285",
      },
    ].map((row) => {
      const result =
        "API Error: 400 Claude Code 2.1.280 does not support this model; version 2.1.290 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.";
      return {
        ...row,
        isError: true,
        result,
        errors: undefined,
        apiErrorStatus: undefined,
        terminalReason: undefined,
        environment: {
          CLAUDE_CONFIG_DIR: "/synthetic/no-claude-config",
          ...(row.baseUrl === undefined ? {} : { ANTHROPIC_BASE_URL: row.baseUrl }),
        },
        expected: row.expected ?? result,
      };
    }),
  ])("reports terminal API error text for $name", (input) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions(
        "environment" in input ? { environment: input.environment } : undefined,
      );
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-specific-api-error"),
          text: "Continue.",
          attachments: [],
        }),
      );
      const apiErrorStatus = input.apiErrorStatus ?? 400;
      if ("installed" in input) {
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "init",
            uuid: "00000000-0000-4000-8000-000000000698",
            session_id: WAKE_NATIVE_SESSION,
            claude_code_version: input.installed,
          }),
        );
      }
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000699",
          result: input.result,
          terminalReason: input.terminalReason ?? "api_error",
          apiErrorStatus,
          isError: input.isError,
          ...(input.errors === undefined ? {} : { errors: input.errors }),
        }),
      );

      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(terminal.failure.message, input.expected);
      assert.equal(terminal.failure.code, `api_error_${apiErrorStatus}`);
      assert.equal(
        terminal.failure.class,
        apiErrorStatus === 429 ? "usage_limit" : "provider_error",
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect("names an expired Claude login instead of the terminal API error", () =>
    Effect.gen(function* () {
      const configDir = "/synthetic/Claude config";
      // The adapter resolves the cwd on the host, which adds a drive letter on Windows.
      const cwd = NodePath.resolve("/synthetic/project");
      const harness = yield* makeWakeHarnessWithOptions({
        environment: { CLAUDE_CONFIG_DIR: configDir },
      });
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-auth-failure"),
          text: "Continue.",
          attachments: [],
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd,
          }),
        }),
      );
      yield* Queue.offerAll(harness.sdkMessages, [
        makeAssistantErrorFrame({
          uuid: "00000000-0000-4000-8000-000000000606",
          error: "authentication_failed",
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000607",
          result: "API Error: 401 Credentials expired.",
          terminalReason: "api_error",
        }),
      ]);

      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.include(terminal.failure.message, "run `claude auth login`");
      assert.include(terminal.failure.message, configDir);
      assert.include(terminal.failure.message, JSON.stringify(cwd));
      assert.notInclude(terminal.failure.message, "repeated API errors");
    }).pipe(provideAdapterTestServices),
  );

  it.effect("shows a 403 permission error instead of the login hint", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-permission-denied"),
          text: "Continue.",
          attachments: [],
        }),
      );
      // Claude CLI 2.1.288 labels a 403 authentication_failed too.
      const cliText =
        "Failed to authenticate. API Error: 403 Your organization does not have access to this model.";
      yield* Queue.offerAll(harness.sdkMessages, [
        makeAssistantErrorFrame({
          uuid: "00000000-0000-4000-8000-000000000608",
          error: "authentication_failed",
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000609",
          result: cliText,
          isError: true,
          apiErrorStatus: 403,
          terminalReason: "api_error",
        }),
      ]);

      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(terminal.failure.message, cliText);
      assert.equal(terminal.failure.code, "api_error_403");
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    {
      name: "fails a /compact the usage limit stopped",
      limited: true,
      compaction: "failed",
      compact: true,
      status: "failed",
    },
    {
      name: "completes an unlimited failed /compact",
      limited: false,
      compaction: "failed",
      compact: true,
      status: "completed",
    },
    {
      name: "completes a successful limited /compact",
      limited: true,
      compaction: "success",
      compact: true,
      status: "completed",
    },
    {
      name: "completes a failed automatic compaction",
      limited: true,
      compaction: "failed",
      compact: false,
      status: "completed",
    },
  ] as const)("$name", ({ name, limited, compaction, compact, status }) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      const resetsAt = 1791991200;
      const compactError =
        "Error during compaction: You've hit your session limit · resets 5:20pm (Europe/Berlin).";
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make(`attempt-claude-compaction-${name}`),
          text: compact ? "/compact" : "Continue.",
          attachments: [],
        }),
      );
      // Failed /compact reports success without a terminal reason; status frames carry outcomes, including automatic compaction.
      const result = makeResultFrame({
        uuid: "00000000-0000-4000-8000-000000000613",
        result: compact ? "" : "Done.",
        numTurns: compact ? 0 : 1,
        terminalReason: null,
      });
      yield* Queue.offerAll(harness.sdkMessages, [
        ...(limited
          ? [
              claudeSdkFrame({
                type: "rate_limit_event",
                rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt },
                uuid: "00000000-0000-4000-8000-000000000611",
                session_id: WAKE_NATIVE_SESSION,
              }),
            ]
          : []),
        claudeSdkFrame({
          type: "system",
          subtype: "status",
          status: "compacting",
          uuid: "00000000-0000-4000-8000-000000000610",
          session_id: WAKE_NATIVE_SESSION,
        }),
        claudeSdkFrame({
          type: "system",
          subtype: "status",
          status: null,
          compact_result: compaction,
          ...(compaction === "failed"
            ? { compact_error: limited ? compactError : "Not enough messages to compact." }
            : {}),
          uuid: "00000000-0000-4000-8000-000000000612",
          session_id: WAKE_NATIVE_SESSION,
        }),
        claudeSdkFrame({
          type: "system",
          subtype: "informational",
          content: "Compaction finished; turn continues.",
          level: "warning",
          uuid: "00000000-0000-4000-8000-000000000614",
          session_id: WAKE_NATIVE_SESSION,
        }),
      ]);
      yield* Queue.take(harness.systemNoticeReceipts);
      const updates = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "compaction"
          ? [event.turnItem]
          : [],
      );
      assert.lengthOf(updates, 2);
      const [running, settled] = updates;
      assert.equal(running?.status, "running");
      assert.equal(settled?.status, compaction === "success" ? "completed" : "failed");
      assert.equal(
        settled?.type === "compaction" ? settled.summary : undefined,
        compaction === "failed"
          ? limited
            ? compactError
            : "Not enough messages to compact."
          : undefined,
      );
      assert.equal(settled?.id, running?.id);
      assert.equal(settled?.ordinal, running?.ordinal);
      assert.deepEqual(settled?.startedAt, running?.startedAt);
      assert.isNotNull(settled?.completedAt);
      assert.isEmpty(harness.terminalEvents());

      yield* Queue.offerAll(
        harness.sdkMessages,
        compact
          ? [
              // Claude Code echoes the command's stdout as a synthetic assistant message.
              claudeSdkFrame({
                ...makeAssistantTextFrame({
                  uuid: "00000000-0000-4000-8000-000000000615",
                  text: "Compacted.",
                }),
                local_command_source: "<local-command-stdout>Compacted.</local-command-stdout>",
              }),
              claudeSdkFrame({ ...result, local_command: "compact" }),
            ]
          : [result],
      );
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "compaction"
            ? [event.turnItem]
            : [],
        ),
        updates,
      );
      assert.equal(terminal.status, status);
      assert.equal(
        harness.events.some(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        ),
        !compact,
      );
      if (terminal.status !== "failed") return;
      assert.equal(terminal.failure.class, "usage_limit");
      assert.equal(terminal.failure.message, compactError);
      assert.equal(
        terminal.failure.resetAt,
        DateTime.formatIso(DateTime.makeUnsafe(resetsAt * 1000)),
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect("keeps an unreported /compact failure's reason on the compaction, not as a reply", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-compaction-unreported"),
          text: "/compact",
          attachments: [],
        }),
      );
      // Claude can refuse a /compact without a compact_result: the only reason is the result text.
      yield* Queue.offerAll(harness.sdkMessages, [
        claudeSdkFrame({
          type: "system",
          subtype: "status",
          status: "compacting",
          uuid: "00000000-0000-4000-8000-000000000620",
          session_id: WAKE_NATIVE_SESSION,
        }),
        claudeSdkFrame({
          ...makeAssistantTextFrame({
            uuid: "00000000-0000-4000-8000-000000000622",
            text: "Not enough messages to compact.",
          }),
          local_command_source:
            "<local-command-stdout>Not enough messages to compact.</local-command-stdout>",
        }),
        claudeSdkFrame({
          ...makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000621",
            result: "Not enough messages to compact.",
            numTurns: 0,
            terminalReason: null,
          }),
          local_command: "compact",
        }),
      ]);
      yield* Queue.take(harness.terminalReceipts);
      const settled = harness.events
        .flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "compaction"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      assert.equal(settled?.status, "failed");
      assert.equal(settled?.summary, "Not enough messages to compact.");
      assert.isFalse(
        harness.events.some(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        ),
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    { name: "parent limit", parentErrors: ["rate_limit"], expectedLimit: true },
    {
      name: "parent limit then nested response",
      parentErrors: ["rate_limit", "nested-ok"],
      expectedLimit: true,
    },
    { name: "nested limit", parentErrors: ["nested-limit"], expectedLimit: false },
    {
      name: "parent limit then parent response",
      parentErrors: ["rate_limit", "ok"],
      expectedLimit: false,
    },
  ])("classifies retried terminal API failures after $name", ({ parentErrors, expectedLimit }) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make(`attempt-claude-retry-${parentErrors.join("-")}`),
          text: "Continue.",
          attachments: [],
        }),
      );
      for (const [index, evidence] of parentErrors.entries()) {
        yield* Queue.offer(
          harness.sdkMessages,
          makeAssistantErrorFrame({
            uuid: `00000000-0000-4000-8000-00000000062${index}`,
            error: evidence.includes("limit") ? "rate_limit" : undefined,
            parentToolUseId: evidence.startsWith("nested") ? "nested-tool" : null,
            ...(evidence.includes("limit")
              ? {
                  apiErrorParams: {
                    rate_limit_info: {
                      status: "rejected",
                      rateLimitType: "five_hour",
                      resetsAt: 1790298600,
                    },
                  },
                }
              : {}),
          }),
        );
      }
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000629",
          result: "API Error",
          isError: true,
          terminalReason: "api_error",
        }),
      );

      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(terminal.failure.class, expectedLimit ? "usage_limit" : "provider_error");
      assert.equal(
        terminal.failure.resetAt,
        expectedLimit ? "2026-09-25T01:10:00.000Z" : undefined,
      );
      assert.equal(
        terminal.failure.message,
        expectedLimit
          ? "Claude usage limit reached. Send the message again once the limit resets."
          : "Claude gave up after repeated API errors.",
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    { status: 503, cooldown: "4m 6s", seconds: 246 },
    { status: 503, cooldown: "1h 2m 3s", seconds: 3723 },
    { status: 503, cooldown: "7s", seconds: 7 },
    { status: 503, cooldown: "0s", seconds: 0 },
    { status: 503, cooldown: "unknown", seconds: 0 },
    { status: 503, cooldown: "999999999999999999999999h", seconds: 0 },
    { status: 503, cooldown: "4m 6s", seconds: 0, errorType: "overloaded_error" },
    { status: 401, cooldown: "4m 6s", seconds: 0 },
    { status: 429, cooldown: "1h2m3s", seconds: 3723, proxy: true, sdkResetSeconds: 60 },
    { status: 429, cooldown: "1h2m3s", seconds: 7200, proxy: true, sdkResetSeconds: 7200 },
    { status: 429, cooldown: "1h2m3s", seconds: 0, proxy: true, sdkResetSeconds: null },
    {
      status: 429,
      cooldown: "nested 1h",
      seconds: 0,
      proxy: true,
      result:
        "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error (reset after 1h))",
    },
    {
      status: 429,
      cooldown: "outer cooldown",
      seconds: 60,
      proxy: true,
      result:
        "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (reset after 1m) (last error: All credentials for model upstream are cooling down (reset after 1h))",
    },
    {
      status: 429,
      cooldown: "untyped rejection",
      seconds: 8777,
      proxy: true,
      sdkResetSeconds: null,
      sdkLimitType: null,
      result:
        "API Error: Server is temporarily limiting requests (not your usage limit) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (reset after 2h26m17s)",
    },
  ])("recovers wrapped gateway limits with status $status and cooldown $cooldown", (input) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-gateway-limit"),
          text: "Continue.",
          attachments: [],
        }),
      );
      yield* Queue.offerAll(harness.sdkMessages, [
        ...(input.sdkResetSeconds !== undefined
          ? [
              claudeSdkFrame({
                type: "rate_limit_event",
                rate_limit_info: {
                  status: "rejected",
                  ...(input.sdkLimitType === null
                    ? { isUsingOverage: false }
                    : { rateLimitType: "five_hour" }),
                  ...(input.sdkResetSeconds === null
                    ? {}
                    : {
                        resetsAt: DateTime.toEpochMillis(now) / 1000 + input.sdkResetSeconds,
                      }),
                },
                uuid: "00000000-0000-4000-8000-000000000651",
                session_id: WAKE_NATIVE_SESSION,
              }),
            ]
          : []),
        makeAssistantErrorFrame({
          uuid: "00000000-0000-4000-8000-000000000652",
          error: input.proxy ? "rate_limit" : "server_error",
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000653",
          result:
            input.result ??
            (input.proxy
              ? `API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (reset after ${input.cooldown}) (last error: rate_limit_error: Please try again later.)`
              : `API Error: ${input.status} [claude/claude-opus-5-5] [429]: {"type":"error","error":{"type":"${input.errorType ?? "rate_limit_error"}","message":"Please try again later."}} (reset after ${input.cooldown}).`),
          terminalReason: "api_error",
          isError: true,
          apiErrorStatus: input.status,
        }),
      ]);
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(
        terminal.failure.class,
        input.seconds > 0 || input.proxy ? "usage_limit" : "provider_error",
      );
      if (input.seconds > 0) {
        assert.equal(terminal.failure.retryable, true);
        assert.equal(
          terminal.failure.resetAt,
          DateTime.formatIso(
            DateTime.makeUnsafe(DateTime.toEpochMillis(now) + input.seconds * 1_000),
          ),
        );
      } else {
        assert.equal(terminal.failure.resetAt, input.proxy ? null : undefined);
      }
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    { cooldown: " (reset after 1h2m3s)", seconds: 3723 },
    { cooldown: " (reset after 4m 6s) (last error: rate limited)", seconds: 246 },
    {
      cooldown:
        " (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (reset after 19h30m2s)",
      seconds: 70202,
    },
    {
      cooldown:
        " (last error: All credentials for model upstream are cooling down (reset after 1h)) (reset after 1m)",
      seconds: 60,
    },
    {
      cooldown: " (last error: Request rejected (429) (reset after 1h) (last error: rate limited))",
      seconds: 0,
    },
    { cooldown: "", seconds: 0 },
  ])("keeps a gateway's reset on a direct 429 with cooldown '$cooldown'", (input) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-direct-gateway-limit"),
          text: "Continue.",
          attachments: [],
        }),
      );
      // An API-key session reports a gateway 429 only as text, with no rate_limit_info.
      const result = `API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down${input.cooldown}`;
      yield* Queue.offerAll(harness.sdkMessages, [
        makeAssistantErrorFrame({
          uuid: "00000000-0000-4000-8000-000000000654",
          error: "rate_limit",
          text: result,
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000655",
          result,
          terminalReason: "api_error",
          isError: true,
          apiErrorStatus: 429,
        }),
      ]);
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(terminal.failure.class, "usage_limit");
      assert.equal(
        terminal.failure.resetAt,
        input.seconds > 0
          ? DateTime.formatIso(
              DateTime.makeUnsafe(DateTime.toEpochMillis(now) + input.seconds * 1_000),
            )
          : null,
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect("keeps the measured context when a usage limit ends the turn", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-limit-context"),
          text: "Continue.",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeAssistantTextFrame({ uuid: "00000000-0000-4000-8000-000000000660", text: "Working." }),
      );
      // The CLI answers a 429 with a locally generated frame that reports no usage.
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "assistant",
          message: {
            model: "<synthetic>",
            id: "00000000-0000-4000-8000-000000000661",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "You've hit your session limit" }],
            stop_reason: "stop_sequence",
            stop_sequence: "",
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
          parent_tool_use_id: null,
          error: "rate_limit",
          uuid: "00000000-0000-4000-8000-000000000661",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000662",
          result: "You've hit your session limit",
          terminalReason: "api_error",
          isError: true,
          apiErrorStatus: 429,
        }),
      );
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      const reportedContext = harness.events.flatMap((event) =>
        event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
          ? [event.providerTurn.tokenUsage.usedTokens]
          : [],
      );
      assert.deepEqual(reportedContext, [2]);
    }).pipe(provideAdapterTestServices),
  );

  const usageStreamFrame = (event: unknown, parentToolUseId: string | null = null) =>
    claudeSdkFrame({
      type: "stream_event",
      event,
      parent_tool_use_id: parentToolUseId,
      session_id: WAKE_NATIVE_SESSION,
      uuid: "usage-stream-frame",
    });

  const reportedContextTokens = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
    events.flatMap((event) =>
      event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
        ? [event.providerTurn.tokenUsage.usedTokens]
        : [],
    );

  it.effect("measures Claude context from the last main-model pass in an advisor response", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-advisor-context"),
          text: "Continue.",
          attachments: [],
        }),
      );
      const usage = {
        input_tokens: 4,
        cache_read_input_tokens: 1087272,
        cache_creation_input_tokens: 1222,
        output_tokens: 711,
        iterations: [
          {
            type: "message",
            input_tokens: 2,
            cache_read_input_tokens: 543529,
            cache_creation_input_tokens: 214,
            output_tokens: 268,
          },
          { type: "advisor_message", input_tokens: 545497, output_tokens: 3144 },
          {
            type: "message",
            input_tokens: 2,
            cache_read_input_tokens: 543743,
            cache_creation_input_tokens: 1008,
            output_tokens: 443,
          },
        ],
      };
      for (const frame of [
        usageStreamFrame({
          type: "message_start",
          message: { id: "msg_advisor", usage: zeroUsage },
        }),
        usageStreamFrame({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage,
        }),
        usageSnapshotFrame("msg_snapshot_only", "00000000-0000-4000-8000-000000000690", {
          ...zeroUsage,
          iterations: [
            ...usage.iterations,
            { type: "advisor_message", input_tokens: 547000, output_tokens: 25 },
          ],
        }),
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000691", result: "Done." }),
      ])
        yield* Queue.offer(harness.sdkMessages, frame);
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      assert.deepEqual(reportedContextTokens(harness.events), [545196, 545196]);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("reports context from final stream usage when the request starts at zero", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-zero-start-usage"),
          text: "Continue.",
          attachments: [],
        }),
      );
      // Some Anthropic-compatible proxies report zero usage at message_start
      // and the real counts on the final message_delta.
      const frames = [
        usageStreamFrame({
          type: "message_start",
          message: { id: "msg_first", usage: zeroUsage },
        }),
        usageSnapshotFrame("msg_first", "00000000-0000-4000-8000-000000000670", zeroUsage),
        usageStreamFrame(
          {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: { ...zeroUsage, input_tokens: 999_999, output_tokens: 9 },
          },
          "child-tool",
        ),
        usageStreamFrame({
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: { ...zeroUsage, input_tokens: 37_939, output_tokens: 184 },
        }),
        usageSnapshotFrame("msg_first", "00000000-0000-4000-8000-000000000671", zeroUsage),
        usageStreamFrame({
          type: "message_start",
          message: { id: "msg_second", usage: zeroUsage },
        }),
        usageSnapshotFrame("msg_second", "00000000-0000-4000-8000-000000000672", zeroUsage),
        usageStreamFrame({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { input_tokens: null, output_tokens: 12 },
        }),
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000673", result: "Done." }),
      ];
      for (const frame of frames) yield* Queue.offer(harness.sdkMessages, frame);
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "completed");
      assert.deepEqual(reportedContextTokens(harness.events), [38_123]);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("ignores empty stream usage frames and accepts partial usage deltas from proxies", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-empty-start-usage"),
          text: "Continue.",
          attachments: [],
        }),
      );
      // Some Anthropic-compatible proxies send an empty `usage: {}` object on
      // message_start or omit fields from message_delta / assistant snapshots.
      const frames = [
        usageStreamFrame({
          type: "message_start",
          message: { id: "msg_empty_first", usage: {} },
        }),
        usageSnapshotFrame("msg_empty_first", "00000000-0000-4000-8000-000000000674", {}),
        usageStreamFrame({
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: { input_tokens: 12_345 },
        }),
        usageStreamFrame({
          type: "message_start",
          message: { id: "msg_empty_second", usage: {} },
        }),
        usageSnapshotFrame("msg_empty_second", "00000000-0000-4000-8000-000000000675", {
          input_tokens: 12_500,
        }),
        usageStreamFrame({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 80 },
        }),
        usageStreamFrame({
          type: "message_start",
          message: { id: "msg_null_usage", usage: null },
        }),
        usageStreamFrame({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { input_tokens: 12_600, output_tokens: 40 },
        }),
        usageSnapshotFrame("msg_null_usage", "00000000-0000-4000-8000-000000000676", {}),
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000677", result: "Done." }),
      ];
      for (const frame of frames) yield* Queue.offer(harness.sdkMessages, frame);
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "completed");
      const tokenUsages = harness.events.flatMap((event) =>
        event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
          ? [decodeProviderTurnTokenUsage(event.providerTurn.tokenUsage)]
          : [],
      );
      assert.deepEqual(
        tokenUsages.map((usage) => ({
          usedTokens: usage.usedTokens,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cachedInputTokens: usage.cachedInputTokens,
        })),
        [
          { usedTokens: 12_345, inputTokens: 12_345, outputTokens: 0, cachedInputTokens: 0 },
          { usedTokens: 12_500, inputTokens: 12_500, outputTokens: 0, cachedInputTokens: 0 },
          { usedTokens: 12_580, inputTokens: 12_500, outputTokens: 80, cachedInputTokens: 0 },
          { usedTokens: 12_640, inputTokens: 12_600, outputTokens: 40, cachedInputTokens: 0 },
        ],
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect("measures a model outside the catalog against the window Claude reports", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const modelSelection = {
        instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
        model: "gateway-model",
      } satisfies ModelSelection;
      assert.strictEqual(harness.runtime.getModelContextWindow?.(modelSelection), undefined);
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-reported-context-window"),
          text: "Continue.",
          attachments: [],
          modelSelection,
        }),
      );
      const usage = { ...zeroUsage, input_tokens: 9_667, output_tokens: 2 };
      const frames = [
        usageStreamFrame({ type: "message_start", message: { id: "msg_gateway", usage } }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000680",
          result: "OK",
          modelUsage: {
            "gateway-model": {
              inputTokens: 9_667,
              outputTokens: 2,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              webSearchRequests: 0,
              costUSD: 0,
              contextWindow: 1_048_576,
              maxOutputTokens: 32_000,
            },
          },
        }),
      ];
      for (const frame of frames) yield* Queue.offer(harness.sdkMessages, frame);
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "completed");
      const windows = harness.events.flatMap((event) =>
        event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
          ? [event.providerTurn.tokenUsage.maxTokens]
          : [],
      );
      assert.deepEqual(windows, [null, 1_048_576]);
      assert.strictEqual(harness.runtime.getModelContextWindow?.(modelSelection), 1_048_576);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("merges cumulative stream usage into the message_start counts", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, autoCompactWindow: "150000" },
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-merged-stream-usage"),
          text: "Continue.",
          attachments: [],
        }),
      );
      const startUsage = {
        input_tokens: 10,
        output_tokens: 1,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 1_000,
      };
      const frames = [
        usageStreamFrame({
          type: "message_start",
          message: { id: "msg_native", usage: startUsage },
        }),
        usageSnapshotFrame("msg_native", "00000000-0000-4000-8000-000000000680", startUsage),
        usageStreamFrame({
          type: "message_delta",
          delta: { stop_reason: null, stop_sequence: null },
          usage: { input_tokens: null, output_tokens: 20 },
        }),
        usageStreamFrame({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: {
            input_tokens: 25,
            output_tokens: 50,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 1_000,
          },
        }),
        usageSnapshotFrame("msg_native", "00000000-0000-4000-8000-000000000681", startUsage),
        claudeSdkFrame({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 1_075, post_tokens: 400 },
          uuid: "00000000-0000-4000-8000-000000000682",
          session_id: WAKE_NATIVE_SESSION,
        }),
        usageSnapshotFrame("msg_native", "00000000-0000-4000-8000-000000000684", startUsage),
        usageStreamFrame({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { input_tokens: null, output_tokens: 60 },
        }),
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000683", result: "Done." }),
      ];
      for (const frame of frames) yield* Queue.offer(harness.sdkMessages, frame);
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "completed");
      assert.deepEqual(reportedContextTokens(harness.events), [1_211, 1_230, 1_075, 400]);
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
            ? [event.providerTurn.tokenUsage.autoCompactThreshold]
            : [],
        ),
        [117_000, 117_000, 117_000, 117_000],
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    { autoCompactWindow: "", model: "claude-sonnet-4-6", threshold: undefined },
    { autoCompactWindow: "150000", model: "claude-sonnet-4-6", threshold: 117_000 },
    { autoCompactWindow: "200000", model: "claude-sonnet-4-6", threshold: undefined },
    { autoCompactWindow: "650000", model: "claude-sonnet-4-6", threshold: undefined },
    { autoCompactWindow: "650000", model: "uncatalogued-model", threshold: 617_000 },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      threshold: 467_000,
    },
    {
      autoCompactWindow: "300000",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      threshold: 267_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      projectSettings: '{"autoCompactWindow":400000}',
      threshold: 367_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings:
        '{"autoCompactWindow":500000,"modelSettings":{"claude-opus-5-5":{"autoCompactWindow":450000}}}',
      threshold: 417_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      projectSettings: '{"modelSettings":{"claude-opus-5-5":{"autoCompactWindow":"auto"}}}',
      threshold: undefined,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      launchArgs: `--settings '{"autoCompactWindow":350000}'`,
      threshold: 317_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":"invalid"}',
      threshold: undefined,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000,}',
      threshold: undefined,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{/* invalid */ "autoCompactWindow":500000}',
      threshold: undefined,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000,"modelSettings":null}',
      threshold: 467_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      projectSettings: '{"autoCompactWindow":"auto"}',
      threshold: 467_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      projectSettings: '{"autoCompactWindow":50000}',
      threshold: 467_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings:
        '{"autoCompactWindow":500000,"modelSettings":{"claude-opus-5-5":{"autoCompactWindow":50000}}}',
      threshold: 467_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"300000"}}',
      threshold: 267_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      environment: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" },
      threshold: 267_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":400000,"autoCompactEnabled":false}',
      threshold: undefined,
    },
    {
      autoCompactWindow: "400000",
      model: "claude-opus-5-5",
      environment: { DISABLE_AUTO_COMPACT: "1" },
      threshold: undefined,
    },
  ])(
    "ignores stale snapshots after compaction and reports threshold $autoCompactWindow for $model",
    ({
      autoCompactWindow,
      model,
      threshold,
      userSettings,
      projectSettings,
      launchArgs,
      environment,
    }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-compact-" });
        const project = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-compact-" });
        if (userSettings !== undefined) {
          yield* fileSystem.writeFileString(path.join(home, "settings.json"), userSettings);
        }
        if (projectSettings !== undefined) {
          yield* fileSystem.makeDirectory(path.join(project, ".claude"));
          yield* fileSystem.writeFileString(
            path.join(project, ".claude", "settings.json"),
            projectSettings,
          );
        }
        const harness = yield* makeWakeHarnessWithOptions({
          settings: {
            ...DEFAULT_CLAUDE_SETTINGS,
            autoCompactWindow,
            homePath: home,
            launchArgs: launchArgs ?? "",
          },
          ...(environment === undefined ? {} : { environment }),
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-snapshot-usage-compaction"),
            text: "Continue.",
            attachments: [],
            modelSelection: { ...CLAUDE_TEST_MODEL_SELECTION, model },
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              ...CLAUDE_TEST_RUNTIME_POLICY,
              cwd: project,
            }),
          }),
        );
        const usage = { ...zeroUsage, input_tokens: 1_000, output_tokens: 75 };
        const frames = [
          usageSnapshotFrame("msg_fallback", "00000000-0000-4000-8000-000000000790", usage),
          claudeSdkFrame({
            type: "system",
            subtype: "compact_boundary",
            compact_metadata: { trigger: "auto", pre_tokens: 1_075, post_tokens: 400 },
            uuid: "00000000-0000-4000-8000-000000000791",
            session_id: WAKE_NATIVE_SESSION,
          }),
          usageSnapshotFrame("msg_fallback", "00000000-0000-4000-8000-000000000792", usage),
          // A new request after the boundary reports the compacted context.
          usageSnapshotFrame("msg_after", "00000000-0000-4000-8000-000000000793", {
            ...zeroUsage,
            input_tokens: 450,
            output_tokens: 10,
          }),
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000794", result: "Done." }),
        ];
        for (const frame of frames) yield* Queue.offer(harness.sdkMessages, frame);
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "completed");
        assert.deepEqual(reportedContextTokens(harness.events), [1_075, 400, 460]);
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
              ? [event.providerTurn.tokenUsage.autoCompactThreshold]
              : [],
          ),
          [threshold, threshold, threshold],
        );
      }).pipe(provideAdapterTestServices),
  );

  it.effect(
    "runs native compaction and keeps its context watermark separate from billed usage",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const compact = harness.runtime.compactThread;
        assert.isDefined(compact);
        if (compact === undefined) return;
        yield* compact(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("claude-native-compact-attempt"),
            modelSelection: {
              instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
              model: "gateway-model",
            },
            text: " /COMPACT ",
            attachments: [],
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "compact_boundary",
            compact_metadata: { trigger: "manual", pre_tokens: 1500, post_tokens: 400 },
            uuid: "00000000-0000-4000-8000-000000000201",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000202",
            result: "Compacted conversation.",
            modelUsage: {
              "gateway-model": {
                inputTokens: 1,
                outputTokens: 1,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 0,
                webSearchRequests: 0,
                costUSD: 0,
                contextWindow: 200_000,
                maxOutputTokens: 32_000,
              },
            },
          }),
        );
        yield* Queue.take(harness.terminalReceipts);

        assert.deepEqual(harness.offeredMessages[0]?.message.content, "/compact");
        const compaction = harness.events.find(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
        );
        assert.isDefined(compaction);
        if (compaction?.type === "turn_item.updated" && compaction.turnItem.type === "compaction") {
          assert.equal(compaction.turnItem.beforeTokenCount, 1500);
          assert.equal(compaction.turnItem.afterTokenCount, 400);
          assert.equal(compaction.turnItem.status, "completed");
        }
        const watermark = harness.events.find(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.tokenUsage?.usedTokens === 400,
        );
        assert.isDefined(watermark);
        const windows = harness.events.flatMap((event) =>
          event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
            ? [event.providerTurn.tokenUsage.maxTokens]
            : [],
        );
        assert.deepEqual(windows, [null, 200_000]);
        const completed = harness.events.findLast(
          (event) => event.type === "provider_turn.updated",
        );
        assert.equal(completed?.type, "provider_turn.updated");
        if (completed?.type === "provider_turn.updated") {
          assert.deepEqual(completed.providerTurn.turnTokenUsage, {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 1,
            outputTokens: 1,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            otherUsage: { inputTokens: 0, outputTokens: 0 },
          });
        }
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("shows automatic compaction before its boundary and completes the same item", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const observeCompactions = Effect.fnUntraced(function* (uuid: string) {
        // A later notice receipt confirms the event subscriber consumed preceding updates.
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "informational",
            content: "Context checkpoint",
            level: "warning",
            session_id: WAKE_NATIVE_SESSION,
            uuid,
          }),
        );
        yield* Queue.take(harness.systemNoticeReceipts);
        return harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "compaction"
            ? [event.turnItem]
            : [],
        );
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("claude-auto-compact-attempt"),
          text: "Continue working.",
          attachments: [],
        }),
      );
      for (const index of [1, 2]) {
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: "compacting",
            uuid: `00000000-0000-4000-8000-00000000021${index}`,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
      }
      const beforeBoundary = yield* observeCompactions("00000000-0000-4000-8000-000000000215");
      assert.lengthOf(beforeBoundary, 1);
      const running = beforeBoundary[0]!;
      assert.equal(running.status, "running");
      assert.isNull(running.completedAt);
      assert.isNotNull(running.startedAt);

      yield* TestClock.adjust(1_000);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "status",
          status: null,
          compact_result: "success",
          uuid: "00000000-0000-4000-8000-000000000222",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const reported = yield* observeCompactions("00000000-0000-4000-8000-000000000223");
      assert.lengthOf(reported, 2);
      assert.equal(reported[1]?.id, running.id);
      assert.equal(reported[1]?.status, "completed");
      assert.isUndefined(reported[1]?.afterTokenCount);
      assert.isEmpty(harness.terminalEvents());
      yield* TestClock.adjust(1_000);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 1500, post_tokens: 400 },
          uuid: "00000000-0000-4000-8000-000000000213",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const afterBoundary = yield* observeCompactions("00000000-0000-4000-8000-000000000216");
      assert.lengthOf(afterBoundary, 3);
      const completed = afterBoundary[2]!;
      assert.equal(completed.status, "completed");
      assert.equal(completed.id, running.id);
      assert.equal(completed.ordinal, running.ordinal);
      assert.deepEqual(completed.startedAt, running.startedAt);
      assert.equal(completed.beforeTokenCount, 1500);
      assert.equal(completed.afterTokenCount, 400);
      assert.deepEqual(completed.completedAt, reported[1]?.completedAt);

      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 2000, post_tokens: 500 },
          uuid: "00000000-0000-4000-8000-000000000217",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "status",
          status: "compacting",
          uuid: "00000000-0000-4000-8000-000000000218",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const nextCompactions = yield* observeCompactions("00000000-0000-4000-8000-000000000219");
      assert.lengthOf(nextCompactions, 5);
      const boundaryOnly = nextCompactions[3]!;
      const nextRunning = nextCompactions[4]!;
      assert.equal(boundaryOnly.status, "completed");
      assert.notEqual(boundaryOnly.id, completed.id);
      assert.isAbove(boundaryOnly.ordinal, completed.ordinal);
      assert.equal(boundaryOnly.beforeTokenCount, 2000);
      assert.equal(boundaryOnly.afterTokenCount, 500);
      assert.equal(nextRunning.status, "running");
      assert.notEqual(nextRunning.id, boundaryOnly.id);
      assert.isAbove(nextRunning.ordinal, boundaryOnly.ordinal);

      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "status",
          status: null,
          permissionMode: "default",
          uuid: "00000000-0000-4000-8000-000000000233",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      assert.deepEqual(
        yield* observeCompactions("00000000-0000-4000-8000-000000000234"),
        nextCompactions,
      );

      let retryRunning = nextRunning;
      for (const [index, outcome] of [
        { compact_result: "failed", compact_error: "Temporary compaction failure." },
        {},
      ].entries()) {
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: null,
            ...outcome,
            uuid: `00000000-0000-4000-8000-00000000024${index}`,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        const stopped = yield* observeCompactions(`00000000-0000-4000-8000-00000000025${index}`);
        assert.lengthOf(stopped, 6 + index * 2);
        const settled = stopped.at(-1)!;
        assert.equal(settled.id, retryRunning.id);
        assert.equal(settled.ordinal, retryRunning.ordinal);
        assert.deepEqual(settled.startedAt, retryRunning.startedAt);
        assert.equal(
          settled.status,
          outcome.compact_result === "failed" ? "failed" : "interrupted",
        );
        assert.equal(
          settled.title,
          outcome.compact_result === "failed"
            ? "Context compaction failed"
            : "Context compaction stopped",
        );
        assert.isNotNull(settled.completedAt);
        assert.isEmpty(harness.terminalEvents());

        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: "compacting",
            uuid: `00000000-0000-4000-8000-00000000026${index}`,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        const retried = yield* observeCompactions(`00000000-0000-4000-8000-00000000027${index}`);
        assert.lengthOf(retried, stopped.length + 1);
        retryRunning = retried.at(-1)!;
        assert.equal(retryRunning.status, "running");
        assert.notEqual(retryRunning.id, settled.id);
        assert.isAbove(retryRunning.ordinal, settled.ordinal);
      }

      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 3000, post_tokens: 600 },
          uuid: "00000000-0000-4000-8000-000000000220",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const allCompactions = yield* observeCompactions("00000000-0000-4000-8000-000000000221");
      assert.lengthOf(allCompactions, 10);
      assert.equal(allCompactions[9]?.id, retryRunning.id);
      assert.equal(allCompactions[9]?.ordinal, retryRunning.ordinal);
      assert.equal(allCompactions[9]?.status, "completed");
      assert.equal(allCompactions[9]?.beforeTokenCount, 3000);
      assert.equal(allCompactions[9]?.afterTokenCount, 600);

      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000214",
          result: "Work complete.",
        }),
      );
      yield* Queue.take(harness.terminalReceipts);
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "compaction"
            ? [event.turnItem]
            : [],
        ),
        allCompactions,
      );
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each([
    { outcome: "result", turnStatus: "completed", itemStatus: "failed" },
    { outcome: "interrupt", turnStatus: "interrupted", itemStatus: "interrupted" },
    { outcome: "interrupt_aborted", turnStatus: "interrupted", itemStatus: "interrupted" },
    { outcome: "query_exit", turnStatus: "failed", itemStatus: "failed" },
  ] as const)(
    "settles unfinished compaction before the $outcome terminal receipt",
    ({ outcome, turnStatus, itemStatus }) =>
      Effect.gen(function* () {
        const interruptSent = yield* Deferred.make<void>();
        const abortReported = yield* Deferred.make<void>();
        const harness = yield* makeWakeHarnessWithOptions({
          close: (sdkMessages) => Queue.shutdown(sdkMessages),
          ...(outcome === "interrupt_aborted"
            ? {
                interrupt: Deferred.succeed(interruptSent, undefined).pipe(
                  Effect.andThen(Deferred.await(abortReported)),
                ),
              }
            : {}),
        });
        const attemptId = RunAttemptId.make(`claude-compact-${outcome}`);
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId,
            text: "Continue.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: "compacting",
            uuid: "00000000-0000-4000-8000-000000000221",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        if (outcome === "query_exit") {
          yield* Queue.shutdown(harness.sdkMessages);
        } else if (outcome === "interrupt" || outcome === "interrupt_aborted") {
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const interrupting = yield* harness.runtime
            .interruptTurn({
              providerThread: harness.providerThread,
              providerTurnId: idAllocator.derive.providerTurn({
                driver: CLAUDE_PROVIDER,
                nativeTurnId: `turn:${attemptId}`,
              }),
            })
            .pipe(Effect.forkScoped);
          if (outcome === "interrupt_aborted") {
            // The CLI reports the aborted compaction as failed.
            yield* Deferred.await(interruptSent);
            yield* harness.offerAndWait(
              claudeSdkFrame({
                type: "system",
                subtype: "status",
                status: null,
                compact_result: "failed",
                compact_error: "API Error: Request was aborted.",
                uuid: "00000000-0000-4000-8000-000000000223",
                session_id: WAKE_NATIVE_SESSION,
              }),
            );
            yield* Deferred.succeed(abortReported, undefined);
          }
          yield* Fiber.join(interrupting);
        } else {
          yield* Queue.offer(
            harness.sdkMessages,
            makeResultFrame({
              uuid: "00000000-0000-4000-8000-000000000222",
              result: "Stopped before the boundary.",
            }),
          );
        }
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, turnStatus);
        const updates = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "compaction"
            ? [event.turnItem]
            : [],
        );
        assert.lengthOf(updates, 2);
        const [running, settled] = updates;
        assert.equal(running?.status, "running");
        assert.equal(settled?.status, itemStatus);
        assert.equal(
          settled?.title,
          itemStatus === "failed" ? "Context compaction failed" : "Context compaction stopped",
        );
        if (outcome === "interrupt_aborted") assert.isUndefined(settled?.summary);
        assert.equal(settled?.id, running?.id);
        assert.equal(settled?.ordinal, running?.ordinal);
        assert.deepEqual(settled?.startedAt, running?.startedAt);
        assert.isNotNull(settled?.completedAt);
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("resolves API retries on resumed assistant activity", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-api-retry"),
          text: "Open github.com.",
          attachments: [],
        }),
      );

      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "api_retry",
          attempt: 2,
          max_retries: 10,
          retry_delay_ms: 1_500,
          error_status: 529,
          error: "overloaded",
          uuid: "00000000-0000-4000-8000-000000000201",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const retryItems = () =>
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.retry !== undefined
            ? [event.turnItem]
            : [],
        );
      yield* harness.until(() => retryItems().length === 1);
      const runningRetry = retryItems()[0];
      assert.equal(runningRetry?.status, "running");
      assert.equal(runningRetry?.failure.code, "api_error_529");
      assert.deepEqual(runningRetry?.retry, {
        attempt: 2,
        maxAttempts: 10,
        retryDelayMs: 1_500,
      });

      // The stream starting again settles the retry before any assistant message completes.
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "stream_event",
          event: { type: "message_start", message: { id: "api-retry-recovered-message" } },
          parent_tool_use_id: null,
          session_id: WAKE_NATIVE_SESSION,
          uuid: "00000000-0000-4000-8000-000000000204",
        }),
      );
      yield* harness.until(() => retryItems().length === 2);
      assert.lengthOf(harness.terminalEvents(), 0);
      const recoveredRetry = retryItems()[1];
      assert.equal(recoveredRetry?.id, runningRetry?.id);
      assert.equal(recoveredRetry?.status, "completed");
      assert.equal(recoveredRetry?.title, "Provider recovered");
      yield* Queue.offer(
        harness.sdkMessages,
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-000000000202",
          text: "Opening GitHub.",
        }),
      );

      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000203",
          result: "Opened GitHub.",
        }),
      );
      yield* harness.awaitTerminal(1);
      // A recovered retry must not fire its budget later.
      yield* TestClock.adjust("10 minutes");
      assert.lengthOf(harness.terminalEvents(), 1);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(provideAdapterTestServices),
  );

  const apiRetryFrame = (uuid: string, attempt = 1) =>
    claudeSdkFrame({
      type: "system",
      subtype: "api_retry",
      attempt,
      max_retries: 400,
      retry_delay_ms: 600,
      error_status: 503,
      error: "server_error",
      uuid,
      session_id: WAKE_NATIVE_SESSION,
    });

  const offerApiRetry = (harness: Effect.Success<typeof makeWakeHarness>, uuid: string) =>
    Effect.gen(function* () {
      yield* Queue.offer(harness.sdkMessages, apiRetryFrame(uuid));
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "running",
        ),
      );
    });

  it.effect.each([
    "closed",
    "interrupt-hangs",
    "unconfirmed",
    "close-hangs",
    "synthetic",
    "late-retry",
  ] as const)("fails a turn whose API retries outlast the retry budget: %s", (response) =>
    Effect.gen(function* () {
      const interruptSent = yield* Deferred.make<void>();
      const closeRequested = yield* Deferred.make<void>();
      const releaseClose = yield* Deferred.make<void>();
      const harness = yield* makeWakeHarnessWithOptions({
        interrupt: Deferred.succeed(interruptSent, undefined).pipe(
          Effect.andThen(response === "interrupt-hangs" ? Effect.never : Effect.void),
        ),
        close: (sdkMessages) =>
          Deferred.succeed(closeRequested, undefined).pipe(
            Effect.andThen(
              response === "close-hangs"
                ? Deferred.await(releaseClose).pipe(Effect.andThen(Queue.shutdown(sdkMessages)))
                : response === "unconfirmed" || response === "late-retry"
                  ? Effect.void
                  : Queue.shutdown(sdkMessages),
            ),
          ),
      });
      yield* Effect.addFinalizer(() => Deferred.succeed(releaseClose, undefined));
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-retry-budget"),
          text: "Summarize the repo.",
          attachments: [],
        }),
      );
      yield* offerApiRetry(harness, "00000000-0000-4000-8000-000000000211");
      if (response === "synthetic") {
        // The CLI reports the API error as a <synthetic> assistant frame; that is not recovery.
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "assistant",
            message: {
              model: "<synthetic>",
              id: "retry-notice",
              type: "message",
              role: "assistant",
              content: [{ type: "text", text: "API Error: 503" }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
              },
            },
            parent_tool_use_id: null,
            uuid: "retry-notice",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
          ),
        );
      }
      yield* TestClock.adjust("9 minutes");
      assert.lengthOf(harness.terminalEvents(), 0);
      yield* TestClock.adjust("1 minute");
      yield* Deferred.await(interruptSent);
      if (response === "late-retry") {
        // An attempt that lands while the CLI has not confirmed the stop.
        yield* harness.offerAndWait(apiRetryFrame("00000000-0000-4000-8000-000000000213", 2));
      }
      if (response !== "closed" && response !== "synthetic") {
        yield* TestClock.adjust("20 seconds");
      }
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(terminal.failure.code, "api_error_503");
      assert.equal(terminal.retry?.attempt, response === "late-retry" ? 2 : 1);
      assert.lengthOf(harness.terminalEvents(), 1);
      assert.isTrue(yield* Deferred.isDone(closeRequested), "the query must be closed");
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("keeps the retry budget armed while only subagent frames arrive", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-retry-budget-subagent"),
          text: "Summarize the repo.",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(apiRetryFrame("root-retry"));
      yield* TestClock.adjust("5 minutes");
      yield* harness.offerAndWait(
        usageStreamFrame({ type: "message_start", message: { id: "child-message" } }, "child-tool"),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "assistant",
          message: {
            model: "claude-sonnet-5-6",
            id: "child-message",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "Still reading." }],
            stop_reason: null,
            stop_sequence: null,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
          parent_tool_use_id: "child-tool",
          uuid: "child-assistant",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const retryStatuses = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "error" &&
        event.turnItem.retry !== undefined
          ? [event.turnItem.status]
          : [],
      );
      assert.deepEqual(retryStatuses, ["running"]);
      assert.lengthOf(harness.terminalEvents(), 0);

      // The budget still counts from the root's last attempt.
      yield* TestClock.adjust("5 minutes");
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(terminal.failure.code, "api_error_503");
      assert.equal(terminal.retry?.attempt, 1);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("keeps a turn whose API retries keep arriving past the retry budget", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-retry-budget-active"),
          text: "Summarize the repo.",
          attachments: [],
        }),
      );
      // Offline, each attempt fails fast, so the CLI reports one retry after another.
      for (let attempt = 1; attempt <= 20; attempt++) {
        yield* harness.offerAndWait(apiRetryFrame(`retry-${attempt}`, attempt));
        yield* TestClock.adjust("1 minute");
        assert.lengthOf(harness.terminalEvents(), 0, "an actively retrying turn hit the budget");
      }
      // Silence after the last attempt still fails the turn.
      yield* TestClock.adjust("9 minutes");
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(terminal.retry?.attempt, 20);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("keeps a user Stop interrupted when the retry budget passes before it settles", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-retry-budget-user-stop"),
          text: "Summarize the repo.",
          attachments: [],
        }),
      );
      yield* offerApiRetry(harness, "00000000-0000-4000-8000-000000000212");
      const active = harness.events.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      if (active?.type !== "provider_turn.updated")
        return yield* Effect.die("Missing running native turn");
      // The CLI has not confirmed the Stop when the budget passes.
      yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: active.providerTurn.id,
        })
        .pipe(Effect.ignore, Effect.forkScoped);
      yield* TestClock.adjust("10 minutes");
      yield* Queue.shutdown(harness.sdkMessages);
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
      assert.lengthOf(harness.terminalEvents(), 1);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each(["api_error", "overloaded_status"] as const)(
    "fails a success-shaped Claude result with %s",
    (terminalReason) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-structured-terminal-failure"),
            text: "Complete the task.",
            attachments: [],
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000205",
            result: "Provider failure details.",
            isError: false,
            ...(terminalReason === "overloaded_status"
              ? { apiErrorStatus: 529 }
              : { terminalReason }),
          }),
        );
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.isNotEmpty(terminal.failure.message);
        assert.equal(terminal.failure.class, "provider_error");
        assert.isFalse(
          harness.events.some(
            (event) =>
              event.type === "message.updated" &&
              event.message.text === "Provider failure details.",
          ),
        );
        assert.equal(
          terminal.failure.code,
          terminalReason === "overloaded_status" ? "api_error_529" : terminalReason,
        );
      }).pipe(provideAdapterTestServices),
  );

  // Context exhaustion reports blocking_limit even when the rate-limit window is allowed.
  it.effect.each([
    {
      windowStatus: "allowed",
      permissionMode: undefined,
      expectedClass: "provider_error",
      expectedMessage: "Claude stopped: the prompt exceeds the model's context window.",
    },
    {
      windowStatus: "rejected",
      permissionMode: "auto",
      expectedClass: "usage_limit",
      expectedMessage: "Claude usage limit reached. Send the message again once the limit resets.",
    },
    {
      windowStatus: "rejected",
      permissionMode: "default",
      expectedClass: "usage_limit",
      expectedMessage: "Claude usage limit reached. Send the message again once the limit resets.",
    },
    {
      windowStatus: "rejected",
      permissionMode: undefined,
      expectedClass: "usage_limit",
      expectedMessage: "Claude usage limit reached. Send the message again once the limit resets.",
    },
  ] as const)(
    "classifies blocking_limit ($windowStatus window, $permissionMode mode) and records confirmed permissions",
    ({ windowStatus, permissionMode, expectedClass, expectedMessage }) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-blocking-limit-${windowStatus}`),
            text: "Continue.",
            attachments: [],
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              ...CLAUDE_TEST_RUNTIME_POLICY,
              runtimeMode: "auto",
            }),
          }),
        );
        assert.equal(harness.getOpenedOptions()?.permissionMode, "auto");
        if (permissionMode !== undefined) {
          yield* harness.offerAndWait(claudeSdkFrame({ ...wakeTurnInit, permissionMode }));
        }
        yield* Queue.offerAll(harness.sdkMessages, [
          claudeSdkFrame({
            type: "rate_limit_event",
            rate_limit_info: { status: windowStatus, rateLimitType: "five_hour" },
            uuid: "00000000-0000-4000-8000-000000000660",
            session_id: WAKE_NATIVE_SESSION,
          }),
          makeAssistantErrorFrame({
            uuid: "00000000-0000-4000-8000-000000000661",
            error: "invalid_request",
            text: "Prompt is too long",
          }),
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000662",
            result: "Prompt is too long",
            isError: true,
            numTurns: 189,
            terminalReason: "blocking_limit",
          }),
        ]);
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, expectedClass);
        assert.include(terminal.failure.message, expectedMessage);
        assert.equal(terminal.failure.code, "blocking_limit");
        const providerTurn = harness.events.findLast(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "failed",
        );
        assert(providerTurn?.type === "provider_turn.updated");
        assert.equal(
          providerTurn.providerTurn.quotaPolicyConfirmed,
          permissionMode === "auto" ? true : undefined,
        );
        if (expectedClass === "provider_error") {
          assert.include(terminal.failure.message, "/compact");
        }
      }).pipe(provideAdapterTestServices),
  );

  it.effect("reports the native turn count when Claude caps a turn without a reported limit", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* startScheduleWakeupTurn(
        harness,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000002104",
          result: "",
          subtype: "error_max_turns",
          isError: true,
          numTurns: 7,
          terminalReason: "max_turns",
        }),
      );
      const terminal = harness.terminalEvents()[0];
      assert.equal(terminal?.status, "failed");
      assert.deepInclude(terminal?.failure, {
        class: "turn_limit_reached",
        turnLimit: { canContinueInSession: true, turnCount: 7 },
      });
    }).pipe(provideAdapterTestServices),
  );

  it.effect("fails a prompt Claude completes without starting a turn for it", () =>
    Effect.gen(function* () {
      // Claude answers previously recorded prompt uuids with only a completed lifecycle frame.
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-duplicate-prompt"),
          text: "Bump this PR to the latest main.",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "command_lifecycle",
          command_uuid: harness.promptUuid(0),
          state: "completed",
          uuid: "00000000-0000-4000-8000-000000000790",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* harness.awaitTerminal(1);
      const [terminal] = harness.terminalEvents();
      assert.equal(terminal?.status, "failed");
      if (terminal?.status !== "failed") return;
      assert.equal(terminal.threadDisposition, "reusable");
      assert.include(terminal.failure.message, "never started a turn");
    }).pipe(provideAdapterTestServices),
  );

  // regression: #37708 a gateway that holds the request open leaves Claude silent after "requesting"
  it.effect.each([
    { case: "after the prompt starts", requesting: false, backgroundProgress: false },
    { case: "after a request goes out", requesting: true, backgroundProgress: false },
    { case: "while a skill it forked runs", requesting: false, forkedTask: true },
    {
      case: "while an earlier background agent starts a nested task",
      requesting: false,
      nestedTaskStarted: true,
    },
    {
      case: "while an earlier background task reports progress",
      requesting: false,
      backgroundProgress: true,
    },
  ])(
    "does not keep a turn silently running when Claude goes quiet $case",
    ({ requesting, backgroundProgress = false, forkedTask = false, nestedTaskStarted = false }) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-silent-after-started"),
            text: "start again",
            attachments: [],
          }),
        );
        // Captured from Claude Code 2.1.325 against a gateway that never answers /v1/messages.
        for (const [index, state] of (["queued", "started"] as const).entries()) {
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "command_lifecycle",
              command_uuid: harness.promptUuid(0),
              state,
              uuid: `00000000-0000-4000-8000-00000000079${index}`,
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        }
        if (requesting) {
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "status",
              status: "requesting",
              uuid: "00000000-0000-4000-8000-000000000792",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        }
        if (backgroundProgress) {
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "task_progress",
              task_id: "earlier-background-task",
              description: "Earlier background task",
              usage: { total_tokens: 1, tool_uses: 0, duration_ms: 1 },
              uuid: "00000000-0000-4000-8000-000000000793",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        }
        if (nestedTaskStarted) {
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "task_started",
              task_id: "earlier-nested-task",
              description: "Nested task of an earlier background agent",
              spawn_depth: 2,
              uuid: "00000000-0000-4000-8000-000000000795",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        }
        if (forkedTask) {
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "task_started",
              task_id: "forked-skill-task",
              description: "Forked skill",
              uuid: "00000000-0000-4000-8000-000000000794",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        }
        assert.lengthOf(harness.terminalEvents(), 0);

        yield* TestClock.adjust("1 hour");
        yield* yieldTicks(50);
        const surfaced =
          harness.terminalEvents().length > 0 ||
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              (event.turnItem.type === "system_notice" || event.turnItem.type === "error"),
          );
        if (forkedTask) {
          assert.lengthOf(harness.terminalEvents(), 0, "a long forked skill was failed as silence");
        } else {
          assert.isTrue(surfaced, "an hour of silence after the prompt started surfaced nothing");
        }
      }).pipe(provideAdapterTestServices),
  );

  // regression: #17531 a mod that holds a tool behind a focused pane must fail the turn, not hang it
  it.effect.each([
    { case: "fails a turn whose mod requests focus for a pane T3 cannot show", focus: true },
    { case: "keeps a turn running beside a passive mod pane", focus: false },
  ] as const)("$case", ({ focus }) =>
    Effect.gen(function* () {
      const closed = yield* Deferred.make<void>();
      const harness = yield* makeWakeHarnessWithOptions({
        close: () => Deferred.succeed(closed, undefined),
      });
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-mod-pane-focus"),
          text: "Run rm -r build",
          attachments: [],
        }),
      );
      // Captured from Claude 2.1.303 with the blast-radius mod holding a Bash
      // call: the mod waits for keyboard input in its pane and nothing else
      // arrives until it gives up.
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "ui_panes",
          panes: [{ id: "blast-radius", title: "Blast Radius", plugin: "blast-radius", rows: 10 }],
          shown_id: "blast-radius",
          focused_id: null,
          focus_requested_id: focus ? "blast-radius" : null,
          uuid: "00000000-0000-4000-8000-000000000795",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "ui_invalidate",
          event: "ui.render",
          uuid: "00000000-0000-4000-8000-000000000796",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      // Frames are handled in order, so a later notice proves the pane frame
      // was handled without the turn ending.
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "informational",
          content: "Processing barrier.",
          level: "warning",
          uuid: "00000000-0000-4000-8000-000000000797",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* harness.until(
        () =>
          harness.terminalEvents().length > 0 ||
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
          ),
      );
      const [terminal] = harness.terminalEvents();
      if (!focus) {
        assert.equal(terminal, undefined);
        return;
      }
      assert.equal(terminal?.status, "failed");
      if (terminal?.status !== "failed") return;
      assert.include(terminal.failure.message, "blast-radius");
      // The held tool call is abandoned by closing the query, never answered.
      yield* Deferred.await(closed);
    }).pipe(provideAdapterTestServices),
  );

  // regression: #17531 a follow-up sent while the failed mod turn's process closes gets a new process
  it.effect("runs a follow-up in a fresh query while the mod-blocked query is closing", () =>
    Effect.gen(function* () {
      const releaseClose = yield* Deferred.make<void>();
      const replacementClosedOld = yield* Deferred.make<void>();
      let oldCloses = 0;
      const harness = yield* makeWakeHarnessWithOptions({
        // The held CLI never answers an interrupt; closure must not need one.
        interrupt: Effect.never,
        close: (sdkMessages) =>
          Effect.suspend(() =>
            ++oldCloses === 2 ? Deferred.succeed(replacementClosedOld, undefined) : Effect.void,
          ).pipe(
            Effect.andThen(Deferred.await(releaseClose)),
            Effect.andThen(Queue.shutdown(sdkMessages)),
          ),
        freshQueueOnReopen: true,
      });
      // Added after the harness so it runs first: a failed assertion must not
      // leave teardown waiting on the held close.
      yield* Effect.addFinalizer(() => Deferred.succeed(releaseClose, undefined));
      const now = yield* DateTime.now;
      const turnInput = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now,
        attemptId: RunAttemptId.make("attempt-claude-mod-pane-blocked"),
        text: "Run rm -r build",
        attachments: [],
      });
      yield* harness.runtime.startTurn(turnInput);
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "ui_panes",
          panes: [{ id: "blast-radius", title: "Blast Radius", plugin: "blast-radius", rows: 10 }],
          shown_id: "blast-radius",
          focused_id: null,
          focus_requested_id: "blast-radius",
          uuid: "00000000-0000-4000-8000-000000000798",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "failed");

      const followUp = yield* harness.runtime
        .startTurn({
          ...turnInput,
          attemptId: RunAttemptId.make("attempt-claude-after-mod-pane"),
          providerTurnOrdinal: 2,
        })
        .pipe(Effect.forkScoped);
      // Reusing the closing process would offer the prompt to it instead.
      yield* Effect.raceFirst(
        Deferred.await(replacementClosedOld),
        harness.until(() => harness.offeredMessages.length >= 2),
      );
      assert.isTrue(yield* Deferred.isDone(replacementClosedOld));
      yield* Deferred.succeed(releaseClose, undefined);
      yield* Fiber.join(followUp);
      assert.equal(harness.processQueues.length, 2);
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "after-mod-pane-result", result: "Done." }),
      );
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
    }).pipe(provideAdapterTestServices),
  );
});

describe("claudeTurnOutcomeFromResult", () => {
  const uuid = "00000000-0000-4000-8000-000000000a01";
  const outcomeOf = (message: ReturnType<typeof makeResultFrame>) => {
    if (message.type !== "result") throw new Error("Expected a result frame.");
    return claudeTurnOutcomeFromResult({ message, receivedAt: DateTime.makeUnsafe(0) });
  };

  it.each([
    { apiErrorStatus: 401, terminalReason: "api_error", code: "api_error_401" },
    { apiErrorStatus: 500, code: "api_error_500" },
    { terminalReason: "completed", code: "completed" },
  ] as const)("fails a success envelope that carries an error: $code", ({ code, ...error }) => {
    const { status, failure } = outcomeOf(
      makeResultFrame({ uuid, result: "Something broke.", isError: true, ...error }),
    );
    assert.equal(status, "failed");
    assert.equal(failure?.code, code);
  });

  it.each(["Tool 'cancel-orders' failed", "spawn /srv/interrupt-handler ENOENT"])(
    "does not read an interruption out of an error's wording: %s",
    (error) => {
      const { status, failure } = outcomeOf(
        makeResultFrame({ uuid, result: "", subtype: "error_during_execution", errors: [error] }),
      );
      assert.equal(status, "failed");
      assert.equal(failure?.message, error);
    },
  );

  it.each(["aborted_tools", "aborted_streaming"] as const)(
    "interrupts a turn Claude ended with %s",
    (terminalReason) => {
      assert.deepEqual(
        outcomeOf(
          makeResultFrame({
            uuid,
            result: "",
            subtype: "error_during_execution",
            terminalReason,
          }),
        ),
        { status: "interrupted", failure: null },
      );
    },
  );

  it("completes a /compact that had nothing to do", () => {
    const message = claudeSdkFrame({
      ...makeResultFrame({ uuid, result: "Not enough messages to compact.", isError: true }),
      local_command: "compact",
    });
    assert.deepEqual(outcomeOf(message), {
      status: "completed",
      failure: null,
    });
  });
});
