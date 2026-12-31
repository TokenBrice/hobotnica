import { isDelegatedAppThread } from "@hobotnica/contracts";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import { buildCodexTurnStartParams } from "./codexTurnStart.ts";
import { toProtocolError } from "./codexAppServer.ts";
import type { ActiveCodexTurnContext, PendingCodexRootTurn } from "./CodexAdapterV2.types.ts";
import { getNativeThreadId } from "./CodexAdapterV2.protocol.ts";
import {
  codexCyberAccess,
  codexThreadLoadParams,
  holdsChiefOfStaffInstructions,
  withChiefOfStaffInstructions,
  withCodexCatalogEffort,
} from "./CodexAdapterV2.threads.ts";
import { isDescendantCodexTurn } from "./CodexAdapterV2.items.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexRuntime = (ctx: CodexSessionContext) => {
  const { mcpSessions, adapterOptions, client, scope } = ctx.adapter;
  const {
    appThreadByNativeThread,
    additionalContextByThread,
    settledTurns,
    activeTurns,
    turnTerminalizationPermit,
    pendingRootTurns,
    goalActivations,
    capacityContinuations,
    turnWaiters,
    interruptingNativeTurns,
    runningCommandItemsByTurn,
    goalStops,
    subagentThreads,
  } = ctx.state;
  const { input, ops } = ctx;

  // Unloading a native thread kills its terminals and strands its native subagents. A parent turn
  // can settle and be forgotten before its child, so walk up from each candidate instead.
  const nativeThreadHasLiveWork = Effect.fnUntraced(function* (nativeThreadId: string) {
    const belongsToThread = (context: ActiveCodexTurnContext) => {
      let current: ActiveCodexTurnContext | undefined = context;
      while (current !== undefined) {
        if (current.providerThread.nativeThreadRef?.nativeId === nativeThreadId) return true;
        current = current.subagent?.parentContext;
      }
      return false;
    };
    for (const subagent of (yield* Ref.get(subagentThreads)).values()) {
      if (subagent.task.status === "running" && belongsToThread(subagent.parentContext))
        return true;
    }
    const active = yield* Ref.get(activeTurns);
    for (const context of [...active.values(), ...(yield* Ref.get(settledTurns)).values()]) {
      if (!belongsToThread(context)) continue;
      if (context.subagent !== null && active.has(context.nativeTurnId)) return true;
      if (yield* ops.turnHasRetainedBackgroundWork(context.nativeTurnId)) return true;
    }
    return false;
  });

  /**
   * Notes on the provider thread that its conversation holds the role's instructions, before Codex
   * can read them. The note outlives this session, so a later turn without the role can revoke them.
   */
  const recordChiefOfStaffInstructions = Effect.fn("CodexAdapterV2.recordChiefOfStaffInstructions")(
    function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) {
      const { appThread, runtimePolicy } = turnInput;
      if (
        appThread.chiefOfStaffScope === undefined ||
        isDelegatedAppThread(appThread) ||
        runtimePolicy.workspaceAccess === "read_only"
      )
        return turnInput;
      const providerThread = {
        ...withChiefOfStaffInstructions(turnInput.providerThread),
        updatedAt: yield* DateTime.now,
      };
      yield* ops.emitProviderEvent({
        type: "provider_thread.updated",
        driver: CODEX_PROVIDER,
        providerThread,
      });
      return { ...turnInput, providerThread };
    },
  );

  const startNativeTurn = Effect.fn("CodexAdapterV2.startNativeTurn")(function* (
    requestedInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    codexInput: ReadonlyArray<CodexSchema.V2TurnStartParams__UserInput>,
  ) {
    const threadId = yield* getNativeThreadId(requestedInput.providerThread);
    const mcpSession = yield* mcpSessions.read(requestedInput.threadId);
    const heldChiefOfStaffInstructions = holdsChiefOfStaffInstructions(
      requestedInput.providerThread,
    );
    const turnInput =
      mcpSession === undefined || heldChiefOfStaffInstructions
        ? requestedInput
        : yield* recordChiefOfStaffInstructions(requestedInput);
    // A thread can reach its first turn without ensureThread or resumeThread, like a fork.
    if (!appThreadByNativeThread.has(threadId)) {
      appThreadByNativeThread.set(threadId, turnInput.threadId);
      yield* ops.reportStartupPhase();
    }
    const models = adapterOptions.models === undefined ? [] : yield* adapterOptions.models;
    const config = yield* ops.readThreadConfig(turnInput.runtimePolicy.cwd);
    const configuredReasoningSummary = config?.model_reasoning_summary ?? undefined;
    const enabled = yield* adapterOptions.backgroundCompaction ?? Effect.succeed(false);
    const loaded = ctx.state.loadedBackgroundCompaction.get(threadId);
    const role = turnInput.appThread.chiefOfStaffScope ?? null;
    const listedRole = ctx.state.listedToolsRole.get(threadId);
    // Only a fresh load changes async compaction or lists the MCP tools a changed role offers.
    // Keep the current MCP overrides if config/read failed. While background work is live, `loaded`
    // and `listedRole` keep the old values so a later turn reloads.
    if (
      (loaded === "unloaded" ||
        (config !== undefined &&
          loaded !== undefined &&
          (loaded !== enabled ||
            (mcpSession !== undefined && listedRole !== undefined && listedRole !== role)))) &&
      !(yield* nativeThreadHasLiveWork(threadId))
    ) {
      if (loaded !== "unloaded") {
        yield* ops
          .unsubscribeNativeThread(threadId)
          .pipe(ops.withAppServerDeadline("thread/unsubscribe"));
        ctx.state.loadedBackgroundCompaction.set(threadId, "unloaded");
      }
      yield* ops
        .resumeNativeThread(threadId, {
          excludeTurns: true,
          ...codexThreadLoadParams({
            threadId: turnInput.threadId,
            mcpSession,
            config,
            models,
            modelSelection: turnInput.modelSelection,
            runtimePolicy: turnInput.runtimePolicy,
            delegatedContextWindow: adapterOptions.settings.delegatedContextWindow,
            backgroundCompaction: enabled,
            supportsCompactionThreshold: ctx.cell.supportsCompactionThreshold,
          }),
        })
        .pipe(
          ops.withAppServerDeadline("thread/resume"),
          // Keep the sentinel so a failed reload still resumes before the next turn/start.
          Effect.onError(() =>
            Effect.sync(() => {
              ctx.state.loadedBackgroundCompaction.set(threadId, "unloaded");
            }),
          ),
        );
      ctx.state.loadedBackgroundCompaction.set(threadId, enabled);
      ctx.state.listedToolsRole.set(threadId, role);
    } else if (listedRole === undefined) {
      ctx.state.listedToolsRole.set(threadId, role);
    }
    const turnStartParams = yield* buildCodexTurnStartParams({
      cyberAccess: codexCyberAccess(models, turnInput.modelSelection.model),
      nativeThreadId: threadId,
      codexInput,
      providerTurnOrdinal: turnInput.providerTurnOrdinal,
      runtimePolicy: turnInput.runtimePolicy,
      modelSelection: withCodexCatalogEffort(models, turnInput.modelSelection),
      hasHobotnicaMcp: mcpSession !== undefined,
      browserToolsAvailable: mcpSession?.browserToolsAvailable === true,
      forge: mcpSession?.forge,
      subagent: isDelegatedAppThread(turnInput.appThread),
      chiefOfStaffScope: turnInput.appThread.chiefOfStaffScope,
      heldChiefOfStaffInstructions,
      omitServiceTier: adapterOptions.resolveRuntime !== undefined,
      ...(turnInput.appContext === undefined ? {} : { appContext: turnInput.appContext }),
      ...(configuredReasoningSummary === undefined ? {} : { configuredReasoningSummary }),
    });
    const appContextUpdatedAt = new Map(
      (turnInput.appContext ?? [])
        .filter((entry) => entry.updatedAt !== undefined)
        .map((entry) => [entry.key, entry.updatedAt!] as const),
    );
    const admitted = yield* Deferred.make<ActiveCodexTurnContext | undefined>();
    const pendingTurn = {
      turnInput,
      hasPrompt: codexInput.length > 0,
      admitted,
      earlyEvents: [],
    };
    // The caller can leave while Codex still owns the in-flight start.
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* ops.reservePendingRootTurn(threadId, pendingTurn);
        const request = yield* Effect.gen(function* () {
          yield* Ref.update(additionalContextByThread, (current) => {
            const next = new Map(current);
            if (turnStartParams.additionalContext) {
              next.set(
                threadId,
                Object.fromEntries(
                  Object.entries(turnStartParams.additionalContext).map(([key, entry]) => {
                    const updatedAt =
                      entry.kind === "untrusted" ? appContextUpdatedAt.get(key) : undefined;
                    return [
                      key,
                      updatedAt === undefined ? entry : { ...entry, updatedAt },
                    ] as const;
                  }),
                ),
              );
            } else {
              next.delete(threadId);
            }
            return next;
          });
          // Completion can remove the old context while turn/start is in flight.
          const previousTurns = new Map([
            ...(yield* Ref.get(settledTurns)),
            ...(yield* Ref.get(activeTurns)),
          ]);
          const started = yield* client
            .request("turn/start", turnStartParams)
            .pipe(ops.withAppServerDeadline("turn/start"));
          yield* turnTerminalizationPermit.withPermits(1)(
            Effect.gen(function* () {
              const previousTurn =
                previousTurns.get(started.turn.id) ??
                (yield* Ref.get(activeTurns)).get(started.turn.id);
              if (
                previousTurn !== undefined &&
                previousTurn.input.attemptId !== turnInput.attemptId
              ) {
                return yield* toProtocolError(
                  "Codex returned a turn belonging to an earlier run. Stop the existing turn before retrying this message.",
                );
              }
              if ((yield* Ref.get(pendingRootTurns)).get(threadId) !== pendingTurn) return;
              yield* ops.admitPendingRootTurn(
                threadId,
                pendingTurn,
                started.turn,
                started.turn.startedAt === null,
              );
            }),
          );
        }).pipe(
          Effect.ensuring(
            ops
              .clearPendingRootTurn(threadId, pendingTurn)
              .pipe(Effect.andThen(Deferred.succeed(admitted, undefined))),
          ),
          Effect.forkIn(scope, { uninterruptible: false, startImmediately: true }),
        );
        yield* restore(Fiber.join(request)).pipe(
          Effect.onInterrupt(() => stopPendingRootTurn(pendingTurn).pipe(Effect.asVoid)),
        );
      }),
    );
  });

  const stopPendingRootTurn = Effect.fnUntraced(
    function* (pending: PendingCodexRootTurn, requestRuntimeRestart?: boolean) {
      if (requestRuntimeRestart) pending.requestRuntimeRestart = true;
      if (pending.stop !== undefined) return pending.stop;
      const threadId = pending.turnInput.providerThread.nativeThreadRef?.nativeId;
      const activation = threadId == null ? undefined : goalActivations.get(threadId);
      if (activation !== undefined) activation.stopped = true;
      const stop = yield* Effect.gen(function* () {
        const context = yield* Deferred.await(pending.admitted);
        if (context === undefined) return;
        if (context.nativeStartReady !== undefined) {
          yield* Deferred.await(context.nativeStartReady).pipe(
            ops.withAppServerDeadline("turn/started"),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterInterruptError({
                  driver: CODEX_PROVIDER,
                  providerThreadId: context.providerThread.id,
                  providerTurnId: context.providerTurnId,
                  cause,
                }),
            ),
          );
        }
        if ((yield* Ref.get(activeTurns)).get(context.nativeTurnId) !== context) return;
        yield* interruptTurn({
          providerThread: context.providerThread,
          providerTurnId: context.providerTurnId,
          ...(pending.requestRuntimeRestart ? { requestRuntimeRestart: true } : {}),
        });
      }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("orchestration-v2.codex-stop-pending-start-failed", { cause }),
        ),
        Effect.forkIn(scope, { uninterruptible: false }),
      );
      pending.stop = stop;
      return stop;
    },
    turnTerminalizationPermit.withPermits(1),
    Effect.uninterruptible,
  );

  const interruptTurn: CodexOps["interruptTurn"] = Effect.fn("CodexAdapterV2.interruptTurn")(
    function* (requestedInput: ProviderAdapter.ProviderAdapterV2InterruptInput) {
      const nativeThreadId = requestedInput.providerThread.nativeThreadRef?.nativeId;
      const capacityRetry =
        nativeThreadId == null ? undefined : capacityContinuations.get(nativeThreadId)?.context;
      const startingRetry =
        capacityRetry?.providerTurnId === ops.latestRunTurnId(requestedInput.providerTurnId)
          ? capacityRetry
          : undefined;
      if (startingRetry?.capacityRetryPending !== undefined) {
        const started = yield* Deferred.await(startingRetry.capacityRetryPending).pipe(
          Effect.timeoutOption("10 seconds"),
        );
        if (Option.isNone(started))
          return yield* toProtocolError(
            "Codex did not start the capacity retry within 10 seconds; Stop could not be delivered.",
          );
      }
      const pendingStart = yield* turnTerminalizationPermit.withPermits(1)(
        Effect.gen(function* () {
          if (nativeThreadId == null) return;
          const pending = (yield* Ref.get(pendingRootTurns)).get(nativeThreadId);
          if (pending === undefined) return;
          const isKnown = [
            ...(yield* Ref.get(activeTurns)).values(),
            ...(yield* Ref.get(settledTurns)).values(),
          ].some((turn) => turn.providerTurnId === requestedInput.providerTurnId);
          if (!isKnown) return pending;
        }),
      );
      if (
        pendingStart !== undefined &&
        (yield* Deferred.await(pendingStart.admitted))?.providerTurnId ===
          requestedInput.providerTurnId
      ) {
        const stop = yield* stopPendingRootTurn(pendingStart, requestedInput.requestRuntimeRestart);
        yield* Fiber.join(stop);
        return;
      }
      const { turnInput, goalTurns } = yield* ops.resolveGoalStopTarget(requestedInput);
      const [activeTurnContexts, settledTurnContexts] =
        yield* turnTerminalizationPermit.withPermits(1)(
          Effect.gen(function* () {
            return [
              Array.from((yield* Ref.get(activeTurns)).values()),
              Array.from((yield* Ref.get(settledTurns)).values()),
            ] as const;
          }),
        );
      const activeTurn =
        activeTurnContexts.find(
          (candidate) => candidate.providerTurnId === turnInput.providerTurnId,
        ) ??
        (turnInput.requestRuntimeRestart === true
          ? settledTurnContexts.find(
              (candidate) => candidate.providerThread.id === turnInput.providerThread.id,
            )
          : undefined);
      const lineageRoots = Array.from(
        new Set([
          ...(activeTurn === undefined ? [] : [activeTurn]),
          ...(startingRetry === undefined ? [] : [startingRetry]),
          ...goalTurns,
        ]),
      );
      const inLineage = (context: ActiveCodexTurnContext) =>
        lineageRoots.some((root) => context === root || isDescendantCodexTurn(context, root));
      const interruptTargetContexts = [
        ...(activeTurn === undefined ? [] : [activeTurn]),
        ...activeTurnContexts.filter(
          (candidate) => candidate !== activeTurn && inLineage(candidate),
        ),
        ...settledTurnContexts.filter(
          (candidate) =>
            candidate !== activeTurn &&
            ((turnInput.requestRuntimeRestart === true &&
              candidate.providerThread.id === turnInput.providerThread.id) ||
              inLineage(candidate)),
        ),
      ];
      if (interruptTargetContexts.length === 0) {
        if (turnInput.requestRuntimeRestart === true) return;
        return yield* toProtocolError(
          `Provider turn ${turnInput.providerTurnId} is not active and cannot be interrupted.`,
        );
      }
      const interruptTargets: Array<{
        readonly context: ActiveCodexTurnContext;
        readonly completion: Deferred.Deferred<void, never>;
      }> = [];
      const trackedInterruptNativeTurnIds = new Set<string>();
      // Untraced: runs once per lineage turn inside the interruptTurn span.
      const trackInterruptTarget = Effect.fnUntraced(function* (context: ActiveCodexTurnContext) {
        const fresh = yield* Deferred.make<void>();
        // An earlier Stop may still wait on this turn; replacing its waiter would strand it.
        const completion = yield* Ref.modify(turnWaiters, (current) => {
          const pending = current.get(context.nativeTurnId);
          return pending === undefined
            ? [fresh, new Map(current).set(context.nativeTurnId, fresh)]
            : [pending, current];
        });
        yield* Ref.update(interruptingNativeTurns, (current) =>
          new Set(current).add(context.nativeTurnId),
        );
        interruptTargets.push({ context, completion });
        trackedInterruptNativeTurnIds.add(context.nativeTurnId);
      });
      for (const context of interruptTargetContexts) {
        yield* trackInterruptTarget(context);
      }
      const registeredActiveTurns = yield* Ref.get(activeTurns);
      for (const target of interruptTargets) {
        if (registeredActiveTurns.get(target.context.nativeTurnId) !== target.context) {
          yield* Deferred.succeed(target.completion, undefined);
        }
      }

      const cleanupInterruptState = Effect.gen(function* () {
        yield* Ref.update(turnWaiters, (current) => {
          const updated = new Map(current);
          for (const target of interruptTargets) {
            updated.delete(target.context.nativeTurnId);
          }
          return updated;
        });
        yield* Ref.update(interruptingNativeTurns, (current) => {
          const updated = new Set(current);
          for (const target of interruptTargets) {
            updated.delete(target.context.nativeTurnId);
          }
          return updated;
        });
        yield* Ref.update(runningCommandItemsByTurn, (current) => {
          const updated = new Map(current);
          for (const target of interruptTargets) {
            if (settledTurnContexts.includes(target.context)) continue;
            updated.delete(target.context.nativeTurnId);
          }
          return updated;
        });
      });

      const finalizeRemainingInterruptLineage = Effect.gen(function* () {
        while (true) {
          const newlyDiscovered: Array<ActiveCodexTurnContext> = [];
          const activeLineage = yield* turnTerminalizationPermit.withPermits(1)(
            Effect.gen(function* () {
              const lineage = Array.from((yield* Ref.get(activeTurns)).values()).filter(inLineage);
              for (const context of lineage) {
                if (trackedInterruptNativeTurnIds.has(context.nativeTurnId)) {
                  continue;
                }
                yield* trackInterruptTarget(context);
                newlyDiscovered.push(context);
              }
              return lineage;
            }),
          );
          if (activeLineage.length === 0) {
            return;
          }
          if (newlyDiscovered.length > 0) {
            const completed = yield* Effect.forEach(
              newlyDiscovered,
              (context) =>
                Effect.flatMap(getNativeThreadId(context.providerThread), (threadId) =>
                  client.request("turn/interrupt", {
                    threadId,
                    turnId: context.nativeTurnId,
                  }),
                ).pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("orchestration-v2.codex-remaining-lineage-interrupt-failed", {
                      nativeTurnId: context.nativeTurnId,
                      providerSessionId: input.providerSessionId,
                      cause,
                    }),
                  ),
                ),
              { concurrency: "unbounded", discard: true },
            ).pipe(Effect.timeoutOption("10 seconds"));
            if (Option.isNone(completed)) {
              yield* Effect.logWarning(
                "orchestration-v2.codex-remaining-lineage-interrupt-timeout",
                {
                  nativeTurnIds: newlyDiscovered.map((context) => context.nativeTurnId),
                  providerSessionId: input.providerSessionId,
                },
              );
            }
          }
          const completedAt = yield* DateTime.now;
          for (const context of activeLineage) {
            yield* ops.finalizeCodexTurn({
              context,
              nativeTurnId: context.nativeTurnId,
              status: "interrupted",
              completedAt,
            });
          }
        }
      });

      const interruptLateDescendants = Effect.gen(function* () {
        const activeLineage = yield* turnTerminalizationPermit.withPermits(1)(
          Effect.gen(function* () {
            const lineage = Array.from((yield* Ref.get(activeTurns)).values()).filter(
              (context) =>
                !lineageRoots.includes(context) &&
                inLineage(context) &&
                !trackedInterruptNativeTurnIds.has(context.nativeTurnId),
            );
            for (const context of lineage) {
              yield* trackInterruptTarget(context);
            }
            return lineage;
          }),
        );
        const completed = yield* Effect.forEach(
          activeLineage,
          (context) =>
            Effect.flatMap(getNativeThreadId(context.providerThread), (threadId) =>
              client.request("turn/interrupt", {
                threadId,
                turnId: context.nativeTurnId,
              }),
            ),
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.timeoutOption("10 seconds"));
        if (Option.isNone(completed)) {
          yield* Effect.logWarning("orchestration-v2.codex-late-descendant-interrupt-timeout", {
            nativeTurnIds: activeLineage.map((context) => context.nativeTurnId),
            providerSessionId: input.providerSessionId,
          });
        }
      });

      const containedTerminalKeys = new Set<string>();
      const attemptedTerminalKeys = new Set<string>();
      const collectTrackedTerminals = Effect.fn("CodexAdapterV2.collectTrackedTerminals")(
        function* (targets: typeof interruptTargets) {
          const trackedTerminals = new Map<
            string,
            { readonly nativeThreadId: string; readonly processId: string }
          >();
          const runningItems = yield* Ref.get(runningCommandItemsByTurn);
          for (const target of targets) {
            const nativeThreadId = yield* getNativeThreadId(target.context.providerThread);
            const items = runningItems.get(target.context.nativeTurnId);
            for (const item of items?.values() ?? []) {
              if (item.processId !== undefined) {
                trackedTerminals.set(`${nativeThreadId}:${item.processId}`, {
                  nativeThreadId,
                  processId: item.processId,
                });
              }
            }
          }
          return trackedTerminals;
        },
      );
      const terminateTrackedTerminals = Effect.fn("CodexAdapterV2.terminateTrackedTerminals")(
        function* (targets: typeof interruptTargets) {
          const trackedTerminals = yield* collectTrackedTerminals(targets);
          const pendingTerminals = Array.from(trackedTerminals.entries())
            .filter(([key]) => !containedTerminalKeys.has(key))
            .sort(
              ([leftKey], [rightKey]) =>
                Number(attemptedTerminalKeys.has(leftKey)) -
                Number(attemptedTerminalKeys.has(rightKey)),
            );
          return yield* Effect.forEach(pendingTerminals, ([key, { nativeThreadId, processId }]) =>
            Effect.gen(function* () {
              attemptedTerminalKeys.add(key);
              yield* ops.terminateBackgroundTerminal(nativeThreadId, processId);
              containedTerminalKeys.add(key);
            }).pipe(
              Effect.as({ success: true as const }),
              Effect.catch((error) => Effect.succeed({ success: false as const, error })),
            ),
          );
        },
      );
      const settleInterruptedLineage = Effect.gen(function* () {
        yield* interruptLateDescendants;
        yield* finalizeRemainingInterruptLineage;

        const terminationResults = yield* terminateTrackedTerminals(interruptTargets);
        const failedTermination = terminationResults.find((result) => !result.success);
        if (failedTermination !== undefined && !failedTermination.success) {
          return yield* failedTermination.error;
        }
        yield* turnTerminalizationPermit.withPermits(1)(
          Effect.gen(function* () {
            const completedAt = yield* DateTime.now;
            for (const target of interruptTargets) {
              const context = target.context;
              if ((yield* Ref.get(settledTurns)).get(context.nativeTurnId) !== context) continue;
              yield* ops.terminalizeRunningCommandItems(
                context,
                context.nativeTurnId,
                "interrupted",
                completedAt,
              );
              yield* ops.terminalizeRunningDynamicTools(
                context,
                context.nativeTurnId,
                "interrupted",
                completedAt,
                true,
              );
              yield* Ref.update(runningCommandItemsByTurn, (current) => {
                const updated = new Map(current);
                updated.delete(context.nativeTurnId);
                return updated;
              });
              yield* ops.clearImageWork(context);
              yield* ops.releaseSettledTurnIfIdle(context.nativeTurnId);
            }
          }),
        );
      });
      // Codex may still be working, so a root stays open and marked interrupting.
      // Whatever ends it later (Codex, Force stop) settles the rest of this Stop.
      const deferToActiveRoots = Effect.gen(function* () {
        const registered = yield* Ref.get(activeTurns);
        const roots = interruptTargets.filter(
          ({ context }) =>
            lineageRoots.includes(context) && registered.get(context.nativeTurnId) === context,
        );
        if (roots.length === 0) return false;
        for (const { context } of roots) {
          yield* Effect.logWarning("orchestration-v2.codex-interrupt-timeout", {
            providerSessionId: input.providerSessionId,
            providerThreadId: context.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeTurnId: context.nativeTurnId,
          });
        }
        yield* Effect.forEach(roots, (target) => Deferred.await(target.completion), {
          concurrency: "unbounded",
          discard: true,
        }).pipe(
          Effect.andThen(settleInterruptedLineage),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning("orchestration-v2.codex-late-stop-settle-failed", {
                  providerSessionId: input.providerSessionId,
                  cause,
                }),
          ),
          Effect.ensuring(cleanupInterruptState),
          Effect.forkIn(scope),
        );
        return true;
      });

      const unconfirmed = yield* Effect.gen(function* () {
        for (const target of interruptTargets) {
          const context = target.context;
          if (context.capacityRetryPending !== undefined) {
            yield* ops.finalizeCodexTurn({
              context,
              nativeTurnId: context.nativeTurnId,
              status: "interrupted",
              completedAt: yield* DateTime.now,
            });
            continue;
          }
          // Null start timestamps ACK queued turns; interruption must wait for turn/started.
          if (context.nativeStartReady !== undefined) {
            const ready = yield* Deferred.await(context.nativeStartReady).pipe(
              Effect.timeoutOption("10 seconds"),
            );
            if (Option.isNone(ready)) {
              return yield* toProtocolError(
                "Codex did not start the queued turn within 10 seconds; Stop could not be delivered.",
              );
            }
          }
          if ((yield* Ref.get(activeTurns)).get(context.nativeTurnId) !== context) {
            continue;
          }
          yield* client
            .request("turn/interrupt", {
              threadId: yield* getNativeThreadId(context.providerThread),
              turnId: context.nativeTurnId,
            })
            .pipe(ops.withAppServerDeadline("turn/interrupt"));
        }
        const [, completed] = yield* Effect.all(
          [
            terminateTrackedTerminals(interruptTargets),
            Effect.forEach(interruptTargets, (target) => Deferred.await(target.completion), {
              concurrency: "unbounded",
              discard: true,
            }).pipe(Effect.timeoutOption(ProviderAdapter.PROVIDER_STOP_CONFIRM_TIMEOUT_MS)),
          ],
          { concurrency: "unbounded" },
        );
        if (Option.isSome(completed) || !(yield* deferToActiveRoots)) {
          yield* settleInterruptedLineage;
          return false;
        }
        return true;
      }).pipe(
        // A rejected interrupt leaves native work running just like an unanswered one.
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (!(yield* deferToActiveRoots)) return yield* error;
            yield* Effect.logWarning("orchestration-v2.codex-interrupt-unconfirmed", {
              providerSessionId: input.providerSessionId,
              error,
            });
            return true;
          }),
        ),
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit)) return exit.value ? Effect.void : cleanupInterruptState;
          const abandon = finalizeRemainingInterruptLineage.pipe(
            Effect.ensuring(cleanupInterruptState),
          );
          return Effect.flatMap(deferToActiveRoots, (deferred) =>
            deferred ? Effect.void : abandon,
          );
        }),
      );
      if (unconfirmed) {
        return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
          driver: CODEX_PROVIDER,
          providerThreadId: turnInput.providerThread.id,
          providerTurnId: turnInput.providerTurnId,
          timeoutMs: ProviderAdapter.PROVIDER_STOP_CONFIRM_TIMEOUT_MS,
        });
      }
    },
    (effect, requestedInput) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const nativeThreadId = requestedInput.providerThread.nativeThreadRef?.nativeId;
          if (nativeThreadId != null)
            goalStops.set(nativeThreadId, (goalStops.get(nativeThreadId) ?? 0) + 1);
          return nativeThreadId;
        }),
        () => effect,
        (nativeThreadId) =>
          Effect.sync(() => {
            if (nativeThreadId == null) return;
            const stops = (goalStops.get(nativeThreadId) ?? 1) - 1;
            if (stops > 0) goalStops.set(nativeThreadId, stops);
            else goalStops.delete(nativeThreadId);
          }),
      ).pipe(
        Effect.mapError((cause) =>
          cause._tag === "ProviderAdapterInterruptTimeoutError"
            ? cause
            : new ProviderAdapter.ProviderAdapterInterruptError({
                driver: CODEX_PROVIDER,
                providerThreadId: requestedInput.providerThread.id,
                providerTurnId: requestedInput.providerTurnId,
                cause,
              }),
        ),
      ),
  );

  return { startNativeTurn, interruptTurn } satisfies Pick<
    CodexOps,
    "startNativeTurn" | "interruptTurn"
  >;
};
