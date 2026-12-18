import type {
  WireProviderOptionDescriptor,
  WireProviderStatus,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { makeProvider } from "../testUtils/cockpitDataFixtures.ts";
import {
  BUILTIN_SLASH_COMMANDS,
  CANONICAL_PROVIDER_META,
  DEFAULT_INTERACTION_MODE,
  INTERACTION_MODE_OPTIONS,
  RUNTIME_MODE_OPTIONS,
  applyUltrathinkOption,
  clearNonStickyOptionsAfterSend,
  evaluateQuotaWindow,
  filterSlashCommands,
  findProviderForCanonicalKey,
  formatModelEffortLabel,
  formatResetCountdown,
  getOptionValue,
  isUltrathinkActive,
  resolveEffectiveDefaultRuntimeMode,
  resolveModelOptionDescriptors,
  resolveProviderIdentityKey,
  resolveProviderIdentityMeta,
  resolveProviderVisualMeta,
  setOptionValue,
  selectProviderQuotaWindows,
} from "./providerOptions.ts";

describe("providerOptions", () => {
  it("defines canonical visual metadata and login commands", () => {
    expect(CANONICAL_PROVIDER_META.codex).toMatchObject({
      glyph: "◆",
      loginCommand: "codex login",
    });
    expect(CANONICAL_PROVIDER_META.claude).toMatchObject({
      glyph: "▲",
      loginCommand: "claude /login",
    });
    expect(CANONICAL_PROVIDER_META.gemini).toMatchObject({
      glyph: "●",
      loginCommand: "",
    });
    expect(CANONICAL_PROVIDER_META.glm).toMatchObject({
      glyph: "■",
      loginCommand: "",
    });
    expect(CANONICAL_PROVIDER_META.grok).toMatchObject({
      glyph: "✕",
      loginCommand: "grok login",
    });

    expect(resolveProviderVisualMeta("claudeAgent").key).toBe("claude");
    expect(resolveProviderVisualMeta("antigravity").key).toBe("gemini");
    expect(resolveProviderVisualMeta("glm-acp-agent").key).toBe("glm");
    expect(resolveProviderVisualMeta("codex").key).toBe("codex");
    expect(CANONICAL_PROVIDER_META.deepseek).toMatchObject({
      label: "DeepSeek",
      colorVar: "var(--provider-deepseek)",
      loginCommand: "",
    });
    expect(resolveProviderVisualMeta("deepseek").key).toBe("deepseek");
    expect(resolveProviderVisualMeta("deepseek-work").key).toBe("deepseek");
    expect(resolveProviderVisualMeta("dsh").key).toBe("deepseek");
    expect(resolveProviderVisualMeta("acpRegistry_deepseek").key).toBe("deepseek");
    expect(resolveProviderVisualMeta("deepseek_work").key).toBe("deepseek");
    expect(resolveProviderVisualMeta("acpRegistry:deepseek").key).toBe("deepseek");
    expect(resolveProviderVisualMeta("notdeepseek").key).toBe("custom");
    expect(resolveProviderVisualMeta("notdeepseek-flash").key).toBe("custom");
    expect(resolveProviderVisualMeta("deepseeker").key).toBe("custom");
    expect(resolveProviderVisualMeta("claude-deepseek").key).toBe("claude");
    expect(resolveProviderVisualMeta("codex_deepseek").key).toBe("codex");
    expect(resolveProviderVisualMeta("glm-deepseek").key).toBe("glm");
    expect(DEFAULT_INTERACTION_MODE).toBe("default");
    expect(resolveEffectiveDefaultRuntimeMode({})).toBe("auto");
    expect(
      resolveEffectiveDefaultRuntimeMode({ settingsDefaultRuntimeMode: "approval-required" }),
    ).toBe("approval-required");
    expect(
      resolveEffectiveDefaultRuntimeMode({
        projectDefaultRuntimeMode: "full-access",
        settingsDefaultRuntimeMode: "approval-required",
      }),
    ).toBe("full-access");
    expect(RUNTIME_MODE_OPTIONS[0]?.id).toBe("full-access");
    expect(INTERACTION_MODE_OPTIONS.map((mode) => mode.id)).toEqual(["default", "plan"]);
    expect(BUILTIN_SLASH_COMMANDS.length).toBeGreaterThanOrEqual(7);
  });

  it("treats generic ACP Registry agents as custom unless the instance is GLM", () => {
    for (const driver of ["acp", "acp-registry", "acpRegistry"]) {
      expect(resolveProviderVisualMeta(driver).key).toBe("custom");
    }
    expect(resolveProviderIdentityMeta("acpRegistry", "glm-acp").key).toBe("glm");
    expect(resolveProviderIdentityMeta("acpRegistry", "glm-secondary").key).toBe("glm");
    for (const instanceId of ["claude-agent-acp", "codex-acp", "gemini", "gemini-acp", "devin"]) {
      expect(resolveProviderIdentityMeta("acpRegistry", instanceId).key).toBe("custom");
    }
    expect(resolveProviderIdentityMeta("codex", "glm-acp").key).toBe("codex");
    expect(resolveProviderIdentityMeta(undefined, "claude-team").key).toBe("claude");
    expect(resolveProviderIdentityMeta(undefined, undefined).key).toBe("custom");
    expect(resolveProviderIdentityKey("acpRegistry", "glm-acp")).toBe("glm");
    expect(resolveProviderIdentityKey("acpRegistry", "claude-agent-acp")).toBe("acpRegistry");
    expect(resolveProviderIdentityKey(null, "devin")).toBe("devin");
  });

  it("never lets a generic ACP Registry agent claim a canonical settings card", () => {
    const status = (driver: string, instanceId: string) =>
      ({ driver, instanceId }) as WireProviderStatus;
    const providers = [
      status("acpRegistry", "claude-agent-acp"),
      status("acpRegistry", "codex-acp"),
      status("acpRegistry", "gemini"),
      status("acpRegistry", "glm-acp"),
      status("claudeAgent", "claude"),
    ];
    expect(findProviderForCanonicalKey(providers, "claude")?.instanceId).toBe("claude");
    expect(findProviderForCanonicalKey(providers, "codex")).toBeNull();
    expect(findProviderForCanonicalKey(providers, "gemini")).toBeNull();
    expect(findProviderForCanonicalKey(providers, "glm")).toBeNull();
    expect(
      findProviderForCanonicalKey(providers, "glm", {
        "glm-acp": { driver: "acpRegistry", config: { commandPath: "/opt/glm-acp-agent" } },
      })?.instanceId,
    ).toBe("glm-acp");
    expect(
      findProviderForCanonicalKey(providers, "glm", {
        "glm-acp": {
          driver: "acpRegistry",
          config: { source: "registry", agentId: "glm-acp-agent", commandPath: "opencode" },
        },
      }),
    ).toBeNull();
    expect(
      findProviderForCanonicalKey(
        [{ ...status("acpRegistry", "opencode"), displayName: "OpenCode (GLM)" }],
        "glm",
      ),
    ).toBeNull();
  });

  it("shows only advertised Antigravity descriptors and labels thought_level efforts", () => {
    const thoughtLevel: WireProviderOptionDescriptor = {
      id: "thought_level",
      label: "Thinking Level",
      type: "select",
      role: "reasoning",
      currentValue: "high",
      options: [
        { id: "minimal", label: "Minimal" },
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra High" },
      ],
    };
    const provider = {
      driver: "antigravity",
      instanceId: "antigravity",
      models: [
        { slug: "gemini-helium", name: "Gemini Helium", isCustom: false, capabilities: null },
        {
          slug: "gemini-fixed",
          name: "Gemini Fixed",
          isCustom: false,
          capabilities: { optionDescriptors: [] },
        },
        {
          slug: "gemini-probed",
          name: "Gemini Probed",
          isCustom: false,
          capabilities: { optionDescriptors: [thoughtLevel] },
        },
      ],
    };
    expect(resolveModelOptionDescriptors(provider, "gemini-helium")).toEqual([]);
    expect(resolveModelOptionDescriptors(provider, "gemini-fixed")).toEqual([]);
    expect(resolveModelOptionDescriptors(provider, "gemini-probed")).toEqual([thoughtLevel]);
    expect(
      formatModelEffortLabel(provider, "gemini-probed", [
        { id: "thought_level", value: "minimal" },
      ]),
    ).toBe("Minimal");
  });

  it("shows only advertised GLM options and labels its thought_level effort", () => {
    const glm = {
      driver: "acpRegistry",
      instanceId: "glm-acp",
      models: [{ slug: "glm-5.4", name: "GLM-5.4", isCustom: false, capabilities: null }],
    };
    expect(resolveModelOptionDescriptors(glm, "glm-5.4")).toEqual([]);
    const devin = { ...glm, instanceId: "devin" };
    expect(formatModelEffortLabel(devin, "glm-5.4", [{ id: "thought_level", value: "high" }])).toBe(
      "High",
    );
  });

  it("uses only advertised DeepSeek descriptors without inventing a reasoning default", () => {
    const provider = {
      driver: "deepseek",
      instanceId: "deepseek",
      models: [
        { slug: "deepseek-flash", name: "DeepSeek Flash", isCustom: false, capabilities: null },
      ],
    };
    expect(resolveModelOptionDescriptors(provider, "deepseek-flash")).toEqual([]);
  });

  it("omits Grok reasoning when models have no advertised descriptors", () => {
    const provider = {
      driver: "grok",
      instanceId: "grok",
      models: [
        { slug: "grok-build", name: "Grok Build", isCustom: false, capabilities: null },
        { slug: "custom-grok", name: "Custom Grok", isCustom: true, capabilities: {} },
      ],
    };
    expect(resolveModelOptionDescriptors(provider, "grok-build")).toEqual([]);
    expect(resolveModelOptionDescriptors(provider, "custom-grok")).toEqual([]);
  });

  it("preserves the reasoning options advertised for each Grok model", () => {
    const options = [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High", isDefault: true },
    ];
    const grok45: WireProviderOptionDescriptor = {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      role: "reasoning",
      currentValue: "high",
      options,
    };
    const grok47 = { ...grok45, options: [...options, { id: "xhigh", label: "Extra High" }] };
    const provider = {
      driver: "grok",
      instanceId: "grok",
      models: [
        {
          slug: "grok-4.7",
          name: "Grok 4.7",
          isCustom: false,
          capabilities: { optionDescriptors: [grok47] },
        },
        {
          slug: "grok-4.5",
          name: "Grok 4.5",
          isCustom: false,
          capabilities: { optionDescriptors: [grok45] },
        },
      ],
    };
    expect(resolveModelOptionDescriptors(provider, "grok-4.7")).toEqual([grok47]);
    expect(resolveModelOptionDescriptors(provider, "grok-4.5")).toEqual([grok45]);
  });

  it("handles Claude ultracode (sticky) vs ultrathink (non-sticky auto-cleared after send) and Codex serviceTier", () => {
    const claudeProvider = {
      driver: "claudeAgent",
      instanceId: "claudeAgent",
      models: [],
    } as Pick<WireProviderStatus, "driver" | "instanceId" | "models" | "workspaceSnapshots">;
    const claudeDescriptors = resolveModelOptionDescriptors(claudeProvider, "claude-opus-5-5");

    const withUltrathink = applyUltrathinkOption(
      [{ id: "fastMode", value: true }],
      true,
      claudeDescriptors,
    );
    expect(isUltrathinkActive(withUltrathink, claudeDescriptors)).toBe(true);

    const afterSend = clearNonStickyOptionsAfterSend(withUltrathink, claudeDescriptors, {
      effort: "ultracode",
    });
    expect(isUltrathinkActive(afterSend, claudeDescriptors)).toBe(false);
    expect(afterSend).toEqual([
      { id: "fastMode", value: true },
      { id: "effort", value: "ultracode" },
    ]);

    // Sticky ultracode remains untouched across sends.
    const afterStickySend = clearNonStickyOptionsAfterSend(afterSend, claudeDescriptors);
    expect(afterStickySend).toEqual(afterSend);

    const codexDescriptors = resolveModelOptionDescriptors(
      { driver: "codex", instanceId: "codex", models: [] },
      "gpt-6.1-sol",
    );
    expect(codexDescriptors.map((d) => d.id)).toEqual(["reasoningEffort", "serviceTier"]);
    const updated = setOptionValue([], "serviceTier", "fast");
    expect(getOptionValue(updated, "serviceTier")).toBe("fast");
  });

  it("warns only for the selected model's tightest applicable window", () => {
    const checkedAt = "2026-11-27T12:00:00.000Z";
    const weekly = { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 25 } as const;
    const provider = makeProvider({
      driver: "claudeAgent",
      models: [
        {
          slug: "claude-fable-5",
          name: "Fable",
          aliases: ["fable"],
          isCustom: false,
          capabilities: null,
        },
      ],
      usageLimits: {
        checkedAt,
        windows: [
          weekly,
          { ...weekly, id: "seven_day_unknown", usedPercent: 100, modelIds: [] },
          { ...weekly, id: "seven_day_fable", usedPercent: 100, modelIds: ["claude-fable-5"] },
        ],
      },
    });
    expect(selectProviderQuotaWindows(provider, "claude-sonnet-5")[0]?.remainingPercent).toBe(75);
    expect(
      selectProviderQuotaWindows(provider, "claude-sonnet-5").some((win) => win.isWarning),
    ).toBe(false);
    expect(selectProviderQuotaWindows(provider, "Fable").find((win) => win.isWarning)?.id).toBe(
      "seven_day_fable",
    );
    expect(selectProviderQuotaWindows(provider).some((win) => win.isWarning)).toBe(false);
  });

  it("evaluates 5h/7d quota windows, pace tick ratio, reset countdown, and amber warning threshold", () => {
    const nowMs = Date.parse("2026-11-27T12:00:00.000Z");

    // 5h window with 2h 30m remaining => 50% elapsed, 40% used => on pace, 60% remaining (OK).
    const healthy = evaluateQuotaWindow(
      {
        id: "5h",
        kind: "session",
        label: "5h window",
        usedPercent: 40,
        resetsAt: "2026-11-27T14:30:00.000Z",
        windowDurationMins: 300,
      },
      nowMs,
    );
    expect(healthy.remainingPercent).toBe(60);
    expect(healthy.resetCountdown).toBe("2h 30m");
    expect(healthy.elapsedRatio).toBeCloseTo(0.5, 5);
    expect(healthy.paceTickRatio).toBeCloseTo(0.5, 5);
    expect(healthy.isBehindPace).toBe(false);
    expect(healthy.isLowRemaining).toBe(false);
    expect(healthy.isWarning).toBe(false);

    // Behind pace above 20% remaining: tracked as passive pace telemetry without warning!
    const behindPace = evaluateQuotaWindow(
      {
        id: "7d",
        kind: "weekly",
        label: "7d window",
        usedPercent: 45,
        resetsAt: "2026-12-02T18:00:00.000Z",
        windowDurationMins: 7 * 24 * 60,
      },
      nowMs,
    );
    expect(behindPace.resetCountdown).toBe("5d 6h");
    expect(behindPace.isBehindPace).toBe(true);
    expect(behindPace.isLowRemaining).toBe(false);
    expect(behindPace.isWarning).toBe(false);

    // At exactly 20% remaining (threshold is <= 20%) => amber low-quota warning!
    const atThreshold = evaluateQuotaWindow(
      {
        id: "7d",
        kind: "weekly",
        label: "7d window",
        usedPercent: 80,
        resetsAt: "2026-12-02T18:00:00.000Z",
        windowDurationMins: 7 * 24 * 60,
      },
      nowMs,
    );
    expect(atThreshold.remainingPercent).toBe(20);
    expect(atThreshold.isLowRemaining).toBe(true);
    expect(atThreshold.isWarning).toBe(true);

    // Low remaining (<=20%) even if near end of window => amber warning!
    const lowRemaining = evaluateQuotaWindow(
      {
        id: "5h",
        kind: "session",
        label: "5h window",
        usedPercent: 85,
        resetsAt: "2026-11-27T12:15:00.000Z",
        windowDurationMins: 300,
      },
      nowMs,
    );
    expect(lowRemaining.remainingPercent).toBe(15);
    expect(lowRemaining.isLowRemaining).toBe(true);
    expect(lowRemaining.isWarning).toBe(true);

    expect(formatResetCountdown("2026-11-27T12:00:20.000Z", nowMs)).toBe("<1m");
    expect(formatResetCountdown("2026-11-27T11:59:00.000Z", nowMs)).toBe("now");
  });

  it("formats human-readable effort labels and falls back to model capability option labels", () => {
    const codexProvider: Pick<
      WireProviderStatus,
      "driver" | "instanceId" | "models" | "workspaceSnapshots"
    > = {
      driver: "codex",
      instanceId: "codex",
      models: [
        {
          slug: "gpt-6.2-astra",
          name: "6.2 Astra",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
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
                  { id: "xhigh", label: "xhigh" },
                  { id: "max", label: "Max" },
                  { id: "extra", label: "Extra" },
                ],
              },
            ],
          },
        },
      ],
    };

    expect(
      formatModelEffortLabel(codexProvider, "gpt-6.2-astra", [
        { id: "reasoningEffort", value: "xhigh" },
      ]),
    ).toBe("Extra High");
    expect(
      formatModelEffortLabel(codexProvider, "gpt-6.2-astra", [
        { id: "reasoningEffort", value: "high" },
      ]),
    ).toBe("High");
    expect(
      formatModelEffortLabel(codexProvider, "gpt-6.2-astra", [
        { id: "reasoningEffort", value: "medium" },
      ]),
    ).toBe("Medium");
    expect(
      formatModelEffortLabel(codexProvider, "gpt-6.2-astra", [
        { id: "reasoningEffort", value: "low" },
      ]),
    ).toBe("Low");
    expect(
      formatModelEffortLabel(codexProvider, "gpt-6.2-astra", [
        { id: "reasoningEffort", value: "max" },
      ]),
    ).toBe("Max");
    expect(
      formatModelEffortLabel(codexProvider, "gpt-6.2-astra", [
        { id: "reasoningEffort", value: "extra" },
      ]),
    ).toBe("Extra");

    const customProvider: Pick<
      WireProviderStatus,
      "driver" | "instanceId" | "models" | "workspaceSnapshots"
    > = {
      driver: "custom",
      instanceId: "custom",
      models: [
        {
          slug: "neon-4",
          name: "4 Neon",
          isCustom: true,
          capabilities: {
            optionDescriptors: [
              {
                id: "thinkingDepth",
                label: "Depth",
                type: "select",
                role: "reasoning",
                options: [{ id: "turbo", label: "Extra" }],
              },
            ],
          },
        },
      ],
    };
    expect(
      formatModelEffortLabel(customProvider, "neon-4", [{ id: "thinkingDepth", value: "turbo" }]),
    ).toBe("Extra");

    const claudeProvider: Pick<
      WireProviderStatus,
      "driver" | "instanceId" | "models" | "workspaceSnapshots"
    > = {
      driver: "claudeAgent",
      instanceId: "claudeAgent",
      models: [],
    };
    expect(
      formatModelEffortLabel(claudeProvider, "claude-opus-5-5", [
        { id: "effort", value: "ultracode" },
      ]),
    ).toBe("Ultracode");
    expect(
      formatModelEffortLabel(claudeProvider, "claude-opus-5-5", [
        { id: "effort", value: "ultrathink" },
      ]),
    ).toBeNull();
    expect(formatModelEffortLabel(null, null, [{ id: "effort", value: "xhigh" }])).toBe(
      "Extra High",
    );
    expect(
      formatModelEffortLabel(codexProvider, "gpt-6.2-astra", [
        { id: "serviceTier", value: "fast" },
      ]),
    ).toBeNull();
    expect(formatModelEffortLabel(codexProvider, "gpt-6.2-astra", undefined)).toBeNull();
  });

  it("filters built-in and provider slash commands with prefix priority and deduplication", () => {
    const all = filterSlashCommands("/", [
      { name: "plan", description: "Provider duplicate plan" },
      { name: "review", description: "Run code review", input: { hint: "[branch]" } },
    ]);
    expect(all.some((cmd) => cmd.name === "clear")).toBe(true);
    expect(all.some((cmd) => cmd.name === "ultrathink")).toBe(true);
    expect(all.filter((cmd) => cmd.name === "plan")).toHaveLength(1);
    expect(all.find((cmd) => cmd.name === "review")).toMatchObject({
      source: "provider",
      inputHint: "[branch]",
    });

    const filtered = filterSlashCommands("/ul", []);
    expect(filtered.map((cmd) => cmd.name)).toEqual(["ultrathink", "default"]);
    expect(filterSlashCommands("/ultr", []).map((cmd) => cmd.name)).toEqual(["ultrathink"]);
  });
});
