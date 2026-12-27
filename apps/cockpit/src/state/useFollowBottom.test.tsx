import {
  Activity,
  act,
  useImperativeHandle,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { readAttentionScroll } from "./attentionScroll.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { mockResizeObserver } from "../testUtils/mockResizeObserver.ts";
import {
  useFollowBottom,
  type PassageAnchor,
  type PersistedScrollPosition,
  type UseFollowBottomOptions,
  type UseFollowBottomResult,
} from "./useFollowBottom.ts";

interface LayoutGeometry {
  viewportTop: number;
  viewportHeight: number;
  contentWidth: number;
  scrollHeight: number;
  boxes: Map<string, { top: number; height: number }>;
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

function installGeometryMock(
  scroller: HTMLDivElement,
  content: HTMLDivElement,
  geo: LayoutGeometry,
) {
  let scrollTop = 0;
  Object.defineProperty(scroller, "scrollTop", {
    get: () => scrollTop,
    set: (value: number) => {
      const maxTop = Math.max(0, geo.scrollHeight - geo.viewportHeight);
      scrollTop = Math.max(0, Math.min(value, maxTop));
    },
    configurable: true,
  });
  Object.defineProperty(scroller, "scrollHeight", {
    get: () => geo.scrollHeight,
    configurable: true,
  });
  Object.defineProperty(scroller, "clientHeight", {
    get: () => geo.viewportHeight,
    configurable: true,
  });
  Object.defineProperty(scroller, "clientWidth", {
    get: () => geo.contentWidth,
    configurable: true,
  });

  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this === scroller) return makeRect(geo.viewportTop, geo.viewportHeight, geo.contentWidth);
    if (this === content) {
      return makeRect(geo.viewportTop - scrollTop, geo.scrollHeight, geo.contentWidth);
    }
    const id = this.getAttribute("data-layout-id");
    if (id !== null) {
      const box = geo.boxes.get(id);
      if (box) return makeRect(geo.viewportTop + box.top - scrollTop, box.height, geo.contentWidth);
    }
    return makeRect(0, 0, 0);
  });

  return {
    getScrollTop: () => scrollTop,
    setScrollTopRaw: (value: number) => {
      scrollTop = value;
    },
  };
}

interface HarnessProps {
  readonly options: UseFollowBottomOptions;
  readonly apiRef: RefObject<UseFollowBottomResult | null>;
  readonly children: ReactNode;
}

function FollowBottomHarness({ options, apiRef, children }: HarnessProps) {
  const {
    scrollerRef,
    contentRef,
    showJumpLatest,
    hasNewActivity,
    handleScroll,
    handleKeyDown,
    jumpToLatest,
    capturePassage,
    restorePassage,
    flushPendingScrollPersist,
    captureScrollBaseline,
    releaseFollow,
  } = useFollowBottom(options);
  useImperativeHandle(
    apiRef,
    () => ({
      scrollerRef,
      contentRef,
      showJumpLatest,
      hasNewActivity,
      handleScroll,
      handleKeyDown,
      jumpToLatest,
      capturePassage,
      restorePassage,
      flushPendingScrollPersist,
      captureScrollBaseline,
      releaseFollow,
    }),
    [
      capturePassage,
      captureScrollBaseline,
      contentRef,
      flushPendingScrollPersist,
      handleKeyDown,
      handleScroll,
      hasNewActivity,
      jumpToLatest,
      releaseFollow,
      restorePassage,
      scrollerRef,
      showJumpLatest,
    ],
  );
  return (
    <div
      ref={scrollerRef}
      onScroll={handleScroll}
      onKeyDown={handleKeyDown}
      tabIndex={0}
      data-testid="scroller"
    >
      <div ref={contentRef} data-testid="content">
        {children}
      </div>
    </div>
  );
}

describe("useFollowBottom passage anchoring", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("coalesces fractional-zoom content growth outside resize delivery and drops stale frames", () => {
    const observer = mockResizeObserver();
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    vi.stubGlobal("devicePixelRatio", 1.25);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    try {
      const apiRef: RefObject<UseFollowBottomResult | null> = { current: null };
      act(() =>
        root.render(
          <FollowBottomHarness options={{ scopeKey: "zoom" }} apiRef={apiRef}>
            Reply
          </FollowBottomHarness>,
        ),
      );
      const scroller = apiRef.current!.scrollerRef.current!;
      const content = apiRef.current!.contentRef.current!;
      const geometry: LayoutGeometry = {
        viewportTop: 0,
        viewportHeight: 201,
        contentWidth: 488,
        scrollHeight: 588,
        boxes: new Map(),
      };
      installGeometryMock(scroller, content, geometry);
      observer.trigger(scroller);
      expect(scroller.scrollTop).toBe(387);
      geometry.scrollHeight = 700;
      observer.trigger(content);
      geometry.scrollHeight = 800;
      observer.trigger(content);
      expect(scroller.scrollTop).toBe(387);
      expect(frames.size).toBe(1);
      act(() => {
        const callbacks = [...frames.values()];
        frames.clear();
        for (const cb of callbacks) cb(0);
      });
      expect(scroller.scrollTop).toBe(599);
      geometry.scrollHeight = 850;
      observer.trigger(content);
      expect(frames.size).toBe(1);
      act(() => root.render(null));
      expect(frames.size).toBe(0);
    } finally {
      observer.restore();
      vi.unstubAllGlobals();
    }
  });

  it("keeps following when WebKit coalesces a clamped bottom write with async Markdown growth", () => {
    const observer = mockResizeObserver();
    try {
      const apiRef: RefObject<UseFollowBottomResult | null> = { current: null };
      act(() =>
        root.render(
          <FollowBottomHarness options={{ scopeKey: "short-pane" }} apiRef={apiRef}>
            Reply
          </FollowBottomHarness>,
        ),
      );
      const scroller = apiRef.current!.scrollerRef.current!;
      const geometry: LayoutGeometry = {
        viewportTop: 0,
        viewportHeight: 201,
        contentWidth: 488,
        scrollHeight: 588,
        boxes: new Map(),
      };
      const scroll = installGeometryMock(scroller, apiRef.current!.contentRef.current!, geometry);
      observer.trigger();
      expect(scroller.scrollTop).toBe(387);
      // Shorter placeholder clamps scrollTop before the pending scroll event reaches React.
      geometry.scrollHeight = 490;
      scroll.setScrollTopRaw(289);
      observer.trigger();
      geometry.scrollHeight = 3498;
      act(() => {
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      observer.trigger();
      expect(scroller.scrollTop).toBe(3297);
      expect(apiRef.current?.showJumpLatest).toBe(false);
    } finally {
      observer.restore();
    }
  });

  describe("near the top", () => {
    const setup = (onNearTop: (atTop: boolean) => boolean) => {
      const observer = mockResizeObserver();
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
      vi.stubGlobal("cancelAnimationFrame", () => frames.splice(0));
      const apiRef: RefObject<UseFollowBottomResult | null> = { current: null };
      const render = (topSignature: string) =>
        act(() =>
          root.render(
            <FollowBottomHarness
              options={{ scopeKey: "long", topSignature, onNearTop }}
              apiRef={apiRef}
            >
              Reply
            </FollowBottomHarness>,
          ),
        );
      render("page-0");
      const scroller = apiRef.current!.scrollerRef.current!;
      const geometry: LayoutGeometry = {
        viewportTop: 0,
        viewportHeight: 400,
        contentWidth: 600,
        scrollHeight: 10_000,
        boxes: new Map(),
      };
      const scroll = installGeometryMock(scroller, apiRef.current!.contentRef.current!, geometry);
      observer.trigger();
      return {
        geometry,
        render,
        scroller,
        scrollTo: (top: number) => {
          scroll.setScrollTopRaw(top);
          act(() => {
            scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
          });
        },
        runFrames: () => act(() => frames.splice(0).forEach((frame) => frame(0))),
        restore: () => {
          observer.restore();
          vi.unstubAllGlobals();
        },
      };
    };

    it("reports upward scrolling before it reaches the top, and upward gestures at the top", () => {
      const onNearTop = vi.fn(() => false);
      const view = setup(onNearTop);
      try {
        view.scrollTo(5_000);
        view.scrollTo(701);
        expect(onNearTop).not.toHaveBeenCalled();
        view.scrollTo(690);
        expect(onNearTop.mock.calls).toEqual([[false]]);
        view.scrollTo(695);
        expect(onNearTop).toHaveBeenCalledOnce();
        view.scrollTo(0);
        expect(onNearTop.mock.calls).toEqual([[false], [true]]);

        const wheel = (deltaY: number) =>
          act(() => {
            view.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY }));
          });
        wheel(20);
        expect(onNearTop).toHaveBeenCalledTimes(2);
        wheel(-20);
        expect(onNearTop).toHaveBeenCalledTimes(3);
        act(() => {
          view.scroller.dispatchEvent(
            new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }),
          );
        });
        expect(onNearTop).toHaveBeenCalledTimes(4);
      } finally {
        view.restore();
      }
    });

    it("waits for most of a short thread to scroll by", () => {
      const onNearTop = vi.fn(() => false);
      const view = setup(onNearTop);
      try {
        view.geometry.scrollHeight = 800;
        view.scrollTo(400);
        view.scrollTo(300);
        expect(onNearTop).not.toHaveBeenCalled();
        view.scrollTo(250);
        expect(onNearTop).toHaveBeenCalledOnce();
      } finally {
        view.restore();
      }
    });

    it("keeps loading short pages for one upward scroll, up to four, until the reader turns back", () => {
      const onNearTop = vi.fn(() => true);
      const view = setup(onNearTop);
      let page = 0;
      const prepend = () => {
        view.geometry.scrollHeight += 20;
        view.render(`page-${++page}`);
        view.runFrames();
      };
      try {
        view.scrollTo(5_000);
        view.scrollTo(300);
        expect(onNearTop).toHaveBeenCalledTimes(1);
        for (let index = 0; index < 6; index++) prepend();
        expect(onNearTop).toHaveBeenCalledTimes(4);
        expect(view.scroller.scrollTop).toBe(420);

        view.scrollTo(300);
        expect(onNearTop).toHaveBeenCalledTimes(5);
        view.scrollTo(330);
        prepend();
        expect(onNearTop).toHaveBeenCalledTimes(5);
      } finally {
        view.restore();
      }
    });
  });

  it("captures and restores a passage across jumpToLatest, width resize, incoming media, tool expansion, sending a message, and cancels on user gesture", () => {
    const observer = mockResizeObserver();
    try {
      const apiRef: RefObject<UseFollowBottomResult | null> = { current: null };
      const api = () => apiRef.current!;
      const persisted: PersistedScrollPosition[] = [];
      const geo: LayoutGeometry = {
        viewportTop: 100,
        viewportHeight: 400,
        contentWidth: 571,
        scrollHeight: 2600,
        boxes: new Map([
          ["m1", { top: 0, height: 300 }],
          ["m2", { top: 320, height: 1400 }],
          ["m2-p1", { top: 320, height: 240 }],
          ["m2-code", { top: 580, height: 1000 }],
          ["m2-code-body", { top: 608, height: 960 }],
          ["m3", { top: 1740, height: 860 }],
        ]),
      };
      const codeLines = Array.from({ length: 48 }, (_, i) => `fn line_${i}() -> usize { ${i} }`);

      const renderView = (contentSignature: string, extraMessage = false) => {
        act(() => {
          root.render(
            <FollowBottomHarness
              options={{
                scopeKey: "thread-1",
                contentSignature,
                onPersistScroll: (_scope, pos) => persisted.push(pos),
              }}
              apiRef={apiRef}
            >
              <div data-scroll-anchor="t:m1" data-layout-id="m1">
                <p>Earlier message</p>
              </div>
              <div data-scroll-anchor="t:m2" data-layout-id="m2">
                <p data-layout-id="m2-p1">Diagnosis paragraph before code</p>
                <div data-code-block="true" data-layout-id="m2-code">
                  <div>rust 48 lines</div>
                  <div className="relative">
                    <pre>
                      <code data-layout-id="m2-code-body">{codeLines.join("\n")}</code>
                    </pre>
                  </div>
                </div>
                <button type="button" data-testid="inline-btn">
                  Copy
                </button>
              </div>
              <div data-scroll-anchor="t:m3" data-layout-id="m3">
                <p>Latest reply</p>
              </div>
              {extraMessage ? (
                <div data-scroll-anchor="t:m4" data-layout-id="m4">
                  <p>Sent follow-up</p>
                </div>
              ) : null}
            </FollowBottomHarness>,
          );
        });
      };

      renderView("sig-1");
      const scroller = api().scrollerRef.current!;
      const content = api().contentRef.current!;
      const mock = installGeometryMock(scroller, content, geo);

      // Start at bottom, then user scrolls up to line 25 of m2's code block:
      // code starts at y=608, line height = 960/48 = 20px -> line 25 top = 608 + 500 = 1108.
      // Scroll to 1112 (4px into line 25).
      act(() => {
        scroller.scrollTop = 1112;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      expect(api().showJumpLatest).toBe(true);

      const saved = api().capturePassage();
      expect(saved).not.toBeNull();
      expect(saved!.itemKey).toBe("t:m2");
      expect(saved!.block?.tag).toBe("code");
      expect(saved!.block?.codeLineIndex).toBe(25);
      expect(saved!.block?.codeLineOffsetPx).toBe(-4);

      // User jumps to latest.
      act(() => api().jumpToLatest());
      expect(mock.getScrollTop()).toBe(2200);
      expect(api().showJumpLatest).toBe(false);

      // Switch to Focus (1239px): m1 shrinks by 120px, m2-p1 shrinks by 100px!
      // code body now starts at y = 608 - 220 = 388; line 25 is at 388 + 500 = 888.
      geo.contentWidth = 1239;
      geo.scrollHeight = 2380;
      geo.boxes.set("m1", { top: 0, height: 180 });
      geo.boxes.set("m2", { top: 200, height: 1300 });
      geo.boxes.set("m2-p1", { top: 200, height: 140 });
      geo.boxes.set("m2-code", { top: 360, height: 1000 });
      geo.boxes.set("m2-code-body", { top: 388, height: 960 });
      geo.boxes.set("m3", { top: 1520, height: 860 });

      // Click Back -> restorePassage(saved) restores line 25 at y = 888 + 4 = 892!
      let restored = false;
      act(() => {
        restored = api().restorePassage(saved!);
      });
      expect(restored).toBe(true);
      expect(mock.getScrollTop()).toBe(892);
      expect(api().showJumpLatest).toBe(true);

      // Programmatic scroll echo must NOT release the held passage anchor.
      act(() => {
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });

      // Clicking a button inside content (e.g. Copy / line numbers) must NOT release the held anchor.
      const inlineBtn = container.querySelector<HTMLButtonElement>('[data-testid="inline-btn"]')!;
      act(() => {
        inlineBtn.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      });

      // Incoming media loads in m1 (+300px) -> ResizeObserver shifts scrollTop by +300 (892 -> 1192).
      geo.scrollHeight = 2680;
      geo.boxes.set("m1", { top: 0, height: 480 });
      geo.boxes.set("m2", { top: 500, height: 1300 });
      geo.boxes.set("m2-p1", { top: 500, height: 140 });
      geo.boxes.set("m2-code", { top: 660, height: 1000 });
      geo.boxes.set("m2-code-body", { top: 688, height: 960 });
      geo.boxes.set("m3", { top: 1820, height: 860 });
      observer.trigger();
      expect(mock.getScrollTop()).toBe(1192);

      // Tool expansion above in m1 (+150px) -> scrollTop shifts to 1342, keeping line 25 pinned.
      geo.scrollHeight = 2830;
      geo.boxes.set("m1", { top: 0, height: 630 });
      geo.boxes.set("m2", { top: 650, height: 1300 });
      geo.boxes.set("m2-p1", { top: 650, height: 140 });
      geo.boxes.set("m2-code", { top: 810, height: 1000 });
      geo.boxes.set("m2-code-body", { top: 838, height: 960 });
      geo.boxes.set("m3", { top: 1970, height: 860 });
      observer.trigger();
      expect(mock.getScrollTop()).toBe(1342);

      // Sending a message appends m4 at bottom -> stays pinned at 1342 and raises hasNewActivity.
      geo.scrollHeight = 3030;
      geo.boxes.set("m4", { top: 2830, height: 200 });
      renderView("sig-2", true);
      expect(mock.getScrollTop()).toBe(1342);
      expect(api().hasNewActivity).toBe(true);

      // User wheel gesture cancels the held anchor cleanly.
      act(() => {
        scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true }));
      });
      geo.scrollHeight = 3230;
      geo.boxes.set("m1", { top: 0, height: 830 });
      geo.boxes.set("m2", { top: 850, height: 1300 });
      geo.boxes.set("m2-code", { top: 1010, height: 1000 });
      geo.boxes.set("m2-code-body", { top: 1038, height: 960 });
      observer.trigger();
      expect(mock.getScrollTop()).toBe(1342);
    } finally {
      observer.restore();
    }
  });

  it("returns false and does not move or disengage follow when restorePassage targets a missing itemKey", () => {
    const apiRef: RefObject<UseFollowBottomResult | null> = { current: null };
    const api = () => apiRef.current!;
    const geo: LayoutGeometry = {
      viewportTop: 100,
      viewportHeight: 400,
      contentWidth: 744,
      scrollHeight: 1400,
      boxes: new Map([["m1", { top: 0, height: 1400 }]]),
    };
    act(() => {
      root.render(
        <FollowBottomHarness
          options={{ scopeKey: "thread-missing", contentSignature: "sig-1" }}
          apiRef={apiRef}
        >
          <div data-scroll-anchor="t:m1" data-layout-id="m1">
            <p>Only loaded message</p>
          </div>
        </FollowBottomHarness>,
      );
    });
    const scroller = api().scrollerRef.current!;
    const content = api().contentRef.current!;
    const mock = installGeometryMock(scroller, content, geo);
    act(() => api().jumpToLatest());
    expect(mock.getScrollTop()).toBe(1000);

    const missing: PassageAnchor = { itemKey: "t:unloaded-earlier", offsetPx: -20 };
    let ok = true;
    act(() => {
      ok = api().restorePassage(missing);
    });
    expect(ok).toBe(false);
    expect(mock.getScrollTop()).toBe(1000);
    expect(api().showJumpLatest).toBe(false);
  });

  it("avoids anchor scanning when following bottom and preserves normal reading across width changes and media growth", () => {
    const observer = mockResizeObserver();
    try {
      const apiRef: RefObject<UseFollowBottomResult | null> = { current: null };
      const api = () => apiRef.current!;
      const geo: LayoutGeometry = {
        viewportTop: 100,
        viewportHeight: 400,
        contentWidth: 571,
        scrollHeight: 2000,
        boxes: new Map([
          ["m1", { top: 0, height: 400 }],
          ["m2", { top: 420, height: 900 }],
          ["m2-p1", { top: 420, height: 300 }],
          ["m2-p2", { top: 740, height: 240 }],
          ["m3", { top: 1340, height: 660 }],
        ]),
      };
      const renderView = (sig: string) => {
        act(() => {
          root.render(
            <FollowBottomHarness
              options={{ scopeKey: "thread-normal", contentSignature: sig }}
              apiRef={apiRef}
            >
              <div data-scroll-anchor="t:m1" data-layout-id="m1">
                <p>First</p>
              </div>
              <div data-scroll-anchor="t:m2" data-layout-id="m2">
                <p data-layout-id="m2-p1">Upper prose</p>
                <p data-layout-id="m2-p2">Target paragraph in normal reading</p>
              </div>
              <div data-scroll-anchor="t:m3" data-layout-id="m3">
                <p>Streaming tail</p>
              </div>
            </FollowBottomHarness>,
          );
        });
      };

      renderView("s1");
      const scroller = api().scrollerRef.current!;
      const content = api().contentRef.current!;
      const mock = installGeometryMock(scroller, content, geo);
      act(() => api().jumpToLatest());

      // While following bottom, streaming deltas and ResizeObserver perform zero querySelectorAll scans.
      const qsaSpy = vi.spyOn(Element.prototype, "querySelectorAll");
      geo.scrollHeight = 2200;
      renderView("s2");
      observer.trigger();
      geo.scrollHeight = 2400;
      renderView("s3");
      observer.trigger();
      expect(mock.getScrollTop()).toBe(2000);
      expect(qsaSpy).not.toHaveBeenCalled();

      // User scrolls up to 60px into m2-p2 (y=740, height=240 -> 25% progress -> scrollTop=800).
      act(() => {
        scroller.scrollTop = 800;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });

      // Focus/split width change 571 -> 1239px shrinks m1, m2-p1, and m2-p2 (240 -> 120px at y=360).
      geo.contentWidth = 1239;
      geo.scrollHeight = 1800;
      geo.boxes.set("m1", { top: 0, height: 200 });
      geo.boxes.set("m2", { top: 220, height: 600 });
      geo.boxes.set("m2-p1", { top: 220, height: 120 });
      geo.boxes.set("m2-p2", { top: 360, height: 120 });
      geo.boxes.set("m3", { top: 840, height: 960 });
      observer.trigger();
      // 25% of 120px = 30px into m2-p2 at y=360 -> scrollTop = 390!
      expect(mock.getScrollTop()).toBe(390);

      // Browser echoes programmatic scroll -> must keep reading anchor alive for next media load.
      act(() => {
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });

      // Incoming media loads in m1 (+250px) -> scrollTop shifts from 390 -> 640.
      geo.scrollHeight = 2050;
      geo.boxes.set("m1", { top: 0, height: 450 });
      geo.boxes.set("m2", { top: 470, height: 600 });
      geo.boxes.set("m2-p1", { top: 470, height: 120 });
      geo.boxes.set("m2-p2", { top: 610, height: 120 });
      geo.boxes.set("m3", { top: 1090, height: 960 });
      observer.trigger();
      expect(mock.getScrollTop()).toBe(640);
    } finally {
      observer.restore();
    }
  });

  it("restores both reading passage and bottom-follow across React Activity hide/reveal cycles", () => {
    const apiRef: RefObject<UseFollowBottomResult | null> = { current: null };
    const api = () => apiRef.current!;
    const geo: LayoutGeometry = {
      viewportTop: 100,
      viewportHeight: 400,
      contentWidth: 571,
      scrollHeight: 2000,
      boxes: new Map([
        ["m1", { top: 0, height: 500 }],
        ["m2", { top: 520, height: 700 }],
        ["m2-p1", { top: 520, height: 220 }],
        ["m2-p2", { top: 760, height: 200 }],
        ["m3", { top: 1240, height: 760 }],
      ]),
    };

    const renderMode = (mode: "visible" | "hidden", sig: string) => {
      act(() => {
        root.render(
          <Activity mode={mode}>
            <FollowBottomHarness
              options={{ scopeKey: "thread-activity", contentSignature: sig }}
              apiRef={apiRef}
            >
              <div data-scroll-anchor="t:m1" data-layout-id="m1">
                <p>Intro</p>
              </div>
              <div data-scroll-anchor="t:m2" data-layout-id="m2">
                <p data-layout-id="m2-p1">Paragraph 1</p>
                <p data-layout-id="m2-p2">Paragraph 2 under Activity</p>
              </div>
              <div data-scroll-anchor="t:m3" data-layout-id="m3">
                <p>Latest</p>
              </div>
            </FollowBottomHarness>
          </Activity>,
        );
      });
    };

    renderMode("visible", "a1");
    const scroller = api().scrollerRef.current!;
    const content = api().contentRef.current!;
    const mock = installGeometryMock(scroller, content, geo);

    // 1. Reading earlier passage -> hide -> browser resets scrollTop to 0 & width changes -> reveal.
    act(() => {
      scroller.scrollTop = 810; // 50px into m2-p2 (y=760, h=200 -> 25%)
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    renderMode("hidden", "a1");
    mock.setScrollTopRaw(0); // Simulate WebKitGTK losing scrollTop under display:none.

    // While hidden, pane resizes to 744px and a new reply arrives.
    geo.contentWidth = 744;
    geo.scrollHeight = 1900;
    geo.boxes.set("m1", { top: 0, height: 350 });
    geo.boxes.set("m2", { top: 370, height: 500 });
    geo.boxes.set("m2-p1", { top: 370, height: 150 });
    geo.boxes.set("m2-p2", { top: 540, height: 120 });
    geo.boxes.set("m3", { top: 890, height: 1010 });

    renderMode("visible", "a2");
    // 25% into 120px m2-p2 at y=540 -> scrollTop = 570, and hasNewActivity turns true!
    expect(mock.getScrollTop()).toBe(570);
    expect(api().hasNewActivity).toBe(true);

    // 2. Following bottom -> hide -> browser resets scrollTop to 0 with NO new content -> reveal.
    act(() => api().jumpToLatest());
    expect(mock.getScrollTop()).toBe(1500);
    renderMode("hidden", "a2");
    mock.setScrollTopRaw(0);
    renderMode("visible", "a2");
    expect(mock.getScrollTop()).toBe(1500);

    // 3. Explicit restorePassage survives an Activity hide/reveal + width change,
    //    and capturePassage while hidden preserves the reading anchor instead of returning garbage.
    const target: PassageAnchor = {
      itemKey: "t:m2",
      offsetPx: -170,
      contentWidthPx: 744,
      block: {
        index: 1,
        tag: "p",
        offsetPx: -20,
        progress: 20 / 120,
        heightPx: 120,
        textFingerprint: "Paragraph 2 under Activity",
      },
    };
    let restored = false;
    act(() => {
      restored = api().restorePassage(target);
    });
    expect(restored).toBe(true);
    expect(mock.getScrollTop()).toBe(560);

    const hiddenApi = api();
    renderMode("hidden", "a2");
    mock.setScrollTopRaw(0);
    // While hidden under React Activity, refs are detached; capturePassage retains the active passage
    // and restorePassage refuses to claim success against an unmounted DOM.
    expect(hiddenApi.capturePassage()?.itemKey).toBe("t:m2");
    expect(hiddenApi.restorePassage(target)).toBe(false);

    // Reveal again: the restored passage is immediately re-applied in layout.
    renderMode("visible", "a2");
    expect(mock.getScrollTop()).toBe(560);
  });

  it.each(["scrollbar", "keydown", "touchstart"] as const)(
    "cancels a restored passage anchor on %s gesture",
    (gesture) => {
      const observer = mockResizeObserver();
      try {
        const apiRef: RefObject<UseFollowBottomResult | null> = { current: null };
        const api = () => apiRef.current!;
        const geo: LayoutGeometry = {
          viewportTop: 100,
          viewportHeight: 400,
          contentWidth: 744,
          scrollHeight: 2000,
          boxes: new Map([
            ["m1", { top: 0, height: 400 }],
            ["m2", { top: 420, height: 600 }],
            ["m2-p1", { top: 420, height: 180 }],
          ]),
        };
        act(() => {
          root.render(
            <FollowBottomHarness
              options={{ scopeKey: `thread-${gesture}`, contentSignature: "s1" }}
              apiRef={apiRef}
            >
              <div data-scroll-anchor="t:m1" data-layout-id="m1">
                <p>Above</p>
              </div>
              <div data-scroll-anchor="t:m2" data-layout-id="m2">
                <p data-layout-id="m2-p1">Anchor paragraph</p>
              </div>
            </FollowBottomHarness>,
          );
        });
        const scroller = api().scrollerRef.current!;
        const content = api().contentRef.current!;
        const mock = installGeometryMock(scroller, content, geo);

        act(() => {
          api().restorePassage({
            itemKey: "t:m2",
            offsetPx: -10,
            contentWidthPx: 744,
            block: {
              index: 0,
              tag: "p",
              offsetPx: -10,
              progress: 10 / 180,
              heightPx: 180,
              textFingerprint: "Anchor paragraph",
            },
          });
        });
        expect(mock.getScrollTop()).toBe(430);

        act(() => {
          if (gesture === "scrollbar") {
            scroller.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
          } else if (gesture === "keydown") {
            scroller.dispatchEvent(
              new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }),
            );
          } else {
            scroller.dispatchEvent(new Event("touchstart", { bubbles: true }));
          }
        });

        // After user gesture, layout growth above must NOT pull scrollTop back to the old anchor.
        geo.scrollHeight = 2300;
        geo.boxes.set("m1", { top: 0, height: 700 });
        geo.boxes.set("m2", { top: 720, height: 600 });
        geo.boxes.set("m2-p1", { top: 720, height: 180 });
        observer.trigger();
        expect(mock.getScrollTop()).toBe(430);
      } finally {
        observer.restore();
      }
    },
  );

  it("keeps a full PassageAnchor on attention scroll capture (visible and hidden) across width resize while persisting only itemKey and offsetPx", () => {
    const apiRef: RefObject<UseFollowBottomResult | null> = { current: null };
    const api = () => apiRef.current!;
    const persisted: PersistedScrollPosition[] = [];
    const geo: LayoutGeometry = {
      viewportTop: 100,
      viewportHeight: 400,
      contentWidth: 571,
      scrollHeight: 2200,
      boxes: new Map([
        ["m1", { top: 0, height: 240 }],
        ["m2", { top: 260, height: 1100 }],
        ["m2-p1", { top: 260, height: 320 }],
        ["m2-p2", { top: 600, height: 200 }],
        ["m2-p3", { top: 820, height: 540 }],
        ["m3", { top: 1380, height: 820 }],
      ]),
    };

    const renderView = (
      scrollRestore?: UseFollowBottomOptions["scrollRestore"],
      contentSignature = "att-1",
    ) => {
      act(() => {
        root.render(
          <FollowBottomHarness
            options={{
              scopeKey: "thread-att",
              attentionScope: "timeline:thread-att",
              contentSignature,
              scrollRestore,
              onPersistScroll: (_scope, pos) => persisted.push(pos),
            }}
            apiRef={apiRef}
          >
            <div data-scroll-anchor="t:m1" data-layout-id="m1">
              <p>Intro</p>
            </div>
            <div data-scroll-anchor="t:m2" data-layout-id="m2">
              <p data-layout-id="m2-p1">Long upper paragraph</p>
              <p data-layout-id="m2-p2">Target middle paragraph during triage detour</p>
              <p data-layout-id="m2-p3">Trailing paragraph</p>
            </div>
            <div data-scroll-anchor="t:m3" data-layout-id="m3">
              <p>Latest</p>
            </div>
          </FollowBottomHarness>,
        );
      });
    };

    renderView();
    const scroller = api().scrollerRef.current!;
    const content = api().contentRef.current!;
    const mock = installGeometryMock(scroller, content, geo);

    // Reader is 50px (25%) into m2-p2 (top=600, height=200) -> scrollTop = 650.
    act(() => {
      scroller.scrollTop = 650;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });

    // 1. Visible attention capture (e.g. Ctrl+4 to Triage) preserves full PassageAnchor.
    const capturedVisible = readAttentionScroll("timeline:thread-att");
    expect(capturedVisible).not.toBeNull();
    expect(capturedVisible!.anchor).toMatchObject({
      itemKey: "t:m2",
      contentWidthPx: 571,
      block: {
        tag: "p",
        index: 1,
        progress: 0.25,
        textFingerprint: "Target middle paragraph during triage detour",
      },
    });

    // 2. Hidden attention capture (display:none) also preserves the full PassageAnchor.
    scroller.style.display = "none";
    const capturedHidden = readAttentionScroll("timeline:thread-att");
    expect(capturedHidden?.anchor).toMatchObject({
      itemKey: "t:m2",
      contentWidthPx: 571,
      block: {
        tag: "p",
        index: 1,
        textFingerprint: "Target middle paragraph during triage detour",
      },
    });
    scroller.style.removeProperty("display");

    // Simulate resizing pane during Triage detour (571px -> 1239px):
    // m1 shrinks 240->120, m2-p1 shrinks 320->140, m2-p2 shrinks 200->100 at y=280.
    geo.contentWidth = 1239;
    geo.scrollHeight = 1600;
    geo.boxes.set("m1", { top: 0, height: 120 });
    geo.boxes.set("m2", { top: 140, height: 640 });
    geo.boxes.set("m2-p1", { top: 140, height: 140 });
    geo.boxes.set("m2-p2", { top: 300, height: 100 });
    geo.boxes.set("m2-p3", { top: 420, height: 360 });
    geo.boxes.set("m3", { top: 800, height: 800 });
    mock.setScrollTopRaw(0);
    persisted.length = 0;

    // Return with Ctrl+Shift+S -> explicit scrollRestore applies full PassageAnchor at new width.
    renderView({ key: "thread-att", position: capturedVisible! });
    // 25% of 100px m2-p2 at y=300 -> scrollTop = 325!
    expect(mock.getScrollTop()).toBe(325);

    // Persistent scroll writes MUST reduce anchor to only itemKey and offsetPx (no snippets!).
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.anchor).toEqual({
      itemKey: "t:m2",
      offsetPx: capturedVisible!.anchor!.offsetPx,
    });
    expect(JSON.stringify(persisted)).not.toContain("Target middle paragraph");
    expect(JSON.stringify(persisted)).not.toContain("block");
  });

  it("returns false and retains state when restorePassage cannot resolve a saved code line beyond a folded block", () => {
    const apiRef: RefObject<UseFollowBottomResult | null> = { current: null };
    const api = () => apiRef.current!;
    const geo: LayoutGeometry = {
      viewportTop: 100,
      viewportHeight: 400,
      contentWidth: 744,
      scrollHeight: 1600,
      boxes: new Map([
        ["m1", { top: 0, height: 600 }],
        ["m1-code", { top: 0, height: 588 }],
        ["m1-code-body", { top: 28, height: 560 }],
        ["m2", { top: 620, height: 980 }],
      ]),
    };
    const foldedLines = Array.from({ length: 28 }, (_, i) => `const line_${i} = ${i};`);
    act(() => {
      root.render(
        <FollowBottomHarness
          options={{ scopeKey: "thread-folded-fail", contentSignature: "f1" }}
          apiRef={apiRef}
        >
          <div data-scroll-anchor="t:m1" data-layout-id="m1">
            <div data-code-block="true" data-layout-id="m1-code">
              <pre>
                <code data-layout-id="m1-code-body">{foldedLines.join("\n")}</code>
              </pre>
            </div>
          </div>
          <div data-scroll-anchor="t:m2" data-layout-id="m2">
            <p>Latest</p>
          </div>
        </FollowBottomHarness>,
      );
    });
    const scroller = api().scrollerRef.current!;
    const content = api().contentRef.current!;
    const mock = installGeometryMock(scroller, content, geo);
    act(() => api().jumpToLatest());
    expect(mock.getScrollTop()).toBe(1200);

    const savedLine80: PassageAnchor = {
      itemKey: "t:m1",
      offsetPx: -1632,
      contentWidthPx: 744,
      itemHeightPx: 2040,
      block: {
        index: 0,
        tag: "code",
        offsetPx: -1632,
        progress: 0.8,
        heightPx: 2028,
        textFingerprint: "const line_0 = 0;",
        codeLineIndex: 80,
        codeLineOffsetPx: -4,
        codeLineProgress: 0.2,
        codeLineHeightPx: 20,
        codeLineCount: 100,
        codeLineFingerprint: "const line_80 = 80;",
      },
    };
    let restored = true;
    act(() => {
      restored = api().restorePassage(savedLine80);
    });
    expect(restored).toBe(false);
    expect(mock.getScrollTop()).toBe(1200);
    expect(api().showJumpLatest).toBe(false);
  });

  it("avoids DOM text-node walks in passageAnchor during repeated streaming tail updates while reading an unchanged large code block", () => {
    const apiRef: RefObject<UseFollowBottomResult | null> = { current: null };
    const api = () => apiRef.current!;
    const geo: LayoutGeometry = {
      viewportTop: 100,
      viewportHeight: 400,
      contentWidth: 744,
      scrollHeight: 3400,
      boxes: new Map([
        ["m1", { top: 0, height: 2600 }],
        ["m1-code", { top: 0, height: 2560 }],
        ["m1-code-body", { top: 28, height: 2400 }],
        ["m2", { top: 2620, height: 780 }],
      ]),
    };
    const lines = Array.from({ length: 120 }, (_, i) => `const token_${i} = run(${i});`);
    const renderView = (sig: string, tailText: string) => {
      act(() => {
        root.render(
          <FollowBottomHarness
            options={{ scopeKey: "thread-stream-perf", contentSignature: sig }}
            apiRef={apiRef}
          >
            <div data-scroll-anchor="t:m1" data-layout-id="m1">
              <div data-code-block="true" data-layout-id="m1-code">
                <pre>
                  <code data-layout-id="m1-code-body">
                    {lines.map((line, i) => (
                      <span key={line}>{i < lines.length - 1 ? `${line}\n` : line}</span>
                    ))}
                  </code>
                </pre>
              </div>
            </div>
            <div data-scroll-anchor="t:m2" data-layout-id="m2">
              <p>{tailText}</p>
            </div>
          </FollowBottomHarness>,
        );
      });
    };

    renderView("s0", "Streaming");
    const scroller = api().scrollerRef.current!;
    const content = api().contentRef.current!;
    const mock = installGeometryMock(scroller, content, geo);

    // Scroll to line 80 of m1's large highlighted code block (28 + 80*20 = 1628 -> 1632).
    act(() => {
      scroller.scrollTop = 1632;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(api().showJumpLatest).toBe(true);

    const walkerSpy = vi.spyOn(document, "createTreeWalker");
    const qsaSpy = vi.spyOn(Element.prototype, "querySelectorAll");

    // 15 streaming tail updates arrive in m2 below; m1's geometry & DOM are unchanged.
    for (let i = 1; i <= 15; i += 1) {
      geo.scrollHeight = 3400 + i * 20;
      geo.boxes.set("m2", { top: 2620, height: 780 + i * 20 });
      renderView(`s${i}`, `Streaming token ${i}`);
    }

    expect(mock.getScrollTop()).toBe(1632);
    expect(api().hasNewActivity).toBe(true);
    const textNodeWalks = walkerSpy.mock.calls.filter(
      ([, whatToShow]) => whatToShow === NodeFilter.SHOW_TEXT,
    );
    expect(textNodeWalks).toHaveLength(0);
    expect(qsaSpy).not.toHaveBeenCalled();
  });

  it("reopens a folded code block synchronously before measuring during restorePassage", () => {
    const apiRef: RefObject<UseFollowBottomResult | null> = { current: null };
    const api = () => apiRef.current!;
    const fullLines = Array.from({ length: 100 }, (_, i) => `const line_${i} = ${i};`);
    const geo: LayoutGeometry = {
      viewportTop: 100,
      viewportHeight: 400,
      contentWidth: 744,
      scrollHeight: 3000,
      boxes: new Map([
        ["m1", { top: 0, height: 600 }],
        ["m1-code", { top: 0, height: 588 }],
        ["m1-code-body", { top: 28, height: 560 }],
        ["m2", { top: 620, height: 980 }],
      ]),
    };

    function FoldableCodeMessage() {
      const [expanded, setExpanded] = useState(false);
      const visible = expanded ? fullLines : fullLines.slice(0, 28);
      return (
        <div
          data-code-block="true"
          data-code-folded={expanded ? undefined : "true"}
          data-layout-id="m1-code"
        >
          <pre>
            <code data-layout-id="m1-code-body">{visible.join("\n")}</code>
          </pre>
          <button
            type="button"
            data-code-fold-toggle="true"
            onClick={() => {
              geo.scrollHeight = 3020;
              geo.boxes.set("m1", { top: 0, height: 2040 });
              geo.boxes.set("m1-code", { top: 0, height: 2028 });
              geo.boxes.set("m1-code-body", { top: 28, height: 2000 });
              geo.boxes.set("m2", { top: 2060, height: 960 });
              setExpanded(true);
            }}
          >
            {expanded ? "Collapse" : "Show all 100 lines"}
          </button>
        </div>
      );
    }

    act(() => {
      root.render(
        <FollowBottomHarness
          options={{ scopeKey: "thread-reopen-fold", contentSignature: "rf1" }}
          apiRef={apiRef}
        >
          <div data-scroll-anchor="t:m1" data-layout-id="m1">
            <FoldableCodeMessage />
          </div>
          <div data-scroll-anchor="t:m2" data-layout-id="m2">
            <p>Latest</p>
          </div>
        </FollowBottomHarness>,
      );
    });
    const scroller = api().scrollerRef.current!;
    const content = api().contentRef.current!;
    const mock = installGeometryMock(scroller, content, geo);
    act(() => api().jumpToLatest());

    const savedLine80: PassageAnchor = {
      itemKey: "t:m1",
      offsetPx: -1632,
      contentWidthPx: 744,
      itemHeightPx: 2040,
      block: {
        index: 0,
        tag: "code",
        offsetPx: -1632,
        progress: 0.8,
        heightPx: 2028,
        textFingerprint: "const line_0 = 0;",
        codeLineIndex: 80,
        codeLineOffsetPx: -4,
        codeLineProgress: 0.2,
        codeLineHeightPx: 20,
        codeLineCount: 100,
        codeLineFingerprint: "const line_80 = 80;",
      },
    };

    let restored = false;
    act(() => {
      restored = api().restorePassage(savedLine80);
    });
    expect(restored).toBe(true);
    expect(container.querySelector("[data-code-folded]")).toBeNull();
    expect(container.textContent).toContain("const line_80 = 80;");
    expect(mock.getScrollTop()).toBe(1632);
  });
});
