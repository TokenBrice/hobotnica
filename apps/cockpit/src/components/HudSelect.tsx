import { Check, ChevronDown } from "lucide-react";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type SelectHTMLAttributes,
} from "react";

import { isImeKeyEvent } from "../state/cockpitHelpers.ts";
import {
  advanceTypeahead,
  collectHudSelectOptions,
  HUD_SELECT_MARGIN_PX,
  moveActiveIndex,
  placeHudSelectPanel,
  resolveSelectedIndex,
  typeaheadActive,
  type HudSelectMove,
  type HudSelectTypeahead,
} from "./hudSelectModel.ts";
import {
  supportsTopLayerPopover,
  usePopoverDismiss,
  useTopLayerPopover,
} from "./useTopLayerPopover.ts";
import "../styles/hud-select.css";

type NativeSelectProps = Omit<
  SelectHTMLAttributes<HTMLSelectElement>,
  "children" | "className" | "defaultValue" | "multiple" | "size" | "style" | "value"
>;

export interface HudSelectProps extends NativeSelectProps {
  readonly value: string | number;
  /** `<option>` and `<optgroup>` elements, directly or through fragments, arrays and conditionals. */
  readonly children: ReactNode;
  /** Layout classes for the outer box (width, flex); the HUD skin is built in. */
  readonly className?: string;
  /** Optional leading glyph, such as a lucide icon. */
  readonly icon?: ReactNode;
  /** `compact` fits 26px toolbars; `regular` is the 32px form field. */
  readonly density?: "compact" | "regular";
  /** Monospace labels for refs, slugs and paths. */
  readonly mono?: boolean;
}

const MOVE_KEYS: ReadonlyMap<string, HudSelectMove> = new Map([
  ["ArrowDown", "next"],
  ["ArrowUp", "previous"],
  ["Home", "first"],
  ["End", "last"],
  ["PageDown", "pageDown"],
  ["PageUp", "pageUp"],
]);

/**
 * Drop-in for a controlled `<select>`: the listbox opens in the top layer so dialogs cannot clip it,
 * and a hidden native select keeps form value and change events (`currentTarget` is a real select).
 * `id`, `title` and ARIA naming also go to the trigger; `name`, `data-*` and handlers stay native.
 */
export function HudSelect({
  value,
  children,
  className,
  icon,
  density = "regular",
  mono = false,
  id,
  title,
  disabled = false,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  ...selectProps
}: HudSelectProps) {
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const optionId = (index: number) => `${baseId}-option-${index}`;
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLSpanElement | null>(null);
  const typeaheadRef = useRef<HudSelectTypeahead | null>(null);
  const [activeValue, setActiveValue] = useState<string | null>(null);

  const { items, groups } = collectHudSelectOptions(children);
  const selectedIndex = resolveSelectedIndex(items, String(value));
  const canOpen = !disabled && items.length > 0;
  // Live wave, project and model lists may reorder while a keyboard choice is pending.
  const active = activeValue === null ? -1 : items.findIndex((item) => item.value === activeValue);
  const isOpen = canOpen && active !== -1;
  if (activeValue !== null && !isOpen) setActiveValue(null);
  const highlight = (index: number) => setActiveValue(items[index]?.value ?? null);

  const openList = (index: number) => {
    if (!canOpen) return;
    highlight(index >= 0 ? index : moveActiveIndex(items, -1, "first"));
  };

  const commit = (index: number) => {
    const item = items[index];
    if (item !== undefined && item.disabled) return;
    setActiveValue(null);
    const select = selectRef.current;
    if (item === undefined || select === null || select.value === item.value) return;
    // Same path as a native pick: the hidden select changes, then input and change bubble from it.
    select.value = item.value;
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
  };

  const typeahead = (from: number, key: string, at: number) => {
    const next = advanceTypeahead(items, from, typeaheadRef.current, key, at);
    typeaheadRef.current = next.state;
    return next.index;
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (isImeKeyEvent(event) || event.ctrlKey || event.metaKey) return;
    const { key, altKey, timeStamp } = event;
    const printable = key.length === 1 && !altKey;
    if (!isOpen) {
      if (key === "ArrowDown" || key === "ArrowUp" || key === "Enter" || key === " ") {
        event.preventDefault();
        openList(selectedIndex);
      } else if (key === "Home" || key === "End") {
        event.preventDefault();
        openList(moveActiveIndex(items, -1, key === "Home" ? "first" : "last"));
      } else if (printable) {
        event.preventDefault();
        const match = typeahead(selectedIndex, key, timeStamp);
        openList(match === -1 ? selectedIndex : match);
      }
      return;
    }
    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setActiveValue(null);
      return;
    }
    if (key === "Tab") {
      commit(active);
      return;
    }
    if (
      key === "Enter" ||
      (key === "ArrowUp" && altKey) ||
      (key === " " && !typeaheadActive(typeaheadRef.current, timeStamp))
    ) {
      event.preventDefault();
      commit(active);
      return;
    }
    const move = MOVE_KEYS.get(key);
    if (move !== undefined) {
      event.preventDefault();
      highlight(moveActiveIndex(items, active, move));
    } else if (printable) {
      event.preventDefault();
      const match = typeahead(active, key, timeStamp);
      if (match !== -1) highlight(match);
    }
  };

  usePopoverDismiss({
    open: isOpen,
    event: "pointerdown",
    capture: true,
    isInside: (target) => target instanceof Node && Boolean(rootRef.current?.contains(target)),
    onOutsideDismiss: () => setActiveValue(null),
  });

  useTopLayerPopover({
    open: isOpen,
    panelRef,
    mode: "attribute",
    removeAttributeOnShowError: true,
    setup: () => (triggerRef.current === null ? null : []),
    place: (panel) => {
      const trigger = triggerRef.current;
      if (trigger === null) return;
      const anchor = trigger.getBoundingClientRect();
      const viewport = {
        width: globalThis.window?.innerWidth ?? 0,
        height: globalThis.window?.innerHeight ?? 0,
      };
      panel.style.minWidth = `${Math.min(anchor.width, viewport.width - 2 * HUD_SELECT_MARGIN_PX)}px`;
      const placement = placeHudSelectPanel(anchor, viewport, {
        width: panel.offsetWidth,
        height: panel.scrollHeight + panel.offsetHeight - panel.clientHeight,
      });
      panel.style.top = `${placement.top}px`;
      panel.style.left = `${placement.left}px`;
      panel.style.maxHeight = `${placement.maxHeight}px`;
      panel.dataset.side = placement.side;
    },
    onCleanup: () => {
      // Activity preserves the component when switching lenses, but the open menu belongs to this visit.
      setActiveValue(null);
      typeaheadRef.current = null;
    },
  });

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps the active option inside the scrolled listbox without scrolling any ancestor
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const option = panel?.querySelector<HTMLElement>(`[data-index="${active}"]`) ?? null;
    if (panel === null || option === null) return;
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < panel.scrollTop) panel.scrollTop = top;
    else if (bottom > panel.scrollTop + panel.clientHeight) {
      panel.scrollTop = bottom - panel.clientHeight;
    }
  }, [active]);

  const renderOption = (index: number) => {
    const item = items[index]!;
    const selected = index === selectedIndex;
    return (
      <span
        key={item.value}
        id={optionId(index)}
        role="option"
        title={item.title}
        aria-selected={selected}
        aria-disabled={item.disabled || undefined}
        data-index={index}
        data-active={index === active ? "" : undefined}
        className="hud-select-option"
        onMouseMove={() => {
          if (!item.disabled && index !== active) highlight(index);
        }}
        onClick={() => commit(index)}
      >
        <span className="hud-select-option-label">{item.label}</span>
        {selected ? <Check className="hud-select-check" aria-hidden="true" /> : null}
      </span>
    );
  };

  const sections: Array<{ readonly group: number; readonly indices: number[] }> = [];
  items.forEach((item, index) => {
    const last = sections.at(-1);
    if (last !== undefined && last.group === item.group) last.indices.push(index);
    else sections.push({ group: item.group, indices: [index] });
  });

  return (
    <span
      ref={rootRef}
      className={className ? `hud-select ${className}` : "hud-select"}
      data-density={density}
      data-mono={mono ? "" : undefined}
    >
      <select
        {...selectProps}
        ref={selectRef}
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-hidden="true"
        tabIndex={-1}
        className="hud-select-native"
        onFocus={() => triggerRef.current?.focus()}
      >
        {children}
      </select>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-activedescendant={active >= 0 ? optionId(active) : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        title={title}
        disabled={disabled}
        data-hud-select-trigger=""
        className="hud-select-trigger"
        onClick={(event) => {
          if (isOpen) {
            setActiveValue(null);
            return;
          }
          event.currentTarget.focus({ preventScroll: true });
          openList(selectedIndex);
        }}
        onKeyDown={handleKeyDown}
        onKeyUp={(event) => {
          // Firefox activates buttons on Space keyup even after keydown was handled.
          if (event.key === " ") event.preventDefault();
        }}
        onBlur={() => setActiveValue(null)}
      >
        {icon ? (
          <span className="hud-select-icon" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        <span className="hud-select-value">{items[selectedIndex]?.label ?? ""}</span>
        <span className="hud-select-caret" aria-hidden="true">
          <ChevronDown className="hud-select-chevron" />
        </span>
      </button>
      {isOpen ? (
        <span
          ref={panelRef}
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabel === undefined ? ariaLabelledBy : undefined}
          popover={supportsTopLayerPopover() ? "manual" : undefined}
          className="hud-select-panel"
          onMouseDown={(event) => event.preventDefault()}
          // Cancels label activation when the select sits inside a <label>.
          onClick={(event) => event.preventDefault()}
        >
          {sections.flatMap((section) =>
            section.group === -1 ? (
              section.indices.map(renderOption)
            ) : (
              <span
                key={`group-${section.indices[0]}`}
                role="group"
                aria-labelledby={`${baseId}-group-${section.group}`}
                className="hud-select-group"
              >
                <span
                  id={`${baseId}-group-${section.group}`}
                  role="presentation"
                  className="hud-select-group-label"
                >
                  {groups[section.group]}
                </span>
                {section.indices.map(renderOption)}
              </span>
            ),
          )}
        </span>
      ) : null}
    </span>
  );
}
