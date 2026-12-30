import type {
  WireProviderStatus,
  WireServerSettings,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialShellState } from "../../state/shellReducer.ts";
import {
  makeClaudeProvider,
  makeProject,
  makeProvider,
  T0,
  T0_MS,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import {
  draftReadiness,
  previewRosters,
  RosterArchitectPanel,
  type RosterWorkbench,
  useRosterWorkbench,
} from "./NeuralGridRoster.tsx";
import { diffPlans, planRoster } from "./gridWorkload.ts";
import { useGridQuota } from "./useQuotaProviders.ts";

function isoAt(offsetMs: number): string {
  return new Date(T0_MS + offsetMs).toISOString();
}

function makeSettings(overrides: Partial<WireServerSettings> = {}): WireServerSettings {
  return {
    quotaFailoverMode: "cross-provider",
    defaultModelSelection: { instanceId: "claude-personal", model: "claude-opus-4-6" },
    quotaFailoverChain: [{ instanceId: "codex", model: "gpt-6.2-astra" }],
    teamRosters: [],
    waylandPresence: true,
    ...overrides,
  } as unknown as WireServerSettings;
}

function click(element: Element | null) {
  expect(element).not.toBeNull();
  act(() => {
    (element as HTMLElement).click();
  });
}

function keyDown(target: Element, key: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButtonByText(root: ParentNode, text: string): HTMLButtonElement | null {
  return (
    Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.trim() === text,
    ) ?? null
  );
}

function Harness({
  scopeProjectId = null,
  onWorkbench,
  onOpenTab,
  onCompareSlot,
}: {
  readonly scopeProjectId?: string | null;
  readonly onWorkbench: (workbench: RosterWorkbench) => void;
  readonly onOpenTab: (tab: string) => void;
  readonly onCompareSlot?: ((slotId: string) => void) | undefined;
}) {
  const workbench = useRosterWorkbench(scopeProjectId);
  onWorkbench(workbench);
  const { draft } = previewRosters(workbench);
  const { providers, now } = useGridQuota();
  return (
    <div>
      <button
        type="button"
        data-external-compare-trigger="seat-1"
        onClick={() => workbench.compareSeat("seat-1")}
      >
        External Compare
      </button>
      <div data-preview-draft-json="">{draft ? JSON.stringify(draft) : ""}</div>
      <RosterArchitectPanel
        workbench={workbench}
        onOpenTab={(tab) => onOpenTab(tab)}
        onCompareSlot={onCompareSlot}
        providers={providers}
        now={now}
      />
    </div>
  );
}

describe("RosterAlternatives", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => setLanguage("en"));
  });

  function renderHarness(
    onOpenTab: (tab: string) => void = vi.fn(),
    options: {
      readonly scopeProjectId?: string | null;
      readonly onCompareSlot?: ((slotId: string) => void) | undefined;
    } = {},
  ) {
    let latestWorkbench: RosterWorkbench | null = null;
    const renderWith = (scopeProjectId: string | null) => {
      act(() => {
        root.render(
          <Harness
            scopeProjectId={scopeProjectId}
            onWorkbench={(wb) => {
              latestWorkbench = wb;
            }}
            onOpenTab={onOpenTab}
            onCompareSlot={options.onCompareSlot}
          />,
        );
      });
    };
    renderWith(options.scopeProjectId ?? null);
    return {
      workbench: () => latestWorkbench!,
      setScope: renderWith,
    };
  }

  function seedSixConnectedAndTwoUnavailable(): ReadonlyArray<WireProviderStatus> {
    const glm = makeProvider({
      instanceId: "glm",
      driver: "glm",
      displayName: "GLM",
      models: [
        { slug: "glm-5", name: "GLM 5", isDefault: true, capabilities: {}, isCustom: false },
      ],
      dashboardUsageLimits: {
        checkedAt: isoAt(-2 * 60_000),
        windows: [
          {
            id: "glm-5h",
            kind: "session",
            label: "5h",
            usedPercent: 12,
            resetsAt: isoAt(3 * 60 * 60_000),
            windowDurationMins: 300,
          },
          {
            id: "glm-7d",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 66,
            resetsAt: isoAt(4 * 24 * 60 * 60_000),
            windowDurationMins: 10080,
          },
        ],
      },
    });
    const claudeWork = makeClaudeProvider({
      instanceId: "claude-work",
      displayName: "Claude Work",
      usageLimits: {
        checkedAt: isoAt(-5 * 60_000),
        windows: [
          {
            id: "5h",
            kind: "session",
            label: "Session",
            usedPercent: 30,
            resetsAt: isoAt(2 * 60 * 60_000),
          },
          {
            id: "7d",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 100,
            resetsAt: isoAt(160 * 60_000),
          },
        ],
      },
    });
    const claudePersonal = makeClaudeProvider({
      instanceId: "claude-personal",
      displayName: "Claude Personal",
      usageLimits: {
        checkedAt: isoAt(-1 * 60_000),
        windows: [
          {
            id: "5h",
            kind: "session",
            label: "Session",
            usedPercent: 8,
            resetsAt: isoAt(4 * 60 * 60_000),
          },
          {
            id: "7d",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 22,
            resetsAt: isoAt(5 * 24 * 60 * 60_000),
          },
        ],
      },
    });
    const codexFailed = makeProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      usageLimits: {
        checkedAt: T0,
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
      modelRefreshError: "upstream timeout",
    });
    const deepseekNoDaily = makeProvider({
      instanceId: "deepseek",
      driver: "deepseek",
      displayName: "DeepSeek",
      models: [
        {
          slug: "deepseek-reasoner",
          name: "DeepSeek V4",
          isDefault: true,
          capabilities: {},
          isCustom: false,
        },
      ],
      dashboardBalance: {
        balance: 34.73,
        currency: "USD",
        checkedAt: isoAt(-4 * 60_000),
      },
    });
    const antigravity = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      models: [
        {
          slug: "gemini-2.5-pro",
          name: "Gemini 2.5 Pro",
          isDefault: true,
          capabilities: {},
          isCustom: false,
        },
        { slug: "claude-opus-4-6", name: "Claude Opus 4.6", capabilities: {}, isCustom: false },
      ],
      dashboardUsageLimits: {
        checkedAt: isoAt(-3 * 60_000),
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini 5h",
            usedPercent: 10,
            resetsAt: isoAt(3 * 60 * 60_000),
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini weekly",
            usedPercent: 20,
            resetsAt: isoAt(4 * 24 * 60 * 60_000),
            windowDurationMins: 10080,
          },
          {
            id: "third-party-5h",
            kind: "session",
            label: "Claude/GPT 5h",
            usedPercent: 55,
            resetsAt: isoAt(2 * 60 * 60_000),
            windowDurationMins: 300,
          },
          {
            id: "third-party-weekly",
            kind: "weekly",
            label: "Claude/GPT weekly",
            usedPercent: 100,
            resetsAt: isoAt(120 * 60_000),
            windowDurationMins: 10080,
          },
        ],
      },
    });
    const geminiAuth = makeProvider({
      instanceId: "gemini",
      driver: "gemini",
      displayName: "Gemini",
      auth: { status: "unauthenticated" },
    });
    const grokDisabled = makeProvider({
      instanceId: "grok",
      driver: "grok",
      displayName: "Grok",
      enabled: false,
      status: "disabled",
    });
    return [
      glm,
      claudeWork,
      claudePersonal,
      codexFailed,
      deepseekNoDaily,
      antigravity,
      geminiAuth,
      grokDisabled,
    ];
  }

  it("distinguishes connected vs exhausted, failed refresh, shared driver instances, prepaid accounts, model families, and unavailable providers", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    const providers = seedSixConnectedAndTwoUnavailable();
    const roster: WireTeamRoster = {
      id: "review-team",
      name: "Review Team",
      keywords: ["review team"],
      seats: [
        {
          id: "seat-1",
          label: "Writing reviewer",
          count: 1,
          target: { providerInstanceId: "claude-work", model: "claude-opus-4-6" },
        },
      ],
    };
    const onOpenTab = vi.fn();
    useCockpitStore.setState({
      connectionState: "connected",
      providers,
      settings: makeSettings({ teamRosters: [roster] }),
      shell: createInitialShellState(),
    });
    const { workbench } = renderHarness(onOpenTab);

    act(() => {
      workbench().compareSeat("seat-1");
    });

    const panel = container.querySelector("[data-roster-alternatives]")!;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("Connected · 6/8");

    // Two instances sharing claudeAgent keep distinct instance captions.
    const claudePersonalCard = panel.querySelector('[data-alt-candidate="claude-personal"]')!;
    const claudeWorkCard = panel.querySelector('[data-alt-candidate="claude-work"]')!;
    expect(claudePersonalCard.textContent).toContain("claude-personal · claudeAgent");
    expect(claudeWorkCard.textContent).toContain("claude-work · claudeAgent");
    expect(claudeWorkCard.textContent).toContain("Current");
    expect(claudeWorkCard.textContent).toContain("CLI OK");
    expect(claudeWorkCard.textContent).toContain("Exhausted");
    expect(claudeWorkCard.textContent).toContain("0% left");
    expect(claudeWorkCard.textContent).toContain("7d resets in 2h 40m");
    expect(claudeWorkCard.getAttribute("data-bucket")).toBe("exhausted");

    // GLM labels both time windows directly, highlighting the tighter weekly allowance.
    const glmCard = panel.querySelector('[data-alt-candidate="glm"]')!;
    expect(glmCard.textContent).toContain("88% left");
    expect(glmCard.textContent).toContain("34% left");
    expect(glmCard.querySelector('[data-alt-window="glm-7d"]')?.hasAttribute("data-tightest")).toBe(
      true,
    );
    expect(glmCard.querySelector('[data-alt-window="glm-5h"]')?.hasAttribute("data-tightest")).toBe(
      false,
    );

    // Codex shows failed quota refresh & model refresh error distinctly from unknown.
    const codexCard = panel.querySelector('[data-alt-candidate="codex"]')!;
    expect(codexCard.getAttribute("data-bucket")).toBe("refresh-failed");
    expect(codexCard.textContent).toContain("Quota refresh failed");
    expect(codexCard.textContent).toContain("Model refresh failed: upstream timeout");

    // DeepSeek prepaid account with no daily reading never fabricates $0.00 spend.
    const deepseekCard = panel.querySelector('[data-alt-candidate="deepseek"]')!;
    expect(deepseekCard.textContent).toContain("$34.73");
    expect(deepseekCard.textContent).toContain("No daily reading yet");
    expect(deepseekCard.textContent).not.toContain("$0.00");

    // Antigravity updates displayed model family and allowance when changing Candidate model.
    const agCard = panel.querySelector('[data-alt-candidate="antigravity"]')!;
    // Current seat uses claude-opus-4-6, which antigravity lists -> Claude/GPT family (exhausted!)
    expect(agCard.textContent).toContain("Family · Claude/GPT");
    expect(agCard.getAttribute("data-bucket")).toBe("exhausted");
    click(agCard);
    const modelTrigger = panel.querySelector<HTMLButtonElement>(
      '[data-hud-select-trigger][aria-label="Candidate model"]',
    )!;
    click(modelTrigger);
    const geminiOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (opt) => opt.textContent?.includes("Gemini 2.5 Pro"),
    )!;
    click(geminiOption);
    expect(agCard.textContent).toContain("Family · Gemini");
    expect(agCard.textContent).toContain("90% left");
    expect(agCard.textContent).toContain("80% left");
    expect(agCard.getAttribute("data-bucket")).toBe("healthy");

    // Unavailable and unauthenticated providers are separated with intelligible next steps.
    const unavailList = panel.querySelector("[data-alt-unavailable-list]")!;
    expect(unavailList.querySelector('[data-alt-unavailable="gemini"]')?.textContent).toContain(
      "Sign in before assigning seats",
    );
    expect(unavailList.querySelector('[data-alt-unavailable="grok"]')?.textContent).toContain(
      "Enable in Provider settings",
    );
    click(unavailList.querySelector('[data-alt-unavailable="gemini"] button'));
    expect(onOpenTab).toHaveBeenCalledWith("providers");

    // Disconnected connection flags cached values as stale.
    act(() => {
      useCockpitStore.setState({ connectionState: "reconnecting" });
    });
    expect(glmCard.textContent).toContain("Stale");
    expect(glmCard.textContent).toContain("Last known value · connection reconnecting");
  });

  it("stages preview without saving, reconciles compatible/mapped/dropped options, and preserves existing draft edits and seat metadata", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    const providers = seedSixConnectedAndTwoUnavailable();
    const updateSettings = vi.fn().mockResolvedValue(undefined);
    const roster: WireTeamRoster = {
      id: "security-council",
      name: "Security Council",
      keywords: ["security council"],
      maxParallel: 2,
      wakePolicy: "first_failure_or_all",
      seats: [
        {
          id: "seat-1",
          label: "Lead auditor",
          count: 1,
          target: {
            providerInstanceId: "claude-work",
            model: "claude-opus-4-6",
            options: [
              { id: "effort", value: "high" },
              { id: "fastMode", value: true },
            ],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          isolation: "worktree",
          briefTemplate: "Audit auth boundaries",
          outputSchema: { type: "object" },
        },
        {
          id: "seat-2",
          label: "Second checker",
          count: 1,
          target: { providerInstanceId: "glm", model: "glm-5" },
          interactionMode: "plan",
        },
      ],
    };
    useCockpitStore.setState({
      connectionState: "connected",
      providers,
      settings: makeSettings({ teamRosters: [roster] }),
      updateSettings,
      shell: createInitialShellState(),
    });
    const { workbench } = renderHarness();

    // Start editing and make an unsaved draft edit before opening Compare.
    click(findButtonByText(container, "Edit Roster"));
    const maxParallelInput = container.querySelector<HTMLInputElement>(
      '[data-roster-inline-editor] input[aria-label="Max parallel"]',
    )!;
    act(() => {
      setInputValue(maxParallelInput, "4");
    });

    act(() => {
      workbench().compareSeat("seat-1");
    });

    const panel = container.querySelector("[data-roster-alternatives]")!;
    expect(panel.querySelector("[data-alt-staged-preview]")).toBeNull();
    expect(panel.querySelector("[data-alt-prompt]")).not.toBeNull();

    // Staging Codex maps effort -> reasoningEffort, resets unlisted model, and drops fastMode.
    click(panel.querySelector('[data-alt-candidate="codex"]'));
    expect(panel.querySelector('[data-alt-staged-preview="codex"]')).not.toBeNull();
    expect(panel.querySelector("[data-alt-model-compat]")?.textContent).toContain(
      "Model reset to provider default",
    );
    expect(panel.querySelector("[data-alt-options-mapped]")?.textContent).toContain("Reasoning");
    expect(panel.querySelector("[data-alt-options-dropped]")?.textContent).toContain("Fast Mode");
    // Draft and remote settings are still untouched while staging.
    expect(workbench().editing?.draft.seats[0]?.target?.providerInstanceId).toBe("claude-work");
    expect(updateSettings).not.toHaveBeenCalled();

    // Staging Claude Personal keeps model + both options.
    click(panel.querySelector('[data-alt-candidate="claude-personal"]'));
    expect(panel.querySelector("[data-alt-model-compat]")?.textContent).toContain(
      "Model kept: Claude Opus 4.6",
    );
    expect(panel.querySelector("[data-alt-options-kept]")?.textContent).toContain("Reasoning");
    expect(panel.querySelector("[data-alt-options-kept]")?.textContent).toContain("Fast Mode");
    expect(panel.querySelector("[data-alt-readiness-delta]")?.textContent).toBe(
      "Readiness · Check 1 item → Ready for a draft",
    );

    // Switch back to Codex and explicitly apply to unsaved draft only.
    click(panel.querySelector('[data-alt-candidate="codex"]'));
    click(panel.querySelector("[data-alt-apply]"));

    expect(container.querySelector("[data-roster-alternatives]")).toBeNull();
    expect(updateSettings).not.toHaveBeenCalled();
    expect(workbench().dirty).toBe(true);

    const draft = workbench().editing!.draft;
    expect(draft.maxParallelText).toBe("4");
    expect(draft.seats).toHaveLength(2);
    expect(draft.seats[0]).toEqual({
      id: "seat-1",
      label: "Lead auditor",
      count: 1,
      target: {
        providerInstanceId: "codex",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      runtimeMode: "approval-required",
      interactionMode: "default",
      isolation: "worktree",
      briefTemplate: "Audit auth boundaries",
      outputSchema: { type: "object" },
    });
    // Sibling seat is untouched.
    expect(draft.seats[1]).toEqual(roster.seats[1]);

    // Saving remains an explicit separate step.
    await act(async () => {
      findButtonByText(container, "Save roster")!.click();
      await Promise.resolve();
    });
    expect(updateSettings).toHaveBeenCalledTimes(1);
  });

  it("splits 1 seat by default for duplicate count groups without changing other seats, and supports explicit all-in-slot move", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    const providers = seedSixConnectedAndTwoUnavailable();
    const updateSettings = vi.fn().mockResolvedValue(undefined);
    const roster: WireTeamRoster = {
      id: "fanout",
      name: "Fanout",
      keywords: ["fanout"],
      seats: [
        {
          id: "seat-1",
          label: "Reviewer",
          count: 3,
          target: { providerInstanceId: "claude-work", model: "claude-opus-4-6" },
          runtimeMode: "full-access",
          isolation: "worktree",
          briefTemplate: "Review PR diff",
        },
        {
          id: "seat-2",
          label: "Pinned sibling",
          count: 1,
          target: { providerInstanceId: "claude-work", model: "claude-opus-4-6" },
        },
      ],
    };
    useCockpitStore.setState({
      connectionState: "connected",
      providers,
      settings: makeSettings({ teamRosters: [roster] }),
      updateSettings,
      shell: createInitialShellState(),
    });
    const { workbench } = renderHarness();

    act(() => {
      workbench().compareSeat("seat-1");
    });
    const panel = container.querySelector("[data-roster-alternatives]")!;
    click(panel.querySelector('[data-alt-candidate="claude-personal"]'));

    // Default scope is 1 seat split from ×3.
    expect(panel.querySelector('[data-alt-scope="one"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(panel.querySelector("[data-alt-scope-note]")?.textContent).toContain(
      "Splits 1 seat from this group and leaves 2 on Claude Work.",
    );
    expect(panel.querySelector("[data-alt-diff]")?.textContent).toContain("Claude Work 4 → 3");
    expect(panel.querySelector("[data-alt-diff]")?.textContent).toContain("Claude Personal 0 → 1");

    click(panel.querySelector("[data-alt-apply]"));
    expect(updateSettings).not.toHaveBeenCalled();

    const seatsAfterSplit = workbench().editing!.draft.seats;
    expect(seatsAfterSplit).toHaveLength(3);
    expect(seatsAfterSplit[0]).toMatchObject({
      id: "seat-1",
      count: 2,
      target: { providerInstanceId: "claude-work", model: "claude-opus-4-6" },
    });
    expect(seatsAfterSplit[1]).toEqual({
      id: "seat-3",
      label: "Reviewer",
      count: 1,
      target: { providerInstanceId: "claude-personal", model: "claude-opus-4-6" },
      runtimeMode: "full-access",
      isolation: "worktree",
      briefTemplate: "Review PR diff",
    });
    expect(seatsAfterSplit[2]).toEqual(roster.seats[1]);

    // Explicitly move all remaining 2 seats in seat-1.
    act(() => {
      workbench().compareSeat("seat-1");
    });
    const panel2 = container.querySelector("[data-roster-alternatives]")!;
    click(panel2.querySelector('[data-alt-candidate="glm"]'));
    click(panel2.querySelector('[data-alt-scope="all"]'));
    expect(panel2.querySelector("[data-alt-scope-note]")?.textContent).toContain(
      "Moves all 2 seats in this slot.",
    );
    click(panel2.querySelector("[data-alt-apply]"));

    const seatsAfterAll = workbench().editing!.draft.seats;
    expect(seatsAfterAll).toHaveLength(3);
    expect(seatsAfterAll[0]).toMatchObject({
      id: "seat-1",
      count: 2,
      target: { providerInstanceId: "glm" },
    });
    // Seat-2 is still untouched on claude-work.
    expect(seatsAfterAll[2]).toEqual(roster.seats[1]);
  });

  it("supports keyboard navigation, leaves HudSelect Escape intact, closes Compare before editor on Escape, and restores focus", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    const providers = seedSixConnectedAndTwoUnavailable();
    const roster: WireTeamRoster = {
      id: "kb-roster",
      name: "Keyboard Roster",
      keywords: ["kb roster"],
      seats: [
        {
          id: "seat-1",
          label: "Builder",
          count: 1,
          target: { providerInstanceId: "claude-work" },
        },
      ],
    };
    useCockpitStore.setState({
      connectionState: "connected",
      providers,
      settings: makeSettings({ teamRosters: [roster] }),
      shell: createInitialShellState(),
    });
    renderHarness();

    // Open inline editor and dirty it so we verify Escape closes Compare without touching the editor.
    click(findButtonByText(container, "Edit Roster"));
    const nameInput = container.querySelector<HTMLInputElement>(
      '[data-roster-inline-editor] input[aria-label="Roster name"]',
    )!;
    act(() => {
      setInputValue(nameInput, "Keyboard Roster Edited");
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-external-compare-trigger="seat-1"]',
    )!;
    act(() => {
      trigger.focus();
    });
    click(trigger);

    const panel = container.querySelector("[data-roster-alternatives]")!;
    const radios = Array.from(panel.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(radios.length).toBe(6);
    expect(document.activeElement).toBe(radios[0]);

    // ArrowDown moves focus and stages the next candidate without touching draft.
    keyDown(radios[0]!, "ArrowDown");
    expect(document.activeElement).toBe(radios[1]);
    expect(radios[1]!.getAttribute("aria-checked")).toBe("true");
    expect(panel.querySelector("[data-alt-staged-preview]")).not.toBeNull();

    // Open Candidate model HudSelect dropdown and press Escape -> closes ONLY dropdown!
    const modelTrigger = panel.querySelector<HTMLButtonElement>(
      '[data-hud-select-trigger][aria-label="Candidate model"]',
    )!;
    click(modelTrigger);
    expect(modelTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(keyDown(modelTrigger, "Escape").defaultPrevented).toBe(true);
    expect(modelTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(modelTrigger);
    expect(container.querySelector("[data-roster-alternatives]")).not.toBeNull();

    // Top-level modal open -> Compare ignores Escape.
    act(() => {
      useCockpitStore.setState({ settingsModalOpen: true });
    });
    keyDown(modelTrigger, "Escape");
    expect(container.querySelector("[data-roster-alternatives]")).not.toBeNull();
    act(() => {
      useCockpitStore.setState({ settingsModalOpen: false });
    });

    // Escape now closes ONLY Compare Alternatives, keeps dirty editor open, and restores focus to trigger!
    expect(keyDown(modelTrigger, "Escape").defaultPrevented).toBe(true);
    expect(container.querySelector("[data-roster-alternatives]")).toBeNull();
    expect(container.querySelector("[data-roster-inline-editor]")).not.toBeNull();
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Next Escape triggers the existing discard confirmation guard.
    keyDown(nameInput, "Escape");
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Discard unsaved roster edits?",
    );
  });

  it("preserves repo roster override and shadowed guards plus cross-roster dirty discard protection", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    const providers = seedSixConnectedAndTwoUnavailable();
    const updateSettings = vi.fn().mockResolvedValue(undefined);
    const repoUnshadowed: WireTeamRoster = {
      id: "repo-review",
      name: "Repo Review",
      keywords: ["repo review"],
      seats: [{ id: "seat-1", label: "Reviewer", target: { providerInstanceId: "claude-work" } }],
    };
    const repoShadowed: WireTeamRoster = {
      id: "shared-id",
      name: "Repo Shared",
      keywords: ["shared"],
      seats: [{ id: "seat-1", label: "Shadowed", target: { providerInstanceId: "claude-work" } }],
    };
    const localOverride: WireTeamRoster = {
      id: "shared-id",
      name: "Local Shared",
      keywords: ["shared"],
      seats: [{ id: "seat-1", label: "Local", target: { providerInstanceId: "claude-work" } }],
    };
    const baseShell = createInitialShellState();
    useCockpitStore.setState({
      connectionState: "connected",
      providers,
      settings: makeSettings({ teamRosters: [localOverride] }),
      updateSettings,
      shell: {
        ...baseShell,
        projectsById: {
          "proj-1": makeProject({
            id: "proj-1",
            title: "Alpha",
            repoTeamRosters: [repoUnshadowed, repoShadowed],
          }),
        },
      },
    });
    const { workbench } = renderHarness();

    // 1. Shadowed repo roster blocks apply and offers switching to the local roster.
    act(() => {
      workbench().selectKey("repo:proj-1:shared-id");
    });
    act(() => {
      workbench().compareSeat("seat-1");
    });
    const shadowedPanel = container.querySelector("[data-roster-alternatives]")!;
    expect(shadowedPanel.querySelector("[data-alt-shadowed]")).not.toBeNull();
    click(shadowedPanel.querySelector('[data-alt-candidate="claude-personal"]'));
    expect(shadowedPanel.querySelector<HTMLButtonElement>("[data-alt-apply]")?.disabled).toBe(true);
    click(findButtonByText(shadowedPanel, "Switch to local roster"));
    expect(workbench().selected?.key).toBe("local:shared-id");
    expect(container.querySelector("[data-roster-alternatives]")).toBeNull();

    // 2. Dirty edits on local roster guard opening Compare on another roster until confirmed.
    click(findButtonByText(container, "Edit Roster"));
    const nameInput = container.querySelector<HTMLInputElement>(
      '[data-roster-inline-editor] input[aria-label="Roster name"]',
    )!;
    act(() => {
      setInputValue(nameInput, "Local Shared Dirty");
    });
    act(() => {
      workbench().selectKey("repo:proj-1:repo-review");
    });
    act(() => {
      workbench().compareSeat("seat-1");
    });
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(container.querySelector("[data-roster-alternatives]")).toBeNull();
    click(findButtonByText(container, "Keep editing"));
    expect(workbench().editing?.draft.name).toBe("Local Shared Dirty");

    // Confirming Discard opens Compare on the unshadowed repo roster.
    act(() => {
      workbench().compareSeat("seat-1");
    });
    click(findButtonByText(container, "Discard"));
    const repoPanel = container.querySelector("[data-roster-alternatives]")!;
    expect(repoPanel).not.toBeNull();
    click(repoPanel.querySelector('[data-alt-candidate="claude-personal"]'));
    const applyBtn = repoPanel.querySelector<HTMLButtonElement>("[data-alt-apply]")!;
    expect(applyBtn.textContent).toContain("Create local override draft");
    click(applyBtn);

    expect(updateSettings).not.toHaveBeenCalled();
    expect(workbench().editing?.originalId).toBeNull();
    expect(workbench().editing?.draft.id).toBe("repo-review");
    expect(workbench().editing?.draft.seats[0]?.target?.providerInstanceId).toBe("claude-personal");
    expect(workbench().dirty).toBe(true);
  });

  it("handles DeepSeek top-up, genuine zero spend, zero balance, and missing balance distinctly and switches live to Serbian Cyrillic", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    const providers = [
      makeProvider({
        instanceId: "ds-topup",
        driver: "deepseek",
        displayName: "DeepSeek TopUp",
        dashboardBalance: {
          balance: 50,
          currency: "USD",
          topUp: true,
          since: isoAt(-60_000),
          checkedAt: T0,
        },
      }),
      makeProvider({
        instanceId: "ds-zero-spend",
        driver: "deepseek",
        displayName: "DeepSeek Idle",
        dashboardBalance: {
          balance: 12.5,
          currency: "USD",
          spentToday: 0,
          since: isoAt(-60_000),
          checkedAt: T0,
        },
      }),
      makeProvider({
        instanceId: "ds-empty",
        driver: "deepseek",
        displayName: "DeepSeek Empty",
        dashboardBalance: {
          balance: 0,
          currency: "USD",
          checkedAt: T0,
        },
      }),
      makeProvider({
        instanceId: "ds-missing",
        driver: "deepseek",
        displayName: "DeepSeek Unknown",
      }),
    ];
    const roster: WireTeamRoster = {
      id: "ds-roster",
      name: "Cash Roster",
      keywords: ["cash roster"],
      seats: [{ id: "seat-1", label: "Analyst", target: { providerInstanceId: "ds-empty" } }],
    };
    useCockpitStore.setState({
      connectionState: "connected",
      providers,
      settings: makeSettings({ teamRosters: [roster] }),
      shell: createInitialShellState(),
    });
    const { workbench } = renderHarness();

    act(() => {
      workbench().compareSeat("seat-1");
    });

    const panel = container.querySelector("[data-roster-alternatives]")!;
    expect(panel.querySelector('[data-alt-candidate="ds-topup"]')?.textContent).toContain(
      "Top-up detected",
    );
    expect(panel.querySelector('[data-alt-candidate="ds-zero-spend"]')?.textContent).toContain(
      "~$0.00 today",
    );
    expect(panel.querySelector('[data-alt-candidate="ds-empty"]')?.textContent).toContain(
      "Zero balance",
    );
    expect(panel.querySelector('[data-alt-candidate="ds-missing"]')?.textContent).toContain(
      "Balance unavailable",
    );

    click(panel.querySelector('[data-alt-candidate="ds-zero-spend"]'));

    // Switch live to Serbian Cyrillic while mounted.
    await act(async () => setLanguage("sr-Cyrl"));
    expect(panel.textContent).toContain("Упореди алтернативе");
    expect(panel.textContent).toContain("Преглед измене");
    expect(panel.textContent).toContain("Примени на нацрт");
    expect(panel.textContent).toContain("Уочена допуна");
    expect(panel.textContent).toContain("Нулто стање");
    expect(panel.textContent).toContain("Стање није доступно");
    // Dynamic user data stays verbatim.
    expect(panel.textContent).toContain("Analyst");
    expect(panel.textContent).toContain("DeepSeek TopUp");
  });

  it("retires expired cached dashboard readings through useGridQuota instead of showing stale percentages", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    const expiredGlm = makeProvider({
      instanceId: "glm",
      driver: "glm",
      displayName: "GLM",
      dashboardUsageLimits: {
        checkedAt: isoAt(-6 * 60 * 60_000),
        windows: [
          {
            id: "glm-5h",
            kind: "session",
            label: "5h",
            usedPercent: 15,
            resetsAt: isoAt(-1 * 60_000),
            windowDurationMins: 300,
          },
        ],
      },
    });
    const roster: WireTeamRoster = {
      id: "freshness",
      name: "Freshness",
      keywords: ["freshness"],
      seats: [{ id: "seat-1", label: "Checker", target: { providerInstanceId: "glm" } }],
    };
    useCockpitStore.setState({
      connectionState: "connected",
      providers: [expiredGlm],
      settings: makeSettings({ teamRosters: [roster] }),
      shell: createInitialShellState(),
    });
    const { workbench } = renderHarness();

    act(() => {
      workbench().compareSeat("seat-1");
    });

    const glmCard = container.querySelector('[data-alt-candidate="glm"]')!;
    expect(glmCard.getAttribute("data-bucket")).toBe("unknown");
    expect(glmCard.textContent).toContain("Quota unknown");
    expect(glmCard.textContent).not.toContain("85% left");
  });

  it("keeps an unavailable staged model selection instead of silently falling back to provider default until the user picks an available choice", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    const providers = seedSixConnectedAndTwoUnavailable();
    const roster: WireTeamRoster = {
      id: "model-race",
      name: "Model Race",
      keywords: ["model race"],
      seats: [
        {
          id: "seat-1",
          label: "Reviewer",
          count: 1,
          target: { providerInstanceId: "claude-work", model: "claude-opus-4-6" },
        },
      ],
    };
    useCockpitStore.setState({
      connectionState: "connected",
      providers,
      settings: makeSettings({ teamRosters: [roster] }),
      shell: createInitialShellState(),
    });
    const { workbench } = renderHarness();

    act(() => {
      workbench().compareSeat("seat-1");
    });

    const panel = container.querySelector("[data-roster-alternatives]")!;
    click(panel.querySelector('[data-alt-candidate="antigravity"]'));
    const modelTrigger = () =>
      panel.querySelector<HTMLButtonElement>(
        '[data-hud-select-trigger][aria-label="Candidate model"]',
      )!;
    click(modelTrigger());
    const geminiOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (opt) => opt.textContent?.includes("Gemini 2.5 Pro"),
    )!;
    click(geminiOption);

    const applyButton = () => panel.querySelector<HTMLButtonElement>("[data-alt-apply]")!;
    expect(applyButton().disabled).toBe(false);
    expect(modelTrigger().textContent).toContain("Gemini 2.5 Pro");

    // Provider refresh removes gemini-2.5-pro while it is staged.
    const refreshed = providers.map((provider) =>
      provider.instanceId === "antigravity"
        ? {
            ...provider,
            models: provider.models.filter((entry) => entry.slug !== "gemini-2.5-pro"),
          }
        : provider,
    );
    act(() => {
      useCockpitStore.setState({ providers: refreshed });
    });

    expect(modelTrigger().textContent).toContain("gemini-2.5-pro (unavailable)");
    expect(modelTrigger().textContent).not.toContain("Provider default");
    expect(modelTrigger().getAttribute("aria-invalid")).toBe("true");
    expect(panel.querySelector('[data-alt-candidate="antigravity"]')?.textContent).toContain(
      "gemini-2.5-pro",
    );
    expect(panel.querySelector('[data-alt-candidate="antigravity"]')?.textContent).not.toContain(
      "Default model",
    );
    expect(panel.querySelector("[data-alt-model-unavailable]")?.textContent).toContain(
      "gemini-2.5-pro",
    );
    expect(panel.querySelector("[data-alt-model-compat]")?.textContent).toContain(
      "Model unavailable: gemini-2.5-pro",
    );
    expect(panel.querySelector("[data-alt-model-compat]")?.textContent).not.toContain(
      "Model reset to provider default",
    );
    expect(applyButton().disabled).toBe(true);
    click(applyButton());
    expect(workbench().editing).toBeNull();

    // Live Serbian Cyrillic localizes the unavailable-model explanation while keeping model slug verbatim.
    await act(async () => setLanguage("sr-Cyrl"));
    expect(panel.querySelector("[data-alt-model-unavailable]")?.textContent).toContain(
      "gemini-2.5-pro",
    );
    expect(panel.querySelector("[data-alt-model-unavailable]")?.textContent).toContain("Модел");
    await act(async () => setLanguage("en"));

    // If the model returns on a subsequent refresh, the exact staged selection recovers cleanly.
    act(() => {
      useCockpitStore.setState({ providers });
    });
    expect(panel.querySelector("[data-alt-model-unavailable]")).toBeNull();
    expect(applyButton().disabled).toBe(false);
    expect(modelTrigger().textContent).toContain("Gemini 2.5 Pro");

    // Removing it again and explicitly selecting Provider default re-enables apply intentionally.
    act(() => {
      useCockpitStore.setState({ providers: refreshed });
    });
    expect(applyButton().disabled).toBe(true);
    click(modelTrigger());
    const defaultOption = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((opt) => opt.textContent?.trim() === "Provider default")!;
    click(defaultOption);
    expect(panel.querySelector("[data-alt-model-unavailable]")).toBeNull();
    expect(applyButton().disabled).toBe(false);
    click(applyButton());
    expect(workbench().editing?.draft.seats[0]?.target).toEqual({
      providerInstanceId: "antigravity",
    });
  });

  it("prevents edits, apply, cancel, Escape, and selection switches while Save roster is in flight, and unlocks on error", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    const providers = seedSixConnectedAndTwoUnavailable();
    let resolveSave: (() => void) | null = null;
    let rejectSave: ((error: Error) => void) | null = null;
    const updateSettings = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          resolveSave = resolve;
          rejectSave = reject;
        }),
    );
    const rosterA: WireTeamRoster = {
      id: "alpha",
      name: "Alpha",
      keywords: ["alpha"],
      seats: [
        { id: "seat-1", label: "Lead", count: 1, target: { providerInstanceId: "claude-work" } },
        { id: "seat-2", label: "Helper", count: 1, target: { providerInstanceId: "glm" } },
      ],
    };
    const rosterB: WireTeamRoster = {
      id: "beta",
      name: "Beta",
      keywords: ["beta"],
      seats: [{ id: "seat-1", label: "Other", count: 1, target: { providerInstanceId: "glm" } }],
    };
    useCockpitStore.setState({
      connectionState: "connected",
      providers,
      settings: makeSettings({ teamRosters: [rosterA, rosterB] }),
      updateSettings,
      shell: createInitialShellState(),
    });
    const { workbench } = renderHarness();

    click(findButtonByText(container, "Edit Roster"));
    const nameInput = () =>
      container.querySelector<HTMLInputElement>(
        '[data-roster-inline-editor] input[aria-label="Roster name"]',
      )!;
    act(() => {
      setInputValue(nameInput(), "Alpha v2");
    });

    // Open Compare Alternatives and stage a candidate while the editor is open.
    act(() => {
      workbench().compareSeat("seat-1");
    });
    const panel = container.querySelector("[data-roster-alternatives]")!;
    click(panel.querySelector('[data-alt-candidate="claude-personal"]'));
    expect(panel.querySelector<HTMLButtonElement>("[data-alt-apply]")?.disabled).toBe(false);

    // Start saving (in-flight promise).
    act(() => {
      findButtonByText(container, "Save roster")!.click();
    });
    expect(workbench().saving).toBe(true);
    expect(findButtonByText(container, "Cancel")?.disabled).toBe(true);
    expect(panel.querySelector<HTMLButtonElement>("[data-alt-apply]")?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('[data-roster-tab="beta"]')?.disabled).toBe(
      true,
    );

    // Attempt late edits, apply, cancel, Escape, select, and slot switches while saving.
    act(() => {
      setInputValue(nameInput(), "Alpha v3 late");
      workbench().updateDraft({ ...workbench().editing!.draft, name: "Alpha v4 programmatic" });
      workbench().applyAlternativeDraft({
        ...workbench().editing!.draft,
        name: "Alpha v5 compare",
      });
      workbench().requestCancel();
      workbench().selectKey("local:beta");
      workbench().compareSeat("seat-2");
      workbench().closeCompare();
    });
    const escapeEvent = keyDown(nameInput(), "Escape");
    expect(escapeEvent.defaultPrevented).toBe(true);

    // State stayed safely locked on the in-flight save.
    expect(workbench().editing?.draft.name).toBe("Alpha v2");
    expect(workbench().selected?.key).toBe("local:alpha");
    expect(workbench().comparingSlotId).toBe("seat-1");
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();

    // Reject first save -> controls unlock and edits stay preserved with error shown.
    await act(async () => {
      rejectSave?.(new Error("disk busy"));
      await Promise.resolve();
    });
    expect(workbench().saving).toBe(false);
    expect(workbench().saveError).toContain("disk busy");
    expect(workbench().editing?.draft.name).toBe("Alpha v2");
    expect(findButtonByText(container, "Cancel")?.disabled).toBe(false);
    expect(panel.querySelector<HTMLButtonElement>("[data-alt-apply]")?.disabled).toBe(false);

    // Retry save and resolve cleanly.
    act(() => {
      findButtonByText(container, "Save roster")!.click();
    });
    expect(workbench().saving).toBe(true);
    await act(async () => {
      resolveSave?.();
      await Promise.resolve();
    });
    expect(workbench().saving).toBe(false);
    expect(workbench().editing).toBeNull();
    expect(workbench().comparingSlotId).toBeNull();
    expect(workbench().selected?.key).toBe("local:alpha");
  });

  it("tracks sourceKey on repo override drafts so Use in draft blocks when dirty, deltas keep saved baseline, and switching tabs renders the selected roster", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    const providers = seedSixConnectedAndTwoUnavailable();
    const localRoster: WireTeamRoster = {
      id: "local-team",
      name: "Local Team",
      keywords: ["local team"],
      seats: [{ id: "seat-1", label: "Local", count: 1, target: { providerInstanceId: "glm" } }],
    };
    const repoRoster: WireTeamRoster = {
      id: "repo-audit",
      name: "Repo Audit",
      keywords: ["repo audit"],
      seats: [
        {
          id: "seat-1",
          label: "Auditor",
          count: 1,
          target: { providerInstanceId: "claude-work" },
        },
      ],
    };
    const baseShell = createInitialShellState();
    useCockpitStore.setState({
      connectionState: "connected",
      providers,
      settings: makeSettings({ teamRosters: [localRoster] }),
      shell: {
        ...baseShell,
        projectsById: {
          "proj-1": makeProject({
            id: "proj-1",
            title: "Alpha",
            repoTeamRosters: [repoRoster],
          }),
        },
      },
    });
    const { workbench } = renderHarness();

    // Select repo roster and start an unmodified local override draft.
    act(() => {
      workbench().selectKey("repo:proj-1:repo-audit");
    });
    click(container.querySelector('[data-roster-override="repo-audit"]'));
    expect(workbench().editing?.originalId).toBeNull();
    expect(workbench().editsSelected).toBe(true);
    expect(workbench().dirty).toBe(false);
    expect(previewRosters(workbench())).toEqual({ saved: repoRoster, draft: null });
    expect(
      container.querySelector<HTMLButtonElement>('[data-roster-use-in-draft="repo-audit"]')
        ?.disabled,
    ).toBe(false);

    // Dirty the repo override via Compare Alternatives.
    click(container.querySelector('[data-roster-compare="seat-1"]'));
    const panel = container.querySelector("[data-roster-alternatives]")!;
    click(panel.querySelector('[data-alt-candidate="claude-personal"]'));
    click(panel.querySelector("[data-alt-apply]"));

    expect(workbench().editsSelected).toBe(true);
    expect(workbench().dirty).toBe(true);
    // Use in draft is blocked while dirty, and repo tab is marked edited.
    const repoUseInDraft = container.querySelector<HTMLButtonElement>(
      '[data-roster-use-in-draft="repo-audit"]',
    )!;
    expect(repoUseInDraft.disabled).toBe(true);
    expect(draftReadiness(workbench(), workbench().selected!).blocked).toBe(
      "Save or discard the roster edits first",
    );
    expect(
      container.querySelector('[data-roster-tab="repo-audit"]')?.hasAttribute("data-roster-edited"),
    ).toBe(true);

    // previewRosters preserves saved baseline for repo-override diffing.
    const preview = previewRosters(workbench());
    expect(preview.saved).toEqual(repoRoster);
    expect(preview.draft?.seats[0]?.target?.providerInstanceId).toBe("claude-personal");
    const deltas = diffPlans(
      planRoster(preview.saved!, providers, (text) => text),
      planRoster(preview.draft!, providers, (text) => text),
    );
    expect(deltas.length).toBeGreaterThan(0);

    // Clicking another roster tab renders that tab instead of locking blueprint/readiness onto the repo draft.
    click(container.querySelector('[data-roster-tab="local-team"]'));
    expect(workbench().selected?.key).toBe("local:local-team");
    expect(workbench().editsSelected).toBe(false);
    expect(previewRosters(workbench())).toEqual({ saved: localRoster, draft: null });
    expect(
      container.querySelector<HTMLButtonElement>('[data-roster-use-in-draft="local-team"]')
        ?.disabled,
    ).toBe(false);
  });

  it("clears comparingSlotId when project scope hides the compared repo roster and routes slot selection through onCompareSlot", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    const providers = seedSixConnectedAndTwoUnavailable();
    const localRoster: WireTeamRoster = {
      id: "local-team",
      name: "Local Team",
      keywords: ["local team"],
      seats: [{ id: "seat-1", label: "Local 1", count: 1, target: { providerInstanceId: "glm" } }],
    };
    const repoAlpha: WireTeamRoster = {
      id: "repo-alpha",
      name: "Repo Alpha",
      keywords: ["repo alpha"],
      seats: [
        {
          id: "seat-1",
          label: "Alpha Lead",
          count: 1,
          target: { providerInstanceId: "claude-work" },
        },
        {
          id: "seat-2",
          label: "Alpha Checker",
          count: 1,
          target: { providerInstanceId: "glm" },
        },
      ],
    };
    const repoBeta: WireTeamRoster = {
      id: "repo-beta",
      name: "Repo Beta",
      keywords: ["repo beta"],
      seats: [
        {
          id: "seat-1",
          label: "Beta Lead",
          count: 1,
          target: { providerInstanceId: "claude-personal" },
        },
      ],
    };
    const baseShell = createInitialShellState();
    useCockpitStore.setState({
      connectionState: "connected",
      providers,
      settings: makeSettings({ teamRosters: [localRoster] }),
      shell: {
        ...baseShell,
        projectsById: {
          "proj-a": makeProject({ id: "proj-a", title: "Alpha", repoTeamRosters: [repoAlpha] }),
          "proj-b": makeProject({ id: "proj-b", title: "Beta", repoTeamRosters: [repoBeta] }),
        },
      },
    });
    const routedSlots: string[] = [];
    let currentWorkbench: RosterWorkbench | null = null;
    const { workbench, setScope } = renderHarness(vi.fn(), {
      onCompareSlot: (slotId) => {
        routedSlots.push(slotId);
        currentWorkbench?.compareSeat(slotId);
      },
    });
    currentWorkbench = workbench();

    // Select repo-alpha and open Compare via WaveSpecHub -> routes through onCompareSlot.
    act(() => {
      workbench().selectKey("repo:proj-a:repo-alpha");
    });
    currentWorkbench = workbench();
    click(container.querySelector('[data-roster-compare="seat-1"]'));
    expect(routedSlots).toEqual(["seat-1"]);
    expect(
      container.querySelector("[data-roster-alternatives]")?.getAttribute("data-slot-id"),
    ).toBe("seat-1");

    // Switch slot via RosterAlternatives slot picker -> routes through onCompareSlot.
    const slotTrigger = container.querySelector<HTMLButtonElement>(
      '[data-hud-select-trigger][aria-label="Planned seat to compare"]',
    )!;
    currentWorkbench = workbench();
    click(slotTrigger);
    const seat2Option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (opt) => opt.textContent?.includes("Alpha Checker"),
    )!;
    click(seat2Option);
    expect(routedSlots).toEqual(["seat-1", "seat-2"]);
    expect(
      container.querySelector("[data-roster-alternatives]")?.getAttribute("data-slot-id"),
    ).toBe("seat-2");

    // Changing project scope to proj-b hides repo-alpha -> comparingSlotId clears instead of switching to entries[0].
    setScope("proj-b");
    expect(workbench().comparingSlotId).toBeNull();
    expect(container.querySelector("[data-roster-alternatives]")).toBeNull();

    // Returning to All projects does not resurrect the closed comparison.
    setScope(null);
    expect(workbench().comparingSlotId).toBeNull();
    expect(container.querySelector("[data-roster-alternatives]")).toBeNull();

    // Comparing a local roster stays open across project scope changes since local rosters remain visible.
    act(() => {
      workbench().selectKey("local:local-team");
    });
    currentWorkbench = workbench();
    click(container.querySelector('[data-roster-compare="seat-1"]'));
    expect(workbench().comparingSlotId).toBe("seat-1");
    setScope("proj-b");
    expect(workbench().comparingSlotId).toBe("seat-1");
    expect(container.querySelector("[data-roster-alternatives]")).not.toBeNull();
  });

  it("uses syn-grid-eyebrow on the Unavailable providers heading so desktop grid spans full width", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    const providers = seedSixConnectedAndTwoUnavailable();
    const roster: WireTeamRoster = {
      id: "unavail-heading",
      name: "Heading Check",
      keywords: ["heading check"],
      seats: [{ id: "seat-1", label: "Reviewer", count: 1, target: { providerInstanceId: "glm" } }],
    };
    useCockpitStore.setState({
      connectionState: "connected",
      providers,
      settings: makeSettings({ teamRosters: [roster] }),
      shell: createInitialShellState(),
    });
    const { workbench } = renderHarness();

    act(() => {
      workbench().compareSeat("seat-1");
    });

    const heading = container.querySelector("[data-alt-unavailable-list] > .syn-grid-eyebrow");
    expect(heading?.textContent).toBe("Unavailable providers");
  });
});
