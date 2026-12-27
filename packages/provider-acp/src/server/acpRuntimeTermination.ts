import { MCP_SERVER_ID } from "@hobotnica/shared/mcpIdentity";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { AcpMcpOverAcpBridge } from "./mcpOverAcpBridge.ts";
import { unreadToolCallUpdate } from "./runtimeModel.ts";
import type * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import { acpTransportFailure } from "./acpProcessFailure.ts";
import { toolStatus } from "./acpToolProjection.ts";
import type { AcpMcpContext } from "./acpMcpLauncher.ts";
import { acpSubagentStatusBlocksTurnSettlement } from "./acpAdapterHelpers.ts";
import type { AcpAdapterV2RuntimeInput } from "./acpAdapter.types.ts";
import type { AcpOps, AcpSessionContext, ActiveAcpTurn } from "./acpSession.ts";
import type { PromptOutcomeCheck } from "./acpAdapter.types.ts";

const ACP_PROMPT_INACTIVITY_SLICE_MILLIS = 60_000;

const ACP_HOST_SLEEP_TOLERANCE_MILLIS = 10_000;

// Output of the running prompt. Session metadata and unknown updates do not reset its timeout.
const ACP_PROMPT_ACTIVITY_UPDATES: ReadonlySet<string> = new Set([
  "agent_message",
  "agent_message_chunk",
  "agent_thought",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "tool_call_content_chunk",
  "terminal_output_chunk",
  "terminal_update",
  "plan",
  "plan_update",
  "plan_removed",
  "compaction_update",
  "compaction_summary_chunk",
]);

const PROMPT_OUTCOME_CHECK_TIMEOUT = Duration.seconds(5);

export function makeAcpRuntimeTerminationOps(ctx: AcpSessionContext) {
  const { input } = ctx;
  const { flavor, pooled } = ctx.adapter;
  const {
    promptInactivityTimeoutMillis,
    activeTurn,
    runtimeRestartRequired,
    activeSessionId,
    unreadToolCalls,
    nativeResponseAcknowledgements,
    emitNativeResponseLifecycle,
    nativeLogging,
  } = ctx.state;

  const notePromptProgress =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (notification?: EffectAcpSchema.SessionNotification) {
      if (
        promptInactivityTimeoutMillis === undefined &&
        flavor.postSettleCommandHold === undefined
      ) {
        return;
      }
      if (
        notification !== undefined &&
        !ACP_PROMPT_ACTIVITY_UPDATES.has(notification.update.sessionUpdate)
      ) {
        return;
      }
      const context = yield* Ref.get(activeTurn);
      if (
        context === null ||
        (notification !== undefined &&
          notification.sessionId !== context.nativeThreadId &&
          !context.subagentsBySessionId.has(notification.sessionId))
      ) {
        return;
      }
      context.lastProgressAt = yield* Clock.currentTimeMillis;
    });
  const closeAgentRequest = (agentRequests: Set<string>, requestId: string) =>
    Effect.suspend(() =>
      agentRequests.delete(requestId) && agentRequests === ctx.cell.openAgentRequests
        ? notePromptProgress()
        : Effect.void,
    );
  const handleRuntimeTerminationAtGeneration = (
    runtimeGeneration: number,
    error?: EffectAcpErrors.AcpError,
  ) =>
    ctx.ops
      .runRuntimeCallbackAtGeneration(
        runtimeGeneration,
        Effect.gen(function* () {
          yield* Ref.set(runtimeRestartRequired, true);
          if (pooled) {
            yield* ctx.ops.quarantineNativeTransportAtGeneration(runtimeGeneration);
            yield* ctx.ops.cancelPendingRuntimeRequests();
          }
          // An open prompt fails with its transport. A turn held open for a running tool
          // has no prompt, so nothing else ends it.
          const held = yield* Ref.get(activeTurn);
          // A prompt still waiting for admission was never sent, so it fails now instead of
          // after the wait, and safely retries.
          if (
            held !== null &&
            held.awaitingPromptAdmission &&
            !held.finalized &&
            !(yield* Deferred.isDone(held.promptDispatched))
          ) {
            yield* ctx.ops.finalizeTurn(held, "failed", acpTransportFailure(error, true));
            yield* Deferred.succeed(held.promptAdmissionAborted, undefined);
            return;
          }
          // A turn held open for background work gets no more updates, and may never end by itself.
          if (held === null || held.finalized) return;
          yield* ctx.ops.flushToolOutput(held);
          if (!held.promptSettled) return;
          const cancelledUnrequested =
            held.promptSettledStatus === "cancelled" && !held.interrupted;
          if (
            !cancelledUnrequested &&
            (flavor.toolOutlivesPrompt === undefined || !ctx.ops.hasDeferredBackgroundWork(held))
          )
            return;
          for (const tool of held.tools.values()) {
            const status = toolStatus(tool.status);
            if (status === "pending" || status === "running" || status === "waiting") {
              yield* ctx.cell.emitTool(held, tool, "failed");
            }
          }
          yield* ctx.ops.finalizeTurn(held, "failed", acpTransportFailure());
        }),
      )
      .pipe(Effect.asVoid);
  // A tool-call notification that was dropped may have named a path, so the calls it
  // could describe are recorded before the next message is read.
  const noteUndecodableNotification = Effect.fn("AcpAdapterV2.noteUndecodableNotification")(
    function* (method: string, payload: unknown) {
      const unread = unreadToolCallUpdate(method, payload);
      if (unread === undefined) return;
      const fromRootSession =
        unread.sessionId === undefined || unread.sessionId === (yield* Ref.get(activeSessionId));
      unreadToolCalls.add(
        unread,
        fromRootSession ? ((yield* Ref.get(activeTurn))?.tools.keys() ?? []) : [],
      );
    },
  );
  const makeRuntimeInput = (
    runtimeGeneration: number,
    agentRequests: Set<string>,
    mcpContext: AcpMcpContext,
    mcpBridge: AcpMcpOverAcpBridge | undefined,
    resumeSessionId?: string,
    onTermination: AcpAdapterV2RuntimeInput["onTermination"] = (error) =>
      handleRuntimeTerminationAtGeneration(runtimeGeneration, error),
  ): AcpAdapterV2RuntimeInput => {
    return {
      cwd: input.runtimePolicy.cwd ?? process.cwd(),
      runtimePolicy: input.runtimePolicy,
      ...(flavor.sharedPool === undefined
        ? {}
        : { sharedPool: flavor.sharedPool(ctx.cell.latestRuntimePolicy) }),
      ...(input.runtimePolicy.workspace === undefined
        ? {}
        : { extraRoots: input.runtimePolicy.workspace.extraRoots }),
      mcpServers: pooled ? [] : mcpContext.servers,
      ...(!pooled ? { acpMcpServers: mcpContext.acpServers } : {}),
      httpMcpServers: mcpContext.httpServers,
      ...(pooled || mcpContext.processEnvironment === undefined
        ? {}
        : { processEnvironment: mcpContext.processEnvironment }),
      ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
      ...(flavor.interruptPromptOnCancel === undefined
        ? {}
        : { interruptPromptOnCancel: flavor.interruptPromptOnCancel }),
      clientCapabilities: {
        fs: {
          readTextFile: flavor.clientFileSystem !== undefined,
          writeTextFile: flavor.clientFileSystem?.writeTextFile !== undefined,
        },
        terminal: false,
        elicitation: { form: {}, ...(flavor.onUrlElicitation ? { url: {} } : {}) },
      },
      clientInfo: { name: MCP_SERVER_ID, version: "0.0.0" },
      onTermination: (error) =>
        Effect.sync(() => agentRequests.clear()).pipe(
          Effect.andThen(mcpBridge?.stopCalls ?? Effect.void),
          Effect.andThen(onTermination(error)),
        ),
      ...(promptInactivityTimeoutMillis === undefined
        ? {}
        : {
            onIncomingRequest: (requestId: string) =>
              Effect.sync(() => {
                agentRequests.add(requestId);
              }),
          }),
      onUndecodableNotification: noteUndecodableNotification,
      onOutgoingResponseFailure: (requestId, error) =>
        Ref.modify(nativeResponseAcknowledgements, (current) => {
          const entry = current.get(requestId);
          if (entry === undefined || entry.generation !== runtimeGeneration) {
            return [
              emitNativeResponseLifecycle({
                type: "late_noop",
                generation: runtimeGeneration,
                requestId,
              }),
              current,
            ] as const;
          }
          const updated = new Map(current);
          updated.delete(requestId);
          return [
            Deferred.fail(entry.acknowledgement, error).pipe(
              Effect.andThen(
                emitNativeResponseLifecycle({
                  type: "removed",
                  generation: runtimeGeneration,
                  requestId,
                }),
              ),
              Effect.asVoid,
            ),
            updated,
          ] as const;
        }).pipe(Effect.flatten, Effect.andThen(closeAgentRequest(agentRequests, requestId))),
      onOutgoingResponse: (requestId) =>
        Ref.modify(nativeResponseAcknowledgements, (current) => {
          const entry = current.get(requestId);
          if (entry === undefined || entry.generation !== runtimeGeneration) {
            return [
              emitNativeResponseLifecycle({
                type: "late_noop",
                generation: runtimeGeneration,
                requestId,
              }),
              current,
            ] as const;
          }
          const updated = new Map(current);
          updated.delete(requestId);
          return [
            Deferred.succeed(entry.acknowledgement, undefined).pipe(
              Effect.andThen(
                emitNativeResponseLifecycle({
                  type: "removed",
                  generation: runtimeGeneration,
                  requestId,
                }),
              ),
              Effect.asVoid,
            ),
            updated,
          ] as const;
        }).pipe(Effect.flatten, Effect.andThen(closeAgentRequest(agentRequests, requestId))),
      ...(nativeLogging?.requestLogger === undefined
        ? {}
        : { requestLogger: nativeLogging.requestLogger }),
      ...(nativeLogging?.stderrLogger === undefined || pooled
        ? {}
        : { stderrLogger: nativeLogging.stderrLogger }),
      protocolLogging: nativeLogging?.protocolLogging ?? {
        logIncoming: false,
        logOutgoing: false,
        logger: () => Effect.void,
      },
    };
  };
  const terminateInterruptRuntime = ():
    | Effect.Effect<
        void,
        AcpSessionRuntime.AcpProcessGroupTerminationError | EffectAcpErrors.AcpError
      >
    | undefined =>
    pooled
      ? ctx.cell.runtime.closeSession().pipe(Effect.asVoid)
      : ctx.cell.runtime.terminateProcessGroup;
  return {
    notePromptProgress,
    handleRuntimeTerminationAtGeneration,
    makeRuntimeInput,
    terminateInterruptRuntime,
  } satisfies Pick<
    AcpOps,
    | "notePromptProgress"
    | "handleRuntimeTerminationAtGeneration"
    | "makeRuntimeInput"
    | "terminateInterruptRuntime"
  >;
}

export function makeAcpPromptInactivityOps(ctx: AcpSessionContext) {
  const { input } = ctx;
  const { driver, flavor } = ctx.adapter;
  const { pendingRuntimeRequests, activeTurn, runtimeRestartRequired, runtimeTransitionPermit } =
    ctx.state;

  const promptInactivityPaused = Effect.fn("AcpAdapterV2.promptInactivityPaused")(function* (
    context: ActiveAcpTurn,
  ) {
    if (ctx.cell.openAgentRequests.size > 0) return true;
    if ((yield* pendingRuntimeRequests.size) > 0) return true;
    for (const tool of context.tools.values()) {
      const status = toolStatus(tool.status);
      if (status === "pending" || status === "running" || status === "waiting") return true;
    }
    for (const subagent of context.subagents.values()) {
      if (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) return true;
    }
    return false;
  });

  /**
   * Holds the transition permit from the deadline check through process teardown,
   * so Stop and the next turn see either a running prompt or a replaced runtime.
   */
  const retireInactivePrompt = Effect.fn("AcpAdapterV2.retireInactivePrompt")(function* (
    context: ActiveAcpTurn,
    generation: number,
    timeoutMillis: number,
    checkPromptOutcome: PromptOutcomeCheck | undefined,
    previousReply: {
      readonly segment: ActiveAcpTurn["assistant"]["current"];
      readonly length: number;
    },
  ) {
    const retired = yield* ctx.ops.runRuntimeCallbackAtGeneration(
      generation,
      Effect.gen(function* () {
        if (context.finalized || context.interrupted) return "done" as const;
        if ((yield* Ref.get(activeTurn)) !== context) return "done" as const;
        if (yield* Deferred.isDone(context.promptWireSettled)) return "done" as const;
        const now = yield* Clock.currentTimeMillis;
        if (context.lastProgressAt + timeoutMillis > now) return "rearm" as const;
        if (yield* promptInactivityPaused(context)) {
          context.lastProgressAt = now;
          return "rearm" as const;
        }
        context.inactivityWatchdog = undefined;
        ctx.cell.openAgentRequests.clear();
        yield* ctx.ops.quarantineNativeTransportAtGeneration(generation);
        yield* ctx.ops.advanceRuntimeCallbackGeneration;
        yield* Ref.set(runtimeRestartRequired, true);
        yield* ctx.ops.cancelPendingRuntimeRequests();
        yield* ctx.ops.terminalizeOpenForegroundTools(context, "failed");
        // A steer can append to the previous prompt's open assistant segment.
        const assistant = context.assistant.current;
        const streamedReply =
          assistant?.text.slice(assistant === previousReply.segment ? previousReply.length : 0) ??
          "";
        // Bounded: it runs under the transition permit that Stop and the next turn wait on.
        const recorded =
          checkPromptOutcome === undefined
            ? undefined
            : yield* checkPromptOutcome(
                { stopReason: "end_turn" },
                { retired: true, streamedReply },
              ).pipe(
                Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                Effect.catchCause((cause) =>
                  Effect.logError("failed to check a silent ACP prompt's outcome", {
                    driver,
                    cause,
                  }).pipe(Effect.as(undefined)),
                ),
              );
        if (recorded === "completed") {
          yield* ctx.ops.finalizeTurn(context, "completed");
          return "retired" as const;
        }
        const minutes = Math.max(1, Math.round(timeoutMillis / 60_000));
        yield* ctx.ops.finalizeTurn(
          context,
          "failed",
          recorded?.failure ??
            makeProviderFailure({
              class: "provider_error",
              message: `${flavor.displayName ?? flavor.runtimeHarness ?? driver} sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so Hobotnica stopped the turn and restarted the agent. Send a message to continue.`,
            }),
          recorded === undefined ? undefined : { threadDisposition: recorded.threadDisposition },
        );
        return "retired" as const;
      }),
    );
    if (Option.isNone(retired) || retired.value !== "retired") {
      return Option.getOrElse(retired, () => "done" as const);
    }
    yield* Effect.logWarning("orchestration-v2.acp-prompt-inactive", {
      driver,
      providerSessionId: input.providerSessionId,
      providerTurnId: context.providerTurnId,
      timeoutMillis,
    });
    if (ctx.cell.runtimeScope !== undefined) {
      yield* Scope.close(ctx.cell.runtimeScope, Exit.void).pipe(Effect.ignore);
    }
    return "retired" as const;
  });

  const watchPromptInactivity = Effect.fn("AcpAdapterV2.watchPromptInactivity")(function* (
    context: ActiveAcpTurn,
    generation: number,
    timeoutMillis: number,
    checkPromptOutcome: PromptOutcomeCheck | undefined,
  ) {
    const segment = context.assistant.current;
    const previousReply = { segment, length: segment?.text.length ?? 0 };
    yield* Deferred.await(context.promptDispatched);
    context.lastProgressAt = yield* Clock.currentTimeMillis;
    while (true) {
      const sliceStartedAt = yield* Clock.currentTimeMillis;
      const remaining = context.lastProgressAt + timeoutMillis - sliceStartedAt;
      if (remaining > 0) {
        const slice = Math.min(remaining, ACP_PROMPT_INACTIVITY_SLICE_MILLIS);
        yield* Effect.sleep(Duration.millis(slice));
        // Host sleep is not agent silence. Timers either fire late on wake (macOS, Windows)
        // or pause while the wall clock jumps (Linux); both overrun a short slice.
        const now = yield* Clock.currentTimeMillis;
        if (now - sliceStartedAt > slice + ACP_HOST_SLEEP_TOLERANCE_MILLIS) {
          context.lastProgressAt = now;
        }
        continue;
      }
      const outcome = yield* runtimeTransitionPermit.withPermit(
        retireInactivePrompt(context, generation, timeoutMillis, checkPromptOutcome, previousReply),
      );
      if (outcome !== "rearm") return;
    }
  });
  return { watchPromptInactivity } satisfies Pick<AcpOps, "watchPromptInactivity">;
}
