import type {
  WireOrchestrationV2Subagent,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, Profiler } from "react";
import type { Root } from "react-dom/client";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { loadWordsMarkdown } from "../markdown/wordsBridge.ts";
import { useCockpitStore, createCockpitStore } from "../state/cockpitStore.ts";
import { subscribeCouncilScopeMemory } from "../state/councilSessionCache.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { resolveCompareCandidateKeys } from "../state/fleetReducer.ts";
import { CouncilCompare } from "./CouncilCompare.tsx";
import { groupFleetAgentsByWave, selectFleetAgentsForThread } from "../state/fleetReducer.ts";
import { DelegationWaveCard } from "./DelegationWaveCard.tsx";
import { FleetRail } from "./FleetRail.tsx";
import { LiveChildInspector } from "./LiveChildInspector.tsx";
import {
  T0 as FIXTURE_T0,
  T0_MS as FIXTURE_T0_MS,
  findButtonByText as fixtureFindButtonByText,
  flushMarkdownRender,
  makeChildShell,
  makeCodexProjection,
  makeFleetTelemetry,
  makeNavThread,
  makeSubagentRecord,
  makeSubagentSummary,
  setWindowWidth,
  useCockpitTestRoot,
  PARENT_THREAD_ID,
  makeParentProjection,
  makePause,
  makePausedTelemetry,
  makeSeatTelemetry,
} from "../testUtils/cockpitFixtures.ts";
import type { CockpitRpcClient } from "../wire/rpcClient.ts";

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

function findButtonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll("button")).find((btn) =>
    (btn.textContent ?? "").trim().includes(text),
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

describe("CouncilCompare matrix hydration and scope", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  it("bounds matrix report hydration to four in flight and drains the rest as each settles", async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `mx-${index}`);
    const subagents = ids.map((id) => ({
      ...makeSubagent(id, null),
      resultOmitted: true as const,
    }));
    const items = subagents.map((subagent) => ({
      ...makeTurnItem(subagent),
      id: `report-${subagent.id}`,
      status: "completed" as const,
      resultOmitted: true as const,
    }));
    const resolvers = new Map<string, () => void>();
    const getTurnItem = vi.fn(
      (_threadId: string, itemId: string) =>
        new Promise<{ readonly item: WireOrchestrationV2SubagentTurnItem }>((resolve) => {
          const { resultOmitted: _omitted, ...item } = items.find(
            (candidate) => candidate.id === itemId,
          )!;
          resolvers.set(itemId, () => resolve({ item: { ...item, result: `Report ${itemId}` } }));
        }),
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
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="matrix" />),
    );
    expect(getTurnItem).toHaveBeenCalledTimes(4);

    const first = getTurnItem.mock.calls[0]![1];
    await act(async () => resolvers.get(first)!());
    expect(getTurnItem).toHaveBeenCalledTimes(5);

    for (let round = 0; round < 10; round += 1) {
      const pending = getTurnItem.mock.calls
        .map(([, itemId]) => itemId)
        .filter((itemId) => resolvers.has(itemId));
      for (const itemId of pending) {
        const resolve = resolvers.get(itemId)!;
        resolvers.delete(itemId);
        await act(async () => resolve());
      }
    }
    expect(getTurnItem.mock.calls.map(([, itemId]) => itemId).toSorted()).toEqual(
      items.map((item) => item.id).toSorted(),
    );
    expect(container.querySelector("[data-compare-scope]")?.textContent).toBe("Wave 1 · 10 seats");
  });

  it("shows failed reports as uncounted previews and loads them on Retry", async () => {
    const ids = ["seat-a", "seat-b"];
    const subagents = ids.map((id) => ({
      ...makeSubagent(id, null),
      resultOmitted: true as const,
    }));
    const items = subagents.map((subagent) => ({
      ...makeTurnItem(subagent),
      id: `report-${subagent.id}`,
      status: "completed" as const,
      resultOmitted: true as const,
    }));
    let online = false;
    const getTurnItem = vi.fn(async (_threadId: string, itemId: string) => {
      if (!online) throw new Error("Request timed out");
      const { resultOmitted: _omitted, ...item } = items.find(({ id }) => id === itemId)!;
      return { item: { ...item, result: "## Verdict\nAPPROVE\n## Summary\nClean." } };
    });
    useCockpitStore.setState({
      getTurnItem,
      connectionState: "connected",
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
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="matrix" />),
    );
    const strip = () => container.querySelector("[data-council-hydration-failed]");
    expect(strip()?.textContent).toContain("2 reports could not be loaded");
    expect(container.querySelector("[data-council-hero-ratio]")?.textContent).toContain(
      "0/2 REPORTED",
    );
    expect(getTurnItem).toHaveBeenCalledTimes(2);

    online = true;
    await act(async () =>
      container.querySelector<HTMLButtonElement>("[data-council-retry-reports]")!.click(),
    );
    expect(getTurnItem).toHaveBeenCalledTimes(4);
    expect(strip()).toBeNull();
    expect(container.querySelector("[data-council-hero-ratio]")?.textContent).toContain(
      "2/2 REPORTED",
    );
  });

  it("ignores shell and telemetry updates from unrelated threads", async () => {
    const report = "## Verdict\nBLOCK\n### [P0] Token is logged\n- **Impact**: Leak.";
    const subagents = ["seat-a", "seat-b"].map((id) => makeSubagent(id, report));
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-a", "seat-b"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });
    const onRender = vi.fn();
    await act(async () =>
      root.render(
        <Profiler id="council" onRender={onRender}>
          <CouncilCompare threadId={THREAD_ID} defaultViewMode="matrix" />
        </Profiler>,
      ),
    );
    expect(container.querySelectorAll("[data-matrix-row]").length).toBeGreaterThan(0);
    onRender.mockClear();

    await act(async () => {
      const { shell } = useCockpitStore.getState();
      useCockpitStore.setState({
        shell: {
          ...shell,
          threadsById: { ...shell.threadsById, other: makeNavThread("other", "project-other") },
        },
      });
    });
    await act(async () =>
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          other: makeFleetTelemetry({
            key: "other",
            subagentId: "other",
            owningThreadId: "thread-other",
            updatedAtMs: T0_MS + 99_000,
          }),
        },
      }),
    );
    expect(onRender).not.toHaveBeenCalled();
  });

  it("saves column scroll once it settles, and before the columns go away", async () => {
    const subagents = ["seat-a", "seat-b"].map((id) => makeSubagent(id, "## Notes\nLong."));
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-a", "seat-b"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });
    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    await flushMarkdownRender();
    const column = () =>
      container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-a"]')!;
    const scrollTo = (top: number) =>
      act(() => {
        column().scrollTop = top;
        column().dispatchEvent(new Event("scroll", { bubbles: true }));
      });
    vi.useFakeTimers();
    const saved = vi.fn();
    const unsubscribe = subscribeCouncilScopeMemory(saved);
    try {
      scrollTo(10);
      saved.mockClear();
      for (let top = 11; top <= 60; top += 1) scrollTo(top);
      expect(saved).not.toHaveBeenCalled();
      act(() => vi.runAllTimers());
      expect(saved).toHaveBeenCalledTimes(1);

      scrollTo(75);
      act(() => root.render(<div />));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    await flushMarkdownRender();
    expect(column().scrollTop).toBe(75);
  });

  function openCompare(subagents: ReadonlyArray<WireOrchestrationV2Subagent>) {
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: subagents.map(({ id }) => id) },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection([...subagents]),
      },
    });
  }

  it.each(["whole", "failed"] as const)(
    "settles a saved offset on a %s report that fits its column, so later growth never scrolls it",
    async (report) => {
      const subagents = ["seat-a", "seat-b"].map((id) =>
        makeSubagent(id, report === "whole" ? "## Notes\nShort." : null),
      );
      openCompare(subagents);
      if (report === "failed") {
        const turnItems = subagents.map((agent) => ({
          ...makeTurnItem(agent),
          id: `item-${agent.id}`,
          status: "completed" as const,
          completedAt: T0,
          result: null,
          resultOmitted: true as const,
        }));
        useCockpitStore.setState((state) => ({
          connectionState: "connected",
          getTurnItem: vi.fn().mockRejectedValue(new Error("offline")),
          activeThread: {
            ...state.activeThread,
            projection: { ...makeRoundProjection(subagents), turnItems },
          },
        }));
      }
      const isColumn = (el: Element) => el.hasAttribute("data-compare-scroll-key");
      let contentHeight = 900;
      const offsets = new WeakMap<Element, number>();
      vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
      vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (
        this: Element,
      ) {
        return isColumn(this) ? contentHeight : 0;
      });
      // Two accessor spies on one property do not restore cleanly, so this one is swapped by hand.
      const nativeScrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
      Object.defineProperty(Element.prototype, "scrollTop", {
        configurable: true,
        get(this: Element) {
          return offsets.get(this) ?? 0;
        },
        set(this: Element, top: number) {
          offsets.set(this, isColumn(this) ? Math.min(top, Math.max(0, contentHeight - 400)) : top);
        },
      });
      const column = () =>
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-a"]')!;
      const mount = async () => {
        await act(async () =>
          root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
        );
        await flushMarkdownRender();
      };

      try {
        await mount();
        act(() => {
          column().scrollTop = 240;
          column().dispatchEvent(new Event("scroll", { bubbles: true }));
        });
        act(() => root.render(<div />));
        contentHeight = 300;
        await mount();
        if (report === "failed") expect(useCockpitStore.getState().getTurnItem).toHaveBeenCalled();
        expect(column().scrollTop).toBe(0);

        contentHeight = 900;
        await act(async () => {
          column().append(document.createElement("pre"));
          await Promise.resolve();
        });
        expect(column().scrollTop).toBe(0);
      } finally {
        Object.defineProperty(Element.prototype, "scrollTop", nativeScrollTop);
      }
    },
  );

  it("drops the displaced-column notice once the seat set or the column capacity changes", async () => {
    setWindowWidth(1000);
    const subagents = ["seat-a", "seat-b", "seat-c", "seat-d"].map((id) =>
      makeSubagent(id, "## Notes\nDone."),
    );
    openCompare(subagents);
    const compareSeats = (...ids: string[]) =>
      act(async () =>
        useCockpitStore.setState({ compareSeatKeysByThreadId: { [THREAD_ID]: ids } }),
      );
    const notice = () =>
      Array.from(container.querySelectorAll('[role="status"]')).find((el) =>
        el.textContent?.includes("replaced oldest column"),
      );
    const displace = () =>
      act(async () =>
        container.querySelector<HTMLButtonElement>('[data-verdict-seat-key="seat-c"]')!.click(),
      );
    await compareSeats("seat-a", "seat-b", "seat-c");
    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    await displace();
    expect(notice()?.textContent).toContain("Showing 2 of 3");
    await compareSeats("seat-a", "seat-b", "seat-d");
    expect(notice()).toBeUndefined();

    await compareSeats("seat-a", "seat-b", "seat-c");
    expect(notice()).toBeDefined();
    await act(async () => setWindowWidth(1600));
    expect(notice()).toBeUndefined();
  });

  it("closes on one fresh Escape without the App arbiter, leaving editable fields and held keys alone", async () => {
    openCompare(["seat-a", "seat-b"].map((id) => makeSubagent(id, "Done")));
    await act(async () =>
      root.render(
        <>
          <input aria-label="Outside field" />
          <CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />
        </>,
      ),
    );
    const press = (target: EventTarget, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        ...init,
      });
      act(() => void target.dispatchEvent(event));
      return event.defaultPrevented;
    };
    const field = container.querySelector<HTMLInputElement>('[aria-label="Outside field"]')!;
    act(() => field.focus());
    expect(press(field)).toBe(false);
    act(() => field.blur());
    expect(press(window, { repeat: true })).toBe(false);
    expect(useCockpitStore.getState().compareOpen).toBe(true);
    expect(press(window)).toBe(true);
    expect(useCockpitStore.getState().compareOpen).toBe(false);
  });

  it("labels a pinned scope and discloses missing seats", async () => {
    const subagents = ["pin-a", "pin-b"].map((id) => makeSubagent(id, "Done"));
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["pin-a", "pin-b", "pin-gone"] },
      pinnedCompareKeysByThreadId: { [THREAD_ID]: ["pin-a", "pin-b"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });
    await act(async () => root.render(<CouncilCompare threadId={THREAD_ID} />));
    const scope = container.querySelector<HTMLElement>("[data-compare-scope]")!;
    expect(scope.dataset.compareScope).toBe("pinned");
    expect(scope.textContent).toBe("Pinned · 2 seats · 1 missing");
  });

  it("relabels wave scope and stopped badges without a new fleet snapshot", async () => {
    const ids = SEAT_IDS.slice(0, 2);
    const seats = ids.map((id) => ({ ...makeSubagent(id, null), status: "cancelled" as const }));
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ids },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(seats),
      },
    });
    const readScope = () => container.querySelector("[data-compare-scope]")?.textContent;
    const badge = () => container.querySelector("[data-verdict-seat-key]")?.textContent;
    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    expect(readScope()).toBe("Wave 1 · 2 seats");
    expect(badge()).toContain("Stopped");
    try {
      await act(async () => setLanguage("sr-Cyrl"));
      expect(readScope()).toBe("Талас 1 · 2 места");
      expect(badge()).toContain("Заустављено");
    } finally {
      await act(async () => setLanguage("en"));
    }
    expect(badge()).toContain("Stopped");
  });
  it("switches UI copy live between English and Serbian Cyrillic while keeping digests and report content intact", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1000,
      configurable: true,
      writable: true,
    });
    const ids = SEAT_IDS.slice(0, 3);
    const efforts = ["xhigh", "persistent", "vendor-turbo"] as const;
    const subagents = ids.map((id, index) => {
      const base = makeSubagent(
        id,
        index === 0 ? "## Blockers\n- Guard queued draft." : seatMarkdown(id),
      );
      return {
        ...base,
        modelSelection: {
          ...base.modelSelection!,
          options: [{ id: "reasoningEffort", value: efforts[index]! }],
        },
      };
    });
    const items = subagents.map((agent, index) => ({
      ...makeTurnItem(agent),
      id: `sr-item-${index}`,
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
          : { verdict: "approve" as const },
    }));
    const getTurnItem = vi.fn((_threadId: string, itemId: string) =>
      Promise.resolve({
        item: items.find((item) => item.id === itemId)!,
        ...(itemId === "sr-item-0"
          ? {
              structuredResult: {
                status: "accepted" as const,
                sourceRunId: "run-sr",
                value: {
                  verdict: "block",
                  findings: [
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
            }
          : {}),
      }),
    );

    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: [...ids, "seat-gone"] },
      pinnedCompareKeysByThreadId: { [THREAD_ID]: [...ids] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: { ...makeRoundProjection(subagents), turnItems: items },
      },
    });

    try {
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
      );
      // Trigger the column-limit notice so we verify live re-translation of notice copy too.
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-verdict-seat-key="seat-3"]')!.click(),
      );
      expect(container.querySelector('[role="status"]')?.textContent).toContain(
        "Showing 2 of 3: replaced oldest column",
      );
      expect(container.querySelector('[data-verdict-seat-key="seat-1"]')?.textContent).toContain(
        "gpt-6.2-astra · xhigh",
      );
      expect(container.querySelector('[data-verdict-seat-key="seat-2"]')?.textContent).toContain(
        "gpt-6.2-astra · persistent",
      );
      expect(container.querySelector('[data-verdict-seat-key="seat-3"]')?.textContent).toContain(
        "gpt-6.2-astra · vendor-turbo",
      );

      await act(async () => setLanguage("sr-Cyrl"));
      expect(container.querySelector("h2")?.textContent).toBe("Поређење већа");
      expect(container.querySelector("[data-compare-scope]")?.textContent).toBe(
        "Закачено · 3 места · 1 недостаје",
      );
      expect(container.querySelector('[role="status"]')?.textContent).toContain(
        "Приказано 2 од 3: замењена најстарија колона",
      );
      expect(container.querySelector('[data-verdict-seat-key="seat-1"]')?.textContent).toContain(
        "БЛОКИРАЈ",
      );
      expect(container.querySelector('[data-verdict-seat-key="seat-1"]')?.textContent).toContain(
        "Б:1 К:1 с:1",
      );
      expect(container.querySelector('[data-verdict-seat-key="seat-1"]')?.textContent).toContain(
        "gpt-6.2-astra · Врло високо",
      );
      expect(container.querySelector('[data-verdict-seat-key="seat-2"]')?.textContent).toContain(
        "gpt-6.2-astra · Истрајно",
      );
      expect(container.querySelector('[data-verdict-seat-key="seat-3"]')?.textContent).toContain(
        "gpt-6.2-astra · vendor-turbo",
      );
      const seat1Col = container.querySelector('[data-compare-column-key="seat-1"]');
      if (seat1Col) {
        expect(seat1Col.textContent).toContain("gpt-6.2-astra · Врло високо");
        expect(seat1Col.textContent).toContain("Комплетан преглед");
        expect(seat1Col.textContent).toContain("Исправка: Preserve the queue.");
        expect(seat1Col.textContent).toContain("Draft lost on retry");
      }
      expect(findButtonByText(container, "Копирај резиме (4 места)")).toBeDefined();

      await act(async () => setLanguage("en"));
      expect(container.querySelector("h2")?.textContent).toBe("Council Compare");
      expect(container.querySelector("[data-compare-scope]")?.textContent).toBe(
        "Pinned · 3 seats · 1 missing",
      );
      expect(container.querySelector('[role="status"]')?.textContent).toContain(
        "Showing 2 of 3: replaced oldest column",
      );
      expect(container.querySelector('[data-verdict-seat-key="seat-1"]')?.textContent).toContain(
        "gpt-6.2-astra · xhigh",
      );
      expect(container.querySelector('[data-verdict-seat-key="seat-2"]')?.textContent).toContain(
        "gpt-6.2-astra · persistent",
      );

      await act(async () => setLanguage("sr-Cyrl"));
      const digest = await copyWholeRoundDigest(container, "Копирај резиме (4 места)");
      expect(digest).toContain("## Council Compare Digest");
      expect(digest).toContain("**Coverage:** 4 seats");
      expect(digest).toContain("Codex · gpt-6.2-astra · (xhigh)");
      expect(digest).toContain("Codex · gpt-6.2-astra · (persistent)");
      expect(digest).toContain("Draft lost on retry (send.ts:42) · Fix: Preserve the queue.");
      expect(digest).toContain("seat-gone (not found)");
    } finally {
      await act(async () => setLanguage("en"));
    }
  });
});

describe("CouncilCompare seats, headings, and overlaps", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  it("CouncilCompare renders 6-seat Verdict Strip with parsed verdicts, switches seats with 0 extra WS calls, sync-scrolls headings to Blockers, and inserts structured digest into Composer", async () => {
    const getTurnItem = vi.fn();
    const inspectSubagent = vi.fn();

    const seatSpecs: ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly driver: string;
      readonly model: string;
      readonly markdown: string;
    }> = [
      {
        id: "seat-1",
        title: "Codex Security",
        driver: "codex",
        model: "gpt-6.2-astra",
        markdown: [
          "## Verdict",
          "BLOCK",
          "",
          "## Blockers",
          "- Missing token signature check on webhook endpoint",
          "- Unbounded payload allocation in decoder",
          "",
          "## Majors",
          "- Missing retry jitter",
          "",
          "## Summary",
          "Fix signature verification before merge.",
        ].join("\n"),
      },
      {
        id: "seat-2",
        title: "Claude Architecture",
        driver: "claudeAgent",
        model: "opus-5.5",
        markdown: [
          "## Verdict",
          "APPROVE",
          "",
          "## Blockers",
          "None",
          "",
          "## Minors",
          "- Rename helper for clarity",
          "",
          "## Summary",
          "Clean separation of concerns.",
        ].join("\n"),
      },
      {
        id: "seat-3",
        title: "Gemini Perf",
        driver: "antigravity",
        model: "gemini-3-pro",
        markdown: [
          "## Verdict",
          "CHANGES REQUESTED",
          "",
          "## Blockers",
          "None",
          "",
          "## Majors",
          "- Avoid O(n^2) sort inside render loop",
          "",
          "## Summary",
          "Memoize wave grouping.",
        ].join("\n"),
      },
      {
        id: "seat-4",
        title: "GLM Contracts",
        driver: "glm",
        model: "glm-5",
        markdown: [
          "## Verdict",
          "APPROVE",
          "",
          "## Blockers",
          "None",
          "",
          "## Summary",
          "Wire schemas match cleanly.",
        ].join("\n"),
      },
      {
        id: "seat-5",
        title: "Codex Tests",
        driver: "codex",
        model: "gpt-6.1-sol",
        markdown: [
          "## Verdict",
          "BLOCK",
          "",
          "## Blockers",
          "- Flaky timer cleanup in unit suite",
          "",
          "## Summary",
          "Stabilize fake timer teardown.",
        ].join("\n"),
      },
      {
        id: "seat-6",
        title: "Claude UX",
        driver: "claudeAgent",
        model: "sonnet-5",
        markdown: [
          "## Verdict",
          "APPROVE",
          "",
          "## Blockers",
          "None",
          "",
          "## Summary",
          "Typography and density are crisp.",
        ].join("\n"),
      },
    ];

    const subagents = seatSpecs.map((seat, idx) =>
      makeSubagentRecord({
        id: seat.id,
        threadId: "thread-council",
        driver: seat.driver,
        providerInstanceId: seat.driver,
        title: seat.title,
        model: seat.model,
        result: seat.markdown,
        startedAt: new Date(FIXTURE_T0_MS + idx * 1_000).toISOString(),
        updatedAt: new Date(FIXTURE_T0_MS + 10_000 + idx * 1_000).toISOString(),
        completedAt: new Date(FIXTURE_T0_MS + 10_000 + idx * 1_000).toISOString(),
      }),
    );

    const summaries = seatSpecs.map((seat, idx) =>
      makeSubagentSummary({
        key: seat.id,
        subagentId: seat.id,
        threadId: "thread-council",
        driver: seat.driver,
        providerInstanceId: seat.driver,
        title: seat.title,
        model: seat.model,
        waveId: "run-2:wave-0",
        startedAtMs: FIXTURE_T0_MS + idx * 1_000,
        updatedAtMs: FIXTURE_T0_MS + 10_000 + idx * 1_000,
        completedAtMs: FIXTURE_T0_MS + 10_000 + idx * 1_000,
      }),
    );

    useCockpitStore.setState({
      activeThreadId: "thread-council",
      compareOpen: true,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-council",
        projection: makeCodexProjection("thread-council", { subagents }),
      },
      threadSubagentsByThreadId: {
        "thread-council": {
          entries: summaries,
          nextCursor: null,
          loading: false,
          loaded: true,
        },
      },
      getTurnItem,
      inspectSubagent,
    });

    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
      writable: true,
    });
    act(() => {
      root.render(<CouncilCompare threadId="thread-council" defaultViewMode="columns" />);
    });
    await flushMarkdownRender();

    // All 6 seats rendered in the pinned Verdict Strip with SVG provider icons & parsed verdicts.
    const stripSeats = Array.from(container.querySelectorAll("button[data-verdict-seat-key]"));
    expect(stripSeats).toHaveLength(6);
    expect(container.querySelector('[data-provider-icon="codex"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-icon="claude"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-icon="gemini"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-icon="glm"]')).not.toBeNull();
    expect(container.textContent).not.toMatch(/[◆▲●■]/u);
    expect(stripSeats[0]?.textContent).toContain("BLOCK");
    expect(stripSeats[0]?.textContent).toContain("B:2 M:1 m:0");
    expect(stripSeats[1]?.textContent).toContain("APPROVE");
    expect(stripSeats[1]?.textContent).toContain("B:0 M:0 m:1");
    expect(stripSeats[2]?.textContent).toContain("CHANGES REQUESTED");

    // Click through seats 3 and 5 -> caps open columns at 3, shows replacement feedback, and makes 0 WS calls.
    act(() => {
      (stripSeats[2] as HTMLButtonElement).click();
    });
    expect(container.querySelectorAll("article[data-compare-column-key]")).toHaveLength(3);

    act(() => {
      (stripSeats[4] as HTMLButtonElement).click();
    });
    const openColumnKeys = Array.from(
      container.querySelectorAll("article[data-compare-column-key]"),
    ).map((el) => el.getAttribute("data-compare-column-key"));
    expect(openColumnKeys).toEqual(["seat-2", "seat-3", "seat-5"]);
    const limitNotice = container.querySelector('[role="status"]');
    expect(limitNotice?.textContent).toContain("Showing 3 of 6: replaced oldest column");
    expect(limitNotice?.textContent).toContain("Codex Security");
    expect(getTurnItem).not.toHaveBeenCalled();
    expect(inspectSubagent).not.toHaveBeenCalled();
    await flushMarkdownRender();

    // Heading Section-Sync: clicking "Blockers" updates EVERY open column's scrollTop directly without scrollIntoView leaks.
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    const scrollContainers = Array.from(
      container.querySelectorAll<HTMLDivElement>("[data-compare-scroll-key]"),
    );
    expect(scrollContainers).toHaveLength(3);
    for (const [idx, scrollEl] of scrollContainers.entries()) {
      scrollEl.getBoundingClientRect = () =>
        ({
          top: 100,
          bottom: 500,
          left: 0,
          right: 400,
          width: 400,
          height: 400,
          x: 0,
          y: 100,
          toJSON: () => ({}),
        }) as DOMRect;
      const blockersH2 = Array.from(scrollEl.querySelectorAll("h2")).find(
        (h) => (h.textContent ?? "").trim() === "Blockers",
      );
      expect(blockersH2).toBeDefined();
      blockersH2!.getBoundingClientRect = () =>
        ({
          top: 320 + idx * 40,
          bottom: 344 + idx * 40,
          left: 0,
          right: 400,
          width: 400,
          height: 24,
          x: 0,
          y: 320 + idx * 40,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    const syncBar = container.querySelector('[aria-label="Heading section sync"]');
    expect(syncBar).not.toBeNull();
    const blockersSyncButton = fixtureFindButtonByText(syncBar!, "Blockers");
    expect(blockersSyncButton).toBeDefined();

    act(() => {
      blockersSyncButton!.click();
    });
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    expect(scrollContainers.map((el) => el.scrollTop)).toEqual([220, 260, 300]);

    // Copy Digest covers the whole round (not just the 3 visible columns), with zero Insert Digest chrome.
    expect(fixtureFindButtonByText(container, "Insert Digest")).toBeUndefined();
    const digest = await copyWholeRoundDigest(container, "Copy Digest (6 seats)");
    expect(digest).toContain("## Council Compare Digest");
    expect(digest).toContain("| Claude Architecture |");
    expect(digest).toContain("| Gemini Perf |");
    expect(digest).toContain("| Codex Tests |");
    expect(digest).toContain("Flaky timer cleanup in unit suite");
    expect(digest).toContain("| Codex Security |");
    expect(digest).toContain("| GLM Contracts |");
    expect(digest).toContain("| Claude UX |");
    expect(digest).toContain("**Coverage:** 6 seats · 6 full reports");
    expect(getTurnItem).not.toHaveBeenCalled();
    expect(inspectSubagent).not.toHaveBeenCalled();
  });

  it("CouncilCompare navigates exact duplicate heading occurrences and retries failed getTurnItem hydration on reconnect without aborting on telemetry ticks", async () => {
    let resolveSecondAttempt: ((value: unknown) => void) | null = null;
    const getTurnItem = vi
      .fn()
      .mockRejectedValueOnce(new Error("WebSocket disconnected"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondAttempt = resolve;
          }),
      );

    const dupMarkdown = [
      "## Verdict",
      "CHANGES REQUESTED",
      "",
      "## Check `foo_bar`",
      "First occurrence notes",
      "",
      "## Check `foo_bar`",
      "Second occurrence notes",
    ].join("\n");

    const subTurnItem = {
      id: "turn-item-sub-hydrate",
      type: "subagent" as const,
      threadId: "thread-retry",
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: "Hydrated Reviewer",
      startedAt: FIXTURE_T0,
      completedAt: FIXTURE_T0,
      updatedAt: FIXTURE_T0,
      subagentId: "sub-hydrate",
      childThreadId: null,
      origin: "app_owned" as const,
      providerInstanceId: "codex",
      driver: "codex",
      prompt: "Audit changes",
      progress: "Completed audit",
      result: null,
      resultOmitted: true as const,
    };

    useCockpitStore.setState({
      activeThreadId: "thread-retry",
      connectionState: "reconnecting",
      compareOpen: true,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-retry",
        projection: makeCodexProjection("thread-retry", {
          turnItems: [subTurnItem],
          visibleTurnItems: [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: "thread-retry",
              sourceItemId: subTurnItem.id,
              item: subTurnItem,
            },
          ],
        }),
      },
      getTurnItem,
    });

    await act(async () => {
      root.render(<CouncilCompare threadId="thread-retry" defaultViewMode="columns" />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getTurnItem).toHaveBeenCalledTimes(1);

    // Reconnecting transitions connectionState to "connected" -> retries failed getTurnItem.
    await act(async () => {
      useCockpitStore.setState({ connectionState: "connected" });
      await Promise.resolve();
    });
    expect(getTurnItem).toHaveBeenCalledTimes(2);
    expect(resolveSecondAttempt).not.toBeNull();

    // An unrelated telemetry tick arrives mid-flight -> MUST NOT cancel the in-flight hydration!
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          "unrelated-sub": makeFleetTelemetry({
            key: "unrelated-sub",
            subagentId: "unrelated-sub",
            owningThreadId: "thread-other",
            updatedAtMs: FIXTURE_T0_MS + 99_000,
          }),
        },
      });
    });

    await act(async () => {
      resolveSecondAttempt!({
        item: { ...subTurnItem, result: dupMarkdown, resultOmitted: false },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMarkdownRender();

    expect(container.textContent).toContain("Second occurrence notes");

    // Tucked Outline toggle expands per-column headings; clicking the SECOND duplicate `Check foo_bar` scrolls container scrollTop to the SECOND <h2>, not the first.
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    const column = container.querySelector('article[data-compare-column-key="sub-hydrate"]')!;
    const scrollContainer = column.querySelector<HTMLDivElement>("[data-compare-scroll-key]")!;
    scrollContainer.getBoundingClientRect = () =>
      ({
        top: 50,
        bottom: 450,
        left: 0,
        right: 400,
        width: 400,
        height: 400,
        x: 0,
        y: 50,
        toJSON: () => ({}),
      }) as DOMRect;
    const h2Nodes = Array.from(column.querySelectorAll("h2")).filter((el) =>
      (el.textContent ?? "").includes("Check"),
    );
    expect(h2Nodes).toHaveLength(2);
    h2Nodes[0]!.getBoundingClientRect = () =>
      ({
        top: 150,
        bottom: 174,
        left: 0,
        right: 400,
        width: 400,
        height: 24,
        x: 0,
        y: 150,
        toJSON: () => ({}),
      }) as DOMRect;
    h2Nodes[1]!.getBoundingClientRect = () =>
      ({
        top: 410,
        bottom: 434,
        left: 0,
        right: 400,
        width: 400,
        height: 24,
        x: 0,
        y: 410,
        toJSON: () => ({}),
      }) as DOMRect;

    const outlineToggleBtn = fixtureFindButtonByText(column, "Outline (");
    expect(outlineToggleBtn).toBeDefined();
    expect(outlineToggleBtn?.getAttribute("aria-expanded")).toBe("false");
    act(() => {
      outlineToggleBtn!.click();
    });

    const outlineButtons = Array.from(
      column.querySelectorAll("[data-compare-column-outline] button"),
    ).filter((btn) => (btn.textContent ?? "").includes("Check"));
    expect(outlineButtons).toHaveLength(2);

    act(() => {
      (outlineButtons[1] as HTMLButtonElement).click();
    });
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    expect(scrollContainer.scrollTop).toBe(360);
  });

  it("resolveCompareCandidateKeys unifies 0, 1, and 2+ pins across FleetRail and CouncilCompare, deduplicates Fleet card summary == title, and Copy Digest covers the whole round", async () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "seat-a": makeFleetTelemetry({
        key: "seat-a",
        subagentId: "seat-a",
        owningThreadId: "thread-u",
        waveId: "run-2:wave-0",
        title: "Seat Alpha",
        currentActivityLabel: "Seat Alpha",
        latestSnippet: "Seat Alpha",
        providerDriver: "codex",
        providerInstanceId: "codex",
        phase: "completed",
        startedAtMs: FIXTURE_T0_MS + 10_000,
        completedAtMs: FIXTURE_T0_MS + 20_000,
      }),
      "seat-b": makeFleetTelemetry({
        key: "seat-b",
        subagentId: "seat-b",
        owningThreadId: "thread-u",
        waveId: "run-2:wave-0",
        title: "Seat Beta",
        currentActivityLabel: "Diffing schema",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        phase: "completed",
        startedAtMs: FIXTURE_T0_MS + 11_000,
        completedAtMs: FIXTURE_T0_MS + 21_000,
      }),
      "seat-c": makeFleetTelemetry({
        key: "seat-c",
        subagentId: "seat-c",
        owningThreadId: "thread-u",
        waveId: "run-2:wave-0",
        title: "Seat Gamma",
        currentActivityLabel: "Reviewing styles",
        providerDriver: "antigravity",
        providerInstanceId: "antigravity",
        phase: "completed",
        startedAtMs: FIXTURE_T0_MS + 12_000,
        completedAtMs: FIXTURE_T0_MS + 22_000,
      }),
    };

    const agents = selectFleetAgentsForThread({
      threadId: "thread-u",
      telemetryByKey,
      summaries: [],
      projection: null,
    });

    // 0 pins -> full wave in order.
    expect(resolveCompareCandidateKeys(agents, [])).toEqual(["seat-a", "seat-b", "seat-c"]);
    // 1 pin -> pinned seat first, followed by remaining wave peers (never a 1-column dead end).
    expect(resolveCompareCandidateKeys(agents, ["seat-c"])).toEqual(["seat-c", "seat-a", "seat-b"]);
    // 2+ pins -> exact valid pinned seats in pin order, ignoring stale keys.
    expect(resolveCompareCandidateKeys(agents, ["stale-key", "seat-c", "seat-a"])).toEqual([
      "seat-c",
      "seat-a",
    ]);

    const subagents = [
      makeSubagentRecord({
        id: "seat-a",
        threadId: "thread-u",
        title: "Seat Alpha",
        driver: "codex",
        providerInstanceId: "codex",
        result: "## Verdict\nAPPROVE\n\n## Summary\nAlpha looks good.",
      }),
      makeSubagentRecord({
        id: "seat-b",
        threadId: "thread-u",
        title: "Seat Beta",
        driver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        result: "## Verdict\nBLOCK\n\n## Blockers\n- Beta blocker item",
      }),
      makeSubagentRecord({
        id: "seat-c",
        threadId: "thread-u",
        title: "Seat Gamma",
        driver: "antigravity",
        providerInstanceId: "antigravity",
        result: "## Verdict\nCHANGES REQUESTED\n\n## Majors\n- Gamma major item",
      }),
    ];

    useCockpitStore.setState({
      activeThreadId: "thread-u",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-u",
        projection: makeCodexProjection("thread-u", { subagents }),
      },
      subagentTelemetryByKey: telemetryByKey,
      pinnedCompareKeysByThreadId: { "thread-u": ["seat-c"] },
    });

    // FleetRail: deduplicates summary equal to title, labels Compare as "Compare wave" for 1 pin, and opens Compare without clobbering pins.
    act(() => {
      root.render(<FleetRail threadId="thread-u" />);
    });
    const alphaCard = container.querySelector('[data-fleet-agent-key="seat-a"]')!;
    const alphaMatches = (alphaCard.textContent ?? "").match(/Seat Alpha/gu) ?? [];
    expect(alphaMatches).toHaveLength(1);
    const compareWaveBtn = container.querySelector<HTMLButtonElement>(
      '[data-fleet-focus="compare"]',
    );
    expect(compareWaveBtn?.getAttribute("aria-label")).toBe("Compare wave (Ctrl+3)");
    act(() => {
      compareWaveBtn!.click();
    });
    expect(useCockpitStore.getState().compareOpen).toBe(true);
    expect(useCockpitStore.getState().pinnedCompareKeysByThreadId["thread-u"]).toEqual(["seat-c"]);

    // With 2 pins, FleetRail labels Compare as "Compare pinned (2)".
    act(() => {
      useCockpitStore.getState().togglePinForCompare("thread-u", "seat-a");
    });
    expect(compareWaveBtn?.getAttribute("aria-label")).toBe("Compare pinned (2) (Ctrl+3)");

    // Reset to 1 pin and mount CouncilCompare -> Seat Gamma is opened FIRST alongside Seat Alpha (2 visible columns).
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    Object.defineProperty(window, "innerWidth", {
      value: 900,
      configurable: true,
      writable: true,
    });
    act(() => {
      useCockpitStore.setState({
        pinnedCompareKeysByThreadId: { "thread-u": ["seat-c"] },
        compareOpen: true,
      });
      root.render(<CouncilCompare threadId="thread-u" defaultViewMode="columns" />);
    });
    await flushMarkdownRender();

    const visibleKeys = Array.from(
      container.querySelectorAll("article[data-compare-column-key]"),
    ).map((el) => el.getAttribute("data-compare-column-key"));
    expect(visibleKeys).toEqual(["seat-c", "seat-a"]);

    const copyBtn = fixtureFindButtonByText(container, "Copy Digest (3 seats)");
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedMarkdown = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copiedMarkdown).toContain("| Seat Gamma |");
    expect(copiedMarkdown).toContain("| Seat Alpha |");
    expect(copiedMarkdown).toContain("| Seat Beta |");

    // Quarter-tile Nav Rail button in Compare header opens nav overlay.
    const compareNavBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open navigation rail (Ctrl+F)"]',
    );
    expect(compareNavBtn).not.toBeNull();
    act(() => {
      compareNavBtn!.click();
    });
    expect(useCockpitStore.getState().navOverlayOpen).toBe(true);
  });

  it("CouncilCompare uses ephemeral wave compare seats without clobbering pins, caps to 1 column under 780px, hides B:M:m on non-review councils, and opens Inspector via Inspect", async () => {
    const inspectSubagent = vi.fn();

    const subagents = [
      makeSubagentRecord({
        id: "w1-a",
        threadId: "thread-ephemeral",
        title: "Research Alpha",
        result: "## Overview\nAlpha findings.\n\n## Risks\nRisk note A.",
      }),
      makeSubagentRecord({
        id: "w1-b",
        threadId: "thread-ephemeral",
        title: "Research Beta",
        result: "## Overview\nBeta findings.",
      }),
      makeSubagentRecord({
        id: "w2-a",
        threadId: "thread-ephemeral",
        title: "Pinned Seat",
        result: "## Overview\nPinned note.",
      }),
    ];

    useCockpitStore.setState({
      activeThreadId: "thread-ephemeral",
      pinnedCompareKeysByThreadId: { "thread-ephemeral": ["w2-a"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-ephemeral",
        projection: makeCodexProjection("thread-ephemeral", { subagents }),
      },
      inspectSubagent,
    });

    // openCompareWithKeys populates ephemeral compareSeatKeysByThreadId while keeping pins intact!
    act(() => {
      useCockpitStore.getState().openCompareWithKeys("thread-ephemeral", ["w1-a", "w1-b"]);
    });
    expect(useCockpitStore.getState().pinnedCompareKeysByThreadId["thread-ephemeral"]).toEqual([
      "w2-a",
    ]);

    Object.defineProperty(window, "innerWidth", {
      value: 960,
      configurable: true,
      writable: true,
    });
    act(() => {
      root.render(<CouncilCompare threadId="thread-ephemeral" defaultViewMode="columns" />);
    });
    await flushMarkdownRender();

    // Displays ephemeral wave seats (w1-a, w1-b), hides B:M:m on non-review seats, and shows partial Jump all coverage (1/2).
    const openCols = Array.from(container.querySelectorAll("article[data-compare-column-key]")).map(
      (el) => el.getAttribute("data-compare-column-key"),
    );
    expect(openCols).toEqual(["w1-a", "w1-b"]);
    expect(container.querySelector('[data-seat-severity-counts="true"]')).toBeNull();
    expect(container.querySelector('[aria-label="Heading section sync"]')?.textContent).toContain(
      "Risks (1/2)",
    );

    // Narrow < 780px caps to 1 full-height column and seat strip switches visible seat.
    act(() => {
      Object.defineProperty(window, "innerWidth", {
        value: 640,
        configurable: true,
        writable: true,
      });
      window.dispatchEvent(new Event("resize"));
    });
    expect(container.querySelector('[data-compare-max-columns="1"]')).not.toBeNull();
    expect(container.querySelectorAll("article[data-compare-column-key]")).toHaveLength(1);

    const betaSeatBtn = container.querySelector<HTMLButtonElement>(
      'button[data-verdict-seat-key="w1-b"]',
    )!;
    act(() => {
      betaSeatBtn.click();
    });
    expect(
      container
        .querySelector("article[data-compare-column-key]")
        ?.getAttribute("data-compare-column-key"),
    ).toBe("w1-b");

    // Inspect button opens child in Inspector and closes Compare.
    const inspectBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Inspect Research Beta"]',
    )!;
    act(() => {
      inspectBtn.click();
    });
    expect(useCockpitStore.getState().compareOpen).toBe(false);
    expect(inspectSubagent).toHaveBeenCalledWith(expect.objectContaining({ key: "w1-b" }));
  });

  it("CouncilCompare renders amber working-set overlap banner when visible seats edit the same file and hides it when overlap disappears", async () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "seat-a": makeFleetTelemetry({
        key: "seat-a",
        subagentId: "seat-a",
        owningThreadId: "thread-overlap",
        waveId: "run-1:wave-0",
        title: "Codex Auth",
        providerDriver: "codex",
        providerInstanceId: "codex",
        phase: "tool_running",
        workingSet: [
          { path: "src/auth.ts", op: "edit", at: FIXTURE_T0_MS + 1_000, source: "push" },
          { path: "src/shared.ts", op: "read", at: FIXTURE_T0_MS + 1_500, source: "push" },
        ],
        startedAtMs: FIXTURE_T0_MS,
        updatedAtMs: FIXTURE_T0_MS + 2_000,
      }),
      "seat-b": makeFleetTelemetry({
        key: "seat-b",
        subagentId: "seat-b",
        owningThreadId: "thread-overlap",
        waveId: "run-1:wave-0",
        title: "Claude Auth",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        phase: "tool_running",
        workingSet: [
          { path: "./src/auth.ts", op: "write", at: FIXTURE_T0_MS + 2_000, source: "push" },
          { path: "src/shared.ts", op: "write", at: FIXTURE_T0_MS + 2_500, source: "push" },
        ],
        startedAtMs: FIXTURE_T0_MS + 1_000,
        updatedAtMs: FIXTURE_T0_MS + 3_000,
      }),
      "seat-c": makeFleetTelemetry({
        key: "seat-c",
        subagentId: "seat-c",
        owningThreadId: "thread-overlap",
        waveId: "run-1:wave-0",
        title: "Gemini Docs",
        providerDriver: "antigravity",
        providerInstanceId: "antigravity",
        phase: "tool_running",
        workingSet: [{ path: "README.md", op: "edit", at: FIXTURE_T0_MS + 3_000, source: "push" }],
        startedAtMs: FIXTURE_T0_MS + 2_000,
        updatedAtMs: FIXTURE_T0_MS + 4_000,
      }),
    };

    useCockpitStore.setState({
      activeThreadId: "thread-overlap",
      compareOpen: true,
      subagentTelemetryByKey: telemetryByKey,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-overlap",
        projection: makeCodexProjection("thread-overlap"),
      },
    });

    Object.defineProperty(window, "innerWidth", {
      value: 1100,
      configurable: true,
      writable: true,
    });
    act(() => {
      root.render(<CouncilCompare threadId="thread-overlap" defaultViewMode="columns" />);
    });
    await flushMarkdownRender();

    const collisionBanner = container.querySelector('[data-compare-working-set-collisions="true"]');
    expect(collisionBanner).not.toBeNull();
    const authChip = collisionBanner?.querySelector('[data-compare-collision-path="src/auth.ts"]');
    expect(authChip?.textContent).toContain("src/auth.ts");
    expect(authChip?.textContent).toContain("Codex Auth");
    expect(authChip?.textContent).toContain("Claude Auth");
    expect(collisionBanner?.textContent).not.toContain("src/shared.ts");
    expect(collisionBanner?.textContent).not.toContain("README.md");

    // Track A scrollbar hardening classes on Compare strips & columns.
    expect(container.querySelector('[aria-label="Verdict strip"]')?.className).toContain(
      "overflow-y-hidden",
    );
    expect(container.querySelector("[data-compare-scroll-key]")?.className).toContain(
      "overflow-x-hidden",
    );

    // Hiding Claude Auth leaves only 1 visible editor on src/auth.ts -> banner disappears.
    const hideClaudeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hide Claude Auth column"]',
    )!;
    act(() => {
      hideClaudeBtn.click();
    });
    expect(container.querySelector('[data-compare-working-set-collisions="true"]')).toBeNull();
  });

  it("detects completed-seat working-set overlaps in CouncilCompare, aligns skipped-step counts in LiveChildInspector, and routes DelegationWaveCard Review for W3 shell-only secret actions to NeedsYouTray", async () => {
    const requestFocusNeedsYou = vi.fn();
    const inspectSubagent = vi.fn();
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "done-a": makeFleetTelemetry({
        key: "done-a",
        subagentId: "done-a",
        owningThreadId: "thread-council-done",
        childThreadId: "done-a",
        waveId: "run-1:wave-0",
        title: "Seat One",
        phase: "completed",
        workingSet: [
          { path: "src/shared.ts", op: "edit", at: FIXTURE_T0_MS + 1_000, source: "push" },
        ],
        startedAtMs: FIXTURE_T0_MS,
        updatedAtMs: FIXTURE_T0_MS + 2_000,
        completedAtMs: FIXTURE_T0_MS + 2_000,
      }),
      "done-b": makeFleetTelemetry({
        key: "done-b",
        subagentId: "done-b",
        owningThreadId: "thread-council-done",
        childThreadId: "done-b",
        waveId: "run-1:wave-0",
        title: "Seat Two",
        phase: "completed",
        workingSet: [
          { path: "src/shared.ts", op: "write", at: FIXTURE_T0_MS + 1_500, source: "push" },
        ],
        startedAtMs: FIXTURE_T0_MS + 500,
        updatedAtMs: FIXTURE_T0_MS + 3_000,
        completedAtMs: FIXTURE_T0_MS + 3_000,
      }),
      "secret-child": makeFleetTelemetry({
        key: "secret-child",
        subagentId: "secret-child",
        owningThreadId: "thread-council-done",
        childThreadId: "secret-child",
        waveId: "run-2:wave-0",
        title: "Deployer",
        phase: "thinking",
        pendingActions: [],
        startedAtMs: FIXTURE_T0_MS + 4_000,
        updatedAtMs: FIXTURE_T0_MS + 5_000,
      }),
    };

    const shellThreadsById: Record<string, WireOrchestrationV2ThreadShell> = {
      "thread-council-done": makeChildShell("thread-council-done"),
      "secret-child": makeChildShell("secret-child", {
        lineage: {
          parentThreadId: "thread-council-done",
          relationshipToParent: "subagent",
          rootThreadId: "thread-council-done",
        },
        pendingRuntimeRequest: null,
        pendingOperatorActionCount: 1,
        pendingOperatorActions: [
          {
            id: "secret-item-1",
            kind: "secret",
            summary: "Enter API key",
            createdAt: FIXTURE_T0,
          },
        ],
      }),
    };

    const childPlanProjection = makeCodexProjection("done-a", {
      plans: [
        {
          id: "plan-skipped",
          kind: "todo_list",
          threadId: "done-a",
          runId: "run-child-1",
          nodeId: "node-1",
          status: "active",
          steps: [
            { id: "s1", text: "Step one", status: "completed" },
            { id: "s2", text: "Step two", status: "skipped" },
            { id: "s3", text: "Step three", status: "pending" },
          ],
        },
      ],
    });

    useCockpitStore.setState({
      activeThreadId: "thread-council-done",
      compareOpen: true,
      pinnedCompareKeysByThreadId: { "thread-council-done": ["done-a", "done-b"] },
      shell: {
        ...useCockpitStore.getState().shell,
        synchronized: true,
        threadsById: shellThreadsById,
      },
      subagentTelemetryByKey: telemetryByKey,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-council-done",
        projection: makeCodexProjection("thread-council-done"),
      },
      inspectedChild: {
        target: {
          key: "done-a",
          owningThreadId: "thread-council-done",
          subagentId: "done-a",
          childThreadId: "done-a",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "done-a",
          synchronized: true,
          projection: childPlanProjection,
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      requestFocusNeedsYou,
      inspectSubagent,
    });

    // 1. CouncilCompare shows working-set overlap banner even when both overlapping seats are completed.
    act(() => {
      root.render(<CouncilCompare threadId="thread-council-done" defaultViewMode="columns" />);
    });
    await flushMarkdownRender();
    const banner = container.querySelector('[data-compare-working-set-collisions="true"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("src/shared.ts");

    // 2. LiveChildInspector pinned plan counts skipped steps alongside completed (2/3).
    act(() => {
      root.render(<LiveChildInspector />);
    });
    expect(container.textContent).toContain("2/3");

    // 3. DelegationWaveCard Review button routes W3 shell-only secret request to NeedsYouTray (not inspectSubagent).
    const agents = selectFleetAgentsForThread({
      threadId: "thread-council-done",
      telemetryByKey,
      summaries: [],
      projection: null,
    });
    const secretWave = groupFleetAgentsByWave(agents, "all", shellThreadsById).find(
      (w) => w.waveId === "run-2:wave-0",
    )!;
    expect(secretWave.needsYouCount).toBe(1);
    act(() => {
      root.render(
        <DelegationWaveCard
          threadId="thread-council-done"
          wave={secretWave}
          fleetVisible={false}
        />,
      );
    });
    const reviewBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Review",
    );
    expect(reviewBtn).toBeDefined();
    act(() => {
      reviewBtn!.click();
    });
    expect(requestFocusNeedsYou).toHaveBeenCalledWith({
      childKey: "secret-child",
      requestId: "secret-item-1",
      sourceAction: { threadId: "secret-child", kind: "secret" },
    });
    expect(inspectSubagent).not.toHaveBeenCalled();
  });
});

describe("paused seats in compare and store dispatch", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  it("CouncilCompare shows paused seats as Paused with their partial summary, never Failed", () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
      writable: true,
    });
    useCockpitStore.setState({
      activeThreadId: PARENT_THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [PARENT_THREAD_ID]: ["p1", "done"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: PARENT_THREAD_ID,
        projection: makeParentProjection(),
      },
      subagentTelemetryByKey: {
        p1: makePausedTelemetry("p1", makePause()),
        done: makeSeatTelemetry("done"),
      },
    });
    act(() => {
      root.render(<CouncilCompare threadId={PARENT_THREAD_ID} defaultViewMode="columns" />);
    });
    const column = container.querySelector('article[data-compare-column-key="p1"]')!;
    expect(column).not.toBeNull();
    expect(column.textContent).toContain("Paused");
    expect(column.textContent).not.toContain("Failed");
    expect(column.querySelector('[data-compare-paused="true"]')?.textContent).toContain(
      "Audited 4 of 6 handlers",
    );
  });

  it("CouncilCompare shows a diff tape in seat headers whose worktree has changes", () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
      writable: true,
    });
    useCockpitStore.setState({
      activeThreadId: PARENT_THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [PARENT_THREAD_ID]: ["diffed", "clean"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: PARENT_THREAD_ID,
        projection: makeParentProjection({
          subagents: [
            makeSubagentRecord({
              id: "sub-diffed",
              threadId: PARENT_THREAD_ID,
              childThreadId: "diffed",
              workspace: {
                status: "ready",
                branch: "hobotnica/diffed",
                worktreePath: "/wt/diffed",
                baseCommitSha: "a".repeat(40),
                headCommitSha: "b".repeat(40),
                commitCount: 2,
                dirtyFileCount: 1,
                diffStat: " 3 files changed, 412 insertions(+), 88 deletions(-)",
              },
            }),
            makeSubagentRecord({
              id: "sub-clean",
              threadId: PARENT_THREAD_ID,
              childThreadId: "clean",
              workspace: { status: "unavailable", reason: "shared root" },
            }),
          ],
        }),
      },
      subagentTelemetryByKey: {
        diffed: makeSeatTelemetry("diffed"),
        clean: makeSeatTelemetry("clean"),
      },
    });
    act(() => {
      root.render(<CouncilCompare threadId={PARENT_THREAD_ID} defaultViewMode="columns" />);
    });
    const tape = container.querySelector(
      'article[data-compare-column-key="diffed"] [data-slot="diff-tape"]',
    );
    expect(tape).not.toBeNull();
    expect(tape?.getAttribute("aria-label")).toContain("412");
    expect(
      container.querySelector('article[data-compare-column-key="clean"] [data-slot="diff-tape"]'),
    ).toBeNull();
  });

  it("CouncilCompare shows Timed out copy for execution_timeout paused and cancelled seats", () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
      writable: true,
    });
    useCockpitStore.setState({
      activeThreadId: PARENT_THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [PARENT_THREAD_ID]: ["p1", "timed"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: PARENT_THREAD_ID,
        projection: makeParentProjection(),
      },
      subagentTelemetryByKey: {
        p1: {
          ...makePausedTelemetry(
            "p1",
            makePause({
              reason: "execution_timeout",
              partialSummary: "Completed 3 of 5 audits before timeout",
            }),
          ),
          executionTimeoutMs: 1_200_000,
        },
        timed: makeSeatTelemetry("timed", {
          phase: "interrupted",
          cancellationReason: "execution_timeout",
          executionTimeoutMs: 1_200_000,
        }),
      },
    });
    act(() => {
      root.render(<CouncilCompare threadId={PARENT_THREAD_ID} defaultViewMode="columns" />);
    });
    const partialColumn = container.querySelector('article[data-compare-column-key="p1"]')!;
    expect(
      partialColumn.querySelector('[data-compare-paused-reason="execution_timeout"]')?.textContent,
    ).toBe("Timed out (20m)");
    expect(partialColumn.querySelector('[data-compare-paused="true"]')?.textContent).toContain(
      "Completed 3 of 5 audits before timeout",
    );
    const timedColumn = container.querySelector('article[data-compare-column-key="timed"]')!;
    expect(timedColumn.textContent).toContain("Timed out");
    expect(timedColumn.textContent).not.toContain("Stopped");

    // When partialSummary is null, both header and body still surface the timeout reason.
    act(() => {
      useCockpitStore.setState((state) => ({
        subagentTelemetryByKey: {
          ...state.subagentTelemetryByKey,
          p1: {
            ...makePausedTelemetry(
              "p1",
              makePause({
                reason: "execution_timeout",
                partialSummary: null,
              }),
            ),
            executionTimeoutMs: 1_200_000,
          },
        },
      }));
    });
    const emptyPausedColumn = container.querySelector('article[data-compare-column-key="p1"]')!;
    expect(
      emptyPausedColumn.querySelector('[data-compare-paused-reason="execution_timeout"]')
        ?.textContent,
    ).toBe("Timed out (20m)");
    expect(emptyPausedColumn.querySelector('[data-compare-paused="true"]')?.textContent).toContain(
      "Paused · Timed out (20m)",
    );
  });

  it("resumeDelegatedTask dispatches thread.delegatedTask.resume on the parent thread", async () => {
    const dispatchCommandWithRetry = vi.fn().mockResolvedValue({ sequence: 1 });
    const store = createCockpitStore({
      createRpcClient: () => ({ dispatchCommandWithRetry }) as unknown as CockpitRpcClient,
    });
    await store.getState().resumeDelegatedTask(PARENT_THREAD_ID, "sub-p1", "child-run-1", "  ");
    await store
      .getState()
      .resumeDelegatedTask(PARENT_THREAD_ID, "sub-p1", "child-run-1", " go on ");
    expect(dispatchCommandWithRetry.mock.calls.map(([command]) => command)).toEqual([
      {
        type: "thread.delegatedTask.resume",
        commandId: expect.any(String),
        threadId: PARENT_THREAD_ID,
        taskId: "sub-p1",
        expectedSourceRunId: "child-run-1",
      },
      {
        type: "thread.delegatedTask.resume",
        commandId: expect.any(String),
        threadId: PARENT_THREAD_ID,
        taskId: "sub-p1",
        expectedSourceRunId: "child-run-1",
        prompt: "go on",
      },
    ]);
  });
});

describe("CouncilCompare cache, continuity, 40-seat blockers, and draft handoff preview", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  it("reuses unchanged reports across remounts, retires superseded results, and invalidates on auth reset", async () => {
    const id = "seat-cache-1";
    const subagentV1 = { ...makeSubagent(id, null), resultOmitted: true as const };
    const itemV1 = {
      ...makeTurnItem(subagentV1),
      id: "cache-item-1",
      status: "completed" as const,
      resultOmitted: true as const,
    };
    let reportBody = "## Verdict\nAPPROVE\n## Summary\nFirst cached report.";
    const { resultOmitted: _omitted, ...resolvedItemBase } = itemV1;
    const getTurnItem = vi.fn(() =>
      Promise.resolve({
        item: { ...resolvedItemBase, result: reportBody },
      }),
    );

    useCockpitStore.setState({
      authStatus: "authenticated",
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: [id] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: { ...makeRoundProjection([subagentV1]), turnItems: [itemV1] },
      },
    });

    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    expect(getTurnItem).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("First cached report.");

    // Unmount and remount unchanged -> cache hit, 0 extra getTurnItem calls.
    act(() => root.render(<div />));
    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    expect(getTurnItem).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("First cached report.");

    // Superseded result (updated completedAt) -> old cache retired, fresh report fetched.
    reportBody = "## Verdict\nBLOCK\n## Blockers\n- Superseded blocker.";
    const subagentV2 = {
      ...subagentV1,
      completedAt: "2026-11-27T10:05:00.000Z",
      updatedAt: "2026-11-27T10:05:00.000Z",
    };
    const itemV2 = {
      ...itemV1,
      completedAt: "2026-11-27T10:05:00.000Z",
      updatedAt: "2026-11-27T10:05:00.000Z",
    };
    await act(async () => {
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: { ...makeRoundProjection([subagentV2]), turnItems: [itemV2] },
        },
      }));
    });
    expect(getTurnItem).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Superseded blocker.");

    // Auth reset clears cache and forces fresh fetch after re-auth.
    act(() => root.render(<div />));
    act(() => useCockpitStore.setState({ authStatus: "unauthenticated" }));
    act(() => useCockpitStore.setState({ authStatus: "authenticated" }));
    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    expect(getTurnItem).toHaveBeenCalledTimes(3);
  });

  it("never lets a late report from a retired run replace more recent evidence in the cache", async () => {
    const id = "superseded";
    const projection = (updatedAt: string) => {
      const agent = {
        ...makeSubagent(id, null),
        resultOmitted: true as const,
        completedAt: updatedAt,
        updatedAt,
      };
      return {
        ...makeRoundProjection([agent]),
        turnItems: [
          {
            ...makeTurnItem(agent),
            status: "completed" as const,
            completedAt: updatedAt,
            updatedAt,
            resultOmitted: true as const,
          },
        ],
      };
    };
    const old = projection(T0);
    const fresh = projection(new Date(T0_MS + 25_000).toISOString());
    const oldRequest = Promise.withResolvers<{ item: WireOrchestrationV2SubagentTurnItem }>();
    const getTurnItem = vi
      .fn()
      .mockImplementationOnce(() => oldRequest.promise)
      .mockResolvedValueOnce({
        item: { ...fresh.turnItems[0], resultOmitted: false, result: "Current report" },
      })
      .mockResolvedValue({ item: null });
    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      authStatus: "authenticated",
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: [id] },
      activeThread: { ...createInitialActiveThreadState(), threadId: THREAD_ID, projection: old },
    });
    const review = <CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />;
    await act(async () => root.render(review));
    expect(getTurnItem).toHaveBeenCalledTimes(1);
    await act(async () =>
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, projection: fresh },
      })),
    );
    expect(container.textContent).toContain("Current report");
    const { resultOmitted: _, ...oldItem } = old.turnItems[0]!;
    await act(async () =>
      oldRequest.resolve({ item: { ...oldItem, result: "Late obsolete report" } }),
    );
    expect(container.textContent).not.toContain("Late obsolete report");
    act(() => root.render(<div />));
    await act(async () => root.render(review));
    expect(getTurnItem).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Current report");
  });

  it("defaults to Observatory, shares { seatKey, topicKey } across Observatory, Matrix, and Raw Columns heading jumps, and omits all draft/pick chrome", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
      writable: true,
    });
    const claudeReport = [
      "## Verdict",
      "BLOCK",
      "## Blockers",
      "### Auth token leak",
      "Refresh token is serialized into error logs.",
      "## Majors",
      "### Retry backoff",
      "Retries drop the root error.",
    ].join("\n");
    const codexReport = [
      "## Verdict",
      "APPROVE",
      "## Auth token leak",
      "Looks good, tokens are redacted.",
      "## Retry backoff",
      "Minor: add jitter to backoff.",
    ].join("\n");
    const subagents = [
      { ...makeSubagent("seat-claude", claudeReport), seatIndex: 0 },
      { ...makeSubagent("seat-codex", codexReport), seatIndex: 1 },
    ];
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      activeLens: "council",
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-claude", "seat-codex"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });

    const rectSpy = spyColumnRects({ headings: { "Retry backoff": 420 } });
    try {
      await act(async () => {
        root.render(<CouncilCompare threadId={THREAD_ID} />);
      });
      await act(async () => {
        await vi.dynamicImportSettled();
      });

      // Default mode is Observatory with zero Insert Digest / Synthesis / Draft Remediation chrome.
      expect(findButtonByText(container, "Observatory")?.getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelector('[data-council-observatory="true"]')).not.toBeNull();
      expect(container.textContent).not.toContain("Insert Digest");
      expect(container.textContent).not.toContain("SYNTHESIS BUFFER");
      expect(container.textContent).not.toContain("Draft remediation wave");
      expect(container.querySelector("[data-draft-handoff-preview]")).toBeNull();

      // Default focus is the lone blocker topic (Auth token leak), highlighted in Lone High-Criticality with Desk closed by default.
      expect(container.querySelector('[data-observatory-board="true"]')).not.toBeNull();
      expect(
        container.querySelector('[data-observatory-lone-card="auth token leak"]'),
      ).not.toBeNull();
      expect(container.querySelector('[data-council-reading-desk="true"]')).toBeNull();
      expect(container.querySelector("[data-council-hero-verdict]")?.textContent).toBe("HOLD");
      expect(container.querySelector("[data-council-consensus-badge]")?.textContent).toBe(
        "LONE BLOCKER",
      );

      // Click Retry backoff card in Observatory -> opens Reading Desk drawer and updates shared coordinate.
      const retryCardBtn = container.querySelector<HTMLButtonElement>(
        '[data-observatory-card="retry backoff"] .syn-obs-card-btn',
      )!;
      act(() => {
        retryCardBtn.click();
      });
      expect(container.querySelector("[data-desk-topic-key]")?.textContent).toBe("Retry backoff");

      // Switch to Matrix -> same topicKey ("retry backoff") remains selected!
      await act(async () => findButtonByText(container, "Matrix")!.click());
      expect(container.querySelector('[data-council-compact-matrix="true"]')).not.toBeNull();
      expect(
        container
          .querySelector('[data-matrix-row="retry backoff"]')
          ?.getAttribute("data-selected-row"),
      ).toBe("true");

      // Select Codex cell on Retry backoff in Matrix, then switch to Raw Columns -> jumps straight to Retry backoff heading!
      act(() => {
        container
          .querySelector<HTMLButtonElement>('[data-matrix-cell="retry backoff::seat-codex"]')!
          .click();
      });
      await act(async () => findButtonByText(container, "Raw Columns")!.click());
      await flushMarkdownRender();
      expect(findButtonByText(container, "Raw Columns")?.getAttribute("aria-pressed")).toBe("true");
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-codex"]')
          ?.scrollTop,
      ).toBe(420);
      expect(findButtonByText(container, "Insert Digest")).toBeUndefined();
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("renders R1 -> R2 progression bar across multiple waves, computes resolved/persistent/new deltas, and jumps to prior resolved topics", async () => {
    const r1A = {
      ...makeSubagent(
        "r1-a",
        "## Verdict\nBLOCK\n## Blockers\n### SQL injection\nInterpolated SQL.\n## Majors\n### Retry backoff\nSwallows error.",
      ),
      runId: "run-1",
      startedAt: new Date(T0_MS).toISOString(),
      completedAt: new Date(T0_MS + 1_000).toISOString(),
    };
    const r1B = {
      ...makeSubagent(
        "r1-b",
        "## Verdict\nAPPROVE\n## SQL injection\nLooks good.\n## Retry backoff\nLooks good.",
      ),
      runId: "run-1",
      startedAt: new Date(T0_MS + 100).toISOString(),
      completedAt: new Date(T0_MS + 1_100).toISOString(),
    };
    const r2A = {
      ...makeSubagent(
        "r2-a",
        "## Verdict\nBLOCK\n## Blockers\n### Auth token leak\nPlaintext token.\n## Majors\n### Retry backoff\nStill swallows error.",
      ),
      runId: "run-2",
      startedAt: new Date(T0_MS + 60_000).toISOString(),
      completedAt: new Date(T0_MS + 61_000).toISOString(),
    };
    const r2B = {
      ...makeSubagent(
        "r2-b",
        "## Verdict\nAPPROVE\n## Auth token leak\nLooks good.\n## Retry backoff\nLooks good.",
      ),
      runId: "run-2",
      startedAt: new Date(T0_MS + 60_100).toISOString(),
      completedAt: new Date(T0_MS + 61_100).toISOString(),
    };

    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      activeLens: "council",
      compareOpen: true,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection([r1A, r1B, r2A, r2B]),
      },
    });
    useCockpitStore.getState().openCompareWithKeys(THREAD_ID, ["r2-a", "r2-b"]);

    await act(async () => {
      root.render(<CouncilCompare threadId={THREAD_ID} />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // R2 is active with R1 -> R2 progression bar and 1 RESOLVED / 1 PERSISTENT / 1 NEW.
    const bar = container.querySelector('[data-council-rounds-bar="true"]')!;
    expect(bar).not.toBeNull();
    expect(bar.querySelector('[data-round-number="2"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[data-delta-kind="resolved"]')?.textContent).toBe("1 RESOLVED");
    expect(container.querySelector('[data-delta-kind="persistent"]')?.textContent).toBe(
      "1 PERSISTENT",
    );
    expect(container.querySelector('[data-delta-kind="new"]')?.textContent).toBe("1 NEW");

    // Clicking the resolved topic chip switches to R1 and focuses "SQL injection".
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-resolved-topic-key="sql injection"]')!
        .click();
    });
    expect(container.querySelector('[data-round-number="1"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(container.querySelector('[data-observatory-lone-card="sql injection"]')).not.toBeNull();
  });

  function spyColumnRects(offsets: {
    readonly headings?: Readonly<Record<string, number>> | undefined;
    readonly blockerFinding?: number | undefined;
  }) {
    const makeRect = (top: number, height: number, width = 400): DOMRect =>
      ({
        top,
        bottom: top + height,
        left: 0,
        right: width,
        width,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.hasAttribute("data-compare-scroll-key")) {
        return makeRect(100, 400);
      }
      const scrollTop = this.closest<HTMLElement>("[data-compare-scroll-key]")?.scrollTop ?? 0;
      if (
        offsets.blockerFinding !== undefined &&
        this.getAttribute("data-finding-priority") === "blocker"
      ) {
        return makeRect(100 + offsets.blockerFinding - scrollTop, 36);
      }
      if (/^H[1-4]$/u.test(this.tagName)) {
        const offset = offsets.headings?.[(this.textContent ?? "").trim()];
        if (offset !== undefined) {
          return makeRect(100 + offset - scrollTop, 24);
        }
      }
      return makeRect(0, 0, 0);
    });
  }

  it("reaches blockers 22, 31, and 38 directly via Next blocker in a 40-seat Raw Columns view and remembers columns/view across remounts", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1000,
      configurable: true,
      writable: true,
    });
    const longIntro = Array.from({ length: 12 }, (_, idx) => `Context paragraph ${idx + 1}.`).join(
      "\n\n",
    );
    const subagents = Array.from({ length: 40 }, (_, index) => {
      const num = index + 1;
      const isBlocker = num === 22 || num === 31 || num === 38;
      return {
        ...makeSubagent(
          `seat-${num}`,
          isBlocker
            ? `## Verdict\nBLOCK\n\n## Background\n${longIntro}\n\n## Blockers\n- Blocker at seat ${num}`
            : "## Verdict\nAPPROVE\n## Summary\nClean.",
        ),
        seatIndex: num,
        title: `Seat ${num} review`,
      };
    });
    const keys = subagents.map((s) => s.id);
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: keys },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });

    const rectSpy = spyColumnRects({ headings: { Blockers: 540 } });

    try {
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="matrix" />),
      );
      await act(async () => findButtonByText(container, "Raw Columns")!.click());
      await flushMarkdownRender();
      const marks = container.querySelector('[data-council-seat-marks="true"]')!;
      expect(marks.querySelectorAll("[data-mark-kind]")).toHaveLength(40);
      expect(marks.querySelectorAll('[data-mark-kind="blocking"]')).toHaveLength(3);

      const nextBlocker = container.querySelector<HTMLButtonElement>(
        '[data-council-next-blocker="true"]',
      )!;
      act(() => nextBlocker.click());
      await flushMarkdownRender();
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-22"]')?.scrollTop,
      ).toBe(540);

      act(() => nextBlocker.click());
      await flushMarkdownRender();
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-31"]')?.scrollTop,
      ).toBe(540);

      act(() => nextBlocker.click());
      await flushMarkdownRender();
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-38"]')?.scrollTop,
      ).toBe(540);

      // Unmount and remount -> remembers open column seat-38, its scrolled position, and Raw Columns view mode.
      act(() => root.render(<div />));
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="matrix" />),
      );
      await flushMarkdownRender();
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-38"]')?.scrollTop,
      ).toBe(540);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("queues blocker jumps over stale saved offsets and targets hydrated structured findings when present", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1000,
      configurable: true,
      writable: true,
    });
    const subagents = [
      makeSubagent("seat-1", "## Verdict\nAPPROVE\n## Summary\nClean 1."),
      makeSubagent("seat-2", "## Verdict\nAPPROVE\n## Summary\nClean 2."),
      makeSubagent(
        "seat-md",
        "## Verdict\nBLOCK\n\n## Intro\nLong narrative before blockers.\n\n## Blockers\n- Prose blocker finding",
      ),
      makeSubagent(
        "seat-struct",
        "## Verdict\nBLOCK\n\n## Intro\nLong narrative before prose blockers.\n\n## Blockers\n- Prose fallback",
      ),
    ];
    const structItem = {
      ...makeTurnItem(subagents[3]!),
      id: "item-struct",
      status: "completed" as const,
      completedAt: T0,
      result: subagents[3]!.result,
      structuredVerdict: {
        verdict: "block" as const,
        summary: "Structured blocker",
        blockersCount: 1,
        majorsCount: 1,
        minorsCount: 0,
      },
    };
    const structDeferred = Promise.withResolvers<{
      readonly item: WireOrchestrationV2SubagentTurnItem;
      readonly structuredResult: {
        readonly status: "accepted";
        readonly sourceRunId: string;
        readonly value: unknown;
      };
    }>();
    const getTurnItem = vi.fn().mockImplementation((_threadId: string, itemId: string) => {
      if (itemId === "item-struct") return structDeferred.promise;
      return Promise.resolve({ item: null });
    });

    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-1", "seat-2", "seat-md", "seat-struct"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: { ...makeRoundProjection(subagents), turnItems: [structItem] },
      },
    });

    const rectSpy = spyColumnRects({ headings: { Blockers: 560 }, blockerFinding: 85 });

    try {
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
      );
      await flushMarkdownRender();

      // Open seat-md, record a stale saved scroll offset (75), then replace open columns with seat-1 and seat-2.
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-verdict-seat-key="seat-2"]')!.click(),
      );
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-verdict-seat-key="seat-md"]')!.click(),
      );
      await flushMarkdownRender();
      const mdScrollBefore = container.querySelector<HTMLDivElement>(
        '[data-compare-scroll-key="seat-md"]',
      )!;
      act(() => {
        mdScrollBefore.scrollTop = 75;
        mdScrollBefore.dispatchEvent(new Event("scroll"));
      });
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-verdict-seat-key="seat-1"]')!.click(),
      );
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-verdict-seat-key="seat-2"]')!.click(),
      );
      expect(container.querySelector('[data-compare-column-key="seat-md"]')).toBeNull();
      expect(container.querySelector('[data-compare-column-key="seat-struct"]')).toBeNull();

      // Explicit blocker jump opens seat-md and scrolls to ## Blockers (560), overriding stale offset 75.
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-council-blocker-jump="seat-md"]')!
          .click(),
      );
      await flushMarkdownRender();
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-md"]')?.scrollTop,
      ).toBe(560);

      // Now jump to seat-struct while its detailed structured findings are still hydrating.
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-council-blocker-jump="seat-struct"]')!
          .click(),
      );
      expect(getTurnItem).toHaveBeenCalledWith(THREAD_ID, "item-struct");
      // While structured findings are pending, it does not jump prematurely to the prose heading.
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-struct"]')
          ?.scrollTop,
      ).toBe(0);

      await act(async () => {
        structDeferred.resolve({
          item: structItem,
          structuredResult: {
            status: "accepted",
            sourceRunId: "run-struct",
            value: {
              ...structItem.structuredVerdict,
              findings: [
                { priority: "major", issue: "Minor style drift" },
                {
                  priority: "blocker",
                  issue: "Token check skipped",
                  file: "auth.ts",
                  line: 18,
                  fix: "Verify signature before decode.",
                },
              ],
            },
          },
        });
        await Promise.resolve();
      });
      await flushMarkdownRender();

      // Once structured findings commit, the queued jump targets the structured blocker finding (85), not prose (560).
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-struct"]')
          ?.scrollTop,
      ).toBe(85);
      // Initial hydration completing must not emit a spurious report-changed notice.
      expect(container.querySelector('[data-council-change-notice="changed"]')).toBeNull();
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("keeps default open columns stable when a late projected blocking verdict arrives while reading", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1000,
      configurable: true,
      writable: true,
    });
    const getTurnItem = vi.fn().mockResolvedValue({ item: null });
    const initialSubagents = [
      makeSubagent("seat-1", "## Verdict\nAPPROVE\n\n## Details\nSeat 1 prose."),
      makeSubagent("seat-2", "## Verdict\nAPPROVE\n\n## Details\nSeat 2 prose."),
      makeSubagent("seat-3", "## Verdict\nAPPROVE\n\n## Details\nSeat 3 prose."),
      {
        ...makeSubagent("seat-4", null),
        status: "running" as const,
        completedAt: null,
      },
    ];
    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-1", "seat-2", "seat-3", "seat-4"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(initialSubagents),
      },
    });

    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    await flushMarkdownRender();

    const openColumns = () =>
      Array.from(container.querySelectorAll("article[data-compare-column-key]")).map((el) =>
        el.getAttribute("data-compare-column-key"),
      );
    expect(openColumns()).toEqual(["seat-1", "seat-2"]);

    // Read without toggling any seats: a late projected blocking verdict arrives for seat-4 (no getTurnItem fetch).
    const lateBlocker = {
      ...makeSubagent("seat-4", "## Verdict\nBLOCK\n\n## Blockers\n- Late projected auth bypass"),
      updatedAt: new Date(T0_MS + 15_000).toISOString(),
      completedAt: new Date(T0_MS + 15_000).toISOString(),
    };
    const lateBlockerItem = {
      ...makeTurnItem(lateBlocker),
      id: "item-seat-4",
      status: "completed" as const,
      completedAt: lateBlocker.completedAt,
      updatedAt: lateBlocker.updatedAt,
      result: lateBlocker.result,
      structuredVerdict: {
        verdict: "block" as const,
        summary: "Late projected auth bypass",
        blockersCount: 1,
        majorsCount: 0,
        minorsCount: 0,
      },
    };
    await act(async () => {
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: {
            ...makeRoundProjection([...initialSubagents.slice(0, 3), lateBlocker]),
            turnItems: [lateBlockerItem],
          },
        },
      }));
    });

    // Default columns stay open instead of evicting seat-2, while overview surfaces seat-4.
    expect(openColumns()).toEqual(["seat-1", "seat-2"]);
    expect(getTurnItem).not.toHaveBeenCalled();
    expect(container.querySelector('[data-overview-stat="blocking"]')?.textContent).toContain("1");
    const jumpBtn = container.querySelector<HTMLButtonElement>(
      '[data-council-blocker-jump="seat-4"]',
    );
    expect(jumpBtn).not.toBeNull();

    // Explicit jump changes columns to open seat-4.
    await act(async () => jumpBtn!.click());
    expect(openColumns()).toEqual(["seat-2", "seat-4"]);
  });

  it("restores focused real headings on remount and drops queued jumps on scope change", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1000,
      configurable: true,
      writable: true,
    });
    const deferredBlocker = Promise.withResolvers<{
      readonly item: WireOrchestrationV2SubagentTurnItem;
    }>();
    const subagents = [
      makeSubagent(
        "seat-a",
        "## Verdict\nAPPROVE\n\n## Intro\nLong intro.\n\n## Recommendations\n- Keep invariant",
      ),
      makeSubagent("seat-b", "## Verdict\nAPPROVE\n## Summary\nClean."),
      {
        ...makeSubagent("seat-c", null),
        resultOmitted: true as const,
      },
    ];
    const blockerItem = {
      ...makeTurnItem(subagents[2]!),
      id: "item-seat-c",
      status: "completed" as const,
      completedAt: T0,
      result: null,
      resultOmitted: true as const,
      structuredVerdict: {
        verdict: "block" as const,
        summary: "Deferred blocker",
        blockersCount: 1,
      },
    };
    const getTurnItem = vi.fn().mockImplementation((_threadId: string, itemId: string) => {
      if (itemId === "item-seat-c") return deferredBlocker.promise;
      return Promise.resolve({ item: null });
    });

    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-a", "seat-b"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: { ...makeRoundProjection(subagents), turnItems: [blockerItem] },
      },
    });

    const rectSpy = spyColumnRects({ headings: { Recommendations: 390, Blockers: 520 } });

    try {
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
      );
      await flushMarkdownRender();

      // Select an outline heading in seat-a without firing a manual scroll event.
      const seatACol = container.querySelector('article[data-compare-column-key="seat-a"]')!;
      act(() => fixtureFindButtonByText(seatACol, "Outline (")!.click());
      const recBtn = Array.from(
        seatACol.querySelectorAll<HTMLButtonElement>("[data-compare-column-outline] button"),
      ).find((btn) => (btn.textContent ?? "").trim() === "Recommendations")!;
      act(() => recBtn.click());
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-a"]')?.scrollTop,
      ).toBe(390);

      // Unmount and remount -> restores the focused heading offset (390).
      act(() => root.render(<div />));
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
      );
      await flushMarkdownRender();
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-a"]')?.scrollTop,
      ).toBe(390);

      // Switch to 3-seat scope, queue a blocker jump for seat-c while its report is pending,
      // then switch scope before hydration resolves -> queued jump is dropped and never scrolls another scope.
      await act(async () => {
        useCockpitStore.setState({
          compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-a", "seat-b", "seat-c"] },
        });
      });
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-council-blocker-jump="seat-c"]')!.click(),
      );
      await act(async () => {
        useCockpitStore.setState({
          compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-a", "seat-c"] },
        });
      });
      const { resultOmitted: _omitted, ...resolvedBlockerItem } = blockerItem;
      await act(async () => {
        deferredBlocker.resolve({
          item: {
            ...resolvedBlockerItem,
            result: "## Verdict\nBLOCK\n\n## Intro\nLong.\n\n## Blockers\n- Deferred finding",
          },
        });
        await Promise.resolve();
      });
      await flushMarkdownRender();
      // In the new scope ["seat-a", "seat-c"], seat-c was NOT explicitly jumped in this scope, so it remains at 0.
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-c"]')?.scrollTop,
      ).toBe(0);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("jumps from bucket:minor-risks to the seat's actual ## Risks heading using sourceHeadingKey", async () => {
    const subagents = [
      makeSubagent(
        "seat-risk",
        "## Verdict\nWARNING\n\n## Intro\nContext.\n\n## Risks\nConnection pool can starve under burst traffic.",
      ),
      makeSubagent("seat-ok", "## Verdict\nAPPROVE\n\n## Summary\nLooks good."),
    ];

    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-risk", "seat-ok"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });

    const rectSpy = spyColumnRects({ headings: { Risks: 420 } });
    try {
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="matrix" />),
      );
      await flushMarkdownRender();

      // Click the Minor & Risks cell for seat-risk, then jump to Raw report.
      const riskCell = container.querySelector<HTMLButtonElement>(
        '[data-matrix-cell="bucket:minor-risks::seat-risk"]',
      )!;
      expect(riskCell).not.toBeNull();
      await act(async () => riskCell.click());

      const rawReportBtn = container.querySelector<HTMLButtonElement>(
        '[data-raw-report-seat="seat-risk"]',
      )!;
      expect(rawReportBtn).not.toBeNull();
      await act(async () => rawReportBtn.click());
      await flushMarkdownRender();

      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-risk"]')?.scrollTop,
      ).toBe(420);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("counts unresolved comparison keys in coverage (2/3 REPORTED) and disallows FULL CONSENSUS", async () => {
    const subagents = [
      makeSubagent("seat-a", "## Verdict\nAPPROVE\n## Auth\nLooks good."),
      makeSubagent("seat-b", "## Verdict\nAPPROVE\n## Auth\nVerified."),
    ];

    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-a", "seat-b", "seat-missing"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });

    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="observatory" />),
    );
    await flushMarkdownRender();

    expect(container.querySelector('[data-council-hero-ratio="true"]')?.textContent).toContain(
      "2/3 REPORTED",
    );
    expect(container.querySelector("[data-council-consensus-badge]")?.textContent).not.toBe(
      "FULL CONSENSUS",
    );
    expect(container.querySelector("[data-council-consensus-badge]")?.textContent).toBe("MAJORITY");
  });

  it("hydrates previous-round structured-only reports when opening R2 cold without starving R2 and recomputes roundDelta", async () => {
    const r1Sub = {
      ...makeSubagent("r1-a", null),
      runId: "run-1",
      title: "R1 Reviewer",
      startedAt: "2026-11-27T09:00:00.000Z",
      updatedAt: "2026-11-27T09:01:00.000Z",
      completedAt: "2026-11-27T09:01:00.000Z",
      resultOmitted: true as const,
    };
    const r1SubOk = {
      ...makeSubagent("r1-b", "## Verdict\nAPPROVE\n## Auth token\nLooks good."),
      runId: "run-1",
      title: "R1 Approver",
      startedAt: "2026-11-27T09:00:01.000Z",
      updatedAt: "2026-11-27T09:01:01.000Z",
      completedAt: "2026-11-27T09:01:01.000Z",
    };
    const r2Sub = {
      ...makeSubagent("r2-a", null),
      runId: "run-2",
      title: "R2 Reviewer",
      startedAt: "2026-11-27T10:00:00.000Z",
      updatedAt: "2026-11-27T10:01:00.000Z",
      completedAt: "2026-11-27T10:01:00.000Z",
      resultOmitted: true as const,
    };
    const r2SubOk = {
      ...makeSubagent("r2-b", "## Verdict\nAPPROVE\n## Auth token\nLooks good."),
      runId: "run-2",
      title: "R2 Approver",
      startedAt: "2026-11-27T10:00:01.000Z",
      updatedAt: "2026-11-27T10:01:01.000Z",
      completedAt: "2026-11-27T10:01:01.000Z",
    };

    const r1Item: WireOrchestrationV2SubagentTurnItem = {
      ...makeTurnItem(r1Sub),
      id: "item-r1-a",
      status: "completed",
      completedAt: r1Sub.completedAt,
      result: null,
      resultOmitted: true,
    };
    const r2Item: WireOrchestrationV2SubagentTurnItem = {
      ...makeTurnItem(r2Sub),
      id: "item-r2-a",
      status: "completed",
      completedAt: r2Sub.completedAt,
      result: null,
      resultOmitted: true,
    };

    const r1Deferred = Promise.withResolvers<{
      readonly item: WireOrchestrationV2SubagentTurnItem;
      readonly structuredResult: {
        readonly status: "accepted";
        readonly sourceRunId: string;
        readonly value: unknown;
      };
    }>();
    const r2Deferred = Promise.withResolvers<{
      readonly item: WireOrchestrationV2SubagentTurnItem;
    }>();

    const calledIds: string[] = [];
    const getTurnItem = vi.fn().mockImplementation((_threadId: string, itemId: string) => {
      calledIds.push(itemId);
      if (itemId === "item-r2-a") return r2Deferred.promise;
      if (itemId === "item-r1-a") return r1Deferred.promise;
      return Promise.resolve({ item: null });
    });

    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["r2-a", "r2-b"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: {
          ...makeRoundProjection([r1Sub, r1SubOk, r2Sub, r2SubOk]),
          turnItems: [r1Item, r2Item],
        },
      },
    });

    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="observatory" />),
    );
    await flushMarkdownRender();

    // Current-round seat item-r2-a is queued BEFORE previous-round seat item-r1-a.
    expect(calledIds[0]).toBe("item-r2-a");
    expect(calledIds).toContain("item-r1-a");

    // Resolve R2 first -> while R1 is still loading, nothing can be called NEW yet.
    const { resultOmitted: _r2Omitted, ...r2Base } = r2Item;
    await act(async () => {
      r2Deferred.resolve({
        item: {
          ...r2Base,
          result: "## Verdict\nBLOCK\n## Blockers\n### Auth token\nRefresh token leaked in logs.",
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-delta-kind="new"]')?.textContent).toBe("0 NEW");

    // Resolve R1 structured-only finding -> roundDelta recomputes and reclassifies as 1 PERSISTENT, 0 NEW!
    const { resultOmitted: _r1Omitted, ...r1Base } = r1Item;
    await act(async () => {
      r1Deferred.resolve({
        item: { ...r1Base, result: null },
        structuredResult: {
          status: "accepted",
          sourceRunId: "run-1",
          value: {
            verdict: "block",
            summary: "Token leak in R1",
            findings: [
              {
                priority: "blocker",
                topic: "Auth token",
                issue: "Refresh token leaked in logs.",
              },
            ],
          },
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-delta-kind="persistent"]')?.textContent).toBe(
      "1 PERSISTENT",
    );
    expect(container.querySelector('[data-delta-kind="new"]')?.textContent).toBe("0 NEW");
  });

  it("syncs both seatKey and topicKey when jumping via Columns outline or blocker controls before switching back to Matrix", async () => {
    const subagents = [
      makeSubagent(
        "seat-a",
        [
          "## Verdict",
          "BLOCK",
          "## Blockers",
          "### Auth token",
          "Token leaked in logs.",
          "## Error paths",
          "Looks good.",
        ].join("\n"),
      ),
      makeSubagent(
        "seat-b",
        [
          "## Verdict",
          "BLOCK",
          "## Auth token",
          "Looks good.",
          "## Blockers",
          "### Error paths",
          "Retries swallow root cause.",
        ].join("\n"),
      ),
    ];

    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-a", "seat-b"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });

    const rectSpy = spyColumnRects({
      headings: { "Error paths": 310, Blockers: 450, "Auth token": 120 },
    });
    try {
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="matrix" />),
      );
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      await flushMarkdownRender();

      // Initially focused on Auth token + seat-a.
      expect(
        container
          .querySelector('[data-matrix-row="auth token"]')
          ?.getAttribute("data-selected-row"),
      ).toBe("true");
      expect(
        container
          .querySelector('[data-matrix-cell="auth token::seat-a"]')
          ?.getAttribute("aria-pressed"),
      ).toBe("true");

      // Switch to Raw Columns, open seat-b's outline, and click "Error paths".
      await act(async () => fixtureFindButtonByText(container, "Raw Columns")!.click());
      await flushMarkdownRender();

      const seatBCol = container.querySelector('article[data-compare-column-key="seat-b"]')!;
      act(() => fixtureFindButtonByText(seatBCol, "Outline (")!.click());
      const errorPathsBtn = Array.from(
        seatBCol.querySelectorAll<HTMLButtonElement>("[data-compare-column-outline] button"),
      ).find((btn) => (btn.textContent ?? "").trim() === "Error paths")!;
      act(() => errorPathsBtn.click());

      // Switch back to Matrix -> BOTH seatKey (seat-b) and topicKey (error paths) are synced!
      await act(async () => fixtureFindButtonByText(container, "Matrix")!.click());
      expect(
        container
          .querySelector('[data-matrix-row="error paths"]')
          ?.getAttribute("data-selected-row"),
      ).toBe("true");
      expect(
        container
          .querySelector('[data-matrix-cell="error paths::seat-b"]')
          ?.getAttribute("aria-pressed"),
      ).toBe("true");

      // Switch to Raw Columns and click seat-a's blocker jump chip -> switching back restores seat-a + Auth token.
      await act(async () => fixtureFindButtonByText(container, "Raw Columns")!.click());
      await flushMarkdownRender();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-council-blocker-jump="seat-a"]')!.click(),
      );
      await act(async () => fixtureFindButtonByText(container, "Matrix")!.click());
      expect(
        container
          .querySelector('[data-matrix-row="auth token"]')
          ?.getAttribute("data-selected-row"),
      ).toBe("true");
      expect(
        container
          .querySelector('[data-matrix-cell="auth token::seat-a"]')
          ?.getAttribute("aria-pressed"),
      ).toBe("true");
    } finally {
      rectSpy.mockRestore();
    }
  });
});
