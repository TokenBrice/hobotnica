import { expect, it } from "vite-plus/test";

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
