import { expect, vi } from "vite-plus/test";

import { CockpitRpcClient } from "../wire/rpcClient.ts";
import { readCockpitSharedListenerCountsForTest } from "./testResetHooks.ts";

const TRACKED_WINDOW_EVENTS = new Set(["pagehide", "pointermove"]);
const activeWindowListeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
const activeRpcClients = new Set<CockpitRpcClient>();
let rawRemoveWindowListener: Window["removeEventListener"] | null = null;

// Non-owned legacy test files that still call createCockpitStore() directly without .reset().
// Remove each entry once migrated to createTestCockpitStore() from cockpitStoreHarness.ts.
const LEGACY_UNRESET_STORE_TEST_SUFFIXES = [
  "/src/components/CouncilCompare.test.tsx",
  "/src/components/PanelErrorBoundary.test.tsx",
  "/src/components/SettingsModal.test.tsx",
  "/src/state/chunkReloadGuard.test.ts",
  "/src/state/store/draftsSlice.test.ts",
] as const;

function isLegacyUnresetStoreTest(): boolean {
  const testPath = expect.getState().testPath?.replaceAll("\\", "/") ?? "";
  return LEGACY_UNRESET_STORE_TEST_SUFFIXES.some((suffix) => testPath.endsWith(suffix));
}

function listenerKey(type: string, options?: boolean | AddEventListenerOptions): string {
  const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
  return `${type}:${capture ? "1" : "0"}`;
}

function trackedWindowListenerCount(type: string): number {
  return (
    (activeWindowListeners.get(`${type}:0`)?.size ?? 0) +
    (activeWindowListeners.get(`${type}:1`)?.size ?? 0)
  );
}

function drainTrackedWindowListeners(type: string): void {
  for (const capture of [false, true]) {
    const key = `${type}:${capture ? "1" : "0"}`;
    const listeners = activeWindowListeners.get(key);
    if (listeners === undefined) continue;
    for (const listener of listeners) {
      rawRemoveWindowListener?.(type, listener, capture);
    }
    activeWindowListeners.delete(key);
  }
}

function installWindowListenerTracker(): void {
  if (typeof globalThis.window === "undefined") return;
  const win = globalThis.window;
  const originalAdd = win.addEventListener.bind(win);
  const originalRemove = win.removeEventListener.bind(win);
  rawRemoveWindowListener = originalRemove;

  win.addEventListener = function trackedAddEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (listener === null) return;
    if (TRACKED_WINDOW_EVENTS.has(type)) {
      const key = listenerKey(type, options);
      let set = activeWindowListeners.get(key);
      if (set === undefined) {
        set = new Set();
        activeWindowListeners.set(key, set);
      }
      set.add(listener);
    }
    originalAdd(type, listener, options);
  } as typeof win.addEventListener;

  win.removeEventListener = function trackedRemoveEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    if (listener === null) return;
    if (TRACKED_WINDOW_EVENTS.has(type)) {
      const key = listenerKey(type, options);
      const set = activeWindowListeners.get(key);
      set?.delete(listener);
      if (set !== undefined && set.size === 0) {
        activeWindowListeners.delete(key);
      }
    }
    originalRemove(type, listener, options);
  } as typeof win.removeEventListener;
}

function hasLiveRpcClientTimers(client: CockpitRpcClient): boolean {
  const internal = client as unknown as {
    readonly pingTimer?: unknown;
    readonly watchdogTimer?: unknown;
    readonly reconnectTimer?: unknown;
    readonly pendingUnary?: ReadonlyMap<string, { readonly timer?: unknown }>;
    readonly connectionWaiters?: ReadonlySet<{ readonly timer?: unknown }>;
  };
  if (
    (internal.pingTimer !== null && internal.pingTimer !== undefined) ||
    (internal.watchdogTimer !== null && internal.watchdogTimer !== undefined) ||
    (internal.reconnectTimer !== null && internal.reconnectTimer !== undefined)
  ) {
    return true;
  }
  if (internal.pendingUnary !== undefined) {
    for (const entry of internal.pendingUnary.values()) {
      if (entry.timer !== null && entry.timer !== undefined) return true;
    }
  }
  if (internal.connectionWaiters !== undefined) {
    for (const waiter of internal.connectionWaiters) {
      if (waiter.timer !== null && waiter.timer !== undefined) return true;
    }
  }
  return false;
}

function installRpcClientTracker(): void {
  const proto = CockpitRpcClient.prototype;
  const originalConnect = proto.connect;
  const originalClose = proto.close;

  proto.connect = function trackedConnect(this: CockpitRpcClient): void {
    activeRpcClients.add(this);
    originalConnect.call(this);
  };

  proto.close = function trackedClose(this: CockpitRpcClient): void {
    try {
      originalClose.call(this);
    } finally {
      activeRpcClients.delete(this);
    }
  };
}

installWindowListenerTracker();
installRpcClientTracker();

export function readCockpitLeakCountsForTest(): {
  readonly sharedClock: number;
  readonly elapsedTimer: number;
  readonly pagehide: number;
  readonly pointermove: number;
  readonly liveRpcClientTimers: number;
} {
  const { sharedClock, elapsedTimer } = readCockpitSharedListenerCountsForTest();
  let liveRpcClientTimers = 0;
  for (const client of activeRpcClients) {
    if (hasLiveRpcClientTimers(client)) {
      liveRpcClientTimers += 1;
    }
  }
  return {
    sharedClock,
    elapsedTimer,
    pagehide: trackedWindowListenerCount("pagehide"),
    pointermove: trackedWindowListenerCount("pointermove"),
    liveRpcClientTimers,
  };
}

/** Fails when sharedClock, elapsedTimer, or tracked pointermove listeners still have active entries. */
export function assertCockpitListenersCleanForTest(phase = "afterAll"): void {
  const counts = readCockpitLeakCountsForTest();
  expect(counts.sharedClock, `cockpit-shared test leaked sharedClock listeners into ${phase}`).toBe(
    0,
  );
  expect(
    counts.elapsedTimer,
    `cockpit-shared test leaked elapsedTimer listeners into ${phase}`,
  ).toBe(0);
  expect(
    counts.pointermove,
    `cockpit-shared test leaked window pointermove listeners into ${phase}`,
  ).toBe(0);
}

/** Fails the current cockpit-shared file when a test leaked cross-file state into afterAll. */
export function assertCockpitSharedStateCleanForTest(): void {
  expect(vi.isFakeTimers(), "cockpit-shared test leaked fake timers into afterAll").toBe(false);
  assertCockpitListenersCleanForTest("afterAll");
  const counts = readCockpitLeakCountsForTest();
  if (isLegacyUnresetStoreTest()) {
    drainTrackedWindowListeners("pagehide");
  } else {
    expect(
      counts.pagehide,
      "cockpit-shared test leaked window pagehide listeners into afterAll",
    ).toBe(0);
  }
  expect(
    counts.liveRpcClientTimers,
    "cockpit-shared test leaked live CockpitRpcClient timers into afterAll",
  ).toBe(0);
}
