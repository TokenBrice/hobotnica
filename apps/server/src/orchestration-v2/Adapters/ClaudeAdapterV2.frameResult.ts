import type { ActiveClaudeTurnContext, ClaudeLiveQueryContext } from "./ClaudeAdapterV2.types.ts";
import { terminalStatusFromResult, claudeTurnOutcomeFromResult } from "./claudeTurnResult.ts";
import type { ClaudeTurnOutcome } from "./claudeTurnResult.ts";
import type { ClaudeSessionContext } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Ref from "effect/Ref";
import {
  isClaudeProviderContinuationTurn,
  normalizeClaudeResultText,
  isClaudeTaskNotificationOriginResult,
  resultTextFromSdkMessage,
  isClaudeActiveSteeringAbortResult,
  claudeEchoedPromptUuids,
} from "./ClaudeAdapterV2.turn.ts";
import * as DateTime from "effect/DateTime";
import { claudeRewrittenVersion } from "./ClaudeAdapterV2.failures.ts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { addClaudeLedgerUsage } from "../../provider/ClaudeTurnTokenUsage.ts";
import {
  customClaudeApiEndpointHost,
  readClaudeSettingsEnv,
} from "../../provider/Drivers/ClaudeSkills.ts";

export function makeClaudeResultFrames(ctx: ClaudeSessionContext) {
  const { adapterOptions, path, fileSystem } = ctx.adapter;
  const {
    activeTurn,
    sessionSubagentsByTaskId,
    interruptedTurns,
    resultsReportingNewContextWindow,
    steeredTurns,
    resultLedgerUsage,
    bufferedResultArrivals,
  } = ctx.state;

  const handleResultFrame = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    liveQuery: ClaudeLiveQueryContext,
    message: SDKMessage,
  ) {
    if (
      isClaudeTaskNotificationOriginResult(message) &&
      !isClaudeProviderContinuationTurn(context.input) &&
      message.num_turns === 0
    ) {
      yield* Effect.logDebug("orchestration-v2.claude-task-notification-result-dropped", {
        providerTurnId: context.providerTurnId,
        num_turns: message.num_turns,
        stop_reason: message.stop_reason,
        terminal_reason: message.terminal_reason,
        uuid: message.uuid,
        session_id: message.session_id,
        createdBy: context.input.message.createdBy,
        creationSource: context.input.message.creationSource,
      });
      return;
    }

    if (
      isClaudeTaskNotificationOriginResult(message) &&
      !isClaudeProviderContinuationTurn(context.input)
    ) {
      yield* ctx.ops.clearWakeReports(liveQuery.nativeThreadId);
      yield* Effect.logInfo("orchestration-v2.claude-task-notification-result-accepted", {
        providerTurnId: context.providerTurnId,
        num_turns: message.num_turns,
        stop_reason: message.stop_reason,
        terminal_reason: message.terminal_reason,
        uuid: message.uuid,
        session_id: message.session_id,
        createdBy: context.input.message.createdBy,
        creationSource: context.input.message.creationSource,
      });
    }

    const resultText =
      message.type === "result" &&
      ((message.subtype === "success" && message.is_error) ||
        terminalStatusFromResult(message) === "failed")
        ? null
        : resultTextFromSdkMessage(message);
    if (
      // A /compact's result text reports the compaction ("Not enough messages to
      // compact."), which its compaction item already carries; it is not a reply.
      !(
        message.type === "result" &&
        message.subtype === "success" &&
        message.local_command === "compact"
      ) &&
      context.assistant.emittedNativeItemIds.size === 0 &&
      context.assistant.fallbackText.length === 0 &&
      resultText !== null &&
      resultText.text.length > 0 &&
      !context.assistant.noticeTexts.has(resultText.text) &&
      !context.assistant.noticeTexts.has(normalizeClaudeResultText(resultText.text))
    ) {
      context.assistant.fallbackText = resultText.text;
      context.assistant.fallbackNativeItemId = resultText.nativeItemId;
    }

    if (message.type === "result") {
      if (context === (yield* Ref.get(activeTurn))) {
        yield* ctx.ops.announceMcpSignIns(liveQuery, context);
      }
      const contextUsage = context.streamUsage?.usage ?? context.compactionTokens;
      if (resultsReportingNewContextWindow.has(message) && contextUsage !== undefined) {
        yield* ctx.ops.emitContextUsage(context, contextUsage);
      }
      const completedAt = yield* DateTime.now;
      const interrupted = (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
      const wasSteered = (yield* Ref.get(steeredTurns)).has(context.providerTurnId);
      ctx.ops.absorbHeldResult(context);
      if (!interrupted && wasSteered && isClaudeActiveSteeringAbortResult(message)) {
        const cutOffReply = context.assistant.lastReply;
        context.assistant.lastReply = null;
        if (message.terminal_reason === "aborted_streaming") {
          yield* ctx.ops.cutOffStreamedText(context);
        }
        if (message.terminal_reason === "aborted_streaming" && cutOffReply !== null) {
          yield* ctx.ops.publishAssistantArtifacts({
            context,
            ...cutOffReply,
            status: "interrupted",
            completedAt,
          });
        }
        context.steeredSegmentUsage.push(message.usage);
        context.steeredLedgerUsage = addClaudeLedgerUsage(
          context.steeredLedgerUsage,
          resultLedgerUsage.get(message),
        );
        return;
      }
      for (const taskId of context.subagentsByTaskId.keys()) {
        const model = yield* ctx.ops.transcriptModel(context, liveQuery.nativeThreadId, taskId);
        const status = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId)?.task.status;
        if (
          model !== undefined &&
          (status === "completed" || status === "failed" || status === "cancelled")
        ) {
          yield* ctx.ops.updateClaudeSubagentNode({ context, taskId, model, status });
        }
      }
      if (!isClaudeProviderContinuationTurn(context.input)) {
        yield* ctx.ops.markAbsorbedWake(liveQuery.nativeThreadId);
      }
      const usageLimited =
        context.authenticationFailureMessage === undefined &&
        (context.rejectedRateLimitTypes.size > 0 || context.latestAssistantRateLimit !== null) &&
        (message.subtype !== "success" ||
          message.api_error_status == null ||
          message.api_error_status === 429) &&
        (message.terminal_reason == null ||
          message.terminal_reason === "api_error" ||
          message.terminal_reason === "blocking_limit");
      // The CLI also labels 403 authentication_failed; show its text because login cannot grant access.
      const permissionDenied = message.subtype === "success" && message.api_error_status === 403;
      const rewrittenVersion = claudeRewrittenVersion(message, liveQuery.claudeCodeVersion);
      const endpointHost =
        rewrittenVersion === undefined
          ? undefined
          : customClaudeApiEndpointHost(
              (yield* readClaudeSettingsEnv(
                adapterOptions.settings,
                context.input.runtimePolicy.cwd ?? undefined,
                adapterOptions.environment,
              ).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              )).ANTHROPIC_BASE_URL ?? adapterOptions.environment.ANTHROPIC_BASE_URL,
            );
      const rewrittenVersionError =
        endpointHost === undefined
          ? undefined
          : `The custom API endpoint ${endpointHost} reported Claude Code ${rewrittenVersion}, but this session runs Claude Code ${liveQuery.claudeCodeVersion}. Running claude update will not fix this; the endpoint or a proxy behind it rewrote the version.`;
      const failureHint = permissionDenied
        ? message.result
        : (context.authenticationFailureMessage ??
          (usageLimited
            ? "Claude usage limit reached. Send the message again once the limit resets."
            : rewrittenVersionError));
      // Usage-limited /compact reports success; fail it so queued messages wait for the limit to clear.
      const limitedCompaction =
        usageLimited && message.subtype === "success" && message.local_command === "compact"
          ? context.compactionFailure
          : null;
      const outcome: ClaudeTurnOutcome = interrupted
        ? { status: "interrupted", failure: null }
        : limitedCompaction !== null
          ? {
              status: "failed",
              failure: makeProviderFailure({
                class: "usage_limit",
                message: limitedCompaction.message ?? failureHint,
                code: "compaction_failed",
              }),
            }
          : claudeTurnOutcomeFromResult({
              message,
              receivedAt: bufferedResultArrivals.get(message) ?? completedAt,
              failureHint,
              usageLimited,
            });
      const { status, failure: resultFailure } = outcome;
      const resultResetAt = resultFailure?.class === "usage_limit" ? resultFailure.resetAt : null;
      // An untyped rejection without a reset is the gateway's own 429; its text names the reset.
      const resetTimes = Array.from(context.rateLimitResetTimes)
        .filter(([type, time]) => !(type === "unknown" && time === null && resultResetAt != null))
        .map(([, time]) => time);
      const assistantLimit = context.latestAssistantRateLimit;
      if (assistantLimit?.type != null && !context.rateLimitResetTimes.has(assistantLimit.type)) {
        resetTimes.push(assistantLimit.resetAt);
      }
      if (resultResetAt != null) {
        resetTimes.push(resultResetAt);
      }
      const resetAt =
        resetTimes.length > 0 && resetTimes.every((time) => time !== null)
          ? resetTimes.reduce((latest, time) => (time! > latest ? time! : latest), "")
          : null;
      const terminalFailure =
        resultFailure?.class === "usage_limit" ? { ...resultFailure, resetAt } : resultFailure;
      // Claude answers a steer it has not read yet as the next native turn, which echoes
      // the steer. A result without echoes cannot prove that turn will come.
      if (
        status === "completed" &&
        terminalFailure === null &&
        context.pendingSteers.size > 0 &&
        !liveQuery.streamEnded &&
        claudeEchoedPromptUuids(message).length > 0
      ) {
        context.heldResult = message;
        // Claude ended its native turn on this reply; the run continues only for the steer.
        const answer = context.assistant.lastReply;
        if (answer !== null) {
          yield* ctx.ops.publishAssistantArtifacts({
            context,
            ...answer,
            createdAt: answer.startedAt,
            status: "completed",
            completedAt,
            finalAnswer: true,
          });
        }
        return;
      }
      yield* ctx.ops.finalizeActiveTurn({
        context,
        status,
        completedAt,
        result: message,
        ...(terminalFailure === null ? {} : { failure: terminalFailure }),
      });
    }
  });

  return { handleResultFrame };
}
