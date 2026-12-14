import { isImeKeyEvent } from "../state/cockpitHelpers.ts";

const MODEL_PICKER_GAP_PX = 8;
const MODEL_PICKER_MARGIN_PX = 12;
const TETHER_INSET_PX = 20;

export interface ModelPickerPlacement {
  readonly top: number;
  readonly left: number;
  /** `null` when the natural height fits on the chosen side. */
  readonly maxHeight: number | null;
  readonly side: "top" | "bottom";
  /** Trigger centre measured from the panel's left edge, clamped inside its chamfers. */
  readonly tetherX: number;
}

/**
 * Viewport-fixed geometry for the top-layer picker: keeps the preferred side unless the other side
 * has more room, caps height to the side it lands on, aligns to the trigger edge and clamps both
 * edges inside the viewport gutter so a pane at the screen edge never pushes it off-screen.
 */
export function placeModelPickerPanel(
  anchor: {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
  },
  viewport: { readonly width: number; readonly height: number },
  content: { readonly width: number; readonly height: number },
  preferred: "top" | "bottom",
  align: "left" | "right",
): ModelPickerPlacement {
  const above = anchor.top - MODEL_PICKER_GAP_PX - MODEL_PICKER_MARGIN_PX;
  const below = viewport.height - anchor.bottom - MODEL_PICKER_GAP_PX - MODEL_PICKER_MARGIN_PX;
  const preferredSpace = preferred === "top" ? above : below;
  const otherSpace = preferred === "top" ? below : above;
  const flip = content.height > preferredSpace && otherSpace > preferredSpace;
  const side = flip ? (preferred === "top" ? "bottom" : "top") : preferred;
  const space = Math.max(0, Math.floor(flip ? otherSpace : preferredSpace));
  const height = Math.min(content.height, space);
  const maxHeight = content.height > space ? space : null;
  const top =
    side === "top"
      ? anchor.top - MODEL_PICKER_GAP_PX - height
      : anchor.bottom + MODEL_PICKER_GAP_PX;

  const width = Math.min(content.width, Math.max(0, viewport.width - MODEL_PICKER_MARGIN_PX * 2));
  const ideal = align === "right" ? anchor.right - width : anchor.left;
  const left = Math.max(
    MODEL_PICKER_MARGIN_PX,
    Math.min(ideal, viewport.width - MODEL_PICKER_MARGIN_PX - width),
  );
  const centre = (anchor.left + anchor.right) / 2 - left;
  const tetherX = Math.max(TETHER_INSET_PX, Math.min(width - TETHER_INSET_PX, centre));
  return { top, left, maxHeight, side, tetherX };
}

export function modelPickerDigit(event: KeyboardEvent): number | null {
  if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || isImeKeyEvent(event))
    return null;
  const match = event.code ? /^Digit([1-9])$/u.exec(event.code) : /^([1-9])$/u.exec(event.key);
  return match ? Number(match[1]) : null;
}
