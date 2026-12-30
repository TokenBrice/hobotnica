import type {
  WireOrchestrationV2Subagent,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2ThreadProjection,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, Profiler } from "react";
import type { Root } from "react-dom/client";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { subscribeCouncilScopeMemory } from "../state/councilSessionCache.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import {
  findButtonByText,
  flushMarkdownRender,
  makeCodexProjection,
  makeFleetTelemetry,
  makeNavThread,
  setWindowWidth,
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
