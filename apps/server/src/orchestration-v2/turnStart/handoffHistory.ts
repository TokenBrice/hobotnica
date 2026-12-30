import type { makeMatchedRosterContext } from "../MatchedRosterContext.ts";
import { modelSelectionsEqual } from "@hobotnica/shared/model";
import { projectComposerContextForProvider } from "@hobotnica/shared/composerContextReferences";
import {
  withMessageSenderNote,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  isDeliveredProviderTurn,
  parseGoalCommand,
  type ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ContextHandoffService from "../ContextHandoffService.ts";
import { contextBoundaryOrdinal } from "../contextBoundary.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffBudget,
  DEFAULT_HANDOFF_BYTE_CAP,
  attachmentTokenAllowance,
  estimateTextTokens,
  contextUsageForHandoff,
  historicalMessage,
  latestNativeContextUsage,
} from "@hobotnica/provider-core/server/handoffBudget";
import { isSlashCommandMessage } from "../ContextHandoffDelivery.ts";
import { isProviderCommand, outputInstructions } from "../runOutput.ts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProjectionStore from "../ProjectionStore.ts";
import type { HandoffHistoryItem } from "../ProjectionStore.ts";
import {
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  cohortWasStopped,
  pendingStoppedDelegatedTasks,
  restartCancelledBackgroundWorkNote,
  stoppedDelegatedTasksNote,
  type BackgroundWorkLossCause,
} from "../RestartBackgroundNote.ts";
import { runRanAfter } from "@hobotnica/shared/orchestrationV2ThreadError";
import type { TurnStartProjection } from "./attempt.ts";

export function inferBackgroundWorkLossCause(input: {
  readonly projection: Pick<TurnStartProjection, "runs" | "providerSessions">;
  readonly providerThread: Pick<OrchestrationV2ProviderThread, "id" | "providerSessionId">;
  readonly run: Pick<
    OrchestrationV2Run,
    "id" | "ordinal" | "completedAt" | "userMessageId" | "providerThreadId"
  >;
  readonly compactionMessageIds: () => ReadonlySet<string>;
}): BackgroundWorkLossCause {
  const providerThreadId = input.run.providerThreadId;
  if (providerThreadId === null) return "server_restart";
  const sameThreadRuns = input.projection.runs.filter(
    (candidate) => candidate.providerThreadId === providerThreadId,
  );
  const latestSource = sameThreadRuns.reduce<OrchestrationV2Run | undefined>(
    (latest, source) =>
      (source.restartCancelledBackgroundWork?.length ?? 0) > 0 &&
      runRanAfter(input.run, source) &&
      (latest === undefined || runRanAfter(source, latest))
        ? source
        : latest,
    undefined,
  );
  if (latestSource === undefined) return "server_restart";
  // Server restart recovery never records lost background work on a failed run.
  if (latestSource.status === "failed") return "provider_exit";
  const session =
    input.providerThread.providerSessionId === null
      ? undefined
      : input.projection.providerSessions.find(
          (candidate) => candidate.id === input.providerThread.providerSessionId,
        );
  if (session?.status === "error") return "provider_exit";
  // A provider subprocess exit under a live server leaves the session ready instead of stopped,
  // unless an intervening compaction reopened the session after a server restart.
  if (
    session?.status === "ready" &&
    !sameThreadRuns.some(
      (candidate) =>
        candidate.id !== input.run.id &&
        runRanAfter(candidate, latestSource) &&
        runRanAfter(input.run, candidate) &&
        input.compactionMessageIds().has(candidate.userMessageId),
    )
  ) {
    return "provider_exit";
  }
  return "server_restart";
}

export const selectPendingHandoffs = ({
  projection,
  run,
  threadId,
}: {
  readonly projection: TurnStartProjection;
  readonly run: OrchestrationV2Run;
  readonly threadId: ThreadId;
}) => {
  // Older versions also stored subagent replies as history handoffs. Their
  // queued completion messages carry the results without a history budget.
  const subagentResultTransfers = new Set(
    projection.contextTransfers
      .filter((transfer) => transfer.type === "subagent_result")
      .map((transfer) => transfer.id),
  );
  const isPendingForRun = (handoff: OrchestrationV2ContextHandoff, anyProviderThread = false) =>
    handoff.status === "ready" &&
    (handoff.targetRunId === run.id ||
      ((anyProviderThread || handoff.toProviderThreadId === run.providerThreadId) &&
        projection.runs.some(
          (source) =>
            source.id === handoff.targetRunId &&
            // A settled delivery retires history of this thread: the session that took it
            // holds it, and a fresh session starts from a full summary of the thread. That
            // summary lacks another thread's history (a fork source, a merge-back).
            (((source.status === "failed" ||
              source.status === "interrupted" ||
              source.status === "cancelled") &&
              !(
                (handoff.delivery?.status === "injected" ||
                  handoff.delivery?.status === "inline") &&
                handoff.fromProviderThreadIds.length > 0 &&
                handoff.fromProviderThreadIds.every((id) =>
                  projection.providerThreads.some((candidate) => candidate.id === id),
                )
              )) ||
              (source.status === "completed" &&
                handoff.delivery === undefined &&
                // Slash command turns defer history to the next turn.
                projection.messages.some(
                  (message) =>
                    message.id === source.userMessageId && isSlashCommandMessage(message),
                ))),
        )));
  const isSideChatHandoff = (handoff: OrchestrationV2ContextHandoff) =>
    projection.thread.lineage.sideChat === true &&
    ContextHandoffService.isSideChatContextHandoff(handoff);
  const delegatedTransferIds = new Set(
    projection.contextTransfers
      .filter((transfer) => transfer.mode === "delegated_portable")
      .map((transfer) => transfer.id),
  );
  const delegatedTransfer =
    run.freshContext === true ? undefined : ContextHandoffService.pendingDelegatedFork(projection);
  const previousDelegatedHandoff =
    delegatedTransfer === undefined
      ? undefined
      : projection.contextHandoffs.findLast(
          (handoff) => handoff.transferId === delegatedTransfer.id && handoff.status === "ready",
        );
  const handoffs = projection.contextHandoffs.filter(
    (handoff) =>
      !isSideChatHandoff(handoff) &&
      (handoff.transferId == null ||
        (!subagentResultTransfers.has(handoff.transferId) &&
          !delegatedTransferIds.has(handoff.transferId))) &&
      isPendingForRun(handoff),
  );
  // Carried forward until a provider turn accepts them, also after a provider switch. A fresh
  // session starts without them, and an unscheduled fresh run retires them. A schedule's fresh
  // run is a side conversation, so the thread's next turn still gets them.
  const carriedSideChatHandoffs = projection.contextHandoffs.filter(
    (handoff) =>
      isSideChatHandoff(handoff) &&
      handoff.delivery === undefined &&
      isPendingForRun(handoff, true),
  );
  const sideChatHandoff = run.freshContext === true ? undefined : carriedSideChatHandoffs[0];
  const nativeForkTransfer = projection.contextTransfers.find(
    (transfer) =>
      transfer.type === "fork" &&
      transfer.mode !== "delegated_portable" &&
      transfer.targetThreadId === threadId &&
      transfer.targetRunId === run.id &&
      transfer.status === "pending" &&
      transfer.resolution === null,
  );
  return {
    handoffs,
    carriedSideChatHandoffs,
    sideChatHandoff,
    nativeForkTransfer,
    delegatedTransfer,
    previousDelegatedHandoff,
  };
};

export const prepareHandoffHistory = Effect.fnUntraced(function* ({
  contextHandoffService,
  idAllocator,
  projectionStore,
  matchedRosterContext,
  threadId,
  projection,
  run,
  providerThread,
  delegatedTransfer,
  providerMessage,
  resolvedRuntimePolicy,
  session,
}: {
  readonly contextHandoffService: ContextHandoffService.ContextHandoffServiceV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly matchedRosterContext: Effect.Success<typeof makeMatchedRosterContext>;
  readonly threadId: ThreadId;
  readonly projection: TurnStartProjection;
  readonly run: OrchestrationV2Run;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly delegatedTransfer: ReturnType<typeof ContextHandoffService.pendingDelegatedFork>;
  readonly providerMessage: TurnStartProjection["messages"][number];
  readonly resolvedRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly session: ProviderAdapter.ProviderAdapterV2SessionRuntime;
}) {
  const messageText = withMessageSenderNote(
    providerMessage,
    projectComposerContextForProvider({
      text: providerMessage.text,
      records: providerMessage.context?.records ?? [],
    }),
  );
  const slashCommand = isSlashCommandMessage(providerMessage);
  const rosterHint = yield* matchedRosterContext(
    providerMessage,
    Effect.succeed(projection.thread.projectId),
  );
  const goalDriver =
    session.driver === "codex" ||
    session.driver === "claudeAgent" ||
    session.providerSession.capabilities.turns.supportsNativeGoals === true;
  const goalCommand = goalDriver && parseGoalCommand(providerMessage) !== null;
  // Part of the user text, so every way a turn starts carries it, after the user's own words.
  const userText =
    run.outputSchema === undefined || goalCommand || isProviderCommand(providerMessage)
      ? messageText
      : `${messageText}\n\n${outputInstructions(run.outputSchema)}`;
  // The provider turn marks cancellation work delivered; restart continuations use their own text or resume natively.
  const noteContinuation = isRestartNoteContinuation(
    run,
    projection.runs,
    projection.providerTurns,
    projection.attempts,
  );
  let compactionMessageIdSet: ReadonlySet<string> | undefined;
  const compactionMessageIds = () =>
    (compactionMessageIdSet ??= new Set(
      projection.messages.filter(isSlashCommandMessage).map((candidate) => candidate.id),
    ));
  const restartCancelledWork = pendingRestartCancelledBackgroundWork({
    runs: projection.runs,
    providerTurns: projection.providerTurns,
    compactionMessageIds,
    run,
    attempts: projection.attempts,
  });
  // The turn start context omits settled tasks, so read them only after a Stop disposed some.
  // A failed read fails the start: a turn that ran without the note would count as telling it.
  const stoppedRunIds = projection.runs
    .filter(
      (source) => source.providerThreadId === run.providerThreadId && cohortWasStopped(source),
    )
    .map((source) => source.id);
  const stoppedTasks =
    stoppedRunIds.length === 0 || compactionMessageIds().has(run.userMessageId)
      ? []
      : pendingStoppedDelegatedTasks({
          providerThreadId: run.providerThreadId,
          runs: projection.runs,
          providerTurns: projection.providerTurns,
          attempts: projection.attempts,
          compactionMessageIds: compactionMessageIds(),
          subagents: (yield* projectionStore.getThreadRecords(projection.thread.id, ["subagents"], {
            subagentRunIds: stoppedRunIds,
          })).subagents,
        });
  const lossCause =
    restartCancelledWork.length === 0
      ? "server_restart"
      : inferBackgroundWorkLossCause({
          projection,
          providerThread,
          run,
          compactionMessageIds,
        });
  const restartNote = [
    restartCancelledWork.length === 0
      ? ""
      : restartCancelledBackgroundWorkNote(restartCancelledWork, lossCause),
    stoppedTasks.length === 0 ? "" : stoppedDelegatedTasksNote(stoppedTasks),
  ]
    .filter((part) => part !== "")
    .join("\n\n");
  const tokenCap = yield* handoffTokenCapConfig.pipe(
    Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
  );
  const handoffContextForThread = (loadedProviderThread: OrchestrationV2ProviderThread) => {
    const measuredContext = latestNativeContextUsage(projection, providerThread);
    const previousSelection =
      measuredContext?.modelSelection ??
      projection.runs.findLast(
        (source) =>
          source.ordinal < run.ordinal &&
          source.startedAt !== null &&
          source.providerThreadId === providerThread.id,
      )?.modelSelection;
    const sameSelection =
      previousSelection === undefined ||
      modelSelectionsEqual(previousSelection, run.modelSelection);
    const sameNativeThread =
      loadedProviderThread.nativeThreadRef?.nativeId === providerThread.nativeThreadRef?.nativeId;
    const threadUsage = loadedProviderThread.contextUsage ?? providerThread.contextUsage;
    const previousUsage = measuredContext
      ? { ...threadUsage, ...measuredContext.usage }
      : threadUsage;
    const reuseTelemetry =
      sameSelection ||
      (previousSelection !== undefined &&
        session.canReuseContextUsage?.(previousSelection, run.modelSelection) === true);
    const knownModelWindow = session.getModelContextWindow?.(
      run.modelSelection,
      resolvedRuntimePolicy.cwd,
    );
    const handoffUsage = contextUsageForHandoff({
      sameNativeThread,
      sameSelection,
      reuseTelemetry,
      previousUsage,
      knownModelWindow,
    });
    const settledHandoffs = projection.contextHandoffs.filter(
      (handoff) =>
        handoff.toProviderThreadId === providerThread.id &&
        handoff.delivery?.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId &&
        handoff.delivery?.status !== "pending",
    );
    const deliveredItemIds = new Set(
      settledHandoffs.flatMap((handoff) => handoff.delivery?.itemIds ?? []),
    );
    const coveredItemIds = new Set([
      ...deliveredItemIds,
      ...settledHandoffs.flatMap((handoff) => handoff.delivery?.omittedItemIds ?? []),
    ]);
    const coveredThrough = new Map<OrchestrationV2Run["id"], number>();
    for (const handoff of settledHandoffs)
      for (const { runId, throughOrdinal } of handoff.history?.omittedRuns ?? [])
        coveredThrough.set(runId, Math.max(throughOrdinal, coveredThrough.get(runId) ?? 0));
    const isCovered = (item: Pick<HandoffHistoryItem, "id" | "runId" | "ordinal">) =>
      coveredItemIds.has(item.id) ||
      (item.runId !== null && item.ordinal <= (coveredThrough.get(item.runId) ?? -1));
    const deliveredAttemptIds = new Set(
      projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
    );
    const droppedAttemptIds = new Set(
      projection.providerTurns
        .filter((turn) => !isDeliveredProviderTurn(turn))
        .map((turn) => turn.runAttemptId),
    );
    const acceptedAttempts = projection.attempts.filter(
      (source) =>
        source.providerThreadId === providerThread.id && deliveredAttemptIds.has(source.id),
    );
    const nativeInputRunIds = new Set(
      acceptedAttempts
        .filter(
          (source) =>
            source.nativeThreadId !== undefined &&
            source.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId,
        )
        .map((source) => source.runId),
    );
    const legacyInputRunIds = new Set(
      acceptedAttempts
        .filter((source) => source.nativeThreadId === undefined)
        .map((source) => source.runId),
    );
    const legacyRecoveredRunIds = new Set(
      projection.runs
        .filter(
          (source) =>
            source.providerThreadId === providerThread.id &&
            settledHandoffs.some(
              (handoff) =>
                handoff.strategy === "full_thread_summary" &&
                handoff.fromProviderThreadIds.includes(providerThread.id) &&
                source.ordinal >= handoff.coveredRunOrdinals.from &&
                source.ordinal <= handoff.coveredRunOrdinals.to,
            ),
        )
        .map((source) => source.id),
    );
    // Row identity survives recovery; only accepted native input and delivered history occupy the new session.
    const nativeContextEstimate = Effect.gen(function* () {
      return sameNativeThread
        ? yield* projectionStore.sumTurnStartHistory(threadId, (item) => {
            const acceptedNatively =
              item.providerThreadId === providerThread.id &&
              item.runId !== null &&
              (nativeInputRunIds.has(item.runId) ||
                (legacyInputRunIds.has(item.runId) &&
                  !isCovered(item) &&
                  !legacyRecoveredRunIds.has(item.runId)));
            if (item.runId === run.id || (!acceptedNatively && !deliveredItemIds.has(item.id)))
              return 0;
            const historical = historicalMessage(item);
            const nativeAttachments =
              item.type === "user_message" && acceptedNatively
                ? attachmentTokenAllowance(item.attachments)
                : 0;
            return (
              (historical === null ? 0 : estimateTextTokens(historical.text)) + nativeAttachments
            );
          })
        : 0;
    });
    const modelContextWindow =
      knownModelWindow ??
      (handoffUsage !== null || reuseTelemetry ? previousUsage?.maxTokens : undefined);
    const budgetProviderThread = {
      ...loadedProviderThread,
      contextUsage: handoffUsage,
    };
    const missedRuns = projection.runs.filter(
      (source) =>
        source.ordinal < run.ordinal &&
        source.providerThreadId === providerThread.id &&
        (source.status === "failed" ||
          source.status === "interrupted" ||
          (source.status === "cancelled" && droppedAttemptIds.has(source.activeAttemptId))) &&
        !deliveredAttemptIds.has(source.activeAttemptId),
    );
    const missedRunIds = new Set(missedRuns.map((source) => source.id));
    return {
      sameNativeThread,
      handoffUsage,
      deliveredItemIds,
      isCovered,
      acceptedAttempts,
      nativeInputRunIds,
      legacyInputRunIds,
      missedRuns,
      missedRunIds,
      budget: Effect.fn("ProviderTurnStartService.handoffBudget")(function* (
        attachments: typeof providerMessage.attachments = providerMessage.attachments,
      ) {
        return handoffBudget({
          tokenCap,
          modelContextWindow,
          byteCap: DEFAULT_HANDOFF_BYTE_CAP,
          userText: [restartNote, userText + rosterHint].filter(Boolean).join("\n\n"),
          attachments,
          providerThread: budgetProviderThread,
          nativeContextEstimate:
            budgetProviderThread.contextUsage?.usedTokens === undefined
              ? yield* nativeContextEstimate
              : 0,
        });
      }),
    };
  };
  const prepareRetryHandoff = Effect.fn("ProviderTurnStartService.prepareRetryHandoff")(function* (
    context: ReturnType<typeof handoffContextForThread>,
    resumeFellBack: boolean,
  ) {
    const { missedRunIds, isCovered, missedRuns, acceptedAttempts } = context;
    const missedHistory =
      missedRunIds.size === 0
        ? []
        : yield* projectionStore.getTurnStartHistory(threadId, [...missedRunIds]);
    const missedItems = missedHistory.filter(
      (item) => !isCovered(item) && ("unread" in item || historicalMessage(item) !== null),
    );
    // The resume fallback summary already covers every earlier run in order. A
    // retry copy after it would rank older missed requests as the newest history.
    const handoffs =
      missedItems.length === 0 || resumeFellBack
        ? []
        : [
            yield* contextHandoffService.prepareProviderHandoff({
              threadId: projection.thread.id,
              targetRunId: run.id,
              transferId: null,
              fromProviderThreadIds: [providerThread.id],
              toProviderThreadId: providerThread.id,
              fromProviderInstanceId: run.providerInstanceId,
              toProviderInstanceId: run.providerInstanceId,
              coveredRunOrdinals: {
                from: missedRuns[0]!.ordinal,
                to: missedRuns.at(-1)!.ordinal,
              },
              strategy: "delta_since_target_last_seen",
              items: missedItems,
              runs: projection.runs,
              createdAt: yield* DateTime.now,
            }),
          ];
    // History delivery (inline or injected) is text only, so missed images ride on prompts
    // until a later run's is accepted. Slash command starts carry none. A missed run's
    // own accepted attempt predates its unsent steering input, so it does not count.
    const runsById = new Map(projection.runs.map((source) => [source.id, source]));
    const messagesById = new Map(projection.messages.map((message) => [message.id, message]));
    let lastPromptOrdinal = 0;
    for (const attempt of acceptedAttempts) {
      if (missedRunIds.has(attempt.runId)) continue;
      const source = runsById.get(attempt.runId);
      if (source === undefined) continue;
      const message = messagesById.get(source.userMessageId);
      if (message !== undefined && isSlashCommandMessage(message)) continue;
      lastPromptOrdinal = Math.max(lastPromptOrdinal, source.ordinal);
    }
    const attachments = missedHistory.flatMap((item) =>
      "type" in item &&
      item.type === "user_message" &&
      item.runId !== null &&
      (runsById.get(item.runId)?.ordinal ?? 0) > lastPromptOrdinal
        ? item.attachments
        : [],
    );
    return { handoffs, attachments };
  });
  const prepareRecoveryHandoff = Effect.fn("ProviderTurnStartService.prepareRecoveryHandoff")(
    function* () {
      const transferId = yield* idAllocator.allocate.contextTransfer({
        sourceThreadId: projection.thread.id,
        targetThreadId: projection.thread.id,
        type: "provider_resume_fallback",
      });
      const createdAt = yield* DateTime.now;
      const { turnItems: prompts } = yield* projectionStore.getThreadRecords(
        threadId,
        ["turnItems"],
        { turnItemTypes: ["user_message"] },
      );
      const boundary = contextBoundaryOrdinal({ runs: projection.runs, turnItems: prompts });
      const from = Math.max(1, boundary);
      const includedRunIds = projection.runs
        .filter(
          (source) =>
            source.ordinal >= boundary &&
            source.ordinal < run.ordinal &&
            source.status !== "rolled_back",
        )
        .map((source) => source.id);
      const handoff = yield* contextHandoffService.prepareProviderHandoff({
        threadId: projection.thread.id,
        targetRunId: run.id,
        transferId,
        fromProviderThreadIds: [providerThread.id],
        toProviderThreadId: providerThread.id,
        fromProviderInstanceId: providerThread.providerInstanceId,
        toProviderInstanceId: run.providerInstanceId,
        coveredRunOrdinals: { from, to: Math.max(from, run.ordinal - 1) },
        strategy: "full_thread_summary",
        runs: projection.runs,
        items: [
          ...(boundary === 0 && delegatedTransfer === undefined
            ? yield* ContextHandoffService.readInheritedHandoffItems(
                projectionStore,
                projection.thread,
              )
            : []),
          ...(yield* projectionStore.getTurnStartHistory(threadId, [
            ...includedRunIds,
            ...(boundary === 0 ? [null] : []),
          ])),
        ],
        createdAt,
      });
      return { handoff, transferId, createdAt };
    },
  );
  const recoveryHandoff = yield* Effect.cached(prepareRecoveryHandoff());
  const withRecoveryHandoff = (
    effectiveHandoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
    handoff: OrchestrationV2ContextHandoff,
  ) => {
    // Delivery ranks later handoffs as newer history. Pending handoffs from
    // earlier runs predate this summary; handoffs for this run (provider-switch
    // delta, merge-back) are newer and must stay last.
    return [
      ...effectiveHandoffs.filter((candidate) => candidate.targetRunId !== run.id),
      handoff,
      ...effectiveHandoffs.filter((candidate) => candidate.targetRunId === run.id),
    ];
  };

  return {
    slashCommand,
    rosterHint,
    userText,
    noteContinuation,
    restartNote,
    handoffContextForThread,
    prepareRetryHandoff,
    recoveryHandoff,
    withRecoveryHandoff,
  };
});

export type HandoffHistory = Effect.Success<ReturnType<typeof prepareHandoffHistory>>;
