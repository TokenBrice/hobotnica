import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { createTestCockpitStore, makeStoreHarness } from "../../testUtils/cockpitStoreHarness.ts";
import { createCockpitStore } from "../cockpitStore.ts";
import { readPersistedDrafts } from "../localPersistence.ts";

it("moves a revisited thread to the recent end of the scroll positions", () => {
  const { getState } = createCockpitStore({ setDocumentTitle: () => {} });
  const at = (scrollTop: number) => ({ scrollTop, followBottom: false });
  for (const id of ["a", "b", "c"]) getState().setThreadScrollPosition(id, at(1));
  getState().setThreadScrollPosition("a", at(2));
  expect(Object.entries(getState().scrollByThreadId)).toEqual([
    ["b", at(1)],
    ["c", at(1)],
    ["a", at(2)],
  ]);
});

it("restores a raw transcript into a draft that was cleared meanwhile", () => {
  const store = createTestCockpitStore({ setDocumentTitle: () => {} });
  const { getState } = store;
  getState().applyExternalDictation({
    draftKey: "a",
    text: "Clean",
    rawText: "um clean",
    cleaned: true,
    mode: "append",
  });
  store.setState({ draftsByThreadId: {} });
  expect(getState().useRawDictationTranscript("a")).toBe(true);
  expect(getState().draftsByThreadId.a).toMatchObject({ text: "um clean", attachments: [] });
});

it("flushes drafts on pagehide again once a reset store is initialized", async () => {
  const { createStore, initialize, storage } = makeStoreHarness();
  const store = createStore();
  store.getState().reset();
  await initialize(store);
  store.getState().updateThreadDraft("a", (draft) => ({ ...draft, text: "unsaved" }));
  expect(readPersistedDrafts(storage).a).toBeUndefined();
  window.dispatchEvent(new Event("pagehide"));
  expect(readPersistedDrafts(storage).a?.text).toBe("unsaved");
});

it("stores live dictation at most every two seconds and keeps the previous Undo", () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { createStore, storage } = makeStoreHarness();
  const { getState } = createStore();
  const saved = () => readPersistedDrafts(storage).a?.text;
  getState().applyExternalDictation({ draftKey: "a", text: "Done", mode: "append" });
  expect(saved()).toBe("Done");
  const undo = getState().lastDictationUndo;
  getState().writeLiveDictationDraft("a", "Done one");
  vi.advanceTimersByTime(1_500);
  getState().writeLiveDictationDraft("a", "Done one two");
  expect(saved()).toBe("Done");
  vi.advanceTimersByTime(500);
  expect(saved()).toBe("Done one two");
  expect(getState().lastDictationUndo).toBe(undo);
  getState().writeLiveDictationDraft("a", "Done one two three");
  getState().flushUnsavedWork();
  expect(saved()).toBe("Done one two three");
  expect(vi.getTimerCount()).toBe(0);
});

it("checks the stored draft limit only after storing a new draft", () => {
  const { createStore, storage } = makeStoreHarness();
  const { getState } = createStore();
  const save = (id: string, text: string) => {
    getState().updateThreadDraft(id, (draft) => ({ ...draft, text }));
    getState().flushUnsavedWork();
  };
  const key = vi.spyOn(storage, "key");
  save("a", "first");
  expect(key).toHaveBeenCalled();
  key.mockClear();
  save("a", "second");
  expect(key).not.toHaveBeenCalled();
  save("a", "");
  save("a", "again");
  expect(key).toHaveBeenCalled();
});
