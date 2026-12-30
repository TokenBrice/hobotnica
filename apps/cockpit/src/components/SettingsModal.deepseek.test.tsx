import type { WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { SettingsModal } from "./SettingsModal.tsx";
import {
  findButtonByText,
  makeSettings,
  makeSettingsProvider,
  setInputValue,
} from "../testUtils/settingsTestHelpers.ts";

describe("SettingsModal DeepSeek provider", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  afterEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  it("enables the DeepSeek instance and shows the dsh install hint", async () => {
    const settings = makeSettings();
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([]);
    useCockpitStore.setState({ settings, providers: [], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="deepseek"]')!;
    expect(card.querySelector('svg[data-provider-icon="deepseek"]')).not.toBeNull();
    expect(card.textContent).toContain("npm i -g @deepseek-ai/dsh");
    expect(card.querySelector('input[placeholder="dsh"]')).not.toBeNull();
    const usagePatch = card.querySelector<HTMLInputElement>(
      'input[aria-label="Enable DeepSeek usage patch plugin"]',
    )!;
    expect(usagePatch.checked).toBe(false);
    await act(async () => {
      findButtonByText(card, "Enable")!.click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "create",
        instanceId: "deepseek",
        instance: { driver: "deepseek", displayName: "DeepSeek", enabled: true },
      },
    });
  });

  it("writes DEEPSEEK_API_KEY as a sensitive environment entry alongside DeepSeek config", async () => {
    const instance = {
      driver: "deepseek",
      displayName: "DeepSeek",
      enabled: true,
      environment: [{ name: "DSH_LOG", value: "debug" }],
    };
    const config = { customModels: [{ slug: "deepseek-custom" }] };
    const provider = makeSettingsProvider({ instanceId: "deepseek", ...instance });
    const settings = makeSettings({ providerInstances: { deepseek: { ...instance, config } } });
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([provider]);
    useCockpitStore.setState({ settings, providers: [provider], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="deepseek"]')!;
    expect(card.textContent).not.toContain("npm i -g @deepseek-ai/dsh");
    expect(findButtonByText(card, "Remove key")).toBeNull();
    const field = (label: string) =>
      card.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    expect(field("DeepSeek API key").type).toBe("password");

    act(() => setInputValue(field("DeepSeek sessions per process"), "0"));
    await act(async () => findButtonByText(card, /^Save$/)!.click());
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("1-128");
    expect(updateSettings).not.toHaveBeenCalled();

    act(() => {
      setInputValue(field("DeepSeek API key"), " sk-test ");
      setInputValue(field("DeepSeek binary path"), " /opt/dsh/bin/dsh ");
      setInputValue(field("DeepSeek home directory"), "/srv/dsh-home");
      setInputValue(field("DeepSeek sessions per process"), "64");
      field("Enable DeepSeek usage patch plugin").click();
    });
    await act(async () => findButtonByText(card, /^Save$/)!.click());
    const call = updateSettings.mock.lastCall?.[0];
    expect(call).toEqual({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "deepseek",
        instanceId: "deepseek",
        instance: {
          ...instance,
          config: {
            ...config,
            binaryPath: "/opt/dsh/bin/dsh",
            dshHomePath: "/srv/dsh-home",
            maxSessionsPerProcess: 64,
            enableUsagePatchPlugin: true,
          },
          environment: [
            { name: "DSH_LOG", value: "debug" },
            { name: "DEEPSEEK_API_KEY", value: "sk-test", sensitive: true },
          ],
        },
      },
    });
    expect(JSON.stringify(call)).not.toContain("apiKey");
    expect(refreshProviders).toHaveBeenLastCalledWith({
      instanceId: "deepseek",
      fresh: true,
      refreshModels: true,
    });
  });

  it("keeps a saved redacted DeepSeek key on unrelated saves and removes it on request", async () => {
    const savedKey = { name: "DEEPSEEK_API_KEY", value: "", sensitive: true, valueRedacted: true };
    const instance = {
      driver: "deepseek",
      displayName: "DeepSeek Work",
      enabled: true,
      environment: [savedKey],
      config: { binaryPath: "dsh", enableUsagePatchPlugin: true },
    };
    const provider = makeSettingsProvider({ instanceId: "ds-work", driver: "deepseek" });
    const settings = makeSettings({ providerInstances: { "ds-work": instance } });
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([provider]);
    useCockpitStore.setState({ settings, providers: [provider], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="deepseek"]')!;
    const keyInput = card.querySelector<HTMLInputElement>('input[aria-label="DeepSeek API key"]')!;
    expect(keyInput.value).toBe("");
    expect(keyInput.placeholder).toContain("Saved");
    act(() =>
      card
        .querySelector<HTMLInputElement>('input[aria-label="Enable DeepSeek usage patch plugin"]')!
        .click(),
    );
    await act(async () => findButtonByText(card, /^Save$/)!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "deepseek",
        instanceId: "ds-work",
        instance: { ...instance, config: { binaryPath: "dsh" }, environment: [savedKey] },
      },
    });

    await act(async () => findButtonByText(card, "Remove key")!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "deepseek",
        instanceId: "ds-work",
        instance: { ...instance, environment: [] },
      },
    });
  });

  it("leaves an acpRegistry instance that owns id deepseek untouched on Save and Enable", async () => {
    const foreign = {
      driver: "acpRegistry",
      displayName: "Custom ACP",
      enabled: false,
      config: { source: "local", commandPath: "/opt/acp" },
      environment: [{ name: "ACP_TOKEN", value: "", sensitive: true, valueRedacted: true }],
    };
    const settings = makeSettings({ providerInstances: { deepseek: foreign } });
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([]);
    useCockpitStore.setState({ settings, providers: [], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="deepseek"]')!;
    const notice = card.querySelector('[data-deepseek-conflict="true"]');
    expect(notice?.textContent).toContain("acpRegistry");
    expect(card.textContent).not.toContain("npm i -g @deepseek-ai/dsh");
    const enable = findButtonByText(card, "Enable")!;
    const save = findButtonByText(card, /^Save$/)!;
    expect(enable.disabled).toBe(true);
    expect(save.disabled).toBe(true);

    act(() => {
      setInputValue(
        card.querySelector<HTMLInputElement>('input[aria-label="DeepSeek API key"]')!,
        "sk-new",
      );
    });
    await act(async () => {
      enable.click();
      card
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(refreshProviders).not.toHaveBeenCalled();
  });

  it("blocks DeepSeek Save, Enable, and Remove key until the settings snapshot loads", async () => {
    const updateSettings = vi.fn();
    const refreshProviders = vi.fn();
    useCockpitStore.setState({ settings: null, providers: [], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    let card = container.querySelector('[data-provider-card="deepseek"]')!;
    expect(findButtonByText(card, "Enable")!.disabled).toBe(true);
    expect(findButtonByText(card, /^Save$/)!.disabled).toBe(true);
    await act(async () => {
      findButtonByText(card, "Enable")!.click();
      card
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const provider = makeSettingsProvider({
      instanceId: "deepseek",
      driver: "deepseek",
      displayName: "DeepSeek",
    });
    act(() => useCockpitStore.setState({ providers: [provider] }));
    card = container.querySelector('[data-provider-card="deepseek"]')!;
    expect(findButtonByText(card, "Disable")!.disabled).toBe(true);
    await act(async () => {
      findButtonByText(card, "Disable")!.click();
      card
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(refreshProviders).not.toHaveBeenCalled();
  });

  it("rejects the literal redaction marker as a DeepSeek API key and keeps the saved key", async () => {
    const savedKey = { name: "DEEPSEEK_API_KEY", value: "", sensitive: true, valueRedacted: true };
    const instance = { driver: "deepseek", displayName: "DeepSeek", enabled: true };
    const provider = makeSettingsProvider({ instanceId: "deepseek", ...instance });
    const settings = makeSettings({
      providerInstances: { deepseek: { ...instance, environment: [savedKey] } },
    });
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([provider]);
    useCockpitStore.setState({ settings, providers: [provider], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="deepseek"]')!;
    const keyInput = card.querySelector<HTMLInputElement>('input[aria-label="DeepSeek API key"]')!;
    const sessions = card.querySelector<HTMLInputElement>(
      'input[aria-label="DeepSeek sessions per process"]',
    )!;
    act(() => setInputValue(keyInput, " \u2022\u2022\u2022\u2022\u2022\u2022 "));
    await act(async () => findButtonByText(card, /^Save$/)!.click());
    expect(updateSettings).not.toHaveBeenCalled();
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("actual API key");
    expect(keyInput.getAttribute("aria-invalid")).toBe("true");
    expect(sessions.getAttribute("aria-invalid")).toBeNull();

    act(() => setInputValue(keyInput, ""));
    await act(async () => findButtonByText(card, /^Save$/)!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "deepseek",
        instanceId: "deepseek",
        instance: { ...instance, config: {}, environment: [savedKey] },
      },
    });
  });

  it("validates DeepSeek sessions per process strictly and resets only an empty field", async () => {
    const instance = {
      driver: "deepseek",
      displayName: "DeepSeek",
      enabled: true,
      config: { maxSessionsPerProcess: 48 },
    };
    const provider = makeSettingsProvider({ instanceId: "deepseek", driver: "deepseek" });
    const settings = makeSettings({ providerInstances: { deepseek: instance } });
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([provider]);
    useCockpitStore.setState({ settings, providers: [provider], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="deepseek"]')!;
    const sessions = card.querySelector<HTMLInputElement>(
      'input[aria-label="DeepSeek sessions per process"]',
    )!;
    expect(sessions.value).toBe("48");
    for (const invalid of ["1e", "1.5", "129", "-4", "0x10"]) {
      act(() => setInputValue(sessions, invalid));
      await act(async () => findButtonByText(card, /^Save$/)!.click());
      expect(card.querySelector('[role="alert"]')?.textContent).toContain("1-128");
      expect(sessions.getAttribute("aria-invalid")).toBe("true");
      expect(sessions.value).toBe(invalid);
    }
    expect(updateSettings).not.toHaveBeenCalled();

    act(() => setInputValue(sessions, ""));
    expect(sessions.getAttribute("aria-invalid")).toBeNull();
    await act(async () => findButtonByText(card, /^Save$/)!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "deepseek",
        instanceId: "deepseek",
        instance: { ...instance, config: {}, environment: [] },
      },
    });

    updateSettings.mockRejectedValueOnce(new Error("network down"));
    act(() => setInputValue(sessions, "16"));
    await act(async () => findButtonByText(card, /^Save$/)!.click());
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("network down");
    expect(sessions.getAttribute("aria-invalid")).toBeNull();
  });

  it("removes the DeepSeek key without discarding unsaved field edits", async () => {
    const savedKey = { name: "DEEPSEEK_API_KEY", value: "", sensitive: true, valueRedacted: true };
    const instance = {
      driver: "deepseek",
      displayName: "DeepSeek",
      enabled: true,
      config: { binaryPath: "dsh" },
      environment: [savedKey],
    };
    const provider = makeSettingsProvider({ instanceId: "deepseek", driver: "deepseek" });
    const settings = makeSettings({ providerInstances: { deepseek: instance } });
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([provider]);
    useCockpitStore.setState({ settings, providers: [provider], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="deepseek"]')!;
    const field = (label: string) =>
      card.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    act(() => {
      setInputValue(field("DeepSeek API key"), "sk-unsaved");
      setInputValue(field("DeepSeek binary path"), "/opt/new/dsh");
      setInputValue(field("DeepSeek home directory"), "/srv/new-home");
      setInputValue(field("DeepSeek sessions per process"), "16");
      field("Enable DeepSeek usage patch plugin").click();
    });
    await act(async () => findButtonByText(card, "Remove key")!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "deepseek",
        instanceId: "deepseek",
        instance: { ...instance, environment: [] },
      },
    });
    expect(field("DeepSeek API key").value).toBe("");
    expect(field("DeepSeek binary path").value).toBe("/opt/new/dsh");
    expect(field("DeepSeek home directory").value).toBe("/srv/new-home");
    expect(field("DeepSeek sessions per process").value).toBe("16");
    expect(field("Enable DeepSeek usage patch plugin").checked).toBe(true);
  });

  it("serializes DeepSeek Save and Enable/Disable and locks inputs while a mutation is pending", async () => {
    const instance = {
      driver: "deepseek",
      displayName: "DeepSeek",
      enabled: true,
      config: { maxSessionsPerProcess: 48 },
    };
    const provider = makeSettingsProvider({ instanceId: "deepseek", ...instance });
    const settings = makeSettings({ providerInstances: { deepseek: instance } });
    let resolveUpdate: (value: WireServerSettings) => void = () => undefined;
    const updateSettings = vi.fn(
      () =>
        new Promise<WireServerSettings>((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    const refreshProviders = vi.fn().mockResolvedValue([provider]);
    useCockpitStore.setState({ settings, providers: [provider], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="deepseek"]')!;
    const toggle = () => findButtonByText(card, /^(Enable|Disable|\.\.\.)$/)!;
    const save = () => findButtonByText(card, /^(Save|Saving\.\.\.)$/)!;
    const inputs = () =>
      Array.from(card.querySelectorAll<HTMLInputElement>("form input")).map((input) => ({
        label: input.getAttribute("aria-label"),
        disabled: input.disabled,
      }));
    const submit = () =>
      card
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(inputs().every((input) => !input.disabled)).toBe(true);

    act(() =>
      setInputValue(
        card.querySelector<HTMLInputElement>('input[aria-label="DeepSeek sessions per process"]')!,
        "16",
      ),
    );
    await act(async () => save().click());
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(toggle().disabled).toBe(true);
    expect(save().disabled).toBe(true);
    expect(inputs()).toHaveLength(5);
    expect(inputs().every((input) => input.disabled)).toBe(true);
    await act(async () => {
      toggle().click();
      submit();
    });
    expect(updateSettings).toHaveBeenCalledTimes(1);
    await act(async () => resolveUpdate(settings));
    expect(toggle().disabled).toBe(false);
    expect(inputs().every((input) => !input.disabled)).toBe(true);

    await act(async () => toggle().click());
    expect(updateSettings).toHaveBeenCalledTimes(2);
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "deepseek",
        instanceId: "deepseek",
        instance: { ...instance, enabled: false },
      },
    });
    expect(save().disabled).toBe(true);
    expect(inputs().every((input) => input.disabled)).toBe(true);
    await act(async () => submit());
    expect(updateSettings).toHaveBeenCalledTimes(2);
    await act(async () => resolveUpdate(settings));
    expect(save().disabled).toBe(false);
  });

  it("keeps DeepSeek drafts owned by their instance when the card retargets", async () => {
    const settings = makeSettings();
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([]);
    useCockpitStore.setState({ settings, providers: [], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = () => container.querySelector('[data-provider-card="deepseek"]')!;
    const field = (label: string) =>
      card().querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    act(() => {
      setInputValue(field("DeepSeek API key"), "sk-draft-default");
      setInputValue(field("DeepSeek binary path"), "/opt/draft/dsh");
    });

    const work = {
      driver: "deepseek",
      displayName: "DeepSeek Work",
      enabled: true,
      config: { binaryPath: "/opt/work/dsh" },
    };
    act(() =>
      useCockpitStore.setState({
        settings: makeSettings({ providerInstances: { "ds-work": work } }),
        providers: [makeSettingsProvider({ instanceId: "ds-work", ...work })],
      }),
    );
    expect(field("DeepSeek API key").value).toBe("");
    expect(field("DeepSeek binary path").value).toBe("/opt/work/dsh");
    await act(async () => findButtonByText(card(), /^Save$/)!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "deepseek",
        instanceId: "ds-work",
        instance: { ...work, environment: [] },
      },
    });
    expect(JSON.stringify(updateSettings.mock.calls)).not.toContain("draft");
  });
});
