import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { checkCockpitBudgets } from "./check-cockpit-budgets.ts";

function makeIncompressibleText(bytes: number): string {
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

function makeFixtureDist(
  root: string,
  files: {
    readonly entryJs: string;
    readonly entryCss: string;
    readonly workspaceJs?: string;
    readonly workspaceCss?: string;
  },
) {
  const distDir = NodePath.join(root, "apps", "cockpit", "dist");
  const assetsDir = NodePath.join(distDir, "assets");
  NodeFS.mkdirSync(assetsDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(distDir, "index.html"),
    `<script type="module" src="/assets/index-1.js"></script><link rel="stylesheet" href="/assets/index-1.css">`,
  );
  NodeFS.writeFileSync(NodePath.join(assetsDir, "index-1.js"), files.entryJs);
  NodeFS.writeFileSync(
    NodePath.join(assetsDir, "index-1.js.map"),
    JSON.stringify({
      sources: ["src/big.ts", "src/small.ts"],
      sourcesContent: ["x".repeat(900), "x".repeat(100)],
    }),
  );
  NodeFS.writeFileSync(NodePath.join(assetsDir, "index-1.css"), files.entryCss);
  NodeFS.writeFileSync(
    NodePath.join(assetsDir, "App-1.js"),
    files.workspaceJs ?? "export const app = 1;",
  );
  NodeFS.writeFileSync(
    NodePath.join(assetsDir, "App-1.js.map"),
    JSON.stringify({
      sources: ["src/App.tsx"],
      sourcesContent: ["export const App = () => null;"],
    }),
  );
  NodeFS.writeFileSync(
    NodePath.join(assetsDir, "App-1.css"),
    files.workspaceCss ?? ".workspace{display:flex}",
  );
  NodeFS.writeFileSync(NodePath.join(assetsDir, "words-lazy.js"), "export const w = 1;");
  NodeFS.writeFileSync(
    NodePath.join(assetsDir, "words-lazy.js.map"),
    JSON.stringify({ sources: ["node_modules/@pierre/words/index.js"] }),
  );
}

it.effect("passes cleanly when entry, workspace, and lazy chunks are within budget", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-budget-pass-"));
    const warnings: Array<string> = [];
    const logs: Array<string> = [];
    const baseConsole = yield* Console.Console;
    try {
      makeFixtureDist(root, {
        entryJs: "export const ok = 1;",
        entryCss: "@layer base{body{margin:0}}",
        workspaceJs: "export const workspace = 1;",
        workspaceCss: ".workspace{display:flex}",
      });

      const budgets = yield* checkCockpitBudgets(root, { skipBuild: true }).pipe(
        Effect.provideService(Console.Console, {
          ...baseConsole,
          warn: (...args: ReadonlyArray<unknown>) => {
            warnings.push(args.map(String).join(" "));
          },
          log: (...args: ReadonlyArray<unknown>) => {
            logs.push(args.map(String).join(" "));
          },
        }),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ GITHUB_ACTIONS: "true" })),
            NodeServices.layer,
          ),
        ),
      );

      expect(warnings).toEqual([]);
      expect(budgets.entryJsGzipBytes).toBeGreaterThan(0);
      expect(budgets.entryCssGzipBytes).toBeGreaterThan(0);
      expect(budgets.workspaceJsGzipBytes).toBeGreaterThan(0);
      expect(budgets.workspaceCssGzipBytes).toBeGreaterThan(0);
      expect(budgets.pierreWordsGzipBytes).toBeGreaterThan(0);
      expect(logs.some((line) => line.startsWith("check:cockpit-budgets passed"))).toBe(true);
      expect(logs.some((line) => line.startsWith("check:cockpit-budgets observed"))).toBe(false);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.effect(
  "reports @pierre/highlights gzip size as observation-only without failing or warning",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-budget-hl-"));
      const warnings: Array<string> = [];
      const logs: Array<string> = [];
      const baseConsole = yield* Console.Console;
      try {
        makeFixtureDist(root, {
          entryJs: "export const ok = 1;",
          entryCss: "@layer base{body{margin:0}}",
        });
        const assetsDir = NodePath.join(root, "apps", "cockpit", "dist", "assets");
        NodeFS.writeFileSync(
          NodePath.join(assetsDir, "highlights-lazy.js"),
          `export const grammar = "${makeIncompressibleText(260_000)}";`,
        );
        NodeFS.writeFileSync(
          NodePath.join(assetsDir, "highlights-lazy.js.map"),
          JSON.stringify({ sources: ["node_modules/@pierre/highlights/default.js"] }),
        );

        yield* checkCockpitBudgets(root, { skipBuild: true }).pipe(
          Effect.provideService(Console.Console, {
            ...baseConsole,
            warn: (...args: ReadonlyArray<unknown>) => {
              warnings.push(args.map(String).join(" "));
            },
            log: (...args: ReadonlyArray<unknown>) => {
              logs.push(args.map(String).join(" "));
            },
          }),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromUnknown({ GITHUB_ACTIONS: "true" })),
              NodeServices.layer,
            ),
          ),
        );

        expect(warnings).toEqual([]);
        const observedLine = logs.find((line) => line.startsWith("check:cockpit-budgets observed"));
        expect(observedLine).toMatch(
          /^check:cockpit-budgets observed \(pierreHighlightsGz=\d+B, chunks=highlights-lazy\.js\)$/,
        );
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

it.effect("flushes JS top-5 sources and CI warnings when entry JS budget fails", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-budget-js-fail-"));
    const warnings: Array<string> = [];
    const baseConsole = yield* Console.Console;
    try {
      makeFixtureDist(root, {
        entryJs: `export const payload = "${makeIncompressibleText(260_000)}";`,
        entryCss: "@layer utilities{.a{display:flex}}",
      });

      const error = yield* checkCockpitBudgets(root, { skipBuild: true }).pipe(
        Effect.provideService(Console.Console, {
          ...baseConsole,
          warn: (...args: ReadonlyArray<unknown>) => {
            warnings.push(args.map(String).join(" "));
          },
          log: () => undefined,
        }),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ GITHUB_ACTIONS: "true" })),
            NodeServices.layer,
          ),
        ),
        Effect.flip,
      );

      expect(error._tag).toBe("CockpitBudgetCheckError");
      expect(error.message).toContain("Entry JS gzip size");
      expect(
        warnings.some((line) =>
          line.startsWith("::warning title=Cockpit bundle budget (entryJsGz)::"),
        ),
      ).toBe(true);
      expect(warnings).toContain("Largest entry JS modules by original source bytes:");
      expect(warnings).toContain("  900B src/big.ts");
      expect(warnings).toContain("  100B src/small.ts");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.effect("flushes CSS composition breakdown and CI warnings when entry CSS budget fails", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-budget-css-fail-"));
    const warnings: Array<string> = [];
    const baseConsole = yield* Console.Console;
    try {
      makeFixtureDist(root, {
        entryJs: "export const ok = 1;",
        entryCss: `@layer base{body{margin:0}}@layer utilities{.u{content:"${makeIncompressibleText(24_000)}"}}:root{--a:1}.syn-topbar{display:flex}`,
      });

      const error = yield* checkCockpitBudgets(root, { skipBuild: true }).pipe(
        Effect.provideService(Console.Console, {
          ...baseConsole,
          warn: (...args: ReadonlyArray<unknown>) => {
            warnings.push(args.map(String).join(" "));
          },
          log: () => undefined,
        }),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ GITHUB_ACTIONS: "true" })),
            NodeServices.layer,
          ),
        ),
        Effect.flip,
      );

      expect(error._tag).toBe("CockpitBudgetCheckError");
      expect(error.message).toContain("Entry CSS gzip size");
      expect(
        warnings.some((line) =>
          line.startsWith("::warning title=Cockpit bundle budget (entryCssGz)::"),
        ),
      ).toBe(true);
      expect(warnings).toContain("Entry CSS composition breakdown (raw / standalone gzip):");
      expect(warnings.some((line) => line.trimStart().startsWith("utilities:"))).toBe(true);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);
