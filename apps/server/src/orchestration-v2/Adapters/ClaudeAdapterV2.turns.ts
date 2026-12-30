import { emitClaudeNotice } from "./ClaudeAdapterV2.notice.ts";
import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import { getNativeThreadId } from "./ClaudeAdapterV2.transcript.ts";
import {
  isClaudeProviderContinuationTurn,
  isClaudeEmptyTaskNotificationSuccess,
  isClaudeWakeTurnResult,
} from "./ClaudeAdapterV2.turn.ts";
import {
  isClaudePromptUuid,
  withClaudeAppContext,
  unseenClaudeAppContext,
  claudeAppContextDigests,
  canApplyClaudeSelectionLive,
} from "./ClaudeAdapterV2.launch.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import * as Ref from "effect/Ref";
import {
  makeClaudeAttachmentBudget,
  reserveClaudePdfBudget,
  makeClaudeUserMessageWithAttachments,
  CLAUDE_ATTACHMENT_MAX_PAGES,
  CLAUDE_ATTACHMENT_MAX_BYTES,
} from "./claudeUserMessage.ts";
import { applyClaudePromptEffortPrefix } from "@hobotnica/shared/model";
import { compileClaudeModelSelection } from "../../claudeModelOptions.ts";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Path from "effect/Path";
import type { ActiveClaudeTurnContext } from "./ClaudeAdapterV2.types.ts";
import { CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL } from "./ClaudeAdapterV2.failures.ts";
import { permissionModeForClaudeRuntimePolicy } from "./claudeRuntimePolicy.ts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { isClaudeRootTurnFrame, isClaudeTurnStartMessage } from "./ClaudeAdapterV2.background.ts";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Scheduler from "effect/Scheduler";
import { resolveClaudeCatalogContextWindowTokens } from "../../provider/ClaudeModelCatalog.ts";

// Claude can consume a subagent result before the launching turn ends, leaving
// its notification with no native wake turn to answer the continuation.
const CLAUDE_WAKE_TURN_START_DEADLINE = "2 minutes";

// Claude Code's own resume prompt. An empty one leaves the request ending on the cut reply, which
// models without prefill reject; Claude Code then turns tool search off for the session.
const CLAUDE_RESUME_PROMPT = "Continue from where you left off.";

/** An empty turn's result closes nothing Claude is working on once the next turn has started. */
function endsOnEmptyClaudeTurnBeforeNext(messages: ReadonlyArray<SDKMessage>): boolean {
  const lastResultIndex = messages.findLastIndex((entry) => entry.type === "result");
  const lastResult = messages[lastResultIndex];
  return (
    lastResult?.type === "result" &&
    !isClaudeWakeTurnResult(lastResult) &&
    messages.slice(lastResultIndex + 1).some((entry) => isClaudeTurnStartMessage(entry))
  );
}

/** Whether another wake's turn opened in the frames buffered behind a wake's result. */
function opensLaterClaudeWake(messages: ReadonlyArray<SDKMessage>): boolean {
  const lifecycleEnd = messages.findLastIndex(isClaudeEmptyTaskNotificationSuccess);
  return (
    messages.some(isClaudeWakeTurnResult) ||
    messages.slice(lifecycleEnd + 1).some(isClaudeRootTurnFrame)
  );
}

export function makeClaudeTurnControl(ctx: ClaudeSessionContext) {
  const {
    loadModelCatalog,
    random,
    idAllocator,
    userInvocableSkills,
    attachmentsDir,
    fileSystem,
    spawner,
    path,
    resolveAutoCompactWindow,
    announcedBypassDowngrades,
  } = ctx.adapter;
  const {
    activeTurn,
    lastTurnRouteByNativeThread,
    goalsByNativeThread,
    pdfBudgets,
    deliveredAppContext,
    appliedSessionTitles,
    queryContext,
    sdkMessageLock,
    wakeBuffers,
    requestedContinuations,
    absorbedWakes,
    opaqueBackgroundTaskReplayTombstonesByNativeThread,
    interruptedTurns,
    sessionScope,
  } = ctx.state;
  const { input } = ctx;

  const startTurn = Effect.fn("ClaudeAdapterV2.startTurn")(
    function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) {
      ctx.adapter.modelCatalog = yield* loadModelCatalog;
      const startedAt = yield* DateTime.now;
      const nativeThreadId = yield* getNativeThreadId(turnInput.providerThread);
      const nativeTurnId = `turn:${turnInput.attemptId}`;
      // Use fresh uuids: native sessions can outlive this database, and Claude skips previously recorded prompts.
      const promptUuid = isClaudeProviderContinuationTurn(turnInput)
        ? null
        : yield* random.uuidV4().pipe(
            Effect.filterOrFail(isClaudePromptUuid),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "Failed to allocate a Claude prompt uuid.",
                  payload: cause,
                }),
            ),
          );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CLAUDE_PROVIDER,
        nativeTurnId,
      });
      const providerTurnOrdinal = turnInput.providerTurnOrdinal;
      // Opening the query can take a while; without this a second start would pass the check below.
      const starting = Symbol(nativeTurnId);
      const releaseStart = Effect.sync(() => {
        if (ctx.cell.startingTurn === starting) ctx.cell.startingTurn = undefined;
      });
      const reserved = yield* Effect.acquireRelease(
        Effect.sync(() => (ctx.cell.startingTurn ??= starting) === starting),
        () => releaseStart,
      );
      const currentTurn = yield* Ref.get(activeTurn);
      if (!reserved || currentTurn !== null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail:
            currentTurn === null
              ? "Another Claude provider turn is still starting."
              : `Claude provider turn ${currentTurn.providerTurnId} is still active.`,
          reason: "previous_turn_active",
        });
      }
      yield* Ref.update(lastTurnRouteByNativeThread, (current) => {
        const updated = new Map(current);
        updated.set(nativeThreadId, {
          threadId: turnInput.threadId,
          providerThreadId: turnInput.providerThread.id,
        });
        return updated;
      });
      // A queued turn's snapshot can predate another task's exit.
      const owedWakeTasks = yield* ctx.ops.owedWakeTasksForNativeThread(nativeThreadId);
      yield* ctx.ops.rememberProviderThread(
        owedWakeTasks.length === 0
          ? turnInput.providerThread
          : {
              ...turnInput.providerThread,
              pendingBackgroundTasks: [
                ...(turnInput.providerThread.pendingBackgroundTasks ?? []),
                ...owedWakeTasks.filter(
                  (task) =>
                    !(turnInput.providerThread.pendingBackgroundTasks ?? []).some(
                      (current) => current.taskId === task.taskId,
                    ),
                ),
              ],
            },
      );
      if (!goalsByNativeThread.has(nativeThreadId)) {
        goalsByNativeThread.set(nativeThreadId, turnInput.providerThread.goal ?? null);
      }
      if (!pdfBudgets.has(nativeThreadId)) {
        // Older sessions did not record retained attachments. Keep their
        // existing native-image allowance rather than disabling images.
        const used = turnInput.providerThread.nativeMetadata?.claudeAttachmentBudget;
        pdfBudgets.set(nativeThreadId, makeClaudeAttachmentBudget(used));
      }
      if (!deliveredAppContext.has(nativeThreadId)) {
        const recorded = turnInput.providerThread.nativeMetadata?.claudeDeliveredAppContext;
        if (recorded !== undefined) {
          deliveredAppContext.set(nativeThreadId, new Map(Object.entries(recorded)));
        }
      }
      if (!appliedSessionTitles.has(nativeThreadId)) {
        const recordedTitle = turnInput.providerThread.nativeMetadata?.title;
        if (recordedTitle !== undefined && recordedTitle !== null) {
          appliedSessionTitles.set(nativeThreadId, recordedTitle);
        }
      }
      const [skills, queryPolicy] = yield* Effect.all(
        [
          promptUuid === null ? Effect.undefined : userInvocableSkills(turnInput.runtimePolicy.cwd),
          ctx.ops.queryPolicyForTurn(turnInput),
        ],
        { concurrency: "unbounded" },
      );
      const pdfReservation = yield* reserveClaudePdfBudget(
        pdfBudgets.get(nativeThreadId)!,
        ctx.ops.persistAttachmentBudget(nativeThreadId),
      );
      const promptText = applyClaudePromptEffortPrefix(
        turnInput.message.text,
        compileClaudeModelSelection(turnInput.modelSelection, ctx.adapter.modelCatalog)
          .promptEffort,
      );
      const appContext = turnInput.appContext ?? [];
      const delivered = deliveredAppContext.get(nativeThreadId);
      let appContextSent = false;
      const userMessage =
        promptUuid === null
          ? null
          : turnInput.resume
            ? {
                type: "user" as const,
                message: {
                  role: "user" as const,
                  content: [{ type: "text" as const, text: CLAUDE_RESUME_PROMPT }],
                },
                parent_tool_use_id: null,
                uuid: promptUuid,
              }
            : yield* makeClaudeUserMessageWithAttachments({
                text: promptText,
                // Mentions in inline handoff history are history, not this turn's skill.
                ...(turnInput.inlineContextLength === undefined
                  ? {}
                  : {
                      skillMentionsFrom:
                        promptText.length -
                        turnInput.message.text.slice(turnInput.inlineContextLength).trimEnd()
                          .length,
                    }),
                attachments: turnInput.message.attachments,
                attachmentsDir,
                fileSystem,
                pdfReservation,
                ...(skills === undefined ? {} : { skills }),
                uuid: promptUuid,
              }).pipe(
                Effect.map((message) => {
                  const withContext = withClaudeAppContext(
                    message,
                    unseenClaudeAppContext(appContext, delivered),
                    pdfReservation,
                  );
                  appContextSent = withContext !== message;
                  return withContext;
                }),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(Path.Path, path),
              );
      const querySession = yield* ctx.ops.openQuery(turnInput, nativeThreadId, queryPolicy);
      yield* ctx.ops.applySessionTitle(
        querySession.query,
        nativeThreadId,
        turnInput.appThread.title,
      );
      const autoCompactWindow = yield* resolveAutoCompactWindow(
        querySession.settingsCwd,
        turnInput.modelSelection,
        querySession.launchArgSettings,
      );
      const maintenanceExpiresAt = turnInput.maintenanceExpiresAt;
      const context: ActiveClaudeTurnContext = {
        ...(maintenanceExpiresAt === undefined ? {} : { maintenancePromptPending: true }),
        input: turnInput,
        autoCompactWindow,
        queryPolicy: querySession.queryPolicy,
        nativeThreadId,
        nativeTurnId,
        nativeMessageCursor: null,
        providerTurnId,
        providerTurnOrdinal,
        startedAt,
        itemOrdinals: new Map(),
        planIds: new Map(),
        assistant: {
          fallbackText: "",
          earlierFallbackText: "",
          fallbackNativeItemId: `assistant:${turnInput.runId}`,
          emittedNativeItemIds: new Set(),
          streamBlocks: new Map(),
          nextBlockIndex: new Map(),
          snapshotBlockIndex: new Map(),
          streamItems: new Map(),
          lastReply: null,
          noticeTexts: new Set(),
        },
        reasoning: {
          messageId: null,
          streamBlocks: new Map(),
          nextBlockIndex: new Map(),
          snapshotBlockIndex: new Map(),
          lastThinking: null,
          snapshots: new Set(),
          blocks: new Map(),
        },
        streamUsage: null,
        compactionTokens: undefined,
        toolCalls: new Map(),
        compaction: null,
        ignoredTaskIds: new Set(),
        announcedUsageLimits: new Set(),
        authenticationFailureMessage: undefined,
        rejectedRateLimitTypes: new Set(),
        rateLimitResetTimes: new Map(),
        latestAssistantRateLimit: null,
        compactionFailure: null,
        nativeSessionTitle: null,
        steeredSegmentUsage: [],
        steersClosed: false,
        steeredLedgerUsage: { inputTokens: 0, outputTokens: 0 },
        rootModels: new Set(),
        subagentsByTaskId: new Map(),
        subagentsByToolUseId: new Map(),
        promptUuid,
        promptEcho:
          isClaudeProviderContinuationTurn(turnInput) || turnInput.resume ? "confirmed" : "pending",
        promptStarted: false,
        nativeWakeStarted: false,
        gatedFramesBeforeEcho: 0,
        heldRootFrames: [],
        pendingSteers: new Map(),
        steerUuids: new Set(),
        steerBackgroundMoves: new Map(),
        movedForSteer: new Set(),
        unresolvedToolUseBatches: new Map(),
        heldResult: undefined,
        executedModel: undefined,
      };
      const attachTurn = Effect.gen(function* () {
        // Set before claiming: a query that exits after the claim finalizes this turn; one that exits before it fails the start.
        yield* Ref.set(activeTurn, context);
        // From here the active turn refuses other starts.
        yield* releaseStart;
        const attached = yield* Ref.modify(queryContext, (current) => {
          if (current?.query !== querySession.query || querySession.stopping) {
            return [false, current];
          }
          querySession.lastTurn = context;
          ctx.ops.observeQuotaPolicy(context, querySession);
          return [true, current];
        });
        if (!attached) {
          yield* Ref.update(activeTurn, (current) => (current === context ? null : current));
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail: CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
            ...(querySession.exitCause === undefined ? {} : { cause: querySession.exitCause }),
          });
        }
        if (
          !isClaudeProviderContinuationTurn(turnInput) &&
          permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) === "bypassPermissions" &&
          context.queryPolicy.permissionMode !== "bypassPermissions" &&
          !announcedBypassDowngrades.has(turnInput.threadId)
        ) {
          announcedBypassDowngrades.add(turnInput.threadId);
          yield* emitClaudeNotice(ctx, context, {
            nativeItemId: `bypass-policy-downgrade:${context.providerTurnId}`,
            title:
              "Hobotnica could not confirm Claude bypass permissions here, so Full access is running with approval checks.",
            at: startedAt,
          });
        }
        // An init that arrived before this turn attached, as on a reused session.
        yield* ctx.ops.announceAutoFallback(context, querySession);
        yield* ctx.ops.emitProviderEvent({
          type: "provider_turn.updated",
          driver: CLAUDE_PROVIDER,
          providerTurn: ctx.ops.providerTurnPayload({
            context,
            status: "running",
            completedAt: null,
          }),
        });
      });
      // `offer` may call this twice; a second call must not restore notes compaction cleared.
      let offerCommitted = false;
      const commitOffer = () => {
        if (offerCommitted) return;
        offerCommitted = true;
        pdfReservation.commit();
        if (appContextSent) {
          context.appContextOffered = claudeAppContextDigests(appContext);
        }
      };
      const beforeYield =
        maintenanceExpiresAt === undefined
          ? undefined
          : Effect.gen(function* () {
              const completedAt = yield* DateTime.now;
              if (
                (yield* Ref.get(activeTurn)) !== context ||
                context.finalizing ||
                context.maintenancePromptPending !== true
              )
                return false;
              context.maintenancePromptPending = false;
              if (DateTime.toEpochMillis(completedAt) < Date.parse(maintenanceExpiresAt))
                return true;
              yield* ctx.ops.finalizeActiveTurn({
                context,
                status: "failed",
                completedAt,
                failure: makeProviderFailure({
                  class: "provider_error",
                  message: "The prompt cache expired before idle compaction could start.",
                  code: "expired_before_dispatch",
                  retryable: false,
                }),
              });
              return false;
            }).pipe(Effect.uninterruptible);
      const offerUserMessage =
        userMessage === null
          ? Effect.void
          : ctx.ops
              .startUserTurnForWakeReports(nativeThreadId)
              .pipe(
                Effect.andThen(
                  Effect.uninterruptibleMask((restore) =>
                    restore(querySession.query.offer(userMessage, commitOffer, beforeYield)).pipe(
                      Effect.tap(() => Effect.sync(commitOffer)),
                    ),
                  ),
                ),
              );
      if (userMessage !== null && !turnInput.resume) {
        yield* attachTurn;
        yield* offerUserMessage;
        return;
      }
      // Transcript reads suspend replay; hold SDK frames until the buffer is applied to preserve order.
      yield* sdkMessageLock.withPermits(1)(
        Effect.gen(function* () {
          ctx.cell.replaying = true;
          yield* attachTurn;
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
          const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
          // This run carries the Monitor tag, which starts no delegated follow-up, so a wake
          // buffered behind the Monitor event is left for a continuation of its own. Any other wake
          // leaves one that opened its own turn, whose reply or failure would replace this one's.
          const monitorEnd = latch?.monitorEvent === true ? latch.end : undefined;
          const ownEndIndex =
            monitorEnd === undefined
              ? buffered.findIndex(isClaudeWakeTurnResult)
              : buffered.indexOf(monitorEnd);
          const later = ownEndIndex === -1 ? [] : buffered.slice(ownEndIndex + 1);
          const leavesLaterWake =
            monitorEnd === undefined
              ? opensLaterClaudeWake(later) && !endsOnEmptyClaudeTurnBeforeNext(buffered)
              : yield* ctx.ops.holdsBufferedWake(nativeThreadId, later);
          const drained = leavesLaterWake ? buffered.slice(0, ownEndIndex + 1) : buffered;
          yield* Ref.update(requestedContinuations, (current) => {
            const updated = new Map(current);
            updated.delete(nativeThreadId);
            return updated;
          });
          // A root frame clears the absorbed marker, so behind a split it is the later wake's
          // and stays; the split wake was absorbed when its end is not a result.
          const wakeAbsorbed = leavesLaterWake
            ? latch?.end?.type !== "result"
            : (yield* Ref.get(absorbedWakes)).has(nativeThreadId);
          if (!leavesLaterWake) yield* ctx.ops.forgetAbsorbedWake(nativeThreadId);
          if (drained.length === 0) {
            if (turnInput.resume) return;
            const completedAt = yield* DateTime.now;
            yield* ctx.ops.finalizeActiveTurn({ context, status: "completed", completedAt });
            return;
          }
          // Replay results last to avoid rebuffering later frames. An empty turn's result must not settle a newer running turn.
          const lastResultIndex = drained.findLastIndex((entry) => entry.type === "result");
          const emptyTurnBeforeNextTurn = endsOnEmptyClaudeTurnBeforeNext(drained);
          // The CLI can append empty task successes after a failure. Filter
          // those for replay without changing the raw-tail successor guard.
          const replayResultIndex = drained.findLastIndex(
            (entry) => entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
          );
          const lastResult =
            drained[replayResultIndex === -1 ? lastResultIndex : replayResultIndex];
          const opaqueReplayTombstones = ctx.ops.taskIdSetForNativeThread(
            yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
            nativeThreadId,
          );
          const hasOpaqueTaskNotification = drained.some(
            (entry) =>
              entry.type === "system" &&
              entry.subtype === "task_notification" &&
              opaqueReplayTombstones.has(entry.task_id),
          );
          // Handlers may prune task frames or reset the query. Re-index only on
          // replacement, and leave unread frames available if replay is interrupted.
          let currentMessages = buffered;
          let retained: Set<(typeof buffered)[number]> | undefined;
          const consumed = new Map<(typeof buffered)[number], number>();
          const limit = drained.length;
          yield* Effect.gen(function* () {
            for (let cursor = 0; cursor < limit; cursor++) {
              const entry = drained[cursor]!;
              const messages = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages;
              if (!messages) return;
              if (messages !== currentMessages) {
                currentMessages = messages;
                retained = new Set(messages);
              }
              if (retained && !retained.has(entry)) continue;
              if (entry.type !== "result") {
                yield* ctx.ops.handleSdkMessage({ query: querySession.query, message: entry });
              }
              consumed.set(entry, (consumed.get(entry) ?? 0) + 1);
            }
          }).pipe(
            Effect.ensuring(
              Ref.update(wakeBuffers, (current) => {
                const buffer = current.get(nativeThreadId);
                if (!buffer) return current;
                const messages = buffer.messages.filter((entry) => {
                  const count = consumed.get(entry) ?? 0;
                  if (!count) return true;
                  consumed.set(entry, count - 1);
                  return false;
                });
                const next = new Map(current);
                if (!messages.length) next.delete(nativeThreadId);
                else next.set(nativeThreadId, { ...buffer, messages });
                return next;
              }),
            ),
          );
          if (lastResult !== undefined && !emptyTurnBeforeNextTurn) {
            yield* ctx.ops.handleSdkMessage({ query: querySession.query, message: lastResult });
            if (leavesLaterWake) yield* ctx.ops.offerBufferedWake(nativeThreadId);
            return;
          }
          if (wakeAbsorbed || (hasOpaqueTaskNotification && !context.nativeWakeStarted)) {
            const completedAt = yield* DateTime.now;
            yield* ctx.ops.finalizeActiveTurn({ context, status: "completed", completedAt });
            if (leavesLaterWake) yield* ctx.ops.offerBufferedWake(nativeThreadId);
          } else if (!context.nativeWakeStarted && !turnInput.resume) {
            yield* Effect.sleep(CLAUDE_WAKE_TURN_START_DEADLINE).pipe(
              Effect.andThen(
                sdkMessageLock.withPermits(1)(
                  Effect.gen(function* () {
                    if (
                      (yield* Ref.get(activeTurn)) !== context ||
                      (yield* Ref.get(queryContext)) !== querySession ||
                      querySession.stopping ||
                      context.nativeWakeStarted ||
                      (yield* Ref.get(interruptedTurns)).has(context.providerTurnId)
                    )
                      return;
                    yield* Effect.logWarning("orchestration-v2.claude-wake-turn-never-opened", {
                      providerTurnId: context.providerTurnId,
                      nativeThreadId,
                    });
                    const completedAt = yield* DateTime.now;
                    yield* ctx.ops.finalizeActiveTurn({
                      context,
                      status: "completed",
                      completedAt,
                    });
                  }),
                ),
              ),
              Effect.forkIn(sessionScope),
            );
          }
        }).pipe(Effect.ensuring(Effect.sync(() => (ctx.cell.replaying = false)))),
      );
      if (userMessage !== null) {
        yield* sdkMessageLock.withPermits(1)(
          Effect.gen(function* () {
            if ((yield* Ref.get(activeTurn)) === context) yield* offerUserMessage;
          }),
        );
      }
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.scoped,
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: CLAUDE_PROVIDER,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              cause,
            }),
        ),
      ),
  );

  const interruptTurn = Effect.fn("ClaudeAdapterV2.interruptTurn")(
    function* (turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput) {
      const existing = yield* Ref.get(queryContext);
      const currentTurn = yield* Ref.get(activeTurn);
      const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId ?? null;
      if (currentTurn === null && turnInput.requestRuntimeRestart === true) {
        if (nativeThreadId === null) return;
        if (existing === null || existing.nativeThreadId !== nativeThreadId) {
          yield* ctx.ops.clearWakeStateForNativeThread(nativeThreadId);
          yield* ctx.ops.resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
            status: "idle",
          });
          return;
        }
        yield* ctx.ops.closeLiveQueryForNativeThread(nativeThreadId);
        const current = yield* Ref.get(queryContext);
        if (current === null || current.query === existing.query) {
          yield* ctx.ops.clearWakeStateForNativeThread(nativeThreadId);
          yield* ctx.ops.resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
            status: "idle",
          });
        }
        return;
      }
      if (existing === null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
        });
      }
      if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
        // Recovery checks every abandoned attempt. A newer active turn owns this query.
        if (turnInput.requestRuntimeRestart === true) return;
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
        });
      }
      const queuedOrFinalizingMaintenance =
        currentTurn.maintenancePromptPending === true ||
        (currentTurn.maintenancePromptPending !== undefined && currentTurn.finalizing);
      if (queuedOrFinalizingMaintenance) {
        currentTurn.maintenancePromptPending = false;
        if (turnInput.requestRuntimeRestart !== true) {
          if (currentTurn.finalizing) return;
          return yield* DateTime.now.pipe(
            Effect.flatMap((completedAt) =>
              ctx.ops.finalizeActiveTurn({
                context: currentTurn,
                status: "interrupted",
                completedAt,
              }),
            ),
            Effect.uninterruptible,
          );
        }
        // Query exit settles a queued compact. A finalization already in progress
        // owns its terminal outcome.
        existing.stopping = true;
      }
      currentTurn.stopAttempts = (currentTurn.stopAttempts ?? 0) + 1;
      yield* Ref.update(interruptedTurns, (current) => {
        const next = new Set(current);
        next.add(turnInput.providerTurnId);
        return next;
      });
      // Claude never got this Stop, so the turn's own outcome stands unless another Stop reached it.
      const withdrawStop = Effect.suspend(() => {
        currentTurn.stopAttempts = (currentTurn.stopAttempts ?? 1) - 1;
        if (currentTurn.stopAttempts > 0 || existing.stopping) return Effect.void;
        return Ref.update(interruptedTurns, (current) => {
          const next = new Set(current);
          next.delete(turnInput.providerTurnId);
          return next;
        });
      });
      if (!(yield* Deferred.isDone(existing.closed))) {
        if (!queuedOrFinalizingMaintenance) {
          yield* existing.query.interrupt.pipe(
            Effect.timeoutOption("10 seconds"),
            // Teardown can close the CLI between the check and the write.
            Effect.catch((error) =>
              Deferred.isDone(existing.closed).pipe(
                Effect.flatMap((closed) =>
                  closed ? Effect.void : withdrawStop.pipe(Effect.andThen(Effect.fail(error))),
                ),
              ),
            ),
          );
        }
        // Claude's result can settle the turn before the process exits; the exit is still this Stop.
        existing.stopping = true;
        yield* existing.query.close.pipe(Effect.ignore);
      }
      const closed = yield* Deferred.await(existing.closed).pipe(
        Effect.timeoutOption(ProviderAdapter.PROVIDER_STOP_CONFIRM_TIMEOUT_MS),
      );
      if (Option.isSome(closed)) {
        return;
      }
      // The turn stays open: the CLI may still be working, and the user decides
      // whether to Force stop it.
      yield* Effect.logWarning("orchestration-v2.claude-query-interrupt-timeout", {
        providerSessionId: input.providerSessionId,
        providerThreadId: turnInput.providerThread.id,
        providerTurnId: turnInput.providerTurnId,
      });
      return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
        driver: CLAUDE_PROVIDER,
        providerThreadId: turnInput.providerThread.id,
        providerTurnId: turnInput.providerTurnId,
        timeoutMs: ProviderAdapter.PROVIDER_STOP_CONFIRM_TIMEOUT_MS,
      });
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause._tag === "ProviderAdapterInterruptTimeoutError"
            ? cause
            : new ProviderAdapter.ProviderAdapterInterruptError({
                driver: CLAUDE_PROVIDER,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId: turnInput.providerTurnId,
                cause,
              }),
        ),
      ),
  );

  return { startTurn, interruptTurn } satisfies Pick<ClaudeOps, "startTurn" | "interruptTurn">;
}

export function makeClaudeSteering(ctx: ClaudeSessionContext) {
  const {
    loadModelCatalog,
    random,
    resolveToolSearchOverride,
    reportedContextWindows,
    attachmentsDir,
    fileSystem,
    userInvocableSkills,
    spawner,
    path,
  } = ctx.adapter;
  const { queryContext, activeTurn, pdfBudgets, deliveredAppContext, steeredTurns } = ctx.state;

  const steerTurn = Effect.fn("ClaudeAdapterV2.steerTurn")(
    function* (turnInput: ProviderAdapter.ProviderAdapterV2SteerInput) {
      ctx.adapter.modelCatalog = yield* loadModelCatalog;
      const existing = yield* Ref.get(queryContext);
      if (existing === null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
        });
      }
      const currentTurn = yield* Ref.get(activeTurn);
      if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
        });
      }
      // Claude echoes this uuid once it accepts the steer.
      const steerUuid = yield* random.uuidV4().pipe(
        Effect.filterOrFail(isClaudePromptUuid),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: "Failed to allocate a Claude prompt uuid.",
              payload: cause,
            }),
        ),
      );
      const pdfReservation = yield* reserveClaudePdfBudget(
        pdfBudgets.get(existing.nativeThreadId) ??
          makeClaudeAttachmentBudget({
            pagesUsed: CLAUDE_ATTACHMENT_MAX_PAGES,
            bytesUsed: CLAUDE_ATTACHMENT_MAX_BYTES,
          }),
        ctx.ops.persistAttachmentBudget(existing.nativeThreadId),
      );
      // A selection sent with the steer applies to the running turn when the live process can switch to it.
      const steerCatalog =
        turnInput.modelSelection === undefined
          ? undefined
          : yield* ctx.ops.routedCatalogFor(existing);
      const steerSelection =
        turnInput.modelSelection === undefined || steerCatalog === undefined
          ? undefined
          : compileClaudeModelSelection(turnInput.modelSelection, steerCatalog);
      const steerToolSearchOverride =
        turnInput.modelSelection === undefined ||
        steerSelection === undefined ||
        steerCatalog === undefined
          ? existing.toolSearchOverride
          : yield* resolveToolSearchOverride(
              existing.settingsCwd,
              existing.launchArgSettings,
              resolveClaudeCatalogContextWindowTokens(steerCatalog, turnInput.modelSelection) ??
                reportedContextWindows.get(steerSelection.apiModelId) ??
                null,
            );
      const liveSteerSelection =
        steerSelection !== undefined &&
        existing.selection.queryIdentity !== steerSelection.queryIdentity &&
        existing.toolSearchOverride === steerToolSearchOverride &&
        canApplyClaudeSelectionLive(existing.selection, steerSelection) &&
        (existing.selection.apiModelId === steerSelection.apiModelId ||
          existing.openedPermissionMode === currentTurn.queryPolicy.permissionMode)
          ? steerSelection
          : undefined;
      const steerMessage = yield* makeClaudeUserMessageWithAttachments({
        text: applyClaudePromptEffortPrefix(
          turnInput.message.text,
          (
            liveSteerSelection ??
            compileClaudeModelSelection(currentTurn.input.modelSelection, ctx.adapter.modelCatalog)
          ).promptEffort,
        ),
        attachments: turnInput.message.attachments,
        // "now" can interrupt a reply or a tool that cannot move to the background.
        priority: "next",
        uuid: steerUuid,
        attachmentsDir,
        fileSystem,
        pdfReservation,
        skills: yield* userInvocableSkills(currentTurn.input.runtimePolicy.cwd),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(Path.Path, path),
      );
      // Notes this turn's prompt or an earlier steer already carried are not sent again.
      const appContext = turnInput.appContext ?? [];
      const seenAppContext =
        currentTurn.appContextOffered ?? deliveredAppContext.get(existing.nativeThreadId);
      const userMessage = withClaudeAppContext(
        steerMessage,
        unseenClaudeAppContext(appContext, seenAppContext),
        pdfReservation,
      );
      // `offer` may call this twice; a second call must not restore notes compaction cleared.
      let offerCommitted = false;
      const appContextBefore = currentTurn.appContextOffered;
      const appContextOffered =
        userMessage === steerMessage ? undefined : claudeAppContextDigests(appContext);
      const commitOffer = () => {
        if (offerCommitted) return;
        offerCommitted = true;
        pdfReservation.commit();
        if (appContextOffered !== undefined) {
          currentTurn.appContextOffered = appContextOffered;
        }
      };
      if (liveSteerSelection !== undefined) {
        yield* ctx.ops.applySelectionLive(existing, liveSteerSelection);
      }
      const messageId = turnInput.message.messageId;
      // Its item is still pending, so it becomes the next turn even after a restart.
      const endedBeforeOffer = () =>
        new ProviderAdapter.ProviderAdapterSteerDeclinedError({
          driver: CLAUDE_PROVIDER,
          providerThreadId: turnInput.providerThread.id,
          providerTurnId: turnInput.providerTurnId,
        });
      // Checked, registered and sent in one scheduler step, so an ending turn never settles a steer
      // Claude did not get.
      const offerSteer = Effect.fnUntraced(
        function* (restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>) {
          // The turn can end while the message is prepared or the selection changes.
          // A steer offered then would start a new turn the orchestrator never
          // asked for, so the steer is declined and the orchestrator starts the follow-up turn.
          if (
            (yield* Ref.get(activeTurn))?.providerTurnId !== turnInput.providerTurnId ||
            (yield* Ref.get(queryContext)) !== existing ||
            existing.streamEnded ||
            // No yield between this check and the set below.
            currentTurn.steersClosed
          ) {
            return yield* endedBeforeOffer();
          }
          // Register before offering: Claude can start the steer and end the turn before offer returns.
          currentTurn.steerUuids.add(steerUuid);
          currentTurn.pendingSteers.set(steerUuid, {
            messageId,
            text: turnInput.message.text,
            direct:
              turnInput.message.scheduledTaskId === undefined &&
              turnInput.message.createdBy === "user" &&
              (turnInput.message.creationSource === "web" ||
                turnInput.message.creationSource === "mobile"),
            liveQuery: existing,
            pdfReservation,
            appContextOffered,
            appContextBefore,
          });
          yield* Ref.update(steeredTurns, (current) => {
            const next = new Set(current);
            next.add(turnInput.providerTurnId);
            return next;
          });
          yield* ctx.ops.emitSteerStatus(currentTurn, messageId, "pending");
          // Finalization can start while the status is emitted, so check again next to the offer.
          if (currentTurn.steersClosed) return yield* endedBeforeOffer();
          yield* restore(existing.query.offer(userMessage, commitOffer));
          commitOffer();
        },
        Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
      );
      const releaseFailedSteer = Effect.gen(function* () {
        // Finalization settles every steer it finds registered; settling it here too would
        // report it twice, or hide it from the orchestrator's requeue after a process exit.
        // A steer already queued on the CLI still runs, so it stays registered too.
        if (
          offerCommitted ||
          currentTurn.steersClosed ||
          !currentTurn.pendingSteers.delete(steerUuid)
        ) {
          return;
        }
        yield* ctx.ops.emitSteerStatus(currentTurn, messageId, "completed");
        if (currentTurn.heldResult === undefined) return;
        // A result held for this steer has nothing left to wait for.
        yield* ctx.ops.settleExclusively(
          Effect.gen(function* () {
            const { heldResult } = currentTurn;
            if (
              heldResult === undefined ||
              currentTurn.steersClosed ||
              currentTurn.pendingSteers.size > 0
            ) {
              return;
            }
            yield* ctx.ops.finalizeActiveTurn({
              context: currentTurn,
              status: "completed",
              completedAt: yield* DateTime.now,
              result: heldResult,
            });
          }),
        );
      });
      yield* Effect.uninterruptibleMask((restore) =>
        offerSteer(restore).pipe(
          Effect.andThen(ctx.ops.scheduleSteerBackgroundMoves(currentTurn, existing)),
          Effect.onError(() => releaseFailedSteer),
        ),
      );
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.scoped,
        Effect.mapError((cause) =>
          cause._tag === "ProviderAdapterSteerDeclinedError"
            ? cause
            : new ProviderAdapter.ProviderAdapterSteerRunError({
                driver: CLAUDE_PROVIDER,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId: turnInput.providerTurnId,
                cause,
              }),
        ),
      ),
  );

  return { steerTurn } satisfies Pick<ClaudeOps, "steerTurn">;
}
