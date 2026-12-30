import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import type {
  ActiveClaudeSubagent,
  ActiveClaudeToolCall,
  ClaudeSubagentProjectionTarget,
  ClaudeTaskNotification,
} from "./ClaudeAdapterV2.types.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as DateTime from "effect/DateTime";
import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";
import type {
  OrchestrationV2SubagentWorkflow,
  ThreadId,
  OrchestrationV2Subagent,
} from "@hobotnica/contracts";
import { makeSubagentChildThread } from "@hobotnica/provider-core/server/subagentProjection";
import * as Equal from "effect/Equal";
import {
  initialWorkflowAgentTranscriptCursor,
  readWorkflowAgentTranscript,
} from "../workflowAgentTranscript.ts";
import type { WorkflowAgentTranscriptCursor } from "../workflowAgentTranscript.ts";
import * as Option from "effect/Option";
import { mergeWorkflowAgentMetadata } from "../workflowAgentAnswers.ts";
import { isClaudeTranscriptTurnEnd } from "./ClaudeAdapterV2.transcript.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  mergeClaudeWorkflowProgress,
  hasClaudeWorkflowSnapshot,
} from "./claudeWorkflowProgress.ts";
import { text } from "../unknownField.ts";
import { customClaudeConfigDir } from "./claudeTranscriptFiles.ts";

// Claude Code flushes transcript writes every 100 ms, so a workflow member's
// reply can land after the progress frame that settles it. Its transcript
// stays the source of its answer this long after it settles.
export const WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS = 500;

export function makeClaudeWorkflowMembers(ctx: ClaudeSessionContext) {
  const { idAllocator, adapterOptions, path } = ctx.adapter;
  const { queryContext, session, sessionSubagentsByTaskId, workflowMemberStates } = ctx.state;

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
        yield* ctx.ops.emitSubagentConversationMessage({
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
          yield* ctx.ops.emitSubagentConversationMessage({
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

  return { withWorkflowMemberThreadIds, projectClaudeWorkflowMembers, workflowFlushLeft };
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
