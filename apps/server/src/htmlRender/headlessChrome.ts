import { HTML_RENDER_MAX_FIT_HEIGHT } from "@hobotnica/shared/htmlRender";
import { AgentScope, agentScopeLauncherScript } from "@hobotnica/shared/AgentScope";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import type { ThemeAppearance } from "@hobotnica/shared/themePalettes";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { constVoid } from "effect/Function";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type { Browser, BrowserContext, CDPSession } from "playwright-core";

import { antiPhoneHomeChromiumOptions } from "../preview/PreviewBrowser.ts";
import { playwrightLaunchOutput } from "../preview/PreviewBrowserHost.ts";
import { loadPlaywright, playwrightChromiumDefaultArgs } from "../preview/ServerBrowserContexts.ts";
import { publicProxy } from "./publicProxy.ts";

export class HtmlRenderBrowserError extends Schema.TaggedError<HtmlRenderBrowserError>()(
  "HtmlRenderBrowserError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    output: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `Headless Chrome could not render the page: ${this.reason}.`;
  }
}

export interface ConsoleMessage {
  readonly level: "log" | "info" | "warning" | "error";
  readonly text: string;
}

export interface CaptureInput {
  readonly html: string;
  readonly width: number;
  readonly urlFragment: string;
  readonly appearance: ThemeAppearance;
}

export interface Capture {
  readonly png: string;
  readonly contentHeight: number;
  readonly capturedHeight: number;
  readonly consoleMessages: ReadonlyArray<ConsoleMessage>;
}

export interface HeadlessBrowser {
  readonly pid: number;
  readonly isConnected: () => boolean;
  readonly disconnected: Effect.Effect<void>;
  readonly capture: (input: CaptureInput) => Effect.Effect<Capture, HtmlRenderBrowserError>;
}

export interface LaunchInput {
  readonly executable: string;
  readonly noSandbox: boolean;
  /** Holds the short-lived scripts that start Chrome in its own cgroup; must allow execution. */
  readonly launchersDir: string;
}

const MAX_CONSOLE_MESSAGES = 20;
const MAX_CONSOLE_TEXT_CHARS = 500;
const VIEWPORT_HEIGHT = 800;
const LAUNCH_TIMEOUT_MS = 20_000;
const CAPTURE_TIMEOUT = "20 seconds";
const COMMAND_TIMEOUT = "5 seconds";
const CLOSE_TIMEOUT = "2 seconds";
const PROCESS_GROUP_EXIT_TIMEOUT_MS = 5_000;
const PROXY_BYPASS_LIST = "<-loopback>";
// Chrome blocks file access; images arrive inlined. Browser-only .localhost permits secure contexts and HTTP resources.
// publicProxy blocks local networks; intercepting main-frame navigations and forbidding popups keeps captures isolated.
const PAGE_ORIGIN = "http://hobotnica-page.localhost";
const PAGE_URL = `${PAGE_ORIGIN}/page.html`;
const PAGE_NAME = "page.html";
// Previews have no use for WebRTC, whose ICE servers can make the browser resolve names outside the proxy.
const REMOVE_WEBRTC = "delete window.RTCPeerConnection; delete window.webkitRTCPeerConnection;";
const PAGE_RESPONSE = {
  responseCode: 200,
  responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
};
const NAVIGATION_BLOCKED_RESPONSE = {
  responseCode: 403,
  responseHeaders: [
    { name: "Content-Type", value: "text/html; charset=utf-8" },
    {
      name: "Content-Security-Policy",
      // CDP still needs to run the paint probe in the opaque-origin document.
      value: "default-src 'none'; img-src data:; sandbox allow-scripts",
    },
  ],
  body: Buffer.from(
    '<!doctype html><link rel="icon" href="data:,"><p>Navigation blocked by Hobotnica.</p>',
  ).toString("base64"),
};

// Wait for fonts and two paint frames to capture late layout.
const SETTLE_EXPRESSION =
  "document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))";
// scrollHeight is at least viewport height; use the root box for shorter pages.
const MEASURE_EXPRESSION =
  "(() => { const root = document.documentElement; return root.scrollHeight > root.clientHeight ? root.scrollHeight : root.getBoundingClientRect().height; })()";

const clipConsoleText = (text: string) => {
  if (text.length <= MAX_CONSOLE_TEXT_CHARS) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(MAX_CONSOLE_TEXT_CHARS - 1);
  const end =
    last >= 0xd800 && last <= 0xdbff ? MAX_CONSOLE_TEXT_CHARS - 1 : MAX_CONSOLE_TEXT_CHARS;
  return `${text.slice(0, end)}…`;
};

interface RemoteObject {
  readonly type: string;
  readonly value?: unknown;
  readonly description?: string;
}

const remoteObjectText = (value: RemoteObject) =>
  typeof value.value === "string"
    ? value.value
    : (value.description ?? (value.value === undefined ? value.type : String(value.value)));

const formatTokens = (format: string) => format.split(/(%[%sdifoOc])/).reverse();

// Chrome sends a format string and its values apart; `%c` only styles the text.
const consoleArgsText = (args: ReadonlyArray<RemoteObject>) => {
  const first = args[0];
  if (first?.type !== "string") return args.map(remoteObjectText).join(" ");
  let index = 1;
  let text = "";
  const tokens = formatTokens(remoteObjectText(first));
  for (let token = tokens.pop(); token !== undefined; token = tokens.pop()) {
    if (token === "%%") text += "%";
    else if (!/^%[sdifoOc]$/.test(token)) text += token;
    else {
      const value = args[index++];
      if (!value) text += token;
      // Text filled in by `%s` can hold placeholders of its own.
      else if (token === "%s") {
        for (const nested of formatTokens(remoteObjectText(value))) tokens.push(nested);
      } else if (token !== "%c") text += remoteObjectText(value);
    }
  }
  return [text, ...args.slice(index).map(remoteObjectText)].join(" ");
};

const CONSOLE_LEVELS: Readonly<Record<string, ConsoleMessage["level"]>> = {
  log: "log",
  debug: "log",
  dir: "log",
  dirxml: "log",
  table: "log",
  trace: "log",
  count: "log",
  timeEnd: "log",
  info: "info",
  warning: "warning",
  error: "error",
  assert: "error",
};

function parseLinuxProcStat(
  stat: string,
): { readonly state: string; readonly pgrp: number } | undefined {
  const closeParen = stat.lastIndexOf(")");
  if (closeParen === -1) return undefined;
  const fields = stat
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/);
  const state = fields[0];
  const pgrp = Number(fields[2]);
  if (state === undefined || state.length === 0 || !Number.isSafeInteger(pgrp)) return undefined;
  return { state, pgrp };
}

export const hasLiveLinuxProcessGroupMember = Effect.fn(
  "headlessChrome.hasLiveLinuxProcessGroupMember",
)(function* (pgid: number) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* fs.readDirectory("/proc").pipe(Effect.option);
  if (Option.isNone(entries)) return undefined;
  const states = yield* Effect.forEach(
    entries.value.filter((entry) => /^\d+$/.test(entry)),
    (entry) =>
      fs.readFileString(`/proc/${entry}/stat`).pipe(
        Effect.map(parseLinuxProcStat),
        Effect.orElseSucceed(() => undefined),
      ),
    { concurrency: 8 },
  );
  return states.some(
    (entry) =>
      entry !== undefined && entry.pgrp === pgid && entry.state !== "Z" && entry.state !== "X",
  );
});

function probeProcessGroup(pid: number): "alive" | "eperm" | "gone" {
  try {
    process.kill(-pid, 0);
    return "alive";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM" ? "eperm" : "gone";
  }
}

const defaultProcessGroupAlive = Effect.fn("headlessChrome.defaultProcessGroupAlive")(function* (
  pid: number,
) {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32" || pid <= 1) return false;
  const probe = probeProcessGroup(pid);
  if (probe === "gone") return false;
  if (platform === "linux") {
    const live = yield* hasLiveLinuxProcessGroupMember(pid);
    if (live !== undefined) return live;
  }
  return probe === "alive";
});

export const ProcessGroupAlive = Context.Reference<
  (pid: number) => Effect.Effect<boolean, never, FileSystem.FileSystem>
>("@hobotnica/server/htmlRender/headlessChrome/ProcessGroupAlive", {
  defaultValue: () => defaultProcessGroupAlive,
});

const killProcessGroup = (pgid: number) =>
  Effect.sync(() => {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
  });

/**
 * The group can outlive its leader; hold the caller until no live non-zombie member remains.
 * A process stuck in the kernel ignores SIGKILL, so give up at a deadline instead of holding the
 * caller's browser slot and server shutdown forever.
 */
export const awaitProcessGroupExit = Effect.fn("headlessChrome.awaitProcessGroupExit")(function* (
  pgid: number,
  kill: Effect.Effect<void>,
) {
  const isProcessGroupAlive = yield* ProcessGroupAlive;
  const deadline = (yield* Clock.currentTimeMillis) + PROCESS_GROUP_EXIT_TIMEOUT_MS;
  while (yield* isProcessGroupAlive(pgid)) {
    if ((yield* Clock.currentTimeMillis) >= deadline) {
      yield* Effect.logWarning("headless Chrome processes survived SIGKILL", { pgid });
      return;
    }
    yield* kill;
    yield* Effect.sleep("50 millis");
  }
});

const browserCall = <A>(reason: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new HtmlRenderBrowserError({ reason, cause }),
  });

const boundedBrowserCall = <A>(
  reason: string,
  run: () => Promise<A>,
  timeoutReason: string,
  timeout: Duration.Input = COMMAND_TIMEOUT,
) =>
  browserCall(reason, run).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(new HtmlRenderBrowserError({ reason: timeoutReason })),
    }),
  );

const launchFailure = (cause: unknown) => {
  const output = playwrightLaunchOutput(cause);
  return new HtmlRenderBrowserError({
    reason: "the browser could not be started",
    cause,
    ...(output === undefined ? {} : { output }),
  });
};

// Playwright hides the process; a pid of 0 leaves retirement to Playwright's own close.
const browserPid = Effect.fn("headlessChrome.browserPid")(function* (browser: Browser) {
  return yield* browserCall("the browser process id could not be read", async () => {
    const session = await browser.newBrowserCDPSession();
    try {
      const { processInfo } = await session.send("SystemInfo.getProcessInfo");
      return processInfo.find(({ type }) => type === "browser")?.id ?? 0;
    } finally {
      await session.detach().catch(constVoid);
    }
  }).pipe(
    Effect.orElseSucceed(() => 0),
    Effect.timeoutOrElse({
      duration: COMMAND_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new HtmlRenderBrowserError({ reason: "the browser did not reply after launch" }),
        ),
    }),
  );
});

// Only a verified group leader is eligible for group signals; a pid of 0 or 1 would hit far more.
const ownGroupLeader = Effect.fn("headlessChrome.ownGroupLeader")(function* (pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || (yield* HostProcess.isWindows)) return undefined;
  if ((yield* HostProcess.Platform) !== "linux") return pid;
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.readFileString(`/proc/${pid}/stat`).pipe(Effect.option);
  return Option.isSome(stat) && parseLinuxProcStat(stat.value)?.pgrp === pid ? pid : undefined;
});

const scratchDirectory = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.acquireRelease(
    fileSystem.makeTempDirectory({ prefix: "hobotnica-html-preview-" }),
    (directory) => fileSystem.remove(directory, { recursive: true }).pipe(Effect.ignore),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new HtmlRenderBrowserError({ reason: "a temporary directory could not be created", cause }),
    ),
  );
});

/** Attach scoped retirement, process-group tracking, and capture handling to a launched browser. */
export const attachBrowser = Effect.fn("headlessChrome.attachBrowser")(function* <R>(
  acquireBrowser: Effect.Effect<Browser, HtmlRenderBrowserError, R>,
) {
  let verifiedLeader: number | undefined;
  // The launch settles before release, so its process tree is never orphaned mid-start.
  const browser = yield* Effect.acquireRelease(acquireBrowser, (browser) =>
    Effect.gen(function* () {
      // Playwright asks Chrome to quit over CDP first; signals can miss a confined
      // browser (AppArmor in LXC).
      yield* browserCall("the browser did not close", () => browser.close()).pipe(
        Effect.timeout(CLOSE_TIMEOUT),
        Effect.ignore,
      );
      if (verifiedLeader !== undefined) {
        yield* awaitProcessGroupExit(verifiedLeader, killProcessGroup(verifiedLeader));
      }
    }),
  );

  // Register close cleanup before PID discovery so interruption or a stalled browser cannot leak it.
  const pid = yield* browserPid(browser);
  // Verify group leadership while Chrome is live; after close `/proc/<pid>/stat` is already gone.
  verifiedLeader = yield* ownGroupLeader(pid);

  const disconnected = yield* Deferred.make<void>();
  browser.on("disconnected", () => Deferred.doneUnsafe(disconnected, Effect.void));
  if (!browser.isConnected()) Deferred.doneUnsafe(disconnected, Effect.void);

  const capture = (captureInput: CaptureInput) =>
    captureIn(browser, captureInput).pipe(Effect.scoped);

  return {
    pid,
    isConnected: () => browser.isConnected(),
    disconnected: Deferred.await(disconnected),
    capture,
  } satisfies HeadlessBrowser;
});

/**
 * An OOM-killed renderer in the server's own cgroup would count against the server's unit, so
 * Chrome starts in an agent scope. Playwright takes a path, not a command line.
 */
const scopedExecutable = Effect.fn("headlessChrome.scopedExecutable")(function* (
  input: LaunchInput,
  browserScope: Scope.Scope,
) {
  const agentScope = yield* AgentScope;
  const launch = yield* agentScope.wrap({
    command: input.executable,
    args: [],
    name: "html-preview",
  });
  // The launcher file belongs to the launch call. Its unit belongs to the browser.
  if (launch.unit !== undefined)
    yield* Scope.addFinalizer(browserScope, agentScope.stop(launch.unit));
  if (launch.command === input.executable) return input.executable;
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.gen(function* () {
    yield* fileSystem.makeDirectory(input.launchersDir, { recursive: true });
    const launcher = yield* fileSystem.makeTempFileScoped({
      directory: input.launchersDir,
      prefix: "html-preview-",
    });
    yield* fileSystem.writeFileString(launcher, agentScopeLauncherScript(launch));
    yield* fileSystem.chmod(launcher, 0o700);
    return launcher;
  }).pipe(
    Effect.mapError(
      (cause) =>
        new HtmlRenderBrowserError({ reason: "the browser launcher could not be written", cause }),
    ),
  );
});

/** A single-use browser, separate from the interactive preview browser, under a dead proxy. */
export const launchBrowser = Effect.fn("headlessChrome.launchBrowser")(function* (
  input: LaunchInput,
) {
  const path = yield* Path.Path;
  const directory = yield* scratchDirectory;
  const browserScope = yield* Effect.scope;
  return yield* attachBrowser(
    // The launcher outlives the whole launch call, since Playwright can retry the same path.
    Effect.gen(function* () {
      const executablePath = yield* scopedExecutable(input, browserScope);
      return yield* Effect.tryPromise({
        try: async () => {
          const antiPhoneHome = antiPhoneHomeChromiumOptions(await playwrightChromiumDefaultArgs());
          // The persistent default context opens about:blank, starting a renderer before any capture.
          const defaultContext = await loadPlaywright().chromium.launchPersistentContext(
            path.join(directory, "profile"),
            {
              executablePath,
              headless: true,
              chromiumSandbox: !input.noSandbox,
              artifactsDir: directory,
              acceptDownloads: false,
              // The server's own shutdown closes the browser through this scope.
              handleSIGINT: false,
              handleSIGTERM: false,
              handleSIGHUP: false,
              timeout: LAUNCH_TIMEOUT_MS,
              ignoreDefaultArgs: ["--disable-popup-blocking", ...antiPhoneHome.ignoreDefaultArgs],
              args: [
                ...antiPhoneHome.args,
                "--disable-gpu",
                "--block-new-web-contents",
                "--proxy-server=socks5://127.0.0.1:0",
                // Loopback would otherwise skip the proxy.
                `--proxy-bypass-list=${PROXY_BYPASS_LIST}`,
                // WebRTC would otherwise send UDP, which no proxy carries.
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
              ],
            },
          );
          return defaultContext.browser()!;
        },
        catch: launchFailure,
      });
    }).pipe(Effect.scoped),
  );
});

export type LaunchBrowser = (
  input: LaunchInput,
) => Effect.Effect<
  HeadlessBrowser,
  HtmlRenderBrowserError,
  Scope.Scope | FileSystem.FileSystem | Path.Path
>;

export const BrowserLauncher = Context.Reference<LaunchBrowser>(
  "@hobotnica/server/htmlRender/headlessChrome/BrowserLauncher",
  { defaultValue: () => launchBrowser },
);

const acquireBrowserContext = Effect.fn("headlessChrome.acquireBrowserContext")(function* (
  browser: Browser,
  options: Parameters<Browser["newContext"]>[0],
) {
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      let handedOff = false;
      let creating: Promise<BrowserContext> | undefined;
      const closeIfLate = () => {
        void creating?.then((context) => {
          if (!handedOff) return context.close().catch(constVoid);
        }, constVoid);
      };
      const context = yield* restore(
        boundedBrowserCall(
          "the capture context could not be created",
          () => {
            creating = browser.newContext(options);
            return creating;
          },
          "creating the capture context did not reply",
        ),
      ).pipe(Effect.onError(() => Effect.sync(closeIfLate)));
      handedOff = true;
      yield* Effect.addFinalizer(() =>
        browserCall("the capture context did not close", () => context.close()).pipe(
          Effect.timeout(CLOSE_TIMEOUT),
          Effect.ignore,
        ),
      );
      return context;
    }),
  );
});

const captureIn = Effect.fnUntraced(function* (browser: Browser, input: CaptureInput) {
  const proxy = yield* publicProxy.pipe(
    Effect.mapError(
      (cause) => new HtmlRenderBrowserError({ reason: "the preview proxy could not start", cause }),
    ),
  );
  // An isolated context per capture: Chrome's default context can stall Fetch interception.
  const context = yield* acquireBrowserContext(browser, {
    proxy: { server: `socks5://127.0.0.1:${proxy.port}`, bypass: PROXY_BYPASS_LIST },
    viewport: { width: input.width, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: 1,
    colorScheme: input.appearance,
    acceptDownloads: false,
  });
  // Runs before page scripts in every frame, including out-of-process ones.
  yield* boundedBrowserCall(
    "the capture context could not be prepared",
    () => context.addInitScript({ content: REMOVE_WEBRTC }),
    "preparing the capture context did not reply",
  );
  const page = yield* boundedBrowserCall(
    "the capture page could not be opened",
    () => context.newPage(),
    "opening the capture page did not reply",
  );
  const session = yield* boundedBrowserCall(
    "the capture page could not be inspected",
    () => context.newCDPSession(page),
    "inspecting the capture page did not reply",
  );

  const command = <A>(
    method: string,
    run: (session: CDPSession) => Promise<A>,
    timeoutReason = `${method} did not reply`,
    timeout: Duration.Input = COMMAND_TIMEOUT,
  ) => boundedBrowserCall(`${method} failed`, () => run(session), timeoutReason, timeout);

  const { frameTree } = yield* command("Page.getFrameTree", (cdp) => cdp.send("Page.getFrameTree"));
  const mainFrameId = frameTree.frame.id;
  const body = Buffer.from(input.html, "utf8").toString("base64");
  const consoleMessages: Array<ConsoleMessage> = [];
  let omittedConsoleMessages = 0;
  const record = (message: ConsoleMessage | undefined) => {
    if (message === undefined) return;
    if (consoleMessages.length >= MAX_CONSOLE_MESSAGES) {
      omittedConsoleMessages += 1;
      return;
    }
    consoleMessages.push({
      level: message.level,
      text: clipConsoleText(message.text.replaceAll(PAGE_URL, PAGE_NAME)),
    });
  };
  const loaded = yield* Deferred.make<void>();
  const gone = yield* Deferred.make<void>();
  const markGone = () => Deferred.doneUnsafe(gone, Effect.void);
  page.once("close", markGone);
  page.once("crash", markGone);

  session.on("Page.loadEventFired", () => Deferred.doneUnsafe(loaded, Effect.void));
  session.on("Runtime.consoleAPICalled", (event) => {
    const level = CONSOLE_LEVELS[event.type];
    if (!level) return;
    // console.dir displays its arguments literally.
    const text =
      event.type === "dir"
        ? event.args.map(remoteObjectText).join(" ")
        : consoleArgsText(event.args);
    record({ level, text: event.type === "assert" ? `Assertion failed: ${text}` : text });
  });
  session.on("Runtime.exceptionThrown", ({ exceptionDetails: { exception, text } }) => {
    // Thrown primitives have no description. Keep Chrome's "Uncaught" context.
    record({
      level: "error",
      text: exception?.description ?? (exception ? `${text} ${remoteObjectText(exception)}` : text),
    });
  });
  session.on("Log.entryAdded", ({ entry }) => {
    if (entry.level === "error" || entry.level === "warning") {
      record({ level: entry.level, text: entry.url ? `${entry.text} ${entry.url}` : entry.text });
    }
  });
  let servedMainDocument = false;
  session.on("Fetch.requestPaused", (paused) => {
    const { requestId } = paused;
    const url = paused.request.url.split("#", 1)[0]!;
    const document = paused.resourceType === "Document";
    const isInitialMainDocument =
      url === PAGE_URL && document && paused.frameId === mainFrameId && !servedMainDocument;
    if (isInitialMainDocument) {
      servedMainDocument = true;
    }
    const reply: Promise<unknown> = isInitialMainDocument
      ? session.send("Fetch.fulfillRequest", { requestId, ...PAGE_RESPONSE, body })
      : document && paused.frameId === mainFrameId
        ? session.send("Fetch.fulfillRequest", { requestId, ...NAVIGATION_BLOCKED_RESPONSE })
        : // Subframes may show other sites covered by Local Network Access.
          document && !url.startsWith(`${PAGE_ORIGIN}/`)
          ? session.send("Fetch.continueRequest", { requestId })
          : session.send("Fetch.failRequest", { requestId, errorReason: "AccessDenied" });
    reply.catch(constVoid);
  });

  yield* command("Page.enable", (cdp) => cdp.send("Page.enable"));
  yield* command("Runtime.enable", (cdp) => cdp.send("Runtime.enable"));
  yield* command("Log.enable", (cdp) => cdp.send("Log.enable"));
  // Intercept Hobotnica's page and all document navigations.
  yield* command("Fetch.enable", (cdp) =>
    cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: `${PAGE_ORIGIN}/*` }, { urlPattern: "*", resourceType: "Document" }],
    }),
  );

  const navigation = yield* command("Page.navigate", (cdp) =>
    cdp.send("Page.navigate", { url: `${PAGE_URL}${input.urlFragment}` }),
  );
  if (navigation.errorText) {
    return yield* new HtmlRenderBrowserError({ reason: "the page could not be opened" });
  }
  yield* Effect.raceFirst(
    Deferred.await(loaded),
    Deferred.await(gone).pipe(
      Effect.andThen(
        Effect.fail(new HtmlRenderBrowserError({ reason: "the browser closed the page" })),
      ),
    ),
  );
  yield* command(
    "Runtime.evaluate",
    (cdp) => cdp.send("Runtime.evaluate", { expression: SETTLE_EXPRESSION, awaitPromise: true }),
    "the page did not settle",
  );
  const measured = yield* command("Runtime.evaluate", (cdp) =>
    cdp.send("Runtime.evaluate", { expression: MEASURE_EXPRESSION, returnByValue: true }),
  );
  const height: unknown = measured.result.value;
  if (typeof height !== "number" || !Number.isFinite(height)) {
    return yield* new HtmlRenderBrowserError({ reason: "the page could not be measured" });
  }
  const contentHeight = Math.max(0, Math.ceil(height));
  const capturedHeight = Math.max(1, Math.min(contentHeight, HTML_RENDER_MAX_FIT_HEIGHT));
  const { data: png } = yield* command(
    "Page.captureScreenshot",
    (cdp) =>
      cdp.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: input.width, height: capturedHeight, scale: 1 },
      }),
    "Page.captureScreenshot did not reply",
    "15 seconds",
  );

  const notes: Array<ConsoleMessage> = [];
  if (omittedConsoleMessages > 0) {
    notes.push({
      level: "warning",
      text: `${omittedConsoleMessages} more console messages were omitted.`,
    });
  }
  for (const [host, address] of proxy.fakeIpHosts) {
    notes.push({
      level: "warning",
      text: clipConsoleText(
        `DNS returned blocked 198.18.0.0/15 addresses, which may come from Clash or Mihomo fake-IP DNS. Inline the resource, add its host to fake-ip-filter, or switch DNS to redir-host. Affected host: ${host} (${address})`,
      ),
    });
  }
  return {
    png,
    contentHeight,
    capturedHeight,
    consoleMessages: [...consoleMessages, ...notes],
  } satisfies Capture;
});

export const withCaptureTimeout = <A, E, R>(capture: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.forkChild(capture, { uninterruptible: false }),
    (fiber) =>
      Fiber.join(fiber).pipe(
        Effect.timeoutOrElse({
          duration: CAPTURE_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new HtmlRenderBrowserError({
                reason: `the page did not finish loading within ${CAPTURE_TIMEOUT}`,
              }),
            ),
        }),
      ),
    Fiber.interrupt,
  );
