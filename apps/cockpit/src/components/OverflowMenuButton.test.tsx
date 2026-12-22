import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  openContextMenu,
  useContextMenuState,
  type ContextMenuItem,
} from "../state/contextMenu.ts";
import { pushEscapeLayer } from "../state/escapeLayers.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { ContextMenu } from "./ContextMenu.tsx";
import { OverflowMenuButton } from "./OverflowMenuButton.tsx";

function Harness({ onSelect }: { readonly onSelect: () => void }) {
  const menu = useContextMenuState();
  return (
    <>
      {["First", "Second"].map((name) => (
        <OverflowMenuButton
          key={name}
          label={name}
          menuLabel="Actions"
          items={[{ kind: "action", id: "go", label: "Go", onSelect }]}
          className="size-6"
        />
      ))}
      {menu ? <ContextMenu key={menu.id} menu={menu} /> : null}
    </>
  );
}

interface SeatProps {
  readonly runId: string;
  readonly active: boolean;
  readonly mounted?: boolean;
  readonly onStop: (runId: string) => void;
}

/** Hosts the menu like App does: every menu state change re-renders the row and rebuilds its items. */
function SeatHarness({ runId, active, mounted = true, onStop }: SeatProps) {
  const menu = useContextMenuState();
  const items: ReadonlyArray<ContextMenuItem> = [
    { kind: "action", id: "open", label: "Open", disabled: !active, onSelect: vi.fn() },
    { kind: "action", id: "copy", label: "Copy", onSelect: () => onStop(runId) },
    ...(active
      ? [{ kind: "action" as const, id: "stop", label: "Stop", onSelect: () => onStop(runId) }]
      : []),
  ];
  return (
    <>
      <div data-testid="timeline" />
      <div data-testid="rail">
        {mounted ? (
          <OverflowMenuButton
            label="Seat"
            menuLabel={active ? "Active seat" : "Completed seat"}
            items={items}
            className="size-6"
          />
        ) : null}
      </div>
      {menu ? <ContextMenu key={menu.id} menu={menu} /> : null}
    </>
  );
}

// jsdom blurs the window when focus moves on from a removed element; browsers do not, and a real
// window blur never names a related target.
const ignoreJsdomWindowBlur = (event: FocusEvent) => {
  if (event.relatedTarget !== null) event.stopImmediatePropagation();
};

describe("OverflowMenuButton", () => {
  beforeEach(() => window.addEventListener("blur", ignoreJsdomWindowBlur, true));
  afterEach(() => window.removeEventListener("blur", ignoreJsdomWindowBlur, true));

  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));

  const trigger = (label: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const menu = () => container.querySelector('[role="menu"]');
  const press = (target: HTMLElement) => {
    for (const type of ["pointerdown", "mousedown"]) {
      act(() => void target.dispatchEvent(new MouseEvent(type, { bubbles: true })));
    }
    act(() => void target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
  };

  it("marks only its own trigger expanded, and a second press closes the menu", () => {
    act(() => root.render(<Harness onSelect={vi.fn()} />));
    press(trigger("First"));
    expect(menu()?.getAttribute("aria-label")).toBe("Actions");
    expect(trigger("First").getAttribute("aria-expanded")).toBe("true");
    expect(trigger("Second").getAttribute("aria-expanded")).toBe("false");
    press(trigger("First"));
    expect(menu()).toBeNull();
    expect(trigger("First").getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on Escape before the layer beneath it and returns focus to the trigger", () => {
    const closeBeneath = vi.fn();
    const popBeneath = pushEscapeLayer(closeBeneath);
    act(() => root.render(<Harness onSelect={vi.fn()} />));
    act(() => trigger("First").click());
    act(
      () =>
        void document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        ),
    );
    expect(menu()).toBeNull();
    expect(closeBeneath).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger("First"));
    popBeneath();
  });

  it("runs the chosen action once and closes", () => {
    const onSelect = vi.fn();
    act(() => root.render(<Harness onSelect={onSelect} />));
    act(() => trigger("Second").click());
    act(() => container.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click());
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(menu()).toBeNull();
  });

  const item = (label: string) =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      (button) => button.textContent === label,
    );
  const renderSeat = (props: SeatProps) => act(() => root.render(<SeatHarness {...props} />));
  const scroll = (testId: string) =>
    act(
      () =>
        void container
          .querySelector(`[data-testid="${testId}"]`)!
          .dispatchEvent(new Event("scroll")),
    );

  it("refreshes an open menu when the agent completes, keeping its element, position and focus", () => {
    const onStop = vi.fn();
    renderSeat({ runId: "run-1", active: true, onStop });
    act(() => trigger("Seat").click());
    const opened = menu() as HTMLElement;
    opened.style.left = "123px";
    act(() => item("Copy")!.focus());

    renderSeat({ runId: "run-1", active: false, onStop });
    expect(menu()).toBe(opened);
    expect(opened.style.left).toBe("123px");
    expect(opened.getAttribute("aria-label")).toBe("Completed seat");
    expect(item("Stop")).toBeUndefined();
    expect(item("Open")!.disabled).toBe(true);
    expect(document.activeElement).toBe(item("Copy"));
    expect(trigger("Seat").getAttribute("aria-expanded")).toBe("true");
  });

  it.each(["Stop", "Open"])(
    "keeps the keyboard in the menu when the focused %s item is removed or disabled",
    (label) => {
      const onStop = vi.fn();
      renderSeat({ runId: "run-1", active: true, onStop });
      act(() => trigger("Seat").click());
      act(() => item(label)!.focus());
      renderSeat({ runId: "run-1", active: false, onStop });
      expect(document.activeElement).toBe(menu());
    },
  );

  it("runs the action against the runId current at selection", () => {
    const onStop = vi.fn();
    renderSeat({ runId: "run-1", active: true, onStop });
    act(() => trigger("Seat").click());
    renderSeat({ runId: "run-2", active: true, onStop });
    act(() => item("Stop")!.click());
    expect(onStop.mock.calls).toEqual([["run-2"]]);
  });

  it("closes its menu when it unmounts, but leaves another trigger's menu open", () => {
    const onStop = vi.fn();
    renderSeat({ runId: "run-1", active: true, onStop });
    act(() => trigger("Seat").click());
    renderSeat({ runId: "run-1", active: true, mounted: false, onStop });
    expect(menu()).toBeNull();

    renderSeat({ runId: "run-1", active: true, onStop });
    act(() => trigger("Seat").click());
    act(() =>
      openContextMenu(10, 10, {
        kind: "custom",
        label: "Other",
        items: [{ kind: "action", id: "a", label: "A", onSelect: vi.fn() }],
      }),
    );
    renderSeat({ runId: "run-1", active: true, mounted: false, onStop });
    expect(menu()?.getAttribute("aria-label")).toBe("Other");
  });

  it("stays open while an unrelated container scrolls and closes when its own ancestor does", () => {
    renderSeat({ runId: "run-1", active: true, onStop: vi.fn() });
    act(() => trigger("Seat").click());
    scroll("timeline");
    expect(menu()).not.toBeNull();
    scroll("rail");
    expect(menu()).toBeNull();
  });

  it("toggles closed on keyboard activation and returns focus to the trigger", () => {
    renderSeat({ runId: "run-1", active: true, onStop: vi.fn() });
    act(() => trigger("Seat").click());
    expect(menu()).not.toBeNull();
    act(() => trigger("Seat").click());
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger("Seat"));
    act(() => trigger("Seat").click());
    expect(menu()).not.toBeNull();
  });
});
