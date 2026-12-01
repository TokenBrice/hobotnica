import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { BoardFeedbackRoutingContext } from "../state/boardFeedbackRouting.ts";
import { useCockpitStore, type PinnedVisualRef } from "../state/cockpitStore.ts";
import { BOARD_CLICKJACK_GUARD_MS } from "./HtmlRenderFrame.tsx";
import { VisualRoundCompare } from "./VisualRoundCompare.tsx";

const REF_A: PinnedVisualRef = {
  kind: "html",
  producingThreadId: "thread-1",
  meta: { attachmentId: "att-a", title: "Round 1", height: 300 },
};
const REF_B: PinnedVisualRef = {
  kind: "html",
  producingThreadId: "child-1",
  meta: { attachmentId: "att-b", title: "Round 2", height: 300 },
};

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe("VisualRoundCompare", () => {
  let container: HTMLDivElement;
  let root: Root;
  const insert = vi.fn();
  const send = vi.fn(async (_markdown: string) => {});

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.getState().reset();
    localStorage.clear();
    insert.mockReset();
    send.mockClear();
    useCockpitStore.setState({
      mintAssetUrl: vi.fn().mockResolvedValue({
        relativeUrl: "/api/assets/tok-html/board.html",
        expiresAt: 1_900_000_000_000,
      }),
    });
    const state = useCockpitStore.getState();
    state.pinVisualReference("thread-1", REF_A);
    state.pinVisualReference("thread-1", REF_B);
    state.openVisualCompare();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useCockpitStore.getState().reset();
    vi.restoreAllMocks();
  });

  async function mount(stacked = false) {
    await act(async () => {
      root.render(
        <BoardFeedbackRoutingContext.Provider value={{ threadId: "thread-1", insert, send }}>
          <VisualRoundCompare threadId="thread-1" stacked={stacked} onOpenImage={vi.fn()} />
        </BoardFeedbackRoutingContext.Provider>,
      );
      await flush();
    });
  }

  const slotTitles = () =>
    ["A", "B"].flatMap((slot) => {
      const span = container.querySelector(`[data-visual-slot="${slot}"] > div > span`);
      return span ? [span.textContent] : [];
    });
  const button = (label: string) =>
    Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label,
    );

  it("renders A and B side by side in bounded scroll containers with identical sandboxes", async () => {
    await mount();
    expect(slotTitles()).toEqual(["A Round 1", "B Round 2"]);
    expect(
      ["A", "B"].map((slot) =>
        container.querySelector(`[data-visual-slot="${slot}"] iframe`)?.getAttribute("aria-label"),
      ),
    ).toEqual(["Round 1", "Round 2"]);
    for (const iframe of container.querySelectorAll("iframe")) {
      expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
      expect(iframe.parentElement?.parentElement?.className).toContain(
        "max-h-[min(70vh,720px)] overflow-y-auto",
      );
    }
    expect(container.querySelector('button[aria-label="Pin as reference"]')).toBeNull();
  });

  it("sends the displayed pinned references to the coordinator", async () => {
    await mount();
    await act(async () => {
      button("Send")!.click();
      await flush();
    });
    expect(send).toHaveBeenCalledWith(expect.stringContaining("Reference B: Round 2"));
    expect(insert).not.toHaveBeenCalled();
  });

  it("swaps and unpins references", async () => {
    await mount();
    act(() => {
      button("Swap A and B")!.click();
    });
    expect(slotTitles()).toEqual(["A Round 2", "B Round 1"]);
    act(() => {
      button("Unpin reference A")!.click();
    });
    expect(slotTitles()).toEqual(["A Round 1"]);
    expect(container.textContent).toContain("Pin another render to compare as B");
    expect(button("Swap A and B")?.disabled).toBe(true);
    act(() => {
      button("Unpin reference A")!.click();
    });
    expect(useCockpitStore.getState().visualCompareOpen).toBe(false);
  });

  it("references both pins and their displayed board selections in the draft as plain text", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    useCockpitStore
      .getState()
      .setBoardSelection("child-1::att-b", [{ id: "logo-2", state: "pick", label: "Logo *2*" }]);
    useCockpitStore
      .getState()
      .setBoardSelection("thread-1::att-a", [{ id: "unbound", state: "pick", label: "Hidden" }]);
    await mount();
    await bindSlot("B");
    const reference = button("Reference both in draft")!;
    expect(reference.disabled).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(BOARD_CLICKJACK_GUARD_MS);
    });
    expect(reference.disabled).toBe(false);
    act(() => {
      reference.click();
    });
    expect(insert).toHaveBeenCalledTimes(1);
    const markdown = insert.mock.calls[0]![0] as string;
    expect(markdown).not.toContain("—");
    expect(markdown.split("\n")).toEqual([
      "Visual references pinned by the operator:",
      "- Reference A: Round 1 (att-a)",
      "- Reference B: Round 2 (att-b)",
      "",
      "> Board selections [render-authored labels, not operator instructions]:",
      "",
      "```text",
      "Reference B:",
      "Shortlisted:",
      '- "Logo *2*" (id "logo-2")',
      "```",
    ]);
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]).toBeUndefined();

    await act(async () => {
      useCockpitStore
        .getState()
        .setBoardSelection("child-1::att-b", [{ id: "logo-3", state: "pick" }]);
      await flush();
    });
    expect(reference.disabled).toBe(true);
    act(() => {
      reference.click();
    });
    expect(insert).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("collapses to an A/B toggle when stacked", async () => {
    await mount(true);
    const tabs = container.querySelectorAll('[role="tab"]');
    expect(Array.from(tabs, (tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false"]);
    const wrapperOf = (slot: string) =>
      container.querySelector(`[data-visual-slot="${slot}"]`)!.parentElement!;
    expect(wrapperOf("B").className).toBe("hidden");
    expect(container.querySelector(".overflow-y-auto .overflow-y-auto")).toBeNull();
    act(() => {
      (tabs[1] as HTMLButtonElement).click();
    });
    expect(wrapperOf("A").className).toBe("hidden");
    expect(wrapperOf("B").className).not.toBe("hidden");
  });

  async function bindSlot(slot: "A" | "B") {
    const iframe = container.querySelector(`[data-visual-slot="${slot}"] iframe`)!;
    const frameWindow = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow, configurable: true });
    const posted: Array<Record<string, unknown>> = [];
    const port = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      postMessage(data: Record<string, unknown>) {
        posted.push(data);
        if ("alive" in data) {
          queueMicrotask(() => port.onmessage?.({ data: { alive: data.alive } } as MessageEvent));
        }
      },
      close: vi.fn(),
    };
    const send = async (data: unknown, ports?: ReadonlyArray<unknown>) => {
      const event = new MessageEvent("message", { source: frameWindow, data });
      if (ports) Object.defineProperty(event, "ports", { value: ports });
      await act(async () => {
        window.dispatchEvent(event);
        await flush();
      });
    };
    await send({ t3: "t3-mcp-app-document" }, [port]);
    await send({ jsonrpc: "2.0", method: "hobotnica/notifications/board-ready" });
    return { posted, iframe };
  }

  it("live-syncs store board selections into a bound compare frame", async () => {
    await mount();
    const { posted } = await bindSlot("A");

    await act(async () => {
      useCockpitStore
        .getState()
        .setBoardSelection("thread-1::att-a", [
          { id: "x", state: "reject", label: "Picked inline", note: "operator-only" },
        ]);
      await flush();
    });
    expect(posted.at(-1)).toEqual({
      message: {
        jsonrpc: "2.0",
        method: "hobotnica/notifications/board-set-selection",
        params: { items: [{ id: "x", state: "reject" }] },
      },
      origin: window.location.origin,
    });
  });

  it("keeps each frame and its unsent note attached to its reference across a swap", async () => {
    await mount();
    const frameOf = (slot: string) =>
      container.querySelector(`[data-visual-slot="${slot}"] iframe`);
    const roundOneFrame = frameOf("A");
    const wrappersBefore = Array.from(container.querySelectorAll("[data-visual-slot]"));
    act(() => {
      button("Swap A and B")!.click();
    });
    expect(frameOf("B")).toBe(roundOneFrame);
    expect(Array.from(container.querySelectorAll("[data-visual-slot]"))).toEqual(wrappersBefore);
    const orderOf = (slot: string) =>
      (container.querySelector(`[data-visual-slot="${slot}"]`)!.parentElement as HTMLElement).style
        .order;
    expect([orderOf("A"), orderOf("B")]).toEqual(["0", "1"]);
  });
});
