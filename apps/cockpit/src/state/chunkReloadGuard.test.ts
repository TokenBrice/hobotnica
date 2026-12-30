import { describe, expect, it, vi } from "vite-plus/test";

import { installChunkReloadGuard, recordChunkReloadAttempt } from "./chunkReloadGuard.ts";
import { createCockpitStore } from "./cockpitStore.ts";
import {
  PERSISTENCE_KEYS,
  readPersistedBoardOperatorNotes,
  readPersistedBoardSelections,
  readPersistedDrafts,
} from "./localPersistence.ts";
import { makeMemoryStorage } from "../testUtils/cockpitDataFixtures.ts";

function dispatchPreloadError(target: EventTarget): Event {
  const event = new Event("vite:preloadError", { cancelable: true });
  target.dispatchEvent(event);
  return event;
}

describe("stale-chunk reload guard", () => {
  it("flushes unsaved drafts and raises the reload banner instead of reloading", () => {
    vi.useFakeTimers();
    try {
      const localStorage = makeMemoryStorage();
      const reloadPage = vi.fn();
      const store = createCockpitStore({ storage: localStorage, reloadPage });
      store.getState().updateThreadDraft("thread-1", (draft) => ({ ...draft, text: "keep me" }));
      store
        .getState()
        .setBoardSelection("thread-1::att-1", [
          { id: "a", label: "Option A", state: "note", note: "tighter spacing" },
        ]);
      store.getState().setBoardOperatorNote("thread-1::att-1", "keep operator note");
      expect(readPersistedDrafts(localStorage)).toEqual({});
      expect(readPersistedBoardOperatorNotes(localStorage)).toEqual({});
      expect(localStorage.getItem(PERSISTENCE_KEYS.boards)).toBeNull();
      expect(localStorage.getItem(PERSISTENCE_KEYS.boardNotes)).toBeNull();

      const target = new EventTarget();
      installChunkReloadGuard({
        target,
        storage: makeMemoryStorage(),
        now: () => 1_000,
        flushUnsavedWork: () => store.getState().flushUnsavedWork(),
        onReloadRequired: (state) => store.getState().markChunkReloadRequired(state),
      });

      const event = dispatchPreloadError(target);
      expect(event.defaultPrevented).toBe(false);
      expect(Object.values(readPersistedDrafts(localStorage))[0]?.text).toBe("keep me");
      expect(readPersistedBoardSelections(localStorage)["thread-1::att-1"]?.items).toEqual([
        { id: "a", label: "Option A", state: "note", note: "tighter spacing" },
      ]);
      expect(readPersistedBoardOperatorNotes(localStorage)["thread-1::att-1"]?.note).toBe(
        "keep operator note",
      );
      expect(localStorage.getItem(PERSISTENCE_KEYS.boards)).toBeNull();
      expect(localStorage.getItem(PERSISTENCE_KEYS.boardNotes)).toBeNull();
      expect(
        createCockpitStore({ storage: localStorage }).getState().boardOperatorNotesByKey[
          "thread-1::att-1"
        ]?.note,
      ).toBe("keep operator note");
      expect(store.getState().chunkReloadRequired).toEqual({ reloadedRecently: false });
      expect(reloadPage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a reload that did not restore the chunk within the cooldown", () => {
    const sessionStorage = makeMemoryStorage();
    let at = 0;
    recordChunkReloadAttempt(sessionStorage, () => at);
    const onReloadRequired = vi.fn();
    const target = new EventTarget();
    installChunkReloadGuard({
      target,
      storage: sessionStorage,
      now: () => at,
      flushUnsavedWork: vi.fn(),
      onReloadRequired,
    });

    at = 29_999;
    dispatchPreloadError(target);
    expect(onReloadRequired).toHaveBeenLastCalledWith({ reloadedRecently: true });

    at = 30_000;
    dispatchPreloadError(target);
    expect(onReloadRequired).toHaveBeenLastCalledWith({ reloadedRecently: false });
  });

  it("still raises the banner when flushing or storage throws", () => {
    const onReloadRequired = vi.fn();
    const target = new EventTarget();
    installChunkReloadGuard({
      target,
      storage: {
        getItem: () => {
          throw new Error("Storage blocked");
        },
        setItem: () => undefined,
      },
      now: () => 0,
      flushUnsavedWork: () => {
        throw new Error("quota");
      },
      onReloadRequired,
    });

    expect(() => dispatchPreloadError(target)).not.toThrow();
    expect(onReloadRequired).toHaveBeenCalledWith({ reloadedRecently: false });
  });
});
