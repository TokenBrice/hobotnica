import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { HtmlRenderBrowserError, launchBrowser, withCaptureTimeout } from "./headlessChrome.ts";

const MAX_ALLOCATED_BROWSERS = 3;
const RSS_SAMPLE_INTERVAL = "10 seconds";
const MIB = 1024 ** 2;

type Browser = Effect.Success<ReturnType<typeof launchBrowser>>;
type LaunchInput = Parameters<typeof launchBrowser>[0];

export const readProcessTreeRss = Effect.fn("warmChromePool.readProcessTreeRss")(
  function* (rootPid: number) {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* fs.readDirectory("/proc");
    const processes = yield* Effect.forEach(
      entries.filter((entry) => /^\d+$/.test(entry)),
      (entry) =>
        fs.readFileString(`/proc/${entry}/status`).pipe(
          Effect.map((status) => ({
            pid: Number(entry),
            parent: /^PPid:[ \t]+(\d+)$/m.exec(status)?.[1],
            rss: /^VmRSS:[ \t]+(\d+) kB$/m.exec(status)?.[1],
          })),
        ),
      { concurrency: 8 },
    );
    const root = processes.find(({ pid }) => pid === rootPid);
    if (root === undefined) return undefined;
    const children = new Map<number, typeof processes>();
    for (const process of processes) {
      if (process.parent === undefined) return undefined;
      const parent = Number(process.parent);
      const siblings = children.get(parent);
      if (siblings === undefined) children.set(parent, [process]);
      else siblings.push(process);
    }
    const tree = new Set([root]);
    let bytes = 0;
    for (const process of tree) {
      if (process.rss === undefined) return undefined;
      bytes += Number(process.rss) * 1024;
      for (const child of children.get(process.pid) ?? []) {
        if (tree.has(child)) return undefined;
        tree.add(child);
      }
    }
    return bytes;
  },
  Effect.orElseSucceed(() => undefined),
);

const positiveInteger = (raw: string | undefined, fallback: number) => {
  const number = Number(raw);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
};

interface Spare {
  readonly generation: number;
  readonly input: LaunchInput;
  readonly claimed: Deferred.Deferred<void>;
  readonly released: Deferred.Deferred<void>;
  readonly retired: Deferred.Deferred<void>;
  browser?: Browser;
}

export const make = Effect.fn("warmChromePool.make")(function* () {
  const services =
    yield* Effect.context<
      Exclude<Effect.Services<ReturnType<typeof launchBrowser>>, Scope.Scope>
    >();
  const env = yield* HostProcess.Environment;
  const idleTtl = positiveInteger(env.HOBOTNICA_HTML_PREVIEW_IDLE_TTL_MS, 120_000);
  const maxRss = positiveInteger(env.HOBOTNICA_HTML_PREVIEW_IDLE_RSS_MIB, 512) * MIB;
  const platform = yield* HostProcess.Platform;
  const browsers = yield* Semaphore.make(MAX_ALLOCATED_BROWSERS);
  const workers = yield* Scope.make();
  const shutdown = yield* Deferred.make<void>();
  const shutDownError = new HtmlRenderBrowserError({ reason: "the preview service shut down" });
  let closed = false;
  let generation = 0;
  let spare: Spare | undefined;

  yield* Effect.addFinalizer((exit) =>
    Effect.gen(function* () {
      closed = true;
      yield* Deferred.succeed(shutdown, undefined);
      yield* Scope.close(workers, exit).pipe(
        Effect.ensuring(browsers.withPermits(MAX_ALLOCATED_BROWSERS)(Effect.void)),
      );
    }),
  );

  const startSpare = Effect.fn("warmChromePool.startSpare")(function* (input: LaunchInput) {
    if (closed || spare !== undefined || platform === "win32") return;
    const candidate: Spare = {
      generation: ++generation,
      input,
      claimed: Deferred.makeUnsafe(),
      released: Deferred.makeUnsafe(),
      retired: Deferred.makeUnsafe(),
    };
    spare = candidate;
    const isIdle = () => spare?.generation === candidate.generation;

    const warm = Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Scope.use(scope)(
        Effect.gen(function* () {
          const browser = yield* launchBrowser(input);
          candidate.browser = browser;

          const rssExceeded = Effect.gen(function* () {
            while (isIdle()) {
              yield* Effect.sleep(RSS_SAMPLE_INTERVAL);
              if (!isIdle()) break;
              const rss = yield* readProcessTreeRss(browser.pid);
              if (rss !== undefined && rss > maxRss) return;
            }
            return yield* Effect.never;
          });
          const drain = Effect.raceAllFirst([
            Effect.sleep(idleTtl),
            browser.disconnected,
            ...(platform === "linux" ? [rssExceeded] : []),
          ]).pipe(
            // A capture can claim the spare while an RSS read is in flight.
            Effect.flatMap(() =>
              Effect.suspend(() => {
                if (!isIdle()) return Effect.never;
                spare = undefined;
                return Effect.void;
              }),
            ),
          );
          const claimed = yield* Effect.raceFirst(
            drain.pipe(Effect.as(false)),
            Deferred.await(candidate.claimed).pipe(Effect.as(true)),
          );
          if (claimed) yield* Deferred.await(candidate.released);
        }),
      );
    });
    yield* browsers.withPermit(warm).pipe(
      Effect.provideContext(services),
      Effect.ensuring(
        Effect.suspend(() => {
          if (isIdle()) spare = undefined;
          return Deferred.succeed(candidate.retired, undefined);
        }),
      ),
      Effect.ignore,
      Effect.interruptible,
      Effect.forkIn(workers),
    );
  }, Effect.uninterruptible);

  const withBrowser = <A>(
    input: LaunchInput,
    capture: (browser: Browser) => Effect.Effect<A, HtmlRenderBrowserError>,
  ) =>
    Effect.raceFirst(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (closed) return yield* shutDownError;
          const ready = spare;
          const browser = ready?.browser;
          if (
            ready !== undefined &&
            browser?.isConnected() &&
            ready.input.executable === input.executable &&
            ready.input.noSandbox === input.noSandbox
          ) {
            spare = undefined;
            yield* Deferred.succeed(ready.claimed, undefined);
            return yield* Effect.gen(function* () {
              yield* startSpare(input);
              return yield* restore(capture(browser).pipe(withCaptureTimeout));
            }).pipe(
              Effect.ensuring(
                Deferred.succeed(ready.released, undefined).pipe(
                  Effect.andThen(Deferred.await(ready.retired)),
                ),
              ),
            );
          }

          const cold = Effect.scoped(
            Effect.gen(function* () {
              if (closed) return yield* shutDownError;
              const browser = yield* launchBrowser(input);
              return yield* capture(browser);
            }),
          ).pipe(withCaptureTimeout, Effect.provideContext(services));
          const result = yield* restore(browsers.withPermit(cold));
          yield* startSpare(input);
          return result;
        }),
      ),
      Deferred.await(shutdown).pipe(Effect.andThen(Effect.fail(shutDownError))),
    );

  return { withBrowser };
});
