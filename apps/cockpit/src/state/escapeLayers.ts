import { hudSelectOwnsEscape } from "../components/hudSelectEscape.ts";
import { isImeKeyEvent } from "./cockpitHelpers.ts";

/** Returns false to leave Escape to the layer beneath. */
type EscapeLayer = () => boolean | void;

const layers: EscapeLayer[] = [];

/** A fresh, unclaimed, unmodified Escape press that belongs to neither an IME composition nor an open HudSelect. */
export function isUnclaimedEscape(event: KeyboardEvent): boolean {
  return (
    event.key === "Escape" &&
    !event.repeat &&
    !event.defaultPrevented &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !isImeKeyEvent(event) &&
    !hudSelectOwnsEscape(event.target)
  );
}

/** Closes only the most recently opened popover. The App arbiter calls this beneath its modals. */
export function dismissTopEscapeLayer(): boolean {
  return layers.toReversed().some((dismiss) => dismiss() !== false);
}

// Serves popovers mounted without App, whose earlier capture listener otherwise claims the key first.
function handleKeyDown(event: KeyboardEvent): void {
  if (!isUnclaimedEscape(event) || !dismissTopEscapeLayer()) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

/** Registers an open popover as the topmost Escape layer until the returned cleanup runs. */
export function pushEscapeLayer(dismiss: EscapeLayer): () => void {
  if (layers.length === 0) globalThis.window?.addEventListener("keydown", handleKeyDown, true);
  layers.push(dismiss);
  return () => {
    const index = layers.lastIndexOf(dismiss);
    if (index !== -1) layers.splice(index, 1);
    if (layers.length === 0) globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
  };
}
