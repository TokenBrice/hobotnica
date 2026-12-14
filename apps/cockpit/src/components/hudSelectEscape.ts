/**
 * True when Escape targets an open HudSelect. Capture-phase Escape handlers (the App arbiter and
 * modal-local listeners) run before the trigger and must leave the key to it.
 */
export function hudSelectOwnsEscape(target: EventTarget | null): boolean {
  return (
    target instanceof Element && target.matches('[data-hud-select-trigger][aria-expanded="true"]')
  );
}
