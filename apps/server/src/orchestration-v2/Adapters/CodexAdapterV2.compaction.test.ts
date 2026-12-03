import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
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
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import { TestClock } from "effect/testing";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { buildCodexTurnStartParams } from "./codexTurnStart.ts";
import {
  CODEX_TEST_MODEL_SELECTION,
  CODEX_TEST_RUNTIME_POLICY,
  makeCodexTestTurnInput,
  makeCodexReplayTurn,
  codexReplayPreamble,
  makeCodexReplayTranscript,
  withReplayRequestId,
  makeCodexReplayHarness,
} from "./CodexAdapterV2.testkit.ts";

describe("CodexAdapterV2 post-settle continuation", () => {
  it.effect("preserves T3 context on the wire and restores it after compaction", () =>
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
      const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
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
          {
            type: "expect_outbound",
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
          { type: "emit_inbound", label: "restored", frame: { id: 4, result: {} } },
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
      yield* Deferred.await(restoreRequested);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      assert.deepEqual(
        wireOrder,
        ["item/completed", "turn/completed", "thread/inject_items"],
        "restored T3 context while the compacting native turn was still running",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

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
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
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
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );
});
