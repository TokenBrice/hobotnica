import { describe, expect, it, vi } from "vite-plus/test";

import { SessionControl } from "./SessionControl.ts";

describe("SessionControl", () => {
  it("rejects agent work and observations that expired while waking", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const work = vi.fn(async () => {});
      const control = new SessionControl("agent", undefined, async (run) => {
        now.mockReturnValue(100);
        return run();
      });
      await expect(control.agent("agent", work, 100)).rejects.toMatchObject({
        name: "TimeoutError",
      });
      now.mockReturnValue(0);
      await expect(control.observe(work, 100)).rejects.toMatchObject({ name: "TimeoutError" });
      expect(work).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("checks for closure again after waking, including unqueued observations", async () => {
    const wake = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const control = new SessionControl("agent", undefined, async (run, agent) => {
      if (!agent) started.resolve();
      await wake.promise;
      return run();
    });
    const work = vi.fn(async () => {});
    const system = control.system(work);
    await started.promise;
    const observation = control.observe(work);
    const closed = control.close();
    wake.resolve();
    await expect(system).rejects.toMatchObject({ reason: "closed" });
    await expect(observation).rejects.toMatchObject({ reason: "closed" });
    await closed;
    expect(work).not.toHaveBeenCalled();
  });

  it("returns an action result before tracked navigation but drains it before already queued actions", async () => {
    const control = new SessionControl("agent");
    const committed = Promise.withResolvers<void>();
    const events: string[] = [];
    const navigation = control.agent("agent", async () => {
      control.track(committed.promise.then(() => events.push("navigation committed")));
      return "started";
    });
    const next = control.agent("agent", async () => events.push("next action"));
    await expect(navigation).resolves.toBe("started");
    expect(events).toEqual([]);
    committed.resolve();
    await next;
    expect(events).toEqual(["navigation committed", "next action"]);
  });

  it("handles tracked navigation failures without poisoning the next action", async () => {
    const control = new SessionControl("agent");
    const committed = Promise.withResolvers<void>();
    await control.agent("agent", async () => control.track(committed.promise));
    committed.reject(new Error("navigation failed"));
    await expect(control.agent("agent", async () => "resumed")).resolves.toBe("resumed");
  });

  it("closes after running work finishes and never runs queued or new actions", async () => {
    const control = new SessionControl("agent");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const running = control.agent("agent", async () => {
      started.resolve();
      await finish.promise;
      return "finished";
    });
    await started.promise;
    const queued = expect(control.agent("agent", async () => "stale")).rejects.toThrow("closed");
    const closed = control.close();
    await expect(control.agent("agent", async () => "new")).rejects.toThrow("closed");
    finish.resolve();
    await expect(running).resolves.toBe("finished");
    await Promise.all([queued, closed]);
    await control.close();
    expect(control.generation).toBe(1);
  });

  it("only lets the assigned agent act, and any agent on a tab no agent opened", async () => {
    const owned = new SessionControl("agent-a");
    await expect(owned.agent("agent-a", async () => "acted")).resolves.toBe("acted");
    await expect(owned.agent("agent-b", async () => "wrong agent")).rejects.toMatchObject({
      reason: "agentMismatch",
    });
    await expect(owned.observe(async () => "read")).resolves.toBe("read");
    const unclaimed = new SessionControl(null);
    await expect(unclaimed.agent("agent-b", async () => "acted")).resolves.toBe("acted");
  });
});
