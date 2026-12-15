import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { makeTelemetryEntry } from "../../testUtils/cockpitDataFixtures.ts";
import { useCockpitStore } from "../cockpitStore.ts";
import { createInitialActiveThreadState } from "../threadSync.ts";
import { resolveCouncilSeatKeys } from "./uiSlice.ts";

const originalState = useCockpitStore.getState();

function seat(key: string, owningThreadId: string, waveId: string) {
  return makeTelemetryEntry({ key, subagentId: key, owningThreadId, waveId });
}

function seed(activeThreadId: string | null) {
  const selectThread = vi.fn((threadId: string | null) =>
    useCockpitStore.setState({ activeThreadId: threadId, compareSeatKeysByThreadId: {} }),
  );
  useCockpitStore.setState({
    activeThreadId,
    activeThread: { ...createInitialActiveThreadState(), threadId: activeThreadId },
    subagentTelemetryByKey: {
      "a-1": seat("a-1", "thread-a", "run-a:wave-0"),
      "a-2": seat("a-2", "thread-a", "run-a:wave-0"),
      "b-1": seat("b-1", "thread-b", "run-b:wave-0"),
      "b-2": seat("b-2", "thread-b", "run-b:wave-0"),
    },
    pinnedCompareKeysByThreadId: { "thread-b": ["b-1", "a-1"] },
    selectThread,
  });
  return { selectThread };
}

describe("openCompareWithKeys", () => {
  beforeEach(() => {
    useCockpitStore.setState(originalState, true);
    useCockpitStore.getState().reset();
  });

  it("activates the requested root first and keeps the exact keys and pins", () => {
    const { selectThread } = seed("thread-a");
    useCockpitStore.getState().openCompareWithKeys("thread-b", ["b-2", "b-1", "b-2"]);
    const state = useCockpitStore.getState();
    expect(selectThread).toHaveBeenCalledWith("thread-b");
    expect(state.activeThreadId).toBe("thread-b");
    expect(state.compareOpen).toBe(true);
    expect(state.activeLens).toBe("council");
    expect(state.compareSeatKeysByThreadId).toEqual({ "thread-b": ["b-2", "b-1"] });
    expect(state.pinnedCompareKeysByThreadId["thread-b"]).toEqual(["b-1", "a-1"]);
  });

  it("keeps a stale key beside live ones instead of falling back to pins or the latest wave", () => {
    const { selectThread } = seed("thread-b");
    useCockpitStore.getState().openCompareWithKeys("thread-b", ["b-1", "gone"]);
    expect(selectThread).not.toHaveBeenCalled();
    expect(useCockpitStore.getState().compareSeatKeysByThreadId["thread-b"]).toEqual([
      "b-1",
      "gone",
    ]);
  });

  it("refuses keys owned by another root without switching threads", () => {
    const { selectThread } = seed("thread-a");
    useCockpitStore.getState().openCompareWithKeys("thread-b", ["a-1", "a-2"]);
    const state = useCockpitStore.getState();
    expect(selectThread).not.toHaveBeenCalled();
    expect(state.activeThreadId).toBe("thread-a");
    expect(state.compareOpen).toBe(false);
    expect(state.compareSeatKeysByThreadId).toEqual({});
  });

  it("never compares against the current root when activation is deferred", () => {
    const { selectThread } = seed("thread-a");
    selectThread.mockImplementation(() => undefined);
    useCockpitStore.getState().openCompareWithKeys("thread-b", ["b-1", "b-2"]);
    const state = useCockpitStore.getState();
    expect(selectThread).toHaveBeenCalledWith("thread-b");
    expect(state.compareOpen).toBe(false);
    expect(state.compareSeatKeysByThreadId).toEqual({});
  });

  it("trusts keys for a root whose fleet has not loaded yet and ignores an empty request", () => {
    seed("thread-c");
    useCockpitStore.getState().openCompareWithKeys("thread-c", []);
    expect(useCockpitStore.getState().compareOpen).toBe(false);
    useCockpitStore.getState().openCompareWithKeys("thread-c", ["c-1", "c-2"]);
    expect(useCockpitStore.getState().compareSeatKeysByThreadId["thread-c"]).toEqual([
      "c-1",
      "c-2",
    ]);
  });
});

describe("resolveCouncilSeatKeys", () => {
  beforeEach(() => {
    useCockpitStore.setState(originalState, true);
    useCockpitStore.getState().reset();
  });

  it("prefers the selected multi-seat wave over mismatched pins, then falls back to pins", () => {
    seed("thread-b");
    useCockpitStore.setState((state) => ({
      subagentTelemetryByKey: {
        ...state.subagentTelemetryByKey,
        "b-3": seat("b-3", "thread-b", "run-b:wave-1"),
        "b-4": seat("b-4", "thread-b", "run-b:wave-1"),
      },
      pinnedCompareKeysByThreadId: { "thread-b": ["b-3", "a-1", "b-1"] },
      selectedWaveIdByThreadId: { "thread-b": "run-b:wave-0" },
    }));
    expect(resolveCouncilSeatKeys(useCockpitStore.getState(), "thread-b")).toEqual(["b-1", "b-2"]);
    useCockpitStore.setState({ selectedWaveIdByThreadId: {} });
    expect(resolveCouncilSeatKeys(useCockpitStore.getState(), "thread-b")).toEqual(["b-3", "b-1"]);
  });
});
