import type {
  ActiveClaudeTurnContext,
  ClaudeLiveQueryContext,
  ClaudeTaskNotification,
} from "./ClaudeAdapterV2.types.ts";
import type { ClaudeSessionContext } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import type {
  SDKMessage,
  SDKTaskStartedMessage,
  SDKTaskProgressMessage,
  SDKAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as Ref from "effect/Ref";
import { isClaudeProviderContinuationTurn } from "./ClaudeAdapterV2.turn.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import {
  isClaudeNonSubagentTask,
  isClaudeLocalCommandEcho,
  claudeTaskTypeFromSdkMessage,
  claudeForkedSkillToolUseId,
} from "./ClaudeAdapterV2.background.ts";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import {
  PENDING_CLAUDE_SUBAGENT_FRAME_CAP,
  PENDING_CLAUDE_SUBAGENT_CAP,
} from "./ClaudeAdapterV2.subagent.ts";
import * as Deferred from "effect/Deferred";
import { tailClaudeTaskOutput } from "./ClaudeTaskOutputTail.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { CLAUDE_WORKFLOW_TASK_TYPE, hasClaudeWorkflowSnapshot } from "./claudeWorkflowProgress.ts";
import { text, field } from "../unknownField.ts";

export function makeClaudeTaskFrames(ctx: ClaudeSessionContext) {
  const { idAllocator, path, fileSystem } = ctx.adapter;
  const {
    settledTurnByNativeThread,
    sessionSubagentsByTaskId,
    wakeBuffers,
    subagentStopOutcomes,
    sessionScope,
    pendingSubagentLaunchesByToolUseId,
    pendingSubagentFramesByToolUseId,
    taskOutputTails,
    backgroundedSubagentTaskIds,
    sessionSubagentTaskIdsByToolUseId,
    appliedSubagentOutcomes,
  } = ctx.state;

  const handleFrameWithoutTurn = Effect.fnUntraced(function* (
    liveQuery: ClaudeLiveQueryContext,
    message: SDKMessage,
  ) {
    if (isClaudeLocalCommandEcho(message)) {
      return;
    }
    yield* ctx.ops.applyWorkflowProgressWithoutTurn(message);
    // Buffer wake evidence before clearing the task from the roster.
    if (message.type === "system" && message.subtype === "task_notification") {
      yield* ctx.ops.bufferWakeMessage({ nativeThreadId: liveQuery.nativeThreadId, message });
      yield* ctx.ops.applyBackgroundTaskRosterMessage({
        nativeThreadId: liveQuery.nativeThreadId,
        message,
        activeContext: null,
      });
      const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
      const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
      const hasBufferedStart =
        (yield* Ref.get(wakeBuffers))
          .get(liveQuery.nativeThreadId)
          ?.messages.some(
            (entry) =>
              entry.type === "system" &&
              entry.subtype === "task_started" &&
              entry.task_id === message.task_id,
          ) ?? false;
      const canApplyOutcome =
        subagentStopOutcomes.has(message.task_id) ||
        (!hasBufferedStart && registered?.task.workflow === undefined);
      if (registered !== undefined && settled !== undefined && canApplyOutcome) {
        yield* ctx.ops.discardBufferedSubagentStarts(
          liveQuery.nativeThreadId,
          message.task_id,
          message,
        );
        yield* ctx.ops.updateClaudeSubagentNode({
          context: settled,
          taskId: message.task_id,
          ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
          workflowFrame: message,
          nativeOutcome: message,
          result: message.summary,
          status: ctx.ops.claudeTaskOutcome(message.status),
          onlyIfRunningInRun: registered.task.runId,
        });
      }
    } else {
      yield* ctx.ops.applyBackgroundTaskRosterMessage({
        nativeThreadId: liveQuery.nativeThreadId,
        message,
        activeContext: null,
      });
      yield* ctx.ops.bufferWakeMessage({ nativeThreadId: liveQuery.nativeThreadId, message });
    }
  });

  // Holds a subagent frame that arrived before the task_started naming its launch.
  const holdSubagentFrame = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    frameParentToolUseId: string,
    message: SDKMessage,
  ) {
    const droppedToolUseId = yield* Ref.modify(pendingSubagentFramesByToolUseId, (current) => {
      const frames = current.get(frameParentToolUseId) ?? [];
      if (frames.length >= PENDING_CLAUDE_SUBAGENT_FRAME_CAP) {
        return [frameParentToolUseId, current] as const;
      }
      const next = new Map(current).set(frameParentToolUseId, [...frames, message]);
      const oldest = next.keys().next();
      if (next.size > PENDING_CLAUDE_SUBAGENT_CAP && !oldest.done) {
        next.delete(oldest.value);
        return [oldest.value, next] as const;
      }
      return [null, next] as const;
    });
    if (droppedToolUseId !== null) {
      yield* Effect.logWarning("orchestration-v2.claude-subagent-frames-dropped", {
        providerTurnId: context.providerTurnId,
        parentToolUseId: droppedToolUseId,
      });
    }
  });

  const startTask = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    liveQuery: ClaudeLiveQueryContext,
    message: SDKTaskStartedMessage,
  ) {
    if (isClaudeNonSubagentTask(message)) {
      const tailedCall =
        message.tool_use_id === undefined
          ? undefined
          : ctx.ops.findToolCall(context, message.tool_use_id);
      if (tailedCall !== undefined && message.is_backgrounded === true) {
        tailedCall.backgrounded = true;
      }
      if (
        liveQuery.taskOutputRoot !== undefined &&
        message.task_type === "local_bash" &&
        // Older Claude Code builds omit the flag on foreground calls.
        message.is_backgrounded !== true &&
        tailedCall?.classification.itemType === "command_execution" &&
        !taskOutputTails.has(tailedCall.nativeItemId)
      ) {
        const itemId = idAllocator.derive.turnItemFromProviderItem({
          driver: CLAUDE_PROVIDER,
          nativeItemId: tailedCall.nativeItemId,
        });
        const stop = yield* Deferred.make<void>();
        const fiber = yield* tailClaudeTaskOutput({
          root: liveQuery.taskOutputRoot,
          sessionId: message.session_id,
          taskId: message.task_id,
          stop,
          onChunk: (chunk) =>
            ctx.ops.emitProviderEvent({
              type: "command_output.delta",
              driver: CLAUDE_PROVIDER,
              threadId: tailedCall.threadId,
              itemId,
              chunk,
            }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.forkIn(sessionScope),
        );
        taskOutputTails.set(tailedCall.nativeItemId, { fiber, stop });
      }
      context.ignoredTaskIds.add(message.task_id);
      yield* ctx.ops.applyBackgroundTaskRosterMessage({
        nativeThreadId: liveQuery.nativeThreadId,
        message,
        activeContext: context,
      });
    } else {
      const launch =
        message.tool_use_id === undefined
          ? undefined
          : pendingSubagentLaunchesByToolUseId.get(message.tool_use_id);
      if (message.tool_use_id !== undefined) {
        pendingSubagentLaunchesByToolUseId.delete(message.tool_use_id);
      }
      const owner =
        launch?.ownerToolUseId === undefined
          ? undefined
          : yield* ctx.ops.resolveSubagentByToolUseId(context, launch.ownerToolUseId);
      // Nested subagents default to their owner's model.
      const model = launch?.model ?? owner?.task.model ?? undefined;
      if (
        message.is_backgrounded === true &&
        !(yield* ctx.ops.isNestedSubagentTask(message.task_id))
      ) {
        yield* Ref.update(backgroundedSubagentTaskIds, (current) =>
          new Set(current).add(message.task_id),
        );
      }
      yield* ctx.ops.recoverResumedClaudeSubagent({
        context,
        nativeThreadId: liveQuery.nativeThreadId,
        taskId: message.task_id,
        toolUseId: message.tool_use_id,
        title: message.description,
      });
      const isWorkflow = claudeTaskTypeFromSdkMessage(message) === CLAUDE_WORKFLOW_TASK_TYPE;
      const workflowName = isWorkflow ? text(field(message, "workflow_name")) : undefined;

      yield* ctx.ops.updateClaudeSubagentNode({
        context,
        taskId: message.task_id,
        ...(message.task_type === undefined ? {} : { nativeTaskType: message.task_type }),
        ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
        ...(message.prompt === undefined ? {} : { prompt: message.prompt }),
        ...(model === undefined ? {} : { model }),
        ...(launch?.effort === undefined ? {} : { effort: launch.effort }),
        ...(owner === undefined ? {} : { owner }),
        ...(isWorkflow
          ? {
              workflowFrame: message,
              ...(workflowName === undefined ? {} : { workflowName }),
            }
          : {}),

        title: message.description,
        status: "running",
        reopen: true,
        ...(message.run_id === undefined ? {} : { nativeRunId: message.run_id }),
      });
      const forkedSkillToolUseId = claudeForkedSkillToolUseId(message);
      if (forkedSkillToolUseId !== undefined) {
        const { forkedSkills } = liveQuery;
        forkedSkills.toolUseIdsByTaskId.set(message.task_id, forkedSkillToolUseId);
        yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
          new Map(current).set(forkedSkillToolUseId, message.task_id),
        );
        const previous = forkedSkills.transcripts.get(forkedSkillToolUseId);
        if (previous !== undefined) yield* Fiber.interrupt(previous.fiber);
        const shownUuids = new Set<string>();
        const finish = yield* Deferred.make<void>();
        const fiber = yield* ctx.ops
          .followForkedSkillTranscript(context, message.task_id, shownUuids, finish)
          .pipe(Effect.forkIn(sessionScope));
        forkedSkills.transcripts.set(forkedSkillToolUseId, {
          fiber,
          shownUuids,
          finish,
          finished: false,
        });
      }
      yield* Ref.update(wakeBuffers, (current) => {
        const entry = current.get(liveQuery.nativeThreadId);
        if (entry === undefined) return current;
        const replayIndex = entry.messages.indexOf(message);
        const messages = entry.messages.filter(
          (buffered, index) =>
            !(
              (replayIndex === -1 || index < replayIndex) &&
              buffered.type === "system" &&
              (buffered.subtype === "task_started" || buffered.subtype === "task_notification") &&
              buffered.task_id === message.task_id
            ),
        );
        return messages.length === entry.messages.length
          ? current
          : new Map(current).set(liveQuery.nativeThreadId, { ...entry, messages });
      });
    }
  });

  const progressTask = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    liveQuery: ClaudeLiveQueryContext,
    message: SDKTaskProgressMessage,
  ) {
    const progress = message.description.trim();
    const isBackgroundTask = yield* ctx.ops.hasPendingBackgroundTaskOnNativeThread(
      liveQuery.nativeThreadId,
      message.task_id,
    );
    const carriesWorkflowTelemetry = hasClaudeWorkflowSnapshot(message);
    const isWorkflowCoordinator =
      (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.workflow !== undefined;
    if (
      (carriesWorkflowTelemetry || (progress.length > 0 && !isWorkflowCoordinator)) &&
      !context.ignoredTaskIds.has(message.task_id) &&
      !isBackgroundTask
    ) {
      yield* ctx.ops.updateClaudeSubagentNode({
        context,
        taskId: message.task_id,
        ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
        ...(progress.length === 0 ? {} : { progress }),
        workflowFrame: message,
        status: "running",
      });
    }
  });

  const settleTask = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    liveQuery: ClaudeLiveQueryContext,
    message: ClaudeTaskNotification,
  ) {
    const isRegistered = (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
    // A task whose start is still held for the next wake drain has no
    // node to finish yet; hold its outcome behind that start, or the
    // drain replays the start alone and the task stays running.
    if (!isRegistered) {
      yield* Ref.update(wakeBuffers, (current) => {
        const entry = current.get(liveQuery.nativeThreadId);
        if (
          entry === undefined ||
          entry.messages.includes(message) ||
          !entry.messages.some(
            (buffered) =>
              buffered.type === "system" &&
              buffered.subtype === "task_started" &&
              buffered.task_id === message.task_id,
          )
        ) {
          return current;
        }
        return new Map(current).set(liveQuery.nativeThreadId, {
          ...entry,
          messages: [...entry.messages, message],
        });
      });
    }
    if (!appliedSubagentOutcomes.has(message) && isRegistered) {
      yield* ctx.ops.discardBufferedSubagentStarts(
        liveQuery.nativeThreadId,
        message.task_id,
        message,
      );
    }
    const wasBackgroundTask = yield* ctx.ops.isKnownOpaqueBackgroundTaskOnNativeThread(
      liveQuery.nativeThreadId,
      message.task_id,
    );
    if (!isClaudeProviderContinuationTurn(context.input)) {
      if (wasBackgroundTask) {
        yield* ctx.ops.recordWakeReport(
          liveQuery.nativeThreadId,
          message.task_id,
          yield* ctx.ops.opaqueTaskWakeReport(liveQuery.nativeThreadId, message),
        );
      } else if (
        !wasBackgroundTask &&
        (yield* Ref.get(backgroundedSubagentTaskIds)).has(message.task_id)
      ) {
        const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
        yield* ctx.ops.recordWakeReport(liveQuery.nativeThreadId, message.task_id, {
          kind: "subagent",
          label: registered?.task.title ?? undefined,
          outcome: ctx.ops.claudeTaskOutcome(message.status),
          childThreadId: registered?.childThreadId,
        });
      }
    }
    yield* Ref.update(backgroundedSubagentTaskIds, (current) => {
      if (!current.has(message.task_id)) return current;
      const updated = new Set(current);
      updated.delete(message.task_id);
      return updated;
    });
    yield* ctx.ops.applyBackgroundTaskRosterMessage({
      nativeThreadId: liveQuery.nativeThreadId,
      message,
      activeContext: context,
    });
    if (
      !wasBackgroundTask &&
      !context.ignoredTaskIds.has(message.task_id) &&
      !appliedSubagentOutcomes.has(message)
    ) {
      // A forked skill's summary is only its name; its last reply is the report.
      const result = liveQuery.forkedSkills.toolUseIdsByTaskId.delete(message.task_id)
        ? ((yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.lastAssistantText ??
          undefined)
        : message.summary;
      yield* ctx.ops.updateClaudeSubagentNode({
        context,
        taskId: message.task_id,
        ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
        workflowFrame: message,
        nativeOutcome: message,
        ...(result === undefined ? {} : { result }),
        status:
          message.status === "completed"
            ? "completed"
            : message.status === "stopped"
              ? "cancelled"
              : "failed",
      });
    }
    if (wasBackgroundTask) {
      yield* ctx.ops.clearOpaqueBackgroundTaskReplayTombstone(
        liveQuery.nativeThreadId,
        message.task_id,
      );
    }
  });

  const projectSubagentThinking = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    assistantParentToolUseId: string,
    message: SDKAssistantMessage,
  ) {
    const thinking = message.message.content.flatMap((block) =>
      block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
    );
    const subagent =
      thinking.length === 0
        ? undefined
        : yield* ctx.ops.resolveSubagentByToolUseId(context, assistantParentToolUseId);
    if (subagent !== undefined) {
      yield* ctx.ops.emitSubagentThinking(
        ctx.ops.subagentProjectionTarget(subagent),
        message,
        yield* DateTime.now,
      );
    }
  });

  const projectSubagentReply = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    assistantParentToolUseId: string,
    message: SDKMessage,
    assistantText: { readonly nativeItemId: string; readonly text: string },
  ) {
    const subagent = yield* ctx.ops.resolveSubagentByToolUseId(context, assistantParentToolUseId);
    if (subagent === undefined) {
      return;
    }
    const now = yield* DateTime.now;
    const nativeMessageId =
      message.type === "assistant" && typeof message.message.id === "string"
        ? message.message.id
        : null;
    subagent.lastAssistantText =
      nativeMessageId !== null && nativeMessageId === subagent.lastAssistantMessageId
        ? `${subagent.lastAssistantText ?? ""}\n${assistantText.text}`
        : assistantText.text;
    subagent.lastAssistantMessageId = nativeMessageId;
    yield* ctx.ops.emitSubagentConversationMessage({
      nativeItemId: assistantText.nativeItemId,
      threadId: subagent.childThreadId,
      rootNodeId: subagent.childRootNodeId,
      role: "assistant",
      text: assistantText.text,
      ordinal: ++subagent.nextChildItemOrdinal,
      now,
    });
  });

  return {
    handleFrameWithoutTurn,
    holdSubagentFrame,
    startTask,
    progressTask,
    settleTask,
    projectSubagentThinking,
    projectSubagentReply,
  };
}
