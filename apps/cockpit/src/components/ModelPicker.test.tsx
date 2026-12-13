// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit component test with static source hygiene checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  WireModelFavorite,
  WireModelSelection,
  WireProviderStatus,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { ModelPicker, PaneDestinationContext } from "./ModelPicker.tsx";
import { sanitizeModelOptionsForTarget } from "./ModelPickerPopover.tsx";
import {
  makeProvider,
  makeClaudeProvider,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";

const T0 = "2026-11-27T10:00:00.000Z";

function makeCodexProvider(overrides: Partial<WireProviderStatus> = {}): WireProviderStatus {
  return makeProvider({
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        shortName: "GPT-5.4",
        isDefault: true,
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "gpt-5.4-mini",
        name: "GPT-5.4 Mini",
        shortName: "5.4 Mini",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select",
              role: "reasoning",
              currentValue: "low",
              options: [
                { id: "low", label: "Low", isDefault: true },
                { id: "medium", label: "Medium" },
              ],
            },
          ],
        },
      },
      {
        slug: "gpt-4.1-legacy",
        name: "GPT-4.1 Legacy",
        isCustom: false,
        isLegacy: true,
        capabilities: null,
      },
    ],
    ...overrides,
  });
}

function makeClaudeProviderWithModelOptions(
  overrides: Partial<WireProviderStatus> = {},
): WireProviderStatus {
  const opus = makeClaudeProvider().models[0]!;
  return makeClaudeProvider({
    models: [
      opus,
      {
        slug: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        shortName: "Sonnet 4.6",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "claude-haiku-4-5",
        name: "Claude Haiku 4.5",
        shortName: "Haiku 4.5",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select",
              role: "reasoning",
              currentValue: "medium",
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      },
    ],
    ...overrides,
  });
}

function makeGeminiProvider(overrides: Partial<WireProviderStatus> = {}): WireProviderStatus {
  return makeProvider({
    instanceId: "antigravity",
    driver: "antigravity",
    displayName: "Gemini",
    version: "1.0.0",
    models: [
      {
        slug: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        shortName: "2.5 Pro",
        isDefault: true,
        isCustom: false,
        capabilities: null,
      },
    ],
    ...overrides,
  });
}

function makeMinimalSettings(
  favorites: ReadonlyArray<WireModelFavorite> | null,
): WireServerSettings {
  return {
    favorites,
  } as unknown as WireServerSettings;
}

function setNativeInputValue(element: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

async function openPopoverAndFlush(trigger: HTMLButtonElement): Promise<void> {
  await act(async () => {
    trigger.click();
    await import("./ModelPickerPopover.tsx");
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("ModelPicker", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), { currentRoot: () => root });

  it("renders eager trigger with SVG ProviderIcon, human model name, optional non-default effort tag, and no raw glyphs or slug", () => {
    const providers = [makeCodexProvider(), makeClaudeProviderWithModelOptions()];
    act(() => {
      root.render(
        <ModelPicker
          providers={providers}
          modelSelection={{
            instanceId: "claudeAgent",
            model: "claude-opus-4-6",
            options: [{ id: "effort", value: "xhigh" }],
          }}
          interactionMode="default"
          onChangeModelSelection={vi.fn()}
          onChangeInteractionMode={vi.fn()}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']");
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-label")).toBe("Select provider and model");
    const svg = trigger?.querySelector("svg[data-provider-icon='claude']");
    expect(svg).not.toBeNull();
    expect(trigger?.textContent).toContain("Opus 4.6");
    expect(trigger?.textContent).toContain("Extra High");
    // Narrow tiles truncate the name and hide the effort; the title keeps both readable.
    expect(trigger?.getAttribute("title")).toBe("Opus 4.6 · Extra High");
    expect(trigger?.textContent).not.toContain("xhigh");
    expect(trigger?.textContent).not.toContain("claude-opus-4-6");
    expect(trigger?.textContent).not.toContain("Full Access");
    expect(trigger?.textContent).not.toMatch(/[◆▲●■◇]/u);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("defaults to Favorites when pickable favorites exist, and defaults to active provider otherwise", async () => {
    const providers = [
      makeCodexProvider(),
      makeClaudeProviderWithModelOptions(),
      makeGeminiProvider(),
    ];

    // With no favorites -> defaults to active provider (Claude).
    useCockpitStore.setState({ settings: makeMinimalSettings([]) });
    act(() => {
      root.render(
        <ModelPicker
          providers={providers}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          interactionMode="default"
          onChangeModelSelection={vi.fn()}
          onChangeInteractionMode={vi.fn()}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
    await openPopoverAndFlush(trigger);

    const claudeTab = container.querySelector<HTMLButtonElement>(
      'button[role="tab"][aria-label="Claude"]',
    );
    const favTab = container.querySelector<HTMLButtonElement>(
      'button[role="tab"][aria-label="Favorites"]',
    );
    expect(claudeTab?.getAttribute("aria-selected")).toBe("true");
    expect(favTab?.getAttribute("aria-selected")).toBe("false");
    expect(container.textContent).toContain("Claude Opus 4.6");
    expect(container.textContent).not.toContain("claude-opus-4-6");

    // Close and set a pickable favorite -> reopening defaults to Favorites!
    act(() => {
      trigger.click();
    });
    useCockpitStore.setState({
      settings: makeMinimalSettings([{ provider: "codex", model: "gpt-5.4" }]),
    });

    await openPopoverAndFlush(trigger);
    const favTabAfter = container.querySelector<HTMLButtonElement>(
      'button[role="tab"][aria-label="Favorites"]',
    );
    expect(favTabAfter?.getAttribute("aria-selected")).toBe("true");
    const rows = container.querySelectorAll('[role="option"]');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("GPT-5.4");
  });

  it("searches across all enabled providers, toggles favorites, quick-selects via AZERTY-safe Ctrl+2, and restores focus on Escape", async () => {
    const providers = [
      makeCodexProvider(),
      makeClaudeProviderWithModelOptions(),
      makeGeminiProvider(),
    ];
    const onSelectModel = vi.fn();
    const toggleModelFavorite = vi.fn().mockResolvedValue(makeMinimalSettings([]));
    useCockpitStore.setState({
      settings: makeMinimalSettings([]),
      toggleModelFavorite,
    });

    act(() => {
      root.render(
        <ModelPicker
          providers={providers}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          placement="top"
          onSelectModel={onSelectModel}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
    await openPopoverAndFlush(trigger);

    const dialog = container.querySelector<HTMLDivElement>('[role="dialog"]')!;
    expect(dialog.dataset.modelPickerPopover).toBe("true");

    // Search filters across all providers (matches Gemini + GPT-5.4 Mini when searching "pro" or "mini" or "2.5").
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search models"]',
    )!;
    expect(document.activeElement).toBe(searchInput);

    act(() => {
      setNativeInputValue(searchInput, "5.4");
    });

    const filteredRows = Array.from(container.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(filteredRows).toHaveLength(2);
    expect(filteredRows[0]?.textContent).toContain("GPT-5.4");
    expect(filteredRows[1]?.textContent).toContain("GPT-5.4 Mini");
    expect(filteredRows[0]?.textContent).not.toContain("Ctrl+");
    expect(filteredRows[1]?.textContent).not.toContain("Ctrl+");

    // Starring calls toggleModelFavorite without closing or selecting.
    const starBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Star GPT-5.4 Mini"]',
    )!;
    await act(async () => {
      starBtn.click();
      await Promise.resolve();
    });
    expect(toggleModelFavorite).toHaveBeenCalledWith("codex", "gpt-5.4-mini", true);
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();

    // An open picker owns every Ctrl+1–9, even past its rows, so pane shortcuts never fire behind it.
    const outOfRange = new KeyboardEvent("keydown", {
      key: "7",
      code: "Digit7",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(outOfRange);
    });
    expect(outOfRange.defaultPrevented).toBe(true);
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    const composing = new KeyboardEvent("keydown", {
      key: "1",
      code: "Digit1",
      ctrlKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(composing);
    });
    expect(composing.defaultPrevented).toBe(false);
    expect(onSelectModel).not.toHaveBeenCalled();

    // AZERTY-safe Ctrl+2 (code: "Digit2", key: "é") selects row 2, closes popover, and restores focus to trigger.
    const ctrl2Event = new KeyboardEvent("keydown", {
      key: "é",
      code: "Digit2",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(ctrl2Event);
    });
    expect(ctrl2Event.defaultPrevented).toBe(true);
    expect(onSelectModel).toHaveBeenCalledWith({
      instanceId: "codex",
      model: "gpt-5.4-mini",
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Reopen via openTriggerNonce and verify Escape closes + restores focus (capture phase stopPropagation).
    await act(async () => {
      root.render(
        <ModelPicker
          providers={providers}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          openTriggerNonce={1}
          onSelectModel={onSelectModel}
        />,
      );
      await import("./ModelPickerPopover.tsx");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();

    const bubbleSpy = vi.fn();
    window.addEventListener("keydown", bubbleSpy);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    window.removeEventListener("keydown", bubbleSpy);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(bubbleSpy).not.toHaveBeenCalled();
  });

  it("lists only configured providers in the rail, with no placeholder GLM tab", async () => {
    const providers = [makeCodexProvider(), makeClaudeProviderWithModelOptions()];
    useCockpitStore.setState({ settings: makeMinimalSettings([]) });

    act(() => {
      root.render(
        <ModelPicker
          providers={providers}
          modelSelection={{ instanceId: "codex", model: "gpt-5.4" }}
          onChangeModelSelection={vi.fn()}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
    await openPopoverAndFlush(trigger);

    expect(container.querySelector('button[role="tab"][data-rail-provider="glm"]')).toBeNull();
    expect(container.textContent).not.toContain("isn't configured yet");
    const railProviders = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="tab"][data-rail-provider]'),
    ).map((tab) => tab.dataset.railProvider);
    expect(railProviders).toEqual(["codex", "claude"]);
  });

  it("derives Pane 3 options from the highlighted/previewed model, sanitizes options across model switches, groups legacy models, and leaves permissions to the Composer", async () => {
    const providers = [makeCodexProvider(), makeClaudeProviderWithModelOptions()];
    const selectedHistory: WireModelSelection[] = [];
    const onChangeModelSelection = vi.fn((next: WireModelSelection) => {
      selectedHistory.push(next);
    });
    const onChangeInteractionMode = vi.fn();
    useCockpitStore.setState({ settings: makeMinimalSettings([]) });

    act(() => {
      root.render(
        <ModelPicker
          providers={providers}
          modelSelection={{
            instanceId: "claudeAgent",
            model: "claude-opus-4-6",
            options: [
              { id: "effort", value: "xhigh" },
              { id: "fastMode", value: true },
            ],
          }}
          interactionMode="default"
          onChangeModelSelection={onChangeModelSelection}
          onChangeInteractionMode={onChangeInteractionMode}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
    await openPopoverAndFlush(trigger);

    // No raw <select> in popover!
    expect(container.querySelector("select")).toBeNull();

    // Initially on Claude Opus 4.6 -> Pane 3 shows Opus 4.6 options (Reasoning + Fast Mode + dedicated Ultrathink switch, keeping ultrathink out of Reasoning choices).
    const optionsHeader = () =>
      container.querySelector('[data-options-header="true"]')?.textContent;
    expect(optionsHeader()).toBe("Opus 4.6");
    expect(container.textContent).toContain("Fast Mode");
    const ultrathinkSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Ultrathink"]',
    );
    expect(ultrathinkSwitch).not.toBeNull();
    expect(ultrathinkSwitch?.getAttribute("aria-checked")).toBe("false");
    const reasoningChoiceLabels = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Model options"] button[aria-pressed]',
      ),
    ).map((btn) => btn.textContent?.trim());
    expect(reasoningChoiceLabels).not.toContain("Ultrathink");

    // Clicking an option on the CURRENTLY active model applies immediately WITHOUT closing the popover.
    const highOptBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="Model options"] button'),
    ).find((btn) => btn.textContent?.trim() === "High");
    expect(highOptBtn).toBeDefined();
    act(() => {
      highOptBtn!.click();
    });
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(onChangeModelSelection).toHaveBeenLastCalledWith({
      instanceId: "claudeAgent",
      model: "claude-opus-4-6",
      options: [
        { id: "effort", value: "high" },
        { id: "fastMode", value: true },
      ],
    });

    // Switch to Claude Haiku 4.5 (narrower descriptors: only low|medium|high, no fastMode) -> drops stale xhigh and fastMode!
    const haikuRowBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"] button'),
    ).find((btn) => btn.textContent?.includes("Claude Haiku 4.5"));
    expect(haikuRowBtn).toBeDefined();
    act(() => {
      haikuRowBtn!.click();
    });
    expect(onChangeModelSelection).toHaveBeenLastCalledWith({
      instanceId: "claudeAgent",
      model: "claude-haiku-4-5",
    });

    // Reopen and switch rail tab to Codex -> Pane 3 immediately updates to Codex GPT-5.4's descriptors (Service Tier), NOT Claude's!
    await openPopoverAndFlush(trigger);
    const codexTab = container.querySelector<HTMLButtonElement>(
      'button[role="tab"][aria-label="Codex"]',
    )!;
    act(() => {
      codexTab.click();
    });
    expect(optionsHeader()).toBe("Configuring: GPT-5.4");
    expect(container.textContent).toContain("Service Tier");
    expect(container.textContent).not.toContain("Fast Mode");

    // Legacy Codex model is collapsed under "Older models (1) ▸" until expanded.
    expect(container.textContent).toContain("Older models (1)");
    expect(container.textContent).not.toContain("GPT-4.1 Legacy");
    const legacyToggle = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Older models (1)"),
    )!;
    act(() => {
      legacyToggle.click();
    });
    expect(container.textContent).toContain("GPT-4.1 Legacy");

    // Highlight GPT-5.4 Mini via ArrowDown -> Pane 3 updates to GPT-5.4 Mini's narrower descriptors (no Service Tier!).
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search models"]',
    )!;
    act(() => {
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(optionsHeader()).toBe("Configuring: 5.4 Mini");
    expect(container.textContent).not.toContain("Service Tier");

    // Clicking an option on a previewed (not-yet-selected) model selects THAT model with the chosen option!
    const mediumOptBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="Model options"] button'),
    ).find((btn) => btn.textContent?.trim() === "Medium")!;
    act(() => {
      mediumOptBtn.click();
    });
    expect(onChangeModelSelection).toHaveBeenLastCalledWith({
      instanceId: "codex",
      model: "gpt-5.4-mini",
      options: [{ id: "reasoningEffort", value: "medium" }],
    });

    // Permissions live only in the Composer pill; the footer keeps the Default | Plan segmented toggle.
    expect(container.querySelector('button[aria-label="Runtime permission mode"]')).toBeNull();

    const planBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="Interaction mode"] button'),
    ).find((btn) => btn.textContent?.trim() === "Plan")!;
    act(() => {
      planBtn.click();
    });
    expect(onChangeInteractionMode).toHaveBeenCalledWith("plan");
  });

  it("shows actionable card with Open Provider Settings for unauthenticated or empty providers", async () => {
    const unauthProvider = makeCodexProvider({
      auth: { status: "unauthenticated" },
      status: "warning",
      message: "Run codex login to sign in.",
      models: [],
    });
    const openSettingsModal = vi.fn();
    useCockpitStore.setState({
      settings: makeMinimalSettings([]),
      openSettingsModal,
    });

    act(() => {
      root.render(
        <ModelPicker
          providers={[unauthProvider]}
          modelSelection={null}
          onChangeModelSelection={vi.fn()}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
    await openPopoverAndFlush(trigger);

    expect(container.textContent).toContain("Run codex login to sign in.");
    const settingsBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Open Provider Settings"),
    )!;
    act(() => {
      settingsBtn.click();
    });
    expect(openSettingsModal).toHaveBeenCalledWith("providers");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("supports Rail <-> List <-> Options arrow navigation, Enter selection, legacy auto-expand, and outside click without stealing focus", async () => {
    const providers = [makeCodexProvider(), makeClaudeProviderWithModelOptions()];
    const onSelectModel = vi.fn();
    useCockpitStore.setState({ settings: makeMinimalSettings([]) });

    const outsideButton = document.createElement("button");
    outsideButton.textContent = "Outside";
    document.body.appendChild(outsideButton);

    try {
      act(() => {
        root.render(
          <ModelPicker
            providers={providers}
            modelSelection={{ instanceId: "codex", model: "gpt-4.1-legacy" }}
            onSelectModel={onSelectModel}
          />,
        );
      });

      const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
      await openPopoverAndFlush(trigger);

      // Legacy section auto-expands when the currently active model is legacy.
      expect(container.textContent).toContain("GPT-4.1 Legacy");

      const searchInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Search models"]',
      )!;
      expect(document.activeElement).toBe(searchInput);

      // ArrowLeft at caret 0 moves focus from search input to active rail tab; ArrowRight returns to search input.
      act(() => {
        searchInput.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
        );
      });
      const codexTab = container.querySelector<HTMLButtonElement>(
        'button[role="tab"][aria-label="Codex"]',
      )!;
      expect(document.activeElement).toBe(codexTab);

      act(() => {
        codexTab.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
        );
      });
      expect(document.activeElement).toBe(searchInput);

      // ArrowRight at end of search moves focus to first option button in Pane 3; ArrowLeft returns to search.
      act(() => {
        searchInput.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
        );
      });
      const firstOptionBtn = container.querySelector<HTMLButtonElement>(
        '[aria-label="Model options"] button',
      )!;
      expect(document.activeElement).toBe(firstOptionBtn);

      act(() => {
        firstOptionBtn.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
        );
      });
      expect(document.activeElement).toBe(searchInput);

      // Outside mousedown closes without stealing focus to trigger.
      act(() => {
        outsideButton.focus();
        outsideButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      });
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(outsideButton);

      // Reopen and press Enter to pick highlighted model and restore focus to trigger.
      await openPopoverAndFlush(trigger);
      const reopenedSearch = container.querySelector<HTMLInputElement>(
        'input[aria-label="Search models"]',
      )!;
      act(() => {
        reopenedSearch.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      });
      expect(onSelectModel).toHaveBeenCalledWith({
        instanceId: "codex",
        model: "gpt-4.1-legacy",
      });
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      outsideButton.remove();
    }
  });

  it("sanitizes compatible vs incompatible options accurately and stays free of Effect imports", () => {
    const targetDescriptors =
      makeClaudeProviderWithModelOptions().models[2]!.capabilities!.optionDescriptors!;
    expect(
      sanitizeModelOptionsForTarget({
        sourceOptions: [
          { id: "effort", value: "low" },
          { id: "fastMode", value: true },
        ],
        targetDescriptors,
        sameProvider: true,
      }),
    ).toEqual([{ id: "effort", value: "low" }]);

    expect(
      sanitizeModelOptionsForTarget({
        sourceOptions: [{ id: "effort", value: "xhigh" }],
        targetDescriptors,
        sameProvider: true,
      }),
    ).toBeUndefined();

    expect(
      sanitizeModelOptionsForTarget({
        sourceOptions: [{ id: "effort", value: "low" }],
        targetDescriptors,
        sameProvider: false,
      }),
    ).toBeUndefined();

    const pickerSrc = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "ModelPicker.tsx"),
      "utf8",
    );
    const popoverSrc = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "ModelPickerPopover.tsx"),
      "utf8",
    );
    expect(pickerSrc).not.toMatch(/from\s+["']effect(?:\/|["'])/);
    expect(popoverSrc).not.toMatch(/from\s+["']effect(?:\/|["'])/);
    expect(pickerSrc).toContain("retryableLazy(");
  });

  it("opens immediately on fresh mount when openTriggerNonce exceeds consumedModelPickerOpenNonce and does not re-open on remount", async () => {
    const providers = [makeCodexProvider(), makeClaudeProviderWithModelOptions()];
    useCockpitStore.setState({
      settings: makeMinimalSettings([]),
      consumedModelPickerOpenNonce: 0,
    });

    await act(async () => {
      root.render(
        <ModelPicker
          providers={providers}
          modelSelection={{ instanceId: "codex", model: "gpt-5.4" }}
          openTriggerNonce={1}
          onChangeModelSelection={vi.fn()}
        />,
      );
      await import("./ModelPickerPopover.tsx");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(useCockpitStore.getState().consumedModelPickerOpenNonce).toBe(1);

    // Unmount and remount fresh with the same already-consumed nonce -> must stay closed.
    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(
        <ModelPicker
          providers={providers}
          modelSelection={{ instanceId: "codex", model: "gpt-5.4" }}
          openTriggerNonce={1}
          onChangeModelSelection={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("toggles Claude Ultrathink and embeds QuotaMicroBars in Pane 3 when previewed provider has usageLimits", async () => {
    const claudeWithQuota = makeClaudeProviderWithModelOptions({
      usageLimits: {
        checkedAt: T0,
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 40,
            resetsAt: "2026-11-27T14:00:00.000Z",
            windowDurationMins: 300,
          },
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 86,
            resetsAt: "2026-12-02T10:00:00.000Z",
            windowDurationMins: 10080,
          },
          {
            id: "seven_day_sonnet",
            kind: "weekly",
            label: "Weekly · Sonnet",
            modelIds: ["claude-sonnet-4-6"],
            usedPercent: 100,
          },
        ],
      },
    });
    const onToggleUltrathink = vi.fn();
    useCockpitStore.setState({ settings: makeMinimalSettings([]) });

    act(() => {
      root.render(
        <ModelPicker
          providers={[makeCodexProvider(), claudeWithQuota]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          ultrathinkEnabled={false}
          onToggleUltrathink={onToggleUltrathink}
          onChangeModelSelection={vi.fn()}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
    await openPopoverAndFlush(trigger);

    const quotaBars = container.querySelector('[data-slot="quota-micro-bars"]');
    expect(quotaBars).not.toBeNull();
    expect(quotaBars?.textContent).toContain("5h");
    expect(quotaBars?.textContent).toContain("60%");
    expect(quotaBars?.textContent).toContain("7d");
    expect(quotaBars?.textContent).toContain("14%");

    const ultrathinkSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Ultrathink"]',
    )!;
    act(() => {
      ultrathinkSwitch.click();
    });
    expect(onToggleUltrathink).toHaveBeenCalledTimes(1);

    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
    act(() => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(quotaBars?.querySelector('[aria-label="Weekly · Sonnet: 0% remaining"]')).not.toBeNull();
    expect(quotaBars?.textContent).not.toContain("14%");
  });

  it("swallows failed hover prefetch without unhandled rejection and recovers ModelPickerPopover on Retry after a failed open", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // 1. Failed hover prefetch produces zero unhandled rejection.
      vi.resetModules();
      vi.doMock("./ModelPickerPopover.tsx", () => {
        throw new Error("Popover prefetch network failure");
      });
      const { ModelPicker: PrefetchIsolatedPicker } = await import("./ModelPicker.tsx");

      act(() => {
        root.render(
          <PrefetchIsolatedPicker
            providers={[makeCodexProvider()]}
            modelSelection={{ instanceId: "codex", model: "gpt-5.4" }}
          />,
        );
      });

      const hoverTrigger = container.querySelector<HTMLButtonElement>(
        "button[aria-haspopup='dialog']",
      )!;
      await act(async () => {
        hoverTrigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        hoverTrigger.focus();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(unhandledRejections).toHaveLength(0);

      // 2. Failing first open then clicking Retry re-fetches and opens ModelPickerPopover cleanly.
      vi.resetModules();
      let openAttempts = 0;
      vi.doMock("./ModelPickerPopover.tsx", () => ({
        get ModelPickerPopover() {
          openAttempts += 1;
          if (openAttempts === 1) {
            throw new Error("Popover chunk failed on first open");
          }
          return function RecoveredModelPickerPopover() {
            return <div role="dialog">Recovered Model Picker Popover</div>;
          };
        },
      }));
      const { ModelPicker: RetryIsolatedPicker } = await import("./ModelPicker.tsx");

      act(() => {
        root.render(
          <RetryIsolatedPicker
            providers={[makeCodexProvider()]}
            modelSelection={{ instanceId: "codex", model: "gpt-5.4" }}
          />,
        );
      });

      const retryTrigger = container.querySelector<HTMLButtonElement>(
        "button[aria-haspopup='dialog']",
      )!;
      await act(async () => {
        retryTrigger.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(openAttempts).toBe(1);
      const alert = container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain("Popover chunk failed on first open");

      const retryBtn = Array.from(alert!.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Retry",
      )!;
      expect(retryBtn).toBeDefined();

      await act(async () => {
        retryBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(openAttempts).toBe(2);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('[role="dialog"]')?.textContent).toBe(
        "Recovered Model Picker Popover",
      );
      expect(unhandledRejections).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
      consoleErrorSpy.mockRestore();
      vi.doUnmock("./ModelPickerPopover.tsx");
      vi.resetModules();
    }
  });

  it("does not hijack Pane 3 options on diagonal mouse hover across Pane 2 rows, keeps shortcut legend visible, uses the compact trigger width, and keeps Favorite stars visible", async () => {
    const providers = [makeCodexProvider(), makeClaudeProviderWithModelOptions()];
    const onChangeModelSelection = vi.fn();
    useCockpitStore.setState({
      settings: makeMinimalSettings([
        { provider: "claudeAgent", model: "claude-opus-4-6" },
        { provider: "codex", model: "gpt-5.4-mini" },
      ]),
    });

    act(() => {
      root.render(
        <ModelPicker
          providers={providers}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          interactionMode="default"
          onChangeModelSelection={onChangeModelSelection}
          onChangeInteractionMode={vi.fn()}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
    expect(trigger.querySelector(".max-w-\\[128px\\]")).not.toBeNull();
    // Subtle ChevronDown accompanies the ProviderIcon in the trigger.
    expect(trigger.querySelectorAll("svg").length).toBeGreaterThanOrEqual(2);

    await openPopoverAndFlush(trigger);

    const optionsHeader = () =>
      container.querySelector('[data-options-header="true"]')?.textContent;
    expect(optionsHeader()).toBe("Opus 4.6");

    // Hovering over GPT-5.4 Mini row MUST NOT hijack Pane 3 previewRow away from Opus 4.6!
    const miniRow = Array.from(container.querySelectorAll<HTMLDivElement>('[role="option"]')).find(
      (el) => el.textContent?.includes("GPT-5.4 Mini"),
    )!;
    expect(miniRow).toBeDefined();
    act(() => {
      miniRow.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      miniRow.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(optionsHeader()).toBe("Opus 4.6");
    expect(container.textContent).toContain("Fast Mode");

    // Keyboard ArrowDown DOES move previewRow and prefixes "Configuring: ".
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search models"]',
    )!;
    act(() => {
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(optionsHeader()).toBe("Configuring: 5.4 Mini");

    // Keyboard shortcut legend renders visibly in footer as the single Ctrl+1-9 hint.
    const legend = container.querySelector('[data-shortcut-legend="true"]');
    expect(legend).not.toBeNull();
    expect(legend?.textContent).toContain("Ctrl+1–9");
    expect(legend?.querySelectorAll("kbd.cockpit-kbd").length).toBe(3);

    // Favorites keep a filled, pressed star; the keyboard highlight carries its own indicator bar.
    const starBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Unstar Claude Opus 4.6"]',
    )!;
    expect(starBtn.getAttribute("aria-pressed")).toBe("true");
    expect(starBtn.dataset.favoritesView).toBe("true");

    const highlightedRow = container.querySelector<HTMLElement>('[data-highlighted="true"]')!;
    const nonHighlightedRow = container.querySelector<HTMLElement>('[data-highlighted="false"]')!;
    expect(highlightedRow.querySelector('[data-highlight-indicator="true"]')).not.toBeNull();
    expect(nonHighlightedRow.querySelector('[data-highlight-indicator="true"]')).toBeNull();
    // Quick-select slots label the first nine rows with the digit Ctrl selects.
    expect(highlightedRow.querySelector(".mp-slot")?.textContent).toMatch(/^[1-9]$/u);
  });

  it("pins the top-layer dialog to its trigger, flips at the top edge, clamps to the gutter and caps height", async () => {
    const providers = [makeCodexProvider(), makeClaudeProviderWithModelOptions()];
    useCockpitStore.setState({ settings: makeMinimalSettings([]) });
    let anchor = { top: 40, bottom: 68, left: 900, right: 960 };
    let viewportHeight = 900;
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    onTestFinished(() => {
      for (const [key, value] of [
        ["innerWidth", originalInnerWidth],
        ["innerHeight", originalInnerHeight],
      ] as const) {
        Object.defineProperty(window, key, { configurable: true, writable: true, value });
      }
    });
    Object.defineProperty(window, "innerWidth", { configurable: true, get: () => 1003 });
    Object.defineProperty(window, "innerHeight", { configurable: true, get: () => viewportHeight });
    const rect = (top: number, left: number, width: number, height: number) =>
      ({
        top,
        left,
        width,
        height,
        bottom: top + height,
        right: left + width,
        x: left,
        y: top,
      }) as DOMRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this.getAttribute("role") === "dialog") {
        return rect(0, 0, 728, (this as HTMLElement).style.maxHeight ? 200 : 440);
      }
      if (this.querySelector('[role="dialog"]')) {
        return rect(
          anchor.top,
          anchor.left,
          anchor.right - anchor.left,
          anchor.bottom - anchor.top,
        );
      }
      return rect(0, 0, 0, 0);
    });

    act(() => {
      root.render(
        <ModelPicker
          providers={providers}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          align="right"
          placement="top"
          onChangeModelSelection={vi.fn()}
        />,
      );
    });
    const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
    await openPopoverAndFlush(trigger);
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;

    // No room above a trigger at the top edge: flips below, right edge aligned to the trigger.
    expect(dialog.dataset.side).toBe("bottom");
    expect(dialog.style.top).toBe("76px");
    expect(dialog.style.left).toBe("232px");
    expect(dialog.style.maxHeight).toBe("");
    expect(dialog.style.getPropertyValue("--mp-tether-x")).toBe("698px");

    // A trigger in a pane at the left edge: the panel clamps to the 12px gutter, tether follows.
    anchor = { top: 600, bottom: 628, left: 20, right: 120 };
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(dialog.dataset.side).toBe("top");
    expect(dialog.style.top).toBe("152px");
    expect(dialog.style.left).toBe("12px");
    expect(dialog.style.getPropertyValue("--mp-tether-x")).toBe("58px");

    // Short viewport: stays on the roomier top side and caps its height.
    anchor = { top: 300, bottom: 328, left: 20, right: 120 };
    viewportHeight = 420;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(dialog.dataset.side).toBe("top");
    expect(dialog.style.maxHeight).toBe("280px");
    expect(dialog.style.top).toBe("12px");
  });

  it("carries PaneDestinationContext into the opened picker while keeping standalone pickers unlabeled", async () => {
    const providers = [makeClaudeProvider()];
    useCockpitStore.setState({
      activeThreadId: "thread-2",
      workspace: {
        order: ["thread-1", "thread-2", "thread-3"],
        recent: ["thread-2"],
        count: 3,
        focus: false,
        replacement: null,
      },
    });

    act(() => {
      root.render(
        <ModelPicker
          providers={providers}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          onChangeModelSelection={vi.fn()}
        />,
      );
    });
    await openPopoverAndFlush(
      container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!,
    );
    const standalone = container.querySelector<HTMLElement>("[data-model-picker-popover]")!;
    expect(standalone.dataset.paneNumber).toBeUndefined();
    expect(standalone.querySelector("[data-model-picker-destination]")).toBeNull();

    act(() => {
      root.render(
        <PaneDestinationContext.Provider
          value={{ slot: 2, project: "Fire-Sharker", title: "Release check", branch: "rel/0.4" }}
        >
          <ModelPicker
            providers={providers}
            modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
            onChangeModelSelection={vi.fn()}
          />
        </PaneDestinationContext.Provider>,
      );
    });
    await openPopoverAndFlush(
      container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!,
    );
    const scoped = container.querySelector<HTMLElement>("[data-model-picker-popover]")!;
    expect(scoped.dataset.paneNumber).toBe("2");
    expect(scoped.querySelector("[data-model-picker-destination]")?.textContent).toContain("02");
    expect(scoped.querySelector("[data-model-picker-destination]")?.textContent).toContain(
      "Fire-Sharker",
    );
    expect(scoped.querySelector("[data-model-picker-destination]")?.textContent).toContain(
      "rel/0.4",
    );
  });
});
