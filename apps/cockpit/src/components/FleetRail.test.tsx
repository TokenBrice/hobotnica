import type {
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireSubagentTelemetryEntry,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, Profiler } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useContextMenuState } from "../state/contextMenu.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { ChildForceStopConfirmationRequiredError } from "../state/store/subagentsSlice.ts";
import { ContextMenu } from "./ContextMenu.tsx";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { FleetRail } from "./FleetRail.tsx";
import { groupFleetAgentsByWave, selectFleetAgentsForThread } from "../state/fleetReducer.ts";
import { DelegationWaveCard } from "./DelegationWaveCard.tsx";
import {
  T0 as FIXTURE_T0,
  T0_MS as FIXTURE_T0_MS,
  findButtonByText,
  makeActiveRun,
  makeChildShell,
  makeCodexProjection,
  makeFleetTelemetry,
  makePause,
  makeSubagentRecord,
  makeThreadShell,
  useCockpitTestRoot,
  setWindowWidth,
} from "../testUtils/cockpitFixtures.ts";

function ContextMenuHost() {
  const menu = useContextMenuState();
  return menu ? <ContextMenu key={menu.id} menu={menu} /> : null;
}

const T0 = "2026-11-27T10:00:00.000Z";
const T0_MS = Date.parse(T0);
const THREAD_ID = "thread-wave-header";
const WAVE_ID = "run-3:wave-0";

function makeTelemetry(key: string, overrides: Partial<WireSubagentTelemetryEntry>) {
  return makeFleetTelemetry({
    key,
    subagentId: key,
    owningThreadId: THREAD_ID,
    parentThreadId: THREAD_ID,
    childThreadId: null,
    waveId: WAVE_ID,
    role: "reviewer",
    title: `Seat ${key}`,
    model: "gpt-6.2-astra",
    cwd: "/repo",
    projectName: "Repo",
    phase: "completed",
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 60_000,
    completedAtMs: T0_MS + 60_000,
    ...overrides,
  });
}

function makeWaveHeaderProjection(): WireOrchestrationV2ThreadProjection {
  const run: WireOrchestrationV2Run = {
    id: "run-3",
    threadId: THREAD_ID,
    ordinal: 1,
    status: "running",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
    providerThreadId: null,
    userMessageId: "msg-1",
    rootNodeId: "node-1",
    activeAttemptId: "att-1",
    queuePosition: null,
    requestedAt: T0,
    startedAt: T0,
    completedAt: null,
    contextHandoffId: null,
  };
  return makeCodexProjection(
    THREAD_ID,
    { runs: [run] },
    {
      title: "Wave header thread",
    },
  );
}

describe("FleetRail wave header layout", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  it("compares exactly the pinned seats even while another wave is selected, and discloses stale pins", () => {
    const OLD_WAVE = "run-3:wave-old";
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      p1: makeTelemetry("p1", { waveId: OLD_WAVE, startedAtMs: T0_MS - 10_000 }),
      p2: makeTelemetry("p2", { waveId: OLD_WAVE, startedAtMs: T0_MS - 9_000 }),
    };
    for (const key of ["w1", "w2", "w3", "w4"]) telemetryByKey[key] = makeTelemetry(key, {});
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeWaveHeaderProjection(),
      },
      subagentTelemetryByKey: telemetryByKey,
      threadSubagentsByThreadId: {
        [THREAD_ID]: { entries: [], nextCursor: null, loading: false, loaded: true },
      },
      selectedWaveIdByThreadId: { [THREAD_ID]: WAVE_ID },
      pinnedCompareKeysByThreadId: { [THREAD_ID]: ["p1", "p2", "gone"] },
    });
    act(() => root.render(<FleetRail threadId={THREAD_ID} />));

    const compare = container.querySelector<HTMLButtonElement>('[data-fleet-focus="compare"]')!;
    expect(compare.getAttribute("aria-label")).toBe(
      "Compare pinned (2), 1 stale pin ignored (Ctrl+3)",
    );
    expect(compare.querySelector("[data-fleet-stale-pins]")?.textContent).toContain("1 stale");
    act(() => compare.click());
    expect(useCockpitStore.getState().compareOpen).toBe(true);
    expect(useCockpitStore.getState().compareSeatKeysByThreadId[THREAD_ID]).toEqual(["p1", "p2"]);

    const waveCompare = container.querySelector<HTMLButtonElement>(
      `section[data-wave-id="${WAVE_ID}"] [data-wave-actions] button[aria-label^="Compare "]`,
    )!;
    act(() => waveCompare.click());
    expect(useCockpitStore.getState().compareSeatKeysByThreadId[THREAD_ID]?.toSorted()).toEqual([
      "w1",
      "w2",
      "w3",
      "w4",
    ]);
  });

  it("keeps wave actions reachable and requires confirmation even for one remaining seat", async () => {
    const stopSubagentWave = vi.fn().mockResolvedValue({ stopped: ["a1"], failed: [] });
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      a1: makeTelemetry("a1", { phase: "thinking", completedAtMs: null }),
    };
    for (const key of ["d1", "d2", "d3", "d4", "d5"]) {
      telemetryByKey[key] = makeTelemetry(key, {});
    }

    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeWaveHeaderProjection(),
      },
      subagentTelemetryByKey: telemetryByKey,
      threadSubagentsByThreadId: {
        [THREAD_ID]: { entries: [], nextCursor: null, loading: false, loaded: true },
      },
      stopSubagentWave,
    });

    act(() => {
      root.render(<FleetRail threadId={THREAD_ID} />);
    });

    const section = container.querySelector(`section[data-wave-id="${WAVE_ID}"]`)!;
    expect(section).not.toBeNull();
    const toggle = section.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    const headerRow = toggle.parentElement!;
    const counts = toggle.querySelector<HTMLElement>("[data-wave-counts]")!;
    expect(counts.textContent).toContain("1 running");
    expect(counts.textContent).toContain("5 done");
    expect(section.querySelector("[data-wave-model]")?.textContent).toContain("gpt-6.2-astra");
    expect(section.textContent?.match(/gpt-6\.2-astra/gu)).toHaveLength(1);
    const actions = headerRow.querySelector<HTMLElement>("[data-wave-actions]")!;
    const compareButton = actions.querySelector<HTMLButtonElement>(
      'button[aria-label^="Compare "]',
    );
    const stopWaveButton = Array.from(actions.querySelectorAll("button")).find((btn) =>
      (btn.textContent ?? "").includes("Stop Wave"),
    );
    expect(compareButton).not.toBeNull();
    expect(stopWaveButton).toBeDefined();
    for (const button of [compareButton!, stopWaveButton!]) {
      expect(button.className).not.toContain("opacity-0");
      expect(button.tabIndex).toBe(0);
    }

    // Keyboard reachability: both actions accept focus and click.
    act(() => {
      compareButton!.focus();
    });
    expect(document.activeElement).toBe(compareButton);
    expect(actions.matches(":focus-within")).toBe(true);
    act(() => {
      compareButton!.click();
    });
    expect(useCockpitStore.getState().compareOpen).toBe(true);
    expect(useCockpitStore.getState().compareSeatKeysByThreadId[THREAD_ID]?.toSorted()).toEqual([
      "a1",
      "d1",
      "d2",
      "d3",
      "d4",
      "d5",
    ]);

    act(() => {
      stopWaveButton!.focus();
    });
    expect(document.activeElement).toBe(stopWaveButton);
    await act(async () => {
      stopWaveButton!.click();
    });
    expect(stopSubagentWave).not.toHaveBeenCalled();
    act(() => {
      const cancel = findButtonByText(section, "Cancel")!;
      cancel.focus();
      cancel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.activeElement).toBe(stopWaveButton);
    expect(findButtonByText(section, "Stop 1 agent")).toBeUndefined();
    act(() => stopWaveButton!.click());
    act(() => findButtonByText(section, "Cancel")!.click());
    expect(stopSubagentWave).not.toHaveBeenCalled();
    act(() => findButtonByText(section, "Stop Wave")!.click());
    await act(async () => {
      findButtonByText(section, "Stop 1 agent")!.click();
    });
    expect(stopSubagentWave).toHaveBeenCalledWith(THREAD_ID, ["a1"]);
  });

  it("windows a 60-seat wave to 16 rows until Show more, keeping the inspected seat mounted", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {};
    for (let index = 0; index < 60; index++) {
      const key = `seat-${String(index).padStart(2, "0")}`;
      telemetryByKey[key] = makeTelemetry(key, {
        phase: "thinking",
        completedAtMs: null,
        startedAtMs: T0_MS + index,
      });
    }
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeWaveHeaderProjection(),
      },
      subagentTelemetryByKey: telemetryByKey,
      threadSubagentsByThreadId: {
        [THREAD_ID]: { entries: [], nextCursor: null, loading: false, loaded: true },
      },
    });

    act(() => {
      root.render(<FleetRail threadId={THREAD_ID} />);
    });

    const section = container.querySelector(`section[data-wave-id="${WAVE_ID}"]`)!;
    const rows = () => section.querySelectorAll("[data-fleet-agent-key]");
    expect(rows()).toHaveLength(16);
    const toggle = Array.from(section.querySelectorAll("button")).find((button) =>
      (button.textContent ?? "").startsWith("Show "),
    )!;
    expect(toggle.textContent).toBe("Show 44 more");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    act(() => {
      toggle.click();
    });
    expect(rows()).toHaveLength(60);
    expect(toggle.textContent).toBe("Show fewer");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const lastKey = section
      .querySelectorAll("[data-fleet-agent-key]")[59]!
      .getAttribute("data-fleet-agent-key")!;
    act(() => {
      useCockpitStore.setState({
        inspectedChild: {
          ...useCockpitStore.getState().inspectedChild,
          target: {
            key: lastKey,
            owningThreadId: THREAD_ID,
            subagentId: lastKey,
            childThreadId: null,
            origin: "app_owned",
          },
        },
      });
    });
    act(() => {
      toggle.click();
    });
    expect(rows()).toHaveLength(16);
    expect(section.querySelector(`[data-fleet-agent-key="${lastKey}"]`)).not.toBeNull();
    act(() =>
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          ...telemetryByKey,
          "seat-57": makeTelemetry("seat-57", { phase: "failed", startedAtMs: T0_MS + 57 }),
          "seat-58": makeTelemetry("seat-58", {
            phase: "interrupted",
            workState: "paused",
            pause: makePause(),
            startedAtMs: T0_MS + 58,
            completedAtMs: null,
          }),
        },
      }),
    );
    expect(rows()).toHaveLength(16);
    for (const key of ["seat-57", "seat-58", lastKey]) {
      expect(section.querySelector(`[data-fleet-agent-key="${key}"]`)).not.toBeNull();
    }
    expect(toggle.textContent).toBe("Show 44 more");
  });

  it("includes blocking verdicts 22/31/38 under the 16-row cap in stable seatIndex order and reaches omitted blockers via Next blocker", () => {
    const verdicts: Readonly<Record<number, { title: string; summary: string }>> = {
      22: { title: "Portrait cache", summary: "Duplicate aliases win" },
      31: { title: "Importer", summary: "Missing metadata" },
      38: { title: "Release archive", summary: "Checksum mismatch" },
    };
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {};
    for (let index = 0; index < 40; index++) {
      const key = `seat-${String(index).padStart(2, "0")}`;
      telemetryByKey[key] = makeTelemetry(key, {
        seatIndex: index,
        title: verdicts[index]?.title ?? `Reviewer ${index}`,
        startedAtMs: T0_MS + index,
      });
    }
    const turnItems = [22, 31, 38].map((index, position) => ({
      id: `item-${index}`,
      threadId: THREAD_ID,
      runId: "run-3",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: position + 1,
      type: "subagent" as const,
      subagentId: `seat-${String(index).padStart(2, "0")}`,
      childThreadId: null,
      origin: "app_owned" as const,
      driver: "codex" as const,
      providerInstanceId: "codex",
      title: verdicts[index]!.title,
      prompt: "Review",
      result: verdicts[index]!.summary,
      status: "completed" as const,
      startedAt: T0,
      updatedAt: T0,
      completedAt: T0,
      structuredVerdict: {
        verdict: "block" as const,
        summary: verdicts[index]!.summary,
        blockersCount: 1,
      },
    }));
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeCodexProjection(
          THREAD_ID,
          { runs: [makeActiveRun(THREAD_ID, "run-3")], turnItems },
          { title: "40-seat fleet" },
        ),
      },
      subagentTelemetryByKey: telemetryByKey,
      threadSubagentsByThreadId: {
        [THREAD_ID]: { entries: [], nextCursor: null, loading: false, loaded: true },
      },
    });
    act(() => root.render(<FleetRail threadId={THREAD_ID} />));

    const section = container.querySelector<HTMLElement>(`section[data-wave-id="${WAVE_ID}"]`)!;
    expect(section.querySelector("[data-wave-blocking-verdicts]")?.textContent).toBe(
      "3 blocking verdicts",
    );
    const rows = Array.from(section.querySelectorAll<HTMLElement>("[data-fleet-agent-key]"));
    expect(rows).toHaveLength(16);
    expect(rows.map((row) => row.dataset.seatIndex)).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      "10",
      "11",
      "12",
      "22",
      "31",
      "38",
    ]);
    expect(rows[0]!.querySelector("[data-seat-badge]")?.textContent).toBe("00");
    // Blocking verdict row shows chevron badge and summary, never an approval Review button.
    const row22 = rows[13]!;
    expect(row22.dataset.exception).toBe("blocking-verdict");
    expect(row22.querySelector("[data-seat-badge]")?.textContent).toBe("22");
    expect(row22.querySelector("[data-fleet-blocking-verdict]")?.textContent).toBe(
      "Blocking verdict",
    );
    expect(row22.querySelector('[data-exception-shape="chevron"]')).not.toBeNull();
    expect(findButtonByText(row22, "Review")).toBeUndefined();

    // First/Next blocker steps 22 -> 31 -> 38 -> 22.
    const blockerBtn = () =>
      section.querySelector<HTMLButtonElement>(`[data-fleet-next-blocker="${WAVE_ID}"]`)!;
    expect(blockerBtn().textContent).toContain("First blocker");
    act(() => blockerBtn().click());
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("seat-22");
    expect(blockerBtn().textContent).toContain("Next blocker");
    act(() => blockerBtn().click());
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("seat-31");
    act(() => blockerBtn().click());
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("seat-38");

    // Even when 16 failed seats fill the cap, stepping to an unrevealed blocker (seat 38) reveals it inside the 16-row window.
    act(() => root.render(<div />));
    const overloadedTelemetry = { ...telemetryByKey };
    for (let index = 0; index < 16; index++) {
      const key = `seat-${String(index).padStart(2, "0")}`;
      overloadedTelemetry[key] = makeTelemetry(key, {
        seatIndex: index,
        phase: "failed",
        startedAtMs: T0_MS + index,
      });
    }
    useCockpitStore.setState({
      subagentTelemetryByKey: overloadedTelemetry,
      inspectedChild: {
        ...useCockpitStore.getState().inspectedChild,
        target: {
          key: "seat-31",
          owningThreadId: THREAD_ID,
          subagentId: "seat-31",
          childThreadId: null,
          origin: "app_owned",
        },
      },
    });
    act(() => root.render(<FleetRail threadId={THREAD_ID} />));
    const overloadedSection = container.querySelector<HTMLElement>(
      `section[data-wave-id="${WAVE_ID}"]`,
    )!;
    expect(overloadedSection.querySelector('[data-seat-index="38"]')).toBeNull();
    act(() =>
      overloadedSection
        .querySelector<HTMLButtonElement>(`[data-fleet-next-blocker="${WAVE_ID}"]`)!
        .click(),
    );
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("seat-38");
    expect(overloadedSection.querySelector('[data-seat-index="38"]')).not.toBeNull();
  });
});

describe("FleetRail waves, filters, and attention", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  it("FleetRail renders reverse-chronological waves, filters Active/All/Failed, renders provider bars + glyphs + planProgress, triggers Review/CV/Stop, and shows partial-failure banner on Stop Wave", async () => {
    const focusInClaudeVille = vi.fn().mockResolvedValue({
      ok: true,
      status: "focused",
    });
    const stopSubagentWave = vi.fn().mockResolvedValue({
      stopped: ["sub-2a"],
      failed: [{ subagentId: "sub-2b", error: "RPC timeout" }],
    });
    const stopSubagent = vi.fn().mockResolvedValue(undefined);
    const loadThreadSubagents = vi.fn().mockResolvedValue(undefined);

    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-1": makeFleetTelemetry({
        key: "child-1",
        subagentId: "sub-1",
        owningThreadId: "thread-1",
        childThreadId: "child-1",
        waveId: "run-1:wave-0",
        title: "Old Wave Failed Seat",
        providerDriver: "gemini",
        providerInstanceId: "antigravity",
        model: "gemini-3-pro",
        phase: "failed",
        startedAtMs: FIXTURE_T0_MS,
        updatedAtMs: FIXTURE_T0_MS + 5_000,
        completedAtMs: FIXTURE_T0_MS + 5_000,
      }),
      "child-2a": makeFleetTelemetry({
        key: "child-2a",
        subagentId: "sub-2a",
        owningThreadId: "thread-1",
        childThreadId: "child-2a",
        waveId: "run-2:wave-0",
        title: "Codex Implementer",
        providerDriver: "codex",
        providerInstanceId: "codex",
        model: "gpt-6.2-astra",
        phase: "tool_running",
        activeToolName: "bash",
        currentActivityLabel: "vp test run",
        planProgress: { completed: 2, total: 4, currentStep: "Verify types" },
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "child-2a",
            requestId: "req-1",
            audience: "operator",
            summary: "Run migration",
            awaitingSinceMs: FIXTURE_T0_MS + 12_000,
          },
        ],
        startedAtMs: FIXTURE_T0_MS + 10_000,
        updatedAtMs: FIXTURE_T0_MS + 15_000,
      }),
      "sub-2b": makeFleetTelemetry({
        key: "sub-2b",
        subagentId: "sub-2b",
        owningThreadId: "thread-1",
        childThreadId: null,
        origin: "provider_native",
        nativeSessionId: "native-sess-2b",
        waveId: "run-2:wave-0",
        title: "Claude Reviewer",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        model: "opus-5.5",
        phase: "thinking",
        currentActivityLabel: "Auditing contracts",
        startedAtMs: FIXTURE_T0_MS + 11_000,
        updatedAtMs: FIXTURE_T0_MS + 16_000,
      }),
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeCodexProjection("thread-1", {
          runs: [makeActiveRun("thread-1", "run-2")],
        }),
      },
      subagentTelemetryByKey: telemetryByKey,
      threadSubagentsByThreadId: {
        "thread-1": {
          entries: [],
          nextCursor: "cursor-older-1",
          loading: false,
          loaded: true,
        },
      },
      focusInClaudeVille,
      stopSubagentWave,
      stopSubagent,
      loadThreadSubagents,
    });

    act(() => {
      root.render(
        <>
          <FleetRail threadId="thread-1" />
          <ContextMenuHost />
        </>,
      );
    });

    // Reverse-chronological waves keep the older failure visible.
    const sections = Array.from(container.querySelectorAll("section[data-wave-id]"));
    expect(sections.map((el) => el.getAttribute("data-wave-id"))).toEqual([
      "run-2:wave-0",
      "run-1:wave-0",
    ]);
    expect(container.textContent).toContain("Wave 2");
    expect(container.textContent).toContain("Wave 1");
    expect(container.textContent).toContain("Codex Implementer");
    expect(container.textContent).toContain("Claude Reviewer");
    expect(container.textContent).toContain("Old Wave Failed Seat");

    // 3px provider bar + SVG provider icons (no raw geometric glyphs) + planProgress + Native origin pill.
    expect(container.querySelector('[data-provider-bar="codex"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-bar="claude"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-icon="codex"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-icon="claude"]')).not.toBeNull();
    expect(container.textContent).not.toMatch(/[◆▲●■]/u);
    expect(container.textContent).toContain("2/4");
    expect(container.textContent).toContain("Verify types");
    expect(container.textContent).toContain("Native");

    // Amber "Review" triggers targeted requestFocusNeedsYou with childKey + requestId.
    const beforeNonce = useCockpitStore.getState().focusNeedsYouNonce;
    const reviewButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Review",
    );
    expect(reviewButton).toBeDefined();
    act(() => {
      reviewButton!.click();
    });
    expect(useCockpitStore.getState().focusNeedsYouNonce).toBe(beforeNonce + 1);
    expect(useCockpitStore.getState().focusNeedsYouTarget).toEqual({
      nonce: beforeNonce + 1,
      childKey: "child-2a",
      requestId: "req-1",
    });

    // Card action menu exposes spelled-out "Open in ClaudeVille" and shows inline "Focused" feedback.
    const claudeCard = container.querySelector('[data-fleet-agent-key="sub-2b"]')!;
    const menuTrigger = claudeCard.querySelector<HTMLButtonElement>(
      'button[aria-label="Card actions for Claude Reviewer"]',
    );
    expect(menuTrigger).not.toBeNull();
    act(() => {
      menuTrigger!.click();
    });
    const openCvItem = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ).find((btn) => (btn.textContent ?? "").includes("Open in ClaudeVille"));
    expect(openCvItem).toBeDefined();
    await act(async () => {
      openCvItem!.click();
      await Promise.resolve();
    });
    expect(focusInClaudeVille).toHaveBeenCalledWith({
      threadId: "thread-1",
      subagentId: "sub-2b",
      nativeSessionId: "native-sess-2b",
      provider: "claudeAgent",
    });
    expect(claudeCard.textContent).toContain("Focused");

    // 1-click "Stop" calls unified stopSubagent.
    const codexCard = container.querySelector('[data-fleet-agent-key="child-2a"]')!;
    const stopCardButton = findButtonByText(codexCard, "Stop");
    expect(stopCardButton).toBeDefined();
    await act(async () => {
      stopCardButton!.click();
      await Promise.resolve();
    });
    expect(stopSubagent).toHaveBeenCalledWith("thread-1", {
      subagentId: "sub-2a",
      childThreadId: "child-2a",
      runId: "run-2",
    });

    // "Stop Wave" calls stopSubagentWave and renders dismissible partial-failure banner.
    const stopWaveButton = findButtonByText(container, "Stop Wave");
    expect(stopWaveButton).toBeDefined();
    await act(async () => {
      stopWaveButton!.click();
    });
    expect(stopSubagentWave).not.toHaveBeenCalled();
    await act(async () => {
      findButtonByText(container, "Stop 2 agents")!.click();
    });
    expect(stopSubagentWave).toHaveBeenCalledWith("thread-1", ["sub-2a", "sub-2b"]);
    const alertBanner = container.querySelector('[role="alert"]');
    expect(alertBanner?.textContent).toContain("Stopped 1 of 2 agents; failed:");
    expect(alertBanner?.textContent).toContain("Claude Reviewer (RPC timeout)");

    // Dismissing the banner removes it.
    const dismissButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss wave stop failure banner"]',
    );
    expect(dismissButton).not.toBeNull();
    act(() => {
      dismissButton!.click();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Filter tabs: Attention shows operator-waiting + failed seats (excluding healthy active seats); Active shows only Wave 2 active seats.
    const attentionTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((tab) => tab.textContent?.includes("Attention"));
    expect(attentionTab).toBeDefined();
    act(() => {
      attentionTab!.click();
    });
    expect(container.textContent).toContain("Old Wave Failed Seat");
    expect(container.textContent).toContain("Codex Implementer");
    expect(container.textContent).not.toContain("Claude Reviewer");

    const activeTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((tab) => tab.textContent?.includes("Active"));
    act(() => {
      activeTab!.click();
    });
    expect(container.textContent).toContain("Codex Implementer");
    expect(container.textContent).not.toContain("Old Wave Failed Seat");

    // Highlighting Wave 1 auto-switches filter if needed, expands Wave 1, and scrolls header into view.
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    act(() => {
      useCockpitStore.getState().highlightWave("run-1:wave-0");
    });
    expect(container.textContent).toContain("Old Wave Failed Seat");
    expect(scrollIntoViewSpy).toHaveBeenCalled();

    // Load older waves footer button calls loadThreadSubagents.
    const loadOlderButton = findButtonByText(container, "Load older waves");
    expect(loadOlderButton).toBeDefined();
    await act(async () => {
      loadOlderButton!.click();
      await Promise.resolve();
    });
    expect(loadThreadSubagents).toHaveBeenCalledWith("thread-1");
  });

  it("FleetRail renders a calm empty state without duplicated thread details when a thread has 0 subagents", () => {
    const openInEditor = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({
      activeThreadId: "thread-empty",
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-1": {
            id: "proj-1",
            title: "Hobotnica",
            workspaceRoot: "/repo",
            defaultModelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
            scripts: [],
            createdAt: FIXTURE_T0,
            updatedAt: FIXTURE_T0,
          },
        },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-empty",
        projection: makeCodexProjection("thread-empty", {
          providerThreads: [
            {
              id: "pt-empty",
              driver: "codex",
              providerInstanceId: "codex",
              providerSessionId: null,
              appThreadId: "thread-empty",
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: FIXTURE_T0,
              updatedAt: FIXTURE_T0,
              contextUsage: { usedTokens: 42_000, maxTokens: 200_000 },
            },
          ],
        }),
      },
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          status: "ready",
          installed: true,
          version: "1.0.0",
          checkedAt: FIXTURE_T0,
          auth: { status: "authenticated" },
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: FIXTURE_T0,
            windows: [
              {
                id: "5h",
                kind: "session",
                label: "5h window",
                usedPercent: 25,
              },
            ],
          },
        },
      ],
      subagentTelemetryByKey: {},
      openInEditor,
    });

    act(() => {
      root.render(<FleetRail threadId="thread-empty" />);
    });

    // Thread context, quota, and editor entry live in the header; empty Fleet stays a calm empty state.
    expect(container.textContent).toBe("FleetNo subagents on this thread yet.");
    expect(container.textContent).not.toContain("42.0k / 200k");
    expect(container.textContent).not.toContain("5h window");
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector('[data-fleet-focus="compare"]')).toBeNull();
    expect(findButtonByText(container, "Open workspace in editor")).toBeUndefined();
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it("FleetRail drops duplicate Attention banner and Details drawer, excludes stopped agents from Attention filter, surfaces collisions + Open as full thread, and handles roving tabs + j/k/r keys", () => {
    const selectThread = vi.fn();
    const requestFocusNeedsYou = vi.fn();

    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-old-wait": makeFleetTelemetry({
        key: "child-old-wait",
        subagentId: "sub-old-wait",
        owningThreadId: "thread-fleet",
        childThreadId: "child-old-wait",
        waveId: "run-1:wave-0",
        title: "Wave 1 Approver",
        providerDriver: "codex",
        providerInstanceId: "codex",
        model: "gpt-6.2-astra",
        cwd: "/repo-wt-1",
        phase: "awaiting_approval",
        tokenUsage: { totalTokens: 18_400 },
        toolCallCount: 12,
        workingSet: [
          { path: "src/auth.ts", op: "edit", at: FIXTURE_T0_MS + 1_000, source: "push" },
        ],
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "child-old-wait",
            requestId: "req-w1",
            audience: "operator",
            summary: "Run schema push",
            awaitingSinceMs: FIXTURE_T0_MS + 1_000,
          },
        ],
        startedAtMs: FIXTURE_T0_MS,
        updatedAtMs: FIXTURE_T0_MS + 2_000,
      }),
      "child-stopped": makeFleetTelemetry({
        key: "child-stopped",
        subagentId: "sub-stopped",
        owningThreadId: "thread-fleet",
        childThreadId: "child-stopped",
        waveId: "run-2:wave-0",
        title: "Cancelled Explorer",
        providerDriver: "gemini",
        providerInstanceId: "antigravity",
        phase: "interrupted",
        startedAtMs: FIXTURE_T0_MS + 10_000,
        updatedAtMs: FIXTURE_T0_MS + 12_000,
        completedAtMs: FIXTURE_T0_MS + 12_000,
      }),
      "child-peer": makeFleetTelemetry({
        key: "child-peer",
        subagentId: "sub-peer",
        owningThreadId: "thread-fleet",
        childThreadId: "child-peer",
        waveId: "run-2:wave-0",
        title: "Parallel Editor",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        model: "claude-opus-4-6",
        phase: "tool_running",
        activeToolName: "edit_file",
        currentActivityLabel: "Updating auth middleware",
        workingSet: [
          { path: "./src/auth.ts", op: "write", at: FIXTURE_T0_MS + 14_000, source: "push" },
        ],
        startedAtMs: FIXTURE_T0_MS + 11_000,
        updatedAtMs: FIXTURE_T0_MS + 15_000,
      }),
    };

    useCockpitStore.setState({
      activeThreadId: "thread-fleet",
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-1": {
            id: "proj-1",
            title: "Repo",
            workspaceRoot: "/repo",
            defaultModelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
            scripts: [],
            createdAt: FIXTURE_T0,
            updatedAt: FIXTURE_T0,
          },
        },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-fleet",
        projection: makeCodexProjection("thread-fleet"),
      },
      subagentTelemetryByKey: telemetryByKey,
      selectThread,
      requestFocusNeedsYou,
    });

    act(() => {
      root.render(
        <>
          <FleetRail threadId="thread-fleet" />
          <ContextMenuHost />
        </>,
      );
    });

    // Header says Fleet; the approval surfaces inline on its row (no duplicate Attention banner).
    expect(container.querySelector("h2")?.textContent).toBe("Fleet");
    expect(container.querySelector('[data-fleet-attention-banner="true"]')).toBeNull();
    expect(
      container.querySelector('[data-fleet-agent-key="child-old-wait"]')?.textContent,
    ).toContain("Run schema push");

    // 3-tier metadata: compact tokens, tool count, WT badge, and same-file collision warning.
    const approverRow = container.querySelector('[data-fleet-agent-key="child-old-wait"]')!;
    expect(approverRow.textContent).toContain("18.4k tok");
    expect(approverRow.textContent).toContain("12 tools");
    expect(approverRow.textContent).toContain("WT");
    expect(approverRow.textContent).toContain("src/auth.ts also edited by Parallel Editor");

    // Row action menu exposes Open as full thread -> calls selectThread(childThreadId).
    const menuBtn = approverRow.querySelector<HTMLButtonElement>(
      'button[aria-label="Card actions for Wave 1 Approver"]',
    )!;
    act(() => {
      menuBtn.click();
    });
    const openThreadItem = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ).find((btn) => (btn.textContent ?? "").includes("Open as full thread"));
    expect(openThreadItem).toBeDefined();
    act(() => {
      openThreadItem!.click();
    });
    expect(selectThread).toHaveBeenCalledWith("child-old-wait");

    // Thread details live in the header/inspector, so Fleet keeps no duplicate Details drawer.
    expect(container.querySelector('[data-fleet-details-drawer="true"]')).toBeNull();

    // Filter tablist roving focus: ArrowRight from All moves selection and focus to Attention, excluding stopped agents.
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const allTab = tabs[1]!;
    const attentionTab = tabs[2]!;
    act(() => {
      allTab.focus();
      allTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(attentionTab);
    expect(attentionTab.getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).toContain("Wave 1 Approver");
    expect(container.textContent).not.toContain("Cancelled Explorer");

    // Keyboard j moves focus into row trigger, and r triggers Review on operator-waiting agent.
    const aside = container.querySelector("aside")!;
    act(() => {
      aside.focus();
      aside.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    });
    const focusedTrigger = document.activeElement as HTMLElement;
    expect(focusedTrigger.getAttribute("data-agent-key")).toBe("child-old-wait");
    act(() => {
      focusedTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
    });
    expect(requestFocusNeedsYou).toHaveBeenCalledWith({
      childKey: "child-old-wait",
      requestId: "req-w1",
    });
  });

  it("FleetRail Attention filter tab and count maintain parity with W3 shell pendingOperatorActions", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-shell-secret": makeFleetTelemetry({
        key: "child-shell-secret",
        subagentId: "sub-shell-secret",
        owningThreadId: "thread-w3",
        childThreadId: "child-shell-secret",
        waveId: "run-1:wave-0",
        title: "Secret Requester",
        phase: "thinking",
        pendingActions: [],
        startedAtMs: FIXTURE_T0_MS,
        updatedAtMs: FIXTURE_T0_MS + 1_000,
      }),
      "child-parent-ask": makeFleetTelemetry({
        key: "child-parent-ask",
        subagentId: "sub-parent-ask",
        owningThreadId: "thread-w3",
        childThreadId: "child-parent-ask",
        waveId: "run-1:wave-0",
        title: "Parent Asker",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "question",
            targetThreadId: "child-parent-ask",
            requestId: "req-parent-1",
            audience: "parent",
            summary: "Clarify parent scope",
            awaitingSinceMs: FIXTURE_T0_MS + 1_500,
          },
        ],
        startedAtMs: FIXTURE_T0_MS + 1_000,
        updatedAtMs: FIXTURE_T0_MS + 2_000,
      }),
      "child-failed-w3": makeFleetTelemetry({
        key: "child-failed-w3",
        subagentId: "sub-failed-w3",
        owningThreadId: "thread-w3",
        childThreadId: "child-failed-w3",
        waveId: "run-1:wave-0",
        title: "Failed Worker",
        phase: "failed",
        failureSummary: "Build error",
        startedAtMs: FIXTURE_T0_MS + 2_000,
        updatedAtMs: FIXTURE_T0_MS + 3_000,
        completedAtMs: FIXTURE_T0_MS + 3_000,
      }),
    };

    const shellThreadsById: Record<string, WireOrchestrationV2ThreadShell> = {
      "child-shell-secret": makeChildShell("child-shell-secret", {
        pendingOperatorActionCount: 2,
        pendingOperatorActions: [
          {
            id: "secret-req-2",
            kind: "secret",
            summary: "Provide another token",
            createdAt: FIXTURE_T0,
          },
          {
            id: "secret-req-1",
            kind: "secret",
            summary: "Provide deploy token",
            createdAt: FIXTURE_T0,
          },
        ],
      }),
      "child-parent-ask": makeChildShell("child-parent-ask", {
        pendingRuntimeRequest: {
          id: "req-parent-1",
          kind: "user_input",
          createdAt: FIXTURE_T0,
        },
        pendingOperatorActionCount: 0,
        pendingOperatorActions: [],
      }),
    };

    useCockpitStore.setState({
      activeThreadId: "thread-w3",
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: shellThreadsById,
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-w3",
        projection: makeCodexProjection("thread-w3"),
      },
      subagentTelemetryByKey: telemetryByKey,
    });

    act(() => {
      root.render(<FleetRail threadId="thread-w3" />);
    });

    // Row Review action, wave header, and Attention tab count all include W3 shell secret action.
    const hasReviewButton = (key: string) =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(`[data-fleet-agent-key="${key}"] button`),
      ).some((btn) => btn.textContent?.trim() === "Review");
    expect(
      container.querySelector('[data-fleet-agent-key="child-shell-secret"]')?.textContent,
    ).toContain("Provide another token");
    expect(hasReviewButton("child-shell-secret")).toBe(true);
    expect(hasReviewButton("child-parent-ask")).toBe(false);
    const counts = container.querySelector("[data-wave-counts]")!;
    expect(counts.textContent).toContain("1 needs you");
    expect(counts.textContent).toContain("1 running");
    expect(counts.textContent).toContain("1 failed");

    const attentionTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((tab) => tab.textContent?.includes("Attention"));
    expect(attentionTab?.textContent).toContain("2");

    act(() => {
      attentionTab!.click();
    });

    const visibleKeys = Array.from(container.querySelectorAll("[data-fleet-agent-key]")).map((el) =>
      el.getAttribute("data-fleet-agent-key"),
    );
    expect(visibleKeys).toEqual(["child-shell-secret", "child-failed-w3"]);
  });

  it("suppresses quiet stall pill on blocked agents (needs_you, asked_parent, waiting_children) while keeping it on active unblocked agents", () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXTURE_T0_MS + 180_000);

    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "agent-healthy": makeFleetTelemetry({
        key: "agent-healthy",
        subagentId: "sub-healthy",
        owningThreadId: "thread-quiet",
        childThreadId: "agent-healthy",
        waveId: "run-1:wave-0",
        title: "Healthy Thinker",
        phase: "thinking",
        startedAtMs: FIXTURE_T0_MS,
        updatedAtMs: FIXTURE_T0_MS,
      }),
      "agent-needs-you": makeFleetTelemetry({
        key: "agent-needs-you",
        subagentId: "sub-needs-you",
        owningThreadId: "thread-quiet",
        childThreadId: "agent-needs-you",
        waveId: "run-1:wave-0",
        title: "Blocked Approval",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "agent-needs-you",
            requestId: "req-q-1",
            audience: "operator",
            summary: "Approve shell command",
            awaitingSinceMs: FIXTURE_T0_MS,
          },
        ],
        startedAtMs: FIXTURE_T0_MS + 1_000,
        updatedAtMs: FIXTURE_T0_MS,
      }),
      "agent-asked-parent": makeFleetTelemetry({
        key: "agent-asked-parent",
        subagentId: "sub-asked-parent",
        owningThreadId: "thread-quiet",
        childThreadId: "agent-asked-parent",
        waveId: "run-1:wave-0",
        title: "Blocked Parent Question",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "question",
            targetThreadId: "agent-asked-parent",
            requestId: "req-q-parent",
            audience: "parent",
            summary: "Waiting on coordinator",
            awaitingSinceMs: FIXTURE_T0_MS,
          },
        ],
        startedAtMs: FIXTURE_T0_MS + 2_000,
        updatedAtMs: FIXTURE_T0_MS,
      }),
      "agent-waiting-children": makeFleetTelemetry({
        key: "agent-waiting-children",
        subagentId: "sub-waiting-children",
        owningThreadId: "thread-quiet",
        childThreadId: "agent-waiting-children",
        waveId: "run-1:wave-0",
        title: "Blocked Coordinator Child",
        phase: "thinking",
        startedAtMs: FIXTURE_T0_MS + 3_000,
        updatedAtMs: FIXTURE_T0_MS,
      }),
    };

    const shellThreadsById: Record<string, WireOrchestrationV2ThreadShell> = {
      "agent-waiting-children": makeChildShell("agent-waiting-children", {
        blockedOnThreadWait: true,
        activeSubagentCount: 2,
      }),
    };

    useCockpitStore.setState({
      activeThreadId: "thread-quiet",
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: shellThreadsById,
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-quiet",
        projection: makeCodexProjection("thread-quiet"),
      },
      subagentTelemetryByKey: telemetryByKey,
    });

    // Verify FleetRail quiet pill suppression.
    act(() => {
      root.render(<FleetRail threadId="thread-quiet" />);
    });
    expect(
      container.querySelector('[data-fleet-agent-key="agent-healthy"]')?.textContent,
    ).toContain("quiet 3m");
    expect(
      container.querySelector('[data-fleet-agent-key="agent-needs-you"]')?.textContent,
    ).not.toContain("quiet");
    expect(
      container.querySelector('[data-fleet-agent-key="agent-asked-parent"]')?.textContent,
    ).not.toContain("quiet");
    expect(
      container.querySelector('[data-fleet-agent-key="agent-waiting-children"]')?.textContent,
    ).not.toContain("quiet");

    // Verify DelegationWaveCard quiet pill suppression.
    const agents = selectFleetAgentsForThread({
      threadId: "thread-quiet",
      telemetryByKey,
      summaries: [],
      projection: null,
    });
    const wave = groupFleetAgentsByWave(agents, "all", shellThreadsById)[0]!;
    act(() => {
      root.render(<DelegationWaveCard threadId="thread-quiet" wave={wave} fleetVisible={false} />);
    });
    expect(container.querySelector('[data-wave-child-key="agent-healthy"]')?.textContent).toContain(
      "quiet 3m",
    );
    expect(
      container.querySelector('[data-wave-child-key="agent-needs-you"]')?.textContent,
    ).not.toContain("quiet");
    expect(
      container.querySelector('[data-wave-child-key="agent-asked-parent"]')?.textContent,
    ).not.toContain("quiet");
    expect(
      container.querySelector('[data-wave-child-key="agent-waiting-children"]')?.textContent,
    ).not.toContain("quiet");
  });
});

describe("FleetRail overlay Review", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    windowWidth: 1440,
    hidePortraits: true,
  });

  it("reviews a nested pause and restores the Fleet filter, scroll, focus and expansion on return", async () => {
    setWindowWidth(900);
    const paused = {
      id: "grandchild",
      kind: "paused_task" as const,
      summary: "Nested pause",
      createdAt: T0,
    };
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      fleetOpenByThreadId: { [THREAD_ID]: true },
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: {
          [THREAD_ID]: makeThreadShell(THREAD_ID),
          child: makeChildShell("child", {
            lineage: {
              rootThreadId: THREAD_ID,
              parentThreadId: THREAD_ID,
              relationshipToParent: "subagent",
            },
            pendingOperatorActions: [paused],
            pendingOperatorActionCount: 1,
          }),
        },
      },
      subagentTelemetryByKey: {
        child: makeTelemetry("child", {
          childThreadId: "child",
          phase: "thinking",
          completedAtMs: null,
        }),
        failed: makeTelemetry("failed", { phase: "failed", waveId: "other" }),
        other: makeTelemetry("other", { owningThreadId: "child", parentThreadId: "child" }),
      },
    });
    act(() => root.render(<FleetRail threadId={THREAD_ID} />));
    act(() => findButtonByText(container, "Attention")!.click());
    const otherToggle = () =>
      container.querySelector<HTMLButtonElement>('[data-wave-id="other"] button[aria-expanded]')!;
    act(() => otherToggle().click());
    const scroller = () => container.querySelector<HTMLElement>("[data-fleet-scroll]")!;
    scroller().scrollTop = 165;
    const review = container.querySelector<HTMLButtonElement>('[data-fleet-focus="review:child"]')!;
    act(() => {
      review.focus();
      review.click();
    });
    expect(useCockpitStore.getState().activeThreadId).toBe("child");
    expect(useCockpitStore.getState().focusNeedsYouTarget).toMatchObject({
      pausedSubagentId: "grandchild",
      sourceAction: { threadId: "child", kind: "paused_task" },
    });
    act(() => root.render(<FleetRail threadId="child" />));
    expect(findButtonByText(container, "All")?.getAttribute("aria-selected")).toBe("true");
    act(() => useCockpitStore.getState().returnToInterruptedWork());
    expect(useCockpitStore.getState().fleetOpenByThreadId[THREAD_ID]).toBe(true);
    await act(async () => root.render(<FleetRail threadId={THREAD_ID} />));
    expect(findButtonByText(container, "Attention")?.getAttribute("aria-selected")).toBe("true");
    expect(otherToggle().getAttribute("aria-expanded")).toBe("false");
    expect(scroller().scrollTop).toBe(165);
    expect(document.activeElement).toBe(
      container.querySelector('[data-fleet-focus="review:child"]'),
    );
  });

  it("includes filtered-out running agents and pauses when confirming a wave stop", async () => {
    const stopSubagentWave = vi.fn().mockResolvedValue({ stopped: [], failed: [] });
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      fleetOpenByThreadId: { [THREAD_ID]: true },
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: { [THREAD_ID]: makeThreadShell(THREAD_ID) },
      },
      subagentTelemetryByKey: {
        paused: makeTelemetry("paused", {
          phase: "interrupted",
          workState: "paused",
          pause: makePause(),
          completedAtMs: null,
        }),
        running: makeTelemetry("running", { phase: "thinking", completedAtMs: null }),
        done: makeTelemetry("done", {}),
      },
      stopSubagentWave,
    });
    setWindowWidth(900);
    act(() => root.render(<FleetRail threadId={THREAD_ID} />));
    act(() => findButtonByText(container, "Attention")!.click());
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-fleet-focus="review:paused"]')!.click(),
    );
    expect(useCockpitStore.getState().focusNeedsYouTarget.pausedSubagentId).toBe("paused");
    expect(useCockpitStore.getState().fleetOpenByThreadId[THREAD_ID]).toBe(false);
    act(() => useCockpitStore.getState().returnToInterruptedWork());
    expect(useCockpitStore.getState().fleetOpenByThreadId[THREAD_ID]).toBe(true);
    act(() => findButtonByText(container, "Stop Wave")!.click());
    expect(stopSubagentWave).not.toHaveBeenCalled();
    expect(container.textContent).toContain("1 paused");
    expect(container.textContent).toContain("1 hidden by filter");
    await act(async () => findButtonByText(container, "Stop 2 agents")!.click());
    expect(stopSubagentWave).toHaveBeenCalledWith(THREAD_ID, ["paused", "running"]);
  });
});

describe("FleetRail laser bars and seat signals", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  afterEach(() => {
    vi.useRealTimers();
  });

  const NOW = FIXTURE_T0_MS + 60 * 60_000;
  const OWNER = "thread-laser";
  const row = (key: string) => container.querySelector(`[data-fleet-agent-key="${key}"]`);

  function seat(key: string, overrides: Partial<WireSubagentTelemetryEntry>) {
    return makeFleetTelemetry({
      key,
      subagentId: `sub-${key}`,
      owningThreadId: OWNER,
      childThreadId: key,
      title: `Seat ${key}`,
      startedAtMs: NOW - 2 * 60_000,
      updatedAtMs: NOW,
      lastTurnActivityAtMs: NOW - 30_000,
      ...overrides,
    });
  }

  function renderFleet() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    useCockpitStore.setState({
      activeThreadId: OWNER,
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: {
          "seat-bg": makeChildShell("seat-bg", {
            pendingBackgroundTasks: [
              { kind: "background_task", taskId: "bg-1" },
              { kind: "background_task", taskId: "bg-2" },
            ],
          }),
          "seat-wait": makeChildShell("seat-wait", { blockedOnThreadWait: true }),
        },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: OWNER,
        projection: makeCodexProjection(OWNER, {
          subagents: [
            makeSubagentRecord({
              id: "sub-seat-fresh",
              threadId: OWNER,
              childThreadId: "seat-fresh",
              runId: "run-1",
              waveId: "run-1:wave-0",
              status: "running",
              completedAt: null,
              workspace: {
                status: "ready",
                branch: "seat/fresh",
                worktreePath: "/repo/.worktrees/fresh",
                baseCommitSha: "abc1234",
                headCommitSha: "def5678",
                commitCount: 3,
                dirtyFileCount: 2,
                diffStat: " 7 files changed, 412 insertions(+), 88 deletions(-)",
              },
            }),
          ],
        }),
      },
      subagentTelemetryByKey: {
        "seat-flat": seat("seat-flat", {
          lastTurnActivityAtMs: NOW - 6 * 60_000,
          startedAtMs: NOW - 8 * 60_000,
          executionTimeoutMs: 10 * 60_000,
          tokenUsage: { totalTokens: 50_000 },
          planProgress: {
            completed: 1,
            currentStep: "Wire bars",
            total: 3,
            steps: [
              { text: "Read", status: "completed" },
              { text: "Wire bars", status: "running" },
              { text: "Test", status: "pending" },
            ],
          },
        }),
        "seat-tool": seat("seat-tool", {
          phase: "tool_running",
          activeToolName: "command_execution",
          lastTurnActivityAtMs: NOW - 6 * 60_000,
          startedAtMs: NOW - 8 * 60_000,
        }),
        "seat-bg": seat("seat-bg", {
          lastTurnActivityAtMs: NOW - 20 * 60_000,
          startedAtMs: NOW - 9.5 * 60_000,
          executionTimeoutMs: 10 * 60_000,
          tokenUsage: { totalTokens: 100_000 },
          planProgress: { completed: 2, currentStep: null, total: 4 },
        }),
        "seat-wait": seat("seat-wait", { lastTurnActivityAtMs: NOW - 20 * 60_000 }),
        "seat-fresh": seat("seat-fresh", {}),
      },
      neuralTapeBySeatKey: {
        "seat-fresh": [
          { kind: "read", intensity: 0.4, atMs: NOW - 20_000 },
          { kind: "edit", intensity: 0.8, atMs: NOW - 10_000 },
        ],
      },
    });
    act(() => {
      root.render(<FleetRail threadId={OWNER} />);
    });
  }

  it("draws plan ticks, token burn against the wave peak and a timeout fuse under each seat", () => {
    renderFleet();
    const flat = row("seat-flat")?.querySelector("[data-seat-bars]");
    expect(
      [...(flat?.querySelectorAll(".hud-rail-tick") ?? [])].map((tick) =>
        tick.getAttribute("data-status"),
      ),
    ).toEqual(["completed", "running", "pending"]);
    expect(flat?.querySelector('[data-bar="plan"]')?.getAttribute("aria-label")).toBe(
      "Plan 1 of 3 steps done",
    );
    expect(flat?.querySelector('[data-bar="burn"]')?.getAttribute("aria-valuenow")).toBe("50");
    const flatFuse = flat?.querySelector('[data-bar="fuse"]');
    expect(flatFuse?.getAttribute("aria-valuenow")).toBe("80");
    expect(flatFuse?.getAttribute("data-tone")).toBe("warn");

    const bg = row("seat-bg")?.querySelector("[data-seat-bars]");
    expect(
      [...(bg?.querySelectorAll(".hud-rail-tick") ?? [])].map((tick) =>
        tick.getAttribute("data-status"),
      ),
    ).toEqual(["completed", "completed", "running", "pending"]);
    expect(bg?.querySelector('[data-bar="burn"]')?.getAttribute("aria-valuenow")).toBe("100");
    expect(bg?.querySelector('[data-bar="fuse"]')?.getAttribute("data-tone")).toBe("critical");

    expect(row("seat-fresh")?.querySelector("[data-seat-bars]")).toBeNull();
  });

  it("stamps flatlined seats and keeps tool runs and waiting seats calm", () => {
    renderFleet();
    const stamp = (key: string) => row(key)?.querySelector("[data-seat-wait]");
    expect(stamp("seat-flat")?.getAttribute("data-seat-wait")).toBe("flatline");
    expect(stamp("seat-flat")?.textContent).toBe("FLATLINE 6m");
    expect(stamp("seat-flat")?.classList.contains("hud-flatline-stamp")).toBe(true);
    expect(stamp("seat-tool")).toBeNull();
    expect(stamp("seat-bg")?.getAttribute("data-seat-wait")).toBe("background");
    expect(stamp("seat-bg")?.textContent).toBe("⧗ WAITING · 2 BG TASKS");
    expect(stamp("seat-bg")?.classList.contains("hud-wait-stamp")).toBe(true);
    expect(stamp("seat-wait")?.textContent).toBe("⧗ THREAD WAIT");
    expect(stamp("seat-fresh")).toBeNull();
  });

  it("renders the diff tape and neural tape for a seat with a ready workspace", () => {
    renderFleet();
    const signal = row("seat-fresh")?.querySelector("[data-seat-signal]");
    expect(signal?.querySelector('[data-slot="diff-tape"]')?.getAttribute("aria-label")).toBe(
      "+412 -88, 3c, 2 dirty",
    );
    expect(signal?.querySelector('svg[aria-label="Seat seat-fresh activity tape"]')).not.toBeNull();
    expect(row("seat-flat")?.querySelector('[data-slot="diff-tape"]')).toBeNull();
  });

  it("draws each seat's neural tape and diff tape once, suppresses duplicate plan lasers under SeatUnderBars, and aligns plan progress to pl-8", () => {
    renderFleet();
    const fresh = row("seat-fresh");
    // The rail's signal strip owns seat telemetry; the shared row chrome must not repeat it.
    expect(fresh?.querySelector("[data-agent-telemetry]")).toBeNull();
    expect(fresh?.querySelectorAll('[data-slot="diff-tape"]')).toHaveLength(1);
    expect(fresh?.querySelectorAll('svg[aria-label^="Seat seat-fresh activity"]')).toHaveLength(1);

    // Unified header & etched filter strip grammar match NavRail.
    expect(container.querySelector("[data-fleet-rail] .fleet-rail-head")).not.toBeNull();
    expect(container.querySelector("[data-fleet-rail] .fleet-rail-filters")).not.toBeNull();

    // Plan progress text aligns with the text column under the portrait (pl-8, not pl-1).
    const planProgressEl = row("seat-flat")?.querySelector<HTMLElement>(
      "[data-agent-plan-progress]",
    );
    expect(planProgressEl?.className).toContain("pl-8");
    expect(planProgressEl?.className).not.toContain("pl-1");

    const laser = (key: string) => row(key)?.querySelector("[data-agent-laser]");
    // Seats with SeatUnderBars suppress AgentRow's duplicate bottom laser so plan bars never stack.
    expect(row("seat-flat")?.querySelector('[data-seat-bars] [data-bar="plan"]')).not.toBeNull();
    expect(laser("seat-flat")).toBeNull();
    expect(row("seat-bg")?.querySelector('[data-seat-bars] [data-bar="plan"]')).not.toBeNull();
    expect(laser("seat-bg")).toBeNull();

    // Seats without SeatUnderBars keep the bottom elapsed laser tinted by wait state.
    expect(laser("seat-wait")?.getAttribute("data-agent-laser")).toBe("elapsed");
    expect(laser("seat-wait")?.getAttribute("data-laser-wait")).toBe("thread_wait");
    expect(laser("seat-wait")?.getAttribute("data-tone")).toBe("default");
    expect(laser("seat-fresh")?.getAttribute("data-agent-laser")).toBe("elapsed");
    expect(laser("seat-fresh")?.hasAttribute("data-laser-wait")).toBe(false);
  });

  it("tints the elapsed laser to fail tone for a flatlined seat without SeatUnderBars", () => {
    renderFleet();
    act(() => {
      useCockpitStore.setState((state) => ({
        subagentTelemetryByKey: {
          ...state.subagentTelemetryByKey,
          "seat-flat-bare": seat("seat-flat-bare", {
            lastTurnActivityAtMs: NOW - 5 * 60_000,
            startedAtMs: NOW - 8 * 60_000,
          }),
        },
      }));
      root.render(<FleetRail threadId={OWNER} />);
    });
    const bareLaser = row("seat-flat-bare")?.querySelector("[data-agent-laser]");
    expect(bareLaser?.getAttribute("data-agent-laser")).toBe("elapsed");
    expect(bareLaser?.getAttribute("data-laser-wait")).toBe("flatline");
    expect(bareLaser?.getAttribute("data-tone")).toBe("fail");
  });

  it("disarms wave-stop confirmation on seat replacement, growth, removal+return, or durability drift while staying armed on order permutation", async () => {
    const stopSubagentWave = vi.fn().mockResolvedValue({ stopped: ["a", "c"], failed: [] });
    const makeWaveTelemetry = (
      entries: ReadonlyArray<readonly [string, Partial<WireSubagentTelemetryEntry>]>,
    ): Record<string, WireSubagentTelemetryEntry> =>
      Object.fromEntries(
        entries.map(([id, extra]) => [
          id,
          seat(id, {
            subagentId: id,
            waveId: "run-1:wave-0",
            phase: "thinking",
            completedAtMs: null,
            ...extra,
          }),
        ]),
      );

    useCockpitStore.setState({
      activeThreadId: OWNER,
      fleetOpenByThreadId: { [OWNER]: true },
      stopSubagentWave,
      subagentTelemetryByKey: makeWaveTelemetry([
        ["a", {}],
        ["b", {}],
      ]),
    });
    act(() => root.render(<FleetRail threadId={OWNER} />));

    const section = () => container.querySelector('[data-wave-id="run-1:wave-0"]')!;
    const armStop = () =>
      act(() => section().querySelector<HTMLButtonElement>("[data-stop-wave]")!.click());
    const confirmBtn = () =>
      findButtonByText(section(), "Stop 2 agents") ?? findButtonByText(section(), "Stop 3 agents");

    // 1. Arm against {a, b}; equal-count replacement {a, c} automatically disarms confirmation.
    armStop();
    expect(confirmBtn()?.textContent).toBe("Stop 2 agents");
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: makeWaveTelemetry([
          ["a", {}],
          ["c", {}],
        ]),
      });
    });
    expect(confirmBtn()).toBeUndefined();

    // 2. Re-arm against {a, c}; growth to {a, c, d} disarms confirmation.
    armStop();
    expect(confirmBtn()?.textContent).toBe("Stop 2 agents");
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: makeWaveTelemetry([
          ["a", {}],
          ["c", {}],
          ["d", {}],
        ]),
      });
    });
    expect(confirmBtn()).toBeUndefined();

    // 3. Arm against {a, c}; order permutation {c, a} stays armed; removal+return disarms.
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: makeWaveTelemetry([
          ["a", {}],
          ["c", {}],
        ]),
      });
    });
    armStop();
    expect(confirmBtn()?.textContent).toBe("Stop 2 agents");
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: makeWaveTelemetry([
          ["c", {}],
          ["a", {}],
        ]),
      });
    });
    expect(confirmBtn()?.textContent).toBe("Stop 2 agents");

    // Removal (all completed) then return of {a, c} must NOT stay armed.
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: makeWaveTelemetry([
          ["a", { phase: "completed", completedAtMs: NOW }],
          ["c", { phase: "completed", completedAtMs: NOW }],
        ]),
      });
    });
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: makeWaveTelemetry([
          ["a", {}],
          ["c", {}],
        ]),
      });
    });
    expect(confirmBtn()).toBeUndefined();

    // Re-arm and confirm stops exact sorted target set ["a", "c"].
    armStop();
    await act(async () => {
      confirmBtn()!.click();
      await Promise.resolve();
    });
    expect(stopSubagentWave).toHaveBeenCalledTimes(1);
    expect(stopSubagentWave).toHaveBeenCalledWith(OWNER, ["a", "c"]);
  });

  it("does not re-render FleetRail when an unrelated thread updates in shell.threadsById", () => {
    useCockpitStore.setState({
      activeThreadId: OWNER,
      fleetOpenByThreadId: { [OWNER]: true },
      subagentTelemetryByKey: {
        "seat-fresh": seat("seat-fresh", { lastTurnActivityAtMs: NOW - 10_000 }),
      },
    });
    const onRender = vi.fn();
    act(() => {
      root.render(
        <Profiler id="FleetRail" onRender={onRender}>
          <FleetRail threadId={OWNER} />
        </Profiler>,
      );
    });
    expect(onRender).toHaveBeenCalledTimes(1);
    onRender.mockClear();

    act(() => {
      const current = useCockpitStore.getState().shell;
      useCockpitStore.setState({
        shell: {
          ...current,
          threadsById: {
            ...current.threadsById,
            "unrelated-thread": makeThreadShell("unrelated-thread", {
              title: "Streaming elsewhere",
              itemCount: 42,
            }),
          },
        },
      });
    });
    expect(onRender).toHaveBeenCalledTimes(0);
  });

  it("requires explicit confirmation before thread-wide forceStopThread when child active runId is unknown", async () => {
    const stopSubagent = vi
      .fn()
      .mockRejectedValue(new ChildForceStopConfirmationRequiredError("child-unknown", "sub-u"));
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 2 });
    const forceStopThread = vi
      .fn()
      .mockResolvedValue({ outcome: "killed", sharedWithThreadIds: [] });
    useCockpitStore.setState({
      activeThreadId: OWNER,
      fleetOpenByThreadId: { [OWNER]: true },
      stopSubagent,
      dispatchCommand,
      forceStopThread,
      subagentTelemetryByKey: {
        "child-unknown": seat("child-unknown", {
          subagentId: "sub-u",
          childThreadId: "child-unknown",
          waveId: "run-parent-1:wave-0",
          title: "Unknown run seat",
          phase: "thinking",
        }),
      },
    });

    act(() => {
      root.render(<FleetRail threadId={OWNER} />);
    });

    const stopBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop Unknown run seat"]',
    )!;
    await act(async () => {
      stopBtn.click();
      await Promise.resolve();
    });
    expect(stopSubagent).toHaveBeenCalledTimes(1);
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(forceStopThread).not.toHaveBeenCalled();
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).not.toBeNull();

    await act(async () => {
      findButtonByText(container, "Cancel")!.click();
    });
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(forceStopThread).not.toHaveBeenCalled();

    await act(async () => {
      stopBtn.click();
      await Promise.resolve();
    });
    await act(async () => {
      findButtonByText(container, "Force stop thread")!.click();
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "subagent.stop",
        threadId: OWNER,
        runId: "run-parent-1",
        subagentId: "sub-u",
      }),
    );
    expect(forceStopThread).toHaveBeenCalledTimes(1);
    expect(forceStopThread).toHaveBeenCalledWith("child-unknown");
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();
  });

  it("dismisses child force-stop confirmation on Escape with focus return and suppresses stale resurface", async () => {
    const stopSubagent = vi
      .fn()
      .mockRejectedValue(new ChildForceStopConfirmationRequiredError("child-unknown", "sub-u"));
    const makeSeat = (phase: "thinking" | "completed") =>
      seat("child-unknown", {
        subagentId: "sub-u",
        childThreadId: "child-unknown",
        title: "Unknown run seat",
        phase,
        completedAtMs: phase === "completed" ? 2_000 : null,
      });

    useCockpitStore.setState({
      activeThreadId: OWNER,
      fleetOpenByThreadId: { [OWNER]: true },
      stopSubagent,
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: {
          "child-unknown": makeThreadShell("child-unknown", { activeRunId: null }),
        },
      },
      subagentTelemetryByKey: {
        "child-unknown": makeSeat("thinking"),
      },
    });

    act(() => {
      root.render(<FleetRail threadId={OWNER} />);
    });

    const arm = async () => {
      const btn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Stop Unknown run seat"]',
      )!;
      await act(async () => {
        btn.click();
        await Promise.resolve();
      });
      expect(container.querySelector('[data-confirm-force-stop-child="true"]')).not.toBeNull();
      return btn;
    };

    // 1. Escape dismisses confirmation and returns focus to the Stop button.
    const stopBtn = await arm();
    const cancelBtn = findButtonByText(container, "Cancel")!;
    cancelBtn.focus();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      cancelBtn.dispatchEvent(esc);
    });
    expect(esc.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();
    expect(document.activeElement).toBe(stopBtn);

    // 2. Arriving childActiveRunId clears confirmation and does not resurface on a later run.
    await arm();
    act(() => {
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: {
            ...state.shell.threadsById,
            "child-unknown": makeThreadShell("child-unknown", { activeRunId: "child-run-9" }),
          },
        },
      }));
    });
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();
    act(() => {
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: {
            ...state.shell.threadsById,
            "child-unknown": makeThreadShell("child-unknown", { activeRunId: null }),
          },
        },
      }));
    });
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();

    // 3. Settling clears confirmation and does not resurface when a follow-up run starts.
    await arm();
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: { "child-unknown": makeSeat("completed") },
      });
    });
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: { "child-unknown": makeSeat("thinking") },
      });
    });
    expect(container.querySelector('[data-confirm-force-stop-child="true"]')).toBeNull();
  });
});
