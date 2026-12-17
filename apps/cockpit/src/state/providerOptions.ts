import type {
  WireProviderInstanceConfig,
  WireProviderInteractionMode,
  WireProviderOptionDescriptor,
  WireProviderOptionSelection,
  WireProviderOptionSelectionValue,
  WireProviderStatus,
  WireRuntimeMode,
  WireSelectProviderOptionDescriptor,
  WireServerProviderSlashCommand,
  WireServerProviderUsageWindow,
} from "@hobotnica/contracts/cockpitWireTypes";

import { GLM_REGISTRY_AGENT_ID } from "@hobotnica/shared/wireConstants";
import { usageWindowsForModel } from "@hobotnica/shared/usageWindows";

export type CanonicalProviderKey = "codex" | "claude" | "gemini" | "glm" | "grok" | "deepseek";

export interface ProviderVisualMeta {
  readonly key: CanonicalProviderKey | "custom";
  readonly label: string;
  readonly colorVar: string;
  readonly glyph: string;
  readonly loginCommand: string;
  readonly driverAliases: ReadonlyArray<string>;
}

export const CANONICAL_PROVIDER_META: Readonly<Record<CanonicalProviderKey, ProviderVisualMeta>> = {
  codex: {
    key: "codex",
    label: "Codex",
    colorVar: "var(--provider-codex)",
    glyph: "◆",
    loginCommand: "codex login",
    driverAliases: ["codex"],
  },
  claude: {
    key: "claude",
    label: "Claude",
    colorVar: "var(--provider-claude)",
    glyph: "▲",
    loginCommand: "claude /login",
    driverAliases: ["claudeagent", "claude", "claude-code", "claudecode"],
  },
  gemini: {
    key: "gemini",
    label: "Gemini",
    colorVar: "var(--provider-gemini)",
    glyph: "●",
    loginCommand: "",
    driverAliases: ["antigravity", "gemini"],
  },
  glm: {
    key: "glm",
    label: "GLM",
    colorVar: "var(--provider-glm)",
    glyph: "■",
    loginCommand: "",
    driverAliases: ["glm", "glm-acp-agent"],
  },
  grok: {
    key: "grok",
    label: "Grok",
    colorVar: "var(--provider-grok)",
    glyph: "✕",
    loginCommand: "grok login",
    driverAliases: ["grok", "grok-build"],
  },
  deepseek: {
    key: "deepseek",
    label: "DeepSeek",
    colorVar: "var(--provider-deepseek)",
    glyph: "◈",
    loginCommand: "",
    driverAliases: ["deepseek", "dsh"],
  },
};

const CANONICAL_PROVIDER_LIST: ReadonlyArray<ProviderVisualMeta> = [
  CANONICAL_PROVIDER_META.codex,
  CANONICAL_PROVIDER_META.claude,
  CANONICAL_PROVIDER_META.gemini,
  CANONICAL_PROVIDER_META.glm,
  CANONICAL_PROVIDER_META.grok,
  CANONICAL_PROVIDER_META.deepseek,
];

const DEEPSEEK_TOKEN_PATTERN = /(?:^|[^a-z0-9])deepseek(?:$|[^a-z0-9])/;

const FALLBACK_PROVIDER_META: ProviderVisualMeta = {
  key: "custom",
  label: "Provider",
  colorVar: "var(--ink-secondary)",
  glyph: "◇",
  loginCommand: "",
  driverAliases: [],
};

export const DEFAULT_INTERACTION_MODE: WireProviderInteractionMode = "default";

export function resolveEffectiveDefaultRuntimeMode(input: {
  readonly projectDefaultRuntimeMode?: WireRuntimeMode | null | undefined;
  readonly settingsDefaultRuntimeMode?: WireRuntimeMode | null | undefined;
}): WireRuntimeMode {
  return input.projectDefaultRuntimeMode ?? input.settingsDefaultRuntimeMode ?? "auto";
}

export const RUNTIME_MODE_OPTIONS: ReadonlyArray<{
  readonly id: WireRuntimeMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    id: "full-access",
    label: "Full Access",
    description: "Run commands and edit files without approval prompts.",
  },
  {
    id: "auto",
    label: "Auto",
    description: "Approve routine edits and safe commands automatically.",
  },
  {
    id: "auto-accept-edits",
    label: "Accept Edits",
    description: "Auto-approve file edits while prompting before shell commands.",
  },
  {
    id: "approval-required",
    label: "Ask Always",
    description: "Require explicit approval before commands and file changes.",
  },
];

export const INTERACTION_MODE_OPTIONS: ReadonlyArray<{
  readonly id: WireProviderInteractionMode;
  readonly label: string;
}> = [
  { id: "default", label: "Default" },
  { id: "plan", label: "Plan" },
];

export const QUOTA_LOW_REMAINING_THRESHOLD_PERCENT = 20;

import { EFFORT_OPTION_IDS } from "@hobotnica/shared/wireConstants";
export { EFFORT_OPTION_IDS };

const CANONICAL_EFFORT_LABELS: Readonly<Record<string, string>> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  "extra-high": "Extra High",
  extra_high: "Extra High",
  max: "Max",
};

const DEFAULT_WINDOW_DURATION_MINS: Readonly<
  Record<WireServerProviderUsageWindow["kind"], number | null>
> = {
  session: 5 * 60,
  weekly: 7 * 24 * 60,
  monthly: 30 * 24 * 60,
  other: null,
};

const DEFAULT_DESCRIPTORS_BY_PROVIDER: Readonly<
  Record<CanonicalProviderKey, ReadonlyArray<WireProviderOptionDescriptor>>
> = {
  codex: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      role: "reasoning",
      currentValue: "medium",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra High" },
      ],
    },
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      role: "mode",
      currentValue: "default",
      options: [
        { id: "default", label: "Standard", isDefault: true },
        { id: "fast", label: "Fast" },
        { id: "flex", label: "Flex" },
      ],
    },
  ],
  claude: [
    {
      id: "effort",
      label: "Reasoning",
      type: "select",
      role: "reasoning",
      currentValue: "high",
      promptInjectedValues: ["ultrathink"],
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High", isDefault: true },
        { id: "xhigh", label: "Extra High" },
        { id: "max", label: "Max" },
        {
          id: "ultracode",
          label: "Ultracode",
          description: "xhigh effort plus multi-agent workflow orchestration",
        },
        { id: "ultrathink", label: "Ultrathink" },
      ],
    },
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
      role: "mode",
      currentValue: false,
    },
  ],
  gemini: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      role: "reasoning",
      currentValue: "high",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High", isDefault: true },
      ],
    },
  ],
  // glm-acp-agent advertises `thought_level` per model; the live catalog carries it.
  glm: [],
  grok: [],
  deepseek: [],
};

export function resolveProviderVisualMeta(
  driverOrInstanceId: string | null | undefined,
): ProviderVisualMeta {
  if (!driverOrInstanceId) return FALLBACK_PROVIDER_META;
  const normalized = driverOrInstanceId.trim().toLowerCase();
  for (const meta of CANONICAL_PROVIDER_LIST) {
    if (
      meta.key === normalized ||
      meta.driverAliases.some(
        (alias) =>
          normalized === alias ||
          normalized.startsWith(`${alias}:`) ||
          normalized.startsWith(`${alias}-`),
      )
    ) {
      return meta;
    }
  }
  if (normalized.includes("glm")) return CANONICAL_PROVIDER_META.glm;
  if (normalized.includes("claude")) return CANONICAL_PROVIDER_META.claude;
  if (normalized.includes("gemini") || normalized.includes("antigravity")) {
    return CANONICAL_PROVIDER_META.gemini;
  }
  if (normalized.includes("codex")) return CANONICAL_PROVIDER_META.codex;
  if (DEEPSEEK_TOKEN_PATTERN.test(normalized)) return CANONICAL_PROVIDER_META.deepseek;
  return FALLBACK_PROVIDER_META;
}

/**
 * A provider's meta from its driver. A generic driver such as `acpRegistry` runs many agents
 * (`claude-agent-acp`, `codex-acp`, `devin`), so its instance id may only name GLM, the one
 * registry agent Hobotnica flavors; any other instance stays custom.
 */
export function resolveProviderIdentityMeta(
  driver: string | null | undefined,
  instanceId: string | null | undefined,
): ProviderVisualMeta {
  if (!driver?.trim()) return resolveProviderVisualMeta(instanceId);
  const fromDriver = resolveProviderVisualMeta(driver);
  if (fromDriver.key !== "custom") return fromDriver;
  const fromInstance = resolveProviderVisualMeta(instanceId);
  return fromInstance.key === "glm" ? fromInstance : FALLBACK_PROVIDER_META;
}

/** The key `ProviderIcon` and `AgentPortrait` take: canonical when known, else the raw id. */
export function resolveProviderIdentityKey(
  driver: string | null | undefined,
  instanceId: string | null | undefined,
): string {
  const meta = resolveProviderIdentityMeta(driver, instanceId);
  return meta.key === "custom" ? driver || instanceId || "" : meta.key;
}

// Match the server's isGlmAcpRegistrySettings. A command path overrides the registry agent.
export function isGlmConfig(config: unknown): boolean {
  if (!config || typeof config !== "object") return false;
  const { commandPath, source, agentId } = config as Record<string, unknown>;
  const path = typeof commandPath === "string" ? commandPath.trim() : "";
  if (path) return /^glm(?:-acp-agent)?(?:\.exe|\.cmd)?$/i.test(path.split(/[\\/]/u).pop() ?? "");
  return (
    source === "registry" && typeof agentId === "string" && agentId.trim() === GLM_REGISTRY_AGENT_ID
  );
}

export function findProviderForCanonicalKey(
  providers: ReadonlyArray<WireProviderStatus>,
  key: CanonicalProviderKey,
  instances?: Readonly<Record<string, WireProviderInstanceConfig>>,
): WireProviderStatus | null {
  return (
    providers.find(({ driver, instanceId }) => {
      if (key !== "glm")
        return CANONICAL_PROVIDER_META[key].driverAliases.includes(driver.toLowerCase());
      const instance = instances?.[instanceId];
      return (
        driver === "acpRegistry" && instance?.driver === driver && isGlmConfig(instance.config)
      );
    }) ?? null
  );
}

export function resolveModelOptionDescriptors(
  provider: Pick<
    WireProviderStatus,
    "driver" | "instanceId" | "models" | "workspaceSnapshots"
  > | null,
  modelSlug: string | null | undefined,
  cwd?: string,
): ReadonlyArray<WireProviderOptionDescriptor> {
  if (provider !== null) {
    const workspaceSnapshot =
      cwd !== undefined
        ? provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)
        : undefined;
    const candidateModels = workspaceSnapshot?.models ?? provider.models;
    const model =
      modelSlug != null
        ? candidateModels.find((entry) => entry.slug === modelSlug)
        : (candidateModels.find((entry) => entry.isDefault) ?? candidateModels[0]);
    const fromModel = model?.capabilities?.optionDescriptors;
    if (fromModel && fromModel.length > 0) {
      return fromModel;
    }
    if (workspaceSnapshot?.optionDescriptors && workspaceSnapshot.optionDescriptors.length > 0) {
      return workspaceSnapshot.optionDescriptors;
    }
    const meta = resolveProviderIdentityMeta(provider.driver, provider.instanceId);
    if (meta.key !== "custom") {
      return DEFAULT_DESCRIPTORS_BY_PROVIDER[meta.key];
    }
  }
  return [];
}

/** Some native providers report the effort id without a semantic role. Prefer explicit roles. */
export function findEffortDescriptor(
  descriptors: ReadonlyArray<WireProviderOptionDescriptor>,
): WireSelectProviderOptionDescriptor | undefined {
  return (
    descriptors.find(
      (descriptor): descriptor is WireSelectProviderOptionDescriptor =>
        descriptor.type === "select" && descriptor.role === "reasoning",
    ) ??
    descriptors.find(
      (descriptor): descriptor is WireSelectProviderOptionDescriptor =>
        descriptor.type === "select" && EFFORT_OPTION_IDS.has(descriptor.id),
    )
  );
}

export function formatModelEffortLabel(
  provider:
    | Pick<WireProviderStatus, "driver" | "instanceId" | "models" | "workspaceSnapshots">
    | null
    | undefined,
  modelSlug: string | null | undefined,
  options: ReadonlyArray<WireProviderOptionSelection> | null | undefined,
  cwd?: string,
): string | null {
  if (!options || options.length === 0) return null;

  const descriptors = resolveModelOptionDescriptors(provider ?? null, modelSlug, cwd);
  const reasoningDescriptor = findEffortDescriptor(descriptors);
  let matchedDescriptor = reasoningDescriptor;
  let rawValue: string | undefined;

  if (reasoningDescriptor !== undefined) {
    const selected = getOptionValue(options, reasoningDescriptor.id);
    if (typeof selected === "string") {
      rawValue = selected;
    }
  }

  if (rawValue === undefined) {
    for (const entry of options) {
      if (typeof entry.value !== "string" || !EFFORT_OPTION_IDS.has(entry.id)) continue;
      rawValue = entry.value;
      matchedDescriptor =
        descriptors.find(
          (descriptor): descriptor is WireSelectProviderOptionDescriptor =>
            descriptor.type === "select" && descriptor.id === entry.id,
        ) ?? matchedDescriptor;
      break;
    }
  }

  if (rawValue === undefined) return null;
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return null;

  const normalized = trimmed.toLowerCase();
  if (
    normalized === "ultrathink" ||
    matchedDescriptor?.promptInjectedValues?.some(
      (injected) => injected.trim().toLowerCase() === normalized,
    )
  ) {
    return null;
  }

  const canonical = CANONICAL_EFFORT_LABELS[normalized];
  if (canonical !== undefined) {
    return canonical;
  }

  const declaredLabel = matchedDescriptor?.options
    .find((choice) => choice.id === trimmed || choice.id.trim().toLowerCase() === normalized)
    ?.label.trim();
  if (declaredLabel) {
    return declaredLabel;
  }

  return trimmed;
}

export function getOptionValue(
  options: ReadonlyArray<WireProviderOptionSelection> | undefined,
  optionId: string,
): WireProviderOptionSelectionValue | undefined {
  return options?.find((entry) => entry.id === optionId)?.value;
}

export function setOptionValue(
  options: ReadonlyArray<WireProviderOptionSelection> | undefined,
  optionId: string,
  value: WireProviderOptionSelectionValue | undefined,
): ReadonlyArray<WireProviderOptionSelection> {
  const existing = options ?? [];
  if (value === undefined) {
    return existing.filter((entry) => entry.id !== optionId);
  }
  const index = existing.findIndex((entry) => entry.id === optionId);
  if (index === -1) {
    return [...existing, { id: optionId, value }];
  }
  const next = existing.slice();
  next[index] = { id: optionId, value };
  return next;
}

function isNonStickyOptionValue(
  descriptor: WireProviderOptionDescriptor | undefined,
  optionId: string,
  value: WireProviderOptionSelectionValue,
): boolean {
  if (optionId === "ultrathink") return value === true || value === "ultrathink";
  if (descriptor?.type === "select" && descriptor.promptInjectedValues !== undefined) {
    return typeof value === "string" && descriptor.promptInjectedValues.includes(value);
  }
  return typeof value === "string" && value === "ultrathink";
}

export function isUltrathinkActive(
  options: ReadonlyArray<WireProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<WireProviderOptionDescriptor>,
): boolean {
  if (!options) return false;
  return options.some((entry) => {
    const descriptor = descriptors.find((desc) => desc.id === entry.id);
    return isNonStickyOptionValue(descriptor, entry.id, entry.value);
  });
}

export function applyUltrathinkOption(
  options: ReadonlyArray<WireProviderOptionSelection> | undefined,
  enabled: boolean,
  descriptors: ReadonlyArray<WireProviderOptionDescriptor>,
  fallbackValue?: string,
): ReadonlyArray<WireProviderOptionSelection> {
  const effortDescriptor = descriptors.find(
    (descriptor) =>
      descriptor.type === "select" &&
      (descriptor.promptInjectedValues?.includes("ultrathink") ||
        descriptor.options.some((opt) => opt.id === "ultrathink")),
  );
  if (effortDescriptor !== undefined && effortDescriptor.type === "select") {
    if (enabled) {
      return setOptionValue(options, effortDescriptor.id, "ultrathink");
    }
    const defaultId =
      fallbackValue ??
      effortDescriptor.options.find((opt) => opt.isDefault)?.id ??
      effortDescriptor.currentValue;
    return setOptionValue(options, effortDescriptor.id, defaultId);
  }
  return setOptionValue(options, "ultrathink", enabled ? true : undefined);
}

/** Auto-clears non-sticky prompt-injected flags such as Claude `ultrathink` after sending a turn. */
export function clearNonStickyOptionsAfterSend(
  options: ReadonlyArray<WireProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<WireProviderOptionDescriptor>,
  stickyFallbacks?: Readonly<Record<string, WireProviderOptionSelectionValue>>,
): ReadonlyArray<WireProviderOptionSelection> {
  if (!options || options.length === 0) return [];
  const next: WireProviderOptionSelection[] = [];
  for (const entry of options) {
    const descriptor = descriptors.find((candidate) => candidate.id === entry.id);
    if (!isNonStickyOptionValue(descriptor, entry.id, entry.value)) {
      next.push(entry);
      continue;
    }
    const fallback =
      stickyFallbacks?.[entry.id] ??
      (descriptor?.type === "select"
        ? (descriptor.options.find((opt) => opt.isDefault)?.id ?? descriptor.currentValue)
        : undefined);
    if (fallback !== undefined && !isNonStickyOptionValue(descriptor, entry.id, fallback)) {
      next.push({ id: entry.id, value: fallback });
    }
  }
  return next;
}

export interface QuotaWindowEvaluation {
  readonly id: string;
  readonly kind: WireServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly resetsAt: string | null;
  readonly resetsInMs: number | null;
  readonly resetCountdown: string | null;
  readonly elapsedRatio: number | null;
  readonly paceTickRatio: number | null;
  readonly isBehindPace: boolean;
  readonly isLowRemaining: boolean;
  readonly isWarning: boolean;
}

export function formatResetCountdown(
  resetsAtIso: string | undefined,
  nowMs: number,
): string | null {
  if (!resetsAtIso) return null;
  const resetMs = Date.parse(resetsAtIso);
  if (!Number.isFinite(resetMs)) return null;
  const diffMs = Math.max(0, resetMs - nowMs);
  if (diffMs === 0) return "now";
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 1) return "<1m";
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return `${minutes}m`;
}

export function evaluateQuotaWindow(
  window: WireServerProviderUsageWindow,
  nowMs: number,
): QuotaWindowEvaluation {
  const usedPercent = Math.max(0, Math.min(100, window.usedPercent));
  const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent));
  const resetMs = window.resetsAt !== undefined ? Date.parse(window.resetsAt) : Number.NaN;
  const resetsInMs = Number.isFinite(resetMs) ? Math.max(0, resetMs - nowMs) : null;
  const resetCountdown = formatResetCountdown(window.resetsAt, nowMs);

  const durationMins = window.windowDurationMins ?? DEFAULT_WINDOW_DURATION_MINS[window.kind];
  let elapsedRatio: number | null = null;
  if (resetsInMs !== null && durationMins !== null && durationMins > 0) {
    const durationMs = durationMins * 60_000;
    const rawElapsed = 1 - resetsInMs / durationMs;
    elapsedRatio = Math.max(0, Math.min(1, rawElapsed));
  }

  // Pace tick marks expected remaining quota on a remaining-bar (1 - elapsedRatio).
  const paceTickRatio = elapsedRatio === null ? null : Math.max(0, Math.min(1, 1 - elapsedRatio));
  const isBehindPace = elapsedRatio !== null && usedPercent / 100 > elapsedRatio;
  const isLowRemaining = remainingPercent <= QUOTA_LOW_REMAINING_THRESHOLD_PERCENT;
  // Burn pace is passive telemetry on the bar tick; only actual low remaining quota warns.
  const isWarning = isLowRemaining;

  return {
    id: window.id,
    kind: window.kind,
    label: window.label,
    usedPercent,
    remainingPercent,
    resetsAt: window.resetsAt ?? null,
    resetsInMs,
    resetCountdown,
    elapsedRatio,
    paceTickRatio,
    isBehindPace,
    isLowRemaining,
    isWarning,
  };
}

export interface QuotaMicroBarWindow extends QuotaWindowEvaluation {
  readonly shortLabel: string;
}

export function resolveQuotaShortLabel(win: QuotaWindowEvaluation): string {
  if (win.kind === "session") return "5h";
  if (win.kind === "weekly") return "7d";
  if (win.kind === "monthly") return "30d";
  return win.label;
}

export function selectProviderQuotaWindows(
  provider: WireProviderStatus | null,
  model?: string,
): ReadonlyArray<QuotaMicroBarWindow> {
  if (!provider?.usageLimits?.windows.length) return [];
  const anchorMs = Date.parse(provider.usageLimits.checkedAt);
  if (!Number.isFinite(anchorMs)) return [];
  const all = usageWindowsForModel(provider.usageLimits.windows, provider, model).map((window) =>
    evaluateQuotaWindow(window, anchorMs),
  );
  const tightest = (kind: QuotaWindowEvaluation["kind"]) =>
    all
      .filter((win) => win.kind === kind)
      .sort((a, b) => a.remainingPercent - b.remainingPercent)[0];
  const session = tightest("session");
  const weekly = tightest("weekly");
  const primary = [session, weekly].filter(
    (win): win is QuotaWindowEvaluation => win !== undefined,
  );
  const selected = primary.length > 0 ? primary : all.slice(0, 2);
  return selected.map((win) => ({
    ...win,
    shortLabel: resolveQuotaShortLabel(win),
  }));
}

export interface CockpitSlashCommandDefinition {
  readonly name: string;
  readonly description: string;
  readonly source: "builtin" | "provider";
  readonly inputHint?: string;
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<CockpitSlashCommandDefinition> = [
  { name: "clear", description: "Start the next turn with fresh context.", source: "builtin" },
  { name: "plan", description: "Switch composer interaction mode to Plan.", source: "builtin" },
  {
    name: "default",
    description: "Switch composer interaction mode to Default.",
    source: "builtin",
  },
  { name: "stop", description: "Interrupt the active run on this thread.", source: "builtin" },
  { name: "fork", description: "Fork this thread from the latest stable run.", source: "builtin" },
  { name: "settle", description: "Move this thread to the Settled list.", source: "builtin" },
  {
    name: "ultrathink",
    description: "Enable one-shot Ultrathink reasoning for the next message.",
    source: "builtin",
  },
];

export function filterSlashCommands(
  query: string,
  providerCommands: ReadonlyArray<WireServerProviderSlashCommand> = [],
): ReadonlyArray<CockpitSlashCommandDefinition> {
  const normalized = query.trim().replace(/^\/+/u, "").toLowerCase();
  const seen = new Set<string>();
  const combined: CockpitSlashCommandDefinition[] = [];

  for (const cmd of BUILTIN_SLASH_COMMANDS) {
    seen.add(cmd.name.toLowerCase());
    combined.push(cmd);
  }
  for (const cmd of providerCommands) {
    const cleanName = cmd.name.replace(/^\/+/u, "");
    const key = cleanName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push({
      name: cleanName,
      description: cmd.description ?? "Provider slash command.",
      source: "provider",
      ...(cmd.input?.hint === undefined ? {} : { inputHint: cmd.input.hint }),
    });
  }

  if (normalized.length === 0) return combined;
  const prefixMatches: CockpitSlashCommandDefinition[] = [];
  const substringMatches: CockpitSlashCommandDefinition[] = [];
  for (const cmd of combined) {
    const lowerName = cmd.name.toLowerCase();
    if (lowerName.startsWith(normalized)) {
      prefixMatches.push(cmd);
    } else if (
      lowerName.includes(normalized) ||
      cmd.description.toLowerCase().includes(normalized)
    ) {
      substringMatches.push(cmd);
    }
  }
  return [...prefixMatches, ...substringMatches];
}
