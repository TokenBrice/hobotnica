import { act } from "react";
import type { Root } from "react-dom/client";
import type { WireServerUpdateSettingsInput } from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { SettingsModal } from "./SettingsModal.tsx";
import {
  T0,
  findButtonByText,
  makeSettings,
  makeSettingsProvider,
  setInputValue,
  setSelectValue,
} from "../testUtils/settingsTestHelpers.ts";

describe("SettingsModal voice", () => {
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
    const local = {
      baseUrl: "http://127.0.0.1:8000",
      model: "mistralai/Voxtral-Mini-4B-Realtime-2602",
      finalPass: { enabled: false, baseUrl: null, model: null, sendPrompt: true },
    };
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
    // Clicking the consent title or legal paragraph must not toggle consent; only the switch does.
    const consentLabel = group.querySelector<HTMLElement>("#settings-voice-cleanup-enabled-label")!;
    const consentDesc = group.querySelector<HTMLElement>("#settings-voice-cleanup-enabled-desc")!;
    expect(consentLabel.closest(".stg-row-text")?.getAttribute("data-toggles")).toBeNull();
    const callsBeforeTextClick = updateSettings.mock.calls.length;
    await act(async () => {
      consentLabel.click();
      consentDesc.click();
    });
    expect(updateSettings).toHaveBeenCalledTimes(callsBeforeTextClick);
    await act(async () => toggle.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {
        voice: {
          cleanup: {
            enabled: true,
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            consentedAt: expect.any(String),
          },
        },
      },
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

  it("adds prompt-only hints and edits them in place with draft-safe cancel and non-blocking warnings", async () => {
    const settings = voiceSettings();
    const first = { term: "TypeScript", aliases: ["type script"] };
    const updateSettings = vi.fn(async ({ patch }: WireServerUpdateSettingsInput) => {
      const next = {
        ...settings,
        voice: { ...settings.voice!, customWords: patch.voice!.customWords! },
      };
      useCockpitStore.setState({ settings: next });
      return next;
    });
    useCockpitStore.setState({
      settings: { ...settings, voice: { ...settings.voice!, customWords: [first] } },
      updateSettings,
      getVoiceStatus: vi.fn().mockResolvedValue(null),
    });
    act(() =>
      root.render(<SettingsModal open tab="voice" onTabChange={vi.fn()} onClose={vi.fn()} />),
    );
    await act(() => vi.dynamicImportSettled());
    const dictionary = container.querySelector("#settings-group-voice-dictionary")!;
    const term = () => dictionary.querySelector<HTMLInputElement>('[aria-label="Term"]')!;
    const aliases = () =>
      dictionary.querySelector<HTMLInputElement>('[aria-label="Aliases (comma-separated)"]')!;
    const toggle = () => dictionary.querySelector<HTMLButtonElement>('[role="switch"]')!;
    const warning = () => dictionary.querySelector('[data-tone="warn"]');
    const edit = () =>
      dictionary.querySelector<HTMLButtonElement>('[aria-label="Edit Go"]')!.click();

    act(() => setInputValue(term(), "type-script"));
    expect(warning()?.textContent).toContain("type script");
    act(() => {
      setInputValue(term(), "Go");
      setInputValue(aliases(), "go lang");
      toggle().click();
    });
    expect(warning()).toBeNull();
    await act(async () => findButtonByText(dictionary, "Add")!.click());
    const go = { term: "Go", aliases: ["go lang"], promptOnly: true };
    expect(updateSettings).toHaveBeenCalledWith({ patch: { voice: { customWords: [first, go] } } });
    expect(dictionary.querySelector("[data-nested] .stg-stamp")?.textContent).toBe("Prompt only");
    expect(toggle().getAttribute("aria-checked")).toBe("false");

    act(() => setInputValue(term(), "Unfinished"));
    act(edit);
    expect([term().value, aliases().value, toggle().getAttribute("aria-checked")]).toEqual([
      "Go",
      "go lang",
      "true",
    ]);
    expect(warning()).toBeNull();
    act(() => setInputValue(term(), "Discard"));
    act(() => findButtonByText(dictionary, "Cancel")!.click());
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(term().value).toBe("Unfinished");
    act(() => setInputValue(term(), ""));
    act(edit);
    expect(useCockpitStore.getState().settingsDirty).toBe(false);
    act(() => {
      setInputValue(term(), "Golang");
      setInputValue(aliases(), "go, TYPE SCRIPT");
      toggle().click();
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(true);
    expect(warning()?.textContent).toContain("type script");
    await act(async () => findButtonByText(dictionary, "Save")!.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {
        voice: { customWords: [first, { term: "Golang", aliases: ["go", "TYPE SCRIPT"] }] },
      },
    });
    expect(dictionary.querySelector("[data-nested] .stg-stamp")).toBeNull();
    expect(useCockpitStore.getState().settingsDirty).toBe(false);
    expect(warning()).toBeNull();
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
    expect(testVoiceEndpoint).toHaveBeenCalledWith({ baseUrl: local.baseUrl, model: local.model });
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

  it("configures, tests and clears the offline final pass", async () => {
    const settings = voiceSettings();
    const live = { baseUrl: settings.voice!.local.baseUrl, model: settings.voice!.local.model };
    // Merges the final-pass patch the way the server does, so saves round-trip through the store.
    const updateSettings = vi.fn(async ({ patch }: WireServerUpdateSettingsInput) => {
      const current = useCockpitStore.getState().settings!;
      const voice = current.voice!;
      const next = {
        ...current,
        voice: {
          ...voice,
          local: {
            ...voice.local,
            finalPass: { ...voice.local.finalPass, ...patch.voice?.local?.finalPass },
          },
        },
      };
      useCockpitStore.setState({ settings: next });
      return next;
    });
    const testVoiceEndpoint = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, latencyMs: 34 })
      .mockResolvedValueOnce({ ok: false, latencyMs: 0, detail: "Final pass refused" })
      .mockResolvedValue({ ok: true, latencyMs: 55 });
    useCockpitStore.setState({
      settings,
      updateSettings,
      testVoiceEndpoint,
      getVoiceStatus: vi.fn().mockResolvedValue(null),
    });
    act(() =>
      root.render(<SettingsModal open tab="voice" onTabChange={vi.fn()} onClose={vi.fn()} />),
    );
    await act(() => vi.dynamicImportSettled());
    const input = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`);
    const toggle = (id: string) => container.querySelector<HTMLButtonElement>(`#${id}`)!;
    const finalPassPatch = (finalPass: object) => ({ patch: { voice: { local: { finalPass } } } });

    expect(input("settings-voice-final-pass-url")).toBeNull();
    await act(async () => toggle("settings-voice-final-pass-enabled").click());
    expect(updateSettings).toHaveBeenLastCalledWith(finalPassPatch({ enabled: true }));
    const url = input("settings-voice-final-pass-url")!;
    const model = input("settings-voice-final-pass-model")!;
    const liveUrl = input("settings-voice-url")!;
    expect([url.value, model.value]).toEqual(["", ""]);
    expect(url.getAttribute("aria-invalid")).toBe("false");

    const probe = findButtonByText(container, "Test final pass")!;
    const save = findButtonByText(probe.parentElement!, /^Save$/)!;
    expect(save.disabled).toBe(true);
    await act(async () => probe.click());
    expect(testVoiceEndpoint).toHaveBeenLastCalledWith(live);
    expect(container.textContent).toContain("OK · 34 ms");
    // An inherited endpoint follows live edits, so its result and validity must too.
    act(() => setInputValue(liveUrl, "https://example.com"));
    expect(container.textContent).not.toContain("OK · 34 ms");
    expect(probe.disabled).toBe(true);
    act(() => setInputValue(liveUrl, live.baseUrl));
    expect(useCockpitStore.getState().settingsDirty).toBe(false);

    act(() => setInputValue(url, "https://example.com"));
    expect(url.getAttribute("aria-invalid")).toBe("true");
    expect(probe.disabled).toBe(true);
    expect(save.disabled).toBe(true);
    expect(useCockpitStore.getState().settingsDirty).toBe(true);

    const custom = { baseUrl: "http://127.0.0.1:8001", model: "large-v3" };
    act(() => {
      setInputValue(url, ` ${custom.baseUrl} `);
      setInputValue(model, custom.model);
    });
    expect(url.getAttribute("aria-invalid")).toBe("false");
    await act(async () => probe.click());
    expect(testVoiceEndpoint).toHaveBeenLastCalledWith(custom);
    expect(container.textContent).toContain("Final pass refused");
    await act(async () => save.click());
    expect(updateSettings).toHaveBeenLastCalledWith(finalPassPatch(custom));
    expect([url.value, model.value]).toEqual([custom.baseUrl, custom.model]);
    expect(save.disabled).toBe(true);
    expect(useCockpitStore.getState().settingsDirty).toBe(false);

    await act(async () => toggle("settings-voice-final-pass-prompt").click());
    expect(updateSettings).toHaveBeenLastCalledWith(finalPassPatch({ sendPrompt: false }));
    expect(toggle("settings-voice-final-pass-prompt").getAttribute("aria-checked")).toBe("false");

    act(() => {
      setInputValue(url, "");
      setInputValue(model, "");
    });
    await act(async () => save.click());
    expect(updateSettings).toHaveBeenLastCalledWith(finalPassPatch({ baseUrl: null, model: null }));
    await act(async () => probe.click());
    expect(testVoiceEndpoint).toHaveBeenLastCalledWith(live);
    expect(container.textContent).toContain("OK · 55 ms");
  });

  it("drops a final pass result that settles after the voice runtime epoch changes", async () => {
    const settings = voiceSettings();
    const voice = settings.voice!;
    const local = { ...voice.local, finalPass: { ...voice.local.finalPass, enabled: true } };
    let settle!: (result: { ok: boolean; latencyMs: number }) => void;
    const runtime = useCockpitStore.getState().getVoiceRuntime();
    const getVoiceRuntime = vi.fn(() => runtime);
    useCockpitStore.setState({
      settings: { ...settings, voice: { ...voice, local } },
      getVoiceRuntime,
      getVoiceStatus: vi.fn().mockResolvedValue(null),
      testVoiceEndpoint: () => new Promise((resolve) => (settle = resolve)),
    });
    act(() =>
      root.render(<SettingsModal open tab="voice" onTabChange={vi.fn()} onClose={vi.fn()} />),
    );
    await act(() => vi.dynamicImportSettled());
    const probe = findButtonByText(container, "Test final pass")!;
    act(() => probe.click());
    expect(probe.disabled).toBe(true);
    expect(probe.textContent).toBe("Testing...");
    getVoiceRuntime.mockReturnValue({ ...runtime, epoch: runtime.epoch + 1 });
    await act(async () => settle({ ok: true, latencyMs: 34 }));
    expect(container.textContent).not.toContain("OK · 34 ms");
    expect(probe.disabled).toBe(false);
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

  it("clears hidden dirty state when disabling offline final pass", async () => {
    const base = voiceSettings();
    const enabled = {
      ...base,
      voice: {
        ...base.voice!,
        local: {
          ...base.voice!.local,
          finalPass: { ...base.voice!.local.finalPass, enabled: true },
        },
      },
    };
    const updateSettings = vi.fn().mockResolvedValue(base);
    useCockpitStore.setState({
      settings: enabled,
      updateSettings,
      getVoiceStatus: vi.fn().mockResolvedValue(null),
    });
    act(() => {
      root.render(<SettingsModal open tab="voice" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    await act(() => vi.dynamicImportSettled());

    act(() => {
      setInputValue(
        container.querySelector<HTMLInputElement>("#settings-voice-final-pass-url")!,
        "http://127.0.0.1:8001",
      );
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(true);

    await act(async () => {
      container.querySelector<HTMLButtonElement>("#settings-voice-final-pass-enabled")!.click();
    });
    act(() => {
      useCockpitStore.setState({ settings: base });
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(false);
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
            voiceDictionary: [{ term: "ActiveTerm", aliases: ["active word"] }],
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

    const [term, aliases] = dictionary.querySelectorAll("input");
    act(() => setInputValue(term!, "archivedterm"));
    expect(dictionary.querySelector('[data-tone="warn"]')).toBeNull();
    act(() => setInputValue(aliases!, "ACTIVE-word, activeterm"));
    const warning = dictionary.querySelector('[data-tone="warn"]')!;
    expect(warning.textContent).toContain("active word");
    expect(warning.textContent).toContain("activeterm");
    expect(findButtonByText(dictionary, "Add")!.disabled).toBe(false);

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
});
