import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import type {
  ActiveClaudeTurnContext,
  ActiveClaudeSubagent,
  ActiveClaudeToolCall,
  ClaudeSubagentProjectionTarget,
  ClaudeLiveQueryContext,
  ClaudeTaskNotification,
} from "./ClaudeAdapterV2.types.ts";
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
  OrchestrationV2SubagentWorkflow,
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
import * as Equal from "effect/Equal";
import {
  initialWorkflowAgentTranscriptCursor,
  readWorkflowAgentTranscript,
} from "../workflowAgentTranscript.ts";
import type { WorkflowAgentTranscriptCursor } from "../workflowAgentTranscript.ts";
import * as Option from "effect/Option";
import { mergeWorkflowAgentMetadata } from "../workflowAgentAnswers.ts";
import {
  isClaudeTranscriptTurnEnd,
  isClaudeTranscriptConversationLine,
} from "./ClaudeAdapterV2.transcript.ts";
import type { SDKMessage, SDKAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import type { WorkflowAgentMetadata } from "../workflowAgentAnswers.ts";
import {
  mergeClaudeWorkflowProgress,
  CLAUDE_WORKFLOW_TASK_TYPE,
  hasClaudeWorkflowSnapshot,
} from "./claudeWorkflowProgress.ts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import { normalizeClaudeResultText, textFromClaudeContent } from "./ClaudeAdapterV2.turn.ts";
import { text, field } from "../unknownField.ts";
import {
  claudeToolPresentationsFromAssistantMessage,
  claudeToolUseBlocksFromAssistantMessage,
  claudeToolResultEntriesFromMessage,
  claudeToolResultBlocksFromUserMessage,
  claudeToolResultBlocksFromAssistantMessage,
} from "./claudeToolProjection.ts";
import {
  claudeNativeToolInputFromUnknown,
  claudeToolResultSettlesSubagent,
  isClaudeToolResultError,
  toolNameFromClaudeToolResult,
  EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
  inputRecordValue,
  parentToolUseIdFromSdkMessage,
} from "./ClaudeAdapterV2.tools.ts";
import { mcpToolPresentation } from "@hobotnica/provider-core/server/mcpToolPresentation";
import { customClaudeConfigDir, isSafeClaudeFileId } from "./claudeTranscriptFiles.ts";
import { isClaudeNonSubagentTask } from "./ClaudeAdapterV2.background.ts";
import * as Clock from "effect/Clock";
import * as Schedule from "effect/Schedule";

// Claude Code flushes transcript writes every 100 ms, so a workflow member's
// reply can land after the progress frame that settles it. Its transcript
// stays the source of its answer this long after it settles.
const WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS = 500;

const CLAUDE_FORKED_SKILL_TRANSCRIPT_POLL = "1 second";
// Covers the last read and one flush; a stalled mount must not hold the session's frames.
const CLAUDE_FORKED_SKILL_FINISH_TIMEOUT = "2 seconds";

// Claude Code can take about three seconds to register a shell as a movable task.
const STEER_TOOL_GRACE_MS = 3_000;
const STEER_MOVE_RETRY_WINDOW = "15 seconds";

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
  const { queryRunner, idAllocator, adapterOptions, path, fileSystem } = ctx.adapter;
  const {
    sessionSubagentsByTaskId,
    sessionSubagentTaskIdsByToolUseId,
    workflowMemberStates,
    session,
    wakeBuffers,
    appliedSubagentOutcomes,
    subagentToolCalls,
    subagentStopOutcomes,
    queryContext,
    activeTurn,
  } = ctx.state;
  const { input } = ctx;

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

  const withWorkflowMemberThreadIds = (
    workflow: OrchestrationV2SubagentWorkflow,
    coordinatorChildThreadId: ThreadId,
  ): OrchestrationV2SubagentWorkflow => ({
    ...workflow,
    agents: workflow.agents.map((member) => ({
      ...member,
      childThreadId: idAllocator.derive.subagentThread({
        driver: CLAUDE_PROVIDER,
        nativeThreadId: `${coordinatorChildThreadId}:agent:${member.index}`,
      }),
    })),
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

  const projectClaudeWorkflowMembers = Effect.fnUntraced(function* (input: {
    readonly coordinator: ActiveClaudeSubagent;
    readonly workflow: OrchestrationV2SubagentWorkflow;
  }) {
    const parentThread = input.coordinator.childThread;
    const taskId = input.coordinator.task.nativeTaskRef?.nativeId;
    if (parentThread === null || taskId === undefined || taskId === null) return;
    const now = yield* DateTime.now;
    const seen = yield* Ref.get(workflowMemberStates);
    const transcriptDir = input.workflow.runHandles?.transcriptDir;
    const membersWithMetadata = input.workflow.agents.slice();
    const flushWaitedOut =
      (yield* Ref.get(queryContext))?.settledTranscripts.flushedWorkflows.has(taskId) === true;

    for (const [memberIndex, member] of input.workflow.agents.entries()) {
      if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator) return;
      const memberKey = `${input.coordinator.childThreadId}:agent:${member.index}`;
      const previous = seen.get(memberKey);
      const status =
        (member.state === "queued" || member.state === "running") &&
        input.coordinator.task.status !== "running"
          ? input.coordinator.task.status
          : member.state === "queued"
            ? "pending"
            : member.state;
      const settled = status !== "pending" && status !== "running";
      const prompt = member.prompt ?? member.label;
      const model = member.model ?? parentThread.modelSelection.model;
      const attempt = member.attempt ?? previous?.attempt ?? 1;
      const restarted = previous !== undefined && attempt > previous.attempt;
      const createdAt = previous?.createdAt ?? now;
      const startedAt =
        status === "pending"
          ? null
          : member.startedAt !== undefined
            ? DateTime.makeUnsafe(member.startedAt)
            : ((restarted ? null : previous?.startedAt) ?? (status === "running" ? now : null));
      const completedAt = settled
        ? member.completedAt !== undefined
          ? DateTime.makeUnsafe(member.completedAt)
          : ((restarted ? null : previous?.completedAt) ?? now)
        : null;
      const changed =
        restarted ||
        previous?.status !== status ||
        !Equal.equals(previous?.startedAt, startedAt) ||
        !Equal.equals(previous?.completedAt, completedAt) ||
        previous?.result !== member.result ||
        previous?.label !== member.label ||
        previous?.prompt !== prompt ||
        previous?.model !== model;
      const agentId = member.agentId;
      const readTranscript =
        settled &&
        transcriptDir !== undefined &&
        agentId !== undefined &&
        (input.coordinator.task.status === "running"
          ? (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) < 3
          : restarted || previous?.finalTranscriptRead !== true);
      const readLiveTranscript =
        status === "running" && transcriptDir !== undefined && agentId !== undefined;
      if (!changed && !readTranscript && !readLiveTranscript) continue;

      const nodeId = idAllocator.derive.nodeFromProviderItem({
        driver: CLAUDE_PROVIDER,
        nativeItemId: memberKey,
      });
      const childRootNodeId = idAllocator.derive.nodeFromProviderItem({
        driver: CLAUDE_PROVIDER,
        nativeItemId: `${memberKey}:thread-root`,
      });
      const childThreadId = member.childThreadId;
      if (childThreadId === undefined) continue;

      if (previous === undefined || previous.label !== member.label || previous.model !== model) {
        yield* ctx.ops.emitProviderEvent({
          type: "app_thread.created",
          driver: CLAUDE_PROVIDER,
          appThread: makeSubagentChildThread({
            parentThread,
            childThreadId,
            parentNodeId: nodeId,
            activeProviderThreadId: null,
            providerInstanceId: parentThread.providerInstanceId,
            modelSelection: { instanceId: parentThread.providerInstanceId, model },
            title: member.label,
            now: createdAt,
            createdBy: "agent",
            creationSource: "provider",
          }),
        });
      }
      if (previous === undefined || previous.prompt !== prompt) {
        yield* emitSubagentConversationMessage({
          nativeItemId: `${memberKey}:prompt`,
          threadId: childThreadId,
          rootNodeId: childRootNodeId,
          role: "user",
          text: prompt,
          ordinal: 100,
          now,
        });
      }

      const task = {
        id: nodeId,
        threadId: parentThread.id,
        runId: null,
        parentNodeId: input.coordinator.childRootNodeId,
        origin: "provider_native" as const,
        createdBy: "agent" as const,
        driver: CLAUDE_PROVIDER,
        providerInstanceId: parentThread.providerInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: strongNativeRef(CLAUDE_PROVIDER, memberKey),
        prompt,
        title: member.label,
        model,
        status,
        result: member.result ?? null,
        startedAt,
        completedAt,
        updatedAt: now,
      } satisfies OrchestrationV2Subagent;

      const nodeBase = {
        runId: null,
        status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: task.nativeTaskRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      };
      if (changed) {
        for (const node of [
          {
            ...nodeBase,
            id: nodeId,
            threadId: parentThread.id,
            parentNodeId: input.coordinator.childRootNodeId,
            rootNodeId: input.coordinator.childRootNodeId,
            kind: "subagent" as const,
          },
          {
            ...nodeBase,
            id: childRootNodeId,
            threadId: childThreadId,
            parentNodeId: null,
            rootNodeId: childRootNodeId,
            kind: "root_turn" as const,
          },
        ]) {
          yield* ctx.ops.emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node });
        }
        yield* ctx.ops.emitProviderEvent({
          type: "subagent.updated",
          driver: CLAUDE_PROVIDER,
          subagent: task,
        });
      }

      const toolCalls = previous?.toolCalls ?? new Map<string, ActiveClaudeToolCall>();
      let nextItemOrdinal = previous?.nextItemOrdinal ?? 100;
      const target: ClaudeSubagentProjectionTarget = {
        childThreadId,
        childRootNodeId,
        nextOrdinal: () => ++nextItemOrdinal,
        toolCalls,
      };
      const endOpenToolCalls = Effect.fnUntraced(function* () {
        if (toolCalls.size === 0) return;
        yield* ctx.ops.endToolCalls({
          context: null,
          toolCalls: [...toolCalls.values()],
          status: "interrupted",
          completedAt: now,
        });
        toolCalls.clear();
      });
      if (restarted) yield* endOpenToolCalls();
      // Retries can rewrite transcripts past the cursor; rereading from zero repeats only already shown items.
      let transcriptCursor =
        previous === undefined || restarted || previous.agentId !== agentId
          ? initialWorkflowAgentTranscriptCursor
          : previous.transcriptCursor;
      let transcriptMetadata =
        previous === undefined || restarted || previous.agentId !== agentId
          ? {}
          : previous.transcriptMetadata;
      let textShown = !restarted && previous?.textShown === true;
      let resultShown = !restarted && previous?.resultShown === true;
      let turnEnded = !restarted && previous?.turnEnded === true;
      let transcriptRead = false;
      let lastReadAt = now;
      // Pre-tool text is not the reply; wait for turn end.
      const awaitingReply = () => settled && transcriptRead && !turnEnded && !resultShown;
      const flushWindowLeft = (at: DateTime.Utc) =>
        completedAt === null || flushWaitedOut
          ? 0
          : WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS -
            (DateTime.toEpochMillis(at) - DateTime.toEpochMillis(completedAt));
      // Drain capped reads; settled replies can lie beyond the cap.
      let transcriptDrained = true;
      if (
        (readTranscript || readLiveTranscript) &&
        transcriptDir !== undefined &&
        agentId !== undefined
      ) {
        const configDir = customClaudeConfigDir(path, adapterOptions.environment, session.cwd);
        const readNext = (cursor: WorkflowAgentTranscriptCursor) =>
          readWorkflowAgentTranscript({
            transcriptDir,
            agentId,
            cursor,
            ...(configDir === undefined ? {} : { configDir }),
          }).pipe(Effect.option);
        const drain = Effect.fnUntraced(function* () {
          lastReadAt = yield* DateTime.now;
          transcriptDrained = false;
          while (!transcriptDrained) {
            const read = yield* readNext(transcriptCursor);
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
              return false;
            if (Option.isNone(read)) break;
            transcriptRead = true;
            const advanced = read.value.cursor.offset !== transcriptCursor.offset;
            transcriptCursor = read.value.cursor;
            transcriptMetadata = mergeWorkflowAgentMetadata(read.value.lines, transcriptMetadata);
            for (const line of read.value.lines) {
              if (yield* ctx.ops.projectSubagentTranscriptLine(target, line)) textShown = true;
              turnEnded = isClaudeTranscriptTurnEnd(line);
            }
            // A line longer than the cap can't advance; stop rather than spin.
            transcriptDrained = !read.value.truncated || !advanced;
          }
          return true;
        });
        if (!(yield* drain())) return;
        // The coordinator sends no more frames; wait out the transcript flush before using the excerpt.
        // `settleTranscripts` did so before the frame took the message lock, except for replays.
        const waitLeft = flushWindowLeft(lastReadAt);
        if (
          input.coordinator.task.status !== "running" &&
          awaitingReply() &&
          member.result !== undefined &&
          waitLeft > 0
        ) {
          yield* Effect.sleep(waitLeft);
          if (!(yield* drain())) return;
        }
      }
      if (
        transcriptRead &&
        (transcriptMetadata.effort !== member.effort || transcriptMetadata.speed !== member.speed)
      ) {
        membersWithMetadata[memberIndex] = {
          ...member,
          effort: transcriptMetadata.effort,
          speed: transcriptMetadata.speed,
        };
      }
      if (settled) {
        // Open calls receive no results after their member settles.
        yield* endOpenToolCalls();
        if (
          !textShown &&
          !resultShown &&
          member.result !== undefined &&
          (!transcriptRead || flushWindowLeft(lastReadAt) <= 0)
        ) {
          yield* emitSubagentConversationMessage({
            nativeItemId: `${memberKey}:result:${attempt}`,
            threadId: childThreadId,
            rootNodeId: childRootNodeId,
            role: "assistant",
            text: `Partial answer from workflow progress:\n\n${member.result}`,
            ordinal: target.nextOrdinal(),
            now,
          });
          resultShown = true;
        }
      }

      yield* Ref.update(workflowMemberStates, (current) =>
        new Map(current).set(memberKey, {
          status,
          attempt,
          agentId,
          result: member.result,
          label: member.label,
          prompt,
          model,
          transcriptReadAttempts:
            (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) + (readTranscript ? 1 : 0),
          finalTranscriptRead:
            (!restarted && previous?.finalTranscriptRead === true) ||
            (readTranscript &&
              transcriptRead &&
              transcriptDrained &&
              textShown &&
              input.coordinator.task.status !== "running"),
          transcriptCursor,
          transcriptMetadata,
          nextItemOrdinal,
          toolCalls,
          textShown,
          turnEnded,
          resultShown,
          createdAt,
          startedAt,
          completedAt,
        }),
      );
    }
    if (membersWithMetadata.some((member, index) => member !== input.workflow.agents[index])) {
      if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator) return;
      input.coordinator.task = {
        ...input.coordinator.task,
        workflow: { ...input.workflow, agents: membersWithMetadata },
      };
      yield* ctx.ops.emitProviderEvent({
        type: "subagent.updated",
        driver: CLAUDE_PROVIDER,
        subagent: input.coordinator.task,
      });
    }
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

  // Claude Code records the effort a subagent ran at only in its transcript.
  const findSubagentTranscriptDir = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    taskId: string,
  ) {
    const cwd = context.input.runtimePolicy.cwd;
    if (cwd === null || !isSafeClaudeFileId(taskId)) return undefined;
    const configDir = customClaudeConfigDir(path, adapterOptions.environment, cwd);
    const projectsDir = path.join(
      configDir ?? path.join(yield* HostProcess.HomeDirectory, ".claude"),
      "projects",
    );
    // Claude names the project folder after the resolved, possibly hashed, cwd; find the session instead.
    let found: string | undefined;
    for (const project of yield* fileSystem
      .readDirectory(projectsDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))) {
      const candidate = path.join(projectsDir, project, context.nativeThreadId, "subagents");
      if (
        yield* fileSystem
          .exists(path.join(candidate, `agent-${taskId}.jsonl`))
          .pipe(Effect.orElseSucceed(() => false))
      ) {
        found = candidate;
        break;
      }
    }
    return found === undefined ? undefined : { transcriptDir: found, configDir };
  });

  const readSubagentTranscriptEffort = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    taskId: string,
    completed: boolean,
  ) {
    const located = yield* findSubagentTranscriptDir(context, taskId);
    if (located === undefined) return undefined;
    const { transcriptDir, configDir } = located;
    let metadata: WorkflowAgentMetadata = {};
    let cursor = initialWorkflowAgentTranscriptCursor;
    const read = Effect.fnUntraced(function* () {
      while (metadata.messageId === undefined) {
        const next = yield* readWorkflowAgentTranscript({
          transcriptDir,
          agentId: taskId,
          cursor,
          ...(configDir === undefined ? {} : { configDir }),
        }).pipe(Effect.option);
        if (Option.isNone(next)) return false;
        metadata = mergeWorkflowAgentMetadata(next.value.lines, metadata);
        const advanced = next.value.cursor.offset !== cursor.offset;
        cursor = next.value.cursor;
        if (!next.value.truncated || !advanced) break;
      }
      return true;
    });
    // A completed subagent can settle before its first reply is flushed; wait out the flush once.
    if ((yield* read()) && completed && metadata.messageId === undefined) {
      yield* Effect.sleep(WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS);
      yield* read();
    }
    return metadata.effort;
  });

  // How much of the flush window is left for a workflow whose members have not all shown a reply.
  const workflowFlushLeft = Effect.fnUntraced(function* (
    coordinator: ActiveClaudeSubagent,
    message: ClaudeTaskNotification,
  ) {
    const workflow = mergeClaudeWorkflowProgress({
      previous: coordinator.task.workflow,
      message,
    });
    const transcriptDir = workflow?.runHandles?.transcriptDir;
    if (workflow === undefined || transcriptDir === undefined) return 0;
    const configDir = customClaudeConfigDir(path, adapterOptions.environment, session.cwd);
    const seen = yield* Ref.get(workflowMemberStates);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    let longest = 0;
    for (const member of workflow.agents) {
      const { agentId } = member;
      if (agentId === undefined || member.result === undefined) continue;
      const previous = seen.get(`${coordinator.childThreadId}:agent:${member.index}`);
      const known =
        previous === undefined || (member.attempt ?? previous.attempt) > previous.attempt
          ? undefined
          : previous;
      if (known?.finalTranscriptRead === true || known?.resultShown === true) continue;
      const completedAt =
        member.completedAt === undefined
          ? known?.completedAt
          : DateTime.makeUnsafe(member.completedAt);
      const left =
        completedAt == null
          ? WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS
          : WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS - (now - DateTime.toEpochMillis(completedAt));
      if (left <= longest) continue;
      let cursor =
        known?.agentId === agentId ? known.transcriptCursor : initialWorkflowAgentTranscriptCursor;
      let turnEnded = known?.agentId === agentId && known.turnEnded;
      let transcriptRead = false;
      for (let drained = false; !drained;) {
        const read = yield* readWorkflowAgentTranscript({
          transcriptDir,
          agentId,
          cursor,
          ...(configDir === undefined ? {} : { configDir }),
        }).pipe(Effect.option);
        if (Option.isNone(read)) break;
        transcriptRead = true;
        const lastLine = read.value.lines.at(-1);
        if (lastLine !== undefined) turnEnded = isClaudeTranscriptTurnEnd(lastLine);
        drained = !read.value.truncated || read.value.cursor.offset === cursor.offset;
        cursor = read.value.cursor;
      }
      if (transcriptRead && !turnEnded)
        longest = Math.min(left, WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS);
    }
    return longest;
  });

  const finishForkedSkillTranscript = Effect.fnUntraced(function* (
    live: ClaudeLiveQueryContext,
    toolUseId: string,
  ) {
    const transcript = live.forkedSkills.transcripts.get(toolUseId);
    if (transcript === undefined || transcript.finished) return;
    // Read the rest of the transcript, including the report, before the fork can settle.
    yield* Deferred.succeed(transcript.finish, undefined);
    yield* Fiber.await(transcript.fiber).pipe(
      Effect.timeoutOption(CLAUDE_FORKED_SKILL_FINISH_TIMEOUT),
    );
    transcript.finished = true;
  });

  // Claude writes a transcript just after the outcome reaches the stream. The stream waits for it
  // here, before the frame takes the message lock, so approvals, steers and Stop are not held up.
  const settleTranscripts = Effect.fnUntraced(function* (
    live: ClaudeLiveQueryContext,
    message: SDKMessage,
  ) {
    const outcomes: Array<{ readonly taskId: string; readonly completed: boolean }> = [];
    if (message.type === "system" && message.subtype === "task_notification") {
      outcomes.push({ taskId: message.task_id, completed: message.status === "completed" });
    } else if (message.type === "user") {
      const taskIds = yield* Ref.get(sessionSubagentTaskIdsByToolUseId);
      for (const { toolResult, output } of claudeToolResultEntriesFromMessage(message)) {
        const taskId = taskIds.get(toolResult.tool_use_id);
        if (
          taskId !== undefined &&
          parentToolUseIdFromSdkMessage(message) !== toolResult.tool_use_id &&
          claudeToolResultSettlesSubagent(toolResult, output)
        ) {
          outcomes.push({ taskId, completed: !isClaudeToolResultError(toolResult) });
        }
      }
    }
    if (outcomes.length === 0 || (yield* Ref.get(queryContext)) !== live) return;
    const context = (yield* Ref.get(activeTurn)) ?? live.lastTurn;
    if (context === null) return;
    for (const { taskId, completed } of outcomes) {
      const forkedSkillToolUseId = live.forkedSkills.toolUseIdsByTaskId.get(taskId);
      if (forkedSkillToolUseId !== undefined) {
        yield* finishForkedSkillTranscript(live, forkedSkillToolUseId);
      }
      const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
      if (subagent?.task.status !== "running") continue;
      if (
        subagent.task.workflow !== undefined ||
        subagent.nativeTaskType === CLAUDE_WORKFLOW_TASK_TYPE
      ) {
        live.settledTranscripts.flushedWorkflows.delete(taskId);
        if (message.type !== "system" || message.subtype !== "task_notification") continue;
        const left = yield* workflowFlushLeft(subagent, message);
        if (left <= 0) continue;
        yield* Effect.sleep(left);
        live.settledTranscripts.flushedWorkflows.add(taskId);
      } else if (subagent.effort === undefined && subagent.task.modelSelection !== undefined) {
        live.settledTranscripts.efforts.set(
          taskId,
          yield* readSubagentTranscriptEffort(context, taskId, completed),
        );
      }
    }
  });

  const takeSubagentEffort = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    taskId: string,
    completed: boolean,
  ) {
    const efforts = (yield* Ref.get(queryContext))?.settledTranscripts.efforts;
    if (efforts?.has(taskId) !== true) {
      return yield* readSubagentTranscriptEffort(context, taskId, completed);
    }
    const effort = efforts.get(taskId);
    efforts.delete(taskId);
    return effort;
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

export function makeClaudeSubagentLookup(ctx: ClaudeSessionContext) {
  const { sessionSubagentTaskIdsByToolUseId, sessionSubagentsByTaskId } = ctx.state;

  const resolveSubagentByToolUseId = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    toolUseId: string,
  ) {
    const taskId = (yield* Ref.get(sessionSubagentTaskIdsByToolUseId)).get(toolUseId);
    const registered =
      taskId === undefined ? undefined : (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
    return registered ?? context.subagentsByToolUseId.get(toolUseId);
  });

  return { resolveSubagentByToolUseId } satisfies Pick<ClaudeOps, "resolveSubagentByToolUseId">;
}

export function makeClaudeSubagentTranscripts(ctx: ClaudeSessionContext) {
  const { idAllocator } = ctx.adapter;
  const { sessionSubagentsByTaskId } = ctx.state;

  const emitSubagentThinking = Effect.fnUntraced(function* (
    target: ClaudeSubagentProjectionTarget,
    message: SDKAssistantMessage,
    at: DateTime.Utc,
  ) {
    const thinking = message.message.content.flatMap((block) =>
      block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
    );
    for (const [index, text] of thinking.entries()) {
      const nativeItemId = `${message.uuid}:thinking:${index}`;
      yield* ctx.ops.emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId,
          }),
          threadId: target.childThreadId,
          runId: null,
          nodeId: target.childRootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: strongNativeRef(CLAUDE_PROVIDER, nativeItemId),
          parentItemId: null,
          ordinal: target.nextOrdinal(),
          type: "reasoning",
          title: "Thinking",
          text,
          streaming: false,
          status: "completed",
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        },
      });
    }
  });

  const projectSubagentTranscriptLine = Effect.fnUntraced(function* (
    target: ClaudeSubagentProjectionTarget,
    line: unknown,
  ) {
    if (!isClaudeTranscriptConversationLine(line)) return false;
    const at =
      Option.getOrUndefined(DateTime.make(text(field(line, "timestamp")) ?? "")) ??
      (yield* DateTime.now);
    const presentations = claudeToolPresentationsFromAssistantMessage(line);
    for (const toolUse of claudeToolUseBlocksFromAssistantMessage(line)) {
      if (target.toolCalls.has(toolUse.id)) continue;
      yield* ctx.ops.startSubagentToolCall(target, {
        nativeItemId: toolUse.id,
        toolName: toolUse.name,
        toolInput: claudeNativeToolInputFromUnknown(toolUse.input),
        presentation:
          presentations.get(toolUse.id) ??
          mcpToolPresentation({
            toolName: toolUse.name.replace(/^mcp__claude_ai_/u, "mcp__"),
          }),
        startedAt: at,
      });
    }
    for (const { toolResult, output } of claudeToolResultEntriesFromMessage(line)) {
      const toolCall =
        target.toolCalls.get(toolResult.tool_use_id) ??
        (yield* ctx.ops.startSubagentToolCall(target, {
          nativeItemId: toolResult.tool_use_id,
          toolName: toolNameFromClaudeToolResult(toolResult),
          toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
          presentation: undefined,
          startedAt: at,
        }));
      yield* ctx.ops.settleToolCall({
        context: null,
        toolCall,
        registry: target.toolCalls,
        message: line,
        toolResult,
        output,
        completedAt: at,
      });
    }
    if (line.type !== "assistant") return false;
    yield* emitSubagentThinking(target, line, at);
    const assistantText = textFromClaudeContent(line.message.content);
    if (assistantText.length === 0) return false;
    yield* ctx.ops.emitSubagentConversationMessage({
      nativeItemId: line.uuid,
      threadId: target.childThreadId,
      rootNodeId: target.childRootNodeId,
      role: "assistant",
      text: assistantText,
      ordinal: target.nextOrdinal(),
      now: at,
    });
    return true;
  });

  const followForkedSkillTranscript = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    taskId: string,
    shownUuids: Set<string>,
    finish: Deferred.Deferred<void>,
  ) {
    let located: Effect.Success<ReturnType<typeof ctx.ops.findSubagentTranscriptDir>>;
    let cursor = initialWorkflowAgentTranscriptCursor;
    let turnEnded = false;
    const drain = Effect.fnUntraced(function* () {
      if (located === undefined) return;
      const { transcriptDir, configDir } = located;
      for (let drained = false; !drained;) {
        const read = yield* readWorkflowAgentTranscript({
          transcriptDir,
          agentId: taskId,
          cursor,
          ...(configDir === undefined ? {} : { configDir }),
        }).pipe(Effect.option);
        if (Option.isNone(read)) break;
        const advanced = read.value.cursor.offset !== cursor.offset;
        cursor = read.value.cursor;
        // Stopping mid-line would leave a shown line unmarked and repeat it from the stream.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            for (const line of read.value.lines) {
              const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
              const uuid = text(field(line, "uuid"));
              if (subagent === undefined || uuid === undefined || shownUuids.has(uuid)) {
                continue;
              }
              if (
                (yield* projectSubagentTranscriptLine(
                  ctx.ops.subagentProjectionTarget(subagent),
                  line,
                )) &&
                isClaudeTranscriptConversationLine(line) &&
                line.type === "assistant"
              ) {
                const messageId = typeof line.message.id === "string" ? line.message.id : null;
                const reply = textFromClaudeContent(line.message.content);
                subagent.lastAssistantText =
                  messageId !== null && messageId === subagent.lastAssistantMessageId
                    ? `${subagent.lastAssistantText ?? ""}\n${reply}`
                    : reply;
                subagent.lastAssistantMessageId = messageId;
              }
              shownUuids.add(uuid);
              turnEnded = isClaudeTranscriptTurnEnd(line);
            }
          }),
        );
        drained = !read.value.truncated || !advanced;
      }
    });
    while (true) {
      const finishing = yield* Deferred.await(finish).pipe(
        Effect.as(true),
        Effect.timeoutOrElse({
          duration: CLAUDE_FORKED_SKILL_TRANSCRIPT_POLL,
          orElse: () => Effect.succeed(false),
        }),
      );
      if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId)?.task.status !== "running") {
        return;
      }
      located ??= yield* ctx.ops.findSubagentTranscriptDir(context, taskId);
      yield* drain();
      if (!finishing) continue;
      // The fork's report is only in its transcript (the stream never sends it) and can land
      // just after the task_notification.
      if (located !== undefined && !turnEnded) {
        yield* Effect.sleep(WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS);
        yield* drain();
      }
      return;
    }
  });

  return {
    emitSubagentThinking,
    projectSubagentTranscriptLine,
    followForkedSkillTranscript,
  } satisfies Pick<
    ClaudeOps,
    "emitSubagentThinking" | "projectSubagentTranscriptLine" | "followForkedSkillTranscript"
  >;
}

export function makeClaudeIdleWorkflows(ctx: ClaudeSessionContext) {
  const { sessionSubagentsByTaskId } = ctx.state;

  const applyWorkflowProgressWithoutTurn = Effect.fnUntraced(function* (message: SDKMessage) {
    if (message.type !== "system" || message.subtype !== "task_progress") return;
    if (!hasClaudeWorkflowSnapshot(message)) return;
    const taskId = message.task_id;
    const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
    if (
      registered === undefined ||
      registered.task.workflow === undefined ||
      registered.task.status !== "running"
    )
      return;
    const workflow = mergeClaudeWorkflowProgress({
      previous: registered.task.workflow,
      message,
    });
    if (workflow === undefined) return;
    const now = yield* DateTime.now;
    const progress = text(message.description);
    const workflowWithThreads = ctx.ops.withWorkflowMemberThreadIds(
      workflow,
      registered.childThreadId,
    );
    const task = {
      ...registered.task,
      ...(progress === undefined ? {} : { progress }),
      workflow: workflowWithThreads,
      updatedAt: now,
    } satisfies OrchestrationV2Subagent;
    const coordinator = { ...registered, task };
    const accepted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
      const latest = current.get(taskId);
      if (latest !== registered || latest.task.status !== "running") {
        return [false, current] as const;
      }
      return [true, new Map(current).set(taskId, coordinator)] as const;
    });
    if (!accepted) return;
    yield* ctx.ops.emitProviderEvent({
      type: "subagent.updated",
      driver: CLAUDE_PROVIDER,
      subagent: task,
    });
    yield* ctx.ops.projectClaudeWorkflowMembers({
      coordinator,
      workflow: workflowWithThreads,
    });
  });

  return { applyWorkflowProgressWithoutTurn } satisfies Pick<
    ClaudeOps,
    "applyWorkflowProgressWithoutTurn"
  >;
}

export function makeClaudeSettledSubagentRoute(ctx: ClaudeSessionContext) {
  const {
    settledTurnByNativeThread,
    wakeBuffers,
    sessionSubagentTaskIdsByToolUseId,
    sessionSubagentsByTaskId,
  } = ctx.state;

  const settledTurnForSubagentFrame = Effect.fnUntraced(function* (
    nativeThreadId: string,
    message: SDKMessage,
  ) {
    const settled = settledTurnByNativeThread.get(nativeThreadId);
    if (settled === undefined) {
      return null;
    }
    const userResults = claudeToolResultBlocksFromUserMessage(message);
    if (
      message.type === "user" &&
      userResults.length > 0 &&
      userResults.length === message.message.content.length &&
      userResults.every(
        (toolResult) => ctx.ops.findToolCall(settled, toolResult.tool_use_id) !== undefined,
      )
    ) {
      return settled;
    }
    const bufferedStarts = (
      (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? []
    ).flatMap((entry) =>
      entry.type === "system" && entry.subtype === "task_started" && !isClaudeNonSubagentTask(entry)
        ? [entry]
        : [],
    );
    const parentToolUseId = parentToolUseIdFromSdkMessage(message);
    const taskId =
      message.type === "system" && message.subtype === "task_progress"
        ? message.task_id
        : parentToolUseId === null
          ? undefined
          : (yield* Ref.get(sessionSubagentTaskIdsByToolUseId)).get(parentToolUseId);
    const returnedToolUseIds = new Set(
      [...claudeToolResultBlocksFromAssistantMessage(message), ...userResults].map(
        (toolResult) => toolResult.tool_use_id,
      ),
    );
    if (
      bufferedStarts.some(
        (start) =>
          start.task_id === taskId ||
          (start.tool_use_id !== undefined &&
            (start.tool_use_id === parentToolUseId || returnedToolUseIds.has(start.tool_use_id))),
      )
    ) {
      return null;
    }
    if (taskId === undefined) {
      return parentToolUseId === null ? null : settled;
    }
    if (
      returnedToolUseIds.size > 0 &&
      bufferedStarts.some((start) => start.tool_use_id === undefined)
    ) {
      return null;
    }
    const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
    return subagent?.task.status === "running" ? settled : null;
  });

  return { settledTurnForSubagentFrame } satisfies Pick<ClaudeOps, "settledTurnForSubagentFrame">;
}

/** The turn a request is answered on, and the subagent whose launching run owns it, if any. */
export interface ClaudeRequester {
  readonly context: ActiveClaudeTurnContext;
  readonly subagent: ActiveClaudeSubagent | undefined;
}

const readClaudeRequesters = Effect.fnUntraced(function* (ctx: ClaudeSessionContext) {
  const active = yield* Ref.get(ctx.state.activeTurn);
  const live = yield* Ref.get(ctx.state.queryContext);
  const settled =
    live === null ? undefined : ctx.state.settledTurnByNativeThread.get(live.nativeThreadId);
  const registered = yield* Ref.get(ctx.state.sessionSubagentsByTaskId);
  const running = [...registered.values()].filter(({ task }) => task.status === "running");
  return {
    active,
    registered,
    running,
    // Only this process can make a request that does not name its subagent.
    candidates: running.filter(
      (subagent) => live?.subagentsFromEarlierProcesses.has(subagent) !== true,
    ),
    requesterFor: (subagent: ActiveClaudeSubagent | undefined): ClaudeRequester | null => {
      const context =
        subagent === undefined || subagent.providerTurnId === active?.providerTurnId
          ? active
          : (settled ?? active);
      return context === null ? null : { context, subagent };
    },
  };
});

/**
 * Who asks to use a tool. The SDK names the asking agent by its task id. An agent this session
 * never registered is nested under a running one, so it is refused when that could be several.
 */
export const claudeToolRequester = Effect.fnUntraced(function* (
  ctx: ClaudeSessionContext,
  request: { readonly agentId: string | undefined; readonly toolUseId: string },
) {
  const { active, registered, running, candidates, requesterFor } =
    yield* readClaudeRequesters(ctx);
  const named = request.agentId === undefined ? undefined : registered.get(request.agentId);
  if (named !== undefined) return requesterFor(running.includes(named) ? named : undefined);
  const callThreadId = ctx.state.subagentToolCalls.get(request.toolUseId)?.threadId;
  const caller = running.find(({ childThreadId }) => childThreadId === callThreadId);
  if (caller !== undefined || request.agentId === undefined) return requesterFor(caller);
  if (candidates.length === 1) return requesterFor(candidates[0]);
  return candidates.every(({ providerTurnId }) => providerTurnId === active?.providerTurnId)
    ? requesterFor(undefined)
    : null;
});

const claudeMcpToolPrefix = (serverName: string) => {
  const name = serverName.replace(/[^a-zA-Z0-9_-]/gu, "_");
  // Claude also collapses underscores in the names of claude.ai connectors.
  return `mcp__${
    serverName.startsWith("claude.ai ") ? name.replace(/_+/gu, "_").replace(/^_|_$/gu, "") : name
  }__`;
};

/**
 * Who an MCP elicitation belongs to. The SDK names only the server, so an open call to that server
 * decides; without one, everything still running could be asking. Null when several turns could.
 */
export const claudeElicitationRequester = Effect.fnUntraced(function* (
  ctx: ClaudeSessionContext,
  serverName: string,
) {
  const { active, candidates, requesterFor } = yield* readClaudeRequesters(ctx);
  const prefix = claudeMcpToolPrefix(serverName);
  const callingThreadIds = new Set(
    [...ctx.state.subagentToolCalls.values()].flatMap(({ toolName, threadId }) =>
      toolName.startsWith(prefix) ? [threadId] : [],
    ),
  );
  const calling = candidates.filter(({ childThreadId }) => callingThreadIds.has(childThreadId));
  const activeCalls =
    active !== null &&
    [
      ...[...active.toolCalls.values()].map(({ toolName }) => toolName),
      // Output held for the prompt echo has not started its tool calls yet.
      ...active.heldRootFrames.flatMap((frame) =>
        claudeToolUseBlocksFromAssistantMessage(frame).map(({ name }) => name),
      ),
    ].some((toolName) => toolName.startsWith(prefix));
  const mapped = activeCalls || calling.length > 0;
  const subagents = mapped ? calling : candidates;
  const turnIds = new Set(subagents.map(({ providerTurnId }) => providerTurnId));
  if (active !== null && (activeCalls || !mapped)) turnIds.add(active.providerTurnId);
  return turnIds.size === 1 ? requesterFor(subagents[0]) : null;
});

export function makeClaudeSubagentBackgrounding(ctx: ClaudeSessionContext) {
  const {
    activeTurn,
    queryContext,
    interruptedTurns,
    sessionSubagentsByTaskId,
    backgroundedSubagentTaskIds,
    sdkMessageLock,
    sessionScope,
  } = ctx.state;

  // Claude Code starts the next call of a batch as soon as one moves to the background,
  // so a call that later calls in its batch wait on has to finish in the foreground.
  const hasLaterCallInBatch = (context: ActiveClaudeTurnContext, toolUseId: string) => {
    const batch = context.unresolvedToolUseBatches.get(toolUseId);
    if (batch === undefined) return false;
    let after = false;
    for (const [id, other] of context.unresolvedToolUseBatches) {
      if (after && other === batch) return true;
      if (id === toolUseId) after = true;
    }
    return false;
  };

  // Claude reads a steer only between tool calls, so ask it to move running ones to the background.
  // Unread steers share each move. A false reply can mean the CLI has shown the tool call but has
  // not registered its background task yet.
  const scheduleSteerBackgroundMoves = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    live: ClaudeLiveQueryContext,
  ) {
    if (context.pendingSteers.size === 0) return;
    const direct = [...context.pendingSteers.values()].some((steer) => steer.direct);
    const schedule = Effect.fnUntraced(function* (
      toolUseId: string,
      startedAt: DateTime.Utc,
      isForeground: () => boolean,
      onMoved: Effect.Effect<void>,
    ) {
      if (!isForeground()) return;
      // A later tool in the same message can still be streaming. Recheck at message_stop.
      const batch = context.unresolvedToolUseBatches.get(toolUseId);
      const streaming = context.reasoning.messageId;
      if (streaming !== null && (batch === undefined || batch === streaming)) return;
      const scheduled = context.steerBackgroundMoves.get(toolUseId);
      if (scheduled !== undefined) {
        if (direct) yield* Deferred.succeed(scheduled, undefined);
        return;
      }
      const wake = yield* Deferred.make<void>();
      context.steerBackgroundMoves.set(toolUseId, wake);
      const delay =
        DateTime.toEpochMillis(startedAt) + STEER_TOOL_GRACE_MS - (yield* Clock.currentTimeMillis);
      const move = Effect.gen(function* () {
        if (
          context.pendingSteers.size === 0 ||
          context.steersClosed ||
          live.stopping ||
          (yield* Ref.get(activeTurn)) !== context ||
          (yield* Ref.get(queryContext)) !== live ||
          (yield* Ref.get(interruptedTurns)).has(context.providerTurnId) ||
          !isForeground() ||
          hasLaterCallInBatch(context, toolUseId)
        ) {
          return undefined;
        }
        // Claude can list the moved command before it answers this request.
        context.movedForSteer.add(toolUseId);
        const moved = yield* live.query.backgroundTasks(toolUseId);
        if (!moved) context.movedForSteer.delete(toolUseId);
        // Without `is_backgrounded`, a launch joins the roster before the move, so no frame need follow.
        if (context.movedForSteer.has(toolUseId)) {
          yield* sdkMessageLock.withPermits(1)(
            Effect.gen(function* () {
              if (yield* ctx.ops.awaitCommandsMovedForSteer(context.nativeThreadId, context)) {
                yield* ctx.ops.emitRosterUpdate(
                  context.nativeThreadId,
                  (yield* Ref.get(activeTurn)) === context ? context : null,
                );
              }
            }),
          );
        }
        if (moved && isForeground()) yield* onMoved;
        return moved;
      });
      const wait =
        direct || delay <= 0
          ? Effect.void
          : Deferred.await(wake).pipe(Effect.timeoutOption(delay), Effect.asVoid);
      yield* wait.pipe(
        Effect.andThen(
          move.pipe(
            Effect.repeat({
              schedule: Schedule.spaced("1 second"),
              while: (moved) => moved === false,
            }),
            Effect.timeoutOption(STEER_MOVE_RETRY_WINDOW),
          ),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("orchestration-v2.claude-steer-background-task-failed", {
            toolUseId,
            cause,
          }),
        ),
        Effect.ensuring(Effect.sync(() => context.steerBackgroundMoves.delete(toolUseId))),
        Effect.forkIn(sessionScope),
      );
    });

    for (const [toolUseId, call] of context.toolCalls) {
      if (
        (call.toolName !== "Bash" && call.toolName !== "Task") ||
        inputRecordValue(call.input, "run_in_background") === true
      ) {
        continue;
      }
      yield* schedule(
        toolUseId,
        call.startedAt,
        () => {
          const current = context.toolCalls.get(toolUseId);
          return current !== undefined && current.backgrounded !== true;
        },
        Effect.sync(() => {
          const current = context.toolCalls.get(toolUseId);
          if (current !== undefined) current.backgrounded = true;
        }),
      );
    }
    for (const [taskId, subagent] of context.subagentsByTaskId) {
      const toolUseId = subagent.runToolUseId;
      if (
        toolUseId === null ||
        subagent.task.status !== "running" ||
        subagent.task.startedAt === null ||
        subagent.task.parentNodeId !== subagent.rootNodeId ||
        live.subagentsFromEarlierProcesses.has(subagent) ||
        (yield* ctx.ops.isNestedSubagentTask(taskId))
      ) {
        continue;
      }
      yield* schedule(
        toolUseId,
        subagent.task.startedAt,
        () => {
          const current = Ref.getUnsafe(sessionSubagentsByTaskId).get(taskId);
          return (
            current?.task.status === "running" &&
            current.runToolUseId === toolUseId &&
            !Ref.getUnsafe(backgroundedSubagentTaskIds).has(taskId)
          );
        },
        Ref.update(backgroundedSubagentTaskIds, (current) => new Set(current).add(taskId)),
      );
    }
  });

  return { scheduleSteerBackgroundMoves } satisfies Pick<ClaudeOps, "scheduleSteerBackgroundMoves">;
}
