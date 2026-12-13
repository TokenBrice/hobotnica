import type {
  WireProviderStatus,
  WireServerSettings,
  WireTeamRosterSeat,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { draftFromRoster, type RosterDraft } from "../state/teamRosters.ts";
import { makeProvider, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { RosterEditor } from "./RosterEditor.tsx";
import { DefaultsSection } from "./settings/DefaultsSection.tsx";
import { QuotasAndFailover } from "./settings/QuotasAndFailover.tsx";

async function switchLanguage(next: "en" | "sr-Cyrl") {
  await act(async () => {
    await setLanguage(next);
  });
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

const EFFORT_DESCRIPTOR = {
  id: "reasoning_effort",
  label: "Reasoning effort",
  role: "reasoning",
  type: "select",
  options: [
    { id: "xhigh", label: "Extra High" },
    { id: "ultra", label: "Ultra" },
    { id: "persistent", label: "Persistent" },
    { id: "turbo-x", label: "Turbo X" },
  ],
} as const;

const PROVIDER: WireProviderStatus = makeProvider({
  instanceId: "claude-work",
  driver: "claudeAgent",
  displayName: "Claude Work",
  models: [
    {
      slug: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      isCustom: false,
      capabilities: { optionDescriptors: [EFFORT_DESCRIPTOR] },
    } as unknown as WireProviderStatus["models"][number],
    { slug: "opus-lab", name: "Claude Opus", isCustom: true, capabilities: null },
    { slug: "zeta-1", name: "Zeta Prime", isCustom: false, capabilities: null },
    { slug: "raw-slug", name: "", isCustom: false, capabilities: null },
  ],
});

const optionTexts = (select: HTMLSelectElement) =>
  Array.from(select.options).map((option) => [option.value, option.text]);

const trigger = (select: HTMLSelectElement) =>
  select.parentElement!.querySelector<HTMLButtonElement>("[data-hud-select-trigger]")!;

describe("Settings model vocabulary in Serbian Cyrillic", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  afterEach(async () => {
    await switchLanguage("en");
  });

  it("spells built-in default-model names in Cyrillic while saving the raw selection", async () => {
    const updateSettings = vi.fn(async () => ({}) as WireServerSettings);
    useCockpitStore.setState({
      providers: [PROVIDER],
      settings: {
        defaultModelSelection: { instanceId: "claude-work", model: "claude-opus-5-5" },
      } as unknown as WireServerSettings,
      updateSettings,
    });
    act(() => {
      root.render(<DefaultsSection onActionError={() => {}} />);
    });
    const select = container
      .querySelector("#settings-default-model")!
      .parentElement!.querySelector<HTMLSelectElement>("select")!;
    const englishOptions = optionTexts(select);
    expect(englishOptions.slice(1)).toEqual([
      ["claude-work\u0000claude-opus-5-5", "Claude Opus 5.5"],
      ["claude-work\u0000opus-lab", "Claude Opus"],
      ["claude-work\u0000zeta-1", "Zeta Prime"],
      ["claude-work\u0000raw-slug", "raw-slug"],
    ]);

    await switchLanguage("sr-Cyrl");
    expect(optionTexts(select).slice(1)).toEqual([
      ["claude-work\u0000claude-opus-5-5", "Клод Опус 5.5"],
      ["claude-work\u0000opus-lab", "Claude Opus"],
      ["claude-work\u0000zeta-1", "Zeta Prime"],
      ["claude-work\u0000raw-slug", "raw-slug"],
    ]);
    expect(select.querySelector("optgroup")?.label).toBe("Claude Work");
    expect(select.options[1]!.title).toBe("Claude Opus 5.5");
    expect(trigger(select).textContent).toContain("Клод Опус 5.5");
    expect(trigger(select).title).toBe("Claude Opus 5.5");

    await act(async () => {
      setSelectValue(select, "claude-work\u0000opus-lab");
    });
    expect(updateSettings).toHaveBeenCalledWith({
      patch: { defaultModelSelection: { instanceId: "claude-work", model: "opus-lab" } },
    });

    await switchLanguage("en");
    expect(optionTexts(select)).toEqual(englishOptions);
    expect(trigger(select).title).toBe("");
  });

  it("localizes failover models and efforts but saves machine ids", async () => {
    const updateSettings = vi.fn(async () => ({}) as WireServerSettings);
    useCockpitStore.setState({ updateSettings, getQuotaPools: vi.fn(async () => []) });
    const settings = {
      quotaFailoverMode: "manual",
      autoResumeLimitedThreads: false,
      quotaFailoverChain: [
        {
          instanceId: "claude-work",
          model: "claude-opus-5-5",
          options: [{ id: "reasoning_effort", value: "persistent" }],
        },
        { instanceId: "claude-work", model: "missing-model" },
      ],
    } as unknown as WireServerSettings;
    await act(async () => {
      root.render(
        <QuotasAndFailover settings={settings} providers={[PROVIDER]} onActionError={() => {}} />,
      );
    });
    await switchLanguage("sr-Cyrl");

    const model = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Модел резерве 1"]',
    )!;
    expect(optionTexts(model)).toEqual([
      ["claude-opus-5-5", "Клод Опус 5.5"],
      ["opus-lab", "Claude Opus"],
      ["zeta-1", "Zeta Prime"],
      ["raw-slug", "raw-slug"],
    ]);
    expect(trigger(model).title).toBe("Claude Opus 5.5");
    const missing = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Модел резерве 2"]',
    )!;
    expect(missing.options[0]!.text).toContain("missing-model");

    const effort = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Ниво расуђивања за резерву 1"]',
    )!;
    expect(optionTexts(effort).slice(1)).toEqual([
      ["xhigh", "Врло високо"],
      ["ultra", "Ултра"],
      ["persistent", "Истрајно"],
      ["turbo-x", "Turbo X"],
    ]);
    expect(trigger(effort).textContent).toContain("Истрајно");
    expect(trigger(effort).title).toBe("Persistent");
    act(() => trigger(effort).click());
    const visibleOption = container.querySelector<HTMLElement>(
      '[role="listbox"] [role="option"][aria-selected="true"]',
    );
    expect(visibleOption?.textContent).toContain("Истрајно");
    expect(visibleOption?.title).toBe("Persistent");
    act(() => trigger(effort).click());
    expect(container.textContent).toContain("Ниво расуђивања");

    await act(async () => {
      setSelectValue(effort, "ultra");
    });
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {
        quotaFailoverChain: [
          {
            instanceId: "claude-work",
            model: "claude-opus-5-5",
            options: [{ id: "reasoning_effort", value: "ultra" }],
          },
          { instanceId: "claude-work", model: "missing-model" },
        ],
      },
    });

    await switchLanguage("en");
    expect(optionTexts(effort).slice(1)).toEqual([
      ["xhigh", "Extra High"],
      ["ultra", "Ultra"],
      ["persistent", "Persistent"],
      ["turbo-x", "Turbo X"],
    ]);
    expect(trigger(model).textContent).toContain("Claude Opus 5.5");
    expect(container.querySelector('select[aria-label="Fallback 1 Reasoning effort"]')).not.toBe(
      null,
    );
  });

  it("localizes roster seat models and efforts while keeping roster data raw", async () => {
    const seat: WireTeamRosterSeat = {
      id: "seat-1",
      count: 1,
      target: {
        providerInstanceId: "claude-work",
        model: "claude-opus-5-5",
        options: [{ id: "reasoning_effort", value: "xhigh" }],
      },
    };
    let draft: RosterDraft = draftFromRoster({
      id: "council",
      name: "Council",
      keywords: ["council"],
      seats: [seat],
    });
    const onChange = vi.fn((next: RosterDraft) => {
      draft = next;
    });
    const render = () =>
      act(() => {
        root.render(
          <RosterEditor draft={draft} providers={[PROVIDER]} error={null} onChange={onChange} />,
        );
      });
    render();
    await switchLanguage("sr-Cyrl");

    const model = container.querySelector<HTMLSelectElement>('select[aria-label="Модел места 1"]')!;
    expect(optionTexts(model).slice(1)).toEqual([
      ["claude-opus-5-5", "Клод Опус 5.5"],
      ["opus-lab", "Claude Opus"],
      ["zeta-1", "Zeta Prime"],
      ["raw-slug", "raw-slug"],
    ]);
    expect(trigger(model).title).toBe("Claude Opus 5.5");
    const effort = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Ниво расуђивања за место 1"]',
    );
    expect(effort).not.toBeNull();
    expect(optionTexts(effort!).slice(1)).toEqual([
      ["xhigh", "Врло високо"],
      ["ultra", "Ултра"],
      ["persistent", "Истрајно"],
      ["turbo-x", "Turbo X"],
    ]);
    expect(trigger(effort!).title).toBe("Extra High");

    act(() => {
      setSelectValue(effort!, "persistent");
    });
    expect(draft.seats[0]!.target).toEqual({
      providerInstanceId: "claude-work",
      model: "claude-opus-5-5",
      options: [{ id: "reasoning_effort", value: "persistent" }],
    });
    render();

    await switchLanguage("en");
    expect(optionTexts(model)[1]).toEqual(["claude-opus-5-5", "Claude Opus 5.5"]);
    expect(trigger(effort!).textContent).toContain("Persistent");
    expect(trigger(effort!).title).toBe("");
    expect(container.querySelector('select[aria-label="Seat 1 Reasoning effort"]')).toBe(effort);
  });
});
