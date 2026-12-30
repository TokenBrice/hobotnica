import * as NodeEvents from "node:events";
import type { CDPSession, Page } from "playwright-core";
import { describe, expect, it, vi } from "vite-plus/test";

import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import { focusedFieldHandle } from "./ServerBrowserPage.testkit.ts";
import { SessionControl } from "./SessionControl.ts";

const eventPage = () => new NodeEvents.EventEmitter() as unknown as Page;

describe("resuming page painting", () => {
  it("caps the wait for an unresponsive renderer at two seconds", async () => {
    vi.useFakeTimers();
    try {
      const cdp = { send: () => new Promise<never>(() => {}) } as unknown as CDPSession;
      const finished = vi.fn();
      const waking = ServerBrowserPage.catchUp(eventPage(), cdp).then(finished);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await waking;
      expect(finished).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a reload settle if waking lost the original execution context", async () => {
    const page = Object.assign(eventPage(), { waitForLoadState: vi.fn(async () => {}) });
    const send = vi.fn(async () => ({})).mockRejectedValueOnce(new Error("context destroyed"));
    await ServerBrowserPage.catchUp(page, { send } as unknown as CDPSession);
    expect(page.waitForLoadState).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe("JPEG screenshot dimensions", () => {
  const encode = (bytes: number[]) => Buffer.from(bytes).toString("base64");
  const frame = [0xff, 0xd8, 0xff, 0xc0, 0, 7, 8, 0, 24, 0, 32];

  it("reads valid dimensions and rejects invalid or incomplete frames", () => {
    expect(ServerBrowserPage.jpegSize(encode(frame))).toEqual({ width: 32, height: 24 });
    for (const bytes of [
      [],
      [0xff, 0xd8, 0xff, 0xe1, 0, 20, 1],
      frame.slice(0, -1),
      [...frame.slice(0, 7), 0, 0, 0, 32],
      [...frame.slice(0, 9), 0, 0],
    ]) {
      expect(() => ServerBrowserPage.jpegSize(encode(bytes))).toThrow("Invalid JPEG screenshot.");
    }
  });
});

describe("snapshot deadline diagnostics", () => {
  const never = () => new Promise<never>(() => {});
  const stalledSnapshot = async (options: {
    readonly stalled?: "metrics";
    readonly scopeByRef?: boolean;
    readonly page?: Partial<Record<keyof Page, unknown>>;
    readonly advanceMs: number;
    readonly deadlineInMs?: number;
  }) => {
    vi.useFakeTimers();
    // A caller's deadline is absolute; starting the clock at 0 makes it the delay.
    vi.setSystemTime(0);
    try {
      const frame = {};
      const page = {
        viewportSize: () => ({ width: 1280, height: 800 }),
        mainFrame: () => frame,
        frames: () => [frame],
        on: () => {},
        evaluate: async () => ({
          url: "about:blank",
          title: "",
          loading: false,
          visibleText: "",
        }),
        ariaSnapshot: async () => "",
        ...options.page,
      } as unknown as Page;
      const cdp = {
        send: async (method: string) => {
          if (options.stalled === "metrics") return never();
          if (method === "Page.captureScreenshot") return { data: "" };
          if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
          if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
          if (method === "Runtime.evaluate") return { result: { value: [] } };
          throw new Error(`Unexpected command: ${method}`);
        },
      } as unknown as CDPSession;
      const input: Parameters<typeof ServerBrowserPage.snapshot>[0] = {
        page,
        cdp,
        renderScale: 1,
        fullPage: options.stalled === "metrics",
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
        ...(options.deadlineInMs === undefined ? {} : { deadline: options.deadlineInMs }),
      };
      const first = options.scopeByRef
        ? await ServerBrowserPage.snapshotMetadata({
            ...input,
            exactViewportSize: true,
          })
        : undefined;
      const captured = ServerBrowserPage.snapshot({
        ...input,
        ...(first && {
          locator: "aria-ref=" + /ref=([^\]]+)/.exec(String(first.accessibilityTree))![1],
        }),
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(options.advanceMs);
      return await captured;
    } finally {
      vi.useRealTimers();
    }
  };

  it("preserves the capture error after revoking a scoped ref", async () => {
    const original = new Error("frame changed");
    expect(
      await stalledSnapshot({
        scopeByRef: true,
        advanceMs: 0,
        page: {
          ariaSnapshot: async () => "- button [ref=e1]",
          locator: () => ({
            innerText: async () => {
              throw original;
            },
          }),
        },
      }),
    ).toBe(original);
  });

  it("identifies a stalled metrics read", async () => {
    expect(await stalledSnapshot({ stalled: "metrics", advanceMs: 10_000 })).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 10_000, pendingStages: ["metrics"] },
    });
  });

  it("stops at the caller's deadline when it is earlier than the snapshot's own", async () => {
    expect(
      await stalledSnapshot({ stalled: "metrics", advanceMs: 1_500, deadlineInMs: 1_500 }),
    ).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 1_500, pendingStages: ["metrics"] },
    });
  });

  it("starts nothing and keeps the page's refs once the caller's deadline has passed", async () => {
    const page = {
      viewportSize: () => ({ width: 1280, height: 800 }),
      // Ref tracking subscribes on a page's first capture, before revoking its refs.
      on: vi.fn(),
      evaluate: vi.fn(),
      ariaSnapshot: vi.fn(),
    };
    const cdp = { send: vi.fn() };
    const error = await ServerBrowserPage.snapshot({
      page: page as unknown as Page,
      cdp: cdp as unknown as CDPSession,
      renderScale: 1,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
      // The epoch is long past.
      deadline: 0,
    }).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ tag: "PreviewAutomationTimeoutError" });
    expect(cdp.send).not.toHaveBeenCalled();
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(page.ariaSnapshot).not.toHaveBeenCalled();
    expect(page.on).not.toHaveBeenCalled();
  });

  it("scales the second-read reserve so a short follow-up deadline still gives the tree a meaningful timeout", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      const seenTimeouts: Array<number | undefined> = [];
      const frame = {};
      const page = {
        viewportSize: () => ({ width: 1280, height: 800 }),
        mainFrame: () => frame,
        frames: () => [frame],
        on: () => {},
        evaluate: async () => ({
          url: "https://example.test/",
          title: "Example",
          loading: false,
          visibleText: "",
        }),
        ariaSnapshot: async (options?: { timeout?: number }) => {
          seenTimeouts.push(options?.timeout);
          return "- text: Ready";
        },
      } as unknown as Page;
      const cdp = {
        send: async (method: string) => {
          if (method === "Page.captureScreenshot")
            return {
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
            };
          if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
          if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
          if (method === "Runtime.evaluate") return { result: { value: [] } };
          if (method === "Page.getLayoutMetrics")
            return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800 } };
          throw new Error(`Unexpected command: ${method}`);
        },
      } as unknown as CDPSession;
      await ServerBrowserPage.snapshot({
        page,
        cdp,
        renderScale: 1,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
        deadline: 11_500,
      });
      expect(seenTimeouts).toEqual([1_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to values when a requested option has not loaded yet", async () => {
    const page = Object.assign(eventPage(), {
      locator: () => ({
        evaluate: async () => [
          { value: "a", label: "Room 1" },
          { value: "b", label: "Room  1" },
        ],
        selectOption: async (values: string[]) => values,
      }),
    });
    await expect(
      ServerBrowserPage.select(page, { selector: "select", values: ["Room  1", "late"] }),
    ).resolves.toEqual({ selected: ["b", "late"] });
  });

  it("reports a pending dialog before selection when option lookup is interrupted", async () => {
    const events = new NodeEvents.EventEmitter();
    const lookup = Promise.withResolvers<unknown>();
    const selectOption = vi.fn();
    const page = Object.assign(events, {
      locator: () => ({ evaluate: () => lookup.promise, selectOption }),
    }) as unknown as Page;
    const selection = ServerBrowserPage.select(page, { selector: "select", values: ["a"] });
    events.emit("dialog");
    await expect(selection).rejects.toMatchObject({ reason: "dialogPending" });
    lookup.resolve([{ value: "a", label: "A" }]);
    expect(selectOption).not.toHaveBeenCalled();
  });

  it("shares one deadline across select option lookup and selection and refuses selection after expiry", async () => {
    vi.useFakeTimers();
    try {
      const selectTimeouts: Array<number | undefined> = [];
      const pageFor = (lookupAdvanceMs: number) =>
        Object.assign(eventPage(), {
          locator: () => ({
            evaluate: async () => {
              vi.advanceTimersByTime(lookupAdvanceMs);
              return [{ value: "a", label: "A" }];
            },
            selectOption: async (values: { value: string }[], options?: { timeout?: number }) => {
              selectTimeouts.push(options?.timeout);
              return values.map(({ value }) => value);
            },
          }),
        });

      const selected = await ServerBrowserPage.select(pageFor(6_500), {
        selector: "#pick",
        values: ["a"],
        timeoutMs: 10_000,
      });
      expect(selected).toEqual({ selected: ["a"] });
      expect(selectTimeouts).toEqual([3_500]);

      selectTimeouts.length = 0;
      const expired = await ServerBrowserPage.select(pageFor(10_000), {
        selector: "#pick",
        values: ["a"],
        timeoutMs: 10_000,
      }).catch((cause: unknown) => cause);
      expect(expired).toMatchObject({ tag: "PreviewAutomationTimeoutError" });
      expect(selectTimeouts).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an accessibility tree that hit its own timeout", async () => {
    const timedOut = Object.assign(new Error("Timeout exceeded"), { name: "TimeoutError" });
    const captured = await stalledSnapshot({
      page: { ariaSnapshot: () => Promise.reject(timedOut) },
      advanceMs: 0,
    });
    expect(captured).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 10_000 },
    });
    expect((captured as ServerBrowserPage.ServerBrowserOperationError).detail).toMatchObject({
      pendingStages: expect.arrayContaining(["accessibility tree"]),
    });
  });

  it("omits a timed-out stage after it succeeds on retry", async () => {
    let attempts = 0;
    const timedOut = Object.assign(new Error("Timeout exceeded"), { name: "TimeoutError" });
    expect(
      await stalledSnapshot({
        page: {
          evaluate: never,
          ariaSnapshot: async () => {
            if (attempts++ === 0) throw timedOut;
            return "";
          },
        },
        advanceMs: 10_000,
      }),
    ).toMatchObject({ detail: { timeoutMs: 10_000, pendingStages: ["page state"] } });
  });

  it.each(["elementHandle", "contentFrame"] as const)(
    "identifies stalled iframe %s lookup",
    async (stage) => {
      const main = {};
      const child = { evaluate: never, parentFrame: () => main };
      const captured = await stalledSnapshot({
        page: {
          mainFrame: () => main,
          frames: () => [main, child],
          context: () => ({
            newCDPSession: () =>
              Promise.reject(new Error("Only this preview tab's page can be attached")),
          }),
          ariaSnapshot: async () => "- iframe [ref=f1]:\n  - text: inside",
          locator: () => ({
            elementHandle:
              stage === "elementHandle" ? never : async () => ({ contentFrame: never }),
          }),
        },
        advanceMs: 10_000,
      });
      expect(captured).toMatchObject({
        detail: { timeoutMs: 10_000, pendingStages: expect.arrayContaining(["frames"]) },
      });
    },
  );

  it("reports a frame that didn't answer as the frame's own timeout", async () => {
    const main = {};
    // A desktop tab refuses frame sessions, so the frame is read in its own world.
    const child = { evaluate: never, parentFrame: () => main };
    const captured = await stalledSnapshot({
      page: {
        mainFrame: () => main,
        frames: () => [main, child],
        context: () => ({
          newCDPSession: () =>
            Promise.reject(new Error("Only this preview tab's page can be attached")),
        }),
        ariaSnapshot: async () => "- iframe [ref=f1]:\n  - text: inside",
        locator: () => ({
          elementHandle: async () => ({ contentFrame: async () => child, dispose: async () => {} }),
        }),
      },
      // Both attempts wait out the frame; neither reaches the capture deadline.
      advanceMs: 2_000,
    });
    expect(captured).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 1_000, pendingStages: ["frames"] },
    });
  });
});

describe("server browser capture deadlines", () => {
  it("releases control after an unanswered capture and ignores its late reply", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const captured = Promise.withResolvers<{ data: string }>();
      const send = vi.fn(async (method: string) =>
        method === "Page.captureScreenshot"
          ? captured.promise
          : { result: { value: "still responsive" } },
      );
      const cdp = { send } as unknown as CDPSession;
      const control = new SessionControl("agent");
      let outcome: unknown;
      const capture = control
        .agent("agent", () => ServerBrowserPage.captureViewport(cdp, { format: "png" }))
        .catch((cause: unknown) => {
          outcome = cause;
        });
      const evaluation = control.agent("agent", () =>
        ServerBrowserPage.evaluate(eventPage(), cdp, { expression: "document.title" }, 1_000),
      );

      await vi.advanceTimersByTimeAsync(3_000);
      expect(outcome).toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("not producing screenshot frames"),
      });
      await capture;
      expect(await evaluation).toBe("still responsive");
      expect(vi.getTimerCount()).toBe(0);

      captured.resolve({ data: "late-frame" });
      await captured.promise;
      expect(outcome).toBeInstanceOf(ServerBrowserPage.ServerBrowserOperationError);
      expect(send.mock.calls.map(([method]) => method)).toEqual([
        "Page.captureScreenshot",
        "Runtime.evaluate",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser drag", () => {
  it("fails the drag, not the server, when it times out while the cursor is still moving", async () => {
    const timedOut = new Error("locator.dragTo: Timeout 30000ms exceeded.");
    const box = { x: 0, y: 0, width: 20, height: 20 };
    const targetBox = Promise.withResolvers<typeof box>();
    const page = {
      locator: (selector: string) =>
        selector === "#card"
          ? {
              scrollIntoViewIfNeeded: async () => {},
              boundingBox: async () => box,
              dragTo: () => Promise.reject(timedOut),
            }
          : { boundingBox: () => targetBox.promise },
    } as unknown as Page;
    const unobserved: Array<unknown> = [];
    const onUnhandled = (reason: unknown) => unobserved.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let finished = false;
      const settled = ServerBrowserPage.drag(page, { source: "#card", target: "#lane" }).then(
        () => null,
        (error: unknown) => error,
      );
      void settled.then(() => (finished = true));
      // Two macrotask turns: Node reports a rejection nobody observed after the first.
      for (let turn = 0; turn < 2; turn++) {
        // oxlint-disable-next-line hobotnica/no-real-time-wait-in-tests -- Node emits unhandledRejection only between macrotasks; no promise can mark that point.
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(finished).toBe(false);
      targetBox.resolve(box);

      expect(await settled).toBe(timedOut);
      expect(unobserved).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("server browser action timeout", () => {
  it("removes the dialog listener if a key press never answers", async () => {
    vi.useFakeTimers();
    try {
      const events = Object.assign(new NodeEvents.EventEmitter(), {
        keyboard: { press: () => new Promise<never>(() => {}) },
      });
      const rejected = expect(
        ServerBrowserPage.press(events as unknown as Page, { key: "Enter" }, 300),
      ).rejects.toMatchObject({ tag: "PreviewAutomationTimeoutError" });
      await vi.advanceTimersByTimeAsync(300);
      await rejected;
      expect(events.listenerCount("dialog")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([{}, { locator: "#list" }])(
    "releases control when a scroll stalls %o",
    async (target) => {
      vi.useFakeTimers();
      try {
        const evaluate = () => new Promise<never>(() => {});
        const page = { evaluate, locator: () => ({ evaluate }) } as unknown as Page;
        const control = new SessionControl("agent");
        const error = control
          .agent("agent", () => ServerBrowserPage.scroll(page, { ...target, deltaY: 1 }, 300))
          .catch((cause: unknown) => cause);
        const next = control.agent("agent", async () => "done");
        await vi.advanceTimersByTimeAsync(300);
        expect(await error).toMatchObject({
          tag: "PreviewAutomationTimeoutError",
          detail: { timeoutMs: 300 },
        });
        expect(await next).toBe("done");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  type StepOptions = { readonly timeout?: number };
  it.each([
    {
      action: "hover",
      act: (page: Page) => ServerBrowserPage.hover(page, { selector: "#a", timeoutMs: 9_000 }),
      last: ["#a.hover 1"],
    },
    {
      action: "drag",
      act: (page: Page) =>
        ServerBrowserPage.drag(page, { source: "#a", target: "#b", timeoutMs: 9_000 }),
      last: ["#a.dragTo 1", "#b.boundingBox 1"],
    },
    {
      // A target that appears late gets only what is left of the click's timeout.
      action: "click",
      act: (page: Page) => ServerBrowserPage.click(page, { selector: "#a", timeoutMs: 9_000 }),
      last: ["dialog once", "#a.click 1", "dialog off"],
    },
  ])("gives the $action's steps one shared timeout", async ({ act, last }) => {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    const steps: Array<string> = [];
    const box = { x: 0, y: 0, width: 20, height: 20 };
    const page = {
      locator: (selector: string) => {
        const record = (step: string, options: StepOptions) =>
          steps.push(`${selector}.${step} ${options.timeout}`);
        return {
          // Each step that finds the target takes 5 of the 9 seconds.
          scrollIntoViewIfNeeded: async (options: StepOptions) => {
            record("scrollIntoViewIfNeeded", options);
            now += 5_000;
          },
          boundingBox: async (options: StepOptions) => {
            record("boundingBox", options);
            now += 5_000;
            return box;
          },
          hover: async (options: StepOptions) => record("hover", options),
          dragTo: async (_target: unknown, options: StepOptions) => record("dragTo", options),
          click: async (options: StepOptions) => record("click", options),
        };
      },
      once: (event: string) => steps.push(`${event} once`),
      off: (event: string) => steps.push(`${event} off`),
    } as unknown as Page;

    await act(page);

    expect(steps).toEqual(["#a.scrollIntoViewIfNeeded 9000", "#a.boundingBox 4000", ...last]);
  });
});

describe("server browser click", () => {
  it("reports only the last known actionability issue for a hover", async () => {
    const timeout = new Error(
      "Timeout\n - element is not visible\n  3 × <div>private</div> intercepts pointer events\n - element is private",
    );
    timeout.name = "TimeoutError";
    const page = {
      locator: () => ({
        scrollIntoViewIfNeeded: async () => {
          throw timeout;
        },
        count: async () => 2,
      }),
    } as unknown as Page;
    await expect(ServerBrowserPage.hover(page, { selector: "#private" })).rejects.toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      message:
        "After the timeout, 2 elements matched. Playwright last saw: another element intercepts pointer events.",
    });
  });

  it("keeps the click warning when the match count stalls", async () => {
    vi.useFakeTimers();
    try {
      const timeout = new Error("Timeout\n - waiting for locator('#private')");
      timeout.name = "TimeoutError";
      const page = {
        locator: () => ({
          scrollIntoViewIfNeeded: async () => {
            throw timeout;
          },
          count: () => new Promise<never>(() => {}),
        }),
      } as unknown as Page;
      const failure = expect(
        ServerBrowserPage.click(page, { selector: "#private" }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(
          /click may have happened.*unknown.*waiting for the locator to match/,
        ),
      });
      await vi.advanceTimersByTimeAsync(250);
      await failure;
    } finally {
      vi.useRealTimers();
    }
  });

  it("clicks a target the page replaced while it was being scrolled into view", async () => {
    let scrolls = 0;
    const clicks: Array<unknown> = [];
    const page = {
      locator: () => ({
        // Playwright resolves the node once; a page re-rendering it detaches that node.
        scrollIntoViewIfNeeded: async () => {
          if (scrolls++ === 0) {
            throw new Error("locator.scrollIntoViewIfNeeded: Element is not attached to the DOM");
          }
        },
        boundingBox: async () => ({ x: 0, y: 0, width: 20, height: 20 }),
        click: async (options: unknown) => {
          clicks.push(options);
        },
        count: async () => 1,
      }),
      once: () => {},
      off: () => {},
    } as unknown as Page;

    await expect(ServerBrowserPage.click(page, { selector: "#save" })).resolves.toEqual({
      x: 10,
      y: 10,
    });
    expect(clicks).toHaveLength(1);
  });

  it("retries a replaced target only within the action's timeout", async () => {
    vi.useFakeTimers();
    try {
      const timeouts: Array<number | undefined> = [];
      const clicks: Array<unknown> = [];
      const detached = new Error(
        "locator.scrollIntoViewIfNeeded: Element is not attached to the DOM",
      );
      const page = {
        locator: () => ({
          scrollIntoViewIfNeeded: async (options?: { timeout?: number }) => {
            timeouts.push(options?.timeout);
            vi.advanceTimersByTime(60);
            throw detached;
          },
          click: async (options: unknown) => {
            clicks.push(options);
          },
        }),
      } as unknown as Page;

      await expect(
        ServerBrowserPage.click(page, { selector: "#save", timeoutMs: 100 }),
      ).rejects.toBe(detached);
      expect(timeouts).toEqual([100, 40]);
      expect(clicks).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser evaluate", () => {
  it.each(["stopped", false, null])("names the thrown value %j", async (value) => {
    const cdp = {
      send: async () => ({
        result: {},
        exceptionDetails: { text: "Uncaught", exception: { value } },
      }),
    } as unknown as CDPSession;
    await expect(
      ServerBrowserPage.evaluate(eventPage(), cdp, { expression: "throw value" }, 1000),
    ).rejects.toMatchObject({ message: `Uncaught ${value}` });
  });

  it("releases distinct result and exception handles from both evaluation attempts", async () => {
    const released: string[] = [];
    const cdp = {
      send: async (method: string, params: { objectId: string; replMode?: boolean }) => {
        if (method === "Runtime.releaseObject") {
          released.push(params.objectId);
          return {};
        }
        return params.replMode
          ? {
              result: { objectId: "result" },
              exceptionDetails: {
                text: "Uncaught",
                exception: { objectId: "error", description: "failed" },
              },
            }
          : {
              result: { objectId: "syntax" },
              exceptionDetails: {
                scriptId: "4",
                exception: { objectId: "syntax", className: "SyntaxError" },
              },
            };
      },
    } as unknown as CDPSession;
    await expect(
      ServerBrowserPage.evaluate(eventPage(), cdp, { expression: "await 0" }, 1000),
    ).rejects.toMatchObject({ message: "failed" });
    expect(released).toEqual(["syntax", "result", "error"]);
  });

  it("keeps a dialog-interrupted evaluation queued until its deadline stops it", async () => {
    vi.useFakeTimers();
    try {
      const events = new NodeEvents.EventEmitter();
      const control = new SessionControl("agent");
      const steps: string[] = [];
      const cdp = {
        send: async (method: string) => {
          if (method === "Runtime.evaluate") {
            events.emit("dialog");
            return new Promise(() => {});
          }
          steps.push(method);
          return {};
        },
      } as unknown as CDPSession;
      const evaluation = control.agent("agent", () =>
        ServerBrowserPage.evaluate(
          events as unknown as Page,
          cdp,
          { expression: "alert()" },
          10,
          control,
        ),
      );
      await expect(evaluation).rejects.toMatchObject({ reason: "dialogPending" });
      const next = control.agent("agent", async () => steps.push("next action"));
      await vi.advanceTimersByTimeAsync(10);
      await next;
      expect(steps).toEqual(["Runtime.terminateExecution", "next action"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["timeout", "dialog"])(
    "does not retry a parse error that arrives after a %s",
    async (end) => {
      vi.useFakeTimers();
      try {
        const classic = Promise.withResolvers<unknown>();
        const send = vi.fn((method: string) =>
          method === "Runtime.evaluate" ? classic.promise : Promise.resolve({}),
        );
        const cdp = { send } as unknown as CDPSession;
        const events = new NodeEvents.EventEmitter();
        const evaluation = ServerBrowserPage.evaluate(
          events as unknown as Page,
          cdp,
          { expression: "await 0; 1" },
          10,
        );
        const rejected = expect(evaluation).rejects.toMatchObject(
          end === "timeout"
            ? {
                tag: "PreviewAutomationTimeoutError",
              }
            : { reason: "dialogPending" },
        );
        if (end === "dialog") events.emit("dialog");
        else await vi.advanceTimersByTimeAsync(10);
        await rejected;
        expect(events.listenerCount("dialog")).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        classic.resolve({
          result: { type: "object", objectId: "late" },
          exceptionDetails: {
            text: "Uncaught",
            scriptId: "4",
            exception: { type: "object", className: "SyntaxError" },
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(send.mock.calls.map(([method]) => method)).toEqual([
          "Runtime.evaluate",
          ...(end === "timeout" ? ["Runtime.terminateExecution"] : []),
          "Runtime.releaseObject",
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe("server browser type", () => {
  // As on a desktop tab whose Playwright utility world never answers.
  const stalledPage = (focusAnswer: () => Promise<unknown>, typed: string[]) =>
    Object.assign(eventPage(), {
      frames: () => [{}],
      locator: () => ({ last: () => ({ count: () => new Promise<number>(() => {}) }) }),
      evaluateHandle: focusAnswer,
      keyboard: { type: async (text: string) => void typed.push(text) },
    });

  it("types into the focused field when Playwright's utility world never answers", async () => {
    vi.useFakeTimers();
    try {
      const typed: string[] = [];
      let outcome: unknown = "pending";
      const page = stalledPage(focusedFieldHandle, typed);
      void ServerBrowserPage.type(page, { text: "hello", timeoutMs: 300 }).then(
        () => (outcome = "typed"),
        (error: unknown) => (outcome = error),
      );
      await vi.advanceTimersByTimeAsync(300);
      expect(outcome).toBe("typed");
      expect(typed.join("")).toBe("hello");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops at its timeout without typing when the page never answers", async () => {
    vi.useFakeTimers();
    try {
      const typed: string[] = [];
      let outcome: unknown = "pending";
      const page = stalledPage(() => new Promise(() => {}), typed);
      void ServerBrowserPage.type(page, { text: "hello", timeoutMs: 300 }).then(
        () => (outcome = "typed"),
        (error: unknown) => (outcome = error),
      );
      await vi.advanceTimersByTimeAsync(300);
      expect(outcome).toMatchObject({
        tag: "PreviewAutomationTimeoutError",
        detail: { timeoutMs: 300 },
      });
      expect(typed).toEqual([]);

      // A target whose element is found but whose page then stops answering.
      const fill = vi.fn(async () => {});
      const hung = Object.assign(eventPage(), {
        locator: () => ({ evaluateHandle: () => new Promise(() => {}), fill }),
        keyboard: { type: async (text: string) => void typed.push(text) },
      });
      void ServerBrowserPage.type(hung, {
        locator: "#field",
        text: "hello",
        clear: true,
        timeoutMs: 300,
      }).then(
        () => (outcome = "typed"),
        (error: unknown) => (outcome = error),
      );
      outcome = "pending";
      await vi.advanceTimersByTimeAsync(300);
      expect(outcome).toMatchObject({
        tag: "PreviewAutomationTimeoutError",
        detail: { timeoutMs: 300 },
      });
      expect(fill).not.toHaveBeenCalled();
      expect(typed).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser unresponsive script", () => {
  it("leaves a page that answers alone", async () => {
    const send = vi.fn(async (_method: string) => ({}));
    await ServerBrowserPage.stopUnresponsiveScript(eventPage(), { send } as unknown as CDPSession);
    expect(send.mock.calls.map(([method]) => method)).toEqual(["Runtime.evaluate"]);
  });
});

describe("server browser wait", () => {
  it("probes sibling frames together and ignores hidden matches while one stalls", async () => {
    vi.useFakeTimers();
    try {
      const main = { evaluate: async () => false };
      const stalled = { evaluate: () => new Promise<never>(() => {}) };
      const visible = vi.fn(async () => false);
      const child = {
        evaluate: async () => true,
        parentFrame: () => main,
        frameElement: async () => ({ isVisible: visible, [Symbol.asyncDispose]: async () => {} }),
      };
      const page = {
        mainFrame: () => main,
        frames: () => [main, stalled, child],
      } as unknown as Page;
      const waiting = ServerBrowserPage.waitFor(page, { text: "Ready", timeoutMs: 1500 });
      await vi.advanceTimersByTimeAsync(500);
      expect(visible).toHaveBeenCalledTimes(1);
      visible.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(600);
      await waiting;
      expect(visible).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends at its timeout when a check never answers", async () => {
    // As on a desktop tab whose Playwright utility world never answers.
    const page = {
      locator: () => ({ count: () => new Promise<number>(() => {}) }),
    } as unknown as Page;
    vi.useFakeTimers();
    try {
      let failure: unknown;
      void ServerBrowserPage.waitFor(page, { selector: "button", timeoutMs: 300 }).catch(
        (error: unknown) => (failure = error),
      );
      await vi.advanceTimersByTimeAsync(300);
      expect(failure).toMatchObject({ tag: "PreviewAutomationTimeoutError" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser net errors", () => {
  it.each([
    ["net::ERR_CONNECTION_REFUSED", "ERR_CONNECTION_REFUSED", -102],
    [
      "page.goto: net::ERR_HTTP2_PROTOCOL_ERROR at https://localhost:5173/",
      "ERR_HTTP2_PROTOCOL_ERROR",
      -2,
    ],
    ["net::ERR_TLS13_DOWNGRADE_DETECTED", "ERR_TLS13_DOWNGRADE_DETECTED", -2],
  ])("reads the whole error name from %j", (errorText, description, code) => {
    expect(ServerBrowserPage.parseNetError(errorText)).toEqual({ description, code });
  });
});

describe("snapshot innerText evaluation", () => {
  const png1x1 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const runCapture = async (input: {
    readonly sections?: Parameters<typeof ServerBrowserPage.snapshot>[0]["sections"];
    readonly locator?: string;
  }) => {
    const scripts: Array<string> = [];
    const scopedInnerText = vi.fn(async () => "Scoped text");
    const frame = {};
    const page = {
      viewportSize: () => ({ width: 1280, height: 800 }),
      mainFrame: () => frame,
      frames: () => [frame],
      on: () => {},
      locator: () => ({
        innerText: scopedInnerText,
        ariaSnapshot: async () => "- text: Scoped",
      }),
      evaluate: async (script: string) => {
        scripts.push(script);
        return {
          url: "https://example.test/",
          title: "Example",
          loading: false,
          visibleText: script.includes("innerText") ? "Body text" : "",
        };
      },
      ariaSnapshot: async () => "- text: Full",
    } as unknown as Page;
    const cdp = {
      send: async (method: string) => {
        if (method === "Page.captureScreenshot") return { data: png1x1 };
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
        if (method === "Runtime.evaluate") return { result: { value: [] } };
        throw new Error(`Unexpected command: ${method}`);
      },
    } as unknown as CDPSession;
    const result = await ServerBrowserPage.snapshot({
      page,
      cdp,
      renderScale: 1,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
      ...input,
    });
    return { result, scripts, scopedInnerText };
  };

  it("skips document.body.innerText when visibleText is omitted", async () => {
    const { result, scripts } = await runCapture({
      sections: ["accessibilityTree", "consoleEntries", "networkEntries"],
    });
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).not.toContain("innerText");
    expect(result.visibleText).toBe("");
  });

  it("reads document.body.innerText when unscoped visibleText is requested", async () => {
    const { result, scripts } = await runCapture({
      sections: ["visibleText", "accessibilityTree"],
    });
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("innerText");
    expect(result.visibleText).toBe("Body text");
  });

  it("skips document.body.innerText when visibleText is scoped to a locator", async () => {
    const { result, scripts, scopedInnerText } = await runCapture({
      locator: "#panel",
      sections: ["visibleText", "accessibilityTree"],
    });
    expect(scopedInnerText).toHaveBeenCalledTimes(1);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).not.toContain("innerText");
    expect(result.visibleText).toBe("Scoped text");
  });

  it("disposes an acquired iframe ElementHandle when contentFrame() rejects", async () => {
    const dispose = vi.fn(async () => {});
    const mainFrame = { parentFrame: () => null };
    const unreadFrame = {
      parentFrame: () => mainFrame,
      evaluate: vi.fn(async () => {
        throw new Error("frame blocked");
      }),
    };
    const page = {
      viewportSize: () => ({ width: 1280, height: 800 }),
      mainFrame: () => mainFrame,
      frames: () => [mainFrame, unreadFrame],
      context: () => ({
        newCDPSession: vi.fn(async () => {
          throw new Error("Only this preview tab's page can be attached");
        }),
      }),
      on: () => {},
      locator: () => ({
        elementHandle: vi.fn(async () => ({
          contentFrame: vi.fn(async () => {
            throw new Error("Execution context was destroyed");
          }),
          dispose,
        })),
      }),
      evaluate: async () => ({
        url: "https://example.test/",
        title: "Example",
        loading: false,
        visibleText: "",
      }),
      ariaSnapshot: async () => "- iframe [ref=f1]:\n  - text: child",
    } as unknown as Page;
    const cdp = {
      send: async (method: string) => {
        if (method === "Page.captureScreenshot") return { data: png1x1 };
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "main" } } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
        if (method === "Runtime.evaluate") return { result: { value: [] } };
        throw new Error(`Unexpected command: ${method}`);
      },
    } as unknown as CDPSession;
    await expect(
      ServerBrowserPage.snapshot({
        page,
        cdp,
        renderScale: 1,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      }),
    ).rejects.toThrow();
    expect(dispose).toHaveBeenCalledTimes(2);
  });
});
