import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import type {
  ActiveClaudeTurnContext,
  ActiveClaudeSubagent,
  ClaudeLiveQueryContext,
} from "./ClaudeAdapterV2.types.ts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as DateTime from "effect/DateTime";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeMcpToolName } from "@hobotnica/shared/mcpApp";
import * as Deferred from "effect/Deferred";
import {
  claudeToolUseBlocksFromAssistantMessage,
  claudeToolResultBlocksFromUserMessage,
  claudeToolResultBlocksFromAssistantMessage,
} from "./claudeToolProjection.ts";
import { inputRecordValue, parentToolUseIdFromSdkMessage } from "./ClaudeAdapterV2.tools.ts";
import { isClaudeNonSubagentTask } from "./ClaudeAdapterV2.background.ts";
import * as Clock from "effect/Clock";
import * as Schedule from "effect/Schedule";

// Claude Code can take about three seconds to register a shell as a movable task.
const STEER_TOOL_GRACE_MS = 3_000;
const STEER_MOVE_RETRY_WINDOW = "15 seconds";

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

/**
 * Who an MCP elicitation belongs to. The SDK names only the server, so an open call to that server
 * decides; without one, everything still running could be asking. Null when several turns could.
 */
export const claudeElicitationRequester = Effect.fnUntraced(function* (
  ctx: ClaudeSessionContext,
  serverName: string,
) {
  const { active, candidates, requesterFor } = yield* readClaudeRequesters(ctx);
  const prefix = claudeMcpToolName(serverName, "");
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
