import { it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import { chromium, type BrowserContext } from "playwright-core";
import { beforeEach, expect, vi } from "vite-plus/test";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import {
  MISSING_TEST_BROWSER,
  testBrowserExecutable,
  testBrowserLaunchOptions,
} from "../testUtils/testBrowser.ts";
import * as Manager from "./Manager.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";

// Real-Chromium cases; CI runs them in the test_server_browser job (see serverCiExcludes.ts).
// Each case hands the pool its own real context; the mocked unit cases live in ServerBrowser.test.ts.
vi.mock("./ServerBrowserContexts.ts", () => ({
  presentAsChrome: async () => {},
  ServerBrowserContexts: class {
    async contextFor() {
      if (!realContext) throw new Error("This test set no real browser context.");
      return realContext;
    }
    async close() {}
  },
}));

let realContext: BrowserContext | undefined;
const testThread = {
  threadId: ThreadId.make("browser-test-thread"),
  providerSessionId: "agent-a",
  providerInstanceId: ProviderInstanceId.make("codex"),
};
const scope = {
  environmentId: EnvironmentId.make("browser-test-environment"),
  thread: testThread,
  client: undefined,
  requestNamespace: "browser-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const dependencies = Layer.mergeAll(
  Broker.layer,
  liveThreadsLayer,
  Layer.mock(ProjectService)({}),
  ServerSettings.layerTest(),
  Manager.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(scope.environmentId),
    getDescriptor: Effect.die("unused descriptor"),
  }),
  Layer.succeed(PreviewBrowser.PreviewBrowser, {
    executable: Effect.die("the test hands the pool its own browser"),
    installed: Effect.die("the test hands the pool its own browser"),
  }),
).pipe(Layer.provideMerge(configTest("t3-server-browser-")), Layer.provideMerge(layerNodePlatform));
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(dependencies));
const executable = testBrowserExecutable();

beforeEach((ctx) => {
  if (!executable) ctx.skip(MISSING_TEST_BROWSER);
  realContext = undefined;
});

it.live("a page's title change without navigation reaches its session", () =>
  Effect.gen(function* () {
    const native = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch({ ...testBrowserLaunchOptions(), headless: true })),
      (browser) => Effect.promise(() => browser.close()),
    );
    const context = yield* Effect.promise(() => native.newContext());
    yield* Effect.promise(() =>
      context.route("**/*", (route) =>
        route.fulfill({ contentType: "text/html", body: "<title>Original</title>" }),
      ),
    );
    let watched = Promise.withResolvers<void>();
    const newSession = context.newCDPSession.bind(context);
    vi.spyOn(context, "newCDPSession").mockImplementation(async (page) => {
      const cdp = await newSession(page);
      const send = cdp.send.bind(cdp);
      vi.spyOn(cdp, "send").mockImplementation((...args) => {
        const result = send(...args);
        if (
          args[0] === "Runtime.evaluate" &&
          args[1] &&
          "awaitPromise" in args[1] &&
          args[1].awaitPromise
        ) {
          void send("Runtime.evaluate", { expression: "0" }).then(
            () => watched.resolve(),
            // The browser can close while the last probe is pending.
            () => undefined,
          );
        }
        return result;
      });
      return cdp;
    });
    realContext = context;
    yield* Effect.gen(function* () {
      yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* manager.open({
        threadId: testThread.threadId,
        runtime: "server",
        url: "https://fixture.test/",
      });
      const successes: Array<{ title: string; url: string; back: boolean; forward: boolean }> = [];
      const navigatedTo = Effect.fn(function* (title: string) {
        for (;;) {
          const event = yield* PubSub.take(events);
          if (event.type !== "navigated") continue;
          const { navStatus } = event.snapshot;
          if (navStatus._tag === "Success") {
            successes.push({
              title: navStatus.title,
              url: navStatus.url,
              back: event.snapshot.canGoBack,
              forward: event.snapshot.canGoForward,
            });
            if (navStatus.title === title) return navStatus;
          }
        }
      });
      expect((yield* navigatedTo("Original"))._tag).toBe("Success");
      const page = context.pages()[0]!;
      yield* Effect.promise(() => watched.promise);
      watched = Promise.withResolvers<void>();
      yield* Effect.promise(() =>
        page.evaluate("document.head.replaceWith(document.head.cloneNode(true))"),
      );
      for (const title of ["Replaced", "Updated", "Final"]) {
        if (title === "Final")
          yield* Effect.promise(() =>
            page.evaluate(
              "document.documentElement.replaceWith(document.documentElement.cloneNode(true))",
            ),
          );
        yield* Effect.promise(() =>
          page.evaluate(
            `document.title = ${JSON.stringify(title)}; ${title === "Updated" ? "history.pushState({}, '', '/next')" : ""}`,
          ),
        );
        expect(yield* navigatedTo(title)).toEqual({
          _tag: "Success",
          url: title === "Replaced" ? "https://fixture.test/" : "https://fixture.test/next",
          title,
        });
        yield* Effect.promise(() => watched.promise);
        watched = Promise.withResolvers<void>();
      }
      expect(successes.filter(({ title }) => title === "Updated")).toEqual([
        { title: "Updated", url: "https://fixture.test/next", back: true, forward: false },
      ]);
      yield* Effect.promise(() =>
        context.route("**/drawing.svg", (route) =>
          route.fulfill({
            contentType: "image/svg+xml",
            body: '<svg xmlns="http://www.w3.org/2000/svg"><title>Drawing</title></svg>',
          }),
        ),
      );
      yield* Effect.promise(() => page.goto("https://fixture.test/drawing.svg"));
      yield* navigatedTo("Drawing");
      yield* Effect.promise(() => watched.promise);
      yield* Effect.promise(() =>
        page.evaluate("document.querySelector('title').textContent = 'Renamed drawing'"),
      );
      expect(yield* navigatedTo("Renamed drawing")).toEqual({
        _tag: "Success",
        url: "https://fixture.test/drawing.svg",
        title: "Renamed drawing",
      });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);
