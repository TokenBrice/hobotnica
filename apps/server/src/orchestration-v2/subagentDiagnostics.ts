import {
  SUBAGENT_ACTIVITY_LABEL_MAX_CHARS,
  SUBAGENT_EFFORT_MAX_CHARS,
  SUBAGENT_PLAN_STEPS_MAX_ENTRIES,
  SUBAGENT_PLAN_STEP_TEXT_MAX_CHARS,
  type ModelSelection,
  type OrchestrationV2PlanStep,
  type OrchestrationV2ProviderTurn,
  type SubagentPlanProgress,
  type SubagentTokenUsage,
} from "@hobotnica/contracts";

const EFFORT_OPTION_IDS = ["effort", "thought_level", "reasoningEffort"] as const;

export function truncateBoundedText(
  text: string | null | undefined,
  maxChars: number,
): string | null {
  if (text == null) return null;
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length === 0) return null;
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function extractEffortFromModelSelection(
  modelSelection: Pick<ModelSelection, "options"> | null | undefined,
): string | null {
  const options = modelSelection?.options;
  if (options === undefined || options.length === 0) return null;
  for (const optionId of EFFORT_OPTION_IDS) {
    const match = options.find((option) => option.id === optionId);
    if (match !== undefined && typeof match.value === "string") {
      const value = truncateBoundedText(match.value, SUBAGENT_EFFORT_MAX_CHARS);
      if (value !== null) return value;
    }
  }
  return null;
}

export function planProgressFromSteps(
  steps: ReadonlyArray<{
    readonly text: string;
    readonly status: OrchestrationV2PlanStep["status"];
  }>,
): SubagentPlanProgress {
  const completed = steps.filter((step) => step.status === "completed").length;
  const active =
    steps.find((step) => step.status === "running") ??
    steps.find((step) => step.status === "pending");
  const previewSteps = steps.slice(0, SUBAGENT_PLAN_STEPS_MAX_ENTRIES).map((step) => ({
    text: truncateBoundedText(step.text, SUBAGENT_PLAN_STEP_TEXT_MAX_CHARS) ?? "",
    status: step.status,
  }));
  return {
    completed,
    total: steps.length,
    currentStep: truncateBoundedText(active?.text, SUBAGENT_ACTIVITY_LABEL_MAX_CHARS),
    steps: previewSteps,
  };
}

export function tokenUsageFromProviderTurn(
  turn: Pick<OrchestrationV2ProviderTurn, "tokenUsage">,
): SubagentTokenUsage | null {
  const usage = turn.tokenUsage;
  if (usage === undefined) return null;
  return {
    ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
    ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
    ...(usage.cachedInputTokens === undefined
      ? {}
      : { cachedInputTokens: usage.cachedInputTokens }),
    totalTokens: usage.usedTokens,
  };
}
