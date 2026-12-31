import { expect, it } from "@effect/vitest";
import { describe, vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { openMediaFile, type OpenMediaFile } from "./assets/MediaFile.ts";

import {
  injectMcpAppCookieBootstrap,
  injectMcpAppDocumentBootstrap,
  injectMcpAppThemeBootstrap,
  MCP_APP_MAX_HTML_BYTES,
} from "@hobotnica/shared/mcpApp";
import { injectMcpAppCsp } from "@hobotnica/shared/testing/mcpApp";
import {
  NodeId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { FILE_PREVIEW_SCROLL_SCRIPT } from "@hobotnica/shared/htmlRender";

import * as ServerConfig from "./config.ts";
import * as ClaudeVilleBridge from "./bridge/ClaudeVilleBridge.ts";
import * as CockpitUiCommandHub from "./bridge/CockpitUiCommandHub.ts";
import * as HyprlandFocus from "./bridge/HyprlandFocus.ts";
import * as LocalAuth from "./security/LocalAuth.ts";
import { ProjectStoreV2 } from "./orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "./orchestration-v2/ProjectionStore.ts";
import { ProjectionStoreReadError } from "./orchestration-v2/projection/errors.ts";
import {
  providerThreadFixture,
  subagentFixture,
  threadFixture,
} from "./orchestration-v2/testkit/OrchestrationBuilders.ts";
import * as ServerSecretStore from "./security/ServerSecretStore.ts";

import { assetResponseHeaders, assetFileResponse, downloadContentDisposition } from "./http.ts";
import * as ServerHttp from "./http.ts";
import { configTest } from "./testUtils/layers.ts";

describe("MCP app asset responses", () => {
  it.effect(
    "transforms existing snapshots only with explicit render intent and fresh metadata",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-theme-" });
        const file = path.join(directory, "app.html");
        const html = injectMcpAppCsp(
          "<html><head><script>vendor()</script></head><body>☃</body></html>",
          undefined,
        );
        yield* fs.writeFileString(file, html);
        for (const method of ["GET", "HEAD"] as const) {
          const response = HttpServerResponse.toWeb(
            yield* assetFileResponse(
              { path: file, mimeType: "text/html", renderIntent: "mcp-app" },
              "bytes=0-1",
              undefined,
              method,
            ),
          );
          const expected = injectMcpAppDocumentBootstrap(
            injectMcpAppCookieBootstrap(injectMcpAppThemeBootstrap(html)),
          );
          expect(response.status).toBe(200);
          expect(response.headers.get("content-length")).toBe(
            String(new TextEncoder().encode(expected).byteLength),
          );
          expect(response.headers.get("etag")).toBeNull();
          expect(response.headers.get("last-modified")).toBeNull();
          expect(response.headers.get("content-security-policy")).toBe(
            "sandbox allow-scripts allow-forms allow-popups allow-downloads; media-src 'none'; form-action 'none'",
          );
          expect(yield* Effect.promise(() => response.text())).toBe(
            method === "HEAD" ? "" : expected,
          );
        }
        for (const download of [false, true]) {
          const response = HttpServerResponse.toWeb(
            yield* assetFileResponse({
              path: file,
              mimeType: "text/html",
              download,
              ...(download ? { renderIntent: "mcp-app" as const } : {}),
            }),
          );
          expect(yield* Effect.promise(() => response.text())).toBe(html);
        }
      }).pipe(Effect.provide(layerFileResponse)),
  );

  it.effect("rejects oversized captures before transforming them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-theme-size-" });
      const file = path.join(directory, "app.html");
      yield* fs.writeFileString(file, "x".repeat(MCP_APP_MAX_HTML_BYTES + 128 * 1024 + 1));
      const response = yield* assetFileResponse({ path: file, renderIntent: "mcp-app" });
      expect(response.status).toBe(413);
      const pinned = yield* openMediaFile(yield* fs.realPath(file));
      if (!pinned) throw new Error("Expected an opened HTML file");
      const fallback = HttpServerResponse.toWeb(
        yield* assetFileResponse(
          { path: file, file: pinned, renderIntent: "file-preview" },
          "bytes=0-1",
        ),
      );
      expect(fallback.status).toBe(206);
      expect(yield* Effect.promise(() => fallback.text())).toBe("xx");
    }).pipe(Effect.provide(layerFileResponse)),
  );
});

describe("workspace page preview responses", () => {
  it.effect("serves pinned HTML and dependency bytes after their paths are replaced", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-file-preview-" });
      const page = path.join(directory, "report.html");
      const style = path.join(directory, "report.css");
      const html = "<!doctype html><html><body>☃</body></html>";
      yield* fs.writeFileString(page, html);
      yield* fs.writeFileString(style, "body{}");
      const htmlFile = yield* openMediaFile(yield* fs.realPath(page));
      const styleFile = yield* openMediaFile(yield* fs.realPath(style));
      if (!htmlFile || !styleFile) throw new Error("Expected opened preview files");
      const replacement = path.join(directory, "replacement");
      for (const target of [page, style]) {
        yield* fs.writeFileString(replacement, "replacement");
        yield* fs.rename(replacement, target);
      }
      for (const [renderIntent, expected] of [
        ["file-preview", html + FILE_PREVIEW_SCROLL_SCRIPT],
        [
          "mcp-app",
          injectMcpAppDocumentBootstrap(
            injectMcpAppCookieBootstrap(injectMcpAppThemeBootstrap(html)),
          ),
        ],
      ] as const) {
        const response = HttpServerResponse.toWeb(
          yield* assetFileResponse({ path: page, file: htmlFile, renderIntent }, "bytes=0-1"),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(expected)));
        expect(yield* Effect.promise(() => response.text())).toBe(expected);
      }
      const download = HttpServerResponse.toWeb(
        yield* assetFileResponse({
          path: page,
          file: htmlFile,
          renderIntent: "file-preview",
          download: true,
        }),
      );
      expect(yield* Effect.promise(() => download.text())).toBe(html);
      const ranged = HttpServerResponse.toWeb(
        yield* assetFileResponse(
          { path: style, file: styleFile, renderIntent: "file-preview" },
          "bytes=1-3",
        ),
      );
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get("content-range")).toBe("bytes 1-3/6");
      expect(yield* Effect.promise(() => ranged.text())).toBe("ody");
      expect((yield* assetFileResponse({ path: style, renderIntent: "file-preview" })).status).toBe(
        404,
      );
    }).pipe(Effect.provide(layerFileResponse)),
  );
});

describe("browser API CORS", () => {
  it("allows explicit loopback origins with credentials and never emits wildcard CORS", async () => {
    const layerRoute = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        yield* router.add("GET", "/api/environment", HttpServerResponse.empty());
      }),
    );
    const layerConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        port: 3873,
      })),
    ).pipe(Layer.provide(configTest("http-cors-test-")));
    const layerApp = Layer.merge(layerRoute, ServerHttp.layerBrowserApiCors).pipe(
      Layer.provide(layerConfig),
      Layer.provide(NodeServices.layer),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(layerApp, { disableLogger: true });

    try {
      const loopbackPreflight = await handler(
        new Request("http://127.0.0.1:3873/api/environment", {
          method: "OPTIONS",
          headers: {
            origin: "http://127.0.0.1:3873",
            "access-control-request-method": "GET",
            "access-control-request-headers": [
              ORCHESTRATION_PROTOCOL_HEADER,
              "authorization",
              "dpop",
            ].join(", "),
          },
        }),
      );

      expect(loopbackPreflight.status).toBe(204);
      expect(loopbackPreflight.headers.get("access-control-allow-origin")).toBe(
        "http://127.0.0.1:3873",
      );
      expect(loopbackPreflight.headers.get("access-control-allow-credentials")).toBe("true");
      const allowedHeaders = new Set(
        (loopbackPreflight.headers.get("access-control-allow-headers") ?? "")
          .split(",")
          .map((header) => header.trim().toLowerCase()),
      );
      expect(allowedHeaders.has(ORCHESTRATION_PROTOCOL_HEADER)).toBe(true);
      expect(allowedHeaders.has("authorization")).toBe(true);
      expect(allowedHeaders.has("dpop")).toBe(true);

      const foreignPreflight = await handler(
        new Request("http://127.0.0.1:3873/api/environment", {
          method: "OPTIONS",
          headers: {
            origin: "https://evil.example",
            "access-control-request-method": "GET",
          },
        }),
      );
      expect(foreignPreflight.headers.get("access-control-allow-origin")).toBeNull();

      const originless = await handler(
        new Request("http://127.0.0.1:3873/api/environment", { method: "GET" }),
      );
      expect(originless.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await dispose();
    }
  });

  it("allows configured dev origins with credentials while omitting CORS for originless and foreign requests", async () => {
    const layerRoute = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        yield* router.add(
          "GET",
          "/api/environment",
          HttpServerResponse.empty({ headers: { vary: "Accept-Encoding" } }),
        );
      }),
    );
    const layerDevConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        port: 13873,
        devUrl: new URL("http://127.0.0.1:5733"),
      })),
    ).pipe(Layer.provide(configTest("http-dev-cors-test-")));
    const layerApp = Layer.merge(layerRoute, ServerHttp.layerBrowserApiCors).pipe(
      Layer.provide(layerDevConfig),
      Layer.provide(NodeServices.layer),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(layerApp, { disableLogger: true });

    try {
      const originless = await handler(
        new Request("http://127.0.0.1:13873/api/environment", { method: "GET" }),
      );
      expect(originless.headers.get("access-control-allow-origin")).toBeNull();
      expect(originless.headers.get("access-control-allow-credentials")).toBeNull();

      const allowed = await handler(
        new Request("http://127.0.0.1:13873/api/environment", {
          method: "GET",
          headers: { origin: "http://127.0.0.1:5733" },
        }),
      );
      expect(allowed.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5733");
      expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");

      const disallowed = await handler(
        new Request("http://127.0.0.1:13873/api/environment", {
          method: "GET",
          headers: { origin: "https://evil.example" },
        }),
      );
      expect(disallowed.headers.get("access-control-allow-origin")).toBeNull();

      for (const origin of ["http://127.0.0.1:5733", "https://evil.example"]) {
        const preflight = await handler(
          new Request("http://127.0.0.1:13873/api/auth/session", {
            method: "OPTIONS",
            headers: { origin, "access-control-request-method": "DELETE" },
          }),
        );
        if (origin === "http://127.0.0.1:5733") {
          expect(preflight.status).toBe(204);
          expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
          expect(preflight.headers.get("access-control-allow-methods")?.split(/,\s*/)).toContain(
            "DELETE",
          );
        } else {
          expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
        }
      }
    } finally {
      await dispose();
    }
  });
});

describe("browser API CORS for a bound address", () => {
  it.each([
    { host: "192.168.1.42", env: "1", allowed: true },
    { host: "192.168.1.42", env: "0", allowed: false },
    { host: "127.0.0.2", env: "0", allowed: true },
  ])(
    "answers the origin of $host with the flag at $env: $allowed",
    async ({ host, env, allowed }) => {
      const layerApp = ServerHttp.layerBrowserApiCors.pipe(
        Layer.provide(
          Layer.effect(
            ServerConfig.ServerConfig,
            Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, host, port: 3873 })),
          ).pipe(Layer.provide(configTest("http-bound-cors-test-"))),
        ),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { HOBOTNICA_ALLOW_NON_LOOPBACK: env } }),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(layerApp, { disableLogger: true });
      try {
        const origin = `http://${host}:3873`;
        const response = await handler(
          new Request(`${origin}/api/environment`, {
            method: "OPTIONS",
            headers: { origin, "access-control-request-method": "GET" },
          }),
        );
        expect(response.headers.get("access-control-allow-origin")).toBe(allowed ? origin : null);
      } finally {
        await dispose();
      }
    },
  );
});

describe("untraced requests", () => {
  it.effect("starts a separate trace for each request, not the server's lifetime trace", () =>
    Effect.gen(function* () {
      const requestSpans: Array<Tracer.NativeSpan> = [];
      const layerTracer = Layer.succeed(
        Tracer.Tracer,
        Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            if (options.kind === "server") requestSpans.push(span);
            return span;
          },
        }),
      );
      const layerRoutes = Layer.effectDiscard(
        Effect.gen(function* () {
          const router = yield* HttpRouter.HttpRouter;
          yield* router.add("GET", "/api/environment", HttpServerResponse.empty());
        }),
      );
      const services = yield* Layer.build(
        HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
          ServerHttp.withRootRequestSpans,
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      ).pipe(Effect.withSpan("server.lifetime"), Effect.provide(layerTracer));
      // Without a traceparent header, the server alone decides each request's parent.
      const client = Context.get(services, HttpClient.HttpClient);

      for (let i = 0; i < 2; i++) {
        yield* client
          .execute(HttpClientRequest.get("/api/environment"))
          .pipe(Effect.provideService(HttpClient.TracerPropagationEnabled, false));
      }
      expect(requestSpans.map((span) => span.parent._tag)).toEqual(["None", "None"]);
      expect(new Set(requestSpans.map((span) => span.traceId)).size).toBe(2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const layerFileResponse = Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer);

const makeStaticRequest = Effect.fn("HttpTest.makeStaticRequest")(function* (staticDir: string) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const layerApp = Layer.merge(
    ServerHttp.layerStaticAndDevRoute,
    ServerHttp.layerHttpCompression,
  ).pipe(Layer.provideMerge(NodeHttpPlatform.layer));
  // HttpRouter.serve prefers outer services; inject the test FileSystem between it and NodeHttpServer.layerTest.
  const services = yield* Layer.build(
    HttpRouter.serve(layerApp, { disableListenLog: true }).pipe(
      Layer.provideMerge(Layer.succeed(ServerConfig.ServerConfig, { ...config, staticDir })),
      Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, fileSystem)),
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const client = Context.get(services, HttpClient.HttpClient);
  return (resource: string, options?: HttpClientRequest.Options) =>
    client.execute(HttpClientRequest.make(options?.method ?? "GET")(resource, options));
});

it.layer(configTest("t3-static-http-test-").pipe(Layer.provideMerge(NodeServices.layer)))(
  "static HTTP responses",
  (it) => {
    it.effect("revalidates non-HTML files and returns changed contents", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-static-cache-" });
        const assetPath = path.join(staticDir, "app.js");
        yield* fs.writeFileString(assetPath, 'export const build = "first";');
        const request = yield* makeStaticRequest(staticDir);

        const initial = yield* request("/app.js");
        expect(initial.status).toBe(200);
        expect(initial.headers["x-content-type-options"]).toBe("nosniff");
        expect(yield* initial.text).toContain("first");
        const etag = initial.headers["etag"]!;
        const lastModified = initial.headers["last-modified"]!;
        expect(etag).toBeTruthy();
        expect(lastModified).toBeTruthy();
        for (const headers of [
          { "if-none-match": etag },
          { "if-none-match": etag.replace(/^W\//, "") },
          { "if-none-match": `"other", ${etag}` },
          { "if-none-match": "*" },
          { "if-modified-since": lastModified },
        ]) {
          const response = yield* request("/app.js", { headers });
          expect(response.status).toBe(304);
          expect(response.headers["etag"]).toBe(etag);
          expect(response.headers["cache-control"]).toBe("no-cache");
          expect(yield* response.text).toBe("");
        }
        const mismatched = yield* request("/app.js", {
          headers: { "if-none-match": '"another-build"', "if-modified-since": lastModified },
        });
        expect(mismatched.status).toBe(200);
        expect(yield* mismatched.text).toContain("first");

        yield* fs.writeFileString(assetPath, 'export const build = "the next build";');
        const changed = yield* request("/app.js", { headers: { "if-none-match": etag } });
        expect(changed.status).toBe(200);
        expect(changed.headers["etag"]).not.toBe(etag);
        expect(yield* changed.text).toContain("next build");
      }),
    );

    it.effect("serves replacement bytes with matching length and validators", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-static-replaced-" });
        const filePath = path.join(staticDir, "app.txt");
        const before = DateTime.toDateUtc(DateTime.makeUnsafe("1985-10-26T08:15:00.000Z"));
        const after = DateTime.toDateUtc(DateTime.makeUnsafe("2015-10-21T16:29:00.000Z"));
        const replacement = "the replacement asset";
        const replacementPath = path.join(staticDir, "replacement.txt");
        yield* fs.writeFileString(filePath, "old");
        yield* fs.utimes(filePath, before, before);
        yield* fs.writeFileString(replacementPath, replacement);
        yield* fs.utimes(replacementPath, after, after);
        let replaceOnOpen = false;
        const fileSystem = FileSystem.FileSystem.of({
          ...fs,
          open: (candidate, options) =>
            Effect.gen(function* () {
              if (candidate === filePath && replaceOnOpen) {
                yield* fs.rename(replacementPath, filePath);
                replaceOnOpen = false;
              }
              return yield* fs.open(candidate, options);
            }),
        });
        const request = yield* makeStaticRequest(staticDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );
        const initial = yield* request("/app.txt", { headers: { "accept-encoding": "identity" } });
        expect(yield* initial.text).toBe("old");

        replaceOnOpen = true;
        const response = yield* request("/app.txt", { headers: { "accept-encoding": "identity" } });
        expect(response.status).toBe(200);
        expect(response.headers).toMatchObject({
          "content-length": String(Buffer.byteLength(replacement)),
          "last-modified": after.toUTCString(),
        });
        expect(response.headers["etag"]).not.toBe(initial.headers["etag"]);
        expect(yield* response.text).toBe(replacement);
      }),
    );

    it.effect("serves changed HTML when deployments preserve its size and timestamp", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-static-html-" });
        const indexPath = path.join(staticDir, "index.html");
        const modifiedAt = DateTime.toDateUtc(DateTime.makeUnsafe("1985-10-26T08:15:00.000Z"));
        yield* fs.writeFileString(indexPath, "<html>old build</html>");
        yield* fs.utimes(indexPath, modifiedAt, modifiedAt);
        const request = yield* makeStaticRequest(staticDir);
        const initial = yield* request("/");
        expect(yield* initial.text).toBe("<html>old build</html>");
        const previousEtag = initial.headers["etag"] ?? '"previous-html"';
        const nextHtml = "<html>new build</html>";
        yield* fs.writeFileString(indexPath, nextHtml);
        yield* fs.utimes(indexPath, modifiedAt, modifiedAt);

        for (const [resource, headers] of [
          ["/", { "if-none-match": previousEtag }],
          ["/threads/example", { "if-modified-since": modifiedAt.toUTCString() }],
          ["/", { "if-none-match": "*" }],
        ] as const) {
          const response = yield* request(resource, { headers });
          expect(response.status).toBe(200);
          expect(yield* response.text).toBe(nextHtml);
          expect(response.headers["cache-control"]).toBe("no-cache");
          expect(response.headers["content-security-policy"]).toBe(
            "frame-ancestors 'none'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'",
          );
          expect(response.headers["x-frame-options"]).toBe("DENY");
          expect(response.headers["etag"]).toBeUndefined();
          expect(response.headers["last-modified"]).toBeUndefined();
        }
        const head = yield* request("/", {
          method: "HEAD",
          headers: { "if-none-match": previousEtag, "accept-encoding": "identity" },
        });
        expect(head.status).toBe(200);
        expect(head.headers["content-length"]).toBe(String(Buffer.byteLength(nextHtml)));
        expect(yield* head.text).toBe("");
      }),
    );

    it.effect(
      "returns 404 for missing static assets while preserving SPA fallback for client routes",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-static-assets-404-" });
          const assetsDir = path.join(staticDir, "assets");
          const indexHtml = "<!doctype html><html><body>cockpit-spa</body></html>";
          yield* fs.makeDirectory(assetsDir, { recursive: true });
          yield* fs.writeFileString(path.join(staticDir, "index.html"), indexHtml);
          yield* fs.writeFileString(
            path.join(assetsDir, "present-chunk.js"),
            "export const ok = 1;",
          );
          const request = yield* makeStaticRequest(staticDir);

          const missingChunk = yield* request("/assets/nonexistent-chunk.js");
          expect(missingChunk.status).toBe(404);
          expect(yield* missingChunk.text).toBe("Not Found");

          const missingAssetPath = yield* request("/assets/missing-without-ext");
          expect(missingAssetPath.status).toBe(404);

          const missingRootAsset = yield* request("/missing-style.css");
          expect(missingRootAsset.status).toBe(404);

          const presentChunk = yield* request("/assets/present-chunk.js");
          expect(presentChunk.status).toBe(200);
          expect(yield* presentChunk.text).toBe("export const ok = 1;");

          const deepLink = yield* request("/threads/deep-link");
          expect(deepLink.status).toBe(200);
          expect(yield* deepLink.text).toBe(indexHtml);
          expect(deepLink.headers["content-type"]).toContain("text/html");
          expect(deepLink.headers["content-security-policy"]).toBe(
            "frame-ancestors 'none'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'",
          );
        }),
    );

    it.effect("closes static descriptors after GET, HEAD, 304, and request cancellation", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-static-close-" });
        const filePath = path.join(staticDir, "app.txt");
        const body = "file content\n".repeat(1024);
        yield* fs.writeFileString(filePath, body);
        const closed = yield* Queue.unbounded<FileSystem.File>();
        const blocked = yield* Deferred.make<void>();
        const active = new Set<FileSystem.File>();
        let blockAfterOpen = false;
        let bodyReads = 0;
        const trackedFileSystem = FileSystem.FileSystem.of({
          ...fs,
          open: (candidate, options) =>
            Effect.gen(function* () {
              if (candidate !== filePath) return yield* fs.open(candidate, options);
              let opened: FileSystem.File | undefined;
              yield* Effect.addFinalizer(() =>
                Effect.gen(function* () {
                  if (opened === undefined) return;
                  active.delete(opened);
                  yield* Queue.offer(closed, opened);
                }),
              );
              const file = yield* fs.open(candidate, options);
              opened = file;
              active.add(file);
              if (blockAfterOpen) {
                yield* Deferred.succeed(blocked, undefined);
                return yield* Effect.never;
              }
              return new Proxy(file, {
                get(target, key) {
                  if (key === "readAlloc") {
                    return (size: number) => {
                      bodyReads += 1;
                      return target.readAlloc(size);
                    };
                  }
                  return Reflect.get(target, key, target);
                },
              });
            }),
        });
        const request = yield* makeStaticRequest(staticDir).pipe(
          Effect.provideService(FileSystem.FileSystem, trackedFileSystem),
        );

        const get = yield* request("/app.txt");
        expect(yield* get.text).toBe(body);
        yield* Queue.take(closed);
        expect(active.size).toBe(0);
        expect(bodyReads).toBeGreaterThan(0);
        const readsAfterGet = bodyReads;
        const head = yield* request("/app.txt", {
          method: "HEAD",
          headers: { "accept-encoding": "gzip" },
        });
        expect(head.status).toBe(200);
        expect(head.headers["content-encoding"]).toBe("gzip");
        expect(yield* head.text).toBe("");
        yield* Queue.take(closed);
        expect(active.size).toBe(0);
        expect(bodyReads).toBe(readsAfterGet);
        const unchanged = yield* request("/app.txt", {
          headers: { "if-none-match": get.headers["etag"]! },
        });
        expect(unchanged.status).toBe(304);
        yield* Queue.take(closed);
        expect(active.size).toBe(0);
        expect(bodyReads).toBe(readsAfterGet);

        blockAfterOpen = true;
        const cancelled = yield* request("/app.txt").pipe(Effect.forkChild);
        yield* Deferred.await(blocked);
        expect(active.size).toBe(1);
        yield* Fiber.interrupt(cancelled);
        yield* Queue.take(closed);
        expect(active.size).toBe(0);
      }),
    );
  },
);

describe("video asset byte ranges", () => {
  it.effect("uses current descriptor metadata after an in-place truncate or extension", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-guarded-current-stat-" });
      const filePath = path.join(directory, "clip.mp4");
      for (const [contents, range, method, expected, status, contentRange] of [
        ["1234", undefined, "GET", "1234", 200, null],
        ["0123456789abcdef", undefined, "GET", "0123456789abcdef", 200, null],
        ["1234", "bytes=4-", "GET", "", 416, "bytes */4"],
        ["1234", "bytes=1-20", "GET", "234", 206, "bytes 1-3/4"],
        ["0123456789abcdef", "bytes=10-", "GET", "abcdef", 206, "bytes 10-15/16"],
        ["0123456789abcdef", undefined, "HEAD", "", 200, null],
        ["", undefined, "GET", "", 200, null],
        ["", "bytes=0-1", "GET", "", 416, "bytes */0"],
      ] as const) {
        yield* fs.writeFileString(filePath, "0123456789");
        const canonicalPath = yield* fs.realPath(filePath);
        const file = yield* openMediaFile(canonicalPath);
        if (!file) throw new Error("Expected an opened media file");
        yield* fs.writeFileString(filePath, contents);
        const response = HttpServerResponse.toWeb(
          yield* assetFileResponse(
            { path: canonicalPath, file, mimeType: "video/mp4" },
            range,
            undefined,
            method,
          ),
        );
        expect(response.status).toBe(status);
        expect(response.headers.get("content-range")).toBe(contentRange);
        if (status !== 416) {
          expect(response.headers.get("content-length")).toBe(
            String(method === "HEAD" ? contents.length : expected.length),
          );
        }
        expect(yield* Effect.promise(() => response.text())).toBe(expected);
      }
    }).pipe(Effect.provide(layerFileResponse)),
  );

  it.effect(
    "rejects unaddressable ranges before streaming and preserves small ranges on large files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-guarded-offset-limit-" });
        const filePath = path.join(directory, "clip.mp4");
        yield* fs.writeFileString(filePath, "0123456789");
        const canonicalPath = yield* fs.realPath(filePath);
        const unsafeOffset = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
        const size = unsafeOffset + 32n;
        for (const [range, status] of [
          [`bytes=${unsafeOffset}-${unsafeOffset}`, 416],
          [`bytes=0-${unsafeOffset}`, 416],
          ["bytes=-1", 416],
          [undefined, 413],
          ["bytes=0-1", 206],
        ] as const) {
          const file = yield* openMediaFile(canonicalPath);
          if (!file) throw new Error("Expected an opened media file");
          const info = yield* Effect.promise(() => file.handle.stat({ bigint: true }));
          info.size = size;
          const statSpy = vi.spyOn(file.handle, "stat").mockResolvedValue(info);
          yield* Effect.addFinalizer(() => Effect.sync(() => statSpy.mockRestore()));
          const response = HttpServerResponse.toWeb(
            yield* assetFileResponse({ path: canonicalPath, file, mimeType: "video/mp4" }, range),
          );
          expect(response.status).toBe(status);
          if (status === 416) {
            expect(response.headers.get("content-range")).toBe(`bytes */${size}`);
            expect(yield* Effect.promise(() => response.text())).toBe("");
          } else if (status === 206) {
            expect(response.headers.get("content-range")).toBe(`bytes 0-1/${size}`);
            expect(yield* Effect.promise(() => response.text())).toBe("01");
          } else {
            expect(yield* Effect.promise(() => response.text())).toBe(
              "File is too large to preview.",
            );
          }
        }
      }).pipe(Effect.provide(layerFileResponse)),
  );

  it.effect("keeps attachment media out of the cache once its signed URL expires", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-attachment-media-" });
      const filePath = path.join(directory, "audio.wav");
      yield* fs.writeFileString(filePath, "RIFF");
      const canonicalPath = yield* fs.realPath(filePath);
      const response = HttpServerResponse.toWeb(
        yield* assetFileResponse({ path: canonicalPath, mimeType: "audio/wav" }),
      );
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("accept-ranges")).toBe("bytes");
    }).pipe(Effect.provide(layerFileResponse)),
  );

  it.effect(
    "owns preview descriptors through the HTTP response and closes them on every exit",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-guarded-cleanup-" });
        const filePath = path.join(directory, "clip.css");
        const oversizedPath = path.join(directory, "oversized.html");
        const bytes = new Uint8Array(1024 * 1024).fill(42);
        yield* fs.writeFile(filePath, bytes);
        yield* fs.writeFile(oversizedPath, new Uint8Array(MCP_APP_MAX_HTML_BYTES + 128 * 1024 + 1));
        const canonicalPath = yield* fs.realPath(filePath);
        const canonicalOversized = yield* fs.realPath(oversizedPath);
        const opened = yield* Queue.unbounded<OpenMediaFile>();
        const closed = yield* Queue.unbounded<number | undefined>();
        const route = HttpRouter.add(
          "GET",
          "/preview/*",
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const oversized = request.url.endsWith("/oversized");
            const filePath = oversized ? canonicalOversized : canonicalPath;
            let file: OpenMediaFile | null = null;
            yield* Effect.addFinalizer(() => Queue.offer(closed, file?.handle.fd));
            file = yield* openMediaFile(filePath);
            if (!file) throw new Error("Expected an opened preview file");
            yield* Queue.offer(opened, file);
            return yield* assetFileResponse(
              { path: filePath, file, renderIntent: oversized ? "mcp-app" : "file-preview" },
              request.headers.range,
              undefined,
              request.method === "HEAD" ? "HEAD" : "GET",
            );
          }),
        ).pipe(Layer.provideMerge(layerFileResponse));
        const { handler, dispose } = HttpRouter.toWebHandler(route, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));
        for (const mode of ["full", "HEAD", "416", "413", "aborted"] as const) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const signal = yield* Effect.abortSignal;
              const response = yield* Effect.promise(() =>
                handler(
                  new Request(
                    `http://127.0.0.1/preview/${mode === "413" ? "oversized" : "clip.css"}`,
                    {
                      signal,
                      method: mode === "HEAD" ? "HEAD" : "GET",
                      headers: mode === "416" ? { range: `bytes=${bytes.length}-` } : {},
                    },
                  ),
                ),
              );
              const file = yield* Queue.take(opened);
              switch (mode) {
                case "HEAD":
                  expect(response.status).toBe(200);
                  expect(response.headers.get("content-length")).toBe(String(bytes.length));
                  expect(response.headers.get("content-range")).toBeNull();
                  expect(yield* Effect.promise(() => response.text())).toBe("");
                  break;
                case "416":
                case "413":
                  expect(response.status).toBe(Number(mode));
                  yield* Effect.promise(() => response.text());
                  break;
                case "aborted": {
                  const reader = response.body!.getReader();
                  const first = yield* Effect.promise(() => reader.read());
                  expect(file.handle.fd).toBeGreaterThanOrEqual(0);
                  expect(first.done).toBe(false);
                  expect(first.value!.byteLength).toBeLessThan(bytes.length);
                  break;
                }
                case "full":
                  expect(file.handle.fd).toBeGreaterThanOrEqual(0);
                  expect(yield* Effect.promise(() => response.arrayBuffer())).toEqual(bytes.buffer);
                  break;
              }
            }),
          );
          expect(yield* Queue.take(closed)).toBe(-1);
        }
      }).pipe(Effect.provide(layerFileResponse)),
  );

  it.effect("streams exactly the requested bytes and leaves full downloads intact", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-video-range-" });
      const file = path.join(directory, "clip.mp4");
      yield* fs.writeFileString(file, "0123456789");
      const asset = { path: file, mimeType: "video/mp4" };
      for (const [header, expected, contentRange] of [
        ["bytes=0-1", "01", "bytes 0-1/10"],
        ["bytes=4-", "456789", "bytes 4-9/10"],
        ["bytes=-3", "789", "bytes 7-9/10"],
        ["bytes=-999999999999999999999999", "0123456789", "bytes 0-9/10"],
        ["bytes=8-999999999999999999999999", "89", "bytes 8-9/10"],
      ] as const) {
        const response = HttpServerResponse.toWeb(yield* assetFileResponse(asset, header));
        expect(response.status).toBe(206);
        expect(response.headers.get("accept-ranges")).toBe("bytes");
        expect(response.headers.get("content-range")).toBe(contentRange);
        expect(response.headers.get("content-length")).toBe(String(expected.length));
        expect(yield* Effect.promise(() => response.text())).toBe(expected);
      }
      for (const header of [
        undefined,
        "items=0-1",
        "bytes=0-1,4-5",
        "bytes=8-2",
        "bytes=-",
        "bytes=bad",
      ]) {
        const response = HttpServerResponse.toWeb(yield* assetFileResponse(asset, header));
        expect(response.status).toBe(200);
        expect(yield* Effect.promise(() => response.text())).toBe("0123456789");
      }
      const conditional = HttpServerResponse.toWeb(
        yield* assetFileResponse(asset, "bytes=0-1", '"old-etag"'),
      );
      expect(conditional.status).toBe(200);
      expect(yield* Effect.promise(() => conditional.text())).toBe("0123456789");
      const uppercase = HttpServerResponse.toWeb(
        yield* assetFileResponse({ ...asset, mimeType: "Video/MP4" }, "bytes=0-1"),
      );
      expect(uppercase.status).toBe(206);
      expect(yield* Effect.promise(() => uppercase.text())).toBe("01");
      const image = HttpServerResponse.toWeb(
        yield* assetFileResponse({ path: file, mimeType: "image/png" }, "bytes=0-1"),
      );
      expect(image.status).toBe(206);
      expect(image.headers.get("accept-ranges")).toBe("bytes");
      expect(yield* Effect.promise(() => image.text())).toBe("01");
      for (const mimeType of ["text/plain", "text/csv", "application/octet-stream"]) {
        for (const [range, expected, status] of [
          ["bytes=2-5", "2345", 206],
          ["bytes=-3", "789", 206],
          ["bytes=10-", "", 416],
        ] as const) {
          const result = HttpServerResponse.toWeb(
            yield* assetFileResponse({ path: file, mimeType }, range),
          );
          expect(result.status).toBe(status);
          expect(yield* Effect.promise(() => result.text())).toBe(expected);
        }
      }
    }).pipe(Effect.provide(layerFileResponse)),
  );

  it.effect(
    "supports native audio header probes and seeking without changing explicit downloads",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-audio-range-" });
        const file = path.join(directory, "recording.wav");
        yield* fs.writeFileString(file, "0123456789");
        const asset = { path: file, mimeType: "audio/wav" };
        for (const [header, expected] of [
          ["bytes=0-1", "01"],
          ["bytes=5-", "56789"],
        ] as const) {
          const response = HttpServerResponse.toWeb(yield* assetFileResponse(asset, header));
          expect(response.status).toBe(206);
          expect(response.headers.get("content-type")).toBe("audio/wav");
          expect(response.headers.get("accept-ranges")).toBe("bytes");
          expect(response.headers.get("content-length")).toBe(String(expected.length));
          expect(yield* Effect.promise(() => response.text())).toBe(expected);
        }
        const download = HttpServerResponse.toWeb(
          yield* assetFileResponse({ ...asset, download: true, fileName: "recording.wav" }),
        );
        expect(download.status).toBe(200);
        expect(download.headers.get("content-disposition")).toContain("attachment;");
        expect(yield* Effect.promise(() => download.text())).toBe("0123456789");
      }).pipe(Effect.provide(layerFileResponse)),
  );

  it.effect("rejects ranges outside the file, including empty files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-video-range-" });
      const file = path.join(directory, "clip.mp4");
      yield* fs.writeFileString(file, "0123456789");
      for (const header of ["bytes=10-", "bytes=-0", "bytes=999999999999999999999999-"]) {
        const response = HttpServerResponse.toWeb(
          yield* assetFileResponse({ path: file, mimeType: "video/mp4" }, header),
        );
        expect(response.status).toBe(416);
        expect(response.headers.get("content-range")).toBe("bytes */10");
        expect(yield* Effect.promise(() => response.text())).toBe("");
      }
      yield* fs.writeFileString(file, "");
      const empty = HttpServerResponse.toWeb(
        yield* assetFileResponse({ path: file, mimeType: "video/mp4" }, "bytes=0-1"),
      );
      expect(empty.status).toBe(416);
      expect(empty.headers.get("content-range")).toBe("bytes */0");
    }).pipe(Effect.provide(layerFileResponse)),
  );
});

describe("assetResponseHeaders", () => {
  it("sandboxes SVG and other XML assets", () => {
    expect(assetResponseHeaders("/attachments/user-image.svg")).toMatchObject({
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "X-Content-Type-Options": "nosniff",
    });
    expect(assetResponseHeaders("/attachments/user-image.SVG")).toHaveProperty(
      "Content-Security-Policy",
    );
    for (const name of ["page.xhtml", "page.XHT", "feed.xml", "sheet.xsl", "feed.rss"]) {
      expect(assetResponseHeaders(`/workspace/${name}`)).toHaveProperty(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      );
    }
    expect(assetResponseHeaders("/workspace/photo.png")).not.toHaveProperty(
      "Content-Security-Policy",
    );
  });

  it("chooses the sandbox from the same type it serves", () => {
    for (const name of ["page.html", "page.HTM", "page.shtml"]) {
      expect(assetResponseHeaders(`/workspace/${name}`)).toMatchObject({
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "sandbox allow-scripts allow-forms allow-popups allow-downloads; media-src 'none'; form-action 'none'",
      });
    }
    expect(assetResponseHeaders("/workspace/page.xhtml")).toMatchObject({
      "Content-Type": "application/xhtml+xml",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
    expect(assetResponseHeaders("/workspace/report.docx")).toHaveProperty(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(assetResponseHeaders("/attachments/upload.bin")).toHaveProperty(
      "Content-Type",
      "application/octet-stream",
    );
  });
  it("serves inline attachment documents with their declared mime type", () => {
    expect(
      assetResponseHeaders("/attachments/upload.bin", { mimeType: "application/pdf" }),
    ).toMatchObject({
      "Content-Type": "application/pdf",
    });
    expect(
      assetResponseHeaders("/attachments/upload.bin", { mimeType: "text/html" }),
    ).toMatchObject({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "sandbox allow-scripts allow-forms allow-popups allow-downloads; media-src 'none'; form-action 'none'",
    });
  });

  it("downloads uploaded documents without executing their content", () => {
    expect(assetResponseHeaders("/attachments/upload.html", { download: true })).toMatchObject({
      "Content-Disposition": "attachment",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type": "application/octet-stream",
    });
  });

  it("serves the real filename and mime type when the claims carry them", () => {
    expect(
      assetResponseHeaders("/attachments/thread-1-abc-pdf.pdf", {
        download: true,
        fileName: "Q3 report.pdf",
        mimeType: "application/pdf",
      }),
    ).toMatchObject({
      "Content-Disposition": 'attachment; filename="Q3 report.pdf"',
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type": "application/pdf",
    });
  });

  it("keeps renderable mime types as octet-stream downloads", () => {
    for (const mimeType of [
      "text/html",
      "text/xml",
      "image/svg+xml",
      "application/xhtml+xml",
      "application/rss+xml",
      "APPLICATION/XML",
      "IMAGE/SVG+XML",
      "application/xml-dtd",
      "application/xml-external-parsed-entity",
      "not a mime",
    ]) {
      expect(
        assetResponseHeaders("/attachments/upload.bin", { download: true, mimeType }),
      ).toHaveProperty("Content-Type", "application/octet-stream");
    }
  });
});

describe("downloadContentDisposition", () => {
  it("quotes plain names and strips quotes and control characters", () => {
    expect(downloadContentDisposition("report.pdf")).toBe('attachment; filename="report.pdf"');
    expect(downloadContentDisposition('we"ird\n.pdf')).toBe('attachment; filename="we_ird_.pdf"');
  });

  it("adds an RFC 5987 encoded name for non-ASCII filenames", () => {
    expect(downloadContentDisposition("répört.pdf")).toBe(
      `attachment; filename="r_p_rt.pdf"; filename*=UTF-8''r%C3%A9p%C3%B6rt.pdf`,
    );
    expect(downloadContentDisposition("résumé'(*).pdf")).toBe(
      `attachment; filename="r_sum_'(*).pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%27%28%2A%29.pdf`,
    );
  });

  it("does not throw on unpaired surrogates in the filename", () => {
    expect(downloadContentDisposition("bad\ud800name.pdf")).toBe(
      `attachment; filename="bad_name.pdf"; filename*=UTF-8''bad%EF%BF%BDname.pdf`,
    );
  });
});

describe("layerCockpitFocusRoute Hyprland focus guard", () => {
  it.effect(
    "completes POST /api/cockpit/focus cleanly with opt-in Hyprland focus unset or invalid window class",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const bridge = yield* ClaudeVilleBridge.make({ pushEnabled: false }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unexpected outbound HTTP call")),
          ),
        );
        const uiCommands = yield* CockpitUiCommandHub.make;
        const fs = yield* FileSystem.FileSystem;
        const token = (yield* fs.readFileString(bridge.tokenPath)).trim();

        const routeLayer = ServerHttp.layerCockpitFocusRoute.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerConfig.ServerConfig, { ...config, port: 3873 }),
              Layer.succeed(ClaudeVilleBridge.ClaudeVilleBridge, bridge),
              Layer.succeed(CockpitUiCommandHub.CockpitUiCommandHub, uiCommands),
              Layer.mock(LocalAuth.LocalAuth)({ verifyOwnerToken: () => Effect.succeed(false) }),
              Layer.mock(ProjectionStoreV2)({}),
            ),
          ),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routeLayer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        // Invalid window class fails validation before any hyprctl execFile call.
        expect(HyprlandFocus.validateHyprlandWindowClass("bad class;rm")).toBeNull();

        const noWindowResponse = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${ServerHttp.COCKPIT_FOCUS_PATH}`, {
              method: "POST",
              headers: {
                host: "127.0.0.1:3873",
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ threadId: "thread-hypr-none" }),
            }),
          ),
        );
        expect(noWindowResponse.status).toBe(202);
        expect(yield* Effect.promise(() => noWindowResponse.json())).toEqual({
          ok: true,
          delivered: false,
        });

        // With an active subscriber, POST /api/cockpit/focus returns 200 and keeps Hyprland focus a no-op when opt-in is unset.
        const received = yield* Queue.unbounded<unknown>();
        const subFiber = yield* uiCommands.subscribe({ windowId: "win-hypr" }).pipe(
          Stream.runForEach((cmd) => Queue.offer(received, cmd)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        const deliveredResponse = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${ServerHttp.COCKPIT_FOCUS_PATH}`, {
              method: "POST",
              headers: {
                host: "127.0.0.1:3873",
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ threadId: "thread-hypr-live" }),
            }),
          ),
        );
        expect(deliveredResponse.status).toBe(200);
        expect(yield* Effect.promise(() => deliveredResponse.json())).toEqual({
          ok: true,
          delivered: true,
        });
        yield* Fiber.interrupt(subFiber);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.Environment, {}),
            configTest("hobotnica-http-focus-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );
});

describe("layerClaudeVillePortraitRoutes", () => {
  it.live(
    "enforces LoopbackGuard and LocalAuth on /api/claudeville/status and /api/claudeville/portrait, proxies allowlisted PNGs with ETag/304, and maps 404/503",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const portConfig = { ...config, port: 3873 };
        const validPng = new Uint8Array([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
        ]);
        const upstreamUrls: Array<URL> = [];
        let upstreamPortraitMode: "ok" | "not_found" | "unreachable" = "ok";

        const mockHttpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            const url = new URL(request.url);
            upstreamUrls.push(url);
            if (url.pathname === "/api/portrait/status") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ available: true, assetVersion: "v42" }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (url.pathname === "/api/portrait") {
              if (upstreamPortraitMode === "not_found") {
                return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
              }
              if (upstreamPortraitMode === "unreachable") {
                return HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }));
              }
              return HttpClientResponse.fromWeb(
                request,
                new Response(validPng, {
                  status: 200,
                  headers: {
                    "content-type": "image/png",
                    etag: '"portrait-v42-claude-32"',
                    "x-claudeville-sprite-id": "claude-sonnet-32",
                    "x-claudeville-asset-version": "v42",
                  },
                }),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
          }),
        );

        const bridge = yield* ClaudeVilleBridge.make({ pushEnabled: false }).pipe(
          Effect.provideService(HttpClient.HttpClient, mockHttpClient),
        );
        const fs = yield* FileSystem.FileSystem;
        const bridgeToken = (yield* fs.readFileString(bridge.tokenPath)).trim();

        const layerConfig = Layer.succeed(ServerConfig.ServerConfig, portConfig);
        const layerSecrets = ServerSecretStore.layer.pipe(Layer.provideMerge(layerConfig));
        const layerAuth = LocalAuth.layer.pipe(Layer.provideMerge(layerSecrets));
        const authServices = yield* Layer.build(layerAuth);
        const localAuth = Context.get(authServices, LocalAuth.LocalAuth);
        const ownerToken = yield* LocalAuth.readOwnerToken().pipe(Effect.provide(layerSecrets));
        const descriptor = yield* localAuth.getDescriptor();
        const session = yield* localAuth.createSession();
        const revokedSession = yield* localAuth.createSession();
        yield* localAuth.revokeSessionToken(revokedSession.sessionToken);

        const routeLayer = ServerHttp.layerClaudeVillePortraitRoutes.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerConfig,
              Layer.succeed(ClaudeVilleBridge.ClaudeVilleBridge, bridge),
              Layer.succeed(LocalAuth.LocalAuth, localAuth),
            ),
          ),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routeLayer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        const cookieHeader = `${descriptor.sessionCookieName}=${session.sessionToken}`;
        const revokedCookieHeader = `${descriptor.sessionCookieName}=${revokedSession.sessionToken}`;

        for (const path of [
          ServerHttp.CLAUDEVILLE_STATUS_PATH,
          `${ServerHttp.CLAUDEVILLE_PORTRAIT_PATH}?provider=claude`,
        ]) {
          // 1. Non-loopback Host -> 421
          const badHost = yield* Effect.promise(() =>
            handler(
              new Request(`http://evil.example${path}`, {
                headers: { host: "evil.example:3873", cookie: cookieHeader },
              }),
            ),
          );
          expect(badHost.status).toBe(421);

          // 2. Foreign / null Origin -> 403
          for (const badOriginValue of ["https://evil.example", "null"]) {
            const badOrigin = yield* Effect.promise(() =>
              handler(
                new Request(`http://127.0.0.1:3873${path}`, {
                  headers: {
                    host: "127.0.0.1:3873",
                    origin: badOriginValue,
                    cookie: cookieHeader,
                  },
                }),
              ),
            );
            expect(badOrigin.status).toBe(403);
          }

          // 3. Unauthenticated, revoked cookie, MCP/invalid bearer, and bridge token -> 401
          for (const headers of [
            { host: "127.0.0.1:3873" },
            { host: "127.0.0.1:3873", cookie: revokedCookieHeader },
            { host: "127.0.0.1:3873", authorization: "Bearer mcp-subagent-token" },
            { host: "127.0.0.1:3873", authorization: `Bearer ${bridgeToken}` },
          ]) {
            const unauth = yield* Effect.promise(() =>
              handler(new Request(`http://127.0.0.1:3873${path}`, { headers })),
            );
            expect(unauth.status).toBe(401);
            expect(unauth.headers.get("cache-control")).toBe("private, no-store");
            expect(unauth.headers.get("x-content-type-options")).toBe("nosniff");
          }
        }
        expect(upstreamUrls.length).toBe(0);

        // 4. Authenticated browser cookie GET /api/claudeville/status -> 200 JSON + no-store
        const statusRes = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${ServerHttp.CLAUDEVILLE_STATUS_PATH}`, {
              headers: { host: "127.0.0.1:3873", cookie: cookieHeader },
            }),
          ),
        );
        expect(statusRes.status).toBe(200);
        expect(statusRes.headers.get("cache-control")).toBe("private, no-store");
        expect(statusRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(yield* Effect.promise(() => statusRes.json())).toEqual({
          available: true,
          assetVersion: "v42",
          bridgeConfigured: false,
        });
        expect(upstreamUrls.length).toBe(1);

        // Cached status hits TTL (0 new upstream calls); ?force=1 bypasses TTL immediately.
        const cachedStatusRes = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${ServerHttp.CLAUDEVILLE_STATUS_PATH}`, {
              headers: { host: "127.0.0.1:3873", cookie: cookieHeader },
            }),
          ),
        );
        expect(cachedStatusRes.status).toBe(200);
        expect(upstreamUrls.length).toBe(1);

        const forcedStatusRes = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${ServerHttp.CLAUDEVILLE_STATUS_PATH}?force=1`, {
              headers: { host: "127.0.0.1:3873", cookie: cookieHeader },
            }),
          ),
        );
        expect(forcedStatusRes.status).toBe(200);
        expect(upstreamUrls.length).toBe(2);

        // 5. Authenticated owner bearer GET /api/claudeville/portrait -> 200 image/png with allowlisted params only
        const portraitRes = yield* Effect.promise(() =>
          handler(
            new Request(
              `http://127.0.0.1:3873${ServerHttp.CLAUDEVILLE_PORTRAIT_PATH}?provider=claudeAgent&model=claude-sonnet-4-5&effort=high&size=32&mood=reviewing&ignored=secret`,
              {
                headers: {
                  host: "127.0.0.1:3873",
                  authorization: `Bearer ${ownerToken}`,
                },
              },
            ),
          ),
        );
        expect(portraitRes.status).toBe(200);
        expect(portraitRes.headers.get("content-type")).toBe("image/png");
        expect(portraitRes.headers.get("cache-control")).toBe("private, no-cache");
        expect(portraitRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(portraitRes.headers.get("etag")).toBe('"portrait-v42-claude-32"');
        expect(portraitRes.headers.get("x-claudeville-sprite-id")).toBe("claude-sonnet-32");
        expect(portraitRes.headers.get("x-claudeville-asset-version")).toBe("v42");
        expect(new Uint8Array(yield* Effect.promise(() => portraitRes.arrayBuffer()))).toEqual(
          validPng,
        );
        const lastUpstream = upstreamUrls.at(-1)!;
        expect(lastUpstream.searchParams.get("provider")).toBe("claude");
        expect(lastUpstream.searchParams.get("size")).toBe("32");
        expect(lastUpstream.searchParams.get("ignored")).toBeNull();
        expect(lastUpstream.searchParams.get("mood")).toBe("reviewing");

        // 6. If-None-Match -> 304 Not Modified (both exact and weak ETag match)
        for (const ifNoneMatch of ['"portrait-v42-claude-32"', 'W/"portrait-v42-claude-32"']) {
          const notModified = yield* Effect.promise(() =>
            handler(
              new Request(
                `http://127.0.0.1:3873${ServerHttp.CLAUDEVILLE_PORTRAIT_PATH}?provider=claudeAgent&model=claude-sonnet-4-5&effort=high&size=32&mood=reviewing`,
                {
                  headers: {
                    host: "127.0.0.1:3873",
                    cookie: cookieHeader,
                    "if-none-match": ifNoneMatch,
                  },
                },
              ),
            ),
          );
          expect(notModified.status).toBe(304);
          expect(notModified.headers.get("etag")).toBe('"portrait-v42-claude-32"');
          expect(yield* Effect.promise(() => notModified.text())).toBe("");
        }

        const unknownMood = yield* Effect.promise(() =>
          handler(
            new Request(
              `http://127.0.0.1:3873${ServerHttp.CLAUDEVILLE_PORTRAIT_PATH}?provider=claudeAgent&size=32&mood=other`,
              { headers: { host: "127.0.0.1:3873", authorization: `Bearer ${ownerToken}` } },
            ),
          ),
        );
        expect(unknownMood.status).toBe(200);
        expect(upstreamUrls.at(-1)?.searchParams.get("mood")).toBeNull();

        // 7. Control chars in query -> 404 without upstream fetch; upstream 404 -> 404; upstream 503 -> 503
        const upstreamCountBeforeInvalid = upstreamUrls.length;
        const badQuery = yield* Effect.promise(() =>
          handler(
            new Request(
              `http://127.0.0.1:3873${ServerHttp.CLAUDEVILLE_PORTRAIT_PATH}?model=bad%00val`,
              { headers: { host: "127.0.0.1:3873", cookie: cookieHeader } },
            ),
          ),
        );
        expect(badQuery.status).toBe(404);
        expect(badQuery.headers.get("cache-control")).toBe("private, no-store");
        expect(upstreamUrls.length).toBe(upstreamCountBeforeInvalid);

        upstreamPortraitMode = "not_found";
        const notFoundRes = yield* Effect.promise(() =>
          handler(
            new Request(
              `http://127.0.0.1:3873${ServerHttp.CLAUDEVILLE_PORTRAIT_PATH}?provider=codex&agentId=missing`,
              { headers: { host: "127.0.0.1:3873", cookie: cookieHeader } },
            ),
          ),
        );
        expect(notFoundRes.status).toBe(404);
        expect(notFoundRes.headers.get("cache-control")).toBe("private, no-store");

        upstreamPortraitMode = "unreachable";
        const unreachableRes = yield* Effect.promise(() =>
          handler(
            new Request(
              `http://127.0.0.1:3873${ServerHttp.CLAUDEVILLE_PORTRAIT_PATH}?provider=codex&agentId=down`,
              { headers: { host: "127.0.0.1:3873", cookie: cookieHeader } },
            ),
          ),
        );
        expect(unreachableRes.status).toBe(503);
        expect(unreachableRes.headers.get("cache-control")).toBe("private, no-store");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configTest("hobotnica-http-portrait-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );

  it.live(
    "resolves authoritative nativeSessionId, chiefOfStaffScope, and project slug from ProjectionStore/ProjectStore, blocks spoofing and path leaks, and isolates cache keys",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const portConfig = { ...config, port: 3873 };
        const pngHeader = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        const upstreamUrls: Array<URL> = [];

        const mockHttpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            const url = new URL(request.url);
            upstreamUrls.push(url);
            if (url.pathname === "/api/portrait") {
              const scope = url.searchParams.get("chiefOfStaffScope") ?? "none";
              const proj = url.searchParams.get("project") ?? "none";
              const nativeId = url.searchParams.get("nativeSessionId") ?? "none";
              return HttpClientResponse.fromWeb(
                request,
                new Response(new Uint8Array([...pngHeader, upstreamUrls.length]), {
                  status: 200,
                  headers: {
                    "content-type": "image/png",
                    etag: `"etag-${scope}-${proj}-${nativeId}"`,
                    "x-claudeville-sprite-id": `${scope}:${proj}:${nativeId}`,
                    "x-claudeville-asset-version": "v99",
                    "x-claudeville-identity": "matched",
                  },
                }),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
          }),
        );

        const bridge = yield* ClaudeVilleBridge.make({ pushEnabled: false }).pipe(
          Effect.provideService(HttpClient.HttpClient, mockHttpClient),
        );
        const layerConfig = Layer.succeed(ServerConfig.ServerConfig, portConfig);
        const layerSecrets = ServerSecretStore.layer.pipe(Layer.provideMerge(layerConfig));
        const layerAuth = LocalAuth.layer.pipe(Layer.provideMerge(layerSecrets));
        const authServices = yield* Layer.build(layerAuth);
        const localAuth = Context.get(authServices, LocalAuth.LocalAuth);
        const ownerToken = yield* LocalAuth.readOwnerToken().pipe(Effect.provide(layerSecrets));

        const now = DateTime.makeUnsafe("2026-12-31T10:00:00.000Z");
        const agyDriver = ProviderDriverKind.make("antigravity");
        const agyInstance = ProviderInstanceId.make("antigravity");
        const hqProjectId = ProjectId.make("proj-hq");
        const cvProjectId = ProjectId.make("proj-cv");
        const rogerId = ThreadId.make("thread-roger");
        const cosCvId = ThreadId.make("thread-cos-cv");
        const regularId = ThreadId.make("thread-regular");
        const deletedCosId = ThreadId.make("thread-deleted-cos");
        const appChildId = ThreadId.make("thread-app-child");
        const nullNativeId = ThreadId.make("thread-null-native");
        const findErrorThreadId = ThreadId.make("thread-find-error");
        const ctxErrorThreadId = ThreadId.make("thread-ctx-error");

        const rogerPtId = ProviderThreadId.make("provider-thread:provider:antigravity:roger");
        const cosCvPtId = ProviderThreadId.make("provider-thread:provider:antigravity:cos-cv");
        const regularPtId = ProviderThreadId.make("provider-thread:provider:antigravity:regular");
        const childPtId = ProviderThreadId.make("provider-thread:provider:antigravity:child");
        const nullNativePtId = ProviderThreadId.make(
          "provider-thread:provider:antigravity:null-native",
        );
        const appChildSubagentId = NodeId.make("sub-app-2");

        let regularScope: "global" | "project" | undefined = undefined;
        let regularProjectId: ProjectId = hqProjectId;

        const agyModelSelection = { instanceId: agyInstance, model: "gemini-4-neon" };

        const storedThreads = () =>
          new Map([
            [
              rogerId,
              threadFixture({
                id: rogerId,
                projectId: hqProjectId,
                title: "ROGER",
                chiefOfStaffScope: "global",
                modelSelection: agyModelSelection,
                providerInstanceId: agyInstance,
                activeProviderThreadId: rogerPtId,
                createdAt: now,
              }),
            ],
            [
              cosCvId,
              threadFixture({
                id: cosCvId,
                projectId: cvProjectId,
                title: "CoS-CLAUDEVILLE",
                chiefOfStaffScope: "project",
                modelSelection: agyModelSelection,
                providerInstanceId: agyInstance,
                activeProviderThreadId: cosCvPtId,
                createdAt: now,
              }),
            ],
            [
              regularId,
              threadFixture({
                id: regularId,
                projectId: regularProjectId,
                title: "Regular Thread",
                ...(regularScope === undefined ? {} : { chiefOfStaffScope: regularScope }),
                modelSelection: agyModelSelection,
                providerInstanceId: agyInstance,
                activeProviderThreadId: regularPtId,
                createdAt: now,
              }),
            ],
            [
              deletedCosId,
              threadFixture({
                id: deletedCosId,
                projectId: hqProjectId,
                title: "Deleted CoS",
                chiefOfStaffScope: "global",
                modelSelection: agyModelSelection,
                providerInstanceId: agyInstance,
                activeProviderThreadId: null,
                deletedAt: now,
                createdAt: now,
              }),
            ],
            [
              appChildId,
              threadFixture({
                id: appChildId,
                projectId: cvProjectId,
                title: "Delegated Worker",
                modelSelection: agyModelSelection,
                providerInstanceId: agyInstance,
                activeProviderThreadId: childPtId,
                lineage: {
                  parentThreadId: rogerId,
                  relationshipToParent: "subagent",
                  rootThreadId: rogerId,
                },
                createdAt: now,
              }),
            ],
            [
              nullNativeId,
              threadFixture({
                id: nullNativeId,
                projectId: hqProjectId,
                title: "Null Native Ref",
                chiefOfStaffScope: "project",
                modelSelection: agyModelSelection,
                providerInstanceId: agyInstance,
                activeProviderThreadId: null,
                createdAt: now,
              }),
            ],
            [
              ctxErrorThreadId,
              threadFixture({
                id: ctxErrorThreadId,
                projectId: cvProjectId,
                title: "Context Error CoS",
                chiefOfStaffScope: "project",
                modelSelection: agyModelSelection,
                providerInstanceId: agyInstance,
                activeProviderThreadId: cosCvPtId,
                createdAt: now,
              }),
            ],
          ]);

        const providerThreadsByThreadId = new Map([
          [
            rogerId,
            [
              providerThreadFixture({
                id: rogerPtId,
                driver: agyDriver,
                providerInstanceId: agyInstance,
                providerSessionId: ProviderSessionId.make("ps-roger"),
                appThreadId: rogerId,
                nativeThreadRef: {
                  driver: agyDriver,
                  nativeId: "uuid-roger-antigravity",
                  strength: "strong",
                },
                status: "idle",
                createdAt: now,
              }),
            ],
          ],
          [
            cosCvId,
            [
              providerThreadFixture({
                id: cosCvPtId,
                driver: agyDriver,
                providerInstanceId: agyInstance,
                providerSessionId: ProviderSessionId.make("ps-cos-cv"),
                appThreadId: cosCvId,
                nativeThreadRef: {
                  driver: agyDriver,
                  nativeId: "uuid-cos-cv-antigravity",
                  strength: "strong",
                },
                status: "idle",
                createdAt: now,
              }),
            ],
          ],
          [
            regularId,
            [
              providerThreadFixture({
                id: regularPtId,
                driver: agyDriver,
                providerInstanceId: agyInstance,
                providerSessionId: ProviderSessionId.make("ps-regular"),
                appThreadId: regularId,
                nativeThreadRef: null,
                status: "idle",
                createdAt: now,
              }),
            ],
          ],
          [
            appChildId,
            [
              providerThreadFixture({
                id: childPtId,
                driver: agyDriver,
                providerInstanceId: agyInstance,
                providerSessionId: ProviderSessionId.make("ps-child"),
                appThreadId: appChildId,
                nativeThreadRef: {
                  driver: agyDriver,
                  nativeId: "uuid-app-child-antigravity",
                  strength: "strong",
                },
                status: "idle",
                createdAt: now,
              }),
            ],
          ],
          [
            nullNativeId,
            [
              providerThreadFixture({
                id: nullNativePtId,
                driver: agyDriver,
                providerInstanceId: agyInstance,
                providerSessionId: ProviderSessionId.make("ps-null-native"),
                appThreadId: nullNativeId,
                nativeThreadRef: {
                  driver: agyDriver,
                  nativeId: null,
                  strength: "weak",
                },
                status: "idle",
                createdAt: now,
              }),
            ],
          ],
        ]);

        const projectShells = new Map([
          [
            hqProjectId,
            {
              id: hqProjectId,
              title: "hq",
              workspaceRoot: "/home/user/git/hq",
              defaultModelSelection: null,
              scripts: [],
              createdAt: DateTime.formatIso(now),
              updatedAt: DateTime.formatIso(now),
            },
          ],
          [
            cvProjectId,
            {
              id: cvProjectId,
              title: "ClaudeVille",
              workspaceRoot: "/home/user/git/claude-ville",
              defaultModelSelection: null,
              scripts: [],
              createdAt: DateTime.formatIso(now),
              updatedAt: DateTime.formatIso(now),
            },
          ],
        ]);

        const routeLayer = ServerHttp.layerClaudeVillePortraitRoutes.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerConfig,
              Layer.succeed(ClaudeVilleBridge.ClaudeVilleBridge, bridge),
              Layer.succeed(LocalAuth.LocalAuth, localAuth),
              Layer.mock(ProjectionStoreV2)({
                findThread: (id) =>
                  id === findErrorThreadId
                    ? Effect.fail(new ProjectionStoreReadError({ threadId: id }))
                    : Effect.sync(() => storedThreads().get(id) ?? null),
                findDelegatedTaskByChildThread: (childId) =>
                  Effect.sync(() => {
                    if (childId !== appChildId) return null;
                    const childThread = storedThreads().get(appChildId)!;
                    return {
                      subagent: subagentFixture({
                        id: appChildSubagentId,
                        threadId: rogerId,
                        runId: RunId.make("run-parent"),
                        parentNodeId: NodeId.make("node-parent"),
                        origin: "app_owned",
                        createdBy: "agent",
                        driver: agyDriver,
                        providerInstanceId: agyInstance,
                        childThreadId: appChildId,
                        prompt: "Delegate task",
                        status: "running",
                        updatedAt: now,
                      }),
                      childThread,
                      toolCallCount: 0,
                      tokenUsage: null,
                      lastActivityAtMs: DateTime.toEpochMillis(now),
                    };
                  }),
                getThreadProviderContext: (id) =>
                  id === ctxErrorThreadId
                    ? Effect.fail(new ProjectionStoreReadError({ threadId: id }))
                    : Effect.sync(() => ({
                        thread: storedThreads().get(id)!,
                        providerSessions: [],
                        providerThreads: providerThreadsByThreadId.get(id) ?? [],
                      })),
              }),
              Layer.mock(ProjectStoreV2)({
                getShell: (id) => Effect.sync(() => Option.fromNullishOr(projectShells.get(id))),
              }),
            ),
          ),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routeLayer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        const getPortrait = (query: string) =>
          Effect.promise(() =>
            handler(
              new Request(`http://127.0.0.1:3873${ServerHttp.CLAUDEVILLE_PORTRAIT_PATH}?${query}`, {
                headers: {
                  host: "127.0.0.1:3873",
                  authorization: `Bearer ${ownerToken}`,
                },
              }),
            ),
          );

        // 1. Idle Global CoS resolves authoritative chiefOfStaffScope, project slug, and native UUID
        // even when the client omits them (or sends an internal provider-thread id).
        const rogerRes = yield* getPortrait(
          `provider=antigravity&model=gemini-4-neon&threadId=${rogerId}&nativeSessionId=${encodeURIComponent(rogerPtId)}&size=32`,
        );
        expect(rogerRes.status).toBe(200);
        expect(upstreamUrls.at(-1)?.searchParams.get("chiefOfStaffScope")).toBe("global");
        expect(upstreamUrls.at(-1)?.searchParams.get("project")).toBe("hq");
        expect(upstreamUrls.at(-1)?.searchParams.get("nativeSessionId")).toBe(
          "uuid-roger-antigravity",
        );

        // 2. Repo-specific Project CoS resolves project=claude-ville and chiefOfStaffScope=project.
        const cosCvRes = yield* getPortrait(
          `provider=antigravity&model=gemini-4-neon&threadId=${cosCvId}&size=64`,
        );
        expect(cosCvRes.status).toBe(200);
        expect(upstreamUrls.at(-1)?.searchParams.get("chiefOfStaffScope")).toBe("project");
        expect(upstreamUrls.at(-1)?.searchParams.get("project")).toBe("claude-ville");
        expect(upstreamUrls.at(-1)?.searchParams.get("nativeSessionId")).toBe(
          "uuid-cos-cv-antigravity",
        );

        // 3. Anti-spoofing: client cannot elevate a regular thread to Global CoS, spoof another
        // project, or inject a fake nativeSessionId when threadId resolves locally.
        const spoofRes = yield* getPortrait(
          `provider=antigravity&model=gemini-4-neon&threadId=${regularId}&chiefOfStaffScope=global&project=claude-ville&nativeSessionId=stolen-uuid&size=32`,
        );
        expect(spoofRes.status).toBe(200);
        expect(spoofRes.headers.get("x-claudeville-sprite-id")).toBe("none:hq:none");
        expect(upstreamUrls.at(-1)?.searchParams.get("chiefOfStaffScope")).toBeNull();
        expect(upstreamUrls.at(-1)?.searchParams.get("project")).toBe("hq");
        expect(upstreamUrls.at(-1)?.searchParams.get("nativeSessionId")).toBeNull();

        // 4. Promoting & moving regularId immediately misses the 60s portraitCache via distinct query keys.
        const hitsBeforePromote = upstreamUrls.length;
        regularScope = "project";
        regularProjectId = cvProjectId;
        const promotedRes = yield* getPortrait(
          `provider=antigravity&model=gemini-4-neon&threadId=${regularId}&size=32`,
        );
        expect(promotedRes.status).toBe(200);
        expect(upstreamUrls.length).toBe(hitsBeforePromote + 1);
        expect(promotedRes.headers.get("x-claudeville-sprite-id")).toBe(
          "project:claude-ville:none",
        );

        // 5. Deleted CoS thread strips chiefOfStaffScope.
        const deletedRes = yield* getPortrait(
          `provider=antigravity&threadId=${deletedCosId}&chiefOfStaffScope=global&size=32`,
        );
        expect(deletedRes.status).toBe(200);
        expect(upstreamUrls.at(-1)?.searchParams.get("chiefOfStaffScope")).toBeNull();

        // 6. Provider-native subagent under Global CoS ROGER must NOT inherit ROGER's CoS scope
        // or ROGER's nativeSessionId; keeps subagent's own nativeSessionId and resolves project.
        const nativeSubRes = yield* getPortrait(
          `provider=antigravity&threadId=${rogerId}&subagentId=sub-native-1&chiefOfStaffScope=global&nativeSessionId=uuid-subagent-1&size=32`,
        );
        expect(nativeSubRes.status).toBe(200);
        expect(upstreamUrls.at(-1)?.searchParams.get("chiefOfStaffScope")).toBeNull();
        expect(upstreamUrls.at(-1)?.searchParams.get("nativeSessionId")).toBe("uuid-subagent-1");
        expect(upstreamUrls.at(-1)?.searchParams.get("project")).toBe("hq");

        // 7a. App-owned child subagent matching its delegated task resolves child's own
        // nativeSessionId & project, and strips CoS scope.
        const appSubRes = yield* getPortrait(
          `provider=antigravity&threadId=${appChildId}&subagentId=${appChildSubagentId}&chiefOfStaffScope=project&size=32`,
        );
        expect(appSubRes.status).toBe(200);
        expect(upstreamUrls.at(-1)?.searchParams.get("chiefOfStaffScope")).toBeNull();
        expect(upstreamUrls.at(-1)?.searchParams.get("nativeSessionId")).toBe(
          "uuid-app-child-antigravity",
        );
        expect(upstreamUrls.at(-1)?.searchParams.get("project")).toBe("claude-ville");

        // 7b. Nested provider-native subagent owned by that delegated child thread must NOT
        // receive the delegate child's nativeSessionId (keeps its own when provided, omits when absent).
        const nestedNativeWithIdRes = yield* getPortrait(
          `provider=antigravity&threadId=${appChildId}&subagentId=sub-nested-native-1&nativeSessionId=uuid-nested-native&size=32`,
        );
        expect(nestedNativeWithIdRes.status).toBe(200);
        expect(upstreamUrls.at(-1)?.searchParams.get("chiefOfStaffScope")).toBeNull();
        expect(upstreamUrls.at(-1)?.searchParams.get("nativeSessionId")).toBe("uuid-nested-native");
        expect(upstreamUrls.at(-1)?.searchParams.get("project")).toBe("claude-ville");

        const nestedNativeNoIdRes = yield* getPortrait(
          `provider=antigravity&threadId=${appChildId}&subagentId=sub-nested-native-2&size=32`,
        );
        expect(nestedNativeNoIdRes.status).toBe(200);
        expect(upstreamUrls.at(-1)?.searchParams.get("chiefOfStaffScope")).toBeNull();
        expect(upstreamUrls.at(-1)?.searchParams.get("nativeSessionId")).toBeNull();
        expect(upstreamUrls.at(-1)?.searchParams.get("project")).toBe("claude-ville");

        // 7c. Thread with activeProviderThreadId=null and stored providerThread nativeId=null
        // succeeds cleanly without throwing a defect.
        const nullNativeRes = yield* getPortrait(
          `provider=antigravity&threadId=${nullNativeId}&size=32`,
        );
        expect(nullNativeRes.status).toBe(200);
        expect(upstreamUrls.at(-1)?.searchParams.get("chiefOfStaffScope")).toBe("project");
        expect(upstreamUrls.at(-1)?.searchParams.get("project")).toBe("hq");
        expect(upstreamUrls.at(-1)?.searchParams.get("nativeSessionId")).toBeNull();

        // 8. Without threadId, host paths/traversal in project and invalid scopes are dropped;
        // control chars in chiefOfStaffScope/project/mood return 404 with zero upstream fetch.
        const pathLeakRes = yield* getPortrait(
          "provider=antigravity&chiefOfStaffScope=admin&project=%2Fhome%2Fuser%2Fgit%2Fhq&size=32",
        );
        expect(pathLeakRes.status).toBe(200);
        expect(upstreamUrls.at(-1)?.searchParams.get("chiefOfStaffScope")).toBeNull();
        expect(upstreamUrls.at(-1)?.searchParams.get("project")).toBeNull();

        // 9. Store lookup errors fail closed rather than trusting client-supplied role/project/session hints.
        const findErrRes = yield* getPortrait(
          `provider=antigravity&threadId=${findErrorThreadId}&chiefOfStaffScope=global&project=hq&nativeSessionId=spoof-1&size=32`,
        );
        expect(findErrRes.status).toBe(200);
        expect(upstreamUrls.at(-1)?.searchParams.get("chiefOfStaffScope")).toBeNull();
        expect(upstreamUrls.at(-1)?.searchParams.get("project")).toBeNull();
        expect(upstreamUrls.at(-1)?.searchParams.get("nativeSessionId")).toBeNull();

        const ctxErrRes = yield* getPortrait(
          `provider=antigravity&threadId=${ctxErrorThreadId}&nativeSessionId=spoof-2&size=32`,
        );
        expect(ctxErrRes.status).toBe(200);
        expect(upstreamUrls.at(-1)?.searchParams.get("chiefOfStaffScope")).toBe("project");
        expect(upstreamUrls.at(-1)?.searchParams.get("project")).toBe("claude-ville");
        expect(upstreamUrls.at(-1)?.searchParams.get("nativeSessionId")).toBeNull();

        const hitsBeforeCtrl = upstreamUrls.length;
        for (const bad of ["chiefOfStaffScope=global%00", "project=hq%0aevil", "mood=working%0d"]) {
          const ctrlRes = yield* getPortrait(bad);
          expect(ctrlRes.status).toBe(404);
          expect(ctrlRes.headers.get("cache-control")).toBe("private, no-store");
        }
        expect(upstreamUrls.length).toBe(hitsBeforeCtrl);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configTest("hobotnica-http-portrait-auth-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );
});
