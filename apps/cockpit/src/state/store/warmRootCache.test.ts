import { describe, expect, it } from "vite-plus/test";

import { makeCodexProjection } from "../../testUtils/cockpitDataFixtures.ts";
import { createInitialActiveThreadState, type ActiveThreadState } from "../threadSync.ts";
import { createWarmRootCache } from "./warmRootCache.ts";

function session(threadId: string, overrides: Partial<ActiveThreadState> = {}): ActiveThreadState {
  return {
    ...createInitialActiveThreadState(),
    threadId,
    snapshotGeneration: 1,
    lastSequence: 7,
    synchronized: true,
    projection: makeCodexProjection(threadId),
    ...overrides,
  };
}

describe("warm root cache", () => {
  it("restores a session once, warming under a new generation without its old requests", () => {
    const cache = createWarmRootCache();
    const released = session("a", {
      historyCursor: "older",
      loadingOlderHistory: true,
      loadingDeferredWorkCursors: { work: true },
    });
    cache.retain(released);
    expect(cache.take("a", 9)).toEqual({
      ...released,
      snapshotGeneration: 9,
      synchronized: false,
      warming: true,
      loadingOlderHistory: false,
      loadingDeferredWorkCursors: {},
    });
    expect(cache.take("a", 10)).toBeNull();
  });

  it("drops the least recently released root past three", () => {
    const cache = createWarmRootCache();
    for (const id of ["a", "b", "c", "a", "d"]) cache.retain(session(id));
    expect(cache.take("b", 2)).toBeNull();
    expect(["a", "c", "d"].map((id) => cache.take(id, 2)?.threadId)).toEqual(["a", "c", "d"]);
  });

  it("keeps a root left again before it caught up", () => {
    const cache = createWarmRootCache();
    cache.retain(session("a"));
    cache.retain(cache.take("a", 2)!);
    expect(cache.take("a", 3)).toMatchObject({ warming: true, snapshotGeneration: 3 });
  });

  it("skips sessions it cannot resume or hold cheaply, forgetting any older copy", () => {
    const projection = makeCodexProjection("a");
    const rows = (count: number) => ({
      ...projection,
      visibleTurnItems: Array.from({ length: count }, () => ({}) as never),
    });
    const refused: ReadonlyArray<Partial<ActiveThreadState>> = [
      { projection: rows(1_501) },
      { synchronized: false },
      { projection: null },
      { lastSequence: null },
      { error: "Stream failed" },
      { unavailable: true },
      {
        projection: {
          ...projection,
          thread: { ...projection.thread, deletedAt: "2026-12-27T00:00:00.000Z" },
        },
      },
    ];
    for (const overrides of refused) {
      const cache = createWarmRootCache();
      cache.retain(session("a"));
      cache.retain(session("a", overrides));
      expect(cache.take("a", 2)).toBeNull();
    }
    const cache = createWarmRootCache();
    cache.retain(session("a", { projection: rows(1_500) }));
    expect(cache.take("a", 2)).not.toBeNull();
  });

  it("evicts matching roots and clears", () => {
    const cache = createWarmRootCache();
    for (const id of ["a", "b", "c"]) cache.retain(session(id));
    cache.evict((id, projection) => id === "a" || projection.thread.id === "b");
    expect(cache.take("a", 2)).toBeNull();
    expect(cache.take("b", 2)).toBeNull();
    cache.clear();
    expect(cache.take("c", 2)).toBeNull();
  });
});
