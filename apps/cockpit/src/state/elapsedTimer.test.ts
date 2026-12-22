import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ElapsedTimer } from "../components/ElapsedTimer.tsx";
import { type DocumentRender, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import {
  formatCompactDuration,
  formatDurationMs,
  formatElapsedDuration,
  formatQuietDuration,
  getElapsedTimerListenerCountForTest,
  registerElapsedElement,
  registerWaveScale,
  useSharedClock,
} from "./elapsedTimer.ts";

const FIXED_NOW_MS = Date.parse("2026-11-27T12:00:00.000Z");

describe("elapsedTimer", () => {
  let view: DocumentRender;
  useCockpitTestRoot((mounted) => (view = mounted));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);
  });

  afterEach(() => {
    // These spies wrap the fake clock and must be restored before the real clock.
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function makeConnectedSpan(): HTMLSpanElement {
    const el = document.createElement("span");
    view.container.appendChild(el);
    return el;
  }

  it("formats compact tabular-nums durations across seconds, minutes, hours, and clamps negative diffs", () => {
    const start = FIXED_NOW_MS;
    expect(formatElapsedDuration(start, start - 5_000)).toBe("0s");
    expect(formatElapsedDuration(start, start)).toBe("0s");
    expect(formatElapsedDuration(start, start + 42_900)).toBe("42s");
    expect(formatElapsedDuration(start, start + 65_000)).toBe("1m 05s");
    expect(formatElapsedDuration(start, start + 750_000)).toBe("12m 30s");
    expect(formatElapsedDuration(start, start + 3_840_000)).toBe("1h 04m");
    expect(formatElapsedDuration(Number.NaN, null, start)).toBe("—");
    expect(formatElapsedDuration(0, null, start)).toBe("—");
    expect(formatElapsedDuration(-1_000, null, start)).toBe("—");
    expect(formatElapsedDuration(0, start, start)).toBe("—");
  });

  it("formats historical durations independently of timestamps", () => {
    expect(formatDurationMs(0)).toBe("0s");
    expect(formatDurationMs(-1_000)).toBe("0s");
    expect(formatDurationMs(Number.POSITIVE_INFINITY)).toBe("0s");
    expect(formatDurationMs(42_900)).toBe("42.9s");
    expect(formatDurationMs(65_000)).toBe("1m 05s");
    expect(formatDurationMs(3_720_000)).toBe("1h 02m");
    expect(formatDurationMs(65_000, "compact")).toBe("1m");
  });

  it("guards non-positive startedAtMs without registering an active interval and formats quiet durations across the 90s threshold", () => {
    const elInvalid = makeConnectedSpan();
    const cleanupInvalid = registerElapsedElement(elInvalid, 0, null);
    expect(elInvalid.textContent).toBe("—");
    expect(getElapsedTimerListenerCountForTest()).toBe(0);
    cleanupInvalid();

    expect(formatQuietDuration(0, FIXED_NOW_MS)).toBe("");
    expect(formatQuietDuration(Number.NaN, FIXED_NOW_MS)).toBe("");
    expect(formatQuietDuration(FIXED_NOW_MS - 89_999, FIXED_NOW_MS)).toBe("");
    expect(formatQuietDuration(FIXED_NOW_MS - 90_000, FIXED_NOW_MS)).toBe("quiet 1m");
    expect(formatQuietDuration(FIXED_NOW_MS - 180_000, FIXED_NOW_MS)).toBe("quiet 3m");
    expect(formatQuietDuration(FIXED_NOW_MS - 3_900_000, FIXED_NOW_MS)).toBe("quiet 1h 5m");
    expect(formatElapsedDuration(FIXED_NOW_MS - 180_000, FIXED_NOW_MS, FIXED_NOW_MS, "quiet")).toBe(
      "",
    );

    const elQuiet = makeConnectedSpan();
    const cleanupQuiet = registerElapsedElement(elQuiet, FIXED_NOW_MS - 88_000, null, "quiet");
    expect(elQuiet.textContent).toBe("");
    expect(getElapsedTimerListenerCountForTest()).toBe(1);

    vi.advanceTimersByTime(2_000);
    expect(elQuiet.textContent).toBe("quiet 1m");

    vi.advanceTimersByTime(60_000);
    expect(elQuiet.textContent).toBe("quiet 2m");

    cleanupQuiet();
    expect(getElapsedTimerListenerCountForTest()).toBe(0);
  });

  it("writes terminal duration immediately without starting any interval", () => {
    const start = FIXED_NOW_MS - 95_000;
    const end = start + 65_000;
    const el = makeConnectedSpan();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    const cleanup = registerElapsedElement(el, start, end);
    expect(el.textContent).toBe("1m 05s");
    expect(getElapsedTimerListenerCountForTest()).toBe(0);
    expect(setIntervalSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5_000);
    expect(el.textContent).toBe("1m 05s");
    cleanup();
    expect(getElapsedTimerListenerCountForTest()).toBe(0);
  });

  it("uses a single shared 1s interval for multiple active elements and clears it immediately when idle", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    const t0 = FIXED_NOW_MS;
    const elA = makeConnectedSpan();
    const elB = makeConnectedSpan();

    const cleanupA = registerElapsedElement(elA, t0, null);
    const cleanupB = registerElapsedElement(elB, t0 - 59_000, null);

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(getElapsedTimerListenerCountForTest()).toBe(2);
    expect(elA.textContent).toBe("0s");
    expect(elB.textContent).toBe("59s");

    vi.advanceTimersByTime(2_000);
    expect(elA.textContent).toBe("2s");
    expect(elB.textContent).toBe("1m 01s");

    cleanupA();
    expect(getElapsedTimerListenerCountForTest()).toBe(1);
    expect(clearIntervalSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(3_000);
    expect(elA.textContent).toBe("2s");
    expect(elB.textContent).toBe("1m 04s");

    cleanupB();
    expect(getElapsedTimerListenerCountForTest()).toBe(0);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });

  it("moves the wave scale alongside elapsed text and freezes it on completion", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const text = makeConnectedSpan();
    const lanes = makeConnectedSpan();
    const start = FIXED_NOW_MS - 4_000;
    const stopText = registerElapsedElement(text, start, null);
    const stopScale = registerWaveScale(lanes, start, null);
    const duration = () => lanes.style.getPropertyValue("--wave-duration");
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(duration()).toBe("4000");
    vi.advanceTimersByTime(2_000);
    expect(duration()).toBe("6000");
    expect(text.textContent).toBe("6s");
    registerWaveScale(lanes, start, start + 5_900);
    vi.advanceTimersByTime(3_000);
    expect(duration()).toBe("5900");
    stopScale();
    stopText();
    expect(getElapsedTimerListenerCountForTest()).toBe(0);
  });

  it("prunes disconnected elements on tick and stops the shared interval when empty", () => {
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    const el = makeConnectedSpan();
    const t0 = FIXED_NOW_MS;

    registerElapsedElement(el, t0, null);
    expect(getElapsedTimerListenerCountForTest()).toBe(1);

    el.remove();
    expect(el.isConnected).toBe(false);

    vi.advanceTimersByTime(1_000);
    expect(getElapsedTimerListenerCountForTest()).toBe(0);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });

  it("does not allow a stale cleanup callback to evict a newer registration on the same element", () => {
    const el = makeConnectedSpan();
    const t0 = FIXED_NOW_MS;

    const cleanupOld = registerElapsedElement(el, t0 - 10_000, null);
    const cleanupNew = registerElapsedElement(el, t0, null);

    cleanupOld();
    expect(getElapsedTimerListenerCountForTest()).toBe(1);
    vi.advanceTimersByTime(2_000);
    expect(el.textContent).toBe("2s");

    // Re-registering as completed immediately drops it from the active registry.
    registerElapsedElement(el, t0, t0 + 5_000);
    expect(el.textContent).toBe("5s");
    expect(getElapsedTimerListenerCountForTest()).toBe(0);

    cleanupNew();
    expect(getElapsedTimerListenerCountForTest()).toBe(0);
  });

  it("formats compact durations (<1s, <60s, <60m, >=60m) and updates ElapsedTimer in compact mode via the shared 1Hz timer", () => {
    expect(formatCompactDuration(-5_000)).toBe("0s");
    expect(formatCompactDuration(0)).toBe("0s");
    expect(formatCompactDuration(999)).toBe("0s");
    expect(formatCompactDuration(1_000)).toBe("1s");
    expect(formatCompactDuration(42_900)).toBe("42s");
    expect(formatCompactDuration(59_999)).toBe("59s");
    expect(formatCompactDuration(60_000)).toBe("1m");
    expect(formatCompactDuration(52 * 60_000 + 45_000)).toBe("52m");
    expect(formatCompactDuration(3_600_000)).toBe("1h");
    expect(formatCompactDuration(71 * 60_000 + 20_000)).toBe("1h 11m");
    expect(formatCompactDuration(Number.NaN)).toBe("0s");

    expect(
      formatElapsedDuration(FIXED_NOW_MS, FIXED_NOW_MS + 52 * 60_000, FIXED_NOW_MS, "compact"),
    ).toBe("52m");

    const { container: host, root, unmount } = view;

    try {
      act(() => {
        root.render(
          createElement(
            "div",
            null,
            createElement(ElapsedTimer, {
              startedAtMs: FIXED_NOW_MS - 58_000,
              completedAtMs: null,
            }),
            createElement(ElapsedTimer, {
              startedAtMs: FIXED_NOW_MS - 58_000,
              completedAtMs: null,
              format: "compact",
            }),
          ),
        );
      });

      const spans = Array.from(host.querySelectorAll("span"));
      expect(spans[0]?.textContent).toBe("58s");
      expect(spans[1]?.textContent).toBe("58s");
      expect(getElapsedTimerListenerCountForTest()).toBe(2);

      vi.advanceTimersByTime(3_000);
      expect(spans[0]?.textContent).toBe("1m 01s");
      expect(spans[1]?.textContent).toBe("1m");
    } finally {
      unmount();
      expect(getElapsedTimerListenerCountForTest()).toBe(0);
    }
  });

  it("shares the single 1s interval across useSharedClock subscribers and re-renders only on granularity boundaries", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    let renders = 0;

    function Probe({ enabled, granularityMs }: { enabled: boolean; granularityMs: number }) {
      renders += 1;
      const now = useSharedClock(enabled, granularityMs);
      return createElement("output", null, String(now));
    }

    const { container, root, unmount } = view;
    try {
      act(() => {
        root.render(
          createElement(
            "div",
            null,
            createElement(Probe, { enabled: true, granularityMs: 15_000 }),
            createElement(ElapsedTimer, { startedAtMs: FIXED_NOW_MS, completedAtMs: null }),
          ),
        );
      });

      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector("output")?.textContent).toBe(String(FIXED_NOW_MS));
      const initialRenders = renders;

      act(() => {
        vi.advanceTimersByTime(14_000);
      });
      expect(renders).toBe(initialRenders);

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(renders).toBe(initialRenders + 1);
      expect(container.querySelector("output")?.textContent).toBe(String(FIXED_NOW_MS + 15_000));
    } finally {
      unmount();
    }
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });
});
