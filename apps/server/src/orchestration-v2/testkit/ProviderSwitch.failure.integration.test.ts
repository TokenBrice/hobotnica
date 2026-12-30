import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  type ChatAttachment,
  MessageId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import { derivePendingBackgroundWork } from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { CommandPolicyCapabilityUnsupportedError } from "../CommandPolicy.ts";
import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeAppendSystemPromptFileError,
  ClaudeBackgroundWorkBlocksQueryReplacementError,
} from "../Adapters/claudeQueryErrors.ts";
import { ClaudeProviderCapabilitiesV2 } from "../Adapters/claudeIdentity.ts";
import { CodexProviderCapabilitiesV2 } from "../Adapters/codexIdentity.ts";
import { AcpProviderCapabilitiesV2 } from "@hobotnica/provider-acp/server/adapter";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as ProviderAdapterRegistryTestkit from "../ProviderAdapterRegistry.testkit.ts";
import {
  ACP_REGISTRY_MODEL_SELECTION,
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
} from "./fixtures/shared.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@hobotnica/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { commands, events as testEvents } from "./OrchestrationBuilders.ts";
import { ClaudeMcpRegistrationTimeoutError } from "./ProviderSwitch.integration.testkit.ts";
import {
  type CapturedTurn,
  ACP_DRIVER,
  CLAUDE_DRIVER,
  CODEX_DRIVER,
  threadId,
  projectId,
  encodeJson,
  makeTestAdapter,
} from "./ProviderSwitch.integration.testkit.ts";

describe("orchestration v2 provider switching", () => {
  const unverifiedReplacementHarness = <A, E, R>(
    name: string,
    adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>,
    body: (helpers: {
      readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
      readonly worker: EffectWorker.OrchestrationEffectWorkerV2["Service"];
      readonly dispatchRequest: (
        ordinal: number,
        selection: ModelSelection,
      ) => ReturnType<Orchestrator.OrchestratorV2["Service"]["dispatch"]>;
      readonly awaitSettled: (
        ordinal: number,
      ) => Effect.Effect<
        number,
        Orchestrator.OrchestratorV2Error | EffectWorker.OrchestrationEffectWorkerError
      >;
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(name, {}, { initGit: false });
        return yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch(
            commands.threadCreate({
              commandId: CommandId.make("unverified-replacement:create"),
              threadId,
              projectId,
              title: "Unverified replacement",
              modelSelection: CLAUDE_MODEL_SELECTION,
            }),
          );
          return yield* body({
            orchestrator,
            worker,
            dispatchRequest: (ordinal, selection) =>
              orchestrator.dispatch(
                commands.messageDispatch({
                  commandId: CommandId.make(`unverified-replacement:${ordinal}`),
                  threadId,
                  messageId: MessageId.make(`unverified-replacement:${ordinal}`),
                  text: `Request ${ordinal}`,
                  modelSelection: selection,
                }),
              ),
            awaitSettled: (ordinal) =>
              orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" ||
                      event.payload.status === "failed" ||
                      event.payload.status === "interrupted"),
                ),
                Stream.runHead,
                Effect.andThen(worker.drain()),
              ),
          });
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              ProviderAdapterRegistryTestkit.layerFromAdapters(adapters),
            ),
          ),
        );
      }),
    );
  // Replacement bookkeeping is a full-thread summary handoff plus a resume-fallback transfer.
  const replacementRecordsFor = (projection: OrchestrationV2ThreadProjection, runId: string) => [
    ...projection.contextHandoffs.filter(
      (handoff) => handoff.targetRunId === runId && handoff.strategy === "full_thread_summary",
    ),
    ...projection.contextTransfers.filter(
      (transfer) =>
        transfer.targetRunId === runId && transfer.id.includes("provider_resume_fallback"),
    ),
  ];

  it.effect("fails honestly when the provider reuses its session for a context handoff", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      yield* unverifiedReplacementHarness(
        "unverified-replacement-reused",
        [
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 2: `Source work ${"s".repeat(12_000)}` },
            capturedTurns,
          }),
          // Without a generation every ensureThread returns the same native id, like Muse.
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            getModelContextWindow: () => 32_000,
          }),
        ],
        ({ orchestrator, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads[0]!;
            // The native session has no room left for the returning handoff.
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                testEvents.providerThreadUpdated({
                  id: "unverified-replacement-usage",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 31_000, maxTokens: 32_000 } },
                }),
              ],
            });
            yield* dispatchRequest(2, CODEX_MODEL_SELECTION);
            yield* awaitSettled(2);
            yield* dispatchRequest(3, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(3);

            const projection = yield* orchestrator.getThreadProjection(threadId);
            const run3 = projection.runs.at(-1)!;
            assert.equal(run3.status, "failed");
            assert.deepEqual(replacementRecordsFor(projection, run3.id), []);
            const failure = projection.turnItems.findLast((item) => item.type === "error");
            assert.equal(
              failure?.type === "error" ? failure.failure.message : null,
              "claudeAgent provider protocol error: the provider returned its existing session when asked for a fresh one, so the conversation context could not be moved to a new session.",
            );
            assert.deepEqual(
              (yield* Ref.get(capturedTurns)).map((turn) => turn.driver),
              [CLAUDE_DRIVER, CODEX_DRIVER],
            );
          }),
      );
    }),
  );

  it.effect("fails without retrying when a failed resume's replacement reuses the session", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const failResumeOnce = yield* Ref.make(false);
      yield* unverifiedReplacementHarness(
        "unverified-replacement-reused-resume",
        [
          // Without a generation every ensureThread returns the same native id, like Muse.
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            const original = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("unverified-replacement:detach"),
              threadId,
              providerSessionId: original.providerSessionId!,
            });
            yield* worker.drain();
            // Only the first attempt fails to resume; a retry would find the session loaded.
            yield* Ref.set(failResumeOnce, true);
            yield* dispatchRequest(2, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(2);

            const projection = yield* orchestrator.getThreadProjection(threadId);
            const run2 = projection.runs.at(-1)!;
            assert.equal(run2.status, "failed");
            assert.deepEqual(replacementRecordsFor(projection, run2.id), []);
            const failure = projection.turnItems.findLast((item) => item.type === "error");
            assert.equal(
              failure?.type === "error" ? failure.failure.message : null,
              "claudeAgent provider protocol error: the provider returned its existing session when asked for a fresh one, so the conversation context could not be moved to a new session.",
            );
            assert.equal((yield* Ref.get(capturedTurns)).length, 1);
          }),
      );
    }),
  );

  it.effect("keeps failing honestly on the next turn after rejecting a reused session", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      yield* unverifiedReplacementHarness(
        "unverified-replacement-reused-next-turn",
        [
          // Resume always fails and every ensureThread returns the same native id.
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResume: true,
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            const original = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("unverified-replacement:detach"),
              threadId,
              providerSessionId: original.providerSessionId!,
            });
            yield* worker.drain();
            yield* dispatchRequest(2, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(2);
            // The rejected session must not count as loaded, or this turn would skip resume and
            // run on it without the recovery history.
            yield* dispatchRequest(3, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(3);

            const projection = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              projection.runs.map((run) => run.status),
              ["completed", "failed", "failed"],
            );
            assert.deepEqual(replacementRecordsFor(projection, projection.runs[2]!.id), []);
            assert.equal((yield* Ref.get(capturedTurns)).length, 1);
          }),
      );
    }),
  );

  it.effect("drops replacement bookkeeping when the run stops during replacement", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const failResumeOnce = yield* Ref.make(false);
      const replacementRequested = yield* Deferred.make<void>();
      const releaseReplacement = yield* Deferred.make<void>();
      yield* unverifiedReplacementHarness(
        "unverified-replacement-interrupted",
        [
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
            nativeThreadGeneration: yield* Ref.make(0),
            beforeForcedNativeThread: Deferred.succeed(replacementRequested, undefined).pipe(
              Effect.andThen(Deferred.await(releaseReplacement)),
            ),
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            const original = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("unverified-replacement:detach"),
              threadId,
              providerSessionId: original.providerSessionId!,
            });
            yield* worker.drain();
            yield* Ref.set(failResumeOnce, true);
            yield* dispatchRequest(2, CLAUDE_MODEL_SELECTION);
            yield* Deferred.await(replacementRequested);
            const run2 = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
            assert.equal(run2.status, "starting");
            // run.interrupt would also cancel the start effect, so move the run on directly to
            // reach the window where the replacement session exists but is not yet recorded.
            const settledAt = yield* DateTime.now;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                testEvents.runUpdated({
                  id: "unverified-replacement-interrupted",
                  threadId,
                  runId: run2.id,
                  occurredAt: settledAt,
                  payload: { ...run2, status: "interrupted", completedAt: settledAt },
                }),
              ],
            });
            yield* Deferred.succeed(releaseReplacement, undefined);

            // Effects run one at a time per thread, so run 3 settles after run 2's start finishes.
            // The next turn resumes the original native session with no abandoned replacement.
            yield* dispatchRequest(3, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(3);
            const final = yield* orchestrator.getThreadProjection(threadId);
            const run3 = final.runs.at(-1)!;
            assert.equal(final.runs[1]?.status, "interrupted");
            assert.deepEqual(replacementRecordsFor(final, run2.id), []);
            assert.equal(run3.status, "completed");
            assert.deepEqual(replacementRecordsFor(final, run3.id), []);
            assert.equal(
              final.providerThreads[0]?.nativeThreadRef?.nativeId,
              original.nativeThreadRef?.nativeId,
            );
            const turns = yield* Ref.get(capturedTurns);
            assert.equal(turns.length, 2);
            assert.equal(turns[1]?.nativeThreadId, original.nativeThreadRef?.nativeId);
            assert.include(turns[1]!.text, "Request 3");
          }),
      );
    }),
  );

  it.effect.each(["an older handoff", "a missed request"] as const)(
    "keeps the latest turn when a resume fallback also delivers %s",
    (older) =>
      Effect.gen(function* () {
        // A run that fails before its provider turn starts is retried as a missed request.
        const missed = older === "a missed request";
        const name = `resume-fallback-handoff-order${missed ? "-missed" : ""}`;
        const cwd = yield* checkpointWorkspace(name, {}, { initGit: false });
        const failStartOnce = yield* Ref.make(false);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const oldResult = `old result ${"o".repeat(2_500)}`;
        const latestResult = `latest result ${"l".repeat(2_500)}`;
        const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 1: oldResult, 3: latestResult },
            capturedTurns,
            injectedHistory,
            failResume: true,
            ...(missed ? { failStartOnce } : { failedRunOrdinals: new Set([2]) }),
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const runAfterDetach = Effect.fn("runAfterDetach")(function* (
            ordinal: number,
            text: string,
          ) {
            const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]?.providerSessionId;
            if (providerSessionId != null) {
              yield* orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make(`handoff-order:detach:${ordinal}`),
                threadId,
                providerSessionId,
              });
              yield* worker.drain();
            }
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`handoff-order:${ordinal}`),
              threadId,
              messageId: MessageId.make(`handoff-order:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("handoff-order:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Resume fallback handoff order",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* runAfterDetach(1, `Original brief ${"b".repeat(9_000)}`);
          yield* Ref.set(failStartOnce, missed);
          yield* runAfterDetach(2, missed ? `Request 2 ${"r".repeat(6_000)}` : "Request 2");
          yield* runAfterDetach(3, "Request 3");
          const historyBeforeRun4 = (yield* Ref.get(injectedHistory)).length;
          yield* runAfterDetach(4, "Request 4");

          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.runs.map((run) => run.status),
            ["completed", "failed", "completed", "completed"],
          );
          const run4NativeThreadId = (yield* Ref.get(capturedTurns)).at(-1)?.nativeThreadId;
          // Run 3's summary already covers run 2's handoff, so run 4's fresh session must not get it again.
          assert.notEqual(
            projection.contextHandoffs.find(
              (handoff) => handoff.targetRunId === projection.runs[1]?.id,
            )?.delivery?.nativeThreadId,
            run4NativeThreadId,
          );
          const run4History = yield* encodeJson(
            (yield* Ref.get(injectedHistory)).slice(historyBeforeRun4),
          );
          assert.include(run4History, "Original brief");
          assert.include(run4History, latestResult);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  it.effect.each([
    ["background work", new ClaudeBackgroundWorkBlocksQueryReplacementError()],
    ["an unreadable append file", new ClaudeAppendSystemPromptFileError({ path: "missing.md" })],
    [
      "an MCP registration timeout",
      new ClaudeAgentSdkQueryRunnerError({
        method: "setMcpServers",
        cause: new ClaudeMcpRegistrationTimeoutError(),
      }),
    ],
    // Claude Code ends the query with "No message found with message.uuid" before the prompt.
    [
      "a resume point Claude rejects",
      new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_DRIVER,
        detail: "Claude provider query ended before the turn could start.",
      }),
    ],
    // ACP rejects a model it cannot select before sending the prompt.
    [
      "an ACP start that rejected the model",
      new ProviderAdapter.ProviderAdapterTurnStartError({
        driver: ACP_DRIVER,
        threadId,
        providerThreadId: ProviderThreadId.make("provider-thread:acp-refused-start"),
        runId: RunId.make("run:acp-refused-start"),
        refusedBeforePrompt: true,
      }),
    ],
    // Injected history is text only, so a refusal after injection must not settle the image.
    [
      "background work after native history injection",
      new ClaudeBackgroundWorkBlocksQueryReplacementError(),
      true,
    ],
    [
      "background work followed by a lost native session",
      new ClaudeBackgroundWorkBlocksQueryReplacementError(),
      false,
      true,
    ],
  ] as const)("retains missed images after %s", ([, refusalCause, inject, loseSession]) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("refused-start-keeps-native", {}, { initGit: false });
      const failResumeOnce = yield* Ref.make(false);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const refuseStarts = yield* Ref.make(0);
      const generation = yield* Ref.make(0);
      const registry = ProviderAdapterRegistryTestkit.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          refuseStarts,
          refusalCause,
          failResumeOnce,
          nativeThreadGeneration: generation,
          ...(inject === true ? { injectedHistory } : {}),
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const missedImage: ChatAttachment = {
          type: "image",
          id: "refused-start-image",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 100_000,
        };
        const run = Effect.fn("run")(function* (ordinal: number) {
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`refused-start:${ordinal}`),
              threadId,
              messageId: MessageId.make(`refused-start:${ordinal}`),
              text: `Request ${ordinal}`,
              attachments: ordinal === 2 ? [missedImage] : [],
              modelSelection: CLAUDE_MODEL_SELECTION,
            }),
          );
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === ordinal &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          return (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status;
        });
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make("refused-start:create"),
            threadId,
            projectId,
            title: "Refused start",
            modelSelection: CLAUDE_MODEL_SELECTION,
          }),
        );
        assert.equal(yield* run(1), "completed");
        yield* Ref.set(refuseStarts, 2);
        assert.equal(yield* run(2), "failed");
        assert.equal(yield* run(3), "failed");
        yield* Ref.set(failResumeOnce, loseSession === true);
        assert.equal(yield* run(4), "completed");

        const turns = yield* Ref.get(capturedTurns);
        assert.equal(turns.length, 2);
        assert.equal(yield* Ref.get(generation), loseSession === true ? 2 : 1);
        if (loseSession !== true) {
          assert.equal(turns[1]?.nativeThreadId, turns[0]?.nativeThreadId);
        }
        const delivered = `${turns[1]?.text}${JSON.stringify(yield* Ref.get(injectedHistory))}`;
        assert.include(delivered, "Request 2");
        assert.include(delivered, "Request 3");
        assert.deepEqual(turns[1]?.attachments, [missedImage]);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "refused-start-keeps-native",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            registry,
          ),
        ),
      );
    }),
  );

  it.effect.each(
    (
      [
        ["failed", false, false, false, false],
        ["failed", false, false, false, true],
        ["failed", true, true, true],
        ["interrupted", false, true, false],
        ["interrupted", true, false, true],
        ["cancelled", false, false, false],
        ["cancelled", true, true, false],
      ] as const
    ).map(
      ([status, queued, returning, native, broken]) =>
        [
          `${status}${broken ? " broken" : ""} context ${queued ? "through the queue" : "immediately"} to ${returning ? "a returning" : "a new"} provider via ${native ? "native history" : "text"}`,
          { status, queued, returning, native, broken },
        ] as const,
    ),
  )("hands off %s", ([, { status, queued, returning, native, broken }]) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(
        `handoff-${status}-${queued}-${returning}`,
        {},
        { initGit: false },
      );
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const sourceOrdinal = returning ? 2 : 1;
      const sourceSelection = returning ? CLAUDE_MODEL_SELECTION : CODEX_MODEL_SELECTION;
      const targetSelection = returning ? CODEX_MODEL_SELECTION : CLAUDE_MODEL_SELECTION;
      const generation = yield* Ref.make(0);
      const originalPrompt = "Keep the release marker violet and preserve the existing API.";
      const partialResponse = "I checked the API and found the release configuration.";
      const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters(
        (
          [
            [CODEX_MODEL_SELECTION, CODEX_DRIVER, CodexProviderCapabilitiesV2],
            [CLAUDE_MODEL_SELECTION, CLAUDE_DRIVER, ClaudeProviderCapabilitiesV2],
          ] as const
        ).map(([modelSelection, driver, capabilities]) =>
          makeTestAdapter({
            instanceId: modelSelection.instanceId,
            driver,
            capabilities,
            modelSelection,
            responseByRunOrdinal: { [sourceOrdinal]: partialResponse },
            capturedTurns,
            ...(native && modelSelection.instanceId === targetSelection.instanceId
              ? { injectedHistory }
              : {}),
            ...(modelSelection.instanceId === sourceSelection.instanceId
              ? {
                  failedRunOrdinals: new Set(status === "failed" ? [sourceOrdinal] : []),
                  ...(broken
                    ? {
                        brokenRunOrdinals: new Set([sourceOrdinal]),
                        nativeThreadGeneration: generation,
                      }
                    : {}),
                  interruptedRunOrdinals: new Set(status === "interrupted" ? [sourceOrdinal] : []),
                  cancelledRunOrdinals: new Set(status === "cancelled" ? [sourceOrdinal] : []),
                  holdRunOrdinal: sourceOrdinal,
                  holdFirstTurn: started,
                  releaseFirstTurn: release,
                }
              : {}),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const waitForRun = (
          ordinal: number,
          expectedStatus: "completed" | "failed" | "interrupted" | "cancelled",
        ) =>
          orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.threadId === threadId &&
                event.payload.ordinal === ordinal &&
                event.payload.status === expectedStatus,
            ),
            Stream.runHead,
            Effect.andThen(worker.drain()),
          );
        const dispatch = (
          key: string,
          text: string,
          modelSelection: ModelSelection,
          queue = false,
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:handoff:${key}`),
            threadId,
            messageId: MessageId.make(`message:handoff:${key}`),
            createdBy: "user",
            creationSource: "web",
            text,
            attachments: [],
            modelSelection,
            dispatchMode: { type: queue ? "queue_after_active" : "start_immediately" },
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:handoff:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Interrupted provider handoff",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        if (returning) {
          yield* dispatch("initial", "Earlier successful request.", CODEX_MODEL_SELECTION);
          yield* waitForRun(1, "completed");
        }
        yield* dispatch("source", originalPrompt, sourceSelection);
        yield* Deferred.await(started);
        if (queued) {
          yield* dispatch("target", "Continue", targetSelection, true);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
            "queued",
          );
        }
        yield* Deferred.succeed(release, undefined);
        yield* waitForRun(sourceOrdinal, status);
        if (!queued) {
          yield* dispatch("target", "Continue", targetSelection);
        }
        yield* waitForRun(sourceOrdinal + 1, "completed");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const targetRun = projection.runs.at(-1)!;
        const handoff = projection.contextHandoffs.find(
          (candidate) => candidate.id === targetRun.contextHandoffId,
        );
        assert.isDefined(handoff);
        assert.equal(
          handoff?.strategy,
          returning ? "delta_since_target_last_seen" : "full_thread_summary",
        );
        assert.deepEqual(handoff?.coveredRunOrdinals, {
          from: sourceOrdinal,
          to: sourceOrdinal,
        });
        const delivered = (yield* Ref.get(capturedTurns)).at(-1)!;
        const history = yield* Ref.get(injectedHistory);
        const deliveredHistory = native ? yield* encodeJson(history) : delivered.text;
        assert.include(deliveredHistory, originalPrompt);
        assert.include(deliveredHistory, partialResponse);
        assert.include(deliveredHistory, `run-status=${status}`);
        if (native) {
          assert.equal(delivered.text, "Continue");
          assert.notInclude(deliveredHistory, '"text":"Continue"');
          assert.include(deliveredHistory, '"role":"assistant"');
          assert.include(deliveredHistory, '"role":"user"');
          assert.equal(handoff?.delivery?.status, "injected");
        } else {
          assert.include(delivered.text, "User message:\nContinue");
          assert.equal(handoff?.delivery?.status, "inline");
        }
        assert.notInclude(deliveredHistory, "Earlier successful request.");
        yield* dispatch("back", "Finish the remaining work", sourceSelection);
        yield* waitForRun(sourceOrdinal + 2, "completed");
        const back = (yield* Ref.get(capturedTurns)).at(-1)!;
        if (broken) {
          const source = (yield* Ref.get(capturedTurns)).find(
            (turn) => turn.modelSelection.instanceId === sourceSelection.instanceId,
          )!;
          assert.notEqual(back.nativeThreadId, source.nativeThreadId);
          assert.include(back.text, originalPrompt);
          assert.include(back.text, partialResponse);
        } else {
          assert.notInclude(back.text, originalPrompt);
          assert.notInclude(back.text, partialResponse);
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `handoff-${status}-${queued}-${returning}`,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  // regression: #15993 t3_worktree_handoff releases the Claude session that runs it. Nothing
  // was left to report how the call ended, so it stayed running and the thread stayed Waiting.
  it.effect("interrupts the handoff tool call that releases its own session", () =>
    Effect.gen(function* () {
      const key = "handoff-cuts-off-tool-call";
      const worktreePath = yield* checkpointWorkspace(key, {}, { initGit: false });
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const toolCallId = TurnItemId.make(`turn-item:${key}`);
      const scenarioThreadId = ThreadId.make(`thread:${key}`);
      const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          holdFirstTurn: started,
          heldRunningToolCall: {
            id: toolCallId,
            toolName: "mcp__t3-code__t3_worktree_handoff",
          },
          backgroundTasksEndWithProcess: true,
        }),
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const awaitEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`command:${key}:create`),
            threadId: scenarioThreadId,
            projectId: ProjectId.make(`project:${key}`),
            title: "Tool call releases its session",
            modelSelection: CLAUDE_MODEL_SELECTION,
          }),
        );
        const toolCallRunning = yield* awaitEvent(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.id === toolCallId &&
            event.payload.status === "running",
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`command:${key}:message`),
            threadId: scenarioThreadId,
            messageId: MessageId.make(`message:${key}`),
            text: "Release this session",
            modelSelection: CLAUDE_MODEL_SELECTION,
          }),
        );
        yield* Deferred.await(started);
        yield* Fiber.join(toolCallRunning);

        // The handoff itself is not a failure: the run completes once the session closes.
        const runSettled = yield* awaitEvent(
          (event) => event.type === "run.updated" && event.payload.status === "completed",
        );
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`command:${key}:release`),
          threadId: scenarioThreadId,
          branch: `t3/${key}`,
          worktreePath,
          expectedWorktreePath: null,
        });
        yield* worker.drain();
        yield* Fiber.join(runSettled);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(scenarioThreadId);
        assert.equal(projection.runs.at(-1)?.status, "completed");
        const toolCall = projection.turnItems.find((item) => item.id === toolCallId);
        assert.equal(toolCall?.status, "interrupted");
        assert.isNotNull(toolCall?.completedAt);
        assert.deepEqual(
          derivePendingBackgroundWork({
            latestRun: projection.runs.at(-1),
            providerThreads: projection.providerThreads,
            turnItems: projection.turnItems,
            activeProviderThreadId: projection.thread.activeProviderThreadId,
            runs: projection.runs,
          }),
          [],
        );
      }).pipe(
        Effect.provide(ProviderReplayHarness.layerWithRegistry({ name: key }, layerRegistry)),
      );
    }),
  );

  it.effect.each([
    { name: "a slash command", text: "/implement do X", verbatim: true },
    { name: "a message opening with a path", text: "/usr/lib/foo is broken", verbatim: false },
  ] as const)(
    "a switched ACP provider gets $name with the handoff where the command allows it",
    ({ text: firstMessage, verbatim }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace(
            `slash-command-handoff-${verbatim}`,
            {},
            { initGit: false },
          );
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const originalPrompt = "Keep the release marker violet and preserve the existing API.";
          const codexResponse = "I checked the API and found the release configuration.";
          const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters([
            makeTestAdapter({
              instanceId: CODEX_MODEL_SELECTION.instanceId,
              driver: CODEX_DRIVER,
              capabilities: CodexProviderCapabilitiesV2,
              modelSelection: CODEX_MODEL_SELECTION,
              responseByRunOrdinal: { 1: codexResponse },
              capturedTurns,
            }),
            makeTestAdapter({
              instanceId: ACP_REGISTRY_MODEL_SELECTION.instanceId,
              driver: ACP_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              modelSelection: ACP_REGISTRY_MODEL_SELECTION,
              responseByRunOrdinal: { 2: "Implemented.", 3: "Continued." },
              capturedTurns,
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const waitForRun = (ordinal: number) =>
              orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.threadId === threadId &&
                    event.payload.ordinal === ordinal &&
                    event.payload.status === "completed",
                ),
                Stream.runHead,
                Effect.andThen(worker.drain()),
              );
            const dispatch = (key: string, text: string, modelSelection: ModelSelection) =>
              orchestrator.dispatch(
                commands.messageDispatch({
                  commandId: CommandId.make(`command:slash-handoff:${key}`),
                  threadId,
                  messageId: MessageId.make(`message:slash-handoff:${key}`),
                  text,
                  modelSelection,
                }),
              );
            yield* orchestrator.dispatch(
              commands.threadCreate({
                commandId: CommandId.make("command:slash-handoff:create"),
                threadId,
                projectId,
                title: "Slash command provider handoff",
                modelSelection: CODEX_MODEL_SELECTION,
              }),
            );
            yield* dispatch("source", originalPrompt, CODEX_MODEL_SELECTION);
            yield* waitForRun(1);
            yield* dispatch("slash", firstMessage, ACP_REGISTRY_MODEL_SELECTION);
            yield* waitForRun(2);
            const slashTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
            assert.equal(slashTurn.driver, ACP_DRIVER);
            if (!verbatim) {
              assert.include(slashTurn.text, originalPrompt);
              assert.include(slashTurn.text, `User message:\n${firstMessage}`);
              return;
            }
            assert.equal(
              slashTurn.text,
              firstMessage,
              "ACP only expands a native slash command when the prompt starts with it",
            );

            yield* dispatch("next", "Continue", ACP_REGISTRY_MODEL_SELECTION);
            yield* waitForRun(3);
            const next = (yield* Ref.get(capturedTurns)).at(-1)!;
            assert.include(next.text, originalPrompt);
            assert.include(next.text, codexResponse);
            assert.include(next.text, "User message:\nContinue");
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "slash-command-handoff",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: {
                      type: "readOnly",
                      access: { type: "fullAccess" },
                      networkAccess: false,
                    },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ),
  );

  it.effect(
    "checks the queued provider's capability while the current provider stays running",
    () =>
      Effect.gen(function* () {
        for (const scenario of [
          { activeSupportsQueue: false, selectedSupportsQueue: true },
          { activeSupportsQueue: true, selectedSupportsQueue: false },
        ]) {
          const key = `active-${scenario.activeSupportsQueue}-selected-${scenario.selectedSupportsQueue}`;
          const cwd = yield* checkpointWorkspace(
            `queued-capability-${key}`,
            {},
            { initGit: false },
          );
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const started = yield* Deferred.make<void>();
          const scenarioThreadId = ThreadId.make(`thread:queued-capability:${key}`);
          const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters([
            makeTestAdapter({
              instanceId: CODEX_MODEL_SELECTION.instanceId,
              driver: CODEX_DRIVER,
              capabilities: {
                ...CodexProviderCapabilitiesV2,
                turns: {
                  ...CodexProviderCapabilitiesV2.turns,
                  supportsQueuedMessages: scenario.activeSupportsQueue,
                },
              },
              modelSelection: CODEX_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              holdFirstTurn: started,
            }),
            makeTestAdapter({
              instanceId: CLAUDE_MODEL_SELECTION.instanceId,
              driver: CLAUDE_DRIVER,
              capabilities: {
                ...ClaudeProviderCapabilitiesV2,
                turns: {
                  ...ClaudeProviderCapabilitiesV2.turns,
                  supportsQueuedMessages: scenario.selectedSupportsQueue,
                },
              },
              modelSelection: CLAUDE_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* orchestrator.dispatch(
              commands.threadCreate({
                commandId: CommandId.make(`command:queued-capability:create:${key}`),
                threadId: scenarioThreadId,
                projectId: ProjectId.make(`project:queued-capability:${key}`),
                title: "Queued capability",
                modelSelection: CODEX_MODEL_SELECTION,
                worktreePath: cwd,
              }),
            );
            yield* orchestrator.dispatch(
              commands.messageDispatch({
                commandId: CommandId.make(`command:queued-capability:first:${key}`),
                threadId: scenarioThreadId,
                messageId: MessageId.make(`message:queued-capability:first:${key}`),
                text: "Current Codex turn",
                modelSelection: CODEX_MODEL_SELECTION,
              }),
            );
            yield* Deferred.await(started);
            yield* worker.drain();
            const queue = orchestrator.dispatch(
              commands.messageDispatch({
                commandId: CommandId.make(`command:queued-capability:claude:${key}`),
                threadId: scenarioThreadId,
                messageId: MessageId.make(`message:queued-capability:claude:${key}`),
                text: "Queued Claude turn",
                modelSelection: CLAUDE_MODEL_SELECTION,
                dispatchMode: { type: "queue_after_active" },
              }),
            );
            if (scenario.selectedSupportsQueue) {
              yield* queue;
            } else {
              const error = yield* queue.pipe(Effect.flip);
              assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
              assert.instanceOf(error.cause, CommandPolicyCapabilityUnsupportedError);
              assert.equal(error.cause.capability, "queued_messages");
            }
            const projection = yield* orchestrator.getThreadProjection(scenarioThreadId);
            assert.deepEqual(
              projection.runs.map((run) => run.status),
              scenario.selectedSupportsQueue ? ["running", "queued"] : ["running"],
            );
            assert.deepEqual(projection.thread.modelSelection, CODEX_MODEL_SELECTION);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: `queued-capability-${key}`,
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: {
                      type: "readOnly",
                      access: { type: "fullAccess" },
                      networkAccess: false,
                    },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }
      }),
  );

  const steerProviderSwitchHarness = Effect.fn("steerProviderSwitchHarness")(function* (
    key: string,
    holdOpenSession?: Deferred.Deferred<void>,
  ) {
    const cwd = yield* checkpointWorkspace(`steer-provider-switch-${key}`, {}, { initGit: false });
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const threadId = ThreadId.make(`thread:steer-provider-switch:${key}`);
    const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters([
      makeTestAdapter({
        instanceId: CLAUDE_MODEL_SELECTION.instanceId,
        driver: CLAUDE_DRIVER,
        capabilities: ClaudeProviderCapabilitiesV2,
        modelSelection: CLAUDE_MODEL_SELECTION,
        responseByRunOrdinal: { 1: "Claude finished the current turn" },
        capturedTurns,
        holdFirstTurn: started,
        releaseFirstTurn: release,
        ...(holdOpenSession === undefined ? {} : { holdOpenSession }),
      }),
      makeTestAdapter({
        instanceId: CODEX_MODEL_SELECTION.instanceId,
        driver: CODEX_DRIVER,
        capabilities: CodexProviderCapabilitiesV2,
        modelSelection: CODEX_MODEL_SELECTION,
        responseByRunOrdinal: { 2: "Codex continued" },
        capturedTurns,
      }),
    ]);
    const layer = ProviderReplayHarness.layerWithRegistry(
      {
        name: `steer-provider-switch-${key}`,
        runtimePolicyOverride: {
          cwd,
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "readOnly",
            access: { type: "fullAccess" },
            networkAccess: false,
          },
        },
      },
      layerRegistry,
    );
    const startClaudeTurn = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`command:steer-provider-switch:${key}:create`),
          threadId,
          projectId: ProjectId.make(`project:steer-provider-switch:${key}`),
          title: "Steer provider switch",
          modelSelection: CLAUDE_MODEL_SELECTION,
          worktreePath: cwd,
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`command:steer-provider-switch:${key}:first`),
          threadId,
          messageId: MessageId.make(`message:steer-provider-switch:${key}:first`),
          text: "Current Claude turn",
          modelSelection: CLAUDE_MODEL_SELECTION,
        }),
      );
    });
    const markClaudeTurnRunning = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const [claudeRun] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          testEvents.providerTurnUpdated({
            id: `event:steer-provider-switch:${key}:first-turn-running`,
            threadId,
            runId: claudeRun!.id,
            nodeId: claudeRun!.rootNodeId!,
            driver: CLAUDE_DRIVER,
            providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
            occurredAt: now,
            payload: {
              // The adapter's own turn id, so its completion ends this turn.
              id: ProviderTurnId.make(`provider-turn:${CLAUDE_DRIVER}:${threadId}:1`),
              providerThreadId: claudeRun!.providerThreadId!,
              nodeId: claudeRun!.rootNodeId!,
              runAttemptId: claudeRun!.activeAttemptId!,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          }),
        ],
      });
    });
    const steerToCodex = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`command:steer-provider-switch:${key}:codex`),
          threadId,
          messageId: MessageId.make(`message:steer-provider-switch:${key}:codex`),
          text: "Continue with Codex",
          modelSelection: CODEX_MODEL_SELECTION,
          deliveryIntent: "steer",
        }),
      );
    });
    return {
      threadId,
      started,
      release,
      capturedTurns,
      layer,
      startClaudeTurn,
      markClaudeTurnRunning,
      steerToCodex,
    };
  });

  it.effect.each(["is running", "has no provider session yet"] as const)(
    "runs a provider switch steered into a Claude turn that %s after that turn",
    (phase) =>
      Effect.gen(function* () {
        const sessionGate = yield* Deferred.make<void>();
        if (phase === "is running") yield* Deferred.succeed(sessionGate, undefined);
        const harness = yield* steerProviderSwitchHarness(
          phase === "is running" ? "running" : "before-session",
          sessionGate,
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const waitForRun = (ordinal: number) =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.threadId === harness.threadId &&
                  event.payload.ordinal === ordinal &&
                  event.payload.status === "completed",
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            );
          yield* harness.startClaudeTurn;
          if (phase === "is running") {
            yield* Deferred.await(harness.started);
            yield* worker.drain();
            yield* harness.markClaudeTurnRunning;
          } else {
            const beforeSession = yield* orchestrator.getThreadProjection(harness.threadId);
            assert.include(["preparing", "starting"], beforeSession.runs[0]?.status);
            assert.lengthOf(beforeSession.providerSessions, 0);
          }
          // Claude cannot restart its turn for new input, so the switch waits for the turn.
          yield* harness.steerToCodex;
          const queued = (yield* orchestrator.getThreadProjection(harness.threadId)).runs.at(-1);
          assert.equal(queued?.status, "queued");
          assert.equal(queued?.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
          assert.isUndefined(queued?.steerWhenReadyRunId);

          yield* Deferred.succeed(sessionGate, undefined);
          yield* Deferred.await(harness.started);
          yield* Deferred.succeed(harness.release, undefined);
          yield* waitForRun(1);
          yield* waitForRun(2);
          const projection = yield* orchestrator.getThreadProjection(harness.threadId);
          assert.deepEqual(
            projection.runs.map((run) => [run.status, run.providerInstanceId]),
            [
              ["completed", CLAUDE_MODEL_SELECTION.instanceId],
              ["completed", CODEX_MODEL_SELECTION.instanceId],
            ],
          );
          assert.deepEqual(projection.thread.modelSelection, CODEX_MODEL_SELECTION);
          const handoff = projection.contextHandoffs.find(
            (candidate) => candidate.id === projection.runs[1]?.contextHandoffId,
          );
          assert.isDefined(handoff);
          const codexTurn = (yield* Ref.get(harness.capturedTurns)).at(-1)!;
          assert.include(codexTurn.text, "Continue with Codex");
          assert.include(codexTurn.text, "Current Claude turn");
          assert.include(codexTurn.text, "Claude finished the current turn");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("stops a Claude turn for a /goal steered into it with another provider", () =>
    Effect.gen(function* () {
      const harness = yield* steerProviderSwitchHarness("goal");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* harness.startClaudeTurn;
        yield* Deferred.await(harness.started);
        yield* worker.drain();
        yield* harness.markClaudeTurnRunning;
        const [claudeRun] = (yield* orchestrator.getThreadProjection(harness.threadId)).runs;
        // An explicit steer without a delivery intent, as thread tools send it.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:steer-provider-switch:goal:codex"),
            threadId: harness.threadId,
            messageId: MessageId.make("message:steer-provider-switch:goal:codex"),
            text: "/goal all tests pass",
            modelSelection: CODEX_MODEL_SELECTION,
            dispatchMode: { type: "steer_active", targetRunId: claudeRun!.id },
          }),
        );
        const projection = yield* orchestrator.getThreadProjection(harness.threadId);
        assert.isTrue(
          projection.turnItems.some(
            (item) => item.type === "run_interrupt_request" && item.runId === claudeRun!.id,
          ),
        );
        assert.deepEqual(
          projection.runs.map((run) => [run.status, run.providerInstanceId]),
          [
            ["running", CLAUDE_MODEL_SELECTION.instanceId],
            ["queued", CODEX_MODEL_SELECTION.instanceId],
          ],
        );
        yield* Deferred.succeed(harness.release, undefined);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  // regression: #32891 a steer that Stop already reached is refused, not queued
  it.effect("refuses a provider switch steered into a Claude turn that Stop reached", () =>
    Effect.gen(function* () {
      const harness = yield* steerProviderSwitchHarness("after-stop");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* harness.startClaudeTurn;
        yield* Deferred.await(harness.started);
        yield* worker.drain();
        yield* harness.markClaudeTurnRunning;
        const [claudeRun] = (yield* orchestrator.getThreadProjection(harness.threadId)).runs;
        // The worker has not delivered the interrupt yet, so the run still reads as running.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:steer-provider-switch:after-stop:stop"),
          threadId: harness.threadId,
          runId: claudeRun!.id,
        });
        const error = yield* harness.steerToCodex.pipe(Effect.flip);
        assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(harness.threadId)).runs.map(
            (run) => run.providerInstanceId,
          ),
          [CLAUDE_MODEL_SELECTION.instanceId],
        );
        yield* Deferred.succeed(harness.release, undefined);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
