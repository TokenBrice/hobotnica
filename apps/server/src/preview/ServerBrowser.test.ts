import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@hobotnica/shared/HostProcess";
import { it } from "@effect/vitest";
import {
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotInput,
  type PreviewAutomationStatus,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { BrowserContext, Page } from "playwright-core";
import { beforeEach, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { liveThreadShell, liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as Manager from "./Manager.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import { focusedFieldHandle } from "./ServerBrowserPage.testkit.ts";
import { SessionControl } from "./SessionControl.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";

vi.mock("./ServerBrowserContexts.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ServerBrowserContexts.ts")>()),
  presentAsChrome: async () => {},
  ServerBrowserContexts: class {
    private readonly onClose: ((context: BrowserContext) => void) | undefined;
    constructor(options: { onContextClose?: (context: BrowserContext) => void }) {
      this.onClose = options.onContextClose;
    }
    async contextFor(profileId: string, isolationKey?: string) {
      contextRequests.push({ profileId, isolated: isolationKey !== undefined });
      if (contextFailure) throw contextFailure;
      await contextGate?.promise;
      const context = makeContext(this.onClose);
      const setupFailure = pageSetupFailure;
      if (setupFailure) {
        context.newCDPSession = async () => {
          throw setupFailure;
        };
      }
      contexts.push(context);
      return context as unknown as BrowserContext;
    }
    async close() {
      for (const context of contexts) await context.close();
    }
  },
}));

const PNG_HEADER = (() => {
  const header = Buffer.alloc(24);
  header.write("IHDR", 12);
  header.writeUInt32BE(1280, 16);
  header.writeUInt32BE(800, 20);
  return header.toString("base64");
})();

function makeSession() {
  const events = new NodeEvents.EventEmitter();
  return {
    on: vi.fn((name: string, callback: (...args: unknown[]) => void) => events.on(name, callback)),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    detach: vi.fn(async () => {}),
    send: vi.fn(async (method: string, input?: unknown): Promise<Record<string, unknown>> => {
      if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{}] };
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      if (method === "Page.captureScreenshot") {
        return { data: PNG_HEADER };
      }
      // Snapshots shrink their screenshot in the page; the header stands in for the result.
      if (method === "Runtime.callFunctionOn") return { result: { value: PNG_HEADER } };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld") {
        const worldContexts: Record<string, number> = {
          "hobotnica-preview-title": 11,
          "hobotnica-preview": 1,
        };
        return {
          executionContextId: worldContexts[(input as { worldName: string }).worldName] ?? 7,
        };
      }
      // A title watch settles only when the document's title changes.
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 11)
        return new Promise(() => {});
      return { result: { value: "evaluated" } };
    }),
  };
}

function fileChooserElement(accept: string) {
  return {
    getAttribute: async () => accept,
    evaluate: (probe: (element: { ownerDocument: unknown }) => boolean) =>
      Promise.resolve(
        probe({
          ownerDocument: (globalThis as typeof globalThis & { document?: unknown }).document,
        }),
      ),
  };
}

function makeContext(onClose?: (context: BrowserContext) => void) {
  const events = new NodeEvents.EventEmitter();
  const sessions: ReturnType<typeof makeSession>[] = [];
  let url = "about:blank";
  let viewport: ReturnType<Page["viewportSize"]> = { width: 1280, height: 800 };
  let closed = false;
  let contextClosed = false;
  const page = {
    on: (name: string, callback: (...args: unknown[]) => void) => events.on(name, callback),
    off: (name: string, callback: (...args: unknown[]) => void) => events.off(name, callback),
    listenerCount: (name: string) => events.listenerCount(name),
    once: (name: string, callback: (...args: unknown[]) => void) => events.once(name, callback),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    emitAsync: (name: string, ...args: unknown[]) =>
      Promise.all(events.listeners(name).map((listener) => listener(...args))),
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    context: () => context,
    mainFrame: () => page,
    frames: () => [page],
    url: () => url,
    commit: (next: string) => {
      url = next;
    },
    title: vi.fn(async () => "test page"),
    viewportSize: vi.fn(() => viewport),
    setViewportSize: vi.fn(async (size: typeof viewport) => {
      viewport = size;
    }),
    goto: vi.fn(async (next: string, _options?: { timeout?: number; waitUntil?: string }) => {
      const pending = initialNavigation;
      initialNavigation = null;
      const redirected = await pending?.();
      url = typeof redirected === "string" ? redirected : next;
      events.emit("load");
    }),
    reload: vi.fn(async () => {}),
    emulateMedia: vi.fn(async () => {}),
    waitForLoadState: vi.fn(async (_state?: string, _options?: { timeout?: number }) => {}),
    evaluate: vi.fn(async () => ({
      url,
      title: "test page",
      loading: false,
      visibleText: "delete",
    })),
    ariaSnapshot: vi.fn(async () => '- button "delete" [ref=e1]'),
    locator: vi.fn((): unknown => {
      throw new Error("Unexpected locator action");
    }),
    isClosed: () => closed,
    // Models Playwright: unload handlers always run, but `beforeunload` only with
    // `runBeforeUnload`, and a guarding page stays open behind a `beforeunload` dialog.
    beforeUnload: "none" as "none" | "listen" | "guard",
    unloadEvents: [] as string[],
    beforeUnloadDialog: null as null | {
      accept: ReturnType<typeof vi.fn>;
      dismiss: ReturnType<typeof vi.fn>;
    },
    // Set to hold the page open after `beforeunload` until resolved, as Playwright's
    // `runBeforeUnload` close resolves before the page actually closes.
    unloadGate: null as PromiseWithResolvers<void> | null,
    close: vi.fn(async (options?: { runBeforeUnload?: boolean }) => {
      if (closed) return;
      const finish = () => {
        if (closed) return;
        page.unloadEvents.push("pagehide");
        page.unloadEvents.push("visibilitychange");
        closed = true;
        events.emit("close");
      };
      if (!options?.runBeforeUnload || page.beforeUnload === "none") return finish();
      page.unloadEvents.push("beforeunload");
      if (page.beforeUnload === "listen" && page.unloadGate) {
        void page.unloadGate.promise.then(finish);
        return;
      }
      if (page.beforeUnload === "listen") return finish();
      const dialog = {
        type: () => "beforeunload",
        message: () => "",
        defaultValue: () => "",
        accept: vi.fn(async () => finish()),
        dismiss: vi.fn(async () => {}),
      };
      page.beforeUnloadDialog = dialog;
      events.emit("dialog", dialog);
    }),
  };
  const context = {
    page,
    sessions,
    routes: [] as Array<{
      readonly matcher: string | RegExp | ((url: URL) => boolean);
      readonly handler: (route: {
        readonly request: () => { readonly url: () => string };
        readonly abort: (errorCode?: string) => Promise<void>;
        readonly continue: () => Promise<void>;
      }) => Promise<void> | void;
    }>,
    route: vi.fn(
      async (
        matcher: string | RegExp | ((url: URL) => boolean),
        handler: (route: {
          readonly request: () => { readonly url: () => string };
          readonly abort: (errorCode?: string) => Promise<void>;
          readonly continue: () => Promise<void>;
        }) => Promise<void> | void,
      ) => {
        context.routes.push({ matcher, handler });
      },
    ),
    dispatchRoute: async (targetUrl: string) => {
      const parsed = new URL(targetUrl);
      for (let i = context.routes.length - 1; i >= 0; i -= 1) {
        const { matcher, handler } = context.routes[i]!;
        const matched =
          typeof matcher === "function"
            ? matcher(parsed)
            : matcher instanceof RegExp
              ? matcher.test(targetUrl)
              : matcher === targetUrl;
        if (!matched) continue;
        let aborted: string | undefined;
        let continued = false;
        await handler({
          request: () => ({ url: () => targetUrl }),
          abort: async (errorCode = "failed") => {
            aborted = errorCode;
          },
          continue: async () => {
            continued = true;
          },
        });
        return { matched: true, aborted, continued };
      }
      return { matched: false, aborted: undefined, continued: false };
    },
    newPage: async () => page as unknown as Page,
    grantPermissions: vi.fn(async () => {}),
    newCDPSession: async () => {
      const session = makeSession();
      sessions.push(session);
      return session;
    },
    closing: Promise.withResolvers<void>(),
    close: vi.fn(async () => {
      if (contextClosed) return;
      contextClosed = true;
      context.closing.resolve();
      await page.close();
      onClose?.(context as unknown as BrowserContext);
    }),
  };
  return context;
}

const contexts: ReturnType<typeof makeContext>[] = [];
const contextRequests: Array<{ profileId: string; isolated: boolean }> = [];
let contextGate: PromiseWithResolvers<void> | null = null;
let contextFailure: Error | null = null;
let pageSetupFailure: Error | null = null;
let initialNavigation: (() => Promise<string | void>) | null = null;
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
const asSession = (providerSessionId: string) => ({
  ...scope,
  thread: { ...testThread, providerSessionId },
});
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
    executable: Effect.die("mock Chromium does not need an executable"),
    installed: Effect.die("mock Chromium does not need an executable"),
  }),
).pipe(Layer.provideMerge(configTest("t3-server-browser-")), Layer.provideMerge(layerNodePlatform));
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(dependencies));
const ready = Effect.gen(function* () {
  const broker = yield* Broker.PreviewAutomationBroker;
  yield* Effect.yieldNow;
  const opened = yield* broker.invoke<PreviewAutomationStatus>({
    scope,
    operation: "open",
    input: { reuseExistingTab: false, show: false },
  });
  const tabId = PreviewTabId.make(opened.tabId!);
  return { broker, tabId };
});
beforeEach(() => {
  contexts.length = 0;
  contextRequests.length = 0;
  contextGate = null;
  contextFailure = null;
  pageSetupFailure = null;
  initialNavigation = null;
});

it.effect("preview_open reports its navigation timeout instead of the request budget", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      initialNavigation = async () => {
        throw Object.assign(new Error("page.goto: Timeout 15000ms exceeded."), {
          name: "TimeoutError",
        });
      };

      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: {
            url: "http://localhost:1337/",
            reuseExistingTab: false,
            show: false,
          },
        })
        .pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "PreviewAutomationTimeoutError",
        timeoutMs: 15_000,
      });
      expect(error.message).toBe("Preview automation open timed out after 15000ms.");
      // The failed open returned no tabId, so its tab must not linger and block later opens.
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toEqual([tabId]);
      expect(contexts[1]!.page.close).toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "an initial download stays available after preview_open reports the navigation error",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        const released = Promise.withResolvers<void>();
        initialNavigation = async () => {
          contexts[1]!.page.emit("download", {
            failure: async () => null,
            path: async () => import.meta.filename,
            delete: async () => released.resolve(),
            saveAs: (path: string) => NodeFSP.writeFile(path, "a,b"),
            suggestedFilename: () => "report.csv",
            url: () => "http://localhost:1337/report.csv",
          });
          throw new Error("page.goto: Download is starting");
        };
        const error = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: {
              url: "http://localhost:1337/report.csv",
              reuseExistingTab: false,
              open: false,
            },
          })
          .pipe(Effect.asVoid, Effect.flip);
        expect(error.message).toContain("Download is starting");
        yield* Effect.promise(() => released.promise);
        const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
        expect(sessions).toHaveLength(2);
        const downloadTabId = PreviewTabId.make(sessions.find((tab) => tab.tabId !== tabId)!.tabId);
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId: downloadTabId,
          operation: "status",
          input: {},
        });
        expect(status.downloads).toEqual([
          expect.objectContaining({ fileName: "report.csv", sizeBytes: 3 }),
        ]);
        expect(
          yield* (yield* FileSystem.FileSystem).readFileString(status.downloads![0]!.path),
        ).toBe("a,b");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  { renderer: "idle", title: "Heavy page" },
  { renderer: "busy", title: null },
])(
  "navigate returns the committed page while its load event is still pending ($renderer renderer)",
  ({ renderer, title }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const titleRequested = Promise.withResolvers<void>();
        // A busy main thread never answers title(); drive its native deadline explicitly.
        page.title.mockImplementation(() => {
          titleRequested.resolve();
          return renderer === "busy"
            ? new Promise<string>(() => {})
            : Promise.resolve("Heavy page");
        });
        const heavy = "http://localhost:5173/heavy";
        const timedOut = (method: string, timeout: number | undefined) =>
          Object.assign(new Error(`${method}: Timeout ${timeout}ms exceeded.`), {
            name: "TimeoutError",
          });
        // The document commits and parses, but a stalled subresource holds back `load`.
        page.goto.mockImplementation(async (next, options) => {
          page.commit(next);
          page.emit("request", {
            url: () => next,
            isNavigationRequest: () => true,
            frame: () => page,
          });
          if (options?.waitUntil === "load") throw timedOut("page.goto", options.timeout);
        });
        page.waitForLoadState.mockImplementation(async (state, options) => {
          if (state === undefined || state === "load") {
            throw timedOut("page.waitForLoadState", options?.timeout);
          }
        });

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const result = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "navigate",
            input: { url: heavy, timeoutMs: 4_000 },
          })
          .pipe(Effect.forkScoped);
        const titleRead = yield* Effect.raceFirst(
          Effect.promise(() => titleRequested.promise).pipe(Effect.as(true)),
          Fiber.await(result).pipe(Effect.as(false)),
        );
        if (titleRead && renderer === "busy") {
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(250));
        }
        const status = yield* Fiber.join(result);

        expect(status).toMatchObject({ url: heavy, title, loading: true });
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers())), Effect.provide(layer)),
);

it.effect("an agent navigate stops a page script that never yields", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const { page, sessions } = contexts[0]!;
      // As in Chrome: the hung renderer answers nothing, and a terminate reaches it only while
      // no navigation is pending.
      let stopped = false;
      const probed = Promise.withResolvers<void>();
      const navigatedAfterStop: Array<boolean> = [];
      for (const cdp of sessions) {
        const send = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation((method, input) => {
          if (
            method === "Runtime.evaluate" &&
            (input as { expression: string }).expression === "0"
          ) {
            probed.resolve();
            return new Promise(() => {});
          }
          if (method === "Runtime.terminateExecution") stopped = true;
          return send(method, input);
        });
      }
      const goto = page.goto.getMockImplementation()!;
      page.goto.mockImplementation(async (next, options) => {
        navigatedAfterStop.push(stopped);
        return goto(next, options);
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const result = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/next", timeoutMs: 5_000 },
        })
        .pipe(Effect.forkScoped);
      const probing = yield* Effect.raceFirst(
        Effect.promise(() => probed.promise).pipe(Effect.as(true)),
        Fiber.await(result).pipe(Effect.as(false)),
      );
      if (probing) yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1_000));
      yield* Fiber.join(result);

      expect(navigatedAfterStop).toEqual([true]);
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers())), Effect.provide(layer)),
);

it.live("navigate fails when the page never commits within its timeout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      contexts[0]!.page.goto.mockImplementation(async () => {
        throw Object.assign(new Error("page.goto: Timeout 4000ms exceeded."), {
          name: "TimeoutError",
        });
      });

      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://10.255.255.1/", timeoutMs: 4_000 },
        })
        .pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "PreviewAutomationTimeoutError", timeoutMs: 4_000 });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("marks server tabs headless", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });

      expect(sessions.find((session) => session.tabId === tabId)?.headless).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("enforces provider ownership and explicit targets when a session has multiple tabs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const foreign = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/foreign" },
        })
        .pipe(Effect.flip);
      expect(foreign).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      expect(contexts[0]!.page.goto).not.toHaveBeenCalledWith(
        "http://localhost:5173/foreign",
        expect.anything(),
      );
      yield* broker.invoke<PreviewAutomationSnapshot>({
        scope: asSession("agent-b"),
        tabId,
        operation: "snapshot",
        input: {},
      });
      const foreignEvaluate = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "evaluate",
          input: { expression: "read()" },
        })
        .pipe(Effect.flip);
      expect(foreignEvaluate).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      yield* broker.invoke({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const ambiguous = yield* broker
        .invoke<void>({ scope, operation: "evaluate", input: { expression: "ambiguous()" } })
        .pipe(Effect.flip);
      expect(ambiguous).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabRequired",
      });
      const result = yield* broker.invoke({
        scope,
        tabId,
        operation: "evaluate",
        input: { expression: "owned()" },
      });
      expect(result).toBe("evaluated");
      expect(contexts).toHaveLength(2);

      const manager = yield* Manager.PreviewManager;
      const unclaimed = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
      });
      const closeUnclaimed = yield* broker
        .invoke<void>({
          scope,
          tabId: PreviewTabId.make(unclaimed.tabId),
          operation: "close",
          input: {},
        })
        .pipe(Effect.flip);
      expect(closeUnclaimed).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "unclaimedTab",
      });
      expect(closeUnclaimed.message).toBe(
        "This tab has no agent owner. It closes with its thread.",
      );
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toContainEqual(
        expect.objectContaining({ tabId: unclaimed.tabId }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "reports a valid CSS selector that matches several elements as ambiguous, not invalid",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const strict = new Error(
          "locator.scrollIntoViewIfNeeded: Error: strict mode violation: locator('button[aria-label=\\'Permissions: Full access\\']') resolved to 2 elements:",
        );
        contexts[0]!.page.locator.mockImplementation(
          () =>
            new Proxy(
              {},
              {
                get: () => async () => {
                  throw strict;
                },
              },
            ),
        );
        const failure = yield* broker
          .invoke<void>({
            scope,
            tabId,
            operation: "click",
            input: { selector: "button[aria-label='Permissions: Full access']", timeoutMs: 1_000 },
          })
          .pipe(Effect.asVoid, Effect.flip);
        expect(failure.message).not.toMatch(/invalid selector/);
        expect(failure.message).toMatch(/2 elements/);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("stops typing long text at the request's deadline and says how far it got", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      let now = 1_000;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      // Each key takes 10 seconds here: over the request's 5, under the 15-second default.
      const type = vi.fn(async (_text: string) => void (now += 10_000));
      Object.assign(page, { evaluateHandle: focusedFieldHandle, keyboard: { type } });
      const failure = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "type",
          input: { text: "a".repeat(200) },
          timeoutMs: 5_000,
        })
        .pipe(Effect.flip);
      expect(failure._tag).toBe("PreviewAutomationTimeoutError");
      expect(failure.message).toMatch(/Sent 1 of 200 UTF-16 code units/);
      expect(type.mock.calls).toEqual([["a"]]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a short wait that asks for a snapshot keeps half its time for the wait", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      const failure = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "waitFor",
          input: { urlIncludes: "never", timeoutMs: 40, snapshot: {} },
          timeoutMs: 40,
        })
        .pipe(Effect.flip);
      // A fixed 2.5s reserve would have left this wait 1ms.
      expect(failure).toMatchObject({ _tag: "PreviewAutomationTimeoutError", timeoutMs: 20 });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "an action stops at its share of the deadline and skips a snapshot the deadline has passed",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        let now = 1_000;
        const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
        yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
        const timeouts: Array<number | undefined> = [];
        page.locator.mockImplementation(() => ({
          evaluate: async (_probe: unknown, _arg: unknown, options?: { timeout?: number }) => {
            timeouts.push(options?.timeout);
            return [{ value: "a", label: "A" }];
          },
          selectOption: async (values: { value: string }[], options?: { timeout?: number }) => {
            timeouts.push(options?.timeout);
            // The selection lands, but only after the whole request's deadline.
            now += 20_000;
            return values.map(({ value }) => value);
          },
        }));
        const result = yield* broker.invoke<Record<string, unknown>>({
          scope,
          tabId,
          operation: "select",
          input: { selector: "#pick", values: ["a"], timeoutMs: 10_000, snapshot: {} },
          timeoutMs: 10_000,
        });
        // 10s less the 2.5s snapshot reserve, shared across option lookup and selection.
        expect(timeouts[0]).toBe(7_500);
        expect(timeouts[1]).toBeGreaterThan(0);
        expect(timeouts[1]).toBeLessThanOrEqual(7_500);
        expect(result).toMatchObject({
          selected: ["a"],
          pageUrl: page.url(),
          snapshotError: expect.stringMatching(/deadline passed/),
        });
        expect(result).not.toHaveProperty("snapshot");
        expect(page.ariaSnapshot).not.toHaveBeenCalled();
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a click that navigates keeps its result when its snapshot's locator went stale", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const click = vi.fn(async () => page.commit("https://example.com/next"));
      Object.assign(page, { mouse: { click }, off: vi.fn() });
      const result = yield* broker.invoke<Record<string, unknown>>({
        scope,
        tabId,
        operation: "click",
        input: { x: 10, y: 20, snapshot: { locator: "aria-ref=e9" } },
      });
      expect(click).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        pageUrl: "https://example.com/next",
        snapshotError: expect.stringMatching(/stale/),
      });
      expect(result).not.toHaveProperty("snapshot");
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "a follow-up snapshot queued behind a slow observer times out at its own deadline before the observer finishes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        const observerStarted = Promise.withResolvers<void>();
        const releaseObserver = Promise.withResolvers<void>();
        page.ariaSnapshot.mockImplementationOnce(async () => {
          observerStarted.resolve();
          await releaseObserver.promise;
          return "- text: Observer";
        });
        const clickDone = Promise.withResolvers<void>();
        const click = vi.fn(async () => {
          clickDone.resolve();
        });
        Object.assign(page, { mouse: { click }, off: vi.fn() });

        const observerScope = {
          ...scope,
          thread: { ...testThread, providerSessionId: "agent-observer" },
        };
        const observerFiber = yield* broker
          .invoke<PreviewAutomationSnapshot>({
            scope: observerScope,
            tabId,
            operation: "snapshot",
            input: {},
          })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => observerStarted.promise);

        const clickFiber = yield* broker
          .invoke<Record<string, unknown>>({
            scope,
            tabId,
            operation: "click",
            input: { x: 10, y: 20, snapshot: {} },
            timeoutMs: 1_000,
          })
          .pipe(Effect.forkChild);

        yield* Effect.promise(() => clickDone.promise);
        // Let executeWithFollowUp enter withCaptureLock and register its deadline timer.
        yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
        vi.advanceTimersByTime(1_000);
        const clickResult = yield* Fiber.join(clickFiber);
        expect(click).toHaveBeenCalledTimes(1);
        expect(clickResult).toMatchObject({
          pageUrl: page.url(),
          snapshotError: expect.stringMatching(/deadline passed/),
        });
        expect(clickResult).not.toHaveProperty("snapshot");

        releaseObserver.resolve();
        yield* Fiber.join(observerFiber);
        // The expired follow-up capture was skipped once the observer released the lock.
        expect(page.ariaSnapshot).toHaveBeenCalledTimes(1);
      }),
    ).pipe(Effect.provide(layer)),
);

const showDialog = (page: ReturnType<typeof makeContext>["page"]) => {
  const answer = Promise.withResolvers<void>();
  page.emit("dialog", {
    type: () => "alert",
    message: () => "Continue?",
    defaultValue: () => "",
    accept: async () => answer.resolve(),
  });
  return answer.promise;
};

it.effect.each([
  { operation: "open", stage: "commit" },
  { operation: "navigate", stage: "commit" },
  { operation: "open", stage: "load" },
  { operation: "navigate", stage: "load" },
] as const)("$operation reports a dialog blocking navigation at $stage", ({ operation, stage }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      initialNavigation = async () => {
        const page = contexts.at(-1)!.page;
        if (stage === "commit") return showDialog(page);
        page.waitForLoadState.mockImplementationOnce(() => showDialog(page));
      };
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation,
        input: { url: "http://localhost:5173/", reuseExistingTab: false, show: false },
      });
      expect(status.dialog).toMatchObject({ type: "alert", message: "Continue?" });
      const page = contexts.at(-1)!.page;
      expect(page.listenerCount("dialog")).toBe(1);
      if (stage === "commit") expect(page.title).not.toHaveBeenCalled();
      yield* broker.invoke({
        scope,
        tabId: PreviewTabId.make(status.tabId!),
        operation: "dialog",
        input: { accept: true },
      });
    }),
  ).pipe(Effect.provide(layer)),
);

const watchNextAgentTurn = Effect.gen(function* () {
  const queued = Promise.withResolvers<void>();
  const agent = SessionControl.prototype.agent;
  const spy = vi.spyOn(SessionControl.prototype, "agent").mockImplementation(function (
    this: SessionControl,
    ...args
  ) {
    const result = agent.apply(this, args);
    queued.resolve();
    return result;
  } as typeof agent);
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
  return { await: Effect.promise(() => queued.promise) };
});

it.effect.each(["fill", "navigate"] as const)(
  "an unrelated alert during %s keeps the next mutation queued after dismissal",
  (operation) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const release = Promise.withResolvers<void>();
        const writes: string[] = [];
        const first = async () => {
          await showDialog(page);
          await release.promise;
          writes.push("first");
        };
        if (operation === "navigate") page.goto.mockImplementationOnce(first);
        else page.locator.mockReturnValueOnce({ fill: first });
        page.locator.mockReturnValue({ fill: async () => writes.push("second") });
        yield* broker.invoke({
          scope,
          tabId,
          operation,
          input:
            operation === "navigate"
              ? { url: "http://localhost:5173/" }
              : { selector: "input", text: "first" },
        });
        const blocked = yield* broker
          .invoke({
            scope,
            tabId,
            operation: "fill",
            input: { selector: "input", text: "blocked" },
          })
          .pipe(Effect.asVoid, Effect.flip);
        expect(blocked).toMatchObject({ reason: "dialogPending" });
        yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: true } });
        const queued = yield* watchNextAgentTurn;
        const second = yield* broker
          .invoke({
            scope,
            tabId,
            operation: "fill",
            input: { selector: "input", text: "second" },
          })
          .pipe(Effect.forkScoped);
        yield* queued.await;
        release.resolve();
        yield* Fiber.join(second);
        expect(writes).toEqual(["first", "second"]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("navigation stops if a dialog appears during the renderer probe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const { page, sessions } = contexts[0]!;
      const session = sessions[0]!;
      const send = session.send.getMockImplementation()!;
      session.send.mockImplementation(async (method, input) => {
        if (method === "Runtime.evaluate" && (input as { expression: string }).expression === "0") {
          await showDialog(page);
        }
        return send(method, input);
      });
      const failure = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/" },
        })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ reason: "dialogPending" });
      expect(page.goto).not.toHaveBeenCalled();
      expect(session.send).not.toHaveBeenCalledWith("Runtime.terminateExecution");
      yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: true } });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([
  { operation: "press" as const, input: { key: "Enter" } },
  // The dialog opens on the last key, so all the text was sent.
  { operation: "type" as const, input: { text: "h" } },
  { operation: "fill" as const, input: { selector: "input", text: "hi" } },
  { operation: "select" as const, input: { selector: "select", values: ["a"] } },
])("$operation skips a follow-up snapshot blocked by a dialog", ({ operation, input }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const act = () => showDialog(page);
      const type = vi.fn((_text: string) => act());
      Object.assign(page, { evaluateHandle: focusedFieldHandle, keyboard: { press: act, type } });
      page.locator.mockImplementation(() => ({
        fill: act,
        evaluate: async () => [{ value: "a", label: "A" }],
        selectOption: act,
      }));
      const result = yield* broker.invoke({
        scope,
        tabId,
        operation,
        input: { ...input, snapshot: {} },
      });
      expect(result).toMatchObject({ snapshotError: expect.stringContaining("preview_dialog") });
      expect(page.ariaSnapshot).not.toHaveBeenCalled();
      expect(page.listenerCount("dialog")).toBe(1);
      yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: true } });
      if (operation === "type") {
        // A subsequent turn waits for the suspended key to settle.
        yield* broker.invoke({ scope, tabId, operation: "evaluate", input: { expression: "0" } });
        expect(type).toHaveBeenCalledExactlyOnceWith("h");
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a dialog that opens mid-typing fails with how much was sent and stops the rest", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const keys: string[] = [];
      const type = async (key: string) => {
        keys.push(key);
        if (keys.length === 3) await showDialog(page);
      };
      Object.assign(page, { evaluateHandle: focusedFieldHandle, keyboard: { type } });
      const failure = yield* broker
        .invoke<void>({ scope, tabId, operation: "type", input: { text: "abcdef" } })
        .pipe(Effect.flip);
      expect(failure._tag).toBe("PreviewAutomationExecutionError");
      expect(failure).toMatchObject({
        reason: expect.stringContaining("Sent 3 of 6 UTF-16 code units"),
      });
      yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: true } });
      // A subsequent turn waits for the suspended key to settle.
      yield* broker.invoke({ scope, tabId, operation: "evaluate", input: { expression: "0" } });
      expect(keys).toEqual(["a", "b", "c"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("reports a pending dialog without evaluating the page and resolves it explicitly", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      yield* broker.invoke({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "http://localhost:5173" },
      });
      const started = Promise.withResolvers<void>();
      const resolvedEvaluation = Promise.withResolvers<Record<string, unknown>>();
      const session = contexts[0]!.sessions[0]!;
      const send = session.send.getMockImplementation()!;
      session.send.mockImplementation(async (method, input) => {
        if (method !== "Runtime.evaluate") return send(method, input);
        started.resolve();
        return resolvedEvaluation.promise;
      });
      const blockedAction = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: 'confirm("Delete row?")' },
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => resolvedEvaluation.resolve({ result: { value: true } })),
      );
      yield* Effect.promise(() => started.promise);
      const dialog = {
        type: () => "confirm",
        message: () => "Delete row?",
        defaultValue: () => "",
        accept: vi.fn(async () => {
          resolvedEvaluation.resolve({ result: { value: true } });
        }),
        dismiss: vi.fn(async () => {}),
      };
      page.emit("dialog", dialog);
      expect(yield* Fiber.join(blockedAction)).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "dialogPending",
      });
      page.title.mockClear();
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.dialog).toMatchObject({ type: "confirm", message: "Delete row?" });
      expect(page.title).not.toHaveBeenCalled();
      expect(dialog.dismiss).not.toHaveBeenCalled();
      const reuse = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "open",
          input: { url: "http://localhost:5173/other" },
        })
        .pipe(Effect.flip);
      expect(reuse).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "dialogPending",
      });
      expect(page.goto).toHaveBeenCalledTimes(1);
      yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: true } });
      expect(dialog.accept).toHaveBeenCalledTimes(1);
      const resolved = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(resolved.dialog).toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("closing an isolated tab closes its context only after the page closes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const context = contexts[0]!;
      const page = context.page;
      page.beforeUnload = "listen";
      page.unloadGate = Promise.withResolvers<void>();
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      expect(context.close).not.toHaveBeenCalled();
      expect(page.isClosed()).toBe(false);
      page.unloadGate.resolve();
      yield* Effect.promise(() => context.closing.promise);
      expect(page.isClosed()).toBe(true);
      expect(page.unloadEvents).toEqual(["beforeunload", "pagehide", "visibilitychange"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("closing a tab force-closes a page that never finishes unloading", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const context = contexts[0]!;
      const page = context.page;
      page.beforeUnload = "listen";
      page.unloadGate = Promise.withResolvers<void>();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      vi.advanceTimersByTime(4_999);
      expect(page.isClosed()).toBe(false);
      expect(context.close).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(page.isClosed()).toBe(true);
      yield* Effect.promise(() => context.closing.promise);
      expect(vi.getTimerCount()).toBe(0);
    }).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers()))),
  ).pipe(Effect.provide(layer)),
);

it.effect("closing a tab with an unsaved-changes guard still closes it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      // A profile context is shared, so closing the tab cannot fall back to closing its context.
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false, profileId: "default" },
      });
      const tabId = PreviewTabId.make(opened.tabId!);
      expect(contextRequests).toEqual([{ profileId: "default", isolated: false }]);
      const page = contexts[0]!.page;
      page.beforeUnload = "guard";
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      // The mock raises the dialog inside `close`, so an unanswered guard leaves the page open here.
      expect(page.beforeUnloadDialog).not.toBeNull();
      expect(page.beforeUnloadDialog!.accept).toHaveBeenCalledTimes(1);
      expect(page.isClosed()).toBe(true);
      expect(page.unloadEvents).toEqual(["beforeunload", "pagehide", "visibilitychange"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("browser automation stays available without an open tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const emptyScope = {
        ...scope,
        thread: { ...scope.thread, threadId: ThreadId.make("empty-browser-thread") },
      };
      const empty = yield* broker.invoke<PreviewAutomationStatus>({
        scope: emptyScope,
        operation: "status",
        input: {},
      });
      expect(empty).toMatchObject({ available: true, visible: false, tabId: null });
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      const closed = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(closed).toMatchObject({ available: true, visible: false, tabId: null });
      expect(contexts).toHaveLength(1);
      const reopened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { open: false },
      });
      expect(reopened.available).toBe(true);
      expect(reopened.tabId).not.toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a tab whose renderer crashes stays open instead of vanishing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const url = `https://example.com/app?${"a".repeat(3000)}`;
      contexts[0]!.page.commit(url);
      yield* Effect.promise(() => contexts[0]!.page.emitAsync("crash"));
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.tabId).toBe(tabId);
      expect(status.url).toBe(url.slice(0, 2048));
      expect(status.tabs?.find((entry) => entry.tabId === tabId)?.url).toBe(url.slice(0, 2048));
      expect(status.loadError).toEqual({
        url: url.slice(0, 2048),
        code: -2,
        description: "Page crashed",
      });
      const recovered = contexts[1]!.page;
      const goto = recovered.goto.getMockImplementation()!;
      recovered.goto.mockImplementationOnce(async (next, options) => {
        recovered.emit("request", {
          url: () => next,
          method: () => "GET",
          isNavigationRequest: () => true,
          frame: () => recovered,
        });
        return goto(next, options);
      });
      yield* broker.invoke({
        scope,
        tabId,
        operation: "navigate",
        input: { url },
      });
      expect(contexts[1]!.page.goto).toHaveBeenCalledWith(url, expect.anything());
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a tab opened to a file the browser cannot show reports the file to download", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      const broker = yield* Broker.PreviewAutomationBroker;
      const events = yield* manager.subscribeEvents;
      yield* Effect.yieldNow;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const page = contexts[0]!.page;
      const pdf = "https://example.com/paper.pdf";
      const request = { url: () => pdf, method: () => "GET", isNavigationRequest: () => true };
      page.emit("requestfailed", {
        ...request,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      });
      const saved = yield* Queue.unbounded<string>();
      const written = Promise.withResolvers<void>();
      page.emit("download", {
        failure: async () => null,
        path: async () => import.meta.filename,
        delete: async () => {
          // A new navigation during cleanup must not erase the settled download status.
          page.emit("request", {
            url: () => "https://example.com/next",
            method: () => "GET",
            isNavigationRequest: () => true,
            frame: () => page,
          });
        },
        saveAs: (path: string) => {
          Queue.offerUnsafe(saved, path);
          return written.promise;
        },
        suggestedFilename: () => "paper.pdf",
        url: () => pdf,
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(yield* Queue.take(saved), "%PDF");
      written.resolve();
      const received = [];
      let status;
      do {
        status = yield* PubSub.take(events);
        received.push(status);
      } while (
        status.type !== "navigated" ||
        status.snapshot.navStatus._tag !== "Loading" ||
        status.snapshot.navStatus.url !== "https://example.com/next"
      );
      expect(opened.tabId).toBeTruthy();
      expect(received).toContainEqual(
        expect.objectContaining({
          type: "failed",
          url: pdf,
          download: { id: expect.any(String), fileName: "paper.pdf" },
        }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "a late failure from a request that predates tracking leaves a newer navigation loading",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const navigation = (url: string) => ({
          url: () => url,
          method: () => "GET",
          isNavigationRequest: () => true,
          frame: () => page,
          failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
        });
        page.emit("request", navigation("https://example.com/next"));
        // A popup's first request can start before the tab listens for requests.
        page.emit("requestfailed", navigation("https://example.com/first"));
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.loading).toBe(true);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a request whose frame is not available yet is not a main navigation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const frameless = {
        url: () => "https://example.com/early",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => {
          throw new Error("Frame for this navigation request is not available");
        },
        failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
      };
      expect(() => page.emit("request", frameless)).not.toThrow();
      const statusAfterRequest = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(statusAfterRequest.loading).toBe(false);
      expect(() => page.emit("requestfailed", frameless)).not.toThrow();
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.loading).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("an app link's aborted request leaves the page it was clicked on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const navigation = (url: string, redirectedFrom: unknown = null) => ({
        url: () => url,
        method: () => "GET",
        isNavigationRequest: () => true,
        redirectedFrom: () => redirectedFrom,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      });
      const loading = Effect.map(
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} }),
        (status) => status.loading,
      );
      // Chromium hands the link to the OS, aborts the request and keeps the current page.
      const direct = navigation("obsidian://open?vault=notes");
      page.emit("request", direct);
      page.emit("requestfailed", direct);
      expect(yield* loading).toBe(false);

      // A page that redirects to an app link ends its navigation there; the redirect itself finished.
      const open = navigation("https://example.com/open");
      page.emit("request", open);
      expect(yield* loading).toBe(true);
      const redirected = navigation("obsidian://open?vault=notes", open);
      page.emit("request", redirected);
      page.emit("requestfailed", redirected);
      expect(yield* loading).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["before", "during"] as const)(
  "a navigation that fails while a load reads its title keeps its failure (request %s read)",
  (requestTiming) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { tabId } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        const events = yield* manager.subscribeEvents;
        const page = contexts[0]!.page;
        const heldTitle = Promise.withResolvers<string>();
        page.title.mockImplementationOnce(() => heldTitle.promise);
        const failing = {
          url: () => "https://example.com/missing",
          method: () => "GET",
          isNavigationRequest: () => true,
          frame: () => page,
          failure: () => ({ errorText: "net::ERR_NAME_NOT_RESOLVED" }),
        };
        if (requestTiming === "before") page.emit("request", failing);
        yield* Effect.promise(() => page.goto("https://example.com/first"));
        if (requestTiming === "during") page.emit("request", failing);
        page.emit("requestfailed", failing);
        heldTitle.resolve("Held");
        // A load at the same await depth reports after the held one, so its Success marks the end.
        page.emit("load");

        const statuses: Array<string> = [];
        while (!statuses.at(-1)?.startsWith("Success")) {
          const event = yield* PubSub.take(events);
          if (event.type === "failed" && event.tabId === tabId) {
            statuses.push(`LoadFailed ${event.url}`);
          } else if (event.type === "navigated" && event.tabId === tabId) {
            const status = event.snapshot.navStatus;
            if (status._tag === "Success") statuses.push(`Success ${status.title}`);
            else if (status._tag === "Loading") statuses.push(`Loading ${status.url}`);
          }
        }
        expect(statuses).toEqual([
          "Loading https://example.com/missing",
          "LoadFailed https://example.com/missing",
          "Success test page",
        ]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  { fileName: "report.csv", extension: ".csv", deleteFails: false },
  { fileName: "report.final.PDF", extension: ".pdf", deleteFails: true },
  { fileName: "report.bad suffix", extension: "", deleteFails: false },
  { fileName: "report.12345678901", extension: "", deleteFails: false },
])(
  "a page download is saved and listed for the agent ($fileName, delete fails: $deleteFails)",
  ({ fileName, extension, deleteFails }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const fs = yield* FileSystem.FileSystem;
        const original = `${yield* fs.makeTempDirectoryScoped()}/chromium-download`;
        yield* fs.writeFileString(original, "a,b");
        const released = Promise.withResolvers<void>();
        page.emit("download", {
          failure: async () => null,
          path: async () => original,
          delete: async () => {
            try {
              if (deleteFails) throw new Error("context closed");
              await NodeFSP.rm(original);
            } finally {
              released.resolve();
            }
          },
          saveAs: (path: string) => NodeFSP.copyFile(original, path),
          suggestedFilename: () => fileName,
          url: () => 'data:text/csv;charset="a,b",a b\'c',
        });
        yield* Effect.promise(() => released.promise);
        expect(yield* fs.exists(original)).toBe(deleteFails);
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.downloads).toEqual([
          expect.objectContaining({
            fileName,
            sizeBytes: 3,
            url: "data:text/csv,…",
          }),
        ]);
        const [file] = status.downloads!;
        const path = yield* Path.Path;
        expect(path.extname(file!.path)).toBe(extension);
        expect(path.basename(file!.path, extension)).toMatch(/^[0-9a-f-]{36}$/);
        expect(yield* fs.readFileString(file!.path)).toBe("a,b");
        if ((yield* HostProcess.Platform) !== "win32") {
          expect((yield* fs.stat(file!.path)).mode & 0o777).toBe(0o600);
          const folder = path.dirname(file!.path);
          yield* fs.chmod(folder, 0o755);
          const cleaned = Promise.withResolvers<void>();
          page.emit("download", {
            failure: async () => null,
            path: async () => file!.path,
            delete: async () => {
              cleaned.resolve();
            },
            saveAs: (path: string) => NodeFSP.writeFile(path, "c"),
            suggestedFilename: () => "again.csv",
            url: () => "https://example.test/again.csv",
          });
          yield* Effect.promise(() => cleaned.promise);
          expect((yield* fs.stat(folder)).mode & 0o777).toBe(0o700);
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a tab showing a data: page reports its URL without the content", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const sibling = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      yield* Effect.promise(() => contexts[1]!.page.goto("data:text/html,<p>SIBLING-SECRET</p>"));
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* Effect.promise(() => contexts[0]!.page.goto("data:text/html,<p>SECRET-KEY</p>"));
      let event = yield* PubSub.take(events);
      while (
        event.type !== "navigated" ||
        event.tabId !== tabId ||
        event.snapshot.navStatus._tag !== "Success"
      ) {
        event = yield* PubSub.take(events);
      }
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(event.snapshot.navStatus).toMatchObject({ url: "data:text/html,…" });
      expect(status.url).toBe("data:text/html,…");
      expect(status.tabs?.find((entry) => entry.tabId === tabId)?.url).toBe("data:text/html,…");
      expect(status.tabs?.find((entry) => entry.tabId === sibling.tabId)?.url).toBe(
        "data:text/html,…",
      );
      expect(JSON.stringify([event, status])).not.toContain("SECRET-KEY");
      expect(JSON.stringify([event, status])).not.toContain("SIBLING-SECRET");
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["save failed", "oversized", "oversized original"])(
  "a rejected download releases the original and keeps no saved copy (%s)",
  (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const fs = yield* FileSystem.FileSystem;
        const original = `${yield* fs.makeTempDirectoryScoped()}/chromium-download`;
        yield* fs.writeFileString(original, "a,b");
        if (outcome === "oversized original")
          yield* Effect.promise(() => NodeFSP.truncate(original, 1024 ** 3 + 1));
        let savedPath: string | undefined;
        const released = Promise.withResolvers<void>();
        contexts[0]!.page.emit("download", {
          failure: async () => null,
          path: async () => original,
          delete: async () => {
            await NodeFSP.rm(original);
            released.resolve();
          },
          saveAs: async (path: string) => {
            savedPath = path;
            if (outcome === "oversized original") throw new Error("unexpected copy");
            await NodeFSP.copyFile(original, path);
            if (outcome === "save failed") throw new Error("save interrupted");
            // A sparse file exercises the size limit without writing a GiB of data.
            await NodeFSP.truncate(path, 1024 ** 3 + 1);
          },
          suggestedFilename: () => "report.csv",
          url: () => "blob:http://localhost:5173/1",
        });
        yield* Effect.promise(() => released.promise);
        expect(yield* fs.exists(original)).toBe(false);
        if (outcome === "oversized original") expect(savedPath).toBeUndefined();
        else expect(savedPath).toBeDefined();
        if (savedPath !== undefined) expect(yield* fs.exists(savedPath)).toBe(false);
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.downloads).toEqual([]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a restarted server removes the previous run's downloads and keeps its profiles", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const previousTab = path.join(stateDir, "server-browser", "downloads", "previous-tab");
      const profile = path.join(stateDir, "server-browser", "profiles", "default");
      yield* fs.makeDirectory(previousTab, { recursive: true });
      yield* fs.makeDirectory(profile, { recursive: true });
      yield* fs.writeFileString(path.join(previousTab, "report.csv"), "a,b");
      yield* fs.writeFileString(path.join(profile, "Preferences"), "{}");

      yield* Layer.build(ServerBrowser.layer);

      expect(yield* fs.exists(previousTab)).toBe(false);
      expect(yield* fs.readFileString(path.join(profile, "Preferences"))).toBe("{}");
    }),
  ).pipe(Effect.provide(dependencies)),
);

it.effect.each(["auto", "full-access"] as const)(
  "checks upload paths and supplies only descriptor bytes in %s mode",
  (runtimeMode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, worktreesDir } = yield* ServerConfig.ServerConfig;
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const stock = path.join(home, ".t3", "fixture");
      const outside = path.join(home, "outside");
      const nested = path.join(worktreesDir, "repo", "other", "fixture");
      const escape = path.join(baseDir, "escape");
      const hardlink = path.join(baseDir, "hardlink");
      const report = path.join(baseDir, "report.txt");
      const oversized = path.join(baseDir, "oversized");
      yield* fs.makeDirectory(path.dirname(stock));
      yield* fs.makeDirectory(path.dirname(nested), { recursive: true });
      for (const file of [stock, outside, nested, report, oversized])
        yield* fs.writeFileString(file, "fixture");
      yield* fs.truncate(oversized, 50 * 1024 * 1024);
      yield* fs.symlink(outside, escape);
      const linked = path.join(baseDir, "linked");
      yield* fs.writeFileString(linked, "fixture");
      yield* fs.link(linked, hardlink);
      yield* Layer.build(
        ServerBrowser.layer.pipe(
          Layer.provide(
            Layer.mock(ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed({ ...liveThreadShell(id, { runtimeMode }), worktreePath: baseDir }),
            }),
          ),
        ),
      ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
      const { broker, tabId } = yield* ready;
      const setFiles = vi.fn(async (_files: unknown) => {});
      yield* Effect.promise(() =>
        contexts[0]!.page.emitAsync("filechooser", {
          isMultiple: () => true,
          element: () => fileChooserElement(""),
          setFiles,
        }),
      );
      const upload = (paths: string[]) =>
        broker.invoke<void>({ scope, tabId, operation: "upload", input: { paths } });
      const forbidden = [stock, oversized, hardlink];
      if (runtimeMode === "auto") forbidden.push(outside, escape, nested);
      for (const file of forbidden) {
        expect(yield* upload([report, file]).pipe(Effect.flip)).toMatchObject({
          _tag: "PreviewAutomationExecutionError",
        });
      }
      expect(setFiles).not.toHaveBeenCalled();
      const full = runtimeMode === "full-access";
      yield* upload([full ? outside : report]);
      expect(setFiles).toHaveBeenCalledExactlyOnceWith(
        [
          {
            name: full ? "outside" : "report.txt",
            mimeType: full ? "application/octet-stream" : "text/plain",
            buffer: Buffer.from("fixture"),
          },
        ],
        expect.anything(),
      );
    }).pipe(Effect.provide(dependencies)),
);

it.effect("reports the latest file picker and uploads through the broker", () =>
  Effect.gen(function* () {
    const { broker, tabId } = yield* ready;
    const { page, grantPermissions } = contexts[0]!;
    expect(grantPermissions).toHaveBeenCalledWith(["clipboard-write"]);
    const accept = Promise.withResolvers<string | null>();
    const firstFiles = vi.fn(async (_files: unknown) => {});
    const secondFiles = vi.fn(async (_files: unknown) => {});
    const first = page.emitAsync("filechooser", {
      isMultiple: () => false,
      element: () => ({ ...fileChooserElement(""), getAttribute: () => accept.promise }),
      setFiles: firstFiles,
    });
    const second = page.emitAsync("filechooser", {
      isMultiple: () => false,
      element: () => fileChooserElement(".csv"),
      setFiles: secondFiles,
    });
    accept.resolve(".txt");
    yield* Effect.promise(() => Promise.all([first, second]));
    const status = broker.invoke<PreviewAutomationStatus>({
      scope,
      tabId,
      operation: "status",
      input: {},
    });
    expect((yield* status).fileChooser).toEqual({ multiple: false, accept: ".csv" });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir, secretsDir, dbPath } = yield* ServerConfig.ServerConfig;
    const absolute = path.join(baseDir, "report.csv");
    yield* fs.writeFileString(absolute, "a,b");
    const secret = path.join(secretsDir, "owner-token.bin");
    yield* fs.makeDirectory(secretsDir, { recursive: true });
    yield* fs.writeFileString(secret, "fixture");
    yield* fs.writeFileString(dbPath, "fixture");
    const upload = (paths: string[]) =>
      broker.invoke<void>({ scope, tabId, operation: "upload", input: { paths } });
    expect(yield* upload(["relative.csv"]).pipe(Effect.flip)).toMatchObject({
      reason: "Upload paths must be absolute: relative.csv",
    });
    expect(yield* upload([absolute, absolute]).pipe(Effect.flip)).toMatchObject({
      reason: "This file picker accepts one file.",
    });
    for (const file of [secret, dbPath]) {
      expect(yield* upload([file]).pipe(Effect.flip)).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
      });
    }
    yield* upload([absolute]);
    expect(firstFiles).not.toHaveBeenCalled();
    // The picker gets what is left of the request's 15s deadline.
    expect(secondFiles).toHaveBeenCalledExactlyOnceWith(
      [{ name: "report.csv", mimeType: "text/csv", buffer: Buffer.from("a,b") }],
      {
        timeout: expect.any(Number),
      },
    );
    const [[, { timeout }]] = secondFiles.mock.calls as unknown as [[unknown, { timeout: number }]];
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThanOrEqual(15_000);
    expect((yield* status).fileChooser).toBeNull();
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["same document", "replaced document"])(
  "checks a detached file picker after navigation to the %s",
  (navigation) =>
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const { page } = contexts[0]!;
      const document = {};
      vi.stubGlobal("document", document);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const input = { isConnected: false, ownerDocument: document };
      const evaluate = (probe: (element: typeof input) => boolean) => Promise.resolve(probe(input));
      yield* Effect.promise(() =>
        page.emitAsync("filechooser", {
          isMultiple: () => false,
          element: () => ({ getAttribute: async () => "", evaluate }),
          setFiles: vi.fn(),
        }),
      );
      const status = broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect((yield* status).fileChooser).toEqual({ multiple: false, accept: "" });
      if (navigation === "replaced document") vi.stubGlobal("document", {});
      yield* Effect.promise(() => page.emitAsync("framenavigated", page));
      expect((yield* status).fileChooser).toEqual(
        navigation === "same document" ? { multiple: false, accept: "" } : null,
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a file picker is not offered after its document changes while reading accept", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const accept = Promise.withResolvers<string | null>();
      const acceptRead = Promise.withResolvers<void>();
      const current = Promise.withResolvers<boolean>();
      const probeStarted = Promise.withResolvers<void>();
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => ({
          getAttribute: () => {
            acceptRead.resolve();
            return accept.promise;
          },
          evaluate: () => {
            probeStarted.resolve();
            return current.promise;
          },
        }),
        setFiles: vi.fn(async (_files: unknown) => {}),
      });

      yield* Effect.promise(() => acceptRead.promise);
      page.emit("framenavigated", page);
      accept.resolve("");
      yield* Effect.promise(() => accept.promise);
      yield* Effect.promise(() => probeStarted.promise);
      current.resolve(false);
      yield* Effect.promise(() => current.promise);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.fileChooser).toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a session's own tab stays its default while other sessions' tabs are listed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const other = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status.tabId).toBe(tabId);
      expect(status.tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tabId, owner: "agent", ownedByCaller: true }),
          expect.objectContaining({ tabId: other.tabId, owner: "agent", ownedByCaller: false }),
        ]),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("preview_open selects a built-in profile by id or name", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      yield* Layer.build(ServerBrowser.layer);
      yield* Effect.yieldNow;
      const openWith = (profileId: string) =>
        broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false, profileId },
        });
      const byName = yield* openWith("INCOGNITO");
      const byId = yield* openWith("default");
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      const profileOf = (tabId: string | null) =>
        sessions.find((session) => session.tabId === tabId)?.profileId;
      expect(profileOf(byName.tabId)).toBe("incognito");
      expect(profileOf(byId.tabId)).toBe("default");
      expect(contextRequests).toEqual([
        { profileId: "incognito", isolated: true },
        { profileId: "default", isolated: false },
      ]);
      expect(byId.profiles).toEqual([
        { id: "default", name: "Default" },
        { id: "incognito", name: "Incognito", incognito: true },
      ]);
      expect(byId).not.toHaveProperty("defaultProfileId");
      const unknown = yield* openWith("Personal").pipe(Effect.flip);
      expect(unknown).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        reason:
          'No browser profile is named "Personal". Use one of: Default (id default), Incognito (id incognito).',
      });
    }),
  ).pipe(Effect.provide(dependencies)),
);

it.effect.each([
  { budget: "agent", limit: 8 },
  { budget: "server", limit: 32 },
])("opens and popups reserve the $budget budget before session creation", ({ budget, limit }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const open = (target = scope) =>
        broker.invoke<PreviewAutomationStatus>({
          scope: target,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
      for (let index = 1; index < limit - 3; index++) {
        yield* open(budget === "agent" ? scope : asSession(`other-${Math.floor(index / 8)}`));
      }

      const sessionGate = Promise.withResolvers<void>();
      const launchGate = (contextGate = Promise.withResolvers<void>());
      const sessionStarted = Promise.withResolvers<void>();
      const realOpen = manager.open;
      const delayedOpen = vi.spyOn(manager, "open").mockImplementation((input) =>
        Effect.promise(() => {
          sessionStarted.resolve();
          return sessionGate.promise;
        }).pipe(Effect.andThen(realOpen(input))),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          sessionGate.resolve();
          launchGate.resolve();
          delayedOpen.mockRestore();
        }),
      );
      const events = yield* manager.subscribeEvents;
      const first = yield* open().pipe(Effect.result, Effect.forkScoped);
      yield* Effect.promise(() => sessionStarted.promise);
      const popup = makeContext();
      const resized = Promise.withResolvers<void>();
      const setViewportSize = popup.page.setViewportSize;
      popup.page.setViewportSize = vi.fn(async (size) => {
        await setViewportSize(size);
        if (size?.width === 900) resized.resolve();
      });
      const newCDPSession = popup.newCDPSession;
      popup.newCDPSession = async () => {
        await launchGate.promise;
        return newCDPSession();
      };
      contexts[0]!.page.emit("popup", popup.page);
      const last = yield* open().pipe(Effect.result, Effect.forkScoped);
      const overflow = yield* open().pipe(Effect.result, Effect.forkScoped);
      // The host processes this after the opens, while manager creation is blocked.
      const reused = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "open",
        input: { show: false },
      });
      expect(reused.tabId).toBe(tabId);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(
        limit - 3,
      );

      sessionGate.resolve();
      for (let count = 0; count < 3; count++) {
        let event = yield* PubSub.take(events);
        while (event.type !== "opened") event = yield* PubSub.take(events);
        yield* manager.resize({
          threadId: scope.thread.threadId,
          tabId: event.tabId,
          viewport: { _tag: "freeform", width: 900, height: 700 },
        });
      }
      // The same slots must stay reserved after publication, while pages are still opening.
      const duringLaunch = yield* open().pipe(Effect.result, Effect.forkScoped);
      const rejectedPopup = makeContext();
      contexts[0]!.page.emit("popup", rejectedPopup.page);
      yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
      launchGate.resolve();

      expect((yield* Fiber.join(first))._tag).toBe("Success");
      expect((yield* Fiber.join(last))._tag).toBe("Success");
      for (const fiber of [overflow, duringLaunch]) {
        expect(yield* Fiber.join(fiber)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "PreviewAutomationControlInterruptedError", reason: "tabLimit" },
        });
      }
      yield* Effect.promise(() => resized.promise);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions).toHaveLength(limit);
      expect(popup.page.isClosed()).toBe(false);
      expect(rejectedPopup.page.isClosed()).toBe(true);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.tabs).toHaveLength(limit);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("failed session and browser launches release capacity, as does closing a tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const open = broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      for (let count = 1; count < 7; count++) yield* open;
      const failSession = vi
        .spyOn(manager, "open")
        .mockImplementationOnce(() => Effect.die(new Error("session creation failed")));
      yield* Effect.addFinalizer(() => Effect.sync(() => failSession.mockRestore()));
      expect(yield* open.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      failSession.mockRestore();
      const events = yield* manager.subscribeEvents;
      contextFailure = new Error("Chromium launch failed");
      expect(yield* open.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      let failedSession = yield* PubSub.take(events);
      while (failedSession.type !== "opened") failedSession = yield* PubSub.take(events);
      // A failed launch must not leave a session that can be relaunched past the budget.
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(7);
      contextFailure = null;
      pageSetupFailure = new Error("Target page, context or browser has been closed");
      expect(yield* open.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      pageSetupFailure = null;
      // Setup that fails after the page exists must not leave the page or its context open.
      expect(contexts.at(-1)!.close).toHaveBeenCalled();
      expect(contexts.at(-1)!.page.isClosed()).toBe(true);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(7);
      expect((yield* open).available).toBe(true);
      expect(yield* open.pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(
        yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId: PreviewTabId.make(failedSession.tabId),
            operation: "open",
            input: { show: false },
          })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "PreviewAutomationTabNotFoundError" });
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      expect((yield* open).available).toBe(true);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status.tabs).toHaveLength(8);
    }),
  ).pipe(Effect.provide(layer)),
);

const paintingFixture = Effect.gen(function* () {
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
  const { broker, tabId } = yield* ready;
  // Drain the initial headless resize in the tab's queue before advancing idle time.
  yield* broker.invoke({ scope, tabId, operation: "open", input: { show: false } });
  const { page, sessions } = contexts[0]!;
  const target = { windowId: 1, bounds: { windowState: "normal" } };
  const windows: unknown[] = [page];
  const send = vi.fn(async (method: string, _params?: unknown) =>
    method === "Browser.getWindowForTarget" ? target : undefined,
  );
  Object.assign(page, {
    _connection: { toImpl: () => ({ delegate: { _mainFrameSession: { _client: { send } } } }) },
  });
  Object.assign(page.context(), { pages: () => windows });
  const sweep = (minutes: number) =>
    Effect.gen(function* () {
      now.mockReturnValue(minutes * 60_000);
      yield* TestClock.adjust("1 minute");
    });
  return { broker, tabId, page, cdp: sessions[0]!, sweep, send, target, windows };
});

it.effect("Linux pauses painting after two idle minutes and wakes before agent work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId, page, cdp, sweep, send } = yield* paintingFixture;
      yield* sweep(1);
      expect(send).not.toHaveBeenCalled();
      yield* sweep(2);
      expect(send.mock.calls).toEqual([
        ["Browser.getWindowForTarget"],
        ["Emulation.setFocusEmulationEnabled", { enabled: false }],
        ["Browser.setWindowBounds", { windowId: 1, bounds: { windowState: "minimized" } }],
      ]);
      const waking = Promise.withResolvers<void>();
      const release = Promise.withResolvers<Record<string, unknown>>();
      cdp.send.mockImplementationOnce(() => {
        waking.resolve();
        return release.promise;
      });
      const click = vi.fn(async () => {});
      Object.assign(page, { mouse: { click } });
      const action = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "click",
          input: { x: 10, y: 20 },
          timeoutMs: 120_000,
        })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => waking.promise);
      expect(send.mock.calls.slice(-2)).toEqual([
        ["Browser.setWindowBounds", { windowId: 1, bounds: { windowState: "normal" } }],
        ["Emulation.setFocusEmulationEnabled", { enabled: true }],
      ]);
      expect(click).not.toHaveBeenCalled();
      send.mockClear();
      yield* sweep(5);
      expect(send).not.toHaveBeenCalled();
      release.resolve({});
      yield* Fiber.join(action);
      expect(click).toHaveBeenCalledOnce();
      yield* sweep(6);
      expect(send).not.toHaveBeenCalled();
      yield* sweep(7);
      expect(send).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", { enabled: false });
    }),
  ).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux")),
);

it.effect("Linux retries a failed restore through the current CDP session before input", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId, page, sweep, send } = yield* paintingFixture;
      yield* sweep(2);
      const click = vi.fn(async () => {});
      Object.assign(page, { mouse: { click } });
      const action = broker.invoke({ scope, tabId, operation: "click", input: { x: 10, y: 20 } });
      send.mockRejectedValueOnce(new Error("Session detached"));
      expect(yield* action.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      expect(click).not.toHaveBeenCalled();

      const restore = Promise.withResolvers<void>();
      const restoring = Promise.withResolvers<void>();
      const current = vi.fn(async (method: string, _params?: unknown) => {
        if (method === "Browser.setWindowBounds") {
          restoring.resolve();
          await restore.promise;
        }
      });
      Object.assign(page, {
        _connection: {
          toImpl: () => ({ delegate: { _mainFrameSession: { _client: { send: current } } } }),
        },
      });
      const retry = yield* action.pipe(Effect.forkChild);
      yield* Effect.promise(() => restoring.promise);
      expect(current).toHaveBeenCalledWith("Browser.setWindowBounds", {
        windowId: 1,
        bounds: { windowState: "normal" },
      });
      expect(click).not.toHaveBeenCalled();
      restore.resolve();
      yield* Fiber.join(retry);
      expect(current).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", { enabled: true });
      expect(click).toHaveBeenCalledOnce();
    }),
  ).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux")),
);

it.effect("shared and fullscreen windows keep painting and dialog handling skips catch-up", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId, page, cdp, sweep, send, target, windows } = yield* paintingFixture;
      target.bounds.windowState = "fullscreen";
      yield* sweep(2);
      target.bounds.windowState = "normal";
      windows.push({ ...page });
      yield* sweep(3);
      expect(send.mock.calls.every(([method]) => method === "Browser.getWindowForTarget")).toBe(
        true,
      );
      windows.pop();
      yield* sweep(4);
      expect(send).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", { enabled: false });
      const answer = showDialog(page);
      cdp.send.mockClear();
      const error = yield* broker
        .invoke({
          scope: asSession("observer"),
          tabId,
          operation: "snapshot",
          input: {},
        })
        .pipe(Effect.asVoid, Effect.flip);
      expect(error).toMatchObject({ reason: "dialogPending" });
      expect(send).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", { enabled: true });
      expect(cdp.send).not.toHaveBeenCalled();
      yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: true } });
      yield* Effect.promise(() => answer);
    }),
  ).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux")),
);

it.effect("an action during the window lookup cancels the idle stop", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId, sweep, send, target } = yield* paintingFixture;
      const lookup = Promise.withResolvers<typeof target>();
      send.mockImplementationOnce(() => lookup.promise);
      yield* sweep(2);
      expect(send).toHaveBeenCalledWith("Browser.getWindowForTarget");
      yield* broker.invoke({ scope, tabId, operation: "open", input: { show: false } });
      lookup.resolve(target);
      yield* sweep(3);
      expect(send.mock.calls).toEqual([["Browser.getWindowForTarget"]]);
      yield* sweep(4);
      expect(send).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", { enabled: false });
    }),
  ).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux")),
);

it.effect("other platforms leave idle windows alone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { sweep, send } = yield* paintingFixture;
      yield* sweep(2);
      expect(send).not.toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "darwin")),
);

it.effect("an action makes its tab current immediately and protects it throughout a sweep", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const now = vi.spyOn(Date, "now").mockReturnValue(0);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const { broker, tabId } = yield* ready;
      now.mockReturnValue(1_000);
      yield* broker.invoke({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, open: false },
      });
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      Object.assign(contexts[0]!.page, {
        mouse: {
          click: async () => {
            started.resolve();
            await finish.promise;
          },
        },
      });
      now.mockReturnValue(31 * 60_000);
      const action = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "click",
          input: { x: 10, y: 20 },
          timeoutMs: 120_000,
        })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => started.promise);
      const current = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("observer"),
        operation: "status",
        input: {},
      });
      expect(current.tabId).toBe(tabId);
      now.mockReturnValue(62 * 60_000);
      yield* TestClock.adjust("1 minute");
      expect(contexts[0]!.page.isClosed()).toBe(false);
      finish.resolve();
      yield* Fiber.join(action);
      yield* TestClock.adjust("1 minute");
      expect(contexts[0]!.page.isClosed()).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("the idle sweep closes untouched sibling tabs after the idle limit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const now = vi.spyOn(Date, "now").mockReturnValue(0);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const active = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, open: false },
      });
      const events = yield* manager.subscribeEvents;
      const list = manager.list({ threadId: scope.thread.threadId });

      now.mockReturnValue(29 * 60 * 1000);
      yield* TestClock.adjust("29 minutes");
      expect((yield* list).sessions).toHaveLength(2);

      yield* broker.invoke({
        scope,
        tabId: PreviewTabId.make(active.tabId!),
        operation: "resize",
        input: { width: 900, height: 700 },
      });
      now.mockReturnValue(31 * 60 * 1000);
      yield* TestClock.adjust("2 minutes");
      yield* Stream.fromSubscription(events).pipe(
        Stream.filter((event) => event.type === "closed" && event.tabId === tabId),
        Stream.runHead,
      );
      expect((yield* list).sessions.map((session) => session.tabId)).toEqual([active.tabId]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("lists manager-only tabs without booting a page", () =>
  Effect.gen(function* () {
    const manager = yield* Manager.PreviewManager;
    const broker = yield* Broker.PreviewAutomationBroker;
    yield* Effect.yieldNow;
    const listed = yield* manager.open({
      threadId: scope.thread.threadId,
      url: "http://localhost:5173",
    });
    const status = yield* broker.invoke<PreviewAutomationStatus>({
      scope,
      operation: "status",
      input: {},
    });
    expect(status).toMatchObject({
      available: true,
      tabId: listed.tabId,
      tabs: [{ tabId: listed.tabId, runtime: "server" }],
    });
    expect(contexts).toHaveLength(0);
  }).pipe(Effect.provide(layer)),
);

it.effect("reports page errors, console locations and bounded text response bodies", () =>
  Effect.gen(function* () {
    const { broker, tabId } = yield* ready;
    const page = contexts[0]!.page;
    const error = new Error("Unexpected widget failure");
    error.stack = `Error: ${error.message}\n    at broken (data:text/html,private-page-payload:4:2)`;
    page.emit("pageerror", error);
    page.emit("console", {
      type: () => "warning",
      args: () => [1],
      text: () => "Widget console warning",
      location: () => ({ url: "https://example.test/widget.js", lineNumber: 2, columnNumber: 8 }),
    });
    for (const [status, contentType] of [
      [404, "application/json"],
      [502, "image/png"],
      [503, "application/json"],
      [401, "application/xml"],
    ] as const) {
      page.emit("response", {
        url: () => "https://example.test/api",
        request: () => ({ method: () => "GET", resourceType: () => "fetch" }),
        status: () => status,
        headers: () => ({ "content-type": contentType, "content-length": "650" }),
        body: async () =>
          Buffer.from(
            status === 503
              ? JSON.stringify({
                  password: 'plain-password"secret-suffix',
                  token: "opaque-value",
                  email: "owner@example.test",
                  hint: "Bearer signed-credential",
                  debug: "sk-abcd1234efgh5678",
                })
              : status === 401
                ? "<password>fixture-private-value</password>"
                : "x".repeat(650),
          ),
      });
    }
    const snapshot = () =>
      broker.invoke<PreviewAutomationSnapshot>({
        scope,
        tabId,
        operation: "snapshot",
        input: { sinceLastSnapshot: true },
      });
    const first = yield* snapshot();
    expect(first.consoleEntries).toEqual([
      expect.objectContaining({
        level: "error",
        text: "Unexpected widget failure",
        stack: "Error: Unexpected widget failure\n    at broken (data:text/html,…",
      }),
      expect.objectContaining({ level: "warning", source: "https://example.test/widget.js:3:9" }),
    ]);
    expect(first.networkEntries).toEqual([
      expect.objectContaining({
        status: 404,
        resourceType: "fetch",
        responseSnippet: "x".repeat(500),
      }),
      expect.objectContaining({ status: 502, resourceType: "fetch", responseSnippet: undefined }),
      expect.objectContaining({
        status: 503,
        responseSnippet: expect.stringContaining("[REDACTED]"),
      }),
      expect.objectContaining({ status: 401, resourceType: "fetch", responseSnippet: undefined }),
    ]);
    expect(first.networkEntries[2]?.responseSnippet).not.toMatch(
      /plain-password|secret-suffix|opaque-value|owner@example.test|signed-credential|abcd1234efgh5678/,
    );
    expect(yield* snapshot()).toMatchObject({ consoleEntries: [], networkEntries: [] });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps diagnostics that arrive during capture or were excluded from a snapshot", () =>
  Effect.gen(function* () {
    const { broker, tabId } = yield* ready;
    const { page, sessions } = contexts[0]!;
    const cdp = sessions[0]!;
    const capture = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const body = Promise.withResolvers<Buffer>();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        finish.resolve();
        body.resolve(Buffer.alloc(0));
      }),
    );
    const send = cdp.send.getMockImplementation()!;
    cdp.send.mockImplementation(async (method, input) => {
      if (method === "Page.captureScreenshot") {
        capture.resolve();
        await finish.promise;
      }
      return send(method, input);
    });
    page.emit("response", {
      url: () => "https://example.test/slow",
      request: () => ({ method: () => "GET" }),
      status: () => 500,
      headers: () => ({ "content-type": "text/plain", "content-length": "12" }),
      body: () => body.promise,
    });
    const snapshot = (sections?: PreviewAutomationSnapshotInput["sections"]) =>
      broker.invoke<PreviewAutomationSnapshot>({
        scope,
        tabId,
        operation: "snapshot",
        input: { sinceLastSnapshot: true, sections },
      });
    const first = yield* snapshot().pipe(Effect.forkScoped);
    yield* Effect.promise(() => capture.promise);
    page.emit("pageerror", new Error("Arrived during capture"));
    body.resolve(Buffer.from("late snippet"));
    yield* Effect.promise(() => body.promise);
    finish.resolve();
    expect(yield* Fiber.join(first)).toMatchObject({
      consoleEntries: [],
      networkEntries: [{ status: 500, responseSnippet: undefined }],
    });
    expect(yield* snapshot(["visibleText"])).toMatchObject({
      consoleEntries: [],
      networkEntries: [],
    });
    expect(yield* snapshot()).toMatchObject({
      consoleEntries: [{ level: "error", text: "Arrived during capture" }],
      networkEntries: [{ status: 500, responseSnippet: "late snippet" }],
    });
    expect(yield* snapshot()).toMatchObject({ consoleEntries: [], networkEntries: [] });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("commits overlapping incremental snapshots for each diagnostic section", () =>
  Effect.gen(function* () {
    const { broker, tabId } = yield* ready;
    const { page, sessions } = contexts[0]!;
    const cdp = sessions[0]!;
    const capturing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const observing = Promise.withResolvers<void>();
    const send = cdp.send.getMockImplementation()!;
    cdp.send.mockImplementation(async (method, input) => {
      if (method === "Page.captureScreenshot") {
        capturing.resolve();
        await release.promise;
      }
      return send(method, input);
    });
    const observe = SessionControl.prototype.observe;
    const observer = vi.spyOn(SessionControl.prototype, "observe").mockImplementation(function <A>(
      this: SessionControl,
      run: () => Promise<A>,
    ) {
      const result = observe.call(this, run) as Promise<A>;
      observing.resolve();
      return result;
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        release.resolve();
        observer.mockRestore();
      }),
    );
    const snapshot = (
      session: typeof scope,
      sections: PreviewAutomationSnapshotInput["sections"],
    ) =>
      broker.invoke<PreviewAutomationSnapshot>({
        scope: session,
        tabId,
        operation: "snapshot",
        input: { sinceLastSnapshot: true, sections },
      });
    page.emit("pageerror", new Error("Console diagnostic"));
    page.emit("response", {
      url: () => "https://example.test/network",
      request: () => ({ method: () => "GET" }),
      status: () => 500,
      headers: () => ({ "content-type": "application/xml" }),
    });
    const first = yield* snapshot(scope, ["consoleEntries"]).pipe(Effect.forkScoped);
    yield* Effect.promise(() => capturing.promise);
    const second = yield* snapshot(asSession("agent-observer"), ["networkEntries"]).pipe(
      Effect.forkScoped,
    );
    yield* Effect.promise(() => observing.promise);
    release.resolve();
    expect(yield* Fiber.join(first)).toMatchObject({
      consoleEntries: [{ text: "Console diagnostic" }],
      networkEntries: [],
    });
    expect(yield* Fiber.join(second)).toMatchObject({
      consoleEntries: [],
      networkEntries: [{ status: 500 }],
    });
    expect(yield* snapshot(scope, ["consoleEntries", "networkEntries"])).toMatchObject({
      consoleEntries: [],
      networkEntries: [],
    });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const certificateError = {
  url: "https://device.local/",
  code: -202,
  description: "ERR_CERT_AUTHORITY_INVALID",
};
const dataUrl = `data:text/html,${"PAYLOAD".repeat(300)}`;

it.effect("reports why a page failed to load while the tab shows the error page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const request = {
        url: () => certificateError.url,
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_CERT_AUTHORITY_INVALID" }),
      };
      const status = () =>
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
      const snapshot = () =>
        broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
      expect(yield* status()).not.toHaveProperty("loadError");
      expect(yield* snapshot()).not.toHaveProperty("loadError");
      page.emit("request", request);
      page.emit("requestfailed", request);
      page.url = () => "chrome-error://chromewebdata/";
      expect(yield* status()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });
      expect(yield* snapshot()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });

      const subframeRequest = {
        ...request,
        url: () => "https://frame.local/",
        frame: () => ({}),
      };
      page.emit("request", subframeRequest);
      page.emit("requestfailed", subframeRequest);
      expect(yield* status()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });

      // Clearing must happen before the next navigation replaces the error page.
      page.emit("request", { ...request, url: () => "https://device.local/login" });
      expect(yield* status()).not.toHaveProperty("loadError");
      expect(yield* snapshot()).not.toHaveProperty("loadError");

      const dataRequest = { ...request, url: () => dataUrl };
      page.emit("request", dataRequest);
      page.emit("requestfailed", dataRequest);
      expect((yield* status()).loadError?.url).toBe("data:text/html,…");
      initialNavigation = async () => {
        page.emit("request", request);
        page.emit("requestfailed", request);
      };
      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: certificateError.url },
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        reason: `${certificateError.description}: navigation to ${certificateError.url} failed.`,
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a popup opens in its opener's appearance", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const { broker, tabId } = yield* ready;
      yield* broker.invoke({
        scope,
        tabId,
        operation: "setColorScheme",
        input: { colorScheme: "dark" },
      });
      const events = yield* manager.subscribeEvents;
      contexts[0]!.page.emit("popup", makeContext().page);
      let event = yield* PubSub.take(events);
      while (event.type !== "opened") event = yield* PubSub.take(events);
      expect(event.snapshot.colorScheme).toBe("dark");
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "closing the opener of an isolated-context popup keeps the popup alive until it closes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        const { broker, tabId } = yield* ready;
        const openerContext = contexts[0]!;
        const popupPage = makeContext().page;
        // Share the opener's isolated BrowserContext as real Chromium does for popups.
        popupPage.context = () => openerContext;
        const events = yield* manager.subscribeEvents;
        openerContext.page.emit("popup", popupPage);
        let event = yield* PubSub.take(events);
        while (event.type !== "opened") event = yield* PubSub.take(events);
        const popupTabId = event.snapshot.tabId;

        yield* manager.close({ threadId: scope.thread.threadId, tabId });
        yield* Effect.yieldNow;
        expect(openerContext.close).not.toHaveBeenCalled();
        expect(popupPage.isClosed()).toBe(false);

        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId: popupTabId,
          operation: "status",
          input: {},
        });
        expect(status.tabId).toBe(popupTabId);

        yield* manager.close({ threadId: scope.thread.threadId, tabId: popupTabId });
        yield* Effect.yieldNow;
        expect(openerContext.close).toHaveBeenCalledOnce();
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a shared context stays open until every tab closed with it has unloaded", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const { broker, tabId } = yield* ready;
      const { threadId } = scope.thread;
      const openerContext = contexts[0]!;
      const popupPage = makeContext().page;
      popupPage.context = () => openerContext;
      popupPage.beforeUnload = "listen";
      const unload = (popupPage.unloadGate = Promise.withResolvers<void>());
      const events = yield* manager.subscribeEvents;
      openerContext.page.emit("popup", popupPage);
      let event = yield* PubSub.take(events);
      while (event.type !== "opened") event = yield* PubSub.take(events);
      const popupTabId = event.snapshot.tabId;
      yield* broker.invoke({ scope, tabId: popupTabId, operation: "status", input: {} });

      const openerClosed = Promise.withResolvers<void>();
      openerContext.page.once("close", () => openerClosed.resolve());
      yield* manager.close({ threadId, tabId: popupTabId });
      yield* manager.close({ threadId, tabId });
      yield* Effect.promise(() => openerClosed.promise);
      yield* Effect.yieldNow;
      expect(popupPage.isClosed()).toBe(false);
      expect(openerContext.close).not.toHaveBeenCalled();

      unload.resolve();
      yield* Effect.promise(() => openerContext.closing.promise);
      expect(popupPage.unloadEvents).toEqual(["beforeunload", "pagehide", "visibilitychange"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["succeeds", "fails"] as const)(
  "an opener that closes during adoption leaves the shared context to its popup, whose setup then %s",
  (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        const { broker, tabId } = yield* ready;
        const { threadId } = scope.thread;
        const openerContext = contexts[0]!;
        const popupPage = makeContext().page;
        popupPage.context = () => openerContext;
        const adopting = Promise.withResolvers<void>();
        const setup = Promise.withResolvers<void>();
        const newCDPSession = openerContext.newCDPSession;
        openerContext.newCDPSession = async () => {
          adopting.resolve();
          await setup.promise;
          return newCDPSession();
        };
        const events = yield* manager.subscribeEvents;
        openerContext.page.emit("popup", popupPage);
        let event = yield* PubSub.take(events);
        while (event.type !== "opened") event = yield* PubSub.take(events);
        const popupTabId = event.snapshot.tabId;
        yield* Effect.promise(() => adopting.promise);

        const openerClosed = Promise.withResolvers<void>();
        openerContext.page.once("close", () => openerClosed.resolve());
        yield* manager.close({ threadId, tabId });
        yield* Effect.promise(() => openerClosed.promise);

        if (outcome === "fails") {
          expect(openerContext.close).not.toHaveBeenCalled();
          setup.reject(new Error("The popup's session failed."));
          // Nothing else uses the context now, so the failed adoption closes it.
          yield* Effect.promise(() => openerContext.closing.promise);
          expect(popupPage.isClosed()).toBe(true);
          return;
        }
        setup.resolve();
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId: popupTabId,
          operation: "status",
          input: {},
        });
        expect(status.tabId).toBe(popupTabId);
        expect(openerContext.close).not.toHaveBeenCalled();
        expect(popupPage.isClosed()).toBe(false);

        yield* manager.close({ threadId, tabId: popupTabId });
        yield* Effect.promise(() => openerContext.closing.promise);
        expect(popupPage.isClosed()).toBe(true);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  { operation: "navigate" as const, input: { url: "http://localhost:5173/next" } },
  { operation: "evaluate" as const, input: { expression: "queued" } },
  { operation: "waitFor" as const, input: { urlIncludes: "never" } },
  { operation: "press" as const, input: { key: "Enter" } },
  { operation: "type" as const, input: { text: "hi" } },
])("a queued $operation gets only the time its request has left", ({ operation, input }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const { page, sessions } = contexts[0]!;
      let now = 1_000;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      const release = Promise.withResolvers<Record<string, unknown>>();
      yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve({ result: {} })));
      const blocked = Promise.withResolvers<void>();
      const send = sessions[0]!.send.getMockImplementation()!;
      sessions[0]!.send.mockImplementation((method, params) => {
        const expression = (params as { expression?: string } | undefined)?.expression;
        if (expression === "blocker") {
          blocked.resolve();
          return release.promise;
        }
        return expression === "queued" ? new Promise(() => {}) : send(method, params);
      });
      Object.assign(page, {
        keyboard: { press: () => new Promise(() => {}) },
        evaluateHandle: () => {
          now += 10;
          return focusedFieldHandle();
        },
      });
      page.goto.mockImplementation(async (_url, options) => {
        throw Object.assign(new Error(`page.goto: Timeout ${options?.timeout}ms exceeded.`), {
          name: "TimeoutError",
        });
      });
      const blocker = yield* broker
        .invoke({ scope, tabId, operation: "evaluate", input: { expression: "blocker" } })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => blocked.promise);

      const queued = yield* watchNextAgentTurn;
      const waiting = yield* broker
        .invoke<void>({ scope, tabId, operation, input, timeoutMs: 10_000 })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* queued.await;
      now += 9_990;
      release.resolve({ result: { value: "done" } });
      yield* Fiber.join(blocker);

      const failure = yield* Fiber.join(waiting);
      expect(failure._tag).toBe("PreviewAutomationTimeoutError");
      if (operation === "navigate")
        expect(page.goto.mock.calls[0]?.[1]?.timeout).toBeLessThanOrEqual(10);
      else expect(JSON.stringify(failure)).toMatch(/\b10(?:ms|\b)/);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a new tab's first navigation gets only the time its launch left, then closes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      let now = 1_000;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      contextGate = {
        ...Promise.withResolvers<void>(),
        get promise() {
          now += 9_990;
          return Promise.resolve();
        },
      };
      initialNavigation = async () => {
        // The navigation runs out exactly when the request does, so the open is never admitted.
        now += 10;
        throw Object.assign(new Error("page.goto: Timeout 10ms exceeded."), {
          name: "TimeoutError",
        });
      };
      const failure = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { url: "http://localhost:1337/", reuseExistingTab: false, show: false },
          timeoutMs: 10_000,
        })
        .pipe(Effect.flip);

      expect(failure._tag).toBe("PreviewAutomationTimeoutError");
      expect(contexts[1]!.page.goto.mock.calls[0]?.[1]?.timeout).toBe(10);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toEqual([tabId]);
      expect(contexts[1]!.page.close).toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a new tab waits for its load only as long as its first navigation left", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      let now = 1_000;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      initialNavigation = async () => {
        now += 9_000;
      };
      yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: "http://localhost:1337/", reuseExistingTab: false, show: false },
        timeoutMs: 10_000,
      });
      expect(contexts[1]!.page.waitForLoadState).toHaveBeenCalledWith("load", { timeout: 1_000 });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a tab that never applies its viewport does not hold up other tabs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const other = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const wedged = Promise.withResolvers<void>();
      const resized = Promise.withResolvers<unknown>();
      contexts[0]!.page.setViewportSize.mockImplementation(() => {
        wedged.resolve();
        return new Promise(() => {});
      });
      contexts[1]!.page.setViewportSize.mockImplementation(async (size) => resized.resolve(size));
      const { threadId } = scope.thread;
      const viewport = { _tag: "freeform", width: 900, height: 700 } as const;
      yield* manager.resize({ threadId, tabId, viewport });
      yield* Effect.promise(() => wedged.promise);
      yield* manager.resize({ threadId, tabId: PreviewTabId.make(other.tabId!), viewport });
      expect(yield* Effect.promise(() => resized.promise)).toEqual({ width: 900, height: 700 });

      // Closing the wedged tab does not wait for its resize either.
      const closed = Promise.withResolvers<void>();
      contexts[0]!.page.on("close", () => closed.resolve());
      yield* manager.close({ threadId, tabId });
      yield* Effect.promise(() => closed.promise);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "enforces the global download disk quota via LRU eviction across tabs and rejects single downloads exceeding the cap",
  () => {
    const cappedLayer = ServerBrowser.makeLayerForTest({ maxTotalDownloadBytes: 100 }).pipe(
      Layer.provideMerge(dependencies),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        const fs = yield* FileSystem.FileSystem;
        yield* Effect.yieldNow;

        const openA = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        const openB = yield* broker.invoke<PreviewAutomationStatus>({
          scope: asSession("agent-b"),
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        const tabA = PreviewTabId.make(openA.tabId!);
        const tabB = PreviewTabId.make(openB.tabId!);
        const pageA = contexts[0]!.page;
        const pageB = contexts[1]!.page;
        const stagingDir = yield* fs.makeTempDirectoryScoped();
        let downloadSequence = 0;

        const emitDownload = (
          page: ReturnType<typeof makeContext>["page"],
          fileName: string,
          sizeBytes: number,
        ) =>
          Effect.gen(function* () {
            const original = `${stagingDir}/${++downloadSequence}-${fileName}`;
            yield* fs.writeFileString(original, "x".repeat(sizeBytes));
            const deleted = Promise.withResolvers<void>();
            page.emit("download", {
              failure: async () => null,
              path: async () => original,
              delete: async () => {
                await NodeFSP.rm(original, { force: true });
                deleted.resolve();
              },
              saveAs: (dest: string) => NodeFSP.copyFile(original, dest),
              suggestedFilename: () => fileName,
              url: () => `https://example.test/${fileName}`,
            });
            yield* Effect.promise(() => deleted.promise);
          });

        const getDownloads = (session: typeof scope, tabId: PreviewTabId) =>
          broker
            .invoke<PreviewAutomationStatus>({
              scope: session,
              tabId,
              operation: "status",
              input: {},
            })
            .pipe(Effect.map((status) => status.downloads ?? []));

        // 45 + 45 = 90 bytes <= 100-byte global cap: both survive.
        yield* emitDownload(pageA, "a1.bin", 45);
        yield* emitDownload(pageB, "b1.bin", 45);
        const a1Path = (yield* getDownloads(scope, tabA))[0]!.path;
        const b1Path = (yield* getDownloads(asSession("agent-b"), tabB))[0]!.path;
        expect(yield* fs.exists(a1Path)).toBe(true);
        expect(yield* fs.exists(b1Path)).toBe(true);

        // Adding 30 bytes on tab A (120 > 100) evicts oldest global download a1.bin (remaining 75 <= 100).
        yield* emitDownload(pageA, "a2.bin", 30);
        expect(yield* fs.exists(a1Path)).toBe(false);
        expect(yield* fs.exists(b1Path)).toBe(true);
        const downloadsAfterA2 = yield* getDownloads(scope, tabA);
        expect(downloadsAfterA2.map((item) => item.fileName)).toEqual(["a2.bin"]);
        const a2Path = downloadsAfterA2[0]!.path;
        expect(yield* fs.exists(a2Path)).toBe(true);

        // Single download > 100 bytes fails cleanly without evicting existing downloads.
        yield* emitDownload(pageB, "too-big.bin", 101);
        expect(yield* fs.exists(b1Path)).toBe(true);
        expect(yield* fs.exists(a2Path)).toBe(true);
        expect((yield* getDownloads(asSession("agent-b"), tabB)).map((d) => d.fileName)).toEqual([
          "b1.bin",
        ]);
        expect((yield* getDownloads(scope, tabA)).map((d) => d.fileName)).toEqual(["a2.bin"]);

        // Adding 40 bytes on tab B (45 + 30 + 40 = 115 > 100) evicts LRU b1.bin (remaining 70 <= 100).
        yield* emitDownload(pageB, "b2.bin", 40);
        expect(yield* fs.exists(b1Path)).toBe(false);
        expect(yield* fs.exists(a2Path)).toBe(true);
        expect((yield* getDownloads(asSession("agent-b"), tabB)).map((d) => d.fileName)).toEqual([
          "b2.bin",
        ]);

        // Closing tab B frees its 40 bytes from global quota so tab A can save 65 bytes (30 + 65 = 95 <= 100) without evicting a2.bin.
        yield* manager.close({ threadId: scope.thread.threadId, tabId: tabB });
        yield* Effect.yieldNow;
        yield* emitDownload(pageA, "a3.bin", 65);
        expect(yield* fs.exists(a2Path)).toBe(true);
        expect((yield* getDownloads(scope, tabA)).map((d) => d.fileName)).toEqual([
          "a2.bin",
          "a3.bin",
        ]);
      }),
    ).pipe(Effect.provide(cappedLayer));
  },
);

it.effect(
  "keeps failed download removals charged against quota, retries them later, and refuses cap breaches",
  () => {
    const warnings: Array<string> = [];
    const captureLogger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(String(message));
    });
    const loggerLayer = Logger.layer([captureLogger], { mergeWithExisting: false });
    const cappedLayer = ServerBrowser.makeLayerForTest({ maxTotalDownloadBytes: 100 }).pipe(
      Layer.provideMerge(dependencies),
      Layer.provideMerge(loggerLayer),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* Effect.yieldNow;

        const openA = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        const openB = yield* broker.invoke<PreviewAutomationStatus>({
          scope: asSession("agent-b"),
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        const openC = yield* broker.invoke<PreviewAutomationStatus>({
          scope: asSession("agent-c"),
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        const tabA = PreviewTabId.make(openA.tabId!);
        const tabB = PreviewTabId.make(openB.tabId!);
        const tabC = PreviewTabId.make(openC.tabId!);
        const pageA = contexts[0]!.page;
        const pageB = contexts[1]!.page;
        const pageC = contexts[2]!.page;
        const stagingDir = yield* fs.makeTempDirectoryScoped();
        const downloadsRoot = NodePath.join(config.stateDir, "server-browser", "downloads");
        let downloadSequence = 0;

        const emitDownload = (
          page: ReturnType<typeof makeContext>["page"],
          fileName: string,
          sizeBytes: number,
        ) =>
          Effect.gen(function* () {
            const original = `${stagingDir}/${++downloadSequence}-${fileName}`;
            yield* fs.writeFileString(original, "x".repeat(sizeBytes));
            const deleted = Promise.withResolvers<void>();
            page.emit("download", {
              failure: async () => null,
              path: async () => original,
              delete: async () => {
                await NodeFSP.rm(original, { force: true });
                deleted.resolve();
              },
              saveAs: (dest: string) => NodeFSP.copyFile(original, dest),
              suggestedFilename: () => fileName,
              url: () => `https://example.test/${fileName}`,
            });
            yield* Effect.promise(() => deleted.promise);
          });

        const getDownloads = (session: typeof scope, tabId: PreviewTabId) =>
          broker
            .invoke<PreviewAutomationStatus>({
              scope: session,
              tabId,
              operation: "status",
              input: {},
            })
            .pipe(Effect.map((status) => status.downloads ?? []));

        const diskBytesUnder = async (root: string): Promise<number> => {
          const entries = await NodeFSP.readdir(root, { withFileTypes: true }).catch(() => []);
          let total = 0;
          for (const entry of entries) {
            const full = NodePath.join(root, entry.name);
            if (entry.isDirectory()) total += await diskBytesUnder(full);
            else if (entry.isFile()) total += (await NodeFSP.stat(full)).size;
          }
          return total;
        };

        yield* emitDownload(pageA, "a.bin", 45);
        yield* emitDownload(pageB, "b.bin", 45);
        const aPath = (yield* getDownloads(scope, tabA))[0]!.path;
        const bPath = (yield* getDownloads(asSession("agent-b"), tabB))[0]!.path;
        const dirA = NodePath.dirname(aPath);
        const dirB = NodePath.dirname(bPath);
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.chmod(dirA, 0o700).catch(() => undefined)),
        );

        // Make A's directory read-only so eviction of A fails with EACCES.
        yield* Effect.promise(() => NodeFSP.chmod(dirA, 0o500));

        // Saving C (30 B): A fails removal (stays charged and indexed), B is evicted (45 B freed), C fits (75 B <= 100 B).
        yield* emitDownload(pageC, "c.bin", 30);
        expect(warnings.some((message) => /eviction failed/i.test(message))).toBe(true);
        expect(yield* fs.exists(aPath)).toBe(true);
        expect(yield* fs.exists(bPath)).toBe(false);
        expect(yield* fs.exists(dirB)).toBe(false);
        const aDownloads = yield* getDownloads(scope, tabA);
        const bDownloads = yield* getDownloads(asSession("agent-b"), tabB);
        const cDownloads = yield* getDownloads(asSession("agent-c"), tabC);
        expect(aDownloads.map((item) => item.fileName)).toEqual(["a.bin"]);
        expect(bDownloads).toEqual([]);
        expect(cDownloads.map((item) => item.fileName)).toEqual(["c.bin"]);
        expect(yield* Effect.promise(() => diskBytesUnder(downloadsRoot))).toBe(75);

        // Saving D (60 B) while A (45 B) cannot be removed would breach the 100 B cap (45 + 60 > 100):
        // D is rejected cleanly without evicting C, and disk + index stay at 75 B.
        yield* emitDownload(pageC, "d.bin", 60);
        expect(
          warnings.some((message) => /rejected because disk quota cleanup/i.test(message)),
        ).toBe(true);
        expect(
          (yield* getDownloads(asSession("agent-c"), tabC)).map((item) => item.fileName),
        ).toEqual(["c.bin"]);
        expect(yield* Effect.promise(() => diskBytesUnder(downloadsRoot))).toBe(75);

        // Closing tab A while dirA is read-only keeps A's 45 B charged until deletion succeeds.
        yield* manager.close({ threadId: scope.thread.threadId, tabId: tabA });
        yield* Effect.yieldNow;
        yield* emitDownload(pageC, "d-while-locked.bin", 60);
        expect(warnings.some((message) => /cleanup failed on tab close/i.test(message))).toBe(true);
        expect(yield* fs.exists(aPath)).toBe(true);
        expect(
          (yield* getDownloads(asSession("agent-c"), tabC)).map((item) => item.fileName),
        ).toEqual(["c.bin"]);
        expect(yield* Effect.promise(() => diskBytesUnder(downloadsRoot))).toBe(75);

        // Once dirA becomes writable again, the next save retries and deletes A (and its empty dir),
        // freeing the 45 B so D (60 B) fits alongside C (30 B) at 90 B <= 100 B.
        yield* Effect.promise(() => NodeFSP.chmod(dirA, 0o700));
        yield* emitDownload(pageC, "d-after-unlock.bin", 60);
        expect(yield* fs.exists(aPath)).toBe(false);
        expect(yield* fs.exists(dirA)).toBe(false);
        expect(
          (yield* getDownloads(asSession("agent-c"), tabC)).map((item) => item.fileName),
        ).toEqual(["c.bin", "d-after-unlock.bin"]);
        expect(yield* Effect.promise(() => diskBytesUnder(downloadsRoot))).toBe(90);
      }),
    ).pipe(Effect.provide(cappedLayer));
  },
);

it.effect(
  "refreshes LRU recency on observable download retrieval and cleans up evicted empty directories",
  () => {
    const cappedLayer = ServerBrowser.makeLayerForTest({ maxTotalDownloadBytes: 100 }).pipe(
      Layer.provideMerge(dependencies),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* Broker.PreviewAutomationBroker;
        const fs = yield* FileSystem.FileSystem;
        yield* Effect.yieldNow;

        const openA = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        const openB = yield* broker.invoke<PreviewAutomationStatus>({
          scope: asSession("agent-b"),
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        const openC = yield* broker.invoke<PreviewAutomationStatus>({
          scope: asSession("agent-c"),
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        const tabA = PreviewTabId.make(openA.tabId!);
        const tabB = PreviewTabId.make(openB.tabId!);
        const tabC = PreviewTabId.make(openC.tabId!);
        const pageA = contexts[0]!.page;
        const pageB = contexts[1]!.page;
        const pageC = contexts[2]!.page;
        const stagingDir = yield* fs.makeTempDirectoryScoped();
        let downloadSequence = 0;

        const emitDownload = (
          page: ReturnType<typeof makeContext>["page"],
          fileName: string,
          sizeBytes: number,
        ) =>
          Effect.gen(function* () {
            const original = `${stagingDir}/${++downloadSequence}-${fileName}`;
            yield* fs.writeFileString(original, "x".repeat(sizeBytes));
            const deleted = Promise.withResolvers<void>();
            page.emit("download", {
              failure: async () => null,
              path: async () => original,
              delete: async () => {
                await NodeFSP.rm(original, { force: true });
                deleted.resolve();
              },
              saveAs: (dest: string) => NodeFSP.copyFile(original, dest),
              suggestedFilename: () => fileName,
              url: () => `https://example.test/${fileName}`,
            });
            yield* Effect.promise(() => deleted.promise);
          });

        const getDownloads = (session: typeof scope, tabId: PreviewTabId) =>
          broker
            .invoke<PreviewAutomationStatus>({
              scope: session,
              tabId,
              operation: "status",
              input: {},
            })
            .pipe(Effect.map((status) => status.downloads ?? []));

        // Save A (45 B), then B (45 B).
        yield* emitDownload(pageA, "a.bin", 45);
        yield* emitDownload(pageB, "b.bin", 45);
        const bPath = (yield* getDownloads(asSession("agent-b"), tabB))[0]!.path;
        const dirB = NodePath.dirname(bPath);

        // Observe/access A after B via preview_status, making A more recently used than B.
        const aPath = (yield* getDownloads(scope, tabA))[0]!.path;
        expect(yield* fs.exists(aPath)).toBe(true);
        expect(yield* fs.exists(bPath)).toBe(true);

        // Save C (30 B): true LRU evicts B (not A) and removes B's newly empty directory.
        yield* emitDownload(pageC, "c.bin", 30);
        expect(yield* fs.exists(bPath)).toBe(false);
        expect(yield* fs.exists(dirB)).toBe(false);
        expect(yield* fs.exists(aPath)).toBe(true);
        expect(
          (yield* getDownloads(asSession("agent-b"), tabB)).map((item) => item.fileName),
        ).toEqual([]);
        expect((yield* getDownloads(scope, tabA)).map((item) => item.fileName)).toEqual(["a.bin"]);
        const cDownloads = yield* getDownloads(asSession("agent-c"), tabC);
        expect(cDownloads.map((item) => item.fileName)).toEqual(["c.bin"]);
        expect(yield* fs.exists(cDownloads[0]!.path)).toBe(true);
      }),
    ).pipe(Effect.provide(cappedLayer));
  },
);

it.effect.each([
  "http://169.254.169.254/latest/meta-data/",
  "https://169.254.170.2/v2/credentials",
  "http://0xa9fea9fe/latest/meta-data/",
  "http://2852039166/latest/meta-data/",
  "http://[fe80::1]/",
  "http://[febf:ffff::1]/",
  "http://[::ffff:169.254.169.254]/",
  "http://[::ffff:a9fe:a9fe]/",
])("blocks link-local metadata URL %s on open, navigate, and download", (blockedUrl) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const fs = yield* FileSystem.FileSystem;

      // preview_open rejects before creating any new browser context or navigating.
      const openError = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { url: blockedUrl, reuseExistingTab: false, show: false },
        })
        .pipe(Effect.flip);
      expect(openError._tag).toBe("PreviewAutomationExecutionError");
      expect(openError.message).toMatch(/link-local metadata/i);
      expect(contexts).toHaveLength(1);

      // preview_navigate rejects without calling page.goto.
      const navError = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: blockedUrl },
        })
        .pipe(Effect.flip);
      expect(navError._tag).toBe("PreviewAutomationExecutionError");
      expect(navError.message).toMatch(/link-local metadata/i);
      expect(contexts[0]!.page.goto).not.toHaveBeenCalled();

      // Downloads originating from link-local metadata URLs are dropped and cleaned up.
      const original = `${yield* fs.makeTempDirectoryScoped()}/meta-download`;
      yield* fs.writeFileString(original, "secret-token");
      let saved = false;
      const deleted = Promise.withResolvers<void>();
      contexts[0]!.page.emit("download", {
        failure: async () => null,
        path: async () => original,
        delete: async () => {
          await NodeFSP.rm(original, { force: true });
          deleted.resolve();
        },
        saveAs: async () => {
          saved = true;
        },
        suggestedFilename: () => "creds.json",
        url: () => blockedUrl,
      });
      yield* Effect.promise(() => deleted.promise);
      expect(saved).toBe(false);
      expect(yield* fs.exists(original)).toBe(false);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.downloads).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("still allows loopback and non-link-local URLs after metadata IP blocking", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      for (const allowedUrl of [
        "http://127.0.0.1:5173/",
        "http://localhost:5173/",
        "http://[::1]:5173/",
        "https://example.test/",
        "http://169.253.169.254/",
        "http://[fe7f::1]/",
      ]) {
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: allowedUrl },
        });
        expect(status.url).toBe(allowedUrl);
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "blocks link-local metadata IP subresources and redirects at context route and navigation levels",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const ctx = contexts[0]!;

        // Route-level guard aborts link-local metadata subresources/requests with blockedbyclient.
        for (const blockedUrl of [
          "http://169.254.169.254/latest/meta-data/",
          "https://169.254.170.2/v2/credentials",
          "http://[fe80::1]/",
          "http://[::ffff:169.254.169.254]/",
        ]) {
          const outcome = yield* Effect.promise(() => ctx.dispatchRoute(blockedUrl));
          expect(outcome).toEqual({ matched: true, aborted: "blockedbyclient", continued: false });
        }

        // Loopback and ordinary origins bypass the link-local route guard.
        for (const allowedUrl of ["http://127.0.0.1:5173/api", "https://example.test/app.js"]) {
          const outcome = yield* Effect.promise(() => ctx.dispatchRoute(allowedUrl));
          expect(outcome.matched).toBe(false);
        }

        // Route-aborted redirect during navigate surfaces ERR_BLOCKED_BY_CLIENT.
        ctx.page.goto.mockImplementationOnce(async () => {
          const outcome = await ctx.dispatchRoute("http://169.254.169.254/latest/meta-data/");
          if (outcome.aborted === "blockedbyclient") {
            throw new Error("page.goto: net::ERR_BLOCKED_BY_CLIENT at http://169.254.169.254/");
          }
        });
        const routeBlockedError = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "navigate",
            input: { url: "https://example.test/redirect-route" },
          })
          .pipe(Effect.flip);
        expect(routeBlockedError._tag).toBe("PreviewAutomationExecutionError");
        expect(routeBlockedError.message).toMatch(/ERR_BLOCKED_BY_CLIENT/);

        // Server-side 302 redirect committing a link-local URL is stopped, cleared to about:blank, and rejected.
        ctx.page.goto.mockImplementationOnce(async () => {
          const redirectedRequest = {
            url: () => "http://169.254.169.254/latest/meta-data/",
            isNavigationRequest: () => true,
            frame: () => ctx.page,
            redirectedFrom: () => ({ url: () => "https://example.test/redirect-302" }),
          };
          ctx.page.emit("request", redirectedRequest);
          ctx.page.commit("http://169.254.169.254/latest/meta-data/");
          ctx.page.emit("load");
        });
        const redirectError = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "navigate",
            input: { url: "https://example.test/redirect-302" },
          })
          .pipe(Effect.flip);
        expect(redirectError._tag).toBe("PreviewAutomationExecutionError");
        expect(redirectError.message).toMatch(/ERR_BLOCKED_BY_CLIENT/);
        expect(redirectError.message).toMatch(/link-local metadata/i);
        expect(ctx.sessions[0]!.send).toHaveBeenCalledWith("Page.stopLoading");
        expect(ctx.page.url()).toBe("about:blank");

        // Redirect to IPv6 link-local [fe80::1] during preview_open is also blocked and closes the tab.
        initialNavigation = async () => "http://[fe80::1]/";
        const openRedirectError = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: {
              url: "https://example.test/redirect-ipv6",
              reuseExistingTab: false,
              show: false,
            },
          })
          .pipe(Effect.flip);
        expect(openRedirectError._tag).toBe("PreviewAutomationExecutionError");
        expect(openRedirectError.message).toMatch(/link-local metadata/i);
        expect(contexts[1]!.page.isClosed()).toBe(true);

        // Subsequent navigation to an allowed URL recovers cleanly.
        const recovered = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "https://example.test/safe" },
        });
        expect(recovered.url).toBe("https://example.test/safe");
        expect(recovered.loadError).toBeUndefined();
      }),
    ).pipe(Effect.provide(layer)),
);
