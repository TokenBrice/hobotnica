import type {
  WireProviderStatus,
  WireServerProviderUsageWindow,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";

import { makeClaudeProvider, makeProvider, T0, T0_MS } from "./cockpitFixtures.ts";

/** Base server settings shared by Neural Grid suites. */
export function makeGridSettings(overrides: Partial<WireServerSettings> = {}): WireServerSettings {
  return {
    quotaFailoverMode: "cross-provider",
    defaultModelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
    quotaFailoverChain: [{ instanceId: "claudeAgent", model: "claude-opus-4-6" }],
    teamRosters: [],
    waylandPresence: true,
    ...overrides,
  } as unknown as WireServerSettings;
}

export interface GridProviderIdentity {
  readonly instanceId?: string;
  readonly displayName?: string;
}

/** A GLM instance with the 5h 12% / weekly 66% quota fixture. */
export function makeGridGlmProvider({
  instanceId = "glm",
  displayName = "GLM",
}: GridProviderIdentity = {}): WireProviderStatus {
  return makeProvider({
    instanceId,
    driver: "glm",
    displayName,
    usageLimits: {
      checkedAt: T0,
      windows: [
        { id: "5h", kind: "session", label: "5h", usedPercent: 12 },
        { id: "7d", kind: "weekly", label: "Weekly", usedPercent: 66 },
      ],
    },
  });
}

/** A Claude instance whose weekly allowance is exhausted. */
export function makeGridClaudeProvider({
  instanceId = "claudeAgent",
  displayName = "Claude",
  windows,
  weeklyResetOffsetMins = 165,
}: GridProviderIdentity & {
  readonly windows?: ReadonlyArray<WireServerProviderUsageWindow>;
  readonly weeklyResetOffsetMins?: number;
} = {}): WireProviderStatus {
  return makeClaudeProvider({
    instanceId,
    displayName,
    usageLimits: {
      checkedAt: T0,
      windows: windows ?? [
        {
          id: "7d",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 100,
          resetsAt: new Date(T0_MS + weeklyResetOffsetMins * 60_000).toISOString(),
        },
      ],
    },
  });
}

export function makeGridCodexProvider(
  overrides: Partial<WireProviderStatus> = {},
): WireProviderStatus {
  return makeProvider({
    instanceId: "codex",
    driver: "codex",
    displayName: "Codex",
    ...overrides,
  });
}

export function makeGridCodexWorkProvider(
  overrides: Partial<WireProviderStatus> = {},
): WireProviderStatus {
  return makeProvider({
    instanceId: "codex-work",
    driver: "codex",
    displayName: "Codex Work",
    ...overrides,
  });
}

export function makeGridGrokProvider(
  overrides: Partial<WireProviderStatus> = {},
): WireProviderStatus {
  return makeProvider({
    instanceId: "grok",
    driver: "grok",
    displayName: "Grok",
    usageLimits: { checkedAt: T0, windows: [], unavailable: { reason: "unsupported" } },
    ...overrides,
  });
}

/** The four Antigravity window fixtures; counts default to the Serbian 6/6 case. */
export function makeGridAntigravityQuotaWindows({
  geminiSession = 10,
  geminiWeekly = 20,
  thirdPartySession = 5,
  thirdPartyWeekly = 95,
}: {
  readonly geminiSession?: number;
  readonly geminiWeekly?: number;
  readonly thirdPartySession?: number;
  readonly thirdPartyWeekly?: number;
} = {}): ReadonlyArray<WireServerProviderUsageWindow> {
  return [
    {
      id: "gemini-5h",
      kind: "session",
      label: "Gemini 5h",
      usedPercent: geminiSession,
      windowDurationMins: 300,
    },
    {
      id: "gemini-weekly",
      kind: "weekly",
      label: "Gemini weekly",
      usedPercent: geminiWeekly,
      windowDurationMins: 10080,
    },
    {
      id: "third-party-5h",
      kind: "session",
      label: "Claude/GPT 5h",
      usedPercent: thirdPartySession,
      windowDurationMins: 300,
    },
    {
      id: "third-party-weekly",
      kind: "weekly",
      label: "Claude/GPT weekly",
      usedPercent: thirdPartyWeekly,
      windowDurationMins: 10080,
    },
  ];
}

export function makeGridAntigravityProvider({
  instanceId = "antigravity",
  displayName = "Antigravity",
  windows = makeGridAntigravityQuotaWindows(),
  models,
}: GridProviderIdentity & {
  readonly windows?: ReadonlyArray<WireServerProviderUsageWindow>;
  readonly models?: WireProviderStatus["models"];
} = {}): WireProviderStatus {
  return makeProvider({
    instanceId,
    driver: "antigravity",
    displayName,
    ...(models === undefined ? {} : { models }),
    dashboardUsageLimits: { checkedAt: T0, windows },
  });
}

export function makeGridDeepseekProvider(
  overrides: Partial<WireProviderStatus> = {},
): WireProviderStatus {
  return makeProvider({
    instanceId: "deepseek",
    driver: "deepseek",
    displayName: "DeepSeek",
    dashboardBalance: { checkedAt: T0, balance: 34.73, currency: "USD" },
    ...overrides,
  });
}
