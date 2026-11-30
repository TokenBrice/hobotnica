import { expect, it } from "vite-plus/test";
import { verifyExternalImports } from "./smoke-installed-artifact.ts";

it("rejects omitted externals even when imports are lazy or use createRequire", () => {
  const source = `
    import { createRequire } from "node:module";
    const load = createRequire(import.meta.url);
    import "./other.mjs";
    export { value } from "@scope/runtime/feature";
    export const browser = () => import("playwright-core");
    export const fetch = () => load("undici");
    export const inline = () => createRequire(import.meta.url)("inline-dep");
    try { __require("bufferutil"); } catch {}
    const unrelated = 'import("missing")';
  `;
  const deps = new Set(["@scope/runtime", "playwright-core", "undici", "inline-dep"]);
  expect(() => verifyExternalImports("server.mjs", source, deps)).not.toThrow();
  for (const missing of deps) {
    const staged = new Set([...deps].filter((name) => name !== missing));
    expect(() => verifyExternalImports("server.mjs", source, staged)).toThrow(
      `server.mjs imports unstaged runtime dependency ${missing}`,
    );
  }
});
