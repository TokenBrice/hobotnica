// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Owns Playwright resources and their idle timer outside the Effect runtime.
import { INCOGNITO_BROWSER_PROFILE_ID } from "@hobotnica/contracts";
import { constVoid } from "effect/Function";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type {
  Browser,
  BrowserContext,
  BrowserType,
  CDPSession,
  Cookie,
  Page,
} from "playwright-core";

import { antiPhoneHomeChromiumOptions } from "./PreviewBrowser.ts";
import { sandboxDisabled } from "./PreviewBrowserHost.ts";

// Playwright needs its files on disk.
const requirePlaywright = NodeModule.createRequire(import.meta.url);
export const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

const BADGE_STUB = `if (typeof WorkerNavigator === "function") for (const name of ["setAppBadge", "clearAppBadge"]) WorkerNavigator.prototype[name] = () => Promise.resolve();`;

interface CdpSession {
  send(method: string, params?: object): Promise<unknown>;
  createChildSession(...args: ReadonlyArray<unknown>): CdpSession;
}

// Playwright exposes Chromium's default switches and focus session only in process.
const implOf = <Impl>(client: Browser | BrowserContext | BrowserType | Page) => {
  const { _connection } = client as unknown as {
    readonly _connection?: { readonly toImpl?: (client: unknown) => Impl | undefined };
  };
  return _connection?.toImpl?.(client);
};

export const playwrightChromiumDefaultArgs = () => {
  const chromium = implOf<{
    defaultArgs?(options: object, persistent: boolean, directory: string): Promise<string[]>;
  }>(loadPlaywright().chromium);
  if (!chromium?.defaultArgs) {
    throw new Error("Cannot read Playwright's default Chromium arguments");
  }
  return chromium.defaultArgs({ headless: true }, false, "");
};

// The headless shell binds no BadgeService for service workers and kills the renderer of a
// worker that calls navigator.setAppBadge. Playwright resumes each worker itself, so the stub
// can only go in ahead of that resume through its in-process session; without it nothing is stubbed.
const stubWorkerBadges = (client: Browser | BrowserContext) => {
  const impl = implOf<{
    readonly _session?: CdpSession;
    readonly _browser?: { readonly _session?: CdpSession };
  }>(client);
  const root = impl?._browser?._session ?? impl?._session;
  if (!root) return;
  const createChildSession = root.createChildSession.bind(root);
  root.createChildSession = (...args) => {
    const session = createChildSession(...args);
    const send = session.send.bind(session);
    session.send = (method, params) => {
      if (method === "Runtime.runIfWaitingForDebugger") {
        void send("Runtime.evaluate", { expression: BADGE_STUB }).catch(constVoid);
      }
      return send(method, params);
    };
    return session;
  };
};

interface BrowserLauncher {
  readonly path: string;
  readonly release: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

interface Options {
  readonly profilesDir: string;
  readonly executable: () => Promise<string>;
  /**
   * A path that starts `executable`, such as one that moves Chrome out of the server's cgroup.
   * Released after the whole launch call, since Playwright retries the same path after a glibc race.
   */
  readonly launcher?: (executable: string) => Promise<BrowserLauncher | undefined>;
  readonly diagnose?: (executable: string, cause: unknown) => Promise<unknown>;
  readonly env?: NodeJS.ProcessEnv;
  /** Names Chrome in the browser's own user agent, which is all a service worker ever sends. */
  readonly chrome: {
    readonly version?: string;
    readonly platform: NodeJS.Platform;
    readonly resolveVersion?: (executable: string) => Promise<string | null>;
  };
  /** Closes the shared browser once it holds no context, or a profile's once it has no page, for this long. */
  readonly idleBrowserMs?: number;
  readonly onContextClose?: (context: BrowserContext) => void;
}

const CLOSE_TIMEOUT_MS = 5_000;

/** Waits for a close, but no longer than a wedged Chrome may hold up server shutdown. */
const settleWithin = (work: Promise<unknown>) => {
  const settled = Promise.withResolvers<void>();
  const timer = setTimeout(settled.resolve, CLOSE_TIMEOUT_MS);
  timer.unref?.();
  void work.then(constVoid, constVoid).then(settled.resolve);
  return settled.promise.finally(() => clearTimeout(timer));
};

const FALLBACK_CHROME_VERSION = "136.0.0.0";
const CHROME_VERSION_PROBE_TIMEOUT_MS = 5_000;
const CHROME_VERSION_PATTERN = /\b(\d+(?:\.\d+){1,3})\b/;

const chromeVersionCache = new Map<string, Promise<string | null>>();

export function parseChromeVersionOutput(output: string): string | null {
  return CHROME_VERSION_PATTERN.exec(output)?.[1] ?? null;
}

const executableFingerprint = async (executable: string): Promise<string | null> => {
  try {
    const info = await NodeFSP.stat(executable);
    return `${executable}\0${info.mtimeMs}\0${info.size}`;
  } catch {
    return null;
  }
};

const probeChromeExecutableVersion = async (executable: string): Promise<string> => {
  const key = await executableFingerprint(executable);
  if (key !== null) {
    const cached = chromeVersionCache.get(key);
    if (cached) {
      const resolved = await cached;
      if (resolved !== null) return resolved;
    }
  }
  const pending = new Promise<string | null>((resolve) => {
    NodeChildProcess.execFile(
      executable,
      ["--version"],
      { timeout: CHROME_VERSION_PROBE_TIMEOUT_MS, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          resolve(null);
          return;
        }
        const parsed =
          parseChromeVersionOutput(String(stdout)) ?? parseChromeVersionOutput(String(stderr));
        resolve(parsed);
      },
    );
  });
  if (key !== null) {
    chromeVersionCache.set(key, pending);
    void pending.then((resolved) => {
      if (resolved === null && chromeVersionCache.get(key) === pending) {
        chromeVersionCache.delete(key);
      }
    });
  }
  return (await pending) ?? FALLBACK_CHROME_VERSION;
};

const UA_PLATFORMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macOS",
  linux: "Linux",
  win32: "Windows",
};

// Chrome froze its user agent apart from the major version.
const UA_SYSTEMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "Macintosh; Intel Mac OS X 10_15_7",
  linux: "X11; Linux x86_64",
  win32: "Windows NT 10.0; Win64; x64",
};

const chromeToken = (major: string) => `Chrome/${major}.0.0.0`;

const chromeUserAgent = (chrome: {
  readonly version: string;
  readonly platform: NodeJS.Platform;
}) => {
  const major = /^\d+/.exec(chrome.version)?.[0];
  const system = UA_SYSTEMS[chrome.platform];
  return major && system
    ? `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) ${chromeToken(major)} Safari/537.36`
    : null;
};

/** Change user agent and Sec-CH-UA together; sites block mismatches. */
const chromeIdentity = (
  browser: { readonly product: string; readonly userAgent: string },
  host: { readonly platform: NodeJS.Platform; readonly arch: string; readonly release: string },
) => {
  // A launch that already named Chrome in the user agent still reports the headless product.
  const version = /^(?:Headless)?Chrome\/((\d+)[\d.]*)/.exec(browser.product);
  const fullVersion = version?.[1];
  const major = version?.[2];
  if (!version || !fullVersion || !major) return null;
  const brands = (names: (version: string) => string) => [
    { brand: "Chromium", version: names(major) },
    { brand: "Google Chrome", version: names(major) },
    { brand: "Not A(Brand", version: names("99") },
  ];
  return {
    userAgent: browser.userAgent.replace(/HeadlessChrome\/[\d.]+/, chromeToken(major)),
    userAgentMetadata: {
      brands: brands((value) => value),
      fullVersionList: brands((value) => (value === major ? fullVersion : `${value}.0.0.0`)),
      platform: UA_PLATFORMS[host.platform] ?? "Unknown",
      platformVersion: host.platform === "linux" ? host.release : "",
      architecture: host.arch.startsWith("arm") ? "arm" : "x86",
      bitness: host.arch.endsWith("64") ? "64" : "32",
      model: "",
      mobile: false,
      wow64: false,
    },
  };
};

export const presentAsChrome = async (
  cdp: CDPSession,
  host: { readonly platform: NodeJS.Platform; readonly arch: string },
) => {
  const browser = await cdp.send("Browser.getVersion");
  const identity = chromeIdentity(browser, { ...host, release: NodeOS.release() });
  if (identity) await cdp.send("Emulation.setUserAgentOverride", identity);
};

// Only the CDP session that enabled focus emulation can disable it. Playwright may move it.
const focusSession = (page: Page) =>
  implOf<{
    readonly delegate?: { readonly _mainFrameSession?: { readonly _client?: CdpSession } };
  }>(page)?.delegate?._mainFrameSession?._client;

const readWindow = async (page: Page) =>
  (await focusSession(page)?.send("Browser.getWindowForTarget")) as
    | { readonly windowId: number; readonly bounds: { readonly windowState?: string } }
    | undefined;

// Tabs in one profile check each other's windows during the same sweep.
const pendingWindows = new WeakMap<Page, ReturnType<typeof readWindow>>();
const windowFor = (page: Page) => {
  const pending = pendingWindows.get(page);
  if (pending) return pending;
  const reading = readWindow(page).finally(() => pendingWindows.delete(page));
  pendingWindows.set(page, reading);
  return reading;
};

const WINDOW_RESTORE_TIMEOUT_MS = 1_000;

/** Background a headless page without freezing its network or timers. */
export const pagePainting = async (page: Page) => {
  if (!focusSession(page)) return undefined;
  const siblings = page
    .context()
    .pages()
    .filter((other) => other !== page);
  const [target, ...windows] = await Promise.all([page, ...siblings].map(windowFor));
  // Restoring a fullscreen window to normal would take it out of fullscreen.
  if (target?.bounds?.windowState !== "normal") return undefined;
  const { windowId } = target;
  if (windows.some((other) => !other || other.windowId === windowId)) return undefined;
  if (
    page
      .context()
      .pages()
      .some((other) => other !== page && !siblings.includes(other))
  )
    return undefined;

  return async (painting: boolean) => {
    const session = focusSession(page);
    if (!session) throw new Error("The browser window session is unavailable.");
    const focus = (enabled: boolean) =>
      session.send("Emulation.setFocusEmulationEnabled", { enabled });
    const setWindow = (windowState: "normal" | "minimized") =>
      session.send("Browser.setWindowBounds", { windowId, bounds: { windowState } });
    if (!painting) {
      void focus(false).catch(constVoid);
      await setWindow("minimized").catch(() => focus(true));
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(new DOMException("The browser window did not restore in time.", "TimeoutError")),
        WINDOW_RESTORE_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([Promise.all([setWindow("normal"), focus(true)]), expired]);
    } finally {
      clearTimeout(timer);
    }
  };
};

export class ServerBrowserContexts {
  private readonly options: Options;
  private readonly contexts = new Map<string, Promise<BrowserContext>>();
  private readonly customVersions = new Map<string, Promise<string | null>>();
  private browser: Promise<Browser> | undefined;
  private closing: Promise<void> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingSharedContexts = 0;
  private readonly profileIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly stopping = new Set<Promise<void>>();
  private readonly retiringBrowsers = new Set<Promise<void>>();
  private readonly retiringProfiles = new Map<string, Promise<void>>();
  /** Chrome forgets cookies without an expiry when it exits; kept in memory, never on disk. */
  private readonly sessionCookies = new Map<string, ReadonlyArray<Cookie>>();

  constructor(options: Options) {
    this.options = options;
  }

  private async resolveChromeVersion(executable: string): Promise<string> {
    if (this.options.chrome.version !== undefined) {
      return this.options.chrome.version;
    }
    const resolver = this.options.chrome.resolveVersion;
    if (!resolver) {
      return probeChromeExecutableVersion(executable);
    }
    const key = (await executableFingerprint(executable)) ?? executable;
    const cached = this.customVersions.get(key);
    if (cached) {
      const resolved = await cached;
      if (resolved !== null) return resolved;
    }
    const pending = resolver(executable)
      .then((value) => (value ? parseChromeVersionOutput(value) : null))
      .catch(() => null);
    this.customVersions.set(key, pending);
    void pending.then((resolved) => {
      if (resolved === null && this.customVersions.get(key) === pending) {
        this.customVersions.delete(key);
      }
    });
    return (await pending) ?? FALLBACK_CHROME_VERSION;
  }

  private async launchOptions() {
    const executable = await this.options.executable();
    const env = this.options.env ?? process.env;
    const version = await this.resolveChromeVersion(executable);
    // A page's override never reaches its workers, so the browser itself must name Chrome.
    const userAgent = chromeUserAgent({ version, platform: this.options.chrome.platform });
    const antiPhoneHome = antiPhoneHomeChromiumOptions(await playwrightChromiumDefaultArgs());
    const args = Array.from(
      new Set([
        ...antiPhoneHome.args,
        "--disable-gpu",
        "--force-device-scale-factor=2",
        "--disable-blink-features=AutomationControlled",
        ...(userAgent ? [`--user-agent=${userAgent}`] : []),
      ]),
    );
    return {
      executable,
      env,
      args,
      ignoreDefaultArgs: ["--enable-automation", ...antiPhoneHome.ignoreDefaultArgs],
      headless: true,
      // Only an explicit operator opt-out disables sandboxing. Launch errors never do.
      chromiumSandbox: !sandboxDisabled(env),
    };
  }

  private async launch<A extends Browser | BrowserContext>(
    executable: string,
    start: (executablePath: string) => Promise<A>,
    onClient?: (client: A) => void,
  ) {
    let launcher: BrowserLauncher | undefined;
    try {
      launcher = await this.options.launcher?.(executable);
      const client = await start(launcher?.path ?? executable);
      // Attach eviction listeners before `launcher.release()` runs so early disconnects never poison the cache.
      onClient?.(client);
      if (launcher) {
        const { stop } = launcher;
        const retire = () => {
          const pending = stop().catch(constVoid);
          this.stopping.add(pending);
          void pending.then(() => this.stopping.delete(pending));
        };
        // A shared browser outlives each isolated context. A persistent context owns its browser.
        if ("isConnected" in client) {
          if (client.isConnected()) client.once("disconnected", retire);
          else retire();
        } else if (client.isClosed()) retire();
        else client.once("close", retire);
      }
      return client;
    } catch (cause) {
      await launcher?.stop().catch(constVoid);
      throw (await this.options.diagnose?.(executable, cause)) ?? cause;
    } finally {
      await launcher?.release().catch(constVoid);
    }
  }

  private sharedBrowser() {
    if (!this.browser) {
      const launched = this.launchOptions().then(async ({ executable, ...options }) => {
        const { chromium } = loadPlaywright();
        const evict = () => {
          if (this.browser === launched) this.browser = undefined;
        };
        const browser = await this.launch(
          executable,
          (executablePath) => chromium.launch({ ...options, executablePath }),
          (client) => {
            client.on("disconnected", evict);
          },
        );
        if (!browser.isConnected()) {
          evict();
          throw new Error("The preview browser disconnected during startup.");
        }
        stubWorkerBadges(browser);
        return browser;
      });
      this.browser = launched;
      void launched.catch(() => {
        if (this.browser === launched) this.browser = undefined;
      });
    }
    return this.browser;
  }

  private async sharedContext(options?: Parameters<Browser["newContext"]>[0]) {
    clearTimeout(this.idleTimer);
    this.pendingSharedContexts++;
    const launched = this.sharedBrowser();
    try {
      const context = await (await launched).newContext(options);
      context.on("close", () => this.retireWhenIdle(launched));
      return context;
    } finally {
      this.pendingSharedContexts--;
      this.retireWhenIdle(launched);
    }
  }

  private retireWhenIdle(launched: Promise<Browser>) {
    const delay = this.options.idleBrowserMs;
    if (delay === undefined || this.closing || this.pendingSharedContexts > 0) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.retire(launched), delay);
    this.idleTimer.unref();
  }

  private retire(launched: Promise<Browser>) {
    const retiring = (async () => {
      const browser = await launched.catch(() => undefined);
      if (!browser || this.browser !== launched || this.pendingSharedContexts > 0) return;
      if (browser.contexts().length > 0) return;
      // Cleared first, so a request during the close launches a fresh browser.
      this.browser = undefined;
      await browser.close().catch(constVoid);
    })().finally(() => {
      this.retiringBrowsers.delete(retiring);
    });
    this.retiringBrowsers.add(retiring);
    return retiring;
  }

  /** Restarts a profile's idle period. A page still open when it ends restarts it on closing. */
  private retireProfileWhenIdle(key: string, context: BrowserContext) {
    const delay = this.options.idleBrowserMs;
    clearTimeout(this.profileIdleTimers.get(key));
    this.profileIdleTimers.delete(key);
    if (delay === undefined || this.closing) return;
    const timer = setTimeout(() => {
      this.profileIdleTimers.delete(key);
      if (context.pages().length > 0) return;
      // Cleared first, so a request during the close launches a fresh browser after it.
      this.contexts.delete(key);
      const retiring = this.retireProfile(key, context).finally(() => {
        if (this.retiringProfiles.get(key) === retiring) this.retiringProfiles.delete(key);
      });
      this.retiringProfiles.set(key, retiring);
    }, delay);
    timer.unref();
    this.profileIdleTimers.set(key, timer);
  }

  private async retireProfile(key: string, context: BrowserContext) {
    await settleWithin(
      context.cookies().then((cookies) => {
        this.sessionCookies.set(
          key,
          cookies.filter((cookie) => cookie.expires === -1),
        );
      }),
    );
    await settleWithin(context.close());
  }

  contextFor(profileId: string, isolationKey?: string): Promise<BrowserContext> {
    if (this.closing) return Promise.reject(new Error("The preview browser is closed."));
    const key = JSON.stringify([profileId, isolationKey ?? null]);
    const persistent = isolationKey === undefined && profileId !== INCOGNITO_BROWSER_PROFILE_ID;
    const cached = this.contexts.get(key);
    if (cached) {
      // The caller has yet to open its page.
      if (this.profileIdleTimers.has(key))
        void cached.then((context) => this.retireProfileWhenIdle(key, context), constVoid);
      return cached;
    }
    let attachedClose = false;
    const pending = this.createContext(key, persistent, profileId, (context) => {
      attachedClose = true;
      context.on("close", () => {
        if (this.contexts.get(key) === pending) {
          this.contexts.delete(key);
          clearTimeout(this.profileIdleTimers.get(key));
          this.profileIdleTimers.delete(key);
        }
        this.options.onContextClose?.(context);
      });
    }).then(async (context) => {
      if (!attachedClose) {
        context.on("close", () => {
          if (this.contexts.get(key) === pending) {
            this.contexts.delete(key);
            clearTimeout(this.profileIdleTimers.get(key));
            this.profileIdleTimers.delete(key);
          }
          this.options.onContextClose?.(context);
        });
      }
      for (const page of context.pages()) await page.close().catch(constVoid);
      if (typeof context.isClosed === "function" && context.isClosed()) {
        if (this.contexts.get(key) === pending) {
          this.contexts.delete(key);
          clearTimeout(this.profileIdleTimers.get(key));
          this.profileIdleTimers.delete(key);
        }
        throw new Error("The preview browser context closed during startup.");
      }
      if (this.closing) {
        await context.close().catch(constVoid);
        throw new Error("The preview browser is closed.");
      }
      if (persistent) {
        context.on("page", (page) => {
          page.once("close", () => {
            if (this.contexts.get(key) === pending) this.retireProfileWhenIdle(key, context);
          });
        });
        this.retireProfileWhenIdle(key, context);
      }
      return context;
    });
    this.contexts.set(key, pending);
    void pending.catch(() => {
      if (this.contexts.get(key) === pending) this.contexts.delete(key);
    });
    return pending;
  }

  private async createContext(
    key: string,
    persistent: boolean,
    profileId: string,
    onContext?: (context: BrowserContext) => void,
  ) {
    const contextOptions = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 };
    if (!persistent) return this.sharedContext(contextOptions);
    // Chrome locks a profile directory until it exits.
    await this.retiringProfiles.get(key);
    const directory = this.profileDirectory(profileId);
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    const { executable, ...options } = await this.launchOptions();
    const { chromium } = loadPlaywright();
    const context = await this.launch(
      executable,
      (executablePath) =>
        chromium.launchPersistentContext(directory, {
          ...options,
          ...contextOptions,
          executablePath,
        }),
      onContext,
    );
    if (typeof context.isClosed === "function" && context.isClosed()) {
      throw new Error("The preview browser context closed during startup.");
    }
    stubWorkerBadges(context);
    const cookies = this.sessionCookies.get(key);
    // Losing a sign-in is better than leaking a running Chrome that locks the profile.
    if (cookies?.length) await context.addCookies([...cookies]).catch(constVoid);
    this.sessionCookies.delete(key);
    return context;
  }

  private profileDirectory(profileId: string) {
    const encoded = encodeURIComponent(profileId);
    return NodePath.join(
      this.options.profilesDir,
      profileId === "." || profileId === ".." ? encoded.replaceAll(".", "%2E") : encoded,
    );
  }

  close() {
    this.closing ??= this.dispose();
    return this.closing;
  }

  private async dispose() {
    clearTimeout(this.idleTimer);
    for (const timer of this.profileIdleTimers.values()) clearTimeout(timer);
    this.profileIdleTimers.clear();
    await Promise.all([
      ...[...this.contexts.values()].map((pending) =>
        settleWithin(pending.then((context) => context.close())),
      ),
      ...this.retiringProfiles.values(),
    ]);
    if (this.browser) await settleWithin(this.browser.then((browser) => browser.close()));
    if (this.retiringBrowsers.size > 0) await settleWithin(Promise.all(this.retiringBrowsers));
    if (this.stopping.size > 0) await settleWithin(Promise.all(this.stopping));
    this.contexts.clear();
  }
}
