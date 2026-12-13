import type {
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { loadWordsMarkdown } from "../markdown/wordsBridge.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { makeProjection, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { Timeline } from "./Timeline.tsx";

const T0 = "2026-11-27T10:00:00.000Z";
const T1 = "2026-11-27T10:01:00.000Z";

function makeTimelineProjection(
  threadId: string,
  visibleTurnItems: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>,
  updatedAt = T0,
): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    threadId,
    { turnItems: visibleTurnItems.map((row) => row.item), visibleTurnItems, updatedAt },
    { title: "Reading Depth Test", branch: "main", updatedAt },
  );
}

function makeUserRow(threadId: string, id: string, ordinal: number, text: string) {
  return {
    position: ordinal,
    visibility: "local" as const,
    sourceThreadId: threadId,
    sourceItemId: id,
    item: {
      id,
      type: "user_message" as const,
      threadId,
      runId: "run-1",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
      createdBy: "user" as const,
      creationSource: "web" as const,
      messageId: `msg-${id}`,
      inputIntent: "turn_start" as const,
      text,
      attachments: [],
    },
  } satisfies WireOrchestrationV2ProjectedTurnItem;
}

function makeAssistantRow(threadId: string, id: string, ordinal: number, text: string) {
  const base = makeUserRow(threadId, id, ordinal, text);
  return {
    ...base,
    item: {
      ...base.item,
      type: "assistant_message" as const,
      messageId: `msg-${id}`,
      phase: "final_answer" as const,
      streaming: false,
      text,
      attachments: [],
    },
  } satisfies WireOrchestrationV2ProjectedTurnItem;
}

function makeRect(top: number, height: number, width: number): DOMRect {
  return {
    top,
    bottom: top + height,
    left: 0,
    right: width,
    width,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("Timeline reading depth regressions", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("restores line 80 of an expanded 100-line code block across the 600-row cutoff and retains Back when a saved line cannot resolve", async () => {
    await loadWordsMarkdown();
    const threadId = "thread-600-fold";
    const codeLines = Array.from({ length: 100 }, (_, i) => `const step_${i} = runStep(${i});`);
    const codeMarkdown = ["```ts", ...codeLines, "```"].join("\n");

    const codeRow = makeAssistantRow(threadId, "code-msg", 0, codeMarkdown);
    const initialTail = Array.from({ length: 598 }, (_, i) =>
      makeUserRow(threadId, `u-${i}`, i + 1, `Row ${i}`),
    );
    const initialRows = [codeRow, ...initialTail];
    const initialProjection = makeTimelineProjection(threadId, initialRows, T0);

    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: initialProjection,
      },
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: {
          [threadId]: { ...initialProjection.thread } as WireOrchestrationV2ThreadShell,
        },
      },
      readingByThreadId: {},
      scrollByThreadId: {},
    });

    const viewportTop = 100;
    const viewportHeight = 400;
    const contentWidth = 744;
    let scrollTop = 0;

    const measureRowHeight = (anchor: Element): number => {
      const codeBlock = anchor.querySelector("[data-code-block]");
      if (codeBlock === null) return 60;
      return codeBlock.hasAttribute("data-code-folded") ? 600 : 2040;
    };

    const computeScrollHeight = (scroller: HTMLElement): number => {
      const anchors = Array.from(scroller.querySelectorAll("[data-scroll-anchor]"));
      return anchors.reduce((sum, anchor) => sum + measureRowHeight(anchor), 0) + 100;
    };

    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const scroller = this.closest<HTMLElement>(".scrollbar-gutter-both");
      if (this.classList.contains("scrollbar-gutter-both")) {
        return makeRect(viewportTop, viewportHeight, contentWidth);
      }
      if (scroller === null) return makeRect(0, 0, 0);
      if (this.parentElement === scroller) {
        return makeRect(viewportTop - scrollTop, computeScrollHeight(scroller), contentWidth);
      }
      const anchors = Array.from(scroller.querySelectorAll("[data-scroll-anchor]"));
      const owningAnchor = this.hasAttribute("data-scroll-anchor")
        ? this
        : this.closest("[data-scroll-anchor]");
      const anchorIndex = owningAnchor ? anchors.indexOf(owningAnchor) : -1;
      if (anchorIndex < 0 || owningAnchor === null) return makeRect(0, 0, 0);
      let top = 0;
      for (let i = 0; i < anchorIndex; i += 1) top += measureRowHeight(anchors[i]!);
      const rowH = measureRowHeight(owningAnchor);
      if (this === owningAnchor) {
        return makeRect(viewportTop + top - scrollTop, rowH, contentWidth);
      }
      if (this.hasAttribute("data-code-block")) {
        return makeRect(viewportTop + top - scrollTop, rowH - 12, contentWidth);
      }
      if (this.tagName.toLowerCase() === "code" || this.tagName.toLowerCase() === "pre") {
        const folded = owningAnchor
          .querySelector("[data-code-block]")
          ?.hasAttribute("data-code-folded");
        return makeRect(viewportTop + top + 28 - scrollTop, folded ? 560 : 2000, contentWidth);
      }
      return makeRect(viewportTop + top - scrollTop, rowH, contentWidth);
    });

    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
    const scroller = container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!;
    Object.defineProperty(scroller, "scrollTop", {
      get: () => scrollTop,
      set: (value: number) => {
        const maxTop = Math.max(0, computeScrollHeight(scroller) - viewportHeight);
        scrollTop = Math.max(0, Math.min(value, maxTop));
      },
      configurable: true,
    });
    Object.defineProperty(scroller, "scrollHeight", {
      get: () => computeScrollHeight(scroller),
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", {
      get: () => viewportHeight,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientWidth", {
      get: () => contentWidth,
      configurable: true,
    });

    // Expand the 100-line code block at row 0.
    const expandBtn = container.querySelector<HTMLButtonElement>(
      'button[data-code-fold-toggle="true"]',
    )!;
    expect(expandBtn).not.toBeNull();
    act(() => expandBtn.click());
    expect(container.querySelector('[data-code-folded="true"]')).toBeNull();
    expect(container.textContent).toContain("const step_80 = runStep(80);");

    // Read line 80: code starts at y=28, 20px/line -> line 80 top = 1628 -> scrollTop = 1632 (4px in).
    act(() => {
      scroller.scrollTop = 1632;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });

    // Let new rows arrive so total rows exceed LIVE_ROW_LIMIT (600).
    const extraTail = Array.from({ length: 10 }, (_, i) =>
      makeUserRow(threadId, `u-extra-${i}`, 599 + i, `Extra ${i}`),
    );
    const expandedProjection = makeTimelineProjection(threadId, [...initialRows, ...extraTail], T1);
    act(() => {
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, projection: expandedProjection },
      }));
    });

    // Jump to latest: saves Back bookmark and advances live window past row 0 (unmounting code-msg).
    const jumpLatestBtn = container.querySelector<HTMLButtonElement>("[data-jump-latest]")!;
    expect(jumpLatestBtn).not.toBeNull();
    act(() => jumpLatestBtn.click());
    expect(container.querySelector('[data-message-item-id="code-msg"]')).toBeNull();
    expect(useCockpitStore.getState().readingByThreadId[threadId]?.passage).toBeDefined();

    // Click Back: remounts code-msg expanded, restores line 80 (scrollTop = 1632), and clears Back!
    const backBtn = container.querySelector<HTMLButtonElement>("[data-passage-return]")!;
    expect(backBtn).not.toBeNull();
    act(() => backBtn.click());
    expect(container.querySelector('[data-message-item-id="code-msg"]')).not.toBeNull();
    expect(container.querySelector('[data-code-folded="true"]')).toBeNull();
    expect(scrollTop).toBe(1632);
    expect(useCockpitStore.getState().readingByThreadId[threadId]?.passage).toBeUndefined();

    // Now verify unresolvable code line retains Back and displays missing status.
    act(() => {
      useCockpitStore.getState().setThreadReading(threadId, {
        passage: {
          at: Date.parse(T0),
          anchor: {
            itemKey: `${threadId}:code-msg`,
            offsetPx: -4000,
            contentWidthPx: 744,
            itemHeightPx: 4200,
            block: {
              index: 0,
              tag: "code",
              offsetPx: -4000,
              progress: 0.9,
              heightPx: 4188,
              textFingerprint: "const step_0 = runStep(0);",
              codeLineIndex: 250,
              codeLineOffsetPx: -4,
              codeLineProgress: 0.2,
              codeLineHeightPx: 20,
              codeLineCount: 300,
              codeLineFingerprint: "const step_250 = runStep(250);",
            },
          },
        },
      });
    });

    const retainedBackBtn = container.querySelector<HTMLButtonElement>("[data-passage-return]")!;
    expect(retainedBackBtn).not.toBeNull();
    const beforeFailedRestore = scrollTop;
    act(() => retainedBackBtn.click());
    expect(scrollTop).toBe(beforeFailedRestore);
    expect(useCockpitStore.getState().readingByThreadId[threadId]?.passage).toBeDefined();
    expect(container.querySelector(".reading-missing")).not.toBeNull();
  });

  it("restores the exact paragraph after a Triage detour across pane widths without persisting snippets", async () => {
    await loadWordsMarkdown();
    const threadId = "thread-triage-width";
    const assistantMarkdown = [
      "First introductory paragraph that wraps differently across pane widths.",
      "",
      "Target diagnostic paragraph read before opening Triage.",
      "",
      "Trailing summary paragraph at the end of the reply.",
    ].join("\n");
    const rows = [
      makeUserRow(threadId, "u-0", 0, "Investigate the layout anchor."),
      makeAssistantRow(threadId, "a-1", 1, assistantMarkdown),
      makeUserRow(threadId, "u-2", 2, "Follow-up prompt."),
    ];
    const projection = makeTimelineProjection(threadId, rows, T0);

    const setThreadScrollPosition = vi.fn();
    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection,
      },
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: {
          [threadId]: { ...projection.thread } as WireOrchestrationV2ThreadShell,
        },
      },
      scrollByThreadId: {},
      attentionReturnPoint: null,
      attentionScrollRestores: {},
      setThreadScrollPosition,
    });

    const viewportTop = 100;
    const viewportHeight = 400;
    let contentWidth = 571;
    let scrollTop = 0;

    // Layout map keyed by split (571px) vs focus (1239px) width.
    const layoutForWidth = () =>
      contentWidth === 571
        ? {
            u0: { top: 0, height: 220 },
            a1: { top: 240, height: 960 },
            p0: { top: 240, height: 300 },
            p1: { top: 560, height: 240 },
            p2: { top: 820, height: 380 },
            u2: { top: 1220, height: 800 },
            total: 2040,
          }
        : {
            u0: { top: 0, height: 120 },
            a1: { top: 140, height: 520 },
            p0: { top: 140, height: 140 },
            p1: { top: 300, height: 120 },
            p2: { top: 440, height: 220 },
            u2: { top: 680, height: 800 },
            total: 1500,
          };

    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const l = layoutForWidth();
      if (this.classList.contains("scrollbar-gutter-both")) {
        return makeRect(viewportTop, viewportHeight, contentWidth);
      }
      const scroller = this.closest<HTMLElement>(".scrollbar-gutter-both");
      if (scroller === null) return makeRect(0, 0, 0);
      if (this.parentElement === scroller) {
        return makeRect(viewportTop - scrollTop, l.total, contentWidth);
      }
      const anchor = this.getAttribute("data-scroll-anchor");
      if (anchor === `${threadId}:u-0`) {
        return makeRect(viewportTop + l.u0.top - scrollTop, l.u0.height, contentWidth);
      }
      if (anchor === `${threadId}:a-1`) {
        return makeRect(viewportTop + l.a1.top - scrollTop, l.a1.height, contentWidth);
      }
      if (anchor === `${threadId}:u-2`) {
        return makeRect(viewportTop + l.u2.top - scrollTop, l.u2.height, contentWidth);
      }
      if (this.tagName.toLowerCase() === "p") {
        const text = this.textContent ?? "";
        if (text.includes("First introductory")) {
          return makeRect(viewportTop + l.p0.top - scrollTop, l.p0.height, contentWidth);
        }
        if (text.includes("Target diagnostic")) {
          return makeRect(viewportTop + l.p1.top - scrollTop, l.p1.height, contentWidth);
        }
        if (text.includes("Trailing summary")) {
          return makeRect(viewportTop + l.p2.top - scrollTop, l.p2.height, contentWidth);
        }
      }
      return makeRect(0, 0, 0);
    });

    act(() => root.render(<Timeline threadId={threadId} onOpenImage={vi.fn()} />));
    const scroller = container.querySelector<HTMLDivElement>(".scrollbar-gutter-both")!;
    Object.defineProperty(scroller, "scrollTop", {
      get: () => scrollTop,
      set: (value: number) => {
        const maxTop = Math.max(0, layoutForWidth().total - viewportHeight);
        scrollTop = Math.max(0, Math.min(value, maxTop));
      },
      configurable: true,
    });
    Object.defineProperty(scroller, "scrollHeight", {
      get: () => layoutForWidth().total,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", {
      get: () => viewportHeight,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientWidth", {
      get: () => contentWidth,
      configurable: true,
    });

    // At 571px, read 60px (25%) into paragraph 2 (top=560, height=240) -> scrollTop = 620.
    act(() => {
      scroller.scrollTop = 620;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });

    // Open attention detour -> captures full PassageAnchor in memory.
    act(() => useCockpitStore.getState().jumpToAttention(threadId));
    expect(useCockpitStore.getState().attentionReturnPoint?.scroll?.anchor).toMatchObject({
      itemKey: `${threadId}:a-1`,
      contentWidthPx: 571,
      block: {
        tag: "p",
        index: 1,
        progress: 0.25,
      },
    });

    // Resize across pane widths during detour (571px -> 1239px) and reset scrollTop.
    contentWidth = 1239;
    scrollTop = 0;
    setThreadScrollPosition.mockClear();

    // Return with Ctrl+Shift+S -> restores 25% into 120px paragraph 2 at y=300 -> scrollTop = 330!
    act(() => useCockpitStore.getState().returnToInterruptedWork());
    expect(scrollTop).toBe(330);
    expect(useCockpitStore.getState().attentionScrollRestores.timeline).toBeUndefined();

    // Verify persistent scroll writes stripped all snippets / block metadata.
    expect(setThreadScrollPosition).toHaveBeenCalled();
    for (const [, pos] of setThreadScrollPosition.mock.calls) {
      expect(JSON.stringify(pos)).not.toContain("Target diagnostic");
      expect(JSON.stringify(pos)).not.toContain("block");
      if (pos.anchor) {
        expect(Object.keys(pos.anchor).toSorted()).toEqual(["itemKey", "offsetPx"]);
      }
    }
  });
});
