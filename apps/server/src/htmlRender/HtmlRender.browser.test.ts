import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@hobotnica/contracts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import {
  clampHtmlRenderHeight,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_MAX_FIT_HEIGHT,
  type HtmlRenderReference,
} from "@hobotnica/shared/htmlRender";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as NodeDgram from "node:dgram";
import type * as NodeDns from "node:dns";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeURL from "node:url";
import { vi } from "vite-plus/test";

import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import * as ServerSettings from "../serverSettings.ts";
import { MISSING_TEST_BROWSER, testBrowserExecutable } from "../testUtils/testBrowser.ts";
import {
  BrowserLauncher,
  type HeadlessBrowser,
  launchBrowser,
  type LaunchBrowser,
} from "./headlessChrome.ts";
import * as HtmlRender from "./HtmlRender.ts";
import { configTest } from "../testUtils/layers.ts";

function measuredHeight(heights: NonNullable<HtmlRenderReference["heights"]>, width: number) {
  const above = heights.findIndex(([measuredWidth]) => measuredWidth >= width);
  const high = above === -1 ? heights.length - 1 : above;
  const low = heights[high]![0] === width ? high : Math.max(0, high - 1);
  return Math.max(heights[low]![1], heights[high]![1]);
}

function htmlRenderFrameHeight(
  reference: HtmlRenderReference,
  width: number,
  contentHeight?: number,
) {
  if (contentHeight !== undefined) {
    return Math.min(
      HTML_RENDER_MAX_FIT_HEIGHT,
      Math.max(clampHtmlRenderHeight(0), Math.ceil(contentHeight)),
    );
  }
  const heights = reference.heights;
  if (heights === undefined || heights.length === 0) {
    return clampHtmlRenderHeight(reference.height);
  }
  const measured = measuredHeight(heights, width);
  return clampHtmlRenderHeight(
    measuredHeight(heights, HTML_RENDER_COLUMN_WIDTH) > reference.height
      ? Math.min(reference.height, measured)
      : measured,
  );
}

// Real-Chromium cases; CI runs them in the test_server_browser job (see serverCiExcludes.ts).
// The fake-browser cases live in HtmlRender.test.ts.
// A public address the proxy lets through; its connection then reaches a local server, so the
// test never leaves this machine.
const publicFixture = vi.hoisted(() => ({
  host: "public.preview.test",
  port: 0,
  connections: [] as Array<string>,
}));
vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeNet>();
  const connect = (options: unknown, ...rest: Array<unknown>) => {
    const target = options as Partial<NodeNet.TcpNetConnectOpts> | null;
    if (typeof target !== "object" || target?.host !== publicFixture.host) {
      return (actual.connect as (...args: Array<unknown>) => NodeNet.Socket)(options, ...rest);
    }
    publicFixture.connections.push(`${target.host}:${target.port}`);
    return actual.connect({ host: "127.0.0.1", port: publicFixture.port });
  };
  return { ...actual, connect };
});
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeDnsPromises>();
  const fixtures: Record<string, string> = {
    "public.preview.test": "203.0.113.10",
    "rebind.preview.test": "127.0.0.1",
    "private.preview.test": "10.1.2.3",
    "fake-ip.preview.test": "198.18.0.1",
  };
  return {
    ...actual,
    lookup: vi.fn((host: string, options: NodeDns.LookupAllOptions) => {
      const address = fixtures[host];
      return address === undefined
        ? actual.lookup(host, options)
        : Promise.resolve([{ address, family: 4 }]);
    }),
  };
});

const layerHtmlRender = (executable: string, browserLayer: Layer.Layer<never> = Layer.empty) =>
  HtmlRender.layer.pipe(
    Layer.provide(browserLayer),
    Layer.provide(
      Layer.succeed(
        PreviewBrowser.PreviewBrowser,
        PreviewBrowser.PreviewBrowser.of({
          executable: Effect.succeed(executable),
          installed: Effect.succeedSome(executable),
        }),
      ),
    ),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(configTest("hobotnica-html-render-")),
    Layer.provideMerge(NodeServices.layer),
  );

describe("HtmlRender in a real browser", () => {
  it.live("reports formatted console calls and thrown values", (ctx) =>
    Effect.gen(function* () {
      const executable = yield* Effect.sync(() => testBrowserExecutable());
      if (!executable) return ctx.skip(MISSING_TEST_BROWSER);
      yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        const preview = yield* htmlRender.preview({
          html: `<link rel="icon" href="data:,"><script>
            console.count("loads");
            console.time("render"); console.timeEnd("render");
            console.log("%c Loaded", "color:green");
            console.error("Invalid '%s'. Did you mean '%s'?", "class", "className");
            console.log("%d of %i rows, %f%%", 3, 7.9, 42.5, "extra");
            console.log("100% done %s");
            console.log("%s: %d", "%s", "item", 42);
            console.log("data=%o %O", {}, {});
            console.dir("literal %c", { depth: null });
            console.assert(false, "total is %d", 3);
            throw "broken";
          </script>
          <script>throw false</script><script>throw null</script>
          <script>throw undefined</script><script>throw new Error("problem")</script>`,
        });
        expect(preview.consoleMessages).toEqual([
          { level: "log", text: "loads: 1" },
          { level: "log", text: expect.stringMatching(/^render: .*ms/) },
          { level: "log", text: " Loaded" },
          { level: "error", text: "Invalid 'class'. Did you mean 'className'?" },
          { level: "log", text: "3 of 7 rows, 42.5% extra" },
          { level: "log", text: "100% done %s" },
          { level: "log", text: "item: 42" },
          { level: "log", text: "data=Object Object" },
          { level: "log", text: "literal %c Object" },
          { level: "error", text: "Assertion failed: total is 3" },
          { level: "error", text: "Uncaught broken" },
          { level: "error", text: "Uncaught false" },
          { level: "error", text: "Uncaught null" },
          { level: "error", text: "Uncaught undefined" },
          { level: "error", text: expect.stringMatching(/^Error: problem/) },
        ]);
      }).pipe(Effect.provide(layerHtmlRender(executable)));
    }),
  );

  it.live("fits tall previews at live height and crops captures at 4000px", (ctx) =>
    Effect.gen(function* () {
      const executable = yield* Effect.sync(() => testBrowserExecutable());
      if (!executable) return ctx.skip(MISSING_TEST_BROWSER);
      yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        const threadId = ThreadId.make("thread-tall-html");
        for (const height of [3_000, 4_250]) {
          const html = `<style>html,body{margin:0;padding:0}</style><div style="height:${height}px">Report</div>`;
          const preview = yield* htmlRender.preview({ html, threadId });
          expect(preview.contentHeight).toBe(height);
          expect(preview.capturedHeight).toBe(Math.min(height, 4_000));
          const reference = yield* htmlRender.publish({ threadId, title: "Report", html });
          expect(reference.height).toBe(2_000);
          expect(htmlRenderFrameHeight(reference, preview.width, height)).toBe(
            Math.min(height, 4_000),
          );
        }
      }).pipe(Effect.provide(layerHtmlRender(executable)));
    }),
  );

  it.live("measures cold and warm captures and clips long console messages", (ctx) =>
    Effect.gen(function* () {
      const executable = yield* Effect.sync(() => testBrowserExecutable());
      if (!executable) return ctx.skip(MISSING_TEST_BROWSER);
      const launched = yield* Queue.unbounded<number>();
      const spareReady = yield* Deferred.make<number>();
      const capturedPids: Array<number> = [];
      const observedLauncher: LaunchBrowser = (input) =>
        launchBrowser(input).pipe(
          Effect.map((browser): HeadlessBrowser => ({
            pid: browser.pid,
            isConnected: browser.isConnected,
            // WarmChromePool reads `browser.disconnected` right after publishing `candidate.browser`.
            get disconnected() {
              Deferred.doneUnsafe(spareReady, Effect.succeed(browser.pid));
              return browser.disconnected;
            },
            capture: (captureInput) =>
              Effect.sync(() => {
                capturedPids.push(browser.pid);
              }).pipe(Effect.andThen(browser.capture(captureInput))),
          })),
          Effect.tap((browser) => Queue.offer(launched, browser.pid)),
        );
      const html = `<p>Report</p><script>console.log("x" + "\u{1F600}".repeat(300));</script>`;
      yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        const coldStarted = yield* Clock.currentTimeMillis;
        const first = yield* htmlRender.preview({ html });
        const cold = (yield* Clock.currentTimeMillis) - coldStarted;
        const coldPid = yield* Queue.take(launched);
        const sparePid = yield* Deferred.await(spareReady);
        expect(sparePid).not.toBe(coldPid);

        const warmStarted = yield* Clock.currentTimeMillis;
        const second = yield* htmlRender.preview({ html });
        const warm = (yield* Clock.currentTimeMillis) - warmStarted;
        yield* Effect.promise(() =>
          ctx.annotate(`HTML preview capture latency: cold ${cold} ms, warm ${warm} ms`),
        );
        expect(capturedPids).toEqual([coldPid, sparePid]);
        expect(cold).toBeLessThan(20_000);
        expect(warm).toBeLessThan(20_000);
        for (const result of [first, second]) {
          const logged = result.consoleMessages[0]?.text ?? "";
          expect(logged.isWellFormed()).toBe(true);
          expect(logged).toHaveLength(500);
        }
      }).pipe(
        Effect.provide(
          layerHtmlRender(executable, Layer.succeed(BrowserLauncher, observedLauncher)),
        ),
      );
    }),
  );

  it.live("matches preview media queries and text colors to the requested appearance", (ctx) =>
    Effect.gen(function* () {
      const executable = yield* Effect.sync(() => testBrowserExecutable());
      if (!executable) return ctx.skip(MISSING_TEST_BROWSER);
      yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        for (const appearance of [undefined, "dark", "light"] as const) {
          const preview = yield* htmlRender.preview({
            appearance,
            html: [
              "<style>h1{color:#18181b}@media(prefers-color-scheme:dark){h1{color:#fafafa}}</style>",
              "<h1>The moon garden opens at dusk</h1>",
              '<script>console.log(matchMedia("(prefers-color-scheme:dark)").matches,',
              'getComputedStyle(document.querySelector("h1")).color);</script>',
            ].join(""),
          });
          expect(preview.consoleMessages).toContainEqual({
            level: "log",
            text: appearance === "light" ? "false rgb(24, 24, 27)" : "true rgb(250, 250, 250)",
          });
        }
      }).pipe(Effect.provide(layerHtmlRender(executable)));
    }),
  );

  it.live("keeps every local file but the page itself out of the browser", (ctx) =>
    Effect.gen(function* () {
      const executable = yield* Effect.sync(() => testBrowserExecutable());
      if (!executable) return ctx.skip(MISSING_TEST_BROWSER);
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const htmlRender = yield* HtmlRender.HtmlRender;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "hobotnica-html-files-",
        });
        const secret = path.join(directory, "secret.js");
        yield* fileSystem.writeFileString(secret, 'window.secret = "abc123";');
        const secretUrl = NodeURL.pathToFileURL(secret).href;

        const preview = yield* htmlRender.preview({
          html: [
            `<script src="${secretUrl}"></script>`,
            `<iframe src="${secretUrl}" onload="console.log('frame loaded')"></iframe>`,
            '<script>addEventListener("load", () => console.log("secret:", window.secret ?? "none"));</script>',
          ].join(""),
        });

        const texts = preview.consoleMessages.map((message) => message.text);
        expect(texts).toContain("secret: none");
        expect(texts.join(" ")).not.toContain("abc123");
      }).pipe(Effect.scoped, Effect.provide(layerHtmlRender(executable)));
    }),
  );

  it.live(
    "opens a SOCKS listener only for the capture and checks the context's destinations",
    (ctx) =>
      Effect.gen(function* () {
        const executable = yield* Effect.sync(() => testBrowserExecutable());
        if (!executable) return ctx.skip(MISSING_TEST_BROWSER);
        const image = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
          "base64",
        );
        const imageServer = yield* Effect.acquireRelease(
          Effect.callback<NodeHttp.Server>((resume) => {
            const listening = NodeHttp.createServer((_request, response) => {
              response.writeHead(200, { "content-type": "image/png" }).end(image);
            });
            listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
          }),
          (listening) =>
            Effect.callback<void>((resume) => {
              listening.closeAllConnections();
              listening.close(() => resume(Effect.void));
            }),
        );
        const imageAddress = imageServer.address();
        publicFixture.port =
          typeof imageAddress === "object" && imageAddress ? imageAddress.port : 0;
        publicFixture.connections.length = 0;
        const listen = yield* Effect.acquireRelease(
          Effect.sync(() => vi.spyOn(NodeNet.Server.prototype, "listen")),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const browser = yield* launchBrowser({
          executable,
          noSandbox: PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment),
          launchersDir: "/unused",
        });
        expect(listen).not.toHaveBeenCalled();
        const screenshot = yield* browser.capture({
          html: [
            `<img src="http://${publicFixture.host}/image.png" onload="console.log('public loaded')">`,
            ...[
              "127.0.0.1",
              "10.1.2.3",
              "198.18.0.1",
              "rebind.preview.test",
              "private.preview.test",
              "fake-ip.preview.test",
            ].map(
              (host) =>
                `<img src="http://${host}/image.png" onerror="console.log('blocked ${host}')">`,
            ),
          ].join(""),
          appearance: "dark",
          width: 728,
          urlFragment: "",
        });
        expect(listen).toHaveBeenCalledExactlyOnceWith(0, "127.0.0.1", expect.any(Function));
        expect(listen.mock.contexts[0]).toMatchObject({ listening: false });
        const messages = screenshot.consoleMessages.map(({ text }) => text);
        expect(messages).toEqual(
          expect.arrayContaining([
            "public loaded",
            "blocked 127.0.0.1",
            "blocked 10.1.2.3",
            "blocked 198.18.0.1",
            "blocked rebind.preview.test",
            "blocked private.preview.test",
            "blocked fake-ip.preview.test",
            expect.stringContaining("Affected host: fake-ip.preview.test (198.18.0.1)"),
          ]),
        );
        expect(publicFixture.connections).toEqual([`${publicFixture.host}:80`]);
        for (const host of [
          publicFixture.host,
          "rebind.preview.test",
          "private.preview.test",
          "fake-ip.preview.test",
        ]) {
          expect(NodeDnsPromises.lookup).toHaveBeenCalledWith(host, { all: true, verbatim: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("keeps the page off this machine's local network", (ctx) =>
    Effect.gen(function* () {
      const executable = yield* Effect.sync(() => testBrowserExecutable());
      if (!executable) return ctx.skip(MISSING_TEST_BROWSER);
      const requests: Array<string> = [];
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const listening = NodeHttp.createServer((request, response) => {
            requests.push(`${request.url} ${request.headers["sec-purpose"] ?? ""}`);
            response.end("<p>LOCAL</p>");
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) =>
          Effect.callback<void>((resume) => {
            listening.close(() => resume(Effect.void));
          }),
      );
      const datagrams: Array<string> = [];
      const udp = yield* Effect.acquireRelease(
        Effect.callback<NodeDgram.Socket>((resume) => {
          const socket = NodeDgram.createSocket("udp4");
          socket.on("message", (message) => datagrams.push(message.toString("hex")));
          socket.bind(0, "127.0.0.1", () => resume(Effect.succeed(socket)));
        }),
        (socket) =>
          Effect.callback<void>((resume) => {
            socket.close(() => resume(Effect.void));
          }),
      );
      const address = server.address();
      const origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      const stun = `stun:127.0.0.1:${udp.address().port}`;
      const preview = yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        return yield* htmlRender.preview({
          html: [
            `<img src="${origin}/x.png"><iframe src="${origin}/"></iframe>`,
            `<img src="${origin.replace("127.0.0.1", "rebind.preview.test")}/rebind.png">`,
            `<script type="speculationrules">{"prefetch":[{"source":"list","urls":["${origin}/prefetch"]}]}</script>`,
            `<script>fetch("${origin}/").catch(() => {}); new WebSocket("ws${origin.slice(4)}/socket");`,
            `try { const peer = new RTCPeerConnection({ iceServers: [{ urls: "${stun}" }] });`,
            `peer.createDataChannel("x"); peer.createOffer().then((offer) => peer.setLocalDescription(offer));`,
            `} catch {}`,
            `window.open("${origin}/popup"); location.href = "${origin}/navigate";</script>`,
          ].join(""),
        });
      }).pipe(Effect.provide(layerHtmlRender(executable)));
      expect(preview.consoleMessages).toContainEqual({
        level: "error",
        text: expect.stringMatching(/403 .*\/navigate$/),
      });
      expect(requests).toEqual([]);
      expect(datagrams).toEqual([]);
    }),
  );
});
