import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { observeComposerLayout, tokenizeComposerHighlight } from "./composerLayout.ts";

function mountLayout(nativeSizing = false) {
  const observed = new Set<Element>();
  let notify: (target: Element) => void;
  vi.stubGlobal("CSS", { supports: () => nativeSizing });
  vi.stubGlobal("requestAnimationFrame", undefined);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: (entries: { target: Element }[]) => void) {
        notify = (target) => callback([{ target }]);
      }
      observe(target: Element) {
        observed.add(target);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {
        observed.clear();
      }
    },
  );

  const pane = document.createElement("section");
  pane.dataset.chatPane = "thread";
  const timeline = document.createElement("div");
  timeline.style.flexGrow = "1";
  const tray = document.createElement("div");
  const shell = document.createElement("div");
  const inner = document.createElement("div");
  const card = document.createElement("div");
  const wrap = document.createElement("div");
  const textarea = document.createElement("textarea");
  const bar = document.createElement("div");
  pane.append(timeline, tray, shell);
  shell.append(inner);
  inner.append(card);
  card.append(wrap, bar);
  wrap.append(textarea);
  document.body.append(pane);

  const paneHeight = vi.spyOn(pane, "clientHeight", "get").mockReturnValue(240);
  const trayHeight = vi.spyOn(tray, "offsetHeight", "get").mockReturnValue(40);
  const barHeight = vi.spyOn(bar, "offsetHeight", "get").mockReturnValue(50);
  const scrollHeight = vi.spyOn(textarea, "scrollHeight", "get");
  const height = vi.spyOn(textarea.style, "height", "set");
  const setMax = vi.spyOn(shell.style, "setProperty");
  const removeMax = vi.spyOn(shell.style, "removeProperty");
  const setAttr = vi.spyOn(shell, "setAttribute");
  const removeAttr = vi.spyOn(shell, "removeAttribute");
  const layout = observeComposerLayout(shell, inner, card, textarea);
  return {
    observed,
    pane,
    paneHeight,
    timeline,
    tray,
    trayHeight,
    shell,
    card,
    bar,
    barHeight,
    textarea,
    scrollHeight,
    height,
    setMax,
    removeMax,
    setAttr,
    removeAttr,
    resize: (target: Element) => notify(target),
    update(value: string, contentHeight: number) {
      textarea.value = value;
      scrollHeight.mockReturnValue(contentHeight);
      layout.syncText();
    },
    disconnect: layout.disconnect,
  };
}

describe("composer height budget", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("reuses the measured chrome across partials and textarea height notifications", async () => {
    const view = mountLayout();
    expect(view.observed).toEqual(new Set([view.pane, view.tray, view.bar, view.textarea]));
    const styles = vi.spyOn(globalThis, "getComputedStyle");
    view.update("a", 60);
    view.resize(view.textarea);
    view.update("a longer partial", 180);
    view.resize(view.textarea);
    expect(view.textarea.style.height).toBe("150px");
    expect(styles).not.toHaveBeenCalled();
    expect(view.trayHeight).toHaveBeenCalledTimes(1);
    expect(view.barHeight).toHaveBeenCalledTimes(1);

    view.barHeight.mockReturnValue(70);
    view.resize(view.bar);
    expect(view.textarea.style.height).toBe("130px");
    const attachments = document.createElement("div");
    vi.spyOn(attachments, "offsetHeight", "get").mockReturnValue(30);
    view.card.append(attachments);
    await Promise.resolve();
    expect(view.observed.has(attachments)).toBe(true);
    expect(view.textarea.style.height).toBe("100px");
    view.disconnect();
    expect(view.observed.size).toBe(0);
  });

  it("writes the max height and scroll attribute only on transitions", () => {
    const view = mountLayout();
    view.resize(view.pane);
    expect(view.setMax).toHaveBeenCalledExactlyOnceWith("--hud-composer-input-max", "150px");
    expect(view.removeAttr).not.toHaveBeenCalled();
    view.paneHeight.mockReturnValue(120);
    view.resize(view.pane);
    view.resize(view.pane);
    expect(view.setMax).toHaveBeenCalledTimes(2);
    expect(view.setAttr).toHaveBeenCalledExactlyOnceWith("data-composer-scroll", "true");
    view.paneHeight.mockReturnValue(0);
    view.resize(view.pane);
    view.resize(view.pane);
    expect(view.removeMax).toHaveBeenCalledExactlyOnceWith("--hud-composer-input-max");
    expect(view.removeAttr).toHaveBeenCalledExactlyOnceWith("data-composer-scroll");
    view.disconnect();
  });

  it("grows directly, removes the fixed floor for shrinking and clears inline height", () => {
    const view = mountLayout();
    view.update("line", 60);
    view.update("line\ntwo", 90);
    view.update("line\ntwo words", 90);
    expect(view.height.mock.calls.flat()).toEqual(["60px", "90px"]);
    view.update("no newline but longer", 72);
    view.update("short", 50);
    view.update("", 0);
    expect(view.height.mock.calls.flat()).toEqual([
      "60px",
      "90px",
      "auto",
      "72px",
      "auto",
      "50px",
      "",
    ]);
    view.disconnect();
  });

  it("rechecks a longer replacement that may wrap to fewer lines", () => {
    const view = mountLayout();
    view.update("wide words", 100);
    view.scrollHeight.mockReturnValueOnce(100);
    view.update("narrow letters", 64);
    expect(view.height.mock.calls.flat()).toEqual(["100px", "auto", "64px"]);
    view.disconnect();
  });

  it("leaves native field sizing to the browser and clears a stale inline height", () => {
    const view = mountLayout(true);
    view.update("hello", 88);
    expect(view.height).not.toHaveBeenCalled();
    expect(view.scrollHeight).not.toHaveBeenCalled();
    view.textarea.style.height = "88px";
    view.update("", 0);
    expect(view.textarea.style.height).toBe("");
    view.disconnect();
  });
});

describe("composer highlight tokens", () => {
  const roster = { id: "r", name: "Review", keywords: ["review"], seats: [] };
  const tokens = (text: string, span: { start: number; end: number } | null) =>
    tokenizeComposerHighlight(text, [roster], span)?.map(({ kind, text }) => [kind, text]);

  it("marks the live range and nothing without one", () => {
    expect(tokens("Say hello there", { start: 4, end: 9 })).toEqual([
      ["plain", "Say "],
      ["voice-partial", "hello"],
      ["plain", " there"],
    ]);
    expect(tokens("Say hello there", null)).toBeUndefined();
    expect(tokens("Say", { start: 3, end: 3 })).toBeUndefined();
  });

  it("splits the live range around slash and roster tokens it covers or touches", () => {
    const text = "/plan please review with @council now";
    const live = { start: text.indexOf("please"), end: text.indexOf("cil") };
    expect(tokens(text, live)).toEqual([
      ["slash", "/plan"],
      ["plain", " "],
      ["voice-partial", "please "],
      ["roster", "review"],
      ["voice-partial", " with "],
      ["roster", "@council"],
      ["plain", " now"],
    ]);
  });

  it("covers the text exactly once, even with a span past its end", () => {
    const text = "a review b\n";
    for (const span of [
      { start: 0, end: 99 },
      { start: 50, end: 99 },
      { start: 3, end: 10 },
    ]) {
      const segments = tokenizeComposerHighlight(text, [roster], span)!;
      expect(segments.map((segment) => segment.text).join("")).toBe(text);
      for (const { offset, text: part } of segments) {
        expect(text.slice(offset, offset + part.length)).toBe(part);
      }
      expect(new Set(segments.map(({ offset }) => offset)).size).toBe(segments.length);
    }
  });
});
