import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  cancelHudImpulse,
  prefersReducedMotion,
  triggerHudImpulse,
  type HudImpulseTone,
} from "./hudImpulse.ts";

function stubMatchMedia(reduced: boolean) {
  const original = window.matchMedia;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: reduced && query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  return () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: original,
    });
  };
}

function makeFakeAnimation() {
  const deferred = Promise.withResolvers<Animation>();
  const anim = {
    cancel: vi.fn(),
    finished: deferred.promise,
  } as unknown as Animation;
  return { anim, deferred };
}

describe("hudImpulse", () => {
  afterEach(() => {
    delete document.documentElement.dataset.hud;
    vi.restoreAllMocks();
  });

  it("skips impulses in stealth, tactical, or unset HUD modes", () => {
    const restore = stubMatchMedia(false);
    try {
      const el = document.createElement("span");
      const animate = vi.fn();
      el.animate = animate;

      expect(triggerHudImpulse(el, "cyan")).toBeNull();
      document.documentElement.dataset.hud = "stealth";
      expect(triggerHudImpulse(el, "fault")).toBeNull();
      document.documentElement.dataset.hud = "tactical";
      expect(triggerHudImpulse(el, "success")).toBeNull();
      expect(animate).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("skips impulses when prefers-reduced-motion: reduce is active", () => {
    const restore = stubMatchMedia(true);
    try {
      document.documentElement.dataset.hud = "overdrive";
      expect(prefersReducedMotion()).toBe(true);

      const el = document.createElement("span");
      const animate = vi.fn();
      el.animate = animate;

      expect(triggerHudImpulse(el, "cyan")).toBeNull();
      expect(animate).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("skips gracefully when element is null or Element.animate is unavailable", () => {
    const restore = stubMatchMedia(false);
    try {
      document.documentElement.dataset.hud = "overdrive";
      expect(triggerHudImpulse(null, "cyan")).toBeNull();
      expect(triggerHudImpulse(undefined, "fault")).toBeNull();

      const el = document.createElement("span");
      Object.defineProperty(el, "animate", { configurable: true, value: undefined });
      expect(triggerHudImpulse(el, "cyan")).toBeNull();
    } finally {
      restore();
    }
  });

  it("runs a single finite compositor-only WAAPI impulse in overdrive and cancels prior in-flight impulses", () => {
    const restore = stubMatchMedia(false);
    try {
      document.documentElement.dataset.hud = "overdrive";
      const el = document.createElement("span");
      const first = makeFakeAnimation();
      const second = makeFakeAnimation();
      const animate = vi
        .fn<HTMLElement["animate"]>()
        .mockReturnValueOnce(first.anim)
        .mockReturnValueOnce(second.anim);
      el.animate = animate;

      const anim1 = triggerHudImpulse(el, "cyan");
      expect(anim1).toBe(first.anim);
      expect(el.dataset.impulseTone).toBe("cyan");
      expect(animate).toHaveBeenCalledTimes(1);

      const [keyframes1, options1] = animate.mock.calls[0]!;
      expect(Array.isArray(keyframes1)).toBe(true);
      const frames = keyframes1 as ReadonlyArray<Keyframe>;
      for (const frame of frames) {
        const keys = Object.keys(frame).filter((key) => key !== "offset");
        expect(keys.every((key) => key === "opacity" || key === "transform")).toBe(true);
      }
      const opts = options1 as KeyframeAnimationOptions;
      expect(opts.iterations).toBe(1);
      expect(opts.duration).toBeGreaterThanOrEqual(320);
      expect(opts.duration).toBeLessThanOrEqual(380);
      expect(opts.easing).toBe("cubic-bezier(0.16, 1, 0.3, 1)");
      expect(opts.fill).toBe("none");

      const anim2 = triggerHudImpulse(el, "fault");
      expect(first.anim.cancel).toHaveBeenCalledTimes(1);
      expect(anim2).toBe(second.anim);
      expect(el.dataset.impulseTone).toBe("fault");
    } finally {
      restore();
    }
  });

  it.each<HudImpulseTone>(["cyan", "brand", "success", "warn", "fault"])(
    "enforces <= 400ms finite compositor-only profile for tone %s",
    (tone) => {
      const restore = stubMatchMedia(false);
      try {
        document.documentElement.dataset.hud = "overdrive";
        const el = document.createElement("span");
        const fake = makeFakeAnimation();
        const animate = vi.fn<HTMLElement["animate"]>().mockReturnValue(fake.anim);
        el.animate = animate;

        triggerHudImpulse(el, tone);
        expect(animate).toHaveBeenCalledTimes(1);
        const [frames, opts] = animate.mock.calls[0]!;
        const options = opts as KeyframeAnimationOptions;
        expect(options.iterations).toBe(1);
        expect(Number(options.duration)).toBeGreaterThanOrEqual(320);
        expect(Number(options.duration)).toBeLessThanOrEqual(380);
        for (const frame of frames as ReadonlyArray<Keyframe>) {
          for (const prop of Object.keys(frame)) {
            expect(["opacity", "transform", "offset"]).toContain(prop);
          }
        }
      } finally {
        restore();
      }
    },
  );

  it("cancels an in-flight impulse immediately via cancelHudImpulse and clears tone state", () => {
    const restore = stubMatchMedia(false);
    try {
      document.documentElement.dataset.hud = "overdrive";
      const el = document.createElement("span");
      const fake = makeFakeAnimation();
      el.animate = vi.fn<HTMLElement["animate"]>().mockReturnValue(fake.anim);

      expect(triggerHudImpulse(el, "fault")).toBe(fake.anim);
      expect(el.dataset.impulseTone).toBe("fault");

      cancelHudImpulse(el);
      expect(fake.anim.cancel).toHaveBeenCalledTimes(1);
      expect(el.dataset.impulseTone).toBeUndefined();

      // Repeated cancellation or null/undefined inputs are safe no-ops.
      cancelHudImpulse(el);
      cancelHudImpulse(null);
      cancelHudImpulse(undefined);
      expect(fake.anim.cancel).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it.each(["flash", "lock"] as const)(
    "supports finite compositor-only %s impulse kind in Overdrive",
    (kind) => {
      const restore = stubMatchMedia(false);
      try {
        document.documentElement.dataset.hud = "overdrive";
        const el = document.createElement("div");
        const fake = makeFakeAnimation();
        const animate = vi.fn<HTMLElement["animate"]>().mockReturnValue(fake.anim);
        el.animate = animate;

        expect(triggerHudImpulse(el, "cyan", kind)).toBe(fake.anim);
        expect(animate).toHaveBeenCalledTimes(1);
        const [frames, opts] = animate.mock.calls[0]!;
        const options = opts as KeyframeAnimationOptions;
        expect(options.iterations).toBe(1);
        expect(Number(options.duration)).toBeLessThanOrEqual(400);
        for (const frame of frames as ReadonlyArray<Keyframe>) {
          for (const prop of Object.keys(frame)) {
            expect(["opacity", "transform", "offset"]).toContain(prop);
          }
        }
      } finally {
        restore();
      }
    },
  );
});
