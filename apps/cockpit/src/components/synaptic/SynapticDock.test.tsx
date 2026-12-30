import type { Root } from "react-dom/client";
import { act, useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../../state/cockpitStore.ts";
import { useCockpitTestRoot } from "../../testUtils/cockpitFixtures.ts";
import { SynapticDock, type SynapticDockProps } from "./SynapticDock.tsx";
import { resolveFanWedge } from "./synapticFan.ts";

const FAN_ORDER = ["threads", "constellation", "council", "grid", "triage", "focus"];

function pointer(type: string, clientX: number, clientY: number, init: { button?: number } = {}) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX,
    clientY,
  });
  Object.defineProperty(event, "pointerId", { value: 7 });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  return event;
}

describe("resolveFanWedge", () => {
  it("maps directions from upward to rightward and reserves a cancel center", () => {
    expect(resolveFanWedge(0, -100)).toBe("threads");
    expect(resolveFanWedge(34, -94)).toBe("constellation");
    expect(resolveFanWedge(57, -82)).toBe("council");
    expect(resolveFanWedge(70, -70)).toBe("grid");
    expect(resolveFanWedge(91, -41)).toBe("triage");
    expect(resolveFanWedge(100, -10)).toBe("focus");
    expect(resolveFanWedge(10, -10)).toBeNull();
    expect(resolveFanWedge(-100, 0)).toBeNull();
    expect(resolveFanWedge(0, 100)).toBeNull();
  });
});

describe("SynapticDock command strip and fan", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  const baseProps = (overrides: Partial<SynapticDockProps> = {}): SynapticDockProps => ({
    onStartDraft: vi.fn(),
    onToggleNav: vi.fn(),
    navOpen: false,
    ...overrides,
  });

  async function flushLazy() {
    await act(async () => {
      await import("./SynapticCommandFan.tsx");
    });
    await act(async () => {});
  }

  function render(node: ReactNode) {
    act(() => root.render(node));
  }

  const trigger = () => container.querySelector<HTMLButtonElement>('[data-fan-trigger="true"]')!;
  const fanItems = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("[data-fan-item]"));

  function stubCrestAt(x: number, y: number) {
    const crest = trigger().querySelector<HTMLElement>(".syn-crest-mark")!;
    crest.getBoundingClientRect = () =>
      ({
        left: x - 16,
        top: y - 16,
        width: 32,
        height: 32,
        right: x + 16,
        bottom: y + 16,
      }) as DOMRect;
  }

  it("renders a labeled crest strip with no permanent lens column and exposes all core lenses in the fan", async () => {
    const setCommandPaletteOpen = vi.fn();
    const openSettingsModal = vi.fn();
    useCockpitStore.setState({ setCommandPaletteOpen, openSettingsModal, globalNeedsYouCount: 3 });
    const props = baseProps();
    render(
      <SynapticDock {...props}>
        <button type="button">Parent extra</button>
      </SynapticDock>,
    );

    const strip = container.querySelector<HTMLElement>('[data-slot="synaptic-dock"]')!;
    expect(strip.getAttribute("aria-label")).toBe("Command strip");
    expect(strip.querySelector("svg[data-posture]")).not.toBeNull();
    expect(trigger().getAttribute("aria-label")).toBe("Command, 3 pending");
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(strip.textContent).toContain("Parent extra");
    expect(container.querySelector("[data-lens-button]")).toBeNull();

    act(() => container.querySelector<HTMLButtonElement>('[aria-label="New thread"]')!.click());
    expect(props.onStartDraft).toHaveBeenCalledTimes(1);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label^="Threads"]')!.click());
    expect(props.onToggleNav).toHaveBeenCalledTimes(1);
    act(() =>
      container.querySelector<HTMLButtonElement>('[aria-label^="Command palette"]')!.click(),
    );
    expect(setCommandPaletteOpen).toHaveBeenCalledWith(true);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label^="Settings"]')!.click());
    expect(openSettingsModal).toHaveBeenCalledWith("general");

    act(() => trigger().click());
    await flushLazy();
    expect(fanItems().map((item) => item.dataset.fanItem)).toEqual(FAN_ORDER);
    expect(container.querySelector('[data-fan-item="council"]')?.textContent).toContain("Council");
    expect(container.querySelector('[data-fan-item="triage"]')!.textContent).toContain("3");
    expect(container.querySelectorAll("[data-fan-tendon]")).toHaveLength(6);
    expect(container.querySelectorAll("[data-fan-snap-tick]")).toHaveLength(6);
    expect(container.querySelectorAll("[data-fan-tip]")).toHaveLength(6);
  });

  it("opens by click, cycles targets by keyboard and closes on Escape back to the trigger", async () => {
    render(<SynapticDock {...baseProps()} />);
    act(() => trigger().focus());
    act(() => trigger().click());
    await flushLazy();

    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(fanItems()[0]);
    const press = (key: string, shiftKey = false) =>
      act(() => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }),
        );
      });
    // Focus is disabled without onToggleFocus, so cycling skips it.
    press("ArrowDown");
    expect(document.activeElement).toBe(fanItems()[1]);
    press("End");
    expect(document.activeElement).toBe(fanItems()[4]);
    press("Tab");
    expect(document.activeElement).toBe(fanItems()[0]);
    press("Tab", true);
    expect(document.activeElement).toBe(fanItems()[4]);
    press("Escape");

    expect(fanItems()).toHaveLength(0);
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger());
  });

  it("activates exactly one labeled target per click", async () => {
    const setActiveLens = vi.fn();
    const onToggleFocus = vi.fn();
    useCockpitStore.setState({ setActiveLens });
    const props = baseProps({ onToggleFocus });
    render(<SynapticDock {...props} />);

    const openAndPick = async (id: string) => {
      act(() => trigger().click());
      await flushLazy();
      act(() => container.querySelector<HTMLButtonElement>(`[data-fan-item="${id}"]`)!.click());
      expect(fanItems()).toHaveLength(0);
    };

    await openAndPick("constellation");
    expect(setActiveLens).toHaveBeenLastCalledWith("constellation");
    await openAndPick("council");
    expect(setActiveLens).toHaveBeenLastCalledWith("council");
    await openAndPick("grid");
    expect(setActiveLens).toHaveBeenLastCalledWith("grid");
    await openAndPick("triage");
    expect(setActiveLens).toHaveBeenLastCalledWith("triage");
    expect(setActiveLens).toHaveBeenCalledTimes(4);
    await openAndPick("threads");
    expect(props.onToggleNav).toHaveBeenCalledTimes(1);
    await openAndPick("focus");
    expect(onToggleFocus).toHaveBeenCalledTimes(1);
  });

  it("press, directional drag and release activates the highlighted wedge and ignores the trailing click", async () => {
    const setActiveLens = vi.fn();
    useCockpitStore.setState({ setActiveLens });
    render(<SynapticDock {...baseProps()} />);
    stubCrestAt(100, 500);

    act(() => trigger().dispatchEvent(pointer("pointerdown", 100, 500)));
    await flushLazy();
    expect(trigger().getAttribute("aria-expanded")).toBe("true");

    act(() => trigger().dispatchEvent(pointer("pointermove", 170, 430)));
    const highlighted = container.querySelectorAll('[data-fan-item][data-highlighted="true"]');
    expect(Array.from(highlighted, (node) => (node as HTMLElement).dataset.fanItem)).toEqual([
      "grid",
    ]);
    const litArm = container.querySelector<SVGGElement>('.syn-fan-arm[data-lit="true"]');
    expect(litArm?.querySelector('[data-fan-tendon="grid"]')).not.toBeNull();
    expect(litArm?.querySelector('[data-fan-snap-tick="grid"]')).not.toBeNull();
    expect(litArm?.querySelector('[data-fan-tip="grid"]')).not.toBeNull();

    act(() => trigger().dispatchEvent(pointer("pointerup", 170, 430)));
    act(() => trigger().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));

    expect(setActiveLens).toHaveBeenCalledTimes(1);
    expect(setActiveLens).toHaveBeenCalledWith("grid");
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(fanItems()).toHaveLength(0);
  });

  it("prefers rendered fan button hitboxes over angular fallback when dragging onto a visible label", async () => {
    const setActiveLens = vi.fn();
    useCockpitStore.setState({ setActiveLens });
    render(<SynapticDock {...baseProps()} />);
    stubCrestAt(100, 500);

    act(() => trigger().dispatchEvent(pointer("pointerdown", 100, 500)));
    await flushLazy();

    // Stub Constellation's label rect across (145, -254) relative to origin (100, 500) -> (245, 246),
    // which angular fallback alone would map to Council.
    const constellationBtn = container.querySelector<HTMLButtonElement>(
      '[data-fan-item="constellation"]',
    )!;
    constellationBtn.getBoundingClientRect = () =>
      ({
        left: 190,
        top: 230,
        width: 110,
        height: 32,
        right: 300,
        bottom: 262,
      }) as DOMRect;

    act(() => trigger().dispatchEvent(pointer("pointermove", 245, 246)));
    expect(constellationBtn.dataset.highlighted).toBe("true");
    act(() => trigger().dispatchEvent(pointer("pointerup", 245, 246)));
    expect(setActiveLens).toHaveBeenLastCalledWith("constellation");

    // Likewise stub Council's label rect across (195, -202) -> (295, 298),
    // where angular fallback alone would pick Grid.
    act(() => trigger().dispatchEvent(pointer("pointerdown", 100, 500)));
    await flushLazy();
    const councilBtn = container.querySelector<HTMLButtonElement>('[data-fan-item="council"]')!;
    councilBtn.getBoundingClientRect = () =>
      ({
        left: 240,
        top: 282,
        width: 110,
        height: 32,
        right: 350,
        bottom: 314,
      }) as DOMRect;

    act(() => trigger().dispatchEvent(pointer("pointermove", 295, 298)));
    expect(councilBtn.dataset.highlighted).toBe("true");
    act(() => trigger().dispatchEvent(pointer("pointerup", 295, 298)));
    expect(setActiveLens).toHaveBeenLastCalledWith("council");
  });

  it("cancels a drag that returns to the center or loses its pointer", async () => {
    const setActiveLens = vi.fn();
    useCockpitStore.setState({ setActiveLens });
    render(<SynapticDock {...baseProps()} />);
    stubCrestAt(100, 500);

    act(() => trigger().dispatchEvent(pointer("pointerdown", 100, 500)));
    await flushLazy();
    act(() => trigger().dispatchEvent(pointer("pointermove", 100, 400)));
    act(() => trigger().dispatchEvent(pointer("pointermove", 104, 496)));
    expect(container.querySelector('[data-fan-item][data-highlighted="true"]')).toBeNull();
    act(() => trigger().dispatchEvent(pointer("pointerup", 104, 496)));
    expect(trigger().getAttribute("aria-expanded")).toBe("false");

    act(() => trigger().dispatchEvent(pointer("pointerdown", 100, 500)));
    act(() => trigger().dispatchEvent(pointer("pointermove", 100, 400)));
    act(() => trigger().dispatchEvent(pointer("pointercancel", 100, 400)));
    expect(trigger().getAttribute("aria-expanded")).toBe("false");

    act(() => trigger().dispatchEvent(pointer("pointerdown", 100, 500)));
    act(() => trigger().dispatchEvent(pointer("pointermove", 100, 400)));
    act(() => window.dispatchEvent(new Event("blur")));
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    act(() => trigger().dispatchEvent(pointer("pointerup", 100, 400)));

    act(() => trigger().dispatchEvent(pointer("pointerdown", 100, 500, { button: 2 })));
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(setActiveLens).not.toHaveBeenCalled();
  });

  it("a plain press toggles the fan once and the backdrop dismisses it", async () => {
    render(<SynapticDock {...baseProps()} />);
    stubCrestAt(100, 500);
    const tap = () => {
      act(() => trigger().dispatchEvent(pointer("pointerdown", 100, 500)));
      act(() => trigger().dispatchEvent(pointer("pointerup", 101, 500)));
      act(() => trigger().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
    };

    tap();
    await flushLazy();
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    tap();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");

    tap();
    await flushLazy();
    act(() => container.querySelector<HTMLButtonElement>('[data-fan-backdrop="true"]')!.click());
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("follows a controlled fanOpen and leaves Escape to the parent", async () => {
    const changes: boolean[] = [];
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <SynapticDock
          {...baseProps()}
          fanOpen={open}
          onFanOpenChange={(next) => {
            changes.push(next);
            setOpen(next);
          }}
        />
      );
    }
    render(<Harness />);
    act(() => trigger().click());
    await flushLazy();
    expect(changes).toEqual([true]);
    expect(fanItems()).toHaveLength(6);

    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      document.activeElement!.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(false);
    expect(fanItems()).toHaveLength(6);

    act(() => trigger().click());
    expect(changes).toEqual([true, false]);
    expect(fanItems()).toHaveLength(0);
  });

  it("collapses to a compact trigger and Exit focus in Focus mode", async () => {
    const onToggleFocus = vi.fn();
    render(<SynapticDock {...baseProps({ focusMode: true, onToggleFocus })} />);
    expect(container.querySelector('[aria-label^="Threads"]')).toBeNull();
    expect(container.querySelector('[aria-label="New thread"]')).toBeNull();
    const exit = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Exit focus",
    )!;
    act(() => exit.click());
    expect(onToggleFocus).toHaveBeenCalledTimes(1);

    act(() => trigger().click());
    await flushLazy();
    expect(container.querySelector('[data-fan-item="focus"]')!.textContent).toContain("Exit focus");
  });

  it("keeps fixed strip slots without injecting a Workspace button on full lenses", () => {
    useCockpitStore.setState({ activeLens: "constellation" });
    render(
      <SynapticDock {...baseProps()}>
        <button type="button">Pane controls</button>
      </SynapticDock>,
    );
    expect(container.querySelector('[aria-label^="Back to workspace"]')).toBeNull();
    expect(container.querySelector('[aria-label^="Threads"]')).not.toBeNull();
    expect(container.textContent).toContain("Pane controls");
  });

  it("drops its window blur listener when it unmounts during a press", () => {
    const onFanOpenChange = vi.fn();
    render(<SynapticDock {...baseProps({ fanOpen: false, onFanOpenChange })} />);
    act(() => {
      trigger().dispatchEvent(pointer("pointerdown", 40, 860));
    });
    expect(onFanOpenChange.mock.calls).toEqual([[true]]);

    render(null);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(onFanOpenChange.mock.calls).toEqual([[true]]);
  });
});
