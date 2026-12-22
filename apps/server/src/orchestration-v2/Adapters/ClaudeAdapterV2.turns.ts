import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import { getNativeThreadId } from "./ClaudeAdapterV2.transcript.ts";
import {
  isClaudeProviderContinuationTurn,
  isClaudeEmptyTaskNotificationSuccess,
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
import { terminalStatusFromResult } from "./claudeTurnResult.ts";
import { isClaudeTurnStartMessage } from "./ClaudeAdapterV2.background.ts";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Clock from "effect/Clock";
import { resolveClaudeCatalogContextWindowTokens } from "../../provider/ClaudeModelCatalog.ts";

// Claude can consume a subagent result before the launching turn ends, leaving
// its notification with no native wake turn to answer the continuation.
const CLAUDE_WAKE_TURN_START_DEADLINE = "2 minutes";

// A steer waits at most this long, from its request, for its foreground
// subagents to move to the background before it is sent.
const BACKGROUND_MOVE_TIMEOUT_MS = 5_000;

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
      const currentTurn = yield* Ref.get(activeTurn);
      if (currentTurn !== null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Claude provider turn ${currentTurn.providerTurnId} is still active.`,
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
                message: { role: "user" as const, content: [] },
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
        heldResult: undefined,
        executedModel: undefined,
      };
      const attachTurn = Effect.gen(function* () {
        // Set before claiming: a query that exits after the claim finalizes this turn; one that exits before it fails the start.
        yield* Ref.set(activeTurn, context);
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
          if (announcedBypassDowngrades.size > 1000) {
            const oldest = announcedBypassDowngrades.values().next().value;
            if (oldest !== undefined) announcedBypassDowngrades.delete(oldest);
          }
          const nativeItemId = `bypass-policy-downgrade:${context.providerTurnId}`;
          const notice =
            "Hobotnica could not confirm Claude bypass permissions here, so Full access is running with approval checks.";
          yield* ctx.ops.emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId,
              }),
              threadId: turnInput.threadId,
              runId: turnInput.runId,
              nodeId: turnInput.rootNodeId,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: nativeItemId,
                strength: "weak",
              },
              parentItemId: null,
              ordinal: yield* ctx.ops.resolveItemOrdinal(context, nativeItemId),
              type: "system_notice",
              status: "completed",
              title: notice,
              message: notice,
              startedAt,
              completedAt: startedAt,
              updatedAt: startedAt,
            },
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
          yield* attachTurn;
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
          const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
          // This run carries the Monitor tag, which starts no delegated follow-up, so a wake
          // buffered behind the Monitor event is left for a continuation of its own.
          const ownEndIndex =
            latch?.monitorEvent === true && latch.end !== undefined
              ? buffered.indexOf(latch.end)
              : -1;
          const leavesLaterWake =
            ownEndIndex !== -1 &&
            (yield* ctx.ops.holdsBufferedWake(nativeThreadId, buffered.slice(ownEndIndex + 1)));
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
          const tailResult = drained[lastResultIndex];
          const emptyTurnBeforeNextTurn =
            tailResult?.type === "result" &&
            tailResult.num_turns === 0 &&
            !tailResult.is_error &&
            terminalStatusFromResult(tailResult) === "completed" &&
            drained.slice(lastResultIndex + 1).some((entry) => isClaudeTurnStartMessage(entry));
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
        }),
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
      yield* Ref.update(interruptedTurns, (current) => {
        const next = new Set(current);
        next.add(turnInput.providerTurnId);
        return next;
      });
      if (!(yield* Deferred.isDone(existing.closed))) {
        if (!queuedOrFinalizingMaintenance) {
          yield* existing.query.interrupt.pipe(
            Effect.timeoutOption("10 seconds"),
            // Teardown can close the CLI between the check and the write.
            Effect.catch((error) =>
              Deferred.isDone(existing.closed).pipe(
                Effect.flatMap((closed) => (closed ? Effect.void : Effect.fail(error))),
              ),
            ),
          );
        }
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
      // Measured from the request, not from when the moves are forked:
      // building the message and the moves can take clock time a timer
      // started later would not count, and the steer would wait past it.
      const backgroundDeadline = (yield* Clock.currentTimeMillis) + BACKGROUND_MOVE_TIMEOUT_MS;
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
        // "now" makes Claude Code cancel the tool calls in flight and report them as a user refusal.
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
      yield* ctx.ops.backgroundForegroundSubagents(existing, backgroundDeadline);
      if (liveSteerSelection !== undefined) {
        yield* ctx.ops.applySelectionLive(existing, liveSteerSelection);
      }
      const messageId = turnInput.message.messageId;
      const endedBeforeOffer = () =>
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Claude provider turn ${turnInput.providerTurnId} ended before the steer was sent.`,
        });
      const offerSteer = Effect.fnUntraced(function* (
        restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
      ) {
        // The turn can end while the moves or the selection change are answered.
        // A steer offered then would start a new turn the orchestrator never
        // asked for, so the steer fails and the orchestrator starts the follow-up turn.
        if (
          (yield* Ref.get(activeTurn))?.providerTurnId !== turnInput.providerTurnId ||
          (yield* Ref.get(queryContext)) !== existing ||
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
      });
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
        // A result held for this steer has nothing left to wait for.
        const heldResult = currentTurn.heldResult;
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
      });
      yield* Effect.uninterruptibleMask((restore) =>
        offerSteer(restore).pipe(Effect.onError(() => releaseFailedSteer)),
      );
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.scoped,
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterSteerRunError({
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
