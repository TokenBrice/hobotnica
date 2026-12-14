import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@hobotnica/provider-core/server/runtimeInstructions";

import {
  HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS,
  HOBOTNICA_CHILD_ORCHESTRATION_SECTIONS,
  HOBOTNICA_ORCHESTRATION_SECTIONS,
} from "@hobotnica/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface HobotnicaToolAvailability {
  readonly browser: boolean;
}

const normalizeAvailability = (
  availability: boolean | HobotnicaToolAvailability,
): HobotnicaToolAvailability =>
  typeof availability === "boolean" ? { browser: availability } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (availability: boolean | HobotnicaToolAvailability): string => {
  const tools = normalizeAvailability(availability);
  return tools.browser ? HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS : "";
};

export interface CodexRuntimeInfo {
  readonly forge?: boolean | undefined;
  readonly subagent?: boolean | undefined;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | HobotnicaToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const tools = toolInstructions(toolsAvailable);
  const sections =
    runtime.subagent === true
      ? HOBOTNICA_CHILD_ORCHESTRATION_SECTIONS
      : HOBOTNICA_ORCHESTRATION_SECTIONS;
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      sections.map((section, index) => [
        `hobotnica_orchestration_${String(index + 1).padStart(2, "0")}`,
        {
          kind: "application" as const,
          value:
            !runtime.subagent && index === 0
              ? `${section}\n- For native children, use spawn_agent and wait. delegate_task is outside Code Mode ALL_TOOLS.`
              : section,
        },
      ]),
    ),
    hobotnica_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { hobotnica_tools: { kind: "application", value: tools } } : {}),
  };
}
