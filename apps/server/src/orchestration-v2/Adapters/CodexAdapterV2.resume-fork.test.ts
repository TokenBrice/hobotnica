import { historyResponseItems, selectHistory } from "@hobotnica/provider-core/server/handoffBudget";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  CheckpointId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  withMessageSenderNote,
} from "@hobotnica/contracts";
import { assert, describe, it, vi } from "@effect/vitest";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as EffectWorker from "../EffectWorker.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { resolveCodexForkBoundary, resolveCodexRollbackTurnCount } from "./codexRollback.ts";
import { CODEX_THREAD_CONFIG } from "./codexTurnStart.ts";
import { CODEX_DRIVER_KIND } from "./codexIdentity.ts";
import * as CodexAdapterV2Testkit from "./CodexAdapterV2.testkit.ts";
import {
  encodeReplayTranscriptJson,
  decodeReplayTranscriptJson,
  encodeStringJson,
  CODEX_TEST_MODEL_SELECTION,
  CODEX_TEST_RUNTIME_POLICY,
  makeCodexTestTurnInput,
  makeCodexReplayTurn,
  codexReplayPreamble,
  withConfigReads,
  makeCodexReplayTranscript,
  withReplayRequestId,
  makeCodexReplayHarness,
} from "./CodexAdapterV2.testkit.ts";
import { providerThreadFixture } from "../testkit/OrchestrationBuilders.ts";

describe("CodexAdapterV2 rollback mapping", () => {
  it.effect("derives native rollback count from durable provider turns", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const providerThreadId = ProviderThreadId.make("provider-thread-codex-rollback");
      const providerThread: OrchestrationV2ProviderThread = providerThreadFixture({
        id: providerThreadId,
        driver: CODEX_DRIVER_KIND,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: ProviderSessionId.make("provider-session-codex-rollback"),
        appThreadId: ThreadId.make("thread-codex-rollback"),
        nativeThreadRef: {
          driver: CODEX_DRIVER_KIND,
          nativeId: "native-thread-codex-rollback",
          strength: "strong",
        },
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 3,
        createdAt: now,
      });
      const providerTurn = (
        id: string,
        ordinal: number,
        status: OrchestrationV2ProviderTurn["status"],
      ): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(id),
        providerThreadId,
        nodeId: NodeId.make(`node-${id}`),
        runAttemptId: RunAttemptId.make(`run-attempt-${id}`),
        nativeTurnRef: {
          driver: CODEX_DRIVER_KIND,
          nativeId: `native-${id}`,
          strength: "strong",
        },
        ordinal,
        status,
        startedAt: now,
        completedAt: status === "running" || status === "pending" ? null : now,
      });
      const firstTurn = providerTurn("provider-turn-first", 1, "completed");
      const secondTurn = providerTurn("provider-turn-second", 2, "completed");
      const runningTurn = providerTurn("provider-turn-running", 3, "running");
      const interruptedTurn = providerTurn("provider-turn-interrupted", 4, "interrupted");
      const goalCommandTurn = {
        ...providerTurn("provider-turn-goal-command", 5, "completed"),
        nativeTurnRef: null,
      };

      const numTurns = yield* resolveCodexRollbackTurnCount({
        providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-first"),
          appRunOrdinal: 1,
          providerTurn: firstTurn,
        },
        providerThreadTurns: [goalCommandTurn, interruptedTurn, runningTurn, secondTurn, firstTurn],
      });

      assert.equal(numTurns, 2);
    }),
  );
});

describe("CodexAdapterV2 fork boundary", () => {
  const providerThreadId = ProviderThreadId.make("provider-thread-codex-fork-boundary");
  const makeProviderThread = (now: DateTime.Utc): OrchestrationV2ProviderThread =>
    providerThreadFixture({
      id: providerThreadId,
      driver: CODEX_DRIVER_KIND,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerSessionId: ProviderSessionId.make("provider-session-codex-fork-boundary"),
      appThreadId: ThreadId.make("thread-codex-fork-boundary"),
      nativeThreadRef: {
        driver: CODEX_DRIVER_KIND,
        nativeId: "native-thread-codex-fork-boundary",
        strength: "strong",
      },
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 2,
      createdAt: now,
    });
  const makeProviderTurn = (
    id: string,
    ordinal: number,
    nativeId: string | null,
    now: DateTime.Utc,
  ): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make(id),
    providerThreadId,
    nodeId: NodeId.make(`node-${id}`),
    runAttemptId: RunAttemptId.make(`run-attempt-${id}`),
    nativeTurnRef:
      nativeId === null
        ? { driver: CODEX_DRIVER_KIND, nativeId: null, strength: "none" }
        : { driver: CODEX_DRIVER_KIND, nativeId, strength: "strong" },
    ordinal,
    status: "completed",
    startedAt: now,
    completedAt: now,
  });

  it.effect("resolves the selected provider turn to an inclusive native fork boundary", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const firstTurn = makeProviderTurn("provider-turn-first", 1, "native-turn-first", now);
      const secondTurn = makeProviderTurn("provider-turn-second", 2, "native-turn-second", now);

      const boundary = yield* resolveCodexForkBoundary({
        sourceProviderThread: makeProviderThread(now),
        sourceProviderTurns: [firstTurn, secondTurn],
        providerTurnId: firstTurn.id,
        targetThreadId: ThreadId.make("thread-codex-fork-target"),
      });

      assert.deepEqual(boundary, {
        lastTurnId: "native-turn-first",
        rollbackTurnCount: 0,
      });
    }),
  );

  it.effect("keeps the rollback-count fallback when the boundary turn lacks a native id", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const firstTurn = makeProviderTurn("provider-turn-first", 1, null, now);
      const secondTurn = makeProviderTurn("provider-turn-second", 2, "native-turn-second", now);

      const boundary = yield* resolveCodexForkBoundary({
        sourceProviderThread: makeProviderThread(now),
        sourceProviderTurns: [firstTurn, secondTurn],
        providerTurnId: firstTurn.id,
        targetThreadId: ThreadId.make("thread-codex-fork-target"),
      });

      assert.deepEqual(boundary, { lastTurnId: undefined, rollbackTurnCount: 1 });
    }),
  );
});

const T3_THREAD_ENV_KEY = "shell_environment_policy.set.HOBOTNICA_THREAD_ID";

const threadEnvOf = (params: unknown) =>
  Predicate.hasProperty(params, "config") && Predicate.hasProperty(params.config, T3_THREAD_ENV_KEY)
    ? params.config[T3_THREAD_ENV_KEY]
    : undefined;

describe("CodexAdapterV2 post-settle continuation", () => {
  it.effect.each(["native", "ordinary"] as const)(
    "resumes Codex without a prompt only for an existing conversation (%s)",
    (mode) =>
      Effect.gen(function* () {
        const nativeThreadId = `resume-${mode}`;
        const nativeTurnId = `resume-turn-${mode}`;
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId,
          prompt: "Hello",
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `manual-resume-${mode}`,
            entries: [
              ...preamble.map((entry) =>
                mode === "native" &&
                entry.type === "expect_outbound" &&
                Predicate.isObject(entry.frame) &&
                Predicate.isObject(entry.frame.params) &&
                entry.frame.method === "turn/start"
                  ? {
                      ...entry,
                      frame: {
                        ...entry.frame,
                        params: {
                          ...entry.frame.params,
                          input: [],
                        },
                      },
                    }
                  : entry,
              ),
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
        );
        const input = {
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`resume-${mode}`),
            text: "Hello",
          }),
          nativeThreadHasTurns: true,
        };
        const { message, ...resumeInput } = input;
        if (mode === "native")
          yield* harness.runtime.resumeTurn!({ ...resumeInput, messageId: message.messageId });
        else yield* harness.runtime.startTurn(input);
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, "completed");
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

  it.effect.each(["supported", "unsupported", "invalid"] as const)(
    "delivers native history with %s app-server protocol",
    (response) =>
      Effect.gen(function* () {
        const nativeThreadId = `inject-${response}`;
        const prompt = "Only the current request";
        const history: ProviderAdapter.ProviderAdapterV2HistoricalContext = {
          context: "Historical conversation",
          messages: (["user", "assistant"] as const).map((role) => ({
            role,
            text:
              role === "user"
                ? "Original request\n" + "界".repeat(300)
                : "Partial interrupted work",
            threadId: ThreadId.make("source"),
            runId: RunId.make("source-run"),
            itemId: TurnItemId.make(`source-${role}`),
            providerThreadId: null,
            kind: `${role}_message`,
            status: "interrupted",
          })),
        };
        const items = historyResponseItems(history.messages, history.context);
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "current-turn",
          prompt,
        });
        const transcript = makeCodexReplayTranscript({
          scenario: `inject-${response}`,
          entries: [
            ...preamble.slice(0, -3),
            {
              type: "expect_outbound",
              label: "inject",
              frame: {
                id: 3,
                method: "thread/inject_items",
                params: { threadId: nativeThreadId, items },
              },
            },
            {
              type: "emit_inbound",
              label: "inject-result",
              frame:
                response === "supported"
                  ? { id: 3, result: {} }
                  : {
                      id: 3,
                      error: {
                        code: response === "unsupported" ? -32601 : -32602,
                        message: "Injection rejected",
                      },
                    },
            },
            ...(response === "invalid"
              ? []
              : preamble
                  .slice(-3)
                  .map((entry) =>
                    "frame" in entry && Predicate.isObject(entry.frame) && "id" in entry.frame
                      ? { ...entry, frame: { ...entry.frame, id: 4 } }
                      : entry,
                  )),
          ],
        });
        const requests: string[] = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        const injection = yield* harness.runtime.injectHistory!({
          providerThread: harness.providerThread,
          ...history,
        }).pipe(Effect.result);
        if (response === "invalid") {
          assert.equal(injection._tag, "Failure");
          if (injection._tag === "Failure") {
            assert.equal(injection.failure._tag, "ProviderAdapterProtocolError");
            assert.propertyVal(injection.failure.cause, "code", -32602);
            assert.notProperty(injection.failure, "payload");
          }
          assert.notInclude(requests, "turn/start");
          return;
        }
        assert.equal(injection._tag, "Success");
        if (injection._tag === "Success") assert.equal(injection.success, response === "supported");
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("inject-attempt"),
            text: prompt,
          }),
        );
        assert.equal(requests.filter((method) => method === "turn/start").length, 1);
        assert.isBelow(requests.indexOf("thread/inject_items"), requests.indexOf("turn/start"));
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

  it.effect("resumes a provider thread without requesting or decoding its history", () =>
    Effect.gen(function* () {
      const scenario = "codex-resume-metadata";
      const nativeThreadId = `native-${scenario}-thread`;
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "unused-turn",
        prompt: "unused-prompt",
      }).slice(0, 5);
      const transcript = makeCodexReplayTranscript({
        scenario,
        entries: [
          ...preamble,
          {
            type: "expect_outbound",
            label: "thread/resume",
            frame: {
              id: 3,
              method: "thread/resume",
              params: {
                threadId: nativeThreadId,
                excludeTurns: true,
                config: CODEX_THREAD_CONFIG,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "thread/resume",
            frame: { id: 3, result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } } },
          },
          {
            type: "expect_outbound",
            label: "thread/resume without an app thread",
            frame: {
              id: 4,
              method: "thread/resume",
              params: {
                threadId: nativeThreadId,
                excludeTurns: true,
                config: CODEX_THREAD_CONFIG,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "thread/resume without an app thread",
            frame: { id: 4, result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } } },
          },
          {
            type: "expect_outbound",
            label: "thread/resume with an explicit app thread",
            frame: {
              id: 5,
              method: "thread/resume",
              params: {
                threadId: nativeThreadId,
                excludeTurns: true,
                config: CODEX_THREAD_CONFIG,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "thread/resume with an explicit app thread",
            frame: { id: 5, result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } } },
          },
        ],
      });
      const resumeThreadEnvs: Array<unknown> = [];
      const startupPhases = yield* Queue.unbounded<string | null>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        (event) =>
          event.type === "provider_session.updated"
            ? Queue.offer(
                startupPhases,
                event.providerSession.startupPhase === undefined
                  ? null
                  : `${event.providerSession.startupPhase} for ${event.providerSession.startupPhaseThreadId}`,
              )
            : Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "thread/resume") resumeThreadEnvs.push(threadEnvOf(params));
          }),
      );
      const resumed = yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      yield* harness.runtime.resumeThread({
        providerThread: { ...harness.providerThread, appThreadId: null },
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      const explicitThreadId = ThreadId.make(`thread-${scenario}-explicit`);
      yield* harness.runtime.resumeThread({
        threadId: explicitThreadId,
        providerThread: harness.providerThread,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });

      assert.equal(resumed.nativeThreadRef?.nativeId, nativeThreadId);
      assert.equal(resumed.status, "idle");
      assert.equal(DateTime.toEpochMillis(resumed.updatedAt), 1782622450000);
      assert.deepEqual(resumeThreadEnvs, [harness.threadId, undefined, explicitThreadId]);
      // Each resume is reported for its thread while Codex loads it; one with no app thread is not.
      assert.deepEqual(Array.from(yield* Queue.takeN(startupPhases, 4)), [
        `resume for ${harness.threadId}`,
        null,
        `resume for ${explicitThreadId}`,
        null,
      ]);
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

  // regression: #15389 archived native Codex sessions resume via thread/unarchive
  it.effect.each(
    (
      [
        ["recovers archived-session errors", "session saved-thread is archived", 0, ""],
        ["preserves missing-thread errors", "thread not found", 3, "thread not found"],
        [
          "propagates unarchive missing-thread errors",
          "session saved-thread is archived",
          4,
          "thread not found",
        ],
        [
          "does not retry archived errors twice",
          "session saved-thread is archived",
          5,
          "session saved-thread is archived",
        ],
      ] as const
    ).map(([name, resumeError, failAt, finalError]) => ({ name, resumeError, failAt, finalError })),
  )("$name", ({ name, resumeError, failAt, finalError }) =>
    Effect.gen(function* () {
      const nativeThreadId = "saved-thread";
      const params = {
        threadId: nativeThreadId,
        excludeTurns: true,
        cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
        model: CODEX_TEST_MODEL_SELECTION.model,
        config: CODEX_THREAD_CONFIG,
      };
      const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [
        ...codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "unused-turn",
          prompt: "unused-prompt",
        }).slice(0, 5),
        {
          type: "expect_outbound",
          label: "resume archived thread",
          frame: { id: 3, method: "thread/resume", params },
        },
        {
          type: "emit_inbound",
          label: "resume error",
          frame: { id: 3, error: { code: -32600, message: resumeError } },
        },
      ];
      if (failAt !== 3) {
        entries.push(
          {
            type: "expect_outbound",
            label: "unarchive same thread",
            frame: { id: 4, method: "thread/unarchive", params: { threadId: nativeThreadId } },
          },
          {
            type: "emit_inbound",
            label: "unarchive result",
            frame:
              failAt === 4
                ? { id: 4, error: { code: -32600, message: finalError } }
                : { id: 4, result: { thread: { turns: [{ type: "unknown-history-item" }] } } },
          },
        );
      }
      if (failAt === 0 || failAt === 5) {
        entries.push(
          {
            type: "expect_outbound",
            label: "retry identical resume",
            frame: { id: 5, method: "thread/resume", params },
          },
          {
            type: "emit_inbound",
            label: "retry result",
            frame:
              failAt === 5
                ? { id: 5, error: { code: -32600, message: finalError } }
                : {
                    id: 5,
                    result: {
                      thread: {
                        id: nativeThreadId,
                        updatedAt: 1782622450,
                        turns: [{ type: "unknown-history-item" }],
                      },
                    },
                  },
          },
        );
      }
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({ scenario: name, entries }),
      );
      const resume = harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      if (failAt !== 0) {
        const error = yield* Effect.flip(resume);
        assert.equal(error._tag, "ProviderAdapterResumeThreadError");
        assert.nestedPropertyVal(error, "cause.errorMessage", finalError);
        assert.nestedPropertyVal(
          error,
          "cause.method",
          failAt === 4 ? "thread/unarchive" : "thread/resume",
        );
        // The thread start and the resume each read config first.
        assert.nestedPropertyVal(error, "cause.requestId", String(failAt + 2));
        return;
      }
      const resumed = yield* resume;
      assert.equal(resumed.id, harness.providerThread.id);
      assert.equal(resumed.nativeThreadRef?.nativeId, nativeThreadId);
      assert.deepEqual(
        resumed.nativeConversationHeadRef,
        harness.providerThread.nativeConversationHeadRef,
      );
      assert.equal(resumed.status, "idle");
      assert.equal(DateTime.toEpochMillis(resumed.updatedAt), 1782622450000);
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

  // regression: #33747 Codex refuses thread/resume until an unsubscribed thread finishes closing
  it.effect.each([
    { name: "waits for thread/closed after a closing error", closedFirst: false },
    { name: "retries at once when the thread already closed", closedFirst: true },
  ])("$name", ({ name, closedFirst }) =>
    Effect.gen(function* () {
      const nativeThreadId = "closing-thread";
      const params = {
        threadId: nativeThreadId,
        excludeTurns: true,
        cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
        model: CODEX_TEST_MODEL_SELECTION.model,
        config: CODEX_THREAD_CONFIG,
      };
      const closed: CodexReplay.CodexAppServerReplayEntry = {
        type: "emit_inbound",
        label: "thread closed",
        frame: { method: "thread/closed", params: { threadId: nativeThreadId } },
      };
      const closingError: CodexReplay.CodexAppServerReplayEntry = {
        type: "emit_inbound",
        label: "resume closing error",
        frame: {
          id: 4,
          error: {
            code: -32600,
            message: `thread ${nativeThreadId} is closing; retry thread/resume after the thread is closed`,
          },
        },
      };
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: name,
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused-turn",
              prompt: "unused-prompt",
            }).slice(0, 5),
            {
              type: "expect_outbound",
              label: "unsubscribe",
              frame: {
                id: 3,
                method: "thread/unsubscribe",
                params: { threadId: nativeThreadId },
              },
            },
            {
              type: "emit_inbound",
              label: "unsubscribe result",
              frame: { id: 3, result: { status: "unsubscribed" } },
            },
            {
              type: "expect_outbound",
              label: "resume closing thread",
              frame: { id: 4, method: "thread/resume", params },
            },
            ...(closedFirst ? [closed, closingError] : [closingError, closed]),
            {
              type: "expect_outbound",
              label: "retry identical resume",
              frame: { id: 5, method: "thread/resume", params },
            },
            {
              type: "emit_inbound",
              label: "retry result",
              frame: {
                id: 5,
                result: {
                  thread: {
                    id: nativeThreadId,
                    updatedAt: 1782622450,
                    turns: [{ type: "unknown-history-item" }],
                  },
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.unloadThread!({ providerThread: harness.providerThread });
      const resumed = yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      assert.equal(resumed.nativeThreadRef?.nativeId, nativeThreadId);
      assert.equal(resumed.status, "idle");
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

  const delegatedHistoryStages = [
    "rollback during preparation",
    "rollback during local backoff",
    "fresh-context commit during submission",
  ] as const;

  it.effect.each(delegatedHistoryStages)(
    "revalidates delegated Codex fork history at provider submission with %s",
    (stage) =>
      Effect.gen(function* () {
        const retry = stage.endsWith("backoff");
        const clearRace = stage === "fresh-context commit during submission";
        const prompt = "Delegated brief";
        const parent = ThreadId.make("thread:delegated-revalidation-parent");
        const sentPrompt = withMessageSenderNote(
          {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: parent,
          },
          prompt,
        );
        const turnPolicy = {
          approvalPolicy: {
            granular: {
              mcp_elicitations: true,
              request_permissions: false,
              rules: false,
              sandbox_approval: false,
              skill_approval: false,
            },
          },
          sandboxPolicy: { type: "dangerFullAccess" },
        } as const;
        const inheritedText = "Stable parent history";
        const coverage = "Pinned parent context";
        const oldNative = "native-first-delegated";
        const freshNative = "native-replaced-delegated";
        const firstTurn = "turn-first-delegated";
        const freshTurn = "turn-replaced-delegated";
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-delegated-retry-" });
        const prepared = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const before = codexReplayPreamble({
          nativeThreadId: oldNative,
          nativeTurnId: firstTurn,
          prompt,
          sentPrompt,
          turnPolicy,
        });
        const after = codexReplayPreamble({
          nativeThreadId: freshNative,
          nativeTurnId: freshTurn,
          prompt,
          sentPrompt,
          turnPolicy,
        });
        const request = (label: string, id: number, method: string, params: unknown) =>
          ({ type: "expect_outbound", label, frame: { id, method, params } }) as const;
        const response = (label: string, id: number, result: unknown) =>
          ({ type: "emit_inbound", label, frame: { id, result } }) as const;
        const complete = (threadId: string, id: string, failed: boolean) =>
          ({
            type: "emit_inbound",
            frame: {
              method: "turn/completed",
              params: {
                threadId,
                turn: {
                  ...makeCodexReplayTurn({ id, status: failed ? "failed" : "completed" }),
                  ...(failed
                    ? { error: { message: "At capacity", codexErrorInfo: "serverOverloaded" } }
                    : {}),
                },
              },
            },
          }) as const;
        const source = {
          threadId: ThreadId.make("parent"),
          runId: RunId.make("parent-run"),
          itemId: TurnItemId.make("parent-item"),
        };
        const entries: CodexReplay.CodexAppServerReplayEntry[] = before
          .slice(0, 5)
          .map((entry, index) =>
            index === 3
              ? request("delegated thread start", 2, "thread/start", {
                  config: CODEX_THREAD_CONFIG,
                  threadSource: "subagent",
                })
              : entry,
          );
        if (retry || clearRace) {
          const selected = selectHistory({
            messages: [
              {
                ...source,
                role: "user",
                text: inheritedText,
                providerThreadId: null,
                kind: "user_message",
                status: "completed",
              },
            ],
            coverage: `Context handoff (full_thread_summary):\n${coverage}`,
            budget: { tokens: 10_000, bytes: 10_000 },
          });
          entries.push(
            request("inject parent history", 3, "thread/inject_items", {
              threadId: oldNative,
              items: historyResponseItems(selected.messages, selected.context),
            }),
            response("injected", 3, {}),
            ...before
              .slice(5)
              .map((entry, index) => (index < 2 ? withReplayRequestId(entry, 4) : entry)),
            complete(oldNative, firstTurn, retry),
          );
        } else {
          entries.push(...before.slice(5), complete(oldNative, firstTurn, false));
        }
        if (retry) {
          entries.push(
            request("replacement thread start", 5, "thread/start", {
              config: CODEX_THREAD_CONFIG,
              threadSource: "subagent",
            }),
            withReplayRequestId(after[4]!, 5),
            ...after
              .slice(5)
              .map((entry, index) => (index < 2 ? withReplayRequestId(entry, 6) : entry)),
            complete(freshNative, freshTurn, false),
          );
        }
        const transcript = makeCodexReplayTranscript({ scenario: `delegated-${stage}`, entries });
        const replay = withConfigReads(
          yield* decodeReplayTranscriptJson(
            (yield* encodeReplayTranscriptJson(transcript)).replaceAll(
              yield* encodeStringJson("/workspace"),
              yield* encodeStringJson(cwd),
            ),
          ),
          prompt,
        );
        const nativeSubmitted = yield* Deferred.make<void>();
        const driver = yield* CodexReplay.makeReplayDriver(replay, {
          beforeEmitInbound: (entry) =>
            entry.label === "turn/start"
              ? Deferred.succeed(nativeSubmitted, undefined).pipe(Effect.asVoid)
              : Effect.void,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-revalidation-parent"),
            threadId: parent,
            projectId: ProjectId.make("delegated-revalidation"),
            title: "Parent",
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const dispatchParent = Effect.fnUntraced(function* (
            text: string,
            key: string,
            status: "completed" | "running",
          ) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`parent-${key}`),
              threadId: parent,
              messageId: MessageId.make(`message:parent-${key}`),
              text,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
            const { runs } = yield* orchestrator.getThreadRecords(parent, ["runs"]);
            const run = runs.at(-1)!;
            const now = yield* DateTime.now;
            const updated = {
              ...run,
              status,
              startedAt: now,
              completedAt: status === "completed" ? now : null,
            };
            yield* sink.write({
              events: [
                {
                  id: EventId.make(`event:parent-${key}`),
                  type: "run.updated",
                  threadId: parent,
                  runId: run.id,
                  occurredAt: now,
                  payload: updated,
                },
              ],
            });
            return updated;
          });
          const stable = yield* dispatchParent(inheritedText, "stable", "completed");
          const requesting = yield* dispatchParent("Delegate the task", "request", "running");
          if (clearRace) yield* worker.drain();
          const delegated = yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("test-delegated-revalidation"),
            parentThreadId: parent,
            parentRunId: requesting.id,
            parentNodeId: requesting.rootNodeId!,
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
            task: prompt,
            forkLatestStable: true,
          });
          const child = delegated.storedEvents.find(({ event }) => event.type === "thread.created")!
            .event.threadId;
          if (clearRace) {
            const now = yield* DateTime.now;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("event:revalidation-parent-completed"),
                  type: "run.updated",
                  threadId: parent,
                  runId: requesting.id,
                  occurredAt: now,
                  payload: { ...requesting, status: "completed", completedAt: now },
                },
              ],
            });
          }
          const childEvents = orchestrator.streamDomainEvents.pipe(
            Stream.filter((event) => event.threadId === child),
          );
          const completed = yield* childEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          const retrying = yield* childEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "error" &&
                event.payload.retry != null &&
                event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          const drain = yield* worker
            .drain(clearRace ? 1 : undefined)
            .pipe(Effect.forkChild({ startImmediately: true }));
          if (retry)
            yield* Effect.raceFirst(
              Fiber.join(retrying),
              Fiber.join(completed).pipe(Effect.flatMap((terminal) => Effect.die(terminal))),
            );
          else yield* Deferred.await(prepared);
          if (clearRace) {
            const clearCommandId = CommandId.make("revalidation-parent-clear");
            const committing = yield* Deferred.make<void>();
            const commit = sink.commitCommand;
            const spy = vi.spyOn(sink, "commitCommand").mockImplementation((input) =>
              input.commandId !== clearCommandId
                ? commit(input)
                : Deferred.succeed(committing, undefined).pipe(
                    Effect.andThen(commit(input)),
                    Effect.tap(() =>
                      Deferred.isDone(nativeSubmitted).pipe(
                        Effect.map((submitted) =>
                          assert.isTrue(submitted, "clear committed before provider submission"),
                        ),
                      ),
                    ),
                  ),
            );
            yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
            const clear = yield* orchestrator
              .dispatch({
                type: "message.dispatch",
                commandId: clearCommandId,
                threadId: parent,
                messageId: MessageId.make("message:after-clear"),
                text: "Start with fresh context",
                freshContext: true,
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
              })
              .pipe(Effect.forkScoped({ startImmediately: true }));
            yield* Deferred.await(committing);
            yield* TestClock.adjust(0);
            yield* Deferred.succeed(resume, undefined);
            const committed = yield* Fiber.join(clear);
            assert.isTrue(
              committed.storedEvents.some(
                ({ event }) =>
                  event.type === "run.created" &&
                  event.payload.freshContext === true &&
                  event.payload.status === "starting",
              ),
            );
          } else {
            const now = yield* DateTime.now;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("event:revalidation-parent-rollback"),
                  type: "run.updated",
                  threadId: parent,
                  runId: stable.id,
                  occurredAt: now,
                  payload: { ...stable, status: "rolled_back", rolledBackAt: now },
                },
              ],
            });
          }
          if (retry) yield* TestClock.adjust("2 seconds");
          else if (!clearRace) yield* Deferred.succeed(resume, undefined);
          yield* Fiber.join(drain);
          yield* Fiber.join(completed);
          const childProjection = yield* orchestrator.getThreadProjection(child);
          assert.isNull((yield* Ref.get(driver.state)).failure);
          assert.deepEqual(
            childProjection.providerTurns.map((turn) => turn.status),
            retry ? ["failed", "completed"] : ["completed"],
          );
          assert.equal(
            childProjection.providerThreads[0]?.nativeThreadRef?.nativeId,
            retry ? freshNative : oldNative,
          );
          assert.equal(
            childProjection.attempts[0]?.nativeThreadId,
            retry ? freshNative : oldNative,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "delegated-revalidation", runtimePolicyOverride: { cwd } },
              CodexAdapterV2Testkit.layer({ transcript: replay, driver }),
              {
                runEffectWorker: false,
                ...(clearRace
                  ? {
                      wrapProjectionStore: (store) => ({
                        ...store,
                        getDelegatedHistoryRevision: (threadId, sourceThreadIds) =>
                          store
                            .getDelegatedHistoryRevision(threadId, sourceThreadIds)
                            .pipe(
                              Effect.tap(() =>
                                Deferred.succeed(prepared, undefined).pipe(
                                  Effect.andThen(Deferred.await(resume)),
                                ),
                              ),
                            ),
                      }),
                    }
                  : {}),
                wrapContextHandoff: (service) => ({
                  ...service,
                  prepareProviderHandoff: (input) =>
                    service.prepareProviderHandoff(input).pipe(
                      Effect.tap(() =>
                        retry || clearRace
                          ? Effect.void
                          : Deferred.succeed(prepared, undefined).pipe(
                              Effect.andThen(Deferred.await(resume)),
                            ),
                      ),
                      Effect.map((handoff) => ({
                        ...handoff,
                        ...(handoff.history === undefined
                          ? {}
                          : {
                              history: {
                                ...handoff.history,
                                coverage,
                                messages: handoff.history.messages.map((message) => ({
                                  ...message,
                                  ...source,
                                })),
                              },
                            }),
                      })),
                    ),
                }),
              },
            ),
          ),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  const codexReplayThreadResult = (input: {
    readonly nativeThreadId: string;
    readonly forkedFromId: string | null;
  }) => ({
    thread: {
      id: input.nativeThreadId,
      sessionId: input.nativeThreadId,
      forkedFromId: input.forkedFromId,
      preview: "",
      ephemeral: false,
      modelProvider: "openai",
      createdAt: 1782622440,
      updatedAt: 1782622440,
      status: { type: "idle" },
      path: `/tmp/${input.nativeThreadId}.jsonl`,
      cwd: "/workspace",
      cliVersion: "0.144.0",
      source: "vscode",
      threadSource: null,
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      name: null,
      turns: [],
    },
    model: "gpt-5.4",
    modelProvider: "openai",
    serviceTier: null,
    cwd: "/workspace",
    instructionSources: [],
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
    reasoningEffort: "medium",
  });

  const errorCauseChainText = (error: unknown): string =>
    error instanceof Error ? `${error.message} ${errorCauseChainText(error.cause)}` : String(error);

  const codexReplaySourceTurn = (input: {
    readonly id: string;
    readonly ordinal: number;
    readonly nativeId: string | null;
    readonly providerThreadId: ProviderThreadId;
    readonly now: DateTime.Utc;
  }): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make(input.id),
    providerThreadId: input.providerThreadId,
    nodeId: NodeId.make(`node-${input.id}`),
    runAttemptId: RunAttemptId.make(`run-attempt-${input.id}`),
    nativeTurnRef:
      input.nativeId === null
        ? { driver: CODEX_DRIVER_KIND, nativeId: null, strength: "none" }
        : {
            driver: CODEX_DRIVER_KIND,
            nativeId: input.nativeId,
            strength: "strong",
          },
    ordinal: input.ordinal,
    status: "completed",
    startedAt: input.now,
    completedAt: input.now,
  });

  it.effect("fails honestly when rolling back a legacy Codex thread", () =>
    Effect.gen(function* () {
      const nativeThreadId = "legacy-rollback-thread";
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "legacy-rollback-turn",
        prompt: "unused",
      });
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-legacy-rollback",
        entries: [
          ...preamble.slice(0, 5),
          {
            type: "expect_outbound",
            label: "thread/read",
            frame: {
              id: 3,
              method: "thread/read",
              params: { threadId: nativeThreadId, includeTurns: false },
            },
          },
          {
            type: "emit_inbound",
            label: "thread/read",
            frame: {
              id: 3,
              result: { thread: { id: nativeThreadId, historyMode: "legacy" } },
            },
          },
        ],
      });
      const outbound: Array<string> = [];
      const harness = yield* makeCodexReplayHarness(
        transcript,
        () => Effect.void,
        (method) =>
          Effect.sync(() => {
            outbound.push(method);
          }),
      );
      const now = yield* DateTime.now;
      const firstTurn = codexReplaySourceTurn({
        id: "provider-turn-first",
        ordinal: 1,
        nativeId: "native-turn-first",
        providerThreadId: harness.providerThread.id,
        now,
      });
      const secondTurn = codexReplaySourceTurn({
        id: "provider-turn-second",
        ordinal: 2,
        nativeId: "native-turn-second",
        providerThreadId: harness.providerThread.id,
        now,
      });

      const error = yield* Effect.flip(
        harness.runtime.rollbackThread({
          providerThread: harness.providerThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint-legacy-rollback"),
            appRunOrdinal: 1,
            providerTurn: firstTurn,
          },
          providerThreadTurns: [firstTurn, secondTurn],
        }),
      );

      assert.instanceOf(error, ProviderAdapter.ProviderAdapterRollbackThreadError);
      assert.include(
        errorCauseChainText(error),
        "legacy",
        "legacy rollback must surface an honest unsupported-history failure",
      );
      assert.notInclude(
        outbound,
        "thread/rollback",
        "thread/rollback must not be sent to a legacy Codex thread",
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

  it.effect("unarchives an unloaded Codex thread before rolling it back", () =>
    Effect.gen(function* () {
      const nativeThreadId = "archived-rollback-thread";
      const resumeParams = {
        threadId: nativeThreadId,
        excludeTurns: true,
        cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
        model: CODEX_TEST_MODEL_SELECTION.model,
        config: CODEX_THREAD_CONFIG,
      };
      const thread = codexReplayThreadResult({ nativeThreadId, forkedFromId: null });
      const exchange = (
        id: number,
        method: string,
        params: unknown,
        reply: { readonly result: unknown } | { readonly error: unknown },
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        { type: "expect_outbound", label: method, frame: { id, method, params } },
        { type: "emit_inbound", label: method, frame: { id, ...reply } },
      ];
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-archived-rollback",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "archived-rollback-turn",
            prompt: "unused",
          }).slice(0, 5),
          ...exchange(
            3,
            "thread/read",
            { threadId: nativeThreadId, includeTurns: false },
            {
              result: {
                thread: {
                  id: nativeThreadId,
                  historyMode: "paginated",
                  status: { type: "notLoaded" },
                },
              },
            },
          ),
          ...exchange(4, "thread/resume", resumeParams, {
            error: { code: -32600, message: `session ${nativeThreadId} is archived` },
          }),
          ...exchange(5, "thread/unarchive", { threadId: nativeThreadId }, { result: thread }),
          ...exchange(6, "thread/resume", resumeParams, { result: thread }),
          ...exchange(
            7,
            "thread/turns/list",
            {
              threadId: nativeThreadId,
              cursor: null,
              limit: 1,
              sortDirection: "desc",
              itemsView: "summary",
            },
            {
              result: {
                data: [{ id: "native-turn-second", items: [], status: "completed", error: null }],
                nextCursor: null,
              },
            },
          ),
          ...exchange(
            8,
            "thread/revert",
            { threadId: nativeThreadId, beforeTurnId: "native-turn-second" },
            { result: thread },
          ),
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const now = yield* DateTime.now;
      const firstTurn = codexReplaySourceTurn({
        id: "provider-turn-first",
        ordinal: 1,
        nativeId: "native-turn-first",
        providerThreadId: harness.providerThread.id,
        now,
      });
      const secondTurn = codexReplaySourceTurn({
        id: "provider-turn-second",
        ordinal: 2,
        nativeId: "native-turn-second",
        providerThreadId: harness.providerThread.id,
        now,
      });

      const snapshot = yield* harness.runtime.rollbackThread({
        providerThread: harness.providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-archived-rollback"),
          appRunOrdinal: 1,
          providerTurn: firstTurn,
        },
        providerThreadTurns: [firstTurn, secondTurn],
      });

      assert.equal(snapshot.providerThread.nativeThreadRef?.nativeId, nativeThreadId);
      assert.deepEqual(snapshot.providerThread.nativeConversationHeadRef, firstTurn.nativeTurnRef);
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

  it.effect(
    "falls back to fork-local thread/revert on paginated history when the source turn lacks a native reference",
    () =>
      Effect.gen(function* () {
        const nativeThreadId = "fallback-source-thread";
        const forkThreadId = "fallback-fork-thread";
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "fallback-source-turn",
          prompt: "unused",
        });
        const transcript = makeCodexReplayTranscript({
          scenario: "codex-fork-paginated-fallback",
          entries: [
            ...preamble.slice(0, 5),
            {
              type: "expect_outbound",
              label: "thread/fork",
              frame: {
                id: 3,
                method: "thread/fork",
                params: {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  config: CODEX_THREAD_CONFIG,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/fork",
              frame: {
                id: 3,
                result: codexReplayThreadResult({
                  nativeThreadId: forkThreadId,
                  forkedFromId: nativeThreadId,
                }),
              },
            },
            {
              type: "expect_outbound",
              label: "thread/read",
              frame: {
                id: 4,
                method: "thread/read",
                params: { threadId: forkThreadId, includeTurns: false },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/read",
              frame: {
                id: 4,
                result: { thread: { id: forkThreadId, historyMode: "paginated" } },
              },
            },
            {
              type: "expect_outbound",
              label: "thread/turns/list",
              frame: {
                id: 5,
                method: "thread/turns/list",
                params: {
                  threadId: forkThreadId,
                  cursor: null,
                  limit: 1,
                  sortDirection: "desc",
                  itemsView: "summary",
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/turns/list",
              frame: {
                id: 5,
                result: {
                  data: [{ id: "native-turn-second", items: [], status: "completed", error: null }],
                  nextCursor: null,
                },
              },
            },
            {
              type: "expect_outbound",
              label: "thread/revert",
              frame: {
                id: 6,
                method: "thread/revert",
                params: { threadId: forkThreadId, beforeTurnId: "native-turn-second" },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/revert",
              frame: {
                id: 6,
                result: codexReplayThreadResult({
                  nativeThreadId: forkThreadId,
                  forkedFromId: null,
                }),
              },
            },
          ],
        });
        const outbound: Array<string> = [];
        const forkThreadEnvs: Array<unknown> = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method, params) =>
            Effect.sync(() => {
              outbound.push(method);
              if (method === "thread/fork") forkThreadEnvs.push(threadEnvOf(params));
            }),
        );
        const now = yield* DateTime.now;
        const firstTurn = codexReplaySourceTurn({
          id: "provider-turn-first",
          ordinal: 1,
          nativeId: null,
          providerThreadId: harness.providerThread.id,
          now,
        });
        const secondTurn = codexReplaySourceTurn({
          id: "provider-turn-second",
          ordinal: 2,
          nativeId: "native-turn-second",
          providerThreadId: harness.providerThread.id,
          now,
        });

        const forkedProviderThread = yield* harness.runtime.forkThread({
          sourceProviderThread: harness.providerThread,
          sourceProviderTurns: [firstTurn, secondTurn],
          providerTurnId: firstTurn.id,
          targetThreadId: ThreadId.make("thread-fork-paginated-fallback-target"),
        });

        assert.equal(forkedProviderThread.nativeThreadRef?.nativeId, forkThreadId);
        assert.notEqual(forkedProviderThread.id, harness.providerThread.id);
        assert.equal(forkedProviderThread.forkedFrom?.providerTurnId, firstTurn.id);
        assert.deepEqual(outbound.slice(-2), ["thread/turns/list", "thread/revert"]);
        assert.deepEqual(forkThreadEnvs, ["thread-fork-paginated-fallback-target"]);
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

  it.effect("unarchives an archived Codex source thread before forking it", () =>
    Effect.gen(function* () {
      const nativeThreadId = "archived-fork-source";
      const forkThreadId = "archived-fork-target";
      const forkParams = {
        threadId: nativeThreadId,
        lastTurnId: "native-turn-first",
        excludeTurns: true,
        config: CODEX_THREAD_CONFIG,
      };
      const exchange = (
        id: number,
        method: string,
        params: unknown,
        reply: { readonly result: unknown } | { readonly error: unknown },
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        { type: "expect_outbound", label: method, frame: { id, method, params } },
        { type: "emit_inbound", label: method, frame: { id, ...reply } },
      ];
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-archived-fork",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "archived-fork-turn",
            prompt: "unused",
          }).slice(0, 5),
          ...exchange(3, "thread/fork", forkParams, {
            error: {
              code: -32600,
              message: `session ${nativeThreadId} is archived. Run \`codex unarchive ${nativeThreadId}\` to unarchive it first.`,
            },
          }),
          ...exchange(
            4,
            "thread/unarchive",
            { threadId: nativeThreadId },
            { result: codexReplayThreadResult({ nativeThreadId, forkedFromId: null }) },
          ),
          ...exchange(5, "thread/fork", forkParams, {
            result: codexReplayThreadResult({
              nativeThreadId: forkThreadId,
              forkedFromId: nativeThreadId,
            }),
          }),
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const now = yield* DateTime.now;
      const firstTurn = codexReplaySourceTurn({
        id: "provider-turn-first",
        ordinal: 1,
        nativeId: "native-turn-first",
        providerThreadId: harness.providerThread.id,
        now,
      });

      const forkedProviderThread = yield* harness.runtime.forkThread({
        sourceProviderThread: harness.providerThread,
        sourceProviderTurns: [firstTurn],
        providerTurnId: firstTurn.id,
        targetThreadId: ThreadId.make("thread-archived-fork-target"),
      });

      assert.equal(forkedProviderThread.nativeThreadRef?.nativeId, forkThreadId);
      assert.equal(forkedProviderThread.forkedFrom?.providerTurnId, firstTurn.id);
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
