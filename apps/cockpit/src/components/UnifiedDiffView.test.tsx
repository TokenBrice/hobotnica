import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { UnifiedDiffView } from "./UnifiedDiffView.tsx";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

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
