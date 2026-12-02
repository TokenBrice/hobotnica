import type {
  WireOrchestrationV2Subagent,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2ThreadProjection,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { loadWordsMarkdown } from "../markdown/wordsBridge.ts";
import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { CouncilCompare } from "./CouncilCompare.tsx";

const T0 = "2026-11-27T10:00:00.000Z";
const T0_MS = Date.parse(T0);
const THREAD_ID = "thread-round";
const SEAT_IDS = ["seat-1", "seat-2", "seat-3", "seat-4", "seat-5", "seat-6"] as const;

function seatTitle(id: string): string {
  return `Round ${id}`;
}

function seatMarkdown(id: string): string {
  return ["## Verdict", "CHANGES REQUESTED", "## Majors", `- ${id} major finding`].join("\n");
}

function makeSubagent(id: string, result: string | null): WireOrchestrationV2Subagent {
  return {
    id,
    threadId: THREAD_ID,
    runId: "run-2",
    parentNodeId: "node-root",
    origin: "app_owned",
    createdBy: "agent",
    driver: "codex",
    providerInstanceId: "codex",
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    title: seatTitle(id),
    model: "gpt-6.2-astra",
    modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
    status: "completed",
    prompt: "Review the patch",
    result,
    startedAt: T0,
    updatedAt: T0,
    completedAt: T0,
  };
}

function makeTurnItem(subagent: WireOrchestrationV2Subagent): WireOrchestrationV2SubagentTurnItem {
  return {
    id: "report-item",
    type: "subagent",
    threadId: THREAD_ID,
    runId: subagent.runId,
    nodeId: subagent.parentNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: subagent.title,
    startedAt: T0,
    completedAt: null,
    updatedAt: T0,
    subagentId: subagent.id,
    origin: subagent.origin,
    driver: subagent.driver,
    providerInstanceId: subagent.providerInstanceId,
    childThreadId: null,
    prompt: subagent.prompt,
    result: "",
  };
}

function makeSummary(id: string, resultPreview: string | null): WireOrchestrationV2SubagentSummary {
  return {
    key: id,
    subagentId: id,
    threadId: THREAD_ID,
    runId: "run-2",
    origin: "app_owned",
    driver: "codex",
    providerInstanceId: "codex",
    childThreadId: null,
    waveId: "run-2:wave-0",
    role: "reviewer",
    title: seatTitle(id),
    model: "gpt-6.2-astra",
    status: "completed",
    phase: "completed",
    promptPreview: "Review the patch",
    resultPreview,
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    pendingActionCount: 0,
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 10_000,
    completedAtMs: T0_MS + 10_000,
  };
}

function makeProjection(
  subagents: ReadonlyArray<WireOrchestrationV2Subagent>,
): WireOrchestrationV2ThreadProjection {
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: THREAD_ID,
      projectId: "proj-1",
      title: "Round thread",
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
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [...subagents],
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

function findButtonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll("button")).find((btn) =>
    (btn.textContent ?? "").trim().includes(text),
  );
}

describe("CouncilCompare whole-round digest", () => {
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
    Object.defineProperty(window, "innerWidth", {
      value: 1024,
      configurable: true,
      writable: true,
    });
    resetClaudeVillePortraitCacheForTest();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
  });

  it.each([false, true])(
    "hydrates the terminal report once (initial request still pending: %s)",
    async (pending) => {
      const id = SEAT_IDS[0];
      const subagent = makeSubagent(id, null);
      const item = makeTurnItem(subagent);
      const initial = Promise.withResolvers<{ item: WireOrchestrationV2SubagentTurnItem }>();
      const getTurnItem = vi
        .fn()
        .mockReturnValueOnce(initial.promise)
        .mockResolvedValue({ item: { ...item, status: "completed", result: seatMarkdown(id) } });
      const running = {
        ...makeProjection([{ ...subagent, status: "running", completedAt: null }]),
        turnItems: [item],
      };
      const completed: WireOrchestrationV2ThreadProjection = {
        ...makeProjection([{ ...subagent, resultOmitted: true }]),
        turnItems: [{ ...item, status: "completed" as const, resultOmitted: true }],
      };
      const update = (projection: WireOrchestrationV2ThreadProjection) => {
        useCockpitStore.setState((state) => ({
          activeThread: { ...state.activeThread, projection },
        }));
      };
      useCockpitStore.setState({
        getTurnItem,
        activeThreadId: THREAD_ID,
        compareOpen: true,
        compareSeatKeysByThreadId: { [THREAD_ID]: [id] },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: THREAD_ID,
          projection: running,
        },
      });
      await act(async () => {
        root.render(<CouncilCompare threadId={THREAD_ID} />);
      });
      expect(getTurnItem).toHaveBeenCalledExactlyOnceWith(THREAD_ID, item.id);
      if (!pending) await act(async () => initial.resolve({ item }));
      await act(async () => update({ ...running }));
      expect(getTurnItem).toHaveBeenCalledTimes(1);

      await act(async () => {
        useCockpitStore.setState({
          threadSubagentsByThreadId: {
            [THREAD_ID]: {
              entries: [makeSummary(id, null)],
              nextCursor: null,
              loading: false,
              loaded: true,
            },
          },
        });
        update(completed);
      });
      if (pending) await act(async () => initial.resolve({ item }));
      await act(async () => update({ ...completed }));
      expect(getTurnItem).toHaveBeenCalledTimes(2);

      act(() => {
        findButtonByText(container, "Insert Digest")!.click();
      });
      expect(useCockpitStore.getState().draftsByThreadId[THREAD_ID]?.text).toContain(
        `- **[Major]** ${id} major finding`,
      );
    },
  );

  it.each(["inline", "hydrated", "no prose"] as const)(
    "prefers a %s typed verdict over prose or a pending label",
    async (scenario) => {
      const id = SEAT_IDS[0];
      const subagent = makeSubagent(id, scenario === "no prose" ? null : seatMarkdown(id));
      const verdict = { verdict: "approve", summary: "Checks passed", minorsCount: 2 } as const;
      const item = {
        ...makeTurnItem(subagent),
        status: "completed" as const,
        result: subagent.result,
        ...(scenario === "hydrated" ? {} : { structuredVerdict: verdict }),
      };
      const getTurnItem = vi.fn().mockResolvedValue({
        item: { ...item, structuredVerdict: verdict },
      });
      useCockpitStore.setState({
        getTurnItem,
        activeThreadId: THREAD_ID,
        compareOpen: true,
        compareSeatKeysByThreadId: { [THREAD_ID]: [id] },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: THREAD_ID,
          projection: { ...makeProjection([subagent]), turnItems: [item] },
        },
      });
      await act(async () => root.render(<CouncilCompare threadId={THREAD_ID} />));
      const badge = container.querySelector(`[data-verdict-seat-key="${id}"]`)?.textContent;
      expect(badge).toContain("APPROVE");
      expect(badge).not.toContain("CHANGES REQUESTED");
      if (scenario === "no prose") expect(container.textContent).toContain("Checks passed");
      if (scenario === "hydrated") {
        expect(getTurnItem).toHaveBeenCalledExactlyOnceWith(THREAD_ID, item.id);
      }
    },
  );

  it("copies and inserts a digest over all 6 selected seats while only 1 pane is mounted, naming the preview-only seat", async () => {
    const getTurnItem = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(window, "innerWidth", { value: 700, configurable: true, writable: true });

    const subagents = SEAT_IDS.map((id) =>
      makeSubagent(id, id === "seat-6" ? null : seatMarkdown(id)),
    );
    const summaries = SEAT_IDS.map((id) =>
      makeSummary(id, id === "seat-6" ? "Preview: seat-6 still summarizing" : null),
    );

    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: [...SEAT_IDS, "seat-gone"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeProjection(subagents),
      },
      threadSubagentsByThreadId: {
        [THREAD_ID]: { entries: summaries, nextCursor: null, loading: false, loaded: true },
      },
      getTurnItem,
    });

    act(() => {
      root.render(<CouncilCompare threadId={THREAD_ID} />);
    });
    await act(async () => {
      await loadWordsMarkdown();
      await Promise.resolve();
    });

    expect(container.querySelectorAll("article[data-compare-column-key]")).toHaveLength(1);
    expect(findButtonByText(container, "Insert Digest (7 seats)")).toBeDefined();
    const copyButton = findButtonByText(container, "Copy Digest (7 seats)");
    expect(copyButton?.getAttribute("aria-label")).toBe(
      "Copy digest for all 7 seats in this round",
    );

    await act(async () => {
      copyButton!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const digest = String(writeText.mock.calls[0]?.[0] ?? "");
    for (const id of SEAT_IDS) {
      expect(digest).toContain(`| ${seatTitle(id)} |`);
    }
    for (const id of ["seat-1", "seat-2", "seat-3", "seat-4", "seat-5"]) {
      expect(digest).toContain(`- **[Major]** ${id} major finding`);
    }
    expect(digest).toContain("**Coverage:** 7 seats · 5 full reports · 2 missing");
    expect(digest).toContain(
      `Missing: ${seatTitle("seat-6")} (preview only), seat-gone (not found)`,
    );
    expect(digest.length).toBeLessThanOrEqual(6_000);

    act(() => {
      findButtonByText(container, "Insert Digest (7 seats)")!.click();
    });
    expect(useCockpitStore.getState().draftsByThreadId[THREAD_ID]?.text).toBe(digest);
    expect(useCockpitStore.getState().compareOpen).toBe(false);
    expect(getTurnItem).not.toHaveBeenCalled();
  });

  it("keeps vanished persisted seat selections instead of falling back to auto candidates", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-gone", "seat-lost"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeProjection(SEAT_IDS.map((id) => makeSubagent(id, seatMarkdown(id)))),
      },
      threadSubagentsByThreadId: {
        [THREAD_ID]: {
          entries: SEAT_IDS.map((id) => makeSummary(id, null)),
          nextCursor: null,
          loading: false,
          loaded: true,
        },
      },
    });

    act(() => {
      root.render(<CouncilCompare threadId={THREAD_ID} />);
    });
    await act(async () => {
      await loadWordsMarkdown();
      await Promise.resolve();
    });

    expect(container.querySelectorAll("article[data-compare-column-key]")).toHaveLength(0);
    await act(async () => {
      findButtonByText(container, "Copy Digest (2 seats)")!.click();
      await Promise.resolve();
    });
    const digest = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(digest).toContain("Missing: seat-gone (not found), seat-lost (not found)");
    expect(digest).not.toContain(seatTitle("seat-1"));
  });

  it("hydrates reports and mounts portraits only for opened seats of a 60-seat council", async () => {
    const ids = Array.from({ length: 60 }, (_, index) => `big-${String(index).padStart(2, "0")}`);
    const subagents = ids.map((id) => ({
      ...makeSubagent(id, null),
      resultOmitted: true as const,
    }));
    const reports = subagents.map((subagent) => ({
      ...makeTurnItem(subagent),
      id: `report-${subagent.id}`,
      status: "completed" as const,
      result: seatMarkdown(subagent.id),
    }));
    const items = reports.map((report) => ({ ...report, resultOmitted: true as const }));
    const getTurnItem = vi.fn((_threadId: string, itemId: string) =>
      Promise.resolve({ item: reports.find((candidate) => candidate.id === itemId)! }),
    );
    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ids },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: { ...makeProjection(subagents), turnItems: items },
      },
    });
    await act(async () => root.render(<CouncilCompare threadId={THREAD_ID} />));

    const strip = container.querySelector('[aria-label="Verdict strip"]')!;
    const openKeys = Array.from(strip.querySelectorAll('button[aria-pressed="true"]')).map(
      (button) => button.getAttribute("data-verdict-seat-key"),
    );
    expect(strip.querySelectorAll("button[data-verdict-seat-key]")).toHaveLength(60);
    expect(openKeys.length).toBeGreaterThan(0);
    expect(openKeys.length).toBeLessThan(4);
    expect(getTurnItem.mock.calls.map(([, itemId]) => itemId).toSorted()).toEqual(
      openKeys.map((key) => `report-${key}`).toSorted(),
    );
    expect(strip.querySelectorAll('[data-seat-portrait-placeholder="true"]')).toHaveLength(
      60 - openKeys.length,
    );

    const closed = strip.querySelector<HTMLButtonElement>(
      `button[data-verdict-seat-key="${ids[59]}"]`,
    )!;
    expect(closed.getAttribute("aria-pressed")).toBe("false");
    await act(async () => closed.click());
    expect(closed.getAttribute("aria-pressed")).toBe("true");
    expect(getTurnItem).toHaveBeenCalledWith(THREAD_ID, `report-${ids[59]}`);
    expect(closed.querySelector('[data-seat-portrait-placeholder="true"]')).toBeNull();
  });
});
