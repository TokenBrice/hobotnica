import { useCallback, useMemo, useSyncExternalStore, type RefObject } from "react";

import { readIsHalfTileViewport, readViewportWidth } from "./workspaceLayout.ts";

export interface ElementSize {
  readonly width: number;
  readonly height: number;
}

export const ZERO_ELEMENT_SIZE: ElementSize = { width: 0, height: 0 };

const windowResizeListeners = new Set<() => void>();
let windowResizeAttached = false;

function handleWindowResize(): void {
  for (const listener of windowResizeListeners) {
    listener();
  }
}

export function subscribeWindowResize(listener: () => void): () => void {
  if (typeof globalThis.window === "undefined") return () => undefined;
  windowResizeListeners.add(listener);
  if (!windowResizeAttached) {
    globalThis.window.addEventListener("resize", handleWindowResize);
    windowResizeAttached = true;
  }
  return () => {
    windowResizeListeners.delete(listener);
    if (windowResizeListeners.size === 0 && windowResizeAttached) {
      globalThis.window?.removeEventListener("resize", handleWindowResize);
      windowResizeAttached = false;
    }
  };
}

export function useViewportWidth(): number {
  return useSyncExternalStore(subscribeWindowResize, readViewportWidth, readViewportWidth);
}

export function useIsHalfTileViewport(enabled = true): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      enabled ? subscribeWindowResize(onStoreChange) : () => undefined,
    [enabled],
  );
  return useSyncExternalStore(subscribe, readIsHalfTileViewport, readIsHalfTileViewport);
}

export interface UseElementSizeOptions {
  readonly enabled?: boolean;
  /** `"client"` reads rounded `clientWidth`/`clientHeight`; `"rect"` reads `ResizeObserverEntry.contentRect` or `getBoundingClientRect()`. */
  readonly measurement?: "client" | "rect";
  readonly observeWindowResize?: boolean;
}

function createElementSizeStore() {
  const latest: { current: ElementSize } = { current: ZERO_ELEMENT_SIZE };
  return {
    latest,
    set(next: ElementSize): boolean {
      if (latest.current.width === next.width && latest.current.height === next.height) {
        return false;
      }
      latest.current = next;
      return true;
    },
    getSnapshot: () => latest.current,
  };
}

export function useElementSizeWithRef(
  ref: RefObject<HTMLElement | null>,
  options: UseElementSizeOptions = {},
): readonly [ElementSize, { readonly current: ElementSize }] {
  const { enabled = true, measurement = "client", observeWindowResize = false } = options;
  const store = useMemo(() => createElementSizeStore(), []);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) return () => undefined;
      const el = ref.current;
      if (el === null) return () => undefined;

      const publish = (width: number, height: number) => {
        if (measurement === "client") {
          const w = Math.round(width);
          const h = Math.round(height);
          if (w === 0 || h === 0) return;
          if (store.set({ width: w, height: h })) onStoreChange();
          return;
        }
        if (width <= 0) return;
        const nextHeight = Math.max(0, height);
        if (store.set({ width, height: nextHeight })) onStoreChange();
      };

      const measureFromDom = () => {
        const node = ref.current;
        if (node === null) return;
        if (measurement === "client") {
          publish(node.clientWidth, node.clientHeight);
        } else {
          const rect = node.getBoundingClientRect();
          publish(rect.width, rect.height);
        }
      };

      measureFromDom();

      const unsubWindow = observeWindowResize ? subscribeWindowResize(measureFromDom) : null;
      let observer: ResizeObserver | null = null;
      if (typeof globalThis.ResizeObserver !== "undefined") {
        observer = new globalThis.ResizeObserver((entries) => {
          if (measurement === "rect") {
            const rect = entries[0]?.contentRect;
            if (rect !== undefined) {
              publish(rect.width, rect.height);
              return;
            }
          }
          measureFromDom();
        });
        observer.observe(el);
      }

      return () => {
        unsubWindow?.();
        observer?.disconnect();
      };
    },
    [enabled, measurement, observeWindowResize, ref, store],
  );

  const size = useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot);
  return [size, store.latest];
}

export function useElementSize(
  ref: RefObject<HTMLElement | null>,
  options?: UseElementSizeOptions,
): ElementSize {
  return useElementSizeWithRef(ref, options)[0];
}

export interface UseObservedMeasurementOptions<T> {
  readonly enabled?: boolean;
  readonly resetKey?: string | number | boolean | null | undefined;
  readonly initialValue: T;
  readonly measure: () => T | undefined;
  readonly equals: (left: T, right: T) => boolean;
  readonly targets?: () => ReadonlyArray<Element | null | undefined>;
  readonly observeWindowResize?: boolean;
}

function createMeasurementStore<T>(
  initialValue: T,
  resetKey: string | number | boolean | null | undefined,
) {
  let current = initialValue;
  return {
    resetKey,
    update(next: T | undefined, equals: (left: T, right: T) => boolean): boolean {
      if (next === undefined || equals(current, next)) return false;
      current = next;
      return true;
    },
    getSnapshot: () => current,
  };
}

/**
 * Observes DOM measurements via `ResizeObserver` and optional `window.resize` under
 * `useSyncExternalStore` so components never mirror layout metrics through state-sync effects.
 */
export function useObservedMeasurement<T>(options: UseObservedMeasurementOptions<T>): T {
  const {
    enabled = true,
    resetKey,
    initialValue,
    measure,
    equals,
    targets,
    observeWindowResize = false,
  } = options;
  const store = useMemo(
    () => createMeasurementStore(initialValue, resetKey),
    [initialValue, resetKey],
  );

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) return () => undefined;
      const sync = () => {
        if (store.update(measure(), equals)) onStoreChange();
      };
      sync();
      const unsubWindow = observeWindowResize ? subscribeWindowResize(sync) : null;
      let observer: ResizeObserver | null = null;
      if (typeof globalThis.ResizeObserver !== "undefined" && targets !== undefined) {
        const elements = targets().filter((el): el is Element => el !== null && el !== undefined);
        if (elements.length > 0) {
          observer = new globalThis.ResizeObserver(sync);
          for (const el of elements) {
            observer.observe(el);
          }
        }
      }
      return () => {
        unsubWindow?.();
        observer?.disconnect();
      };
    },
    [enabled, equals, measure, observeWindowResize, store, targets],
  );

  return useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot);
}
