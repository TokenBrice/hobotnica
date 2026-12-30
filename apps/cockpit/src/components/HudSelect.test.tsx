import { Activity, act, useState, type ChangeEvent } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { HudSelect } from "./HudSelect.tsx";
import { hudSelectOwnsEscape } from "./hudSelectEscape.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

const SQUADS = ["bravo", "beta"] as const;

function Harness({
  onPick,
  disabled = false,
  initial = "alpha",
}: {
  readonly onPick: (select: HTMLSelectElement, value: string) => void;
  readonly disabled?: boolean;
  readonly initial?: string;
}) {
  const [value, setValue] = useState(initial);
  const handleChange = (event: ChangeEvent<HTMLSelectElement>) => {
    onPick(event.currentTarget, event.currentTarget.value);
    setValue(event.currentTarget.value);
  };
  return (
    <form aria-label="Mission form">
      <HudSelect
        aria-label="Codename"
        name="codename"
        data-codename=""
        value={value}
        disabled={disabled}
        onChange={handleChange}
      >
        <option value="">None</option>
        <>
          <option value="alpha">Alpha</option>
          {disabled ? <option value="ghost">Ghost</option> : null}
        </>
        <optgroup label="Bravo team">
          {SQUADS.map((squad) => (
            <option key={squad} value={squad}>
              {squad === "bravo" ? "Bravo" : "Beta"}
              {squad === "beta" ? " (unavailable)" : ""}
            </option>
          ))}
          <option value="blocked" disabled>
            Blocked
          </option>
        </optgroup>
        <option value="charlie">Charlie</option>
      </HudSelect>
      <button type="button">After</button>
    </form>
  );
}

describe("HudSelect", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));

  const trigger = () => container.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  const select = () => container.querySelector<HTMLSelectElement>("select")!;
  const listbox = () => container.querySelector<HTMLElement>('[role="listbox"]');
  const option = (label: string) =>
    Array.from(container.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (entry) => entry.textContent === label,
    )!;
  const activeLabel = () =>
    document.getElementById(trigger().getAttribute("aria-activedescendant") ?? "")?.textContent;

  function press(key: string, init: KeyboardEventInit & { readonly at?: number } = {}) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    if (init.at !== undefined) Object.defineProperty(event, "timeStamp", { value: init.at });
    act(() => {
      trigger().dispatchEvent(event);
    });
    return event;
  }

  function mount(props: Partial<Parameters<typeof Harness>[0]> = {}) {
    const onPick = vi.fn<(select: HTMLSelectElement, value: string) => void>();
    act(() => root.render(<Harness onPick={onPick} {...props} />));
    return onPick;
  }

  it("keeps a hidden native select as the single form and test surface behind the combobox", () => {
    const onPick = mount();

    expect(trigger().getAttribute("aria-label")).toBe("Codename");
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(trigger().textContent).toBe("Alpha");
    expect(select().getAttribute("aria-hidden")).toBe("true");
    expect(select().tabIndex).toBe(-1);
    expect(container.querySelector('[aria-label="Codename"]')).toBe(select());
    expect(container.querySelector("[data-codename]")).toBe(select());
    expect(new FormData(container.querySelector("form")!).get("codename")).toBe("alpha");

    // The existing setSelectValue test helper drives the hidden select directly.
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(
        select(),
        "charlie",
      );
      select().dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onPick).toHaveBeenCalledWith(select(), "charlie");
    expect(trigger().textContent).toBe("Charlie");

    // A label click lands focus on the hidden select; it hands focus to the trigger.
    act(() => select().focus());
    expect(document.activeElement).toBe(trigger());
  });

  it("navigates with the keyboard, skips disabled options and commits through a native change", () => {
    const onPick = mount();
    const formChange = vi.fn();
    container.querySelector("form")!.addEventListener("change", formChange);
    act(() => trigger().focus());

    press("ArrowDown");
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(trigger().getAttribute("aria-controls")).toBe(listbox()!.id);
    expect(activeLabel()).toBe("Alpha");
    expect(option("Alpha").getAttribute("aria-selected")).toBe("true");
    const group = listbox()!.querySelector('[role="group"]')!;
    expect(document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent).toBe(
      "Bravo team",
    );
    expect(option("Blocked").getAttribute("aria-disabled")).toBe("true");

    press("ArrowDown");
    press("ArrowDown");
    expect(activeLabel()).toBe("Beta (unavailable)");
    press("ArrowDown");
    expect(activeLabel()).toBe("Charlie");
    press("ArrowDown");
    expect(activeLabel()).toBe("Charlie");
    press("Home");
    expect(activeLabel()).toBe("None");
    press("End");
    press("PageUp");
    expect(activeLabel()).toBe("None");
    press("PageDown");
    expect(activeLabel()).toBe("Charlie");

    press("Enter");
    expect(listbox()).toBeNull();
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(select(), "charlie");
    expect(formChange).toHaveBeenCalledTimes(1);
    expect(trigger().textContent).toBe("Charlie");
    expect(document.activeElement).toBe(trigger());

    // Picking the current option again is not a change, as with a native select.
    press(" ");
    press("Enter");
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape without committing or reaching outer Escape handlers", () => {
    const onPick = mount();
    const outer = vi.fn();
    const listen = (event: KeyboardEvent) => {
      if (event.key === "Escape") outer();
    };
    window.addEventListener("keydown", listen);
    try {
      act(() => trigger().focus());
      press("ArrowDown");
      press("ArrowDown");
      expect(hudSelectOwnsEscape(trigger())).toBe(true);

      const escape = press("Escape");
      expect(escape.defaultPrevented).toBe(true);
      expect(listbox()).toBeNull();
      expect(outer).not.toHaveBeenCalled();
      expect(onPick).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(trigger());
      expect(hudSelectOwnsEscape(trigger())).toBe(false);

      // Closed, Escape belongs to the surrounding layer again.
      press("Escape");
      expect(outer).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", listen);
    }
  });

  it("opens and moves by typeahead, letting Space extend a query that is still being typed", () => {
    const onPick = mount();
    act(() => trigger().focus());

    press("b", { at: 1000 });
    expect(listbox()).not.toBeNull();
    expect(activeLabel()).toBe("Bravo");
    press("b", { at: 1100 });
    expect(activeLabel()).toBe("Beta (unavailable)");
    press("c", { at: 5000 });
    press(" ", { at: 5100 });
    expect(listbox()).not.toBeNull();
    expect(activeLabel()).toBe("Charlie");
    press(" ", { at: 9000 });
    expect(listbox()).toBeNull();
    expect(onPick).toHaveBeenCalledWith(select(), "charlie");
  });

  it("handles pointer picks, keeps focus on the trigger and closes on an outside press or blur", () => {
    const onPick = mount();

    act(() => trigger().click());
    expect(document.activeElement).toBe(trigger());
    expect(activeLabel()).toBe("Alpha");

    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => {
      option("Bravo").dispatchEvent(mouseDown);
    });
    expect(mouseDown.defaultPrevented).toBe(true);
    act(() => {
      option("Bravo").dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    });
    expect(activeLabel()).toBe("Bravo");

    act(() => option("Blocked").click());
    expect(listbox()).not.toBeNull();
    act(() => option("Bravo").click());
    expect(listbox()).toBeNull();
    expect(onPick).toHaveBeenCalledWith(select(), "bravo");

    act(() => trigger().click());
    act(() => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(listbox()).toBeNull();

    act(() => trigger().click());
    act(() => container.querySelector<HTMLButtonElement>("button:not([role])")!.focus());
    expect(listbox()).toBeNull();
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it("drops the transient list when a lens is hidden without committing a pending choice", () => {
    const onPick = vi.fn();
    const render = (mode: "hidden" | "visible") =>
      act(() =>
        root.render(
          <Activity mode={mode}>
            <Harness onPick={onPick} />
          </Activity>,
        ),
      );
    render("visible");
    act(() => trigger().click());
    press("End");
    expect(activeLabel()).toBe("Charlie");
    render("hidden");
    render("visible");
    expect(listbox()).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(trigger().textContent).toBe("Alpha");
    expect(onPick).not.toHaveBeenCalled();
  });

  it("tracks a live option by its value and cancels an option that disappears", () => {
    const change = vi.fn();
    const render = (values: string[]) =>
      act(() =>
        root.render(
          <HudSelect aria-label="Wave" value="A" onChange={change}>
            {values.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </HudSelect>,
        ),
      );
    render(["A", "B", "C"]);
    act(() => trigger().click());
    press("ArrowDown");
    expect(activeLabel()).toBe("B");
    render(["D", "A", "B", "C"]);
    expect(activeLabel()).toBe("B");
    render(["D", "A", "C"]);
    expect(listbox()).toBeNull();
    expect(change).not.toHaveBeenCalled();
    expect(select().value).toBe("A");
  });

  it("never opens while disabled and stays closed once re-enabled", () => {
    const onPick = mount();
    act(() => trigger().click());
    expect(listbox()).not.toBeNull();

    act(() => root.render(<Harness onPick={onPick} disabled />));
    expect(listbox()).toBeNull();
    expect(trigger().disabled).toBe(true);
    expect(select().disabled).toBe(true);
    press("ArrowDown");
    expect(listbox()).toBeNull();

    act(() => root.render(<Harness onPick={onPick} />));
    expect(listbox()).toBeNull();
  });

  it("promotes the listbox to the top layer where the popover API exists", () => {
    const showPopover = vi.fn();
    // jsdom has no popover API; the browsers that do get the top-layer path.
    Object.defineProperty(HTMLElement.prototype, "showPopover", {
      configurable: true,
      value: showPopover,
    });
    try {
      mount();
      act(() => trigger().click());
      expect(listbox()!.getAttribute("popover")).toBe("manual");
      expect(showPopover.mock.contexts).toEqual([listbox()]);
      expect(listbox()!.style.top).toBe("4px");
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
    }
  });

  it("ignores InvalidStateError thrown by showPopover or hidePopover without leaking listeners", () => {
    const showPopover = vi.fn(() => {
      throw new DOMException("already open", "InvalidStateError");
    });
    const hidePopover = vi.fn(() => {
      throw new DOMException("not open", "InvalidStateError");
    });
    Object.defineProperty(HTMLElement.prototype, "showPopover", {
      configurable: true,
      value: showPopover,
    });
    Object.defineProperty(HTMLElement.prototype, "hidePopover", {
      configurable: true,
      value: hidePopover,
    });
    try {
      mount();
      expect(() => {
        act(() => trigger().click());
      }).not.toThrow();
      expect(listbox()).not.toBeNull();
      expect(() => {
        act(() => root.unmount());
      }).not.toThrow();
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
      Reflect.deleteProperty(HTMLElement.prototype, "hidePopover");
    }
  });
});
