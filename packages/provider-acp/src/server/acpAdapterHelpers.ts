import { providerThreadRecord } from "@hobotnica/provider-core/server/adapterSession";
import type {
  ModelSelection,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2Subagent,
  ProviderInstanceId,
  ProviderDriverKind,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { unknownRecord } from "./clientPolicy.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { type ProjectedToolStatus, selectPermissionOptionId } from "./acpToolProjection.ts";
import type { AcpMcpContext } from "./acpMcpLauncher.ts";
import type { AcpNegotiatedFlag, AcpSubagentTranscriptEntry } from "./acpAdapter.types.ts";

/**
 * Raised when an agent does not accept the session's model selection: the
 * session's model option does not offer it, or the agent answers the write
 * with invalid params. `makeProviderFailure` shows its message to the user;
 * the agent's reply stays on `cause`.
 */
export class AcpModelSelectionError extends Schema.TaggedError<AcpModelSelectionError>()(
  "AcpModelSelectionError",
  {
    model: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The agent did not accept the model "${this.model}". Choose another model for this provider, then retry.`;
  }
}

export const isAcpModelSelectionError = Schema.is(AcpModelSelectionError);

// pi-agent-core agents (oh-my-pi) end a turn while background work runs and reject
// prompts until it finishes; the prompt is resent rather than failing the turn.
export function isAgentBusyPromptError(error: EffectAcpErrors.AcpError): boolean {
  return (
    error._tag === "AcpRequestError" && error.errorMessage.startsWith("Agent is already processing")
  );
}

export type AcpAppContextEntry = NonNullable<
  ProviderAdapter.ProviderAdapterV2TurnInput["appContext"]
>[number];

export function unsentAcpAppContext(
  appContext: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"],
  seen: ReadonlyMap<string, string> | undefined,
  isNativeSlashCommand: boolean,
): ReadonlyArray<AcpAppContextEntry> {
  if (isNativeSlashCommand || appContext === undefined || appContext.length === 0) return [];
  return appContext.filter((entry) => seen?.get(entry.key) !== entry.text);
}

export function mergeAcpAppContext(
  base: ReadonlyMap<string, string> | undefined,
  entries: ReadonlyArray<AcpAppContextEntry>,
): ReadonlyMap<string, string> {
  const merged = new Map(base);
  for (const entry of entries) {
    merged.set(entry.key, entry.text);
  }
  return merged;
}

export const readNegotiatedFlag = (
  flag: AcpNegotiatedFlag | undefined,
  initializeResult: EffectAcpSchema.InitializeResponse,
) => (typeof flag === "function" ? flag(initializeResult) : flag === true);

export function acpSupportsImagePrompts(input: {
  readonly flavorSupportsImagePrompts?: boolean | undefined;
  readonly negotiatedImage?: boolean | undefined;
}): boolean {
  return input.flavorSupportsImagePrompts === true || input.negotiatedImage === true;
}

export function acpScopedNativeId(instanceId: ProviderInstanceId, nativeId: string): string {
  return `provider-instance:${encodeURIComponent(instanceId)}:${nativeId}`;
}

export function acpProviderItemNativeId(input: {
  readonly instanceId: ProviderInstanceId;
  readonly itemIdentityVersion: 2 | undefined;
  readonly nativeId: string;
}): string {
  return input.itemIdentityVersion === 2
    ? acpScopedNativeId(input.instanceId, input.nativeId)
    : input.nativeId;
}

/**
 * `session/fork` `_meta` for a fork from `providerTurnId`: none for the session head,
 * or `null` when the agent can't fork there.
 */
export function forkFromTurnMetaFor(
  forkInput: ProviderAdapter.ProviderAdapterV2ForkThreadInput,
): undefined | null {
  if (forkInput.providerTurnId === undefined) return undefined;
  const turns = (forkInput.sourceProviderTurns ?? []).filter(
    (turn) => turn.providerThreadId === forkInput.sourceProviderThread.id,
  );
  const target = turns.find((turn) => turn.id === forkInput.providerTurnId);
  if (target === undefined) return null;
  return turns.every((turn) => turn.ordinal <= target.ordinal) ? undefined : null;
}

export function isCompactionMessage(
  message: ProviderAdapter.ProviderAdapterV2TurnMessage,
): boolean {
  return message.text.trim() === "/compact" && message.attachments.length === 0;
}

/** `/compact`, optionally followed by preservation instructions that some agents accept. */
export function isCompactCommand(message: ProviderAdapter.ProviderAdapterV2TurnMessage): boolean {
  return /^\/compact(?:\s|$)/.test(message.text.trim()) && message.attachments.length === 0;
}

export function acpMcpActivation(context: AcpMcpContext) {
  return {
    mcpServers: context.servers,
    acpMcpServers: context.acpServers,
    httpMcpServers: context.httpServers,
  };
}

export function nativeThreadId(
  driver: ProviderDriverKind,
  thread: OrchestrationV2ProviderThread,
): Effect.Effect<string, ProviderAdapter.ProviderAdapterProtocolError> {
  const id = thread.nativeThreadRef?.nativeId;
  if (id === null || id === undefined || id.trim().length === 0) {
    return Effect.fail(
      new ProviderAdapter.ProviderAdapterProtocolError({
        driver,
        detail: `Provider thread ${thread.id} is missing its ACP session id`,
      }),
    );
  }
  return Effect.succeed(id);
}

export function makeProviderThread(input: {
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly appThreadId: OrchestrationV2ProviderThread["appThreadId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly nativeThreadId: string;
  readonly ownerNodeId?: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly forkedFrom?: OrchestrationV2ProviderThread["forkedFrom"];
  readonly itemIdentityVersion?: 2;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  return {
    ...providerThreadRecord({
      ...input,
      id: input.idAllocator.derive.providerThread({
        driver: input.driver,
        providerInstanceId: input.providerInstanceId,
        nativeThreadId: input.nativeThreadId,
      }),
      createdAt: input.now,
      updatedAt: input.now,
    }),
    contextUsage: null,
    nativeMetadata:
      input.itemIdentityVersion === undefined
        ? null
        : { itemIdentityVersion: input.itemIdentityVersion },
  };
}

/** Stop reasons where the agent ended without finishing. ACP asks clients to show refusals. */
export function acpUnfinishedStopMessage(
  stopReason: EffectAcpSchema.StopReason | null | undefined,
): string | undefined {
  switch (stopReason) {
    case "refusal":
      return "The agent refused this request. The agent's next turn won't include this message or its reply.";
    case "max_tokens":
      return "The agent stopped because its reply reached the output token limit.";
    case "max_turn_requests":
      return "The agent stopped because it reached its request limit for this turn.";
    default:
      return undefined;
  }
}

export function appendToolContentText(content: unknown, text: string): unknown[] {
  const next: unknown[] = Array.isArray(content) ? [...content] : [];
  const last = unknownRecord(next.at(-1));
  const lastContent = unknownRecord(last?.content);
  if (
    last?.type === "content" &&
    lastContent?.type === "text" &&
    typeof lastContent.text === "string"
  ) {
    next[next.length - 1] = {
      ...last,
      content: { ...lastContent, text: `${lastContent.text}${text}` },
    };
  } else {
    next.push({ type: "content", content: { type: "text", text } });
  }
  return next;
}

export function nodeStatus(status: ProjectedToolStatus): OrchestrationV2ExecutionNode["status"] {
  return status === "pending" ? "running" : status;
}

export function completedAtForStatus(
  status: ProjectedToolStatus,
  now: DateTime.Utc,
): DateTime.Utc | null {
  return status === "completed" || status === "failed" || status === "interrupted" ? now : null;
}

// Copilot advertises URL ids such as `https://agentclientprotocol.com/protocol/session-modes#plan`.
export function isAcpPlanModeId(id: string): boolean {
  const name = id.slice(id.lastIndexOf("#") + 1);
  return name === "plan" || name === "architect";
}

// Prefer allow-once; allow-always can persist beyond the session.
export function selectAutoApprovedPermissionOption(
  request: EffectAcpSchema.RequestPermissionRequest,
): string | undefined {
  return (
    selectPermissionOptionId(request, "accept") ??
    selectPermissionOptionId(request, "acceptForSession")
  );
}

export function acpSubagentTranscriptEntryFingerprint(entry: AcpSubagentTranscriptEntry): string {
  switch (entry.kind) {
    case "reasoning":
      return JSON.stringify([entry.kind, entry.status, entry.title ?? null, entry.text]);
    case "assistant_message":
    case "user_message":
      return JSON.stringify([entry.kind, entry.text]);
    case "error":
      return JSON.stringify([entry.kind, entry.message]);
    case "tool":
      return JSON.stringify([
        entry.kind,
        entry.projectedStatus ?? null,
        entry.toolCall.status ?? null,
        entry.toolCall.kind ?? null,
        entry.toolCall.title ?? null,
        entry.toolCall.command ?? null,
        entry.toolCall.data,
      ]);
  }
}

/**
 * When the agent reports what each child step ran on, a child does not claim the parent's options
 * (its effort) before that report. Other agents keep the parent's selection with any named model.
 */
export function nativeSubagentModelSelection(input: {
  readonly parent: ModelSelection;
  readonly requestedModel: string | null;
  readonly reportsExecutedModel: boolean;
}): ModelSelection {
  if (!input.reportsExecutedModel) {
    return { ...input.parent, model: input.requestedModel ?? input.parent.model };
  }
  return { instanceId: input.parent.instanceId, model: input.requestedModel ?? input.parent.model };
}

export function acpSubagentStatusIsTerminal(status: OrchestrationV2Subagent["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled" ||
    status === "idle"
  );
}

export function acpSubagentStatusBlocksTurnSettlement(
  status: OrchestrationV2Subagent["status"],
): boolean {
  return status === "running" || status === "pending" || status === "waiting";
}
