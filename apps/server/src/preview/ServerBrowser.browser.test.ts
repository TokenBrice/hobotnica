import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationStatus,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import { chromium, type BrowserContext } from "playwright-core";
import { beforeEach, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import {
  MISSING_TEST_BROWSER,
  testBrowserExecutable,
  testBrowserLaunchOptions,
} from "../testUtils/testBrowser.ts";
import * as Manager from "./Manager.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as ServerBrowser from "./ServerBrowser.ts";

// Real-Chromium cases; CI runs them in the test_server_browser job (see serverCiExcludes.ts).
// Each case hands the pool its own real context; the mocked unit cases live in ServerBrowser.test.ts.
vi.mock("./ServerBrowserContexts.ts", () => ({
  presentAsChrome: async () => {},
  ServerBrowserContexts: class {
    async contextFor() {
      if (!realContext) throw new Error("This test set no real browser context.");
      return realContext;
    }
    async scratchPage() {
      throw new Error("These tests record nothing, so they need no encoder page.");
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
  Manager.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(scope.environmentId),
    getDescriptor: Effect.die("unused descriptor"),
  }),
  Layer.succeed(PreviewBrowser.PreviewBrowser, {
    executable: Effect.die("the test hands the pool its own browser"),
    installed: Effect.die("the test hands the pool its own browser"),
  }),
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-browser-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(dependencies));
const ready = Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const broker = yield* Broker.PreviewAutomationBroker;
  yield* Effect.yieldNow;
  const opened = yield* broker.invoke<PreviewAutomationStatus>({
    scope,
    operation: "open",
    input: { reuseExistingTab: false, show: false },
  });
  const tabId = PreviewTabId.make(opened.tabId!);
  return { browser, broker, tabId };
});
const viewerInput = (tabId: string, canOperate: boolean) => ({
  threadId: scope.thread.threadId,
  tabId,
  canOperate,
  maxWidth: 1280,
  maxHeight: 800,
  quality: 70,
});

// Every case drives a real Chromium; without one they skip locally, and CI fails instead.
const executable = testBrowserExecutable();

beforeEach((ctx) => {
  if (!executable) ctx.skip(MISSING_TEST_BROWSER);
  realContext = undefined;
});

/** A controlling viewer on a real Chromium page; `click` presses and releases at a point. */
const realSelectPage = (html: string) =>
  Effect.gen(function* () {
    const chromiumBrowser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch({ ...testBrowserLaunchOptions(), headless: true })),
      (launched) => Effect.promise(() => launched.close()),
    );
    const context = yield* Effect.promise(() => chromiumBrowser.newContext());
    realContext = context;
    const { browser, tabId } = yield* ready;
    const page = context.pages()[0]!;
    yield* Effect.promise(() => page.setContent(html));
    const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
    yield* viewer.input({ type: "takeControl" });
    yield* Queue.clear(viewer.output);
    const click = (x: number, y: number, modifiers = 0) =>
      Effect.gen(function* () {
        const press = { type: "mouse", button: "left", x, y, clickCount: 1, modifiers };
        yield* viewer.input({ ...press, action: "down", buttons: 1 });
        yield* viewer.input({ ...press, action: "up", buttons: 0 });
      });
    const output = (tag: string) =>
      Queue.clear(viewer.output).pipe(
        Effect.map((items) => items.filter((item) => (item as { _tag: string })._tag === tag)),
      ) as Effect.Effect<Array<{ _tag: string; id: string; options?: unknown }>>;
    const evaluate = (expression: string) => Effect.promise(() => page.evaluate(expression));
    return { page, viewer, click, output, evaluate };
  });

it.live("a click on a native select offers its options to the viewer and takes its choice", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Chromium draws the select popup outside the page, so the screencast never shows it.
      const { viewer, click, output, evaluate } = yield* realSelectPage(
        `<select style="position: absolute; left: 40px; top: 60px; width: 200px; height: 30px">
          <option>One</option><option disabled>Two</option><option selected>Three</option>
        </select>
        <script>
          for (const type of ["input", "change"])
            document.querySelector("select").addEventListener(type, () => {
              document.body.dataset.events = (document.body.dataset.events ?? "") + type + " ";
            });
        </script>`,
      );
      yield* click(140, 75);
      const offers = yield* output("selectMenu");
      expect(offers, "the viewer is offered the select's options").toEqual([
        {
          _tag: "selectMenu",
          id: expect.any(String),
          options: [
            { label: "One", disabled: false },
            { label: "Two", disabled: true },
            { label: "Three", disabled: false },
          ],
          selectedIndex: 2,
          x: 40,
          y: 60,
          width: 200,
          height: 30,
        },
      ]);
      expect(
        yield* evaluate(`document.querySelector("select").matches(":open")`),
        "the native picker stays closed",
      ).toBe(false);
      const chosen = () =>
        evaluate(
          `({ value: document.querySelector("select").value, events: document.body.dataset.events ?? "" })`,
        );
      yield* viewer.input({ type: "selectMenu", id: "unknown", index: 0 });
      expect(yield* chosen()).toEqual({ value: "Three", events: "" });
      yield* viewer.input({ type: "selectMenu", id: offers[0]!.id, index: 0 });
      expect(yield* chosen()).toEqual({ value: "One", events: "input change " });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a relayed select press reaches page handlers, and a page can keep its own press", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { page, viewer, click, output, evaluate } = yield* realSelectPage(
        `<style>
          select { position: absolute; left: 40px; width: 200px; height: 30px }
          #custom, #custom::picker(select) { appearance: base-select }
          #half { appearance: base-select }
          iframe { position: absolute; left: 300px; top: 20px; width: 400px; height: 200px; border: 0 }
        </style>
        <select id="relayed" style="top: 20px"><option>One</option><option>Two</option></select>
        <select id="readonly" style="top: 80px" onmousedown="return false">
          <option>One</option><option>Two</option>
        </select>
        <select id="custom" style="top: 140px"><option>One</option><option>Two</option></select>
        <select id="half" style="top: 200px"><option>One</option><option>Two</option></select>
        <select id="shift" style="top: 260px" onmousedown="if (event.shiftKey) event.preventDefault()">
          <option>One</option><option>Two</option>
        </select>
        <select id="lazy" style="top: 320px"
          onclick="if (!this.dataset.loaded) { this.dataset.loaded = 1; this.innerHTML = '<option>Loaded</option><option>Later</option>'; }">
          <option>Loading</option>
        </select>
        <select id="gone" style="top: 380px" onclick="this.remove()"><option>One</option></select>
        <select id="stopped" style="top: 440px" onmousedown="event.stopPropagation()">
          <option>One</option><option>Two</option>
        </select>
        <select id="stoppedCancelled" style="top: 500px"
          onmousedown="event.preventDefault(); event.stopPropagation()">
          <option>One</option>
        </select>
        <select id="stoppedThenCancelled" style="top: 560px"
          onmousedown="event.stopPropagation(); event.preventDefault()">
          <option>One</option>
        </select>
        <select id="stoppedImmediatelyThenCancelled" style="top: 620px"
          onmousedown="event.stopImmediatePropagation(); event.preventDefault()">
          <option>One</option>
        </select>
        <iframe srcdoc="<select style='position: absolute; left: 0; top: 0; width: 200px; height: 30px'><option>One</option></select>"></iframe>
        <script>
          for (const select of document.querySelectorAll("select"))
            for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
              select.addEventListener(type, (event) => {
                select.dataset.events =
                  (select.dataset.events ?? "") + type + (event.isTrusted ? "!" : "") + " ";
              });
        </script>`,
      );
      const events = (id: string) =>
        evaluate(`({
          events: document.getElementById("${id}").dataset.events,
          value: document.getElementById("${id}").value,
          open: document.getElementById("${id}").matches(":open"),
        })`);

      yield* click(140, 35);
      expect(yield* output("selectMenu"), "a plain select is offered").toHaveLength(1);
      expect(
        yield* events("relayed"),
        "the page sees the trusted press, never the native popup",
      ).toEqual({
        events: "pointerdown! mousedown! pointerup! mouseup! click! ",
        value: "One",
        open: false,
      });

      yield* click(140, 95);
      expect(yield* output("selectMenu"), "a cancelled press offers nothing").toEqual([]);
      expect(yield* events("readonly")).toEqual({
        events: "pointerdown! mousedown! pointerup! mouseup! click! ",
        value: "One",
        open: false,
      });

      yield* click(140, 215);
      expect(
        yield* output("selectMenu"),
        "a select without a customizable picker still opens a native one",
      ).toHaveLength(1);

      yield* click(140, 155);
      expect(yield* output("selectMenu"), "a customizable select draws its own picker").toEqual([]);
      expect(
        ((yield* events("custom")) as { events: string }).events,
        "the real press reaches it",
      ).toContain("mousedown!");

      yield* click(140, 275, 8);
      expect(yield* output("selectMenu"), "the page sees the press's modifier keys").toEqual([]);

      yield* click(140, 335);
      const [lazy] = yield* output("selectMenu");
      expect(lazy?.options, "options the page's click handler loads are offered").toEqual([
        { label: "Loaded", disabled: false },
        { label: "Later", disabled: false },
      ]);
      yield* viewer.input({ type: "selectMenu", id: lazy!.id, index: 1 });
      expect(yield* evaluate(`document.getElementById("lazy").value`)).toBe("Later");

      yield* click(140, 395);
      expect(yield* output("selectMenu"), "a select its click removed offers nothing").toEqual([]);

      yield* click(140, 455);
      expect(yield* output("selectMenu"), "a press the page stops is still offered").toHaveLength(
        1,
      );
      expect(((yield* events("stopped")) as { open: boolean }).open).toBe(false);

      yield* click(140, 515);
      expect(yield* output("selectMenu"), "a press cancelled before it stops").toEqual([]);

      yield* click(140, 575);
      expect(yield* output("selectMenu"), "a press cancelled after it stops").toEqual([]);

      yield* click(140, 635);
      expect(yield* output("selectMenu"), "a press cancelled after it stops immediately").toEqual(
        [],
      );

      yield* click(340, 35);
      expect(yield* output("selectMenu"), "a select in a frame keeps the real press").toEqual([]);

      // A loaded page is activated by the server's title read, which Playwright evaluates with a
      // gesture; about:blank skips that read, and content written without a gesture keeps it so.
      yield* Effect.promise(() => page.goto("about:blank"));
      const cdp = yield* Effect.promise(() => page.context().newCDPSession(page));
      yield* Effect.promise(() =>
        cdp.send("Runtime.evaluate", {
          expression: `document.body.innerHTML = \`
            <select style="position: absolute; left: 40px; top: 20px; width: 200px; height: 30px"
              onmousedown="if (!event.isTrusted) return; event.preventDefault(); document.querySelector('input').showPicker()">
              <option>Upload</option>
            </select><input type="file">\``,
        }),
      );
      yield* Queue.clear(viewer.output);
      yield* click(140, 35);
      let chooser = yield* Queue.take(viewer.output);
      while (chooser._tag !== "fileChooser") chooser = yield* Queue.take(viewer.output);
      expect(chooser._tag, "the press stays trusted and carries the viewer's user activation").toBe(
        "fileChooser",
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a select answer applies the option that was offered, wherever the page moved it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { viewer, click, output, evaluate } = yield* realSelectPage(
        `<select style="position: absolute; left: 40px; top: 20px; width: 200px; height: 30px">
          <option hidden>Pick</option><option>One</option><option selected>Two</option>
          <option style="display: none">Gone</option><optgroup hidden><option>Ghost</option></optgroup>
          <option>Three</option>
        </select>`,
      );
      const value = () => evaluate(`document.querySelector("select").value`);

      yield* click(140, 35);
      const [offer] = yield* output("selectMenu");
      expect(offer, "hidden options are not offered").toMatchObject({
        options: [
          { label: "One", disabled: false },
          { label: "Two", disabled: false },
          { label: "Three", disabled: false },
        ],
        selectedIndex: 1,
      });
      yield* evaluate(`(() => {
        const select = document.querySelector("select");
        for (const option of [...select.querySelectorAll(":scope > option")].reverse())
          select.append(option);
      })()`);
      yield* viewer.input({ type: "selectMenu", id: offer!.id, index: 0 });
      expect(yield* value(), "the offered option, not whatever is first now").toBe("One");

      yield* click(140, 35);
      const [second] = yield* output("selectMenu");
      yield* evaluate(
        `[...document.querySelectorAll("option")].find((option) => option.text === "Three").remove()`,
      );
      yield* viewer.input({ type: "selectMenu", id: second!.id, index: 2 });
      expect(yield* value(), "a removed option applies nothing").toBe("One");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("navigating away or releasing control withdraws an offered select menu", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { page, viewer, click, output } = yield* realSelectPage(
        `<select style="position: absolute; left: 40px; top: 20px; width: 200px; height: 30px">
          <option>One</option><option>Two</option>
        </select>`,
      );
      yield* click(140, 35);
      const [offer] = yield* output("selectMenu");
      yield* Effect.promise(() => page.goto("data:text/html,<p>Next page</p>"));
      expect(yield* output("selectMenuClosed")).toEqual([
        { _tag: "selectMenuClosed", id: offer!.id },
      ]);

      yield* Effect.promise(() =>
        page.setContent(
          `<select style="position: absolute; left: 40px; top: 20px; width: 200px; height: 30px">
            <option>One</option></select>`,
        ),
      );
      yield* Queue.clear(viewer.output);
      yield* click(140, 35);
      const [held] = yield* output("selectMenu");
      yield* viewer.input({ type: "releaseControl" });
      expect(yield* output("selectMenuClosed"), "releasing control withdraws its offer").toEqual([
        { _tag: "selectMenuClosed", id: held!.id },
      ]);
    }),
  ).pipe(Effect.provide(layer)),
);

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
