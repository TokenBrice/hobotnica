import { Activity, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  BoardFeedbackRoutingContext,
  buildChildSteerBoardRouting,
  type BoardFeedbackRouting,
} from "../state/boardFeedbackRouting.ts";
import { installChunkReloadGuard } from "../state/chunkReloadGuard.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  PERSISTENCE_KEYS,
  readPersistedBoardOperatorNotes,
  readPersistedBoardSelections,
} from "../state/localPersistence.ts";
import { BOARD_CLICKJACK_GUARD_MS, HtmlRenderFrame } from "./HtmlRenderFrame.tsx";
import { useCockpitTestRoot, makeFleetTelemetry } from "../testUtils/cockpitFixtures.ts";

const META = { attachmentId: "att-1", title: "Logo board", height: 300 };
const T0 = "2026-11-27T10:00:00.000Z";
const BOARD_KEY = "thread-1::att-1";

interface FakePort {
  onmessage: ((event: MessageEvent) => void) | null;
  readonly posted: Array<Record<string, unknown>>;
  closed: boolean;
  postMessage: (data: Record<string, unknown>) => void;
  close: () => void;
  /** Answers liveness pings withheld by a "manual" port. */
  release: () => void;
}

function createFakePort(replyAlive: boolean | "manual" = true): FakePort {
  const withheld: unknown[] = [];
  const port: FakePort = {
    onmessage: null,
    posted: [],
    closed: false,
    postMessage(data) {
      port.posted.push(data);
      if (port.closed || !("alive" in data)) return;
      if (replyAlive === "manual") withheld.push(data.alive);
      else if (replyAlive) {
        queueMicrotask(() => port.onmessage?.({ data: { alive: data.alive } } as MessageEvent));
      }
    },
    close() {
      port.closed = true;
    },
    release() {
      for (const token of withheld.splice(0)) {
        port.onmessage?.({ data: { alive: token } } as MessageEvent);
      }
    },
  };
  return port;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe("HtmlRenderFrame interactive boards", () => {
  let container: HTMLDivElement;
  let root: Root;
  let frameWindow: Window;

  useCockpitTestRoot((view) => ({ container, root } = view), { currentRoot: () => root });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-11-29T10:00:00.000Z"));
    useCockpitStore.setState({
      mintAssetUrl: vi.fn().mockResolvedValue({
        relativeUrl: "/api/assets/tok-html/board.html",
        expiresAt: 1_900_000_000_000,
      }),
    });
    frameWindow = { postMessage: vi.fn() } as unknown as Window;
  });

  async function mount(
    options: {
      readonly routing?: BoardFeedbackRouting | null;
      readonly onOpenImage?: () => void;
      readonly producingThreadId?: string | null;
    } = {},
  ) {
    const frame = (
      <HtmlRenderFrame
        meta={META}
        producingThreadId={
          options.producingThreadId === undefined ? "thread-1" : options.producingThreadId
        }
        onOpenImage={options.onOpenImage ?? vi.fn()}
      />
    );
    const tree: ReactNode =
      options.routing === undefined ? (
        frame
      ) : (
        <BoardFeedbackRoutingContext.Provider value={options.routing}>
          {frame}
        </BoardFeedbackRoutingContext.Provider>
      );
    await act(async () => {
      root.render(tree);
      await flush();
    });
    const iframe = container.querySelector("iframe")!;
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow, configurable: true });
    return iframe;
  }

  async function post(data: unknown, ports?: ReadonlyArray<FakePort>) {
    const event = new MessageEvent("message", { source: frameWindow, data });
    if (ports) Object.defineProperty(event, "ports", { value: ports });
    await act(async () => {
      window.dispatchEvent(event);
      await flush();
    });
  }

  const bindDocument = (port: FakePort) => post({ t3: "t3-mcp-app-document" }, [port]);
  const boardReady = () =>
    post({ jsonrpc: "2.0", method: "hobotnica/notifications/board-ready", params: {} });
  const selectionChanged = (items: unknown) =>
    post({
      jsonrpc: "2.0",
      method: "hobotnica/notifications/board-selection-changed",
      params: { items, boardId: "ignored" },
    });
  const strip = () => container.querySelector('[aria-label="Board selection"]');
  const button = (label: string) =>
    Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label);

  it("mints and mounts the iframe only once the frame nears the viewport", async () => {
    let notify: (isIntersecting: boolean) => void = () => undefined;
    const disconnect = vi.fn();
    const options: IntersectionObserverInit[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback, init: IntersectionObserverInit) {
          options.push(init);
          notify = (isIntersecting) =>
            callback([{ isIntersecting } as IntersectionObserverEntry], this as never);
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    try {
      const { mintAssetUrl } = useCockpitStore.getState();
      await act(async () => {
        root.render(
          <div className="timeline-scroller">
            <HtmlRenderFrame meta={META} onOpenImage={vi.fn()} />
          </div>,
        );
        await flush();
      });
      expect(options[0]!.root).toBe(container.querySelector(".timeline-scroller"));
      await act(async () => {
        notify(false);
        await flush();
      });
      expect(mintAssetUrl).not.toHaveBeenCalled();
      expect(container.querySelector("iframe")).toBeNull();

      await act(async () => {
        notify(true);
        await flush();
      });
      expect(mintAssetUrl).toHaveBeenCalledTimes(1);
      expect(container.querySelector("iframe")).not.toBeNull();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows no strip for pre-v0.2 pages and only after board-ready from the bound document", async () => {
    useCockpitStore.getState().setBoardSelection(BOARD_KEY, [
      { id: "a", state: "pick", label: "A" },
      { id: "b", state: "reject", label: "B" },
    ]);
    const iframe = await mount();
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-forms");

    await boardReady();
    expect(strip()).toBeNull();

    const port = createFakePort();
    await bindDocument(port);
    expect(port.posted[0]).toEqual({ alive: 1 });
    expect(port.posted[1]).toEqual({
      message: {
        jsonrpc: "2.0",
        method: "hobotnica/notifications/board-set-selection",
        params: {
          items: [
            { id: "a", state: "pick" },
            { id: "b", state: "reject" },
          ],
        },
      },
      origin: window.location.origin,
    });
    expect(strip()).toBeNull();

    await boardReady();
    expect(strip()?.textContent).toContain("Shortlisted: 1 · Rejected: 1");
  });

  it("binds the first document port only and ignores later document handshakes", async () => {
    await mount();
    const first = createFakePort();
    const second = createFakePort();
    await bindDocument(first);
    await bindDocument(second);
    await boardReady();
    expect(second.posted).toEqual([]);
    expect(first.posted.filter((message) => "alive" in message)).toHaveLength(2);
  });

  it("drops live board state when the frame loads a second document or the port dies", async () => {
    const iframe = await mount();
    const port = createFakePort();
    await bindDocument(port);
    act(() => {
      iframe.dispatchEvent(new Event("load"));
    });
    await boardReady();
    await selectionChanged([{ id: "a", state: "pick" }]);
    expect(strip()).not.toBeNull();

    act(() => {
      iframe.dispatchEvent(new Event("load"));
    });
    expect(port.closed).toBe(true);
    expect(strip()).toBeNull();

    vi.advanceTimersByTime(100);
    await selectionChanged([{ id: "z", state: "reject" }]);
    await boardReady();
    expect(strip()).toBeNull();
    expect(useCockpitStore.getState().boardSelectionsByKey[BOARD_KEY]?.items).toEqual([
      { id: "a", state: "pick" },
    ]);
  });

  it("retires a failed reload's board until the retry is ready and keeps the operator note", async () => {
    useCockpitStore.getState().setBoardOperatorNote(BOARD_KEY, "Keep this note");
    await mount();
    const port = createFakePort();
    await bindDocument(port);
    await boardReady();
    await selectionChanged([{ id: "a", state: "pick" }]);
    expect(strip()?.querySelector("textarea")?.value).toBe("Keep this note");

    const retry = Promise.withResolvers<{ relativeUrl: string; expiresAt: number }>();
    vi.mocked(useCockpitStore.getState().mintAssetUrl)
      .mockRejectedValueOnce(new Error("Reload failed"))
      .mockReturnValueOnce(retry.promise);
    await act(async () => button("Reload")!.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Reload failed");
    expect(container.querySelector("iframe")).toBeNull();
    expect(strip()).toBeNull();
    expect(port.closed).toBe(true);

    act(() => button("Retry")!.click());
    expect(container.querySelector("iframe")).toBeNull();
    expect(strip()).toBeNull();
    await act(async () => {
      retry.resolve({ relativeUrl: "/api/assets/retry/board.html", expiresAt: 1_900_000_000_000 });
    });
    const iframe = container.querySelector("iframe")!;
    expect(iframe.src).toContain("/api/assets/retry/board.html");
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow, configurable: true });
    await bindDocument(createFakePort());
    expect(strip()).toBeNull();
    await boardReady();
    expect(strip()?.textContent).toContain("Shortlisted: 1");
    expect(strip()?.querySelector("textarea")?.value).toBe("Keep this note");
  });

  it("revokes a bound port that stops answering liveness pings", async () => {
    useCockpitStore.getState().setBoardSelection(BOARD_KEY, [{ id: "a", state: "pick" }]);
    await mount();
    const port = createFakePort(false);
    await bindDocument(port);
    await boardReady();
    await act(async () => {
      vi.advanceTimersByTime(1_500);
      await flush();
    });
    expect(port.closed).toBe(true);
    expect(strip()).toBeNull();
  });

  it("coalesces size-changed bursts and always applies the final height", async () => {
    const iframe = await mount();
    const size = (height: number) =>
      post({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height } });
    await size(400);
    await size(500);
    await size(640);
    expect(iframe.style.height).toBe("400px");
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    expect(iframe.style.height).toBe("640px");
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    await size(720);
    expect(iframe.style.height).toBe("720px");
    await act(async () => vi.advanceTimersByTime(16));
    await size(3_000);
    expect(iframe.style.height).toBe("3000px");
    await act(async () => vi.advanceTimersByTime(16));
    await size(4_250);
    expect(iframe.style.height).toBe("4000px");
  });

  it("rate-limits open-image and board-selection-changed", async () => {
    const onOpenImage = vi.fn();
    await mount({ onOpenImage });
    const openImage = () =>
      post({
        jsonrpc: "2.0",
        method: "hobotnica/notifications/open-image",
        params: { src: "/api/assets/tok/a.png", name: "A" },
      });
    await openImage();
    await openImage();
    expect(onOpenImage).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 10; i += 1) {
      vi.advanceTimersByTime(20);
      await openImage();
    }
    expect(onOpenImage).toHaveBeenCalledTimes(4);

    vi.advanceTimersByTime(1_000);
    const port = createFakePort();
    await bindDocument(port);
    await boardReady();
    const items = () => useCockpitStore.getState().boardSelectionsByKey[BOARD_KEY]?.items;
    await selectionChanged([{ id: "first", state: "pick" }]);
    await selectionChanged([{ id: "second", state: "pick" }]);
    await selectionChanged([{ id: "latest", state: "reject" }]);
    expect(items()).toEqual([{ id: "first", state: "pick" }]);
    await act(async () => {
      vi.advanceTimersByTime(16);
      await flush();
    });
    expect(items()).toEqual([{ id: "latest", state: "reject" }]);

    // The per-second cap holds: snapshots beyond it coalesce until the window reopens.
    for (let i = 0; i < 12; i += 1) {
      await act(async () => {
        vi.advanceTimersByTime(20);
        await flush();
      });
      await selectionChanged([{ id: `burst-${i}`, state: "pick" }]);
    }
    const pings = () => port.posted.filter((message) => "alive" in message).length;
    // Bind and board-ready pings, then exactly the 10 selection snapshots the first second allows.
    expect(pings()).toBe(2 + 10);
    expect(items()).not.toEqual([{ id: "burst-11", state: "pick" }]);
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await flush();
    });
    expect(items()).toEqual([{ id: "burst-11", state: "pick" }]);
  });

  it("holds Insert and Send for 500 ms after a selection change and sends the rendered snapshot", async () => {
    const routing = {
      threadId: "thread-1",
      insert: vi.fn(),
      send: vi.fn().mockResolvedValue(undefined),
    };
    await mount({ routing });
    await bindDocument(createFakePort());
    await boardReady();
    await selectionChanged([
      { id: "a", state: "pick", label: "Option A" },
      { id: "b", state: "reject", label: "Option B" },
    ]);
    expect(button("Insert into draft")?.disabled).toBe(true);
    expect(button("Send feedback")?.disabled).toBe(true);
    act(() => {
      button("Insert into draft")!.click();
    });
    expect(routing.insert).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(BOARD_CLICKJACK_GUARD_MS - 1);
    });
    expect(button("Send feedback")?.disabled).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(button("Insert into draft")?.disabled).toBe(false);

    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!.click();
    });
    const textarea = container.querySelector("textarea")!;
    expect(textarea.className).toContain("overflow-x-hidden");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        textarea,
        "Prefer A",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      button("Send feedback")!.click();
      await flush();
    });
    expect(routing.send).toHaveBeenCalledTimes(1);
    const sent = routing.send.mock.calls[0]![0] as string;
    expect(sent).toContain('- "Option A" (id "a")');
    expect(sent).toContain('- "Option B" (id "b")');
    expect(sent.endsWith("Operator note: Prefer A")).toBe(true);

    vi.advanceTimersByTime(20);
    await selectionChanged([{ id: "c", state: "like", label: "Option C" }]);
    expect(button("Insert into draft")?.disabled).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(BOARD_CLICKJACK_GUARD_MS);
    });
    act(() => {
      button("Insert into draft")!.click();
    });
    expect(routing.insert).toHaveBeenCalledTimes(1);
    expect(routing.insert.mock.calls[0]![0]).toContain('- "Option C" (id "c")');
  });

  it("routes Insert into an app-owned child's steer draft and disables it for native children", async () => {
    useCockpitStore
      .getState()
      .setBoardSelection("child-thread::att-1", [{ id: "a", state: "pick" }]);
    vi.advanceTimersByTime(BOARD_CLICKJACK_GUARD_MS);
    useCockpitStore.getState().setInspectorSteerDraft("child-1", "Existing steer");

    await mount({
      producingThreadId: "child-thread",
      routing: buildChildSteerBoardRouting({
        key: "child-1",
        subagentId: "sub-1",
        childThreadId: "child-thread",
        origin: "app_owned",
      }),
    });
    await bindDocument(createFakePort());
    await boardReady();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(button("Send feedback")).toBeUndefined();
    act(() => {
      button("Insert into draft")!.click();
    });
    const steer = useCockpitStore.getState().inspectorSteerDraftsByChildKey["child-1"]!;
    expect(steer.startsWith("Existing steer\n\n> Interactive board feedback from")).toBe(true);

    const remount = async (routing: BoardFeedbackRouting, producingThreadId: string) => {
      act(() => {
        root.unmount();
      });
      root = createRoot(container);
      useCockpitStore
        .getState()
        .setBoardSelection(`${producingThreadId}::att-1`, [{ id: "a", state: "pick" }]);
      vi.advanceTimersByTime(BOARD_CLICKJACK_GUARD_MS);
      await mount({ routing, producingThreadId });
      await bindDocument(createFakePort());
      await boardReady();
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      return button("Insert into draft")!;
    };

    const native = await remount(
      buildChildSteerBoardRouting({
        key: "native-1",
        subagentId: "native-1",
        childThreadId: "native-thread",
        origin: "provider_native",
      }),
      "native-thread",
    );
    expect(native.disabled).toBe(true);
    expect(native.title).toBe("Provider-native children cannot be steered from Hobotnica");
    expect(useCockpitStore.getState().inspectorSteerDraftsByChildKey["native-1"]).toBeUndefined();

    const unbound = buildChildSteerBoardRouting({
      key: "pending-1",
      subagentId: "pending-1",
      childThreadId: null,
      origin: "app_owned",
    });
    expect(unbound.insert).toBeNull();
    expect(unbound.insertDisabledReason).toBe(
      "This child has not started its thread yet; steering opens once it binds",
    );
  });

  it("routes a shared child's board feedback to the newest task draft", async () => {
    const childThreadId = "shared-child";
    const owningThreadId = "thread-1";
    const routing = { threadId: owningThreadId, insert: vi.fn() };
    useCockpitStore.setState({
      subagentTelemetryByKey: {
        original: makeFleetTelemetry({
          key: "original",
          subagentId: "original",
          owningThreadId,
          childThreadId,
          phase: "completed",
          startedAtMs: 1,
        }),
        "follow-up": makeFleetTelemetry({
          key: "follow-up",
          subagentId: "follow-up",
          owningThreadId,
          childThreadId,
          phase: "thinking",
          startedAtMs: 2,
        }),
      },
    });
    useCockpitStore
      .getState()
      .setBoardSelection(`${childThreadId}::att-1`, [{ id: "a", state: "pick" }]);
    vi.advanceTimersByTime(BOARD_CLICKJACK_GUARD_MS);
    await mount({ routing, producingThreadId: childThreadId });
    await bindDocument(createFakePort());
    await boardReady();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    act(() => button("Insert into draft")!.click());
    expect(useCockpitStore.getState().inspectorSteerDraftsByChildKey).toEqual({
      "follow-up": expect.stringContaining("Interactive board feedback"),
    });
    expect(routing.insert).not.toHaveBeenCalled();
  });

  it("never routes a child-produced board through the parent thread's routing", async () => {
    const routing = {
      threadId: "thread-1",
      insert: vi.fn(),
      send: vi.fn().mockResolvedValue(undefined),
    };
    useCockpitStore
      .getState()
      .setBoardSelection("child-thread::att-1", [{ id: "a", state: "pick" }]);
    vi.advanceTimersByTime(BOARD_CLICKJACK_GUARD_MS);
    await mount({ routing, producingThreadId: "child-thread" });
    await bindDocument(createFakePort());
    await boardReady();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(button("Send feedback")).toBeUndefined();
    const insert = button("Insert into draft")!;
    expect(insert.disabled).toBe(true);
    expect(insert.title).toBe("Open the thread that produced this render to send its feedback");
    act(() => {
      insert.click();
    });
    expect(routing.insert).not.toHaveBeenCalled();
    expect(routing.send).not.toHaveBeenCalled();
  });

  const fireLoad = (iframe: HTMLIFrameElement) =>
    act(() => {
      iframe.dispatchEvent(new Event("load"));
    });

  it("revokes on a second load when the port arrives between the loads", async () => {
    const iframe = await mount();
    fireLoad(iframe);
    const port = createFakePort();
    await bindDocument(port);
    await boardReady();
    await selectionChanged([{ id: "a", state: "pick" }]);
    expect(strip()).not.toBeNull();
    fireLoad(iframe);
    expect(port.closed).toBe(true);
    expect(strip()).toBeNull();
  });

  it("ignores a port handed over by a navigated document after the initial one sent none", async () => {
    const iframe = await mount();
    fireLoad(iframe);
    fireLoad(iframe);
    const late = createFakePort();
    await bindDocument(late);
    await boardReady();
    await selectionChanged([{ id: "spoof", state: "pick" }]);
    expect(late.posted).toEqual([]);
    expect(strip()).toBeNull();
    expect(useCockpitStore.getState().boardSelectionsByKey[BOARD_KEY]).toBeUndefined();
  });

  it("keeps a selection that arrives while the first board-ready ping is in flight", async () => {
    await mount();
    const port = createFakePort("manual");
    await bindDocument(port);
    port.release();
    await act(flush);
    await boardReady();
    await boardReady();
    await selectionChanged([{ id: "early", state: "like" }]);
    expect(port.posted.filter((message) => "alive" in message)).toHaveLength(2);
    expect(useCockpitStore.getState().boardSelectionsByKey[BOARD_KEY]).toBeUndefined();

    await act(async () => {
      port.release();
      await flush();
    });
    expect(useCockpitStore.getState().boardSelectionsByKey[BOARD_KEY]?.items).toEqual([
      { id: "early", state: "like" },
    ]);
    expect(strip()?.textContent).toContain("Shortlisted: 1");
    await boardReady();
    expect(port.posted.filter((message) => "alive" in message)).toHaveLength(2);
  });

  it("persists a cleared board as [] and replays it on reload over page defaults", async () => {
    await mount();
    const port = createFakePort();
    await bindDocument(port);
    await boardReady();
    await selectionChanged([{ id: "a", state: "pick" }]);
    vi.advanceTimersByTime(20);
    await selectionChanged([]);
    expect(readPersistedBoardSelections(localStorage)[BOARD_KEY]?.items).toEqual([]);
    expect(localStorage.getItem(PERSISTENCE_KEYS.boards)).toBeNull();

    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    await mount();
    const reloaded = createFakePort();
    await bindDocument(reloaded);
    await boardReady();
    const replays = reloaded.posted.filter((message) => "message" in message);
    expect(replays.at(-1)).toEqual({
      message: {
        jsonrpc: "2.0",
        method: "hobotnica/notifications/board-set-selection",
        params: { items: [] },
      },
      origin: window.location.origin,
    });
  });

  it("does not push a selection into a board the operator never edited", async () => {
    await mount();
    const port = createFakePort();
    await bindDocument(port);
    await boardReady();
    expect(port.posted.filter((message) => "message" in message)).toEqual([]);
    await selectionChanged([]);
    expect(useCockpitStore.getState().boardSelectionsByKey[BOARD_KEY]).toBeUndefined();
  });

  it("lists every outgoing item and note behind Show all", async () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      id: `item-${i}`,
      state: "pick" as const,
      ...(i === 19 ? { note: "last note" } : {}),
    }));
    await mount();
    await bindDocument(createFakePort());
    await boardReady();
    await selectionChanged(items);
    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!.click();
    });
    expect(container.querySelectorAll("li")).toHaveLength(12);
    act(() => {
      button("Show all 20")!.click();
    });
    const list = container.querySelector('[aria-label="All items included in feedback"]')!;
    expect(list.querySelectorAll("li")).toHaveLength(20);
    expect(list.textContent).toContain("pick: item-19 (last note)");
  });

  it("flushes an unsaved operator note via chunkReloadGuard, restores it after remount, never sends it to the iframe, and clears it on send or explicit clear", async () => {
    const routing = {
      threadId: "thread-1",
      insert: vi.fn(),
      send: vi.fn().mockResolvedValue(undefined),
    };
    await mount({ routing });
    await bindDocument(createFakePort());
    await boardReady();
    await selectionChanged([{ id: "a", state: "pick", label: "Option A" }]);
    await act(async () => {
      vi.advanceTimersByTime(BOARD_CLICKJACK_GUARD_MS);
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!.click();
    });
    const setTextareaValue = (value: string) => {
      const textarea = container.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        textarea,
        value,
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    };
    act(() => {
      setTextareaValue("Keep contrast high on Option A");
    });
    expect(readPersistedBoardOperatorNotes(localStorage)).toEqual({});
    expect(localStorage.getItem(PERSISTENCE_KEYS.boardNotes)).toBeNull();

    const target = new EventTarget();
    installChunkReloadGuard({
      target,
      storage: null,
      now: Date.now,
      flushUnsavedWork: () => useCockpitStore.getState().flushUnsavedWork(),
      onReloadRequired: (state) => useCockpitStore.getState().markChunkReloadRequired(state),
    });
    target.dispatchEvent(new Event("vite:preloadError"));
    expect(readPersistedBoardOperatorNotes(localStorage)[BOARD_KEY]?.note).toBe(
      "Keep contrast high on Option A",
    );
    expect(localStorage.getItem(PERSISTENCE_KEYS.boardNotes)).toBeNull();

    // Simulate a full page reload: unmount, reset memory, and hydrate from localStorage.
    act(() => {
      root.unmount();
    });
    useCockpitStore.getState().reset();
    useCockpitStore.setState({
      mintAssetUrl: vi.fn().mockResolvedValue({
        relativeUrl: "/api/assets/tok-html/board.html",
        expiresAt: 1_900_000_000_000,
      }),
      boardSelectionsByKey: readPersistedBoardSelections(localStorage),
      boardOperatorNotesByKey: readPersistedBoardOperatorNotes(localStorage),
    });

    root = createRoot(container);
    await mount({ routing });
    const reloadedPort = createFakePort();
    await bindDocument(reloadedPort);
    await boardReady();

    expect(JSON.stringify(reloadedPort.posted)).not.toContain("Keep contrast high on Option A");
    expect(container.querySelector("textarea")?.value).toBe("Keep contrast high on Option A");

    // Explicit clear removes the stored entry.
    act(() => {
      setTextareaValue("");
    });
    expect(useCockpitStore.getState().boardOperatorNotesByKey[BOARD_KEY]).toBeUndefined();

    const pendingSend = Promise.withResolvers<void>();
    routing.send.mockReturnValueOnce(pendingSend.promise);
    act(() => {
      setTextareaValue("Original note");
    });
    await act(async () => {
      vi.advanceTimersByTime(BOARD_CLICKJACK_GUARD_MS);
    });
    await act(async () => {
      button("Send feedback")!.click();
      await flush();
    });
    act(() => {
      setTextareaValue("Follow-up note");
    });
    await act(async () => {
      pendingSend.resolve();
      await flush();
    });
    expect(routing.send.mock.calls[0]![0]).toContain("Operator note: Original note");
    expect(useCockpitStore.getState().boardOperatorNotesByKey[BOARD_KEY]?.note).toBe(
      "Follow-up note",
    );
    expect(container.querySelector("textarea")?.value).toBe("Follow-up note");

    // Typing again and sending feedback clears the persisted note.
    act(() => {
      setTextareaValue("Ship Option A");
    });
    await act(async () => {
      vi.advanceTimersByTime(BOARD_CLICKJACK_GUARD_MS);
    });
    await act(async () => {
      button("Send feedback")!.click();
      await flush();
    });
    expect(routing.send).toHaveBeenCalledTimes(2);
    expect(routing.send.mock.calls[1]![0]).toContain("Operator note: Ship Option A");
    expect(useCockpitStore.getState().boardOperatorNotesByKey[BOARD_KEY]).toBeUndefined();
    expect(container.querySelector("textarea")?.value).toBe("");
  });

  it("HtmlRenderFrame enforces opaque sandbox, clamps fileName <= 255, and always gates open-link behind explicit parent-origin confirmation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(T0));
    const mintAssetUrl = vi.fn().mockResolvedValue({
      relativeUrl: "/api/assets/tok-html/chart.html",
      expiresAt: 1_900_000_000_000,
    });
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const onOpenImage = vi.fn();
    const onForwardedShortcut = vi.fn();

    useCockpitStore.setState({ mintAssetUrl, openExternal });

    const longTitle = `Latency Chart ${"x".repeat(320)}`;
    await act(async () => {
      root.render(
        <HtmlRenderFrame
          meta={{ attachmentId: "att-html-1", title: longTitle, height: 300 }}
          onOpenImage={onOpenImage}
          onForwardedShortcut={onForwardedShortcut}
        />,
      );
      await Promise.resolve();
    });

    expect(mintAssetUrl).toHaveBeenCalledTimes(1);
    const mintedFileName = mintAssetUrl.mock.calls[0]?.[0]?.resource?.fileName as string;
    expect(mintedFileName.length).toBeLessThanOrEqual(255);
    expect(mintedFileName.endsWith(".html")).toBe(true);

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe?.getAttribute("src")).toContain(
      "/api/assets/tok-html/chart.html#hobotnica-theme=",
    );
    expect(iframe?.getAttribute("src")).toContain("&hobotnica-contain-scroll");
    expect(iframe?.getAttribute("src")).toMatch(/&t3-theme=.+&t3-contain-scroll$/);

    const postMessageSpy = vi.fn();
    const fakeFrameWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe!, "contentWindow", {
      value: fakeFrameWindow,
      configurable: true,
    });
    act(() => {
      iframe!.dispatchEvent(new Event("load"));
    });
    expect(postMessageSpy.mock.calls.map(([message]) => message.method)).toEqual([
      "ui/notifications/host-context-changed",
      "hobotnica/notifications/shortcuts",
    ]);

    // Foreign event.source must be ignored completely.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: {} as Window,
          data: {
            jsonrpc: "2.0",
            id: "forged",
            method: "ui/open-link",
            params: { url: "https://evil.example" },
          },
        }),
      );
    });
    expect(openExternal).not.toHaveBeenCalled();

    // Unprompted open-link without interaction must NOT auto-open; it shows the parent confirmation bar.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            id: "unprompted-1",
            method: "ui/open-link",
            params: { url: "https://unprompted.example" },
          },
        }),
      );
    });
    expect(openExternal).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Render wants to open");
    expect(container.textContent).toContain("https://unprompted.example");

    const confirmBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Open link"),
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
    });
    expect(openExternal).toHaveBeenCalledWith("https://unprompted.example");
    openExternal.mockClear();

    // Hovering over the wrapper or iframe (pointerenter / mouseenter) must NEVER authorize auto-open.
    act(() => {
      container.firstElementChild?.dispatchEvent(new Event("pointerenter", { bubbles: true }));
      container.firstElementChild?.dispatchEvent(new Event("mouseenter", { bubbles: true }));
      iframe!.dispatchEvent(new Event("pointerenter", { bubbles: true }));
      iframe!.dispatchEvent(new Event("mouseenter", { bubbles: true }));
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            id: "hover-link-1",
            method: "ui/open-link",
            params: { url: "https://hover-blocked.example" },
          },
        }),
      );
    });
    expect(openExternal).not.toHaveBeenCalled();
    expect(container.textContent).toContain("https://hover-blocked.example");

    const dismissBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss link request"]',
    );
    expect(dismissBtn).not.toBeNull();
    act(() => {
      dismissBtn!.click();
    });
    expect(openExternal).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("https://hover-blocked.example");

    // Unfocused iframe posting keydown must be ignored.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "hobotnica/notifications/keydown",
            params: {
              key: "k",
              code: "KeyK",
              altKey: false,
              ctrlKey: true,
              metaKey: false,
              shiftKey: false,
            },
          },
        }),
      );
    });
    expect(onForwardedShortcut).not.toHaveBeenCalled();

    // Even after iframe focus + window blur (self-satisfiable via iframe window.focus()), ui/open-link MUST STILL require clicking the parent confirmation button!
    postMessageSpy.mockClear();
    vi.spyOn(document, "activeElement", "get").mockReturnValue(iframe!);
    act(() => {
      iframe!.dispatchEvent(new Event("focus", { bubbles: false }));
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            id: "link-1",
            method: "ui/open-link",
            params: { url: "https://hobotnica.dev" },
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "ui/notifications/size-changed",
            params: { height: 520 },
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "hobotnica/notifications/open-image",
            params: { src: "https://evil.example/track.png", name: "Blocked" },
          },
        }),
      );
      // Advance past the 16ms pre-parse open-image frame gate before sending the valid image.
      vi.advanceTimersByTime(20);
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "hobotnica/notifications/open-image",
            params: { src: "/api/assets/tok-img/chart.png", name: "Chart" },
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "hobotnica/notifications/keydown",
            params: {
              key: "u",
              code: "KeyU",
              altKey: true,
              ctrlKey: false,
              metaKey: false,
              shiftKey: false,
            },
          },
        }),
      );
      // Immediate second keydown within 150ms throttle window is dropped.
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "hobotnica/notifications/keydown",
            params: {
              key: "k",
              code: "KeyK",
              altKey: false,
              ctrlKey: true,
              metaKey: false,
              shiftKey: false,
            },
          },
        }),
      );
    });

    expect(openExternal).not.toHaveBeenCalled();
    expect(container.textContent).toContain("https://hobotnica.dev");
    expect(postMessageSpy).toHaveBeenCalledWith(
      {
        jsonrpc: "2.0",
        id: "link-1",
        error: { code: -32000, message: "User confirmation required" },
      },
      "*",
    );

    // Explicit click on parent-origin "Open link" opens the URL.
    const focusedConfirmBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Open link"),
    );
    expect(focusedConfirmBtn).toBeDefined();
    await act(async () => {
      focusedConfirmBtn!.click();
      await Promise.resolve();
    });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith("https://hobotnica.dev");

    expect(iframe?.style.height).toBe("520px");
    expect(onOpenImage).toHaveBeenCalledTimes(1);
    expect(onOpenImage).toHaveBeenCalledWith(
      [{ src: "/api/assets/tok-img/chart.png", name: "Chart" }],
      0,
    );
    expect(onForwardedShortcut).toHaveBeenCalledTimes(1);
    expect(onForwardedShortcut).toHaveBeenCalledWith(
      expect.objectContaining({ code: "KeyU", altKey: true }),
    );
  });

  it("revokes bridge on second load without posting theme/shortcuts, closes duplicate ports, ignores postMessages, and shows navigated-away badge", async () => {
    const onOpenImage = vi.fn();
    const onForwardedShortcut = vi.fn();
    const iframe = await mount({ onOpenImage });
    const firstPort = createFakePort();
    const dupPort = createFakePort();
    const postRevokePort = createFakePort();

    await bindDocument(firstPort);
    await bindDocument(dupPort);
    expect(dupPort.closed).toBe(true);

    act(() => {
      iframe.dispatchEvent(new Event("load"));
    });
    const postMessageSpy = vi.mocked(frameWindow.postMessage);
    expect(postMessageSpy).toHaveBeenCalledTimes(2);
    postMessageSpy.mockClear();

    // Second load indicates navigation away from the host-initiated document.
    act(() => {
      iframe.dispatchEvent(new Event("load"));
    });
    expect(firstPort.closed).toBe(true);
    expect(postMessageSpy).not.toHaveBeenCalled();

    const badge = container.querySelector<HTMLButtonElement>("[data-navigated-away='true']");
    expect(badge?.textContent).toContain("Navigated away · Reload");

    // Theme changes must not be posted to the navigated-away frame.
    act(() => {
      useCockpitStore.setState({ serverTheme: { active: "obsidian" } });
    });
    expect(postMessageSpy).not.toHaveBeenCalled();

    // All postMessages after revocation must be ignored and transferred ports closed.
    await bindDocument(postRevokePort);
    expect(postRevokePort.closed).toBe(true);
    await post({
      jsonrpc: "2.0",
      id: "revoked-link",
      method: "ui/open-link",
      params: { url: "https://evil.example" },
    });
    await post({
      jsonrpc: "2.0",
      method: "hobotnica/notifications/open-image",
      params: { src: "/api/assets/tok/a.png", name: "A" },
    });
    await post({
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { height: 600 },
    });
    await post({
      jsonrpc: "2.0",
      method: "hobotnica/notifications/keydown",
      params: { key: "Escape", code: "Escape" },
    });
    expect(postMessageSpy).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("https://evil.example");
    expect(onOpenImage).not.toHaveBeenCalled();
    expect(onForwardedShortcut).not.toHaveBeenCalled();
    expect(iframe.style.height).toBe("300px");

    // Clicking the badge reloads and clears the navigated-away indicator.
    await act(async () => {
      badge!.click();
      await flush();
    });
    expect(container.querySelector("[data-navigated-away='true']")).toBeNull();
  });

  it("keeps resize and Send feedback working across Activity hide/show cycles", async () => {
    let resolveSend!: () => void;
    const send = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const routing: BoardFeedbackRouting = { threadId: "thread-1", insert: vi.fn(), send };
    const renderWithMode = async (mode: "visible" | "hidden") => {
      await act(async () => {
        root.render(
          <Activity mode={mode}>
            <BoardFeedbackRoutingContext.Provider value={routing}>
              <HtmlRenderFrame meta={META} producingThreadId="thread-1" onOpenImage={vi.fn()} />
            </BoardFeedbackRoutingContext.Provider>
          </Activity>,
        );
        await flush();
      });
    };

    await renderWithMode("visible");
    const firstIframe = container.querySelector("iframe")!;
    Object.defineProperty(firstIframe, "contentWindow", { value: frameWindow, configurable: true });
    const firstPort = createFakePort();
    await bindDocument(firstPort);
    await boardReady();
    await selectionChanged([{ id: "a", state: "pick" }]);
    act(() => {
      vi.advanceTimersByTime(BOARD_CLICKJACK_GUARD_MS + 10);
    });

    // Queue a coalesced size-changed timer AND start sending feedback before hiding.
    await post({
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { height: 420 },
    });
    const sendBtn = button("Send feedback");
    expect(sendBtn?.disabled).toBe(false);
    act(() => {
      sendBtn!.click();
    });
    expect(button("Send feedback")?.disabled).toBe(true);

    // Hide under Activity, settle send while hidden, then show again.
    await renderWithMode("hidden");
    await act(async () => {
      resolveSend();
      await flush();
    });
    await renderWithMode("visible");

    const visibleIframe = container.querySelector("iframe")!;
    Object.defineProperty(visibleIframe, "contentWindow", {
      value: frameWindow,
      configurable: true,
    });
    const secondPort = createFakePort();
    await bindDocument(secondPort);
    await boardReady();

    // Send feedback must not be permanently stuck disabled.
    expect(button("Send feedback")?.disabled).toBe(false);

    // Resize must not be frozen by a stale timer ref.
    await post({
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { height: 540 },
    });
    expect(visibleIframe.style.height).toBe("540px");
  });
});
