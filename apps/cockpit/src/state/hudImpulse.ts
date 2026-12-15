export type HudImpulseTone = "cyan" | "brand" | "success" | "warn" | "fault";
export type HudImpulseKind = "rail" | "flash" | "lock";

interface ImpulseProfile {
  readonly duration: number;
  readonly keyframes: ReadonlyArray<Keyframe>;
}

const IMPULSE_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";

const SWEEP_KEYFRAMES: ReadonlyArray<Keyframe> = [
  { opacity: 0, transform: "scaleX(0.18)" },
  { opacity: 1, transform: "scaleX(1)", offset: 0.28 },
  { opacity: 0, transform: "scaleX(1)" },
];

const SETTLE_KEYFRAMES: ReadonlyArray<Keyframe> = [
  { opacity: 0, transform: "scaleX(0.32)" },
  { opacity: 0.95, transform: "scaleX(1)", offset: 0.24 },
  { opacity: 0, transform: "scaleX(1)" },
];

const FAULT_KEYFRAMES: ReadonlyArray<Keyframe> = [
  { opacity: 0, transform: "scaleX(0.45)" },
  { opacity: 1, transform: "scaleX(1)", offset: 0.2 },
  { opacity: 0.35, transform: "scaleX(1)", offset: 0.48 },
  { opacity: 0.95, transform: "scaleX(1)", offset: 0.68 },
  { opacity: 0, transform: "scaleX(1)" },
];

const FLASH_KEYFRAMES: ReadonlyArray<Keyframe> = [
  { opacity: 0.72, transform: "scale(0.992)" },
  { opacity: 1, transform: "scale(1.003)", offset: 0.36 },
  { opacity: 1, transform: "scale(1)" },
];

const LOCK_KEYFRAMES: ReadonlyArray<Keyframe> = [
  { opacity: 0.68, transform: "scale(1.028)" },
  { opacity: 1, transform: "scale(0.996)", offset: 0.45 },
  { opacity: 1, transform: "scale(1)" },
];

const IMPULSE_PROFILES: Readonly<Record<HudImpulseTone, ImpulseProfile>> = {
  cyan: { duration: 340, keyframes: SWEEP_KEYFRAMES },
  brand: { duration: 340, keyframes: SWEEP_KEYFRAMES },
  success: { duration: 320, keyframes: SETTLE_KEYFRAMES },
  warn: { duration: 360, keyframes: SWEEP_KEYFRAMES },
  fault: { duration: 380, keyframes: FAULT_KEYFRAMES },
};

const KIND_PROFILES: Readonly<Record<Exclude<HudImpulseKind, "rail">, ImpulseProfile>> = {
  flash: { duration: 260, keyframes: FLASH_KEYFRAMES },
  lock: { duration: 240, keyframes: LOCK_KEYFRAMES },
};

const inFlightByElement = new WeakMap<Element, Animation>();

export function prefersReducedMotion(): boolean {
  const matchMedia = globalThis.window?.matchMedia;
  if (typeof matchMedia !== "function") return false;
  return matchMedia("(prefers-reduced-motion: reduce)").matches === true;
}

/**
 * Immediately cancels any in-flight WAAPI HUD impulse on `el` and clears its tone marker.
 */
export function cancelHudImpulse(el: HTMLElement | null | undefined): void {
  if (!el) return;
  const prior = inFlightByElement.get(el);
  inFlightByElement.delete(el);
  delete el.dataset.impulseTone;
  if (prior !== undefined && typeof prior.cancel === "function") {
    prior.cancel();
  }
}

/**
 * Fires a single finite compositor-only WAAPI impulse (`<= 400ms`, `iterations: 1`,
 * `transform`/`opacity` only) in Overdrive HUD when reduced motion is off.
 */
export function triggerHudImpulse(
  el: HTMLElement | null | undefined,
  tone: HudImpulseTone = "cyan",
  kind: HudImpulseKind = "rail",
): Animation | null {
  if (!el) return null;
  if (globalThis.document?.documentElement?.dataset?.hud !== "overdrive") return null;
  if (prefersReducedMotion()) return null;
  if (typeof el.animate !== "function") return null;

  const prior = inFlightByElement.get(el);
  if (prior !== undefined && typeof prior.cancel === "function") {
    prior.cancel();
  }

  el.dataset.impulseTone = tone;
  const profile = kind === "rail" ? IMPULSE_PROFILES[tone] : KIND_PROFILES[kind];
  const animation = el.animate([...profile.keyframes], {
    duration: profile.duration,
    iterations: 1,
    easing: IMPULSE_EASING,
    fill: "none",
  });
  if (!animation) return null;

  inFlightByElement.set(el, animation);
  if (animation.finished && typeof animation.finished.then === "function") {
    void animation.finished.then(
      () => {
        if (inFlightByElement.get(el) === animation) inFlightByElement.delete(el);
      },
      () => {
        if (inFlightByElement.get(el) === animation) inFlightByElement.delete(el);
      },
    );
  }
  return animation;
}
