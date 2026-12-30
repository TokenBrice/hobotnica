import type { WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { useCockpitStore, type SettingsModalTab } from "../state/cockpitStore.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { SaveRosterDialog } from "./SaveRosterDialog.tsx";
import { SettingsModal } from "./SettingsModal.tsx";
import {
  findButtonByText,
  makeServerConfigState,
  makeSettings,
  makeSettingsProvider,
  setInputValue,
  setSelectValue,
} from "../testUtils/settingsTestHelpers.ts";

describe("SettingsModal teams and rosters", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  afterEach(() => {
    resetClaudeVillePortraitCacheForTest();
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
});
