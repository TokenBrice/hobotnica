import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useContextMenuState } from "../state/contextMenu.ts";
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

describe("OverflowMenuButton", () => {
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
});
