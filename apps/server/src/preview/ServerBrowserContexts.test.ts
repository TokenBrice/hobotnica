import * as NodeEvents from "node:events";

import { INCOGNITO_BROWSER_PROFILE_ID } from "@hobotnica/contracts";
import { chromium, type Browser, type BrowserContext, type BrowserType } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { parseChromeVersionOutput, ServerBrowserContexts } from "./ServerBrowserContexts.ts";
import { ANTI_PHONE_HOME_CHROMIUM_ARGS } from "./PreviewBrowser.ts";

const launches = vi.hoisted(() => ({
  launch: vi.fn<BrowserType["launch"]>(),
  persistent: vi.fn<BrowserType["launchPersistentContext"]>(),
  mkdir: vi.fn().mockResolvedValue(undefined),
}));
vi.spyOn(chromium, "launch").mockImplementation(launches.launch);
vi.spyOn(chromium, "launchPersistentContext").mockImplementation(launches.persistent);
vi.mock("node:fs/promises", () => ({ mkdir: launches.mkdir }));

const makeContext = () => {
  const events = new NodeEvents.EventEmitter();
  let closed = false;
  return {
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    once: (event: string, listener: () => void) => events.once(event, listener),
    emit: (event: string, ...args: unknown[]) => events.emit(event, ...args),
    pages: vi.fn((): unknown[] => []),
    newPage: vi.fn(async () => ({ once: vi.fn() })),
    cookies: vi.fn(async (): Promise<unknown[]> => []),
    addCookies: vi.fn(async (_cookies: unknown[]) => {}),
    isClosed: () => closed,
    close: vi.fn(async () => {
      if (!closed) {
        closed = true;
        events.emit("close");
      }
    }),
  };
};

const makeBrowser = () => {
  const events = new NodeEvents.EventEmitter();
  const contexts: ReturnType<typeof makeContext>[] = [];
  return {
    created: contexts,
    isConnected: () => true,
    contexts: () => contexts.filter((context) => !context.isClosed()),
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    once: (event: string, listener: () => void) => events.once(event, listener),
    newContext: vi.fn(async () => {
      const context = makeContext();
      contexts.push(context);
      return context as unknown as BrowserContext;
    }),
    close: vi.fn(async () => {
      for (const context of contexts) await context.close();
      events.emit("disconnected");
    }),
  };
};

const options = () => ({
  profilesDir: "/test/profiles",
  executable: vi.fn(async () => "/test/chromium"),
  env: {},
  chrome: { version: "157.0.8103.78", platform: "linux" as NodeJS.Platform },
});

const withLauncher = () => {
  const release = vi.fn(async () => {});
  const stop = vi.fn(async () => {});
  return {
    stop,
    release,
    configuration: {
      ...options(),
      launcher: vi.fn(async (executable: string) => ({
        path: `${executable}-launcher`,
        release,
        stop,
      })),
    },
  };
};

beforeEach(() => {
  launches.launch.mockReset();
  launches.persistent.mockReset();
  launches.mkdir.mockClear();
});

describe("ServerBrowserContexts", () => {
  it("closes the shared browser only after it holds no context for the idle period", async () => {
    vi.useFakeTimers();
    try {
      const first = makeBrowser();
      const second = makeBrowser();
      launches.launch
        .mockResolvedValueOnce(first as unknown as Browser)
        .mockResolvedValueOnce(second as unknown as Browser);
      const pool = new ServerBrowserContexts({ ...options(), idleBrowserMs: 10 });
      const agent = await pool.contextFor("default", "agent");
      await pool.contextFor("default", "scratch");
      await agent.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await first.created[1]!.close();
      await vi.advanceTimersByTimeAsync(9);
      const next = await pool.contextFor("default", "next");
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await next.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).toHaveBeenCalledOnce();
      await pool.contextFor("default", "later");
      expect(launches.launch).toHaveBeenCalledTimes(2);
      expect(second.newContext).toHaveBeenCalledOnce();
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes an unused profile and reopens it only after its Chrome has exited", async () => {
    vi.useFakeTimers();
    try {
      const first = makeContext();
      const second = makeContext();
      launches.persistent
        .mockResolvedValueOnce(first as unknown as BrowserContext)
        .mockResolvedValueOnce(second as unknown as BrowserContext);
      const pool = new ServerBrowserContexts({ ...options(), idleBrowserMs: 10 });
      await pool.contextFor("work");
      const page = new NodeEvents.EventEmitter();
      first.pages.mockReturnValue([page]);
      first.emit("page", page);
      await vi.advanceTimersByTimeAsync(20);
      expect(first.close).not.toHaveBeenCalled();

      first.pages.mockReturnValue([]);
      page.emit("close");
      await vi.advanceTimersByTimeAsync(9);
      expect(await pool.contextFor("work")).toBe(first);
      await vi.advanceTimersByTimeAsync(9);
      expect(first.close).not.toHaveBeenCalled();
      const exited = Promise.withResolvers<void>();
      first.close.mockImplementation(() => exited.promise);
      await vi.advanceTimersByTimeAsync(1);
      expect(first.close).toHaveBeenCalledOnce();

      const reopened = pool.contextFor("work");
      await vi.advanceTimersByTimeAsync(0);
      expect(launches.persistent).toHaveBeenCalledTimes(1);
      exited.resolve();
      expect(await reopened).toBe(second);
      await pool.close();
      expect(second.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries session cookies over an idle profile's restart, and only those", async () => {
    vi.useFakeTimers();
    try {
      const profiles = [makeContext(), makeContext(), makeContext()];
      for (const profile of profiles)
        launches.persistent.mockResolvedValueOnce(profile as unknown as BrowserContext);
      const [first, second, third] = profiles;
      const session = { name: "sid", value: "s", domain: "localhost", path: "/", expires: -1 };
      first!.cookies.mockResolvedValue([
        session,
        { ...session, name: "kept", expires: 1_900_000_000 },
      ]);
      second!.addCookies.mockRejectedValue(new Error("Invalid cookie fields"));
      const pool = new ServerBrowserContexts({ ...options(), idleBrowserMs: 10 });
      await pool.contextFor("work");
      await vi.advanceTimersByTimeAsync(10);
      expect(first!.close).toHaveBeenCalledOnce();

      // A refused restore costs the sign-in, not the browser.
      expect(await pool.contextFor("work")).toBe(second);
      expect(second!.addCookies).toHaveBeenCalledExactlyOnceWith([session]);
      await vi.advanceTimersByTimeAsync(10);
      expect(await pool.contextFor("work")).toBe(third);
      expect(third!.addCookies).not.toHaveBeenCalled();
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shuts down although a context and the shared browser never finish closing", async () => {
    vi.useFakeTimers();
    try {
      const browser = makeBrowser();
      const profile = makeContext();
      profile.close.mockImplementation(() => new Promise(() => {}));
      browser.close.mockImplementation(() => new Promise(() => {}));
      launches.launch.mockResolvedValue(browser as unknown as Browser);
      launches.persistent.mockResolvedValue(profile as unknown as BrowserContext);
      const pool = new ServerBrowserContexts(options());
      await pool.contextFor("work");
      await pool.contextFor("work", "agent");
      let closed = false;
      const closing = pool.close().then(() => {
        closed = true;
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(browser.close).toHaveBeenCalledOnce();
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      await closing;
    } finally {
      vi.useRealTimers();
    }
  });

  it("lazily shares one browser across concurrent isolated sessions and reuses each context", async () => {
    const browser = makeBrowser();
    const launch = Promise.withResolvers<Browser>();
    const started = Promise.withResolvers<void>();
    launches.launch.mockImplementation(() => {
      started.resolve();
      return launch.promise;
    });
    const { configuration, release, stop } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    expect(configuration.executable).not.toHaveBeenCalled();
    const first = pool.contextFor("default", "agent-a");
    const again = pool.contextFor("default", "agent-a");
    const second = pool.contextFor("default", "agent-b");
    const incognito = pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    await started.promise;
    // Playwright may retry the same path until the launch settles.
    expect(release).not.toHaveBeenCalled();
    launch.resolve(browser as unknown as Browser);
    const [a, reused, b, privateContext] = await Promise.all([first, again, second, incognito]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    expect(a).toBe(reused);
    expect(new Set([a, b, privateContext]).size).toBe(3);
    expect(launches.launch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ executablePath: "/test/chromium-launcher" }),
    );
    expect(launches.persistent).not.toHaveBeenCalled();
    expect(browser.newContext).toHaveBeenCalledWith({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    await pool.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledOnce();
    for (const context of browser.created) expect(context.close).toHaveBeenCalled();
  });

  it("keeps human profiles persistent without sharing their storage with agents", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const { configuration, release, stop } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    const persistent = await pool.contextFor("work/team");
    expect(await pool.contextFor("work/team")).toBe(persistent);
    expect(await pool.contextFor("work/team", "agent")).not.toBe(persistent);
    expect(launches.persistent).toHaveBeenCalledExactlyOnceWith(
      "/test/profiles/work%2Fteam",
      expect.objectContaining({ chromiumSandbox: true, executablePath: "/test/chromium-launcher" }),
    );
    expect(release).toHaveBeenCalledTimes(2);
    expect(stop).not.toHaveBeenCalled();
    await persistent.close();
    expect(stop).toHaveBeenCalledOnce();
    expect(launches.mkdir).toHaveBeenCalledWith("/test/profiles/work%2Fteam", {
      recursive: true,
      mode: 0o700,
    });
    await pool.close();
    expect(human.close).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("diagnoses a launcher failure against the real executable", async () => {
    const diagnosed = new Error("diagnosed");
    const diagnose = vi.fn(async () => diagnosed);
    const pool = new ServerBrowserContexts({
      ...options(),
      diagnose,
      launcher: vi.fn(async () => {
        throw new Error("EACCES");
      }),
    });
    await expect(pool.contextFor("default", "agent")).rejects.toBe(diagnosed);
    expect(diagnose).toHaveBeenCalledExactlyOnceWith("/test/chromium", expect.any(Error));
    expect(launches.launch).not.toHaveBeenCalled();
  });

  it("creates no launcher for a profile whose storage cannot be created", async () => {
    launches.mkdir.mockRejectedValueOnce(new Error("EACCES"));
    const { configuration } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    await expect(pool.contextFor("work/team")).rejects.toThrow("EACCES");
    expect(configuration.launcher).not.toHaveBeenCalled();
  });

  it.each([undefined, "default"])(
    "never retries a failed %s launch with the sandbox disabled",
    async (profile) => {
      const launch = profile ? launches.persistent : launches.launch;
      launch.mockRejectedValue(new Error("sandbox unavailable"));
      const { configuration, stop } = withLauncher();
      const pool = new ServerBrowserContexts(configuration);
      await expect(pool.contextFor(profile ?? INCOGNITO_BROWSER_PROFILE_ID)).rejects.toThrow(
        "sandbox unavailable",
      );
      expect(launch).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledOnce();
      expect(
        profile ? launches.persistent.mock.calls[0]?.[1] : launches.launch.mock.calls[0]?.[0],
      ).toMatchObject({ chromiumSandbox: true });
      await pool.close();
    },
  );

  it("allows only an explicit sandbox opt-out", async () => {
    const browser = makeBrowser();
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts({
      ...options(),
      env: { HOBOTNICA_SERVER_BROWSER_SANDBOX: "0" },
    });
    await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    expect(launches.launch).toHaveBeenCalledWith(
      expect.objectContaining({ chromiumSandbox: false }),
    );
    await pool.close();
  });

  it("passes deduplicated anti-phone-home Chromium flags and dynamically derives Chrome UA version once per executable", async () => {
    const browser = makeBrowser();
    const persistent = makeContext();
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    launches.persistent.mockResolvedValue(persistent as unknown as BrowserContext);
    const resolveVersion = vi.fn(async () => "Google Chrome 145.0.7632.116 ");
    const pool = new ServerBrowserContexts({
      profilesDir: "/test/profiles",
      executable: vi.fn(async () => "/usr/bin/google-chrome-stable"),
      env: {},
      chrome: { platform: "linux", resolveVersion },
    });
    await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    await pool.contextFor("work");

    expect(resolveVersion).toHaveBeenCalledTimes(1);
    expect(resolveVersion).toHaveBeenCalledWith("/usr/bin/google-chrome-stable");

    const launchArgs = launches.launch.mock.calls[0]?.[0]?.args ?? [];
    const persistentArgs = launches.persistent.mock.calls[0]?.[1]?.args ?? [];
    for (const args of [launchArgs, persistentArgs]) {
      for (const flag of ANTI_PHONE_HOME_CHROMIUM_ARGS) {
        expect(args).toContain(flag);
      }
      expect(new Set(args).size).toBe(args.length);
      expect(args).toContain(
        "--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
      );
    }

    expect(parseChromeVersionOutput("Google Chrome 158.0.8127.88 \n")).toBe("158.0.8127.88");
    expect(parseChromeVersionOutput("Chromium 135.0.7049.52")).toBe("135.0.7049.52");
    expect(parseChromeVersionOutput("not a version")).toBeNull();
    await pool.close();
  });

  it("retries a failed startup on a later request with sandboxing still enabled", async () => {
    const browser = makeBrowser();
    launches.launch
      .mockRejectedValueOnce(new Error("executable unavailable"))
      .mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("executable unavailable");
    await pool.contextFor("default", "agent");
    expect(launches.launch).toHaveBeenCalledTimes(2);
    expect(launches.launch).toHaveBeenLastCalledWith(
      expect.objectContaining({ chromiumSandbox: true }),
    );
    await pool.close();
  });

  it("cleans up a browser whose launch finishes during shutdown and rejects future work", async () => {
    const browser = makeBrowser();
    const launch = Promise.withResolvers<Browser>();
    launches.launch.mockReturnValue(launch.promise);
    const pool = new ServerBrowserContexts(options());
    const opening = expect(pool.contextFor("default", "agent")).rejects.toThrow("closed");
    const closing = pool.close();
    launch.resolve(browser as unknown as Browser);
    await Promise.all([opening, closing]);
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("closed");
    await pool.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(browser.created[0]?.close).toHaveBeenCalled();
  });

  it("retries failed Chrome version probes instead of caching the fallback forever", async () => {
    const first = makeBrowser();
    const second = makeBrowser();
    launches.launch
      .mockResolvedValueOnce(first as unknown as Browser)
      .mockResolvedValueOnce(second as unknown as Browser);
    const resolveVersion = vi
      .fn<() => Promise<string | null>>()
      .mockRejectedValueOnce(new Error("transient probe timeout"))
      .mockResolvedValueOnce("Google Chrome 148.0.1.2");
    const pool = new ServerBrowserContexts({
      profilesDir: "/test/profiles",
      executable: vi.fn(async () => "/usr/bin/google-chrome-stable"),
      env: {},
      chrome: { platform: "linux", resolveVersion },
    });

    await pool.contextFor("default", "agent-a");
    expect(launches.launch.mock.calls[0]?.[0]?.args).toContain(
      "--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
    );
    await first.close();
    await pool.contextFor("default", "agent-b");
    expect(resolveVersion).toHaveBeenCalledTimes(2);
    expect(launches.launch.mock.calls[1]?.[0]?.args).toContain(
      "--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
    );
    await pool.close();
  });

  it("evicts a shared browser that disconnects during launcher.release()", async () => {
    const dead = makeBrowser();
    let deadConnected = true;
    dead.isConnected = () => deadConnected;
    const fresh = makeBrowser();
    launches.launch
      .mockResolvedValueOnce(dead as unknown as Browser)
      .mockResolvedValueOnce(fresh as unknown as Browser);
    let releaseCalls = 0;
    const pool = new ServerBrowserContexts({
      ...options(),
      launcher: vi.fn(async (executable: string) => ({
        path: `${executable}-launcher`,
        release: async () => {
          releaseCalls += 1;
          if (releaseCalls === 1) {
            deadConnected = false;
            await dead.close();
          }
        },
        stop: async () => {},
      })),
    });

    await expect(pool.contextFor("default", "agent-1")).rejects.toThrow("disconnected");
    const recovered = await pool.contextFor("default", "agent-2");
    expect(recovered).toBe(fresh.created[0]);
    expect(launches.launch).toHaveBeenCalledTimes(2);
    await pool.close();
  });

  it("waits for an in-flight idle browser retirement and launcher stop on close()", async () => {
    vi.useFakeTimers();
    try {
      const browser = makeBrowser();
      const closeGate = Promise.withResolvers<void>();
      const originalClose = browser.close;
      browser.close = vi.fn(async () => {
        await closeGate.promise;
        await originalClose();
      });
      launches.launch.mockResolvedValue(browser as unknown as Browser);
      const stopGate = Promise.withResolvers<void>();
      const stop = vi.fn(() => stopGate.promise);
      const pool = new ServerBrowserContexts({
        ...options(),
        idleBrowserMs: 10,
        launcher: vi.fn(async (executable: string) => ({
          path: `${executable}-launcher`,
          release: async () => {},
          stop,
        })),
      });

      const ctx = await pool.contextFor("default", "agent");
      await ctx.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(browser.close).toHaveBeenCalledOnce();

      let closed = false;
      const closing = pool.close().then(() => {
        closed = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(closed).toBe(false);

      closeGate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(stop).toHaveBeenCalledOnce();
      expect(closed).toBe(false);

      stopGate.resolve();
      await closing;
      expect(closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
