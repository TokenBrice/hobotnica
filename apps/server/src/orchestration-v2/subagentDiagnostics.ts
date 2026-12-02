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

const EFFORT_OPTION_IDS = [
  "effort",
  "thought_level",
  "reasoningEffort",
  "reasoning_effort",
  "reasoning",
  "thinking_level",
] as const;
const REASONING_ID_WORDS = new Set(["effort", "reasoning", "thinking", "thought"]);

// An agent's own reasoning control can have any ID, such as a model's `hydrogen_thinking`.
const namesReasoning = (optionId: string) =>
  optionId
    .split(/[_\-\s]+|(?<=[a-z0-9])(?=[A-Z])/u)
    .some((word) => REASONING_ID_WORDS.has(word.toLowerCase()));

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
  const candidates = [
    ...EFFORT_OPTION_IDS.flatMap((optionId) => options.filter((option) => option.id === optionId)),
    ...options.filter(
      (option) =>
        !(EFFORT_OPTION_IDS as ReadonlyArray<string>).includes(option.id) &&
        namesReasoning(option.id),
    ),
  ];
  for (const option of candidates) {
    if (typeof option.value !== "string") continue;
    const value = truncateBoundedText(option.value, SUBAGENT_EFFORT_MAX_CHARS);
    if (value !== null) return value;
  }
  return null;
}

export function planProgressFromSteps(
  steps: ReadonlyArray<{
    readonly text: string;
    readonly status: OrchestrationV2PlanStep["status"];
  }>,
): SubagentPlanProgress {
  const completed = steps.filter(
    (step) => step.status === "completed" || step.status === "skipped",
  ).length;
  const runningIndex = steps.findIndex((step) => step.status === "running");
  const activeIndex =
    runningIndex !== -1 ? runningIndex : steps.findIndex((step) => step.status === "pending");
  const active = activeIndex !== -1 ? steps[activeIndex] : undefined;

  let windowSteps = steps;
  if (steps.length > SUBAGENT_PLAN_STEPS_MAX_ENTRIES) {
    const anchorIndex =
      activeIndex !== -1
        ? activeIndex
        : steps.findIndex((step) => step.status !== "completed" && step.status !== "skipped");
    const maxStart = steps.length - SUBAGENT_PLAN_STEPS_MAX_ENTRIES;
    const start =
      anchorIndex === -1
        ? maxStart
        : Math.max(
            0,
            Math.min(anchorIndex - Math.floor(SUBAGENT_PLAN_STEPS_MAX_ENTRIES / 2), maxStart),
          );
    windowSteps = steps.slice(start, start + SUBAGENT_PLAN_STEPS_MAX_ENTRIES);
  }

  const previewSteps = windowSteps.map((step) => ({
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
