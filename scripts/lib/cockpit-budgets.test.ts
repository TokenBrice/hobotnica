// @effect-diagnostics nodeBuiltinImport:off -- tests plain-Node cockpit bundle budget helpers against temporary fixture directories.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  ENTRY_CSS_GZIP_BUDGET_BYTES,
  ENTRY_JS_GZIP_BUDGET_BYTES,
  WORKSPACE_CSS_GZIP_BUDGET_BYTES,
  WORKSPACE_JS_GZIP_BUDGET_BYTES,
  analyzeEntryCssComposition,
  parseEntryAssetsFromIndexHtml,
  printEntryCssBreakdown,
  printLargestEntrySources,
  verifyClientBundleBudgets,
  warnOnBudgetHeadroom,
} from "./cockpit-budgets.ts";

function makeIncompressibleText(bytes: number): string {
  // Deterministic PRNG via SHA-256 counter avoids compressible repetition so gzip stays predictable.
  const chunks: Array<string> = [];
  let length = 0;
  let counter = 0;
  while (length < bytes) {
    const digest = NodeCrypto.createHash("sha256").update(String(counter++)).digest("base64");
    chunks.push(digest);
    length += digest.length;
  }
  return chunks.join("").slice(0, bytes);
}

function withTempDist(run: (ctx: { dir: string; assetsDir: string; indexHtml: string }) => void) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-cockpit-budgets-"));
  const assetsDir = NodePath.join(dir, "assets");
  NodeFS.mkdirSync(assetsDir, { recursive: true });
  const indexHtml = NodePath.join(dir, "index.html");
  try {
    run({ dir, assetsDir, indexHtml });
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

describe("cockpit-budgets", () => {
  it("parses entry module scripts, modulepreloads, and stylesheets from index.html", () => {
    const html = `<!doctype html>
<html>
  <head>
    <script type="module" crossorigin src="/assets/index-aaa.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/store-bbb.js">
    <link rel="modulepreload" crossorigin href="/assets/index-aaa.js">
    <link rel="stylesheet" crossorigin href="/assets/index-ccc.css">
    <link rel="icon" href="/favicon.svg">
    <script src="/assets/non-module.js"></script>
  </head>
</html>`;
    expect(parseEntryAssetsFromIndexHtml(html)).toEqual({
      entryJsFiles: ["index-aaa.js", "store-bbb.js"],
      entryCssFiles: ["index-ccc.css"],
    });
  });

  it("classifies entry CSS into utilities, preflight, theme, and app segments", () => {
    const css = [
      "/* leading comment */",
      ".syn-topbar{display:flex;content:'{not a brace}'}",
      "@layer properties{*,:before{--tw-ring:0}}",
      "@layer theme{:root{--font-sans:Inter}}",
      "@layer base{html,body{margin:0}}",
      "@layer utilities{.flex{display:flex}@media (hover:hover){.hover\\:opacity-100:hover{opacity:1}}}",
      "@font-face{font-family:Hobotnica;src:url(/assets/font.woff2)}",
      ":root{--surface-canvas:#060a14}",
      '[data-hud="stealth"]{--hud-glow-scale:0}',
      "@property --tw-shadow{syntax:'*';inherits:false}",
      ".cockpit-brand-wordmark{color:transparent}",
    ].join("");

    const composition = analyzeEntryCssComposition(css);
    expect(composition.utilities.rawBytes).toBeGreaterThan(0);
    expect(composition.preflight.rawBytes).toBeGreaterThan(0);
    expect(composition.theme.rawBytes).toBeGreaterThan(0);
    expect(composition.app.rawBytes).toBeGreaterThan(0);
    expect(composition.totalRawBytes).toBe(Buffer.byteLength(css, "utf8"));
    expect(composition.totalGzipBytes).toBeGreaterThan(0);
    expect(
      composition.utilities.rawBytes +
        composition.preflight.rawBytes +
        composition.theme.rawBytes +
        composition.app.rawBytes,
    ).toBeLessThanOrEqual(composition.totalRawBytes);
  });

  it("warns above 90% budget headroom and emits GitHub Actions annotations in CI", () => {
    const quiet: Array<string> = [];
    expect(
      warnOnBudgetHeadroom("entryCssGz", 13_500, ENTRY_CSS_GZIP_BUDGET_BYTES, {
        label: "check:cockpit-budgets",
        githubActions: true,
        warn: (line) => quiet.push(line),
      }),
    ).toBe(false);
    expect(quiet).toEqual([]);

    const local: Array<string> = [];
    expect(
      warnOnBudgetHeadroom("entryCssGz", 13_600, ENTRY_CSS_GZIP_BUDGET_BYTES, {
        label: "check:cockpit-budgets",
        githubActions: false,
        warn: (line) => local.push(line),
      }),
    ).toBe(true);
    expect(local).toEqual([
      "check:cockpit-budgets warning: entryCssGz is 13600B, above 90% of its 15000B budget",
    ]);

    const ci: Array<string> = [];
    expect(
      warnOnBudgetHeadroom("entryJsGz", 160_000, ENTRY_JS_GZIP_BUDGET_BYTES, {
        label: "smoke:artifact",
        githubActions: true,
        warn: (line) => ci.push(line),
      }),
    ).toBe(true);
    expect(ci).toEqual([
      "smoke:artifact warning: entryJsGz is 160000B, above 90% of its 175000B budget",
      "::warning title=Cockpit bundle budget (entryJsGz)::entryJsGz is 160000B (91.4% of 175000B budget)",
    ]);
  });

  it("prints the top 5 largest entry JS modules by original source bytes", () => {
    withTempDist(({ assetsDir }) => {
      NodeFS.writeFileSync(
        NodePath.join(assetsDir, "index-1.js.map"),
        JSON.stringify({
          sources: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"],
          sourcesContent: [
            "x".repeat(10),
            "x".repeat(600),
            "x".repeat(200),
            "x".repeat(500),
            "x".repeat(400),
            "x".repeat(300),
          ],
        }),
      );
      const lines: Array<string> = [];
      printLargestEntrySources(assetsDir, ["index-1.js"], (line) => lines.push(line));
      expect(lines).toEqual([
        "Largest entry JS modules by original source bytes:",
        "  600B b.ts",
        "  500B d.ts",
        "  400B e.ts",
        "  300B f.ts",
        "  200B c.ts",
      ]);
    });
  });

  it("verifies valid bundles and logs CSS composition breakdown when entry CSS exceeds 90%", () => {
    withTempDist(({ assetsDir, indexHtml }) => {
      NodeFS.writeFileSync(
        indexHtml,
        `<script type="module" src="/assets/index-1.js"></script><link rel="stylesheet" href="/assets/index-1.css">`,
      );
      NodeFS.writeFileSync(NodePath.join(assetsDir, "index-1.js"), "console.log('ok');");
      NodeFS.writeFileSync(
        NodePath.join(assetsDir, "index-1.js.map"),
        JSON.stringify({
          sources: ["src/App.tsx"],
          sourcesContent: ["export const App = () => 1;"],
        }),
      );
      NodeFS.writeFileSync(NodePath.join(assetsDir, "words-lazy.js"), "export const w = 1;");
      NodeFS.writeFileSync(
        NodePath.join(assetsDir, "words-lazy.js.map"),
        JSON.stringify({ sources: ["node_modules/@pierre/words/index.js"] }),
      );
      NodeFS.writeFileSync(NodePath.join(assetsDir, "App-1.js"), "export const App = 1;");
      // Craft an entry CSS file whose gzip size is between 90% (13,500B) and 100% (15,000B).
      const payload = makeIncompressibleText(18_200);
      const css = `@layer base{body{margin:0}}@layer utilities{.u{content:"${payload}"}}:root{--a:1}.syn-topbar{display:flex}`;
      NodeFS.writeFileSync(NodePath.join(assetsDir, "index-1.css"), css);

      const warnings: Array<string> = [];
      const report = verifyClientBundleBudgets(assetsDir, indexHtml, {
        label: "check:cockpit-budgets",
        githubActions: true,
        warn: (line) => warnings.push(line),
      });

      expect(report.entryCssGzipBytes).toBeGreaterThan(ENTRY_CSS_GZIP_BUDGET_BYTES * 0.9);
      expect(report.entryCssGzipBytes).toBeLessThanOrEqual(ENTRY_CSS_GZIP_BUDGET_BYTES);
      expect(report.pierreWordsChunks).toEqual(["words-lazy.js"]);
      expect(
        warnings.some((line) =>
          line.startsWith("::warning title=Cockpit bundle budget (entryCssGz)::"),
        ),
      ).toBe(true);
      expect(warnings).toContain("Entry CSS composition breakdown (raw / standalone gzip):");
      expect(warnings.some((line) => line.trimStart().startsWith("utilities:"))).toBe(true);
      expect(warnings.some((line) => line.trimStart().startsWith("preflight:"))).toBe(true);
      expect(warnings.some((line) => line.trimStart().startsWith("theme:"))).toBe(true);
      expect(warnings.some((line) => line.trimStart().startsWith("app:"))).toBe(true);
    });
  });

  it("budgets the workspace chunk that loads after sign-in", () => {
    withTempDist(({ assetsDir, indexHtml }) => {
      const write = (name: string, content: string) =>
        NodeFS.writeFileSync(NodePath.join(assetsDir, name), content);
      const verify = () =>
        verifyClientBundleBudgets(assetsDir, indexHtml, { githubActions: false, warn: () => {} });
      const entry = `<script type="module" src="/assets/index-1.js"></script><link rel="stylesheet" href="/assets/index-1.css">`;
      NodeFS.writeFileSync(indexHtml, entry);
      write("index-1.js", "export const entry = 1;");
      write("index-1.css", ".a{display:flex}");
      write("words-lazy.js", "export const w = 1;");
      write("words-lazy.js.map", JSON.stringify({ sources: ["node_modules/@pierre/words/i.js"] }));
      // Only `App-<hash>` counts, not a chunk whose name merely starts alike.
      write("AppearanceTab-1.js", makeIncompressibleText(WORKSPACE_JS_GZIP_BUDGET_BYTES * 2));
      expect(verify).toThrow(/Could not locate the workspace chunk/u);

      write("App-a_1.js", "export const App = 1;");
      write("App-b-2.css", ".b{display:flex}");
      const report = verify();
      expect(report.workspaceJsGzipBytes).toBeGreaterThan(0);
      expect(report.workspaceCssGzipBytes).toBeGreaterThan(0);

      write(
        "App-b-2.css",
        `.b{content:"${makeIncompressibleText(2 * WORKSPACE_CSS_GZIP_BUDGET_BYTES)}"}`,
      );
      expect(verify).toThrow(/Workspace CSS gzip size \d+B exceeds budget 3000B \(App-b-2\.css\)/u);
      write("App-b-2.css", ".b{display:flex}");
      write("App-a_1.js", makeIncompressibleText(2 * WORKSPACE_JS_GZIP_BUDGET_BYTES));
      expect(verify).toThrow(/Workspace JS gzip size \d+B exceeds budget 35000B \(App-a_1\.js\)/u);

      write("App-a_1.js", "export const App = 1;");
      NodeFS.writeFileSync(
        indexHtml,
        `${entry}<link rel="modulepreload" href="/assets/App-a_1.js">`,
      );
      expect(verify).toThrow(/must load after sign-in/u);
    });
  });

  it("prints entry CSS breakdown directly and rejects lazy chunk or baked origin violations", () => {
    withTempDist(({ assetsDir, indexHtml }) => {
      NodeFS.writeFileSync(
        indexHtml,
        `<script type="module" src="/assets/index-1.js"></script><link rel="stylesheet" href="/assets/index-1.css">`,
      );
      NodeFS.writeFileSync(
        NodePath.join(assetsDir, "index-1.css"),
        "@layer utilities{.a{display:flex}}",
      );
      NodeFS.writeFileSync(
        NodePath.join(assetsDir, "index-1.js"),
        `const origin = "http://127.0.0.1:3873";`,
      );
      NodeFS.writeFileSync(NodePath.join(assetsDir, "words-lazy.js"), "export const w = 1;");
      NodeFS.writeFileSync(
        NodePath.join(assetsDir, "words-lazy.js.map"),
        JSON.stringify({ sources: ["node_modules/@pierre/words/index.js"] }),
      );

      const lines: Array<string> = [];
      const breakdown = printEntryCssBreakdown(assetsDir, ["index-1.css"], (line) =>
        lines.push(line),
      );
      expect(breakdown.utilities.rawBytes).toBeGreaterThan(0);
      expect(lines.length).toBe(5);

      expect(() =>
        verifyClientBundleBudgets(assetsDir, indexHtml, { label: "check:cockpit-budgets" }),
      ).toThrow(/forbidden baked loopback origin/u);

      // Bundling @pierre/words into the entry JS chunk must fail.
      NodeFS.writeFileSync(NodePath.join(assetsDir, "index-1.js"), "export const clean = 1;");
      NodeFS.writeFileSync(
        NodePath.join(assetsDir, "index-1.js.map"),
        JSON.stringify({ sources: ["node_modules/@pierre/words/index.js"] }),
      );
      expect(() =>
        verifyClientBundleBudgets(assetsDir, indexHtml, { label: "check:cockpit-budgets" }),
      ).toThrow(/must be lazy-loaded/u);
    });
  });
});
