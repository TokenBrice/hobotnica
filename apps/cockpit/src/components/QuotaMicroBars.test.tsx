import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { QuotaMicroBars } from "./QuotaMicroBars.tsx";

const NOW = Date.parse("2026-12-01T09:00:00.000Z");

describe("QuotaMicroBars", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));

  afterEach(() => {
    vi.useRealTimers();
  });

  it("formats compact reset readouts from resetsAt", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(NOW);
    const offsets: ReadonlyArray<readonly [string, number]> = [
      ["lapsed", -1_000],
      ["seconds", 30_000],
      ["minutes", 42 * 60_000],
      ["days-hours", (3 * 24 + 4) * 60 * 60_000],
      ["days", 2 * 24 * 60 * 60_000],
    ];
    act(() => {
      root.render(
        <QuotaMicroBars
          layout="stacked"
          windows={offsets.map(([id, offsetMs]) => ({
            id,
            label: id,
            shortLabel: id,
            remainingPercent: 50,
            resetCountdown: null,
            isWarning: false,
            paceTickRatio: null,
            resetsAt: new Date(NOW + offsetMs).toISOString(),
          }))}
        />,
      );
    });
    expect(
      offsets.map(
        ([id]) => container.querySelector(`[data-quota-reset="${id}"]`)?.textContent ?? null,
      ),
    ).toEqual(["↻ now", "↻ <1m", "↻ 42m", "↻ 3d4h", "↻ 2d"]);
  });

  it("renders LED meters with a pace marker and recomputes the reset countdown from resetsAt", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(NOW);
    act(() => {
      root.render(
        <QuotaMicroBars
          layout="stacked"
          windows={[
            {
              id: "session",
              label: "5-hour session",
              shortLabel: "5h",
              remainingPercent: 62,
              resetCountdown: "stale",
              isWarning: false,
              paceTickRatio: 0.4,
              resetsAt: new Date(NOW + (60 + 42) * 60_000 + 30_000).toISOString(),
            },
            {
              id: "weekly",
              label: "Weekly",
              shortLabel: "7d",
              remainingPercent: 6,
              resetCountdown: "2d",
              isWarning: true,
              paceTickRatio: null,
            },
          ]}
        />,
      );
    });

    const session = container.querySelector('[data-quota-window="session"]')!;
    const meter = session.querySelector('svg[role="meter"]')!;
    expect(meter.querySelectorAll("rect[data-cell]")).toHaveLength(16);
    expect(meter.getAttribute("aria-valuenow")).toBe("62");
    expect(meter.querySelector("[data-threshold]")?.getAttribute("data-threshold")).toBe("40");
    expect(container.querySelector('[data-quota-reset="session"]')?.textContent).toBe("↻ 1h42");
    expect(session.getAttribute("aria-label")).toContain("5-hour session: 62% remaining");

    // Without resetsAt the static countdown stands; under 10% remaining goes critical.
    expect(container.querySelector('[data-quota-reset="weekly"]')?.textContent).toBe("↻ 2d");
    expect(
      container
        .querySelector('[data-quota-window="weekly"] svg[role="meter"]')
        ?.getAttribute("data-tone"),
    ).toBe("critical");

    try {
      await act(() => setLanguage("sr-Cyrl"));
      expect(session.textContent).toContain("5ч");
      expect(container.querySelector('[data-quota-reset="session"]')?.textContent).toBe("↻ 1ч42");
      expect(container.querySelector('[data-quota-reset="weekly"]')?.textContent).toBe("↻ 2д");
      expect(
        container.querySelector('[data-quota-window="weekly"]')?.getAttribute("aria-label"),
      ).toBe("Недељно: преостало 6%, обнавља се за 2д");
    } finally {
      await act(() => setLanguage("en"));
    }

    act(() => {
      vi.advanceTimersByTime(60 * 60_000);
    });
    expect(container.querySelector('[data-quota-reset="session"]')?.textContent).toBe("↻ 42m");

    act(() => {
      root.render(<></>);
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
