import type { WireProviderStatus, WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import type { FleetAgentEntry, FleetWaveGroup } from "../state/fleetReducer.ts";
import { DelegationWaveCard } from "./DelegationWaveCard.tsx";

const T0_MS = Date.parse("2026-11-29T10:00:00.000Z");

const codex: WireProviderStatus = {
  instanceId: "codex",
  driver: "codex",
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "0.42.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-29T10:00:00.000Z",
  models: [
    { slug: "gpt-5.4", name: "GPT-5.4", isDefault: true, isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

function makeAgent(overrides: Partial<FleetAgentEntry>): FleetAgentEntry {
  return {
    key: "child-a",
    subagentId: "sub-a",
    owningThreadId: "thread-1",
    childThreadId: null,
    origin: "app_owned",
    waveId: "run-1:wave-0",
    waveOrder: 0,
    role: "reviewer",
    title: "Review the private auth change",
    providerInstanceId: "codex",
    providerDriver: "codex",
    model: "gpt-5.4",
    effort: "high",
    status: "completed",
    phase: "completed",
    isActive: false,
    isFailed: false,
    isStopped: false,
    isPaused: false,
    pause: null,
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    planProgress: null,
    workingSet: [],
    tokenUsage: null,
    toolCount: 0,
    pendingActions: [],
    pendingActionCount: 0,
    operatorPendingActions: [],
    operatorPendingActionCount: 0,
    failureSummary: null,
    failureClass: null,
    promptPreview: "PRIVATE TASK PROMPT about the auth change",
    resultPreview: null,
    fullResult: null,
    turnItemId: null,
    nativeSessionId: null,
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 1_000,
    completedAtMs: T0_MS + 1_000,
    ...overrides,
  };
}

describe("DelegationWaveCard Save as roster", () => {
  const originalStoreState = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    vi.restoreAllMocks();
  });

  it("keeps the synthesis row visible and provides controls once its child launches", async () => {
    const agent = makeAgent({
      isSynthesis: true,
      key: "synthesis-child",
      subagentId: "synthesis-task",
      childThreadId: "synthesis-child",
      isActive: true,
      status: "running",
      phase: "thinking",
    });
    const wave: FleetWaveGroup = {
      waveId: "wave:test",
      waveNumber: 1,
      label: "Wave 1",
      agents: [],
      totalCount: 0,
      activeCount: 0,
      completedCount: 0,
      failedCount: 0,
      stoppedCount: 0,
      pausedCount: 0,
      needsYouCount: 0,
      startedAtMs: T0_MS,
    };
    const inspectSubagent = vi.fn();
    const stopSubagent = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({ inspectSubagent, stopSubagent });
    const render = (
      state: Pick<NonNullable<FleetWaveGroup["synthesis"]>, "status" | "agent" | "reason">,
    ) =>
      act(() =>
        root.render(
          <DelegationWaveCard
            threadId="thread-1"
            fleetVisible
            wave={{
              ...wave,
              synthesis: {
                parentRunId: "run-1",
                seatIndex: 2,
                createdAt: new Date(T0_MS).toISOString(),
                ...state,
              },
            }}
          />,
        ),
      );
    const row = () => container.querySelector("[data-wave-synthesis]")!;
    render({ status: "waiting" });
    expect(row().textContent).toContain("Waiting for primary seats");
    render({ status: "skipped", reason: "parent_stopped" });
    expect(row().textContent).toContain("Skipped · Parent stopped");
    render({ status: "running", agent });
    expect(row().textContent).toContain("Running");
    act(() => row().querySelector<HTMLButtonElement>("button")!.click());
    expect(inspectSubagent).toHaveBeenCalledWith(
      expect.objectContaining({ subagentId: agent.subagentId }),
    );
    await act(async () =>
      row().querySelector<HTMLButtonElement>('[aria-label="Stop synthesis"]')!.click(),
    );
    expect(stopSubagent).toHaveBeenCalledWith("thread-1", {
      subagentId: agent.subagentId,
      childThreadId: agent.childThreadId,
      runId: "run-1",
    });
    render({ status: "completed", agent });
    expect(row().textContent).toContain("Completed");
    expect(row().querySelector('[aria-label="Stop synthesis"]')).toBeNull();
  });

  it("opens a review dialog from the expanded panel with grouped seats and no task prompt, then saves a valid roster", async () => {
    const agents = [
      makeAgent({ key: "child-a", subagentId: "sub-a", role: "reviewer" }),
      makeAgent({ key: "child-b", subagentId: "sub-b", waveOrder: 1, role: "critic" }),
      makeAgent({
        key: "child-c",
        subagentId: "sub-c",
        waveOrder: 2,
        role: "research",
        providerInstanceId: null,
        providerDriver: null,
        model: null,
        effort: null,
      }),
    ];
    const wave: FleetWaveGroup = {
      waveId: "run-1:wave-0",
      label: "Wave 1",
      waveNumber: 1,
      agents,
      totalCount: 3,
      activeCount: 0,
      completedCount: 3,
      failedCount: 0,
      stoppedCount: 0,
      pausedCount: 0,
      needsYouCount: 0,
      startedAtMs: T0_MS,
    };
    const updateSettings = vi.fn().mockResolvedValue({});
    useCockpitStore.setState({
      providers: [codex],
      settings: { teamRosters: [] } as unknown as WireServerSettings,
      updateSettings,
    });

    act(() => {
      root.render(<DelegationWaveCard threadId="thread-1" wave={wave} fleetVisible={false} />);
    });
    const findButton = (text: string) =>
      Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === text,
      );
    expect(findButton("Save as roster")).toBeUndefined();

    act(() => {
      container.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
    });
    act(() => {
      findButton("Save as roster")!.click();
    });
    expect(useCockpitStore.getState().saveRosterTarget).toEqual({
      threadId: "thread-1",
      waveId: "run-1:wave-0",
    });

    const dialog = document.body.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Save as roster"]',
    )!;
    expect(container.contains(dialog)).toBe(false);
    const nameInput = dialog.querySelector<HTMLInputElement>('[aria-label="Roster name"]')!;
    expect(document.activeElement).toBe(nameInput);
    expect(dialog.querySelectorAll("[data-roster-seat]")).toHaveLength(2);
    expect(dialog.querySelector<HTMLInputElement>('[aria-label="Seat 1 count"]')!.value).toBe("2");
    expect(dialog.querySelector<HTMLSelectElement>('[aria-label="Seat 1 Reasoning"]')!.value).toBe(
      "high",
    );
    expect(dialog.querySelector('[aria-label="Seat 1 role"]')).toBeNull();
    expect(dialog.querySelector('[aria-label="Seat 1 isolation"]')).toBeNull();
    expect(dialog.querySelectorAll("textarea")).toHaveLength(0);
    expect(dialog.textContent).toContain("Seats come from this wave's models and efforts.");
    expect(dialog.textContent).not.toContain("brief template");
    expect(dialog.innerHTML).not.toContain("PRIVATE TASK PROMPT");
    expect(dialog.innerHTML).not.toContain("private auth change");
    expect(findButton("Save roster")!.disabled).toBe(true);

    const setValue = (label: string, value: string) =>
      act(() => {
        const input = dialog.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    setValue("Roster name", "Auth Review Pair");
    setValue("Roster keywords", "auth review pair");
    setValue("Max parallel", "2");
    expect(dialog.querySelector<HTMLInputElement>('[aria-label="Roster ID"]')!.value).toBe(
      "auth-review-pair",
    );

    await act(async () => {
      findButton("Save roster")!.click();
    });
    expect(updateSettings).toHaveBeenCalledWith({
      patch: {
        teamRosters: [
          {
            id: "auth-review-pair",
            name: "Auth Review Pair",
            keywords: ["auth review pair"],
            maxParallel: 2,
            seats: [
              {
                id: "seat-1",
                count: 2,
                target: {
                  providerInstanceId: "codex",
                  model: "gpt-5.4",
                  options: [{ id: "reasoningEffort", value: "high" }],
                },
              },
              { id: "seat-2", count: 1 },
            ],
          },
        ],
      },
    });
    expect(useCockpitStore.getState().saveRosterTarget).toBeNull();
    expect(document.body.querySelector('[aria-label="Save as roster"]')).toBeNull();
  });

  it("defaults a colliding roster ID to a free copy suffix, guards seat inputs, and blocks saving until settings load", async () => {
    const wave: FleetWaveGroup = {
      waveId: "wave:auth",
      label: "Auth Review",
      rosterName: "Auth Review",
      waveNumber: 1,
      agents: [makeAgent({ key: "child-a", subagentId: "sub-a", rosterName: "Auth Review" })],
      totalCount: 1,
      activeCount: 0,
      completedCount: 1,
      failedCount: 0,
      stoppedCount: 0,
      pausedCount: 0,
      needsYouCount: 0,
      startedAtMs: T0_MS,
    };
    const existing = (id: string) => ({ id, name: id, keywords: [id], seats: [] });
    const settings = {
      teamRosters: [existing("auth-review"), existing("auth-review-copy")],
    } as unknown as WireServerSettings;
    const updateSettings = vi.fn().mockResolvedValue({});
    useCockpitStore.setState({
      providers: [codex],
      settings,
      updateSettings,
      saveRosterTarget: { threadId: "thread-1", waveId: "wave:auth" },
    });

    act(() => {
      root.render(<DelegationWaveCard threadId="thread-1" wave={wave} fleetVisible={false} />);
    });
    const dialog = document.body.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Save as roster"]',
    )!;
    const field = (label: string) =>
      dialog.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    const setValue = (label: string, value: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          field(label),
          value,
        );
        field(label).dispatchEvent(new Event("input", { bubbles: true }));
      });
    const findButton = (text: string) =>
      Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === text,
      )!;
    expect(field("Roster ID").value).toBe("auth-review-copy-2");

    setValue("Roster keywords", "auth review");
    expect(findButton("Save roster").disabled).toBe(false);
    setValue("Seat 1 count", "");
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
      "Seat counts must be positive whole numbers.",
    );
    setValue("Seat 1 count", "100");
    expect(findButton("Add seat").disabled).toBe(true);
    setValue("Seat 1 count", "99");
    expect(findButton("Add seat").disabled).toBe(false);

    act(() => {
      useCockpitStore.setState({ settings: null });
    });
    expect(findButton("Save roster").disabled).toBe(true);
    await act(async () => {
      findButton("Save roster").click();
    });
    expect(updateSettings).not.toHaveBeenCalled();
  });
});
