import type { WireOrchestrationV2DynamicToolTurnItem } from "@hobotnica/contracts/cockpitWireTypes";

import { isDelegationLaunchToolItem, type FleetWaveGroup } from "./fleetReducer.ts";

const GENERIC_WAVE_LABEL_REGEX = /^wave\s+\d+$/iu;

const HUMAN_ROLE_LABELS: Readonly<Record<string, string>> = {
  review: "Review",
  reviewer: "Review",
  research: "Research",
  researcher: "Research",
  implementation: "Implementation",
  implementer: "Implementation",
  design: "Design",
  designer: "Design",
  test: "Tests",
  tester: "Tests",
  security: "Security",
  architect: "Architecture",
  explorer: "Exploration",
};

function nonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateLabel(text: string | null | undefined, maxChars: number): string | null {
  const cleaned = nonEmptyString(text);
  if (cleaned === null) return null;
  const singleLine = cleaned.replace(/\s+/gu, " ");
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1))}…`;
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
    return truncateLabel(titles[0], 42);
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
  return joined.length >= 3 ? truncateLabel(joined, 42) : null;
}

function humanizeWaveRole(role: string): string | null {
  const cleaned = role.trim().toLowerCase();
  if (cleaned.length === 0 || cleaned === "general") return null;
  const mapped = HUMAN_ROLE_LABELS[cleaned];
  if (mapped !== undefined) return mapped;
  const words = cleaned.replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
  return words.length > 0 ? `${words[0]!.toUpperCase()}${words.slice(1)}` : null;
}

export function deriveWaveDisplayLabel(
  wave: Pick<FleetWaveGroup, "label" | "rosterName" | "waveNumber" | "agents">,
  foldedTools?: ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem>,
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
    if (title !== null) toolTitles.push(title);
    const role = nonEmptyString(typeof record.role === "string" ? record.role : null);
    if (role !== null) toolRoles.push(role);
  }

  const fromToolTitles = extractCommonTitlePrefix(toolTitles);
  if (fromToolTitles !== null) return fromToolTitles;

  if (toolRoles.length > 0) {
    const uniqueRoles = new Set(toolRoles.map((role) => role.toLowerCase()));
    if (uniqueRoles.size === 1) {
      const label = humanizeWaveRole(toolRoles[0]!);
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
      const label = humanizeWaveRole(agentRoles[0]!);
      if (label !== null) return label;
    }
  }

  return existing ?? `Wave ${wave.waveNumber}`;
}
