import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import {
  closeContextMenu,
  getContextMenuState,
  isNativeEditableContextTarget,
  openContextMenu,
  updateContextMenu,
  useContextMenuState,
  type ContextMenuItem,
  type ContextMenuPayload,
} from "../state/contextMenu.ts";
import { ContextMenu } from "./ContextMenu.tsx";
import { normalizeContextMenuItems, resolveContextMenuContent } from "./contextMenuBuilders.ts";
import { makeNavThread, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

function ContextMenuHost() {
  const menu = useContextMenuState();
  return menu ? <ContextMenu key={menu.id} menu={menu} /> : null;
}

describe("contextMenu helpers", () => {
  afterEach(() => {
    closeContextMenu();
  });

  it("strips leading, trailing, consecutive separators and empty submenus", () => {
    const noop = () => undefined;
    const normalized = normalizeContextMenuItems([
      { kind: "separator", id: "leading" },
      { kind: "action", id: "a", label: "First", onSelect: noop },
      { kind: "separator", id: "dup-1" },
      { kind: "separator", id: "dup-2" },
      { kind: "submenu", id: "empty-sub", label: "Empty", items: [] },
      {
        kind: "submenu",
        id: "valid-sub",
        label: "Valid",
        items: [
          { kind: "separator", id: "sub-lead" },
          { kind: "action", id: "sub-a", label: "Inside", onSelect: noop },
          { kind: "separator", id: "sub-trail" },
        ],
      },
      { kind: "separator", id: "trailing" },
    ]);

    expect(normalized.map((item) => item.id)).toEqual(["a", "dup-1", "valid-sub"]);
    const submenu = normalized[2];
    expect(submenu?.kind).toBe("submenu");
    if (submenu?.kind === "submenu") {
      expect(submenu.items.map((item) => item.id)).toEqual(["sub-a"]);
    }
  });

  it("identifies editable targets so native spellcheck/edit menus stay available in inputs", () => {
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const editableChild = document.createElement("span");
    editable.appendChild(editableChild);
    const button = document.createElement("button");

    expect(isNativeEditableContextTarget(input)).toBe(true);
    expect(isNativeEditableContextTarget(textarea)).toBe(true);
    expect(isNativeEditableContextTarget(editableChild)).toBe(true);
    expect(isNativeEditableContextTarget(button)).toBe(false);
    expect(isNativeEditableContextTarget(null)).toBe(false);
  });

  it("builds message context menu items from active projection turnItems and DOM code/link targets", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const msgRoot = document.createElement("div");
    msgRoot.setAttribute("data-message-role", "assistant");
    msgRoot.setAttribute("data-message-item-id", "item-msg-1");
    const pre = document.createElement("pre");
    pre.textContent = "const x = 42;";
    msgRoot.appendChild(pre);

    const prevActiveThread = useCockpitStore.getState().activeThread;
    useCockpitStore.setState({
      activeThread: {
        ...prevActiveThread,
        projection: {
          ...(prevActiveThread.projection as NonNullable<typeof prevActiveThread.projection>),
          turnItems: [
            {
              id: "item-msg-1",
              type: "assistant_message",
              text: "Full markdown response",
              streaming: false,
              updatedAt: "2026-11-28T00:00:00.000Z",
            } as never,
          ],
        },
      },
    });

    const resolved = resolveContextMenuContent({
      kind: "workspace",
      target: pre,
      isDesktopSidebarCollapsed: false,
      onStartDraft: vi.fn(),
    });

    expect(resolved.label).toBe("Message actions");
    expect(resolved.items.map((item) => item.id)).toEqual(["copy-code", "sep-full", "copy-full"]);

    const copyCode = resolved.items[0];
    const copyFull = resolved.items[2];
    if (copyCode?.kind === "action") copyCode.onSelect();
    if (copyFull?.kind === "action") copyFull.onSelect();
    expect(writeText).toHaveBeenCalledWith("const x = 42;");
    expect(writeText).toHaveBeenCalledWith("Full markdown response");

    useCockpitStore.setState({ activeThread: prevActiveThread });
  });
});

// jsdom blurs the window when focus moves on from a removed element; browsers do not, and a real
// window blur never names a related target.
const ignoreJsdomWindowBlur = (event: FocusEvent) => {
  if (event.relatedTarget !== null) event.stopImmediatePropagation();
};

describe("ContextMenu component", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    closeContextMenu();
  });

  afterEach(() => {
    closeContextMenu();
  });

  it("renders actions, invokes onSelect, and closes on click", () => {
    const onRename = vi.fn();
    const items: ReadonlyArray<ContextMenuItem> = [
      { kind: "action", id: "rename", label: "Rename thread", onSelect: onRename },
      { kind: "separator", id: "sep" },
      { kind: "action", id: "delete", label: "Delete", danger: true, onSelect: vi.fn() },
    ];

    act(() => {
      root.render(<ContextMenuHost />);
      openContextMenu(120, 140, { kind: "custom", label: "Thread menu", items });
    });

    const menu = container.querySelector<HTMLElement>('[data-context-menu="primary"]');
    expect(menu).not.toBeNull();
    expect(menu?.getAttribute("aria-label")).toBe("Thread menu");

    const renameButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((btn) => btn.textContent?.includes("Rename thread"));
    expect(renameButton).toBeDefined();

    act(() => {
      renameButton!.click();
    });

    expect(onRename).toHaveBeenCalledTimes(1);
    expect(getContextMenuState()).toBeNull();
    expect(container.querySelector('[data-context-menu="primary"]')).toBeNull();
  });

  it("opens submenus on hover/click, invokes submenu actions, and closes on Escape or outside mousedown", () => {
    const onCopyId = vi.fn();
    const items: ReadonlyArray<ContextMenuItem> = [
      {
        kind: "submenu",
        id: "copy",
        label: "Copy",
        items: [
          { kind: "action", id: "copy-id", label: "Thread ID", onSelect: onCopyId },
          { kind: "action", id: "copy-title", label: "Thread title", onSelect: vi.fn() },
        ],
      },
    ];

    act(() => {
      root.render(<ContextMenuHost />);
      openContextMenu(100, 100, { kind: "custom", label: "Thread menu", items });
    });

    const trigger = container.querySelector<HTMLButtonElement>('[role="menuitem"]');
    expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");

    act(() => {
      trigger!.click();
    });

    const submenu = container.querySelector<HTMLElement>('[data-context-menu="submenu"]');
    expect(submenu).not.toBeNull();

    const oneHourButton = Array.from(
      submenu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((btn) => btn.textContent?.includes("Thread ID"));
    expect(oneHourButton).toBeDefined();

    act(() => {
      oneHourButton!.click();
    });

    expect(onCopyId).toHaveBeenCalledTimes(1);
    expect(getContextMenuState()).toBeNull();

    act(() => {
      openContextMenu(100, 100, { kind: "custom", label: "Thread menu", items });
    });
    expect(container.querySelector('[data-context-menu="primary"]')).not.toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(getContextMenuState()).toBeNull();

    act(() => {
      openContextMenu(100, 100, { kind: "custom", label: "Thread menu", items });
    });
    expect(container.querySelector('[data-context-menu="primary"]')).not.toBeNull();

    act(() => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(getContextMenuState()).toBeNull();
  });

  it("clamps coordinates within viewport bounds when opened near the bottom-right edge", () => {
    const items: ReadonlyArray<ContextMenuItem> = [
      { kind: "action", id: "a", label: "Action", onSelect: vi.fn() },
    ];

    act(() => {
      root.render(<ContextMenuHost />);
      openContextMenu(5000, 5000, { kind: "custom", label: "Edge menu", items });
    });

    const menu = container.querySelector<HTMLElement>('[data-context-menu="primary"]');
    expect(menu).not.toBeNull();
    const left = Number.parseFloat(menu!.style.left);
    const top = Number.parseFloat(menu!.style.top);
    expect(left).toBeLessThan(window.innerWidth);
    expect(top).toBeLessThan(window.innerHeight);
    expect(left).toBeGreaterThanOrEqual(8);
    expect(top).toBeGreaterThanOrEqual(8);
  });

  it("navigates from the initial menu focus without an ArrowUp off-by-one and wraps both ways", () => {
    const items: ReadonlyArray<ContextMenuItem> = [
      { kind: "action", id: "a", label: "First", onSelect: vi.fn() },
      { kind: "action", id: "b", label: "Second", onSelect: vi.fn() },
      { kind: "action", id: "c", label: "Third", onSelect: vi.fn() },
    ];
    const pressOnMenu = (key: string) => {
      const target =
        (document.activeElement as HTMLElement | null) ??
        container.querySelector<HTMLElement>('[data-context-menu="primary"]')!;
      act(() => {
        target.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
        );
      });
      return document.activeElement?.textContent?.trim();
    };

    act(() => {
      root.render(<ContextMenuHost />);
      openContextMenu(100, 100, { kind: "custom", label: "Nav menu", items });
    });
    expect(document.activeElement?.getAttribute("data-context-menu")).toBe("primary");
    expect(pressOnMenu("ArrowUp")).toBe("Third");
    expect(pressOnMenu("ArrowDown")).toBe("First");
    expect(pressOnMenu("ArrowUp")).toBe("Third");

    act(() => {
      closeContextMenu();
    });
    act(() => {
      openContextMenu(100, 100, { kind: "custom", label: "Nav menu", items });
    });
    expect(pressOnMenu("ArrowDown")).toBe("First");
  });

  it("restores focus to the trigger on Escape, Tab, and selection, but not on outside press", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Trigger";
    document.body.appendChild(trigger);
    const onSelect = vi.fn();
    const items: ReadonlyArray<ContextMenuItem> = [
      { kind: "action", id: "a", label: "Act", onSelect },
    ];
    const open = () => {
      act(() => {
        trigger.focus();
        openContextMenu(10, 10, { kind: "custom", label: "Menu", items });
      });
      expect(document.activeElement).not.toBe(trigger);
    };

    try {
      act(() => {
        root.render(<ContextMenuHost />);
      });

      for (const key of ["Escape", "Tab"]) {
        open();
        const bubbleSpy = vi.fn();
        document.addEventListener("keydown", bubbleSpy);
        const event = new KeyboardEvent("keydown", {
          key,
          shiftKey: key === "Tab",
          cancelable: true,
          bubbles: true,
        });
        act(() => {
          document.activeElement!.dispatchEvent(event);
        });
        document.removeEventListener("keydown", bubbleSpy);
        expect(getContextMenuState()).toBeNull();
        expect(event.defaultPrevented).toBe(true);
        expect(bubbleSpy).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(trigger);
      }

      open();
      act(() => {
        container.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click();
      });
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(trigger);

      open();
      act(() => {
        document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      });
      expect(getContextMenuState()).toBeNull();
      expect(document.activeElement).not.toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it("renders checked items as menuitemradio with aria-checked and keeps them keyboard reachable", () => {
    const items: ReadonlyArray<ContextMenuItem> = [
      { kind: "action", id: "on", label: "Auto-settle enabled", checked: true, onSelect: vi.fn() },
      { kind: "action", id: "off", label: "Keep active", checked: false, onSelect: vi.fn() },
      { kind: "action", id: "plain", label: "Plain", onSelect: vi.fn() },
    ];
    act(() => {
      root.render(<ContextMenuHost />);
      openContextMenu(10, 10, { kind: "custom", label: "Radio menu", items });
    });
    const radios = Array.from(container.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
    expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    const plain = container.querySelector<HTMLElement>('[role="menuitem"]');
    expect(plain?.textContent).toBe("Plain");
    expect(plain?.hasAttribute("aria-checked")).toBe(false);

    act(() => {
      container
        .querySelector<HTMLElement>('[data-context-menu="primary"]')!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(radios[0]);
  });

  it("relabels built-in menus and an open submenu on a live language switch, leaving caller labels intact", async () => {
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        threadsById: {
          "thread-1": makeNavThread("thread-1", "proj-1", { title: "Fix login flow" }),
        },
      },
    });
    act(() => {
      root.render(<ContextMenuHost />);
      openContextMenu(100, 100, { kind: "thread", threadId: "thread-1" });
    });
    const primary = () => container.querySelector<HTMLElement>('[data-context-menu="primary"]')!;
    const submenu = () => container.querySelector<HTMLElement>('[data-context-menu="submenu"]');
    const labelsIn = (menu: HTMLElement | null) =>
      Array.from(menu?.querySelectorAll('[role^="menuitem"]') ?? []).map((el) => el.textContent);
    expect(primary().getAttribute("aria-label")).toBe("Actions for Fix login flow");
    const copy = Array.from(
      primary().querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((el) => el.textContent === "Copy");
    act(() => copy!.click());
    expect(labelsIn(submenu())).toContain("Thread ID");

    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(primary().getAttribute("aria-label")).toBe("Радње за Fix login flow");
      expect(labelsIn(primary())).toEqual(expect.arrayContaining(["Заврши", "Рачвај нит"]));
      expect(submenu()?.getAttribute("aria-label")).toBe("Копирај");
      expect(labelsIn(submenu())).toEqual(["ID нити", "Наслов нити", "Назив гране"]);

      act(() => closeContextMenu());
      act(() => {
        openContextMenu(100, 100, {
          kind: "custom",
          label: "Caller menu",
          items: [{ kind: "action", id: "a", label: "Caller action", onSelect: vi.fn() }],
        });
      });
      expect(primary().getAttribute("aria-label")).toBe("Caller menu");
      expect(labelsIn(primary())).toEqual(["Caller action"]);
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }
  });

  it("end-aligns menus anchored to a trigger's right edge", () => {
    const items: ReadonlyArray<ContextMenuItem> = [
      { kind: "action", id: "a", label: "Action", onSelect: vi.fn() },
    ];
    act(() => {
      root.render(<ContextMenuHost />);
      openContextMenu(600, 40, { kind: "custom", label: "Anchored", items }, { align: "end" });
    });
    const menu = container.querySelector<HTMLElement>('[data-context-menu="primary"]')!;
    expect(Number.parseFloat(menu.style.left)).toBeLessThan(600);
    expect(Number.parseFloat(menu.style.left)).toBeGreaterThanOrEqual(8);
  });

  it("dismisses on any outside scroll without an anchor, and on document or window scroll with one", () => {
    const items: ReadonlyArray<ContextMenuItem> = [
      { kind: "action", id: "a", label: "Action", onSelect: vi.fn() },
    ];
    const unrelated = document.createElement("div");
    const anchorElement = document.createElement("button");
    document.body.append(unrelated, anchorElement);
    const scrollCloses = (target: EventTarget, anchored: boolean) => {
      act(() =>
        openContextMenu(
          10,
          10,
          { kind: "custom", label: "Menu", items },
          anchored ? { anchorElement } : undefined,
        ),
      );
      act(() => void target.dispatchEvent(new Event("scroll")));
      return getContextMenuState() === null;
    };
    try {
      act(() => root.render(<ContextMenuHost />));
      expect(scrollCloses(unrelated, false)).toBe(true);
      expect(scrollCloses(unrelated, true)).toBe(false);
      expect(scrollCloses(document, true)).toBe(true);
      expect(scrollCloses(window, true)).toBe(true);
    } finally {
      unrelated.remove();
      anchorElement.remove();
    }
  });

  it("hides an open submenu once a live update removes its item", () => {
    window.addEventListener("blur", ignoreJsdomWindowBlur, true);
    const action: ContextMenuItem = { kind: "action", id: "a", label: "Action", onSelect: vi.fn() };
    const opened: ContextMenuPayload = {
      kind: "custom",
      label: "Menu",
      items: [action, { kind: "submenu", id: "sub", label: "More", items: [action] }],
    };
    act(() => {
      root.render(<ContextMenuHost />);
      openContextMenu(10, 10, opened);
    });
    act(() => container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click());
    expect(container.querySelector('[data-context-menu="submenu"]')).not.toBeNull();
    act(() => updateContextMenu(opened, { kind: "custom", label: "Menu", items: [action] }));
    window.removeEventListener("blur", ignoreJsdomWindowBlur, true);
    expect(container.querySelector('[data-context-menu="primary"]')).not.toBeNull();
    expect(container.querySelector('[data-context-menu="submenu"]')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[data-context-menu="primary"]'));
  });
});
