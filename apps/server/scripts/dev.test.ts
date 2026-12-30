import * as NodeEvents from "node:events";

import { describe, expect, it } from "@effect/vitest";

import { createDevSupervisor, shouldTriggerDevRestart, type DevChildProcess } from "./dev.ts";

class FakeChild extends NodeEvents.EventEmitter implements DevChildProcess {
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    return true;
  }
}

function createFakeClock() {
  let currentTime = 1_000;
  let nextId = 1;
  const timers = new Map<number, { readonly dueAt: number; readonly callback: () => void }>();

  return {
    now: () => currentTime,
    setTimeout: (callback: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { dueAt: currentTime + ms, callback });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (handle: ReturnType<typeof setTimeout> | undefined) => {
      if (handle !== undefined) timers.delete(handle as unknown as number);
    },
    advanceBy(ms: number) {
      currentTime += ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, entry]) => entry.dueAt <= currentTime)
          .toSorted((left, right) => left[1].dueAt - right[1].dueAt);
        const next = due[0];
        if (next === undefined) break;
        timers.delete(next[0]);
        next[1].callback();
      }
    },
    get pendingCount() {
      return timers.size;
    },
  };
}

describe("apps/server/scripts/dev", () => {
  it("ignores test, spec, fixture, and testkit paths while allowing source edits", () => {
    expect(shouldTriggerDevRestart("/repo/apps/server/src/bin.ts")).toBe(true);
    expect(shouldTriggerDevRestart("/repo/packages/shared/src/shell.ts")).toBe(true);
    expect(shouldTriggerDevRestart("/repo/apps/server/package.json")).toBe(true);

    for (const ignored of [
      "/repo/apps/server/src/server.test.ts",
      "/repo/apps/server/src/server.spec.tsx",
      "/repo/apps/server/src/orchestration-v2/testkit/OrchestratorScenario.ts",
      "/repo/apps/server/src/testUtils/layers.ts",
      "/repo/apps/server/src/__fixtures__/sample.json",
      "/repo/packages/shared/src/testFixtures/data.ts",
    ]) {
      expect(shouldTriggerDevRestart(ignored), ignored).toBe(false);
    }
  });

  it("recovers from a failed spawn (error -> close without exit) on the next edit", () => {
    const clock = createFakeClock();
    const children: Array<FakeChild> = [];
    const errors: Array<unknown> = [];
    const supervisor = createDevSupervisor({
      serverDir: "/repo/apps/server",
      entry: "src/bin.ts",
      spawn: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
      isWrittenSinceStart: () => true,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      log: () => {},
      error: (err) => errors.push(err),
    });

    supervisor.start();
    expect(children).toHaveLength(1);
    const first = children[0]!;
    first.emit("error", new Error("ENOENT"));
    first.emit("close", null, null);
    expect(errors).toHaveLength(1);
    expect(supervisor.activeChild).toBeUndefined();
    expect(supervisor.isRestartPending).toBe(false);

    // Editing a test file must NOT respawn.
    supervisor.onChange("/repo/apps/server/src/bin.test.ts");
    clock.advanceBy(250);
    expect(children).toHaveLength(1);

    // Editing a production source file respawns cleanly.
    supervisor.onChange("/repo/apps/server/src/bin.ts");
    clock.advanceBy(250);
    expect(children).toHaveLength(2);
    expect(supervisor.activeChild).toBe(children[1]);
  });

  it("escalates SIGTERM to SIGKILL when a child ignores shutdown and clears timer on close", () => {
    const clock = createFakeClock();
    const children: Array<FakeChild> = [];
    const supervisor = createDevSupervisor({
      serverDir: "/repo/apps/server",
      entry: "src/bin.ts",
      killGraceMs: 3_000,
      spawn: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
      isWrittenSinceStart: () => true,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      log: () => {},
      error: () => {},
    });

    supervisor.start();
    const first = children[0]!;
    supervisor.onChange("/repo/apps/server/src/http.ts");
    clock.advanceBy(200);
    expect(first.signals).toEqual(["SIGTERM"]);
    expect(supervisor.isRestartPending).toBe(true);

    // Before grace expires, no SIGKILL yet.
    clock.advanceBy(2_999);
    expect(first.signals).toEqual(["SIGTERM"]);

    // At grace expiry, SIGKILL is sent.
    clock.advanceBy(1);
    expect(first.signals).toEqual(["SIGTERM", "SIGKILL"]);

    // Closing the killed child spawns the replacement and leaves zero pending timers.
    first.emit("close", null, "SIGKILL");
    expect(children).toHaveLength(2);
    expect(supervisor.activeChild).toBe(children[1]);
    expect(supervisor.isRestartPending).toBe(false);
    expect(clock.pendingCount).toBe(0);
  });

  it("preserves edits arriving while restartPending and re-checks them after respawn", () => {
    const clock = createFakeClock();
    const children: Array<FakeChild> = [];
    const writtenAt = new Map<string, number>();
    const supervisor = createDevSupervisor({
      serverDir: "/repo/apps/server",
      entry: "src/bin.ts",
      spawn: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
      isWrittenSinceStart: (filePath, startedAt) => (writtenAt.get(filePath) ?? 0) >= startedAt,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      log: () => {},
      error: () => {},
    });

    supervisor.start();
    const first = children[0]!;

    // First edit begins shutdown.
    writtenAt.set("/repo/apps/server/src/a.ts", clock.now() + 10);
    supervisor.onChange("/repo/apps/server/src/a.ts");
    clock.advanceBy(200);
    expect(first.signals).toEqual(["SIGTERM"]);
    expect(supervisor.isRestartPending).toBe(true);

    // Second edit arrives while restartPending is active.
    writtenAt.set("/repo/apps/server/src/b.ts", clock.now() + 500);
    supervisor.onChange("/repo/apps/server/src/b.ts");

    // First child exits -> second child starts and re-schedules check for b.ts.
    first.emit("close", 0, null);
    expect(children).toHaveLength(2);
    const second = children[1]!;

    clock.advanceBy(200);
    expect(second.signals).toEqual(["SIGTERM"]);
    second.emit("close", 0, null);
    expect(children).toHaveLength(3);
  });
});
