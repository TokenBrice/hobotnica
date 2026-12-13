import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  SCROLL_ANCHOR_ATTRIBUTE,
  capturePassageAnchor,
  computePassageScrollDelta,
  findAnchorElement,
  isScrollerHidden,
  measureContentWidth,
  toScrollAnchor,
} from "./passageAnchor.ts";

interface LayoutBox {
  top: number;
  height: number;
  width?: number;
}

function makeRect(top: number, height: number, width = 0): DOMRect {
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

function createMockTimelineDom() {
  const scroller = document.createElement("div");
  const content = document.createElement("div");
  scroller.appendChild(content);
  document.body.appendChild(scroller);

  let scrollTop = 0;
  let contentWidth = 571;
  const viewportTop = 100;
  const viewportHeight = 400;
  const boxes = new Map<Element, LayoutBox>();

  Object.defineProperty(scroller, "scrollTop", {
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Math.max(0, value);
    },
    configurable: true,
  });
  Object.defineProperty(scroller, "clientHeight", { value: viewportHeight, configurable: true });
  Object.defineProperty(scroller, "clientWidth", {
    get: () => contentWidth,
    configurable: true,
  });

  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this === scroller) return makeRect(viewportTop, viewportHeight, contentWidth);
    if (this === content) return makeRect(viewportTop - scrollTop, 2000, contentWidth);
    const box = boxes.get(this);
    if (!box) return makeRect(0, 0, 0);
    return makeRect(viewportTop + box.top - scrollTop, box.height, box.width ?? contentWidth);
  });

  return {
    scroller,
    content,
    viewportTop,
    boxes,
    setScrollTop: (value: number) => {
      scrollTop = value;
    },
    getScrollTop: () => scrollTop,
    setWidth: (width: number) => {
      contentWidth = width;
    },
    cleanup: () => {
      scroller.remove();
    },
  };
}

describe("passageAnchor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("captures and restores a paragraph precisely across width changes without drift on round-trip", () => {
    const dom = createMockTimelineDom();
    const item = document.createElement("div");
    item.setAttribute(SCROLL_ANCHOR_ATTRIBUTE, "t:msg-1");
    const p1 = document.createElement("p");
    p1.textContent = "Introductory diagnostic summary spanning several lines.";
    const p2 = document.createElement("p");
    p2.textContent = "The root cause is a stale generation check in the retry loop.";
    const p3 = document.createElement("p");
    p3.textContent = "Recommended fix and verification checklist.";
    item.append(p1, p2, p3);
    dom.content.appendChild(item);

    // At 571px split width: p1 is 300px tall, p2 is 200px tall starting at y=320.
    // Reader is 80px into p2 (40% through p2) -> scrollTop = 400.
    dom.setWidth(571);
    dom.boxes.set(item, { top: 0, height: 700 });
    dom.boxes.set(p1, { top: 0, height: 300 });
    dom.boxes.set(p2, { top: 320, height: 200 });
    dom.boxes.set(p3, { top: 540, height: 160 });
    dom.setScrollTop(400);

    const anchor = capturePassageAnchor(dom.scroller, dom.content);
    expect(anchor).not.toBeNull();
    expect(anchor!.itemKey).toBe("t:msg-1");
    expect(anchor!.offsetPx).toBe(-400);
    expect(anchor!.contentWidthPx).toBe(571);
    expect(anchor!.block?.tag).toBe("p");
    expect(anchor!.block?.index).toBe(1);
    expect(anchor!.block?.offsetPx).toBe(-80);
    expect(anchor!.block?.progress).toBeCloseTo(0.4, 3);
    expect(toScrollAnchor(anchor!)).toEqual({ itemKey: "t:msg-1", offsetPx: -400 });

    // Switch to Focus (1239px): p1 shrinks from 300 -> 140px, p2 shrinks from 200 -> 100px at y=160.
    dom.setWidth(1239);
    dom.boxes.set(item, { top: 0, height: 360 });
    dom.boxes.set(p1, { top: 0, height: 140 });
    dom.boxes.set(p2, { top: 160, height: 100 });
    dom.boxes.set(p3, { top: 280, height: 80 });
    dom.setScrollTop(600); // Simulate jumping away first.

    const anchorEl = findAnchorElement(dom.content, anchor!.itemKey)!;
    const focusDelta = computePassageScrollDelta(dom.scroller, dom.content, anchorEl, anchor!);
    dom.setScrollTop(dom.getScrollTop() + focusDelta);
    // 40% into 100px p2 (starts at 160) -> scrollTop should be 160 + 40 = 200.
    expect(dom.getScrollTop()).toBe(200);

    // Return to 571px split width: exact pixel round-trip back to scrollTop = 400.
    dom.setWidth(571);
    dom.boxes.set(item, { top: 0, height: 700 });
    dom.boxes.set(p1, { top: 0, height: 300 });
    dom.boxes.set(p2, { top: 320, height: 200 });
    dom.boxes.set(p3, { top: 540, height: 160 });

    const splitDelta = computePassageScrollDelta(dom.scroller, dom.content, anchorEl, anchor!);
    dom.setScrollTop(dom.getScrollTop() + splitDelta);
    expect(dom.getScrollTop()).toBe(400);
    dom.cleanup();
  });

  it("keeps exact pixel offset without drifting downward when tokens stream onto a paragraph at the same width", () => {
    const dom = createMockTimelineDom();
    const item = document.createElement("div");
    item.setAttribute(SCROLL_ANCHOR_ATTRIBUTE, "t:live");
    const p = document.createElement("p");
    p.textContent = "Streaming explanation paragraph";
    item.appendChild(p);
    dom.content.appendChild(item);

    dom.setWidth(744);
    dom.boxes.set(item, { top: 0, height: 200 });
    dom.boxes.set(p, { top: 0, height: 200 });
    dom.setScrollTop(50);

    const anchor = capturePassageAnchor(dom.scroller, dom.content)!;
    expect(anchor.block?.offsetPx).toBe(-50);

    // Streaming appends more lines to the end of the same paragraph at identical width 744px.
    dom.boxes.set(item, { top: 0, height: 500 });
    dom.boxes.set(p, { top: 0, height: 500 });
    const delta = computePassageScrollDelta(dom.scroller, dom.content, item, anchor);
    expect(delta).toBe(0);
    dom.cleanup();
  });

  it("anchors to an exact code line across width changes and across raw pre <-> line-numbered toggle", () => {
    const dom = createMockTimelineDom();
    const item = document.createElement("div");
    item.setAttribute(SCROLL_ANCHOR_ATTRIBUTE, "t:code-msg");
    const intro = document.createElement("p");
    intro.textContent = "Inspect the retry loop below:";

    const codeBlock = document.createElement("div");
    codeBlock.setAttribute("data-code-block", "true");
    const header = document.createElement("div");
    header.textContent = "typescript 40 lines Copy";
    const body = document.createElement("div");
    body.className = "relative";
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    const lines = Array.from({ length: 40 }, (_, i) => `const step_${i} = runStep(${i});`);
    code.textContent = lines.join("\n");
    pre.appendChild(code);
    body.appendChild(pre);
    codeBlock.append(header, body);
    item.append(intro, codeBlock);
    dom.content.appendChild(item);

    // At 571px: intro is 260px tall; code header is 28px; 40 lines x 20px = 800px starting at y=300.
    // Reader is 6px into line 20 (y = 300 + 20*20 = 700 -> scrollTop = 706).
    dom.setWidth(571);
    dom.boxes.set(item, { top: 0, height: 1120 });
    dom.boxes.set(intro, { top: 0, height: 260 });
    dom.boxes.set(codeBlock, { top: 272, height: 828 });
    dom.boxes.set(code, { top: 300, height: 800 });
    dom.setScrollTop(706);

    const anchor = capturePassageAnchor(dom.scroller, dom.content)!;
    expect(anchor.block?.tag).toBe("code");
    expect(anchor.block?.codeLineIndex).toBe(20);
    expect(anchor.block?.codeLineOffsetPx).toBe(-6);
    expect(anchor.block?.codeLineFingerprint).toBe("const step_20 = runStep(20);");

    // Toggle line numbers ON and widen pane to 1239px (intro shrinks from 260px -> 100px!).
    body.innerHTML = "";
    const rowContainer = document.createElement("div");
    const rowEls: HTMLDivElement[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const row = document.createElement("div");
      row.className = "flex";
      const gutter = document.createElement("span");
      gutter.setAttribute("aria-hidden", "true");
      gutter.textContent = String(i + 1);
      const text = document.createElement("span");
      text.textContent = lines[i]!;
      row.append(gutter, text);
      rowContainer.appendChild(row);
      rowEls.push(row);
    }
    body.appendChild(rowContainer);

    dom.setWidth(1239);
    dom.boxes.set(item, { top: 0, height: 960 });
    dom.boxes.set(intro, { top: 0, height: 100 });
    dom.boxes.set(codeBlock, { top: 112, height: 828 });
    for (let i = 0; i < rowEls.length; i += 1) {
      dom.boxes.set(rowEls[i]!, { top: 140 + i * 20, height: 20 });
    }
    dom.setScrollTop(900);

    const delta = computePassageScrollDelta(dom.scroller, dom.content, item, anchor);
    dom.setScrollTop(dom.getScrollTop() + delta);
    // Line 20 now starts at y = 140 + 20*20 = 540, target offset = -6 -> scrollTop = 546!
    expect(dom.getScrollTop()).toBe(546);

    // Capturing in line-numbered mode produces the same line index & fingerprint (without gutter number).
    const numberedAnchor = capturePassageAnchor(dom.scroller, dom.content)!;
    expect(numberedAnchor.block?.codeLineIndex).toBe(20);
    expect(numberedAnchor.block?.codeLineFingerprint).toBe("const step_20 = runStep(20);");
    expect(numberedAnchor.block?.textFingerprint).toBe("const step_0 = runStep(0);");
    dom.cleanup();
  });

  it("recovers the target paragraph by text fingerprint when a details section expands above it", () => {
    const dom = createMockTimelineDom();
    const item = document.createElement("div");
    item.setAttribute(SCROLL_ANCHOR_ATTRIBUTE, "t:details-msg");
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Tool evidence";
    const hiddenP1 = document.createElement("p");
    hiddenP1.textContent = "Expanded log line 1";
    const hiddenP2 = document.createElement("p");
    hiddenP2.textContent = "Expanded log line 2";
    details.append(summary, hiddenP1, hiddenP2);

    const targetP = document.createElement("p");
    targetP.textContent = "Conclusion: retry succeeds on clean replay.";
    item.append(details, targetP);
    dom.content.appendChild(item);

    dom.setWidth(744);
    dom.boxes.set(item, { top: 0, height: 220 });
    dom.boxes.set(details, { top: 0, height: 32 });
    dom.boxes.set(targetP, { top: 48, height: 80 });
    dom.setScrollTop(40);

    const anchor = capturePassageAnchor(dom.scroller, dom.content)!;
    expect(anchor.block?.tag).toBe("p");
    expect(anchor.block?.index).toBe(1);
    expect(anchor.block?.offsetPx).toBe(8);

    // Open <details>: two new <p> blocks appear BEFORE targetP, shifting targetP's block index from 1 -> 2.
    details.setAttribute("open", "");
    dom.boxes.set(item, { top: 0, height: 420 });
    dom.boxes.set(hiddenP1, { top: 40, height: 90 });
    dom.boxes.set(hiddenP2, { top: 140, height: 90 });
    dom.boxes.set(targetP, { top: 248, height: 80 });

    const delta = computePassageScrollDelta(dom.scroller, dom.content, item, anchor);
    dom.setScrollTop(dom.getScrollTop() + delta);
    // targetP is at y=248 with desired offset +8 -> scrollTop = 240.
    expect(dom.getScrollTop()).toBe(240);
    dom.cleanup();
  });

  it("treats internally vertically scrollable pre logs as block boxes rather than dividing clipped height by lines", () => {
    const dom = createMockTimelineDom();
    const item = document.createElement("div");
    item.setAttribute(SCROLL_ANCHOR_ATTRIBUTE, "t:cmd-log");
    const pre = document.createElement("pre");
    pre.style.overflowY = "auto";
    pre.textContent = Array.from({ length: 100 }, (_, i) => `log line ${i}`).join("\n");
    Object.defineProperty(pre, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(pre, "clientHeight", { value: 200, configurable: true });
    item.appendChild(pre);
    dom.content.appendChild(item);

    dom.boxes.set(item, { top: 0, height: 220 });
    dom.boxes.set(pre, { top: 10, height: 200 });
    dom.setScrollTop(30);

    const anchor = capturePassageAnchor(dom.scroller, dom.content)!;
    expect(anchor.block?.tag).toBe("code");
    expect(anchor.block?.codeLineIndex).toBeUndefined();
    expect(anchor.block?.offsetPx).toBe(-20);
    dom.cleanup();
  });

  it("uses Range line rects when supported so wrapped code lines restore to exact visual coordinates", () => {
    const dom = createMockTimelineDom();
    const item = document.createElement("div");
    item.setAttribute(SCROLL_ANCHOR_ATTRIBUTE, "t:wrapped-code");
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    const lines = [
      "const shortA = 1;",
      "const veryLongWrappedLine = doSomethingExtremelyVerboseWithManyArguments(1, 2, 3, 4);",
      "const targetLine = computeExactOffset(anchor);",
      "const afterTarget = true;",
    ];
    code.textContent = lines.join("\n");
    pre.appendChild(code);
    item.appendChild(pre);
    dom.content.appendChild(item);

    // Line heights at 571px: [20, 60 (wrapped 3x), 20, 20] -> line 2 starts at y=80.
    let lineTops = [0, 20, 80, 100];
    let lineHeights = [20, 60, 20, 20];
    const lineStartOffsets: number[] = [0];
    for (let i = 0; i < lines.length - 1; i += 1) {
      lineStartOffsets.push(lineStartOffsets[i]! + lines[i]!.length + 1);
    }

    const originalCreateRange = document.createRange.bind(document);
    vi.spyOn(document, "createRange").mockImplementation(() => {
      const range = originalCreateRange();
      let startOffset = 0;
      const origSetStart = range.setStart.bind(range);
      range.setStart = (node: Node, offset: number) => {
        startOffset = offset;
        origSetStart(node, offset);
      };
      range.getBoundingClientRect = () => {
        const lineIdx = lineStartOffsets.indexOf(startOffset);
        if (lineIdx === -1) return makeRect(0, 0, 0);
        return makeRect(
          dom.viewportTop + lineTops[lineIdx]! - dom.getScrollTop(),
          lineHeights[lineIdx]!,
          500,
        );
      };
      return range;
    });

    dom.setWidth(571);
    dom.boxes.set(item, { top: 0, height: 120 });
    dom.boxes.set(pre, { top: 0, height: 120 });
    dom.boxes.set(code, { top: 0, height: 120 });
    dom.setScrollTop(84); // 4px into line 2 (targetLine)

    const anchor = capturePassageAnchor(dom.scroller, dom.content)!;
    expect(anchor.block?.tag).toBe("code");
    expect(anchor.block?.codeLineIndex).toBe(2);
    expect(anchor.block?.codeLineOffsetPx).toBe(-4);
    expect(anchor.block?.codeLineFingerprint).toBe(
      "const targetLine = computeExactOffset(anchor);",
    );

    // Widen to 1239px: line 1 unwraps from 60px -> 20px! Line 2 now starts at y=40!
    dom.setWidth(1239);
    lineTops = [0, 20, 40, 60];
    lineHeights = [20, 20, 20, 20];
    dom.boxes.set(item, { top: 0, height: 80 });
    dom.boxes.set(pre, { top: 0, height: 80 });
    dom.boxes.set(code, { top: 0, height: 80 });
    dom.setScrollTop(0);

    const delta = computePassageScrollDelta(dom.scroller, dom.content, item, anchor);
    dom.setScrollTop(dom.getScrollTop() + delta);
    expect(dom.getScrollTop()).toBe(44); // y=40 + 4px into line 2!
    dom.cleanup();
  });

  it("detects React Activity hidden ancestors and measures content width safely", () => {
    const dom = createMockTimelineDom();
    expect(isScrollerHidden(dom.scroller)).toBe(false);
    expect(measureContentWidth(dom.scroller, dom.content)).toBe(571);

    const wrapper = document.createElement("div");
    document.body.appendChild(wrapper);
    wrapper.appendChild(dom.scroller);
    wrapper.style.setProperty("display", "none", "important");
    expect(isScrollerHidden(dom.scroller)).toBe(true);

    wrapper.style.removeProperty("display");
    expect(isScrollerHidden(dom.scroller)).toBe(false);
    wrapper.remove();
  });
});
