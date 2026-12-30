import type { WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { resolvePreferredEditor } from "../state/cockpitHelpers.ts";
import { useCockpitStore, type SettingsModalTab } from "../state/cockpitStore.ts";
import { createInitialServerConfigState } from "../state/serverConfigReducer.ts";
import { flushMicrotasks, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { SettingsModal } from "./SettingsModal.tsx";
import {
  T0,
  findButtonByText,
  makeServerConfig,
  makeServerConfigState,
  makeSettings,
  makeSettingsProvider,
  makeTelemetryEntry,
  openSection,
  primarySettingsTabs,
  sectionTab,
  setInputValue,
  setSelectValue,
} from "../testUtils/settingsTestHelpers.ts";

describe("SettingsModal shell, general, and keybindings", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  afterEach(() => {
    resetClaudeVillePortraitCacheForTest();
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
