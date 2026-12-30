import type { WireProviderStatus, WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { SettingsModal } from "./SettingsModal.tsx";
import {
  findButtonByText,
  makeServerConfigState,
  makeSettings,
  makeSettingsProvider,
  setInputValue,
} from "../testUtils/settingsTestHelpers.ts";

describe("SettingsModal GLM command configuration", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  afterEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  it("saves custom GLM commandPath via updateSettings and refreshes provider without glm-acp-agent --help", async () => {
    const glm = makeSettingsProvider({
      instanceId: "glm-acp",
      driver: "acpRegistry",
      displayName: "GLM",
      status: "warning",
      auth: { status: "unauthenticated" },
      models: [],
    });
    const settings = makeSettings();
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([glm]);

    useCockpitStore.setState({
      providers: [glm],
      settings,
      serverConfig: makeServerConfigState(settings, [glm]),
      updateSettings,
      refreshProviders,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const glmCard = container.querySelector('[data-provider-card="glm"]')!;
    expect(glmCard).not.toBeNull();
    expect(glmCard.textContent).toContain(
      "Paste Z_AI_API_KEY above, or set Z_AI_API_KEY (or ZAI_API_KEY) in the Hobotnica systemd user environment.",
    );
    expect(container.textContent).not.toContain("glm-acp-agent --help");

    const pathInput = glmCard.querySelector<HTMLInputElement>(
      'input[aria-label="GLM executable path"]',
    )!;
    expect(pathInput.value).toBe("/opt/bin/glm-acp-agent");

    act(() => {
      setInputValue(pathInput, "/usr/local/bin/glm-acp-agent");
    });

    const saveBtn = findButtonByText(glmCard, "Save & Test")!;
    await act(async () => {
      saveBtn.click();
    });

    expect(updateSettings).toHaveBeenCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "acpRegistry",
        instanceId: "glm-acp",
        instance: {
          driver: "acpRegistry",
          displayName: "GLM",
          enabled: true,
          config: {
            source: "local",
            commandPath: "/usr/local/bin/glm-acp-agent",
            commandArgs: ["--stdio"],
          },
        },
      },
    });
    expect(refreshProviders).toHaveBeenCalledWith({
      instanceId: "glm-acp",
      fresh: true,
      refreshModels: true,
    });
  });

  it("preserves GLM commandArgs with spaces when only commandPath changes and quote-parses edited args", async () => {
    const glm = makeSettingsProvider({
      instanceId: "glm-acp",
      driver: "acpRegistry",
      displayName: "GLM",
      status: "ready",
      auth: { status: "authenticated" },
    });
    const settings = makeSettings({
      providerInstances: {
        "glm-acp": {
          driver: "acpRegistry",
          displayName: "GLM",
          enabled: true,
          config: {
            source: "local",
            commandPath: "/opt/bin/glm-acp-agent",
            commandArgs: ["--config", "/tmp/profile one"],
          },
        },
      },
    });
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([glm]);

    useCockpitStore.setState({
      providers: [glm],
      settings,
      serverConfig: makeServerConfigState(settings, [glm]),
      updateSettings,
      refreshProviders,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const glmCard = container.querySelector('[data-provider-card="glm"]')!;
    const pathInput = glmCard.querySelector<HTMLInputElement>(
      'input[aria-label="GLM executable path"]',
    )!;
    const argsInput = glmCard.querySelector<HTMLInputElement>(
      'input[aria-label="GLM extra args"]',
    )!;
    expect(argsInput.value).toBe('--config "/tmp/profile one"');

    // Editing ONLY commandPath preserves original commandArgs verbatim.
    act(() => {
      setInputValue(pathInput, "/usr/local/bin/glm");
    });
    await act(async () => {
      findButtonByText(glmCard, "Save & Test")!.click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerInstanceMutation: expect.objectContaining({
          instance: expect.objectContaining({
            config: expect.objectContaining({
              commandPath: "/usr/local/bin/glm",
              commandArgs: ["--config", "/tmp/profile one"],
            }),
          }),
        }),
      }),
    );

    // Editing args parses both double-quoted and single-quoted arguments cleanly.
    act(() => {
      setInputValue(argsInput, `--config "/tmp/profile two" --tag 'team alpha' --stdio`);
    });
    await act(async () => {
      findButtonByText(glmCard, "Save & Test")!.click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerInstanceMutation: expect.objectContaining({
          instance: expect.objectContaining({
            config: expect.objectContaining({
              commandArgs: ["--config", "/tmp/profile two", "--tag", "team alpha", "--stdio"],
            }),
          }),
        }),
      }),
    );
  });
});

describe("GLM provider settings", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  const renderProviders = (
    instances: WireServerSettings["providerInstances"],
    providers: ReadonlyArray<WireProviderStatus>,
    refreshed: ReadonlyArray<WireProviderStatus> = providers,
  ) => {
    const settings = makeSettings({ providerInstances: instances });
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue(refreshed);
    useCockpitStore.setState({
      providers: [...providers],
      settings,
      serverConfig: makeServerConfigState(settings, [...providers]),
      updateSettings,
      refreshProviders,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    return { updateSettings, refreshProviders };
  };
  const glmProvider = (overrides: Partial<WireProviderStatus> = {}) =>
    makeSettingsProvider({
      instanceId: "glm-acp",
      driver: "acpRegistry",
      displayName: "GLM",
      status: "ready",
      ...overrides,
    });
  const field = <T extends HTMLElement = HTMLInputElement>(card: Element, label: string) =>
    card.querySelector<T>(`[aria-label="${label}"]`)!;
  const submit = (card: Element) =>
    act(async () => {
      findButtonByText(card, "Save & Test")!.click();
    });

  it("saves the key, limits, and concurrency without touching other settings", async () => {
    const instance = {
      driver: "acpRegistry",
      displayName: "GLM",
      enabled: false,
      config: {
        source: "registry",
        agentId: "glm-acp-agent",
        commandPath: "/opt/bin/glm-acp-agent",
        customModels: [{ slug: "glm-custom" }],
      },
      environment: [
        { name: "HTTPS_PROXY", value: "http://proxy.internal:3128" },
        { name: "ZAI_API_KEY", value: "legacy-key", sensitive: true },
      ],
    };
    const { updateSettings } = renderProviders({ "glm-acp": instance }, [
      glmProvider({ enabled: false }),
    ]);
    const card = container.querySelector('[data-provider-card="glm"]')!;
    expect(field(card, "GLM API key").type).toBe("password");
    expect(findButtonByText(card, "Remove key")).not.toBeNull();
    expect(card.querySelector('[aria-label="GLM endpoint"]')).toBeNull();
    expect(field(card, "GLM extra args").placeholder).toBe("--max-turns 250");

    act(() => setInputValue(field(card, "GLM max output tokens"), "512"));
    await submit(card);
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("1024-262144");
    act(() => setInputValue(field(card, "GLM max output tokens"), "65536"));
    act(() => setInputValue(field(card, "GLM API key"), "\u2022\u2022\u2022\u2022"));
    await submit(card);
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("actual API key");
    expect(updateSettings).not.toHaveBeenCalled();

    act(() => {
      setInputValue(field(card, "GLM API key"), " zai-new-key ");
      setInputValue(field(card, "GLM max turns per prompt"), "250");
      setInputValue(field(card, "GLM max concurrent subagents"), "6");
    });
    await submit(card);
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "acpRegistry",
        instanceId: "glm-acp",
        instance: {
          ...instance,
          config: { ...instance.config, maxConcurrentDelegatedSessions: 6 },
          environment: [
            { name: "HTTPS_PROXY", value: "http://proxy.internal:3128" },
            { name: "Z_AI_API_KEY", value: "zai-new-key", sensitive: true },
            { name: "ACP_GLM_MAX_TOKENS", value: "65536" },
            { name: "ACP_GLM_MAX_TURNS", value: "250" },
          ],
        },
      },
    });
    // The instance is disabled, so the save must not claim a live provider check.
    expect(card.querySelector('[role="status"]')?.textContent).toBe(
      "Settings saved (provider is disabled; live check skipped).",
    );
  });

  it("validates only edited fields and keeps hand-edited values and the redacted key alias", async () => {
    const aliasKey = { name: "ZAI_API_KEY", value: "", sensitive: true, valueRedacted: true };
    const instance = {
      driver: "acpRegistry",
      displayName: "GLM",
      enabled: true,
      config: { source: "local", commandPath: "glm-acp-agent" },
      environment: [
        { name: "Z_AI_API_KEY", value: "" },
        aliasKey,
        { name: "ACP_GLM_MAX_TOKENS", value: "512" },
        { name: "acp_glm_max_turns", value: "7" },
      ],
    };
    const { updateSettings } = renderProviders({ "glm-acp": instance }, [glmProvider()]);
    const card = container.querySelector('[data-provider-card="glm"]')!;
    // An empty Z_AI_API_KEY ahead of a saved alias still offers removal.
    expect(findButtonByText(card, "Remove key")).not.toBeNull();

    expect(field(card, "GLM max turns per prompt").value).toBe("");
    act(() => {
      setInputValue(field(card, "GLM max output tokens"), "65536");
      setInputValue(field(card, "GLM max turns per prompt"), "250");
    });
    await submit(card);
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "acpRegistry",
        instanceId: "glm-acp",
        instance: {
          ...instance,
          environment: [
            { name: "Z_AI_API_KEY", value: "" },
            aliasKey,
            { name: "acp_glm_max_turns", value: "7" },
            { name: "ACP_GLM_MAX_TOKENS", value: "65536" },
            { name: "ACP_GLM_MAX_TURNS", value: "250" },
          ],
        },
      },
    });
    expect(card.querySelector('[role="status"]')?.textContent).toBe(
      "Configuration saved and provider check started.",
    );

    act(() => setInputValue(field(card, "GLM API key"), "zai-new-key"));
    await submit(card);
    expect(updateSettings).toHaveBeenCalledTimes(2);
    const saved = updateSettings.mock.lastCall?.[0].providerInstanceMutation.instance;
    expect(saved.environment).toEqual([
      { name: "ACP_GLM_MAX_TOKENS", value: "512" },
      { name: "acp_glm_max_turns", value: "7" },
      { name: "Z_AI_API_KEY", value: "zai-new-key", sensitive: true },
    ]);
    expect(field(card, "GLM API key").value).toBe("");
  });

  it("keeps a registry-sourced GLM instance on the registry when its path is untouched", async () => {
    const instance = {
      driver: "acpRegistry",
      displayName: "GLM",
      enabled: true,
      config: { source: "registry", agentId: "glm-acp-agent", commandPath: "" },
    };
    const { updateSettings } = renderProviders({ "glm-acp": instance }, [glmProvider()]);
    const card = container.querySelector('[data-provider-card="glm"]')!;
    expect(field(card, "GLM executable path").value).toBe("");
    act(() => setInputValue(field(card, "GLM max concurrent subagents"), "6"));
    await submit(card);
    expect(updateSettings.mock.lastCall?.[0].providerInstanceMutation.instance.config).toEqual({
      ...instance.config,
      maxConcurrentDelegatedSessions: 6,
    });
  });

  it("shows a provider warning and a failed refresh without a green banner", async () => {
    const instance = {
      driver: "acpRegistry",
      displayName: "GLM",
      enabled: true,
      config: { source: "local", commandPath: "glm-acp-agent" },
    };
    const { refreshProviders } = renderProviders(
      { "glm-acp": instance },
      [glmProvider()],
      [glmProvider({ status: "warning", message: "Could not list GLM models." })],
    );
    const card = container.querySelector('[data-provider-card="glm"]')!;
    act(() => setInputValue(field(card, "GLM max turns per prompt"), "250"));
    await submit(card);
    const warning = card.querySelector('[data-feedback-kind="warning"]');
    expect(warning?.textContent).toBe("Saved, with provider warning: Could not list GLM models.");

    refreshProviders.mockRejectedValueOnce(new Error("socket closed"));
    act(() => setInputValue(field(card, "GLM API key"), "zai-new-key"));
    await submit(card);
    expect(card.querySelector('[role="alert"]')?.textContent).toBe(
      "Settings saved, but refreshing the provider failed: socket closed",
    );
    // The key was persisted, so its draft is cleared even though the refresh failed.
    expect(field(card, "GLM API key").value).toBe("");
  });

  it("reads saved limits, clears them, and removes a redacted key", async () => {
    const savedKey = { name: "Z_AI_API_KEY", value: "", sensitive: true, valueRedacted: true };
    const instance = {
      driver: "acpRegistry",
      displayName: "GLM",
      enabled: true,
      config: { commandPath: "glm-acp-agent", maxConcurrentDelegatedSessions: 5 },
      environment: [savedKey, { name: "ACP_GLM_MAX_TOKENS", value: "32768" }],
    };
    const { updateSettings } = renderProviders({ "glm-acp": instance }, [glmProvider()]);
    const card = container.querySelector('[data-provider-card="glm"]')!;
    expect(field(card, "GLM API key").placeholder).toContain("Saved");
    expect(card.textContent).not.toContain("Paste Z_AI_API_KEY above");
    expect(field(card, "GLM max output tokens").value).toBe("32768");
    expect(field(card, "GLM max concurrent subagents").value).toBe("5");

    act(() => {
      setInputValue(field(card, "GLM max output tokens"), "");
      setInputValue(field(card, "GLM max concurrent subagents"), "");
    });
    await submit(card);
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "acpRegistry",
        instanceId: "glm-acp",
        instance: {
          ...instance,
          config: { source: "local", commandPath: "glm-acp-agent" },
          environment: [savedKey],
        },
      },
    });

    await act(async () => findButtonByText(card, "Remove key")!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "acpRegistry",
        instanceId: "glm-acp",
        instance: { ...instance, environment: instance.environment.slice(1) },
      },
    });
  });

  it("reports a provider that still fails after saving instead of a green banner", async () => {
    const { updateSettings } = renderProviders(
      {
        "glm-acp": {
          driver: "acpRegistry",
          displayName: "GLM",
          enabled: true,
          config: { source: "local", commandPath: "glm-acp-agent" },
        },
      },
      [glmProvider()],
      [glmProvider({ status: "error", unavailableReason: "Z.AI rejected the API key (401)." })],
    );
    const card = container.querySelector('[data-provider-card="glm"]')!;
    act(() => setInputValue(field(card, "GLM API key"), "zai-bad-key"));
    await submit(card);
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(card.querySelector('[role="status"]')).toBeNull();
    expect(card.querySelector('[role="alert"]')?.textContent).toBe(
      "Saved, but the provider check failed: Z.AI rejected the API key (401).",
    );
  });

  it("blocks GLM Save and Enable while another driver owns glm-acp", async () => {
    const foreign = {
      driver: "codex",
      displayName: "Codex Work",
      enabled: false,
      config: {},
    };
    const { updateSettings } = renderProviders({ "glm-acp": foreign }, []);
    const card = container.querySelector('[data-provider-card="glm"]')!;
    expect(card.querySelector('[data-glm-conflict="true"]')?.textContent).toContain("codex");
    const enable = findButtonByText(card, "Enable")!;
    expect(enable.disabled).toBe(true);
    expect(findButtonByText(card, "Save & Test")!.disabled).toBe(true);
    await act(async () => {
      enable.click();
      card
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("enables a saved GLM instance by upserting it with its settings", async () => {
    const instance = {
      driver: "acpRegistry",
      displayName: "GLM Work",
      enabled: false,
      config: { source: "local", commandPath: "/opt/glm/bin/glm" },
      environment: [{ name: "ACP_GLM_MAX_TURNS", value: "250" }],
    };
    const { updateSettings } = renderProviders({ "glm-acp": instance }, []);
    const card = container.querySelector('[data-provider-card="glm"]')!;
    await act(async () => findButtonByText(card, "Enable")!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "acpRegistry",
        instanceId: "glm-acp",
        instance: { ...instance, enabled: true },
      },
    });
  });

  it("gives a second GLM instance its own controls but not other ACP Registry agents", () => {
    const instances = {
      "glm-acp": {
        driver: "acpRegistry",
        displayName: "GLM",
        enabled: true,
        config: { source: "local", commandPath: "glm-acp-agent" },
      },
      "glm-secondary": {
        driver: "acpRegistry",
        displayName: "GLM Secondary",
        enabled: true,
        config: { source: "local", commandPath: "/opt/glm/bin/glm" },
        environment: [{ name: "ACP_GLM_MAX_TOKENS", value: "98304" }],
      },
      devin: {
        driver: "acpRegistry",
        displayName: "Devin",
        enabled: true,
        config: { source: "registry", agentId: "devin" },
      },
    };
    renderProviders(instances, [
      glmProvider(),
      glmProvider({ instanceId: "glm-secondary", displayName: "GLM Secondary" }),
      glmProvider({ instanceId: "devin", displayName: "Devin" }),
    ]);
    const second = container.querySelector('[data-provider-card="glm-secondary"]')!;
    expect(field(second, "GLM max output tokens").value).toBe("98304");
    expect(second.querySelector('[data-provider-icon="glm"]')).not.toBeNull();
    const devin = container.querySelector('[data-provider-card="devin"]')!;
    expect(devin.querySelector('[aria-label="GLM API key"]')).toBeNull();
    expect(devin.querySelector('[data-provider-icon="glm"]')).toBeNull();
  });

  it.each(["opencode-glm", "glm-acp"])(
    "never offers a GLM key to an unrelated executable named by instance ID %s",
    (instanceId) => {
      renderProviders(
        {
          [instanceId]: {
            driver: "acpRegistry",
            config: { source: "registry", agentId: "glm-acp-agent", commandPath: "opencode" },
          },
        },
        [glmProvider({ instanceId, displayName: "OpenCode" })],
      );
      const card = container.querySelector(`[data-provider-card="${instanceId}"]`)!;
      expect(card.textContent).toContain("OpenCode");
      expect(card.querySelector('[aria-label="GLM API key"]')).toBeNull();
      const canonical = container.querySelector('[data-provider-card="glm"]')!;
      expect(canonical.textContent).not.toContain("OpenCode");
      if (instanceId === "glm-acp")
        expect(findButtonByText(canonical, "Enable")!.disabled).toBe(true);
    },
  );

  it("rejects a non-GLM executable even without a saved or entered API key", async () => {
    const { updateSettings, refreshProviders } = renderProviders(
      { "glm-acp": { driver: "acpRegistry", config: { commandPath: "glm" } } },
      [glmProvider()],
    );
    const card = container.querySelector('[data-provider-card="glm"]')!;
    const path = field(card, "GLM executable path");
    act(() => setInputValue(path, "/usr/local/bin/custom-glm-acp"));
    await submit(card);
    expect(updateSettings).not.toHaveBeenCalled();
    expect(refreshProviders).not.toHaveBeenCalled();
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("glm-acp-agent");
    act(() => setInputValue(path, "/usr/local/bin/glm"));
    await submit(card);
    expect(updateSettings).toHaveBeenCalledTimes(1);
  });

  it("rejects a non-GLM executable when saving a key and keeps other forms dirty independently", async () => {
    const { updateSettings } = renderProviders(
      { "glm-acp": { driver: "acpRegistry", config: { commandPath: "glm" } } },
      [glmProvider()],
    );
    const card = container.querySelector('[data-provider-card="glm"]')!;
    const key = field(card, "GLM API key");
    const path = field(card, "GLM executable path");
    const other = field(container, "DeepSeek API key");
    act(() => {
      setInputValue(key, "new-key");
      setInputValue(path, "other");
      setInputValue(other, "draft");
    });
    await submit(card);
    expect(updateSettings).not.toHaveBeenCalled();
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("glm-acp-agent");
    act(() => {
      setInputValue(key, "");
      setInputValue(path, "glm");
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(true);
    act(() => container.querySelector<HTMLButtonElement>("#settings-tab-general")!.click());
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    act(() => findButtonByText(container, "Keep editing")!.click());
    expect(other.value).toBe("draft");
    act(() => setInputValue(other, ""));
    expect(useCockpitStore.getState().settingsDirty).toBe(false);
  });

  it("never gives GLM controls to another agent whose name mentions GLM", () => {
    renderProviders(
      {
        opencode: {
          driver: "acpRegistry",
          displayName: "OpenCode (GLM)",
          enabled: true,
          config: { source: "local", commandPath: "opencode" },
        },
      },
      [glmProvider({ instanceId: "opencode", displayName: "OpenCode (GLM)" })],
    );
    const opencode = container.querySelector('[data-provider-card="opencode"]')!;
    expect(opencode).not.toBeNull();
    expect(opencode.querySelector('[aria-label="GLM API key"]')).toBeNull();
  });
});
