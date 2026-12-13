import { Children, Fragment, isValidElement, type ReactNode } from "react";

export interface HudSelectItem {
  readonly value: string;
  readonly label: string;
  readonly title?: string;
  readonly disabled: boolean;
  /** Index into `groups`, or -1 outside any `<optgroup>`. */
  readonly group: number;
}

export interface HudSelectModel {
  readonly items: ReadonlyArray<HudSelectItem>;
  readonly groups: ReadonlyArray<string>;
}

interface OptionLikeProps {
  readonly value?: unknown;
  readonly label?: unknown;
  readonly title?: unknown;
  readonly disabled?: unknown;
  readonly children?: ReactNode;
}

const collapseWhitespace = (text: string) => text.replace(/[\t\n\f\r ]+/gu, " ").trim();

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number" || typeof node === "bigint") {
    return String(node);
  }
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

/**
 * Reads `<option>` and `<optgroup>` children, through fragments, arrays and conditionals, the way
 * the native select lists them. Components that render options themselves are not introspected.
 */
export function collectHudSelectOptions(children: ReactNode): HudSelectModel {
  const items: HudSelectItem[] = [];
  const groups: string[] = [];
  const visit = (nodes: ReactNode, group: number, groupDisabled: boolean) => {
    Children.forEach(nodes, (node) => {
      if (!isValidElement<OptionLikeProps>(node)) return;
      const { props } = node;
      if (node.type === Fragment) {
        visit(props.children, group, groupDisabled);
      } else if (node.type === "optgroup" && group === -1) {
        groups.push(typeof props.label === "string" ? props.label : "");
        visit(props.children, groups.length - 1, Boolean(props.disabled));
      } else if (node.type === "option") {
        const text = collapseWhitespace(textOf(props.children));
        const label = typeof props.label === "string" ? collapseWhitespace(props.label) : "";
        items.push({
          value: props.value === undefined ? text : String(props.value),
          label: label === "" ? text : label,
          ...(typeof props.title === "string" ? { title: props.title } : {}),
          disabled: groupDisabled || Boolean(props.disabled),
          group,
        });
      }
    });
  };
  visit(children, -1, false);
  return { items, groups };
}

/** Mirrors React's controlled select: the matching option, else the first enabled one. */
export function resolveSelectedIndex(items: ReadonlyArray<HudSelectItem>, value: string): number {
  const match = items.findIndex((item) => item.value === value);
  return match !== -1 ? match : items.findIndex((item) => !item.disabled);
}

export type HudSelectMove = "next" | "previous" | "first" | "last" | "pageDown" | "pageUp";

const PAGE_SIZE = 10;

/** Moves the active option to the next enabled one in a direction, stopping at either end. */
export function moveActiveIndex(
  items: ReadonlyArray<HudSelectItem>,
  from: number,
  move: HudSelectMove,
): number {
  if (move === "pageDown" || move === "pageUp") {
    let index = from;
    for (let step = 0; step < PAGE_SIZE; step += 1) {
      index = moveActiveIndex(items, index, move === "pageDown" ? "next" : "previous");
    }
    return index;
  }
  const forward = move === "next" || move === "first";
  let index =
    move === "first" || (move === "next" && from < 0)
      ? 0
      : move === "last" || from < 0
        ? items.length - 1
        : from + (forward ? 1 : -1);
  for (; index >= 0 && index < items.length; index += forward ? 1 : -1) {
    if (!items[index]!.disabled) return index;
  }
  return move === "first" || move === "last" ? -1 : from;
}

export interface HudSelectTypeahead {
  readonly query: string;
  readonly at: number;
}

const TYPEAHEAD_RESET_MS = 600;

/**
 * Extends the typeahead query (or starts a new one after a pause) and finds the next enabled option
 * whose label starts with it. Repeating one character cycles through the options it starts.
 */
export function advanceTypeahead(
  items: ReadonlyArray<HudSelectItem>,
  from: number,
  previous: HudSelectTypeahead | null,
  key: string,
  at: number,
): { readonly state: HudSelectTypeahead; readonly index: number } {
  const fresh = previous !== null && at - previous.at < TYPEAHEAD_RESET_MS;
  const query = `${fresh ? previous.query : ""}${key.toLowerCase()}`;
  const repeated = [...query].every((char) => char === query[0]);
  const needle = repeated ? query[0]! : query;
  const start = from < 0 ? 0 : from + (needle.length === 1 ? 1 : 0);
  let index = -1;
  for (let offset = 0; offset < items.length && index === -1; offset += 1) {
    const candidate = (start + offset) % items.length;
    const item = items[candidate]!;
    if (!item.disabled && item.label.toLowerCase().startsWith(needle)) index = candidate;
  }
  return { state: { query, at }, index };
}

/** True while a typeahead query is still being typed, so Space extends it instead of selecting. */
export const typeaheadActive = (state: HudSelectTypeahead | null, at: number): boolean =>
  state !== null && at - state.at < TYPEAHEAD_RESET_MS;

const HUD_SELECT_GAP_PX = 4;
export const HUD_SELECT_MARGIN_PX = 8;
const HUD_SELECT_MAX_HEIGHT_PX = 320;

export interface HudSelectPlacement {
  readonly top: number;
  readonly left: number;
  readonly maxHeight: number;
  readonly side: "below" | "above";
}

/**
 * Places the listbox below the trigger, or above when the content does not fit below and more
 * room is above. Height is capped by the room on that side; `left` stays inside the viewport.
 */
export function placeHudSelectPanel(
  anchor: { readonly top: number; readonly bottom: number; readonly left: number },
  viewport: { readonly width: number; readonly height: number },
  content: { readonly width: number; readonly height: number },
): HudSelectPlacement {
  const below = viewport.height - anchor.bottom - HUD_SELECT_GAP_PX - HUD_SELECT_MARGIN_PX;
  const above = anchor.top - HUD_SELECT_GAP_PX - HUD_SELECT_MARGIN_PX;
  const wanted = Math.min(content.height, HUD_SELECT_MAX_HEIGHT_PX);
  const side = below >= wanted || below >= above ? "below" : "above";
  const maxHeight = Math.max(
    0,
    Math.min(HUD_SELECT_MAX_HEIGHT_PX, side === "below" ? below : above),
  );
  const top =
    side === "below"
      ? anchor.bottom + HUD_SELECT_GAP_PX
      : anchor.top - HUD_SELECT_GAP_PX - Math.min(wanted, maxHeight);
  const left = Math.max(
    HUD_SELECT_MARGIN_PX,
    Math.min(anchor.left, viewport.width - HUD_SELECT_MARGIN_PX - content.width),
  );
  return { top, left, maxHeight, side };
}

/**
 * True when Escape targets an open HudSelect. Capture-phase Escape handlers (the App arbiter and
 * modal-local listeners) run before the trigger and must leave the key to it.
 */
export function hudSelectOwnsEscape(target: EventTarget | null): boolean {
  return (
    target instanceof Element && target.matches('[data-hud-select-trigger][aria-expanded="true"]')
  );
}
