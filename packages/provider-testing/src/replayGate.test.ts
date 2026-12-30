import { describe, expect, it } from "vite-plus/test";

import { makeProviderReplayGate } from "./replayGate.ts";

describe("makeProviderReplayGate", () => {
  it("rejects previously released labels after fail without marking them reached", async () => {
    const gate = makeProviderReplayGate(["sent", "other"]);
    expect(gate.release("sent")).toBe(true);
    expect(gate.release("sent")).toBe(false);

    const failure = new Error("adapter failed");
    gate.fail(failure);

    const results = await Promise.allSettled([
      gate.beforeEmit("sent"),
      gate.beforeEmit("other"),
      gate.beforeEmit(undefined),
      gate.beforeEmit("unregistered"),
      gate.waitForReached("sent"),
      gate.waitForReached("other"),
      gate.waitForFinishArmed(0),
    ]);

    expect(results).toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    expect(gate.hasReached("sent")).toBe(false);
    expect(gate.hasReached("other")).toBe(false);
  });

  it("rejects pending beforeEmit, waitForReached, and waitForFinishArmed waits on fail", async () => {
    const gate = makeProviderReplayGate(["first", "second", "third"]);
    const controller = new AbortController();

    const emitPending = gate.beforeEmit("first");
    const emitWithSignalPending = gate.beforeEmit("second", controller.signal);
    const reachedPending = gate.waitForReached("third");
    const finishPending = gate.waitForFinishArmed(0);

    expect(gate.hasReached("first")).toBe(true);
    expect(gate.hasReached("second")).toBe(true);
    expect(gate.hasReached("third")).toBe(false);

    const failure = new Error("boom");
    gate.fail(failure);

    const results = await Promise.allSettled([
      emitPending,
      emitWithSignalPending,
      reachedPending,
      finishPending,
      gate.waitForReached("first"),
    ]);

    expect(results).toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    expect(gate.hasReached("third")).toBe(false);
  });

  it("handles duplicate and unregistered labels", async () => {
    expect(() => makeProviderReplayGate(["dup", "dup"])).toThrow(
      "Duplicate provider replay gate label dup.",
    );

    const emptyGate = makeProviderReplayGate([]);
    await expect(emptyGate.waitForReached("missing")).rejects.toThrow(
      "Unregistered provider replay gate label missing (registered: none).",
    );

    const gate = makeProviderReplayGate(["sent"]);
    await expect(gate.beforeEmit(undefined)).resolves.toBeUndefined();
    await expect(gate.beforeEmit("missing")).resolves.toBeUndefined();
    expect(gate.hasReached("missing")).toBe(false);
    expect(gate.release("missing")).toBe(false);
    await expect(gate.waitForReached("missing")).rejects.toThrow(
      "Unregistered provider replay gate label missing (registered: sent).",
    );
  });

  it("keeps the first failure across repeated fail calls including undefined", async () => {
    const gate = makeProviderReplayGate(["sent", "other"]);
    gate.release("sent");
    const pending = gate.beforeEmit("other");

    const first = new Error("first failure");
    const second = new Error("second failure");
    gate.fail(first);
    gate.fail(second);

    await expect(pending).rejects.toBe(first);
    await expect(gate.beforeEmit("sent")).rejects.toBe(first);
    await expect(gate.waitForReached("sent")).rejects.toBe(first);
    await expect(gate.waitForFinishArmed(0)).rejects.toBe(first);

    // An explicit boolean sentinel ensures an undefined first failure still wins.
    const undefinedFailureGate = makeProviderReplayGate(["sent"]);
    undefinedFailureGate.release("sent");
    undefinedFailureGate.fail(undefined);
    undefinedFailureGate.fail("second");
    const settled = await Promise.allSettled([undefinedFailureGate.beforeEmit("sent")]);
    expect(settled).toEqual([{ status: "rejected", reason: undefined }]);
  });

  it("coordinates release, releaseAll, abort signals, and finishArmed waits", async () => {
    const gate = makeProviderReplayGate(["a", "b", "c", "d"]);

    const reachedA = gate.waitForReached("a");
    let releasedA = false;
    const waitA = gate.beforeEmit("a").then(() => {
      releasedA = true;
    });
    expect(await reachedA).toBe(true);
    expect(gate.hasReached("a")).toBe(true);
    expect(releasedA).toBe(false);
    expect(gate.release("a")).toBe(true);
    await waitA;
    expect(releasedA).toBe(true);

    const controller = new AbortController();
    const waitB = gate.beforeEmit("b", controller.signal);
    controller.abort();
    await waitB;
    await gate.beforeEmit("c", controller.signal);

    const waitD = gate.beforeEmit("d");
    gate.releaseAll();
    await waitD;

    const finishWait = gate.waitForFinishArmed(0);
    expect(gate.finishArmedCount()).toBe(0);
    gate.recordFinishArmed("250 millis");
    expect(gate.finishArmedCount()).toBe(1);
    expect(await finishWait).toBe("250 millis");
    expect(await gate.waitForFinishArmed(0)).toBe("250 millis");
  });
});
