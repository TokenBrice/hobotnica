import type { WireOrchestrationV2DynamicToolTurnItem } from "@hobotnica/contracts/cockpitWireTypes";

import { getT, type Translator } from "../i18n/index.ts";
import { isDelegationLaunchToolItem } from "./fleetDelegationFolding.ts";
import type { FleetWaveGroup } from "./fleetReducer.ts";
import { nonEmptyString, truncatePreview } from "./valueHelpers.ts";

const GENERIC_WAVE_LABEL_REGEX = /^wave\s+\d+$/iu;

type WaveRole =
  | "review"
  | "research"
  | "implementation"
  | "design"
  | "tests"
  | "security"
  | "architecture"
  | "exploration";

const HUMAN_ROLES: Readonly<Record<string, WaveRole>> = {
  review: "review",
  reviewer: "review",
  research: "research",
  researcher: "research",
  implementation: "implementation",
  implementer: "implementation",
  design: "design",
  designer: "design",
  test: "tests",
  tester: "tests",
  security: "security",
  architect: "architecture",
  explorer: "exploration",
};

function humanRoleLabel(role: WaveRole, t: Translator): string {
  switch (role) {
    case "review":
      return t("Review");
    case "research":
      return t("Research");
    case "implementation":
      return t("Implementation");
    case "design":
      return t("Design");
    case "tests":
      return t("Tests");
    case "security":
      return t("Security");
    case "architecture":
      return t("Architecture");
    case "exploration":
      return t("Exploration");
  }
}

/** Display form of `wave.label`: the generic `Wave N` the reducer assigns is translated. */
export function formatWaveLabel(
  wave: Pick<FleetWaveGroup, "label" | "waveNumber" | "rosterName">,
): string {
  return wave.rosterName === undefined && wave.label === `Wave ${wave.waveNumber}`
    ? getT("fleet")("Wave {number}", { number: wave.waveNumber })
    : wave.label;
}

function parseToolInputRecord(input: unknown): Readonly<Record<string, unknown>> | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Readonly<Record<string, unknown>>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof input === "object" && !Array.isArray(input)) {
    return input as Readonly<Record<string, unknown>>;
  }
  return null;
}

function extractCommonTitlePrefix(titles: ReadonlyArray<string>): string | null {
  if (titles.length === 0) return null;
  if (titles.length === 1) {
    return truncatePreview(titles[0], 42);
  }
  const tokenized = titles
    .map((title) => title.trim().split(/\s+/u).filter(Boolean))
    .filter((words) => words.length > 0);
  if (tokenized.length < 2) return null;

  const first = tokenized[0]!;
  const shared: string[] = [];
  for (let i = 0; i < first.length; i += 1) {
    const candidate = first[i]!;
    const lower = candidate.toLowerCase();
    if (tokenized.every((words) => words[i]?.toLowerCase() === lower)) {
      shared.push(candidate);
    } else {
      break;
    }
  }

  if (shared.length === 0) return null;
  const joined = shared
    .join(" ")
    .replace(/[\s:\u2013\u2014\-/·([,]+$/u, "")
    .trim();
  return joined.length >= 3 ? truncatePreview(joined, 42) : null;
}

function humanizeWaveRole(role: string, t: Translator): string | null {
  const cleaned = role.trim().toLowerCase();
  if (cleaned.length === 0 || cleaned === "general") return null;
  if (Object.hasOwn(HUMAN_ROLES, cleaned)) return humanRoleLabel(HUMAN_ROLES[cleaned]!, t);
  const words = cleaned.replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
  return words.length > 0 ? `${words[0]!.toUpperCase()}${words.slice(1)}` : null;
}

export function deriveWaveDisplayLabel(
  wave: Pick<FleetWaveGroup, "label" | "rosterName" | "waveNumber" | "agents">,
  foldedTools?: ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem>,
  t: Translator = getT("fleet"),
): string {
  const existing = nonEmptyString(wave.label);
  if (
    existing !== null &&
    !GENERIC_WAVE_LABEL_REGEX.test(existing) &&
    existing !== nonEmptyString(wave.rosterName)
  ) {
    return existing;
  }

  const toolTitles: string[] = [];
  const toolRoles: string[] = [];
  for (const tool of foldedTools ?? []) {
    if (!isDelegationLaunchToolItem(tool)) continue;
    const record = parseToolInputRecord(tool.input);
    if (record === null) continue;
    const title = nonEmptyString(typeof record.title === "string" ? record.title : null);
    if (title && /delegate_wave$/iu.test(tool.toolName.trim())) return title.replace(/\s+/gu, " ");
    if (title !== null) toolTitles.push(title);
    const role = nonEmptyString(typeof record.role === "string" ? record.role : null);
    if (role !== null) toolRoles.push(role);
  }

  const fromToolTitles = extractCommonTitlePrefix(toolTitles);
  if (fromToolTitles !== null) return fromToolTitles;

  if (toolRoles.length > 0) {
    const uniqueRoles = new Set(toolRoles.map((role) => role.toLowerCase()));
    if (uniqueRoles.size === 1) {
      const label = humanizeWaveRole(toolRoles[0]!, t);
      if (label !== null) return label;
    }
  }

  const agentTitles = wave.agents
    .map((agent) => nonEmptyString(agent.title))
    .filter((value): value is string => value !== null);
  if (agentTitles.length >= 2) {
    const fromAgentTitles = extractCommonTitlePrefix(agentTitles);
    if (fromAgentTitles !== null) return fromAgentTitles;
  }

  const agentRoles = wave.agents
    .map((agent) => nonEmptyString(agent.role))
    .filter((value): value is string => value !== null);
  if (agentRoles.length > 0) {
    const uniqueAgentRoles = new Set(agentRoles.map((role) => role.toLowerCase()));
    if (uniqueAgentRoles.size === 1) {
      const label = humanizeWaveRole(agentRoles[0]!, t);
      if (label !== null) return label;
    }
  }

  return existing === null ||
    (wave.rosterName === undefined && existing === `Wave ${wave.waveNumber}`)
    ? t("Wave {number}", { number: wave.waveNumber })
    : existing;
}
