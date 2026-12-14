import type { ThreadId } from "@hobotnica/contracts";
import { AgentScope } from "@hobotnica/shared/AgentScope";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { acpSelectionTransition } from "@hobotnica/provider-core/server/selectionTransition";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { canSwitchModelInSession, negotiateAcpSession } from "./acpCapabilities.ts";
import { writeAcpMcpCallLauncher, acpMcpContext } from "./acpMcpLauncher.ts";
import type { AcpAdapterV2Options } from "./acpAdapter.types.ts";
import type * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import { makeAcpSessionContext } from "./acpSession.ts";
import { makeAcpIdentityOps, makeAcpSessionProjectionOps } from "./acpSessionProjection.ts";
import { makeAcpTerminalStateOps, makeAcpAgentTerminalProjectionOps } from "./acpTerminalState.ts";
import { makeAcpSteerInjectionOps, makeAcpSessionUpdateOps } from "./acpSessionUpdates.ts";
import {
  makeAcpSubagentExtractionOps,
  makeAcpSubagentOps,
  makeAcpSubagentCarryoverOps,
} from "./acpSubagents.ts";
import {
  makeAcpSessionSetupOps,
  makeAcpSessionConfigurationOps,
} from "./acpSessionConfiguration.ts";
import { makeAcpCompactionOps, makeAcpPromptPartsOps } from "./acpPromptParts.ts";
import { makeAcpRuntimeGenerationOps } from "./acpRuntimeGeneration.ts";
import {
  makeAcpBackgroundTrackingOps,
  makeAcpBackgroundSettlementOps,
  makeAcpContinuationOps,
} from "./acpContinuation.ts";
import {
  makeAcpRuntimeTerminationOps,
  makeAcpPromptInactivityOps,
} from "./acpRuntimeTermination.ts";
import { makeAcpRetryAndProposedPlanOps, makeAcpPlanOps } from "./acpTurnItems.ts";
import { makeAcpSnapshotOps, makeAcpLoadedHistoryOps } from "./acpHistoryReplay.ts";
import { makeAcpTextStreamOps } from "./acpTextStreams.ts";
import { makeAcpToolOutputOps, makeAcpToolEmissionOps } from "./acpToolEmission.ts";
import { makeAcpPromptFailureOps, makeAcpTurnControlOps } from "./acpTurnControl.ts";
import { makeAcpRequestHoldingOps } from "./acpRequestHolding.ts";
import { makeAcpRuntimeRequestOps, makeAcpRuntimeHandlerOps } from "./acpRuntimeRequests.ts";
import { makeAcpRuntimeLifecycleOps, closeAcpSession } from "./acpRuntimeLifecycle.ts";
import { makeAcpTurnFinalizeOps, makeAcpDeferredFinalizeOps } from "./acpTurnFinalize.ts";
import { makeAcpSessionOperations } from "./acpSessionOperations.ts";

export { ACP_PROTOCOL } from "./acpSessionOperations.ts";
export { acpScopedNativeId, nativeSubagentModelSelection } from "./acpAdapterHelpers.ts";
export type {
  AcpAdapterV2RuntimeInput,
  AcpAdapterV2NativeLogging,
  AcpAdapterV2UserInputRequest,
  AcpAdapterV2ExtensionContext,
  AcpAdapterV2Flavor,
  AcpAdapterV2SubagentUpdate,
  AcpSubagentExecutedModel,
  AcpSubagentTranscript,
  AcpSubagentTranscriptEntry,
  AcpAdapterV2Options,
} from "./acpAdapter.types.ts";
export {
  acpPostSettleWakeEvidence,
  acpPostSettleContinuationOfferEvidence,
} from "./acpPostSettle.ts";
export { acpPerTurnPromptUsage } from "./acpUsage.ts";
export { AcpProviderCapabilitiesV2 } from "./acpCapabilities.ts";
export { acpToolCallDiffPatch, acpToolCallSnippetEdit } from "./acpToolProjection.ts";

export const makeAcpAdapterV2 = Effect.fn("makeAcpAdapterV2")(function* (
  options: AcpAdapterV2Options,
) {
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const { flavor, selfInvocation: self } = options;
  const callLauncher = yield* writeAcpMcpCallLauncher(host.paths.stateDir);
  const isWindows = yield* HostProcess.isWindows;
  const pooled = flavor.sharedPool !== undefined;
  const mcpOverHttp = pooled || flavor.mcpOverHttp;
  const readMcpContext = (threadId: ThreadId | null) =>
    threadId === null
      ? Effect.succeed(acpMcpContext(undefined, self, mcpOverHttp, callLauncher))
      : mcpSessions
          .read(threadId)
          .pipe(Effect.map((session) => acpMcpContext(session, self, mcpOverHttp, callLauncher)));
  const driver = flavor.driver;
  const continuationRequests = options.continuationRequests;

  const readCapabilities = Effect.gen(function* () {
    if (flavor.supportsNativeGoals === undefined) return flavor.capabilities;
    return {
      ...flavor.capabilities,
      turns: {
        ...flavor.capabilities.turns,
        supportsNativeGoals: yield* flavor.supportsNativeGoals,
      },
    };
  });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver,
    checksVersionAtHandshake: flavor.checksVersionAtHandshake === true,
    getCapabilities: Effect.fn("AcpAdapter.getCapabilities")(function* () {
      return yield* readCapabilities;
    }),
    planSelectionTransition: Effect.fn("AcpAdapter.planSelectionTransition")(function (input) {
      return Effect.succeed(acpSelectionTransition(input));
    }),
    openSession: Effect.fn("AcpAdapterV2.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) {
        const ctx = yield* makeAcpSessionContext(
          {
            options,
            idAllocator,
            driver,
            flavor,
            continuationRequests,
            pooled,
            mcpSessions,
            random,
            readMcpContext,
            childProcessSpawner,
            agentScope,
            host,
            fileSystem,
            isWindows,
          },
          input,
        );
        const {
          initialSessionActivationFailure,
          runtimeRestartRequired,
          activeSessionId,
          loadingSessionId,
          activeSelection,
          activeInteractionMode,
          activeSessionSetup,
          lateSessionSetup,
        } = ctx.state;

        // Startup can drain session updates as soon as its handlers are wired.
        ctx.register(makeAcpIdentityOps(ctx));
        ctx.register(makeAcpTerminalStateOps(ctx));
        ctx.register(makeAcpSteerInjectionOps(ctx));
        ctx.register(makeAcpSubagentExtractionOps(ctx));
        ctx.register(makeAcpSessionSetupOps(ctx));
        ctx.register(makeAcpCompactionOps(ctx));
        ctx.register(makeAcpRuntimeGenerationOps(ctx));
        ctx.register(makeAcpBackgroundTrackingOps(ctx));
        ctx.register(makeAcpSessionProjectionOps(ctx));
        ctx.register(makeAcpRuntimeTerminationOps(ctx));
        ctx.register(makeAcpRetryAndProposedPlanOps(ctx));
        ctx.register(makeAcpSnapshotOps(ctx));
        ctx.register(makeAcpTextStreamOps(ctx));
        ctx.register(makeAcpSubagentOps(ctx));
        ctx.register(makeAcpToolOutputOps());
        ctx.register(makeAcpBackgroundSettlementOps(ctx));
        ctx.register(makeAcpToolEmissionOps(ctx));
        ctx.register(makeAcpPlanOps(ctx));
        ctx.register(makeAcpLoadedHistoryOps(ctx));
        ctx.register(makeAcpContinuationOps(ctx));
        ctx.register(makeAcpAgentTerminalProjectionOps(ctx));
        ctx.register(makeAcpPromptFailureOps(ctx));
        ctx.register(makeAcpRequestHoldingOps(ctx));
        ctx.register(makeAcpSessionUpdateOps(ctx));
        ctx.register(makeAcpRuntimeRequestOps(ctx));
        ctx.register(makeAcpSubagentCarryoverOps(ctx));
        ctx.register(makeAcpRuntimeHandlerOps(ctx));
        ctx.register(makeAcpRuntimeLifecycleOps(ctx));
        ctx.register(makeAcpTurnFinalizeOps(ctx));

        const initialStart = yield* Effect.result(
          ctx.ops.startAcpRuntime(input.threadId, input.initialNativeThreadId),
        );
        const started = Result.isSuccess(initialStart)
          ? initialStart.success
          : yield* Effect.gen(function* () {
              const failedMethod =
                "method" in initialStart.failure ? initialStart.failure.method : undefined;
              if (
                input.requireInitialNativeThread === true ||
                input.initialNativeThreadId === undefined ||
                (failedMethod !== "session/load" && failedMethod !== "session/resume")
              ) {
                return yield* initialStart.failure;
              }
              yield* Ref.set(initialSessionActivationFailure, {
                sessionId: input.initialNativeThreadId,
                error: initialStart.failure,
              });
              ctx.cell.itemIdentityVersion = 2;
              yield* Ref.set(runtimeRestartRequired, false);
              ctx.ops.prepareClaimableTerminalEnvironment(yield* readMcpContext(input.threadId));
              return yield* ctx.ops.startAcpRuntime(input.threadId);
            });
        yield* Ref.set(activeSessionId, started.sessionId);
        yield* Ref.set(loadingSessionId, null);
        yield* ctx.ops.setActiveSessionSetup(started);
        ctx.ops.rememberTerminalEnvironment(
          started.sessionId,
          yield* readMcpContext(input.threadId),
        );
        yield* ctx.cell.runtime.drainEvents;
        const negotiate = Effect.fnUntraced(function* (
          setup: AcpSessionRuntime.AcpSessionRuntimeStartResult,
        ) {
          ctx.cell.negotiated = negotiateAcpSession({
            base: yield* readCapabilities,
            flavor,
            pooled,
            started: setup,
          });
          ctx.cell.canContinueCappedSession =
            ctx.cell.negotiated.canLoadSession || ctx.cell.negotiated.canResumeSession;
        });
        yield* negotiate(started);
        ctx.register(makeAcpSessionConfigurationOps(ctx));
        // Model switching can also come from config options the session offers after setup.
        const sessionCapabilities = Effect.gen(function* () {
          const { capabilities } = ctx.cell.negotiated;
          return {
            ...capabilities,
            sessions: {
              ...capabilities.sessions,
              supportsModelSwitchInSession:
                capabilities.sessions.supportsModelSwitchInSession ||
                canSwitchModelInSession(
                  yield* ctx.cell.runtime.getConfigOptions,
                  (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models,
                ),
            },
          };
        });

        yield* ctx.ops.configureSession(started, input.modelSelection, input.runtimePolicy);
        yield* Ref.set(activeSelection, input.modelSelection);
        yield* Ref.set(activeInteractionMode, input.runtimePolicy.interactionMode);
        const createdAt = yield* DateTime.now;
        ctx.cell.providerSession = {
          id: input.providerSessionId,
          driver,
          providerInstanceId: options.instanceId,
          status: "ready",
          cwd: input.runtimePolicy.cwd ?? process.cwd(),
          model: input.modelSelection.model,
          capabilities: yield* sessionCapabilities,
          createdAt,
          updatedAt: createdAt,
          lastError: null,
        };
        // The runtime whose session setup the published capabilities describe.
        let publishedRuntime = ctx.cell.runtime;
        // A runtime replacement or session activation renegotiates; publish only a real change.
        ctx.cell.renegotiateSession = Effect.fnUntraced(function* (setup) {
          yield* negotiate(setup);
          const negotiated = yield* sessionCapabilities;
          const published = ctx.cell.providerSession.capabilities;
          // Model switching is upgrade-only on one runtime (see refreshModelSwitchCapability); a
          // replaced runtime renegotiates it from scratch.
          const capabilities =
            ctx.cell.runtime === publishedRuntime &&
            published.sessions.supportsModelSwitchInSession &&
            !negotiated.sessions.supportsModelSwitchInSession
              ? {
                  ...negotiated,
                  sessions: { ...negotiated.sessions, supportsModelSwitchInSession: true },
                }
              : negotiated;
          publishedRuntime = ctx.cell.runtime;
          if (Equal.equals(capabilities, published)) return;
          ctx.cell.providerSession = {
            ...ctx.cell.providerSession,
            capabilities,
            updatedAt: yield* DateTime.now,
          };
          yield* ctx.ops.emitProviderEvent({
            type: "provider_session.updated",
            driver,
            providerSession: ctx.cell.providerSession,
          });
        });
        // Config options can first offer a model after setup, e.g. when a
        // session/load response arrives after replay idle. Upgrade-only: a
        // later partial config update must not revoke the switch mid-session.
        ctx.cell.refreshModelSwitchCapability = Effect.gen(function* () {
          const { capabilities } = ctx.cell.providerSession;
          if (capabilities.sessions.supportsModelSwitchInSession) {
            return;
          }
          // A restarted runtime's options describe no adopted session yet; its adoption
          // renegotiates from the live options instead.
          const setup = yield* Ref.get(activeSessionSetup);
          if (setup === null || ctx.cell.runtime !== publishedRuntime) return;
          const supportsModelSwitchInSession = canSwitchModelInSession(
            yield* ctx.cell.runtime.getConfigOptions,
            setup.sessionSetupResult.models,
          );
          if (!supportsModelSwitchInSession) {
            return;
          }
          ctx.cell.providerSession = {
            ...ctx.cell.providerSession,
            capabilities: {
              ...capabilities,
              sessions: { ...capabilities.sessions, supportsModelSwitchInSession },
            },
            updatedAt: yield* DateTime.now,
          };
          yield* ctx.ops.emitProviderEvent({
            type: "provider_session.updated",
            driver,
            providerSession: ctx.cell.providerSession,
          });
        });
        ctx.cell.reportStartupPhase = Effect.fn("AcpAdapterV2.reportStartupPhase")(function* (
          phase: string | undefined,
        ) {
          if (ctx.cell.providerSession.startupPhase === phase) return;
          const { startupPhase: _reported, ...reported } = ctx.cell.providerSession;
          ctx.cell.providerSession = {
            ...reported,
            ...(phase === undefined ? {} : { startupPhase: phase }),
            updatedAt: yield* DateTime.now,
          };
          yield* ctx.ops.emitProviderEvent({
            type: "provider_session.updated",
            driver,
            providerSession: ctx.cell.providerSession,
          });
        });
        lateSessionSetup.openSessionConfigured = true;
        const pendingLateSessionSetup = lateSessionSetup.pending;
        lateSessionSetup.pending = null;
        if (pendingLateSessionSetup !== null) {
          yield* pendingLateSessionSetup;
        }
        ctx.register(makeAcpDeferredFinalizeOps(ctx));
        ctx.cell.scheduleDeferredFinalize = ctx.ops.scheduleDeferredFinalize;
        ctx.register(makeAcpPromptInactivityOps(ctx));
        ctx.register(makeAcpPromptPartsOps(ctx));
        ctx.register(makeAcpTurnControlOps(ctx));
        yield* Effect.addFinalizer(() => closeAcpSession(ctx, started));
        return makeAcpSessionOperations(ctx);
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver,
                providerSessionId: input.providerSessionId,
                ...(flavor.requiresSignIn?.(cause) === true ? { requiresSignIn: true } : {}),
                cause,
              }),
          ),
        ),
    ),
  });
});
