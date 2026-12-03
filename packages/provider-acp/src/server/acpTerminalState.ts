import * as Effect from "effect/Effect";
import type * as EffectAcpSchema from "effect-acp/compat";
import {
  applyAcpAgentTerminalUpdate,
  MAX_AGENT_TERMINAL_OUTPUT_CHARS,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import type { AcpMcpContext } from "./acpMcpLauncher.ts";
import type { AcpOps, AcpSessionContext, ActiveAcpTurn } from "./acpSession.ts";

export function makeAcpTerminalStateOps(ctx: AcpSessionContext) {
  const {
    terminalEnvironmentBySessionId,
    embeddedTerminalsByToolCallId,
    toolCallIdsByAgentTerminalId,
    clientTerminals,
    agentTerminalsById,
  } = ctx.state;

  const prepareTerminalEnvironment = (mcpContext: AcpMcpContext, sessionId?: string): void => {
    ctx.cell.pendingTerminalEnvironment = {
      environment: mcpContext.processEnvironment,
      claimUnknownSession: false,
      sessionId: sessionId ?? null,
    };
  };
  const prepareClaimableTerminalEnvironment = (mcpContext: AcpMcpContext): void => {
    ctx.cell.pendingTerminalEnvironment = {
      environment: mcpContext.processEnvironment,
      claimUnknownSession: true,
      sessionId: null,
    };
  };
  const rememberTerminalEnvironment = (sessionId: string, mcpContext: AcpMcpContext): void => {
    const environment = mcpContext.processEnvironment;
    ctx.cell.pendingTerminalEnvironment = null;
    if (environment === undefined) {
      terminalEnvironmentBySessionId.delete(sessionId);
    } else {
      terminalEnvironmentBySessionId.set(sessionId, environment);
    }
  };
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
      const command =
        clientTerminals?.readCommandLine(terminalId) ??
        agentTerminalsById.get(sessionScopedId(sessionId, terminalId))?.command;
      return command === undefined ? [] : [command];
    });
  return {
    prepareTerminalEnvironment,
    prepareClaimableTerminalEnvironment,
    rememberTerminalEnvironment,
    sessionScopedId,
    rememberEmbeddedTerminals,
    embeddedTerminalCommands,
  } satisfies Pick<
    AcpOps,
    | "prepareTerminalEnvironment"
    | "prepareClaimableTerminalEnvironment"
    | "rememberTerminalEnvironment"
    | "sessionScopedId"
    | "rememberEmbeddedTerminals"
    | "embeddedTerminalCommands"
  >;
}

export function makeAcpAgentTerminalProjectionOps(ctx: AcpSessionContext) {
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
    const next = applyAcpAgentTerminalUpdate(agentTerminalsById.get(terminalKey), update);
    agentTerminalsById.set(terminalKey, next);
    if (context === null || notification.sessionId !== context.nativeThreadId) return true;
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
    for (const toolCallId of projectedToolCallIds) {
      const existing = context.tools.get(toolCallId);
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
      yield* ctx.cell.emitTool(
        context,
        ctx.ops.setToolOutputText(
          {
            ...seeded,
            // An agent-reported tool owns its status; terminal state only drives the synthetic one.
            status: (linked ? existing?.status : undefined) ?? status,
            ...(next.command === undefined ? {} : { command: next.command }),
          },
          output,
        ),
      );
    }
    return true;
  });
  return { projectAgentTerminalUpdate } satisfies Pick<AcpOps, "projectAgentTerminalUpdate">;
}
