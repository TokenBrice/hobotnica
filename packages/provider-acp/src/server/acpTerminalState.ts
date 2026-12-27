import * as Effect from "effect/Effect";
import type * as EffectAcpSchema from "effect-acp/compat";
import {
  applyAcpAgentTerminalUpdate,
  decodeAcpAgentTerminalChunk,
  MAX_AGENT_TERMINAL_OUTPUT_CHARS,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import { acpCompletedTurnShouldTerminalizeTool } from "./acpPostSettle.ts";
import { holdsOutput } from "./acpToolEmission.ts";
import type { AcpOps, AcpSessionContext, ActiveAcpTurn } from "./acpSession.ts";

export function makeAcpTerminalStateOps(ctx: AcpSessionContext) {
  const { embeddedTerminalsByToolCallId, toolCallIdsByAgentTerminalId, agentTerminalsById } =
    ctx.state;

  const sessionScopedId = (sessionId: string, nativeId: string): string =>
    JSON.stringify([sessionId, nativeId]);
  const rememberEmbeddedTerminals = (input: {
    readonly sessionId: string;
    readonly toolCallId: string;
    readonly terminalIds: ReadonlyArray<string>;
  }): void => {
    const toolCallKey = sessionScopedId(input.sessionId, input.toolCallId);
    for (const terminalId of embeddedTerminalsByToolCallId.get(toolCallKey)?.terminalIds ?? []) {
      const terminalKey = sessionScopedId(input.sessionId, terminalId);
      const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
      toolCallIds?.delete(input.toolCallId);
      if (toolCallIds?.size === 0) toolCallIdsByAgentTerminalId.delete(terminalKey);
    }
    embeddedTerminalsByToolCallId.delete(toolCallKey);
    embeddedTerminalsByToolCallId.set(toolCallKey, {
      sessionId: input.sessionId,
      terminalIds: input.terminalIds,
      toolCallId: input.toolCallId,
    });
    for (const terminalId of input.terminalIds) {
      const terminalKey = sessionScopedId(input.sessionId, terminalId);
      const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey) ?? new Set<string>();
      toolCallIds.add(input.toolCallId);
      toolCallIdsByAgentTerminalId.set(terminalKey, toolCallIds);
    }
    for (const oldest of embeddedTerminalsByToolCallId.keys()) {
      if (embeddedTerminalsByToolCallId.size <= 256) break;
      const remembered = embeddedTerminalsByToolCallId.get(oldest);
      if (remembered === undefined) continue;
      for (const terminalId of remembered.terminalIds) {
        const terminalKey = sessionScopedId(remembered.sessionId, terminalId);
        const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
        toolCallIds?.delete(remembered.toolCallId);
        if (toolCallIds?.size === 0) toolCallIdsByAgentTerminalId.delete(terminalKey);
      }
      embeddedTerminalsByToolCallId.delete(oldest);
    }
  };
  const embeddedTerminalCommands = (sessionId: string, toolCallId: string): ReadonlyArray<string> =>
    (
      embeddedTerminalsByToolCallId.get(sessionScopedId(sessionId, toolCallId))?.terminalIds ?? []
    ).flatMap((terminalId) => {
      const command = agentTerminalsById.get(sessionScopedId(sessionId, terminalId))?.command;
      return command === undefined ? [] : [command];
    });
  // Later readers need only the command and exit status of an ended terminal.
  const releaseAgentTerminalOutput = (terminalKey: string): void => {
    const terminal = agentTerminalsById.get(terminalKey);
    if (terminal?.exitStatus === undefined || terminal.outputBytes === 0) return;
    agentTerminalsById.set(terminalKey, { ...terminal, output: "", outputBytes: 0 });
  };
  const releaseEndedTerminalOutput = (): void => {
    for (const terminalKey of agentTerminalsById.keys()) releaseAgentTerminalOutput(terminalKey);
  };
  return {
    sessionScopedId,
    rememberEmbeddedTerminals,
    embeddedTerminalCommands,
    releaseAgentTerminalOutput,
    releaseEndedTerminalOutput,
  } satisfies Pick<
    AcpOps,
    | "sessionScopedId"
    | "rememberEmbeddedTerminals"
    | "embeddedTerminalCommands"
    | "releaseAgentTerminalOutput"
    | "releaseEndedTerminalOutput"
  >;
}

export function makeAcpAgentTerminalProjectionOps(ctx: AcpSessionContext) {
  const { flavor } = ctx.adapter;
  const { agentTerminalsById, toolCallIdsByAgentTerminalId } = ctx.state;

  const projectAgentTerminalUpdate = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
    context: ActiveAcpTurn | null,
  ) {
    const update = notification.update;
    if (
      update.sessionUpdate !== "terminal_update" &&
      update.sessionUpdate !== "terminal_output_chunk"
    ) {
      return false;
    }
    const terminalKey = ctx.ops.sessionScopedId(notification.sessionId, update.terminalId);
    const before = agentTerminalsById.get(terminalKey);
    const next = applyAcpAgentTerminalUpdate(before, update);
    agentTerminalsById.set(terminalKey, next);
    if (context === null || notification.sessionId !== context.nativeThreadId) {
      ctx.ops.releaseAgentTerminalOutput(terminalKey);
      return true;
    }
    const status =
      next.exitStatus === undefined
        ? ("inProgress" as const)
        : next.exitStatus.exitCode === 0
          ? ("completed" as const)
          : ("failed" as const);
    const embeddedToolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
    const linked = embeddedToolCallIds !== undefined && embeddedToolCallIds.size > 0;
    const projectedToolCallIds = linked
      ? [...embeddedToolCallIds]
      : [`acp-agent-terminal:${update.terminalId}`];
    const output = next.output.slice(-MAX_AGENT_TERMINAL_OUTPUT_CHARS);
    // An exit alone says nothing about output, which may be released or come from another terminal.
    const reportsOutput =
      output.length > 0 || (update.sessionUpdate === "terminal_update" && "output" in update);
    const chunk =
      update.sessionUpdate === "terminal_output_chunk" && next.exitStatus === undefined
        ? decodeAcpAgentTerminalChunk(before, update)
        : undefined;
    for (const toolCallId of projectedToolCallIds) {
      const existing = context.tools.get(toolCallId);
      // It ended before this turn, and the turn it ran in has its row.
      if (
        existing === undefined &&
        before?.exitStatus !== undefined &&
        next.exitStatus !== undefined
      )
        continue;
      // A tool linked after its terminal started still needs a stored update to show the command.
      if (
        chunk !== undefined &&
        existing !== undefined &&
        (next.command === undefined || existing.command === next.command)
      ) {
        const grown = ctx.ops.setToolOutputText(existing, output);
        if (yield* ctx.ops.streamCommandOutput(context, grown, chunk, `terminal:${terminalKey}`))
          continue;
        // A tool can end while the terminal it started keeps printing.
        if (
          !context.finalized &&
          holdsOutput(context, toolCallId, chunk.length, next.output.length)
        ) {
          context.tools.set(toolCallId, grown);
          yield* ctx.ops.rearmDeferredFinalize(context);
          continue;
        }
      }
      const seeded: AcpToolCallState =
        existing ??
        ({
          toolCallId,
          kind: "execute",
          title: next.command ?? "Terminal",
          status,
          ...(next.command === undefined ? {} : { command: next.command }),
          data: { toolCallId },
        } satisfies AcpToolCallState);
      const projected: AcpToolCallState = {
        ...seeded,
        // An agent-reported tool owns its status; terminal state only drives the synthetic one.
        status: (linked ? existing?.status : undefined) ?? status,
        ...(next.command === undefined ? {} : { command: next.command }),
      };
      yield* ctx.cell.emitTool(
        context,
        reportsOutput ? ctx.ops.setToolOutputText(projected, output) : projected,
        // A deferred finalize can have closed the row while the terminal still prints.
        context.finalized &&
          (linked || next.exitStatus === undefined) &&
          existing !== undefined &&
          !context.liveCommandRows.has(toolCallId) &&
          acpCompletedTurnShouldTerminalizeTool(existing, {
            ...flavor,
            extractSubagentUpdate: ctx.ops.extractSubagentUpdate,
          })
          ? context.finalizedStatus === "completed" || context.finalizedStatus === "failed"
            ? context.finalizedStatus
            : "interrupted"
          : undefined,
      );
    }
    return true;
  });
  return { projectAgentTerminalUpdate } satisfies Pick<AcpOps, "projectAgentTerminalUpdate">;
}
