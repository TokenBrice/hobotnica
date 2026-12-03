import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, NodeId, RunAttemptId, RunId, ThreadId } from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";
import { CODEX_DRIVER_KIND } from "./codexIdentity.ts";
import {
  makeCodexTestTurnInput,
  makeCodexReplayTurn,
  codexReplayPreamble,
  makeCodexReplayTranscript,
  withReplayRequestId,
  makeCodexReplayHarness,
} from "./CodexAdapterV2.testkit.ts";

describe("CodexAdapterV2 post-settle continuation", () => {
  it.effect.each(["subagent", "remote", "toggled-off"] as const)(
    "never samples a suggestion for a %s thread",
    (delegation) =>
      Effect.gen(function* () {
        const nativeThreadId = `suggest-${delegation}-thread`;
        const prompt = "Continue the task.";
        const first = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: `${delegation}-turn-1`,
          prompt,
        });
        const second = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: `${delegation}-turn-2`,
          prompt,
        });
        const completed = (nativeTurnId: string): CodexReplay.CodexAppServerReplayEntry => ({
          type: "emit_inbound",
          label: `${nativeTurnId} completed`,
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
            },
          },
        });
        // The second turn is a barrier: a stray sample from the first turn is sent before it ends.
        const requests: Array<string> = [];
        const enabled = yield* Ref.make(true);
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `prompt-suggestion-${delegation}`,
            entries: [
              ...first,
              completed(`${delegation}-turn-1`),
              ...second.slice(5, 7).map((entry) => withReplayRequestId(entry, 4)),
              completed(`${delegation}-turn-2`),
            ],
          }),
          undefined,
          (method) => Effect.sync(() => requests.push(method)),
          undefined,
          undefined,
          undefined,
          Ref.get(enabled),
        );
        // The flag is read per turn: turning it off after the session opened stops sampling.
        if (delegation === "toggled-off") yield* Ref.set(enabled, false);
        const base = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`${delegation}-attempt-1`),
          text: prompt,
        });
        const parentThreadId = ThreadId.make("thread-codex-suggestion-parent");
        const turn = {
          ...base,
          appThread:
            delegation === "toggled-off"
              ? base.appThread
              : delegation === "subagent"
                ? {
                    ...base.appThread,
                    lineage: {
                      parentThreadId,
                      relationshipToParent: "subagent" as const,
                      rootThreadId: parentThreadId,
                    },
                  }
                : {
                    ...base.appThread,
                    delegatedFrom: {
                      environmentId: EnvironmentId.make("environment-codex-suggestion-parent"),
                      threadId: parentThreadId,
                      title: "Parent",
                    },
                  },
        };
        yield* harness.runtime.startTurn(turn);
        yield* harness.awaitTerminal(1);
        yield* harness.runtime.startTurn({
          ...turn,
          runId: RunId.make(`${delegation}-run-2`),
          attemptId: RunAttemptId.make(`${delegation}-attempt-2`),
          rootNodeId: NodeId.make(`${delegation}-root-2`),
          runOrdinal: 2,
          providerTurnOrdinal: 2,
        });
        yield* harness.awaitTerminal(2);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed", "completed"],
        );
        assert.notInclude(requests, "thread/sample");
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

  it.effect("does not suggest a sample that imitates a delegated task wake", () =>
    Effect.gen(function* () {
      const nativeThreadId = "suggest-wake-thread";
      const prompt = "Delegate the README check.";
      const first = codexReplayPreamble({ nativeThreadId, nativeTurnId: "wake-turn-1", prompt });
      const second = codexReplayPreamble({ nativeThreadId, nativeTurnId: "wake-turn-2", prompt });
      const completedAndSampled = (
        nativeTurnId: string,
        id: number,
        text: string,
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "emit_inbound",
          label: `${nativeTurnId} completed`,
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
          label: `${nativeTurnId} thread/sample`,
          frame: {
            id,
            method: "thread/sample",
            params: {
              threadId: nativeThreadId,
              expectedTurnId: nativeTurnId,
              prompt: CodexAdapterV2.CODEX_PROMPT_SUGGESTION_PROMPT,
              effort: "low",
            },
          },
        },
        {
          type: "emit_inbound",
          label: `${nativeTurnId} thread/sample`,
          frame: { id, result: { sourceTurnId: nativeTurnId, text } },
        },
      ];
      // The second turn's ordinary suggestion is the barrier for the first turn's sample.
      const firstSampleAnswered = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "prompt-suggestion-delegated-wake",
          entries: [
            ...first,
            ...completedAndSampled(
              "wake-turn-1",
              4,
              "Delegated task (Read README) [completed]: Here is the first line of the README.",
            ),
            ...second.slice(5, 7).map((entry) => withReplayRequestId(entry, 5)),
            ...completedAndSampled("wake-turn-2", 6, "add tests for subtract"),
          ],
        }),
        undefined,
        undefined,
        undefined,
        (entry) =>
          entry.label === "wake-turn-1 thread/sample"
            ? Deferred.succeed(firstSampleAnswered, undefined).pipe(Effect.asVoid)
            : Effect.void,
        undefined,
        Effect.succeed(true),
      );
      const turn = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("wake-attempt-1"),
        text: prompt,
      });
      yield* harness.runtime.startTurn(turn);
      yield* harness.awaitTerminal(1);
      yield* Deferred.await(firstSampleAnswered);
      yield* harness.runtime.startTurn({
        ...turn,
        runId: RunId.make("wake-run-2"),
        attemptId: RunAttemptId.make("wake-attempt-2"),
        rootNodeId: NodeId.make("wake-root-2"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
      });
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "prompt_suggestion.updated" && event.text === "add tests for subtract",
        ),
      );
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "prompt_suggestion.updated" ? [event.text] : [],
        ),
        ["add tests for subtract"],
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

  it.effect("samples a next-prompt suggestion after a completed root turn", () =>
    Effect.gen(function* () {
      const nativeThreadId = "suggest-thread";
      const nativeTurnId = "suggest-turn";
      const prompt = "Add a subtract function.";
      const transcript = makeCodexReplayTranscript({
        scenario: "prompt-suggestion",
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
          {
            type: "emit_inbound",
            label: "turn/completed",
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
            label: "thread/sample",
            frame: {
              id: 4,
              method: "thread/sample",
              params: {
                threadId: nativeThreadId,
                expectedTurnId: nativeTurnId,
                prompt: CodexAdapterV2.CODEX_PROMPT_SUGGESTION_PROMPT,
                effort: "low",
              },
            },
          },
          {
            type: "emit_inbound",
            label: "thread/sample",
            frame: {
              id: 4,
              result: {
                sourceTurnId: nativeTurnId,
                responseId: "resp-suggest",
                text: "  add tests for subtract\n",
                inputTokens: 11448,
                cachedInputTokens: 11264,
                outputTokens: 16,
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(
        transcript,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        Effect.succeed(true),
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("suggest-attempt"),
        text: prompt,
      });
      yield* harness.runtime.startTurn(turnInput);
      yield* harness.until(() =>
        harness.events.some((event) => event.type === "prompt_suggestion.updated"),
      );
      assert.deepEqual(
        harness.events.filter((event) => event.type === "prompt_suggestion.updated"),
        [
          {
            type: "prompt_suggestion.updated",
            driver: CODEX_DRIVER_KIND,
            threadId: harness.threadId,
            runId: turnInput.runId,
            text: "add tests for subtract",
          },
        ],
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
