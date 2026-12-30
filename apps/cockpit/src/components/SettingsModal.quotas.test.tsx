import type { WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { createCockpitStore, useCockpitStore } from "../state/cockpitStore.ts";
import {
  makeProvider as fixtureMakeProvider,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import type { CockpitRpcClient } from "../wire/rpcClient.ts";
import { SettingsModal } from "./SettingsModal.tsx";
import {
  T0,
  makeSettings,
  makeSettingsProvider,
  sectionTab,
  setSelectValue,
} from "../testUtils/settingsTestHelpers.ts";

describe("SettingsModal quotas and failover", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  afterEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  it("ticks visible quota resets and skips hidden refreshes", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      vi.setSystemTime(Date.parse(T0));
      const getQuotaPools = vi.fn().mockResolvedValue([
        {
          driver: "codex",
          reportingAccounts: ["account"],
          windows: [
            {
              id: "week",
              label: "Weekly",
              remainingPercent: 42,
              nextResetAt: Date.parse(T0) + 150000,
            },
          ],
        },
      ]);
      useCockpitStore.setState({ settings: makeSettings(), providers: [], getQuotaPools });
      await act(async () =>
        root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />),
      );
      expect(getQuotaPools).not.toHaveBeenCalled();
      await act(async () => sectionTab(container, "Limits & routing").click());
      const reset = () => container.querySelector('[data-quota-reset="week"]')?.textContent;
      expect(reset()).toBe("↻ 2m");
      act(() => {
        vi.advanceTimersByTime(60000);
      });
      expect(reset()).toBe("↻ 1m");
      await act(async () => sectionTab(container, "Connections").click());
      await act(async () => useCockpitStore.setState({ providers: [] }));
      expect(getQuotaPools).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("edits quota preferences and 3-layer failover chain dropdowns without raw JSON", async () => {
    const codex = makeSettingsProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoning_effort",
                label: "Reasoning effort",
                role: "reasoning",
                type: "select",
                options: [
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
        { slug: "gpt-5.3-codex", name: "GPT-5.3 Codex", isCustom: false, capabilities: {} },
      ],
    });
    const claude = makeSettingsProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      models: [
        { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false, capabilities: {} },
      ],
    });
    let currentSettings = makeSettings();
    const getQuotaPools = vi.fn().mockResolvedValue([
      {
        driver: "codex",
        reportingAccounts: ["Usage report only"],
        windows: [{ id: "weekly", label: "Weekly", remainingPercent: 62, nextResetAt: null }],
      },
    ]);
    const updateSettings = vi.fn(
      async ({
        patch,
      }: Parameters<ReturnType<typeof useCockpitStore.getState>["updateSettings"]>[0]) => {
        currentSettings = { ...currentSettings, ...patch } as WireServerSettings;
        useCockpitStore.setState({ settings: currentSettings });
        return currentSettings;
      },
    );
    useCockpitStore.setState({
      providers: [codex, claude],
      settings: currentSettings,
      getQuotaPools,
      updateSettings,
    });
    await act(async () => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    // Connections opens first; quota routing waits behind its own sub-section.
    const limitsPanel = container.querySelector<HTMLElement>("#settings-section-limits")!;
    expect(limitsPanel.hidden).toBe(true);
    expect(sectionTab(container, "Limits & routing").textContent).toContain("Manual");
    expect(getQuotaPools).not.toHaveBeenCalled();
    await act(async () => sectionTab(container, "Limits & routing").click());
    expect(limitsPanel.hidden).toBe(false);
    expect(getQuotaPools).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLElement>("#settings-section-connections")!.hidden).toBe(
      true,
    );
    const quotasSection = container.querySelector<HTMLElement>(
      '[data-quotas-failover-section="true"]',
    )!;
    expect(limitsPanel.contains(quotasSection)).toBe(true);
    expect(quotasSection.textContent).toContain("Failover policy");
    expect(quotasSection.textContent).toContain("Failover chain");
    expect(quotasSection.textContent).toContain("Quota reports");
    expect(quotasSection.textContent).toContain("Usage report only");
    expect(container.querySelector('[aria-label="Weekly: 62% remaining"]')).not.toBeNull();
    expect(container.querySelectorAll("textarea")).toHaveLength(0);
    expect(
      Array.from(quotasSection.querySelectorAll("[data-failover-layer]")).map((layer) =>
        layer.getAttribute("data-state"),
      ),
    ).toEqual(["open", "locked", "locked"]);

    const provider1 = container.querySelector<HTMLSelectElement>(
      '[aria-label="Fallback 1 provider"]',
    )!;
    const provider2 = container.querySelector<HTMLSelectElement>(
      '[aria-label="Fallback 2 provider"]',
    )!;
    const provider3 = container.querySelector<HTMLSelectElement>(
      '[aria-label="Fallback 3 provider"]',
    )!;
    expect(provider1.disabled).toBe(false);
    expect(provider2.disabled).toBe(true);
    expect(provider3.disabled).toBe(true);

    await act(async () => {
      container.querySelector<HTMLButtonElement>("#quota-auto-resume")!.click();
    });
    expect(container.querySelector("#quota-snooze")).toBeNull();
    const mode = Array.from(container.querySelectorAll("select")).find(
      (select) => select.selectedOptions[0]?.textContent === "Manual only",
    )!;
    await act(async () => {
      setSelectValue(mode, "cross-provider");
    });

    await act(async () => {
      setSelectValue(provider1, "codex");
    });
    expect(provider2.disabled).toBe(false);
    await act(async () => setSelectValue(provider2, "codex"));
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {
        quotaFailoverChain: [
          { instanceId: "codex", model: "gpt-5.4" },
          { instanceId: "codex", model: "gpt-5.3-codex" },
        ],
      },
    });
    await act(async () => setSelectValue(provider3, "codex"));
    expect(currentSettings.quotaFailoverChain?.[2]).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
      options: [{ id: "reasoning_effort", value: "medium" }],
    });
    const effortOptions = (slot: number) =>
      Array.from(
        container.querySelectorAll<HTMLOptionElement>(
          `[aria-label="Fallback ${slot} Reasoning effort"] option`,
        ),
        (option) => [option.value, option.disabled],
      );
    expect(effortOptions(1)).toEqual([
      ["", false],
      ["medium", true],
      ["high", false],
    ]);
    expect(effortOptions(3)).toEqual([
      ["", true],
      ["medium", false],
      ["high", false],
    ]);
    await act(async () => setSelectValue(provider3, ""));
    await act(async () => setSelectValue(provider2, ""));
    const effort1 = container.querySelector<HTMLSelectElement>(
      '[aria-label="Fallback 1 Reasoning effort"]',
    )!;
    await act(async () => {
      setSelectValue(effort1, "high");
    });
    await act(async () => {
      setSelectValue(provider2, "claudeAgent");
    });
    expect(provider3.disabled).toBe(false);

    expect(updateSettings.mock.calls.map(([input]) => input.patch)).toEqual([
      { autoResumeLimitedThreads: true },
      { quotaFailoverMode: "cross-provider" },
      { quotaFailoverChain: [{ instanceId: "codex", model: "gpt-5.4" }] },
      {
        quotaFailoverChain: [
          { instanceId: "codex", model: "gpt-5.4" },
          { instanceId: "codex", model: "gpt-5.3-codex" },
        ],
      },
      {
        quotaFailoverChain: [
          { instanceId: "codex", model: "gpt-5.4" },
          { instanceId: "codex", model: "gpt-5.3-codex" },
          {
            instanceId: "codex",
            model: "gpt-5.4",
            options: [{ id: "reasoning_effort", value: "medium" }],
          },
        ],
      },
      {
        quotaFailoverChain: [
          { instanceId: "codex", model: "gpt-5.4" },
          { instanceId: "codex", model: "gpt-5.3-codex" },
        ],
      },
      { quotaFailoverChain: [{ instanceId: "codex", model: "gpt-5.4" }] },
      {
        quotaFailoverChain: [
          {
            instanceId: "codex",
            model: "gpt-5.4",
            options: [{ id: "reasoning_effort", value: "high" }],
          },
        ],
      },
      {
        quotaFailoverChain: [
          {
            instanceId: "codex",
            model: "gpt-5.4",
            options: [{ id: "reasoning_effort", value: "high" }],
          },
          { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
        ],
      },
    ]);

    const base = { instanceId: "codex", model: "gpt-5.4" };
    const fast = { id: "fast", value: true };
    act(() =>
      useCockpitStore.setState({
        settings: makeSettings({
          quotaFailoverChain: [
            { ...base, options: [fast] },
            { ...base, options: [{ id: "reasoning_effort", value: "medium" }, fast] },
            { ...base, options: [{ id: "reasoning_effort", value: "high" }] },
          ],
        }),
      }),
    );
    // Changing effort preserves fast mode, even when the other slot stores options in reverse.
    expect(effortOptions(1)).toEqual([
      ["", false],
      ["medium", true],
      ["high", false],
    ]);
  });
});

describe("model refresh diagnostics", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  it("shows per-instance refresh failures from the provider and the latest refresh response", () => {
    useCockpitStore.setState({
      providers: [
        fixtureMakeProvider({ modelRefreshError: "Catalog request timed out" }),
        fixtureMakeProvider({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          displayName: "Claude",
        }),
      ],
      modelRefreshErrors: { claudeAgent: "Model list unavailable" },
    });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    const codexNote = container.querySelector(
      '[data-provider-card="codex"] [data-model-refresh-error]',
    );
    const claudeNote = container.querySelector(
      '[data-provider-card="claude"] [data-model-refresh-error]',
    );
    expect(codexNote?.textContent).toBe("Model refresh failed: Catalog request timed out");
    expect(claudeNote?.textContent).toBe("Model refresh failed: Model list unavailable");
  });

  it("stores bulk refresh errors and clears a targeted instance on its next successful refresh", async () => {
    const callUnary = vi
      .fn()
      .mockResolvedValueOnce({
        providers: [],
        modelRefreshErrors: { codex: "boom", claudeAgent: "nope" },
      })
      .mockResolvedValueOnce({ providers: [] });
    const store = createCockpitStore({
      createRpcClient: () => ({ callUnary, close: vi.fn() }) as unknown as CockpitRpcClient,
    });
    try {
      await store.getState().refreshProviders({ fresh: true, refreshModels: true });
      expect(store.getState().modelRefreshErrors).toEqual({ codex: "boom", claudeAgent: "nope" });
      await store.getState().refreshProviders({ instanceId: "codex", refreshModels: true });
      expect(store.getState().modelRefreshErrors).toEqual({ claudeAgent: "nope" });
    } finally {
      store.getState().reset();
    }
  });
});
