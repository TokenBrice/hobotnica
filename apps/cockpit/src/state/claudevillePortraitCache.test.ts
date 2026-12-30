import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { flushMicrotasks, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import {
  notifyClaudeVillePortraitLoadError,
  resetClaudeVillePortraitCacheForTest,
  useClaudeVillePortraitStatus,
} from "./claudevillePortraitCache.ts";
import { runSessionTeardown } from "./store/sessionTeardown.ts";

let root: Root;
useCockpitTestRoot((view) => {
  root = view.root;
});

beforeEach(() => {
  vi.useFakeTimers();
  resetClaudeVillePortraitCacheForTest();
});

afterEach(() => {
  resetClaudeVillePortraitCacheForTest();
  vi.useRealTimers();
});

function Probe({ enabled }: { readonly enabled?: boolean }) {
  useClaudeVillePortraitStatus(enabled);
  return null;
}

it.each([true, false])(
  "probes again after a portrait load error only while a portrait is mounted (%s)",
  async (mounted) => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ available: true, assetVersion: "1" }));
    act(() => root.render(createElement(Probe)));
    await act(() => flushMicrotasks());
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    notifyClaudeVillePortraitLoadError();
    if (!mounted) act(() => root.render(null));
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(fetchSpy).toHaveBeenCalledTimes(mounted ? 2 : 1);
  },
);

it.each(["unmounted", "disabled"] as const)(
  "ignores a portrait load error that arrives after portraits are %s",
  async (state) => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ available: true, assetVersion: "1" }));
    act(() => root.render(createElement(Probe, { enabled: true })));
    await act(() => flushMicrotasks());
    act(() => root.render(state === "disabled" ? createElement(Probe, { enabled: false }) : null));

    notifyClaudeVillePortraitLoadError();
    expect(vi.getTimerCount()).toBe(0);
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(fetchSpy.mock.calls).toEqual([
      ["/api/claudeville/status", { credentials: "same-origin" }],
    ]);
  },
);

it("checks again on the first portrait of the next session instead of trusting the old probe", async () => {
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ available: true, assetVersion: "1" }));
  const remount = async () => {
    act(() => root.render(null));
    act(() => root.render(createElement(Probe)));
    await act(() => flushMicrotasks());
  };
  await remount();
  await remount();
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  runSessionTeardown();
  await remount();
  expect(fetchSpy).toHaveBeenCalledTimes(2);
});
