import { expect, vi } from "vite-plus/test";

import { readCockpitSharedListenerCountsForTest } from "./testResetHooks.ts";

/** Fails when sharedClock or elapsedTimer still have active listeners. */
export function assertCockpitListenersCleanForTest(phase = "afterAll"): void {
  const { sharedClock, elapsedTimer } = readCockpitSharedListenerCountsForTest();
  expect(sharedClock, `cockpit-shared test leaked sharedClock listeners into ${phase}`).toBe(0);
  expect(elapsedTimer, `cockpit-shared test leaked elapsedTimer listeners into ${phase}`).toBe(0);
}

/** Fails the current cockpit-shared file when a test leaked cross-file state into afterAll. */
export function assertCockpitSharedStateCleanForTest(): void {
  expect(vi.isFakeTimers(), "cockpit-shared test leaked fake timers into afterAll").toBe(false);
  assertCockpitListenersCleanForTest("afterAll");
}
