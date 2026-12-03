import {
  strongNativeRef,
  type ProviderItemPlacement,
} from "@hobotnica/provider-core/server/itemEnvelope";
import { SKILL_MENTION_PATTERN } from "@hobotnica/shared/composerInlineTokens";
import type { OrchestrationV2PlanStep, OrchestrationV2Subagent } from "@hobotnica/contracts";
import * as CodexSchema from "effect-codex-app-server/schema";
import { MCP_APP_RESOURCE_SCHEME } from "@hobotnica/shared/mcpApp";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import { trimText, type CodexDynamicToolItem } from "./codexItemProjection.ts";
import type { ActiveCodexTurnContext, CodexSubagentThreadContext } from "./CodexAdapterV2.types.ts";

export function codexUserMessageText(
  content: ReadonlyArray<CodexSchema.V2ItemCompletedNotification__UserInput>,
): string {
  return content
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n")
    .trim();
}

/**
 * The composers let a skill be typed with any currency sigil (`€review`), but
 * Codex only parses `$name` as a skill mention.
 */
export function codexSkillMentionText(text: string): string {
  return text.replace(SKILL_MENTION_PATTERN, "$1$$$2");
}

// Codex spawns can omit the prompt, which registers as an empty string.
export function codexNativeSubagentLabel(task: OrchestrationV2Subagent): string | undefined {
  return task.title?.trim() || task.prompt.trim() || undefined;
}

export function codexNativeSubagentDetail(task: OrchestrationV2Subagent): string {
  const header = `Subagent ${task.status}: ${codexNativeSubagentLabel(task) ?? task.id}`;
  return task.result == null || task.result.length === 0
    ? header
    : `${header}\n\nResult:\n${task.result}`;
}

export function codexMcpAppResourceUri(item: CodexDynamicToolItem): string | undefined {
  if (item.type !== "mcpToolCall") return undefined;
  const uri = item.mcpAppUi?.resourceUri ?? item.mcpAppResourceUri ?? item.appContext?.resourceUri;
  return typeof uri === "string" && uri.startsWith(MCP_APP_RESOURCE_SCHEME) ? uri : undefined;
}

export function codexNativeItemRef(nativeItemId: string) {
  return strongNativeRef(CODEX_PROVIDER, nativeItemId);
}

export function nonEmptyText(value: string | null | undefined, fallback: string): string {
  return trimText(value) ?? fallback;
}

export function codexPlanStepStatus(
  status: CodexSchema.V2TurnPlanUpdatedNotification__TurnPlanStepStatus,
): OrchestrationV2PlanStep["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "inProgress":
      return "running";
    case "pending":
      return "pending";
  }
}

/** Where a Codex turn's provider items sit in the projection. */
export function codexItemPlacement(context: ActiveCodexTurnContext): ProviderItemPlacement {
  return {
    threadId: context.projectionThreadId,
    runId: context.projectionRunId,
    parentNodeId: context.itemParentNodeId,
    rootNodeId: context.rootNodeId,
    providerThreadId: context.providerThread.id,
    providerTurnId: context.providerTurnId,
  };
}

export function isPersistentCodexDynamicTool(item: CodexDynamicToolItem): boolean {
  const input = item.arguments;
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  return Reflect.get(input, "persistent") === true;
}

export const approvalOwnerCodexTurn = (
  context: ActiveCodexTurnContext,
): {
  readonly owner: ActiveCodexTurnContext;
  readonly subagent: CodexSubagentThreadContext | null;
} => {
  let owner = context;
  let subagent: CodexSubagentThreadContext | null = null;
  while (owner.subagent !== null) {
    subagent = owner.subagent;
    owner = owner.subagent.parentContext;
  }
  return { owner, subagent };
};

export const isDescendantCodexTurn = (
  candidate: ActiveCodexTurnContext,
  ancestor: ActiveCodexTurnContext,
): boolean => {
  let parent = candidate.subagent?.parentContext;
  while (parent !== undefined) {
    if (parent === ancestor) {
      return true;
    }
    parent = parent.subagent?.parentContext;
  }
  return false;
};
