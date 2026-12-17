import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type RefObject,
} from "react";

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

export function resetElementSizeListenersForTest(): void {
  windowResizeListeners.clear();
  if (windowResizeAttached) {
    globalThis.window?.removeEventListener("resize", handleWindowResize);
    windowResizeAttached = false;
  }
}

function readPixelRatio() {
  return globalThis.devicePixelRatio ?? 1;
}

function subscribePixelRatio(notify: () => void) {
  let query: MediaQueryList | undefined;
  const watch = () => {
    query?.removeEventListener("change", changed);
    query = globalThis.matchMedia?.(`(resolution: ${readPixelRatio()}dppx)`);
    query?.addEventListener("change", changed);
  };
  const changed = () => {
    watch();
    notify();
  };
  watch();
  return () => query?.removeEventListener("change", changed);
}

export function useDevicePixelRatio() {
  return useSyncExternalStore(subscribePixelRatio, readPixelRatio, () => 1);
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

interface ElementSizeConfig {
  readonly enabled: boolean;
  readonly measurement: "client" | "rect";
  readonly observeWindowResize: boolean;
}

function createElementSizeStore() {
  const latest: { current: ElementSize } = { current: ZERO_ELEMENT_SIZE };
  let listener: (() => void) | null = null;
  let observedElement: HTMLElement | null = null;
  let activeConfig: ElementSizeConfig | null = null;
  let observer: ResizeObserver | null = null;
  let unsubWindow: (() => void) | null = null;

  const set = (next: ElementSize): boolean => {
    if (latest.current.width === next.width && latest.current.height === next.height) {
      return false;
    }
    latest.current = next;
    return true;
  };

  const detach = () => {
    unsubWindow?.();
    unsubWindow = null;
    observer?.disconnect();
    observer = null;
    observedElement = null;
    activeConfig = null;
  };

  const attach = (element: HTMLElement | null, config: ElementSizeConfig) => {
    if (!config.enabled || element === null || listener === null) {
      detach();
      return;
    }
    if (
      observedElement === element &&
      activeConfig !== null &&
      activeConfig.measurement === config.measurement &&
      activeConfig.observeWindowResize === config.observeWindowResize
    ) {
      return;
    }
    detach();
    observedElement = element;
    activeConfig = config;

    const publish = (width: number, height: number) => {
      if (config.measurement === "client") {
        const w = Math.round(width);
        const h = Math.round(height);
        if (w === 0 || h === 0) return;
        if (set({ width: w, height: h })) listener?.();
        return;
      }
      if (width <= 0) return;
      const nextHeight = Math.max(0, height);
      if (set({ width, height: nextHeight })) listener?.();
    };

    const measureFromDom = () => {
      if (observedElement === null) return;
      if (config.measurement === "client") {
        publish(observedElement.clientWidth, observedElement.clientHeight);
      } else {
        const rect = observedElement.getBoundingClientRect();
        publish(rect.width, rect.height);
      }
    };

    measureFromDom();

    if (config.observeWindowResize) {
      unsubWindow = subscribeWindowResize(measureFromDom);
    }
    if (typeof globalThis.ResizeObserver !== "undefined") {
      observer = new globalThis.ResizeObserver((entries) => {
        if (config.measurement === "rect") {
          const rect = entries[0]?.contentRect;
          if (rect !== undefined) {
            publish(rect.width, rect.height);
            return;
          }
        }
        measureFromDom();
      });
      observer.observe(element);
    }
  };

  return {
    latest,
    subscribe(onStoreChange: () => void, element: HTMLElement | null, config: ElementSizeConfig) {
      listener = onStoreChange;
      attach(element, config);
      return () => {
        listener = null;
        detach();
      };
    },
    sync(element: HTMLElement | null, config: ElementSizeConfig) {
      attach(element, config);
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
    (onStoreChange: () => void) =>
      store.subscribe(onStoreChange, ref.current, { enabled, measurement, observeWindowResize }),
    [enabled, measurement, observeWindowResize, ref, store],
  );

  const size = useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps ResizeObserver and window resize listeners attached when ref.current mounts or swaps after initial subscribe
  useEffect(() => {
    store.sync(ref.current, { enabled, measurement, observeWindowResize });
  });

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

const UNSET_MEASUREMENT = Symbol("unset-measurement");

interface MeasurementCallbacks<T> {
  readonly initialValue: T;
  readonly measure: () => T | undefined;
  readonly equals: (left: T, right: T) => boolean;
  readonly targets?: (() => ReadonlyArray<Element | null | undefined>) | undefined;
}

function sameElementList(left: ReadonlyArray<Element>, right: ReadonlyArray<Element>): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function resolveTargets(
  targets?: () => ReadonlyArray<Element | null | undefined>,
): ReadonlyArray<Element> {
  if (targets === undefined) return [];
  return targets().filter((el): el is Element => el !== null && el !== undefined);
}

function createMeasurementStore<T>(resetKey: string | number | boolean | null | undefined) {
  let current: T | typeof UNSET_MEASUREMENT = UNSET_MEASUREMENT;
  let listener: (() => void) | null = null;
  let readCallbacks: (() => MeasurementCallbacks<T>) | null = null;
  let observer: ResizeObserver | null = null;
  let observedElements: ReadonlyArray<Element> = [];
  let unsubWindow: (() => void) | null = null;

  const update = (
    next: T | undefined,
    initialValue: T,
    equals: (left: T, right: T) => boolean,
  ): boolean => {
    if (next === undefined) return false;
    const baseline = current === UNSET_MEASUREMENT ? initialValue : current;
    if (equals(baseline, next)) return false;
    current = next;
    return true;
  };

  const sync = () => {
    if (readCallbacks === null || listener === null) return;
    const { initialValue, measure, equals } = readCallbacks();
    if (update(measure(), initialValue, equals)) listener();
  };

  const attachTargets = (elements: ReadonlyArray<Element>) => {
    observer?.disconnect();
    observer = null;
    observedElements = elements;
    if (typeof globalThis.ResizeObserver !== "undefined" && elements.length > 0) {
      observer = new globalThis.ResizeObserver(sync);
      for (const el of elements) {
        observer.observe(el);
      }
    }
  };

  const detach = () => {
    unsubWindow?.();
    unsubWindow = null;
    observer?.disconnect();
    observer = null;
    observedElements = [];
  };

  return {
    resetKey,
    subscribe(
      onStoreChange: () => void,
      options: {
        readonly observeWindowResize: boolean;
        readonly readCallbacks: () => MeasurementCallbacks<T>;
      },
    ) {
      listener = onStoreChange;
      readCallbacks = options.readCallbacks;
      sync();
      if (options.observeWindowResize) {
        unsubWindow = subscribeWindowResize(sync);
      }
      attachTargets(resolveTargets(readCallbacks().targets));
      return () => {
        listener = null;
        readCallbacks = null;
        detach();
      };
    },
    syncTargets() {
      if (listener === null || readCallbacks === null) return;
      const nextElements = resolveTargets(readCallbacks().targets);
      if (sameElementList(observedElements, nextElements)) return;
      attachTargets(nextElements);
      sync();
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
  const callbacksRef = useRef<MeasurementCallbacks<T>>({ initialValue, measure, equals, targets });
  // Store resets only on `resetKey` so inline `initialValue` literals never recreate the store.
  const store = useMemo(() => createMeasurementStore<T>(resetKey), [resetKey]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps latest measurement callbacks and ResizeObserver targets aligned with mounted DOM nodes
  useEffect(() => {
    callbacksRef.current = { initialValue, measure, equals, targets };
    if (enabled) {
      store.syncTargets();
    }
  });

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) return () => undefined;
      return store.subscribe(onStoreChange, {
        observeWindowResize,
        readCallbacks: () => callbacksRef.current,
      });
    },
    [enabled, observeWindowResize, store],
  );

  const measured = useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot);
  return measured === UNSET_MEASUREMENT ? initialValue : measured;
}
