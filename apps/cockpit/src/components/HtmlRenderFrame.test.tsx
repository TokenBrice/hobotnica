import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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
import { makeFleetTelemetry } from "../testUtils/cockpitFixtures.ts";

const META = { attachmentId: "att-1", title: "Logo board", height: 300 };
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

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-11-29T10:00:00.000Z"));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.getState().reset();
    localStorage.clear();
    useCockpitStore.setState({
      mintAssetUrl: vi.fn().mockResolvedValue({
        relativeUrl: "/api/assets/tok-html/board.html",
        expiresAt: 1_900_000_000_000,
      }),
    });
    frameWindow = { postMessage: vi.fn() } as unknown as Window;
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useCockpitStore.getState().reset();
    vi.useRealTimers();
    vi.restoreAllMocks();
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
    expect(
      JSON.parse(localStorage.getItem(PERSISTENCE_KEYS.boards) ?? "{}")[BOARD_KEY]?.items,
    ).toEqual([]);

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
    expect(localStorage.getItem(PERSISTENCE_KEYS.boardNotes)).toContain(
      "Keep contrast high on Option A",
    );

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
});
