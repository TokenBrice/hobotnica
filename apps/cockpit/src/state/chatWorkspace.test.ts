import { describe, expect, it } from "vite-plus/test";
import {
  choosePane,
  soloWorkspace,
  visiblePanes,
  removePane,
  persistChatWorkspace,
  readChatWorkspace,
} from "./chatWorkspace.ts";

describe("workspace assignment", () => {
  const pair = choosePane(soloWorkspace("a"), "a", "b", true);
  const triple = choosePane(pair, "b", "c", true);
  it("keeps left-to-right order and the last active pair without evicting an assigned pane", () => {
    const selected = choosePane(triple, "c", "a");
    expect(visiblePanes(selected, 983)).toEqual(["a"]);
    expect(visiblePanes(selected, 984)).toEqual(["a", "c"]);
    expect(visiblePanes(selected, 1471)).toEqual(["a", "c"]);
    expect(visiblePanes(selected, 1472)).toEqual(["a", "b", "c"]);
    expect(visiblePanes({ ...selected, focus: true }, 2006)).toEqual(["a"]);
    expect(choosePane(selected, "a", "d", true).order).toEqual(selected.order);
    expect(removePane(selected, "b").order).toEqual(["a", "c"]);
  });
  it("restores only real thread IDs within this window", () => {
    try {
      persistChatWorkspace({ ...triple, focus: true }, "c");
      expect(readChatWorkspace("other")).toMatchObject({
        order: ["a", "b", "c"],
        focus: false,
        recent: ["c", "a", "b"],
      });
      persistChatWorkspace(choosePane(triple, "c", null), null);
      expect(readChatWorkspace("other").order).toEqual(["a", "b"]);
    } finally {
      persistChatWorkspace(soloWorkspace(null), null);
    }
    expect(readChatWorkspace("other").order).toEqual(["other"]);
  });
});
