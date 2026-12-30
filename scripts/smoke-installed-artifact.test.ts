import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";
import {
  resolveExpectedServerVersion,
  stagedEnvironment,
  stopChildProcess,
  verifyExternalImports,
  verifyHttpEndpoint,
  verifyNoInlinedExternals,
  verifyServerChunks,
  waitForHttpReady,
} from "./smoke-installed-artifact.ts";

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
  const chunks = new Map([["server.mjs", source]]);
  expect(() => verifyExternalImports(chunks, deps)).not.toThrow();
  for (const missing of deps) {
    const staged = new Set([...deps].filter((name) => name !== missing));
    expect(() => verifyExternalImports(chunks, staged)).toThrow(
      `server.mjs imports unstaged runtime dependency ${missing}`,
    );
  }
});

it("follows minified loader aliases across chunks without flagging shadowed names", () => {
  const chunks = new Map([
    [
      "rolldown-runtime.mjs",
      'import{createRequire as e}from"node:module";var t=(e,t)=>()=>e(t),s=(()=>e(import.meta.url))();export{s as r,t as n};',
    ],
    [
      "server.mjs",
      [
        'import{n as e,r as t}from"./rolldown-runtime.mjs";import{createRequire as r}from"node:module";import*as n from"node:module";',
        "const i=r(import.meta.url),a=n.createRequire(import.meta.url);",
        "try{t(`bufferutil`).mask}catch{}",
        "export const o=()=>[t(`shared-dep`),i(`local-dep`),a(`namespace-dep`),r(import.meta.url)(`inline-dep`)];",
        "export const c=t=>t(`click`),l=e(i=>i(`event`)),u=e(`not-a-module`);",
      ].join(""),
    ],
  ]);
  const deps = new Set(["shared-dep", "local-dep", "namespace-dep", "inline-dep"]);
  expect(() => verifyExternalImports(chunks, deps)).not.toThrow();
  for (const missing of deps) {
    const staged = new Set([...deps].filter((name) => name !== missing));
    expect(() => verifyExternalImports(chunks, staged)).toThrow(
      `server.mjs imports unstaged runtime dependency ${missing}`,
    );
  }
});

it("rejects inlined externals and a source-map scan that saw no modules", () => {
  expect(() => verifyNoInlinedExternals(["../src/bin.ts"])).not.toThrow();
  expect(() => verifyNoInlinedExternals([])).toThrow("No source-mapped modules found");
  expect(() =>
    verifyNoInlinedExternals(["../../../node_modules/playwright-core/index.js"]),
  ).toThrow("must stay external: playwright-core");
});

it.layer(NodeServices.layer)("server chunks", (it) => {
  const fixture = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dist = yield* fs.makeTempDirectoryScoped();
    const write = (name: string, source: string) =>
      fs.writeFileString(path.join(dist, name), source);
    yield* write("bin.mjs", "export const bin = 1;");
    yield* write("bin.mjs.map", JSON.stringify({ sources: ["../src/bin.ts"] }));
    return { write, verify: () => verifyServerChunks(dist, new Set()) };
  });

  it.effect("requires each implementation's own map even when another chunk has sources", () =>
    Effect.gen(function* () {
      const { write, verify } = yield* fixture;
      yield* write("server-abc.mjs", 'import "./bin.mjs";export const start = () => 1;');
      expect(verify).toThrow("server-abc.mjs.map");
      yield* write("server-abc.mjs.map", JSON.stringify({ sources: [] }));
      expect(verify).toThrow("server-abc.mjs.map");
      yield* write("server-abc.mjs.map", JSON.stringify({ sources: [null, ""] }));
      expect(verify).toThrow("server-abc.mjs.map");
      yield* write(
        "server-abc.mjs.map",
        JSON.stringify({ sources: ["../node_modules/playwright-core/index.js"] }),
      );
      expect(verify).toThrow("must stay external: playwright-core");
      yield* write("server-abc.mjs.map", JSON.stringify({ sources: ["../src/server.ts"] }));
      expect(verify).not.toThrow();
    }),
  );

  it.effect(
    "allows the generated runtime, re-exports and CommonJS loader facades without maps",
    () =>
      Effect.gen(function* () {
        const { write, verify } = yield* fixture;
        yield* write("rolldown-runtime-BwNVDSsU.mjs", "var t=Object.create;export{t};");
        yield* write(
          "upgrade-abc.mjs",
          '#!/usr/bin/env node\nexport{bin as start}from"./bin.mjs";',
        );
        yield* write(
          "undici-abc.mjs",
          'import{bin as e}from"./bin.mjs";export default e();export{};',
        );
        expect(verify).not.toThrow();
        yield* write("undici-abc.mjs", 'import{bin as e}from"./bin.mjs";export default wrap(e);');
        expect(verify).toThrow("undici-abc.mjs.map");
      }),
  );

  it.effect("reports the first non-ASCII byte even in a legal comment on a mapless facade", () =>
    Effect.gen(function* () {
      const { write, verify } = yield* fixture;
      yield* write("undici-abc.mjs", '/*! Jimmy Wärting */ export * from "./bin.mjs";');
      expect(verify).toThrow(/undici-abc\.mjs.*non-ASCII.*offset 11.*Jimmy Wärting/);
      yield* write("undici-abc.mjs", '/*! Jimmy W\\u00e4rting */ export * from "./bin.mjs";');
      expect(verify).not.toThrow();
    }),
  );
});

it("isolates the staged server and CLI from inherited routing and bootstrap settings", () => {
  const env = stagedEnvironment(
    {
      PATH: "/bin",
      HOBOTNICA_HOME: "/parent",
      VITE_DEV_SERVER_URL: "http://localhost:5833",
      HOBOTNICA_BOOTSTRAP_FD: "3",
      HOBOTNICA_MODE: "desktop",
      HOBOTNICA_SERVICE_MANAGED: "1",
      HOBOTNICA_HOST: "::1",
      HOBOTNICA_PORT: "13873",
      HOBOTNICA_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "1",
    },
    "/stage",
  );
  expect(env).toEqual({ PATH: "/bin", HOBOTNICA_HOME: "/stage" });
});

it("rejects redirects instead of verifying a different server's assets", async () => {
  using _fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (_url, init) =>
      init?.redirect === "manual" ? new Response(null, { status: 302 }) : new Response("dev page"),
    );
  const url = "http://127.0.0.1:1234";
  await expect(
    waitForHttpReady(url, new NodeChildProcess.ChildProcess(), () => ""),
  ).rejects.toThrow("302");
  await expect(verifyHttpEndpoint(url, "/")).rejects.toThrow("302");
});

it("uses the readiness budget through body consumption and bounds later requests independently", async () => {
  const deadline = new AbortController();
  const endpoint = new AbortController();
  using timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValueOnce(deadline.signal)
    .mockReturnValue(endpoint.signal);
  using requests = vi
    .spyOn(globalThis, "fetch")
    .mockImplementationOnce(async (_url, init) => {
      const response = new Response("ready");
      vi.spyOn(response, "arrayBuffer").mockImplementation(async () => {
        deadline.abort();
        init?.signal?.throwIfAborted();
        return new ArrayBuffer(0);
      });
      return response;
    })
    .mockResolvedValueOnce(new Response("asset"));
  const url = "http://127.0.0.1:1234";
  await expect(
    waitForHttpReady(url, new NodeChildProcess.ChildProcess(), () => "logs"),
  ).rejects.toThrow("Timed out");
  expect(timeout).toHaveBeenNthCalledWith(1, 20_000);
  expect(requests.mock.calls[0]?.[1]?.signal).toBe(deadline.signal);
  await verifyHttpEndpoint(url, "/asset");
  expect(requests.mock.calls[1]?.[1]?.signal).toBe(endpoint.signal);
});

it("clears the shutdown timer when the staged server closes promptly", async () => {
  vi.useFakeTimers();
  try {
    const child = new NodeChildProcess.ChildProcess();
    const kill = vi.spyOn(child, "kill").mockImplementation(() => child.emit("close", 0, null));
    await stopChildProcess(child);
    expect(kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("resolves expected server version from APP_VERSION before tagged or manifest version", () => {
  expect(resolveExpectedServerVersion("1.2.3", { APP_VERSION: " 9.8.7-rc.1 " })).toBe("9.8.7-rc.1");
  expect(resolveExpectedServerVersion("1.2.3", { APP_VERSION: "   " }, "/nonexistent-repo")).toBe(
    "1.2.3",
  );
});

it("rejects HTTP 200 HTML SPA fallbacks and mismatched bytes for JS/CSS assets", async () => {
  const expectedJs = new TextEncoder().encode("export const chunk = 1;\n");
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/assets/missing-chunk.js") {
      return new Response("<!doctype html><html></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (pathname === "/assets/stale-chunk.js") {
      return new Response("export const chunk = 2;\n", {
        status: 200,
        headers: { "content-type": "text/javascript; charset=utf-8" },
      });
    }
    return new Response(expectedJs, {
      status: 200,
      headers: { "content-type": "text/javascript; charset=utf-8" },
    });
  });

  const url = "http://127.0.0.1:1234";
  const jsOptions = {
    expectedContentType: /(?:text|application)\/javascript\b/i,
    expectedBytes: expectedJs,
  };
  await expect(verifyHttpEndpoint(url, "/assets/missing-chunk.js", jsOptions)).rejects.toThrow(
    "Content-Type",
  );
  await expect(verifyHttpEndpoint(url, "/assets/stale-chunk.js", jsOptions)).rejects.toThrow(
    "staged asset bytes",
  );
  await expect(verifyHttpEndpoint(url, "/assets/app-123.js", jsOptions)).resolves.toBe(
    expectedJs.byteLength,
  );
});
