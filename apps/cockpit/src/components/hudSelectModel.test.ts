import { createElement, Fragment } from "react";
import { describe, expect, it } from "vite-plus/test";

import {
  advanceTypeahead,
  collectHudSelectOptions,
  placeHudSelectPanel,
  resolveSelectedIndex,
  type HudSelectItem,
} from "./hudSelectModel.ts";

const MAX_HEIGHT = 320;
const RESET_MS = 600;

const option = (props: Record<string, unknown>, ...children: Array<string | number>) =>
  createElement("option", props, ...children);

const item = (label: string, disabled = false): HudSelectItem => ({
  value: label.toLowerCase(),
  label,
  disabled,
  group: -1,
});

describe("collectHudSelectOptions", () => {
  it("lists options through fragments, arrays and optgroups with native value and label rules", () => {
    const model = collectHudSelectOptions([
      option({ value: "" }, "Inherit"),
      false,
      null,
      createElement(
        Fragment,
        null,
        option({ value: 7 }, "Seven"),
        option({}, "  Spaced \n  text "),
        option({ value: "short", label: "Short label" }, "Long text"),
      ),
      createElement("optgroup", { label: "Codex", disabled: true }, [
        option({ key: "a", value: "gpt" }, "gpt", " (unavailable)"),
      ]),
      option({ value: "off", disabled: true }, "Off"),
    ]);

    expect(model.groups).toEqual(["Codex"]);
    expect(model.items).toEqual([
      { value: "", label: "Inherit", disabled: false, group: -1 },
      { value: "7", label: "Seven", disabled: false, group: -1 },
      { value: "Spaced text", label: "Spaced text", disabled: false, group: -1 },
      { value: "short", label: "Short label", disabled: false, group: -1 },
      { value: "gpt", label: "gpt (unavailable)", disabled: true, group: 0 },
      { value: "off", label: "Off", disabled: true, group: -1 },
    ]);
  });

  it("resolves the shown option like React's controlled select", () => {
    const items = [item("Locked", true), item("Alpha"), item("Beta")];
    expect(resolveSelectedIndex(items, "locked")).toBe(0);
    expect(resolveSelectedIndex(items, "beta")).toBe(2);
    expect(resolveSelectedIndex(items, "missing")).toBe(1);
    expect(resolveSelectedIndex([item("Off", true)], "missing")).toBe(-1);
  });
});

describe("advanceTypeahead", () => {
  const items = [
    item("Alpha"),
    item("Bravo"),
    item("Blocked", true),
    item("Beta"),
    item("Charlie"),
  ];

  it("refines a typed prefix, cycles a repeated key, skips disabled options and resets after a pause", () => {
    const first = advanceTypeahead(items, 0, null, "b", 100);
    expect(first.index).toBe(1);
    const refined = advanceTypeahead(items, first.index, first.state, "e", 200);
    expect(refined).toEqual({ state: { query: "be", at: 200 }, index: 3 });

    const repeated = advanceTypeahead(items, 1, { query: "b", at: 100 }, "b", 200);
    expect(repeated.index).toBe(3);
    expect(advanceTypeahead(items, 3, repeated.state, "b", 300).index).toBe(1);

    const afterPause = advanceTypeahead(items, 3, refined.state, "c", 200 + RESET_MS);
    expect(afterPause).toEqual({ state: { query: "c", at: 200 + RESET_MS }, index: 4 });
    expect(advanceTypeahead(items, 0, null, "z", 100).index).toBe(-1);
  });
});

describe("placeHudSelectPanel", () => {
  const viewport = { width: 800, height: 600 };

  it("opens below, flips above when only the upper side fits, and stays inside the viewport", () => {
    expect(
      placeHudSelectPanel({ top: 100, bottom: 132, left: 40 }, viewport, {
        width: 200,
        height: 150,
      }),
    ).toEqual({ top: 136, left: 40, maxHeight: MAX_HEIGHT, side: "below" });

    expect(
      placeHudSelectPanel({ top: 500, bottom: 532, left: 700 }, viewport, {
        width: 240,
        height: 150,
      }),
    ).toEqual({ top: 346, left: 552, maxHeight: MAX_HEIGHT, side: "above" });

    // A long list near the top keeps the roomier lower side and scrolls inside its cap.
    expect(
      placeHudSelectPanel({ top: 200, bottom: 232, left: 0 }, viewport, {
        width: 1000,
        height: 2000,
      }),
    ).toEqual({ top: 236, left: 8, maxHeight: MAX_HEIGHT, side: "below" });

    expect(
      placeHudSelectPanel(
        { top: 60, bottom: 92, left: 0 },
        { width: 800, height: 200 },
        {
          width: 100,
          height: 400,
        },
      ),
    ).toEqual({ top: 96, left: 8, maxHeight: 96, side: "below" });
  });
});
