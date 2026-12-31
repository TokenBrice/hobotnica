import type { ThreadId } from "@hobotnica/contracts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { AgentScope, AgentScopeThreadId } from "@hobotnica/shared/AgentScope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { makeAcpMcpOverAcpBridge, type AcpMcpOverAcpBridge } from "./mcpOverAcpBridge.ts";
import type * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import type { AcpMcpContext } from "./acpMcpLauncher.ts";
import { acpMcpActivation } from "./acpAdapterHelpers.ts";
import type { AcpAdapterV2RuntimeInput } from "./acpAdapter.types.ts";
import { emptySnapshotState, type AcpOps, type AcpSessionContext } from "./acpSession.ts";

export function makeAcpRuntimeLifecycleOps(ctx: AcpSessionContext) {
  const {
    mcpSessions,
    pooled,
    random,
    readMcpContext,
    flavor,
    driver,
    childProcessSpawner,
    agentScope,
  } = ctx.adapter;
  const {
    runtimeCallbackGeneration,
    loadingSessionId,
    runtimeCallbackPermit,
    runtimeRestartRequired,
    activeSessionId,
    activeSelection,
    activeInteractionMode,
    deliveredInstructions,
    deliveredAppContext,
    compactionMarkers,
    completedCompactionIds,
    snapshot,
    continuationPermit,
    continuationGeneration,
    stoppedRunQuarantine,
    interruptedToolCallIds,
    wakeBuffer,
    wakeReports,
    noWakeReports,
    continuationRequested,
    runningBackgroundTaskIds,
    detachedBackgroundCommands,
    endedBackgroundTaskIds,
    midTurnUnreportedCompletedTaskIds,
    handledBackgroundTaskIdsInActiveTurn,
    carryoverSubagents,
    suppressPostSettleMonitorPrompt,
    lastTurnRoute,
    activeSessionSetup,
  } = ctx.state;

  const registerRuntimeMcpContext = (
    mcpBridge: AcpMcpOverAcpBridge | undefined,
    { native }: AcpMcpContext,
  ) =>
    mcpBridge === undefined || native === undefined
      ? Effect.void
      : mcpBridge.registerServer(
          native.threadId,
          native.serverId,
          mcpSessions.read(native.threadId).pipe(
            Effect.map((session) =>
              session?.providerSessionId === native.credentialId
                ? {
                    endpoint: session.endpoint,
                    authorization: session.authorizationHeader,
                    ...(native.toolExposure === undefined
                      ? {}
                      : { toolExposure: native.toolExposure }),
                  }
                : undefined,
            ),
          ),
          (invalidate) =>
            mcpSessions.watchCredential(native.threadId, native.credentialId, invalidate),
        );

  const activateMcpContext = (mcpContext: AcpMcpContext) =>
    registerRuntimeMcpContext(ctx.cell.runtimeMcpBridge, mcpContext).pipe(
      Effect.as(acpMcpActivation(mcpContext)),
    );

  const makeRuntimeMcpBridge = Effect.fnUntraced(function* (
    mcpContext: AcpMcpContext,
    scope: Scope.Scope,
  ) {
    if (pooled) return undefined;
    const mcpBridge = yield* makeAcpMcpOverAcpBridge({
      allocateConnectionId: random.uuidV4(),
    });
    yield* registerRuntimeMcpContext(mcpBridge, mcpContext);
    yield* Scope.addFinalizer(scope, mcpBridge.dispose);
    return mcpBridge;
  });

  /**
   * Runs a session setup with the thread's MCP context. When the flavor names its failure an
   * HTTP MCP startup error, the session drops HTTP MCP for good and retries once over stdio,
   * first re-spawning the runtime when `respawnRuntime` is set (its own setup attached HTTP).
   */
  const withHttpMcpFallback = <A, R>(
    threadId: ThreadId | null,
    setup: (context: AcpMcpContext) => Effect.Effect<A, EffectAcpErrors.AcpError, R>,
    options?: { readonly respawnRuntime?: boolean },
  ) =>
    readMcpContext(threadId).pipe(
      Effect.flatMap((context) =>
        setup(context).pipe(
          Effect.catchIf(
            (error) =>
              context.httpServers.length > 0 &&
              flavor.retryWithoutHttpMcpOnStartupError?.(error) === true,
            () =>
              Effect.logWarning(
                "ACP session setup failed with HTTP MCP. Retrying without HTTP MCP.",
                { driver, threadId },
              ).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    ctx.cell.httpMcpDisabled = true;
                  }),
                ),
                Effect.andThen(
                  options?.respawnRuntime === true ? restartAcpRuntime(threadId) : Effect.void,
                ),
                Effect.andThen(Effect.suspend(() => setup({ ...context, httpServers: [] }))),
              ),
          ),
        ),
      ),
    );

  const spawnAcpRuntime = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
    mcpContext: AcpMcpContext,
    resumeSessionId?: string,
  ) {
    if (ctx.cell.runtimeScope !== undefined) {
      yield* Scope.close(ctx.cell.runtimeScope, Exit.void);
    }
    ctx.cell.runtimeScope = yield* Scope.make();
    ctx.cell.runtimeMcpBridge = yield* makeRuntimeMcpBridge(mcpContext, ctx.cell.runtimeScope);
    const runtimeGeneration = yield* Ref.get(runtimeCallbackGeneration);
    ctx.cell.openAgentRequests = new Set();
    ctx.cell.runtime = yield* flavor
      .makeRuntime(
        ctx.ops.makeRuntimeInput(
          runtimeGeneration,
          ctx.cell.openAgentRequests,
          mcpContext,
          ctx.cell.runtimeMcpBridge,
          resumeSessionId,
        ),
      )
      .pipe(
        Effect.provideService(Scope.Scope, ctx.cell.runtimeScope),
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
        Effect.provideService(AgentScope, agentScope),
        Effect.provideService(AgentScopeThreadId, threadId ?? undefined),
      );
  });

  const startAcpRuntime = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
    resumeSessionId?: string,
  ) {
    if (resumeSessionId !== undefined) yield* Ref.set(loadingSessionId, resumeSessionId);
    const startup = withHttpMcpFallback(
      threadId,
      Effect.fnUntraced(function* (mcpContext) {
        yield* spawnAcpRuntime(threadId, mcpContext, resumeSessionId);
        yield* ctx.ops.wireAcpRuntimeHandlers(
          ctx.cell.runtime,
          yield* Ref.get(runtimeCallbackGeneration),
        );
        return yield* ctx.cell.runtime.start();
      }),
    );
    return yield* (flavor.withRuntimeStartup?.(startup) ?? startup).pipe(
      Effect.onError(() => Ref.set(loadingSessionId, null)),
    );
  });

  const restartAcpRuntime = Effect.fnUntraced(function* (threadId: ThreadId | null) {
    yield* spawnAcpRuntime(threadId, yield* readMcpContext(threadId));
    yield* ctx.ops.wireAcpRuntimeHandlers(
      ctx.cell.runtime,
      yield* Ref.get(runtimeCallbackGeneration),
    );
  });

  /**
   * A replacement opens a new native session, so it tries HTTP MCP again; the live session keeps
   * its stdio fallback when the replacement never commits.
   */
  const startReplacementAcpRuntime = (
    threadId: ThreadId | null,
    commitSessionState: (
      replacement: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    ) => Effect.Effect<void>,
  ) =>
    Effect.suspend(() => {
      const previousHttpMcpDisabled = ctx.cell.httpMcpDisabled;
      ctx.cell.httpMcpDisabled = false;
      return replaceAcpRuntime(threadId, commitSessionState).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            ctx.cell.httpMcpDisabled = previousHttpMcpDisabled;
          }),
        ),
      );
    });

  const replaceAcpRuntime = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
    commitSessionState: (
      replacement: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    ) => Effect.Effect<void>,
  ) {
    const previousScope = ctx.cell.runtimeScope;
    const previousGeneration = yield* Ref.get(runtimeCallbackGeneration);
    yield* runtimeCallbackPermit.withPermit(ctx.ops.awaitAdmittedNativeResponses);

    type CandidateLifecycle =
      | { readonly _tag: "Starting" }
      | { readonly _tag: "Terminated"; readonly error: EffectAcpErrors.AcpError }
      | { readonly _tag: "Committed" };
    const startCandidate = Effect.fnUntraced(function* (mcpContext: AcpMcpContext) {
      // Keep live callbacks active until replacement startup succeeds.
      const replacementGeneration = yield* ctx.ops.allocateRuntimeCallbackGeneration;
      const replacementScope = yield* Scope.make();
      const replacementAgentRequests = new Set<string>();
      const candidateLifecycle = yield* Ref.make<CandidateLifecycle>({ _tag: "Starting" });
      const handleCandidateTermination: AcpAdapterV2RuntimeInput["onTermination"] = (error) =>
        Ref.modify(
          candidateLifecycle,
          (current): readonly [Effect.Effect<void>, CandidateLifecycle] => {
            if (current._tag === "Committed") {
              return [
                ctx.ops.handleRuntimeTerminationAtGeneration(replacementGeneration, error),
                current,
              ];
            }
            return [
              Effect.void,
              current._tag === "Terminated" ? current : ({ _tag: "Terminated", error } as const),
            ];
          },
        ).pipe(Effect.flatten);
      const stagedSessionUpdates: Array<EffectAcpSchema.SessionNotification> = [];
      let handleCandidateSessionUpdate: (
        notification: EffectAcpSchema.SessionNotification,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError> = (notification) =>
        Effect.sync(() => {
          stagedSessionUpdates.push(notification);
        });
      return yield* Effect.gen(function* () {
        const replacementMcpBridge = yield* makeRuntimeMcpBridge(mcpContext, replacementScope);
        const replacementRuntime = yield* flavor
          .makeRuntime(
            ctx.ops.makeRuntimeInput(
              replacementGeneration,
              replacementAgentRequests,
              mcpContext,
              replacementMcpBridge,
              undefined,
              handleCandidateTermination,
            ),
          )
          .pipe(
            Effect.provideService(Scope.Scope, replacementScope),
            Effect.provideService(SecureRandom.SecureRandom, random),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
            Effect.provideService(AgentScope, agentScope),
            Effect.provideService(AgentScopeThreadId, threadId ?? undefined),
          );
        yield* replacementRuntime.handleSessionUpdate((notification) =>
          Effect.suspend(() => handleCandidateSessionUpdate(notification)),
        );
        yield* ctx.ops.wireAcpRuntimeMcpHandlers(replacementRuntime, replacementMcpBridge);
        const started = yield* replacementRuntime.start();
        return {
          replacementRuntime,
          started,
          replacementMcpBridge,
          replacementGeneration,
          replacementScope,
          replacementAgentRequests,
          candidateLifecycle,
          stagedSessionUpdates,
          streamCandidateSessionUpdates: () => {
            handleCandidateSessionUpdate = (notification) =>
              ctx.ops.projectAcpRuntimeSessionUpdate(replacementGeneration, notification);
          },
        };
      }).pipe(
        Effect.onError(() =>
          runtimeCallbackPermit
            .withPermit(ctx.ops.quarantineNativeTransportAtGeneration(replacementGeneration))
            .pipe(Effect.ensuring(Scope.close(replacementScope, Exit.void).pipe(Effect.ignore))),
        ),
      );
    });
    const startup = withHttpMcpFallback(threadId, startCandidate);
    const {
      replacementRuntime,
      started,
      replacementMcpBridge,
      replacementGeneration,
      replacementScope,
      replacementAgentRequests,
      candidateLifecycle,
      stagedSessionUpdates,
      streamCandidateSessionUpdates,
    } = yield* flavor.withRuntimeStartup?.(startup) ?? startup;

    yield* runtimeCallbackPermit
      .withPermit(
        Effect.uninterruptible(
          Effect.gen(function* () {
            yield* ctx.ops.awaitAdmittedNativeResponses;
            yield* ctx.ops.wireAcpRuntimeHandlers(replacementRuntime, replacementGeneration, {
              sessionUpdates: false,
              mcp: false,
              scope: replacementScope,
            });
            const lifecycle = yield* Ref.modify(
              candidateLifecycle,
              (current): readonly [CandidateLifecycle, CandidateLifecycle] =>
                current._tag === "Terminated"
                  ? [current, current]
                  : [{ _tag: "Committed" }, { _tag: "Committed" }],
            );
            if (lifecycle._tag === "Terminated") {
              return yield* lifecycle.error;
            }
            yield* ctx.ops.quarantineNativeTransportAtGeneration(previousGeneration);
            ctx.cell.runtime = replacementRuntime;
            ctx.cell.runtimeScope = replacementScope;
            ctx.cell.runtimeMcpBridge = replacementMcpBridge;
            ctx.cell.openAgentRequests = replacementAgentRequests;
            yield* Ref.set(runtimeCallbackGeneration, replacementGeneration);
            yield* commitSessionState(started);
            while (true) {
              const buffered = stagedSessionUpdates.splice(0, stagedSessionUpdates.length);
              if (buffered.length === 0) {
                streamCandidateSessionUpdates();
                break;
              }
              yield* Effect.forEach(
                buffered,
                (notification) =>
                  ctx.ops.projectAcpRuntimeSessionUpdateEffect(notification).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logError("failed to replay staged ACP session update", {
                        driver,
                        cause,
                      }),
                    ),
                  ),
                { discard: true },
              );
            }
            yield* ctx.ops.cancelPendingRuntimeRequests();
            if (previousScope !== undefined) {
              yield* Scope.close(previousScope, Exit.void).pipe(
                Effect.catchCause((cause) =>
                  Effect.logError("failed to close replaced ACP runtime scope", {
                    driver,
                    cause,
                  }),
                ),
              );
            }
          }),
        ),
      )
      .pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit)
            ? Ref.get(candidateLifecycle).pipe(
                Effect.flatMap((lifecycle) =>
                  lifecycle._tag === "Committed"
                    ? Effect.void
                    : Scope.close(replacementScope, Exit.void).pipe(Effect.ignore),
                ),
              )
            : Effect.void,
        ),
      );
    return started;
  });

  const commitReplacementSession = Effect.fn("AcpAdapterV2.commitReplacementSession")(function* (
    threadId: ThreadId | null,
    candidate: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  ) {
    yield* Ref.set(runtimeRestartRequired, false);
    ctx.cell.listedToolsRole = undefined;
    yield* Ref.set(activeSessionId, candidate.sessionId);
    yield* ctx.ops.setActiveSessionSetup(candidate);
    yield* Ref.set(activeSelection, null);
    yield* Ref.set(activeInteractionMode, null);
    yield* Ref.set(deliveredInstructions, new Map());
    yield* Ref.set(deliveredAppContext, new Map());
    yield* Ref.set(compactionMarkers, new Map());
    yield* Ref.set(completedCompactionIds, new Set());
    if (snapshot !== undefined) yield* Ref.set(snapshot, emptySnapshotState());
    yield* continuationPermit.withPermit(
      Effect.gen(function* () {
        yield* Ref.update(continuationGeneration, (value) => value + 1);
        yield* Ref.set(stoppedRunQuarantine, false);
        yield* Ref.set(interruptedToolCallIds, null);
        yield* Ref.set(wakeBuffer, []);
        yield* Ref.set(wakeReports, noWakeReports);
        yield* Ref.set(continuationRequested, false);
        yield* Ref.set(runningBackgroundTaskIds, new Set());
        yield* Ref.set(detachedBackgroundCommands, new Map());
        yield* Ref.set(endedBackgroundTaskIds, new Set());
        yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
        yield* Ref.set(handledBackgroundTaskIdsInActiveTurn, new Set());
        const previousCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
        if (previousCarryover !== null) {
          yield* Effect.forEach(
            previousCarryover.subagents,
            ctx.ops.stopSubagentTranscriptFollower,
            { discard: true },
          );
        }
        yield* Ref.set(suppressPostSettleMonitorPrompt, false);
        yield* Ref.set(lastTurnRoute, null);
      }),
    );
  });

  /**
   * An agent keeps the tools it listed at session setup, so a gained or lost Chief of Staff role
   * needs a new process. Runs between turns, under the transition permit.
   */
  const retireRuntimeForToolRole = Effect.fn("AcpAdapterV2.retireRuntimeForToolRole")(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    const role = turnInput.appThread.chiefOfStaffScope ?? null;
    const listed = ctx.cell.listedToolsRole;
    if (listed === undefined) {
      ctx.cell.listedToolsRole = role;
      return;
    }
    // A tool proxy lists the same direct tools for either scope and searches the rest live.
    const sameTools =
      flavor.mcpToolExposure === "deferred-proxy"
        ? (listed === null) === (role === null)
        : listed === role;
    if (
      sameTools ||
      (yield* mcpSessions.read(turnInput.threadId)) === undefined ||
      // Without a reopen the restart would lose the conversation.
      !(ctx.cell.negotiated.canLoadSession || ctx.cell.negotiated.canResumeSession) ||
      // The old role stays recorded, so a turn after the work ends restarts instead.
      (yield* ctx.ops.sessionHasPendingBackgroundWork)
    )
      return;
    yield* runtimeCallbackPermit.withPermit(
      Effect.gen(function* () {
        yield* ctx.ops.awaitAdmittedNativeResponses;
        yield* ctx.ops.quarantineNativeTransportAtGeneration(
          yield* Ref.get(runtimeCallbackGeneration),
        );
        yield* ctx.ops.advanceRuntimeCallbackGeneration;
        yield* Ref.set(runtimeRestartRequired, true);
      }),
    );
    yield* ctx.ops.cancelPendingRuntimeRequests();
  });

  const restartRuntimeAfterTeardownIfRequired = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
  ) {
    const restartRequired = yield* Ref.get(runtimeRestartRequired);
    if (!restartRequired) return false;
    yield* restartAcpRuntime(threadId);
    yield* Ref.set(runtimeRestartRequired, false);
    ctx.cell.listedToolsRole = undefined;
    yield* Ref.set(activeSessionId, null);
    yield* Ref.set(activeSessionSetup, null);
    yield* ctx.ops.resetPublishedCatalogKey;
    yield* Ref.set(activeSelection, null);
    yield* Ref.set(activeInteractionMode, null);
    yield* Ref.set(interruptedToolCallIds, null);
    // A failed prompt may have been dropped, so the fresh runtime sends T3's notes again.
    yield* Ref.set(deliveredInstructions, new Map());
    yield* Ref.set(deliveredAppContext, new Map());
    yield* Ref.set(compactionMarkers, new Map());
    yield* Ref.set(completedCompactionIds, new Set());
    if (snapshot !== undefined) yield* Ref.set(snapshot, emptySnapshotState());
    return true;
  });
  return {
    activateMcpContext,
    withHttpMcpFallback,
    startAcpRuntime,
    startReplacementAcpRuntime,
    commitReplacementSession,
    retireRuntimeForToolRole,
    restartRuntimeAfterTeardownIfRequired,
  } satisfies Pick<
    AcpOps,
    | "activateMcpContext"
    | "withHttpMcpFallback"
    | "startAcpRuntime"
    | "startReplacementAcpRuntime"
    | "commitReplacementSession"
    | "retireRuntimeForToolRole"
    | "restartRuntimeAfterTeardownIfRequired"
  >;
}

export function closeAcpSession(
  ctx: AcpSessionContext,
  started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
) {
  const { pooled } = ctx.adapter;
  const {
    continuationPermit,
    continuationClosed,
    continuationGeneration,
    activeSessionSetup,
    activeTurn,
    pendingRuntimeRequests,
    runtimeTransitionPermit,
    runtimeTeardownState,
    runtimeRestartRequired,
  } = ctx.state;
  return Effect.gen(function* () {
    yield* continuationPermit.withPermit(
      Effect.gen(function* () {
        yield* Ref.set(continuationClosed, true);
        yield* Ref.update(continuationGeneration, (value) => value + 1);
      }),
    );
    // A session released mid-prompt (worktree handoff) never sees its prompt settle.
    const openTurn = yield* Ref.get(activeTurn);
    if (openTurn !== null && !openTurn.finalized) {
      openTurn.interrupted = true;
      yield* Deferred.succeed(openTurn.promptAdmissionAborted, undefined);
      yield* ctx.ops.finalizeTurn(openTurn, "interrupted");
    }
    const requests = yield* pendingRuntimeRequests.values;
    yield* Effect.forEach(
      requests,
      (request) =>
        request.type === "approval"
          ? Deferred.succeed(request.decision, "cancel").pipe(Effect.ignore)
          : Deferred.succeed(request.answers, null).pipe(Effect.ignore),
      { discard: true },
    );
    const closingError = new EffectAcpErrors.AcpTransportError({
      detail: "The ACP session closed before its admitted response reached the transport",
      cause: "ACP session transport closed",
    });
    yield* Effect.forEach(
      requests,
      (request) => Deferred.fail(request.nativeResponseAcknowledgement, closingError),
      { discard: true },
    );
    const transportHadOutstandingResponses = yield* ctx.ops.closeNativeTransport;
    // A restarted runtime can be another agent version, with its own capabilities.
    const { initializeResult } = (yield* Ref.get(activeSessionSetup)) ?? started;
    const sessionCapabilities = initializeResult.agentCapabilities?.sessionCapabilities;
    if (pooled) {
      yield* ctx.cell.runtime.closeSession().pipe(Effect.ignore);
    } else if (sessionCapabilities?.close != null) {
      yield* runtimeTransitionPermit.withPermitsIfAvailable(1)(
        Effect.gen(function* () {
          const teardownState = yield* Ref.get(runtimeTeardownState);
          const restartRequired = yield* Ref.get(runtimeRestartRequired);
          if (
            teardownState._tag === "Idle" &&
            !restartRequired &&
            !transportHadOutstandingResponses
          ) {
            // Finalizers can't be interrupted, so an agent that never
            // answers would keep its process and this scope open.
            yield* ctx.cell.runtime
              .closeSession()
              .pipe(Effect.timeoutOption("10 seconds"), Effect.ignore);
          }
        }),
      );
    }
    if (ctx.cell.runtimeScope !== undefined) {
      yield* Scope.close(ctx.cell.runtimeScope, Exit.void).pipe(Effect.ignore);
    }
  });
}
