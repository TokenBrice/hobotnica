import { htmlRenderFrameHeight } from "@hobotnica/shared/htmlRender";
// @effect-diagnostics nodeBuiltinImport:off -- Uses local socket fixtures and watches the fake browser's readiness file.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@hobotnica/contracts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { symlinksSupported } from "@hobotnica/shared/testing/symlinks";
import * as Cause from "effect/Cause";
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
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as NodeDgram from "node:dgram";
import type * as NodeDns from "node:dns";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeURL from "node:url";
import { vi } from "vite-plus/test";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import * as HtmlRender from "./HtmlRender.ts";
import { makeProcessProbe, processProbeSource } from "../testUtils/processProbe.ts";
import {
  captureHtmlScreenshot,
  hasLiveLinuxProcessGroupMember,
  HtmlRenderBrowserError,
  launchBrowser,
  ProcessGroupAlive,
} from "./headlessChrome.ts";
import * as WarmChromePool from "./warmChromePool.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeDnsPromises>();
  const fixtures: Record<string, string> = {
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

const TEST_BROWSER_ENV = "HOBOTNICA_TEST_HEADLESS_SHELL";
const testBrowserExecutable = HostProcess.Environment.pipe(
  Effect.map((env) => env[TEST_BROWSER_ENV]),
);

const layerHtmlRender = (
  executable?: string,
  installed: Effect.Effect<Option.Option<string>> = Effect.succeed(
    Option.fromUndefinedOr(executable),
  ),
  browserLayer:
    | Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>
    | Layer.Layer<never> = Layer.empty,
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
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "hobotnica-html-render-" })),
    Layer.provideMerge(NodeServices.layer),
  );
const layerTest = layerHtmlRender();

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const writeFakeBrowser = Effect.fn("HtmlRender.test.writeFakeBrowser")(function* (
  executable: string,
  exitRecord: string,
  stallRecord?: string,
  descendantProbePort?: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const node = yield* HostProcess.ExecutablePath;
  yield* fileSystem.writeFileString(
    executable,
    `#!${node}
const fs = require("node:fs");
const stallRecord = ${JSON.stringify(stallRecord ?? null)};
process.on("SIGTERM", () => {});
const exitRecord = ${JSON.stringify(exitRecord)};
const quit = () => { fs.writeFileSync(exitRecord, "asked to close"); process.exit(0); };
const reply = (message) => fs.writeSync(4, JSON.stringify(message) + "\\0");
const results = {
  "Target.createBrowserContext": { browserContextId: "context" },
  "Target.createTarget": { targetId: "page" },
  "Target.attachToTarget": { sessionId: "session" },
  "Runtime.evaluate": { result: { value: 100 } },
  "Page.captureScreenshot": { data: "iVBORw0KGgo=" },
};
let buffered = "";
fs.createReadStream(null, { fd: 3 }).on("end", quit).on("data", (chunk) => {
  const messages = (buffered + chunk).split("\\0");
  buffered = messages.pop();
  for (const { id, method, sessionId } of messages.map((raw) => JSON.parse(raw))) {
    if (method === "Browser.close") quit();
    ${
      descendantProbePort === undefined
        ? ""
        : `if (method === "Target.createTarget" && !fs.existsSync(exitRecord)) {
      const code = ${JSON.stringify(
        `process.on("SIGTERM", () => {});
         ${processProbeSource(descendantProbePort)}
         probe.once("connect", () => process.stdout.write("ready"));`,
      )};
      const descendant = require("node:child_process").spawn(
        process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "ignore"] }
      );
      descendant.stdout.once("data", () => reply({ id, sessionId, result: results[method] }));
      continue;
    }`
    }
    if (method === "Runtime.evaluate" && stallRecord) {
      fs.writeFileSync(stallRecord, "evaluating");
      continue;
    }
    reply({ id, sessionId, result: results[method] ?? {} });
    if (method === "Page.navigate") {
      const value = "x" + "\u{1F600}".repeat(300);
      const params = { type: "log", args: [{ type: "string", value }] };
      reply({ sessionId, method: "Runtime.consoleAPICalled", params });
      reply({ sessionId, method: "Page.loadEventFired", params: {} });
    }
  }
});
`,
    { mode: 0o755 },
  );
});

const decodeCommand = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Number,
      method: Schema.String,
      sessionId: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const encodeReply = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const fakeCdp = Effect.fn("HtmlRender.test.fakeCdp")(function* (
  options: {
    readonly holdStartup?: ReadonlyArray<number>;
    readonly holdLoad?: ReadonlyArray<number>;
    readonly holdRetirement?: ReadonlyArray<number>;
  } = {},
) {
  const fakeBrowser = Effect.fnUntraced(function* (pid: number) {
    const ready = Deferred.makeUnsafe();
    const starting = Deferred.makeUnsafe();
    const loading = Deferred.makeUnsafe();
    const retiring = Deferred.makeUnsafe();
    const disposed = Deferred.makeUnsafe();
    const loadGate = Deferred.makeUnsafe();
    const retirementGate = Deferred.makeUnsafe();
    const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const exited = Deferred.makeUnsafe<ChildProcessSpawner.ExitCode>();
    const exit = (code: number) =>
      Deferred.succeed(exited, ChildProcessSpawner.ExitCode(code)).pipe(
        Effect.andThen(Queue.end(output)),
        Effect.asVoid,
      );
    return {
      pid,
      ready,
      starting,
      loading,
      retiring,
      disposed,
      loadGate,
      retirementGate,
      output,
      exited,
      exit,
    };
  });

  const spawned = yield* Queue.unbounded<Effect.Success<ReturnType<typeof fakeBrowser>>>();
  const loads = yield* Queue.unbounded<Effect.Success<ReturnType<typeof fakeBrowser>>>();
  const live = new Set<number>();
  let peak = 0;
  let count = 0;
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      assert(command._tag === "StandardCommand");
      const input = command.options.additionalFds?.fd3;
      assert(input?.type === "input" && input.stream);
      const child = yield* fakeBrowser(++count);
      live.add(child.pid);
      peak = Math.max(peak, live.size);
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(child.retiring, undefined);
          if (options.holdRetirement?.includes(child.pid))
            yield* Deferred.await(child.retirementGate);
          live.delete(child.pid);
          yield* Deferred.succeed(child.disposed, undefined);
        }),
      );
      yield* Queue.offer(spawned, child);

      const reply = (message: unknown) =>
        Queue.offer(child.output, new TextEncoder().encode(encodeReply(message) + "\0"));
      const results: Record<string, unknown> = {
        "Target.createBrowserContext": { browserContextId: "context" },
        "Target.createTarget": { targetId: "target" },
        "Target.attachToTarget": { sessionId: "session" },
        "Runtime.evaluate": { result: { value: 100 + child.pid } },
        "Page.captureScreenshot": { data: "iVBORw0KGgo=" },
      };
      yield* input.stream.pipe(
        Stream.decodeText(),
        Stream.runForEach(
          Effect.fnUntraced(function* (chunk) {
            const { id, method, sessionId, params } = decodeCommand(chunk.slice(0, -1));
            if (method === "Browser.close") return yield* child.exit(0);
            const warming = method === "Target.createTarget" && !params?.browserContextId;
            if (warming) {
              yield* Deferred.succeed(child.starting, undefined);
              if (options.holdStartup?.includes(child.pid)) return;
            }
            yield* reply({ id, sessionId, result: results[method] ?? {} });
            if (warming) yield* Deferred.succeed(child.ready, undefined);
            if (method === "Page.navigate") {
              yield* Deferred.succeed(child.loading, undefined);
              yield* Queue.offer(loads, child);
              const loaded = reply({ sessionId, method: "Page.loadEventFired" });
              if (options.holdLoad?.includes(child.pid)) {
                yield* Deferred.await(child.loadGate).pipe(
                  Effect.andThen(loaded),
                  Effect.forkScoped,
                );
              } else {
                yield* loaded;
              }
            }
          }),
        ),
        Effect.orDie,
        Effect.forkScoped,
      );
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(child.pid),
        exitCode: Deferred.await(child.exited),
        isRunning: Deferred.isDone(child.exited).pipe(Effect.map((done) => !done)),
        kill: () => child.exit(1),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.fromQueue(child.output),
      });
    }),
  );
  return { spawner, live, spawned, loads, count: () => count, peak: () => peak };
});

const createTestPool = Effect.fn("HtmlRender.test.createPool")(function* (
  cdp: Effect.Success<ReturnType<typeof fakeCdp>>,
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
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, cdp.spawner),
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
  const preview = pool.withBrowser({ executable: "fake-chromium", noSandbox: false }, (browser) =>
    captureHtmlScreenshot(browser, {
      html: "<p>Hi</p>",
      width: 728,
      appearance: "dark",
      urlFragment: "",
    }).pipe(Effect.as(browser.pid)),
  );
  const next = Queue.take(cdp.spawned);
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
      const cdp = yield* fakeCdp();
      const { preview, next, spare, shutdown } = yield* createTestPool(cdp);
      expect(cdp.count()).toBe(0);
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
      expect(cdp.live.size).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "holds allocation during idle TTL retirement and wakes queued captures on shutdown",
    () =>
      Effect.gen(function* () {
        const cdp = yield* fakeCdp({
          holdRetirement: [2, 4],
          holdLoad: [5, 6],
          holdStartup: [7],
        });
        const { preview, next, spare, shutdown } = yield* createTestPool(cdp, { ttlMs: "1000" });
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
        expect(cdp.count()).toBe(5);
        expect([...cdp.live]).toEqual([2, 4, 5]);
        // Process 2 has already exited, but its scope still owns a slot.
        const [firstRetiring, secondRetiring] = retiringBrowsers;
        assert(firstRetiring && secondRetiring);
        yield* Deferred.succeed(firstRetiring.retirementGate, undefined);
        const sixth = yield* next;
        yield* Deferred.await(sixth.loading);
        expect([...cdp.live]).toEqual([4, 5, 6]);

        yield* Deferred.succeed(fifth.loadGate, undefined);
        expect(yield* Fiber.join(first)).toBe(5);
        const seventh = yield* next;
        yield* Deferred.await(seventh.starting);
        const queued = yield* preview.pipe(
          Effect.flip,
          Effect.forkScoped({ startImmediately: true }),
        );
        expect(cdp.count()).toBe(7);
        const closing = yield* shutdown.pipe(Effect.forkScoped({ startImmediately: true }));
        expect(yield* Fiber.join(queued)).toMatchObject({
          reason: "the preview service shut down",
        });
        expect(yield* Fiber.join(second)).toMatchObject({
          reason: "the preview service shut down",
        });
        yield* Deferred.succeed(secondRetiring.retirementGate, undefined);
        yield* Fiber.join(closing);
        expect(cdp.live.size).toBe(0);
        expect(cdp.peak()).toBe(3);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("cancels an active load and an in-progress replacement without leaking", () =>
    Effect.gen(function* () {
      const cdp = yield* fakeCdp({ holdLoad: [2], holdStartup: [3] });
      const { preview, next, spare, shutdown } = yield* createTestPool(cdp);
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
      expect(cdp.live.size).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retires a disconnected spare immediately and falls back to cold", () =>
    Effect.gen(function* () {
      const cdp = yield* fakeCdp();
      const { preview, next, spare } = yield* createTestPool(cdp);
      yield* preview;
      yield* next;
      const warm = yield* spare;
      yield* warm.exit(1);
      yield* Deferred.await(warm.disposed);
      expect(yield* preview).toBe(3);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Linux /proc distinguishes a killed descendant awaiting reaping from a live one.
  describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("on Linux", () => {
    it.effect(
      "kills an early-exiting leader's surviving descendant before releasing its allocation",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fs.makeTempDirectoryScoped({
            prefix: "hobotnica-orphan-browser-",
          });
          const executable = path.join(directory, "chrome-headless-shell");
          const probe = yield* makeProcessProbe;
          yield* writeFakeBrowser(
            executable,
            path.join(directory, "exited"),
            undefined,
            probe.port,
          );

          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const pool = yield* WarmChromePool.make().pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) =>
                // Bypass the installed spawner's own scope cleanup to exercise retirement itself.
                spawner.spawn(command).pipe(Effect.tap((child) => child.unref)),
              ),
            ),
          );
          const capture = yield* pool
            .withBrowser({ executable, noSandbox: false }, () => Effect.void)
            .pipe(Effect.forkScoped);
          const pid = yield* probe.started;
          yield* Fiber.join(capture);
          const status = yield* fs.readFileString(`/proc/${pid}/status`).pipe(Effect.option);
          expect(Option.getOrElse(status, () => "State:\tZ")).toMatch(/^State:\s+Z/m);
          yield* probe.exited;
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  it.effect("skips incomplete RSS snapshots and drains an oversized idle process tree", () =>
    Effect.gen(function* () {
      const cdp = yield* fakeCdp();
      const { proc, reads, includeGrandchild } = yield* procSample();
      const { preview, next, spare } = yield* createTestPool(cdp, { rss: true, proc });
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
      const cdp = yield* fakeCdp({ holdLoad: [2] });
      const { proc, reads, interrupted } = yield* procSample();
      const timerInterrupted = yield* Deferred.make<void>();
      const { preview, next, spare } = yield* createTestPool(cdp, {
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
        const cdp = yield* fakeCdp({ holdLoad: [2, 3] });
        let stuckAlive = true;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            stuckAlive = false;
          }),
        );
        const { preview } = yield* createTestPool(cdp, {
          processGroupAlive: (pid) => Effect.sync(() => pid === 1 && stuckAlive),
        });

        const first = yield* preview.pipe(Effect.forkScoped);
        const firstLoad = yield* Queue.take(cdp.loads);
        expect(firstLoad.pid).toBe(1);
        yield* TestClock.adjust(0);
        // Capture 1 finished its page work, but retirement stays held while group 1 has a live member.
        const second = yield* preview.pipe(Effect.forkScoped);
        const secondLoad = yield* Queue.take(cdp.loads);
        expect(secondLoad.pid).toBe(2);
        const third = yield* preview.pipe(Effect.forkScoped);
        const thirdLoad = yield* Queue.take(cdp.loads);
        expect(thirdLoad.pid).toBe(3);
        const fourth = yield* preview.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        expect(cdp.count()).toBe(3);
        expect(yield* Queue.size(cdp.loads)).toBe(0);
        expect(yield* Fiber.join(first).pipe(Effect.timeoutOption(0))).toEqual(Option.none());

        stuckAlive = false;
        yield* TestClock.adjust("50 millis");
        expect(yield* Fiber.join(first)).toBe(1);
        const fourthLoad = yield* Queue.take(cdp.loads);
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
      const cdp = yield* fakeCdp({ holdLoad: [1, 2, 3, 4] });
      const browserLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, cdp.spawner);
      yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        const preview = htmlRender.preview({ html: "<p>Hi</p>" });
        const first = yield* preview.pipe(Effect.forkScoped);
        const firstLoad = yield* Queue.take(cdp.loads);
        const second = yield* preview.pipe(Effect.forkScoped);
        const secondLoad = yield* Queue.take(cdp.loads);
        const third = yield* preview.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust(0);
        expect(cdp.count()).toBe(2);
        expect(yield* Queue.size(cdp.loads)).toBe(0);

        yield* Deferred.succeed(firstLoad.loadGate, undefined);
        expect((yield* Fiber.join(first)).contentHeight).toBe(101);
        const thirdLoad = yield* Queue.take(cdp.loads);
        expect(cdp.peak()).toBeLessThanOrEqual(3);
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
        const cdp = yield* fakeCdp({
          holdStartup: state === "starting" ? [2] : [],
          holdLoad: [2, 3, 4],
        });
        const browserLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, cdp.spawner);
        yield* Effect.gen(function* () {
          const htmlRender = yield* HtmlRender.HtmlRender;
          const preview = htmlRender.preview({ html: "<p>Hi</p>" });
          expect((yield* preview).contentHeight).toBe(101);
          yield* Queue.take(cdp.loads);
          yield* Queue.take(cdp.spawned);
          const spare = yield* Queue.take(cdp.spawned);
          yield* Deferred.await(state === "starting" ? spare.starting : spare.ready);
          yield* TestClock.adjust(0);

          const gate = yield* Deferred.make<void>();
          const both = yield* Effect.forEach(
            [preview, preview],
            (request) => Deferred.await(gate).pipe(Effect.andThen(request)),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkScoped);
          yield* Deferred.succeed(gate, undefined);
          const first = yield* Queue.take(cdp.loads);
          const second = yield* Queue.take(cdp.loads);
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
          expect(cdp.peak()).toBe(3);
        }).pipe(
          Effect.provide(layerHtmlRender("fake-chromium", undefined, browserLayer)),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(ProcessGroupAlive, () => Effect.succeed(false)),
        );
      }),
  );
});

describe("HtmlRender", () => {
  it.effect("inlines local images by absolute path and leaves URLs and relative paths alone", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "hobotnica-html-images-",
      });
      const png = path.join(directory, "shot.png");
      const svg = path.join(directory, "logo.svg");
      const commented = `<!-- <img src="/hobotnica-missing/shot.png"> -->`;
      yield* fileSystem.writeFile(png, PNG_BYTES);
      yield* fileSystem.writeFileString(svg, "<svg/>");
      const kept = [
        "https://example.com/a.png",
        "//cdn.example.com/b.png",
        "./c.png",
        "data:image/png;base64,AAAA",
      ];

      const prepared = yield* htmlRender.prepare(
        [
          "<!doctype html><html><head><title>Shots</title></head><body>",
          `${commented}<img src="${png}"><div style="background:url(${svg})"></div>`,
          `<!--><img src="${png}"><!-- note --!><img src="${png}">`,
          `<script>const marker = '<!--'; const shots = ['${png}', \`${svg}\`];</script>`,
          ...kept.map((src) => `<img src="${src}">`),
          "</body></html>",
        ].join(""),
      );

      const pngUri = `data:image/png;base64,${Base64.encode(PNG_BYTES)}`;
      const svgUri = `data:image/svg+xml;base64,${Base64.encode("<svg/>")}`;
      expect(prepared).toContain(`${commented}<img src="${pngUri}">`);
      expect(prepared).toContain(`<!--><img src="${pngUri}"><!-- note --!><img src="${pngUri}">`);
      expect(prepared).toContain(`url(${svgUri})`);
      expect(prepared).toContain(`['${pngUri}', \`${svgUri}\`]`);
      expect(prepared).not.toContain(directory);
      for (const src of kept) expect(prepared).toContain(`<img src="${src}">`);
      expect(prepared.indexOf("<head>")).toBeLessThan(
        prepared.indexOf('<style id="hobotnica-theme">'),
      );
      expect(prepared.indexOf('<style id="hobotnica-theme">')).toBeLessThan(
        prepared.indexOf("<title>"),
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
      ]) {
        const error = yield* htmlRender.prepare(page).pipe(Effect.flip);
        expect(error).toBeInstanceOf(HtmlRender.HtmlRenderViewportHeightError);
      }
      yield* htmlRender.prepare('<div style="--label:&quot_ 100vh&quot;"></div>');
      for (const quote of ["&quot;", "&#34;", "&#x22;", "&apos;", "&#39;", "&#x27;"]) {
        yield* htmlRender.prepare(`<div style="--label: ${quote}100vh${quote}"></div>`);
      }
      yield* htmlRender.prepare(
        '<style>main{width:100vw;height:320px}</style><img src="data:image/png;base64,AB1vh+2vh/3vhC">',
      );
      yield* htmlRender.prepare(
        '<style>.h-100vmax,.min-h-100vb{height:200px}</style><main class="h-100vmax">hi</main>',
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

      const html = `<img src="${link}">`;
      const error = yield* htmlRender.prepare(html, Effect.succeed(workspace)).pipe(Effect.flip);
      expect(error._tag).toBe("HtmlRenderLocalImageAccessError");
      expect(yield* htmlRender.prepare(html)).toContain(
        `data:image/png;base64,${Base64.encode(PNG_BYTES)}`,
      );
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

      const html = `<img src="${link}">`;
      const error = yield* htmlRender.prepare(html, Effect.succeed(workspace)).pipe(Effect.flip);
      expect(error._tag).toBe("HtmlRenderLocalImageAccessError");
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
          `<img title="<!--" src="${missing}"><img src='${folder}'><img src="C:\\nope\\shot.webp"><img src="${secret}"><img src="${report}"><img src="${config}"><img src="${stalling}"><img src="${unclosed}"><img src="${upper}"><img src="${longer}">`,
        )
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(HtmlRender.HtmlRenderImagesNotFoundError);
      expect(error._tag === "HtmlRenderImagesNotFoundError" && error.paths).toEqual([
        missing,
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
        path.join(directory, "missing.html"),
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
      for (const file of [foreign, nested]) {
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
      const cdp = yield* fakeCdp();
      const browserLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, cdp.spawner);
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

  it.live("fits tall previews at live height and crops captures at 4000px", (ctx) =>
    Effect.gen(function* () {
      const executable = yield* testBrowserExecutable;
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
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

  // Windows reports ENOENT asynchronously for this path instead of throwing ENOTDIR.
  describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "when the browser spawn throws synchronously",
    () => {
      it.live("reports a typed preview error", () =>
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
          expect(error).toMatchObject({ cause: { code: "ENOTDIR" } });
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );
    },
  );

  // The fake browser is a shebang script, which Windows cannot execute.
  describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "when the browser cannot be signalled",
    () => {
      // A browser Hobotnica cannot signal, as under AppArmor in an LXC container, must still exit.
      it.live("asks the browser to close when the preview finishes instead of signalling it", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "hobotnica-fake-browser-",
          });
          const executable = path.join(directory, "chrome-headless-shell");
          const exitRecord = path.join(directory, "exited");
          yield* writeFakeBrowser(executable, exitRecord);

          const preview = yield* HtmlRender.HtmlRender.use((htmlRender) =>
            htmlRender.preview({ html: "<p>x</p>" }),
          ).pipe(Effect.provide(layerHtmlRender(executable)));
          const logged = preview.consoleMessages[0]?.text ?? "";
          expect(logged.isWellFormed()).toBe(true);
          expect(logged).toHaveLength(500);

          const exitedBy = yield* fileSystem.readFileString(exitRecord).pipe(Effect.option);
          expect(Option.getOrElse(exitedBy, () => "killed by a signal")).toBe("asked to close");
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );

      it.effect("reports a typed timeout when the browser never settles", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "hobotnica-fake-browser-",
          });
          const executable = path.join(directory, "chrome-headless-shell");
          const stallRecord = path.join(directory, "evaluating");
          yield* writeFakeBrowser(executable, path.join(directory, "exited"), stallRecord);

          const rendering = yield* HtmlRender.HtmlRender.use((htmlRender) =>
            htmlRender.preview({ html: "<p>x</p>", width: 800, appearance: "light" }),
          ).pipe(Effect.provide(layerHtmlRender(executable)), Effect.flip, Effect.forkScoped);

          yield* Effect.callback<void>((resume) => {
            const ready = () => {
              watcher.close();
              resume(Effect.void);
            };
            const watcher = NodeFS.watch(directory, (_event, name) => {
              if (name === "evaluating") ready();
            });
            if (NodeFS.existsSync(stallRecord)) ready();
            return Effect.sync(() => watcher.close());
          });
          yield* TestClock.adjust("5 seconds");

          const error = yield* Fiber.join(rendering);
          expect(error).toBeInstanceOf(HtmlRenderBrowserError);
          expect(error).toMatchObject({ reason: "the page did not settle" });
        }).pipe(Effect.provide(NodeServices.layer)),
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

  it.live("matches preview media queries and text colors to the requested appearance", (ctx) =>
    Effect.gen(function* () {
      const executable = yield* testBrowserExecutable;
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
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
      const executable = yield* testBrowserExecutable;
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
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
        const executable = yield* testBrowserExecutable;
        if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
        const listen = yield* Effect.acquireRelease(
          Effect.sync(() => vi.spyOn(NodeNet.Server.prototype, "listen")),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const browser = yield* launchBrowser({
          executable,
          noSandbox: PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment),
        });
        expect(listen).not.toHaveBeenCalled();
        const screenshot = yield* captureHtmlScreenshot(browser, {
          html: [
            `<img src="https://www.google.com/images/branding/googlelogo/1x/googlelogo_color_272x92dp.png" onload="console.log('public loaded')">`,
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
        for (const host of [
          "www.google.com",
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
      const executable = yield* testBrowserExecutable;
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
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
