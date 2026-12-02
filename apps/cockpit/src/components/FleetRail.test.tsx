import type {
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { FleetRail } from "./FleetRail.tsx";

const T0 = "2026-11-27T10:00:00.000Z";
const T0_MS = Date.parse(T0);
const THREAD_ID = "thread-wave-header";
const WAVE_ID = "run-3:wave-0";

function makeTelemetry(key: string, overrides: Partial<WireSubagentTelemetryEntry>) {
  const entry: WireSubagentTelemetryEntry = {
    key,
    subagentId: key,
    owningThreadId: THREAD_ID,
    parentThreadId: THREAD_ID,
    childThreadId: null,
    origin: "app_owned",
    waveId: WAVE_ID,
    role: "reviewer",
    title: `Seat ${key}`,
    providerDriver: "codex",
    providerInstanceId: "codex",
    model: "gpt-6.2-astra",
    nativeSessionId: null,
    cwd: "/repo",
    projectName: "Repo",
    phase: "completed",
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    workingSet: [],
    planProgress: null,
    tokenUsage: null,
    pendingActions: [],
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 60_000,
    completedAtMs: T0_MS + 60_000,
    ...overrides,
  };
  return entry;
}

function makeProjection(): WireOrchestrationV2ThreadProjection {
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
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: THREAD_ID,
      projectId: "proj-1",
      title: "Wave header thread",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "main",
      worktreePath: "/repo",
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
      forkedFrom: null,
      createdAt: T0,
      updatedAt: T0,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [run],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: T0,
  };
}

describe("FleetRail wave header layout", () => {
  const originalStoreState = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetClaudeVillePortraitCacheForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    useCockpitStore.getState().setShowClaudeVillePortraits(false);
    localStorage.clear();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    resetClaudeVillePortraitCacheForTest();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
  });

  it("keeps multi-count status text clipped inside the toggle, away from the timer, with hover/focus actions in a zero-width overlay", async () => {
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
        projection: makeProjection(),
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
    expect(headerRow.className).toContain("group/wave");
    expect(headerRow.className).toContain("relative");
    expect(toggle.className).toContain("overflow-hidden");
    expect(toggle.className).toContain("min-w-0");

    const counts = toggle.querySelector<HTMLElement>("[data-wave-counts]")!;
    expect(counts.textContent).toContain("1 active");
    expect(counts.textContent).toContain("5 done");
    expect(counts.getAttribute("title")).toBe("1 active · 5 done");
    expect(counts.className).toContain("min-w-0");
    expect(counts.className).toContain("overflow-hidden");
    expect(counts.className).toContain("whitespace-nowrap");
    expect(counts.className).not.toContain("shrink-0");

    // ElapsedTimer is the toggle's in-flow sibling, never inside the clipped count strip.
    const timer = toggle.nextElementSibling as HTMLElement;
    expect(timer.tagName).toBe("SPAN");
    expect(timer.className).toContain("shrink-0");
    expect(toggle.contains(timer)).toBe(false);

    // Compare + Stop Wave live in an absolute overlay that takes 0 px of row width at rest.
    const actions = headerRow.querySelector<HTMLElement>("[data-wave-actions]")!;
    expect(actions).not.toBeNull();
    expect(headerRow.lastElementChild).toBe(actions);
    for (const token of [
      "absolute",
      "inset-y-0",
      "pointer-events-none",
      "opacity-0",
      "bg-[var(--surface-rail)]",
      "group-hover/wave:opacity-100",
      "group-hover/wave:pointer-events-auto",
      "group-focus-within/wave:opacity-100",
      "group-focus-within/wave:pointer-events-auto",
    ]) {
      expect(actions.className.split(/\s+/u)).toContain(token);
    }
    expect(actions.className).not.toContain("backdrop");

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
      await Promise.resolve();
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
        projection: makeProjection(),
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
    expect(rows()).toHaveLength(17);
    expect(section.querySelector(`[data-fleet-agent-key="${lastKey}"]`)).not.toBeNull();
  });
});
