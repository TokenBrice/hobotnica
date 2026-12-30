import type {
  WireServerConfig,
  WireServerSettings,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { type SettingsModalTab, useCockpitStore } from "../state/cockpitStore.ts";
import { draftFromRoster, validateRosterDraft } from "../state/teamRosters.ts";
import {
  findButtonByText,
  makeClaudeProvider,
  makeProject,
  makeProvider,
  setNativeValue,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { NAV_TABS } from "./settings/KeybindingsTab.tsx";
import { SettingsModal } from "./SettingsModal.tsx";

async function switchLanguage(next: "en" | "sr-Cyrl") {
  await act(async () => {
    await setLanguage(next);
  });
}

const ROSTER: WireTeamRoster = {
  id: "review-squad",
  name: "Review Squad",
  keywords: ["review squad"],
  seats: [{ id: "seat-1", count: 3 }],
};

function makeSettings(overrides: Partial<WireServerSettings> = {}): WireServerSettings {
  return {
    defaultModelSelection: null,
    defaultRuntimeMode: "auto",
    defaultThreadEnvMode: "local",
    defaultInteractionMode: "default",
    newWorktreesStartFromOrigin: true,
    themePreference: "nightrunner",
    addProjectBaseDirectory: "/home/dev/git",
    worktreesDirectory: "/home/dev/.hobotnica/worktrees",
    sidebarAutoSettleAfterDays: 7,
    sidebarAutoSettleOnMerge: false,
    desktopNotifications: "off",
    waylandPresence: false,
    quotaFailoverMode: "same-driver",
    quotaFailoverChain: [],
    autoResumeLimitedThreads: true,
    providerInstances: {},
    teamRosters: [ROSTER],
    delegationGuidance: "",
    ...overrides,
  } as unknown as WireServerSettings;
}

function seedStore(overrides: Partial<WireServerSettings> = {}) {
  const codex = makeProvider();
  const claude = makeClaudeProvider({
    installed: false,
    status: "error",
    message: "spawn claude ENOENT",
    auth: { status: "unknown" },
    models: [],
  });
  const project = makeProject({ id: "proj-1", title: "Hobotnica Repo" });
  const state = useCockpitStore.getState();
  useCockpitStore.setState({
    providers: [codex, claude],
    settings: makeSettings(overrides),
    modelRefreshErrors: { codex: "HTTP 500 from upstream" },
    shell: { ...state.shell, projectsById: { [project.id]: project } },
    serverConfig: {
      ...state.serverConfig,
      config: {
        settingsPath: "/home/dev/.hobotnica/userdata/settings.json",
        newProjectsRoot: "/home/dev/projects",
        availableEditors: [],
      } as unknown as WireServerConfig,
    },
    getQuotaPools: vi.fn(async () => []),
    subscribeProviderAuth: vi.fn(),
    unsubscribeProviderAuth: vi.fn(),
  });
}

function primaryTabs(root: ParentNode) {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('[role="tab"][id^="settings-tab-"]'));
}

function sectionTab(root: ParentNode, id: string): HTMLButtonElement {
  return root.querySelector<HTMLButtonElement>(`#settings-section-tab-${id}`)!;
}

describe("Settings Serbian Cyrillic localization", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  afterEach(async () => {
    await switchLanguage("en");
  });

  function renderSettings(initialTab: SettingsModalTab) {
    function Harness() {
      const [tab, setTab] = useState<SettingsModalTab>(initialTab);
      return <SettingsModal open tab={tab} onTabChange={setTab} onClose={() => {}} />;
    }
    act(() => {
      root.render(<Harness />);
    });
  }

  it("live-switches the rail, General sections and validation copy while keeping ids, docs metadata and user data", async () => {
    seedStore();
    renderSettings("general");

    expect(
      primaryTabs(container).map((tab) => tab.querySelector(".stg-tab-label")?.textContent),
    ).toEqual(["Providers & Auth", "General", "Teams & Rosters", "Voice", "Keybindings"]);

    await switchLanguage("sr-Cyrl");

    const tabs = primaryTabs(container);
    expect(tabs.map((tab) => tab.querySelector(".stg-tab-label")?.textContent)).toEqual([
      "Провајдери и пријава",
      "Опште",
      "Тимови и састави",
      "Глас",
      "Пречице",
    ]);
    expect(tabs.map((tab) => tab.id)).toEqual([
      "settings-tab-providers",
      "settings-tab-general",
      "settings-tab-teams",
      "settings-tab-voice",
      "settings-tab-keybindings",
    ]);
    expect(tabs[1]!.textContent).toContain("Интерфејс, подразумевано, пројекти");
    // Docs parity reads the English source labels.
    expect(NAV_TABS.map((tab) => tab.label)).toEqual([
      "Providers & Auth",
      "General",
      "Teams & Rosters",
      "Voice",
      "Keybindings",
    ]);
    expect(container.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe(
      "Подешавања",
    );
    expect(container.querySelector(".stg-head-title")?.textContent).toBe("Интерфејс");
    expect(sectionTab(container, "projects").textContent).toBe("Пројекти1");
    expect(sectionTab(container, "projects").getAttribute("aria-controls")).toBe(
      "settings-section-projects",
    );

    const interfacePanel = container.querySelector<HTMLElement>("#settings-section-interface")!;
    expect(interfacePanel.textContent).toContain("Nightrunner (подразумевано)");
    expect(interfacePanel.textContent).toContain("Obsidian");
    expect(interfacePanel.textContent).toContain("Удобна");
    expect(interfacePanel.textContent).toContain("744px");
    expect(interfacePanel.querySelector(".stg-switch-state")?.textContent).toBe("Искључено");
    expect(interfacePanel.querySelector('[role="group"][aria-label="Ширина тока"]')).not.toBeNull();

    const defaultsPanel = container.querySelector<HTMLElement>("#settings-section-defaults")!;
    const permissions = defaultsPanel.querySelector<HTMLSelectElement>(
      'select[aria-label="Подразумеване дозволе"]',
    )!;
    expect(Array.from(permissions.options).map((option) => [option.value, option.text])).toEqual([
      ["approval-required", "Увек питај"],
      ["auto-accept-edits", "Прихвати измене"],
      ["auto", "Аутоматски"],
      ["full-access", "Пун приступ"],
    ]);
    expect(defaultsPanel.textContent).toContain(
      "Аутоматски одобрава рутинске измене и безбедне команде.",
    );

    act(() => {
      sectionTab(container, "projects").click();
    });
    const projectsPanel = container.querySelector<HTMLElement>("#settings-section-projects")!;
    expect(projectsPanel.textContent).toContain("Регистровани пројекти");
    expect(projectsPanel.textContent).toContain("Hobotnica Repo");
    expect(projectsPanel.textContent).toContain("/home/dev/.hobotnica/worktrees");
    expect(
      projectsPanel.querySelector('button[aria-label="Уклони пројекат Hobotnica Repo"]'),
    ).not.toBeNull();

    const days = projectsPanel.querySelector<HTMLInputElement>("#settings-auto-settle-days")!;
    expect(days.placeholder).toBe("Искључено");
    act(() => {
      setNativeValue(days, "0");
    });
    act(() => {
      days.form!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    const alert = () => projectsPanel.querySelector('[role="alert"]')?.textContent;
    expect(alert()).toBe(
      "Број дана за аутоматско завршавање мора бити позитиван цео број до 90 или празно поље за искључивање.",
    );

    await switchLanguage("en");
    expect(alert()).toBe(
      "Auto-settle days must be a positive whole number up to 90 or blank to disable.",
    );
    expect(container.querySelector(".stg-head-title")?.textContent).toBe("Projects");
    expect(tabs[1]!.querySelector(".stg-tab-label")?.textContent).toBe("General");
  });

  it("translates provider cards and quota routing while leaving server diagnostics, names and values intact", async () => {
    seedStore();
    renderSettings("providers");
    await switchLanguage("sr-Cyrl");

    const providersTab = container.querySelector("#settings-tab-providers")!;
    expect(providersTab.querySelector("[data-provider-readiness]")?.textContent).toBe(
      "1/6 спремно",
    );
    expect(container.querySelector(".stg-fleet-readout")?.textContent).toBe("Флота1/6спремно");

    const codexCard = container.querySelector<HTMLElement>('[data-provider-card="codex"]')!;
    expect(codexCard.querySelector(".stg-provider-name")?.textContent).toBe("Codex");
    expect(codexCard.querySelector("[data-provider-status]")?.textContent).toBe("Спремно");
    expect(codexCard.textContent).toContain("1 модел");
    expect(codexCard.querySelector('button[aria-label="Освежи Codex"]')).not.toBeNull();
    expect(codexCard.querySelector("[data-model-refresh-error]")?.textContent).toBe(
      "Освежавање модела није успело: HTTP 500 from upstream",
    );

    const claudeCard = container.querySelector<HTMLElement>('[data-provider-card="claude"]')!;
    expect(claudeCard.querySelector("[data-provider-status]")?.textContent).toBe(
      "Није инсталирано",
    );
    expect(claudeCard.textContent).toContain("0 модела");
    const diagnostic = claudeCard.querySelector("[data-provider-diagnostic]")!;
    expect(diagnostic.textContent).toContain("spawn claude ENOENT");
    const hint = diagnostic.querySelector("[data-provider-install-hint]")!;
    expect(hint.textContent).toBe("Инсталирајте claude или га додајте у PATH, па освежите.");
    expect(hint.querySelector("code")?.textContent).toBe("claude");

    expect(sectionTab(container, "limits").textContent).toBe("Ограничења и усмеравањеИсти драјвер");
    act(() => {
      sectionTab(container, "limits").click();
    });
    const limits = container.querySelector<HTMLElement>("#settings-section-limits")!;
    const mode = limits.querySelector<HTMLSelectElement>(
      'select[aria-label="Аутоматско пребацивање"]',
    )!;
    expect(Array.from(mode.options).map((option) => [option.value, option.text])).toEqual([
      ["manual", "Само ручно"],
      ["same-driver", "Исти драјвер провајдера"],
      ["cross-provider", "Међу подобним провајдерима"],
    ]);
    expect(mode.value).toBe("same-driver");
    expect(limits.textContent).toContain(
      "Ограничено покретање наставља на следећој подобној ставци ланца са истим драјвером.",
    );
    expect(limits.textContent).toContain("Резерва 1");
    expect(limits.textContent).toContain("Прво подесите резерву 1.");
    const fallbackProvider = limits.querySelector<HTMLSelectElement>(
      'select[aria-label="Провајдер резерве 1"]',
    )!;
    expect(Array.from(fallbackProvider.options).map((option) => option.text)).toEqual([
      "Ништа",
      "Codex",
      "Claude",
    ]);

    await switchLanguage("en");
    expect(hint.textContent).toBe("Install claude or add it to PATH, then refresh.");
    expect(claudeCard.textContent).toContain("0 models");
    expect(codexCard.textContent).toContain("1 model");
  });

  it("translates rosters, the roster editor, validation and keybindings without touching roster data or shortcuts", async () => {
    seedStore();
    renderSettings("teams");
    await switchLanguage("sr-Cyrl");

    const row = container.querySelector<HTMLElement>('[data-team-roster="review-squad"]')!;
    expect(row.querySelector(".stg-list-title")?.textContent).toBe("Review Squad · 3 места");
    expect(row.querySelector('button[aria-label="Дуплирај Review Squad"]')).not.toBeNull();
    expect(findButtonByText(container, "Нови састав")).toBeDefined();
    expect(container.textContent).toContain("Смернице за делегирање");

    act(() => {
      row.querySelector<HTMLButtonElement>('button[aria-label="Уреди Review Squad"]')!.click();
    });
    expect(container.querySelector("#settings-group-roster-editor-title")?.textContent).toBe(
      "Уреди састав",
    );
    const name = container.querySelector<HTMLInputElement>('input[aria-label="Назив састава"]')!;
    expect(name.value).toBe("Review Squad");
    const keywords = container.querySelector<HTMLInputElement>(
      'input[aria-label="Кључне речи састава"]',
    )!;
    act(() => {
      setNativeValue(keywords, "qa");
    });
    expect(container.querySelector('[role="note"]')?.textContent).toBe(
      "Кључна реч qa може да се поклопи са обичним порукама. Боље користите фразу.",
    );
    expect(keywords.value).toBe("qa");
    act(() => {
      setNativeValue(name, "");
    });
    const error = () => container.querySelector('[role="alert"]')?.textContent;
    expect(error()).toBe("Назив је обавезан.");
    expect(container.querySelector('select[aria-label="Провајдер места 1"]')).not.toBeNull();
    expect(container.querySelector('input[aria-label="Број за место 1"]')).not.toBeNull();

    await switchLanguage("en");
    expect(error()).toBe("Name is required.");
    expect(container.querySelector('[role="note"]')?.textContent).toBe(
      "qa may match ordinary messages. Prefer a phrase.",
    );

    await switchLanguage("sr-Cyrl");
    act(() => {
      findButtonByText(container, "Откажи")!.click();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Дуплирај Review Squad"]')!
        .click();
    });
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Назив састава"]')?.value,
    ).toBe("Review Squad копија");
    act(() => {
      findButtonByText(container, "Откажи")!.click();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Уреди Review Squad"]')!
        .click();
    });
    act(() => {
      useCockpitStore.setState({
        settings: makeSettings({
          teamRosters: [{ ...ROSTER, keywords: ["updated keyword"] }],
        }),
      });
    });
    await act(async () => {
      findButtonByText(container, "Сачувај састав")!.click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Овај састав је измењен на другом месту док сте га уређивали.",
    );
    expect(findButtonByText(container, "Поново учитај")).toBeDefined();
    expect(findButtonByText(container, "Сачувај као копију")).toBeDefined();
    expect(findButtonByText(container, "Препиши")).toBeDefined();
    act(() => {
      findButtonByText(container, "Откажи")!.click();
    });
    act(() => {
      container.querySelector<HTMLButtonElement>("#settings-tab-keybindings")!.click();
    });
    const shortcutRow = Array.from(container.querySelectorAll("tbody tr")).find(
      (candidate) => candidate.querySelector("kbd")?.textContent === "Ctrl+E",
    )!;
    expect(shortcutRow.textContent).toBe("Ctrl+EОтвори палету команди");
    expect(container.querySelector("thead")?.textContent).toBe("ПречицаРадња");
  });

  it("formats roster validation in the current language and interpolates the conflicting id", async () => {
    const draft = draftFromRoster(ROSTER);
    expect(validateRosterDraft(draft, [ROSTER])).toBe(
      'Another roster already uses the ID "review-squad".',
    );
    await switchLanguage("sr-Cyrl");
    expect(validateRosterDraft(draft, [ROSTER])).toBe(
      "Други састав већ користи ID „review-squad“.",
    );
    expect(validateRosterDraft({ ...draft, keywordsText: "" }, [])).toBe(
      "Додајте бар једну кључну реч.",
    );
  });
});
