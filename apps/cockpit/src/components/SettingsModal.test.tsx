import type {
  WireProviderAuthState,
  WireProviderStatus,
  WireServerConfig,
  WireServerSettings,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, StrictMode, useState } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { resolvePreferredEditor } from "../state/cockpitHelpers.ts";
import {
  useCockpitStore,
  type SettingsModalTab,
  createCockpitStore,
} from "../state/cockpitStore.ts";
import {
  applyServerConfigEvent,
  createInitialServerConfigState,
  type ServerConfigState,
} from "../state/serverConfigReducer.ts";
import {
  clearProviderSettingsTarget,
  requestProviderSettings,
  requestGridSettings,
} from "./providerSettingsTarget.ts";
import { AntigravityAuthControls } from "./ProviderInstanceConfigForm.tsx";
import { RemoveProjectConfirm } from "./RemoveProjectConfirm.tsx";
import { SettingsModal } from "./SettingsModal.tsx";
import { SaveRosterDialog } from "./SaveRosterDialog.tsx";
import type { CockpitRpcClient } from "../wire/rpcClient.ts";
import {
  flushMicrotasks,
  makeProvider,
  makeProvider as fixtureMakeProvider,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";

const T0 = "2026-11-27T12:00:00.000Z";

function makeSettingsProvider(overrides: Partial<WireProviderStatus>): WireProviderStatus {
  return makeProvider({
    auth: { status: "authenticated", email: "dev@example.com" },
    checkedAt: T0,
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    ...overrides,
  });
}

function makeSettings(overrides: Partial<WireServerSettings> = {}): WireServerSettings {
  return {
    favorites: [],
    providerModelPreferences: {},
    worktreeCleanup: null,
    storageCleanup: {
      worktreeKeepWhen: "uncommitted-changes",
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    },
    worktreesDirectory: "/home/dev/.hobotnica/worktrees",
    previousWorktreesDirectories: [],
    responseStreamingMode: "turn",
    enableProviderUpdateChecks: true,
    continueThreadsAfterServerUpdate: true,
    keepAwakeWhileAgentsWork: false,
    enableAgentBrowserAccess: false,
    projectAgentBrowserAccessOverrides: {},
    defaultAutoPull: false,
    defaultProjectScripts: [],
    projectScriptOverrides: {},
    projectAutoPullOverrides: {},
    defaultModelSelection: { instanceId: "codex", model: "gpt-5.4" },
    fallbackModelSelection: null,
    quotaFailoverMode: "manual",
    quotaFailoverChain: [],
    defaultRuntimeMode: "auto",
    projectSettingsOverrides: {},
    projectSettingsFolded: false,
    sidebarAutoSettleAfterDays: 7,
    compactIdleThreads: false,
    autoResumeLimitedThreads: false,
    sidebarAutoSettleKeepPullRequests: true,
    sidebarAutoSettleOnMerge: true,
    backgroundActivity: {
      schemaVersion: 1,
      profile: "balanced",
      overrides: {},
    },
    automaticGitFetchInterval: 300_000,
    providerHealthRefreshInterval: 300_000,
    backgroundActivityProfile: "balanced",
    environmentIcon: null,
    defaultThreadEnvMode: "local",
    newWorktreesStartFromOrigin: true,
    worktreeSubmodules: null,
    addProjectBaseDirectory: "/home/dev/git",
    textGenerationModelSelection: { instanceId: "codex", model: "gpt-5.4" },
    threadTitleInstructions: "",
    branchNamingMode: "semantic",
    branchNamePrefix: "",
    branchNameInstructions: "",
    removeAgentCreditsOnMerge: false,
    sourceControlWritingStyle: "conventional_commits",
    sourceControlWriterModelSelection: null,
    providerInstances: {
      "glm-acp": {
        driver: "acpRegistry",
        displayName: "GLM",
        enabled: true,
        config: {
          source: "local",
          commandPath: "/opt/bin/glm-acp-agent",
          commandArgs: ["--stdio"],
        },
      },
    },
    observability: {
      otlpTracesUrl: "",
      otlpMetricsUrl: "",
      otlpLogsUrl: "",
    },
    sourceControlHosts: {},
    textGenerators: {},
    ...overrides,
  };
}

function makeServerConfig(
  settings: WireServerSettings,
  providers: ReadonlyArray<WireProviderStatus>,
  overrides: Partial<WireServerConfig> = {},
): WireServerConfig {
  return {
    environment: {
      environmentId: "env-local",
      label: "Local",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.1.0",
      capabilities: {},
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "hobotnica_session_13873",
    },
    cwd: "/home/dev/git/hobotnica",
    settingsPath: "/home/dev/.hobotnica/userdata/settings.json",
    providers,
    availableEditors: ["vscode", "file-manager"],
    observability: {
      logsDirectoryPath: "/home/dev/.hobotnica/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings,
    newProjectsRoot: "/home/dev/projects",
    ...overrides,
  };
}

const FORCE_REMOVE_WARNING =
  "All threads in this project (including archived and older threads) will be deleted and any running work will stop. Your project folder on disk is kept (clean thread worktrees may be cleaned up if worktree cleanup on delete is enabled).";

function makeServerConfigState(
  settings: WireServerSettings,
  providers: ReadonlyArray<WireProviderStatus>,
  overrides: Partial<WireServerConfig> = {},
): ServerConfigState {
  const config = makeServerConfig(settings, providers, overrides);
  return applyServerConfigEvent(createInitialServerConfigState(), {
    version: 1,
    type: "snapshot",
    config,
  });
}

function makeTelemetryEntry(
  overrides: Partial<WireSubagentTelemetryEntry>,
): WireSubagentTelemetryEntry {
  return {
    key: "sub-1",
    subagentId: "sub-1",
    owningThreadId: "thread-1",
    parentThreadId: "thread-1",
    childThreadId: "child-1",
    origin: "app_owned",
    waveId: null,
    role: "worker",
    title: "Worker 1",
    providerDriver: "codex",
    providerInstanceId: "codex",
    model: "gpt-5.4",
    nativeSessionId: null,
    cwd: "/home/dev/git/hobotnica",
    projectName: "hobotnica",
    phase: "thinking",
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    workingSet: [],
    planProgress: null,
    tokenUsage: null,
    pendingActions: [],
    startedAtMs: 1_000,
    updatedAtMs: 2_000,
    completedAtMs: null,
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function findButtonByText(root: ParentNode, text: string | RegExp): HTMLButtonElement | null {
  const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>("button"));
  return (
    buttons.find((button) => {
      const content = button.textContent?.trim() ?? "";
      return typeof text === "string" ? content.includes(text) : text.test(content);
    }) ?? null
  );
}

function primarySettingsTabs(root: ParentNode): HTMLButtonElement[] {
  return Array.from(
    root.querySelectorAll<HTMLButtonElement>(
      '[role="tablist"][aria-label="Settings tabs"] [role="tab"]',
    ),
  );
}

function sectionTab(root: ParentNode, label: string): HTMLButtonElement {
  const tab = Array.from(
    root.querySelectorAll<HTMLButtonElement>(
      '[role="tablist"]:not([aria-label="Settings tabs"]) [role="tab"]',
    ),
  ).find((candidate) => candidate.textContent?.includes(label));
  if (tab === undefined) throw new Error(`missing settings section tab ${label}`);
  return tab;
}

/** Selects a General or Providers sub-section and returns its now-visible panel. */
function openSection(root: HTMLElement, label: string): HTMLElement {
  const tab = sectionTab(root, label);
  act(() => {
    tab.click();
  });
  const panel = root.querySelector<HTMLElement>(`#${tab.getAttribute("aria-controls")}`)!;
  expect(tab.getAttribute("aria-selected")).toBe("true");
  expect(panel.hidden).toBe(false);
  return panel;
}

describe("SettingsModal", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  afterEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  function voiceSettings() {
    const local = { baseUrl: "http://127.0.0.1:8000", model: "Systran/faster-whisper-small" };
    return makeSettings({
      voice: {
        enabled: false,
        deviceId: null,
        externalDictationBridgeEnabled: false,
        shortcut: {
          code: "KeyV",
          key: "v",
          altKey: true,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
        },
        shortcutMode: "auto",
        customWords: [],
        cleanup: { enabled: false, consentedAt: null, modelSelection: null, correctionCue: "" },
        language: "auto",
        maxDurationMs: 300_000,
        local,
      },
    });
  }

  it("records a physical shortcut, warns on collisions and keeps Escape inside Voice", async () => {
    const settings = voiceSettings();
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const onClose = vi.fn();
    useCockpitStore.setState({
      settings,
      updateSettings,
      getVoiceStatus: vi.fn().mockResolvedValue(null),
    });
    act(() =>
      root.render(<SettingsModal open tab="voice" onTabChange={vi.fn()} onClose={onClose} />),
    );
    await act(() => vi.dynamicImportSettled());
    const group = container.querySelector("#settings-group-voice-shortcut")!;
    const record = () => act(() => findButtonByText(group, "Record shortcut")!.click());
    const press = (key: string, code: string, ctrlKey = false) => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, code, ctrlKey, cancelable: true }));
    };
    record();
    act(() => press("Control", "ControlLeft", true));
    expect(group.textContent).toContain("Press a key...");
    act(() => press("Escape", "Escape"));
    expect(onClose).not.toHaveBeenCalled();
    expect(updateSettings).not.toHaveBeenCalled();
    for (const [key, code] of [
      ["a", "KeyA"],
      [" ", "Space"],
      ["Tab", "Tab"],
      ["Enter", "Enter"],
    ] as const) {
      record();
      act(() => press(key, code));
      expect(group.querySelector('[role="alert"]')).not.toBeNull();
      expect(updateSettings).not.toHaveBeenCalled();
      act(() => findButtonByText(group, "Cancel")!.click());
    }
    record();
    act(() => press("Enter", "Enter", true));
    expect(group.textContent).toContain("Steer, Interrupt");
    expect(updateSettings).not.toHaveBeenCalled();
    await act(async () => findButtonByText(group, "Use shortcut anyway")!.click());
    expect(updateSettings).toHaveBeenCalledWith({
      patch: { voice: { shortcut: expect.objectContaining({ code: "Enter", ctrlKey: true }) } },
    });
    record();
    await act(async () => press("F24", "F24"));
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {
        voice: {
          shortcut: {
            code: "F24",
            key: "F24",
            altKey: false,
            shiftKey: false,
            metaKey: false,
            ctrlKey: false,
          },
        },
      },
    });
    const shortcut = {
      code: "KeyS",
      key: "s",
      ctrlKey: true,
      altKey: false,
      metaKey: false,
      shiftKey: false,
    };
    act(() =>
      useCockpitStore.setState({
        settings: { ...settings, voice: { ...settings.voice!, shortcut } },
      }),
    );
    expect(group.querySelector('[data-tone="warn"]')?.textContent).toContain("Open Settings");
    await act(async () => setSelectValue(group.querySelector("select")!, "hold"));
    expect(updateSettings).toHaveBeenLastCalledWith({ patch: { voice: { shortcutMode: "hold" } } });
    await act(async () => findButtonByText(group, "Clear")!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({ patch: { voice: { shortcut: null } } });
    await act(async () => findButtonByText(group, "Reset")!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: { voice: { shortcut: settings.voice!.shortcut } },
    });
  });

  it("bounds dictionary aliases, normalizes Cyrillic and requires a pinned model before consent", async () => {
    const settings = voiceSettings();
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const providers = [
      makeSettingsProvider({ instanceId: "codex", enabled: true }),
      makeSettingsProvider({
        instanceId: "excluded",
        enabled: true,
        supportsTextGeneration: false,
      }),
    ];
    useCockpitStore.setState({
      settings,
      providers,
      updateSettings,
      getVoiceStatus: vi.fn().mockResolvedValue(null),
    });
    act(() =>
      root.render(<SettingsModal open tab="voice" onTabChange={vi.fn()} onClose={vi.fn()} />),
    );
    await act(() => vi.dynamicImportSettled());
    const dictionary = container.querySelector("#settings-group-voice-dictionary")!;
    const [word, aliases] = dictionary.querySelectorAll("input");
    act(() => {
      setInputValue(word!, "  И\u0306 ");
      setInputValue(aliases!, "1,2,3,4,5,6,7,8,9");
    });
    const add = findButtonByText(dictionary, "Add")!;
    expect(add.disabled).toBe(true);
    act(() => setInputValue(aliases!, "и краткое, и, "));
    await act(async () => add.click());
    const customWords = [{ term: "Й", aliases: ["и краткое", "и"] }];
    expect(updateSettings).toHaveBeenLastCalledWith({ patch: { voice: { customWords } } });
    const group = container.querySelector("#settings-group-voice-cleanup")!;
    const toggle = group.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.disabled).toBe(true);
    const models = group.querySelector("select")!;
    expect(models.options).toHaveLength(2);
    await act(async () => setSelectValue(models, models.options[1]!.value));
    const modelSelection = { instanceId: "codex", model: "gpt-5.4" };
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: { voice: { cleanup: { modelSelection, enabled: false, consentedAt: null } } },
    });
    const voice = {
      ...settings.voice!,
      customWords,
      cleanup: { ...settings.voice!.cleanup, modelSelection },
    };
    act(() => useCockpitStore.setState({ settings: { ...settings, voice } }));
    await act(async () => findButtonByText(dictionary, "Remove")!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({ patch: { voice: { customWords: [] } } });
    await act(async () => toggle.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: { voice: { cleanup: { enabled: true, consentedAt: expect.any(String) } } },
    });
    act(() =>
      useCockpitStore.setState({
        settings: {
          ...settings,
          voice: { ...voice, cleanup: { ...voice.cleanup, enabled: true, consentedAt: T0 } },
        },
      }),
    );
    await act(async () => findButtonByText(group, "Revoke consent")!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: { voice: { cleanup: { enabled: false, consentedAt: null } } },
    });
  });

  it("probes local capture, validates speech settings and controls the independent dictation bridge in Voice", async () => {
    const settings = voiceSettings();
    const local = settings.voice!.local;
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const status = {
      platformSupported: true,
      pwRecordAvailable: true,
      pipewireSocketPresent: true,
      activeCaptureId: null,
      devices: [{ id: "mic0", label: "USB mic" }],
      issues: [],
    };
    const getVoiceStatus = vi
      .fn()
      .mockResolvedValue(status)
      .mockResolvedValueOnce({
        ...status,
        pwRecordAvailable: false,
        issues: [{ code: "pw_record_missing", message: "Install pw-record" }],
      });
    const testVoiceEndpoint = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, latencyMs: 21 })
      .mockResolvedValueOnce({ ok: false, latencyMs: 0, detail: "Service refused connection" });
    useCockpitStore.setState({ settings, updateSettings, getVoiceStatus, testVoiceEndpoint });
    act(() => {
      root.render(<SettingsModal open tab="voice" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    await act(() => vi.dynamicImportSettled());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Install pw-record");
    await act(async () => findButtonByText(container, "Refresh")!.click());
    expect(getVoiceStatus).toHaveBeenCalledTimes(2);
    expect(container.querySelector("#settings-group-voice .stg-stamp")?.textContent).toBe("Ready");
    await act(async () =>
      container.querySelector<HTMLButtonElement>("#settings-voice-enabled")!.click(),
    );
    expect(updateSettings).toHaveBeenLastCalledWith({ patch: { voice: { enabled: true } } });
    const input = container.querySelector<HTMLSelectElement>('select[aria-hidden="true"]')!;
    expect(input.textContent).toContain("USB mic");
    await act(async () => setSelectValue(input, "mic0"));
    expect(updateSettings).toHaveBeenLastCalledWith({ patch: { voice: { deviceId: "mic0" } } });
    const probe = findButtonByText(container, "Test connection")!;
    await act(async () => probe.click());
    expect(testVoiceEndpoint).toHaveBeenCalledWith(local);
    expect(container.textContent).toContain("OK · 21 ms");
    const url = container.querySelector<HTMLInputElement>("#settings-voice-url")!;
    const save = findButtonByText(container, /^Save$/)!;
    for (const invalid of [
      "https://example.com",
      "http://127.1",
      "http://localhost@elsewhere",
      "http://localhost?a=1",
      "http://localhost/#",
      "file://localhost",
    ]) {
      act(() => setInputValue(url, invalid));
      expect(probe.disabled).toBe(true);
      expect(save.disabled).toBe(true);
      expect(url.getAttribute("aria-invalid")).toBe("true");
      expect(container.textContent).not.toContain("OK · 21 ms");
    }
    const custom = { baseUrl: "http://[::1]:8888/stt", model: "local-model" };
    act(() => {
      setInputValue(url, custom.baseUrl);
      setInputValue(
        container.querySelector<HTMLInputElement>("#settings-voice-model")!,
        custom.model,
      );
    });
    await act(async () => probe.click());
    expect(testVoiceEndpoint).toHaveBeenLastCalledWith(custom);
    expect(container.textContent).toContain("Service refused connection");
    await act(async () => save.click());
    expect(updateSettings).toHaveBeenLastCalledWith({ patch: { voice: { local: custom } } });

    const dictation = container.querySelector<HTMLButtonElement>("#settings-external-dictation")!;
    expect(dictation.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).not.toContain("dictation-bridge-token");
    await act(async () => dictation.click());
    const voice = { externalDictationBridgeEnabled: true };
    expect(updateSettings).toHaveBeenLastCalledWith({ patch: { voice } });
    act(() => {
      useCockpitStore.setState({
        settings: { ...settings, voice: { ...settings.voice!, ...voice } },
      });
    });
    expect(dictation.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("POST /api/integrations/dictation/draft");
    expect(container.textContent).toContain(
      "$HOBOTNICA_HOME/userdata/secrets/dictation-bridge-token",
    );
  });

  it("guards voice endpoint and correction edits independently", async () => {
    const settings = voiceSettings();
    useCockpitStore.setState({ settings, getVoiceStatus: vi.fn().mockResolvedValue(null) });
    act(() =>
      root.render(<SettingsModal open tab="voice" onTabChange={vi.fn()} onClose={vi.fn()} />),
    );
    await act(() => vi.dynamicImportSettled());
    const cue = container.querySelector<HTMLInputElement>("#settings-voice-cue")!;
    const url = container.querySelector<HTMLInputElement>("#settings-voice-url")!;
    act(() => {
      setInputValue(cue, "actually");
      setInputValue(url, "http://localhost:8765");
    });
    act(() => setInputValue(cue, ""));
    expect(useCockpitStore.getState().settingsDirty).toBe(true);
    act(() => {
      setInputValue(cue, "instead");
      setInputValue(url, settings.voice!.local.baseUrl);
    });
    act(() => useCockpitStore.getState().closeSettingsModal());
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    act(() => setInputValue(cue, ""));
    expect(useCockpitStore.getState().settingsDirty).toBe(false);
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

  it("renders all 4 tabs, switches cleanly, and subscribes/unsubscribes Antigravity auth on tab switch and close", () => {
    const codex = makeSettingsProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
    });
    const claude = makeSettingsProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      auth: { status: "unauthenticated" },
      status: "warning",
    });
    const antigravity = makeSettingsProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      auth: { status: "unauthenticated" },
      status: "warning",
      models: [],
    });
    const glm = makeSettingsProvider({
      instanceId: "glm-acp",
      driver: "acpRegistry",
      displayName: "GLM",
      auth: { status: "unauthenticated" },
      status: "warning",
      models: [],
    });
    const providers = [codex, claude, antigravity, glm];
    const settings = makeSettings();
    const subscribeProviderAuth = vi.fn();
    const unsubscribeProviderAuth = vi.fn();

    useCockpitStore.setState({
      providers,
      settings,
      serverConfig: makeServerConfigState(settings, providers),
      subscribeProviderAuth,
      unsubscribeProviderAuth,
    });

    function Harness() {
      const [open, setOpen] = useState(true);
      const [tab, setTab] = useState<SettingsModalTab>("providers");
      return (
        <SettingsModal open={open} tab={tab} onTabChange={setTab} onClose={() => setOpen(false)} />
      );
    }

    act(() => {
      root.render(<Harness />);
    });

    expect(container.querySelector("[data-provider-readiness]")?.textContent).toBe("1/6 ready");
    expect(subscribeProviderAuth).toHaveBeenCalledWith("antigravity");
    expect(unsubscribeProviderAuth).not.toHaveBeenCalled();

    // Switch to General tab -> unsubscribes Antigravity auth
    const generalTab = findButtonByText(container, "General")!;
    act(() => {
      generalTab.click();
    });
    expect(unsubscribeProviderAuth).toHaveBeenCalledWith("antigravity");
    expect(container.textContent).toContain("Default permissions");

    // Switch to Keybindings tab
    const keybindingsTab = findButtonByText(container, "Keybindings")!;
    act(() => {
      keybindingsTab.click();
    });
    expect(container.textContent).toContain("Ctrl+E");
    expect(container.textContent).toContain("Ctrl+G");
    expect(container.textContent).toContain("Ctrl+Shift+G");
    expect(container.textContent).toContain("Ctrl+Shift+4");
    expect(container.textContent).toContain("Ctrl+Shift+S");
    expect(container.textContent).not.toContain("KeyK");
    expect(container.textContent).not.toContain("Digit1");
    expect(container.textContent).not.toContain("event.code");

    // ClaudeVille Bridge is folded into General -> Integrations (4 tabs total).
    expect(findButtonByText(container, "ClaudeVille Bridge")).toBeNull();
    expect(primarySettingsTabs(container)).toHaveLength(5);
    act(() => {
      findButtonByText(container, "General")!.click();
    });
    const integrationsPanel = openSection(container, "Integrations");
    expect(integrationsPanel.querySelector("#settings-integrations")).not.toBeNull();
    expect(container.textContent).toContain("Loopback default (127.0.0.1:4000)");
    expect(container.textContent).toContain("hobotnica-telemetry.v1");
    expect(container.textContent).toContain("hobotnica-desktop");
    expect(container.textContent).toContain("chrome-127.0.0.1__-Hobotnica");

    // Switch back to Providers -> re-subscribes
    const providersTab = findButtonByText(container, "Providers & Auth")!;
    act(() => {
      providersTab.click();
    });
    expect(subscribeProviderAuth).toHaveBeenCalledTimes(2);

    // Close -> unsubscribes again
    const closeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close settings"]',
    )!;
    act(() => {
      closeBtn.click();
    });
    expect(unsubscribeProviderAuth).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("renders Antigravity 3-part status, agy CLI import, Google OAuth code-paste, Cancel, Sign out, and never renders agy auth login", async () => {
    const antigravity = makeSettingsProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      installed: true,
      version: "0.9.4",
      status: "warning",
      auth: { status: "unauthenticated", label: "Not signed in" },
      models: [],
    });
    const providers = [antigravity];
    const settings = makeSettings();

    const startProviderAuth = vi.fn().mockResolvedValue({
      instanceId: "antigravity",
      phase: "starting",
      flowId: "flow-agy-1",
      authorizationUrl: null,
      expiresAt: null,
      message: "Starting sign-in",
    } satisfies WireProviderAuthState);
    const respondProviderAuth = vi.fn().mockResolvedValue({
      instanceId: "antigravity",
      phase: "verifying",
      flowId: "flow-agy-1",
      authorizationUrl: null,
      expiresAt: null,
      message: "Verifying sign-in",
    } satisfies WireProviderAuthState);
    const cancelProviderAuth = vi.fn().mockResolvedValue({
      instanceId: "antigravity",
      phase: "cancelled",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: "Cancelled",
    } satisfies WireProviderAuthState);
    const logoutProviderAuth = vi.fn().mockResolvedValue({
      instanceId: "antigravity",
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: "Signed out",
    } satisfies WireProviderAuthState);
    const openExternal = vi.fn().mockResolvedValue(undefined);

    useCockpitStore.setState({
      providers,
      settings,
      serverConfig: makeServerConfigState(settings, providers),
      providerAuthByInstanceId: {
        antigravity: {
          instanceId: "antigravity",
          phase: "idle",
          flowId: null,
          authorizationUrl: null,
          expiresAt: null,
          message: null,
          methods: [
            { id: "oauth-personal", name: "Sign in with Google", description: null, type: "agent" },
            {
              id: "agy-cli-import",
              name: "Use agy CLI sign-in",
              description: "Import local CLI sign-in",
              type: "agent",
              accountEmail: "dev@example.com",
            },
          ],
        },
      },
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
      startProviderAuth,
      respondProviderAuth,
      cancelProviderAuth,
      logoutProviderAuth,
      openExternal,
    });

    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="gemini"]')!;
    expect(card).not.toBeNull();
    // 3-part status labels and values
    expect(card.textContent).toContain("Binary");
    expect(card.textContent).toContain("Installed");
    expect(card.textContent).toContain("Account");
    expect(card.textContent).toContain("Unauthenticated");
    expect(card.textContent).toContain("Models");
    expect(card.textContent).toContain("0 models");
    // NEVER renders bogus agy auth login command
    expect(container.textContent).not.toContain("agy auth login");

    // 1-click agy CLI import button shows accountEmail and calls startProviderAuth
    const importBtn = findButtonByText(card, "Use agy CLI sign-in")!;
    expect(importBtn).not.toBeNull();
    expect(importBtn.textContent).toContain("dev@example.com");

    await act(async () => {
      importBtn.click();
    });
    expect(startProviderAuth).toHaveBeenCalledWith({
      instanceId: "antigravity",
      methodId: "agy-cli-import",
    });

    // Google sign-in button triggers oauth-personal
    const googleBtn = findButtonByText(card, "Sign in with Google")!;
    await act(async () => {
      googleBtn.click();
    });
    expect(startProviderAuth).toHaveBeenCalledWith({
      instanceId: "antigravity",
      methodId: "oauth-personal",
    });

    // Transition to waiting state with code-paste interaction
    act(() => {
      useCockpitStore.setState({
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "waiting",
            flowId: "flow-google-42",
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
            expiresAt: T0,
            message: "Open the Google sign-in link, then paste the code.",
            interaction: {
              type: "credentials",
              id: "flow-google-42",
              fields: [{ name: "code", label: "Code from the Antigravity page", secret: false }],
            },
          },
        },
      });
    });

    const openLinkBtn = findButtonByText(card, "Open Google sign-in")!;
    expect(openLinkBtn).not.toBeNull();
    await act(async () => {
      openLinkBtn.click();
    });
    expect(openExternal).toHaveBeenCalledWith(
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
    );

    const codeInput = card.querySelector<HTMLInputElement>(
      'input[aria-label="Antigravity authorization code"]',
    )!;
    act(() => {
      setInputValue(codeInput, "4/0A-sample-code");
    });

    const submitBtn = findButtonByText(card, "Submit code")!;
    await act(async () => {
      submitBtn.click();
    });
    expect(respondProviderAuth).toHaveBeenCalledWith({
      instanceId: "antigravity",
      flowId: "flow-google-42",
      interactionId: "flow-google-42",
      response: {
        type: "credentials",
        values: { code: "4/0A-sample-code" },
      },
    });

    // Cancel during waiting
    const cancelBtn = findButtonByText(card, "Cancel")!;
    await act(async () => {
      cancelBtn.click();
    });
    expect(cancelProviderAuth).toHaveBeenCalledWith({
      instanceId: "antigravity",
      flowId: "flow-google-42",
    });

    // Authenticated state shows Sign out (and zero-models catalog warning when 0 models)
    act(() => {
      useCockpitStore.setState({
        providers: [
          makeSettingsProvider({
            instanceId: "antigravity",
            driver: "antigravity",
            displayName: "Antigravity",
            status: "warning",
            auth: { status: "authenticated", email: "dev@example.com" },
            models: [],
          }),
        ],
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "succeeded",
            flowId: null,
            authorizationUrl: null,
            expiresAt: null,
            message: "Signed in.",
          },
        },
      });
    });

    expect(card.textContent).toContain("Catalog empty");
    const signOutBtn = findButtonByText(card, "Sign out")!;
    expect(signOutBtn).not.toBeNull();
    await act(async () => {
      signOutBtn.click();
    });
    expect(logoutProviderAuth).toHaveBeenCalledWith("antigravity");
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

  it("turns a missing provider CLI into calm install/PATH guidance and keeps installed, auth-needed, custom-path, and real error states intact", () => {
    const codex = makeSettingsProvider({ version: null });
    const claude = makeSettingsProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "Claude Agent CLI (`claude`) was not found on PATH.",
      models: [],
    });
    const antigravity = makeSettingsProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      status: "warning",
      auth: { status: "unauthenticated" },
      message: "Sign in to Antigravity to load models.",
      models: [],
    });
    const glm = makeSettingsProvider({
      instanceId: "glm-acp",
      driver: "acpRegistry",
      displayName: "GLM",
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "Local ACP executable is not available on this environment's PATH.",
      models: [],
    });
    const broken = makeSettingsProvider({
      instanceId: "custom-acp",
      driver: "acpRegistry",
      displayName: "Custom ACP",
      status: "error",
      message: "ACP handshake failed.",
    });
    const providers = [codex, claude, antigravity, glm, broken];
    const baseSettings = makeSettings();
    const settings = makeSettings({
      providerInstances: {
        ...baseSettings.providerInstances,
        codex: { driver: "codex", enabled: true, config: { binaryPath: "/opt/codex/bin/codex" } },
      },
    });

    useCockpitStore.setState({
      providers,
      settings,
      serverConfig: makeServerConfigState(settings, providers),
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = (key: string) => container.querySelector(`[data-provider-card="${key}"]`)!;
    const chip = (key: string) => card(key).querySelector<HTMLElement>("[data-provider-status]")!;
    const diagnostic = (key: string) =>
      card(key).querySelector<HTMLParagraphElement>("[data-provider-diagnostic]");

    expect(container.textContent).not.toContain("Missing");

    const claudeCard = card("claude");
    expect(chip("claude").textContent).toBe("Not installed");
    expect(chip("claude").dataset.tone).toBe("warn");
    expect(claudeCard.getAttribute("data-tone")).toBe("warn");
    expect(claudeCard.textContent).toContain("Not found");
    expect(claudeCard.textContent).not.toContain("claude /login");
    const claudeHint = diagnostic("claude")!;
    expect(claudeHint.dataset.tone).toBe("info");
    expect(claudeHint.dataset.strong).toBeUndefined();
    expect(claudeHint.textContent).toBe(
      "Claude Agent CLI (`claude`) was not found on PATH. Install claude or add it to PATH, then refresh.",
    );
    expect(claudeHint.querySelector("code")?.textContent).toBe("claude");
    expect(claudeHint.querySelector("[data-provider-install-hint]")).not.toBeNull();

    const glmHint = diagnostic("glm")!;
    expect(chip("glm").textContent).toBe("Not installed");
    expect(glmHint.textContent).toContain(
      "Check that /opt/bin/glm-acp-agent exists and is executable, then Save & Test.",
    );

    const codexCard = card("codex");
    expect(chip("codex").textContent).toBe("Ready");
    expect(codexCard.textContent).toContain("Installed");
    expect(codexCard.textContent).toContain("/opt/codex/bin/codex");
    expect(diagnostic("codex")).toBeNull();

    const antigravityCard = card("gemini");
    expect(chip("gemini").textContent).toBe("Warning");
    expect(antigravityCard.textContent).toContain("Installed");
    expect(antigravityCard.textContent).toContain("Unauthenticated");
    expect(diagnostic("gemini")!.textContent).toBe("Sign in to Antigravity to load models.");

    expect(chip("custom-acp").textContent).toBe("Error");
    const brokenDiagnostic = diagnostic("custom-acp")!;
    expect(brokenDiagnostic.dataset.tone).toBe("fail");
    expect(brokenDiagnostic.textContent).toBe("ACP handshake failed.");
  });

  it("keeps unrelated not-installed errors red without CLI advice and treats Windows custom paths as paths", () => {
    const codex = makeSettingsProvider({
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message:
        "Could not start Codex CLI (`C:\\Tools\\codex.exe`). Make sure the configured executable exists and can be run.",
      models: [],
    });
    const unknownAgent = makeSettingsProvider({
      instanceId: "registry-unknown",
      driver: "acpRegistry",
      displayName: "Unknown Agent",
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "ACP Registry does not contain agent 'ghost-agent'.",
      models: [],
    });
    const unsupportedPlatform = makeSettingsProvider({
      instanceId: "registry-unsupported",
      driver: "acpRegistry",
      displayName: "Unsupported Agent",
      installed: false,
      version: "1.0.0",
      status: "error",
      auth: { status: "unknown" },
      message: "ACP Registry agent 'arm-only' has no compatible distribution for this environment.",
      models: [],
    });
    const providers = [codex, unknownAgent, unsupportedPlatform];
    const baseSettings = makeSettings();
    const settings = makeSettings({
      providerInstances: {
        ...baseSettings.providerInstances,
        codex: { driver: "codex", enabled: true, config: { binaryPath: "C:\\Tools\\codex.exe" } },
      },
    });

    useCockpitStore.setState({
      providers,
      settings,
      serverConfig: makeServerConfigState(settings, providers),
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = (key: string) => container.querySelector(`[data-provider-card="${key}"]`)!;
    const chip = (key: string) => card(key).querySelector<HTMLElement>("[data-provider-status]")!;
    const diagnostic = (key: string) =>
      card(key).querySelector<HTMLParagraphElement>("[data-provider-diagnostic]")!;

    expect(chip("codex").textContent).toBe("Not installed");
    expect(chip("codex").dataset.tone).toBe("warn");
    expect(diagnostic("codex").textContent).toContain(
      "can be run. Check that C:\\Tools\\codex.exe exists and is executable, then refresh.",
    );
    expect(diagnostic("codex").textContent).not.toContain("add it to PATH");

    for (const [key, message] of [
      ["registry-unknown", "ACP Registry does not contain agent 'ghost-agent'."],
      [
        "registry-unsupported",
        "ACP Registry agent 'arm-only' has no compatible distribution for this environment.",
      ],
    ] as const) {
      expect(chip(key).textContent).toBe("Error");
      expect(chip(key).dataset.tone).toBe("fail");
      expect(diagnostic(key).dataset.tone).toBe("fail");
      expect(diagnostic(key).textContent).toBe(message);
      expect(card(key).textContent).not.toContain("Not installed");
      expect(card(key).textContent).not.toContain("PATH");
    }
  });

  it("updates defaultRuntimeMode and toggles showRawDelegationTools in the General tab", async () => {
    const codex = makeSettingsProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
    });
    const settings = makeSettings({ defaultRuntimeMode: "auto" });
    const updateSettings = vi
      .fn()
      .mockImplementation(async (input: { readonly patch: Partial<WireServerSettings> }) => {
        const merged = { ...settings, ...input.patch };
        useCockpitStore.setState({ settings: merged });
        return merged;
      });
    const setShowRawDelegationTools = vi.fn((show: boolean) => {
      useCockpitStore.setState((state) => ({
        uiPrefs: { ...state.uiPrefs, showRawDelegationTools: show },
      }));
    });
    const setToolGroupingMode = vi.fn((mode: "off" | "routine" | "turns") => {
      useCockpitStore.setState((state) => ({
        toolGroupingMode: mode,
        uiPrefs: {
          ...state.uiPrefs,
          toolGroupingMode: mode,
        },
      }));
    });

    useCockpitStore.setState({
      providers: [codex],
      settings,
      serverConfig: makeServerConfigState(settings, [codex]),
      uiPrefs: {
        showRawDelegationTools: false,
        toolGroupingMode: "turns",
      },
      toolGroupingMode: "turns",
      updateSettings,
      setShowRawDelegationTools,
      setToolGroupingMode,
    });

    act(() => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const permissionsSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Default permissions"]',
    )!;
    expect(permissionsSelect.value).toBe("auto");

    await act(async () => {
      setSelectValue(permissionsSelect, "full-access");
    });

    expect(updateSettings).toHaveBeenCalledWith({
      patch: { defaultRuntimeMode: "full-access" },
    });

    const groupingGroup = container.querySelector<HTMLElement>(
      '[role="group"][aria-label="Tool grouping"]',
    )!;
    expect(groupingGroup).not.toBeNull();
    const routineBtn = Array.from(groupingGroup.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("Routine tools"),
    )!;
    expect(routineBtn).toBeDefined();
    act(() => {
      routineBtn.click();
    });
    expect(setToolGroupingMode).toHaveBeenCalledWith("routine");

    const rawSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"]#settings-raw-delegation-tools',
    )!;
    expect(rawSwitch).not.toBeNull();
    expect(rawSwitch.getAttribute("aria-checked")).toBe("false");

    act(() => {
      rawSwitch.click();
    });
    expect(setShowRawDelegationTools).toHaveBeenCalledWith(true);
  });

  it("tests ClaudeVille Bridge connection, counts only non-provider-native telemetry, shows live portrait status badge, toggles portraits, and displays fixed token path", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ available: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ available: true, assetVersion: "v42" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ available: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const focusInClaudeVille = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: "focused", detail: "Window raised" })
      .mockResolvedValueOnce({ ok: false, status: "unreachable" });

    useCockpitStore.setState({
      subagentTelemetryByKey: {
        "sub-1": makeTelemetryEntry({ key: "sub-1", origin: "app_owned" }),
        "sub-2": makeTelemetryEntry({ key: "sub-2", origin: "provider_native" }),
        "sub-3": makeTelemetryEntry({ key: "sub-3", origin: "app_owned" }),
      },
      focusInClaudeVille,
    });

    await act(async () => {
      root.render(<SettingsModal open tab="bridge" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    await flushMicrotasks();

    // The legacy "bridge" deep link lands on General with the Integrations section.
    expect(container.querySelector("#settings-tab-general")?.getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(container.querySelector("#settings-integrations")).not.toBeNull();

    expect(container.textContent).toContain("Loopback default (127.0.0.1:4000)");
    expect(container.textContent).toContain("hobotnica-telemetry.v1");
    expect(container.textContent).toContain("hobotnica-desktop");
    expect(container.textContent).toContain("chrome-127.0.0.1__-Hobotnica");
    expect(container.textContent).toContain(
      "$HOBOTNICA_HOME/userdata/secrets/claudeville-bridge-token",
    );
    expect(container.textContent).toContain("2");
    expect(container.textContent).toContain("3 total tracked");

    const statusBadge = container.querySelector<HTMLElement>("[data-claudeville-status]")!;
    expect(statusBadge).not.toBeNull();
    expect(statusBadge.getAttribute("role")).toBe("status");
    expect(statusBadge.getAttribute("data-claudeville-status")).toBe("unavailable");
    expect(statusBadge.textContent).toContain("Portraits: Unavailable");

    const portraitsSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"]#settings-claudeville-portraits',
    )!;
    expect(portraitsSwitch).not.toBeNull();
    expect(portraitsSwitch.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("Show ClaudeVille agent portraits");
    expect(container.textContent).toContain(
      "Display pixel-art ClaudeVille villager portraits in the navigation rail, fleet, waves, and inspector when ClaudeVille is running on loopback.",
    );

    act(() => {
      portraitsSwitch.click();
    });
    expect(useCockpitStore.getState().uiPrefs.showClaudeVillePortraits).toBe(false);
    expect(portraitsSwitch.getAttribute("aria-checked")).toBe("false");

    act(() => {
      portraitsSwitch.click();
    });
    expect(useCockpitStore.getState().uiPrefs.showClaudeVillePortraits).toBe(true);
    expect(portraitsSwitch.getAttribute("aria-checked")).toBe("true");

    const testBtn = findButtonByText(container, "Test Connection / Focus ClaudeVille")!;
    await act(async () => {
      testBtn.click();
    });
    await flushMicrotasks();
    expect(focusInClaudeVille).toHaveBeenCalledWith({});
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenNthCalledWith(2, "/api/claudeville/status?force=1", {
      credentials: "same-origin",
    });
    expect(container.textContent).toContain("Connected / Focused");
    expect(statusBadge.getAttribute("data-claudeville-status")).toBe("available");
    expect(statusBadge.textContent).toContain("Portraits: Available");
    expect(statusBadge.textContent).toContain("v42");
    expect(statusBadge.getAttribute("title")).toContain("v42");

    await act(async () => {
      testBtn.click();
    });
    await flushMicrotasks();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy).toHaveBeenNthCalledWith(3, "/api/claudeville/status?force=1", {
      credentials: "same-origin",
    });
    expect(container.textContent).toContain(
      "Offline / Unreachable: start ClaudeVille on 127.0.0.1:4000",
    );
    expect(statusBadge.getAttribute("data-claudeville-status")).toBe("unavailable");
    expect(statusBadge.textContent).toContain("Portraits: Unavailable");

    const navBar = container.querySelector<HTMLElement>('nav[aria-label="Settings sections"]')!;
    expect(navBar.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe(
      "vertical",
    );
    const tabPanel = container.querySelector<HTMLElement>('[role="tabpanel"]')!;
    expect(tabPanel.className).toContain("overflow-x-hidden");
    expect(tabPanel.className).toContain("overflow-y-auto");
  });

  it("handles Antigravity starting/verifying/failed states, openExternal fallback, Codex/Claude login chips, and custom providers", async () => {
    const codex = makeSettingsProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      auth: { status: "unauthenticated" },
      status: "warning",
    });
    const claude = makeSettingsProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      auth: { status: "unauthenticated" },
      status: "warning",
    });
    const antigravity = makeSettingsProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      auth: { status: "unauthenticated" },
      status: "warning",
      models: [],
    });
    const custom = makeSettingsProvider({
      instanceId: "custom-acp",
      driver: "acpRegistry",
      displayName: "Custom ACP",
      status: "ready",
    });
    const providers = [codex, claude, antigravity, custom];
    const settings = makeSettings();
    const openExternal = vi.fn().mockRejectedValue(new Error("RPC openExternal unavailable"));
    const windowOpenSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const refreshProviders = vi.fn().mockResolvedValue(providers);

    useCockpitStore.setState({
      providers,
      settings,
      serverConfig: makeServerConfigState(settings, providers),
      providerAuthByInstanceId: {
        antigravity: {
          instanceId: "antigravity",
          phase: "starting",
          flowId: "flow-1",
          authorizationUrl: null,
          expiresAt: null,
          message: "Starting Google sign-in.",
        },
      },
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
      openExternal,
      refreshProviders,
    });

    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    expect(container.querySelector("[data-provider-readiness]")?.textContent).toBe("1/7 ready");
    expect(container.textContent).toContain("codex login");
    expect(container.textContent).toContain("claude /login");
    expect(container.textContent).toContain("Additional providers");
    expect(container.textContent).toContain("Custom ACP");
    expect(container.textContent).toContain("Connecting to Antigravity...");

    act(() => {
      useCockpitStore.setState({
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "verifying",
            flowId: "flow-1",
            authorizationUrl: null,
            expiresAt: null,
            message: "Checking access",
          },
        },
      });
    });
    expect(container.textContent).toContain("Verifying sign-in & loading models...");

    act(() => {
      useCockpitStore.setState({
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "waiting",
            flowId: "flow-1",
            authorizationUrl: "https://accounts.google.com/o/oauth2/fallback",
            expiresAt: null,
            message: null,
          },
        },
      });
    });
    const openLinkBtn = findButtonByText(container, "Open Google sign-in")!;
    await act(async () => {
      openLinkBtn.click();
    });
    expect(openExternal).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/fallback");
    expect(windowOpenSpy).toHaveBeenCalledWith(
      "https://accounts.google.com/o/oauth2/fallback",
      "_blank",
      "noopener,noreferrer",
    );

    act(() => {
      useCockpitStore.setState({
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "failed",
            flowId: null,
            authorizationUrl: null,
            expiresAt: null,
            message: "OAuth code rejected.",
          },
        },
      });
    });
    expect(container.textContent).toContain("OAuth code rejected.");

    const refreshAllBtn = findButtonByText(container, "Refresh All")!;
    await act(async () => {
      refreshAllBtn.click();
    });
    expect(refreshProviders).toHaveBeenCalledWith({ fresh: true, refreshModels: true });
  });

  it("opens settings.json in editor and keeps the keybindings tab read-only", async () => {
    const settings = makeSettings();
    const openInEditor = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({
      providers: [],
      settings,
      serverConfig: makeServerConfigState(settings, []),
      openInEditor,
    });

    act(() => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const openSettingsBtn = findButtonByText(container, "Open settings.json in editor")!;
    await act(async () => {
      openSettingsBtn.click();
    });
    expect(openInEditor).toHaveBeenCalledWith({
      editor: "vscode",
      cwd: "/home/dev/.hobotnica/userdata/settings.json",
    });

    act(() => {
      root.render(<SettingsModal open tab="keybindings" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    expect(container.querySelector("table")).not.toBeNull();
    expect(container.textContent).not.toContain("keybindings.json");
  });

  it("closes on capture-phase Escape without bubbling and restores focus to the previously focused element", () => {
    const triggerButton = document.createElement("button");
    triggerButton.textContent = "Open Settings Trigger";
    document.body.appendChild(triggerButton);

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Launch
          </button>
          <SettingsModal
            open={open}
            tab="general"
            onTabChange={vi.fn()}
            onClose={() => setOpen(false)}
          />
        </>
      );
    }

    try {
      act(() => {
        root.render(<Harness />);
      });

      triggerButton.focus();
      expect(document.activeElement).toBe(triggerButton);

      const launchBtn = findButtonByText(container, "Launch")!;
      // Open modal while triggerButton holds focus by simulating external open (e.g. Ctrl+,)
      act(() => {
        launchBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

      const dialog = container.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(document.activeElement).toBe(dialog);

      const bubbleSpy = vi.fn();
      window.addEventListener("keydown", bubbleSpy);
      try {
        act(() => {
          window.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
          );
        });
        expect(container.querySelector('[role="dialog"]')).toBeNull();
        expect(bubbleSpy).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(triggerButton);
      } finally {
        window.removeEventListener("keydown", bubbleSpy);
      }
    } finally {
      triggerButton.remove();
    }
  });

  it("opens remote Google sign-in once via window.open without calling openExternal, rejects non-https URLs, hardens code input, and hides agy CLI import when authenticated", async () => {
    const antigravityUnauth = makeSettingsProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      status: "warning",
      auth: { status: "unauthenticated" },
      models: [],
    });
    const settings = makeSettings();
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const startProviderAuth = vi.fn().mockResolvedValue(undefined);
    const windowOpenSpy = vi.spyOn(window, "open").mockReturnValue(null);

    useCockpitStore.setState({
      providers: [antigravityUnauth],
      settings,
      serverConfig: makeServerConfigState(settings, [antigravityUnauth]),
      providerAuthByInstanceId: {
        antigravity: {
          instanceId: "antigravity",
          phase: "waiting",
          flowId: "flow-remote-1",
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=remote",
          expiresAt: T0,
          message: "Open Google sign-in.",
          interaction: {
            type: "credentials",
            id: "flow-remote-1",
            fields: [{ name: "code", label: "Authorization code", secret: false }],
          },
        },
      },
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
      startProviderAuth,
      openExternal,
    });

    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="gemini"]')!;
    const codeInput = card.querySelector<HTMLInputElement>(
      'input[aria-label="Antigravity authorization code"]',
    )!;
    expect(codeInput.getAttribute("autocomplete")).toBe("off");
    expect(codeInput.getAttribute("spellcheck")).toBe("false");

    // Remote client hostname: window.open(..., "noopener,noreferrer") returns null per spec;
    // must be called ONCE and NEVER fall through to server-host openExternal.
    const originalLocation = window.location;
    vi.stubGlobal("location", {
      ...originalLocation,
      hostname: "cockpit.example.com",
    });
    try {
      const openLinkBtn = findButtonByText(card, "Open Google sign-in")!;
      await act(async () => {
        openLinkBtn.click();
      });
      expect(windowOpenSpy).toHaveBeenCalledTimes(1);
      expect(windowOpenSpy).toHaveBeenCalledWith(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id=remote",
        "_blank",
        "noopener,noreferrer",
      );
      expect(openExternal).not.toHaveBeenCalled();

      // Reject non-https URLs cleanly without calling window.open or openExternal.
      windowOpenSpy.mockClear();
      act(() => {
        useCockpitStore.setState({
          providerAuthByInstanceId: {
            antigravity: {
              instanceId: "antigravity",
              phase: "waiting",
              flowId: "flow-remote-1",
              authorizationUrl: "javascript:alert(1)",
              expiresAt: T0,
              message: "Open Google sign-in.",
            },
          },
        });
      });

      const badLinkBtn = findButtonByText(card, "Open Google sign-in")!;
      await act(async () => {
        badLinkBtn.click();
      });
      expect(windowOpenSpy).not.toHaveBeenCalled();
      expect(openExternal).not.toHaveBeenCalled();
      expect(card.textContent).toContain("only https:// URLs are allowed");
    } finally {
      vi.unstubAllGlobals();
    }

    // Authenticated state hides "Use agy CLI sign-in" even when agy-cli-import method is advertised.
    act(() => {
      useCockpitStore.setState({
        providers: [
          makeSettingsProvider({
            instanceId: "antigravity",
            driver: "antigravity",
            displayName: "Antigravity",
            status: "ready",
            auth: { status: "authenticated", email: "dev@example.com" },
          }),
        ],
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "idle",
            flowId: null,
            authorizationUrl: null,
            expiresAt: null,
            message: null,
            methods: [
              {
                id: "agy-cli-import",
                name: "Use agy CLI sign-in",
                description: null,
                type: "agent",
                accountEmail: "dev@example.com",
              },
            ],
          },
        },
      });
    });
    expect(findButtonByText(card, "Use agy CLI sign-in")).toBeNull();
    expect(findButtonByText(card, "Switch to agy CLI sign-in")).toBeNull();

    // Authenticated on a DIFFERENT account shows 1-click "Switch to agy CLI sign-in (other@example.com)".
    startProviderAuth.mockClear();
    act(() => {
      useCockpitStore.setState({
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "idle",
            flowId: null,
            authorizationUrl: null,
            expiresAt: null,
            message: null,
            methods: [
              {
                id: "agy-cli-import",
                name: "Use agy CLI sign-in",
                description: null,
                type: "agent",
                accountEmail: "other@example.com",
              },
            ],
          },
        },
      });
    });

    const switchBtn = findButtonByText(card, "Switch to agy CLI sign-in");
    expect(switchBtn).not.toBeNull();
    expect(switchBtn?.textContent).toContain("(other@example.com)");
    await act(async () => {
      switchBtn!.click();
    });
    expect(startProviderAuth).toHaveBeenCalledWith({
      instanceId: "antigravity",
      methodId: "agy-cli-import",
    });
  });

  it.each([
    ["codex", "codex"],
    ["claude", "claudeAgent"],
    ["gemini", "antigravity"],
    ["grok", "grok"],
  ])("protects the built-in %s ID and creates it only when absent", async (cardKey, instanceId) => {
    const updateSettings = vi.fn().mockResolvedValue({});
    const foreign = {
      driver: "acpRegistry",
      config: { commandPath: "other" },
      environment: [{ name: "HOME", value: "custom" }],
    };
    const snapshot = makeSettings({ providerInstances: { [instanceId]: foreign } });
    useCockpitStore.setState({
      settings: null,
      providers: [],
      updateSettings,
      refreshProviders: vi.fn().mockResolvedValue([]),
    });
    act(() =>
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />),
    );
    const card = container.querySelector(`[data-provider-card="${cardKey}"]`)!;
    const enable = () => findButtonByText(card, "Enable")!;
    expect(enable().disabled).toBe(true);
    act(() =>
      useCockpitStore.setState({
        settings: snapshot,
        providers: [makeSettingsProvider({ driver: "acpRegistry", instanceId })],
      }),
    );
    expect(enable().disabled).toBe(true);
    expect(card.textContent).toContain("acpRegistry");
    act(() => enable().click());
    expect(updateSettings).not.toHaveBeenCalled();
    act(() => useCockpitStore.setState({ settings: makeSettings(), providers: [] }));
    await act(async () => enable().click());
    expect(updateSettings).toHaveBeenCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "create",
        instanceId,
        instance: expect.objectContaining({ driver: instanceId, enabled: true }),
      },
    });
  });

  it("enables a project-only provider globally without replacing its configuration", async () => {
    const instance = { driver: "codex", enabled: false, config: { binaryPath: "/opt/codex" } };
    const settings = makeSettings({
      providerInstances: { codex: instance },
      projectSettingsOverrides: { project: { providerInstances: { codex: { enabled: true } } } },
    });
    const updateSettings = vi.fn().mockResolvedValue(settings);
    useCockpitStore.setState({
      settings,
      providers: [makeSettingsProvider({ instanceId: "codex", driver: "codex", enabled: true })],
      updateSettings,
      refreshProviders: vi.fn().mockResolvedValue([]),
    });
    act(() =>
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />),
    );
    const card = container.querySelector('[data-provider-card="codex"]')!;
    expect(card.textContent).toContain("Enabled by project");
    await act(async () => findButtonByText(card, "Enable")!.click());
    expect(updateSettings).toHaveBeenCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "codex",
        instanceId: "codex",
        instance: { ...instance, enabled: true },
      },
    });
  });

  it("enables and disables the Grok instance", async () => {
    const settings = makeSettings();
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([]);
    useCockpitStore.setState({ settings, providers: [], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="grok"]')!;
    expect(card.textContent).toContain("grok login");
    await act(async () => {
      findButtonByText(card, "Enable")!.click();
    });
    const instance = { driver: "grok", displayName: "Grok", enabled: true };
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: { operation: "create", instanceId: "grok", instance },
    });

    act(() => {
      useCockpitStore.setState({
        settings: {
          ...settings,
          providerInstances: { ...settings.providerInstances, grok: instance },
        },
        providers: [makeSettingsProvider({ instanceId: "grok", ...instance })],
      });
    });
    await act(async () => {
      findButtonByText(card, "Disable")!.click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "grok",
        instanceId: "grok",
        instance: { ...instance, enabled: false },
      },
    });
    expect(refreshProviders).toHaveBeenLastCalledWith({
      instanceId: "grok",
      fresh: true,
      refreshModels: true,
    });
  });

  it("saves and clears the Grok binary override while preserving existing instance settings", async () => {
    const instance = {
      driver: "grok",
      displayName: "Grok Work",
      enabled: false,
      accentColor: "#8899aa",
      environment: [{ name: "GROK_HOME", value: "/opt/grok" }],
    };
    const config = { customModels: [{ slug: "grok-test" }] };
    const provider = makeSettingsProvider({ instanceId: "grok-work", ...instance });
    const settings = makeSettings({ providerInstances: { "grok-work": { ...instance, config } } });
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([provider]);
    useCockpitStore.setState({ settings, providers: [provider], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="grok"]')!;
    const input = card.querySelector<HTMLInputElement>('input[placeholder="grok"]')!;
    const save = findButtonByText(card, /^Save$/)!;
    expect(input.value).toBe("");
    expect(save.disabled).toBe(true);
    const binaryPath = "/opt/tools/Grok Build/grok";
    const withOverride = { ...instance, config: { ...config, binaryPath } };
    act(() => setInputValue(input, ` ${binaryPath} `));
    await act(async () => save.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "grok",
        instanceId: "grok-work",
        instance: withOverride,
      },
    });
    expect(refreshProviders).toHaveBeenCalledExactlyOnceWith({
      instanceId: "grok-work",
      fresh: true,
      refreshModels: true,
    });
    expect(updateSettings).toHaveBeenCalledBefore(refreshProviders);

    act(() => {
      useCockpitStore.setState({
        settings: { ...settings, providerInstances: { "grok-work": withOverride } },
      });
    });
    expect(input.value).toBe(binaryPath);
    act(() => setInputValue(input, "  "));
    await act(async () => save.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "grok",
        instanceId: "grok-work",
        instance: { ...instance, config },
      },
    });
    expect(refreshProviders).toHaveBeenCalledTimes(2);
    expect(refreshProviders).toHaveBeenLastCalledWith({
      instanceId: "grok-work",
      fresh: true,
      refreshModels: true,
    });
  });

  it("keeps the Grok draft when a stale upsert encounters a different driver", async () => {
    const provider = makeSettingsProvider({ instanceId: "work", driver: "grok" });
    const settings = makeSettings({ providerInstances: { work: { driver: "grok" } } });
    const updateSettings = vi.fn().mockRejectedValue(new Error("Provider driver changed"));
    const refreshProviders = vi.fn();
    useCockpitStore.setState({ settings, providers: [provider], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    const card = container.querySelector('[data-provider-card="grok"]')!;
    const input = card.querySelector<HTMLInputElement>('input[placeholder="grok"]')!;
    act(() => setInputValue(input, "/opt/grok"));
    await act(async () => findButtonByText(card, /^Save$/)!.click());
    expect(updateSettings.mock.calls[0]?.[0].providerInstanceMutation).toMatchObject({
      operation: "upsert",
      instanceId: "work",
      expectedDriver: "grok",
    });
    expect(refreshProviders).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Provider driver changed");
    expect(input.value).toBe("/opt/grok");
  });

  it("shows binary path settings and missing CLI guidance for an additional Grok instance", () => {
    const grok = makeSettingsProvider({ instanceId: "grok", driver: "grok", displayName: "Grok" });
    const additionalGrok = makeSettingsProvider({
      instanceId: "work",
      driver: "grok",
      displayName: "Work",
      installed: false,
      status: "error",
      message: "Grok CLI not found",
    });
    useCockpitStore.setState({ settings: makeSettings(), providers: [grok, additionalGrok] });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="work"]');
    expect(card?.querySelector('input[placeholder="grok"]')).not.toBeNull();
    expect(card?.textContent).toContain(
      "set the binary path above or add it to PATH, then refresh.",
    );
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

  it("traps Tab focus inside dialog, supports arrow/Home/End tab navigation with aria-controls, and shows updated Ctrl+1..9 wording", () => {
    const settings = makeSettings();
    useCockpitStore.setState({
      providers: [],
      settings,
      serverConfig: makeServerConfigState(settings, []),
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    function Harness() {
      const [tab, setTab] = useState<SettingsModalTab>("providers");
      return <SettingsModal open tab={tab} onTabChange={setTab} onClose={vi.fn()} />;
    }

    const outsideButton = document.createElement("button");
    outsideButton.textContent = "Outside Settings";
    document.body.appendChild(outsideButton);

    try {
      act(() => {
        root.render(<Harness />);
      });

      const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
      const tabs = primarySettingsTabs(dialog);
      const assertAllAriaControlsResolve = () => {
        for (const tabEl of tabs) {
          const controlledId = tabEl.getAttribute("aria-controls");
          if (tabEl.getAttribute("aria-selected") === "true") {
            expect(controlledId).toBeTruthy();
            expect(dialog.querySelector(`#${controlledId}`)).not.toBeNull();
          } else {
            expect(controlledId).toBeNull();
          }
        }
      };
      expect(tabs).toHaveLength(5);
      expect(tabs[0]!.getAttribute("aria-controls")).toBe("settings-tabpanel-providers");
      expect(dialog.querySelector('[role="tabpanel"]')?.id).toBe("settings-tabpanel-providers");
      assertAllAriaControlsResolve();

      // ArrowDown, End, Home, ArrowUp navigate tabs and update aria-controls/tabpanel.
      tabs[0]!.focus();
      act(() => {
        tabs[0]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
        );
      });
      expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tabs[1]);
      expect(dialog.querySelector('[role="tabpanel"]')?.id).toBe("settings-tabpanel-general");
      assertAllAriaControlsResolve();

      act(() => {
        tabs[1]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
        );
      });
      expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
      expect(dialog.querySelector('[role="tabpanel"]')?.id).toBe("settings-tabpanel-teams");

      act(() => {
        tabs[2]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
        );
      });
      expect(tabs[3]!.getAttribute("aria-selected")).toBe("true");
      expect(dialog.querySelector('[role="tabpanel"]')?.id).toBe("settings-tabpanel-voice");
      act(() => {
        tabs[3]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
        );
      });
      expect(tabs[4]!.getAttribute("aria-selected")).toBe("true");
      expect(dialog.textContent).toContain("Select numbered visible model in Model Picker");
      expect(dialog.textContent).not.toContain("Select favorite model inside Model Picker");

      act(() => {
        tabs[0]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
        );
      });
      expect(tabs[4]!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tabs[4]);

      act(() => {
        tabs[4]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }),
        );
      });
      expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(tabs[0]);

      // Tab / Shift+Tab focus trap stays inside the dialog.
      const tabbable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'a[href]:not([tabindex="-1"]), button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([type="hidden"]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.closest("[hidden]") === null);
      const first = tabbable[0]!;
      const last = tabbable[tabbable.length - 1]!;

      last.focus();
      const tabForward = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        last.dispatchEvent(tabForward);
      });
      expect(tabForward.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(first);

      const tabBackward = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        first.dispatchEvent(tabBackward);
      });
      expect(tabBackward.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(last);
    } finally {
      outsideButton.remove();
    }
  });

  it("renders Stream width selector (Comfortable/Wide/Full) and registered projects with ProjectFavicon in General tab", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const settings = makeSettings();
    const setStreamWidth = vi.fn();
    useCockpitStore.setState({
      providers: [],
      settings,
      serverConfig: makeServerConfigState(settings, []),
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-1": {
            id: "proj-1",
            title: "hobotnica",
            workspaceRoot: "/home/dev/git/hobotnica",
            defaultModelSelection: null,
            scripts: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
      },
      uiPrefs: {
        ...useCockpitStore.getState().uiPrefs,
        streamWidth: "comfortable",
      },
      setStreamWidth,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    // The Integrations section probes portrait status on mount; settle it inside act.
    await act(async () => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    await flushMicrotasks();

    const widthGroup = container.querySelector('[role="group"][aria-label="Stream width"]');
    expect(widthGroup).not.toBeNull();
    const comfortableBtn = findButtonByText(widthGroup!, "Comfortable")!;
    const wideBtn = findButtonByText(widthGroup!, "Wide")!;
    const fullBtn = findButtonByText(widthGroup!, "Full")!;
    expect(comfortableBtn.getAttribute("aria-pressed")).toBe("true");
    expect(wideBtn.getAttribute("aria-pressed")).toBe("false");
    expect(fullBtn.getAttribute("aria-pressed")).toBe("false");
    expect(comfortableBtn.textContent).toContain("744px");
    expect(wideBtn.textContent).toContain("1152px");
    expect(fullBtn.textContent).toContain("100%");

    act(() => {
      wideBtn.click();
    });
    expect(setStreamWidth).toHaveBeenCalledWith("wide");

    act(() => {
      fullBtn.click();
    });
    expect(setStreamWidth).toHaveBeenCalledWith("full");

    expect(container.querySelector('[data-slot="project-favicon"]')).not.toBeNull();
    expect(container.textContent).toContain("hobotnica");
  });

  it("removes a registered project after confirming that files on disk are kept, escalating to force when the server reports threads", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const settings = makeSettings();
    const project = (id: string, title: string, workspaceRoot: string) => ({
      id,
      title,
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: T0,
      updatedAt: T0,
    });
    const deleteProject = vi
      .fn<(projectId: string, options?: { readonly force?: boolean }) => Promise<void>>()
      .mockRejectedValueOnce(new Error("Project proj-old is not empty."))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Failed to mutate project."));
    useCockpitStore.setState({
      providers: [],
      settings,
      serverConfig: makeServerConfigState(settings, [], {
        scratchWorkspaceRoot: "/home/dev/.hobotnica/scratch/",
      }),
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-old": project("proj-old", "old-repo", "/home/dev/git/old-repo"),
          "proj-busy": project("proj-busy", "busy-repo", "/home/dev/git/busy-repo"),
          "proj-scratch": project("proj-scratch", "Scratch", "/home/dev/.hobotnica/scratch"),
        },
        threadsById: {
          "thread-1": {
            id: "thread-1",
            projectId: "proj-busy",
            deletedAt: null,
          } as unknown as ReturnType<
            typeof useCockpitStore.getState
          >["shell"]["threadsById"][string],
        },
      },
      deleteProject,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    await act(async () => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    await flushMicrotasks();

    const scratchRemove = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Built-in scratch workspace cannot be removed"]',
    );
    expect(scratchRemove?.disabled).toBe(true);

    const removeOld = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove project old-repo"]',
    )!;
    expect(removeOld.disabled).toBe(false);
    act(() => {
      removeOld.click();
    });
    const confirm = () =>
      container.querySelector<HTMLElement>('[role="alertdialog"][aria-label^="Remove project"]');
    expect(confirm()?.getAttribute("aria-label")).toBe("Remove project old-repo");
    expect(confirm()?.textContent).toContain("Your project folder on disk is kept.");
    expect(confirm()?.textContent).toContain("~/git/old-repo");
    expect(confirm()?.textContent).not.toContain("deleted");
    expect(document.activeElement?.textContent).toBe("Cancel");

    await act(async () => {
      findButtonByText(confirm()!, /^Remove project$/)!.click();
      await Promise.resolve();
    });
    expect(deleteProject).toHaveBeenNthCalledWith(1, "proj-old", undefined);
    expect(confirm()?.textContent).toContain(FORCE_REMOVE_WARNING);
    expect(confirm()?.querySelector('[role="alert"]')).toBeNull();

    await act(async () => {
      findButtonByText(confirm()!, "Remove project and threads")!.click();
      await Promise.resolve();
    });
    expect(deleteProject).toHaveBeenNthCalledWith(2, "proj-old", { force: true });
    expect(confirm()).toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Remove project busy-repo"]')!
        .click();
    });
    expect(confirm()?.textContent).toContain(FORCE_REMOVE_WARNING);
    expect(confirm()?.textContent).not.toMatch(/\b1 thread\b/);
    await act(async () => {
      findButtonByText(confirm()!, "Remove project and threads")!.click();
      await Promise.resolve();
    });
    expect(deleteProject).toHaveBeenNthCalledWith(3, "proj-busy", { force: true });
    expect(confirm()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Failed to mutate project.",
    );

    act(() => {
      findButtonByText(confirm()!, "Cancel")!.click();
    });
    expect(confirm()).toBeNull();
    expect(deleteProject).toHaveBeenCalledTimes(3);
  });

  it("scopes project removal: Escape cancels only the confirmation, focus returns to the row, and an in-flight removal keeps its own outcome", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const settings = makeSettings();
    const project = (id: string, title: string) => ({
      id,
      title,
      workspaceRoot: `/home/dev/git/${title}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: T0,
      updatedAt: T0,
    });
    let rejectAlpha: (error: Error) => void = () => undefined;
    const deleteProject = vi
      .fn<(projectId: string, options?: { readonly force?: boolean }) => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectAlpha = reject;
          }),
      );
    const onClose = vi.fn();
    useCockpitStore.setState({
      providers: [],
      settings,
      serverConfig: makeServerConfigState(settings, [], {
        scratchWorkspaceRoot: "/home/dev/.hobotnica/scratch",
      }),
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-alpha": project("proj-alpha", "alpha"),
          "proj-beta": project("proj-beta", "beta"),
        },
        threadsById: {},
        archivedThreadsById: {},
        olderSettled: {
          before: T0,
          asOfSequence: 1,
          counts: [{ projectId: "proj-alpha", count: 2 }],
        },
      },
      settingsProjectRemoval: null,
      deleteProject,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    await act(async () => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={onClose} />);
    });
    await flushMicrotasks();
    const removeButton = (title: string) =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="Remove project ${title}"]`)!;
    const confirm = () =>
      container.querySelector<HTMLElement>('[role="alertdialog"][aria-label^="Remove project"]');
    const pressEscape = () => {
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
    };

    act(() => {
      removeButton("beta").focus();
      removeButton("beta").click();
    });
    expect(document.activeElement?.textContent).toBe("Cancel");
    pressEscape();
    expect(confirm()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(removeButton("beta"));

    // Older settled threads the shell has not loaded still need force, known before any request.
    act(() => {
      removeButton("alpha").click();
    });
    expect(confirm()?.textContent).toContain(FORCE_REMOVE_WARNING);
    await act(async () => {
      findButtonByText(confirm()!, "Remove project and threads")!.click();
      await Promise.resolve();
    });
    expect(deleteProject).toHaveBeenCalledWith("proj-alpha", { force: true });
    expect(removeButton("beta").disabled).toBe(true);
    expect(findButtonByText(confirm()!, "Cancel")!.disabled).toBe(true);
    pressEscape();
    expect(confirm()?.getAttribute("aria-label")).toBe("Remove project alpha");
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      rejectAlpha(
        new Error("Project cannot be removed while its repository clone is still in progress."),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(confirm()?.getAttribute("aria-label")).toBe("Remove project alpha");
    expect(confirm()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Project cannot be removed while its repository clone is still in progress.",
    );
    expect(removeButton("beta").disabled).toBe(false);
    pressEscape();
    expect(confirm()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    pressEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps project removal off until server settings say which project is built in", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    useCockpitStore.setState({
      providers: [],
      settings: makeSettings(),
      serverConfig: createInitialServerConfigState(),
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-scratch": {
            id: "proj-scratch",
            title: "Scratch",
            workspaceRoot: "/home/dev/.hobotnica/scratch",
            defaultModelSelection: null,
            scripts: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
      },
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    await act(async () => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    await flushMicrotasks();

    const loading = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Projects can be removed once server settings load"]',
    );
    expect(loading?.disabled).toBe(true);
  });

  it("closes on backdrop mousedown only, disables clean Save buttons with inline Saved/validation feedback, and lists Ctrl+B and Alt+T in Keybindings", async () => {
    const settings = makeSettings({
      addProjectBaseDirectory: "/home/dev/git",
      sidebarAutoSettleAfterDays: 7,
    });
    const updateSettings = vi
      .fn()
      .mockImplementation(async (input: { readonly patch: Partial<WireServerSettings> }) => {
        const merged = { ...useCockpitStore.getState().settings!, ...input.patch };
        useCockpitStore.setState({ settings: merged });
        return merged;
      });
    useCockpitStore.setState({
      providers: [],
      settings,
      serverConfig: makeServerConfigState(settings, []),
      updateSettings,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    const onClose = vi.fn();
    act(() => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={onClose} />);
    });

    // Clicking backdrop without mousedown (e.g. text-selection drag release) must NOT close.
    const backdrop = container.firstElementChild as HTMLElement;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // Base directory Save button starts disabled when clean, enables when dirty, and shows Saved.
    const baseDirInput = container.querySelector<HTMLInputElement>("#settings-project-base-dir")!;
    const baseDirForm = baseDirInput.closest("form")!;
    const baseDirSaveBtn = baseDirForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(baseDirSaveBtn.disabled).toBe(true);

    act(() => {
      setInputValue(baseDirInput, "/home/dev/workspaces");
    });
    expect(baseDirSaveBtn.disabled).toBe(false);

    await act(async () => {
      baseDirSaveBtn.click();
    });
    expect(updateSettings).toHaveBeenCalledWith({
      patch: { addProjectBaseDirectory: "/home/dev/workspaces" },
    });
    expect(baseDirForm.textContent).toContain("Saved");
    expect(baseDirSaveBtn.disabled).toBe(true);

    // Auto-settle days renders inline validation error below the input without crashing.
    const autoSettleInput = container.querySelector<HTMLInputElement>(
      "#settings-auto-settle-days",
    )!;
    const autoSettleForm = autoSettleInput.closest("form")!;
    const autoSettleSaveBtn =
      autoSettleForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(autoSettleSaveBtn.disabled).toBe(true);

    act(() => {
      setInputValue(autoSettleInput, "0");
    });
    expect(autoSettleSaveBtn.disabled).toBe(false);
    act(() => {
      autoSettleSaveBtn.click();
    });
    expect(autoSettleForm.querySelector('[role="alert"]')?.textContent).toContain(
      "positive whole number",
    );

    // Keybindings tab includes Ctrl+B and Alt+T rendered with .cockpit-kbd.
    act(() => {
      root.render(<SettingsModal open tab="keybindings" onTabChange={vi.fn()} onClose={onClose} />);
    });
    expect(container.textContent).toContain("Ctrl+B");
    expect(container.textContent).toContain("Show or hide Threads");
    expect(container.textContent).toContain("Ctrl+T");
    expect(container.textContent).toContain("Toggle task list / run bar");
    expect(container.querySelectorAll("kbd.cockpit-kbd").length).toBeGreaterThanOrEqual(17);

    // Direct mousedown on backdrop closes modal.
    act(() => {
      backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("preserves new project edits across concurrent saves and skips hidden portrait probes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    const settings = makeSettings();
    const baseSave = Promise.withResolvers<WireServerSettings>();
    const daysSave = Promise.withResolvers<WireServerSettings>();
    const updateSettings = vi
      .fn()
      .mockReturnValueOnce(baseSave.promise)
      .mockReturnValueOnce(daysSave.promise);
    useCockpitStore.setState({ settings, updateSettings });
    await act(async () =>
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    openSection(container, "Projects");
    const base = container.querySelector<HTMLInputElement>("#settings-project-base-dir")!;
    const days = container.querySelector<HTMLInputElement>("#settings-auto-settle-days")!;
    const submit = (input: HTMLInputElement) =>
      input.form!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    act(() => {
      setInputValue(base, "/first");
      setInputValue(days, "91");
    });
    act(() => {
      submit(days).click();
    });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(days.form!.textContent).toContain("90");
    act(() => setInputValue(days, "90"));
    act(() => submit(base).click());
    act(() => submit(days).click());
    expect(submit(base).disabled).toBe(true);
    expect(submit(days).disabled).toBe(true);
    act(() => {
      setInputValue(base, "/second");
      setInputValue(days, "15");
    });
    await act(async () => baseSave.resolve(settings));
    expect(submit(base).disabled).toBe(false);
    expect(submit(days).disabled).toBe(true);
    await act(async () => daysSave.resolve(settings));
    expect(base.value).toBe("/second");
    expect(days.value).toBe("15");
    expect(useCockpitStore.getState().settingsDirty).toBe(true);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click());
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
  });

  it("locks the save-as-roster form until persistence finishes", async () => {
    const save = Promise.withResolvers<WireServerSettings>();
    const settings = makeSettings();
    useCockpitStore.setState({
      settings,
      saveRosterTarget: {
        threadId: "thread",
        waveId: "wave",
        defaultName: "Review",
        agents: [{ providerInstanceId: null, model: null, effort: null }],
      },
      updateSettings: vi.fn().mockReturnValue(save.promise),
    });
    act(() => root.render(<SaveRosterDialog />));
    const dialog = document.querySelector('[role="dialog"][aria-label="Save as roster"]')!;
    const input = dialog.querySelector<HTMLInputElement>('[aria-label="Roster keywords"]')!;
    act(() => setInputValue(input, "design review"));
    act(() => findButtonByText(dialog, "Save roster")!.click());
    expect(input.closest("fieldset")?.disabled).toBe(true);
    expect(findButtonByText(dialog, "Cancel")!.disabled).toBe(true);
    await act(async () => save.resolve(settings));
    expect(useCockpitStore.getState().saveRosterTarget).toBeNull();
  });

  it("reserves copy suffixes and checks roster slugs and lengths before saving", () => {
    const roster = {
      id: "a".repeat(64),
      name: "b".repeat(100),
      seats: [{ id: "seat" }],
      keywords: ["test"],
    };
    const updateSettings = vi.fn();
    useCockpitStore.setState({ settings: makeSettings({ teamRosters: [roster] }), updateSettings });
    act(() =>
      root.render(<SettingsModal open tab="teams" onTabChange={vi.fn()} onClose={vi.fn()} />),
    );
    act(() => findButtonByText(container, "Duplicate")!.click());
    const name = container.querySelector<HTMLInputElement>('[aria-label="Roster name"]')!;
    const id = container.querySelector<HTMLInputElement>('[aria-label="Roster ID"]')!;
    const save = findButtonByText(container, "Save roster")!;
    expect(name.value).toBe("b".repeat(95) + " copy");
    expect(id.value).toBe("a".repeat(59) + "-copy");
    expect(save.disabled).toBe(false);
    for (const value of ["bad--slug", "Upper", "has space", "x".repeat(65)]) {
      act(() => setInputValue(id, value));
      expect(save.disabled).toBe(true);
    }
    act(() => {
      setInputValue(id, "valid-id");
      setInputValue(name, "c".repeat(101));
    });
    expect(save.disabled).toBe(true);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("creates, edits, and deletes team rosters with native selects, warns on generic keywords and unavailable providers, caps seats at 20, and guards dirty edits on Escape and close", async () => {
    const codex = makeSettingsProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
    });
    const existing = {
      id: "legacy-team",
      name: "Legacy Team",
      keywords: ["legacy sweep"],
      seats: [{ id: "seat-1", label: "critic", target: { providerInstanceId: "gone-provider" } }],
    };
    const settings = makeSettings({ teamRosters: [existing] });
    const updateSettings = vi.fn(async (input: { readonly patch: Partial<WireServerSettings> }) => {
      const next = { ...useCockpitStore.getState().settings!, ...input.patch };
      useCockpitStore.setState({ settings: next });
      return next;
    });
    useCockpitStore.setState({
      providers: [codex],
      settings,
      serverConfig: makeServerConfigState(settings, [codex]),
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
      updateSettings: updateSettings as never,
    });
    const onClose = vi.fn();

    function Harness() {
      const [tab, setTab] = useState<SettingsModalTab>("teams");
      return <SettingsModal open tab={tab} onTabChange={setTab} onClose={onClose} />;
    }
    act(() => {
      root.render(<Harness />);
    });
    const input = (label: string) =>
      container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    const select = (label: string) =>
      container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    const pressEscape = () =>
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });

    expect(container.querySelector('[data-team-roster="legacy-team"]')?.textContent).toContain(
      "Legacy Team · 1 seats",
    );

    act(() => {
      findButtonByText(container, "Edit")!.click();
    });
    expect(container.textContent).toContain("Provider gone-provider is not available right now.");
    expect(select("Seat 1 provider").value).toBe("gone-provider");
    act(() => {
      findButtonByText(container, "Cancel")!.click();
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(false);

    act(() => {
      findButtonByText(container, "New roster")!.click();
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(false);
    pressEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    onClose.mockClear();
    act(() => {
      setInputValue(input("Roster name"), "Review Council");
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(true);
    act(() => {
      setInputValue(input("Roster keywords"), "audit, review council");
    });
    expect(container.querySelector('[aria-label="Seat 1 role"]')).toBeNull();
    expect(container.querySelector('[aria-label="Seat 1 isolation"]')).toBeNull();
    expect(container.querySelector('textarea[aria-label="Seat 1 brief template"]')).toBeNull();
    expect(input("Roster ID").value).toBe("review-council");
    expect(container.querySelector('[role="note"]')?.textContent).toContain(
      "audit may match ordinary messages",
    );
    act(() => {
      setSelectValue(select("Seat 1 provider"), "codex");
    });
    act(() => {
      setSelectValue(select("Seat 1 model"), "gpt-5.4");
    });
    act(() => {
      setSelectValue(select("Seat 1 Reasoning"), "high");
    });
    act(() => {
      setInputValue(input("Seat 1 count"), "101");
    });
    const saveButton = () => findButtonByText(container, "Save roster")!;
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "A roster can expand to at most 100 seats.",
    );
    expect(saveButton().disabled).toBe(true);
    act(() => {
      setInputValue(input("Seat 1 count"), "4");
    });
    expect(saveButton().disabled).toBe(false);

    pressEscape();
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Discard unsaved edits?",
    );
    expect(document.activeElement).toBe(findButtonByText(container, "Keep editing"));
    expect(onClose).not.toHaveBeenCalled();
    pressEscape();
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Close settings"]')!.click();
    });
    act(() => {
      findButtonByText(container, "Keep editing")!.click();
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    act(() => {
      findButtonByText(container, "General")!.click();
    });
    expect(container.querySelector('[role="tabpanel"]')?.id).toBe("settings-tabpanel-teams");
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    act(() => {
      findButtonByText(container, "Keep editing")!.click();
    });
    const teamsTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-controls="settings-tabpanel-teams"]',
    )!;
    teamsTab.focus();
    act(() => {
      teamsTab.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[role="tabpanel"]')?.id).toBe("settings-tabpanel-teams");
    expect(document.activeElement).toBe(findButtonByText(container, "Keep editing"));
    act(() => {
      findButtonByText(container, "Keep editing")!.click();
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      saveButton().click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {
        teamRosters: [
          existing,
          {
            id: "review-council",
            name: "Review Council",
            keywords: ["audit", "review council"],
            seats: [
              {
                id: "seat-1",
                count: 4,
                target: {
                  providerInstanceId: "codex",
                  model: "gpt-5.4",
                  options: [{ id: "reasoningEffort", value: "high" }],
                },
              },
            ],
          },
        ],
      },
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(false);
    expect(container.querySelector('[data-team-roster="review-council"]')?.textContent).toContain(
      "Review Council · 4 seats",
    );

    const callsBeforeDelete = updateSettings.mock.calls.length;
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Delete Legacy Team"]')!
        .click();
    });
    expect(updateSettings).toHaveBeenCalledTimes(callsBeforeDelete);
    act(() => {
      findButtonByText(container, "Cancel")!.click();
    });
    expect(container.querySelector('button[aria-label="Confirm delete Legacy Team"]')).toBeNull();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Delete Legacy Team"]')!
        .click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Confirm delete Legacy Team"]')!
        .click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: { teamRosters: [expect.objectContaining({ id: "review-council" })] },
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Duplicate Review Council"]')!
        .click();
    });
    expect(input("Roster ID").value).toBe("review-council-copy");
    act(() => {
      setInputValue(input("Roster name"), "Review Council two");
    });
    pressEscape();
    act(() => {
      findButtonByText(container, "Discard")!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useCockpitStore.getState().settingsDirty).toBe(false);
  });

  it("lists read-only hobotnica.json rosters, overrides one locally without copying the rest, and disables saves until settings load", async () => {
    const codex = makeSettingsProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
    });
    const repoReview = {
      id: "repo-review",
      name: "Repo Review",
      keywords: ["repo review"],
      seats: [
        {
          id: "seat-1",
          label: "reviewer",
          count: 2,
          isolation: "worktree" as const,
          runtimeMode: "approval-required" as const,
          interactionMode: "plan" as const,
          briefTemplate: "{{seatLabel}}: {{brief}}",
        },
      ],
    };
    const repoSweep = {
      id: "repo-sweep",
      name: "Repo Sweep",
      keywords: ["repo sweep"],
      seats: [{ id: "seat-1", label: "critic" }],
    };
    const localOverride = { ...repoSweep, name: "My Sweep" };
    const settings = makeSettings({ teamRosters: [localOverride] });
    const updateSettings = vi.fn(async (input: { readonly patch: Partial<WireServerSettings> }) => {
      const next = { ...useCockpitStore.getState().settings!, ...input.patch };
      useCockpitStore.setState({ settings: next });
      return next;
    });
    const shell = useCockpitStore.getState().shell;
    useCockpitStore.setState({
      providers: [codex],
      settings,
      serverConfig: makeServerConfigState(settings, [codex]),
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
      updateSettings: updateSettings as never,
      shell: {
        ...shell,
        projectsById: {
          "project-1": {
            id: "project-1",
            title: "Hobotnica",
            workspaceRoot: "/repo",
            defaultModelSelection: null,
            scripts: [],
            repoTeamRosters: [repoReview, repoSweep],
            createdAt: "2026-11-29T10:00:00.000Z",
            updatedAt: "2026-11-29T10:00:00.000Z",
          },
        },
      },
    });
    act(() => {
      root.render(<SettingsModal open tab="teams" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const repoRow = (id: string) => container.querySelector(`[data-repo-team-roster="${id}"]`);
    expect(repoRow("repo-review")?.textContent).toContain("Repo Review · 2 seats");
    expect(repoRow("repo-review")?.textContent).toContain("Defined in hobotnica.json");
    expect(repoRow("repo-sweep")?.textContent).toContain("Overridden locally");
    expect(container.querySelector('[data-team-roster="repo-sweep"]')?.textContent).toContain(
      "Overrides hobotnica.json",
    );

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Override Repo Review locally"]')!
        .click();
    });
    const input = (label: string) =>
      container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    const select = (label: string) =>
      container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    expect(input("Roster ID").value).toBe("repo-review");
    expect(input("Seat 1 count").value).toBe("2");
    expect(useCockpitStore.getState().settingsDirty).toBe(false);

    act(() => {
      useCockpitStore.setState({ settings: null });
    });
    expect(findButtonByText(container, "Save roster")!.disabled).toBe(true);
    act(() => {
      useCockpitStore.setState({ settings });
    });
    act(() => {
      setInputValue(input("Roster keywords"), "repo review, deep review");
      setInputValue(input("Seat 1 count"), "3");
      setSelectValue(select("Seat 1 provider"), "codex");
    });
    act(() => {
      setSelectValue(select("Seat 1 model"), "gpt-5.4");
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(true);
    await act(async () => {
      findButtonByText(container, "Save roster")!.click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {
        teamRosters: [
          localOverride,
          {
            ...repoReview,
            keywords: ["repo review", "deep review"],
            seats: [
              {
                ...repoReview.seats[0],
                count: 3,
                target: {
                  providerInstanceId: "codex",
                  model: "gpt-5.4",
                },
              },
            ],
          },
        ],
      },
    });
    expect(container.querySelector('[data-team-roster="repo-review"]')?.textContent).toContain(
      "Overrides hobotnica.json",
    );
  });

  it("saves delegation guidance on explicit Save and guards an unsaved edit like a roster draft", async () => {
    const codex = makeSettingsProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
    });
    const settings = makeSettings({ delegationGuidance: "Keep Gemini credits for reviews." });
    let holdSaves = false;
    let releaseHeldSave = () => {};
    const updateSettings = vi.fn(async (input: { readonly patch: Partial<WireServerSettings> }) => {
      if (holdSaves) await new Promise<void>((resolve) => (releaseHeldSave = resolve));
      const next = { ...useCockpitStore.getState().settings!, ...input.patch };
      useCockpitStore.setState({ settings: next });
      return next;
    });
    useCockpitStore.setState({
      providers: [codex],
      settings,
      serverConfig: makeServerConfigState(settings, [codex]),
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
      updateSettings: updateSettings as never,
    });
    const onClose = vi.fn();
    act(() => {
      root.render(<SettingsModal open tab="teams" onTabChange={vi.fn()} onClose={onClose} />);
    });
    const textarea = () =>
      container.querySelector<HTMLTextAreaElement>("#settings-delegation-guidance")!;
    const saveGuidance = () => findButtonByText(container, "Save guidance")!;
    const pressEscape = () =>
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
    const prompt = () => container.querySelector('[role="alertdialog"]');

    expect(textarea().value).toBe("Keep Gemini credits for reviews.");
    expect(textarea().maxLength).toBe(1000);
    expect(saveGuidance().disabled).toBe(true);
    expect(useCockpitStore.getState().settingsDirty).toBe(false);

    act(() => {
      useCockpitStore.setState({ settings: null });
    });
    act(() => {
      setInputValue(textarea(), "New rule.");
    });
    expect(saveGuidance().disabled).toBe(true);
    act(() => {
      useCockpitStore.setState({ settings });
    });
    expect(saveGuidance().disabled).toBe(false);
    expect(container.textContent).toContain("9/1000");
    expect(useCockpitStore.getState().settingsDirty).toBe(true);

    holdSaves = true;
    await act(async () => {
      saveGuidance().click();
      // A repeated call in the same turn, before the disabled button renders, sends nothing.
      saveGuidance().click();
    });
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(updateSettings).toHaveBeenLastCalledWith({ patch: { delegationGuidance: "New rule." } });
    expect(saveGuidance().disabled).toBe(true);
    act(() => {
      saveGuidance().click();
    });
    expect(updateSettings).toHaveBeenCalledTimes(1);
    const release = releaseHeldSave;
    await act(async () => {
      release();
    });
    holdSaves = false;
    expect(textarea().value).toBe("New rule.");
    expect(saveGuidance().disabled).toBe(true);
    expect(useCockpitStore.getState().settingsDirty).toBe(false);

    act(() => {
      setInputValue(textarea(), "");
    });
    expect(saveGuidance().disabled).toBe(false);
    await act(async () => {
      saveGuidance().click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith({ patch: { delegationGuidance: "" } });
    expect(useCockpitStore.getState().settingsDirty).toBe(false);

    act(() => {
      setInputValue(textarea(), "   ");
    });
    expect(saveGuidance().disabled).toBe(true);
    expect(useCockpitStore.getState().settingsDirty).toBe(false);

    act(() => {
      setInputValue(textarea(), "Unsaved rule.");
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(true);
    pressEscape();
    expect(prompt()?.textContent).toContain("Discard unsaved edits?");
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      findButtonByText(container, "Keep editing")!.click();
    });
    act(() => {
      findButtonByText(container, "General")!.click();
    });
    expect(prompt()?.textContent).toContain("Discard unsaved edits?");
    expect(container.querySelector('[role="tabpanel"]')?.id).toBe("settings-tabpanel-teams");
    act(() => {
      findButtonByText(container, "Keep editing")!.click();
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Close settings"]')!.click();
    });
    expect(prompt()?.textContent).toContain("Discard unsaved edits?");
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      findButtonByText(container, "Discard")!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useCockpitStore.getState().settingsDirty).toBe(false);
    expect(updateSettings).toHaveBeenCalledTimes(2);
  });

  it("keeps guidance typed during a held roster save dirty, so closing Settings still asks", async () => {
    const codex = makeSettingsProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
    });
    let holdSaves = false;
    let releaseHeldSave = () => {};
    const updateSettings = vi.fn(async (input: { readonly patch: Partial<WireServerSettings> }) => {
      if (holdSaves) await new Promise<void>((resolve) => (releaseHeldSave = resolve));
      const next = { ...useCockpitStore.getState().settings!, ...input.patch };
      useCockpitStore.setState({ settings: next });
      return next;
    });
    useCockpitStore.setState({
      providers: [codex],
      settings: makeSettings(),
      updateSettings: updateSettings as never,
    });
    const onClose = vi.fn();
    act(() => {
      root.render(<SettingsModal open tab="teams" onTabChange={vi.fn()} onClose={onClose} />);
    });
    const input = (label: string) =>
      container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    const textarea = () =>
      container.querySelector<HTMLTextAreaElement>("#settings-delegation-guidance")!;

    act(() => {
      findButtonByText(container, "New roster")!.click();
    });
    act(() => {
      setInputValue(input("Roster name"), "Review Council");
      setInputValue(input("Roster keywords"), "council");
    });
    expect(findButtonByText(container, "Save roster")!.disabled).toBe(false);

    holdSaves = true;
    await act(async () => {
      findButtonByText(container, "Save roster")!.click();
    });
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(input("Roster name").closest("fieldset")?.disabled).toBe(true);
    expect(findButtonByText(container, "Cancel")!.disabled).toBe(true);
    act(() => {
      setInputValue(textarea(), "Typed during the roster save.");
    });
    const release = releaseHeldSave;
    await act(async () => {
      release();
    });
    holdSaves = false;
    expect(container.querySelector('[data-team-roster="review-council"]')).not.toBeNull();
    expect(textarea().value).toBe("Typed during the roster save.");
    expect(useCockpitStore.getState().settingsDirty).toBe(true);

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Discard unsaved edits?",
    );
  });

  it("keeps a roster edit made during a held guidance save dirty, so closing Settings still asks", async () => {
    const codex = makeSettingsProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
    });
    const existing = {
      id: "legacy-team",
      name: "Legacy Team",
      keywords: ["legacy sweep"],
      seats: [{ id: "seat-1", label: "critic" }],
    };
    let holdSaves = false;
    let releaseHeldSave = () => {};
    const updateSettings = vi.fn(async (input: { readonly patch: Partial<WireServerSettings> }) => {
      if (holdSaves) await new Promise<void>((resolve) => (releaseHeldSave = resolve));
      const next = { ...useCockpitStore.getState().settings!, ...input.patch };
      useCockpitStore.setState({ settings: next });
      return next;
    });
    useCockpitStore.setState({
      providers: [codex],
      settings: makeSettings({ teamRosters: [existing] }),
      updateSettings: updateSettings as never,
    });
    const onClose = vi.fn();
    act(() => {
      root.render(<SettingsModal open tab="teams" onTabChange={vi.fn()} onClose={onClose} />);
    });
    const input = (label: string) =>
      container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    const textarea = () =>
      container.querySelector<HTMLTextAreaElement>("#settings-delegation-guidance")!;

    act(() => {
      setInputValue(textarea(), "New rule.");
    });
    holdSaves = true;
    await act(async () => {
      findButtonByText(container, "Save guidance")!.click();
    });
    expect(updateSettings).toHaveBeenCalledTimes(1);
    act(() => {
      findButtonByText(container, "Edit")!.click();
    });
    act(() => {
      setInputValue(input("Roster name"), "Renamed during the guidance save");
    });
    const release = releaseHeldSave;
    await act(async () => {
      release();
    });
    holdSaves = false;
    expect(textarea().value).toBe("New rule.");
    expect(input("Roster name").value).toBe("Renamed during the guidance save");
    expect(useCockpitStore.getState().settingsDirty).toBe(true);

    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Close settings"]')!.click();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Discard unsaved edits?",
    );
  });

  it("locks primary tab switching while project removal is pending and honors controlled pending on remount", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const settings = makeSettings();
    const deleteDeferred = Promise.withResolvers<void>();
    const deleteProject = vi
      .fn<(projectId: string, options?: { readonly force?: boolean }) => Promise<void>>()
      .mockReturnValueOnce(deleteDeferred.promise)
      .mockResolvedValueOnce(undefined);
    useCockpitStore.setState({
      providers: [],
      settings,
      serverConfig: makeServerConfigState(settings, [], {
        scratchWorkspaceRoot: "/home/dev/.hobotnica/scratch",
      }),
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-busy": {
            id: "proj-busy",
            title: "busy-repo",
            workspaceRoot: "/home/dev/git/busy-repo",
            defaultModelSelection: null,
            scripts: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
        threadsById: {
          "thread-1": {
            id: "thread-1",
            projectId: "proj-busy",
            deletedAt: null,
          } as unknown as ReturnType<
            typeof useCockpitStore.getState
          >["shell"]["threadsById"][string],
        },
      },
      settingsProjectRemoval: null,
      deleteProject,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    function Harness() {
      const [tab, setTab] = useState<SettingsModalTab>("general");
      return <SettingsModal open tab={tab} onTabChange={setTab} onClose={vi.fn()} />;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await flushMicrotasks();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Remove project busy-repo"]')!
        .click();
    });
    const confirm = () =>
      container.querySelector<HTMLElement>('[role="alertdialog"][aria-label^="Remove project"]');
    act(() => {
      findButtonByText(confirm()!, "Remove project and threads")!.click();
    });
    expect(deleteProject).toHaveBeenCalledTimes(1);
    expect(deleteProject).toHaveBeenCalledWith("proj-busy", { force: true });
    expect(confirm()?.getAttribute("aria-busy")).toBe("true");

    const tabs = primarySettingsTabs(container);
    const generalTab = container.querySelector<HTMLButtonElement>("#settings-tab-general")!;
    const keybindingsTab = container.querySelector<HTMLButtonElement>("#settings-tab-keybindings")!;
    expect(generalTab.disabled).toBe(false);
    for (const tab of tabs) {
      if (tab !== generalTab) expect(tab.disabled).toBe(true);
    }

    // Attempt both click and keyboard tab navigation while deletion is in flight.
    act(() => {
      keybindingsTab.click();
      generalTab.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[role="tabpanel"]')?.id).toBe("settings-tabpanel-general");
    expect(confirm()?.getAttribute("aria-busy")).toBe("true");
    expect(deleteProject).toHaveBeenCalledTimes(1);

    // Rejection surfaces the error, re-enables tabs, and allows retrying.
    await act(async () => {
      deleteDeferred.reject(new Error("Removal failed transiently"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(confirm()?.getAttribute("aria-busy")).toBe("false");
    expect(confirm()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Removal failed transiently",
    );
    expect(keybindingsTab.disabled).toBe(false);

    await act(async () => {
      findButtonByText(confirm()!, "Remove project and threads")!.click();
      await Promise.resolve();
    });
    expect(deleteProject).toHaveBeenCalledTimes(2);
    expect(confirm()).toBeNull();

    // Defense-in-depth: a freshly mounted confirmation receiving controlled pending stays locked.
    act(() => {
      root.render(
        <RemoveProjectConfirm
          project={{
            id: "proj-busy",
            title: "busy-repo",
            workspaceRoot: "/home/dev/git/busy-repo",
          }}
          pending
          onCancel={vi.fn()}
        />,
      );
    });
    const standalone = container.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(standalone.getAttribute("aria-busy")).toBe("true");
    const submitBtn = findButtonByText(standalone, "Removing...")!;
    expect(submitBtn.disabled).toBe(true);
    act(() => {
      submitBtn.click();
    });
    expect(deleteProject).toHaveBeenCalledTimes(2);
  });

  it("keeps Settings discard prompt and project removal confirmation mutually exclusive", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const settings = makeSettings({ addProjectBaseDirectory: "/home/dev/git" });
    useCockpitStore.setState({
      providers: [],
      settings,
      settingsModalOpen: true,
      settingsModalTab: "general",
      settingsDirty: false,
      settingsDiscardPrompt: null,
      settingsProjectRemoval: null,
      serverConfig: makeServerConfigState(settings, [], {
        scratchWorkspaceRoot: "/home/dev/.hobotnica/scratch",
      }),
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-1": {
            id: "proj-1",
            title: "alpha",
            workspaceRoot: "/home/dev/git/alpha",
            defaultModelSelection: null,
            scripts: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
      },
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    function ConnectedHarness() {
      const open = useCockpitStore((state) => state.settingsModalOpen);
      const tab = useCockpitStore((state) => state.settingsModalTab);
      const setTab = useCockpitStore((state) => state.setSettingsModalTab);
      const close = useCockpitStore((state) => state.closeSettingsModal);
      return <SettingsModal open={open} tab={tab} onTabChange={setTab} onClose={close} />;
    }

    await act(async () => {
      root.render(<ConnectedHarness />);
    });
    await flushMicrotasks();

    openSection(container, "Projects");
    const baseInput = container.querySelector<HTMLInputElement>("#settings-project-base-dir")!;
    const removeBtn = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Remove project alpha"]')!;

    // Dirty + arm removal -> Escape dismisses only removal while keeping settingsDirty true.
    act(() => {
      setInputValue(baseInput, "/modified");
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(true);
    act(() => {
      removeBtn().click();
    });
    expect(useCockpitStore.getState().settingsProjectRemoval).toEqual({
      projectId: "proj-1",
      pending: false,
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().settingsProjectRemoval).toBeNull();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(useCockpitStore.getState().settingsDirty).toBe(true);

    // Arm removal then switch tab -> clears non-pending removal and opens discard prompt alone.
    act(() => {
      removeBtn().click();
    });
    act(() => {
      container.querySelector<HTMLButtonElement>("#settings-tab-keybindings")!.click();
    });
    expect(useCockpitStore.getState().settingsProjectRemoval).toBeNull();
    expect(useCockpitStore.getState().settingsDiscardPrompt).toBe("keybindings");
    expect(removeBtn().disabled).toBe(true);
    act(() => {
      findButtonByText(container, "Keep editing")!.click();
    });

    // Click Close -> discard banner disables Remove; even if a non-pending removal exists in store,
    // clicking Discard clears it and closes the modal instead of leaving dirty edits marked clean.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Close settings"]')!.click();
    });
    expect(useCockpitStore.getState().settingsDiscardPrompt).toBe("close");
    expect(removeBtn().disabled).toBe(true);
    act(() => {
      useCockpitStore.getState().setSettingsProjectRemoval({ projectId: "proj-1", pending: false });
    });
    act(() => {
      findButtonByText(container, "Discard")!.click();
    });
    expect(useCockpitStore.getState().settingsProjectRemoval).toBeNull();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
    expect(useCockpitStore.getState().settingsDirty).toBe(false);
  });

  it("does not schedule a post-unmount Saved timer when ProjectsSection updateSettings resolves late", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const settings = makeSettings({ addProjectBaseDirectory: "/home/dev/git" });
      const pendingSave = Promise.withResolvers<WireServerSettings>();
      const updateSettings = vi.fn().mockReturnValue(pendingSave.promise);
      useCockpitStore.setState({
        providers: [],
        settings,
        serverConfig: makeServerConfigState(settings, []),
        updateSettings,
        subscribeProviderAuth: vi.fn(),
        unsubscribeProviderAuth: vi.fn(),
      });

      act(() => {
        root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
      });
      openSection(container, "Projects");
      const baseInput = container.querySelector<HTMLInputElement>("#settings-project-base-dir")!;
      act(() => {
        setInputValue(baseInput, "/home/dev/updated");
      });
      act(() => {
        baseInput.form!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      });
      expect(updateSettings).toHaveBeenCalledTimes(1);

      act(() => {
        root.unmount();
      });
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      await act(async () => {
        pendingSave.resolve(settings);
        await Promise.resolve();
      });
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("detects concurrent deletion and modification when editing a roster and supports Reload, Save as copy, and Overwrite", async () => {
    const r1 = {
      id: "r1",
      name: "Review Squad",
      keywords: ["review squad"],
      seats: [{ id: "seat-1", count: 1 }],
    };
    const r2 = {
      id: "r2",
      name: "Unrelated Squad",
      keywords: ["unrelated squad"],
      seats: [{ id: "seat-1", count: 1 }],
    };
    const updateSettings = vi.fn(async (input: { readonly patch: Partial<WireServerSettings> }) => {
      const next = { ...useCockpitStore.getState().settings!, ...input.patch };
      useCockpitStore.setState({ settings: next });
      return next;
    });
    useCockpitStore.setState({
      providers: [],
      settings: makeSettings({ teamRosters: [r1] }),
      updateSettings: updateSettings as never,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    act(() => {
      root.render(<SettingsModal open tab="teams" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    const nameInput = () =>
      container.querySelector<HTMLInputElement>('[aria-label="Roster name"]')!;
    const keywordsInput = () =>
      container.querySelector<HTMLInputElement>('[aria-label="Roster keywords"]')!;

    // (1) Concurrent deletion: never persists teamRosters: [], offers Save as copy.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Edit Review Squad"]')!.click();
    });
    act(() => {
      setInputValue(nameInput(), "Review Squad Edited");
    });
    act(() => {
      useCockpitStore.setState({ settings: makeSettings({ teamRosters: [] }) });
    });
    await act(async () => {
      findButtonByText(container, "Save roster")!.click();
    });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "deleted elsewhere while you were editing it",
    );
    await act(async () => {
      findButtonByText(container, "Save as copy")!.click();
    });
    expect(updateSettings).toHaveBeenCalledWith({
      patch: {
        teamRosters: [
          expect.objectContaining({
            id: "r1-copy",
            name: "Review Squad Edited copy",
          }),
        ],
      },
    });
    expect(container.querySelector("#settings-group-roster-editor")).toBeNull();

    // (2) Concurrent modification: Reload pulls latest, Overwrite replaces r1 while keeping r2.
    updateSettings.mockClear();
    act(() => {
      useCockpitStore.setState({ settings: makeSettings({ teamRosters: [r1] }) });
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Edit Review Squad"]')!.click();
    });
    act(() => {
      setInputValue(nameInput(), "Local Rename");
    });
    const remoteModifiedR1 = { ...r1, keywords: ["remote keyword"] };
    act(() => {
      useCockpitStore.setState({
        settings: makeSettings({ teamRosters: [remoteModifiedR1, r2] }),
      });
    });
    await act(async () => {
      findButtonByText(container, "Save roster")!.click();
    });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "changed elsewhere while you were editing it",
    );

    act(() => {
      findButtonByText(container, "Reload")!.click();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(nameInput().value).toBe("Review Squad");
    expect(keywordsInput().value).toBe("remote keyword");
    expect(useCockpitStore.getState().settingsDirty).toBe(false);

    // Edit again and trigger Overwrite against another remote change.
    act(() => {
      setInputValue(nameInput(), "Local Overwrite");
    });
    act(() => {
      useCockpitStore.setState({
        settings: makeSettings({
          teamRosters: [{ ...remoteModifiedR1, keywords: ["remote v2"] }, r2],
        }),
      });
    });
    await act(async () => {
      findButtonByText(container, "Save roster")!.click();
    });
    expect(updateSettings).not.toHaveBeenCalled();
    await act(async () => {
      findButtonByText(container, "Overwrite")!.click();
    });
    expect(updateSettings).toHaveBeenCalledWith({
      patch: {
        teamRosters: [expect.objectContaining({ id: "r1", name: "Local Overwrite" }), r2],
      },
    });

    // (3) Unrelated addition while editing r1 merges cleanly without conflict.
    updateSettings.mockClear();
    const currentR1 = useCockpitStore.getState().settings!.teamRosters![0]!;
    act(() => {
      useCockpitStore.setState({ settings: makeSettings({ teamRosters: [currentR1] }) });
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Edit Local Overwrite"]')!
        .click();
    });
    act(() => {
      setInputValue(nameInput(), "Merged Cleanly");
    });
    act(() => {
      useCockpitStore.setState({ settings: makeSettings({ teamRosters: [currentR1, r2] }) });
    });
    await act(async () => {
      findButtonByText(container, "Save roster")!.click();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(updateSettings).toHaveBeenCalledWith({
      patch: {
        teamRosters: [expect.objectContaining({ id: "r1", name: "Merged Cleanly" }), r2],
      },
    });
  });

  it("omits archived project dictionaries and keeps Voice shortcut capture listener stable across re-renders", async () => {
    const settings = voiceSettings();
    useCockpitStore.setState({
      settings,
      providers: [],
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-active": {
            id: "proj-active",
            title: "Active Repo",
            workspaceRoot: "/home/dev/git/active",
            defaultModelSelection: null,
            scripts: [],
            voiceDictionary: [{ term: "ActiveTerm" }],
            createdAt: T0,
            updatedAt: T0,
          },
          "proj-archived": {
            id: "proj-archived",
            title: "Archived Repo",
            workspaceRoot: "/home/dev/git/archived",
            archivedAt: T0,
            defaultModelSelection: null,
            scripts: [],
            voiceDictionary: [{ term: "ArchivedTerm" }],
            createdAt: T0,
            updatedAt: T0,
          },
        },
      },
      getVoiceStatus: vi.fn().mockResolvedValue(null),
      updateSettings: vi.fn().mockResolvedValue(settings),
    });

    act(() => {
      root.render(<SettingsModal open tab="voice" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    await act(() => vi.dynamicImportSettled());

    const dictionary = container.querySelector("#settings-group-voice-dictionary")!;
    expect(dictionary.textContent).toContain("Active Repo");
    expect(dictionary.textContent).toContain("ActiveTerm");
    expect(dictionary.textContent).not.toContain("Archived Repo");
    expect(dictionary.textContent).not.toContain("ArchivedTerm");

    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const countKeydownCapture = (spy: typeof addSpy) =>
      spy.mock.calls.filter(([type, , capture]) => type === "keydown" && capture === true).length;

    const shortcutGroup = container.querySelector("#settings-group-voice-shortcut")!;
    act(() => {
      findButtonByText(shortcutGroup, "Record shortcut")!.click();
    });
    expect(countKeydownCapture(addSpy)).toBe(1);
    expect(countKeydownCapture(removeSpy)).toBe(0);

    // Re-render via unrelated store updates while recording: listener must not tear down/re-attach.
    act(() => {
      useCockpitStore.setState({
        providers: [makeSettingsProvider({ instanceId: "codex" })],
      });
    });
    act(() => {
      useCockpitStore.setState({
        settings: { ...settings, sidebarAutoSettleAfterDays: 14 },
      });
    });
    expect(countKeydownCapture(addSpy)).toBe(1);
    expect(countKeydownCapture(removeSpy)).toBe(0);
  });

  it("clears the dirty flag when another surface switches the open settings tab", () => {
    useCockpitStore.setState({
      settingsModalOpen: true,
      settingsModalTab: "teams",
      settingsDirty: true,
      settingsDiscardPrompt: "close",
    });
    useCockpitStore.getState().openSettingsModal("teams");
    expect(useCockpitStore.getState().settingsDirty).toBe(true);
    useCockpitStore.getState().openSettingsModal("general");
    expect(useCockpitStore.getState()).toMatchObject({
      settingsModalTab: "general",
      settingsDirty: false,
      settingsDiscardPrompt: null,
    });
  });

  it("splits General into arrow-key sub-sections that keep drafts mounted and maps the legacy bridge link to Integrations", () => {
    const settings = makeSettings();
    useCockpitStore.setState({
      providers: [],
      settings,
      serverConfig: makeServerConfigState(settings, []),
    });
    const onTabChange = vi.fn();
    act(() => {
      root.render(<SettingsModal open tab="general" onTabChange={onTabChange} onClose={vi.fn()} />);
    });

    const subnav = container.querySelector('[role="tablist"][aria-label="General sections"]')!;
    const sections = Array.from(subnav.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(sections.map((tab) => tab.textContent?.trim())).toEqual([
      "Interface",
      "Defaults",
      "Projects",
      "Integrations",
      "System",
    ]);
    const panelFor = (tab: HTMLButtonElement) =>
      container.querySelector<HTMLElement>(`#${tab.getAttribute("aria-controls")}`)!;
    const visibleSections = () =>
      sections.filter((tab) => !panelFor(tab).hidden).map((tab) => tab.textContent?.trim());
    expect(visibleSections()).toEqual(["Interface"]);
    expect(sections.map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    expect(container.querySelector("h2")?.textContent).toBe("Interface");

    openSection(container, "Projects");
    expect(container.querySelector("h2")?.textContent).toBe("Projects");
    const baseDir = container.querySelector<HTMLInputElement>("#settings-project-base-dir")!;
    act(() => {
      setInputValue(baseDir, "/home/dev/scratch");
    });

    const press = (tab: HTMLButtonElement, key: string) => {
      act(() => {
        tab.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      });
    };
    press(sections[2]!, "ArrowRight");
    expect(visibleSections()).toEqual(["Integrations"]);
    expect(document.activeElement).toBe(sections[3]);
    press(sections[3]!, "End");
    expect(visibleSections()).toEqual(["System"]);
    press(sections[4]!, "ArrowRight");
    expect(visibleSections()).toEqual(["Interface"]);
    press(sections[0]!, "ArrowLeft");
    expect(document.activeElement).toBe(sections[4]);
    press(sections[4]!, "Home");
    expect(visibleSections()).toEqual(["Interface"]);
    openSection(container, "Projects");
    expect(baseDir.value).toBe("/home/dev/scratch");
    expect(onTabChange).not.toHaveBeenCalled();

    act(() => {
      root.render(<SettingsModal open tab="bridge" onTabChange={onTabChange} onClose={vi.fn()} />);
    });
    expect(visibleSections()).toEqual(["Integrations"]);
    expect(primarySettingsTabs(container)[1]!.getAttribute("aria-selected")).toBe("true");
    act(() => {
      sectionTab(container, "Defaults").click();
    });
    expect(onTabChange).toHaveBeenCalledWith("general");
    act(() => {
      root.render(<SettingsModal open tab="general" onTabChange={onTabChange} onClose={vi.fn()} />);
    });
    expect(visibleSections()).toEqual(["Defaults"]);
  });

  it("keeps provider configuration behind a disclosure that opens for providers needing attention", () => {
    const grok = makeSettingsProvider({ instanceId: "grok", driver: "grok", displayName: "Grok" });
    const brokenGrok = makeSettingsProvider({
      instanceId: "work",
      driver: "grok",
      displayName: "Work",
      status: "error",
      message: "Grok exited with code 1",
    });
    useCockpitStore.setState({ settings: makeSettings(), providers: [grok, brokenGrok] });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const disclosure = (key: string) => {
      const card = container.querySelector(`[data-provider-card="${key}"]`)!;
      const button = card.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
      const panel = container.querySelector<HTMLElement>(
        `#${button.getAttribute("aria-controls")}`,
      )!;
      return { card, button, panel };
    };

    const ready = disclosure("grok");
    expect(ready.card.getAttribute("data-tone")).toBe("ready");
    expect(ready.button.getAttribute("aria-expanded")).toBe("false");
    expect(ready.panel.hidden).toBe(true);
    expect(ready.panel.querySelector('input[placeholder="grok"]')).not.toBeNull();
    act(() => {
      ready.button.click();
    });
    expect(ready.button.getAttribute("aria-expanded")).toBe("true");
    expect(ready.panel.hidden).toBe(false);

    const broken = disclosure("work");
    expect(broken.card.getAttribute("data-tone")).toBe("fail");
    expect(broken.button.getAttribute("aria-expanded")).toBe("true");
    expect(broken.panel.hidden).toBe(false);
    const path = broken.panel.querySelector<HTMLInputElement>('input[placeholder="grok"]')!;
    act(() => path.focus());
    act(() => useCockpitStore.setState({ providers: [grok, { ...brokenGrok, status: "ready" }] }));
    expect(broken.panel.hidden).toBe(false);
    expect(document.activeElement).toBe(path);
    act(() => {
      broken.button.click();
    });
    expect(broken.panel.hidden).toBe(true);

    const jump = container.querySelector('[aria-label="Jump to provider"]')!;
    act(() => {
      findButtonByText(jump, "Work")!.click();
    });
    expect(document.activeElement).toBe(broken.card);
  });

  it("renders Phase 5 Theme selector with scheme/fallback status, Integrations switches, and excludes githobotnica from generic file-editor defaults", async () => {
    expect(resolvePreferredEditor(["githobotnica", "vscode", "file-manager"])).toBe("vscode");
    expect(resolvePreferredEditor(["githobotnica"])).toBe("file-manager");

    const settings = makeSettings({
      themePreference: "nightrunner",
      waylandPresence: false,
    });
    const config = makeServerConfig(settings, [], {
      availableEditors: ["githobotnica", "vscode", "file-manager"],
    });
    const updateSettings = vi.fn(async () => settings);
    const openInEditor = vi.fn(async () => undefined);

    useCockpitStore.setState({
      settings,
      serverConfig: {
        ...createInitialServerConfigState(),
        config,
        settings,
      },
      serverTheme: { active: "nightrunner" },
      updateSettings,
      openInEditor,
    });

    act(() => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const themeGroup = container.querySelector<HTMLElement>('[role="group"][aria-label="Theme"]')!;
    expect(
      Array.from(themeGroup.querySelectorAll("button")).map((button) => [
        button.textContent,
        button.getAttribute("aria-pressed"),
      ]),
    ).toEqual([
      ["Nightrunner (default)", "true"],
      ["Obsidian", "false"],
      ["Caelestia M3 (live)", "false"],
    ]);
    expect(container.querySelector("[data-theme-status]")).toBeNull();

    await act(async () => {
      findButtonByText(themeGroup, "Obsidian")!.click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith({ patch: { themePreference: "obsidian" } });

    const caelestiaBtn = findButtonByText(container, "Caelestia M3 (live)")!;
    expect(caelestiaBtn).toBeDefined();
    await act(async () => {
      caelestiaBtn.click();
    });
    expect(updateSettings).toHaveBeenCalledWith({
      patch: { themePreference: "caelestia" },
    });

    act(() => {
      useCockpitStore.setState({
        settings: { ...settings, themePreference: "caelestia" },
        serverTheme: { active: "nightrunner", fallbackReason: "insufficient_contrast" },
      });
    });
    expect(container.querySelector('[data-theme-status="fallback"]')?.textContent).toBe(
      "Fallback to Nightrunner: insufficient_contrast",
    );

    const hudGroup = container.querySelector<HTMLElement>(
      '[role="group"][aria-label="HUD intensity"]',
    )!;
    expect(findButtonByText(hudGroup, "Tactical")?.getAttribute("aria-pressed")).toBe("true");
    act(() => {
      findButtonByText(hudGroup, "Overdrive")!.click();
    });
    expect(useCockpitStore.getState().hudIntensity).toBe("overdrive");
    expect(useCockpitStore.getState().uiPrefs.hudIntensity).toBe("overdrive");
    expect(document.documentElement.dataset.hud).toBe("overdrive");
    expect(findButtonByText(hudGroup, "Overdrive")?.getAttribute("aria-pressed")).toBe("true");
    act(() => {
      findButtonByText(hudGroup, "Stealth")!.click();
    });
    expect(document.documentElement.dataset.hud).toBe("stealth");

    act(() => {
      useCockpitStore.setState({
        settings: { ...settings, themePreference: "caelestia" },
        serverTheme: {
          active: "caelestia",
          schemeName: "Nocturne M3",
          mode: "dark",
          updatedAt: T0,
          tokens: { "--surface-canvas": "#121318" },
          htmlRenderTheme: { "--background": "#121318" },
        },
      });
    });
    expect(container.querySelector('[data-theme-status="caelestia"]')?.textContent).toContain(
      "Nocturne M3",
    );

    const waylandSwitch = container.querySelector<HTMLButtonElement>("#settings-wayland-presence")!;
    expect(waylandSwitch.getAttribute("aria-checked")).toBe("false");
    expect(container.querySelector("#settings-claudeville-follow-thread")).toBeNull();
    expect(container.querySelector("#settings-githobotnica-follow-repo")).toBeNull();

    await act(async () => {
      waylandSwitch.click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith({ patch: { waylandPresence: true } });

    expect(container.querySelector("#settings-external-dictation")).toBeNull();

    const notificationsGroup = container.querySelector<HTMLElement>(
      '[role="group"][aria-label="Desktop notifications"]',
    )!;
    expect(notificationsGroup).not.toBeNull();
    const offBtn = findButtonByText(notificationsGroup, "Off")!;
    const needsYouBtn = findButtonByText(notificationsGroup, "Needs you")!;
    const allBtn = findButtonByText(notificationsGroup, "All")!;
    expect(offBtn.getAttribute("aria-pressed")).toBe("true");
    expect(needsYouBtn.getAttribute("aria-pressed")).toBe("false");
    expect(allBtn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      needsYouBtn.click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: { desktopNotifications: "needs-you" },
    });

    await act(async () => {
      allBtn.click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: { desktopNotifications: "all" },
    });

    act(() => {
      useCockpitStore.setState({
        settings: { ...settings, desktopNotifications: "all" },
      });
    });
    expect(allBtn.getAttribute("aria-pressed")).toBe("true");
    expect(offBtn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      offBtn.click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: { desktopNotifications: "off" },
    });

    // Opening settings.json must pick vscode, never repo-only githobotnica.
    const openJsonBtn = findButtonByText(container, "Open settings.json in editor")!;
    act(() => {
      openJsonBtn.click();
    });
    expect(openInEditor).toHaveBeenCalledWith({
      editor: "vscode",
      cwd: expect.stringContaining("settings.json"),
    });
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
      createRpcClient: () => ({ callUnary }) as unknown as CockpitRpcClient,
    });
    await store.getState().refreshProviders({ fresh: true, refreshModels: true });
    expect(store.getState().modelRefreshErrors).toEqual({ codex: "boom", claudeAgent: "nope" });
    await store.getState().refreshProviders({ instanceId: "codex", refreshModels: true });
    expect(store.getState().modelRefreshErrors).toEqual({ claudeAgent: "nope" });
  });
});

describe("provider settings target navigation", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  afterEach(() => {
    clearProviderSettingsTarget();
  });

  function renderConnectedModal() {
    function Harness() {
      const open = useCockpitStore((state) => state.settingsModalOpen);
      const tab = useCockpitStore((state) => state.settingsModalTab);
      const setTab = useCockpitStore((state) => state.setSettingsModalTab);
      const close = useCockpitStore((state) => state.closeSettingsModal);
      return <SettingsModal open={open} tab={tab} onTabChange={setTab} onClose={close} />;
    }
    act(() => {
      root.render(<Harness />);
    });
  }

  it("restores the generic diagnostics trigger even if the workspace becomes inert before mount", () => {
    const button = document.createElement("button");
    document.body.appendChild(button);
    try {
      button.focus();
      requestGridSettings("general", button, useCockpitStore.getState().openSettingsModal);
      button.blur();
      renderConnectedModal();
      expect(document.activeElement).not.toBe(button);
      act(() => useCockpitStore.getState().closeSettingsModal());
      expect(document.activeElement).toBe(button);
    } finally {
      button.remove();
    }
  });

  it("targets an exact instance in Connections or Limits & routing, restores focus on close, and resets intent for generic opens", () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Inspect provider";
    document.body.appendChild(trigger);
    trigger.focus();

    const settings = makeSettings();
    const providers = [
      makeSettingsProvider({ instanceId: "codex", driver: "codex", displayName: "Codex Personal" }),
      makeSettingsProvider({
        instanceId: "codex-work",
        driver: "codex",
        displayName: "Codex Work",
      }),
      makeSettingsProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        displayName: "Claude",
      }),
    ];
    useCockpitStore.setState({
      settings,
      providers,
      settingsModalOpen: false,
      settingsModalTab: "general",
      getQuotaPools: vi.fn().mockResolvedValue([]),
    });

    try {
      renderConnectedModal();

      // Target the second Codex instance specifically -> focuses codex-work, not codex.
      act(() => {
        requestProviderSettings("codex-work", "connections");
        // App makes the workspace inert before the lazy Settings content can capture focus.
        trigger.blur();
      });
      const codexCard = container.querySelector<HTMLElement>('[data-provider-card="codex"]')!;
      const workCard = container.querySelector<HTMLElement>('[data-provider-card="codex-work"]')!;
      expect(document.activeElement).toBe(workCard);
      expect(workCard.dataset.targeted).toBe("true");
      expect(workCard.dataset.providerInstance).toBe("codex-work");
      expect(codexCard.dataset.targeted).toBeUndefined();
      expect(codexCard.textContent).toContain("codex");
      expect(workCard.textContent).toContain("codex-work");

      // While already open on Providers, jump directly to Limits & routing.
      act(() => {
        requestProviderSettings("claudeAgent", "limits");
      });
      const limitsPanel = container.querySelector<HTMLElement>("#settings-section-limits")!;
      const limitsFocus = container.querySelector<HTMLElement>(
        '[data-limits-focus-target="true"]',
      )!;
      expect(limitsPanel.hidden).toBe(false);
      expect(document.activeElement).toBe(limitsFocus);
      expect(limitsFocus.dataset.targetedInstance).toBe("claudeAgent");
      expect(limitsFocus.textContent).toContain("Reviewing claudeAgent");
      expect(limitsFocus.textContent).toContain("Failover settings are shared across providers.");

      // Closing restores focus to the triggering button and resets intent.
      act(() => {
        useCockpitStore.getState().closeSettingsModal();
      });
      expect(document.activeElement).toBe(trigger);

      // Subsequent generic open lands on Connections with no stale card highlight.
      act(() => {
        useCockpitStore.getState().openSettingsModal("providers");
      });
      expect(container.querySelector<HTMLElement>("#settings-section-connections")!.hidden).toBe(
        false,
      );
      expect(container.querySelector('[data-targeted="true"]')).toBeNull();
    } finally {
      trigger.remove();
    }
  });

  it("preserves provider settings target under React StrictMode mount replay", () => {
    const settings = makeSettings();
    const providers = [
      makeSettingsProvider({ instanceId: "codex", driver: "codex", displayName: "Codex" }),
    ];
    useCockpitStore.setState({
      settings,
      providers,
      settingsModalOpen: false,
      settingsModalTab: "general",
      getQuotaPools: vi.fn().mockResolvedValue([]),
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    function StrictConnectedHarness() {
      const open = useCockpitStore((state) => state.settingsModalOpen);
      const tab = useCockpitStore((state) => state.settingsModalTab);
      const setTab = useCockpitStore((state) => state.setSettingsModalTab);
      const close = useCockpitStore((state) => state.closeSettingsModal);
      return (
        <StrictMode>
          {open ? <SettingsModal open tab={tab} onTabChange={setTab} onClose={close} /> : null}
        </StrictMode>
      );
    }

    act(() => {
      requestProviderSettings("codex", "limits");
    });
    act(() => {
      root.render(<StrictConnectedHarness />);
    });

    const limitsPanel = container.querySelector<HTMLElement>("#settings-section-limits")!;
    const limitsFocus = container.querySelector<HTMLElement>('[data-limits-focus-target="true"]')!;
    expect(limitsPanel.hidden).toBe(false);
    expect(limitsFocus.dataset.targetedInstance).toBe("codex");
    expect(document.activeElement).toBe(limitsFocus);

    act(() => {
      useCockpitStore.getState().closeSettingsModal();
    });
    act(() => {
      useCockpitStore.getState().openSettingsModal("providers");
    });
    expect(container.querySelector<HTMLElement>("#settings-section-connections")!.hidden).toBe(
      false,
    );
    expect(container.querySelector('[data-targeted="true"]')).toBeNull();
  });

  it("preserves unsaved edits across Connections/Limits navigation and multiple instances sharing a driver", async () => {
    const settings = makeSettings({
      providerInstances: {
        grok: {
          driver: "grok",
          displayName: "Grok Primary",
          enabled: true,
          config: { binaryPath: "/usr/bin/grok" },
        },
        "grok-work": {
          driver: "grok",
          displayName: "Grok Work",
          enabled: true,
          config: { binaryPath: "/opt/grok-work" },
        },
        deepseek: {
          driver: "deepseek",
          displayName: "DeepSeek Primary",
          enabled: true,
          config: { binaryPath: "/usr/bin/dsh" },
        },
        "deepseek-work": {
          driver: "deepseek",
          displayName: "DeepSeek Work",
          enabled: true,
          config: { binaryPath: "/opt/dsh-work" },
        },
      },
    });
    const providers = [
      makeSettingsProvider({ instanceId: "grok", driver: "grok", displayName: "Grok Primary" }),
      makeSettingsProvider({ instanceId: "grok-work", driver: "grok", displayName: "Grok Work" }),
      makeSettingsProvider({
        instanceId: "deepseek",
        driver: "deepseek",
        displayName: "DeepSeek Primary",
      }),
      makeSettingsProvider({
        instanceId: "deepseek-work",
        driver: "deepseek",
        displayName: "DeepSeek Work",
      }),
    ];
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue(providers);
    useCockpitStore.setState({
      settings,
      providers,
      settingsModalOpen: true,
      settingsModalTab: "providers",
      updateSettings,
      refreshProviders,
      getQuotaPools: vi.fn().mockResolvedValue([]),
    });

    renderConnectedModal();

    const grokCard = container.querySelector<HTMLElement>('[data-provider-card="grok"]')!;
    const grokWorkCard = container.querySelector<HTMLElement>('[data-provider-card="grok-work"]')!;
    const dsCard = container.querySelector<HTMLElement>('[data-provider-card="deepseek"]')!;
    const dsWorkCard = container.querySelector<HTMLElement>(
      '[data-provider-card="deepseek-work"]',
    )!;

    const grokInput = grokCard.querySelector<HTMLInputElement>('input[placeholder="grok"]')!;
    const grokWorkInput = grokWorkCard.querySelector<HTMLInputElement>(
      'input[placeholder="grok"]',
    )!;
    const dsKeyInput = dsCard.querySelector<HTMLInputElement>(
      'input[aria-label="DeepSeek API key"]',
    )!;
    const dsWorkKeyInput = dsWorkCard.querySelector<HTMLInputElement>(
      'input[aria-label="DeepSeek API key"]',
    )!;

    act(() => {
      setInputValue(grokInput, "/custom/grok-primary");
      setInputValue(grokWorkInput, "/custom/grok-work");
      setInputValue(dsKeyInput, "sk-primary-draft");
      setInputValue(dsWorkKeyInput, "sk-work-draft");
    });

    // Jump to Limits & routing and back to each instance -> every unsaved edit survives.
    act(() => {
      requestProviderSettings("grok-work", "limits");
    });
    expect(container.querySelector<HTMLElement>("#settings-section-limits")!.hidden).toBe(false);

    act(() => {
      requestProviderSettings("grok", "connections");
    });
    expect(document.activeElement).toBe(grokCard);
    expect(grokInput.value).toBe("/custom/grok-primary");
    expect(grokWorkInput.value).toBe("/custom/grok-work");
    expect(dsKeyInput.value).toBe("sk-primary-draft");
    expect(dsWorkKeyInput.value).toBe("sk-work-draft");

    // Saving grok primary writes only grok primary and leaves grok-work's unsaved edit intact.
    await act(async () => {
      findButtonByText(grokCard, /^Save$/)!.click();
    });
    expect(updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        providerInstanceMutation: expect.objectContaining({
          instanceId: "grok",
          instance: expect.objectContaining({ config: { binaryPath: "/custom/grok-primary" } }),
        }),
      }),
    );
    expect(grokWorkInput.value).toBe("/custom/grok-work");
    expect(dsKeyInput.value).toBe("sk-primary-draft");
    expect(dsWorkKeyInput.value).toBe("sk-work-draft");
  });

  it.each([
    ["localhost", "openExternal"],
    ["127.0.0.1", "openExternal"],
    ["::1", "openExternal"],
    ["[::1]", "openExternal"],
    ["127.0.0.2", "window.open"],
    ["[::ffff:7f00:1]", "window.open"],
    ["localhost.", "window.open"],
  ] as const)("routes Google sign-in on hostname %s via %s", async (hostname, expectedRoute) => {
    const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=loopback-check";
    const provider = makeSettingsProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      status: "warning",
      auth: { status: "unauthenticated" },
      models: [],
    });
    const authState: WireProviderAuthState = {
      instanceId: "antigravity",
      phase: "waiting",
      flowId: "flow-loopback-1",
      authorizationUrl: authUrl,
      expiresAt: T0,
      message: "Open Google sign-in.",
      interaction: {
        type: "credentials",
        id: "flow-loopback-1",
        fields: [{ name: "code", label: "Authorization code", secret: false }],
      },
    };
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const windowOpenSpy = vi.spyOn(window, "open").mockReturnValue(null);

    useCockpitStore.setState({ openExternal });

    const originalLocation = window.location;
    vi.stubGlobal("location", { ...originalLocation, hostname });
    try {
      act(() => {
        root.render(
          <AntigravityAuthControls
            instanceId="antigravity"
            provider={provider}
            authState={authState}
          />,
        );
      });
      const openLinkBtn = findButtonByText(container, "Open Google sign-in")!;
      await act(async () => {
        openLinkBtn.click();
      });
      if (expectedRoute === "openExternal") {
        expect(openExternal).toHaveBeenCalledTimes(1);
        expect(openExternal).toHaveBeenCalledWith(authUrl);
        expect(windowOpenSpy).not.toHaveBeenCalled();
      } else {
        expect(windowOpenSpy).toHaveBeenCalledTimes(1);
        expect(windowOpenSpy).toHaveBeenCalledWith(authUrl, "_blank", "noopener,noreferrer");
        expect(openExternal).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
      windowOpenSpy.mockRestore();
    }
  });
});
