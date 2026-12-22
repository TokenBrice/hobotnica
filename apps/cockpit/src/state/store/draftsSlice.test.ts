import { expect, it } from "vite-plus/test";

import { createCockpitStore } from "../cockpitStore.ts";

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
