import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@hobotnica/contracts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { AgentScope } from "@hobotnica/shared/AgentScope";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { injectHtmlRenderBootstrap } from "@hobotnica/shared/htmlRender";
import { symlinksSupported } from "@hobotnica/shared/testing/symlinks";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Base64 from "effect/encoding/Base64";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import * as MediaFile from "../assets/MediaFile.ts";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { chromium, type Browser, type BrowserContext } from "playwright-core";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import * as HtmlRender from "./HtmlRender.ts";
import { makeProcessProbe, processProbeSource } from "../testUtils/processProbe.ts";
import {
  attachBrowser,
  awaitProcessGroupExit,
  BrowserLauncher,
  hasLiveLinuxProcessGroupMember,
  HtmlRenderBrowserError,
  launchBrowser,
  type LaunchBrowser,
  ProcessGroupAlive,
  withCaptureTimeout,
} from "./headlessChrome.ts";
import * as WarmChromePool from "./warmChromePool.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import { configTest } from "../testUtils/layers.ts";

const layerHtmlRender = (
  executable?: string,
  installed: Effect.Effect<Option.Option<string>> = Effect.succeed(
    Option.fromUndefinedOr(executable),
  ),
  browserLayer: Layer.Layer<never> = Layer.empty,
) =>
  HtmlRender.layer.pipe(
    Layer.provide(browserLayer),
    Layer.provide(
      Layer.succeed(
        PreviewBrowser.PreviewBrowser,
        PreviewBrowser.PreviewBrowser.of({
          executable:
            executable === undefined
              ? Effect.die("This test has no preview browser.")
              : Effect.succeed(executable),
          installed,
        }),
      ),
    ),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(configTest("hobotnica-html-render-")),
    Layer.provideMerge(NodeServices.layer),
  );
const layerTest = layerHtmlRender();

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Stands in for Playwright's Chromium at the launcher seam; pids double as content heights.
const fakeChrome = Effect.fn("HtmlRender.test.fakeChrome")(function* (
  options: {
    readonly holdStartup?: ReadonlyArray<number>;
    readonly holdLoad?: ReadonlyArray<number>;
    readonly holdRetirement?: ReadonlyArray<number>;
  } = {},
) {
  const fakeBrowser = (pid: number) => ({
    pid,
    ready: Deferred.makeUnsafe<void>(),
    starting: Deferred.makeUnsafe<void>(),
    loading: Deferred.makeUnsafe<void>(),
    retiring: Deferred.makeUnsafe<void>(),
    disposed: Deferred.makeUnsafe<void>(),
    loadGate: Deferred.makeUnsafe<void>(),
    retirementGate: Deferred.makeUnsafe<void>(),
    exited: Deferred.makeUnsafe<void>(),
  });
  type FakeBrowser = ReturnType<typeof fakeBrowser>;
  const spawned = yield* Queue.unbounded<FakeBrowser>();
  const loads = yield* Queue.unbounded<FakeBrowser>();
  const live = new Set<number>();
  let peak = 0;
  let count = 0;
  const launch: LaunchBrowser = () =>
    Effect.gen(function* () {
      const child = fakeBrowser(++count);
      live.add(child.pid);
      peak = Math.max(peak, live.size);
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* awaitProcessGroupExit(child.pid, Effect.void);
          yield* Deferred.succeed(child.retiring, undefined);
          if (options.holdRetirement?.includes(child.pid))
            yield* Deferred.await(child.retirementGate);
          live.delete(child.pid);
          yield* Deferred.succeed(child.disposed, undefined);
        }),
      );
      yield* Queue.offer(spawned, child);
      yield* Deferred.succeed(child.starting, undefined);
      if (options.holdStartup?.includes(child.pid)) return yield* Effect.never;
      yield* Deferred.succeed(child.ready, undefined);
      return {
        pid: child.pid,
        isConnected: () => !Deferred.isDoneUnsafe(child.exited),
        disconnected: Deferred.await(child.exited),
        capture: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(child.loading, undefined);
            yield* Queue.offer(loads, child);
            if (options.holdLoad?.includes(child.pid)) yield* Deferred.await(child.loadGate);
            const contentHeight = 100 + child.pid;
            return {
              png: "iVBORw0KGgo=",
              contentHeight,
              capturedHeight: contentHeight,
              consoleMessages: [],
            };
          }),
      };
    });
  const exit = (child: FakeBrowser) => Deferred.succeed(child.exited, undefined);
  return { launch, exit, live, spawned, loads, count: () => count, peak: () => peak };
});

const createTestPool = Effect.fn("HtmlRender.test.createPool")(function* (
  chrome: Effect.Success<ReturnType<typeof fakeChrome>>,
  options: {
    readonly ttlMs?: string;
    readonly rss?: boolean;
    readonly timerInterrupted?: Deferred.Deferred<void>;
    readonly proc?: Pick<FileSystem.FileSystem, "readDirectory" | "readFileString">;
    readonly processGroupAlive?: (pid: number) => Effect.Effect<boolean>;
  } = {},
) {
  const scope = yield* Scope.make();
  const shutdown = Scope.close(scope, Exit.void);
  yield* Effect.addFinalizer(() => shutdown);
  const fs = yield* FileSystem.FileSystem;
  const clock = yield* Clock.Clock;
  const timerInterrupted = options.timerInterrupted;
  const pool = yield* WarmChromePool.make().pipe(
    Effect.provideService(Clock.Clock, {
      ...clock,
      sleep: (duration) =>
        clock
          .sleep(duration)
          .pipe(
            Effect.onInterrupt(() =>
              timerInterrupted && Duration.toMillis(duration) === Number(options.ttlMs)
                ? Deferred.succeed(timerInterrupted, undefined)
                : Effect.void,
            ),
          ),
    }),
    Effect.provideService(BrowserLauncher, chrome.launch),
    Effect.provideService(FileSystem.FileSystem, { ...fs, ...options.proc }),
    Effect.provideService(HostProcess.Platform, options.rss ? "linux" : "darwin"),
    Effect.provideService(
      ProcessGroupAlive,
      options.processGroupAlive ?? (() => Effect.succeed(false)),
    ),
    Effect.provideService(HostProcess.Environment, {
      HOBOTNICA_HTML_PREVIEW_IDLE_TTL_MS: options.ttlMs,
      HOBOTNICA_HTML_PREVIEW_IDLE_RSS_MIB: "1",
    }),
    Scope.provide(scope),
  );
  const preview = pool.withBrowser(
    { executable: "fake-chromium", noSandbox: false, launchersDir: "/unused" },
    (browser) =>
      browser
        .capture({ html: "<p>Hi</p>", width: 728, appearance: "dark", urlFragment: "" })
        .pipe(Effect.as(browser.pid)),
  );
  const next = Queue.take(chrome.spawned);
  const spare = Effect.gen(function* () {
    const browser = yield* next;
    yield* Deferred.await(browser.ready);
    yield* TestClock.adjust(0);
    return browser;
  });
  return { preview, next, spare, shutdown };
});

const procSample = Effect.fn("HtmlRender.test.procSample")(function* () {
  const reads = yield* Queue.unbounded<void>();
  const interrupted = yield* Deferred.make<void>();
  const includeGrandchild = yield* Queue.unbounded<boolean>();
  const proc = FileSystem.makeNoop({
    readDirectory: () => Effect.succeed(["2", "20", "21", "self"]),
    readFileString: (path) => {
      if (path === "/proc/2/status") return Effect.succeed("PPid:\t1\nVmRSS:\t256 kB\n");
      if (path === "/proc/20/status") return Effect.succeed("PPid:\t2\nVmRSS:\t256 kB\n");
      return Queue.offer(reads, undefined).pipe(
        Effect.andThen(Queue.take(includeGrandchild)),
        Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        Effect.map((complete) => `PPid:\t20\n${complete ? "VmRSS:\t600 kB\n" : ""}`),
      );
    },
  });
  return {
    proc: { readDirectory: proc.readDirectory, readFileString: proc.readFileString },
    reads,
    includeGrandchild,
    interrupted,
  };
});

describe("HTML preview Chromium pool", () => {
  it.effect("starts lazily and retires each claimed spare after one capture", () =>
    Effect.gen(function* () {
      const chrome = yield* fakeChrome();
      const { preview, next, spare, shutdown } = yield* createTestPool(chrome);
      expect(chrome.count()).toBe(0);
      expect(yield* preview).toBe(1);
      const cold = yield* next;
      const warm = yield* spare;
      expect(yield* Deferred.isDone(cold.disposed)).toBe(true);
      expect(yield* Deferred.isDone(warm.loading)).toBe(false);
      expect(yield* preview).toBe(warm.pid);
      expect(yield* Deferred.isDone(warm.disposed)).toBe(true);

      const replacement = yield* spare;
      expect(replacement.pid).toBe(3);
      yield* shutdown;
      expect(yield* Deferred.isDone(replacement.disposed)).toBe(true);
      expect(chrome.live.size).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "holds allocation during idle TTL retirement and wakes queued captures on shutdown",
    () =>
      Effect.gen(function* () {
        const chrome = yield* fakeChrome({
          holdRetirement: [2, 4],
          holdLoad: [5, 6],
          holdStartup: [7],
        });
        const { preview, next, spare, shutdown } = yield* createTestPool(chrome, { ttlMs: "1000" });
        const retiringBrowsers = [];
        for (const pid of [1, 3]) {
          expect(yield* preview).toBe(pid);
          yield* next;
          const idle = yield* spare;
          yield* TestClock.adjust("1 second");
          yield* Deferred.await(idle.retiring);
          retiringBrowsers.push(idle);
        }
        const first = yield* preview.pipe(Effect.forkScoped({ startImmediately: true }));
        const fifth = yield* next;
        yield* Deferred.await(fifth.loading);
        const second = yield* preview.pipe(
          Effect.flip,
          Effect.forkScoped({ startImmediately: true }),
        );
        expect(chrome.count()).toBe(5);
        expect([...chrome.live]).toEqual([2, 4, 5]);
        // Process 2 has already exited, but its scope still owns a slot.
        const [firstRetiring, secondRetiring] = retiringBrowsers;
        assert(firstRetiring && secondRetiring);
        yield* Deferred.succeed(firstRetiring.retirementGate, undefined);
        const sixth = yield* next;
        yield* Deferred.await(sixth.loading);
        expect([...chrome.live]).toEqual([4, 5, 6]);

        yield* Deferred.succeed(fifth.loadGate, undefined);
        expect(yield* Fiber.join(first)).toBe(5);
        const seventh = yield* next;
        yield* Deferred.await(seventh.starting);
        const queued = yield* preview.pipe(
          Effect.flip,
          Effect.forkScoped({ startImmediately: true }),
        );
        expect(chrome.count()).toBe(7);
        const closing = yield* shutdown.pipe(Effect.forkScoped({ startImmediately: true }));
        expect(yield* Fiber.join(queued)).toMatchObject({
          reason: "the preview service shut down",
        });
        expect(yield* Fiber.join(second)).toMatchObject({
          reason: "the preview service shut down",
        });
        yield* Deferred.succeed(secondRetiring.retirementGate, undefined);
        yield* Fiber.join(closing);
        expect(chrome.live.size).toBe(0);
        expect(chrome.peak()).toBe(3);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("cancels an active load and an in-progress replacement without leaking", () =>
    Effect.gen(function* () {
      const chrome = yield* fakeChrome({ holdLoad: [2], holdStartup: [3] });
      const { preview, next, spare, shutdown } = yield* createTestPool(chrome);
      yield* preview;
      yield* next;
      const warm = yield* spare;

      const running = yield* preview.pipe(Effect.forkScoped);
      yield* Deferred.await(warm.loading);
      const replacement = yield* next;
      yield* Deferred.await(replacement.starting);
      yield* Fiber.interrupt(running);
      expect(yield* Deferred.isDone(warm.disposed)).toBe(true);
      yield* shutdown;
      expect(yield* Deferred.isDone(replacement.disposed)).toBe(true);
      expect(chrome.live.size).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retires a disconnected spare immediately and falls back to cold", () =>
    Effect.gen(function* () {
      const chrome = yield* fakeChrome();
      const { preview, next, spare } = yield* createTestPool(chrome);
      yield* preview;
      yield* next;
      const warm = yield* spare;
      yield* chrome.exit(warm);
      yield* Deferred.await(warm.disposed);
      expect(yield* preview).toBe(3);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Linux /proc distinguishes a killed descendant awaiting reaping from a live one.
  describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("on Linux", () => {
    it.effect("kills an early-exiting leader's surviving descendant before retirement ends", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const probe = yield* makeProcessProbe;
        const descendant = `process.on("SIGTERM", () => {}); ${processProbeSource(probe.port)}`;
        const leaderSource = [
          `require("node:child_process").spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(descendant)}], { stdio: "ignore" }).unref();`,
          `process.on("SIGTERM", () => process.exit(0));`,
          `setInterval(() => {}, 60_000);`,
        ].join(" ");
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const leader = yield* spawner.spawn(
          ChildProcess.make(yield* HostProcess.ExecutablePath, ["-e", leaderSource], {
            detached: true,
            stdin: "ignore",
          }),
        );
        const pid = yield* probe.started;
        const fakeBrowser = {
          newBrowserCDPSession: async () => ({
            send: async () => ({ processInfo: [{ type: "browser", id: leader.pid }] }),
            detach: async () => {},
          }),
          close: async () => {},
          isConnected: () => true,
          on: () => {},
        } as unknown as Browser;

        const browserScope = yield* Scope.make();
        const browser = yield* attachBrowser(Effect.succeed(fakeBrowser)).pipe(
          Scope.provide(browserScope),
          TestClock.withLive,
        );
        expect(browser.pid).toBe(leader.pid);
        // Exit only the leader so `/proc/<leader>/stat` is gone before retirement runs.
        process.kill(leader.pid, "SIGTERM");
        yield* leader.exitCode;
        expect(yield* fs.readFileString(`/proc/${leader.pid}/stat`).pipe(Effect.option)).toEqual(
          Option.none(),
        );
        yield* Scope.close(browserScope, Exit.void).pipe(TestClock.withLive);
        const status = yield* fs.readFileString(`/proc/${pid}/status`).pipe(Effect.option);
        expect(Option.getOrElse(status, () => "State:\tZ")).toMatch(/^State:\s+Z/m);
        yield* probe.exited;
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  it.effect(
    "bounds stalled PID discovery and capture context setup without blocking interruption",
    () =>
      Effect.gen(function* () {
        let closedBrowsers = 0;
        const stalledPidBrowser = {
          newBrowserCDPSession: () => new Promise(() => {}),
          close: async () => {
            closedBrowsers += 1;
          },
          isConnected: () => true,
          on: () => {},
        } as unknown as Browser;

        const interruptedLaunch = yield* attachBrowser(Effect.succeed(stalledPidBrowser)).pipe(
          Effect.scoped,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* TestClock.adjust("1 second");
        yield* Fiber.interrupt(interruptedLaunch);
        expect(closedBrowsers).toBe(1);

        const timedOutLaunch = yield* attachBrowser(Effect.succeed(stalledPidBrowser)).pipe(
          Effect.scoped,
          Effect.flip,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* TestClock.adjust("5 seconds");
        const launchError = yield* Fiber.join(timedOutLaunch);
        expect(launchError).toBeInstanceOf(HtmlRenderBrowserError);
        expect(launchError.reason).toBe("the browser did not reply after launch");
        expect(closedBrowsers).toBe(2);

        const contextRequests = yield* Queue.unbounded<void>();
        const resolvers: Array<(context: BrowserContext) => void> = [];
        const stalledContextBrowser = {
          newBrowserCDPSession: () => Promise.reject(new Error("no cdp")),
          newContext: () => {
            Queue.offerUnsafe(contextRequests, undefined);
            return new Promise<BrowserContext>((resolve) => {
              resolvers.push(resolve);
            });
          },
          close: async () => {
            closedBrowsers += 1;
          },
          isConnected: () => true,
          on: () => {},
        } as unknown as Browser;

        const browser = yield* attachBrowser(Effect.succeed(stalledContextBrowser));
        expect(browser.pid).toBe(0);

        const timedOutCapture = yield* withCaptureTimeout(
          browser.capture({ html: "<p>Hi</p>", width: 728, appearance: "dark", urlFragment: "" }),
        ).pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
        yield* Queue.take(contextRequests);
        yield* TestClock.adjust("5 seconds");
        const captureError = yield* Fiber.join(timedOutCapture);
        expect(captureError).toBeInstanceOf(HtmlRenderBrowserError);
        expect(captureError.reason).toBe("creating the capture context did not reply");

        let closedLateContext = 0;
        resolvers.shift()?.({
          close: async () => {
            closedLateContext += 1;
          },
        } as unknown as BrowserContext);
        yield* Effect.promise(() => Promise.resolve());
        expect(closedLateContext).toBe(1);

        const interruptedCapture = yield* withCaptureTimeout(
          browser.capture({ html: "<p>Hi</p>", width: 728, appearance: "dark", urlFragment: "" }),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Queue.take(contextRequests);
        yield* Fiber.interrupt(interruptedCapture);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("skips incomplete RSS snapshots and drains an oversized idle process tree", () =>
    Effect.gen(function* () {
      const chrome = yield* fakeChrome();
      const { proc, reads, includeGrandchild } = yield* procSample();
      const { preview, next, spare } = yield* createTestPool(chrome, { rss: true, proc });
      yield* preview;
      yield* next;
      const warm = yield* spare;
      yield* TestClock.adjust("10 seconds");
      yield* Queue.take(reads);
      yield* Queue.offer(includeGrandchild, false);
      yield* TestClock.adjust("10 seconds");
      yield* Queue.take(reads);
      expect(yield* Deferred.isDone(warm.retiring)).toBe(false);
      yield* Queue.offer(includeGrandchild, true);
      yield* Deferred.await(warm.disposed);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("interrupts an in-flight RSS scan and clears the spare timer on claim", () =>
    Effect.gen(function* () {
      const chrome = yield* fakeChrome({ holdLoad: [2] });
      const { proc, reads, interrupted } = yield* procSample();
      const timerInterrupted = yield* Deferred.make<void>();
      const { preview, next, spare } = yield* createTestPool(chrome, {
        ttlMs: "11000",
        rss: true,
        proc,
        timerInterrupted,
      });
      yield* preview;
      yield* next;
      const warm = yield* spare;
      yield* TestClock.adjust("10 seconds");
      yield* Queue.take(reads);
      const capture = yield* preview.pipe(Effect.forkScoped);
      yield* Deferred.await(warm.loading);
      yield* TestClock.adjust(0);
      expect(yield* Deferred.isDone(interrupted)).toBe(true);
      expect(yield* Deferred.isDone(timerInterrupted)).toBe(true);
      yield* TestClock.adjust("1 second");
      expect(capture.pollUnsafe()).toBeUndefined();
      expect(yield* Deferred.isDone(warm.retiring)).toBe(false);
      yield* Deferred.succeed(warm.loadGate, undefined);
      expect(yield* Fiber.join(capture)).toBe(warm.pid);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  it.effect(
    "keeps a browser allocation reserved until POSIX confirms no live group members remain",
    () =>
      Effect.gen(function* () {
        const chrome = yield* fakeChrome({ holdLoad: [2, 3] });
        let stuckAlive = true;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            stuckAlive = false;
          }),
        );
        const { preview } = yield* createTestPool(chrome, {
          processGroupAlive: (pid) => Effect.sync(() => pid === 1 && stuckAlive),
        });

        const first = yield* preview.pipe(Effect.forkScoped);
        const firstLoad = yield* Queue.take(chrome.loads);
        expect(firstLoad.pid).toBe(1);
        yield* TestClock.adjust(0);
        // Capture 1 finished its page work, but retirement stays held while group 1 has a live member.
        const second = yield* preview.pipe(Effect.forkScoped);
        const secondLoad = yield* Queue.take(chrome.loads);
        expect(secondLoad.pid).toBe(2);
        const third = yield* preview.pipe(Effect.forkScoped);
        const thirdLoad = yield* Queue.take(chrome.loads);
        expect(thirdLoad.pid).toBe(3);
        const fourth = yield* preview.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        expect(chrome.count()).toBe(3);
        expect(yield* Queue.size(chrome.loads)).toBe(0);
        expect(yield* Fiber.join(first).pipe(Effect.timeoutOption(0))).toEqual(Option.none());

        stuckAlive = false;
        yield* TestClock.adjust("50 millis");
        expect(yield* Fiber.join(first)).toBe(1);
        const fourthLoad = yield* Queue.take(chrome.loads);
        expect(fourthLoad.pid).toBe(4);
        yield* Deferred.succeed(secondLoad.loadGate, undefined);
        yield* Deferred.succeed(thirdLoad.loadGate, undefined);
        expect(yield* Fiber.join(second)).toBe(2);
        expect(yield* Fiber.join(third)).toBe(3);
        expect(yield* Fiber.join(fourth)).toBe(4);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "treats Linux process-group zombies as exited while keeping uninterruptible members live",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stats: Record<string, string> = {
          "/proc/42/stat": "42 (chrome) Z 1 42 42 0 -1 0",
          "/proc/99/stat": "99 (chrome (gpu) 2) D 1 42 42 0 -1 0",
          "/proc/100/stat": "100 (other) S 1 100 100 0 -1 0",
        };
        const mockProc = (entries: ReadonlyArray<string>) =>
          ({
            ...fs,
            readDirectory: () => Effect.succeed([...entries]),
            readFileString: (file: string) =>
              stats[file] === undefined
                ? Effect.fail(new Error("ENOENT") as never)
                : Effect.succeed(stats[file]!),
          }) as FileSystem.FileSystem;

        expect(
          yield* hasLiveLinuxProcessGroupMember(42).pipe(
            Effect.provideService(FileSystem.FileSystem, mockProc(["42", "99", "100"])),
          ),
        ).toBe(true);
        expect(
          yield* hasLiveLinuxProcessGroupMember(42).pipe(
            Effect.provideService(FileSystem.FileSystem, mockProc(["42", "100"])),
          ),
        ).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("HTML preview capture concurrency", () => {
  it.effect("queues a third preview until one of two active captures finishes", () =>
    Effect.gen(function* () {
      const chrome = yield* fakeChrome({ holdLoad: [1, 2, 3, 4] });
      const browserLayer = Layer.succeed(BrowserLauncher, chrome.launch);
      yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        const preview = htmlRender.preview({ html: "<p>Hi</p>" });
        const first = yield* preview.pipe(Effect.forkScoped);
        const firstLoad = yield* Queue.take(chrome.loads);
        const second = yield* preview.pipe(Effect.forkScoped);
        const secondLoad = yield* Queue.take(chrome.loads);
        const third = yield* preview.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust(0);
        expect(chrome.count()).toBe(2);
        expect(yield* Queue.size(chrome.loads)).toBe(0);

        yield* Deferred.succeed(firstLoad.loadGate, undefined);
        expect((yield* Fiber.join(first)).contentHeight).toBe(101);
        const thirdLoad = yield* Queue.take(chrome.loads);
        expect(chrome.peak()).toBeLessThanOrEqual(3);
        yield* Deferred.succeed(secondLoad.loadGate, undefined);
        yield* Deferred.succeed(thirdLoad.loadGate, undefined);
        expect((yield* Fiber.join(second)).contentHeight).toBe(102);
        expect((yield* Fiber.join(third)).contentHeight).toBe(100 + thirdLoad.pid);
      }).pipe(
        Effect.provide(layerHtmlRender("fake-chromium", undefined, browserLayer)),
        Effect.provideService(ProcessGroupAlive, () => Effect.succeed(false)),
      );
    }),
  );

  it.effect.each(["starting", "ready"] as const)(
    "captures two simultaneous previews while the spare is %s",
    (state) =>
      Effect.gen(function* () {
        const chrome = yield* fakeChrome({
          holdStartup: state === "starting" ? [2] : [],
          holdLoad: [2, 3, 4],
        });
        const browserLayer = Layer.succeed(BrowserLauncher, chrome.launch);
        yield* Effect.gen(function* () {
          const htmlRender = yield* HtmlRender.HtmlRender;
          const preview = htmlRender.preview({ html: "<p>Hi</p>" });
          expect((yield* preview).contentHeight).toBe(101);
          yield* Queue.take(chrome.loads);
          yield* Queue.take(chrome.spawned);
          const spare = yield* Queue.take(chrome.spawned);
          yield* Deferred.await(state === "starting" ? spare.starting : spare.ready);
          yield* TestClock.adjust(0);

          const gate = yield* Deferred.make<void>();
          const both = yield* Effect.forEach(
            [preview, preview],
            (request) => Deferred.await(gate).pipe(Effect.andThen(request)),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkScoped);
          yield* Deferred.succeed(gate, undefined);
          const first = yield* Queue.take(chrome.loads);
          const second = yield* Queue.take(chrome.loads);
          const captures = [first.pid, second.pid].sort((a, b) => a - b);
          if (state === "starting") {
            expect(captures).toEqual([3, 4]);
          } else {
            expect(captures[0]).toBe(2);
            expect(captures[1]).toBeGreaterThan(2);
          }
          yield* Deferred.succeed(first.loadGate, undefined);
          yield* Deferred.succeed(second.loadGate, undefined);
          expect((yield* Fiber.join(both)).map((result) => result.contentHeight).sort()).toEqual(
            captures.map((pid) => 100 + pid),
          );
          expect(yield* Deferred.isDone(spare.disposed)).toBe(state === "ready");
          expect(chrome.peak()).toBe(3);
        }).pipe(
          Effect.provide(layerHtmlRender("fake-chromium", undefined, browserLayer)),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(ProcessGroupAlive, () => Effect.succeed(false)),
        );
      }),
  );
});

describe("HtmlRender", () => {
  it.effect("skips local file lookup for image examples in text and comments", () =>
    Effect.gen(function* () {
      const htmlRender = yield* HtmlRender.HtmlRender;
      const example = '<img src="/example/chart.png">';
      const noLookup = Effect.die("Text alone must not require a workspace");
      for (const html of [
        `<!-- ${example} --><code>&lt;img src="/example/chart.png"&gt;</code>`,
        `<div title="url(/example/chart.png)" aria-label="/example/chart.png"></div>`,
        `<svg><foreignObject><textarea/>Example: ${example}</textarea></foreignObject></svg>`,
        `<math><mtext><textarea/>${example}</textarea></mtext></math>`,
        `<title>${example}</title><textarea>${example}</textarea><plaintext>${example}`,
      ]) {
        expect(yield* htmlRender.prepare(html, noLookup)).toContain(html);
      }
      yield* htmlRender.prepare(`<${"a".repeat(1_000_000)}<p>`, noLookup);
      for (const prefix of ["<svg><mi><title/></mi></svg>", "<math><title/></math>"]) {
        const error = yield* htmlRender
          .prepare(prefix + example, Effect.succeed(null))
          .pipe(Effect.flip);
        expect(error).toBeInstanceOf(HtmlRender.HtmlRenderLocalImageAccessError);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("inlines local images by absolute path and leaves URLs and relative paths alone", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "hobotnica-html-images-",
      });
      const png = path.join(directory, "shot.png");
      const ampersandPng = path.join(directory, "a&b.png");
      const copyPng = path.join(directory, "a&copy.png");
      const literalEntityPng = path.join(directory, "a&amp;b.png");
      const svg = path.join(directory, "logo.svg");
      const encodedPng = path.join(directory, "sh%6Ft.png");
      const literalPercent = path.join(directory, "100%25.png");
      const ampersandPngBytes = new Uint8Array([...PNG_BYTES, 0x01]);
      const commented = `<!-- 📸\r\n<img src="/hobotnica-missing/shot.png"> -->`;
      const quotedInText = `<p>Saved as "${png}"; delete '/hobotnica-missing/old.png' first.</p>`;
      const quotedInAttr = `<div title="Saved as '${png}' or url(/hobotnica-missing/old.png)" alt="/hobotnica-missing/whole.png">Done</div>`;
      const quotedInTitle = `<title>Shots "${png}" and '/hobotnica-missing/title.png'</title>`;
      const quotedInTextareaBody = `Saved as "${png}" and '/hobotnica-missing/body.png'`;
      yield* fileSystem.writeFile(png, PNG_BYTES);
      yield* fileSystem.writeFile(ampersandPng, ampersandPngBytes);
      yield* fileSystem.writeFile(copyPng, PNG_BYTES);
      yield* fileSystem.writeFile(literalEntityPng, PNG_BYTES);
      yield* fileSystem.writeFile(literalPercent, PNG_BYTES);
      yield* fileSystem.writeFileString(svg, "<svg/>");
      const kept = [
        "https://example.com/a.png",
        "//cdn.example.com/b.png",
        "/&#47;cdn.example.com/image.png",
        "file:///\\server/share/a.png",
        "./c.png",
        "data:image/png;base64,AAAA",
      ];

      const prepared = yield* htmlRender.prepare(
        [
          `<!doctype html><html><head>${quotedInTitle}</head><body>`,
          `${commented}<img src="${path.join(directory, "sh&#111;t.png")}"><img src="${encodedPng}"><img src="${svg}#svgView(viewBox(0,0,64,64))"><div style="background:url(${svg})"></div><div style="background:url(${svg}#mark)"></div>`,
          `<img src="${literalEntityPng}"><div style="background:url(${literalEntityPng})"></div>`,
          `<img alt="literal ampersand" src="${path.join(directory, "a&amp;copy.png")}">`,
          `<style>.shot{background:url(${literalEntityPng})}</style>`,
          `${quotedInText}${quotedInAttr}<style data-base=/assets/>.hero{background:url(${png})}</style>`,
          `<textarea title="Saved to '/hobotnica-missing/attr.png'" style="background:url(${png})">${quotedInTextareaBody}</textarea>`,
          `<svg xmlns="http://www.w3.org/2000/svg"><title/></svg><title>Also '/hobotnica-missing/second-title.png'</title><img alt="after svg" src="${png}">`,
          `<svg><title>Icon</svg><img alt="after unclosed svg title" src="${png}">`,
          `<svg><script/></svg><svg><style data-base=/assets/>.s{background:url(${png})}</style></svg><img alt="after svg script and style" src="${png}">`,
          `<svg><script><![CDATA[const icon = "<svg></svg>"; new Image().src = "${png}";]]></script></svg>`,
          `<!--><img src="${png}"><!-- note --!><img src="${png}">`,
          `<script>const marker = '<!--'; const shots = ['${png}', \`${svg}\`, '${literalPercent}', '${literalEntityPng}'];</script>`,
          ...kept.map((src) => `<img src="${src}">`),
          "</body></html>",
        ].join(""),
      );

      const pngUri = `data:image/png;base64,${Base64.encode(PNG_BYTES)}`;
      const ampersandPngUri = `data:image/png;base64,${Base64.encode(ampersandPngBytes)}`;
      const svgUri = `data:image/svg+xml;base64,${Base64.encode("<svg/>")}`;
      expect(prepared).toContain(`${commented}<img src="${pngUri}"><img src="${pngUri}">`);
      expect(prepared).toContain(`<img src="${ampersandPngUri}">`);
      expect(prepared).toContain(`<img alt="literal ampersand" src="${pngUri}">`);
      expect(prepared).toContain(`<img src="${svgUri}#svgView(viewBox(0,0,64,64))">`);
      expect(prepared).toContain(`<!--><img src="${pngUri}"><!-- note --!><img src="${pngUri}">`);
      expect(prepared).toContain(`url(${svgUri})`);
      expect(prepared).toContain(`url(${svgUri}#mark)`);
      expect(prepared).toContain(`<div style="background:url(${ampersandPngUri})"></div>`);
      expect(prepared).toContain(`<style>.shot{background:url(${pngUri})}</style>`);
      expect(prepared).toContain(
        `${quotedInText}${quotedInAttr}<style data-base=/assets/>.hero{background:url(${pngUri})}</style>`,
      );
      expect(prepared).toContain(`['${pngUri}', \`${svgUri}\`, '${pngUri}', '${pngUri}']`);
      expect(prepared).toContain(
        `<textarea title="Saved to '/hobotnica-missing/attr.png'" style="background:url(${pngUri})">${quotedInTextareaBody}</textarea>`,
      );
      expect(prepared).toContain(quotedInTitle);
      expect(prepared).toContain(`<img alt="after svg" src="${pngUri}">`);
      expect(prepared).toContain(`<img alt="after unclosed svg title" src="${pngUri}">`);
      expect(prepared).toContain(
        `<svg><script/></svg><svg><style data-base=/assets/>.s{background:url(${pngUri})}</style></svg><img alt="after svg script and style" src="${pngUri}">`,
      );
      expect(prepared).toContain(`new Image().src = "${pngUri}";]]>`);
      expect(
        prepared
          .replace(quotedInText, "")
          .replace(quotedInAttr, "")
          .replace(quotedInTitle, "")
          .replace(quotedInTextareaBody, ""),
      ).not.toContain(directory);
      for (const src of kept) expect(prepared).toContain(`<img src="${src}">`);
      expect(prepared.indexOf("<head>")).toBeLessThan(
        prepared.indexOf('<style id="hobotnica-theme">'),
      );
      expect(prepared.indexOf('<style id="hobotnica-theme">')).toBeLessThan(
        prepared.indexOf("<title>"),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reads HTML files and inlines images from paths with spaces and file:/// URIs", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const threadId = ThreadId.make("thread-html-spaces");
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "hobotnica-html-spaces-" });
      const spacedDir = path.join(root, "John Doe");
      yield* fileSystem.makeDirectory(spacedDir, { recursive: true });
      const png = path.join(spacedDir, "my chart.png");
      const page = path.join(spacedDir, "my report.html");
      yield* fileSystem.writeFile(png, PNG_BYTES);
      const pngFileUrl = (yield* path.toFileUrl(png)).href;
      const pageFileUrl = (yield* path.toFileUrl(page)).href;
      const html = `<!doctype html><html><head><style>.a{background:url(${png})}</style></head><body><img src="${pngFileUrl}"></body></html>`;
      yield* fileSystem.writeFileString(page, html);

      const expectedDataUri = `data:image/png;base64,${Base64.encode(PNG_BYTES)}`;
      const longUnicodePage = path.join(spacedDir, `${"中".repeat(40)}.html`);
      yield* fileSystem.writeFileString(longUnicodePage, html);
      for (const pageRef of [
        page,
        page.replaceAll(" ", "%20"),
        pageFileUrl,
        (yield* path.toFileUrl(longUnicodePage)).href,
      ]) {
        const published = yield* htmlRender.publish({
          localImageRoot: Effect.succeed(root),
          threadId,
          path: pageRef,
          title: "Spaced Report",
          height: 300,
        });
        const storedPath = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: published.attachmentId,
        });
        expect(storedPath).not.toBeNull();
        const storedHtml = yield* fileSystem.readFileString(storedPath!);
        expect(storedHtml).toContain(`background:url(${expectedDataUri})`);
        expect(storedHtml).toContain(`<img src="${expectedDataUri}">`);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("decodes a file:/// image URL before trying its literal path", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "hobotnica-html-images-",
      });
      const spaced = path.join(directory, "a b.png");
      const literal = path.join(directory, "a%20b.png");
      const otherBytes = new Uint8Array([...PNG_BYTES, 1]);
      yield* fileSystem.writeFile(spaced, PNG_BYTES);
      yield* fileSystem.writeFile(literal, otherBytes);

      const prepared = yield* htmlRender.prepare(
        `<img src="${(yield* path.toFileUrl(spaced)).href}"><img src="${literal}">`,
        Effect.succeed(directory),
      );
      expect(prepared).toContain(
        `<img src="data:image/png;base64,${Base64.encode(PNG_BYTES)}"><img src="data:image/png;base64,${Base64.encode(otherBytes)}">`,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects viewport height units, which make the fitted frame grow without end", () =>
    Effect.gen(function* () {
      const htmlRender = yield* HtmlRender.HtmlRender;
      for (const page of [
        "<style>main{min-height:100vh}</style>",
        "<style media=screen>main{height: calc(100dvh - 2rem)}",
        "<div style='top:.5svh'></div>",
        "<div style=height:100vh></div>",
        '<div style="height: 100vh"></div>',
        '<div style="height: 100&#118;h"></div>',
        "<style>main{min-height:100vmax}</style>",
        "<div style='height:calc(100dvmax - 1rem)'></div>",
        "<style>main{block-size:100vb}</style>",
        "<div style='margin-top:-50vh'></div>",
        "<main style='min-height:+100vh'></main>",
        "<main style='min-height:1e2vh'></main>",
        "<style>main{min-height:1e+2vh}</style>",
        "<style>main{height:/* full */100vh}</style>",
        "<style>p{font:14px/3vh sans-serif}</style>",
        '<main style="height:/* full */100vh">x</main>',
        '<main style="font:14px/+.5E-2dvh sans-serif"></main>',
        "<style>main{background:url(https://example.com/*);height:100vh}</style>",
      ]) {
        const error = yield* htmlRender.prepare(page).pipe(Effect.flip);
        expect(error).toBeInstanceOf(HtmlRender.HtmlRenderViewportHeightError);
      }
      yield* htmlRender.prepare(
        '<style>main{background:url(data:image/png;base64,AB1vh+2vh/3vh)}</style><div style="background:url(&quot;data:image/png;base64,AB1vh+2vh/3vh&quot;)"></div>',
      );
      yield* htmlRender.prepare('<div style="--label:&quot_ 100vh&quot;"></div>');
      for (const quote of ["&quot;", "&#34;", "&#x22;", "&apos;", "&#39;", "&#x27;"]) {
        yield* htmlRender.prepare(`<div style="--label: ${quote}100vh${quote}"></div>`);
      }
      yield* htmlRender.prepare(
        '<style>main{width:100vw;height:320px}</style><img src="data:image/png;base64,AB1vh+2vh/3vhC">',
      );
      yield* htmlRender.prepare(
        '<style>.h-100vmax,.min-h-100vb,.h\\+100vh,.h\\/100vh{height:200px}</style><main class="h-100vmax">hi</main>',
      );
      yield* htmlRender.prepare(
        "<p>Avoid 100vh here.</p><!-- <div style=\"height:100vh\"></div> --><script>const unit = '100vh';</script>",
      );
      yield* htmlRender.prepare(`<style>${"1".repeat(200_000)}vx</style>`);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)("checks local image containment after resolving links", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const workspace = path.join(directory, "workspace");
      yield* fileSystem.makeDirectory(workspace);
      const image = path.join(directory, "fixture.png");
      const link = path.join(workspace, "fixture.png");
      yield* fileSystem.writeFile(image, PNG_BYTES);
      yield* fileSystem.symlink(image, link);

      for (const src of [link, link.replace("fixture.png", "f%69xture.png")]) {
        const html = `<img src="${src}">`;
        const error = yield* htmlRender.prepare(html, Effect.succeed(workspace)).pipe(Effect.flip);
        expect(error._tag).toBe("HtmlRenderLocalImageAccessError");
        expect(yield* htmlRender.prepare(html)).toContain(
          `data:image/png;base64,${Base64.encode(PNG_BYTES)}`,
        );
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("denies workspace images hardlinked to a file outside the workspace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const workspace = path.join(directory, "workspace");
      yield* fileSystem.makeDirectory(workspace);
      const image = path.join(directory, "fixture.png");
      const link = path.join(workspace, "fixture.png");
      yield* fileSystem.writeFile(image, PNG_BYTES);
      yield* fileSystem.link(image, link);

      for (const src of [
        link,
        link.replace("fixture.png", "f%69xture.png"),
        path.join(workspace, "%2E%2E", "fixture.png"),
      ]) {
        const error = yield* htmlRender
          .prepare(`<img src="${src}">`, Effect.succeed(workspace))
          .pipe(Effect.flip);
        expect(error._tag, src).toBe("HtmlRenderLocalImageAccessError");
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("inlines an SVG behind processing instructions and a doctype subset", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "hobotnica-html-images-",
      });
      const svg = path.join(directory, "styled.svg");
      const source = [
        '<?xml version="1.0"?>',
        '<?xml-stylesheet href="theme.css"?>',
        '<!DOCTYPE svg [ <!ENTITY fill "red"> ]>',
        '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>',
      ].join("\n");
      yield* fileSystem.writeFileString(svg, source);

      const prepared = yield* htmlRender.prepare(`<img src="${svg}">`);

      expect(prepared).toContain(`data:image/svg+xml;base64,${Base64.encode(source)}`);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("checks managed worktrees and server directories on decoded image paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const workspace = yield* fs.makeTempDirectoryScoped();
      const managed = path.join(workspace, "managed");
      const checkout = path.join(managed, "project", "other");
      const { secretsDir } = yield* ServerConfig.ServerConfig;
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        worktreesDirectory: managed,
      });
      for (const directory of [checkout, secretsDir]) {
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFile(path.join(directory, "test image.png"), PNG_BYTES);
        const html = `<img src="${path.join(directory, "test%20image.png")}">`;
        const root = directory === checkout ? Effect.succeed(workspace) : undefined;
        const error = yield* htmlRender.prepare(html, root).pipe(Effect.flip);
        expect(error._tag).toBe(
          directory === checkout
            ? "HtmlRenderLocalImageAccessError"
            : "HtmlRenderImagesNotFoundError",
        );
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("bounds all references when an image grows between stat and read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const image = (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped(), "shot.png");
      yield* fs.writeFile(image, PNG_BYTES);
      const grown = new Uint8Array(1024 * 1024);
      grown.set(PNG_BYTES);
      const read = vi
        .spyOn(MediaFile, "streamMediaFile")
        .mockReturnValueOnce(Stream.succeed(grown));
      yield* Effect.addFinalizer(() => Effect.sync(() => read.mockRestore()));
      // The expanded string exceeds V8's string limit. Reject it before attempting to join.
      const html = `<img src="${image.replace("shot.png", "sh&#111;t.png")}">`.repeat(512);
      const error = yield* (yield* HtmlRender.HtmlRender).prepare(html).pipe(Effect.flip);
      const empty = injectHtmlRenderBootstrap('<img src="data:image/png;base64,">'.repeat(512));
      expect(error).toMatchObject({
        _tag: "HtmlRenderPageTooLargeError",
        sizeBytes: Buffer.byteLength(empty) + 512 * Math.ceil(grown.length / 3) * 4,
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lists every local image it cannot read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "hobotnica-html-images-",
      });
      const folder = path.join(directory, "folder.png");
      yield* fileSystem.makeDirectory(folder);
      const missing = path.join(directory, "missing.jpg");
      const missingSvg = path.join(directory, "missing.svg");
      const secret = path.join(directory, "secret.png");
      yield* fileSystem.writeFileString(secret, "API_KEY=abc123");
      const report = path.join(directory, "report.svg");
      yield* fileSystem.writeFileString(report, "<!doctype html><body><svg></svg>API_KEY=abc123");
      const config = path.join(directory, "config.svg");
      yield* fileSystem.writeFileString(
        config,
        '<!DOCTYPE config [<!ENTITY a "a"><!ENTITY b "]><svg/>">]><config>API_KEY=abc123</config>',
      );
      const stalling = path.join(directory, "stalling.svg");
      yield* fileSystem.writeFileString(stalling, `${"<?p?>".repeat(40)}<config><svg/></config>`);
      const unclosed = path.join(directory, "unclosed.svg");
      yield* fileSystem.writeFileString(unclosed, '<!DOCTYPE svg [<!ENTITY a "x><svg/>');
      const upper = path.join(directory, "upper.svg");
      yield* fileSystem.writeFileString(upper, "<SVG/>API_KEY=abc123");
      const longer = path.join(directory, "longer.svg");
      yield* fileSystem.writeFileString(longer, "<svg\u00e9/>API_KEY=abc123");

      const error = yield* htmlRender
        .prepare(
          `<img title="<!--" src="${missing}"><img src="${missingSvg}#mark"><img src='${folder}'><img src="C:\\nope\\shot.webp"><img src="${secret}"><img src="${report}"><img src="${config}"><img src="${stalling}"><img src="${unclosed}"><img src="${upper}"><img src="${longer}">`,
        )
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(HtmlRender.HtmlRenderImagesNotFoundError);
      expect(error._tag === "HtmlRenderImagesNotFoundError" && error.paths).toEqual([
        missing,
        missingSvg,
        folder,
        "C:\\nope\\shot.webp",
        secret,
        report,
        config,
        stalling,
        unclosed,
        upper,
        longer,
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("publishes the prepared page as an html thread attachment", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const threadId = ThreadId.make("thread-html-render");
      const session = {
        environmentId: EnvironmentId.make("html-render-environment"),
        threadId,
        providerSessionId: "first-credential",
        providerInstanceId: ProviderInstanceId.make("claude"),
        endpoint: "http://localhost:8311/mcp",
        authorizationHeader: "Bearer first-token",
        browserToolsAvailable: false,
      };
      yield* mcpSessions.set(session);

      const page = {
        html: `<p data-hbt-choice="revenue">Quarterly revenue</p>${" ".repeat(8_000)}`,
        title: "  Revenue  ",
        height: 9_000,
      };
      const reference = yield* htmlRender.publish({ threadId, ...page });

      expect(reference).toEqual({
        attachmentId: expect.any(String),
        title: "Revenue",
        height: 2_000,
      });
      const stored = resolveAttachmentPathById({
        attachmentsDir: config.attachmentsDir,
        attachmentId: reference.attachmentId,
      });
      expect(stored?.endsWith(".html")).toBe(true);
      const html = yield* fileSystem.readFileString(stored ?? "");
      expect(html).toContain('<style id="hobotnica-theme">');
      expect(html).toContain('<p data-hbt-choice="revenue">Quarterly revenue</p>');
      const boardAt = html.indexOf("hobotnicaBoard=");
      expect(boardAt).toBeGreaterThan(0);
      expect(boardAt).toBeLessThan(html.indexOf('<p data-hbt-choice="revenue">'));
      // Antigravity reports the call without its result, so the thread's
      // provider session keeps the page for one call with these arguments.
      expect(
        yield* mcpSessions.takeHtmlRender(threadId, {
          ...page,
          html: page.html.replace("revenue", "expense"),
        }),
      ).toBe(undefined);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(reference);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
      const reused = yield* htmlRender.publish({ threadId, ...page });
      yield* mcpSessions.set({ ...session, browserToolsAvailable: true });
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(reused);
      const first = yield* htmlRender.publish({ threadId, ...page });
      const second = yield* htmlRender.publish({ threadId, ...page });
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(first);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(second);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);

      yield* htmlRender.publish({ threadId, ...page });
      yield* mcpSessions.set({
        ...session,
        providerSessionId: "replacement-credential",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        authorizationHeader: "Bearer replacement-token",
      });
      const replacement = yield* htmlRender.publish({ threadId, ...page });
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(replacement);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
      // Clearing the thread's MCP session drops the pages it kept.
      yield* htmlRender.publish({ threadId, ...page });
      yield* mcpSessions.clear(threadId);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("publishes a page from an .html file as a snapshot that path calls recover", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const threadId = ThreadId.make("thread-html-path");
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "hobotnica-html-page-",
      });
      const file = path.join(directory, "report.html");
      yield* fileSystem.writeFileString(file, "<!doctype html><p>First draft</p>");
      const page = { path: file, title: "Report", height: 300 };

      const first = yield* htmlRender.publish({ threadId, ...page });
      yield* fileSystem.writeFileString(file, "<!doctype html><p>Second draft</p>");
      const second = yield* htmlRender.publish({ threadId, ...page });
      const inline = { html: "<!doctype html><p>First draft</p>", title: "Report", height: 300 };
      const inlineReference = yield* htmlRender.publish({ threadId, ...inline });

      const stored = yield* fileSystem.readFileString(
        resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: first.attachmentId,
        }) ?? "",
      );
      expect(stored).toContain("<p>First draft</p>");
      expect(yield* mcpSessions.takeHtmlRender(threadId, { ...page, path: `${file}x` })).toBe(
        undefined,
      );
      for (const html of [inline.html, false]) {
        expect(yield* mcpSessions.takeHtmlRender(threadId, { ...page, html })).toBe(undefined);
      }
      expect(yield* mcpSessions.takeHtmlRender(threadId, { ...inline, path: null })).toEqual(
        inlineReference,
      );
      expect(yield* mcpSessions.takeHtmlRender(threadId, { ...page, html: null })).toEqual(first);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(second);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses anything but a regular, singly linked .html file of at most 25 MiB", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const threadId = ThreadId.make("thread-html-path-guard");
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "hobotnica-html-page-",
      });
      const secret = path.join(directory, "id_rsa");
      yield* fileSystem.writeFileString(secret, "PRIVATE KEY");
      const page = path.join(directory, "page.html");
      yield* fileSystem.writeFileString(page, "<!doctype html><p>linked</p>");
      const hardLinked = path.join(directory, "linked.html");
      yield* fileSystem.link(page, hardLinked);
      // `mv .env renamed.html` keeps one link and an .html name; only its bytes give it away.
      const renamed = path.join(directory, "renamed.html");
      yield* fileSystem.writeFileString(renamed, "API_KEY=abc123\n");
      const folder = path.join(directory, "folder.html");
      yield* fileSystem.makeDirectory(folder);
      const internal = path.join(config.secretsDir, "page.html");
      yield* fileSystem.makeDirectory(config.secretsDir, { recursive: true });
      yield* fileSystem.writeFileString(internal, "<!doctype html><p>internal</p>");

      for (const file of [
        "page.html",
        "//attacker/share/page.html",
        secret,
        hardLinked,
        renamed,
        folder,
        internal,
      ]) {
        const error = yield* htmlRender
          .publish({ threadId, path: file, title: "X", height: 200 })
          .pipe(Effect.flip);
        expect(error, file).toBeInstanceOf(HtmlRender.HtmlRenderFileError);
      }
      const huge = path.join(directory, "huge.html");
      yield* fileSystem.writeFileString(huge, "");
      yield* fileSystem.truncate(huge, 25 * 1024 * 1024 + 1);
      const tooLarge = yield* htmlRender
        .publish({ threadId, path: huge, title: "X", height: 200 })
        .pipe(Effect.flip);
      expect(tooLarge).toBeInstanceOf(HtmlRender.HtmlRenderFileTooLargeError);
      expect(tooLarge.message).toBe(`${huge} is 25.1 MiB; a page must be at most 25.0 MiB.`);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)("refuses an .html symlink to another file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "hobotnica-html-page-",
      });
      const secret = path.join(directory, "id_rsa");
      yield* fileSystem.writeFileString(secret, "PRIVATE KEY");
      const symlinked = path.join(directory, "symlinked.html");
      yield* fileSystem.symlink(secret, symlinked);

      const error = yield* htmlRender
        .publish({
          threadId: ThreadId.make("thread-html-path-link"),
          path: symlinked,
          title: "X",
          height: 200,
        })
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(HtmlRender.HtmlRenderFileError);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "publishes without a browser and correlates an omitted height with the tool result",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-html-fast");
        const htmlRender = yield* HtmlRender.HtmlRender;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const page = { html: "<p>x</p>", title: "X" };
        const reference = yield* htmlRender.publish({ threadId, ...page });
        expect(reference.height).toBe(360);
        expect(reference.heights).toBeUndefined();
        expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(reference);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("confines HTML paths to the workspace and denies multiply linked files", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-html-confined");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fs.makeTempDirectoryScoped();
      const outside = yield* fs.makeTempDirectoryScoped();
      const local = path.join(workspace, "page.html");
      const foreign = path.join(outside, "page.html");
      const managed = path.join(workspace, "managed");
      const foreignWorktree = path.join(managed, "project", "foreign");
      const nested = path.join(foreignWorktree, "page.html");
      yield* fs.makeDirectory(foreignWorktree, { recursive: true });
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        worktreesDirectory: managed,
      });
      const html =
        '<!doctype html><style>/* 100vh */p::before{content:"100vh /*"} p{color:red}</style><p>ok</p>';
      yield* fs.writeFileString(local, html);
      yield* fs.writeFileString(foreign, html);
      yield* fs.writeFileString(nested, html);
      const htmlRender = yield* HtmlRender.HtmlRender;
      const publish = (path: string) =>
        htmlRender.publish({
          threadId,
          title: "Page",
          path,
          localImageRoot: Effect.succeed(workspace),
        });
      expect((yield* publish(local)).height).toBe(360);
      const missing = path.join(workspace, "missing.html");
      const fragment = path.join(workspace, "fragment.html");
      yield* fs.writeFileString(fragment, "<p>fragment</p>");
      const missingError = yield* publish(missing).pipe(Effect.flip);
      expect(missingError).toBeInstanceOf(HtmlRender.HtmlRenderFileNotFoundError);
      expect(missingError.message).toContain(`${missing} does not exist`);
      expect(yield* publish(fragment).pipe(Effect.flip)).toBeInstanceOf(
        HtmlRender.HtmlRenderFileError,
      );
      for (const file of [
        foreign,
        nested,
        path.join(outside, "missing.html"),
        path.join(workspace, "%2E%2E", "missing.html"),
        (yield* path.toFileUrl(foreign)).href,
      ]) {
        expect(yield* publish(file).pipe(Effect.flip)).toBeInstanceOf(
          HtmlRender.HtmlRenderLocalImageAccessError,
        );
      }
      yield* fs.link(foreign, path.join(workspace, "linked.html"));
      expect(yield* publish(path.join(workspace, "linked.html")).pipe(Effect.flip)).toBeInstanceOf(
        HtmlRender.HtmlRenderFileError,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("uses only the calling thread's 728 px dark preview for default publish height", () =>
    Effect.gen(function* () {
      const chrome = yield* fakeChrome();
      const browserLayer = Layer.succeed(BrowserLauncher, chrome.launch);
      yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        const html = "<p>Same page in both threads</p>";
        const first = ThreadId.make("thread-first");
        const second = ThreadId.make("thread-second");
        const publish = (threadId: ThreadId, height?: number) =>
          htmlRender
            .publish({ threadId, title: "Report", html, height })
            .pipe(Effect.map((ref) => ref.height));

        yield* htmlRender.preview({ html });
        yield* htmlRender.preview({ html, threadId: first, width: 600 });
        yield* htmlRender.preview({ html, threadId: first, appearance: "light" });
        expect(yield* publish(first)).toBe(360);

        const canonical = yield* htmlRender.preview({ html, threadId: first });
        expect(yield* publish(first)).toBe(canonical.contentHeight);
        expect(yield* publish(second)).toBe(360);
        yield* htmlRender.preview({ html, threadId: first, width: 600 });
        const other = yield* htmlRender.preview({ html, threadId: second });
        expect(other.contentHeight).not.toBe(canonical.contentHeight);
        expect(yield* publish(first)).toBe(canonical.contentHeight);
        expect(yield* publish(second)).toBe(other.contentHeight);
        expect(yield* publish(first, 500)).toBe(500);
      }).pipe(
        Effect.provide(layerHtmlRender("fake-chromium", undefined, browserLayer)),
        Effect.provideService(ProcessGroupAlive, () => Effect.succeed(false)),
      );
    }),
  );

  // The fake browsers are shebang scripts, which Windows cannot execute.
  describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "when the browser cannot start",
    () => {
      it.live("reports a missing executable as a typed preview error", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const file = yield* fileSystem.makeTempFileScoped({ prefix: "hobotnica-browser-spawn-" });
          const outcome = yield* HtmlRender.HtmlRender.use((htmlRender) =>
            htmlRender.preview({ html: "<p>x</p>" }).pipe(Effect.flip),
          ).pipe(
            Effect.provide(layerHtmlRender(path.join(file, "chrome-headless-shell"))),
            Effect.exit,
          );
          assert(Exit.isSuccess(outcome), "Expected a typed preview error.");
          const error = outcome.value;
          expect(error).toBeInstanceOf(HtmlRenderBrowserError);
          expect(error.message).toBe(
            "Headless Chrome could not render the page: the browser could not be started.",
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );

      it.live("names this server's home in the browser setup command", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "hobotnica-fake-browser-",
          });
          const executable = path.join(directory, "chrome-headless-shell");
          yield* fileSystem.writeFileString(
            executable,
            `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(PreviewBrowserHost.NO_SANDBOX_SIGNATURE)});\nprocess.exit(1);\n`,
            { mode: 0o755 },
          );

          const { error, baseDir } = yield* Effect.gen(function* () {
            const { baseDir } = yield* ServerConfig.ServerConfig;
            const htmlRender = yield* HtmlRender.HtmlRender;
            const error = yield* htmlRender.preview({ html: "<p>x</p>" }).pipe(Effect.flip);
            return { error, baseDir };
          }).pipe(
            Effect.provide(layerHtmlRender(executable)),
            Effect.provideService(HostProcess.UserId, 1000),
          );
          expect(error).toBeInstanceOf(PreviewBrowserHost.PreviewBrowserSandboxError);
          expect(error.message).toContain(`browser setup --base-dir ${baseDir}`);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );

      it.live("reports a root server's sandbox refusal as a root error", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "hobotnica-fake-browser-",
          });
          const executable = path.join(directory, "chrome-headless-shell");
          const refusal =
            "[1123/040735.447156:ERROR:content/browser/zygote_host/zygote_host_impl_linux.cc:103] Running as root without --no-sandbox is not supported. See https://crbug.com/638180.\n";
          yield* fileSystem.writeFileString(
            executable,
            `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(refusal)});\nprocess.exit(1);\n`,
            { mode: 0o755 },
          );

          const error = yield* HtmlRender.HtmlRender.use((htmlRender) =>
            htmlRender.preview({ html: "<p>hello</p>" }),
          ).pipe(
            Effect.flip,
            Effect.provide(layerHtmlRender(executable)),
            Effect.provideService(HostProcess.UserId, 0),
          );
          expect(error).toBeInstanceOf(PreviewBrowserHost.PreviewBrowserRootError);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );
    },
  );
});

describe("HTML preview browser safety", () => {
  it.effect("gives up on a process group that survives SIGKILL", () =>
    Effect.gen(function* () {
      let kills = 0;
      const waiting = yield* awaitProcessGroupExit(
        4242,
        Effect.sync(() => {
          kills += 1;
        }),
      ).pipe(
        Effect.provideService(ProcessGroupAlive, () => Effect.succeed(true)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("4 seconds");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(waiting);
      expect(kills).toBe(100);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([true, false])(
    "keeps the Chrome scope until browser teardown (launch succeeds: %s)",
    (succeeds) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-launchers-" });
        const launched = yield* Deferred.make<{ readonly path: string; readonly script: string }>();
        const cleanup: string[] = [];
        const launch = vi
          .spyOn(chromium, "launchPersistentContext")
          .mockImplementation(async (_profile, options) => {
            const path = options?.executablePath ?? "";
            Deferred.doneUnsafe(
              launched,
              Effect.succeed({ path, script: NodeFS.readFileSync(path, "utf8") }),
            );
            if (!succeeds) throw new Error("no browser");
            return {
              browser: () => ({
                isConnected: () => true,
                on: () => {},
                close: async () => {
                  cleanup.push("close");
                },
              }),
            } as unknown as BrowserContext;
          });
        yield* Effect.addFinalizer(() => Effect.sync(() => launch.mockRestore()));
        const agentScope = yield* AgentScope;
        const names: Array<string> = [];
        const result = yield* launchBrowser({
          executable: "/opt/chrome",
          noSandbox: false,
          launchersDir: directory,
        }).pipe(
          Effect.provideService(AgentScope, {
            ...agentScope,
            wrap: ({ command, args, name }) => {
              names.push(name);
              return Effect.succeed({
                command: "systemd-run",
                args: ["--scope", command, ...args],
                unit: "hobotnica-html.scope",
              });
            },
            stop: (unit) =>
              Effect.sync(() => {
                cleanup.push(unit);
              }),
          }),
          Effect.scoped,
          Effect.result,
        );
        const { path, script } = yield* Deferred.await(launched);
        expect(names).toEqual(["html-preview"]);
        expect(result._tag).toBe(succeeds ? "Success" : "Failure");
        expect(cleanup).toEqual(
          succeeds ? ["close", "hobotnica-html.scope"] : ["hobotnica-html.scope"],
        );
        expect(path.startsWith(directory)).toBe(true);
        expect(script).toContain("'systemd-run' '--scope' '/opt/chrome'");
        expect(yield* fs.exists(path)).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never reads pages or images from the stock T3 home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-stock-home-" });
      const stock = path.join(homeDir, ".t3");
      yield* fs.makeDirectory(stock);
      const page = path.join(stock, "page.html");
      const image = path.join(stock, "image.png");
      yield* fs.writeFileString(page, "<!doctype html><p>stock</p>");
      yield* fs.writeFile(image, PNG_BYTES);
      const guarded = Effect.provideService(HostProcess.HomeDirectory, homeDir);

      const pageError = yield* htmlRender
        .publish({ threadId: ThreadId.make("thread-stock"), path: page, title: "X", height: 200 })
        .pipe(guarded, Effect.flip);
      expect(pageError).toBeInstanceOf(HtmlRender.HtmlRenderFileError);
      for (const src of [image, image.replace("image.png", "%69mage.png")]) {
        const imageError = yield* htmlRender
          .prepare(`<img src="${src}">`)
          .pipe(guarded, Effect.flip);
        expect(imageError).toBeInstanceOf(HtmlRender.HtmlRenderImagesNotFoundError);
      }
      // The same files are fine under any other home.
      yield* htmlRender.prepare(`<img src="${image}">`);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses multiply hardlinked local images even for full-access callers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-fullaccess-nlink-" });
      const stock = path.join(dir, ".t3");
      const allowed = path.join(dir, "public");
      yield* fs.makeDirectory(stock);
      yield* fs.makeDirectory(allowed);
      const secretImage = path.join(stock, "secret.png");
      const hardlink = path.join(allowed, "alias.png");
      yield* fs.writeFile(secretImage, PNG_BYTES);
      yield* fs.link(secretImage, hardlink);

      const error = yield* htmlRender
        .prepare(`<img src="${hardlink}">`)
        .pipe(Effect.provideService(HostProcess.HomeDirectory, dir), Effect.flip);
      expect(error).toBeInstanceOf(HtmlRender.HtmlRenderImagesNotFoundError);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "computes Linux /proc RSS despite transient vanished PIDs, hidepid errors, and zombie children, retiring idle spares",
    () =>
      Effect.gen(function* () {
        const statuses: Record<string, string> = {
          "/proc/100/status": "Name:\tchrome\nState:\tS (sleeping)\nPPid:\t1\nVmRSS:\t409600 kB\n",
          "/proc/101/status":
            "Name:\tchrome-gpu\nState:\tS (sleeping)\nPPid:\t100\nVmRSS:\t204800 kB\n",
          "/proc/102/status": "Name:\tchrome-z\nState:\tZ (zombie)\nPPid:\t100\n",
        };
        const mockFs = FileSystem.layerNoop({
          readDirectory: (target) =>
            target === "/proc"
              ? Effect.succeed(["100", "101", "102", "103", "104", "self"])
              : Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readDirectory",
                    pathOrDescriptor: target,
                  }),
                ),
          readFileString: (target) => {
            const content = statuses[target];
            if (content !== undefined) return Effect.succeed(content);
            if (target === "/proc/103/status") {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: target,
                }),
              );
            }
            return Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "readFileString",
                pathOrDescriptor: target,
              }),
            );
          },
        });

        const rss = yield* WarmChromePool.readProcessTreeRss(100).pipe(Effect.provide(mockFs));
        expect(rss).toBe(600 * 1024 * 1024);

        const missingRoot = yield* WarmChromePool.readProcessTreeRss(999).pipe(
          Effect.provide(mockFs),
        );
        expect(missingRoot).toBeUndefined();

        let spareClosed = false;
        let launches = 0;
        const spareLaunched = yield* Deferred.make<void>();
        const spareClosedDeferred = yield* Deferred.make<void>();
        const launcher: LaunchBrowser = () =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const id = ++launches;
              if (id === 2) Deferred.doneUnsafe(spareLaunched, Effect.void);
              return {
                pid: 100,
                isConnected: () => true,
                disconnected: Effect.never,
                capture: () => Effect.die("unused"),
              };
            }),
            () =>
              Effect.sync(() => {
                if (launches >= 2) {
                  spareClosed = true;
                  Deferred.doneUnsafe(spareClosedDeferred, Effect.void);
                }
              }),
          );

        const pool = yield* WarmChromePool.make().pipe(
          Effect.provide(mockFs),
          Effect.provideService(BrowserLauncher, launcher),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {
            HOBOTNICA_HTML_PREVIEW_IDLE_RSS_MIB: "512",
          }),
        );
        yield* pool.withBrowser(
          { executable: "/opt/chrome", noSandbox: false, launchersDir: "/tmp" },
          () => Effect.succeed("ok"),
        );
        yield* Deferred.await(spareLaunched);
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(spareClosedDeferred);
        expect(spareClosed).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serves PAGE_URL only once for the initial main-frame Document and denies subframe or Fetch access",
    () =>
      Effect.gen(function* () {
        const listeners = new Map<string, (event: unknown) => void>();
        const sent: Array<{ readonly method: string; readonly params: unknown }> = [];
        const session = {
          on: (event: string, listener: (payload: unknown) => void) => {
            listeners.set(event, listener);
          },
          send: async (method: string, params?: unknown) => {
            sent.push({ method, params });
            if (method === "Page.getFrameTree")
              return { frameTree: { frame: { id: "main-frame" } } };
            if (method === "Page.navigate") {
              const onPaused = listeners.get("Fetch.requestPaused")!;
              onPaused({
                requestId: "req-main-1",
                frameId: "main-frame",
                resourceType: "Document",
                request: { url: "http://hobotnica-page.localhost/page.html" },
              });
              onPaused({
                requestId: "req-subframe",
                frameId: "child-frame",
                resourceType: "Document",
                request: { url: "http://hobotnica-page.localhost/page.html" },
              });
              onPaused({
                requestId: "req-fetch",
                frameId: "main-frame",
                resourceType: "Fetch",
                request: { url: "http://hobotnica-page.localhost/page.html" },
              });
              onPaused({
                requestId: "req-main-2",
                frameId: "main-frame",
                resourceType: "Document",
                request: { url: "http://hobotnica-page.localhost/page.html" },
              });
              listeners.get("Page.loadEventFired")?.({});
              return {};
            }
            if (method === "Runtime.evaluate") return { result: { value: 120 } };
            if (method === "Page.captureScreenshot") {
              return { data: Buffer.from(PNG_BYTES).toString("base64") };
            }
            return {};
          },
        };
        const fakeBrowser = {
          isConnected: () => true,
          on: () => {},
          off: () => {},
          close: async () => {},
          newContext: async () => ({
            addInitScript: async () => {},
            newPage: async () => ({
              once: () => {},
            }),
            newCDPSession: async () => session,
            close: async () => {},
          }),
        } as unknown as Browser;

        const browser = yield* attachBrowser(Effect.succeed(fakeBrowser));
        yield* browser.capture({
          html: "<!doctype html><p>hi</p>",
          appearance: "dark",
          width: 400,
          urlFragment: "",
        });

        const fetchReplies = sent.filter((entry) => entry.method.startsWith("Fetch."));
        expect(fetchReplies).toContainEqual({
          method: "Fetch.fulfillRequest",
          params: expect.objectContaining({ requestId: "req-main-1", responseCode: 200 }),
        });
        expect(fetchReplies).toContainEqual({
          method: "Fetch.failRequest",
          params: { requestId: "req-subframe", errorReason: "AccessDenied" },
        });
        expect(fetchReplies).toContainEqual({
          method: "Fetch.failRequest",
          params: { requestId: "req-fetch", errorReason: "AccessDenied" },
        });
        expect(fetchReplies).toContainEqual({
          method: "Fetch.fulfillRequest",
          params: expect.objectContaining({ requestId: "req-main-2", responseCode: 403 }),
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
