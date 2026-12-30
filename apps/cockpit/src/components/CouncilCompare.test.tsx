import type {
  WireOrchestrationV2Subagent,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2ThreadProjection,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { loadWordsMarkdown } from "../markdown/wordsBridge.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import {
  findButtonByText,
  makeCodexProjection,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { CouncilCompare } from "./CouncilCompare.tsx";

const T0 = "2026-11-27T10:00:00.000Z";
const T0_MS = Date.parse(T0);
const THREAD_ID = "thread-round";
const SEAT_IDS = ["seat-1", "seat-2", "seat-3", "seat-4", "seat-5", "seat-6"] as const;

beforeAll(async () => {
  await import("./synaptic/CouncilVerdictMatrix.tsx");
});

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

function makeRoundProjection(
  subagents: ReadonlyArray<WireOrchestrationV2Subagent>,
): WireOrchestrationV2ThreadProjection {
  return makeCodexProjection(
    THREAD_ID,
    { subagents: [...subagents] },
    {
      title: "Round thread",
    },
  );
}

async function copyWholeRoundDigest(
  root: ParentNode,
  buttonLabel = "Copy Digest",
): Promise<string> {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  await act(async () => {
    findButtonByText(root, buttonLabel)!.click();
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledTimes(1);
  return String(writeText.mock.calls[0]?.[0] ?? "");
}

describe("CouncilCompare whole-round digest", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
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
        ...makeRoundProjection([{ ...subagent, status: "running", completedAt: null }]),
        turnItems: [item],
      };
      const completed: WireOrchestrationV2ThreadProjection = {
        ...makeRoundProjection([{ ...subagent, resultOmitted: true }]),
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
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />);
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

      expect(findButtonByText(container, "Insert Digest")).toBeUndefined();
      const digest = await copyWholeRoundDigest(container);
      expect(digest).toContain(`- **[Major]** ${id} major finding`);
    },
  );

  it.each(["inline", "hydrated", "no prose", "summary copy"] as const)(
    "prefers a %s typed verdict over prose or a pending label",
    async (scenario) => {
      const id = SEAT_IDS[0];
      const verdict = { verdict: "approve", summary: "Checks passed", minorsCount: 2 } as const;
      const subagent = makeSubagent(
        id,
        scenario === "no prose"
          ? null
          : scenario === "summary copy"
            ? verdict.summary
            : seatMarkdown(id),
      );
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
          projection: { ...makeRoundProjection([subagent]), turnItems: [item] },
        },
      });
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
      );
      const badge = container.querySelector(`[data-verdict-seat-key="${id}"]`)?.textContent;
      expect(badge).toContain("APPROVE");
      expect(badge).not.toContain("CHANGES REQUESTED");
      if (scenario === "no prose" || scenario === "summary copy") {
        expect(container.textContent).toContain("Checks passed");
        expect(container.textContent).toContain("Summary only");
        const digest = await copyWholeRoundDigest(container);
        expect(digest).toContain("0 full reports");
        expect(digest).toContain(`Summary only: ${seatTitle(id)}`);
      }
      if (scenario === "hydrated") {
        expect(getTurnItem).toHaveBeenCalledExactlyOnceWith(THREAD_ID, item.id);
      }
    },
  );

  it.each([
    { origin: "provider_native", stillCut: false },
    { origin: "provider_native", stillCut: true },
    { origin: "app_owned", stillCut: false },
    { origin: "app_owned", stillCut: true },
  ] as const)(
    "fetches the rest of a cut $origin report (still cut on demand: $stillCut)",
    async ({ origin, stillCut }) => {
      const id = SEAT_IDS[0];
      const prefix = "## Summary\nLooks fine so far.";
      const subagent = { ...makeSubagent(id, prefix), origin, resultTruncated: true as const };
      const item = {
        ...makeTurnItem(subagent),
        status: "completed" as const,
        completedAt: T0,
        result: prefix,
        resultTruncated: true as const,
      };
      const { resultTruncated: _cut, ...wholeItem } = item;
      const fetched = {
        ...(stillCut ? item : wholeItem),
        result: `${prefix}\n\n## Blockers\n- Trailing blocker drops the queue.`,
      };
      const request = Promise.withResolvers<{ item: WireOrchestrationV2SubagentTurnItem }>();
      const getTurnItem = vi.fn().mockReturnValue(request.promise);
      useCockpitStore.setState({
        getTurnItem,
        activeThreadId: THREAD_ID,
        compareOpen: true,
        compareSeatKeysByThreadId: { [THREAD_ID]: [id] },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: THREAD_ID,
          projection: { ...makeRoundProjection([subagent]), turnItems: [item] },
        },
      });
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
      );
      expect(getTurnItem).toHaveBeenCalledExactlyOnceWith(THREAD_ID, item.id);
      expect(container.textContent).toContain("Looks fine so far.");
      expect(container.textContent).toContain("Preview only");

      await act(async () => request.resolve({ item: fetched }));
      expect(container.textContent).toContain("Trailing blocker drops the queue.");
      expect(container.textContent?.includes("Preview only")).toBe(stillCut);
      expect(getTurnItem).toHaveBeenCalledTimes(1);
      const digest = await copyWholeRoundDigest(container);
      expect(digest).toContain(stillCut ? "0 full reports" : "1 full report");
      expect(digest).toContain("Trailing blocker drops the queue.");
    },
  );

  it("counts an available Markdown report independently of a custom verdict-only result", async () => {
    const id = SEAT_IDS[0];
    const subagent = makeSubagent(id, "## Blockers\n- Do not drop the queued draft.");
    const item = {
      ...makeTurnItem(subagent),
      status: "completed" as const,
      completedAt: T0,
      result: subagent.result,
    };
    useCockpitStore.setState({
      getTurnItem: vi.fn().mockResolvedValue({
        item,
        structuredResult: {
          status: "accepted",
          sourceRunId: "custom",
          value: { verdict: "block" },
        },
      }),
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: [id] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: { ...makeRoundProjection([subagent]), turnItems: [item] },
      },
    });
    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    const digest = await copyWholeRoundDigest(container);
    expect(digest).toContain("1 full report");
    expect(digest).not.toContain("Missing:");
    expect(digest).toContain("Do not drop the queued draft.");
    expect(container.textContent).toContain("Structured findings unavailable");
  });

  it("opens a late blocking seat first and keeps its evidence after switching columns", async () => {
    Object.defineProperty(window, "innerWidth", { value: 700, configurable: true, writable: true });
    const ids = SEAT_IDS.slice(0, 3);
    const subagents = ids.map((id, index) =>
      makeSubagent(id, index === 0 ? "See the retry path." : null),
    );
    const items = subagents.map((agent, index) => ({
      ...makeTurnItem(agent),
      id: `item-${index}`,
      status: "completed" as const,
      completedAt: T0,
      result: agent.result,
      structuredVerdict:
        index === 0
          ? {
              verdict: "block" as const,
              summary: "Draft at risk",
              blockersCount: 1,
              majorsCount: 1,
              minorsCount: 1,
            }
          : {
              verdict: "approve" as const,
              ...(index === 2 ? { summary: "Queue is durable." } : {}),
            },
    }));
    const getTurnItem = vi
      .fn()
      .mockResolvedValueOnce({
        item: items[0],
        structuredResult: {
          status: "accepted",
          sourceRunId: "run-review",
          value: {
            ...items[0]!.structuredVerdict,
            findings: [
              { priority: "minor", issue: "Rename flag" },
              { priority: "major", issue: "Stale status", file: "state.ts" },
              {
                priority: "blocker",
                issue: "Draft lost on retry",
                file: "send.ts",
                line: 42,
                fix: "Preserve the queue.",
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        item: items[1],
        structuredResult: { status: "missing", sourceRunId: null },
      });
    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ids.toReversed() },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: { ...makeRoundProjection(subagents), turnItems: items },
      },
    });
    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    expect(getTurnItem).toHaveBeenCalledExactlyOnceWith(THREAD_ID, "item-0");
    const column = container.querySelector('[data-compare-column-key="seat-1"]')!;
    expect(column.textContent).toContain("Full review");
    const rows = Array.from(column.querySelectorAll("li"), (row) => row.textContent);
    expect(rows).toEqual([
      expect.stringContaining("Draft lost on retry"),
      expect.stringContaining("Stale status"),
      expect.stringContaining("Rename flag"),
    ]);
    expect(rows[0]).toContain("send.ts:42");
    expect(rows[0]).toContain("Preserve the queue.");
    expect(container.textContent).toContain("Split verdicts");

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-verdict-seat-key="seat-2"]')!.click(),
    );
    expect(container.textContent).toContain("Findings unavailable");
    const digest = await copyWholeRoundDigest(container);
    expect(digest).toContain("1 full report");
    expect(digest).toContain("Round seat-2 (findings unavailable)");
    expect(digest).toContain("Summary only: Round seat-3");
    expect(digest).toContain("Queue is durable.");
    expect(digest).toContain("Split verdicts");
    expect(digest).toContain(
      "[Blocker]** Round seat-1 (BLOCK) · Draft lost on retry (send.ts:42) · Fix: Preserve the queue.",
    );
    expect(digest).toContain("[Major]** Round seat-1 (BLOCK) · Stale status (state.ts)");
    expect(digest).toContain("[Minor]** Round seat-1 (BLOCK) · Rename flag");
    expect(getTurnItem).toHaveBeenCalledTimes(2);
  });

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
        projection: makeRoundProjection(subagents),
      },
      threadSubagentsByThreadId: {
        [THREAD_ID]: { entries: summaries, nextCursor: null, loading: false, loaded: true },
      },
      getTurnItem,
    });

    act(() => {
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />);
    });
    await act(async () => {
      await loadWordsMarkdown();
      await Promise.resolve();
    });

    expect(container.querySelectorAll("article[data-compare-column-key]")).toHaveLength(1);
    expect(findButtonByText(container, "Insert Digest")).toBeUndefined();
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
        projection: makeRoundProjection(SEAT_IDS.map((id) => makeSubagent(id, seatMarkdown(id)))),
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
        projection: { ...makeRoundProjection(subagents), turnItems: items },
      },
    });
    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );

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
