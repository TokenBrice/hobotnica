import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { flushMicrotasks, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import {
  notifyClaudeVillePortraitLoadError,
  resetClaudeVillePortraitCacheForTest,
  useClaudeVillePortraitStatus,
} from "./claudevillePortraitCache.ts";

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

function Probe() {
  useClaudeVillePortraitStatus();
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
