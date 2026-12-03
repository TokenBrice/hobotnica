import type {
  OrchestrationV2ContextHandoff,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL } from "../Adapters/ClaudeAdapterV2.failures.ts";
import { CLAUDE_PROVIDER } from "../Adapters/claudeIdentity.ts";
import type * as EventSink from "../EventSink.ts";
import * as ContextHandoffService from "../ContextHandoffService.ts";
import { deliverContextHandoffs, withInlineContext } from "../ContextHandoffDelivery.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProjectionStore from "../ProjectionStore.ts";
import type { makeAttempt, TurnStartProjection } from "./attempt.ts";
import type { HandoffHistory } from "./handoffHistory.ts";

const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isProviderAdapterTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);
/**
 * Claude refuses these before it reads the prompt: replacing a process running background work,
 * launch arguments whose appended system prompt or settings cannot be read, or MCP registration
 * that never answers while the query opens. A query that ends before the turn attaches (such as a
 * rejected resume point) never received the prompt either.
 */
const PROMPT_REFUSAL_TAGS = [
  "ClaudeBackgroundWorkBlocksQueryReplacementError",
  "ClaudeAppendSystemPromptFileError",
  "ClaudeAppendSystemPromptMissingValueError",
  "ClaudeSettingsLaunchArgError",
  "ClaudeMcpRegistrationTimeoutError",
] as const;

const refusedBeforePrompt = (error: unknown): boolean =>
  PROMPT_REFUSAL_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (isProviderAdapterTurnStartError(error) && error.refusedBeforePrompt === true) ||
  (isProviderAdapterProtocolError(error) &&
    error.driver === CLAUDE_PROVIDER &&
    error.detail === CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL) ||
  (Predicate.hasProperty(error, "cause") && refusedBeforePrompt(error.cause));
const RESUME_PROMPT = "Continue where you left off.";

const makeDeliverySession = (
  session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  startWithHandoffs: (
    input: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0],
    compact?: boolean,
  ) => ReturnType<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>,
) => {
  let deliver: typeof startWithHandoffs | undefined = startWithHandoffs;
  const start = (
    input: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0],
    compact = false,
  ) =>
    Effect.suspend(() => {
      if (deliver !== undefined) return deliver(input, compact);
      return compact && session.compactThread !== undefined
        ? session.compactThread(input)
        : session.startTurn(input);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          deliver = undefined;
        }),
      ),
    );
  return {
    ...session,
    startTurn: (input: Parameters<typeof session.startTurn>[0]) => start(input),
    // Pending context can prompt a resume, so even a session without native resume takes one.
    resumeTurn: (input: ProviderAdapter.ProviderAdapterV2ResumeTurnInput) =>
      session.resumeTurn === undefined && deliver === undefined
        ? Effect.fail(
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: session.driver,
              threadId: input.threadId,
              providerThreadId: input.providerThread.id,
              runId: input.runId,
              cause: new ProviderAdapter.ProviderResumeUnsupportedError({
                driver: session.driver,
                providerThreadId: input.providerThread.id,
              }),
            }),
          )
        : start(ProviderAdapter.resumeTurnInput(input)),
    ...(session.compactThread === undefined
      ? {}
      : {
          compactThread: (input: Parameters<typeof session.startTurn>[0]) => start(input, true),
        }),
  };
};

export const deliverHandoffs = Effect.fnUntraced(function* ({
  eventSink,
  contextHandoffService,
  idAllocator,
  projectionStore,
  thread,
  run,
  attempt,
  providerThread,
  delegatedTransfer,
  previousDelegatedHandoff,
  sideChatHandoff,
  providerSessionId,
  isCurrentAttemptInStatus,
  session,
  effectiveHandoffs,
  history,
  handoffContext,
  retryHandoff,
  carriesPendingContext,
  runningProviderThread,
  runningAttempt,
}: {
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly contextHandoffService: ContextHandoffService.ContextHandoffServiceV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly thread: TurnStartProjection["thread"];
  readonly run: OrchestrationV2Run;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly delegatedTransfer: ReturnType<typeof ContextHandoffService.pendingDelegatedFork>;
  readonly previousDelegatedHandoff: OrchestrationV2ContextHandoff | undefined;
  readonly sideChatHandoff: OrchestrationV2ContextHandoff | undefined;
  readonly providerSessionId: NonNullable<OrchestrationV2ProviderThread["providerSessionId"]>;
  readonly isCurrentAttemptInStatus: ReturnType<
    ReturnType<typeof makeAttempt>["makeRunControls"]
  >["isCurrentAttemptInStatus"];
  readonly session: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly effectiveHandoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
  readonly history: Pick<
    HandoffHistory,
    | "slashCommand"
    | "rosterHint"
    | "userText"
    | "noteContinuation"
    | "restartNote"
    | "handoffContextForThread"
  >;
  readonly handoffContext: Pick<
    ReturnType<HandoffHistory["handoffContextForThread"]>,
    "deliveredItemIds" | "budget"
  >;
  readonly retryHandoff: Effect.Success<ReturnType<HandoffHistory["prepareRetryHandoff"]>>;
  readonly carriesPendingContext: boolean;
  readonly runningProviderThread: OrchestrationV2ProviderThread;
  readonly runningAttempt: OrchestrationV2RunAttempt;
}) {
  const {
    slashCommand,
    rosterHint,
    userText,
    noteContinuation,
    restartNote,
    handoffContextForThread,
  } = history;
  const { deliveredItemIds, budget } = handoffContext;

  const persistHandoff = Effect.fn("ProviderTurnStartService.persist")(function* (
    handoff: OrchestrationV2ContextHandoff,
  ) {
    const updatedAt = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: yield* idAllocator.allocate.event({
            threadId: thread.id,
          }),
          type: "context-handoff.updated",
          threadId: thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: updatedAt,
          payload: { ...handoff, updatedAt },
        },
      ],
    });
  });
  const prepareDelegatedHandoff = Effect.fn("ProviderTurnStartService.prepareDelegatedHandoff")(
    function* () {
      const { items, coveredRunOrdinals, sourceThreadIds, revision } =
        yield* projectionStore.getDelegatedForkHistory(thread);
      const handoff =
        delegatedTransfer === undefined || items.length === 0
          ? undefined
          : yield* contextHandoffService.prepareProviderHandoff({
              threadId: thread.id,
              targetRunId: run.id,
              transferId: delegatedTransfer.id,
              fromProviderThreadIds: [],
              toProviderThreadId: runningProviderThread.id,
              fromProviderInstanceId:
                delegatedTransfer.sourceProviderInstanceId ?? run.providerInstanceId,
              toProviderInstanceId: run.providerInstanceId,
              coveredRunOrdinals,
              strategy: "full_thread_summary",
              items,
              createdAt: yield* DateTime.now,
            });
      return { sourceThreadIds, revision, handoff };
    },
  );
  const consumeDelegatedTransfer = Effect.fn("ProviderTurnStartService.consumeDelegatedTransfer")(
    function* (handoff: OrchestrationV2ContextHandoff | undefined) {
      if (delegatedTransfer === undefined) return;
      const updatedAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
            type: "context-transfer.updated",
            threadId: run.threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: updatedAt,
            payload: {
              ...delegatedTransfer,
              targetRunId: run.id,
              targetProviderInstanceId: run.providerInstanceId,
              status: "consumed",
              resolution:
                handoff === undefined
                  ? null
                  : {
                      strategy: "portable_context",
                      contextHandoffId: handoff.id,
                    },
              error: handoff === undefined ? ContextHandoffService.DELEGATED_FORK_EMPTY : null,
              updatedAt,
              consumedAt: updatedAt,
            },
          },
        ],
      });
    },
  );
  let inlineDeliveredHandoffs: ReadonlyArray<OrchestrationV2ContextHandoff> = [];
  let promptDroppedOnTerminal = false;
  const inlineDeliveryLock = yield* Semaphore.make(1);
  const retryHandoffIds = new Set(retryHandoff.handoffs.map((handoff) => handoff.id));
  const submitWithHandoffs = Effect.fn("ProviderTurnStartService.submitWithHandoffs")(
    function* (
      turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      compact: boolean,
      sendDelegatedContext: boolean,
      delegatedHandoff?: OrchestrationV2ContextHandoff,
      submit: typeof session.startTurn = compact ? session.compactThread! : session.startTurn,
    ) {
      const targetThread = turnInput.providerThread;
      const contextBudget =
        targetThread === runningProviderThread
          ? budget
          : handoffContextForThread(targetThread).budget;
      const missedAttachments =
        compact || slashCommand
          ? []
          : retryHandoff.attachments.filter(
              (missed) =>
                !turnInput.message.attachments.some((current) => current.id === missed.id),
            );
      if (!(yield* isCurrentAttemptInStatus("running"))) return;
      // Record inline handoffs before startTurn so an immediate dropped terminal can restore them.
      const delivery = yield* deliverContextHandoffs({
        handoffs: [
          ...(delegatedHandoff === undefined ? [] : [delegatedHandoff]),
          ...effectiveHandoffs,
          ...retryHandoff.handoffs,
        ],
        deferInline: compact || slashCommand,
        inlineContext: sideChatHandoff?.summaryText ?? "",
        providerThread: targetThread,
        budget: contextBudget([...turnInput.message.attachments, ...missedAttachments]),
        alreadyDeliveredItemIds:
          targetThread === runningProviderThread ? deliveredItemIds : new Set(),
        ...(session.injectHistory === undefined
          ? {}
          : {
              inject: (history: ProviderAdapter.ProviderAdapterV2HistoricalContext) =>
                session.injectHistory!({
                  providerThread: targetThread,
                  ...history,
                }),
            }),
        persist: persistHandoff,
      });
      const sideChatContext = delivery.inlineContext;
      if (!(yield* isCurrentAttemptInStatus("running"))) return;
      // Like history, the side chat context waits for a turn that sends a prompt.
      inlineDeliveredHandoffs = [
        ...delivery.inlineHandoffs.map((handoff) =>
          retryHandoffIds.has(handoff.id) ? { ...handoff, status: "superseded" as const } : handoff,
        ),
        ...(sideChatContext === "" || sideChatHandoff === undefined ? [] : [sideChatHandoff]),
      ];
      const context = [delivery.context, sideChatContext, restartNote]
        .filter((part) => part !== "")
        .join("\n\n");
      const { restartContinuationOfRunId: _resumedRunId, ...promptedInput } = turnInput;
      const startInput = noteContinuation ? promptedInput : turnInput;
      const { resume: _resume, ...contextInput } = startInput;
      const { message: resumeMessage, resume: _resumeIntent, ...resumeInput } = startInput;
      // Like pending history, pending images need a prompt; native resume carries none.
      const prompted = context !== "" || missedAttachments.length > 0;
      // A resume that must be prompted still needs a request, or the agent has nothing to do.
      const requestText =
        turnInput.resume && prompted && userText === "" ? RESUME_PROMPT : userText;
      const prompt = slashCommand ? userText : withInlineContext(context, requestText);
      const inlineContextLength = prompt.length - requestText.length;
      const text = prompt + rosterHint;
      const operation =
        turnInput.resume && !prompted
          ? (session.resumeTurn?.({ ...resumeInput, messageId: resumeMessage.messageId }) ??
            Effect.fail(
              new ProviderAdapter.ProviderResumeUnsupportedError({
                driver: session.driver,
                providerThreadId: providerThread.id,
              }),
            ))
          : submit({
              ...(prompted ? contextInput : startInput),
              message: {
                ...turnInput.message,
                text,
                ...(missedAttachments.length === 0
                  ? {}
                  : { attachments: [...missedAttachments, ...turnInput.message.attachments] }),
              },
              ...(inlineContextLength === 0 ? {} : { inlineContextLength }),
            });
      yield* operation.pipe(
        // Clear pending handoff markers for refused prompts so the next turn retains the native session.
        Effect.tapError((error) =>
          refusedBeforePrompt(error)
            ? delivery.unsent.pipe(
                Effect.catchCause(() =>
                  Effect.logWarning("Failed to restore unsent context handoffs", {
                    runId: run.id,
                  }),
                ),
              )
            : Effect.void,
        ),
      );
      // Serialize acceptance writes against dropped-terminal restoration so neither overwrites the other.
      yield* inlineDeliveryLock.withPermits(1)(
        Effect.gen(function* () {
          if (promptDroppedOnTerminal) return;
          // After provider acceptance, failed delivery bookkeeping must not stop live ingestion.
          const nativeThreadId = targetThread.nativeThreadRef?.nativeId;
          yield* Effect.forEach(
            [
              sendDelegatedContext
                ? delivery.delivered.pipe(
                    Effect.andThen(consumeDelegatedTransfer(delegatedHandoff)),
                  )
                : delivery.delivered,
              ...(sideChatContext === "" || sideChatHandoff === undefined || nativeThreadId == null
                ? []
                : [
                    persistHandoff({
                      ...sideChatHandoff,
                      toProviderThreadId: targetThread.id,
                      delivery: { nativeThreadId, status: "inline" as const, itemIds: [] },
                    }),
                  ]),
            ],
            (record) =>
              record.pipe(
                Effect.catchCause(() =>
                  Effect.logWarning("Failed to record accepted context handoff delivery", {
                    runId: run.id,
                    deliveryStatus: "pending",
                  }),
                ),
              ),
            { discard: true },
          );
        }),
      );
    },
    Effect.mapError((cause) =>
      cause._tag === "ProviderAdapterTurnStartError"
        ? cause
        : new ProviderAdapter.ProviderAdapterTurnStartError({
            driver: session.driver,
            threadId: thread.id,
            providerThreadId: providerThread.id,
            runId: run.id,
            cause,
          }),
    ),
  );
  const startWithHandoffs = Effect.fn("ProviderTurnStartService.startWithHandoffs")(
    function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput, compact: boolean = false) {
      if (delegatedTransfer === undefined || compact || slashCommand)
        return yield* submitWithHandoffs(turnInput, compact, false);
      if (!(yield* isCurrentAttemptInStatus("running"))) return;
      let prepared = yield* prepareDelegatedHandoff();
      const isCurrent = () =>
        projectionStore
          .getDelegatedHistoryRevision(run.threadId, prepared.sourceThreadIds)
          .pipe(Effect.map((revision) => revision === prepared.revision));
      const supersede = (handoff: OrchestrationV2ContextHandoff | undefined) => {
        if (handoff === undefined) return Effect.void;
        const { history: _history, delivery: _delivery, ...stale } = handoff;
        return persistHandoff({ ...stale, summaryText: "", status: "superseded" });
      };
      const retryDelegatedTurn: NonNullable<
        ProviderAdapter.ProviderAdapterV2TurnInput["retryDelegatedTurn"]
      > = (retry, submit) =>
        eventSink
          .withDelegatedHistoryFence(
            Effect.gen(function* () {
              if (!(yield* isCurrentAttemptInStatus("running")))
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: session.driver,
                  detail: "The delegated attempt no longer owns the run.",
                });
              if (yield* isCurrent()) return yield* submit(retry, false);
              const replacement = yield* session.ensureThread({
                threadId: run.threadId,
                title: thread.title,
                modelSelection: retry.modelSelection,
                runtimePolicy: retry.runtimePolicy,
                providerSessionId,
                existingProviderThread: { ...retry.providerThread, nativeThreadRef: null },
                forceNewNativeThread: true,
              });
              const nativeThreadId = replacement.nativeThreadRef?.nativeId;
              if (
                nativeThreadId == null ||
                nativeThreadId === retry.providerThread.nativeThreadRef?.nativeId
              )
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: session.driver,
                  detail: "The provider did not replace the delegated native session.",
                });
              const updatedAt = yield* DateTime.now;
              const fresh = {
                ...retry.providerThread,
                nativeThreadRef: replacement.nativeThreadRef,
                contextUsage: null,
                updatedAt,
              };
              const replaced = yield* eventSink.writeIfRunCurrent({
                threadId: run.threadId,
                runId: run.id,
                activeAttemptId: attempt.id,
                expectedStatus: "running",
                events: [
                  {
                    id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
                    type: "provider-thread.updated",
                    threadId: run.threadId,
                    occurredAt: updatedAt,
                    payload: fresh,
                  },
                  {
                    id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
                    type: "run-attempt.updated",
                    threadId: run.threadId,
                    runId: run.id,
                    occurredAt: updatedAt,
                    payload: { ...runningAttempt, nativeThreadId },
                  },
                ],
              });
              if (!replaced.committed)
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: session.driver,
                  detail: "The delegated attempt lost ownership during session replacement.",
                });
              yield* supersede(prepared.handoff);
              prepared = yield* prepareDelegatedHandoff();
              const { inlineContextLength: _inlineContextLength, ...freshInput } = retry;
              yield* submitWithHandoffs(
                { ...freshInput, message: turnInput.message, providerThread: fresh },
                false,
                true,
                prepared.handoff,
                (input) => submit(input, true),
              );
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: run.threadId,
                  providerThreadId: retry.providerThread.id,
                  runId: run.id,
                  cause,
                }),
            ),
          );
      yield* eventSink.withDelegatedHistoryFence(
        Effect.gen(function* () {
          if (!(yield* isCurrent())) prepared = yield* prepareDelegatedHandoff();
          yield* supersede(previousDelegatedHandoff);
          yield* submitWithHandoffs(
            prepared.handoff === undefined
              ? turnInput
              : { ...turnInput, delegatedCapacityRetry: true, retryDelegatedTurn },
            false,
            true,
            prepared.handoff,
          );
        }),
      );
    },
    Effect.mapError((cause) =>
      cause._tag === "ProviderAdapterTurnStartError"
        ? cause
        : new ProviderAdapter.ProviderAdapterTurnStartError({
            driver: session.driver,
            threadId: run.threadId,
            providerThreadId: providerThread.id,
            runId: run.id,
            cause,
          }),
    ),
  );
  const decoratedSession = carriesPendingContext
    ? makeDeliverySession(session, startWithHandoffs)
    : session;
  return {
    decoratedSession,
    loadDroppedInlineHandoffs: () =>
      inlineDeliveryLock.withPermits(1)(
        Effect.sync(() => {
          promptDroppedOnTerminal = true;
          return inlineDeliveredHandoffs;
        }),
      ),
  };
});
