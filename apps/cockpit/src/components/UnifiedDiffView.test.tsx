import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { QuoteInReplyContext } from "./QuoteIntoDraft.tsx";
import {
  computeIntraLineDiffPair,
  injectIntraLineMarkIntoHtml,
  UnifiedDiffView,
  type UnifiedDiffViewProps,
} from "./UnifiedDiffView.tsx";
import { makeProjection, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

async function flushDiffHighlight(): Promise<void> {
  await act(async () => {
    const bridge = await import("../markdown/highlightBridge.ts");
    await bridge.loadHighlightsEngine();
    for (let step = 0; step < 6; step += 1) {
      await Promise.resolve();
    }
  });
}

describe("UnifiedDiffView syntax highlighting", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("lazily highlights known code extensions, skips hunk/meta lines, isolates old/new streams, and preserves diff classes and line numbers", async () => {
    const diffStr = [
      "diff --git a/src/example.ts b/src/example.ts",
      "--- a/src/example.ts",
      "+++ b/src/example.ts",
      "@@ -10,3 +10,3 @@ export function demo() {",
      " const keep: number = 1;",
      "-const removed = /* unclosed block comment",
      "+const added: string = 'hello';",
      " return keep;",
    ].join("\n");

    const onOpenFile = vi.fn();

    act(() => {
      root.render(
        <UnifiedDiffView diffStr={diffStr} fileName="src/example.ts" onOpenFile={onOpenFile} />,
      );
    });
    await flushDiffHighlight();

    const metaLines = Array.from(container.querySelectorAll(".cockpit-diff-meta"));
    expect(metaLines).toHaveLength(3);
    for (const meta of metaLines) {
      expect(meta.querySelector(".cockpit-diff-code-hl")).toBeNull();
      expect(meta.querySelector("span[style]")).toBeNull();
    }

    const hunkLine = container.querySelector(".cockpit-diff-hunk");
    expect(hunkLine?.textContent).toContain("@@ -10,3 +10,3 @@");
    expect(hunkLine?.querySelector(".cockpit-diff-code-hl")).toBeNull();
    expect(hunkLine?.querySelector("span[style]")).toBeNull();

    const delLine = container.querySelector(".cockpit-diff-del");
    expect(delLine?.querySelector(".cockpit-diff-sign")?.textContent).toBe("-");
    expect(delLine?.querySelector(".cockpit-diff-code-hl span[style]")).not.toBeNull();
    expect(delLine?.textContent).toContain("11");
    expect(delLine?.textContent).toContain("const removed = /* unclosed block comment");

    const addLine = container.querySelector(".cockpit-diff-add");
    expect(addLine?.querySelector(".cockpit-diff-sign")?.textContent).toBe("+");
    const addTokenSpans = Array.from(
      addLine?.querySelectorAll<HTMLSpanElement>(".cockpit-diff-code-hl span[style]") ?? [],
    );
    expect(addTokenSpans.length).toBeGreaterThanOrEqual(3);
    // The deleted unclosed block comment must not bleed comment color across the added line.
    const distinctAddColors = new Set(addTokenSpans.map((span) => span.getAttribute("style")));
    expect(distinctAddColors.size).toBeGreaterThanOrEqual(2);
    expect(addLine?.textContent).toContain("11");
    expect(addLine?.textContent).toContain("const added: string = 'hello';");

    const fileBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "src/example.ts",
    );
    expect(fileBtn).toBeDefined();
    act(() => {
      fileBtn!.click();
    });
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("src/example.ts");

    // Once cached, a subsequent TypeScript diff highlights synchronously without awaiting microtasks.
    act(() => {
      root.render(
        <UnifiedDiffView
          key="sync-diff"
          oldStr="export const a = 1;"
          newStr="export const a = 2;"
          fileName="src/next.ts"
        />,
      );
    });
    expect(
      container.querySelector(".cockpit-diff-add .cockpit-diff-code-hl span[style]"),
    ).not.toBeNull();
    expect(
      container.querySelector(".cockpit-diff-del .cockpit-diff-code-hl span[style]"),
    ).not.toBeNull();
  });

  it("falls back cleanly to plain text for unknown, plain-text, missing extensions, and huge diffs over 400 lines", async () => {
    await flushDiffHighlight();

    const sampleDiff = ["@@ -1,2 +1,2 @@", "-const before = 1;", "+const after = 2;"].join("\n");

    for (const fileName of [undefined, "notes.txt", "data.unknownext"]) {
      act(() => {
        root.render(
          <UnifiedDiffView key={fileName ?? "none"} diffStr={sampleDiff} fileName={fileName} />,
        );
      });
      expect(container.querySelector(".cockpit-diff-add")).not.toBeNull();
      expect(container.querySelector(".cockpit-diff-del")).not.toBeNull();
      expect(container.querySelector(".cockpit-diff-code-hl")).toBeNull();
      expect(container.querySelector(".cockpit-diff span[style]")).toBeNull();
      expect(container.textContent).toContain("const before = 1;");
      expect(container.textContent).toContain("const after = 2;");
    }

    // Diffs exceeding the 400-line highlight cap skip syntax highlighting while preserving folding and line numbers.
    const hugeTsDiff = [
      "@@ -1,410 +1,410 @@",
      ...Array.from(
        { length: 410 },
        (_, idx) => `+export const line_${idx + 1}: number = ${idx + 1};`,
      ),
    ].join("\n");

    act(() => {
      root.render(<UnifiedDiffView key="huge-ts" diffStr={hugeTsDiff} fileName="src/huge.ts" />);
    });
    expect(container.querySelector(".cockpit-diff-add")).not.toBeNull();
    expect(container.querySelector(".cockpit-diff-code-hl")).toBeNull();
    expect(container.querySelector(".cockpit-diff span[style]")).toBeNull();
    expect(container.textContent).toContain("export const line_1: number = 1;");
    expect(container.textContent).not.toContain("export const line_410: number = 410;");
  });

  it("escapes HTML-like syntax safely inside highlighted diff lines", async () => {
    await flushDiffHighlight();

    const xssDiff = [
      "@@ -1,1 +1,1 @@",
      '-const oldMarkup = "<img src=x onerror=alert(1)>";',
      '+const newMarkup = "<script>window.__diffXss=1</script>";',
    ].join("\n");

    act(() => {
      root.render(<UnifiedDiffView diffStr={xssDiff} fileName="src/xss.tsx" />);
    });
    await flushDiffHighlight();

    expect(
      container.querySelector(".cockpit-diff-add .cockpit-diff-code-hl span[style]"),
    ).not.toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<script>window.__diffXss=1</script>");
  });

  it("handles Object.prototype filenames like constructor and falls back when a grammar strips source text", async () => {
    await flushDiffHighlight();

    const sampleDiff = ["@@ -1,1 +1,1 @@", "-before", "+after"].join("\n");
    for (const fileName of ["constructor", "foo.constructor", "toString", "bar.valueOf"]) {
      act(() => {
        root.render(<UnifiedDiffView key={fileName} diffStr={sampleDiff} fileName={fileName} />);
      });
      expect(container.querySelector(".cockpit-diff-add")).not.toBeNull();
      expect(container.textContent).toContain("after");
    }

    // ANSI escape sequences in .ansi files must not vanish after highlighting.
    const ansiDiff = ["@@ -1,1 +1,1 @@", "-\u001b[31mold\u001b[0m", "+\u001b[32mnew\u001b[0m"].join(
      "\n",
    );
    act(() => {
      root.render(<UnifiedDiffView key="ansi-file" diffStr={ansiDiff} fileName="trace.ansi" />);
    });
    expect(container.querySelector(".cockpit-diff-add")?.textContent).toContain(
      "\u001b[32mnew\u001b[0m",
    );
    expect(container.querySelector(".cockpit-diff-code-hl")).toBeNull();
  });

  it("highlights intra-line token edits on paired del/add lines and toggles wrapped diff mode cleanly", () => {
    const diffStr = ["@@ -10,1 +10,1 @@", "-  width: max-content;", "+  width: 100%;"].join("\n");

    act(() => {
      root.render(
        <UnifiedDiffView diffStr={diffStr} fileName="apps/cockpit/src/styles/diff.css" />,
      );
    });

    expect(container.querySelector(".cockpit-diff-word-del")?.textContent).toBe("max-content");
    expect(container.querySelector(".cockpit-diff-word-add")?.textContent).toBe("100%");
    expect(
      container.querySelector(".cockpit-diff-del .cockpit-diff-gutter-single")?.textContent,
    ).toBe("10");
    expect(
      container.querySelector(".cockpit-diff-add .cockpit-diff-gutter-single")?.textContent,
    ).toBe("10");

    const diffEl = container.querySelector<HTMLElement>(".cockpit-diff")!;
    expect(diffEl.dataset.wrapAuto).toBe("true");
    expect(diffEl.dataset.wrapped).toBeUndefined();

    const wrapBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle diff wrap"]',
    )!;
    act(() => wrapBtn.click());
    expect(diffEl.dataset.wrapped).toBe("true");
    expect(diffEl.dataset.wrapAuto).toBeUndefined();
  });
});

describe("UnifiedDiffView quote in reply", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  const THREAD_ID = "thread-diff";
  const DIFF = [
    "diff --git a/src/a.ts b/src/a.ts",
    "@@ -1,2 +1,2 @@",
    " const keep = 1;",
    "-const before = 2;",
    "+const after = 2;",
    "@@ -40,1 +40,2 @@",
    " tail();",
    "+more();",
  ].join("\n");
  const buttons = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("[data-quote-in-reply]"));
  const draft = () => useCockpitStore.getState().draftsByThreadId[THREAD_ID]?.text ?? "";
  const render = (props: UnifiedDiffViewProps, onQuoteTarget = vi.fn()) => {
    act(() =>
      root.render(
        <QuoteInReplyContext.Provider value={{ threadId: THREAD_ID, onQuoteTarget }}>
          <UnifiedDiffView {...props} />
        </QuoteInReplyContext.Provider>,
      ),
    );
    return onQuoteTarget;
  };
  const selectLines = (from: string, to: string, endOffset = 1) => {
    const code = Array.from(container.querySelectorAll(".cockpit-diff-code"));
    const node = (text: string) => code.find((el) => el.textContent === text)!;
    const range = document.createRange();
    range.setStart(node(from), 0);
    range.setEnd(node(to), endOffset);
    globalThis.getSelection()!.removeAllRanges();
    globalThis.getSelection()!.addRange(range);
  };

  it("offers nothing outside a thread with a composer", () => {
    act(() => root.render(<UnifiedDiffView diffStr={DIFF} fileName="src/a.txt" />));
    expect(buttons()).toHaveLength(0);
  });

  it("appends one hunk with its file and line range, and undoes it", () => {
    useCockpitStore.setState({ draftsByThreadId: {} });
    const onQuoteTarget = render({ diffStr: DIFF, fileName: "src/a.txt" });
    expect(buttons().map((button) => button.getAttribute("aria-label"))).toEqual([
      "Quote src/a.txt:1-2 in reply",
      "Quote src/a.txt:40-41 in reply",
    ]);

    act(() => buttons()[1]!.click());
    expect(draft()).toBe(
      ["> `src/a.txt:40-41`", ">", "> ```diff", ">  tail();", "> +more();", "> ```", "", ""].join(
        "\n",
      ),
    );
    expect(onQuoteTarget).toHaveBeenCalledExactlyOnceWith(THREAD_ID);

    const receipt = container.querySelector(".quote-into-receipt")!;
    act(() => receipt.querySelector("button")!.click());
    expect(draft()).toBe("");
    expect(container.querySelector(".quote-into-receipt")).toBeNull();
  });

  it("narrows to lines selected in that hunk and ignores a selection in another", () => {
    useCockpitStore.setState({ draftsByThreadId: {} });
    render({ diffStr: DIFF, fileName: "src/a.txt" });
    selectLines("tail();", "tail();");
    act(() => buttons()[1]!.click());
    expect(draft()).toContain("> `src/a.txt:40`");
    expect(draft()).not.toContain("more();");

    act(() => buttons()[0]!.click());
    expect(draft()).toContain("> `src/a.txt:1-2`");
    expect(draft()).toContain("> -const before = 2;");

    // A range that stops at the start of the next line does not include that line.
    act(() => {
      useCockpitStore.setState({ draftsByThreadId: {} });
    });
    selectLines("const keep = 1;", "const before = 2;", 0);
    act(() => buttons()[0]!.click());
    expect(draft()).toContain("> `src/a.txt:1`");
    expect(draft()).not.toContain("before");
    globalThis.getSelection()!.removeAllRanges();
  });

  it("does not offer a partial quote of raw file contents from stored history", () => {
    render({ diffStr: "function f() {\n\n  return 1;\n}\n", fileName: "f.ts" });
    expect(buttons()).toHaveLength(0);
    render({ diffStr: "--- a/f.ts\n+++ b/f.ts\n-old\n+new\n\\ No newline at end of file" });
    expect(buttons()).toHaveLength(1);
  });

  it("attributes each Codex hunk to its own worktree-relative path, including selections", () => {
    useCockpitStore.setState((state) => ({
      draftsByThreadId: {},
      activeThread: {
        ...state.activeThread,
        threadId: THREAD_ID,
        projection: makeProjection(THREAD_ID, {}, { worktreePath: "/w" }),
      },
    }));
    render({
      fileName: "src/a.ts",
      diffStr: [
        'diff --git "a//w/src/a.ts" "b//w/src/a.ts"',
        "--- /dev/null",
        '+++ "b//w/src/a.ts"',
        "@@ -0,0 +1,1 @@",
        "+first",
        'diff --git "a//w/src/old.ts" "b//w/src/b file.ts"',
        '--- "a//w/src/old.ts"',
        '+++ "b//w/src/b file.ts"',
        "@@ -5 +5,2 @@",
        " context",
        "+second",
        "@@ -10 +11 @@",
        "-before",
        "+after",
      ].join("\n"),
    });
    expect(buttons().map((button) => button.getAttribute("aria-label"))).toEqual([
      "Quote src/a.ts:1 in reply",
      "Quote src/b file.ts:5-6 in reply",
      "Quote src/b file.ts:11 in reply",
    ]);
    selectLines("second", "second");
    act(() => buttons()[1]!.click());
    globalThis.getSelection()!.removeAllRanges();
    expect(draft()).toContain("> `src/b file.ts:6`");
    expect(draft()).toContain("> +second");
    expect(draft()).not.toContain("context");
  });

  it("uses the decoded old path of a deleted file", () => {
    render({
      fileName: "src/a.txt",
      diffStr: '--- "a/src/caf\\303\\251.txt"\n+++ /dev/null\n@@ -8 +0,0 @@\n-gone',
    });
    expect(buttons()[0]?.getAttribute("aria-label")).toBe("Quote src/café.txt:8 in reply");
  });

  it("redacts a private key before selecting lines in a hunk", () => {
    useCockpitStore.setState({ draftsByThreadId: {} });
    render({
      fileName: "key.txt",
      diffStr:
        "@@ -0,0 +1,4 @@\n+-----BEGIN PRIVATE KEY-----\n+hiddenBody\n+-----END PRIVATE KEY-----\n+safe",
    });
    selectLines("hiddenBody", "safe");
    act(() => buttons()[0]!.click());
    globalThis.getSelection()!.removeAllRanges();
    expect(draft()).not.toContain("hiddenBody");
    expect(draft()).toContain("> `key.txt:2-4`");
    expect(draft()).toContain("> +[private key removed]");
    expect(draft()).toContain("> +safe");
  });

  it("quotes a change without hunk headers from the toolbar, without snippet line numbers", () => {
    useCockpitStore.setState({ draftsByThreadId: {} });
    render({ oldStr: "a", newStr: "b", fileName: "src/a.txt" });
    expect(buttons()).toHaveLength(1);
    act(() => buttons()[0]!.click());
    expect(draft()).toContain("> `src/a.txt`\n>\n> ```diff\n> -a\n> +b\n> ```");
  });

  it("never splits UTF-16 surrogate pairs in intra-line diff ranges or highlighted marks", () => {
    const oldText = "abc😀def";
    const newText = "abc😁def";
    const { oldRange, newRange } = computeIntraLineDiffPair(oldText, newText);
    expect(oldRange).not.toBeNull();
    expect(newRange).not.toBeNull();
    const oldSlice = oldText.slice(oldRange!.start, oldRange!.end);
    const newSlice = newText.slice(newRange!.start, newRange!.end);
    const hasLoneSurrogate = (text: string) => {
      for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = text.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };
    expect(oldSlice).toBe("😀");
    expect(newSlice).toBe("😁");
    expect(hasLoneSurrogate(oldSlice)).toBe(false);
    expect(hasLoneSurrogate(newSlice)).toBe(false);

    const marked = injectIntraLineMarkIntoHtml("<span>abc😀def</span>", oldRange!, "diff-del");
    expect(marked).toBe('<span>abc<mark class="diff-del">😀</mark>def</span>');
    expect(hasLoneSurrogate(marked)).toBe(false);
  });
});
