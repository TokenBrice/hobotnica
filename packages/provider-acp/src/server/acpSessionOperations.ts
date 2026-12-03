import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import type { ModelSelection, OrchestrationV2ProviderThread } from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { providerMessageTextWithAttachmentPaths } from "@hobotnica/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { toolStatus } from "./acpToolProjection.ts";
import {
  makeProviderThread,
  unsentAcpAppContext,
  mergeAcpAppContext,
  nativeThreadId,
  forkFromTurnMetaFor,
} from "./acpAdapterHelpers.ts";
import type { OrchestrationV2ProviderCapabilities } from "@hobotnica/contracts";
import { emptySnapshotState, type AcpSessionContext } from "./acpSession.ts";

import { acpSubagentHasPendingBackgroundWork } from "./acpSubagents.ts";

export const ACP_PROTOCOL = "acp.ndjson-jsonrpc" as const;

const STEER_DELIVERY_BOUND = "2 seconds";
export function makeAcpSessionOperations(
  ctx: AcpSessionContext,
  canLoadSession: boolean,
  canResumeSession: boolean,
  capabilities: OrchestrationV2ProviderCapabilities,
  steersWithPrompt: boolean,
): ProviderAdapter.ProviderAdapterV2SessionRuntime {
  const { input } = ctx;
  const {
    continuationRequests,
    flavor,
    options,
    driver,
    readMcpContext,
    idAllocator,
    host,
    pooled,
  } = ctx.adapter;
  const {
    wakeBuffer,
    midTurnUnreportedCompletedTaskIds,
    continuationRequested,
    runningBackgroundTaskIds,
    activeTurn,
    carryoverSubagents,
    events,
    activeSessionSetup,
    trailingTranscriptDrains,
    runtimeTransitionPermit,
    activeSessionId,
    contextUsageBySessionId,
    providerThreadByNativeSessionId,
    snapshot,
    loadingSessionId,
    activeSelection,
    activeInteractionMode,
    compactsContext,
    compactionMarkers,
    deliveredAppContext,
    steerInjections,
    runtimeCallbackPermit,
    runtimeTeardownState,
    runtimeCallbackGeneration,
    runtimeRestartRequired,
    sessionScope,
    pendingRuntimeRequests,
  } = ctx.state;

  // A replacement agent can negotiate capabilities the initial agent did not have.
  const canReportBackgroundWork =
    continuationRequests !== undefined && Boolean(flavor.enablePostSettleContinuation);
  const sessionHasPendingBackgroundWork = Effect.gen(function* () {
    if (!ctx.cell.postSettleContinuationEnabled) return false;
    if ((yield* Ref.get(wakeBuffer)).length > 0) return true;
    if ((yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size > 0) return true;
    if (yield* Ref.get(continuationRequested)) return true;
    if ((yield* Ref.get(runningBackgroundTaskIds)).size > 0) return true;
    const active = yield* Ref.get(activeTurn);
    if (
      active !== null &&
      [...active.subagents.values()].some(acpSubagentHasPendingBackgroundWork)
    ) {
      return true;
    }
    const carryover = yield* Ref.get(carryoverSubagents);
    if (carryover !== null && carryover.subagents.some(acpSubagentHasPendingBackgroundWork)) {
      return true;
    }
    return false;
  });
  const sessionRuntime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
    instanceId: options.instanceId,
    driver,
    providerSessionId: input.providerSessionId,
    get providerSession() {
      return ctx.cell.providerSession;
    },
    canResumeAfterRestart: canLoadSession || canResumeSession,
    events: Stream.fromEffectRepeat(Queue.take(events)),
    ...(flavor.getModelContextWindow === undefined
      ? {}
      : {
          getModelContextWindow: (selection) => {
            const session = Ref.getUnsafe(activeSessionSetup);
            return session === null
              ? undefined
              : flavor.getModelContextWindow?.(selection, session);
          },
        }),
    ...(canReportBackgroundWork
      ? { hasPendingBackgroundWork: sessionHasPendingBackgroundWork }
      : {}),
    // Root-subscription probe: only T3's own trailing transcript reads. Replacement checks
    // (includeSubagents) keep the session-wide answer they used before this probe existed.
    hasPendingBackgroundWorkForThread: (providerThread, options) =>
      options?.includeSubagents === true
        ? canReportBackgroundWork
          ? sessionHasPendingBackgroundWork
          : Effect.succeed(false)
        : Effect.sync(() =>
            [...trailingTranscriptDrains].some(
              (subagent) => subagent.rootSessionId === providerThread.nativeThreadRef?.nativeId,
            ),
          ),
    ensureThread: Effect.fn("AcpAdapterV2.ensureThread")(
      function* (threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput) {
        return yield* runtimeTransitionPermit.withPermit(
          Effect.gen(function* () {
            if (threadInput.forceNewNativeThread) {
              const currentTurn = yield* Ref.get(activeTurn);
              const pendingWork = yield* (
                sessionRuntime.hasPendingBackgroundWork ?? Effect.succeed(false)
              );
              if (currentTurn !== null || pendingWork)
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail: "Cannot replace ACP session while a turn or background work is active",
                });
              yield* ctx.ops.awaitRuntimeTeardown();
              const previousItemIdentityVersion = ctx.cell.itemIdentityVersion;
              ctx.cell.itemIdentityVersion = 2;
              ctx.ops.prepareTerminalEnvironment(yield* readMcpContext(threadInput.threadId));
              yield* ctx.ops
                .startReplacementAcpRuntime(threadInput.threadId, (candidate) =>
                  ctx.ops.commitReplacementSession(threadInput.threadId, candidate),
                )
                .pipe(
                  Effect.tapError(() =>
                    Effect.sync(() => {
                      ctx.cell.itemIdentityVersion = previousItemIdentityVersion;
                    }),
                  ),
                );
            }
            const now = yield* DateTime.now;
            const sessionId = yield* Ref.get(activeSessionId);
            if (sessionId === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: "ACP runtime did not produce a session id",
              });
            }
            const created = makeProviderThread({
              driver,
              providerInstanceId: options.instanceId,
              idAllocator,
              appThreadId: threadInput.threadId,
              providerSessionId: input.providerSessionId,
              nativeThreadId: sessionId,
              ...(ctx.cell.itemIdentityVersion === undefined
                ? {}
                : { itemIdentityVersion: ctx.cell.itemIdentityVersion }),
              now,
            });
            const replayedUsage = (yield* Ref.get(contextUsageBySessionId)).get(sessionId);
            const contextUsage =
              replayedUsage === undefined
                ? null
                : yield* ctx.ops.withModelContextWindow(sessionId, replayedUsage);
            if (contextUsage !== null) {
              yield* Ref.update(contextUsageBySessionId, (current) =>
                new Map(current).set(sessionId, contextUsage),
              );
            }
            const providerThread =
              threadInput.forceNewNativeThread && threadInput.existingProviderThread
                ? { ...created, id: threadInput.existingProviderThread.id }
                : { ...created, contextUsage };
            yield* Ref.update(providerThreadByNativeSessionId, (current) =>
              new Map(current).set(sessionId, providerThread),
            );
            return providerThread;
          }),
        );
      },
      (effect, threadInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterEnsureThreadError({
                driver,
                threadId: threadInput.threadId,
                cause,
              }),
          ),
        ),
    ),
    resumeThread: Effect.fn("AcpAdapterV2.resumeThread")(
      function* (threadInput: {
        readonly providerThread: OrchestrationV2ProviderThread;
        readonly modelSelection?: ModelSelection;
        readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
      }) {
        if (threadInput.providerThread.status === "error") {
          // A broken turn left this native history unusable; the caller recovers in a fresh session.
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: "The native session history is unusable.",
          });
        }
        return yield* runtimeTransitionPermit.withPermit(
          Effect.gen(function* () {
            yield* ctx.ops.awaitRuntimeTeardown();
            const sessionId = yield* nativeThreadId(driver, threadInput.providerThread);
            const previousItemIdentityVersion = ctx.cell.itemIdentityVersion;
            ctx.ops.useProviderThreadIdentity(threadInput.providerThread);
            const restorePreviousItemIdentity = Effect.sync(() => {
              ctx.cell.itemIdentityVersion = previousItemIdentityVersion;
            });
            const restartAfterInterrupt = yield* ctx.ops
              .restartRuntimeAfterTeardownIfRequired(threadInput.providerThread.appThreadId)
              .pipe(Effect.tapError(() => restorePreviousItemIdentity));
            if ((yield* Ref.get(activeSessionId)) !== sessionId || restartAfterInterrupt) {
              yield* Ref.set(snapshot, emptySnapshotState());
              const activated = yield* ctx.ops
                .activateSession(sessionId, threadInput.providerThread.appThreadId)
                .pipe(Effect.tapError(() => restorePreviousItemIdentity));
              yield* Ref.set(activeSessionId, activated.sessionId);
              yield* Ref.set(loadingSessionId, null);
              yield* ctx.ops.setActiveSessionSetup(activated);
              const nextSelection = threadInput.modelSelection ?? input.modelSelection;
              const nextRuntimePolicy = threadInput.runtimePolicy ?? input.runtimePolicy;
              yield* ctx.ops.configureSession(activated, nextSelection, nextRuntimePolicy);
              yield* Ref.set(activeSelection, nextSelection);
              yield* Ref.set(activeInteractionMode, nextRuntimePolicy.interactionMode);
            }
            const now = yield* DateTime.now;
            return {
              ...threadInput.providerThread,
              providerSessionId: input.providerSessionId,
              status: "idle" as const,
              updatedAt: now,
            };
          }),
        );
      },
      (effect, threadInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterResumeThreadError({
                driver,
                providerSessionId: input.providerSessionId,
                providerThreadId: threadInput.providerThread.id,
                cause,
              }),
          ),
        ),
    ),
    startTurn: ctx.ops.startTurn,
    ...(compactsContext
      ? {
          compactThread: Effect.fn("AcpAdapterV2.compactThread")(function* (
            turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
          ) {
            return yield* ctx.ops.startTurn({
              ...turnInput,
              message: { ...turnInput.message, text: "/compact" },
            });
          }),
        }
      : {}),
    steerTurn: Effect.fn("AcpAdapterV2.steerTurn")(
      function* (turnInput) {
        if (steersWithPrompt) return yield* ctx.ops.steerWithPrompt(turnInput);
        const steering = flavor.steering;
        // A text-only steer leaves attachments to the orchestrator's restart.
        if (
          steering === undefined ||
          (turnInput.message.attachments.length > 0 &&
            flavor.capabilities.turns.activeSteeringAcceptsAttachments === false)
        ) {
          return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
            driver,
            providerThreadId: turnInput.providerThread.id,
          });
        }
        const context = yield* Ref.get(activeTurn);
        if (
          context === null ||
          context.finalized ||
          context.providerTurnId !== turnInput.providerTurnId
        ) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
          });
        }
        const text = yield* providerMessageTextWithAttachmentPaths({
          text: turnInput.message.text,
          attachments: turnInput.message.attachments,
          resolveAttachmentPath: host.resolveAttachmentPath,
          resolveExtractedTextPath: host.resolveExtractedTextPath,
        });
        const images = yield* ctx.ops.imageAttachmentBlocks(turnInput.message.attachments);
        const isNativeSlashCommand = turnInput.message.text.trimStart().startsWith("/");
        const compactionMarker = (yield* Ref.get(compactionMarkers)).get(context.nativeThreadId);
        const seenAppContext =
          context.appContextOffered ??
          (yield* Ref.get(deliveredAppContext)).get(context.nativeThreadId);
        const appContextEntries = unsentAcpAppContext(
          turnInput.appContext,
          seenAppContext,
          isNativeSlashCommand,
        );
        const steerText =
          appContextEntries.length === 0
            ? text
            : text.length > 0
              ? `${appContextEntries.map(ProviderAdapter.formatExternalAppContextBlock).join("\n")}\n\n${text}`
              : appContextEntries.map(ProviderAdapter.formatExternalAppContextBlock).join("\n");
        const appContextSequence =
          appContextEntries.length === 0 ? 0 : ++context.appContextSequence;
        const steerId = yield* steering.send(
          ctx.cell.runtime,
          context.nativeThreadId,
          steerText,
          images,
        );
        let steerConfirmed = true;
        if (steerId !== undefined) {
          const injected = ctx.ops.steerInjection(steerId);
          // The agent reads a steer at its next step. One that lands after the last
          // step is dropped, and the turn settles right after; the orchestrator then
          // sends it as a follow-up. The bound keeps Stop from queueing behind a tool.
          const outcome = yield* Effect.raceFirst(
            Deferred.await(injected).pipe(Effect.as("injected" as const)),
            Deferred.await(context.promptWireSettled).pipe(Effect.as("settled" as const)),
          ).pipe(Effect.timeoutOption(STEER_DELIVERY_BOUND));
          steerInjections.delete(steerId);
          if (Option.contains(outcome, "settled") && !(yield* Deferred.isDone(injected))) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `Provider turn ${turnInput.providerTurnId} ended before it read the steering message.`,
            });
          }
          // A steer still unread at the bound may yet be dropped, so its notes stay unsent.
          steerConfirmed = yield* Deferred.isDone(injected);
        }
        if (
          steerConfirmed &&
          appContextEntries.length > 0 &&
          !context.interrupted &&
          (yield* Ref.get(compactionMarkers)).get(context.nativeThreadId) === compactionMarker
        ) {
          context.appContextOffered = mergeAcpAppContext(
            context.appContextOffered ??
              (yield* Ref.get(deliveredAppContext)).get(context.nativeThreadId),
            appContextEntries,
          );
          yield* ctx.ops.commitAcpAppContext({
            context,
            entries: appContextEntries,
            compactionMarker,
            sequence: appContextSequence,
          });
        }
      },
      (effect, turnInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            cause._tag === "ProviderAdapterSteerRunUnsupportedError"
              ? cause
              : new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                  cause,
                }),
          ),
        ),
    ),
    // The held turn already waits on these commands; their tool calls carry no task id,
    // so any id matches while one runs on this thread.
    ...(flavor.toolOutlivesPrompt === undefined
      ? {}
      : {
          awaitBackgroundTasks: Effect.fn("AcpAdapterV2.awaitBackgroundTasks")(function* ({
            providerThread,
            taskIds,
          }) {
            const outlives = flavor.toolOutlivesPrompt;
            const context = yield* Ref.get(activeTurn);
            const holdsCommand =
              outlives !== undefined &&
              ctx.cell.defersFinalizeForBackgroundWork &&
              context !== null &&
              !context.finalized &&
              context.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
              [...context.tools.values()].some(
                (tool) => toolStatus(tool.status) === "running" && outlives(tool),
              );
            return { matched: holdsCommand ? [...new Set(taskIds)] : [] };
          }),
        }),
    interruptTurn: Effect.fn("AcpAdapterV2.interruptTurn")(
      function* (turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput) {
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            yield* restore(runtimeTransitionPermit.take(1));
            // The runtime owns Stop through native confirmation or teardown, even if its caller leaves.
            const transitionFiber = yield* Effect.gen(function* () {
              const transition = yield* Effect.gen(function* () {
                const interruptContext = yield* Ref.get(activeTurn);
                const softSteerCandidate =
                  flavor.preserveRuntimeOnSettledInterrupt === true &&
                  turnInput.requestRuntimeRestart !== true &&
                  interruptContext?.providerTurnId === turnInput.providerTurnId;
                // Native return can precede its callback; drain responses under the permit and check wire settlement before cancel.
                let settledSoftInterrupt = false;
                if (softSteerCandidate && interruptContext !== null) {
                  const promptSettledUnderPermit = yield* runtimeCallbackPermit.withPermit(
                    ctx.ops.awaitAdmittedNativeResponses.pipe(
                      Effect.andThen(Effect.sync(() => interruptContext.promptSettled === true)),
                    ),
                  );
                  const wireSettled = yield* Deferred.isDone(interruptContext.promptWireSettled);
                  settledSoftInterrupt = promptSettledUnderPermit || wireSettled;
                }
                const restartRuntime =
                  !settledSoftInterrupt && turnInput.requestRuntimeRestart === true;
                const hardRestart =
                  restartRuntime && flavor.terminateRuntimeProcessGroupOnInterrupt === true;
                if (hardRestart) {
                  const teardownState = yield* Ref.get(runtimeTeardownState);
                  if (teardownState._tag === "Failed") {
                    return yield* teardownState.error;
                  }
                  if (teardownState._tag === "InProgress") {
                    yield* Effect.logInfo("ACP interrupt awaiting in-progress hard teardown", {
                      driver,
                      providerTurnId: turnInput.providerTurnId,
                    });
                    yield* Deferred.await(teardownState.completed);
                    return undefined;
                  }
                }
                const context = interruptContext;
                if (context?.providerTurnId !== turnInput.providerTurnId) {
                  // Contain orphan runtimes on Stop; session-wide teardown must not touch another active turn.
                  const containOrphanRuntime =
                    context === null && hardRestart && turnInput.requestRuntimeRestart === true;
                  yield* Effect.logWarning(
                    containOrphanRuntime
                      ? "ACP Stop raced a soft interrupt that cleared the turn; containing the orphan runtime"
                      : "ACP interrupt raced transport teardown or a prior Stop; treating as already interrupted",
                    {
                      driver,
                      requestedProviderTurnId: turnInput.providerTurnId,
                      activeProviderTurnId: context?.providerTurnId ?? null,
                      hardRestart,
                      requestRuntimeRestart: turnInput.requestRuntimeRestart === true,
                      teardownState: (yield* Ref.get(runtimeTeardownState))._tag,
                    },
                  );
                  if (containOrphanRuntime) {
                    const teardownBarrier = yield* Deferred.make<
                      void,
                      ProviderAdapter.ProviderAdapterProtocolError
                    >();
                    yield* runtimeCallbackPermit.withPermit(
                      Effect.gen(function* () {
                        yield* ctx.ops.awaitAdmittedNativeResponses;
                        const stoppedGeneration = yield* Ref.get(runtimeCallbackGeneration);
                        yield* ctx.ops.quarantineNativeTransportAtGeneration(stoppedGeneration);
                        yield* Ref.set(runtimeTeardownState, {
                          _tag: "InProgress",
                          completed: teardownBarrier,
                        });
                        yield* ctx.ops.advanceRuntimeCallbackGeneration;
                      }),
                    );
                    const orphanCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
                    yield* ctx.ops.quarantineStoppedRun();
                    yield* ctx.ops.cancelPendingRuntimeRequests();
                    yield* ctx.ops.terminalizeCarryoverSubagents(orphanCarryover);
                    const terminate = ctx.ops.terminateInterruptRuntime();
                    if (terminate === undefined) {
                      const error = new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail:
                          "ACP runtime does not expose its required process-group teardown; the session is poisoned",
                      });
                      yield* Ref.set(runtimeTeardownState, { _tag: "Failed", error });
                      yield* Deferred.fail(teardownBarrier, error).pipe(Effect.ignore);
                      return yield* error;
                    }
                    const teardownExit = yield* Effect.exit(terminate);
                    if (Exit.isFailure(teardownExit)) {
                      const error = new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail: pooled
                          ? "ACP orphan session teardown failed; the session is poisoned"
                          : "ACP orphan runtime process-group teardown failed; the session is poisoned",
                        payload: Cause.squash(teardownExit.cause),
                      });
                      yield* Ref.set(runtimeTeardownState, { _tag: "Failed", error });
                      yield* Deferred.fail(teardownBarrier, error).pipe(Effect.ignore);
                      return yield* error;
                    }
                    yield* Ref.set(runtimeRestartRequired, true);
                    yield* Ref.set(runtimeTeardownState, { _tag: "Idle" });
                    yield* Deferred.succeed(teardownBarrier, undefined).pipe(Effect.ignore);
                  }
                  return undefined;
                }
                const teardownBarrier = hardRestart
                  ? yield* Deferred.make<void, ProviderAdapter.ProviderAdapterProtocolError>()
                  : null;
                if (teardownBarrier !== null) {
                  yield* runtimeCallbackPermit.withPermit(
                    Effect.gen(function* () {
                      yield* ctx.ops.awaitAdmittedNativeResponses;
                      const stoppedGeneration = yield* Ref.get(runtimeCallbackGeneration);
                      yield* ctx.ops.quarantineNativeTransportAtGeneration(stoppedGeneration);
                      yield* Ref.set(runtimeTeardownState, {
                        _tag: "InProgress",
                        completed: teardownBarrier,
                      });
                      yield* ctx.ops.advanceRuntimeCallbackGeneration;
                    }),
                  );
                }
                return {
                  context,
                  restartRuntime,
                  hardRestart,
                  teardownBarrier,
                  settledSoftInterrupt,
                };
              });
              if (transition === undefined) return;
              const {
                context,
                restartRuntime,
                hardRestart,
                teardownBarrier,
                settledSoftInterrupt,
              } = transition;
              const poisonTeardown = Effect.fnUntraced(function* (
                detail: string,
                payload?: unknown,
              ) {
                const error = new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail,
                  ...(payload === undefined ? {} : { payload }),
                });
                yield* Ref.set(runtimeTeardownState, { _tag: "Failed", error });
                yield* Deferred.fail(teardownBarrier!, error).pipe(Effect.ignore);
                return error;
              });
              const runTransition = Effect.gen(function* () {
                context.interrupted = true;
                if (hardRestart || turnInput.requestRuntimeRestart === true) {
                  yield* ctx.ops.quarantineStoppedRun();
                }
                // A settled soft interrupt keeps background subagents, and with them their MCP calls.
                yield* ctx.ops.cancelPendingRuntimeRequests({
                  stopMcpCalls: !settledSoftInterrupt,
                });
                // Finalize before killing so projection catches up and concurrent interrupts see activeTurn cleared.
                if (
                  (hardRestart || context.promptSettled || settledSoftInterrupt) &&
                  !context.finalized
                ) {
                  yield* ctx.ops.finalizeTurn(context, "interrupted");
                }
                if (hardRestart) {
                  const terminate = ctx.ops.terminateInterruptRuntime();
                  if (terminate === undefined) {
                    return yield* poisonTeardown(
                      "ACP runtime does not expose its required process-group teardown; the session is poisoned",
                    ).pipe(Effect.flatMap(Effect.fail));
                  }
                  const teardownExit = yield* Effect.exit(terminate);
                  if (Exit.isFailure(teardownExit)) {
                    return yield* poisonTeardown(
                      pooled
                        ? "ACP session teardown failed; the session is poisoned"
                        : "ACP runtime process-group teardown failed; the session is poisoned",
                      Cause.squash(teardownExit.cause),
                    ).pipe(Effect.flatMap(Effect.fail));
                  }
                  yield* Ref.set(runtimeRestartRequired, true);
                  yield* Ref.set(runtimeTeardownState, { _tag: "Idle" });
                  yield* Deferred.succeed(teardownBarrier!, undefined).pipe(Effect.ignore);
                } else {
                  // Settled soft interrupts have no prompt to cancel; cancel could kill background subagents.
                  if (!settledSoftInterrupt) {
                    // Stop can win the race with the forked prompt fiber.
                    const admitted = yield* Effect.raceFirst(
                      Effect.raceFirst(
                        Deferred.await(context.promptDispatched),
                        Deferred.await(context.promptWireSettled),
                      ).pipe(Effect.as(true)),
                      Deferred.await(context.completed).pipe(Effect.as(false)),
                    ).pipe(Effect.timeoutOption(ProviderAdapter.PROVIDER_STOP_CONFIRM_TIMEOUT_MS));
                    if (Option.isNone(admitted)) {
                      yield* runtimeCallbackPermit.withPermit(
                        Effect.gen(function* () {
                          const generation = yield* Ref.get(runtimeCallbackGeneration);
                          yield* ctx.ops.quarantineNativeTransportAtGeneration(generation);
                          yield* ctx.ops.advanceRuntimeCallbackGeneration;
                          yield* Ref.set(runtimeRestartRequired, true);
                          yield* ctx.ops.finalizeTurn(context, "interrupted");
                        }),
                      );
                      if (ctx.cell.runtimeScope !== undefined)
                        yield* Scope.close(ctx.cell.runtimeScope, Exit.void);
                    } else if (admitted.value) {
                      yield* ctx.cell.runtime.cancel;
                    }
                  }
                  if (restartRuntime && flavor.restartRuntimeAfterInterrupt === true) {
                    yield* Ref.set(runtimeRestartRequired, true);
                  }
                }
                const stopped = yield* Deferred.await(context.completed).pipe(
                  Effect.timeoutOption(ProviderAdapter.PROVIDER_STOP_CONFIRM_TIMEOUT_MS),
                );
                // The turn stays open: the agent may still be working, and the user
                // decides whether to Force stop it.
                if (Option.isNone(stopped)) {
                  return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                    driver,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId: turnInput.providerTurnId,
                    timeoutMs: ProviderAdapter.PROVIDER_STOP_CONFIRM_TIMEOUT_MS,
                  });
                }
              });
              if (!hardRestart) {
                return yield* restore(runTransition);
              }
              return yield* runTransition.pipe(
                Effect.catchCause((cause) =>
                  Effect.gen(function* () {
                    const state = yield* Ref.get(runtimeTeardownState);
                    if (state._tag === "InProgress") {
                      yield* poisonTeardown(
                        "ACP hard teardown failed unexpectedly; the session is poisoned",
                        Cause.squash(cause),
                      );
                    }
                    return yield* Effect.failCause(cause);
                  }),
                ),
              );
            }).pipe(
              Effect.ensuring(runtimeTransitionPermit.release(1)),
              Effect.forkIn(sessionScope, { startImmediately: true, uninterruptible: true }),
            );
            return yield* restore(Fiber.join(transitionFiber));
          }),
        );
      },
      (effect, turnInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            cause._tag === "ProviderAdapterInterruptTimeoutError"
              ? cause
              : new ProviderAdapter.ProviderAdapterInterruptError({
                  driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                  cause,
                }),
          ),
        ),
    ),
    respondToRuntimeRequest: (requestInput) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* restore(runtimeTransitionPermit.take(1));
          return yield* Effect.gen(function* () {
            yield* ctx.ops.awaitRuntimeTeardown();
            const generation = yield* Ref.get(runtimeCallbackGeneration);
            const pending = yield* pendingRuntimeRequests.get(String(requestInput.requestId));
            if (pending === undefined || pending.generation !== generation) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `No pending ACP runtime request ${requestInput.requestId}`,
              });
            }
            const settled =
              pending.type === "user_input"
                ? yield* Deferred.succeed(pending.answers, requestInput.answers ?? null)
                : requestInput.decision === undefined
                  ? yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: `ACP approval request ${requestInput.requestId} requires a decision`,
                    })
                  : yield* Deferred.succeed(pending.decision, requestInput.decision);
            if (!settled) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `ACP runtime request ${requestInput.requestId} was already resolved`,
              });
            }
            yield* ctx.ops.awaitNativeResponseAcknowledgements([
              [pending.transportRequestId, pending.nativeResponseAcknowledgement],
            ]);
            yield* Deferred.await(pending.nativeResponseAcknowledgement);
          }).pipe(Effect.ensuring(runtimeTransitionPermit.release(1)));
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
              driver,
              requestId: requestInput.requestId,
              cause,
            }),
        ),
      ),
    readThreadSnapshot: Effect.fn("AcpAdapterV2.readThreadSnapshot")(
      function* (snapshotInput) {
        return yield* runtimeTransitionPermit.withPermit(
          Effect.gen(function* () {
            yield* ctx.ops.awaitRuntimeTeardown();
            ctx.ops.useProviderThreadIdentity(snapshotInput.providerThread);
            yield* ctx.ops.restartRuntimeAfterTeardownIfRequired(
              snapshotInput.providerThread.appThreadId,
            );
            const sessionId = yield* nativeThreadId(driver, snapshotInput.providerThread);
            if ((yield* Ref.get(activeSessionId)) !== sessionId) {
              if (!capabilities.threads.canReadThreadSnapshot) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail: "ACP driver does not support session/load snapshots",
                });
              }
              yield* Ref.set(snapshot, emptySnapshotState());
              const mcpContext = yield* readMcpContext(snapshotInput.providerThread.appThreadId);
              ctx.ops.prepareTerminalEnvironment(mcpContext, sessionId);
              yield* Ref.set(loadingSessionId, sessionId);
              const activated = yield* ctx.cell.runtime
                .loadSession(sessionId, yield* ctx.ops.activateMcpContext(mcpContext))
                .pipe(Effect.onError(() => Ref.set(loadingSessionId, null)));
              ctx.ops.rememberTerminalEnvironment(
                activated.sessionId,
                yield* readMcpContext(snapshotInput.providerThread.appThreadId),
              );
              yield* Ref.set(activeSessionId, activated.sessionId);
              yield* Ref.set(loadingSessionId, null);
              yield* ctx.ops.setActiveSessionSetup(activated);
              yield* Ref.set(activeSelection, null);
              yield* Ref.set(activeInteractionMode, null);
            }
            const state = yield* Ref.get(snapshot);
            const messages = state.order.flatMap((key) => {
              const message = state.messages.get(key);
              return message === undefined ||
                (message.text.trim().length === 0 && message.attachments.length === 0)
                ? []
                : [message];
            });
            const now = yield* DateTime.now;
            return {
              providerThread: {
                ...snapshotInput.providerThread,
                providerSessionId: input.providerSessionId,
                status: "idle" as const,
                updatedAt: now,
              },
              // Imports read only the transcript; turns reach orchestration as events.
              messages,
              reasoningMessageIds: [...state.reasoningIds],
              runtimeRequests: [],
              providerPayload: { protocol: ACP_PROTOCOL, sessionId },
            };
          }),
        );
      },
      (effect, snapshotInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                driver,
                providerThreadId: snapshotInput.providerThread.id,
                cause,
              }),
          ),
        ),
    ),
    rollbackThread: (rollbackInput) =>
      runtimeTransitionPermit
        .withPermit(
          Effect.gen(function* () {
            const currentTurn = yield* Ref.get(activeTurn);
            if (currentTurn !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `Cannot roll back ACP provider thread ${rollbackInput.providerThread.id} while turn ${currentTurn.providerTurnId} is active`,
              });
            }
            yield* ctx.ops.awaitRuntimeTeardown();
            ctx.cell.itemIdentityVersion = 2;
            ctx.ops.prepareTerminalEnvironment(
              yield* readMcpContext(rollbackInput.providerThread.appThreadId),
            );
            const replacement = yield* ctx.ops
              .startReplacementAcpRuntime(rollbackInput.providerThread.appThreadId, (candidate) =>
                ctx.ops.commitReplacementSession(
                  rollbackInput.providerThread.appThreadId,
                  candidate,
                ),
              )
              .pipe(Effect.retry({ times: 1 }));
            const now = yield* DateTime.now;
            return {
              providerThread: {
                ...rollbackInput.providerThread,
                nativeThreadRef: strongNativeRef(driver, replacement.sessionId),
                nativeConversationHeadRef: null,
                nativeMetadata: {
                  ...rollbackInput.providerThread.nativeMetadata,
                  itemIdentityVersion: 2 as const,
                },
                status: "idle" as const,
                updatedAt: now,
              },
              messages: [],
              runtimeRequests: [],
            };
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterRollbackThreadError({
                driver,
                providerThreadId: rollbackInput.providerThread.id,
                checkpointId: rollbackInput.target.checkpointId,
                cause,
              }),
          ),
        ),
    forkThread: Effect.fn("AcpAdapterV2.forkThread")(
      function* (forkInput) {
        return yield* runtimeTransitionPermit.withPermit(
          Effect.gen(function* () {
            yield* ctx.ops.awaitRuntimeTeardown();
            ctx.ops.useProviderThreadIdentity(forkInput.sourceProviderThread);
            yield* ctx.ops.restartRuntimeAfterTeardownIfRequired(
              forkInput.sourceProviderThread.appThreadId,
            );
            if (!capabilities.threads.canForkThread) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: "ACP driver did not negotiate session/fork",
              });
            }
            const forkMeta = forkFromTurnMetaFor(forkInput);
            if (forkMeta === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: "ACP session/fork can only fork the current session head",
              });
            }
            const sourceSessionId = yield* nativeThreadId(driver, forkInput.sourceProviderThread);
            const mcpContext = yield* readMcpContext(forkInput.targetThreadId);
            ctx.ops.prepareTerminalEnvironment(mcpContext);
            const forked = yield* ctx.cell.runtime.forkSession(
              sourceSessionId,
              yield* ctx.ops.activateMcpContext(mcpContext),
              forkMeta,
            );
            ctx.ops.rememberTerminalEnvironment(
              forked.sessionId,
              yield* readMcpContext(forkInput.targetThreadId),
            );
            yield* Ref.set(activeSessionId, forked.sessionId);
            yield* ctx.ops.setActiveSessionSetup(forked);
            yield* Ref.set(activeSelection, null);
            yield* Ref.set(activeInteractionMode, null);
            ctx.cell.itemIdentityVersion = 2;
            const now = yield* DateTime.now;
            const providerThread = makeProviderThread({
              driver,
              providerInstanceId: options.instanceId,
              idAllocator,
              appThreadId: forkInput.targetThreadId,
              providerSessionId: input.providerSessionId,
              nativeThreadId: forked.sessionId,
              itemIdentityVersion: 2,
              ...(forkInput.ownerNodeId === undefined
                ? {}
                : { ownerNodeId: forkInput.ownerNodeId }),
              forkedFrom: {
                providerThreadId: forkInput.sourceProviderThread.id,
                ...(forkInput.providerTurnId === undefined
                  ? {}
                  : { providerTurnId: forkInput.providerTurnId }),
              },
              now,
            });
            yield* Ref.update(providerThreadByNativeSessionId, (current) =>
              new Map(current).set(forked.sessionId, providerThread),
            );
            return providerThread;
          }),
        );
      },
      (effect, forkInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterForkThreadError({
                driver,
                providerThreadId: forkInput.sourceProviderThread.id,
                cause,
              }),
          ),
        ),
    ),
  };
  return sessionRuntime;
}
