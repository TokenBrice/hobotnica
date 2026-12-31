import type {
  WireOrchestrationV2AssistantMessageTurnItem,
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2Notification,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { mockResizeObserver } from "../testUtils/mockResizeObserver.ts";
import { setLanguage } from "../i18n/index.ts";
import { changesSince, checkpoint } from "../state/threadReading.ts";
import { ReadingSuspended } from "./ReadingVisibility.ts";
import { Activity, act, Profiler } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import * as wordsBridge from "../markdown/wordsBridge.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { dismissTopEscapeLayer } from "../state/escapeLayers.ts";
import { commandOutputKey } from "../state/store/commandOutput.ts";
import { DEFAULT_COCKPIT_UI_PREFS } from "../state/localPersistence.ts";
import { applyThreadStreamItem, createInitialActiveThreadState } from "../state/threadSync.ts";
import { CommandRow } from "./CommandRow.tsx";
import { Timeline } from "./Timeline.tsx";
import { TimelineFindBar } from "./TimelineFindBar.tsx";
import { FleetRail } from "./FleetRail.tsx";
import {
  T0 as FIXTURE_T0,
  flushMicrotasks,
  makeProjection,
  makeProvider,
  makeThreadShell,
  setNativeValue,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";

const T0 = "2026-11-27T10:00:00.000Z";
const T1 = "2026-11-27T10:01:00.000Z";

interface ScrollAnchorIndexCache {
  readonly observer: MutationObserver;
  dirty: boolean;
  indices: Map<Element, number>;
}

const scrollAnchorIndexCaches = new WeakMap<Element, ScrollAnchorIndexCache>();

function collectScrollAnchorIndices(scrollerEl: Element): Map<Element, number> {
  const indices = new Map<Element, number>();
  const anchors = scrollerEl.querySelectorAll("[data-scroll-anchor]");
  for (let index = 0; index < anchors.length; index += 1) {
    indices.set(anchors[index]!, index);
  }
  return indices;
}

function scrollAnchorIndex(scrollerEl: Element, element: Element): number {
  if (!scrollerEl.isConnected || typeof globalThis.MutationObserver !== "function") {
    const anchors = scrollerEl.querySelectorAll("[data-scroll-anchor]");
    for (let index = 0; index < anchors.length; index += 1) {
      if (anchors[index] === element) return index;
    }
    return -1;
  }
  let cache = scrollAnchorIndexCaches.get(scrollerEl);
  if (cache === undefined) {
    const entry: ScrollAnchorIndexCache = {
      observer: new globalThis.MutationObserver((records) => {
        if (records.length > 0) entry.dirty = true;
      }),
      dirty: false,
      indices: collectScrollAnchorIndices(scrollerEl),
    };
    // takeRecords() catches synchronous DOM mutations before MutationObserver microtasks run.
    entry.observer.observe(scrollerEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-scroll-anchor"],
    });
    scrollAnchorIndexCaches.set(scrollerEl, entry);
    return entry.indices.get(element) ?? -1;
  }
  if (cache.dirty || cache.observer.takeRecords().length > 0) {
    cache.dirty = false;
    cache.indices = collectScrollAnchorIndices(scrollerEl);
  }
  return cache.indices.get(element) ?? -1;
}

function makeTimelineProjection(
  threadId: string,
  visibleTurnItems: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>,
  updatedAt = T0,
): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    threadId,
    { turnItems: visibleTurnItems.map((row) => row.item), visibleTurnItems, updatedAt },
    { title: "Timeline Test", branch: "main", updatedAt },
  );
}

function makeUserRow(threadId: string, id: string, ordinal: number, text: string) {
  return {
    position: ordinal,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: id,
    item: {
      id,
      type: "user_message",
      threadId,
      runId: "run-1",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: null,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
      createdBy: "user",
      creationSource: "web",
      messageId: `msg-${id}`,
      inputIntent: "turn_start",
      text,
      attachments: [],
    },
  } satisfies WireOrchestrationV2ProjectedTurnItem;
}

function makeAssistantRow(
  threadId: string,
  id: string,
  ordinal: number,
  item: Partial<WireOrchestrationV2AssistantMessageTurnItem> = {},
) {
  const row = makeUserRow(threadId, id, ordinal, id);
  return {
    ...row,
    item: {
      ...row.item,
      type: "assistant_message" as const,
      messageId: `msg-${id}`,
      text: id,
      streaming: false,
      ...item,
    },
  } satisfies WireOrchestrationV2ProjectedTurnItem;
}

describe("Timeline scroll discipline, memoization, and fork sourceThreadId routing", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("cancels an unused idle Markdown prefetch and retries a failed load on remount", async () => {
    const requestIdle = vi.fn<(callback: IdleRequestCallback) => number>(() => 1);
    const cancelIdle = vi.fn();
    const loadWords = vi
      .spyOn(wordsBridge, "loadWordsMarkdown")
      .mockRejectedValueOnce(new Error("Chunk unavailable"));
    vi.stubGlobal("requestIdleCallback", requestIdle);
    vi.stubGlobal("cancelIdleCallback", cancelIdle);
    const timeline = <Timeline threadId="thread-prefetch" onOpenImage={vi.fn()} />;
    try {
      act(() => root.render(timeline));
      expect(requestIdle).toHaveBeenCalledTimes(1);
      expect(loadWords).not.toHaveBeenCalled();
      act(() => root.render(null));
      expect(cancelIdle).toHaveBeenCalledWith(1);

      act(() => root.render(timeline));
      const [prefetch] = requestIdle.mock.calls[1]!;
      await act(async () => {
        prefetch({ didTimeout: false, timeRemaining: () => 1 });
        expect(loadWords).toHaveBeenCalledTimes(1);
        await expect(loadWords.mock.results[0]!.value).rejects.toThrow("Chunk unavailable");
      });
      expect(wordsBridge.getCachedWordsMarkdown()).toBeNull();

      act(() => root.render(null));
      act(() => root.render(timeline));
      expect(requestIdle).toHaveBeenCalledTimes(3);
      await act(async () => {
        requestIdle.mock.calls[2]![0]({ didTimeout: false, timeRemaining: () => 1 });
        expect(loadWords).toHaveBeenCalledTimes(2);
        await loadWords.mock.results[1]!.value;
      });
      expect(wordsBridge.getCachedWordsMarkdown()).not.toBeNull();
      act(() => root.render(null));
      act(() => root.render(timeline));
      expect(requestIdle).toHaveBeenCalledTimes(3);
      expect(cancelIdle).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("localizes model and thought-level transitions, including effort-only changes", async () => {
    const threadId = "model-diff";
    const row = makeUserRow(threadId, "switch", 1, "Hello");
    const second = makeUserRow(threadId, "second", 2, "World");
    const from = {
      instanceId: "codex",
      model: "gpt-6.2-astra",
      options: [{ id: "thought_level", value: "medium" }],
    };
    const to = { ...from, options: [{ id: "thought_level", value: "high" }] };
    const rows = [
      { ...row, item: { ...row.item, modelSwitch: { from, to } } },
      {
        ...second,
        item: {
          ...second.item,
          modelSwitch: { from: to, to: { ...to, model: "custom" } },
        },
      },
    ];
    useCockpitStore.setState((state) => ({
      providers: [makeProvider()],
      activeThread: { ...state.activeThread, projection: makeTimelineProjection(threadId, rows) },
    }));
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
    expect(container.textContent).toContain("→ GPT 6.2 Astra (Medium → High)");
    expect(container.textContent).toContain("GPT 6.2 Astra → custom");
    try {
      await act(() => setLanguage("sr-Cyrl"));
      expect(container.textContent).toContain("ГПТ 6.2 Астра (Средње → Високо)");
      expect(
        container.querySelector('[data-hud-tag="brand"] [aria-label]')?.getAttribute("aria-label"),
      ).toContain("Средње");
    } finally {
      await act(() => setLanguage("en"));
    }
  });

  it("preserves explicit narration and infers legacy narration across null runs only until a user or other run", () => {
    const threadId = "thread-narration-boundaries";
    const assistant = (
      id: string,
      ordinal: number,
      runId: string | null,
      phase?: WireOrchestrationV2AssistantMessageTurnItem["phase"],
    ) =>
      makeAssistantRow(threadId, id, ordinal, { runId, ...(phase === undefined ? {} : { phase }) });
    const work = (ordinal: number, runId: string | null) => {
      const row = assistant(`work-${ordinal}`, ordinal, runId);
      return { ...row, item: { ...row.item, type: "reasoning" as const } };
    };
    const rows = [
      assistant("different-run-boundary", 0, "run-1"),
      assistant("null-run-infers-across-runs", 1, null),
      assistant("same-run-after-null", 2, "run-2"),
      assistant("explicit-final", 3, null, "final_answer"),
      work(4, "run-2"),
      assistant("same-run-before-boundary", 5, "run-2"),
      assistant("different-work-run", 6, "run-2"),
      work(7, "run-3"),
      assistant("null-work-run", 8, "run-3"),
      work(9, null),
      assistant("user-boundary", 10, null),
      makeUserRow(threadId, "user", 11, "New prompt"),
      work(12, "run-3"),
      assistant("explicit-commentary", 13, null, "commentary"),
      assistant("no-later-work", 14, "run-3"),
    ];
    useCockpitStore.setState((state) => ({
      toolGroupingMode: "routine",
      activeThread: { ...state.activeThread, projection: makeTimelineProjection(threadId, rows) },
    }));
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));

    expect(
      Array.from(container.querySelectorAll('[data-assistant-narration="true"]'), (row) =>
        row.getAttribute("data-message-item-id"),
      ),
    ).toEqual([
      "null-run-infers-across-runs",
      "same-run-after-null",
      "null-work-run",
      "explicit-commentary",
    ]);
  });

  it.each([250, 5000])(
    "reuses settled batches and grouping on a text replacement in %i rows",
    (count) => {
      const threadId = "thread-settled-prefix";
      const settled = makeUserRow(threadId, "settled", 0, "Historical prompt");
      const readSettledOrdinal = vi.fn(() => 0);
      Object.defineProperty(settled.item, "ordinal", { get: readSettledOrdinal });
      const readSettledUpdatedAt = vi.fn(() => T0);
      Object.defineProperty(settled.item, "updatedAt", { get: readSettledUpdatedAt });
      const history = Array.from({ length: count - 2 }, (_, index) => {
        const row = makeUserRow(threadId, `search-${index}`, index + 1, "Search");
        return { ...row, item: { ...row.item, type: "file_search" as const, pattern: "needle" } };
      });
      const readSettledStatus = vi.fn(() => "completed");
      Object.defineProperty(history[0]!.item, "status", { get: readSettledStatus });
      const live = makeAssistantRow(threadId, "live", count - 1, { streaming: true });
      const projection = makeTimelineProjection(threadId, [settled, ...history, live]);
      const update = (rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>) => {
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            projection: {
              ...projection,
              visibleTurnItems: rows,
              turnItems: rows.map((row) => row.item),
            },
          },
        }));
      };
      update(projection.visibleTurnItems);
      act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
      expect(readSettledUpdatedAt).toHaveBeenCalled();
      readSettledUpdatedAt.mockClear();
      readSettledOrdinal.mockClear();
      expect(readSettledStatus).toHaveBeenCalled();
      readSettledStatus.mockClear();

      act(() =>
        update([
          settled,
          ...history,
          { ...live, item: { ...live.item, text: "New streaming token" } },
        ]),
      );
      expect(container.textContent).toContain("New streaming token");
      expect(readSettledUpdatedAt).not.toHaveBeenCalled();
      expect(readSettledOrdinal).not.toHaveBeenCalled();
      expect(readSettledStatus).not.toHaveBeenCalled();

      act(() =>
        update([settled, ...history, { ...live, item: { ...live.item, phase: "commentary" } }]),
      );
      expect(container.querySelector('[data-assistant-narration="true"]')?.textContent).toContain(
        "live",
      );
    },
  );

  it("reveals a large live timeline in chunks and drops them again on Jump to latest", () => {
    const threadId = "thread-live-cap";
    const rows = [
      ...Array.from({ length: 1299 }, (_, index) =>
        makeUserRow(threadId, `user-${index}`, index, `Prompt ${index}`),
      ),
      makeAssistantRow(threadId, "live", 1299, { streaming: true }),
    ];
    useCockpitStore.setState((state) => ({
      activeThread: {
        ...state.activeThread,
        hasMoreHistory: true,
        projection: makeTimelineProjection(threadId, rows),
      },
    }));
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));

    const renderedRows = () => container.querySelectorAll("[data-message-item-id]").length;
    const button = (label: string) =>
      Array.from(container.querySelectorAll("button")).find(
        (element) => element.textContent === label,
      );
    expect(renderedRows()).toBe(600);
    expect(button("Show earlier 700 items")).toBeDefined();
    expect(container.querySelector('[data-message-item-id="user-0"]')).toBeNull();
    expect(container.querySelector('[data-message-item-id="live"]')).not.toBeNull();

    const scroller = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
    Object.defineProperty(scroller, "scrollHeight", {
      get: () => renderedRows() * 2,
    });
    Object.defineProperty(scroller, "clientHeight", { value: 200 });
    const scrollTo = (top: number) => {
      act(() => {
        scroller.scrollTop = top;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
    };
    scrollTo(500);
    expect(renderedRows()).toBe(600);
    expect(scroller.scrollTop).toBe(500);

    scrollTo(16);
    act(() => button("Show earlier 700 items")!.click());
    expect(renderedRows()).toBe(1200);
    expect(scroller.scrollTop).toBe(1216);
    expect(button("Show earlier 100 items")).toBeDefined();

    const revealedRow = container.querySelector('[data-message-item-id="user-100"]');
    expect(revealedRow).not.toBeNull();
    act(() => container.querySelector<HTMLButtonElement>("[data-jump-latest]")!.click());
    expect(renderedRows()).toBe(600);
    expect(revealedRow!.isConnected).toBe(false);
    expect(scroller.scrollTop).toBe(1000);
    expect(container.querySelector("[data-jump-latest]")).toBeNull();

    scrollTo(0);
    expect(renderedRows()).toBe(1200);
    scrollTo(0);
    expect(renderedRows()).toBe(rows.length);
    expect(button("Load earlier history")).toBeDefined();
    expect(useCockpitStore.getState().activeThread.projection?.visibleTurnItems).toBe(rows);
  });

  it("loads the previous history page before an upward scroll reaches the top", async () => {
    const threadId = "thread-prefetch";
    const rows = Array.from({ length: 40 }, (_, index) =>
      makeUserRow(threadId, `user-${index}`, index, `Prompt ${index}`),
    );
    const loadOlderHistory = vi.fn(async () => {});
    const patch = (thread: Partial<ReturnType<typeof createInitialActiveThreadState>>) =>
      act(() =>
        useCockpitStore.setState((state) => ({
          activeThread: { ...state.activeThread, ...thread },
        })),
      );
    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        historyCursor: "older",
        hasMoreHistory: true,
        projection: makeTimelineProjection(threadId, rows),
      },
      loadOlderHistory,
    });
    const render = (findOpen = false) =>
      act(async () => {
        root.render(
          <Timeline
            threadId={threadId}
            onOpenImage={vi.fn()}
            findOpen={findOpen}
            onCloseFind={vi.fn()}
          />,
        );
        await Promise.resolve();
      });
    await render();
    const scroller = container.querySelector<HTMLDivElement>(".timeline-scroller")!;
    Object.defineProperty(scroller, "scrollHeight", { value: 6_000 });
    Object.defineProperty(scroller, "clientHeight", { value: 500 });
    const scrollTo = (top: number) =>
      act(() => {
        scroller.scrollTop = top;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
    const scrollUp = () => {
      scrollTo(3_000);
      scrollTo(600);
    };

    scrollTo(3_000);
    expect(loadOlderHistory).not.toHaveBeenCalled();
    scrollTo(600);
    expect(loadOlderHistory.mock.calls).toEqual([[undefined, threadId]]);

    patch({ loadingOlderHistory: true });
    scrollUp();
    patch({ loadingOlderHistory: false, error: "History offline" });
    scrollUp();
    patch({ error: null });
    await render(true);
    scrollUp();
    await render();
    patch({ hasMoreHistory: false, historyCursor: null });
    scrollUp();
    expect(loadOlderHistory).toHaveBeenCalledOnce();

    patch({ hasMoreHistory: true, historyCursor: "older" });
    scrollUp();
    expect(loadOlderHistory).toHaveBeenCalledTimes(2);
  });

  it("links notices and thread tool calls to the thread they are about", () => {
    const threadId = "thread-links";
    const base = makeUserRow(threadId, "base", 0, "");
    const row = (id: string, ordinal: number, item: object) =>
      ({
        ...base,
        sourceItemId: id,
        item: { ...base.item, id, ordinal, ...item },
      }) as unknown as WireOrchestrationV2ProjectedTurnItem;
    const launch = (output: unknown, status = "completed") => ({
      type: "dynamic_tool",
      toolName: "mcp__hobotnica__hobotnica_thread_launch",
      title: null,
      input: {},
      status,
      output,
    });
    const selectThread = vi.fn();
    const show = (rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>) =>
      act(() =>
        useCockpitStore.setState({
          toolGroupingMode: "off",
          activeThreadId: threadId,
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId,
            projection: makeTimelineProjection(threadId, [...rows]),
          },
          selectThread,
        }),
      );
    const links = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Open thread"]'),
      );
    const notice = row("notice", 1, {
      type: "notification",
      source: { kind: "delegated_task", taskIds: ["task"], childThreadId: "child" },
      outcome: "completed",
      summary: 'Delegated task "Audit" finished',
    });
    const running = row("launch", 2, launch(undefined, "running"));
    show([notice, running]);
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
    expect(links()).toHaveLength(1);
    const launchRow = container.querySelector('[data-scroll-anchor="thread-links:launch"] button');

    show([notice, row("launch", 2, launch({ threadId: "launched" }))]);
    expect(container.querySelector('[data-scroll-anchor="thread-links:launch"] button')).toBe(
      launchRow,
    );
    act(() => links().forEach((link) => link.click()));
    expect(selectThread.mock.calls).toEqual([["child"], ["launched"]]);

    selectThread.mockClear();
    show([
      row("watch", 1, {
        type: "notification",
        source: {
          kind: "thread_watch",
          watchId: "watch-1",
          targetThreadId: "watched",
          eventKind: "settled",
          targetThreadIds: ["watched", "other"],
        },
        outcome: "completed",
        summary: "2 watched threads settled",
      }),
    ]);
    expect(container.textContent).toContain("2 watched threads settled");
    act(() => links().forEach((link) => link.click()));
    expect(selectThread.mock.calls).toEqual([["watched"], ["other"]]);

    // Opening the row swaps the compact output for the provider's own envelope.
    const envelope = { content: [{ type: "text", text: '{"threadId":"launched"}' }] };
    show([row("launch", 2, launch(envelope))]);
    expect(links()).toHaveLength(1);
    show([
      row("self", 2, launch({ threadId })),
      row("failed", 3, launch({ isError: true, threadId: "launched" })),
    ]);
    expect(links()).toHaveLength(0);
  });

  it("colors thread watch wakes by what they ask for and reviews a request that still waits", () => {
    const threadId = "thread-chief";
    const base = makeUserRow(threadId, "base", 0, "");
    type Watch = Extract<WireOrchestrationV2Notification["source"], { kind: "thread_watch" }>;
    const wake = (
      id: string,
      ordinal: number,
      source: Partial<Watch>,
      summary: string,
      outcome: WireOrchestrationV2Notification["outcome"],
    ) =>
      ({
        ...base,
        sourceItemId: id,
        item: {
          ...base.item,
          id,
          ordinal,
          type: "notification",
          source: {
            kind: "thread_watch",
            watchId: id,
            targetThreadId: "mission",
            eventKind: "settled",
            ...source,
          },
          outcome,
          summary,
        },
      }) as unknown as WireOrchestrationV2ProjectedTurnItem;
    const blocked = (requestId: string, requestKind: Watch["requestKind"]): Partial<Watch> => ({
      eventKind: "blocked",
      requestId,
      ...(requestKind === undefined ? {} : { requestKind }),
    });
    const title = 'Thread "Mission"';
    const rows = [
      wake("question", 1, blocked("q", "user_input"), `${title} has a question`, "updated"),
      wake("answered", 2, blocked("old", "command"), `${title} needs approval`, "updated"),
      wake("approval", 3, blocked("open", "command"), `${title} needs approval`, "updated"),
      wake("sign-in", 4, blocked("auth", "auth_refresh"), `${title} needs sign-in`, "updated"),
      wake("completed", 5, {}, `${title} completed`, "completed"),
      wake("failed", 6, {}, `${title} failed`, "failed"),
      wake("interrupted", 7, {}, `${title} interrupted`, "cancelled"),
      wake(
        "group",
        8,
        { targetThreadIds: ["mission", "second", threadId] },
        "3 watched threads settled",
        "completed",
      ),
      wake(
        "grouped",
        9,
        { ...blocked("later", "user_input"), wakeGroup: "phase-1" },
        `${title} has a question`,
        "updated",
      ),
    ];
    const mission = (requestId: string | null) =>
      makeThreadShell("mission", {
        title: "Mission",
        pendingRuntimeRequest:
          requestId === null ? null : { id: requestId, kind: "command", createdAt: FIXTURE_T0 },
      });
    const jumpToAttention = vi.fn();
    const openThreadBeside = vi.fn();
    const seedMission = (requestId: string | null) =>
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: {
            mission: mission(requestId),
            second: makeThreadShell("second", { title: "Second" }),
          },
        },
      }));
    seedMission("open");
    useCockpitStore.setState({
      toolGroupingMode: "off",
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeTimelineProjection(threadId, rows),
      },
      jumpToAttention,
      openThreadBeside,
    });
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));

    const watchRow = (id: string) =>
      container.querySelector(`[data-scroll-anchor="${threadId}:${id}"]`)!;
    const signal = (id: string) => {
      const row = watchRow(id).querySelector<HTMLElement>("[data-thread-watch]")!;
      const tag = row.querySelector<HTMLElement>("[data-hud-tag]")!;
      return [row.dataset.threadWatch, tag.textContent, tag.dataset.tone];
    };
    expect(rows.map(({ sourceItemId }) => signal(sourceItemId))).toEqual([
      ["question", "Question", "input"],
      ["approval", "Human approval", "warn"],
      ["approval", "Human approval", "warn"],
      ["sign_in", "Sign-in", "warn"],
      ["completed", "Completed", "success"],
      ["failed", "Failed", "fail"],
      ["interrupted", "Interrupted", "muted"],
      ["group", "Wake group", "cyan"],
      ["question", "Question", "input"],
    ]);
    const wakeGroups = Array.from(
      container.querySelectorAll<HTMLElement>("[data-watch-wake-group]"),
    );
    expect(wakeGroups.map((pill) => [pill.dataset.watchWakeGroup, pill.textContent])).toEqual([
      ["phase-1", "phase-1"],
    ]);
    expect(watchRow("grouped").contains(wakeGroups[0]!)).toBe(true);

    // Only the request that still waits offers a review.
    const reviews = () => container.querySelectorAll<HTMLButtonElement>("[data-watch-review]");
    expect(reviews()).toHaveLength(1);
    expect(watchRow("approval").contains(reviews()[0]!)).toBe(true);
    act(() => reviews()[0]!.click());
    expect(jumpToAttention).toHaveBeenCalledExactlyOnceWith(
      "mission",
      expect.objectContaining({ requestId: "open" }),
    );
    act(() => void seedMission(null));
    expect(reviews()).toHaveLength(0);

    const chips = Array.from(
      watchRow("group").querySelectorAll<HTMLButtonElement>("[data-thread-jump]"),
    );
    expect(chips.map((chip) => chip.textContent)).toEqual(["Mission", "Second"]);
    act(
      () =>
        void chips[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })),
    );
    expect(openThreadBeside.mock.calls).toEqual([["second"]]);
  });

  describe("reviewing the request a blocked thread watch reported", () => {
    const threadId = "thread-chief";
    type Shell = Partial<WireOrchestrationV2ThreadShell>;
    const approval = (id: string) => ({
      kind: "approval" as const,
      id,
      summary: "Run command",
      createdAt: T0,
    });
    const subagentOf = (parentThreadId: string, rootThreadId = parentThreadId): Shell => ({
      lineage: { parentThreadId, relationshipToParent: "subagent", rootThreadId },
    });
    const jumpToAttention = vi.fn();
    const review = () => container.querySelector<HTMLButtonElement>("[data-watch-review]");

    function show(requestId: string | undefined, threads: Readonly<Record<string, Shell>>) {
      const base = makeUserRow(threadId, "wake", 0, "");
      const row = {
        ...base,
        item: {
          ...base.item,
          type: "notification",
          source: {
            kind: "thread_watch",
            watchId: "watch-1",
            targetThreadId: "mission",
            eventKind: "blocked",
            requestKind: "command",
            ...(requestId === undefined ? {} : { requestId }),
          },
          outcome: "updated",
          summary: 'Thread "Mission" needs approval',
        },
      } as unknown as WireOrchestrationV2ProjectedTurnItem;
      jumpToAttention.mockReset();
      act(() => {
        useCockpitStore.setState((state) => ({
          activeThreadId: threadId,
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId,
            projection: makeTimelineProjection(threadId, [row]),
          },
          shell: {
            ...state.shell,
            threadsById: Object.fromEntries(
              Object.entries(threads).map(([id, shell]) => [id, makeThreadShell(id, shell)]),
            ),
          },
          jumpToAttention,
        }));
        root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
      });
    }
    const reviewed = () => {
      act(() => review()!.click());
      return jumpToAttention.mock.calls;
    };

    it("targets the wake's own request when two approvals wait", () => {
      const waiting: Shell = {
        pendingRuntimeRequest: { id: "first", kind: "command", createdAt: T0 },
        pendingOperatorActions: [approval("first"), approval("second")],
        pendingOperatorActionCount: 2,
      };
      const target = (destination: string, childKey: string | null, source: string) => [
        [
          destination,
          { requestId: "second", childKey, sourceAction: { threadId: source, kind: "approval" } },
        ],
      ];
      show("second", { mission: waiting });
      expect(reviewed()).toEqual(target("mission", null, "mission"));

      show("second", {
        mission: { ...waiting, pendingOperatorActions: [approval("first"), approval("third")] },
        child: { ...waiting, ...subagentOf("mission") },
      });
      expect(reviewed()).toEqual(target("mission", "child", "child"));

      // A subagent of a forked mission names the fork's source as its root.
      show("second", {
        source: {},
        mission: {
          lineage: {
            parentThreadId: "source",
            relationshipToParent: "fork",
            rootThreadId: "source",
          },
        },
        child: subagentOf("mission", "source"),
        grandchild: { ...waiting, ...subagentOf("child", "source") },
      });
      expect(reviewed()).toEqual(target("source", "grandchild", "grandchild"));
    });

    it("hides once its request is answered, even while other requests wait", () => {
      const other: Shell = {
        pendingRuntimeRequest: { id: "other", kind: "command", createdAt: T0 },
        pendingOperatorActions: [approval("other")],
        pendingOperatorActionCount: 1,
      };
      const answered: Shell = { status: "running" };
      show("answered", { mission: answered, child: { ...other, ...subagentOf("mission") } });
      expect(review()).toBeNull();
      show("answered", { mission: other });
      expect(review()).toBeNull();
      // A request on a thread that does not work for the mission is not the mission's.
      show("other", { mission: answered, sibling: other });
      expect(review()).toBeNull();
      show("other", { mission: other, child: { ...other, ...subagentOf("mission") } });
      expect(review()).not.toBeNull();
      show("other", { mission: { ...other, archivedAt: T0 } });
      expect(review()).toBeNull();
    });

    it("never guesses which capped list hides a request the wake names", () => {
      const capped = (...ids: ReadonlyArray<string>): Shell => ({
        pendingOperatorActions: ids.map(approval),
        pendingOperatorActionCount: ids.length + 1,
      });
      const first = { ...capped("a", "b"), ...subagentOf("mission") };
      // Either subagent could hold it, and an answered request looks the same.
      show("hidden", {
        mission: {},
        first,
        second: { ...capped("c", "d"), ...subagentOf("mission") },
      });
      expect(review()).toBeNull();
      show("answered", { mission: {}, first });
      expect(review()).toBeNull();
      show("answered", { mission: capped("a", "b") });
      expect(review()).toBeNull();

      // A request the second list names opens there, whatever the first one leaves out.
      show("wanted", {
        mission: {},
        first,
        second: { ...capped("c", "wanted"), ...subagentOf("mission") },
      });
      expect(reviewed()).toEqual([
        [
          "mission",
          {
            requestId: "wanted",
            childKey: "second",
            sourceAction: { threadId: "second", kind: "approval" },
          },
        ],
      ]);
    });

    it("reviews whatever waits when the wake names no request", () => {
      const listed: Shell = { pendingOperatorActions: [approval("a"), approval("b")] };
      show(undefined, { mission: { ...listed, pendingOperatorActionCount: 2 } });
      expect(reviewed()).toEqual([["mission", expect.objectContaining({ requestId: "a" })]]);
      show(undefined, { mission: {} });
      expect(review()).toBeNull();
    });
  });

  it("tells completed and settled thread watch wakes apart in Serbian", async () => {
    const threadId = "thread-chief";
    const wake = (id: string, ordinal: number) => {
      const base = makeUserRow(threadId, id, ordinal, "");
      return {
        ...base,
        item: {
          ...base.item,
          type: "notification",
          source: {
            kind: "thread_watch",
            watchId: id,
            targetThreadId: "mission",
            eventKind: "settled",
          },
          outcome: "completed",
          summary: `Thread "Mission" ${id}`,
        },
      } as unknown as WireOrchestrationV2ProjectedTurnItem;
    };
    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeTimelineProjection(threadId, [wake("completed", 0), wake("settled", 1)]),
      },
    });
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
    const tags = () =>
      Array.from(
        container.querySelectorAll("[data-thread-watch] [data-hud-tag]"),
        (tag) => tag.textContent,
      );
    expect(tags()).toEqual(["Completed", "Settled"]);
    try {
      await act(async () => setLanguage("sr-Cyrl"));
      expect(tags()).toEqual(["Завршено", "Окончано"]);
    } finally {
      await act(async () => setLanguage("en"));
    }
  });

  it("offers to show one earlier item in a 601-row timeline", () => {
    const threadId = "thread-live-one-hidden";
    const rows = [
      ...Array.from({ length: 600 }, (_, index) =>
        makeUserRow(threadId, `user-${index}`, index, "Prompt"),
      ),
      makeAssistantRow(threadId, "live", 600, { streaming: true }),
    ];
    useCockpitStore.setState((state) => ({
      toolGroupingMode: "routine",
      activeThread: { ...state.activeThread, projection: makeTimelineProjection(threadId, rows) },
    }));
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
    expect(
      Array.from(container.querySelectorAll("button"), (button) => button.textContent),
    ).toContain("Show earlier 1 item");
  });

  it("never snaps back on small upward scrolls (10px, 20px, 30px, 45px) and causes 0 extra Timeline renders on scroll", () => {
    vi.useFakeTimers();
    const setThreadScrollPosition = vi.fn();
    const onOpenImage = vi.fn();
    const rows = Array.from({ length: 12 }, (_, idx) =>
      makeUserRow("thread-scroll", `item-${idx}`, idx, `Message ${idx}`),
    );
    const projection = makeTimelineProjection("thread-scroll", rows);

    useCockpitStore.setState({
      activeThreadId: "thread-scroll",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-scroll",
        projection,
      },
      setThreadScrollPosition,
    });

    let renderCount = 0;
    act(() => {
      root.render(
        <Profiler
          id="timeline"
          onRender={() => {
            renderCount += 1;
          }}
        >
          <Timeline threadId="thread-scroll" onOpenImage={onOpenImage} />
        </Profiler>,
      );
    });

    const scroller = container.querySelector<HTMLDivElement>(".overflow-y-auto");
    expect(scroller).not.toBeNull();

    // Configure realistic scrollable dimensions: scrollHeight=1000, clientHeight=400 -> bottom scrollTop=600.
    let currentScrollTop = 600;
    Object.defineProperty(scroller!, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(scroller!, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(scroller!, "scrollTop", {
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = value;
      },
      configurable: true,
    });

    const rendersAfterMount = renderCount;

    for (const deltaUp of [10, 20, 30, 45]) {
      const targetTop = 600 - deltaUp;
      act(() => {
        scroller!.scrollTop = targetTop;
        scroller!.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      expect(scroller!.scrollTop).toBe(targetTop);
      expect(renderCount).toBe(rendersAfterMount);
      expect(setThreadScrollPosition).not.toHaveBeenCalled();
    }

    // Even if a streaming update arrives after scrolling up 45px, user stays where they scrolled.
    const streamedProjection = makeTimelineProjection(
      "thread-scroll",
      [...rows, makeUserRow("thread-scroll", "item-12", 12, "New streamed message")],
      T1,
    );
    act(() => {
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, projection: streamedProjection },
      }));
    });
    expect(scroller!.scrollTop).toBe(555);

    // Debounced persistence flushes once after 250ms with the latest position.
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(setThreadScrollPosition).toHaveBeenCalledTimes(1);
    expect(setThreadScrollPosition).toHaveBeenCalledWith("thread-scroll", {
      scrollTop: 555,
      followBottom: false,
    });

    // Pending scroll position also flushes immediately on pagehide.
    setThreadScrollPosition.mockClear();
    act(() => {
      scroller!.scrollTop = 520;
      scroller!.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(setThreadScrollPosition).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(setThreadScrollPosition).toHaveBeenCalledTimes(1);
    expect(setThreadScrollPosition).toHaveBeenCalledWith("thread-scroll", {
      scrollTop: 520,
      followBottom: false,
    });
  });

  it("routes inherited command output and dynamic tool hydration to sourceThreadId in forked threads", async () => {
    await import("./CommandRowExpanded.tsx");
    const subscribeCommandOutput = vi.fn();
    const unsubscribeCommandOutput = vi.fn();
    const getTurnItem = vi.fn().mockResolvedValue({ item: null });
    const onOpenImage = vi.fn();

    const inheritedCmdRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 0,
      visibility: "inherited",
      sourceThreadId: "thread-parent",
      sourceItemId: "cmd-inherited-1",
      item: {
        id: "cmd-inherited-1",
        type: "command_execution",
        threadId: "thread-parent",
        runId: "run-parent-1",
        nodeId: "node-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "vp test",
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
        input: "vp test run",
        exitCode: 0,
      },
    };

    const inheritedToolRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "inherited",
      sourceThreadId: "thread-parent",
      sourceItemId: "tool-inherited-1",
      item: {
        id: "tool-inherited-1",
        type: "dynamic_tool",
        threadId: "thread-parent",
        runId: "run-parent-1",
        nodeId: "node-2",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: "read_file",
        toolName: "read_file",
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
        input: { path: "README.md" },
        outputOmitted: true,
      },
    };

    const projection = makeTimelineProjection("thread-fork", [inheritedCmdRow, inheritedToolRow]);

    useCockpitStore.setState({
      activeThreadId: "thread-fork",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-fork",
        projection,
      },
      subscribeCommandOutput,
      unsubscribeCommandOutput,
      getTurnItem,
    });

    act(() => {
      root.render(<Timeline threadId="thread-fork" onOpenImage={onOpenImage} />);
    });

    // Two consecutive completed tool rows fold into a single expandable work-log group.
    const groupToggle = container.querySelector<HTMLButtonElement>(
      '[data-work-log-group="true"] button',
    );
    expect(groupToggle).not.toBeNull();
    act(() => {
      groupToggle!.click();
    });

    const buttons = Array.from(container.querySelectorAll("button"));
    const cmdToggle = buttons.find((btn) => btn.textContent?.includes("vp test"));
    const toolToggle = buttons.find((btn) => btn.textContent?.includes("read_file"));
    expect(cmdToggle).toBeDefined();
    expect(toolToggle).toBeDefined();

    await act(async () => {
      cmdToggle!.click();
      toolToggle!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(subscribeCommandOutput).toHaveBeenCalledWith("thread-parent", "cmd-inherited-1");
    expect(getTurnItem).toHaveBeenCalledWith("thread-parent", "tool-inherited-1");

    act(() => {
      cmdToggle!.click();
    });
    expect(unsubscribeCommandOutput).toHaveBeenCalledWith("thread-parent", "cmd-inherited-1");
  });

  it("deduplicates non-adjacent subagent rows of the same wave while preserving interleaved reasoning rows", async () => {
    await import("./DelegationWaveCard.tsx");
    const subRowA: WireOrchestrationV2ProjectedTurnItem = {
      position: 0,
      visibility: "local",
      sourceThreadId: "thread-dedupe",
      sourceItemId: "item-sub-a",
      item: {
        id: "item-sub-a",
        type: "subagent",
        threadId: "thread-dedupe",
        runId: "run-1",
        nodeId: "node-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: "Seat A",
        startedAt: T0,
        completedAt: null,
        updatedAt: T0,
        subagentId: "sub-a",
        childThreadId: "child-a",
        origin: "app_owned",
        providerInstanceId: "codex",
        driver: "codex",
        prompt: "Review A",
        progress: "Working",
        result: null,
      },
    };
    const reasoningRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: "thread-dedupe",
      sourceItemId: "item-reason-1",
      item: {
        id: "item-reason-1",
        type: "reasoning",
        threadId: "thread-dedupe",
        runId: "run-1",
        nodeId: "node-2",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: "Coordinating council seats",
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
        text: "Waiting for both reviewers to finish.",
        streaming: false,
      },
    };
    const subRowB: WireOrchestrationV2ProjectedTurnItem = {
      position: 2,
      visibility: "local",
      sourceThreadId: "thread-dedupe",
      sourceItemId: "item-sub-b",
      item: {
        id: "item-sub-b",
        type: "subagent",
        threadId: "thread-dedupe",
        runId: "run-1",
        nodeId: "node-3",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 3,
        status: "running",
        title: "Seat B",
        startedAt: T0,
        completedAt: null,
        updatedAt: T0,
        subagentId: "sub-b",
        childThreadId: "child-b",
        origin: "app_owned",
        providerInstanceId: "claudeAgent",
        driver: "claudeAgent",
        prompt: "Review B",
        progress: "Working",
        result: null,
      },
    };

    const projection = makeTimelineProjection("thread-dedupe", [subRowA, reasoningRow, subRowB]);
    useCockpitStore.setState({
      activeThreadId: "thread-dedupe",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-dedupe",
        projection,
      },
    });

    await act(async () => {
      root.render(<Timeline threadId="thread-dedupe" fleetVisible={true} onOpenImage={vi.fn()} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelectorAll('[data-wave-card-mode="anchor"]')).toHaveLength(1);
    expect(container.querySelectorAll(".timeline-item")).toHaveLength(2);
    expect(container.textContent).toContain("Wave 1");
    expect(container.textContent).toContain("Waiting for both reviewers to finish.");
  });

  it("re-pins scroll bottom on ResizeObserver growth when following bottom, does not snap when scrolled up 30px, and shows Jump to latest past 160px", () => {
    const observer = mockResizeObserver();

    try {
      const rows = Array.from({ length: 8 }, (_, idx) =>
        makeUserRow("thread-resize", `item-${idx}`, idx, `Message ${idx}`),
      );
      useCockpitStore.setState({
        activeThreadId: "thread-resize",
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-resize",
          projection: makeTimelineProjection("thread-resize", rows),
        },
      });

      let renderCount = 0;
      act(() => {
        root.render(
          <Profiler
            id="timeline-resize"
            onRender={() => {
              renderCount += 1;
            }}
          >
            <Timeline threadId="thread-resize" onOpenImage={vi.fn()} />
          </Profiler>,
        );
      });

      const scroller = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
      let currentScrollHeight = 1000;
      let currentScrollTop = 600;
      Object.defineProperty(scroller, "scrollHeight", {
        get: () => currentScrollHeight,
        configurable: true,
      });
      Object.defineProperty(scroller, "clientHeight", {
        value: 400,
        configurable: true,
      });
      Object.defineProperty(scroller, "scrollTop", {
        get: () => currentScrollTop,
        set: (value: number) => {
          currentScrollTop = value;
        },
        configurable: true,
      });

      expect(observer.resizeCallback).not.toBeNull();
      const rendersAfterMount = renderCount;

      // Async markdown / Mermaid growth while following bottom re-pins with 0 extra React renders.
      currentScrollHeight = 1400;
      act(() => {
        observer.resizeCallback!();
      });
      expect(scroller.scrollTop).toBe(1000);
      expect(renderCount).toBe(rendersAfterMount);

      // Scrolling up 30px disengages bottom follow so further ResizeObserver growth does NOT snap.
      act(() => {
        scroller.scrollTop = 970;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      expect(container.textContent).not.toContain("Jump to latest");
      currentScrollHeight = 1600;
      act(() => {
        observer.resizeCallback!();
      });
      expect(scroller.scrollTop).toBe(970);

      // Scrolling > 160px away from bottom reveals Jump to latest; clicking it re-pins & re-enables follow.
      act(() => {
        scroller.scrollTop = 800;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      const jumpBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Jump to latest"),
      );
      expect(jumpBtn).toBeDefined();
      act(() => {
        jumpBtn!.click();
      });
      expect(scroller.scrollTop).toBe(1200);
      expect(container.textContent).not.toContain("Jump to latest");

      currentScrollHeight = 1800;
      act(() => {
        observer.resizeCallback!();
      });
      expect(scroller.scrollTop).toBe(1400);
      scroller.focus();
      expect(document.activeElement).toBe(scroller);
      act(() => {
        scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
      });
      currentScrollHeight = 1900;
      act(() => observer.resizeCallback!());
      expect(scroller.scrollTop).toBe(1400);
    } finally {
      observer.restore();
    }
  });

  it("folds a 6-agent wave (2 native Codex + 4 Claude delegate_task calls) into 1 DelegationWaveCard with Tool details (4), keeps failed delegate_task visible, preserves deferredWork, and restores raw rows via showRawDelegationTools", async () => {
    await import("./DelegationWaveCard.tsx");
    const threadId = "thread-wave-fold";
    const t0Ms = Date.parse(T0);
    const expandDeferredWork = vi.fn().mockResolvedValue(undefined);

    const makeDynamicToolRow = (
      id: string,
      ordinal: number,
      toolName: string,
      status: WireOrchestrationV2DynamicToolTurnItem["status"],
      output: unknown,
      extra?: Partial<WireOrchestrationV2DynamicToolTurnItem>,
    ): WireOrchestrationV2ProjectedTurnItem => ({
      position: ordinal,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: id,
      item: {
        id,
        type: "dynamic_tool",
        threadId,
        runId: "run-council-1",
        nodeId: `node-${id}`,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status,
        title: toolName,
        toolName,
        input: { role: "reviewer", title: id },
        output,
        startedAt: T0,
        completedAt: status === "completed" || status === "failed" ? T0 : null,
        updatedAt: T0,
        ...extra,
      },
    });

    const makeSubagentRow = (
      id: string,
      ordinal: number,
      subagentId: string,
      childThreadId: string | null,
      origin: "app_owned" | "provider_native",
      driver: "codex" | "claudeAgent",
      title: string,
    ): WireOrchestrationV2ProjectedTurnItem => ({
      position: ordinal,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: id,
      item: {
        id,
        type: "subagent",
        threadId,
        runId: "run-council-1",
        nodeId: `node-${id}`,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "running",
        title,
        startedAt: T0,
        completedAt: null,
        updatedAt: T0,
        subagentId,
        childThreadId,
        origin,
        providerInstanceId: driver,
        driver,
        prompt: `Review task for ${title}`,
        progress: "Working",
        result: null,
      },
    });

    const makeTelemetry = (
      key: string,
      subagentId: string,
      childThreadId: string | null,
      origin: "app_owned" | "provider_native",
      driver: "codex" | "claudeAgent",
      title: string,
      offsetMs: number,
    ): WireSubagentTelemetryEntry => ({
      key,
      subagentId,
      owningThreadId: threadId,
      parentThreadId: threadId,
      childThreadId,
      origin,
      waveId: "run-council-1:wave-0",
      role: "reviewer",
      title,
      providerDriver: driver,
      providerInstanceId: driver,
      model: driver === "codex" ? "gpt-5.4" : "claude-opus-4-6",
      nativeSessionId: origin === "provider_native" ? `native-${subagentId}` : null,
      cwd: "/repo",
      projectName: "Repo",
      phase: "thinking",
      activeToolName: null,
      currentActivityLabel: "Reviewing",
      latestSnippet: null,
      workingSet: [],
      planProgress: null,
      tokenUsage: null,
      pendingActions: [],
      startedAtMs: t0Ms + offsetMs,
      updatedAtMs: t0Ms + offsetMs + 500,
      completedAtMs: null,
    });

    const capabilitiesRow = makeDynamicToolRow(
      "tool-caps-1",
      0,
      "hobotnica.orchestrator_capabilities",
      "completed",
      { providers: ["codex", "claudeAgent"] },
    );

    const delegateRow1 = makeDynamicToolRow(
      "tool-del-1",
      1,
      "hobotnica-direct.delegate_task",
      "completed",
      { taskId: "sub-claude-1", childThreadId: "child-claude-1" },
      {
        title: "Delegate Claude 1",
        deferredWork: { cursor: "cursor-folded-1", itemCount: 7, lastOrdinal: 1 },
      },
    );
    const delegateRow2 = makeDynamicToolRow(
      "tool-del-2",
      2,
      "hobotnica-direct.delegate_task",
      "completed",
      { taskId: "sub-claude-2", childThreadId: "child-claude-2" },
      { title: "Delegate Claude 2" },
    );
    const delegateRow3 = makeDynamicToolRow(
      "tool-del-3",
      3,
      "hobotnica-direct.delegate_task",
      "completed",
      { taskId: "sub-claude-3", childThreadId: "child-claude-3" },
      { title: "Delegate Claude 3" },
    );
    const delegateRow4 = makeDynamicToolRow(
      "tool-del-4",
      4,
      "hobotnica-direct.delegate_task",
      "completed",
      { taskId: "sub-claude-4", childThreadId: "child-claude-4" },
      { title: "Delegate Claude 4" },
    );
    const failedDelegateRow = makeDynamicToolRow(
      "tool-del-failed",
      5,
      "hobotnica-direct.delegate_task",
      "failed",
      { error: "Quota exceeded" },
      { title: "Failed delegate_task call" },
    );

    const nativeSub1 = makeSubagentRow(
      "item-sub-codex-1",
      6,
      "sub-codex-1",
      null,
      "provider_native",
      "codex",
      "Codex Native 1",
    );
    const nativeSub2 = makeSubagentRow(
      "item-sub-codex-2",
      7,
      "sub-codex-2",
      null,
      "provider_native",
      "codex",
      "Codex Native 2",
    );
    const claudeSub1 = makeSubagentRow(
      "item-sub-claude-1",
      8,
      "sub-claude-1",
      "child-claude-1",
      "app_owned",
      "claudeAgent",
      "Claude Seat 1",
    );
    const claudeSub2 = makeSubagentRow(
      "item-sub-claude-2",
      9,
      "sub-claude-2",
      "child-claude-2",
      "app_owned",
      "claudeAgent",
      "Claude Seat 2",
    );
    const claudeSub3 = makeSubagentRow(
      "item-sub-claude-3",
      10,
      "sub-claude-3",
      "child-claude-3",
      "app_owned",
      "claudeAgent",
      "Claude Seat 3",
    );
    const claudeSub4 = makeSubagentRow(
      "item-sub-claude-4",
      11,
      "sub-claude-4",
      "child-claude-4",
      "app_owned",
      "claudeAgent",
      "Claude Seat 4",
    );

    const rows: WireOrchestrationV2ProjectedTurnItem[] = [
      capabilitiesRow,
      delegateRow1,
      delegateRow2,
      delegateRow3,
      delegateRow4,
      failedDelegateRow,
      nativeSub1,
      nativeSub2,
      claudeSub1,
      claudeSub2,
      claudeSub3,
      claudeSub4,
    ];

    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "sub-codex-1": makeTelemetry(
        "sub-codex-1",
        "sub-codex-1",
        null,
        "provider_native",
        "codex",
        "Codex Native 1",
        100,
      ),
      "sub-codex-2": makeTelemetry(
        "sub-codex-2",
        "sub-codex-2",
        null,
        "provider_native",
        "codex",
        "Codex Native 2",
        200,
      ),
      "child-claude-1": makeTelemetry(
        "child-claude-1",
        "sub-claude-1",
        "child-claude-1",
        "app_owned",
        "claudeAgent",
        "Claude Seat 1",
        300,
      ),
      "child-claude-2": makeTelemetry(
        "child-claude-2",
        "sub-claude-2",
        "child-claude-2",
        "app_owned",
        "claudeAgent",
        "Claude Seat 2",
        400,
      ),
      "child-claude-3": makeTelemetry(
        "child-claude-3",
        "sub-claude-3",
        "child-claude-3",
        "app_owned",
        "claudeAgent",
        "Claude Seat 3",
        500,
      ),
      "child-claude-4": makeTelemetry(
        "child-claude-4",
        "sub-claude-4",
        "child-claude-4",
        "app_owned",
        "claudeAgent",
        "Claude Seat 4",
        600,
      ),
    };

    const projection = makeTimelineProjection(threadId, rows);
    const modelSelection = projection.thread.modelSelection;
    const readModelSelection = vi.fn(() => modelSelection);
    Object.defineProperty(projection.thread, "modelSelection", { get: readModelSelection });
    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection,
      },
      subagentTelemetryByKey,
      uiPrefs: { ...DEFAULT_COCKPIT_UI_PREFS, showRawDelegationTools: false },
      expandDeferredWork,
    });

    await act(async () => {
      root.render(<Timeline threadId={threadId} fleetVisible={true} onOpenImage={vi.fn()} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(readModelSelection).toHaveBeenCalled();
    readModelSelection.mockClear();
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          ...subagentTelemetryByKey,
          unrelated: {
            ...subagentTelemetryByKey["child-claude-1"]!,
            key: "unrelated",
            subagentId: "unrelated",
            childThreadId: "unrelated",
            owningThreadId: "background-thread",
            parentThreadId: "background-thread",
          },
        },
      });
    });
    expect(readModelSelection).not.toHaveBeenCalled();

    // 1 DelegationWaveCard anchor with 6 agents and Tool details (4).
    const anchors = container.querySelectorAll('[data-wave-card-mode="anchor"]');
    expect(anchors).toHaveLength(1);
    expect(anchors[0]?.textContent).toContain("6 running");
    expect(anchors[0]?.textContent).toContain("Tool details (4)");

    // 3 timeline items total: capabilities metadata row + 1 wave card + 1 failed delegate_task row.
    expect(container.querySelectorAll(".timeline-item")).toHaveLength(3);

    // Completed capabilities lookup renders friendly label instead of raw tool name.
    expect(container.textContent).toContain("Checked model capabilities");
    expect(container.textContent).not.toContain("hobotnica.orchestrator_capabilities");

    // 0 stray completed delegate_task CommandRows at top level; failed delegate_task stays visible!
    expect(container.textContent).not.toContain("Delegate Claude 1");
    expect(container.textContent).not.toContain("Delegate Claude 4");
    expect(container.textContent).toContain("Failed delegate_task call");

    // deferredWork attached to the folded delegate_task row is preserved right beneath the wave card.
    const deferredBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Show 7 collapsed work steps"),
    );
    expect(deferredBtn).toBeDefined();
    act(() => {
      deferredBtn!.click();
    });
    expect(expandDeferredWork).toHaveBeenCalledWith(
      "cursor-folded-1",
      "tool-del-1",
      "thread-wave-fold",
    );

    // Expanding Tool details (4) reveals all 4 folded delegate_task items inside the wave drawer.
    const detailsBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Tool details (4)"),
    );
    expect(detailsBtn).toBeDefined();
    act(() => {
      detailsBtn!.click();
    });
    expect(container.querySelectorAll("[data-folded-tool-id]")).toHaveLength(4);

    // Setting uiPrefs.showRawDelegationTools = true restores all raw delegate_task rows + capabilities label.
    act(() => {
      useCockpitStore.setState({
        uiPrefs: { showRawDelegationTools: true },
      });
    });
    expect(container.textContent).toContain("Delegate Claude 1");
    expect(container.textContent).toContain("Delegate Claude 2");
    expect(container.textContent).toContain("Delegate Claude 3");
    expect(container.textContent).toContain("Delegate Claude 4");
    expect(container.textContent).toContain("hobotnica.orchestrator_capabilities");
    expect(container.textContent).not.toContain("Tool details (4)");
  });

  it("renders editorial chat rhythm without YOU or ASSISTANT headers, uses streaming caret on streaming replies, and renders ProviderIcon SVG in CommandRow", () => {
    const threadId = "thread-editorial";
    const userRow = makeUserRow(threadId, "user-1", 0, "Audit the header layout.");
    const assistantItem: WireOrchestrationV2AssistantMessageTurnItem = {
      id: "asst-1",
      type: "assistant_message",
      threadId,
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: T0,
      completedAt: null,
      updatedAt: T0,
      messageId: "msg-asst-1",
      text: "Reviewing single-row layout constraints now.",
      streaming: true,
    };
    const assistantRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: assistantItem.id,
      item: assistantItem,
    };

    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeTimelineProjection(threadId, [userRow, assistantRow]),
      },
    });

    act(() => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
    });

    // Zero YOU / ASSISTANT role headers and no old Generating pill; streaming caret is active via data-streaming="true".
    const text = container.textContent ?? "";
    expect(text).toContain("Audit the header layout.");
    expect(text).toContain("Reviewing single-row layout constraints now.");
    expect(text).not.toContain("Generating");
    expect(container.querySelector('[data-streaming="true"]')).not.toBeNull();
    expect(text).not.toMatch(/\bYOU\b/);
    expect(text).not.toMatch(/\bASSISTANT\b/);
    expect(text).not.toMatch(/\bYou\b/);
    expect(text).not.toMatch(/\bAssistant\b/);

    // Track width locks onto --stream-measure with zero 74ch mid-width caps and conversational mt-4 turn rhythm.
    const track = container.querySelector(".max-w-\\[var\\(--stream-measure\\)\\]");
    expect(track).not.toBeNull();
    expect(container.querySelector(".max-w-\\[920px\\]")).toBeNull();
    expect(container.innerHTML).not.toContain("max-w-[74ch]");
    const messageItems = container.querySelectorAll(".timeline-item-message");
    expect(messageItems).toHaveLength(2);
    expect(messageItems[1]?.className).toContain("mt-4");

    // Standalone subagent CommandRow uses SVG ProviderIcon instead of raw geometric unicode glyphs.
    const standaloneSubagent: WireOrchestrationV2SubagentTurnItem = {
      id: "sub-standalone-1",
      type: "subagent",
      threadId,
      runId: "run-1",
      nodeId: "node-2",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: "Codex Inspector",
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
      subagentId: "sub-standalone",
      childThreadId: null,
      origin: "provider_native",
      providerInstanceId: "codex",
      driver: "codex",
      prompt: "Inspect CSS tokens",
      result: "Done",
    };

    act(() => {
      root.render(
        <CommandRow threadId={threadId} item={standaloneSubagent} onOpenImage={vi.fn()} />,
      );
    });

    expect(container.querySelector('[data-provider-icon="codex"]')).not.toBeNull();
    expect(container.textContent).not.toMatch(/[◆▲●■]/u);
  });

  it("aligns Timeline to --stream-measure with left-aligned terminal › prompt blocks and long-prompt auto-fold", async () => {
    const threadId = "thread-stream-align";
    const shortUser = makeUserRow(threadId, "u-short", 0, "Keep the stream aligned.");
    const longPromptText = Array.from({ length: 12 }, (_, idx) => `Line ${idx + 1} of prompt`).join(
      "\n",
    );
    const longUser = makeUserRow(threadId, "u-long", 1, longPromptText);
    const todoRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 2,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: "todo-1",
      item: {
        id: "todo-1",
        type: "todo_list",
        threadId,
        runId: "run-1",
        nodeId: "node-todo",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running",
        title: "Plan",
        planId: "plan-1",
        explanation: "Align stream",
        startedAt: T0,
        completedAt: null,
        updatedAt: T0,
        steps: [
          { id: "s1", text: "Align edges", status: "completed" },
          { id: "s2", text: "Verify layout", status: "running" },
        ],
      },
    };
    const assistantRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 3,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: "asst-align-1",
      item: {
        id: "asst-align-1",
        type: "assistant_message",
        threadId,
        runId: "run-1",
        nodeId: "node-a1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 3,
        status: "completed",
        title: null,
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
        messageId: "msg-a1",
        text: "Everything is aligned to the single vertical stream axis.",
        streaming: false,
      },
    };

    const alignedProjection: WireOrchestrationV2ThreadProjection = {
      ...makeTimelineProjection(threadId, [shortUser, longUser, todoRow, assistantRow]),
      plans: [
        {
          id: "plan-1",
          kind: "todo_list",
          threadId,
          runId: "run-1",
          nodeId: "node-todo",
          status: "active",
          explanation: "Align stream",
          steps: [
            { id: "s1", text: "Align edges", status: "completed" },
            { id: "s2", text: "Verify layout", status: "running" },
          ],
        },
      ],
    };

    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: alignedProjection,
      },
    });

    await act(async () => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Timeline stream locks onto var(--stream-measure) with zero 920px or 74ch caps.
    const measureContainers = container.querySelectorAll(".max-w-\\[var\\(--stream-measure\\)\\]");
    expect(measureContainers.length).toBeGreaterThanOrEqual(1);
    expect(container.innerHTML).not.toContain("max-w-[920px]");
    expect(container.innerHTML).not.toContain("max-w-[74ch]");
    expect(container.innerHTML).not.toContain("text-[var(--provider-codex)]");

    // User messages render as left-aligned full-measure terminal › prompt blocks with preserved data-message-item-id.
    const userRows = container.querySelectorAll<HTMLDivElement>('[data-message-role="user"]');
    expect(userRows).toHaveLength(2);
    expect(userRows[0]?.getAttribute("data-message-item-id")).toBe("u-short");
    expect(userRows[0]?.className).not.toContain("items-end");
    const promptBox = userRows[0]?.firstElementChild as HTMLElement | null;
    expect(promptBox?.className).toContain("rounded-[var(--radius-card)]");
    expect(promptBox?.className).toContain("bg-[var(--surface-panel)]");
    expect(promptBox?.className).toContain("border-[var(--hairline-subtle)]");
    expect(promptBox?.className).not.toContain("rounded-2xl");
    expect(promptBox?.textContent).toContain("›");

    // Long user prompt folds by default with Show full message (+N lines) / Show less toggle.
    const expandBtn = Array.from(userRows[1]!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Show full message"),
    );
    expect(expandBtn).toBeDefined();
    expect(expandBtn?.textContent).toContain("+4 lines");
    expect(userRows[1]!.innerHTML).toContain("max-h-44");
    act(() => {
      expandBtn!.click();
    });
    expect(userRows[1]!.textContent).toContain("Show less");
    expect(userRows[1]!.innerHTML).not.toContain("max-h-44");
  });

  it("groups consecutive completed tool runs into collapsible borderless work-log rows while keeping standalone, running, and failed tools immediately visible", () => {
    const threadId = "thread-worklog-group";
    const makeCmd = (
      id: string,
      ordinal: number,
      title: string,
      status: "completed" | "running" | "failed",
      exitCode?: number,
      completedAt = status === "running" ? null : T0,
    ): WireOrchestrationV2ProjectedTurnItem => ({
      position: ordinal,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: id,
      item: {
        id,
        type: "command_execution",
        threadId,
        runId: "run-1",
        nodeId: `node-${id}`,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status,
        title,
        input: title,
        ...(exitCode !== undefined ? { exitCode } : {}),
        startedAt: T0,
        completedAt,
        updatedAt: T0,
      },
    });
    const makeSearch = (
      id: string,
      ordinal: number,
      pattern: string,
    ): WireOrchestrationV2ProjectedTurnItem => ({
      position: ordinal,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: id,
      item: {
        id,
        type: "file_search",
        threadId,
        runId: "run-1",
        nodeId: `node-${id}`,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: `Search ${pattern}`,
        pattern,
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
      },
    });

    const rows: WireOrchestrationV2ProjectedTurnItem[] = [
      makeUserRow(threadId, "u1", 0, "Run checks"),
      makeCmd("c1", 1, "vp fmt", "completed", 0),
      makeCmd("c2", 2, "vp lint", "completed", 0),
      makeCmd("c3", 3, "vp test", "completed", 0, "2026-11-27T10:01:05.000Z"),
      makeCmd("c-fail", 4, "vp build", "failed", 1),
      makeSearch("s1", 5, "Timeline"),
      makeSearch("s2", 6, "CommandRow"),
      makeCmd("c-run", 7, "vp dev", "running"),
      makeUserRow(threadId, "u2", 8, "One more"),
      makeCmd("c-single", 9, "git status", "completed", 0),
    ];

    useCockpitStore.setState({
      toolGroupingMode: "off",
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeTimelineProjection(threadId, rows),
      },
    });

    act(() => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
    });

    // 3 consecutive completed commands collapse into "Ran 3 commands"; 2 searches into "Searched 2 files".
    const groups = container.querySelectorAll('[data-work-log-group="true"]');
    expect(groups).toHaveLength(2);
    expect(groups[0]?.textContent).toContain("Ran 3 commands");
    expect(groups[0]?.textContent).toContain("1m 05s");
    expect(groups[1]?.textContent).toContain("Ran 2 file searches");

    // Collapsed commands are hidden until expanded, while failed, running, and standalone tools stay visible.
    expect(container.textContent).not.toContain("vp fmt");
    expect(container.textContent).toContain("vp build");
    expect(container.textContent).toContain("exit 1");
    expect(container.textContent).toContain("vp dev");
    expect(container.textContent).toContain("git status");
    expect(container.textContent).not.toContain("exit 0");

    // Expanding the command group reveals all 3 borderless command rows with no noisy "exit 0" badges.
    const cmdGroupBtn = groups[0]?.querySelector<HTMLButtonElement>("button");
    expect(cmdGroupBtn?.getAttribute("aria-expanded")).toBe("false");
    act(() => {
      cmdGroupBtn!.click();
    });
    expect(cmdGroupBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("vp fmt");
    expect(container.textContent).toContain("vp lint");
    expect(container.textContent).toContain("vp test");
    expect(container.textContent).not.toContain("exit 0");

    const running = container.querySelector<HTMLButtonElement>(
      `[data-scroll-anchor="${threadId}:c-run"] button`,
    )!;
    running.focus();
    act(() => running.click());
    expect(running.getAttribute("aria-expanded")).toBe("true");
    const scroller = container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!;
    Object.defineProperty(scroller, "scrollHeight", { value: 2000 });
    Object.defineProperty(scroller, "clientHeight", { value: 400 });
    act(() =>
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: makeTimelineProjection(
            threadId,
            rows.with(7, makeCmd("c-run", 7, "vp dev", "completed", 0)),
            T1,
          ),
        },
      })),
    );
    expect(document.activeElement).toBe(running);
    expect(running.getAttribute("aria-expanded")).toBe("true");
    expect(scroller.scrollTop).toBe(0);
    act(() => running.click());
    expect(container.textContent).toContain("1 cmd · 2 searches");
  });

  it("presents Hobotnica MCP tools with clean human labels and strips hobotnica/hobotnica-direct prefixes", () => {
    const threadId = "thread-mcp-labels";
    const makeMcpRow = (
      id: string,
      toolName: string,
      status: WireOrchestrationV2DynamicToolTurnItem["status"],
      input?: unknown,
    ): WireOrchestrationV2DynamicToolTurnItem => ({
      id,
      type: "dynamic_tool",
      threadId,
      runId: "run-1",
      nodeId: `node-${id}`,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status,
      title: toolName,
      toolName,
      input,
      startedAt: T0,
      completedAt: status === "completed" ? T0 : null,
      updatedAt: T0,
    });

    const cases: ReadonlyArray<{
      readonly item: WireOrchestrationV2DynamicToolTurnItem;
      readonly expected: string;
    }> = [
      {
        item: makeMcpRow("m1", "hobotnica.orchestrator_capabilities", "completed"),
        expected: "Checked model capabilities",
      },
      {
        item: makeMcpRow("m2", "hobotnica-direct.hobotnica_thread_wait", "completed"),
        expected: "Waited for thread",
      },
      {
        item: makeMcpRow("m3", "hobotnica.hobotnica_thread_launch", "completed"),
        expected: "Launched project thread",
      },
      {
        item: makeMcpRow("m4", "hobotnica_thread_read", "completed"),
        expected: "Read thread",
      },
      {
        item: makeMcpRow("m5", "hobotnica-direct.delegate_task", "completed"),
        expected: "Delegated child task",
      },
      {
        item: makeMcpRow("m6", "hobotnica-direct.hobotnica_thread_wait", "running"),
        expected: "Waiting for thread",
      },
      {
        item: makeMcpRow("m7", "hobotnica.hobotnica_queue", "completed", { action: "list" }),
        expected: "Listed queued messages",
      },
    ];

    for (const entry of cases) {
      act(() => {
        root.render(<CommandRow threadId={threadId} item={entry.item} onOpenImage={vi.fn()} />);
      });
      expect(container.textContent).toContain(entry.expected);
      expect(container.textContent).not.toContain("hobotnica-direct.");
      expect(container.textContent).not.toContain("hobotnica.hobotnica_");
      expect(container.textContent).not.toContain("hobotnica.orchestrator_");
    }
  });

  it("dims mid-turn narration without hover footer, computes Worked duration on final answer, groups reasoning/todo/file edits with U+2212 diff-stat chip, and computes plan delta chips", () => {
    const threadId = "thread-narration-worklog";
    const tEnd = "2026-11-27T10:00:05.000Z";
    const userRow = makeUserRow(threadId, "u-1", 0, "Refactor timeline");
    const narrationRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: "a-narration",
      item: {
        id: "a-narration",
        type: "assistant_message",
        threadId,
        runId: "run-1",
        nodeId: "n-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
        messageId: "msg-narration",
        text: "Let me inspect the files first.",
        streaming: false,
      },
    };
    const reasoningRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 2,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: "r-1",
      item: {
        id: "r-1",
        type: "reasoning",
        threadId,
        runId: "run-1",
        nodeId: "n-2",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt: T0,
        completedAt: "2026-11-27T10:00:02.000Z",
        updatedAt: "2026-11-27T10:00:02.000Z",
        text: "**Checking** `Timeline.tsx` layout",
        streaming: false,
      },
    };
    const todoRow1: WireOrchestrationV2ProjectedTurnItem = {
      position: 3,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: "t-1",
      item: {
        id: "t-1",
        type: "todo_list",
        threadId,
        runId: "run-1",
        nodeId: "n-3",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 3,
        status: "completed",
        title: null,
        planId: "plan-delta",
        startedAt: "2026-11-27T10:00:02.000Z",
        completedAt: "2026-11-27T10:00:02.000Z",
        updatedAt: "2026-11-27T10:00:02.000Z",
        steps: [
          { id: "s1", text: "Audit", status: "running" },
          { id: "s2", text: "Implement", status: "pending" },
        ],
      },
    };
    const todoRow2: WireOrchestrationV2ProjectedTurnItem = {
      position: 4,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: "t-2",
      item: {
        id: "t-2",
        type: "todo_list",
        threadId,
        runId: "run-1",
        nodeId: "n-4",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 4,
        status: "completed",
        title: null,
        planId: "plan-delta",
        startedAt: "2026-11-27T10:00:03.000Z",
        completedAt: "2026-11-27T10:00:03.000Z",
        updatedAt: "2026-11-27T10:00:03.000Z",
        steps: [
          { id: "s1", text: "Audit", status: "completed" },
          { id: "s2", text: "Implement", status: "running" },
        ],
      },
    };
    const fileChangeRow1: WireOrchestrationV2ProjectedTurnItem = {
      position: 5,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: "fc-1",
      item: {
        id: "fc-1",
        type: "file_change",
        threadId,
        runId: "run-1",
        nodeId: "n-5",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 5,
        status: "completed",
        title: null,
        startedAt: "2026-11-27T10:00:03.000Z",
        completedAt: "2026-11-27T10:00:04.200Z",
        updatedAt: "2026-11-27T10:00:04.200Z",
        fileName: "/repo/src/Timeline.tsx",
        additions: 30,
        deletions: 7,
      },
    };
    const fileChangeRow2: WireOrchestrationV2ProjectedTurnItem = {
      position: 6,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: "fc-2",
      item: {
        id: "fc-2",
        type: "file_change",
        threadId,
        runId: "run-1",
        nodeId: "n-6",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 6,
        status: "completed",
        title: null,
        startedAt: "2026-11-27T10:00:04.000Z",
        completedAt: "2026-11-27T10:00:04.200Z",
        updatedAt: "2026-11-27T10:00:04.200Z",
        fileName: "/repo/src/CommandRow.tsx",
        additions: 18,
        deletions: 5,
      },
    };
    const finalRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 7,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: "a-final",
      item: {
        id: "a-final",
        type: "assistant_message",
        threadId,
        runId: "run-1",
        nodeId: "n-7",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 7,
        status: "completed",
        title: null,
        startedAt: T0,
        completedAt: tEnd,
        updatedAt: tEnd,
        messageId: "msg-final",
        text: "All updates complete.",
        streaming: false,
      },
    };

    const projection: WireOrchestrationV2ThreadProjection = {
      ...makeTimelineProjection(threadId, [
        userRow,
        narrationRow,
        reasoningRow,
        todoRow1,
        todoRow2,
        fileChangeRow1,
        fileChangeRow2,
        finalRow,
      ]),
      runs: [
        {
          id: "run-1",
          threadId,
          ordinal: 1,
          providerInstanceId: "claudeAgent",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          providerThreadId: null,
          userMessageId: "msg-u-1",
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: T0,
          startedAt: T0,
          completedAt: tEnd,
          contextHandoffId: null,
        },
      ],
    };

    useCockpitStore.setState({
      toolGroupingMode: "off",
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection,
      },
    });

    act(() => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
    });

    // Mid-turn narration dims prose and omits hover Copy footer.
    const narrationEl = container.querySelector<HTMLElement>(
      '[data-message-item-id="a-narration"]',
    );
    expect(narrationEl?.getAttribute("data-assistant-narration")).toBe("true");
    expect(narrationEl?.innerHTML).toContain("[--prose-ink:var(--ink-secondary)]");
    expect(narrationEl?.querySelector('button[aria-label="Copy assistant response"]')).toBeNull();

    // Final answer keeps full prose ink, Copy footer, and Worked 5s duration.
    const finalEl = container.querySelector<HTMLElement>('[data-message-item-id="a-final"]');
    expect(finalEl?.getAttribute("data-assistant-narration")).toBeNull();
    expect(finalEl?.querySelector('button[aria-label="Copy assistant response"]')).not.toBeNull();
    expect(finalEl?.textContent).toContain("Worked 5s");

    // Completed reasoning + todo_list + file_change compress into one work-log group surfacing diff-stat (+48 −12) and duration (4.2s).
    const groupEl = container.querySelector<HTMLElement>('[data-work-log-group="true"]');
    expect(groupEl).not.toBeNull();
    expect(groupEl?.textContent).toContain("Edited 2 · 2 plans · 1 thought");
    expect(groupEl?.textContent).toContain("+48");
    expect(groupEl?.textContent).toContain("−12");
    expect(groupEl?.textContent).toContain("4.2s");

    // Expanding the group reveals stripped reasoning preview + plan delta chips!
    act(() => {
      groupEl!.querySelector("button")!.click();
    });
    expect(groupEl?.textContent).toContain("Thought for 2s");
    expect(groupEl?.textContent).toContain("Checking Timeline.tsx layout");
    expect(groupEl?.textContent).toContain("Plan created · 2 steps");
    expect(groupEl?.textContent).toContain("Plan · ✓ Audit → ◉ Implement");
  });

  it("replays a legacy synthesis event as a no-op and lists that seat as an ordinary member", () => {
    const threadId = "parent";
    const waveId = "wave:test";
    const parentRunId = "run-1";
    const makeTask = (id: string, seatIndex: number) => ({
      id,
      threadId,
      runId: parentRunId,
      parentNodeId: "root",
      origin: "app_owned" as const,
      createdBy: "agent" as const,
      driver: "codex",
      providerInstanceId: "codex",
      providerThreadId: null,
      childThreadId: id,
      nativeTaskRef: null,
      title: id === "legacy" ? "Combine findings" : id,
      model: "gpt-5.4",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      status: id === "legacy" ? ("running" as const) : ("completed" as const),
      prompt: "Review",
      result: null,
      startedAt: T0,
      updatedAt: T0,
      completedAt: null,
      waveId,
      seatIndex,
    });
    const projection = {
      ...makeTimelineProjection(threadId, []),
      subagents: ["primary-a", "primary-b", "legacy"].map(makeTask),
    };
    const openCompareWithKeys = vi.fn();
    const state = { ...createInitialActiveThreadState(), threadId, projection };
    const replayed = applyThreadStreamItem(state, threadId, {
      kind: "event",
      sequence: 1,
      event: {
        id: "release",
        type: "wave.synthesis.updated",
        threadId,
        runId: parentRunId,
        occurredAt: T0,
        payload: { waveId, seatIndex: 2, status: "scheduled" },
      },
    });
    expect(replayed.projection?.subagents).toBe(projection.subagents);
    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: replayed,
      openCompareWithKeys,
    });
    act(() => root.render(<FleetRail threadId={threadId} />));
    expect(container.textContent).toContain("Combine findings");
    expect(container.textContent).not.toContain("Synthesis");
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Compare Wave 1"]')!.click());
    expect(openCompareWithKeys).toHaveBeenCalledWith(threadId, [
      "primary-a",
      "primary-b",
      "legacy",
    ]);
  });

  it("preserves scroll anchor inside useLayoutEffect after loadOlderHistory commits prepended rows", async () => {
    const threadId = "thread-prepend-anchor";
    const initialRows = Array.from({ length: 600 }, (_, index) =>
      makeUserRow(threadId, `u-${index + 10}`, index + 10, `Message ${index + 10}`),
    );

    let currentScrollHeight = 1000;
    let currentScrollTop = 120;

    const loadOlderHistory = vi.fn().mockImplementation(async () => {
      await Promise.resolve();
      currentScrollHeight = 1550;
      const olderRows = [
        makeUserRow(threadId, "u-8", 8, "Older 8"),
        makeUserRow(threadId, "u-9", 9, "Older 9"),
      ];
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          hasMoreHistory: false,
          projection: makeTimelineProjection(threadId, [...olderRows, ...initialRows], T1),
        },
      }));
    });

    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        hasMoreHistory: true,
        projection: makeTimelineProjection(threadId, initialRows, T0),
      },
      scrollByThreadId: {
        [threadId]: { scrollTop: 120, followBottom: false },
      },
      loadOlderHistory,
    });

    act(() => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
    });

    const scroller = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
    Object.defineProperty(scroller, "scrollHeight", {
      get: () => currentScrollHeight,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(scroller, "scrollTop", {
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = value;
      },
      configurable: true,
    });

    const loadBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Load earlier history"),
    );
    expect(loadBtn).toBeDefined();

    await act(async () => {
      loadBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(loadOlderHistory).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-message-item-id="u-8"]')).not.toBeNull();
    expect(container.querySelectorAll("[data-message-item-id]")).toHaveLength(602);
    expect(currentScrollTop).toBe(120 + (1550 - 1000));
  });

  it("quotes a diff hunk of an expanded file change into this thread's draft", async () => {
    await Promise.all([import("./CommandRowExpanded.tsx"), import("./UnifiedDiffView.tsx")]);
    const threadId = "thread-quote-hunk";
    const user = makeUserRow(threadId, "change-1", 1, "");
    const change = {
      ...user,
      item: {
        ...user.item,
        type: "file_change" as const,
        fileName: "/repo/notes.txt",
        additions: 1,
        deletions: 0,
        diffStr: "@@ -7,1 +7,2 @@\n keep\n+added",
      },
    } as unknown as WireOrchestrationV2ProjectedTurnItem;
    useCockpitStore.setState({
      toolGroupingMode: "off",
      draftsByThreadId: {},
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeTimelineProjection(threadId, [change]),
      },
    });
    const onQuoteTarget = vi.fn();
    act(() =>
      root.render(
        <Timeline threadId={threadId} onOpenImage={vi.fn()} onQuoteTarget={onQuoteTarget} />,
      ),
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-scroll-anchor] button")!.click();
      await flushMicrotasks();
    });
    act(() => container.querySelector<HTMLButtonElement>("[data-quote-in-reply]")!.click());

    const draft = useCockpitStore.getState().draftsByThreadId[threadId]!.text;
    expect(draft).toContain("notes.txt:7-8`\n>\n> ```diff\n>  keep\n> +added\n> ```");
    expect(onQuoteTarget).toHaveBeenCalledExactlyOnceWith(threadId);
  });

  it("renders lazy UnifiedDiffView on file_change, single-well CommandExecutionExpanded with droppedLines banner, and hides redundant bars on completed send_to_user", async () => {
    await Promise.all([import("./CommandRowExpanded.tsx"), import("./UnifiedDiffView.tsx")]);
    const threadId = "thread-cmd-craft";
    const fileChangeItem = {
      id: "fc-diff-1",
      type: "file_change" as const,
      threadId,
      runId: "run-1",
      nodeId: "n-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
      fileName: "/repo/apps/cockpit/src/components/CommandRow.tsx",
      additions: 4,
      deletions: 0,
      diffStr: "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n export { a };",
    };

    act(() => {
      root.render(
        <CommandRow
          key="fc-diff-1"
          threadId={threadId}
          item={fileChangeItem}
          projectRoot="/repo"
          onOpenImage={vi.fn()}
        />,
      );
    });

    // Relativized dir/basename split and omitted 0 deletions count.
    expect(container.textContent).toContain("apps/cockpit/src/components/");
    expect(container.textContent).toContain("CommandRow.tsx");
    expect(container.textContent).toContain("+4");
    expect(container.textContent).not.toContain("−0");

    await act(async () => {
      container.querySelector("button")!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".cockpit-diff")).not.toBeNull();
    expect(container.querySelector('button[aria-label="Copy diff"]')).not.toBeNull();

    // CommandExecutionExpanded shows droppedLines truncation banner and Loading output for omitted output.
    const cmdItem = {
      id: "cmd-trunc-1",
      type: "command_execution" as const,
      threadId,
      runId: "run-1",
      nodeId: "n-2",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed" as const,
      title: null,
      startedAt: T0,
      completedAt: "2026-11-27T10:00:03.500Z",
      updatedAt: "2026-11-27T10:00:03.500Z",
      input: "vp test run",
      outputOmitted: true,
      exitCode: 0,
    };

    const subscribeCommandOutput = vi.fn();
    const unsubscribeCommandOutput = vi.fn();
    useCockpitStore.setState({
      subscribeCommandOutput,
      unsubscribeCommandOutput,
      commandOutputsByItemId: {},
    });

    act(() => {
      root.render(
        <CommandRow key="cmd-trunc-1" threadId={threadId} item={cmdItem} onOpenImage={vi.fn()} />,
      );
    });
    await act(async () => {
      container.querySelector("button")!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Loading output...");

    act(() => {
      useCockpitStore.setState({
        commandOutputsByItemId: {
          [commandOutputKey(threadId, "cmd-trunc-1")]: {
            itemId: "cmd-trunc-1",
            threadId,
            text: "PASS all tests",
            truncated: true,
            droppedLines: 42,
            running: false,
          },
        },
      });
    });
    expect(container.textContent).toContain("Earlier 42 lines truncated · showing live tail");
    expect(container.textContent).toContain("PASS all tests");
    expect(container.textContent).toContain("exit 0");
    expect(container.textContent).toContain("3.5s");

    // Completed send_to_user hides redundant bottom "Sent message" bar while allowing Inspect toggle.
    const sentItem: WireOrchestrationV2DynamicToolTurnItem = {
      id: "tool-sent-1",
      type: "dynamic_tool",
      threadId,
      runId: "run-1",
      nodeId: "n-3",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 3,
      status: "completed",
      title: "send_to_user",
      toolName: "send_to_user",
      input: { message: "Check this draft" },
      output: { sentMessage: "Check this draft" },
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    };

    act(() => {
      root.render(
        <CommandRow key="tool-sent-1" threadId={threadId} item={sentItem} onOpenImage={vi.fn()} />,
      );
    });
    expect(container.textContent).toContain("Check this draft");
    expect(container.textContent).not.toContain("Sent message");
    const inspectBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Inspect tool call"]',
    );
    expect(inspectBtn).not.toBeNull();
    await act(async () => {
      inspectBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Input");
    // Expanded dynamic tool sections flatten nested --surface-canvas wells inside --surface-panel drawers.
    expect(container.innerHTML).not.toContain("bg-[var(--surface-canvas)]");
  });

  it("hardens Timeline main scroller with overflow-x-hidden without rendering a legacy task list inside Timeline", async () => {
    const threadId = "thread-rcb-inspect";
    const inspectSubagent = vi.fn();
    const setFleetRailOpen = vi.fn();

    const projection = makeTimelineProjection(threadId, [
      makeUserRow(threadId, "u-1", 1, "Launch fleet"),
    ]);

    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection,
      },
      inspectedChild: {
        ...useCockpitStore.getState().inspectedChild,
        target: {
          key: "child-1",
          owningThreadId: threadId,
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
      },
      subagentTelemetryByKey: {
        "child-1": {
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: threadId,
          parentThreadId: threadId,
          childThreadId: "child-1",
          origin: "app_owned",
          waveId: "run-1:wave-0",
          role: "reviewer",
          title: "Reviewer",
          providerDriver: "codex",
          providerInstanceId: "codex",
          model: "gpt-5.4",
          nativeSessionId: null,
          cwd: "/repo",
          projectName: "Repo",
          phase: "thinking",
          activeToolName: null,
          currentActivityLabel: "Reviewing",
          latestSnippet: null,
          workingSet: [],
          planProgress: null,
          tokenUsage: null,
          pendingActions: [],
          startedAtMs: Date.parse(T0),
          updatedAtMs: Date.parse(T0) + 1_000,
          completedAtMs: null,
        },
      },
      inspectSubagent,
      setFleetRailOpen,
    });

    act(() => {
      root.render(<Timeline threadId={threadId} fleetVisible={false} onOpenImage={vi.fn()} />);
    });

    const scroller = container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!;
    expect(scroller).not.toBeNull();
    expect(scroller.className).toContain("overflow-x-hidden");
    expect(scroller.className).toContain("overflow-y-auto");
    expect(container.querySelector('section[aria-label="Task list"]')).toBeNull();
    expect(inspectSubagent).not.toHaveBeenCalled();
    expect(setFleetRailOpen).not.toHaveBeenCalled();
  });

  it("keeps trackpad upward intent from being snapped back by ResizeObserver growth while streaming", () => {
    const observer = mockResizeObserver();

    try {
      const threadId = "thread-trackpad";
      useCockpitStore.setState({
        activeThreadId: threadId,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId,
          projection: makeTimelineProjection(threadId, [
            makeUserRow(threadId, "u-0", 0, "Prompt"),
            makeAssistantRow(threadId, "live", 1, { streaming: true }),
          ]),
        },
      });
      act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));

      const scroller = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
      let currentScrollHeight = 1000;
      let currentScrollTop = 600;
      Object.defineProperty(scroller, "scrollHeight", {
        get: () => currentScrollHeight,
        configurable: true,
      });
      Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
      Object.defineProperty(scroller, "scrollTop", {
        get: () => currentScrollTop,
        set: (value: number) => {
          currentScrollTop = value;
        },
        configurable: true,
      });
      const grow = (height: number) => {
        currentScrollHeight = height;
        act(() => observer.resizeCallback!());
      };
      const scrollTo = (top: number) => {
        act(() => {
          scroller.scrollTop = top;
          scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
        });
      };

      grow(1400);
      expect(scroller.scrollTop).toBe(1000);

      // A 2px trackpad nudge upward stays inside the 4px follow epsilon but must still disengage follow.
      scrollTo(998);
      grow(1500);
      expect(scroller.scrollTop).toBe(998);

      // Re-engage at the bottom, then an upward wheel delta lands before its scroll event.
      scrollTo(1100);
      grow(1600);
      expect(scroller.scrollTop).toBe(1200);
      act(() => {
        scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -3, bubbles: true }));
      });
      grow(1700);
      expect(scroller.scrollTop).toBe(1200);

      // Scrolling back to the exact bottom resumes following.
      scrollTo(1300);
      grow(1800);
      expect(scroller.scrollTop).toBe(1400);
    } finally {
      observer.restore();
    }
  });

  it("persists the viewport as an { itemKey, offsetPx } anchor and restores it on revisit despite content-visibility drift", () => {
    vi.useFakeTimers();
    const observer = mockResizeObserver();

    const threadId = "thread-anchor";
    const rows = Array.from({ length: 10 }, (_, index) =>
      makeUserRow(threadId, `u-${index}`, index, `Message ${index}`),
    );
    const anchorKeys = rows.map((row) => `${row.sourceThreadId}:${row.sourceItemId}`);
    let rowHeight = 100;
    const rect = (top: number, height: number) =>
      ({ top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top }) as DOMRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this.classList.contains("scrollbar-gutter-both")) return rect(100, 400);
      const key = this.getAttribute("data-scroll-anchor");
      const scrollerEl = this.closest<HTMLElement>(".scrollbar-gutter-both");
      if (key === null || scrollerEl === null) return rect(0, 0);
      const top = 100 + anchorKeys.indexOf(key) * rowHeight - scrollerEl.scrollTop;
      return rect(top, rowHeight);
    });

    const setThreadScrollPosition = vi.fn();
    const mount = () => {
      useCockpitStore.setState({
        activeThreadId: threadId,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId,
          projection: makeTimelineProjection(threadId, rows),
        },
        setThreadScrollPosition,
      });
      act(() =>
        root.render(<Timeline key={rowHeight} threadId={threadId} onOpenImage={vi.fn()} />),
      );
      const scroller = container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!;
      Object.defineProperty(scroller, "scrollHeight", { value: 2000, configurable: true });
      Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
      return scroller;
    };

    try {
      const first = mount();
      act(() => {
        first.scrollTop = 350;
        first.dispatchEvent(new Event("scroll", { bubbles: true }));
        vi.advanceTimersByTime(250);
      });
      const persisted = {
        scrollTop: 350,
        followBottom: false,
        anchor: { itemKey: `${threadId}:u-3`, offsetPx: -50 },
      };
      expect(setThreadScrollPosition).toHaveBeenCalledTimes(1);
      expect(setThreadScrollPosition).toHaveBeenCalledWith(threadId, persisted);
      useCockpitStore.setState({ scrollByThreadId: { [threadId]: persisted } });

      // Revisit with rows above the anchor laid out at a different (placeholder) height.
      rowHeight = 60;
      const revisited = mount();
      expect(revisited).not.toBe(first);
      expect(revisited.scrollTop).toBe(230);

      // Rows above re-measure after mount; the held anchor is re-applied until the user scrolls.
      rowHeight = 80;
      act(() => observer.resizeCallback!());
      expect(revisited.scrollTop).toBe(290);

      act(() => {
        revisited.dispatchEvent(new WheelEvent("wheel", { deltaY: 3, bubbles: true }));
      });
      rowHeight = 100;
      act(() => observer.resizeCallback!());
      expect(revisited.scrollTop).toBe(290);
    } finally {
      observer.restore();
    }
  });

  it("keeps following when wheel-up lands on a nested scroller or on non-overflowing content", () => {
    const observer = mockResizeObserver();

    try {
      const threadId = "thread-nested-wheel";
      useCockpitStore.setState({
        activeThreadId: threadId,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId,
          projection: makeTimelineProjection(threadId, [
            makeUserRow(threadId, "u-0", 0, "Prompt"),
            makeAssistantRow(threadId, "live", 1, { streaming: true }),
          ]),
        },
      });
      act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));

      const scroller = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
      let currentScrollHeight = 300;
      let currentScrollTop = 0;
      Object.defineProperty(scroller, "scrollHeight", {
        get: () => currentScrollHeight,
        configurable: true,
      });
      Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
      Object.defineProperty(scroller, "scrollTop", {
        get: () => currentScrollTop,
        set: (value: number) => {
          currentScrollTop = value;
        },
        configurable: true,
      });
      const grow = (height: number) => {
        currentScrollHeight = height;
        act(() => observer.resizeCallback!());
      };
      const wheelUp = (target: Element, deltaX = 0) => {
        act(() => {
          target.dispatchEvent(new WheelEvent("wheel", { deltaX, deltaY: -3, bubbles: true }));
        });
      };

      // Short content cannot scroll, so an upward wheel is not an intent to leave the bottom.
      wheelUp(scroller);
      grow(1000);
      expect(scroller.scrollTop).toBe(600);

      // A nested code block that can still scroll up consumes the wheel; the stream keeps following.
      const pre = document.createElement("pre");
      pre.style.overflowY = "auto";
      let preScrollTop = 50;
      Object.defineProperty(pre, "scrollHeight", { value: 300, configurable: true });
      Object.defineProperty(pre, "clientHeight", { value: 100, configurable: true });
      Object.defineProperty(pre, "scrollTop", { get: () => preScrollTop, configurable: true });
      container.querySelector('[data-message-item-id="live"]')!.appendChild(pre);
      wheelUp(pre);
      grow(1200);
      expect(scroller.scrollTop).toBe(800);

      // Horizontal-dominant trackpad gestures do not drop follow either.
      wheelUp(scroller, 12);
      grow(1300);
      expect(scroller.scrollTop).toBe(900);

      // Once the nested scroller is at its top, the wheel chains to the stream and drops follow.
      preScrollTop = 0;
      wheelUp(pre);
      grow(1400);
      expect(scroller.scrollTop).toBe(900);
    } finally {
      observer.restore();
    }
  });

  it("ignores its own programmatic scroll events and releases a restored anchor on keyboard or scrollbar scrolling", () => {
    vi.useFakeTimers();
    const observer = mockResizeObserver();

    const threadId = "thread-anchor-release";
    const rows = Array.from({ length: 10 }, (_, index) =>
      makeUserRow(threadId, `u-${index}`, index, `Message ${index}`),
    );
    const anchorKeys = rows.map((row) => `${row.sourceThreadId}:${row.sourceItemId}`);
    let rowHeight = 60;
    const rect = (top: number, height: number) =>
      ({ top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top }) as DOMRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this.classList.contains("scrollbar-gutter-both")) return rect(100, 400);
      const key = this.getAttribute("data-scroll-anchor");
      const scrollerEl = this.closest<HTMLElement>(".scrollbar-gutter-both");
      if (key === null || scrollerEl === null) return rect(0, 0);
      return rect(100 + anchorKeys.indexOf(key) * rowHeight - scrollerEl.scrollTop, rowHeight);
    });

    const setThreadScrollPosition = vi.fn();
    const persisted = {
      scrollTop: 350,
      followBottom: false,
      anchor: { itemKey: `${threadId}:u-3`, offsetPx: -50 },
    };
    let mountKey = 0;
    const mount = () => {
      rowHeight = 60;
      mountKey += 1;
      useCockpitStore.setState({
        activeThreadId: threadId,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId,
          projection: makeTimelineProjection(threadId, rows),
        },
        scrollByThreadId: { [threadId]: persisted },
        setThreadScrollPosition,
      });
      act(() => root.render(<Timeline key={mountKey} threadId={threadId} onOpenImage={vi.fn()} />));
      const scroller = container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!;
      Object.defineProperty(scroller, "scrollHeight", { value: 2000, configurable: true });
      Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
      return scroller;
    };
    const remeasure = (height: number) => {
      rowHeight = height;
      act(() => observer.resizeCallback!());
    };
    const scrollEvent = (scroller: HTMLElement) => {
      act(() => {
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
        vi.advanceTimersByTime(250);
      });
    };

    try {
      const scroller = mount();
      expect(scroller.scrollTop).toBe(230);

      // The async scroll event echoing the restore write neither persists nor releases the anchor.
      scrollEvent(scroller);
      expect(setThreadScrollPosition).not.toHaveBeenCalled();
      remeasure(80);
      expect(scroller.scrollTop).toBe(290);
      scrollEvent(scroller);
      expect(setThreadScrollPosition).not.toHaveBeenCalled();

      // A scroll the hook did not write (keyboard, scrollbar drag, find-in-page) releases the anchor.
      scroller.scrollTop = 600;
      scrollEvent(scroller);
      expect(setThreadScrollPosition).toHaveBeenCalledTimes(1);
      expect(setThreadScrollPosition).toHaveBeenLastCalledWith(
        threadId,
        expect.objectContaining({ scrollTop: 600, followBottom: false }),
      );
      remeasure(100);
      expect(scroller.scrollTop).toBe(600);

      // A scroll key on the stream releases the anchor before its scroll event lands.
      const revisited = mount();
      expect(revisited.scrollTop).toBe(230);
      act(() => {
        revisited.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
      });
      remeasure(80);
      expect(revisited.scrollTop).toBe(230);
    } finally {
      observer.restore();
    }
  });

  it("captures current scroll before persistence and restores it once on a same-thread return", () => {
    const threadId = "thread-attention-scroll";
    const projection = makeTimelineProjection(threadId, [
      makeUserRow(threadId, "u-1", 0, "Original work"),
    ]);
    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: { ...createInitialActiveThreadState(), threadId, projection },
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: { [threadId]: { ...projection.thread } as WireOrchestrationV2ThreadShell },
      },
      scrollByThreadId: { [threadId]: { scrollTop: 5, followBottom: false } },
    });
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
    const scroller = container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!;
    Object.defineProperty(scroller, "scrollHeight", { value: 2000 });
    Object.defineProperty(scroller, "clientHeight", { value: 400 });
    const scroll = (top: number) =>
      act(() => {
        scroller.scrollTop = top;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
    scroll(270);
    expect(useCockpitStore.getState().scrollByThreadId[threadId]?.scrollTop).toBe(5);
    act(() => useCockpitStore.getState().jumpToAttention(threadId));
    expect(useCockpitStore.getState().attentionReturnPoint?.scroll?.scrollTop).toBe(270);

    scroll(810);
    act(() => useCockpitStore.getState().returnToInterruptedWork());
    expect(scroller.scrollTop).toBe(270);
    expect(useCockpitStore.getState().attentionScrollRestores.timeline).toBeUndefined();
    scroll(390);
    act(() => useCockpitStore.getState().returnToInterruptedWork());
    expect(scroller.scrollTop).toBe(390);
  });

  it("returns from B to an unloaded row in A before the draft or scroll debounce fires", async () => {
    const threadId = "A";
    const rows = Array.from({ length: 10 }, (_, i) =>
      makeUserRow(threadId, `u-${i}`, i, `Message ${i}`),
    );
    const live = makeAssistantRow(threadId, "live", 10, { streaming: true });
    let rowHeight = 100;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const scroller = this.closest<HTMLElement>(".scrollbar-gutter-both");
      const key = this.getAttribute("data-scroll-anchor");
      const top =
        !scroller || !key
          ? 0
          : rows.findIndex((row) => key === `A:${row.sourceItemId}`) * rowHeight -
            scroller.scrollTop;
      return { top, bottom: top + rowHeight } as DOMRect;
    });
    const open = async (
      id: string,
      items: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>,
      historyCursor: string | null = null,
    ) => {
      await act(async () => {
        useCockpitStore.getState().selectThread(id);
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            projection: makeTimelineProjection(id, items),
            historyCursor,
            hasMoreHistory: historyCursor !== null,
          },
        }));
        root.render(<Timeline key={id} threadId={id} onOpenImage={vi.fn()} />);
      });
      return container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!;
    };
    const first = await open(threadId, rows);
    Object.defineProperty(first, "scrollHeight", { value: 1000 });
    Object.defineProperty(first, "clientHeight", { value: 200 });
    act(() => {
      useCockpitStore
        .getState()
        .updateThreadDraft(threadId, (draft) => ({ ...draft, text: "unfinished" }));
      first.scrollTop = 350;
      first.dispatchEvent(new Event("scroll"));
    });
    await open("B", [makeUserRow("B", "b", 0, "Other thread")]);
    const loadOlderHistory = vi.fn(async () => {
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: makeTimelineProjection(threadId, [...rows, live]),
          historyCursor: "still-older",
        },
      }));
    });
    act(() => useCockpitStore.setState({ loadOlderHistory }));
    rowHeight = 60;
    const restored = await open(threadId, [live], "missing");
    expect(loadOlderHistory).toHaveBeenCalledOnce();
    expect(restored.scrollTop).toBe(230);
    expect(useCockpitStore.getState().draftsByThreadId.A?.text).toBe("unfinished");
    rowHeight = 90;
    act(() =>
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: makeTimelineProjection(
            threadId,
            [...rows, { ...live, item: { ...live.item, text: "streamed" } }],
            T1,
          ),
        },
      })),
    );
    expect(restored.scrollTop).toBe(320);
    expect(container.textContent).toContain("streamed");
  });

  it.each(["switch", "PageUp", "wheel"])(
    "cancels an in-flight anchor lookup on %s",
    async (intent) => {
      const threadId = "cancel";
      const loadOlderHistory = vi.fn(async (_signal?: AbortSignal) => {
        useCockpitStore.setState((state) => ({
          activeThread: { ...state.activeThread, loadingOlderHistory: true },
        }));
      });
      useCockpitStore.setState({
        activeThreadId: threadId,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId,
          historyCursor: "first",
          hasMoreHistory: true,
          projection: makeTimelineProjection(threadId, [makeUserRow(threadId, "tail", 1, "Tail")]),
        },
        loadOlderHistory,
        attentionScrollRestores: {
          timeline: {
            key: threadId,
            position: {
              scrollTop: 935,
              followBottom: false,
              anchor: { itemKey: "cancel:missing", offsetPx: -10 },
            },
          },
        },
      });
      await act(async () => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
      const scroller = container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!;
      Object.defineProperty(scroller, "scrollHeight", { value: 2000 });
      Object.defineProperty(scroller, "clientHeight", { value: 400 });
      scroller.scrollTop = 120;
      act(() => {
        if (intent === "switch") root.render(null);
        else if (intent === "wheel")
          scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 10 }));
        else scroller.dispatchEvent(new KeyboardEvent("keydown", { key: intent, bubbles: true }));
      });
      expect(loadOlderHistory.mock.calls[0]?.[0]?.aborted).toBe(true);
      if (intent === "switch") return;
      expect(useCockpitStore.getState().attentionScrollRestores.timeline).toBeUndefined();
      act(() =>
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            loadingOlderHistory: false,
            historyCursor: "second",
          },
        })),
      );
      expect(loadOlderHistory).toHaveBeenCalledOnce();
      expect(scroller.scrollTop).toBe(120);
    },
  );

  it.each(["cycle", "limit"])(
    "bounds automatic history paging on cursor %s and falls back to pixels",
    async (mode) => {
      const threadId = "bounded";
      const cursors = mode === "cycle" ? ["1", "0"] : ["1", "2", "3", "4", "5"];
      const loadOlderHistory = vi.fn(async () => {
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            historyCursor: cursors.shift() ?? null,
          },
        }));
      });
      useCockpitStore.setState({
        activeThreadId: threadId,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId,
          historyCursor: "0",
          hasMoreHistory: true,
          projection: makeTimelineProjection(threadId, [makeUserRow(threadId, "tail", 1, "Tail")]),
        },
        loadOlderHistory,
        scrollByThreadId: {
          [threadId]: {
            scrollTop: 175,
            followBottom: false,
            anchor: { itemKey: "bounded:missing", offsetPx: 0 },
          },
        },
      });
      await act(async () => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
      expect(loadOlderHistory).toHaveBeenCalledTimes(mode === "cycle" ? 2 : 4);
      expect(container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!.scrollTop).toBe(
        175,
      );
    },
  );

  it("restores a command folded into a tool group outside the live window without paging", async () => {
    const threadId = "grouped";
    const commands = ["first", "finished"].map((id, index) => {
      const row = makeUserRow(threadId, id, index, id);
      return { ...row, item: { ...row.item, type: "command_execution" as const, input: id } };
    });
    const tail = Array.from({ length: 600 }, (_, i) =>
      makeUserRow(threadId, `u-${i}`, i + 2, "Later"),
    );
    const loadOlderHistory = vi.fn(async () => {});
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const top = this.hasAttribute("data-work-log-group") ? 80 : 0;
      return { top, bottom: top + 30 } as DOMRect;
    });
    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeTimelineProjection(threadId, [...commands, ...tail]),
        historyCursor: "older",
        hasMoreHistory: true,
      },
      loadOlderHistory,
      scrollByThreadId: {
        [threadId]: {
          scrollTop: 999,
          followBottom: false,
          anchor: { itemKey: "grouped:finished", offsetPx: -120 },
        },
      },
    });
    await act(async () => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
    expect(loadOlderHistory).not.toHaveBeenCalled();
    expect(container.querySelector("[data-work-log-group]")).not.toBeNull();
    expect(container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!.scrollTop).toBe(80);
  });

  it("widens the live window and reloads paged history for an interrupted-work anchor", async () => {
    const threadId = "thread-anchor-window";
    const rows = Array.from({ length: 700 }, (_, index) =>
      makeUserRow(threadId, `u-${index}`, index, `Message ${index}`),
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const scrollerEl = this.closest<HTMLElement>(".scrollbar-gutter-both");
      const isScroller = this.classList.contains("scrollbar-gutter-both");
      const anchorIndex =
        scrollerEl === null || isScroller ? -1 : scrollAnchorIndex(scrollerEl, this);
      const top = isScroller ? 100 : 100 + anchorIndex * 100 - scrollerEl!.scrollTop;
      return {
        top,
        bottom: top + 100,
        left: 0,
        right: 0,
        width: 0,
        height: 100,
        x: 0,
        y: top,
      } as DOMRect;
    });
    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeTimelineProjection(threadId, rows),
      },
      scrollByThreadId: {
        [threadId]: {
          scrollTop: 9999,
          followBottom: false,
          anchor: { itemKey: `${threadId}:u-50`, offsetPx: -50 },
        },
      },
    });
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));

    const scroller = container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!;
    expect(container.querySelector('[data-message-item-id="u-50"]')).not.toBeNull();
    expect(container.querySelector('[data-message-item-id="u-49"]')).toBeNull();
    expect(container.querySelectorAll("[data-message-item-id]")).toHaveLength(650);
    expect(
      Array.from(container.querySelectorAll("button"), (button) => button.textContent),
    ).toContain("Show earlier 50 items");
    expect(scroller.scrollTop).toBe(50);

    const earlier = makeUserRow(threadId, "older", -1, "Earlier page");
    const loadOlderHistory = vi.fn(async () => {
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          historyCursor: null,
          hasMoreHistory: false,
          projection: makeTimelineProjection(threadId, [earlier, ...rows]),
        },
      }));
    });
    await act(async () =>
      useCockpitStore.setState((state) => ({
        loadOlderHistory,
        activeThread: {
          ...state.activeThread,
          historyCursor: "earlier-page",
          hasMoreHistory: true,
        },
        attentionScrollRestores: {
          timeline: {
            key: threadId,
            position: {
              scrollTop: 9999,
              followBottom: false,
              anchor: { itemKey: `${threadId}:older`, offsetPx: -20 },
            },
          },
        },
      })),
    );
    expect(loadOlderHistory).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-message-item-id="older"]')).not.toBeNull();
    expect(scroller.scrollTop).toBe(20);
    expect(useCockpitStore.getState().attentionScrollRestores.timeline).toBeUndefined();
  });

  it("leaves active-run status to the Composer strip, keeps 160px of stream, and renders calm transient states", () => {
    const threadId = "thread-calm";
    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: { ...createInitialActiveThreadState(), threadId, projection: null },
    });
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
    expect(container.firstElementChild?.className).toContain("min-h-[min(160px,28vh)]");
    const loading = container.querySelector<HTMLElement>('[role="status"]')!;
    expect(loading.textContent).toBe("Synchronizing thread stream...");
    expect(loading.className).not.toContain("border");
    expect(loading.className).not.toContain("bg-[var(--surface-panel)]");

    act(() => {
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, error: "Thread stream failed" },
      }));
    });
    const failure = container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(failure.textContent).toBe("Thread stream failed");
    expect(failure.className).toContain("border-l-[var(--status-failed)]");

    const emptyProjection = makeTimelineProjection(threadId, []);
    act(() => {
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, error: null, projection: emptyProjection },
      }));
    });
    const empty = Array.from(container.querySelectorAll("p")).find((el) =>
      el.textContent?.startsWith("No messages on this thread yet"),
    )!;
    expect(empty).toBeDefined();
    expect(empty.className).not.toContain("border");

    const activeProjection: WireOrchestrationV2ThreadProjection = {
      ...makeTimelineProjection(threadId, [makeUserRow(threadId, "u-1", 0, "Go")]),
      runs: [
        {
          id: "run-1",
          threadId,
          ordinal: 1,
          providerInstanceId: "claudeAgent",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          providerThreadId: null,
          userMessageId: "msg-u-1",
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: T0,
          startedAt: T0,
          completedAt: null,
          contextHandoffId: null,
        },
      ],
    };
    act(() => {
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, projection: activeProjection },
      }));
    });
    expect(container.querySelector('[data-stream-status="true"]')).toBeNull();
    expect(container.textContent).not.toContain("Working");
  });
});

describe("Timeline wave collapsing", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  it("collapses consecutive agents into one wave and keeps following when arrows move focus", async () => {
    await import("./DelegationWaveCard.tsx");
    const subRow1: WireOrchestrationV2ProjectedTurnItem = {
      position: 0,
      visibility: "local",
      sourceThreadId: "thread-wave",
      sourceItemId: "item-sub-1",
      item: {
        id: "item-sub-1",
        type: "subagent",
        threadId: "thread-wave",
        runId: "run-w1",
        nodeId: "node-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: "Reviewer A",
        startedAt: FIXTURE_T0,
        completedAt: null,
        updatedAt: FIXTURE_T0,
        subagentId: "sub-a",
        childThreadId: "child-a",
        origin: "app_owned",
        providerInstanceId: "codex",
        driver: "codex",
        prompt: "Review security",
        progress: "Scanning files",
        result: null,
      },
    };
    const subRow2: WireOrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: "thread-wave",
      sourceItemId: "item-sub-2",
      item: {
        id: "item-sub-2",
        type: "subagent",
        threadId: "thread-wave",
        runId: "run-w1",
        nodeId: "node-2",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running",
        title: "Reviewer B",
        startedAt: FIXTURE_T0,
        completedAt: null,
        updatedAt: FIXTURE_T0,
        subagentId: "sub-b",
        childThreadId: "child-b",
        origin: "app_owned",
        providerInstanceId: "claudeAgent",
        driver: "claudeAgent",
        prompt: "Review performance",
        progress: "Checking loops",
        result: null,
      },
    };

    const projection = makeProjection("thread-wave", {
      visibleTurnItems: [subRow1, subRow2],
      turnItems: [subRow1.item, subRow2.item],
    });

    useCockpitStore.setState({
      activeThreadId: "thread-wave",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-wave",
        projection,
      },
    });

    await act(async () => {
      root.render(<Timeline threadId="thread-wave" onOpenImage={vi.fn()} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Two consecutive subagent rows in run-w1:wave-0 collapse into exactly ONE wave anchor.
    const timelineItems = container.querySelectorAll(".timeline-item");
    expect(timelineItems.length).toBe(1);
    expect(container.textContent).toContain("Wave 1");

    const scroller = container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!;
    const agents = container.querySelectorAll<HTMLButtonElement>("[data-wave-inspect]");
    let height = 1000;
    Object.defineProperty(scroller, "scrollHeight", { get: () => height });
    Object.defineProperty(scroller, "clientHeight", { value: 400 });
    scroller.scrollTop = 600;
    act(() => {
      agents[1]!.focus();
      agents[1]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(agents[0]);
    height += 100;
    act(() =>
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, projection: { ...projection, updatedAt: T1 } },
      })),
    );
    expect(scroller.scrollTop).toBe(700);
  });
});

describe("Timeline signal spine and HUD stamps", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  const threadId = "thread-spine";
  const base = (id: string, ordinal: number) => ({
    id,
    threadId,
    runId: "run-1",
    nodeId: `node-${id}`,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    title: null,
    startedAt: T0,
    updatedAt: T0,
  });
  const row = (item: WireOrchestrationV2ProjectedTurnItem["item"]) =>
    ({
      position: item.ordinal,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    }) satisfies WireOrchestrationV2ProjectedTurnItem;
  const command = (
    id: string,
    ordinal: number,
    input: string,
    status: "completed" | "failed" | "running",
    exitCode?: number,
  ): WireOrchestrationV2ProjectedTurnItem["item"] => ({
    ...base(id, ordinal),
    type: "command_execution",
    status,
    input,
    ...(exitCode === undefined ? {} : { exitCode }),
    completedAt: status === "running" ? null : T0,
  });

  it("colors each tool family's 2px spine and stamps running, failed, and edit rows", () => {
    const items: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem["item"]> = [
      command("cmd-run", 1, "FOO=1 /usr/bin/grep -rn spine src", "running"),
      command("cmd-fail", 2, "vp build", "failed", 1),
      {
        ...base("edit-1", 3),
        type: "file_change",
        status: "completed",
        completedAt: T0,
        fileName: "/repo/src/Timeline.tsx",
        additions: 42,
        deletions: 7,
      },
      {
        ...base("find-1", 4),
        type: "file_search",
        status: "completed",
        completedAt: T0,
        pattern: "hud-signal",
      },
      {
        ...base("web-1", 5),
        type: "web_search",
        status: "completed",
        completedAt: T0,
        patterns: ["nightrunner"],
      },
    ];
    act(() => {
      root.render(
        <>
          {items.map((item) => (
            <CommandRow key={item.id} threadId={threadId} item={item} onOpenImage={vi.fn()} />
          ))}
        </>,
      );
    });

    const signals = Array.from(container.querySelectorAll<HTMLElement>("button.hud-signal")).map(
      (button) => [button.dataset.signal, button.dataset.running ?? null],
    );
    expect(signals).toEqual([
      ["command", "true"],
      ["failed", null],
      ["file_change", null],
      ["search", null],
      ["web", null],
    ]);

    const tags = Array.from(container.querySelectorAll<HTMLElement>(".hud-tag")).map((tag) => [
      tag.dataset.tone,
      tag.textContent,
    ]);
    expect(tags).toEqual([
      ["cyan", "TOOL_RUN · grep"],
      ["fail", "Fail · exit 1"],
    ]);

    const editRow = container.querySelectorAll("button.hud-signal")[2]!;
    expect(editRow.textContent).toContain("+42 −7");
    expect(editRow.querySelector("[data-diff-ratio]")?.getAttribute("data-diff-ratio")).toBe(
      "9/10",
    );
    expect(editRow.querySelector("[data-diff-ratio]")?.getAttribute("height")).toBe("6");
  });

  it("frames operator turns with a mono index, tints the assistant spine by provider, and stamps edit groups", () => {
    const rows: WireOrchestrationV2ProjectedTurnItem[] = [
      {
        ...makeUserRow(threadId, "u1", 0, "Ship it"),
        item: {
          ...makeUserRow(threadId, "u1", 0, "Ship it").item,
          freshContext: true,
          inputIntent: "steer",
          providerTurnId: "turn-1",
        },
      },
      row({
        ...base("fc-a", 1),
        type: "file_change",
        status: "completed",
        completedAt: T0,
        fileName: "/repo/a.ts",
        additions: 10,
        deletions: 10,
      }),
      row({
        ...base("fc-b", 2),
        type: "file_change",
        status: "completed",
        completedAt: T0,
        fileName: "/repo/b.ts",
        additions: 5,
        deletions: 0,
      }),
      makeAssistantRow(threadId, "a1", 3, { text: "Done." }),
    ];
    useCockpitStore.setState({
      activeThreadId: threadId,
      toolGroupingMode: "routine",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeTimelineProjection(threadId, rows),
      },
    });
    act(() => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
    });

    const user = container.querySelector<HTMLElement>('[data-message-role="user"]')!;
    const frame = user.firstElementChild as HTMLElement;
    expect(frame.className).toContain("hud-chamfer-sm");
    expect(frame.querySelector(".hud-operator-caret")?.textContent).toBe("›");
    const provenance = Array.from(user.querySelectorAll<HTMLElement>(".hud-tag")).map(
      (tag) => tag.textContent,
    );
    expect(provenance).toEqual(["steer", "fresh context"]);

    const assistant = container.querySelector<HTMLElement>('[data-message-role="assistant"]')!;
    expect(assistant.className).toContain("hud-turn-assistant");
    expect(assistant.style.getPropertyValue("--hud-turn-tint")).toBe("var(--provider-claude)");

    const group = container.querySelector<HTMLElement>('[data-work-log-group="true"] button')!;
    expect(group.dataset.signal).toBe("file_change");
    expect(group.textContent).toContain("Edited 2 files");
    expect(group.querySelector("[data-diff-ratio]")?.getAttribute("data-diff-ratio")).toBe("6/10");
  });

  it("renders Tri-Hue sender differentiation for Global CoS, live and archived Project CoS, generic agent, linkedSender, forks, blank titles, attachment-only cards, and stays stable across heartbeats", () => {
    const threadId = "thread-tri-hue";
    const rows: WireOrchestrationV2ProjectedTurnItem[] = [
      makeUserRow(threadId, "u-human", 0, "Human prompt"),
      {
        ...makeUserRow(threadId, "u-self", 1, "Self continuation"),
        item: {
          ...makeUserRow(threadId, "u-self", 1, "Self continuation").item,
          createdBy: "agent",
          senderThreadId: threadId,
        },
      },
      {
        // Inherited self-continuation from a forked parent thread must also stay non-dispatched.
        position: 2,
        visibility: "inherited",
        sourceThreadId: "thread-fork-parent",
        sourceItemId: "u-inherited-self",
        item: {
          ...makeUserRow("thread-fork-parent", "u-inherited-self", 2, "Parent self continuation")
            .item,
          createdBy: "agent",
          senderThreadId: "thread-fork-parent",
        },
      },
      {
        ...makeUserRow(threadId, "u-global", 3, "Global CoS mission"),
        item: {
          ...makeUserRow(threadId, "u-global", 3, "Global CoS mission").item,
          createdBy: "agent",
          senderThreadId: "cos-global",
        },
      },
      {
        ...makeUserRow(threadId, "u-global-blank", 4, "Untitled Global CoS mission"),
        item: {
          ...makeUserRow(threadId, "u-global-blank", 4, "Untitled Global CoS mission").item,
          createdBy: "agent",
          senderThreadId: "cos-global-blank",
        },
      },
      {
        ...makeUserRow(threadId, "u-project-live", 5, "Live Project CoS mission"),
        item: {
          ...makeUserRow(threadId, "u-project-live", 5, "Live Project CoS mission").item,
          createdBy: "agent",
          senderThreadId: "cos-project-live",
        },
      },
      {
        ...makeUserRow(threadId, "u-project-archived", 6, "Archived Project CoS mission"),
        item: {
          ...makeUserRow(threadId, "u-project-archived", 6, "Archived Project CoS mission").item,
          createdBy: "agent",
          senderThreadId: "cos-project-archived",
          inputIntent: "steer",
          freshContext: true,
        },
      },
      {
        ...makeUserRow(threadId, "u-agent", 7, "Peer agent handoff"),
        item: {
          ...makeUserRow(threadId, "u-agent", 7, "Peer agent handoff").item,
          createdBy: "agent",
          senderThreadId: "peer-agent",
        },
      },
      {
        // linkedSender takes precedence over a conflicting local senderThreadId.
        ...makeUserRow(threadId, "u-linked", 8, "Remote runner handoff"),
        item: {
          ...makeUserRow(threadId, "u-linked", 8, "Remote runner handoff").item,
          createdBy: "agent",
          senderThreadId: "cos-global",
          linkedSender: {
            environmentId: "mac-studio",
            threadId: "remote-1",
            title: "Release Runner",
          },
        },
      },
      {
        ...makeUserRow(threadId, "u-unloaded", 9, "Unloaded thread handoff"),
        item: {
          ...makeUserRow(threadId, "u-unloaded", 9, "Unloaded thread handoff").item,
          createdBy: "agent",
          senderThreadId: "thread-missing-9999",
        },
      },
      {
        ...makeUserRow(threadId, "u-attachment-only", 10, ""),
        item: {
          ...makeUserRow(threadId, "u-attachment-only", 10, "").item,
          createdBy: "agent",
          senderThreadId: "cos-global",
          scheduledTaskId: "sched-1",
          attachments: [
            {
              type: "file",
              id: "att-1",
              name: "report.pdf",
              mimeType: "application/pdf",
              sizeBytes: 512,
            },
          ],
        },
      },
    ];

    const selectThread = vi.fn();
    const openThreadBeside = vi.fn();
    useCockpitStore.setState((state) => ({
      activeThreadId: threadId,
      activeThread: {
        ...state.activeThread,
        threadId,
        projection: makeTimelineProjection(threadId, rows),
      },
      shell: {
        ...state.shell,
        threadsById: {
          // Even if the current thread itself is Global CoS, a self-continuation stays baseline-styled.
          [threadId]: makeThreadShell(threadId, { chiefOfStaffScope: "global" }),
          "thread-fork-parent": makeThreadShell("thread-fork-parent", {
            title: "Parent CoS",
            chiefOfStaffScope: "project",
          }),
          "cos-global": makeThreadShell("cos-global", {
            title: "ROGER",
            chiefOfStaffScope: "global",
          }),
          "cos-global-blank": makeThreadShell("cos-global-blank", {
            title: "   ",
            chiefOfStaffScope: "global",
          }),
          "cos-project-live": makeThreadShell("cos-project-live", {
            title: "CoS-LIVE",
            chiefOfStaffScope: "project",
          }),
          "peer-agent": makeThreadShell("peer-agent", { title: "Orchestrator" }),
        },
        archivedThreadsById: {
          "cos-project-archived": makeThreadShell("cos-project-archived", {
            title: "CoS-PHAROS-WATCH",
            chiefOfStaffScope: "project",
            archivedAt: T0,
          }),
        },
      },
      selectThread,
      openThreadBeside,
    }));

    const commits = vi.fn();
    act(() => {
      root.render(
        <Profiler id="tri-hue" onRender={commits}>
          <Timeline threadId={threadId} onOpenImage={vi.fn()} />
        </Profiler>,
      );
    });

    const byId = (id: string) =>
      container.querySelector<HTMLElement>(`[data-message-item-id="${id}"]`)!;

    // Human baseline
    expect(byId("u-human").dataset.senderTier).toBe("human");
    expect(byId("u-human").querySelector("article")?.getAttribute("aria-label")).toBe(
      "Human message",
    );
    expect(byId("u-human").querySelector(".hud-operator-caret")?.textContent).toBe("›");
    expect(byId("u-human").querySelector(".msg-dispatch-head")).toBeNull();

    // Direct and inherited self-continuations keep baseline frame but announce "Automatic message".
    for (const id of ["u-self", "u-inherited-self"]) {
      expect(byId(id).dataset.senderTier).toBe("human");
      expect(byId(id).querySelector("article")?.getAttribute("aria-label")).toBe(
        "Automatic message",
      );
      expect(byId(id).querySelector(".hud-operator-caret")?.textContent).toBe("›");
      expect(byId(id).querySelector(".msg-dispatch-head")).toBeNull();
      expect(byId(id).querySelector("[data-sender-pill]")).toBeNull();
    }

    // Global CoS: brushed champagne-gold tier, header pill, inline Copy+time, no redundant bottom footer
    const globalCard = byId("u-global");
    expect(globalCard.dataset.senderTier).toBe("global-cos");
    expect(globalCard.querySelector("article")?.getAttribute("aria-label")).toBe(
      "Global Chief of Staff message from ROGER",
    );
    expect(globalCard.querySelector(".hud-operator-caret")?.textContent).toBe("»");
    expect(globalCard.children).toHaveLength(1);
    const globalPill = globalCard.querySelector<HTMLButtonElement>(
      '[data-sender-pill="global-cos"]',
    )!;
    expect(globalPill.textContent).toContain("GLOBAL");
    expect(globalPill.textContent).toContain("ROGER");
    expect(globalPill.getAttribute("aria-label")).toBe(
      "GLOBAL · ROGER, open Global Chief of Staff thread",
    );
    expect(globalCard.querySelector(".msg-dispatch-actions button")?.textContent).toContain("Copy");

    // Blank/whitespace sender title omits dangling separator dot.
    const blankGlobalPill = byId("u-global-blank").querySelector<HTMLButtonElement>(
      '[data-sender-pill="global-cos"]',
    )!;
    expect(blankGlobalPill.textContent).toBe("◆GLOBAL");
    expect(blankGlobalPill.getAttribute("aria-label")).toBe(
      "GLOBAL, open Global Chief of Staff thread",
    );

    // Live Project CoS in threadsById
    const liveProjectCard = byId("u-project-live");
    expect(liveProjectCard.dataset.senderTier).toBe("project-cos");
    const liveProjectPill = liveProjectCard.querySelector<HTMLButtonElement>(
      '[data-sender-pill="project-cos"]',
    )!;
    expect(liveProjectPill.textContent).toBe("◈CoS·CoS-LIVE");
    expect(liveProjectPill.getAttribute("aria-label")).toBe(
      "CoS · CoS-LIVE, open Project Chief of Staff thread",
    );

    // Archived Project CoS via archivedThreadsById, secondary provenance stays below card without duplicate Copy
    const archivedProjectCard = byId("u-project-archived");
    expect(archivedProjectCard.dataset.senderTier).toBe("project-cos");
    expect(archivedProjectCard.querySelector("article")?.getAttribute("aria-label")).toBe(
      "Project Chief of Staff message from CoS-PHAROS-WATCH",
    );
    expect(archivedProjectCard.querySelector(".hud-operator-caret")?.textContent).toBe("▸");
    const archivedProjectPill = archivedProjectCard.querySelector<HTMLButtonElement>(
      '[data-sender-pill="project-cos"]',
    )!;
    expect(archivedProjectPill.textContent).toContain("CoS");
    expect(archivedProjectPill.textContent).toContain("CoS-PHAROS-WATCH");
    expect(
      archivedProjectCard.querySelectorAll('button[aria-label="Copy user message"]'),
    ).toHaveLength(1);
    expect(
      Array.from(archivedProjectCard.querySelectorAll(".hud-tag"), (tag) => tag.textContent),
    ).toEqual(["interrupt & restart", "fresh context"]);

    // Generic local agent fallback
    const agentCard = byId("u-agent");
    expect(agentCard.dataset.senderTier).toBe("agent");
    expect(agentCard.querySelector(".hud-operator-caret")?.textContent).toBe("▹");
    const agentPill = agentCard.querySelector<HTMLButtonElement>('[data-sender-pill="agent"]')!;
    expect(agentPill.textContent).toContain("From");
    expect(agentPill.textContent).toContain("Orchestrator");
    expect(agentPill.getAttribute("aria-label")).toBe("From Orchestrator, open thread");

    // Remote linkedSender wins over conflicting senderThreadId and renders muted HudTag (not button)
    const linkedCard = byId("u-linked");
    expect(linkedCard.dataset.senderTier).toBe("agent");
    expect(linkedCard.querySelector("[data-sender-pill]")).toBeNull();
    expect(linkedCard.querySelector(".msg-sender-linked")?.textContent).toContain("Release Runner");

    // Unloaded sender falls back to generic clickable "from thread"
    const unloadedPill = byId("u-unloaded").querySelector<HTMLButtonElement>(
      '[data-sender-pill="agent"]',
    )!;
    expect(unloadedPill.textContent).toContain("from thread");
    expect(unloadedPill.getAttribute("aria-label")).toBe("From thread, open thread");

    // Attachment-only dispatched card renders header pill, attachment, and secondary chip without orphan caret or Copy button.
    const attachmentCard = byId("u-attachment-only");
    expect(attachmentCard.dataset.senderTier).toBe("global-cos");
    expect(attachmentCard.querySelector(".hud-operator-caret")).toBeNull();
    expect(attachmentCard.querySelector('button[aria-label="Copy user message"]')).toBeNull();
    expect(attachmentCard.textContent).toContain("report.pdf");
    expect(
      Array.from(attachmentCard.querySelectorAll(".hud-tag"), (tag) => tag.textContent),
    ).toEqual(["scheduled"]);

    // Click and Shift+click navigation on sender pills
    act(() => {
      globalPill.click();
      archivedProjectPill.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
      agentPill.click();
    });
    expect(selectThread.mock.calls).toEqual([["cos-global"], ["peer-agent"]]);
    expect(openThreadBeside.mock.calls).toEqual([["cos-project-archived"]]);

    // Unrelated shell heartbeats must not re-render settled UserMessageRows.
    commits.mockClear();
    act(() => {
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: {
            ...state.shell.threadsById,
            "unrelated-thread": makeThreadShell("unrelated-thread", { updatedAt: T1 }),
          },
        },
      }));
    });
    expect(commits).not.toHaveBeenCalled();

    // Removing a live Project CoS from threadsById demotes its card cleanly to generic clickable agent.
    act(() => {
      useCockpitStore.setState((state) => {
        const { "cos-project-live": _removed, ...rest } = state.shell.threadsById;
        return { shell: { ...state.shell, threadsById: rest } };
      });
    });
    expect(byId("u-project-live").dataset.senderTier).toBe("agent");
    expect(
      byId("u-project-live").querySelector('[data-sender-pill="agent"]')?.textContent,
    ).toContain("from thread");
  });
});

describe("Conversation catch-up", () => {
  let container: HTMLDivElement;
  let root: Root;
  const id = "catch-up";
  useCockpitTestRoot((view) => ({ container, root } = view));
  const base = makeAssistantRow(id, "old", 0);
  const tool = (name: string, index: number) => {
    const row = makeUserRow(id, name, index, name);
    return { ...row, item: { ...row.item, type: "command_execution" as const, input: name } };
  };
  function apply(
    rows: readonly WireOrchestrationV2ProjectedTurnItem[],
    synced = true,
    hasMoreHistory = false,
  ) {
    useCockpitStore.setState((state) => ({
      activeThreadId: id,
      activeThread: {
        ...state.activeThread,
        threadId: id,
        synchronized: synced,
        hasMoreHistory,
        projection: makeTimelineProjection(id, rows),
      },
    }));
  }
  const timeline = <Timeline threadId={id} onOpenImage={vi.fn()} />;
  const marker = () => container.querySelector<HTMLElement>("[data-change-marker]");
  it("does not count prepended history, streaming chunks or the operator's prompt as replies", () => {
    const cmd = tool("check", 1);
    const old = checkpoint([base, { ...cmd, item: { ...cmd.item, status: "running" } }], 100);
    const oldCopy = { ...base, sourceThreadId: "parent" };
    const original = makeAssistantRow(id, "reply", 3, { streaming: true, status: "running" });
    const rows = [
      oldCopy,
      base,
      { ...cmd, item: { ...cmd.item, exitCode: 1 } },
      makeUserRow(id, "prompt", 2, "do it"),
    ];
    expect(changesSince(old, [...rows, original], true)).toEqual({
      at: 100,
      firstKey: id + ":check",
      updates: 2,
      replies: 0,
      partial: false,
      requests: 0,
    });
    expect(changesSince(old, [...rows, makeAssistantRow(id, "reply", 3)], true)).toMatchObject({
      replies: 1,
      updates: 1,
    });
    expect(changesSince(checkpoint([base], 102), [oldCopy, base], true)).toBeNull();
    expect(
      changesSince(
        checkpoint([original], 102),
        [{ ...original, item: { ...original.item, updatedAt: T1, text: "longer" } }],
        false,
      ),
    ).toMatchObject({ replies: 0, updates: 1 });
    expect(
      changesSince(checkpoint([base], 102), [makeAssistantRow(id, "partial", 20)], true)?.partial,
    ).toBe(true);
  });
  it("keeps an early in-flight check in a wave larger than 64 seats", () => {
    const running = tool("test", 1);
    const pending = { ...running, item: { ...running.item, status: "running" as const } };
    const settled = Array.from({ length: 100 }, (_, i) => tool("check-" + i, i + 2));
    const mark = checkpoint([base, pending, ...settled], 100);
    const failed = {
      ...running,
      item: { ...running.item, status: "failed" as const, exitCode: 1 },
    };
    expect(changesSince(mark, [base, failed, ...settled], false)).toMatchObject({
      updates: 1,
      firstKey: id + ":test",
    });
  });
  it("keeps the top of the reading window in place as the live row cap advances", () => {
    const rows = Array.from({ length: 607 }, (_, i) =>
      makeUserRow(id, "test" + i, i, "Paragraph " + i),
    );
    apply(rows);
    act(() => root.render(timeline));
    const scroller = container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!;
    Object.defineProperty(scroller, "scrollHeight", {
      get: () => container.querySelectorAll("[data-message-item-id]").length * 32,
    });
    Object.defineProperty(scroller, "clientHeight", { value: 300 });
    act(() => {
      scroller.scrollTop = 88;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const visible = container.querySelector('[data-message-item-id="test10"]');
    expect(visible).not.toBeNull();
    const appended = Array.from({ length: 7 }, (_, i) =>
      makeUserRow(id, "new-" + i, rows.length + i, "New"),
    );
    act(() => apply([...rows, ...appended]));
    expect(container.querySelector('[data-message-item-id="test10"]')).toBe(visible);
    expect(scroller.scrollTop).toBe(88);
    act(() => container.querySelector<HTMLButtonElement>("[data-jump-latest]")!.click());
    expect(container.querySelectorAll("[data-message-item-id]")).toHaveLength(600);
  });
  it("keeps a hidden pane's boundary through activity reveal, reconnect, a modal and window blur", () => {
    let focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(300);
    const next = makeAssistantRow(id, "second", 1);
    apply([base]);
    const render = (hidden = false, blocked = false) => (
      <ReadingSuspended value={blocked}>
        <Activity mode={hidden ? "hidden" : "visible"}>{timeline}</Activity>
      </ReadingSuspended>
    );
    act(() => root.render(render()));
    expect(marker()).toBeNull();
    act(() => root.render(render(true)));
    const away = useCockpitStore.getState().readingByThreadId[id]?.away;
    expect(away?.through?.sourceItemId).toBe("old");
    act(() => apply([base, next], false));
    act(() => root.render(render()));
    expect(marker()?.textContent).toContain("1 new reply");
    act(() => apply([base, next]));
    act(() => root.render(render(false, true)));
    act(() => apply([base, next, makeAssistantRow(id, "third", 2)]));
    act(() => root.render(render()));
    expect(marker()?.textContent).toContain("2 new replies");
    expect(useCockpitStore.getState().readingByThreadId[id]?.away).toBe(away);
    act(() => marker()!.querySelector("button")!.click());
    expect(marker()).toBeNull();
    focused = false;
    act(() => window.dispatchEvent(new Event("blur")));
    act(() =>
      apply([base, next, makeAssistantRow(id, "third", 2), makeAssistantRow(id, "fourth", 3)]),
    );
    focused = true;
    act(() => window.dispatchEvent(new Event("focus")));
    expect(marker()?.textContent).toContain("1 new reply");
    expect(marker()?.nextElementSibling?.getAttribute("data-scroll-anchor")).toBe(id + ":fourth");
  });
  it("finds the exact first new action inside a folded tool run and preserves both neighboring groups without a First change button", () => {
    const before = [base, tool("A", 1), tool("B", 2)];
    apply([...before, tool("C", 3), tool("D", 4)]);
    useCockpitStore.getState().setThreadReading(id, { away: checkpoint(before, 100) });
    act(() => root.render(timeline));
    expect(container.querySelector("[data-first-change]")).toBeNull();
    expect(marker()?.previousElementSibling?.getAttribute("data-scroll-anchor")).toBe(
      "tool-group:" + id + ":A",
    );
    expect(marker()?.nextElementSibling?.getAttribute("data-scroll-anchor")).toBe(
      "tool-group:" + id + ":C",
    );
    expect(marker()?.textContent).toContain("2 updates");
    act(() => marker()!.querySelector("button")!.click());
    expect(container.querySelectorAll("[data-work-log-group]")).toHaveLength(1);
  });
  it("reveals a windowed-out mark via Show earlier items and reports a missing boundary in Serbian and English", async () => {
    apply(
      [
        makeAssistantRow(id, "new", 10),
        ...Array.from({ length: 601 }, (_, i) => makeUserRow(id, "p" + i, i + 11, "X")),
      ],
      true,
      true,
    );
    useCockpitStore.getState().setThreadReading(id, { away: checkpoint([base], 100) });
    act(() => root.render(timeline));
    expect(marker()).toBeNull();
    expect(container.querySelector("[data-first-change]")).toBeNull();
    const showEarlier = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("Show earlier"),
    )!;
    act(() => showEarlier.click());
    expect(marker()?.textContent).toContain("Earlier changes outside loaded history");
    try {
      await act(() => setLanguage("sr-Cyrl"));
      expect(marker()?.textContent).toContain("1 нов одговор");
      expect(marker()?.textContent).toContain("Раније промене");
    } finally {
      await act(() => setLanguage("en"));
    }
  });
  it("checkpoints the current projection when clearing while scrolled back and retires it at the end", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const rows = [
      base,
      ...Array.from({ length: 10 }, (_, i) => makeAssistantRow(id, "reply-" + i, i + 1)),
    ];
    apply(rows);
    useCockpitStore.getState().setThreadReading(id, { away: checkpoint([base], 100) });
    act(() => root.render(timeline));

    const scroller = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
    let scrollHeight = 1600;
    let scrollTop = 0;
    Object.defineProperty(scroller, "scrollHeight", {
      get: () => scrollHeight,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", { value: 300, configurable: true });
    Object.defineProperty(scroller, "scrollTop", {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
      configurable: true,
    });

    // Scroll well above the end, clear the divider, and verify a single new failed command is marked as an update before switching panes.
    act(() => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(container.querySelector("[data-jump-latest]")).not.toBeNull();
    expect(marker()?.textContent).toContain("10 new replies");

    act(() => marker()!.querySelector("button")!.click());
    expect(marker()).toBeNull();
    expect(useCockpitStore.getState().readingByThreadId[id]?.away?.through?.sourceItemId).toBe(
      "reply-9",
    );

    const failureBeforeSwitch = {
      ...tool("fail-before", 11),
      item: { ...tool("fail-before", 11).item, status: "failed" as const, exitCode: 1 },
    };
    const withFirstFailure = [...rows, failureBeforeSwitch];
    act(() => apply(withFirstFailure));
    expect(marker()?.textContent).toContain("1 update");
    expect(marker()?.textContent).not.toContain("failure");
    expect(marker()?.nextElementSibling?.getAttribute("data-scroll-anchor")).toBe(
      id + ":fail-before",
    );

    // Clear again while scrolled back, switch panes, then receive a single failed command in the background.
    act(() => marker()!.querySelector("button")!.click());
    expect(marker()).toBeNull();
    const afterSecondClear = useCockpitStore.getState().readingByThreadId[id]?.away;
    expect(afterSecondClear?.through?.sourceItemId).toBe("fail-before");

    act(() => {
      useCockpitStore.setState((state) => ({
        activeThreadId: "other-pane",
        workspace: { ...state.workspace, order: ["other-pane", id], recent: ["other-pane", id] },
        rootThreadsById: { ...state.rootThreadsById, [id]: state.activeThread },
      }));
    });
    const failureAfterSwitch = {
      ...tool("fail-after", 12),
      item: { ...tool("fail-after", 12).item, status: "failed" as const, exitCode: 1 },
    };
    const withSecondFailure = [...withFirstFailure, failureAfterSwitch];
    act(() => {
      useCockpitStore.setState((state) => ({
        rootThreadsById: {
          ...state.rootThreadsById,
          [id]: {
            ...state.rootThreadsById[id]!,
            projection: makeTimelineProjection(id, withSecondFailure),
          },
        },
      }));
    });
    // Background frame delivery only seeds a boundary when none is present (cockpitStore.ts:394).
    expect(useCockpitStore.getState().readingByThreadId[id]?.away).toBe(afterSecondClear);
    expect(changesSince(afterSecondClear, withSecondFailure, false)).toMatchObject({
      firstKey: id + ":fail-after",
      updates: 1,
    });

    // Returning to the pane shows the update divider without a failure counter; clearing and jumping to the end retires the empty checkpoint.
    act(() => apply(withSecondFailure));
    expect(marker()?.textContent).toContain("1 update");
    expect(marker()?.textContent).not.toContain("failure");
    expect(marker()?.nextElementSibling?.getAttribute("data-scroll-anchor")).toBe(
      id + ":fail-after",
    );

    act(() => marker()!.querySelector("button")!.click());
    expect(useCockpitStore.getState().readingByThreadId[id]?.away?.through?.sourceItemId).toBe(
      "fail-after",
    );
    act(() => container.querySelector<HTMLButtonElement>("[data-jump-latest]")!.click());
    expect(useCockpitStore.getState().readingByThreadId[id]?.away).toBeUndefined();

    // Once retired at the end, new foreground events stay unmarked.
    scrollHeight = 1700;
    act(() => apply([...withSecondFailure, makeAssistantRow(id, "live-at-end", 13)]));
    expect(marker()).toBeNull();
  });
  it("filters proven older rows and recognizes a >150-tool deferredWork boundary on partial reconnect", () => {
    const previousReply = makeAssistantRow(id, "prev-reply", 0);
    const olderFailure = {
      ...tool("old-fail", 1),
      item: { ...tool("old-fail", 1).item, status: "failed" as const, exitCode: 1 },
    };
    const foldedTools = Array.from({ length: 151 }, (_, i) => tool("step-" + i, i + 2));
    const mark = checkpoint([previousReply, olderFailure, ...foldedTools], 100);
    const foldedExact = {
      ...foldedTools[0]!,
      item: {
        ...foldedTools[0]!.item,
        deferredWork: { cursor: "work-exact", itemCount: 151, lastOrdinal: 152 },
      },
    };
    const newReply = makeAssistantRow(id, "new-reply", 153);

    // Exact tail match folded into deferredWork on partial reconnect: older reply/failure stay excluded.
    expect(changesSince(mark, [previousReply, olderFailure, foldedExact, newReply], true)).toEqual({
      at: 100,
      firstKey: id + ":new-reply",
      partial: false,
      replies: 1,
      requests: 0,
      updates: 0,
    });

    // Additional tools folded after the checkpointed tail keep uncertainty (partial: true) without counting older rows.
    const foldedExtended = {
      ...foldedTools[0]!,
      item: {
        ...foldedTools[0]!.item,
        deferredWork: { cursor: "work-more", itemCount: 159, lastOrdinal: 160 },
      },
    };
    const replyAfterExtended = makeAssistantRow(id, "reply-after-more", 161);
    expect(
      changesSince(mark, [previousReply, olderFailure, foldedExtended, replyAfterExtended], true),
    ).toEqual({
      at: 100,
      firstKey: id + ":reply-after-more",
      partial: true,
      replies: 1,
      requests: 0,
      updates: 0,
    });
    expect(
      changesSince(mark, [previousReply, olderFailure, foldedExtended, replyAfterExtended], false),
    ).toMatchObject({
      firstKey: id + ":reply-after-more",
      partial: true,
      replies: 1,
      updates: 0,
    });

    // Missing boundary with hasMoreHistory still filters proven older rows and reports uncertainty.
    expect(changesSince(mark, [previousReply, olderFailure, newReply], true)).toEqual({
      at: 100,
      firstKey: id + ":new-reply",
      partial: true,
      replies: 1,
      requests: 0,
      updates: 0,
    });

    // Running tail tool folded into deferredWork preserves uncertainty even when lastOrdinal matches.
    const runningTail = {
      ...foldedTools[150]!,
      item: { ...foldedTools[150]!.item, status: "running" as const },
    };
    const markRunning = checkpoint(
      [previousReply, olderFailure, ...foldedTools.slice(0, 150), runningTail],
      100,
    );
    expect(
      changesSince(markRunning, [previousReply, olderFailure, foldedExact, newReply], true),
    ).toEqual({
      at: 100,
      firstKey: id + ":new-reply",
      partial: true,
      replies: 1,
      requests: 0,
      updates: 0,
    });
  });
  it("includes the localized jump label in the accessible name in English and Serbian without duplicating the default", async () => {
    const initial = Array.from({ length: 8 }, (_, i) => makeAssistantRow(id, "m-" + i, i));
    apply(initial);
    act(() => root.render(timeline));

    const scroller = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
    let scrollHeight = 1400;
    let scrollTop = 0;
    Object.defineProperty(scroller, "scrollHeight", {
      get: () => scrollHeight,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", { value: 300, configurable: true });
    Object.defineProperty(scroller, "scrollTop", {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
      configurable: true,
    });

    act(() => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const jumpButton = () => container.querySelector<HTMLButtonElement>("[data-jump-latest]")!;

    try {
      // Default state: no duplication in either language.
      expect(jumpButton().textContent).toBe("Jump to latest");
      expect(jumpButton().getAttribute("aria-label")).toBe("Jump to latest");
      await act(() => setLanguage("sr-Cyrl"));
      expect(jumpButton().textContent).toBe("Скочи на најновије");
      expect(jumpButton().getAttribute("aria-label")).toBe("Скочи на најновије");

      // Streaming-only update while scrolled back.
      await act(() => setLanguage("en"));
      useCockpitStore.getState().setThreadReading(id, { away: checkpoint(initial, 100) });
      const streaming = makeAssistantRow(id, "stream-1", 8, {
        streaming: true,
        status: "running",
      });
      scrollHeight = 1500;
      act(() => apply([...initial, streaming]));
      expect(jumpButton().textContent).toBe("New activity");
      expect(jumpButton().getAttribute("aria-label")).toBe("New activity: Jump to latest");
      await act(() => setLanguage("sr-Cyrl"));
      expect(jumpButton().textContent).toBe("Нова активност");
      expect(jumpButton().getAttribute("aria-label")).toBe("Нова активност: Скочи на најновије");

      // Completed new reply while scrolled back.
      await act(() => setLanguage("en"));
      const completed = makeAssistantRow(id, "stream-1", 8, {
        streaming: false,
        status: "completed",
        updatedAt: T1,
      });
      scrollHeight = 1600;
      act(() => apply([...initial, completed]));
      expect(jumpButton().textContent).toBe("1 new reply");
      expect(jumpButton().getAttribute("aria-label")).toBe("1 new reply: Jump to latest");
      await act(() => setLanguage("sr-Cyrl"));
      expect(jumpButton().textContent).toBe("1 нов одговор");
      expect(jumpButton().getAttribute("aria-label")).toBe("1 нов одговор: Скочи на најновије");
    } finally {
      await act(() => setLanguage("en"));
    }
  });
});

describe("Timeline hierarchy, work-log summaries, failure expansion, and turn navigation", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));

  const makeReadTool = (
    threadId: string,
    id: string,
    ordinal: number,
    path: string,
  ): WireOrchestrationV2ProjectedTurnItem => ({
    position: ordinal,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: id,
    item: {
      id,
      type: "dynamic_tool",
      threadId,
      runId: "run-1",
      nodeId: `node-${id}`,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: `Read ${path}`,
      toolName: "Read",
      input: { file_path: path },
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    },
  });

  const makeCmdRow = (
    threadId: string,
    id: string,
    ordinal: number,
    input: string,
    extra: Partial<
      Extract<WireOrchestrationV2ProjectedTurnItem["item"], { type: "command_execution" }>
    > = {},
  ): WireOrchestrationV2ProjectedTurnItem => ({
    position: ordinal,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: id,
    item: {
      id,
      type: "command_execution",
      threadId,
      runId: "run-1",
      nodeId: `node-${id}`,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: input,
      input,
      exitCode: 0,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
      ...extra,
    },
  });

  const makeEditRow = (
    threadId: string,
    id: string,
    ordinal: number,
    fileName: string,
    additions: number,
    deletions: number,
  ): WireOrchestrationV2ProjectedTurnItem => ({
    position: ordinal,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: id,
    item: {
      id,
      type: "file_change",
      threadId,
      runId: "run-1",
      nodeId: `node-${id}`,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: null,
      fileName,
      additions,
      deletions,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    },
  });

  it("bridges mid-turn narration inside a mixed tool run, reports concrete category counts, and keeps workedDuration visible without hover", async () => {
    const threadId = "thread-unbroken-mixed";
    const tEnd = "2026-11-27T10:00:08.000Z";
    const rows: WireOrchestrationV2ProjectedTurnItem[] = [
      makeUserRow(threadId, "u-1", 0, "Audit and fix"),
      makeReadTool(threadId, "r-1", 1, "src/a.ts"),
      makeReadTool(threadId, "r-2", 2, "src/b.ts"),
      makeAssistantRow(threadId, "n-mid", 3, {
        text: "Now running checks after reading files.",
        phase: "commentary",
      }),
      makeReadTool(threadId, "r-3", 4, "src/c.ts"),
      makeReadTool(threadId, "r-4", 5, "src/d.ts"),
      makeCmdRow(threadId, "c-1", 6, "vp fmt"),
      makeCmdRow(threadId, "c-2", 7, "vp lint"),
      makeCmdRow(threadId, "c-3", 8, "vp test"),
      makeEditRow(threadId, "e-1", 9, "/repo/src/a.ts", 12, 3),
      makeEditRow(threadId, "e-2", 10, "/repo/src/b.ts", 8, 1),
      makeAssistantRow(threadId, "a-final", 11, {
        text: "All fixes applied.",
        phase: "final_answer",
        startedAt: T0,
        completedAt: tEnd,
        updatedAt: tEnd,
      }),
    ];

    useCockpitStore.setState({
      toolGroupingMode: "off",
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: {
          ...makeTimelineProjection(threadId, rows, tEnd),
          runs: [
            {
              id: "run-1",
              threadId,
              ordinal: 1,
              providerInstanceId: "claudeAgent",
              modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
              providerThreadId: null,
              userMessageId: "msg-u-1",
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: T0,
              startedAt: T0,
              completedAt: tEnd,
              contextHandoffId: null,
            },
          ],
        },
      },
    });

    act(() => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
    });

    // Mid-turn narration bridges into ONE unbroken tool group instead of splitting it.
    const groups = container.querySelectorAll<HTMLElement>('[data-work-log-group="true"]');
    expect(groups).toHaveLength(1);
    const groupBtn = groups[0]!.querySelector<HTMLButtonElement>("button")!;
    expect(groupBtn.textContent).toContain("Edited 2 · 3 cmds · Read 4 · 1 note");
    expect(groupBtn.textContent).toContain("+20");
    expect(groupBtn.textContent).toContain("−4");
    expect(container.querySelector('[data-message-item-id="n-mid"]')).toBeNull();

    // Expanding reveals bridged narration in chronological order between r-2 and r-3.
    act(() => groupBtn.click());
    const expandedChildren = Array.from(
      groups[0]!.querySelectorAll("button, [data-message-item-id]"),
    );
    const textOrder = expandedChildren.map((el) => el.textContent ?? "");
    const idxR2 = textOrder.findIndex((text) => text.includes("src/b.ts"));
    const idxMid = textOrder.findIndex((text) =>
      text.includes("Now running checks after reading files."),
    );
    const idxR3 = textOrder.findIndex((text) => text.includes("src/c.ts"));
    expect(idxR2).toBeGreaterThan(-1);
    expect(idxMid).toBeGreaterThan(idxR2);
    expect(idxR3).toBeGreaterThan(idxMid);
    expect(
      groups[0]!
        .querySelector('[data-message-item-id="n-mid"]')
        ?.getAttribute("data-assistant-narration"),
    ).toBe("true");

    // Final answer workedDuration is always visible (no opacity-0 ancestor).
    const workedEl = container.querySelector<HTMLElement>(
      '[data-message-item-id="a-final"] [data-worked-duration]',
    );
    expect(workedEl?.textContent).toBe("Worked 8s");
    expect(workedEl?.closest(".opacity-0")).toBeNull();

    // Serbian localization updates concrete category counts live.
    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(groupBtn.textContent).toContain("Измењено 2 · 3 команде · Прочитано 4");
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }
  });

  it("surfaces failure output immediately for failed commands and auto-expands failed tool groups", () => {
    const threadId = "thread-failed-autoexpand";
    const todoInitRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 2,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: "todo-init",
      item: {
        id: "todo-init",
        type: "todo_list",
        threadId,
        runId: "run-1",
        nodeId: "node-todo-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        planId: "plan-1",
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
        steps: [
          { id: "s1", text: "Compile package", status: "completed" },
          { id: "s2", text: "Run smoke gate", status: "running" },
        ],
      },
    };
    const todoFailedRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 3,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: "todo-fail",
      item: {
        id: "todo-fail",
        type: "todo_list",
        threadId,
        runId: "run-1",
        nodeId: "node-todo-2",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 3,
        status: "completed",
        title: null,
        planId: "plan-1",
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
        steps: [
          { id: "s1", text: "Compile package", status: "completed" },
          { id: "s2", text: "Run smoke gate", status: "failed" },
        ],
      },
    };
    const rows: WireOrchestrationV2ProjectedTurnItem[] = [
      makeUserRow(threadId, "u-1", 0, "Build and verify"),
      makeReadTool(threadId, "r-1", 1, "src/index.ts"),
      todoInitRow,
      todoFailedRow,
      makeCmdRow(threadId, "c-fail", 4, "vp build", {
        status: "failed",
        exitCode: 2,
        output: "src/index.ts(14,5): error TS2322: Type mismatch",
      }),
    ];

    useCockpitStore.setState({
      toolGroupingMode: "off",
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeTimelineProjection(threadId, rows),
      },
    });

    act(() => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
    });

    // Group containing a failed todo step opens expanded by default with failed signal.
    const group = container.querySelector<HTMLElement>('[data-work-log-group="true"]')!;
    const groupBtn = group.querySelector<HTMLButtonElement>("button")!;
    expect(groupBtn.getAttribute("aria-expanded")).toBe("true");
    expect(groupBtn.dataset.signal).toBe("failed");
    expect(groupBtn.textContent).toContain("Fail");
    expect(group.textContent).toContain("Run smoke gate");

    // Standalone failed command immediately previews its failure output without needing a click.
    const preview = container.querySelector<HTMLElement>('[data-failed-tool-preview="true"]');
    expect(preview).not.toBeNull();
    expect(preview?.textContent).toContain("error TS2322: Type mismatch");

    // Expanding the command row hides the compact preview to avoid duplicating output.
    const cmdBtn = container.querySelector<HTMLButtonElement>(
      `[data-scroll-anchor="${threadId}:c-fail"] button`,
    )!;
    act(() => cmdBtn.click());
    expect(container.querySelector('[data-failed-tool-preview="true"]')).toBeNull();
  });

  it("omits Turn n/N and First change floating controls on multi-turn timelines", () => {
    const threadId = "thread-turn-nav-omitted";
    const rows: WireOrchestrationV2ProjectedTurnItem[] = [
      makeUserRow(threadId, "u-1", 0, "First prompt"),
      makeAssistantRow(threadId, "a-1", 1, { text: "First reply" }),
      makeUserRow(threadId, "u-2", 2, "Second prompt"),
      makeAssistantRow(threadId, "a-2", 3, { text: "Second reply" }),
      makeUserRow(threadId, "u-3", 4, "Third prompt"),
      makeAssistantRow(threadId, "a-3", 5, { text: "Third reply" }),
    ];

    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeTimelineProjection(threadId, rows),
      },
      readingByThreadId: {
        [threadId]: { away: checkpoint(rows.slice(0, 2), 100) },
      },
    });

    act(() => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
    });

    expect(container.querySelector("[data-turn-nav]")).toBeNull();
    expect(container.querySelector("[data-turn-readout]")).toBeNull();
    expect(container.querySelector("[data-first-change]")).toBeNull();
  });

  it("subscribes and cleans up live output for failed commands with omitted output", () => {
    const threadId = "thread-omitted-fail";
    const subscribeCommandOutput = vi.fn();
    const unsubscribeCommandOutput = vi.fn();
    const failedCmd = makeCmdRow(threadId, "cmd-omitted-fail", 1, "vp test run failing.test.ts", {
      status: "failed",
      exitCode: 1,
      outputOmitted: true,
    });

    useCockpitStore.setState({
      subscribeCommandOutput,
      unsubscribeCommandOutput,
      commandOutputsByItemId: {},
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        synchronized: true,
        projection: makeTimelineProjection(threadId, [failedCmd]),
      },
    });

    act(() => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
    });
    // A collapsed row never fetches on its own.
    expect(subscribeCommandOutput).not.toHaveBeenCalled();
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-failed-tool-request="true"]')!.click(),
    );
    expect(subscribeCommandOutput).toHaveBeenCalledWith(threadId, "cmd-omitted-fail");
    expect(container.querySelector('[data-failed-tool-preview="true"]')).toBeNull();

    // Once the live subscription delivers command output into the store, the bounded preview appears.
    act(() => {
      useCockpitStore.setState({
        commandOutputsByItemId: {
          [`${threadId}\u0000cmd-omitted-fail`]: {
            itemId: "cmd-omitted-fail",
            threadId,
            text: "FAIL src/app.test.ts\nAssertionError: boom",
            truncated: false,
            running: false,
          },
        },
      });
    });
    expect(container.querySelector('[data-failed-tool-preview="true"]')?.textContent).toContain(
      "AssertionError: boom",
    );

    act(() => {
      root.render(null);
    });
    expect(unsubscribeCommandOutput).toHaveBeenCalledWith(threadId, "cmd-omitted-fail");
  });

  it("offers a failed command's output again when its stream closes without any", () => {
    const threadId = "thread-omitted-empty";
    const key = commandOutputKey(threadId, "cmd-empty");
    const subscribeCommandOutput = vi.fn();
    const unsubscribeCommandOutput = vi.fn(() =>
      useCockpitStore.setState({ commandOutputsByItemId: {} }),
    );
    useCockpitStore.setState({
      subscribeCommandOutput,
      unsubscribeCommandOutput,
      commandOutputsByItemId: {},
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        synchronized: true,
        projection: makeTimelineProjection(threadId, [
          makeCmdRow(threadId, "cmd-empty", 1, "vp test run", {
            status: "failed",
            exitCode: 1,
            outputOmitted: true,
          }),
        ]),
      },
    });
    const pushTail = (text: string, running: boolean) =>
      act(() =>
        useCockpitStore.setState({
          commandOutputsByItemId: {
            [key]: { itemId: "cmd-empty", threadId, text, truncated: false, running },
          },
        }),
      );
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
    const button = () =>
      container.querySelector<HTMLButtonElement>('[data-failed-tool-request="true"]')!;

    act(() => button().click());
    pushTail("", true);
    expect([button().textContent, button().disabled]).toEqual(["Loading...", true]);
    pushTail("", false);
    expect([button().textContent, button().disabled]).toEqual(["Show error output", false]);
    expect(unsubscribeCommandOutput).toHaveBeenCalledTimes(1);

    act(() => button().click());
    expect(subscribeCommandOutput).toHaveBeenCalledTimes(2);
    pushTail("AssertionError: boom", false);
    expect(container.querySelector('[data-failed-tool-preview="true"]')?.textContent).toContain(
      "AssertionError: boom",
    );
  });

  it("rolls completed multi-step turns into a single Finished-Turn Ledger with file chips and keeps per-run provider spines accurate", () => {
    const threadId = "thread-ledger-and-spines";
    const rows: WireOrchestrationV2ProjectedTurnItem[] = [
      makeUserRow(threadId, "u-1", 0, "Fix diff wrapping"),
      {
        position: 1,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: "fc-1",
        item: {
          id: "fc-1",
          threadId,
          runId: "run-1",
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "Edit diff.css",
          startedAt: T0,
          completedAt: T1,
          updatedAt: T1,
          type: "file_change",
          fileName: "apps/cockpit/src/styles/diff.css",
          additions: 12,
          deletions: 3,
        } as WireOrchestrationV2ProjectedTurnItem["item"],
      },
      {
        position: 2,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: "cmd-1",
        item: {
          id: "cmd-1",
          threadId,
          runId: "run-1",
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "completed",
          title: "Run tests",
          startedAt: T0,
          completedAt: T1,
          updatedAt: T1,
          type: "command_execution",
          input: "vp test run",
          exitCode: 0,
        } as WireOrchestrationV2ProjectedTurnItem["item"],
      },
      makeAssistantRow(threadId, "a-1", 3, {
        runId: "run-1",
        phase: "final_answer",
        text: "Fixed diff wrapping cleanly.",
      }),
      makeUserRow(threadId, "u-2", 4, "Second turn on Gemini"),
      makeAssistantRow(threadId, "a-2", 5, {
        runId: "run-2",
        phase: "final_answer",
        text: "Verified with Gemini.",
      }),
    ];

    useCockpitStore.setState({
      activeThreadId: threadId,
      toolGroupingMode: "turns",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: {
          ...makeTimelineProjection(threadId, rows),
          runs: [
            {
              id: "run-1",
              threadId,
              ordinal: 1,
              providerInstanceId: "claudeAgent",
              modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
              providerThreadId: null,
              userMessageId: "msg-u-1",
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: T0,
              startedAt: T0,
              completedAt: T1,
              contextHandoffId: null,
            },
            {
              id: "run-2",
              threadId,
              ordinal: 2,
              providerInstanceId: "antigravity",
              modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
              providerThreadId: null,
              userMessageId: "msg-u-2",
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: T1,
              startedAt: T1,
              completedAt: T1,
              contextHandoffId: null,
            },
          ],
        },
      },
    });

    act(() => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
    });

    const ledger = container.querySelector<HTMLElement>('[data-turn-ledger="true"]');
    expect(ledger).not.toBeNull();
    expect(ledger?.textContent).toContain("diff.css");
    expect(ledger?.textContent).toContain("+12");

    // Historical provider spines follow each run's own provider, and switching shows a compact pill.
    const firstAnswer = container.querySelector<HTMLElement>('[data-message-item-id="a-1"]')!;
    const secondAnswer = container.querySelector<HTMLElement>('[data-message-item-id="a-2"]')!;
    expect(firstAnswer.style.getPropertyValue("--hud-turn-tint")).toBe("var(--provider-claude)");
    expect(secondAnswer.style.getPropertyValue("--hud-turn-tint")).toBe("var(--provider-gemini)");
    expect(secondAnswer.querySelector('[data-provider-switch-badge="true"]')).not.toBeNull();
    expect(secondAnswer.dataset.latestAnswer).toBe("true");
    expect(firstAnswer.dataset.latestAnswer).toBeUndefined();
  });

  it("folds a completed assistant tail after a streaming replacement with unchanged phase", () => {
    const threadId = "tail";
    const cmd = makeCmdRow(threadId, "cmd", 0, "npm test");
    const edit = makeEditRow(threadId, "edit", 1, "example.ts", 2, 0);
    const renderAnswer = (streaming: boolean, status: "running" | "completed") => {
      const rows = [
        cmd,
        edit,
        makeAssistantRow(threadId, "answer", 2, { streaming, status, phase: "final_answer" }),
      ];
      act(() =>
        useCockpitStore.setState({
          activeThreadId: threadId,
          toolGroupingMode: "turns",
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId,
            projection: makeTimelineProjection(threadId, rows),
          },
        }),
      );
    };
    renderAnswer(true, "running");
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
    expect(container.querySelector("[data-turn-ledger]")).toBeNull();
    renderAnswer(false, "running");
    expect(container.querySelector("[data-turn-ledger]")).toBeNull();
    renderAnswer(false, "completed");
    expect(container.querySelector("[data-turn-ledger]")).not.toBeNull();
  });

  it("steps Alt+Down and Alt+Up relative to the centered prompt", () => {
    vi.useFakeTimers();
    const threadId = "steps";
    const rows = ["a", "b", "c"].map((id, i) => makeUserRow(threadId, id, i, id));
    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeTimelineProjection(threadId, rows),
      },
    });
    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
    const prompts = Array.from(container.querySelectorAll<HTMLElement>("[data-scroll-anchor]"));
    for (const el of prompts) {
      el.scrollIntoView = vi.fn();
      el.getBoundingClientRect = () => new DOMRect(0, 100, 50, 30);
    }
    const step = (key: string) => {
      act(() => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { altKey: true, key, bubbles: true }),
        );
      });
      act(() => vi.advanceTimersToNextFrame());
    };
    prompts[0]!.focus();
    step("ArrowDown");
    expect(document.activeElement).toBe(prompts[1]);
    step("ArrowDown");
    expect(document.activeElement).toBe(prompts[2]);
    step("ArrowUp");
    expect(document.activeElement).toBe(prompts[1]);
  });

  it("indexes settled Find rows once and only syncs a changed query or active key", async () => {
    const { TimelineFindBar } = await import("./TimelineFindBar.tsx");
    const settled = makeUserRow("thread", "first", 0, "prompt");
    const read = vi.fn(() => "prompt");
    Object.defineProperty(settled.item, "text", { get: read });
    const onChange = vi.fn();
    const render = (text: string) =>
      act(() =>
        root.render(
          <TimelineFindBar
            rows={[settled, makeAssistantRow("thread", "tail", 1, { text, streaming: true })]}
            focusNonce={0}
            hasMoreHistory={false}
            loadingOlderHistory={false}
            onLoadOlderHistory={vi.fn()}
            onJumpToRow={vi.fn()}
            onClose={vi.fn()}
            onActiveMatchChange={onChange}
          />,
        ),
      );
    render("token");
    act(() => setNativeValue(container.querySelector("input")!, "TOKEN"));
    expect(onChange).toHaveBeenLastCalledWith({ rowKey: "thread:tail", query: "token" });
    read.mockClear();
    onChange.mockClear();
    render("token two");
    expect(read).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("finds reasoning text and tool output", async () => {
    const { TimelineFindBar } = await import("./TimelineFindBar.tsx");
    const thought = makeAssistantRow("thread", "thought", 0, { text: "weigh the tradeoff" });
    const rows = [
      { ...thought, item: { ...thought.item, type: "reasoning" } },
      makeCmdRow("thread", "cmd", 1, "ls", { output: "zebra.txt" }),
      {
        ...thought,
        sourceItemId: "tool",
        item: {
          ...thought.item,
          type: "dynamic_tool",
          toolName: "lookup",
          output: [{ type: "text", text: 'quoted "giraffe"' }],
        },
      },
    ] as ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
    const onJumpToRow = vi.fn();
    act(() =>
      root.render(
        <TimelineFindBar
          rows={rows}
          focusNonce={0}
          hasMoreHistory={false}
          loadingOlderHistory={false}
          onLoadOlderHistory={vi.fn()}
          onJumpToRow={onJumpToRow}
          onClose={vi.fn()}
          onActiveMatchChange={vi.fn()}
        />,
      ),
    );
    for (const [query, key] of [
      ["tradeoff", "thread:thought"],
      ["zebra", "thread:cmd"],
      ['"giraffe"', "thread:tool"],
    ] as const) {
      act(() => setNativeValue(container.querySelector("input")!, query));
      expect(onJumpToRow).toHaveBeenLastCalledWith(key, query);
    }
  });

  it("keeps one pane's find highlight when another pane's find closes", async () => {
    await import("./TimelineFindBar.tsx");
    const session = (threadId: string, text: string) => ({
      ...createInitialActiveThreadState(),
      threadId,
      projection: makeTimelineProjection(threadId, [makeUserRow(threadId, "u", 0, text)]),
    });
    useCockpitStore.setState({
      activeThreadId: "left",
      activeThread: session("left", "left needle"),
      rootThreadsById: { right: session("right", "right needle") },
    });
    const highlights = new Map<string, Range[]>();
    vi.stubGlobal("CSS", { ...globalThis.CSS, highlights });
    vi.stubGlobal("Highlight", class extends Array<Range> {});
    const render = (rightOpen: boolean) =>
      act(async () => {
        root.render(
          ["left", "right"].map((threadId) => (
            <Timeline
              key={threadId}
              threadId={threadId}
              onOpenImage={vi.fn()}
              findOpen={threadId === "left" || rightOpen}
              onCloseFind={vi.fn()}
            />
          )),
        );
        await Promise.resolve();
      });
    const marked = () =>
      highlights.get("pane-find")?.map((range) => range.startContainer.textContent);
    try {
      await render(true);
      for (const input of container.querySelectorAll<HTMLInputElement>('input[type="search"]')) {
        act(() => setNativeValue(input, "needle"));
      }
      expect(marked()).toEqual(["left needle", "right needle"]);
      // The ::highlight rules match only inside the active match's row.
      for (const range of highlights.get("pane-find")!)
        expect(range.startContainer.parentElement!.closest("[data-find-active]")).not.toBeNull();
      await render(false);
      expect(marked()).toEqual(["left needle"]);
      act(() => root.render(null));
      expect(highlights.has("pane-find")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("supports pane-local Find bar matching, turn outline, and Escape close", async () => {
    await import("./TimelineFindBar.tsx");
    const threadId = "thread-pane-find";
    const rows: WireOrchestrationV2ProjectedTurnItem[] = [
      makeUserRow(threadId, "u-1", 0, "Line\n".repeat(30) + "Check anchor offset İx"),
      makeAssistantRow(threadId, "a-1", 1, { text: "Anchor offset fixed in Timeline." }),
      makeUserRow(threadId, "u-2", 2, "Check diff wrap"),
      makeAssistantRow(threadId, "a-2", 3, { text: "Anchor verified after diff wrap." }),
      makeCmdRow(threadId, "one", 4, "npm run build"),
      makeCmdRow(threadId, "two", 5, "npm run lint"),
    ];

    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeTimelineProjection(threadId, rows),
      },
    });

    const onCloseFind = vi.fn();
    const onOpenAllThreadsSearch = vi.fn();

    await act(async () => {
      root.render(
        <Timeline
          threadId={threadId}
          onOpenImage={vi.fn()}
          findOpen={true}
          findFocusNonce={1}
          onCloseFind={onCloseFind}
          onOpenAllThreadsSearch={onOpenAllThreadsSearch}
        />,
      );
      await Promise.resolve();
    });

    const input = container.querySelector<HTMLInputElement>(
      '[data-timeline-find-bar="true"] input[type="search"]',
    )!;
    expect(input).not.toBeNull();

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "anchor");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector('[data-timeline-find-bar="true"]')?.textContent).toContain(
      "1/3",
    );

    expect(container.querySelector(".user-message-clipped")).toBeNull();
    act(() => setNativeValue(input, "lint"));
    expect(container.querySelector(".user-message-clipped")).not.toBeNull();
    expect(container.querySelector("[data-find-active]")?.getAttribute("data-scroll-anchor")).toBe(
      threadId + ":two",
    );
    const highlights = new Map<string, Range[]>();
    vi.stubGlobal("CSS", { ...globalThis.CSS, highlights });
    vi.stubGlobal("Highlight", class extends Array<Range> {});
    try {
      act(() => setNativeValue(input, "x"));
      expect(highlights.get("pane-find")?.[0]?.toString()).toBe("x");
      act(() => setNativeValue(input, "İ"));
      expect(highlights.get("pane-find")?.[0]?.toString()).toBe("İ");
      act(() => setNativeValue(input, ""));
      expect(container.querySelector(".user-message-clipped")).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }

    const allBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-timeline-find-bar="true"] button'),
    ).find((btn) => btn.textContent?.includes("All threads"))!;
    act(() => allBtn.click());
    expect(onOpenAllThreadsSearch).toHaveBeenCalledTimes(1);

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onCloseFind).toHaveBeenCalledTimes(1);
  });

  it("caps collapsed failure previews to 4 tail lines and recovers non-zero commands when a turn completes without an explicit phase", () => {
    const threadId = "thread-toned-down-failure";
    const noisyOutput = [
      "> lint",
      "line 2",
      "line 3",
      "line 4",
      "line 5",
      "vite.config.ts:39:28 warning no-control-regex",
      "x 1 problem (0 errors, 1 warning)",
      "ESLint found too many warnings (maximum: 0).",
    ].join("\n");
    const failedCmd = {
      ...makeCmdRow(threadId, "c-lint-fail", 1, "cd /repo && npm run lint", {
        status: "failed",
        exitCode: 1,
        output: noisyOutput,
      }),
      item: {
        ...makeCmdRow(threadId, "c-lint-fail", 1, "cd /repo && npm run lint", {
          status: "failed",
          exitCode: 1,
          output: noisyOutput,
        }).item,
        runId: "run-1",
      },
    };
    const runningRows: WireOrchestrationV2ProjectedTurnItem[] = [
      makeUserRow(threadId, "u-1", 0, "Run lint"),
      failedCmd,
    ];

    useCockpitStore.setState({
      activeThreadId: threadId,
      toolGroupingMode: "off",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: {
          ...makeTimelineProjection(threadId, runningRows),
          runs: [
            {
              id: "run-1",
              threadId,
              ordinal: 1,
              providerInstanceId: "antigravity",
              modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
              providerThreadId: null,
              userMessageId: "msg-u-1",
              rootNodeId: null,
              activeAttemptId: null,
              status: "running",
              requestedAt: T0,
              startedAt: T0,
              completedAt: null,
              contextHandoffId: null,
            },
          ],
        },
      },
    });

    act(() => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
    });

    const preview = container.querySelector<HTMLElement>('[data-failed-tool-preview="true"]');
    expect(preview).not.toBeNull();
    expect(preview?.textContent).toBe(
      [
        "…",
        "line 5",
        "vite.config.ts:39:28 warning no-control-regex",
        "x 1 problem (0 errors, 1 warning)",
        "ESLint found too many warnings (maximum: 0).",
      ].join("\n"),
    );

    for (const [input, recovered] of [
      ["cd /repo && npm run build", false],
      ["cd /other && npm run lint", false],
      ["cd /repo && npm run lint --fix", false],
      ["cd /repo && npm  run lint", true],
    ] as const) {
      act(() =>
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            projection: {
              ...state.activeThread.projection!,
              visibleTurnItems: [...runningRows, makeCmdRow(threadId, "retry", 2, input)],
            },
          },
        })),
      );
      expect(container.querySelector("[data-failed-tool-preview]") === null, input).toBe(recovered);
    }

    // Once the run completes with an assistant reply (even when phase is omitted), the command recovers and hides its preview.
    const completedRows: WireOrchestrationV2ProjectedTurnItem[] = [
      ...runningRows,
      {
        ...makeAssistantRow(threadId, "a-1", 2, { text: "Fixed the lint warning." }),
        item: {
          ...makeAssistantRow(threadId, "a-1", 2, { text: "Fixed the lint warning." }).item,
          runId: "run-1",
        },
      },
    ];
    act(() => {
      useCockpitStore.setState({
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId,
          projection: {
            ...makeTimelineProjection(threadId, completedRows),
            runs: [
              {
                id: "run-1",
                threadId,
                ordinal: 1,
                providerInstanceId: "antigravity",
                modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
                providerThreadId: null,
                userMessageId: "msg-u-1",
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                requestedAt: T0,
                startedAt: T0,
                completedAt: T1,
                contextHandoffId: null,
              },
            ],
          },
        },
      });
    });

    expect(container.querySelector('[data-failed-tool-preview="true"]')).toBeNull();
    const cmdRowBtn = container.querySelector<HTMLButtonElement>(
      `[data-scroll-anchor="${threadId}:c-lint-fail"] button`,
    )!;
    expect(cmdRowBtn.dataset.signal).toBe("command");
    expect(cmdRowBtn.textContent).toContain("exit 1 · recovered");
    expect(cmdRowBtn.textContent).not.toContain("Fail");
  });

  it.each(["omitted", "missing", "failed"] as const)(
    "offers a failed tool's output again when the fetched item is %s",
    async (reply) => {
      const threadId = "thread-tool-omitted";
      const item: Extract<WireOrchestrationV2ProjectedTurnItem["item"], { type: "dynamic_tool" }> =
        {
          id: "tool-omitted",
          type: "dynamic_tool",
          threadId,
          runId: "run-1",
          nodeId: "node-1",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "failed",
          title: "Read calendar",
          toolName: "calendar.read",
          input: {},
          output: { isError: true },
          outputOmitted: true,
          startedAt: T0,
          completedAt: T1,
          updatedAt: T1,
        };
      const getTurnItem = vi.fn(async () => {
        if (reply === "failed") throw new Error("Socket closed");
        return { item: reply === "missing" ? null : item };
      });
      useCockpitStore.setState({
        getTurnItem,
        activeThreadId: threadId,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId,
          synchronized: true,
          projection: makeTimelineProjection(threadId, [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: threadId,
              sourceItemId: item.id,
              item,
            },
          ]),
        },
      });
      act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
      const button = () =>
        container.querySelector<HTMLButtonElement>('[data-failed-tool-request="true"]')!;
      act(() => button().click());
      expect([button().textContent, button().disabled]).toEqual(["Loading...", true]);
      await flushMicrotasks();
      expect([button().textContent, button().disabled]).toEqual(["Show error output", false]);
      act(() => button().click());
      await flushMicrotasks();
      expect(getTurnItem).toHaveBeenCalledTimes(2);
    },
  );

  it("hydrates failed dynamic_tool items with compact { isError: true } output and renders their error message", async () => {
    const threadId = "thread-failed-mcp-hydrate";
    const itemId = "tool-pending-fail";
    const failedToolItem: Extract<
      WireOrchestrationV2ProjectedTurnItem["item"],
      { type: "dynamic_tool" }
    > = {
      id: itemId,
      type: "dynamic_tool",
      threadId,
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "failed",
      title: "Answer pending questions",
      toolName: "hobotnica.hobotnica_pending_request",
      input: { action: "respond" },
      output: { isError: true },
      outputOmitted: true,
      startedAt: T0,
      completedAt: T1,
      updatedAt: T1,
    };
    const failedToolRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 0,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: itemId,
      item: failedToolItem,
    };
    const getTurnItem = vi.fn().mockImplementation(async () => {
      const { outputOmitted: _omitted, ...hydratedBase } = failedToolItem;
      const hydratedRow: WireOrchestrationV2ProjectedTurnItem = {
        ...failedToolRow,
        item: {
          ...hydratedBase,
          output: [
            {
              type: "text",
              text: JSON.stringify({
                _tag: "OrchestratorMcpFailure",
                code: "invalid_request",
                message: "Invalid answers: map question.id to string.",
              }),
            },
          ],
        },
      };
      useCockpitStore.setState({
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId,
          synchronized: true,
          projection: makeTimelineProjection(threadId, [hydratedRow]),
        },
      });
      return { item: hydratedRow.item };
    });

    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        synchronized: true,
        projection: makeTimelineProjection(threadId, [failedToolRow]),
      },
    });

    await act(async () => {
      root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />);
      await Promise.resolve();
    });

    expect(getTurnItem).not.toHaveBeenCalled();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-failed-tool-request="true"]')!.click();
      await Promise.resolve();
    });
    expect(getTurnItem).toHaveBeenCalledExactlyOnceWith(threadId, itemId);
    const preview = container.querySelector('[data-failed-tool-preview="true"]');
    expect(preview?.textContent).toContain("Invalid answers: map question.id to string.");
    expect(preview?.textContent).not.toContain('"isError"');
  });

  it("keeps finished-turn ledger mounted when expanding a nested tool group, does not double-count waves, updates RelativeAge, and avoids Alt+Down focus steal", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    vi.setSystemTime(new Date(T0));
    const rafQueue: Array<FrameRequestCallback> = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    globalThis.cancelAnimationFrame = () => {};
    try {
      const threadId = "thread-ledger-nested";
      const rows: WireOrchestrationV2ProjectedTurnItem[] = [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: "u-1",
          item: {
            id: "u-1",
            type: "user_message",
            threadId,
            runId: "run-1",
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: T0,
            completedAt: T0,
            updatedAt: T0,
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            messageId: "m-u-1",
            text: "First prompt",
            attachments: [],
          },
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: "cmd-1",
          item: {
            id: "cmd-1",
            type: "command_execution",
            threadId,
            runId: "run-1",
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: T0,
            completedAt: T0,
            updatedAt: T0,
            input: "echo one",
            exitCode: 0,
          },
        },
        {
          position: 2,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: "cmd-2",
          item: {
            id: "cmd-2",
            type: "command_execution",
            threadId,
            runId: "run-1",
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: null,
            startedAt: T0,
            completedAt: T0,
            updatedAt: T0,
            input: "echo two",
            exitCode: 0,
          },
        },
        {
          position: 3,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: "sub-1",
          item: {
            id: "sub-1",
            type: "subagent",
            threadId,
            runId: "run-1",
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 3,
            status: "completed",
            title: "Wave seat",
            startedAt: T0,
            completedAt: T0,
            updatedAt: T0,
            subagentId: "seat-1",
            childThreadId: "child-1",
            origin: "app_owned",
          } as WireOrchestrationV2SubagentTurnItem,
        },
        {
          position: 4,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: "a-1",
          item: {
            id: "a-1",
            type: "assistant_message",
            threadId,
            runId: "run-1",
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 4,
            status: "completed",
            title: null,
            startedAt: T0,
            completedAt: T1,
            updatedAt: T1,
            messageId: "m-a-1",
            text: "All done.",
            streaming: false,
            attachments: [],
          },
        },
      ];

      useCockpitStore.setState({
        activeThreadId: threadId,
        subagentTelemetryByKey: {
          "seat-1": {
            key: "seat-1",
            owningThreadId: threadId,
            subagentId: "seat-1",
            childThreadId: "child-1",
            waveId: "wave-1",
            origin: "app_owned",
            title: "Seat 1",
            phase: "completed",
            turnItemId: "sub-1",
            startedAtMs: Date.parse(T0),
            updatedAtMs: Date.parse(T0),
            completedAtMs: Date.parse(T0),
            toolCount: 1,
            pendingActions: [],
            operatorPendingActions: [],
            operatorPendingActionCount: 0,
            workingSet: [],
          } as unknown as WireSubagentTelemetryEntry,
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId,
          synchronized: true,
          projection: makeTimelineProjection(threadId, rows),
        },
      });

      act(() => {
        root.render(
          <div>
            <Timeline threadId={threadId} onOpenImage={vi.fn()} />
            <textarea aria-label="Composer stub" />
          </div>,
        );
      });

      // 2 commands + 1 wave = 3 actions (NOT 4).
      const ledger = () => container.querySelector('[data-turn-ledger="true"]');
      expect(ledger()?.textContent).toContain("3 actions");
      expect(ledger()?.textContent).not.toContain("4 actions");

      // Open the finished-turn ledger, then open the nested tool group inside it.
      act(() => {
        ledger()!.querySelector<HTMLButtonElement>("button")!.click();
      });
      const nestedGroupBtn = () =>
        ledger()?.querySelector<HTMLButtonElement>('[data-work-log-group="true"] button');
      expect(nestedGroupBtn()).not.toBeNull();
      act(() => {
        nestedGroupBtn()!.click();
      });
      // Ledger stays mounted and nested tool group stays expanded!
      expect(ledger()).not.toBeNull();
      expect(nestedGroupBtn()?.getAttribute("aria-expanded")).toBe("true");

      // RelativeAge updates from "now" to "3h" as fake time advances.
      expect(container.querySelector("time")?.textContent).toBe("now");
      act(() => {
        vi.advanceTimersByTime(3 * 60 * 60 * 1_000);
      });
      expect(container.querySelector("time")?.textContent).toBe("3h");

      // Alt+Down followed by focusing the composer textarea before rAF fires does not steal focus.
      const scroller = container.querySelector<HTMLElement>(".timeline-scroller")!;
      const textarea = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Composer stub"]',
      )!;
      scroller.focus();
      act(() => {
        scroller.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowDown",
            altKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      textarea.focus();
      expect(document.activeElement).toBe(textarea);
      act(() => {
        while (rafQueue.length > 0) rafQueue.shift()!(0);
      });
      expect(document.activeElement).toBe(textarea);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      vi.useRealTimers();
    }
  });

  it("TimelineFindBar excludes cancelled exit-130 commands from Errors and dismisses Turns menu via Escape layer", () => {
    const threadId = "thread-find-bar";
    const onClose = vi.fn();
    const rows: WireOrchestrationV2ProjectedTurnItem[] = [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: "u-1",
        item: {
          id: "u-1",
          type: "user_message",
          threadId,
          runId: "run-1",
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed",
          title: null,
          startedAt: T0,
          completedAt: T0,
          updatedAt: T0,
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          messageId: "m-u-1",
          text: "Run server",
          attachments: [],
        },
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: "cmd-cancelled",
        item: {
          id: "cmd-cancelled",
          type: "command_execution",
          threadId,
          runId: "run-1",
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "cancelled",
          title: null,
          startedAt: T0,
          completedAt: T0,
          updatedAt: T0,
          input: "sleep 60",
          exitCode: 130,
        },
      },
    ];

    act(() => {
      root.render(
        <TimelineFindBar
          rows={rows}
          focusNonce={0}
          hasMoreHistory={false}
          loadingOlderHistory={false}
          onLoadOlderHistory={vi.fn()}
          onJumpToRow={vi.fn()}
          onActiveMatchChange={vi.fn()}
          onClose={onClose}
        />,
      );
    });

    expect(container.querySelector('[data-tone="fail"]')).toBeNull();
    const turnsBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Turns"),
    )!;
    act(() => {
      turnsBtn.click();
    });
    expect(container.querySelector('[aria-label="Conversation turns"]')).not.toBeNull();
    turnsBtn.focus();
    let dismissed = false;
    act(() => {
      dismissed = dismissTopEscapeLayer();
    });
    expect(dismissed).toBe(true);
    expect(container.querySelector('[aria-label="Conversation turns"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
