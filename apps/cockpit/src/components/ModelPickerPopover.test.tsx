import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { ModelPickerPopover } from "./ModelPickerPopover.tsx";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

describe("ModelPickerPopover", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  afterEach(async () => {
    await act(async () => {
      await setLanguage("en");
    });
  });

  it("renders Serbian catalog names beside the Latin originals, searches both scripts and shows every effort level", async () => {
    const codex: WireProviderStatus = {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-11T12:00:00.000Z",
      models: [
        {
          slug: "gpt-6.3-astra",
          name: "GPT-6.3 Astra",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",

                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "Extra High" },
                  { id: "max", label: "Max" },
                  { id: "ultra", label: "Ultra" },
                  { id: "persistent", label: "Persistent" },
                ],
              },
            ],
          },
        },
        { slug: "team-tuned", name: "Team Tuned Astra", isCustom: true, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    };
    const onSelectModel = vi.fn();
    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    act(() => {
      root.render(
        <ModelPickerPopover
          providers={[codex]}
          modelSelection={{
            instanceId: "codex",
            model: "gpt-6.3-astra",
            options: [{ id: "reasoningEffort", value: "persistent" }],
          }}
          interactionMode="default"
          align="left"
          placement="top"
          onSelectModel={onSelectModel}
          onChangeInteractionMode={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    const rows = () => Array.from(container.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(rows()[0]?.querySelector(".mp-row-label")?.textContent).toBe("ГПТ-6.3 Астра");
    expect(rows()[0]?.querySelector(".mp-row-meta")?.textContent).toContain("GPT-6.3 Astra");
    expect(rows()[1]?.querySelector(".mp-row-label")?.textContent).toBe("Team Tuned Astra");
    expect(container.querySelector('[data-options-header="true"]')?.textContent).toBe(
      "ГПТ-6.3 Астра",
    );

    const choices = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Опције модела"] button[aria-pressed]',
      ),
    );
    expect(choices.map((button) => button.textContent)).toEqual([
      "Ниско",
      "Средње",
      "Високо",
      "Врло високо",
      "Макс.",
      "Ултра",
      "Истрајно",
    ]);
    expect(choices.filter((button) => button.getAttribute("aria-pressed") === "true")).toEqual([
      choices[6],
    ]);
    expect(
      Array.from(
        container.querySelectorAll('[aria-label="Режим рада"] button'),
        (button) => button.textContent,
      ),
    ).toEqual(["Подразумевано", "План"]);

    expect(
      container.querySelector('[data-ladder="true"] button[aria-pressed="true"]')?.textContent,
    ).toBe("Истрајно");
    expect(container.querySelector(".mp-dial-value")?.textContent).toBe("Истрајно 7/7");
    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="Претражи моделе"]',
    )!;
    const type = (value: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          search,
          value,
        );
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
    type("Team Tuned");
    expect(container.querySelector(".mp-dial-value")?.textContent).toBe("Средње 2/4");
    type("No model matches");
    expect(container.querySelector(".mp-dial-value")).toBeNull();
    for (const query of ["астра 6.3", "gpt-6.3-astra", "GPT-6.3 Astra"]) {
      type(query);
      expect(rows().map((row) => row.dataset.modelRow)).toEqual(["codex\u0000gpt-6.3-astra"]);
    }

    act(() => choices[3]!.click());
    expect(onSelectModel).toHaveBeenLastCalledWith({
      instanceId: "codex",
      model: "gpt-6.3-astra",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    });
  });

  it("shows Grok in the rail and lets users browse, search, and select its models", () => {
    const grok: WireProviderStatus = {
      instanceId: "grok",
      driver: "grok",
      displayName: "Grok",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-27T12:00:00.000Z",
      models: [
        { slug: "grok-4.7", name: "Grok 4.7", isCustom: false, capabilities: null },
        { slug: "grok-4.5", name: "Grok 4.5", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    };
    const onSelectModel = vi.fn();
    act(() => {
      root.render(
        <ModelPickerPopover
          providers={[grok]}
          modelSelection={null}
          interactionMode="default"
          align="left"
          placement="bottom"
          onSelectModel={onSelectModel}
          onClose={vi.fn()}
        />,
      );
    });

    const tab = container.querySelector<HTMLButtonElement>('button[role="tab"][aria-label="Grok"]');
    expect(tab).not.toBeNull();
    act(() => tab!.click());
    const model47 = 'button[title="Grok 4.7 (grok-4.7)"]';
    const model45 = 'button[title="Grok 4.5 (grok-4.5)"]';
    expect(container.querySelector(model47)).not.toBeNull();
    expect(container.querySelector(model45)).not.toBeNull();

    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        search,
        "grok-4.5",
      );
      search.dispatchEvent(new Event("input", { bubbles: true }));
      search.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector(model47)).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>(model45)!.click());
    expect(onSelectModel).toHaveBeenCalledWith({ instanceId: "grok", model: "grok-4.5" });
  });

  it("places DeepSeek after Grok in the rail with its own icon and selects its models", () => {
    const base = {
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-01T12:00:00.000Z",
      slashCommands: [],
      skills: [],
    } as const;
    const grok: WireProviderStatus = {
      ...base,
      instanceId: "grok",
      driver: "grok",
      displayName: "Grok",
      models: [{ slug: "grok-4.7", name: "Grok 4.7", isCustom: false, capabilities: null }],
    };
    const deepseek: WireProviderStatus = {
      ...base,
      instanceId: "deepseek",
      driver: "deepseek",
      displayName: "DeepSeek",
      models: [
        { slug: "deepseek-flash", name: "DeepSeek Flash", isCustom: false, capabilities: null },
        { slug: "deepseek-v4-pro", name: "DeepSeek V4 Pro", isCustom: false, capabilities: null },
      ],
    };
    const onSelectModel = vi.fn();
    act(() => {
      root.render(
        <ModelPickerPopover
          providers={[deepseek, grok]}
          modelSelection={null}
          interactionMode="default"
          align="left"
          placement="bottom"
          onSelectModel={onSelectModel}
          onClose={vi.fn()}
        />,
      );
    });

    const tabLabels = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ).map((tab) => tab.getAttribute("aria-label"));
    expect(tabLabels.indexOf("DeepSeek")).toBeGreaterThan(tabLabels.indexOf("Grok"));
    const tab = container.querySelector<HTMLButtonElement>(
      'button[role="tab"][aria-label="DeepSeek"]',
    )!;
    expect(tab.querySelector('svg[data-provider-icon="deepseek"]')).not.toBeNull();
    act(() => tab.click());
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[title="DeepSeek V4 Pro (deepseek-v4-pro)"]')!
        .click(),
    );
    expect(onSelectModel).toHaveBeenCalledWith({
      instanceId: "deepseek",
      model: "deepseek-v4-pro",
    });
  });

  it("never mislabels a standalone picker even when multi-pane threads are active, and shows slot cuts when pane-scoped", () => {
    const provider: WireProviderStatus = {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-13T12:00:00.000Z",
      models: [
        { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    };
    useCockpitStore.setState({
      activeThreadId: "thread-2",
      workspace: {
        order: ["thread-1", "thread-2", "thread-3"],
        recent: ["thread-2", "thread-1", "thread-3"],
        count: 3,
        focus: false,
        replacement: null,
      },
    });

    // Standalone picker has no destination header and no pane number.
    act(() => {
      root.render(
        <ModelPickerPopover
          providers={[provider]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          interactionMode="default"
          align="left"
          placement="top"
          onSelectModel={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });
    const standalone = container.querySelector<HTMLElement>("[data-model-picker-popover]")!;
    expect(standalone.dataset.paneNumber).toBeUndefined();
    expect(standalone.querySelector("[data-model-picker-destination]")).toBeNull();

    // Pane-scoped picker inherits data-pane-number, 1-3 strong cuts, and verbatim destination.
    for (const slot of [1, 2, 3] as const) {
      act(() => {
        root.render(
          <ModelPickerPopover
            providers={[provider]}
            modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
            interactionMode="default"
            align="left"
            placement="top"
            destination={{
              slot,
              project: `Project-${slot}`,
              title: "Release check",
              branch: `fix/pane-${slot}`,
            }}
            onSelectModel={vi.fn()}
            onClose={vi.fn()}
          />,
        );
      });
      const panel = container.querySelector<HTMLElement>("[data-model-picker-popover]")!;
      expect(panel.dataset.paneNumber).toBe(String(slot));
      const dest = panel.querySelector<HTMLElement>("[data-model-picker-destination]")!;
      expect(dest.textContent).toContain(`0${slot}`);
      expect(dest.textContent).toContain(`Project-${slot}`);
      expect(dest.textContent).toContain("Release check");
      expect(dest.textContent).toContain(`fix/pane-${slot}`);
      expect(
        Array.from(dest.querySelectorAll<HTMLElement>("[data-pane-cuts] > span"), (cut) =>
          cut.hasAttribute("data-lit"),
        ),
      ).toEqual([1 <= slot, 2 <= slot, 3 <= slot]);
    }

    // Single-chat destination shows project/title/branch without a split slot number or cuts.
    act(() => {
      root.render(
        <ModelPickerPopover
          providers={[provider]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          interactionMode="default"
          align="left"
          placement="top"
          destination={{ project: "SoloRepo", title: "Audit", branch: "main" }}
          onSelectModel={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });
    const soloPanel = container.querySelector<HTMLElement>("[data-model-picker-popover]")!;
    expect(soloPanel.dataset.paneNumber).toBeUndefined();
    const soloDest = soloPanel.querySelector<HTMLElement>("[data-model-picker-destination]")!;
    expect(soloDest.querySelector("[data-pane-cuts]")).toBeNull();
    expect(soloDest.textContent).toContain("SoloRepo");
    expect(soloDest.textContent).toContain("Audit");
    expect(soloDest.textContent).toContain("main");
  });

  it("wires combobox aria-activedescendant on ArrowDown and toggles favorite via keyboard without committing or closing", async () => {
    const toggleModelFavorite = vi.fn().mockResolvedValue(undefined);
    const onSelectModel = vi.fn();
    const onClose = vi.fn();
    useCockpitStore.setState({ toggleModelFavorite });
    const provider: WireProviderStatus = {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-13T12:00:00.000Z",
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
        {
          slug: "claude-sonnet-4-6",
          name: "Claude Sonnet 4.6",
          isDefault: false,
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };

    act(() => {
      root.render(
        <ModelPickerPopover
          providers={[provider]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          interactionMode="default"
          align="left"
          placement="top"
          onSelectModel={onSelectModel}
          onClose={onClose}
        />,
      );
    });

    const input = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    expect(input).not.toBeNull();
    const listboxId = input.getAttribute("aria-controls");
    expect(listboxId).toBeTruthy();
    expect(container.querySelector(`#${CSS.escape(listboxId!)}[role="listbox"]`)).not.toBeNull();

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    const activeId = input.getAttribute("aria-activedescendant");
    expect(activeId).toBeTruthy();
    const activeOption = container.querySelector<HTMLElement>(`#${CSS.escape(activeId!)}`);
    expect(activeOption?.getAttribute("role")).toBe("option");
    expect(activeOption?.getAttribute("data-model-row")).toBe("claudeAgent\u0000claude-sonnet-4-6");

    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "*", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(toggleModelFavorite).toHaveBeenCalledWith("claudeAgent", "claude-sonnet-4-6", true);
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
