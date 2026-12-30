import { vi } from "vite-plus/test";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  type ChatAttachment,
  EventId,
  MessageId,
  type ModelSelection,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { ClaudeProviderCapabilitiesV2 } from "../Adapters/claudeIdentity.ts";
import { canReuseCodexContextUsage } from "../Adapters/CodexAdapterV2.threads.ts";
import { CodexProviderCapabilitiesV2 } from "../Adapters/codexIdentity.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as ProviderAdapterRegistryTestkit from "../ProviderAdapterRegistry.testkit.ts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import { CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION } from "./fixtures/shared.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@hobotnica/provider-testing/replayWorkspace";
import { commands, events as testEvents } from "./OrchestrationBuilders.ts";
import {
  type CapturedTurn,
  CLAUDE_DRIVER,
  CODEX_DRIVER,
  threadId,
  projectId,
  drainThroughRetries,
  encodeJson,
  makeTestAdapter,
} from "./ProviderSwitch.integration.testkit.ts";

interface HandoffScenario {
  readonly name: string;
  readonly nativeInjection?: boolean;
  readonly returning?: boolean;
  readonly currentText?: string;
  readonly screenshots?: {
    readonly count: number;
    readonly targetOnly?: boolean;
  };
  readonly targetOption?: { readonly id: string; readonly value: string };
  readonly contextWindow?: number | "option-1m";
  readonly reportedCapacity?: boolean;
  readonly retryTargetStart?: boolean;
  readonly exhaustedTarget?:
    | "usage"
    | "estimate"
    | "oversized"
    | "tight"
    | "background"
    | "subagent";
  readonly priorImages?:
    | "reasoning-change-replacement-small"
    | "imported"
    | "telemetry"
    | "unsent"
    | "legacy-replacement";
  readonly legacyCompact?: boolean;
  readonly deliveryWriteFailure?: boolean;
}

const HANDOFF_SCENARIOS: ReadonlyArray<HandoffScenario> = [
  { name: "compact-native", nativeInjection: true, currentText: "/compact" },
  { name: "compact-legacy", currentText: "/compact", legacyCompact: true },
  {
    name: "large-current-input",
    nativeInjection: true,
    returning: true,
    currentText: "x".repeat(9_000),
    contextWindow: 32_000,
  },
  { name: "screenshot-fallback", screenshots: { count: 1 } },
  {
    name: "screenshot-reported-capacity-native",
    nativeInjection: true,
    currentText: "x".repeat(70_000),
    screenshots: { count: 8 },
    reportedCapacity: true,
  },
  {
    name: "screenshot-option-change-retry-native",
    nativeInjection: true,
    returning: true,
    currentText: "x".repeat(70_000),
    screenshots: { count: 8 },
    targetOption: { id: "contextWindow", value: "1m" },
    contextWindow: "option-1m",
    retryTargetStart: true,
  },
  {
    name: "screenshot-exhausted-target-native",
    nativeInjection: true,
    returning: true,
    screenshots: { count: 1, targetOnly: true },
    contextWindow: 32_000,
    exhaustedTarget: "usage",
  },
  {
    name: "screenshot-exhausted-target-fallback",
    returning: true,
    screenshots: { count: 1, targetOnly: true },
    contextWindow: 32_000,
    exhaustedTarget: "usage",
  },
  {
    name: "screenshot-exhausted-target-estimate-native",
    nativeInjection: true,
    returning: true,
    screenshots: { count: 1, targetOnly: true },
    contextWindow: 32_000,
    exhaustedTarget: "estimate",
  },
  {
    name: "screenshot-exhausted-target-oversized-native",
    nativeInjection: true,
    returning: true,
    currentText: "x".repeat(40_000),
    screenshots: { count: 1, targetOnly: true },
    contextWindow: 32_000,
    exhaustedTarget: "oversized",
  },
  {
    name: "screenshot-exhausted-target-tight-native",
    nativeInjection: true,
    returning: true,
    screenshots: { count: 1, targetOnly: true },
    contextWindow: 18_241,
    exhaustedTarget: "tight",
  },
  {
    name: "screenshot-exhausted-target-background-native",
    nativeInjection: true,
    returning: true,
    screenshots: { count: 1, targetOnly: true },
    contextWindow: 32_000,
    exhaustedTarget: "background",
  },
  {
    name: "screenshot-exhausted-target-subagent-native",
    nativeInjection: true,
    returning: true,
    screenshots: { count: 1, targetOnly: true },
    contextWindow: 32_000,
    exhaustedTarget: "subagent",
  },
  {
    name: "prior-images-reasoning-change-replacement-small-native",
    nativeInjection: true,
    returning: true,
    targetOption: { id: "reasoningEffort", value: "low" },
    priorImages: "reasoning-change-replacement-small",
  },
  {
    name: "imported-prior-images-fallback",
    returning: true,
    contextWindow: 32_000,
    priorImages: "imported",
  },
  {
    name: "prior-images-telemetry-native",
    nativeInjection: true,
    returning: true,
    contextWindow: 32_000,
    priorImages: "telemetry",
  },
  {
    name: "prior-images-unsent-native",
    nativeInjection: true,
    returning: true,
    contextWindow: 32_000,
    priorImages: "unsent",
  },
  {
    name: "prior-images-legacy-replacement-native",
    nativeInjection: true,
    returning: true,
    contextWindow: 32_000,
    priorImages: "legacy-replacement",
  },
  { name: "delivery-write-failure", deliveryWriteFailure: true },
];

describe("orchestration v2 provider switching", () => {
  it.effect.each(HANDOFF_SCENARIOS)("preserves handoffs through $name", (scenario) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`handoff-${scenario.name}`, {}, { initGit: false });
      // Background work refuses every attempt, so these runs fail only after the outbox backoff.
      const retriesTurnStart =
        scenario.exhaustedTarget === "background" || scenario.exhaustedTarget === "subagent";
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const reasoningReplacement = scenario.priorImages === "reasoning-change-replacement-small";
      const replaceNative = reasoningReplacement || scenario.priorImages === "legacy-replacement";
      const failStartOnce = yield* Ref.make(false);
      const failResumeOnce = yield* Ref.make(false);
      const generation = yield* Ref.make(0);
      const pendingBackgroundWork = yield* Ref.make(false);
      const targetSelection: ModelSelection =
        scenario.targetOption === undefined
          ? CLAUDE_MODEL_SELECTION
          : { ...CLAUDE_MODEL_SELECTION, options: [scenario.targetOption] };
      const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Original partial work" },
          capturedTurns,
        }),
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal:
            scenario.exhaustedTarget === "estimate" ? { 2: "x".repeat(64_000) } : {},
          capturedTurns,
          ...(scenario.retryTargetStart === true || scenario.priorImages === "unsent"
            ? { failStartOnce }
            : {}),
          ...(replaceNative ? { failResumeOnce, nativeThreadGeneration: generation } : {}),
          ...(scenario.exhaustedTarget !== undefined ? { nativeThreadGeneration: generation } : {}),
          ...(retriesTurnStart
            ? {
                pendingBackgroundWork,
                subagentOnlyBackgroundWork: scenario.exhaustedTarget === "subagent",
              }
            : {}),
          ...(scenario.reportedCapacity === true
            ? { initialContextUsage: { usedTokens: 999_999, maxTokens: 1_000_000 } }
            : {}),
          ...(reasoningReplacement
            ? {
                canReuseContextUsage: canReuseCodexContextUsage,
                tokenUsageByRunOrdinal: {
                  2: { usedTokens: 30_000, maxTokens: 32_000 },
                },
              }
            : scenario.contextWindow === "option-1m"
              ? {
                  getModelContextWindow: (selection: ModelSelection) =>
                    selection.options?.some(
                      (option) => option.id === "contextWindow" && option.value === "1m",
                    )
                      ? 1_000_000
                      : 32_000,
                }
              : scenario.contextWindow !== undefined
                ? { getModelContextWindow: () => scenario.contextWindow as number }
                : {}),
          ...(scenario.nativeInjection === true ? { injectedHistory } : {}),
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const screenshot: ChatAttachment = {
          type: "image",
          id: "screenshot",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 100_000,
        };
        const screenshots = Array.from(
          { length: scenario.screenshots?.count ?? 0 },
          (_, index) => ({
            ...screenshot,
            id: `screenshot-${index}`,
          }),
        );
        const targetOrdinal = scenario.returning === true ? 4 : 2;
        const dispatch = (ordinal: number, text: string, selection: ModelSelection) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`regression:${ordinal}`),
            threadId,
            messageId: MessageId.make(`regression:${ordinal}`),
            createdBy: "user",
            creationSource: "web",
            text,
            attachments:
              reasoningReplacement && ordinal === 2
                ? Array.from({ length: 8 }, (_, index) => ({
                    ...screenshot,
                    id: `prior-${index}`,
                  }))
                : reasoningReplacement && ordinal >= targetOrdinal
                  ? [screenshot, { ...screenshot, id: "current-2" }]
                  : scenario.screenshots !== undefined &&
                      ordinal >= targetOrdinal &&
                      (scenario.screenshots.targetOnly !== true || ordinal === targetOrdinal)
                    ? screenshots
                    : scenario.priorImages !== undefined &&
                        ordinal === (scenario.priorImages === "imported" ? 1 : 2)
                      ? [screenshot]
                      : [],
            modelSelection: selection,
            dispatchMode: { type: "start_immediately" },
          });
        const wait = (ordinal: number) =>
          (retriesTurnStart ? drainThroughRetries() : Effect.void).pipe(
            Effect.andThen(
              orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" || event.payload.status === "failed"),
                ),
                Stream.runHead,
              ),
            ),
            Effect.andThen(worker.drain()),
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("regression:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Handoff regression",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* dispatch(1, "Original request with constraints", CODEX_MODEL_SELECTION);
        yield* wait(1);
        const write = eventSink.write;
        const spy =
          scenario.deliveryWriteFailure === true
            ? vi.spyOn(eventSink, "write").mockImplementation((input) =>
                input.events.some(
                  (event) =>
                    event.type === "context-handoff.updated" &&
                    event.payload.delivery?.status === "inline",
                )
                  ? Effect.fail(
                      new EventSink.EventSinkWriteError({
                        eventCount: input.events.length,
                        cause: "bookkeeping unavailable",
                      }),
                    )
                  : write(input),
              )
            : undefined;
        yield* Effect.addFinalizer(() => Effect.sync(() => spy?.mockRestore()));
        const current = scenario.currentText ?? "Continue work";
        if (scenario.returning === true) {
          if (scenario.priorImages === "unsent") yield* Ref.set(failStartOnce, true);
          yield* dispatch(
            2,
            reasoningReplacement
              ? "x".repeat(27_460)
              : scenario.exhaustedTarget === "estimate"
                ? "x".repeat(12_000)
                : "Establish target",
            CLAUDE_MODEL_SELECTION,
          );
          yield* wait(2);
          if (scenario.exhaustedTarget !== undefined) {
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
          }
          if (scenario.exhaustedTarget !== undefined && scenario.exhaustedTarget !== "estimate") {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("exhausted-target-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 30_000, maxTokens: 32_000 } },
                },
              ],
            });
          }
          if (scenario.contextWindow === "option-1m") {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("old-model-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...target,
                    contextUsage: {
                      usedTokens: 30_000,
                      maxTokens: 32_000,
                      autoCompactThreshold: 31_000,
                    },
                  },
                },
              ],
            });
          }
          if (scenario.priorImages === "legacy-replacement") {
            const existing = yield* orchestrator.getThreadProjection(threadId);
            yield* eventSink.write({
              events: existing.attempts.map(
                ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                  id: EventId.make(`legacy-attempt:${index}`),
                  type: "run-attempt.updated" as const,
                  threadId,
                  occurredAt: existing.thread.createdAt,
                  payload: legacy,
                }),
              ),
            });
          }
          if (scenario.priorImages === "telemetry") {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("compacted-context-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 100, maxTokens: 32_000 } },
                },
              ],
            });
          }
          yield* dispatch(
            3,
            scenario.priorImages !== undefined && !replaceNative
              ? "New source constraint " + "q".repeat(9_000)
              : "New source constraint",
            CODEX_MODEL_SELECTION,
          );
          yield* wait(3);
        }
        if (replaceNative) {
          // Switching back to Codex already released Claude's session.
          yield* Ref.set(failResumeOnce, true);
        }
        if (scenario.retryTargetStart === true) yield* Ref.set(failStartOnce, true);
        if (retriesTurnStart) yield* Ref.set(pendingBackgroundWork, true);
        yield* dispatch(targetOrdinal, current, targetSelection);
        yield* wait(targetOrdinal);
        if (scenario.retryTargetStart === true) {
          const failed = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(failed.runs.at(-1)?.status, "failed");
          const failedUsage = failed.providerThreads.find(
            (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          )!.contextUsage;
          assert.deepEqual(failedUsage, { usedTokens: 30_000, maxTokens: 1_000_000 });
          yield* dispatch(targetOrdinal + 1, current, targetSelection);
          yield* wait(targetOrdinal + 1);
        }
        if (reasoningReplacement) {
          const replaced = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(replaced.runs.at(-1)?.status, "failed");
          const target = replaced.providerThreads.find(
            (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          )!;
          assert.isNull(target.contextUsage);
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.driver, CODEX_DRIVER);
          return;
        }
        if (replaceNative) {
          if (scenario.priorImages === "legacy-replacement") {
            const recovered = yield* orchestrator.getThreadProjection(threadId);
            const handoff = recovered.contextHandoffs.at(-1)!;
            const { history: _history, ...legacyHandoff } = handoff;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("legacy-replacement-handoff"),
                  type: "context-handoff.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...legacyHandoff,
                    delivery: {
                      nativeThreadId: handoff.delivery!.nativeThreadId,
                      status: handoff.delivery!.status,
                      itemIds: [],
                    },
                  },
                },
              ],
            });
          }
          yield* dispatch(
            targetOrdinal + 1,
            "Continue after native replacement",
            CLAUDE_MODEL_SELECTION,
          );
          yield* wait(targetOrdinal + 1);
          yield* dispatch(
            targetOrdinal + 2,
            "Another source constraint " + "q".repeat(9_000),
            CODEX_MODEL_SELECTION,
          );
          yield* wait(targetOrdinal + 2);
          yield* dispatch(targetOrdinal + 3, current, CLAUDE_MODEL_SELECTION);
          yield* wait(targetOrdinal + 3);
        }
        const projection = yield* orchestrator.getThreadProjection(threadId);
        if (
          scenario.exhaustedTarget === "oversized" ||
          scenario.exhaustedTarget === "tight" ||
          retriesTurnStart
        ) {
          assert.equal(projection.runs.at(-1)?.status, "failed");
          assert.equal(yield* Ref.get(generation), 1);
          assert.equal(projection.messages.at(-1)!.text, current);
          assert.deepEqual(projection.messages.at(-1)!.attachments, screenshots);
          if (retriesTurnStart) {
            assert.isTrue(yield* Ref.get(pendingBackgroundWork));
            const failure = projection.turnItems.findLast((item) => item.type === "error");
            assert.equal(
              failure?.type === "error" ? failure.failure.message : null,
              "The target provider still has background work running. Wait for it to finish or stop it before retrying the handoff.",
            );
          }
          return;
        }
        assert.equal(projection.runs.at(-1)?.status, "completed");
        if (scenario.exhaustedTarget !== undefined) {
          assert.equal(yield* Ref.get(generation), 2);
          const turns = (yield* Ref.get(capturedTurns)).filter(
            (turn) => turn.driver === CLAUDE_DRIVER,
          );
          assert.notEqual(turns[0]!.nativeThreadId, turns[1]!.nativeThreadId);
          const latestRun = projection.runs.at(-1)!;
          assert.equal(
            projection.attempts.find((attempt) => attempt.id === latestRun.activeAttemptId)!
              .nativeThreadId,
            turns[1]!.nativeThreadId,
          );
          const context =
            scenario.nativeInjection === true
              ? yield* encodeJson(yield* Ref.get(injectedHistory))
              : turns[1]!.text;
          assert.include(context, "Original request with constraints");
          assert.include(context, "Original partial work");
          assert.include(context, "New source constraint");
          assert.include(turns[1]!.text, current);
          assert.deepEqual(turns[1]!.attachments, screenshots);
          const historyBeforeFollowup = yield* Ref.get(injectedHistory);
          yield* dispatch(5, "Continue after automatic recovery", CLAUDE_MODEL_SELECTION);
          yield* wait(5);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
            "completed",
          );
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "Continue after automatic recovery",
          );
          assert.deepEqual(yield* Ref.get(injectedHistory), historyBeforeFollowup);
          if (scenario.exhaustedTarget === "estimate") {
            yield* dispatch(6, "Another source turn", CODEX_MODEL_SELECTION);
            yield* wait(6);
            yield* dispatch(7, "Return after recovery", CLAUDE_MODEL_SELECTION);
            yield* wait(7);
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
            assert.equal(yield* Ref.get(generation), 2);
          }
          return;
        }
        if (scenario.priorImages !== undefined) {
          const handoff = projection.contextHandoffs.at(-1)!;
          const context =
            scenario.nativeInjection === true
              ? yield* encodeJson(yield* Ref.get(injectedHistory))
              : (yield* Ref.get(capturedTurns)).at(-1)!.text;
          const shouldFit = scenario.priorImages !== "unsent";
          const sourceText =
            `${replaceNative ? "Another" : "New"} source constraint ` + "q".repeat(9_000);
          const sourceItem = projection.turnItems.find(
            (item) => item.type === "user_message" && item.text === sourceText,
          )!;
          assert.isDefined(sourceItem);
          if (shouldFit) {
            assert.include(context, sourceText);
            assert.include(
              projection.contextHandoffs
                .filter((record) => record.targetRunId === projection.runs.at(-1)!.id)
                .flatMap((record) => record.delivery?.itemIds ?? []),
              sourceItem.id,
            );
          } else {
            assert.notInclude(context, "q".repeat(9_000));
            assert.isAbove(handoff.delivery!.omittedItemIds!.length, 0);
            // The carried-forward unsent screenshot is budgeted once (not double-counted),
            // leaving room for a bounded excerpt of sourceText on the resumed turn.
            assert.deepEqual((yield* Ref.get(capturedTurns)).at(-1)!.attachments, [screenshot]);
            assert.include(context, "New source constraint ");
            assert.include(context, "[Middle of historical item omitted.]");
            assert.include(
              projection.contextHandoffs
                .filter((record) => record.targetRunId === projection.runs.at(-1)!.id)
                .flatMap((record) => record.delivery?.omittedItemIds ?? []),
              sourceItem.id,
            );
          }
          const latestRun = projection.runs.at(-1)!;
          const latestAttempt = projection.attempts.find(
            (attempt) => attempt.id === latestRun.activeAttemptId,
          )!;
          const target = projection.providerThreads.find(
            (thread) => thread.id === latestAttempt.providerThreadId,
          )!;
          assert.equal(latestAttempt.nativeThreadId, target.nativeThreadRef!.nativeId);
          if (replaceNative) assert.equal(yield* Ref.get(generation), 2);
          return;
        }
        const handoff = projection.contextHandoffs.at(-1)!;
        if (scenario.screenshots !== undefined) {
          assert.deepEqual((yield* Ref.get(capturedTurns)).at(-1)!.attachments, screenshots);
        }
        if (scenario.legacyCompact === true) {
          const { history: _history, ...legacyHandoff } = handoff;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("legacy-handoff-shape"),
                type: "context-handoff.updated",
                threadId,
                runId: handoff.targetRunId,
                occurredAt: yield* DateTime.now,
                payload: legacyHandoff,
              },
            ],
          });
          assert.isUndefined(handoff.delivery);
          yield* dispatch(3, "Continue after compact", CLAUDE_MODEL_SELECTION);
          yield* wait(3);
          assert.include(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "Original request with constraints",
          );
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).contextHandoffs.at(-1)?.delivery
              ?.status,
            "inline",
          );
        } else if (
          scenario.deliveryWriteFailure === true ||
          (scenario.screenshots !== undefined && scenario.nativeInjection !== true)
        ) {
          assert.equal(
            handoff.delivery?.status,
            scenario.screenshots !== undefined ? "inline" : "pending",
          );
          assert.include(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "Original request with constraints",
          );
        } else {
          assert.equal(handoff.delivery?.status, "injected");
          assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.text, current);
          assert.include(
            yield* encodeJson(yield* Ref.get(injectedHistory)),
            "Original request with constraints",
          );
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `handoff-${scenario.name}`,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            layerRegistry,
            { runEffectWorker: !retriesTurnStart },
          ),
        ),
      );
    }),
  );
  it.effect.each([
    "turn-start",
    "injection",
    "large-missed-request",
    "exhausted-target-retry",
  ] as const)(
    "recovers %s failure without duplicating history in the same native thread",
    (failure) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`handoff-retry-${failure}`, {}, { initGit: false });
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const failOnce = yield* Ref.make(true);
        const generation = yield* Ref.make(0);
        const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "Original partial work" },
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            injectedHistory,
            nativeThreadGeneration: generation,
            getModelContextWindow: () => 32_000,
            ...(failure !== "injection"
              ? { failStartOnce: failOnce }
              : { failInjectionOnce: failOnce }),
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = (ordinal: number, text: string, selection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`retry:${ordinal}`),
              threadId,
              messageId: MessageId.make(`retry:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "start_immediately" },
            });
          const wait = (ordinal: number, status: "failed" | "completed") =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
              Effect.andThen(
                Effect.gen(function* () {
                  assert.equal(
                    (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
                    status,
                  );
                }),
              ),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("retry:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Handoff retry",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* dispatch(1, "Original request with constraints", CODEX_MODEL_SELECTION);
          yield* wait(1, "completed");
          yield* dispatch(
            2,
            failure === "large-missed-request" ? "x".repeat(7_000) : "First target request",
            CLAUDE_MODEL_SELECTION,
          );
          yield* wait(2, "failed");
          const failed = yield* orchestrator.getThreadProjection(threadId);
          const failedHandoff = failed.contextHandoffs.at(-1)!;
          assert.equal(
            failedHandoff.delivery?.status,
            failure !== "injection" ? "injected" : "pending",
          );
          const historyBeforeRetry = (yield* Ref.get(injectedHistory)).length;
          if (failure === "exhausted-target-retry") {
            const target = failed.providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("exhausted-retry-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 30_000, maxTokens: 32_000 } },
                },
              ],
            });
          }
          const retryText =
            failure === "large-missed-request" ? "y".repeat(10_000) : "Retry target request";
          yield* dispatch(3, retryText, CLAUDE_MODEL_SELECTION);
          yield* wait(3, "completed");
          const retried = yield* orchestrator.getThreadProjection(threadId);
          const lastTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
          assert.equal(lastTurn.text, retryText);
          if (failure !== "injection" && failure !== "exhausted-target-retry") {
            const delta = yield* encodeJson(
              (yield* Ref.get(injectedHistory)).slice(historyBeforeRetry),
            );
            if (failure === "large-missed-request") {
              assert.include(delta, "1 excerpts; omitted 0 items");
              assert.include(delta, "[Middle of historical item omitted.]");
              assert.notInclude(delta, "x".repeat(7_000));
              const missedRequest = retried.turnItems.find(
                (item) => item.type === "user_message" && item.text === "x".repeat(7_000),
              )!;
              const delivery = retried.contextHandoffs.at(-1)!.delivery!;
              assert.include(delivery.omittedItemIds ?? [], missedRequest.id);
              assert.include(delivery.itemIds, missedRequest.id);
            } else assert.include(delta, "First target request");
            assert.notInclude(delta, "Original request with constraints");
            assert.notInclude(delta, "Original partial work");
            assert.equal(yield* Ref.get(generation), 1);
          } else {
            assert.equal(yield* Ref.get(generation), 2);
            assert.notEqual(
              retried.contextHandoffs.at(-1)?.delivery?.nativeThreadId,
              failedHandoff.delivery?.nativeThreadId,
            );
            const newHistory = yield* encodeJson(
              (yield* Ref.get(injectedHistory)).slice(historyBeforeRetry),
            );
            assert.include(newHistory, "Original request with constraints");
            assert.include(newHistory, "Original partial work");
            assert.notInclude(newHistory, "Retry target request");
          }
          const beforeFollowup = yield* Ref.get(injectedHistory);
          const followup = "z".repeat(6_000);
          yield* dispatch(4, followup, CLAUDE_MODEL_SELECTION);
          yield* wait(4, "completed");
          assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.text, followup);
          assert.deepEqual(yield* Ref.get(injectedHistory), beforeFollowup);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).contextHandoffs.length,
            retried.contextHandoffs.length,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `handoff-retry-${failure}`,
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

  it.effect("keeps a native session whose stored prose is far below an unreported window", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("handoff-estimate-headroom", {}, { initGit: false });
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const generation = yield* Ref.make(0);
      // About 112 KB of ordinary English is about 25k tokens: a quarter of a 128k window.
      const prose = "The quick brown fox jumps over the lazy dog. ".repeat(2_500);
      const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 2: "Source work" },
          capturedTurns,
        }),
        // No window and no usage, like an ACP registry agent that sends no usage_update.
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 1: prose },
          capturedTurns,
          nativeThreadGeneration: generation,
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const dispatch = (ordinal: number, text: string, selection: ModelSelection) =>
          orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`headroom:${ordinal}`),
              threadId,
              messageId: MessageId.make(`headroom:${ordinal}`),
              text,
              modelSelection: selection,
            }),
          );
        const wait = (ordinal: number) =>
          orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === ordinal &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
            Effect.andThen(worker.drain()),
          );
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make("headroom:create"),
            threadId,
            projectId,
            title: "Handoff estimate headroom",
            modelSelection: CLAUDE_MODEL_SELECTION,
          }),
        );
        yield* dispatch(1, "Write the long report", CLAUDE_MODEL_SELECTION);
        yield* wait(1);
        yield* dispatch(2, "Continue elsewhere", CODEX_MODEL_SELECTION);
        yield* wait(2);
        yield* dispatch(3, "Back to the first provider", CLAUDE_MODEL_SELECTION);
        yield* wait(3);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
          "completed",
        );
        // A second generation means Hobotnica discarded the native session as full.
        assert.equal(yield* Ref.get(generation), 1);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "handoff-estimate-headroom",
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
    "live",
    "legacy",
    "raw-error",
    "other-error",
    "repaired-native",
    "background",
  ] as const)("recovers invalid encrypted Codex history on the next prompt: %s", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("codex-rejected-history", {}, { initGit: false });
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const generation = yield* Ref.make(0);
        const rejectedNativeThreads = yield* Ref.make<ReadonlySet<string>>(new Set());
        const pendingBackgroundWork = yield* Ref.make(false);
        const code =
          scenario === "raw-error"
            ? "other"
            : scenario === "other-error"
              ? "serverOverloaded"
              : "invalid_encrypted_content";
        const registry = ProviderAdapterRegistryTestkit.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            capturedTurns,
            injectedHistory,
            nativeThreadGeneration: generation,
            rejectedNativeThreads,
            pendingBackgroundWork,
            subagentOnlyBackgroundWork: true,
            failedRunOrdinals: new Set([2]),
            failure: makeProviderFailure({
              code,
              message:
                scenario === "raw-error"
                  ? JSON.stringify({
                      error: {
                        code: "invalid_encrypted_content",
                        message: "Encrypted content could not be verified",
                      },
                    })
                  : "Encrypted content could not be verified",
              class: "provider_error",
            }),
            responseByRunOrdinal: { 1: "BASELINE_OK", 3: "RECOVERY_OK", 4: "FOLLOWUP_OK" },
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = Effect.fn("rejectedHistory.dispatch")(function* (
            ordinal: number,
            text: string,
          ) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`rejected:${ordinal}`),
              threadId,
              messageId: MessageId.make(`rejected:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            if (scenario === "background") yield* drainThroughRetries();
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
            return yield* orchestrator.getThreadProjection(threadId);
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("rejected:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Rejected Codex history",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          assert.equal(
            (yield* dispatch(1, "Reply BASELINE_OK; remember the constraint")).runs.at(-1)?.status,
            "completed",
          );
          const failed = yield* dispatch(2, "Continue using encrypted history");
          assert.equal(failed.runs.at(-1)?.status, "failed");
          assert.isTrue(
            failed.turnItems.some((item) => item.type === "error" && item.failure.code === code),
          );
          if (scenario === "legacy") {
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("rejected:detach"),
              threadId,
              providerSessionId: failed.providerThreads[0]!.providerSessionId!,
            });
            yield* worker.drain();
          }
          if (scenario === "legacy") {
            yield* (yield* EventSink.EventSinkV2).write({
              events: failed.attempts.map(
                ({ nativeThreadId: _nativeThreadId, ...attempt }, index) => ({
                  id: EventId.make(`rejected:legacy:${index}`),
                  type: "run-attempt.updated" as const,
                  threadId,
                  occurredAt: failed.thread.createdAt,
                  payload: attempt,
                }),
              ),
            });
          }
          if (scenario === "repaired-native") {
            const providerThread = failed.providerThreads[0]!;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("rejected:repaired-native"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: failed.thread.createdAt,
                  payload: {
                    ...providerThread,
                    nativeThreadRef: {
                      ...providerThread.nativeThreadRef!,
                      nativeId: "already-repaired",
                    },
                  },
                },
              ],
            });
          }
          if (scenario === "background") yield* Ref.set(pendingBackgroundWork, true);
          const recovered = yield* dispatch(3, "huh");
          if (scenario === "repaired-native") {
            assert.equal(recovered.runs.at(-1)?.status, "completed");
            assert.equal(yield* Ref.get(generation), 1);
            assert.lengthOf(recovered.contextHandoffs, 0);
            return;
          }
          if (scenario === "other-error" || scenario === "background") {
            assert.equal(recovered.runs.at(-1)?.status, "failed");
            assert.equal(yield* Ref.get(generation), 1);
            assert.lengthOf(yield* Ref.get(capturedTurns), scenario === "background" ? 2 : 3);
            if (scenario === "background") {
              yield* Ref.set(pendingBackgroundWork, false);
              assert.equal(
                (yield* dispatch(4, "Continue after the worker finished")).runs.at(-1)?.status,
                "completed",
              );
              assert.equal(yield* Ref.get(generation), 2);
            }
            return;
          }
          assert.equal(recovered.runs.at(-1)?.status, "completed");
          assert.equal(yield* Ref.get(generation), 2);
          const turns = yield* Ref.get(capturedTurns);
          assert.lengthOf(turns, 3);
          assert.equal(turns[2]!.text, "huh");
          assert.notEqual(turns[2]!.nativeThreadId, turns[1]!.nativeThreadId);
          assert.equal(turns[2]!.providerThreadId, turns[1]!.providerThreadId);
          const history = yield* encodeJson(yield* Ref.get(injectedHistory));
          assert.include(history, "remember the constraint");
          assert.include(history, "BASELINE_OK");
          assert.notInclude(history, '"encrypted_content"');
          assert.notInclude(history, "huh");
          assert.isTrue(
            recovered.turnItems.some(
              (item) => item.type === "assistant_message" && item.text === "RECOVERY_OK",
            ),
          );
          const next = yield* dispatch(4, "ok");
          assert.equal(next.runs.at(-1)?.status, "completed");
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal(
            (yield* Ref.get(capturedTurns))[3]!.nativeThreadId,
            turns[2]!.nativeThreadId,
          );
          assert.equal(yield* encodeJson(yield* Ref.get(injectedHistory)), history);
          assert.equal(next.contextHandoffs.length, recovered.contextHandoffs.length);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "codex-rejected-history",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              registry,
              { runEffectWorker: scenario !== "background" },
            ),
          ),
        );
      }),
    ),
  );

  it.effect.each(["native", "legacy"] as const)(
    "starts a replacement native thread as new after the resume fallback with %s attempts",
    (attempts) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(
          "resume-fallback-native-turns",
          {},
          { initGit: false },
        );
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const failResumeOnce = yield* Ref.make(false);
        const generation = yield* Ref.make(0);
        const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
            nativeThreadGeneration: generation,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const runToCompletion = Effect.fn("runToCompletion")(function* (ordinal: number) {
            yield* orchestrator.dispatch(
              commands.messageDispatch({
                commandId: CommandId.make(`resume-fallback:${ordinal}`),
                threadId,
                messageId: MessageId.make(`resume-fallback:${ordinal}`),
                text: `Request ${ordinal}`,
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
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
          });
          yield* orchestrator.dispatch(
            commands.threadCreate({
              commandId: CommandId.make("resume-fallback:create"),
              threadId,
              projectId,
              title: "Resume fallback",
              modelSelection: CLAUDE_MODEL_SELECTION,
            }),
          );
          yield* runToCompletion(1);
          const providerThread = (yield* orchestrator.getThreadProjection(
            threadId,
          )).providerThreads.at(0);
          if (providerThread === undefined || providerThread.providerSessionId === null) {
            return yield* Effect.die("Expected a provider session after the first turn.");
          }
          yield* orchestrator.dispatch({
            type: "provider-session.detach",
            commandId: CommandId.make("resume-fallback:detach"),
            threadId,
            providerSessionId: providerThread.providerSessionId,
          });
          yield* worker.drain();
          if (attempts === "legacy") {
            const existing = yield* orchestrator.getThreadProjection(threadId);
            yield* (yield* EventSink.EventSinkV2).write({
              events: existing.attempts.map(
                ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                  id: EventId.make(`resume-fallback-legacy-attempt:${index}`),
                  type: "run-attempt.updated" as const,
                  threadId,
                  occurredAt: existing.thread.createdAt,
                  payload: legacy,
                }),
              ),
            });
          }
          yield* Ref.set(failResumeOnce, true);
          yield* runToCompletion(2);
          yield* runToCompletion(3);

          const turns = yield* Ref.get(capturedTurns);
          assert.equal(turns.length, 3);
          assert.equal(yield* Ref.get(generation), 2);
          assert.notEqual(turns[1]?.nativeThreadId, turns[0]?.nativeThreadId);
          assert.isAbove(turns[1]?.providerTurnOrdinal ?? 0, 1);
          assert.isFalse(turns[1]?.nativeThreadHasTurns);
          assert.equal(turns[2]?.nativeThreadId, turns[1]?.nativeThreadId);
          assert.isTrue(turns[2]?.nativeThreadHasTurns);

          const projection = yield* orchestrator.getThreadProjection(threadId);
          const run2 = projection.runs[1]!;
          const handoff = projection.contextHandoffs.find(
            (candidate) => candidate.targetRunId === run2.id,
          );
          assert.deepEqual(
            projection.turnItems
              .filter((item) => item.runId === run2.id)
              .toSorted((left, right) => left.ordinal - right.ordinal)
              .slice(0, 2)
              .map((item) => (item.type === "handoff" ? item.contextHandoffId : item.type)),
            [handoff?.id, "user_message"],
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "resume-fallback-native-turns",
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

  it.effect(
    "opens a fresh native session with the kept transcript after its native handle is dropped",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("dropped-native-handle", {}, { initGit: false });
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const generation = yield* Ref.make(0);
        const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            nativeThreadGeneration: generation,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const runToCompletion = Effect.fn("runToCompletion")(function* (ordinal: number) {
            yield* orchestrator.dispatch(
              commands.messageDispatch({
                commandId: CommandId.make(`dropped-native:${ordinal}`),
                threadId,
                messageId: MessageId.make(`dropped-native:${ordinal}`),
                text: `Request ${ordinal}`,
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
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
          });
          yield* orchestrator.dispatch(
            commands.threadCreate({
              commandId: CommandId.make("dropped-native:create"),
              threadId,
              projectId,
              title: "Dropped native handle",
              modelSelection: CLAUDE_MODEL_SELECTION,
            }),
          );
          yield* runToCompletion(1);
          const providerThread = (yield* orchestrator.getThreadProjection(
            threadId,
          )).providerThreads.at(0);
          if (providerThread === undefined || providerThread.providerSessionId === null) {
            return yield* Effect.die("Expected a provider session after the first turn.");
          }
          yield* orchestrator.dispatch({
            type: "provider-session.detach",
            commandId: CommandId.make("dropped-native:detach"),
            threadId,
            providerSessionId: providerThread.providerSessionId,
          });
          yield* worker.drain();
          // Migration 015 drops the handle of a session an interrupted rewind may have truncated.
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              testEvents.providerThreadUpdated({
                id: "dropped-native:reset",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...providerThread, nativeThreadRef: null },
              }),
            ],
          });
          yield* runToCompletion(2);

          const turns = yield* Ref.get(capturedTurns);
          assert.equal(turns.length, 2);
          assert.notEqual(turns[1]?.nativeThreadId, turns[0]?.nativeThreadId);
          assert.isFalse(turns[1]?.nativeThreadHasTurns);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const run2 = projection.runs[1]!;
          const handoff = projection.contextHandoffs.find(
            (candidate) => candidate.targetRunId === run2.id,
          );
          assert.equal(handoff?.strategy, "full_thread_summary");
          assert.deepEqual(handoff?.coveredRunOrdinals, { from: 1, to: 1 });
          assert.include(
            handoff?.history?.messages.map((message) => message.text).join("\n") ?? "",
            "Request 1",
          );
          assert.deepEqual(
            projection.turnItems
              .filter((item) => item.runId === run2.id)
              .toSorted((left, right) => left.ordinal - right.ordinal)
              .slice(0, 2)
              .map((item) => (item.type === "handoff" ? item.contextHandoffId : item.type)),
            [handoff?.id, "user_message"],
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "dropped-native-handle",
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
});
