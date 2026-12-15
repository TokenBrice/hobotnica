import { expect, vi } from "vite-plus/test";

import { readCockpitSharedListenerCountsForTest } from "../testResetHooks.ts";

/** Fails the current cockpit-shared file when a test leaked cross-file state into afterAll. */
export function assertCockpitSharedStateCleanForTest(): void {
  expect(vi.isFakeTimers(), "cockpit-shared test leaked fake timers into afterAll").toBe(false);
  const { sharedClock, elapsedTimer } = readCockpitSharedListenerCountsForTest();
  expect(sharedClock, "cockpit-shared test leaked sharedClock listeners into afterAll").toBe(0);
  expect(elapsedTimer, "cockpit-shared test leaked elapsedTimer listeners into afterAll").toBe(0);
}
