import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import type { ActiveClaudeTurnContext, ActiveClaudeSubagent } from "./ClaudeAdapterV2.types.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import {
  canonicalClaudeSubagentModel,
  claudeSubagentModelSelection,
} from "./ClaudeAdapterV2.subagent.ts";
import * as DateTime from "effect/DateTime";
import { emitItemArtifacts, strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import type {
  ThreadId,
  OrchestrationV2ExecutionNode,
  OrchestrationV2Subagent,
  OrchestrationV2WorkflowRunHandles,
  RunId,
} from "@hobotnica/contracts";
import {
  makeSubagentConversationArtifacts,
  makeSubagentChildThread,
  subagentThreadTitle,
} from "@hobotnica/provider-core/server/subagentProjection";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  mergeClaudeWorkflowProgress,
  CLAUDE_WORKFLOW_TASK_TYPE,
} from "./claudeWorkflowProgress.ts";
import * as Deferred from "effect/Deferred";
import { normalizeClaudeResultText } from "./ClaudeAdapterV2.turn.ts";
import { customClaudeConfigDir } from "./claudeTranscriptFiles.ts";
import { makeClaudeWorkflowMembers } from "./ClaudeAdapterV2.workflowMembers.ts";
import { makeClaudeTranscriptSettlement } from "./ClaudeAdapterV2.forkedSkills.ts";

export { makeClaudeIdleWorkflows } from "./ClaudeAdapterV2.workflowMembers.ts";
export { makeClaudeSubagentTranscripts } from "./ClaudeAdapterV2.forkedSkills.ts";
export {
  claudeElicitationRequester,
  claudeToolRequester,
  makeClaudeSettledSubagentRoute,
  makeClaudeSubagentBackgrounding,
  makeClaudeSubagentLookup,
  type ClaudeRequester,
} from "./ClaudeAdapterV2.subagentRouting.ts";

export function makeClaudeSubagentIdentity(ctx: ClaudeSessionContext) {
  const { idAllocator } = ctx.adapter;

  const claudeSubagentIds = (context: ActiveClaudeTurnContext, taskId: string) => ({
    nodeId: idAllocator.derive.nodeFromProviderItem({
      driver: CLAUDE_PROVIDER,
      nativeItemId: `task:${taskId}`,
    }),
    childRootNodeId: idAllocator.derive.nodeFromProviderItem({
      driver: CLAUDE_PROVIDER,
      nativeItemId: `task:${taskId}:thread-root`,
    }),
    childThreadId: idAllocator.derive.subagentThread({
      driver: CLAUDE_PROVIDER,
      nativeThreadId: `${context.input.providerThread.id}:${taskId}`,
    }),
    turnItemId: idAllocator.derive.turnItemFromProviderItem({
      driver: CLAUDE_PROVIDER,
      nativeItemId: `task:${taskId}:subagent`,
    }),
  });

  return { claudeSubagentIds } satisfies Pick<ClaudeOps, "claudeSubagentIds">;
}

export function makeClaudeSubagentProjection(ctx: ClaudeSessionContext) {
  const { queryRunner, idAllocator, adapterOptions, path } = ctx.adapter;
  const {
    appliedSubagentOutcomes,
    sessionSubagentTaskIdsByToolUseId,
    sessionSubagentsByTaskId,
    subagentStopOutcomes,
    subagentToolCalls,
    wakeBuffers,
  } = ctx.state;
  const { input } = ctx;

  const { withWorkflowMemberThreadIds, projectClaudeWorkflowMembers, workflowFlushLeft } =
    makeClaudeWorkflowMembers(ctx);
  const {
    findSubagentTranscriptDir,
    finishForkedSkillTranscript,
    settleTranscripts,
    takeSubagentEffort,
  } = makeClaudeTranscriptSettlement(ctx, workflowFlushLeft);

  // A `context: fork` skill, or a foreground subagent whose replies were never streamed,
  // leaves no model on any frame; only its transcript records it, written once it finishes.
  const transcriptModel = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    nativeThreadId: string,
    taskId: string,
  ) {
    const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
    if (
      registered === undefined ||
      registered.task.model !== null ||
      registered.task.status === "running"
    ) {
      return undefined;
    }
    const model = yield* queryRunner
      .subagentModel({
        sessionId: nativeThreadId,
        agentId: taskId,
        dir: context.input.runtimePolicy.cwd,
        configDir: customClaudeConfigDir(
          path,
          adapterOptions.environment,
          context.input.runtimePolicy.cwd,
        ),
        threadId: context.input.threadId,
        providerSessionId: input.providerSessionId,
      })
      .pipe(
        Effect.catch(() =>
          Effect.logWarning("orchestration-v2.claude-subagent-model-lookup-failed", {
            taskId,
          }).pipe(Effect.as(null)),
        ),
      );
    return model === null || model === "<synthetic>"
      ? undefined
      : canonicalClaudeSubagentModel(ctx.adapter.modelCatalog, model);
  });

  // Resume frames reference the launch call, but task_started names SendMessage; recover the mapping from CLI storage.
  const recoverResumedClaudeSubagent = Effect.fnUntraced(function* (resume: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeThreadId: string;
    readonly taskId: string;
    readonly toolUseId: string | undefined;
    readonly title: string;
  }) {
    if (
      resume.toolUseId === undefined ||
      ctx.ops.findToolCall(resume.context, resume.toolUseId) === undefined ||
      resume.context.subagentsByTaskId.has(resume.taskId) ||
      (yield* Ref.get(sessionSubagentsByTaskId)).has(resume.taskId)
    ) {
      return;
    }
    const launchToolUseId = yield* queryRunner
      .subagentLaunchToolUseId({
        sessionId: resume.nativeThreadId,
        agentId: resume.taskId,
        dir: resume.context.input.runtimePolicy.cwd,
        configDir: customClaudeConfigDir(
          path,
          adapterOptions.environment,
          resume.context.input.runtimePolicy.cwd,
        ),
        threadId: resume.context.input.threadId,
        providerSessionId: input.providerSessionId,
      })
      .pipe(
        Effect.catch(() =>
          Effect.logWarning("orchestration-v2.claude-subagent-launch-lookup-failed", {
            taskId: resume.taskId,
          }).pipe(Effect.as(null)),
        ),
      );
    if (launchToolUseId === null || launchToolUseId === resume.toolUseId) {
      return;
    }
    const ids = ctx.ops.claudeSubagentIds(resume.context, resume.taskId);
    const now = yield* DateTime.now;
    const subagent: ActiveClaudeSubagent = {
      nativeTaskType: undefined,
      confirmedOutcome: undefined,
      childThread: null,
      task: {
        id: ids.nodeId,
        threadId: resume.context.input.threadId,
        runId: resume.context.input.runId,
        parentNodeId: resume.context.input.rootNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver: CLAUDE_PROVIDER,
        providerInstanceId: resume.context.input.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId: ids.childThreadId,
        nativeTaskRef: strongNativeRef(CLAUDE_PROVIDER, resume.taskId),
        prompt: "",
        title: resume.title,
        model: null,
        result: null,
        status: "completed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
      rootNodeId: resume.context.input.rootNodeId,
      childThreadId: ids.childThreadId,
      childRootNodeId: ids.childRootNodeId,
      turnItemId: ids.turnItemId,
      turnItemOrdinal: yield* ctx.ops.resolveItemOrdinal(
        resume.context,
        `task:${resume.taskId}:subagent`,
      ),
      providerTurnId: resume.context.providerTurnId,
      runToolUseId: launchToolUseId,
      effort: undefined,
      nextChildItemOrdinal: 100,
      resultNativeItemId: `task:${resume.taskId}:result`,
      resultItemOrdinal: null,
      lastAssistantText: null,
      lastAssistantMessageId: null,
    };
    yield* Ref.update(sessionSubagentsByTaskId, (current) =>
      new Map(current).set(resume.taskId, subagent),
    );
    yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
      new Map(current).set(launchToolUseId, resume.taskId),
    );
  });

  const emitSubagentConversationMessage = Effect.fnUntraced(function* (input: {
    readonly nativeItemId: string;
    readonly threadId: ThreadId;
    readonly senderThreadId?: ThreadId;
    readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly workflowScript?: boolean;
    readonly ordinal: number;
    readonly now: DateTime.Utc;
  }) {
    const artifacts = makeSubagentConversationArtifacts({
      messageId: idAllocator.derive.messageFromProviderItem({
        driver: CLAUDE_PROVIDER,
        nativeItemId: input.nativeItemId,
      }),
      turnItemId: idAllocator.derive.turnItemFromProviderItem({
        driver: CLAUDE_PROVIDER,
        nativeItemId: input.nativeItemId,
      }),
      threadId: input.threadId,
      ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
      rootNodeId: input.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: strongNativeRef(CLAUDE_PROVIDER, input.nativeItemId),
      role: input.role,
      text: input.text,
      ...(input.workflowScript === undefined ? {} : { workflowScript: input.workflowScript }),
      ordinal: input.ordinal,
      now: input.now,
    });
    yield* emitItemArtifacts(ctx.ops.emitProviderEvent, CLAUDE_PROVIDER, {
      message: artifacts.message,
      turnItem: artifacts.turnItem,
    });
  });

  const confirmedSubagentOutcome = (task: OrchestrationV2Subagent | undefined) => {
    if (
      task === undefined ||
      task.completedAt === null ||
      (task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled")
    )
      return;
    return { status: task.status, completedAt: task.completedAt, result: task.result };
  };

  const discardBufferedSubagentStarts = (
    nativeThreadId: string,
    taskId: string,
    outcome: SDKMessage,
  ) =>
    Ref.update(wakeBuffers, (current) => {
      const entry = current.get(nativeThreadId);
      if (entry === undefined) return current;
      const outcomeIndex = entry.messages.indexOf(outcome);
      const messages = entry.messages.filter(
        (buffered, index) =>
          !(
            (outcomeIndex === -1 || index < outcomeIndex) &&
            buffered.type === "system" &&
            (buffered.subtype === "task_started" || buffered.subtype === "task_progress") &&
            buffered.task_id === taskId
          ),
      );
      return messages.length === entry.messages.length
        ? current
        : new Map(current).set(nativeThreadId, { ...entry, messages });
    });

  const updateClaudeSubagentNode = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly taskId: string;
    readonly toolUseId?: string;
    readonly prompt?: string;
    readonly title?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly owner?: ActiveClaudeSubagent;
    readonly nativeTaskType?: string;
    readonly progress?: string;
    readonly workflowFrame?: unknown;
    readonly workflowName?: string;
    readonly workflowRunHandles?: OrchestrationV2WorkflowRunHandles;
    readonly result?: string;
    readonly status: Extract<
      OrchestrationV2ExecutionNode["status"],
      "running" | "completed" | "failed" | "cancelled"
    >;
    readonly reopen?: boolean;
    readonly nativeRunId?: string;
    readonly nativeOutcome?: Extract<
      SDKMessage,
      { readonly type: "system"; readonly subtype: "task_notification" }
    >;
    // The process that ran it exited, which confirms the outcome as a native one would.
    readonly processExited?: true;
    readonly onlyIfRunningInRun?: RunId | null;
  }) {
    const registeredSubagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.taskId);
    const existingSubagent =
      input.onlyIfRunningInRun !== undefined
        ? registeredSubagent
        : (input.context.subagentsByTaskId.get(input.taskId) ??
          (input.toolUseId === undefined
            ? undefined
            : input.context.subagentsByToolUseId.get(input.toolUseId)) ??
          registeredSubagent);
    if (existingSubagent === undefined && input.status !== "running") {
      return;
    }
    if (
      input.onlyIfRunningInRun !== undefined &&
      (existingSubagent?.task.status !== "running" ||
        existingSubagent.task.runId !== input.onlyIfRunningInRun)
    )
      return;
    // Only task_started may reopen a terminal task id on resume; late task_progress must not.
    const isReopen =
      input.reopen === true &&
      existingSubagent !== undefined &&
      existingSubagent.task.status !== "running" &&
      input.status === "running";
    if (
      existingSubagent !== undefined &&
      existingSubagent.task.status !== "running" &&
      input.status === "running" &&
      !isReopen
    ) {
      return;
    }
    // Resume task_started uses the SendMessage tool_use_id and sent message as its prompt.
    const resumeToolUseId =
      input.reopen === true &&
      existingSubagent !== undefined &&
      input.toolUseId !== undefined &&
      input.toolUseId !== existingSubagent.runToolUseId &&
      input.prompt !== undefined
        ? input.toolUseId
        : null;
    const lifecycleChanged =
      existingSubagent === undefined ||
      existingSubagent.task.status !== input.status ||
      (input.reopen === true && input.status === "running");

    const now = yield* DateTime.now;
    const nativeItemId = `task:${input.taskId}`;
    const derivedIds = ctx.ops.claudeSubagentIds(input.context, input.taskId);
    const nodeId = existingSubagent?.task.id ?? derivedIds.nodeId;
    const childRootNodeId = existingSubagent?.childRootNodeId ?? derivedIds.childRootNodeId;
    const childThreadId = existingSubagent?.childThreadId ?? derivedIds.childThreadId;
    const turnItemOrdinal =
      existingSubagent?.turnItemOrdinal ??
      (yield* ctx.ops.resolveItemOrdinal(input.context, `${nativeItemId}:subagent`));
    const priorTask =
      existingSubagent === undefined
        ? undefined
        : isReopen
          ? (({ progress: _staleProgress, ...rest }) => ({ ...rest, result: null }))(
              existingSubagent.task,
            )
          : existingSubagent.task;
    const workflow = mergeClaudeWorkflowProgress({
      previous: priorTask?.workflow,
      ...(input.workflowName === undefined ? {} : { name: input.workflowName }),
      ...(input.workflowRunHandles === undefined ? {} : { runHandles: input.workflowRunHandles }),
      message: input.workflowFrame,
    });
    const workflowWithThreads =
      workflow === undefined ? undefined : withWorkflowMemberThreadIds(workflow, childThreadId);
    // Unstated effort stays unknown until the transcript reports it: a custom agent definition may override the owner's.
    // Read it before the settle: a run stops consuming events once its subagents settle.
    const effort =
      existingSubagent === undefined
        ? input.effort
        : (existingSubagent.effort ??
          (lifecycleChanged &&
          input.status !== "running" &&
          existingSubagent.task.modelSelection !== undefined &&
          (input.nativeTaskType ?? existingSubagent.nativeTaskType) !== CLAUDE_WORKFLOW_TASK_TYPE
            ? yield* takeSubagentEffort(input.context, input.taskId, input.status === "completed")
            : undefined));
    const model = input.model ?? priorTask?.model ?? null;
    const movesToCurrentRun =
      input.reopen === true && input.status === "running" && existingSubagent !== undefined;
    const task = {
      ...(priorTask ?? {
        id: nodeId,
        threadId: input.context.input.threadId,
        runId: input.context.input.runId,
        parentNodeId: input.owner?.task.id ?? input.context.input.rootNodeId,
        origin: "provider_native" as const,
        createdBy: "agent" as const,
        driver: CLAUDE_PROVIDER,
        providerInstanceId: input.context.input.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: strongNativeRef(CLAUDE_PROVIDER, input.taskId),
        prompt: input.prompt ?? "",
        title: input.title ?? null,
        model: input.model ?? null,
        result: null,
        startedAt: now,
      }),
      status: input.status,
      ...(movesToCurrentRun ? { runId: input.context.input.runId } : {}),
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
      ...(input.title === undefined ? {} : { title: input.title }),
      model,
      ...(existingSubagent === undefined || existingSubagent.task.modelSelection !== undefined
        ? {
            modelSelection: claudeSubagentModelSelection(
              ctx.adapter.modelCatalog,
              input.context.input.modelSelection.instanceId,
              model || input.context.input.modelSelection.model,
              effort,
            ),
          }
        : {}),
      ...(input.progress === undefined ? {} : { progress: input.progress }),
      ...(workflowWithThreads === undefined ? {} : { workflow: workflowWithThreads }),
      ...(input.result === undefined ? {} : { result: input.result }),
      ...(isReopen ? { startedAt: now } : {}),
      completedAt: input.status === "running" ? null : (priorTask?.completedAt ?? now),
      updatedAt: now,
    } satisfies OrchestrationV2Subagent;
    const subagent = {
      task,
      nativeTaskType: input.nativeTaskType ?? existingSubagent?.nativeTaskType,
      confirmedOutcome:
        input.nativeOutcome !== undefined || input.processExited === true
          ? confirmedSubagentOutcome(task)
          : isReopen
            ? undefined
            : existingSubagent?.confirmedOutcome,
      rootNodeId: existingSubagent?.rootNodeId ?? input.context.input.rootNodeId,
      childThreadId,
      childRootNodeId,
      turnItemId: existingSubagent?.turnItemId ?? derivedIds.turnItemId,
      turnItemOrdinal,
      providerTurnId:
        existingSubagent === undefined || movesToCurrentRun
          ? input.context.providerTurnId
          : existingSubagent.providerTurnId,
      runToolUseId:
        existingSubagent === undefined
          ? (input.toolUseId ?? null)
          : (resumeToolUseId ?? existingSubagent.runToolUseId),
      childThread: existingSubagent?.childThread ?? null,
      effort,
      nextChildItemOrdinal: existingSubagent?.nextChildItemOrdinal ?? 100,
      resultNativeItemId:
        existingSubagent === undefined
          ? `${nativeItemId}:result`
          : isReopen && input.nativeRunId !== undefined
            ? `${nativeItemId}:result:${input.nativeRunId}`
            : existingSubagent.resultNativeItemId,
      resultItemOrdinal: isReopen ? null : (existingSubagent?.resultItemOrdinal ?? null),
      lastAssistantText:
        input.reopen === true ? null : (existingSubagent?.lastAssistantText ?? null),
      lastAssistantMessageId:
        input.reopen === true ? null : (existingSubagent?.lastAssistantMessageId ?? null),
    } satisfies ActiveClaudeSubagent;
    // Ingestion can terminalize after lookup; reopen only that generation to preserve newer results.
    const accepted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
      const registered = current.get(input.taskId);
      if (
        (input.onlyIfRunningInRun !== undefined &&
          (registered?.task.status !== "running" ||
            registered.task.runId !== input.onlyIfRunningInRun)) ||
        (registered !== undefined &&
          registered.task.status !== "running" &&
          input.status === "running" &&
          !(isReopen && registered === existingSubagent))
      ) {
        return [false, current] as const;
      }
      return [true, new Map(current).set(input.taskId, subagent)] as const;
    });
    if (!accepted) return;
    if (input.nativeOutcome !== undefined) appliedSubagentOutcomes.add(input.nativeOutcome);
    if (existingSubagent !== undefined && input.status !== "running") {
      const openCalls = [...subagentToolCalls.values()].filter(
        (toolCall) => toolCall.threadId === existingSubagent.childThreadId,
      );
      yield* ctx.ops.endToolCalls({
        context: input.context,
        toolCalls: openCalls,
        status: input.status === "cancelled" ? "interrupted" : "failed",
        completedAt: yield* DateTime.now,
      });
      for (const toolCall of openCalls) {
        subagentToolCalls.delete(toolCall.nativeItemId);
      }
    }
    input.context.subagentsByTaskId.set(input.taskId, subagent);
    if (input.toolUseId !== undefined) {
      input.context.subagentsByToolUseId.set(input.toolUseId, subagent);
      const toolUseId = input.toolUseId;
      yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
        current.get(toolUseId) === input.taskId
          ? current
          : new Map(current).set(toolUseId, input.taskId),
      );
    }

    if (subagent.childThread === null) {
      const childThread = makeSubagentChildThread({
        parentThread: input.context.input.appThread,
        childThreadId,
        parentNodeId: nodeId,
        activeProviderThreadId: null,
        providerInstanceId: input.context.input.modelSelection.instanceId,
        modelSelection: task.modelSelection ?? input.context.input.modelSelection,
        title: subagentThreadTitle({
          parentTitle: input.context.input.appThread.title,
          prompt: task.prompt,
          title:
            workflowWithThreads === undefined
              ? task.title
              : `Workflow · ${workflowWithThreads.name ?? task.title ?? "Untitled"}`,
          ordinal: input.context.subagentsByTaskId.size,
        }),
        now,
        createdBy: "agent",
        creationSource: "provider",
      });
      // Recovery cannot tell whether the child thread was already persisted.
      yield* ctx.ops.emitProviderEvent({
        type: "app_thread.created",
        driver: CLAUDE_PROVIDER,
        appThread: childThread,
        ...(existingSubagent === undefined ? {} : { createOnly: true }),
      });
      subagent.childThread = childThread;
    }

    if (lifecycleChanged) {
      yield* ctx.ops.emitProviderEvent({
        type: "node.updated",
        driver: CLAUDE_PROVIDER,
        node: {
          id: nodeId,
          threadId: task.threadId,
          runId: task.runId,
          parentNodeId: task.parentNodeId,
          rootNodeId: subagent.rootNodeId,
          kind: "subagent",
          status: input.status,
          countsForRun: false,
          providerThreadId: input.context.input.providerThread.id,
          providerTurnId: input.context.providerTurnId,
          nativeItemRef: strongNativeRef(CLAUDE_PROVIDER, input.taskId),
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
        },
      });
    }
    // Emit before child records so the resumed run can adopt the child thread.
    yield* ctx.ops.emitProviderEvent({
      type: "subagent.updated",
      driver: CLAUDE_PROVIDER,
      subagent: task,
    });
    if (lifecycleChanged) {
      yield* ctx.ops.emitProviderEvent({
        type: "node.updated",
        driver: CLAUDE_PROVIDER,
        node: {
          id: childRootNodeId,
          threadId: childThreadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: childRootNodeId,
          kind: "root_turn",
          status: input.status,
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: task.nativeTaskRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
        },
      });
    }
    const promptNativeItemId =
      existingSubagent === undefined
        ? `${nativeItemId}:prompt`
        : resumeToolUseId === null
          ? null
          : `${nativeItemId}:prompt:${resumeToolUseId}`;
    if (promptNativeItemId !== null) {
      yield* emitSubagentConversationMessage({
        nativeItemId: promptNativeItemId,
        senderThreadId: input.context.input.threadId,
        threadId: childThreadId,
        rootNodeId: childRootNodeId,
        role: "user",
        text: task.prompt,
        // Workflow prompts are collapsed scripts; clients open with the plan. A brief must not be mistaken for a script.
        ...(existingSubagent === undefined ? { workflowScript: task.workflow !== undefined } : {}),
        ordinal: existingSubagent === undefined ? 100 : ++subagent.nextChildItemOrdinal,
        now,
      });
    }
    if (workflowWithThreads !== undefined) {
      yield* projectClaudeWorkflowMembers({
        coordinator: subagent,
        workflow: workflowWithThreads,
      });
      if ((yield* Ref.get(sessionSubagentsByTaskId)).get(input.taskId) !== subagent) return;
    }
    yield* ctx.ops.emitProviderEvent({
      type: "turn_item.updated",
      driver: CLAUDE_PROVIDER,
      turnItem: {
        id: subagent.turnItemId,
        threadId: task.threadId,
        runId: task.runId,
        nodeId: task.id,
        providerThreadId: input.context.input.providerThread.id,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef: task.nativeTaskRef,
        parentItemId: null,
        ordinal: subagent.turnItemOrdinal,
        status: task.status,
        title: task.title,
        startedAt: task.startedAt,
        completedAt: task.completedAt,
        updatedAt: task.updatedAt,
        type: "subagent",
        subagentId: task.id,
        origin: task.origin,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        childThreadId: task.childThreadId,
        prompt: task.prompt,
        ...(task.progress === undefined ? {} : { progress: task.progress }),
        result: task.result,
      },
    });

    if (input.nativeOutcome !== undefined && subagent.confirmedOutcome !== undefined) {
      const outcome = subagentStopOutcomes.get(input.taskId);
      if (outcome !== undefined) yield* Deferred.succeed(outcome, subagent.confirmedOutcome);
    }

    const resultAlreadyShown =
      input.status === "completed" &&
      input.result !== undefined &&
      normalizeClaudeResultText(subagent.lastAssistantText ?? "") ===
        normalizeClaudeResultText(input.result);
    if (
      input.result !== undefined &&
      input.result.trim().length > 0 &&
      input.status !== "running" &&
      !resultAlreadyShown
    ) {
      const resultItemOrdinal = subagent.resultItemOrdinal ?? ++subagent.nextChildItemOrdinal;
      subagent.resultItemOrdinal = resultItemOrdinal;
      yield* emitSubagentConversationMessage({
        nativeItemId: subagent.resultNativeItemId,
        threadId: childThreadId,
        rootNodeId: childRootNodeId,
        role: "assistant",
        text: input.result,
        ordinal: resultItemOrdinal,
        now,
      });
    }
  });

  return {
    transcriptModel,
    recoverResumedClaudeSubagent,
    withWorkflowMemberThreadIds,
    emitSubagentConversationMessage,
    projectClaudeWorkflowMembers,
    discardBufferedSubagentStarts,
    findSubagentTranscriptDir,
    settleTranscripts,
    finishForkedSkillTranscript,
    updateClaudeSubagentNode,
  } satisfies Pick<
    ClaudeOps,
    | "transcriptModel"
    | "recoverResumedClaudeSubagent"
    | "withWorkflowMemberThreadIds"
    | "emitSubagentConversationMessage"
    | "projectClaudeWorkflowMembers"
    | "discardBufferedSubagentStarts"
    | "findSubagentTranscriptDir"
    | "settleTranscripts"
    | "finishForkedSkillTranscript"
    | "updateClaudeSubagentNode"
  >;
}
