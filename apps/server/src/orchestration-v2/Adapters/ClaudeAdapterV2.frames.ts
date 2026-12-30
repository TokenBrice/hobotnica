import type { ActiveClaudeTurnContext } from "./ClaudeAdapterV2.types.ts";
import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import type { ClaudeAgentSdkQuerySession } from "./claudeQueryRunner.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Ref from "effect/Ref";
import {
  claudePromptLifecycle,
  normalizeClaudeSessionTitle,
  assistantTextFromSdkMessage,
  isClaudeGoalAcknowledgement,
  normalizeClaudeResultText,
  isClaudeTaskNotificationOriginResult,
  claudeEchoedPromptUuids,
  isClaudePromptEchoGatedFrame,
  claudeFrameToolUseIds,
  isClaudeResultForOtherTurn,
} from "./ClaudeAdapterV2.turn.ts";
import {
  isClaudeNonSubagentTask,
  isClaudeBackgroundTasksChangedMessage,
  isClaudeRootTurnFrame,
} from "./ClaudeAdapterV2.background.ts";
import * as DateTime from "effect/DateTime";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import { claudeFocusRequestedPanePlugin } from "./ClaudeAdapterV2.tasks.ts";
import { parentToolUseIdFromSdkMessage } from "./ClaudeAdapterV2.tools.ts";
import { text, field } from "../unknownField.ts";
import { claudeToolUseBlocksFromAssistantMessage } from "./claudeToolProjection.ts";
import { isCompactionCommandMessage } from "@hobotnica/contracts";
import { makeClaudeStreamFrames } from "./ClaudeAdapterV2.frameStream.ts";
import type { ClaudeAssistantSnapshot } from "./ClaudeAdapterV2.frameStream.ts";
import { makeClaudeSystemFrames } from "./ClaudeAdapterV2.frameSystem.ts";
import { makeClaudeTaskFrames } from "./ClaudeAdapterV2.frameTasks.ts";
import { makeClaudeToolFrames } from "./ClaudeAdapterV2.frameTools.ts";
import { makeClaudeResultFrames } from "./ClaudeAdapterV2.frameResult.ts";

const EMPTY_ASSISTANT_SNAPSHOT: ClaudeAssistantSnapshot = {
  unstreamedText: [],
  streamedReply: null,
};

export function makeClaudeFrames(ctx: ClaudeSessionContext) {
  const {
    queryContext,
    activeTurn,
    nestedSubagentTaskIds,
    sessionSubagentsByTaskId,
    pendingSubagentFramesByToolUseId,
    sessionSubagentTaskIdsByToolUseId,
  } = ctx.state;

  const streamFrames = makeClaudeStreamFrames(ctx);
  const systemFrames = makeClaudeSystemFrames(ctx);
  const taskFrames = makeClaudeTaskFrames(ctx);
  const toolFrames = makeClaudeToolFrames(ctx);
  const resultFrames = makeClaudeResultFrames(ctx);

  // Branch order is load-bearing: each early return keeps the frame from every later branch.
  const handleSdkMessageFrame = Effect.fnUntraced(function* (input: {
    readonly query: ClaudeAgentSdkQuerySession;
    readonly message: SDKMessage;
    readonly replayed?: boolean;
  }) {
    const liveQuery = yield* Ref.get(queryContext);
    if (liveQuery?.query !== input.query) {
      return;
    }

    const message = input.message;
    // The SDK can emit a late suggestion even when this query did not request one.
    if (message.type === "prompt_suggestion") return;
    // Track before routing: idle-wake Monitors report tasks before replaying their tool calls.
    yield* ctx.ops.trackClaudeMonitorCalls(message);
    yield* ctx.ops.trackClaudeScheduledWakeup(liveQuery.nativeThreadId, message);
    // Update before routing because the idle wake gate reads this.
    if (
      message.type === "system" &&
      message.subtype === "task_started" &&
      !isClaudeNonSubagentTask(message) &&
      (message.spawn_depth ?? 1) > 1
    ) {
      yield* Ref.update(nestedSubagentTaskIds, (current) =>
        current.has(message.task_id) ? current : new Set(current).add(message.task_id),
      );
    }
    if (message.type === "rate_limit_event") {
      yield* systemFrames.handleRateLimitEvent(liveQuery, message);
      return;
    }
    const context =
      (yield* Ref.get(activeTurn)) ??
      (yield* ctx.ops.settledTurnForSubagentFrame(liveQuery.nativeThreadId, message));
    if (context === null) {
      yield* taskFrames.handleFrameWithoutTurn(liveQuery, message);
      return;
    }
    if (context === (yield* Ref.get(activeTurn))) {
      yield* systemFrames.trackUnansweredRequest(context, liveQuery, message);
    }
    const focusedPlugin = claudeFocusRequestedPanePlugin(message);
    if (focusedPlugin !== null && context === (yield* Ref.get(activeTurn))) {
      yield* systemFrames.failPaneFocusRequest(context, liveQuery, focusedPlugin);
      return;
    }
    yield* ctx.ops.trackClaudeGoal({ nativeThreadId: liveQuery.nativeThreadId, context, message });

    if (message.type === "stream_event" && !message.parent_tool_use_id) {
      yield* streamFrames.handleStreamEvent(context, liveQuery, message);
      return;
    }
    const snapshot =
      message.type === "assistant" &&
      !message.parent_tool_use_id &&
      !context.reasoning.snapshots.has(message.uuid)
        ? yield* streamFrames.projectAssistantSnapshot(context, message)
        : EMPTY_ASSISTANT_SNAPSHOT;

    if (
      message.type === "assistant" &&
      input.replayed !== true &&
      message.parent_tool_use_id === null
    ) {
      streamFrames.recordRootAssistantFrame(context, message);
    }

    if (
      message.type === "system" &&
      message.subtype === "status" &&
      (message.compact_result !== undefined ||
        (message.status === null && message.permissionMode === undefined))
    ) {
      yield* systemFrames.settleCompactionStatus(context, message);
    }

    // Every trigger discards the conversation, so reset whatever the trigger is.
    if (message.type === "conversation_reset") {
      yield* systemFrames.resetConversation(context);
      return;
    }

    if (
      message.type === "system" &&
      (message.subtype === "compact_boundary" ||
        (message.subtype === "status" && message.status === "compacting"))
    ) {
      yield* systemFrames.handleCompaction(context, message);
      return;
    }

    if (
      message.type === "system" &&
      (message.subtype === "model_refusal_fallback" ||
        (message.subtype === "informational" && message.level !== "info"))
    ) {
      yield* systemFrames.handleNotice(context, message);
      return;
    }

    if (message.type === "system" && message.subtype === "api_retry") {
      yield* systemFrames.handleApiRetry(context, message);
      return;
    }

    if (message.type === "assistant" && input.replayed !== true) {
      yield* streamFrames.recordAssistantUsage(context, message);
    }

    const frameParentToolUseId = parentToolUseIdFromSdkMessage(message);
    if (
      frameParentToolUseId !== null &&
      (yield* ctx.ops.resolveSubagentByToolUseId(context, frameParentToolUseId)) === undefined
    ) {
      yield* taskFrames.holdSubagentFrame(context, frameParentToolUseId, message);
      return;
    }

    if (isClaudeBackgroundTasksChangedMessage(message)) {
      yield* ctx.ops.applyBackgroundTaskRosterMessage({
        nativeThreadId: liveQuery.nativeThreadId,
        message,
        activeContext: context,
      });
      return;
    }

    if (message.type === "system" && message.subtype === "task_started") {
      yield* taskFrames.startTask(context, liveQuery, message);
    }

    if (
      message.type === "system" &&
      (message.subtype as string) === "session_title_changed" &&
      "title" in message &&
      typeof message.title === "string"
    ) {
      context.nativeSessionTitle = normalizeClaudeSessionTitle(message.title);
    }

    if (
      message.type === "result" &&
      message.subtype === "success" &&
      !message.is_error &&
      message.local_command === "rename" &&
      context.nativeSessionTitle !== null
    ) {
      yield* systemFrames.adoptRenamedTitle(context, liveQuery, context.nativeSessionTitle);
    }

    if (message.type === "system" && message.subtype === "task_progress") {
      yield* taskFrames.progressTask(context, liveQuery, message);
    }

    if (message.type === "system" && message.subtype === "task_notification") {
      yield* taskFrames.settleTask(context, liveQuery, message);
    }

    const toolUses = claudeToolUseBlocksFromAssistantMessage(message);
    yield* toolFrames.startToolCalls(context, message, toolUses);

    if (
      context.pendingSteers.size > 0 &&
      (toolUses.length > 0 || (message.type === "system" && message.subtype === "task_started"))
    ) {
      yield* ctx.ops.scheduleSteerBackgroundMoves(context, liveQuery);
    }

    yield* toolFrames.settleToolResults(context, liveQuery, message);

    const assistantParentToolUseId = parentToolUseIdFromSdkMessage(message);
    if (message.type === "assistant" && assistantParentToolUseId !== null) {
      yield* taskFrames.projectSubagentThinking(context, assistantParentToolUseId, message);
    }
    const assistantText = assistantTextFromSdkMessage(message);
    if (message.type === "assistant" && assistantParentToolUseId === null) {
      context.assistant.lastReply = snapshot.streamedReply;
    }
    if (
      assistantText !== null &&
      assistantText.text.length > 0 &&
      assistantParentToolUseId !== null
    ) {
      yield* taskFrames.projectSubagentReply(
        context,
        assistantParentToolUseId,
        message,
        assistantText,
      );
      return;
    }
    if (isClaudeGoalAcknowledgement(message)) {
      // The CLI repeats a local command's output as the turn's result text.
      if (assistantText !== null) {
        context.assistant.noticeTexts.add(normalizeClaudeResultText(assistantText.text));
      }
      return;
    }
    // Claude Code echoes /compact's stdout ("Not enough messages to compact.") as a
    // synthetic assistant message. The compaction item reports that outcome; it is not a
    // reply.
    if (
      message.type === "assistant" &&
      "local_command_source" in message &&
      isCompactionCommandMessage({ role: "user", ...context.input.message })
    ) {
      return;
    }
    if (assistantText !== null && assistantText.text.length > 0) {
      yield* streamFrames.projectRootAssistantText(context, assistantText, snapshot);
      return;
    }

    yield* resultFrames.handleResultFrame(context, liveQuery, message);
  });

  const takeReleasableSubagentFrames = Effect.fnUntraced(function* (message: SDKMessage) {
    if (
      message.type !== "system" ||
      (message.subtype !== "task_started" &&
        message.subtype !== "task_progress" &&
        message.subtype !== "task_notification") ||
      message.tool_use_id === undefined ||
      !(yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id)
    ) {
      return [];
    }
    const toolUseId = message.tool_use_id;
    const taskId = message.task_id;
    yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
      current.get(toolUseId) === taskId ? current : new Map(current).set(toolUseId, taskId),
    );
    return yield* Ref.modify(pendingSubagentFramesByToolUseId, (current) => {
      const frames = current.get(toolUseId);
      if (frames === undefined) {
        return [[] as ReadonlyArray<SDKMessage>, current] as const;
      }
      const next = new Map(current);
      next.delete(toolUseId);
      return [frames, next] as const;
    });
  });

  const routeSdkMessage = Effect.fnUntraced(function* (input: {
    readonly query: ClaudeAgentSdkQuerySession;
    readonly message: SDKMessage;
  }) {
    if (input.message.type !== "system" || input.message.subtype !== "task_started") {
      for (const message of yield* takeReleasableSubagentFrames(input.message)) {
        yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
      }
    }
    yield* handleSdkMessageFrame(input);
    for (const message of yield* takeReleasableSubagentFrames(input.message)) {
      yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
    }
  });

  const handleRoutedSdkMessage = Effect.fnUntraced(function* (input: {
    readonly query: ClaudeAgentSdkQuerySession;
    readonly message: SDKMessage;
  }) {
    const liveQuery = yield* Ref.get(queryContext);
    if (liveQuery?.query !== input.query) return;
    const { forkedSkills } = liveQuery;
    const parentToolUseId = Reflect.get(input.message, "parent_tool_use_id");
    // The fork's frames end where the root turn resumes; a system frame (init) can come between.
    const forkFramesDone =
      input.message.type === "result" ||
      (input.message.type !== "system" && isClaudeRootTurnFrame(input.message));
    for (const [toolUseId, notification] of forkedSkills.heldNotifications) {
      if (!forkFramesDone) break;
      forkedSkills.heldNotifications.delete(toolUseId);
      forkedSkills.transcripts.delete(toolUseId);
      yield* routeSdkMessage({ query: input.query, message: notification });
    }
    if (input.message.type === "system" && input.message.subtype === "task_notification") {
      const forkedSkillToolUseId = forkedSkills.toolUseIdsByTaskId.get(input.message.task_id);
      if (
        forkedSkillToolUseId !== undefined &&
        !forkedSkills.heldNotifications.has(forkedSkillToolUseId)
      ) {
        // A start held back with its notification could not be waited for before the lock.
        yield* ctx.ops.finishForkedSkillTranscript(liveQuery, forkedSkillToolUseId);
        forkedSkills.heldNotifications.set(forkedSkillToolUseId, input.message);
        return;
      }
    }
    const uuid = text(field(input.message, "uuid"));
    if (
      typeof parentToolUseId === "string" &&
      uuid !== undefined &&
      forkedSkills.transcripts.get(parentToolUseId)?.shownUuids.has(uuid) === true
    ) {
      return;
    }
    yield* routeSdkMessage(input);
  });

  const heldToolUseIds = (context: ActiveClaudeTurnContext): ReadonlySet<string> =>
    new Set(
      context.heldRootFrames.flatMap((frame) =>
        parentToolUseIdFromSdkMessage(frame) === null
          ? claudeToolUseBlocksFromAssistantMessage(frame).map((toolUse) => toolUse.id)
          : [],
      ),
    );

  const releaseHeldRootFrames = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
    context.promptEcho = "confirmed";
    const liveQuery = yield* Ref.get(queryContext);
    const held = context.heldRootFrames.splice(0);
    if (liveQuery === null) {
      return;
    }
    for (const message of held) {
      yield* handleRoutedSdkMessage({ query: liveQuery.query, message });
    }
  });

  const handleSdkMessage = Effect.fnUntraced(function* (input: {
    readonly query: ClaudeAgentSdkQuerySession;
    readonly message: SDKMessage;
  }) {
    const message = input.message;
    const context = yield* Ref.get(activeTurn);
    const liveQuery = yield* Ref.get(queryContext);
    // The API answering again is recovery; a long text or tool input block emits nothing
    // else. Judged here, in arrival order: held and buffered frames are handled later.
    if (
      context !== null &&
      liveQuery?.query === input.query &&
      message.type === "stream_event" &&
      message.parent_tool_use_id == null &&
      message.event.type === "message_start"
    ) {
      yield* ctx.ops.completeProviderRetry(context, yield* DateTime.now);
    }
    if (context !== null && context.pendingSteers.size > 0 && liveQuery?.query === input.query) {
      yield* ctx.ops.markSteersAccepted(context, message);
    }
    if (
      context?.promptUuid === null &&
      liveQuery?.query === input.query &&
      isClaudeRootTurnFrame(message)
    ) {
      context.nativeWakeStarted = true;
    }
    if (
      context === null ||
      context.promptUuid === null ||
      context.promptEcho === "confirmed" ||
      liveQuery?.query !== input.query
    ) {
      yield* handleRoutedSdkMessage(input);
      return;
    }
    if (claudeEchoedPromptUuids(message).includes(context.promptUuid)) {
      if (liveQuery.promptEchoMode === "unknown" || liveQuery.promptEchoMode === "acknowledged") {
        liveQuery.promptEchoMode =
          message.type !== "result" && context.gatedFramesBeforeEcho === 0
            ? "early"
            : "result_only";
      }
      yield* releaseHeldRootFrames(context);
      yield* handleRoutedSdkMessage(input);
      return;
    }
    const lifecycle = claudePromptLifecycle(message);
    if (lifecycle?.uuid === context.promptUuid) {
      if (liveQuery.promptEchoMode === "unknown") {
        liveQuery.promptEchoMode = "acknowledged";
      }
      if (lifecycle.state === "started") {
        context.promptStarted = true;
      }
      // Previously recorded prompt uuids complete without starting a turn.
      if (lifecycle.state === "completed" && !context.promptStarted) {
        yield* Effect.logWarning("orchestration-v2.claude-prompt-completed-without-turn", {
          providerTurnId: context.providerTurnId,
          promptUuid: context.promptUuid,
        });
        yield* ctx.ops.finalizeActiveTurn({
          context,
          status: "failed",
          completedAt: yield* DateTime.now,
          failure: makeProviderFailure({
            class: "provider_error",
            message: "Claude acknowledged the message but never started a turn for it.",
          }),
        });
        return;
      }
    }
    if (!isClaudePromptEchoGatedFrame(message)) {
      if (
        context.heldRootFrames.length > 0 &&
        claudeFrameToolUseIds(message).some((id) => heldToolUseIds(context).has(id))
      ) {
        context.heldRootFrames.push(message);
        return;
      }
      yield* handleRoutedSdkMessage(input);
      return;
    }
    context.gatedFramesBeforeEcho += 1;
    if (
      message.type === "result" &&
      isClaudeResultForOtherTurn({
        message,
        promptUuid: context.promptUuid,
        steerUuids: context.steerUuids,
        promptEchoMode: liveQuery.promptEchoMode,
      })
    ) {
      const held = context.heldRootFrames.splice(0);
      context.gatedFramesBeforeEcho = 0;
      if (message.num_turns === 0) {
        context.heldRootFrames.push(...held);
        yield* Effect.logDebug("orchestration-v2.claude-result-for-other-turn-dropped", {
          providerTurnId: context.providerTurnId,
          origin: message.origin?.kind,
          uuid: message.uuid,
        });
        return;
      }
      if (liveQuery.promptEchoMode === "early") {
        yield* Effect.logInfo("orchestration-v2.claude-wake-turn-before-prompt", {
          providerTurnId: context.providerTurnId,
          origin: message.origin?.kind,
          heldFrames: held.length,
        });
        for (const frame of [...held, message]) {
          yield* ctx.ops.bufferWakeMessage({
            nativeThreadId: liveQuery.nativeThreadId,
            message: frame,
          });
        }
        return;
      }
      // Foreign output already streamed; exclude its result so only the prompt's own echoing result settles the turn.
      if (isClaudeTaskNotificationOriginResult(message)) {
        yield* ctx.ops.clearWakeReports(liveQuery.nativeThreadId);
      }
      yield* Effect.logInfo("orchestration-v2.claude-result-for-other-turn", {
        providerTurnId: context.providerTurnId,
        origin: message.origin?.kind,
        num_turns: message.num_turns,
        uuid: message.uuid,
      });
      return;
    }
    if (liveQuery.promptEchoMode !== "early") {
      yield* handleRoutedSdkMessage(input);
      return;
    }
    if (message.type !== "result") {
      context.heldRootFrames.push(message);
      return;
    }
    yield* releaseHeldRootFrames(context);
    yield* handleRoutedSdkMessage(input);
  });

  return { heldToolUseIds, releaseHeldRootFrames, handleSdkMessage } satisfies Pick<
    ClaudeOps,
    "heldToolUseIds" | "releaseHeldRootFrames" | "handleSdkMessage"
  >;
}
