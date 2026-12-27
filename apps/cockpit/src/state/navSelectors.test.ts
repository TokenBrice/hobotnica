import { describe, expect, it, vi } from "vite-plus/test";
import {
  makeNavThread,
  makeProvider,
  makeTelemetryEntry,
  T0,
} from "../testUtils/cockpitFixtures.ts";
import {
  createNavThreadsSelector,
  createNavProviderSelector,
  createNavTelemetrySelector,
} from "./navSelectors.ts";
import * as reducer from "./shellReducer.ts";

describe("nav selectors", () => {
  it("keeps unchanged summaries and skips the settled sort until a shelf changes", () => {
    const a = makeNavThread("a", "p");
    const b = makeNavThread("b", "p");
    const c = makeNavThread("c", "p", { settledAt: T0 });
    const d = makeNavThread("d", "p", { settledAt: "2026-12-15T00:00:00.000Z" });
    const shell = { ...reducer.createInitialShellState(), threadsById: { a, b, c, d } };
    const select = createNavThreadsSelector();
    const initial = select({ shell });
    const derive = vi.spyOn(reducer, "selectFlatNavThreads");
    try {
      const streamed = select({
        shell: { ...shell, threadsById: { a: { ...a, status: "running" }, b, c, d } },
      });
      expect(streamed.active.find((row) => row.thread.id === "b")).toBe(
        initial.active.find((row) => row.thread.id === "b"),
      );
      expect(streamed.settled).toBe(initial.settled);
      expect(derive.mock.calls.map(([input]) => Object.keys(input.threadsById))).toEqual([
        ["a", "b"],
      ]);
      const moved = select({
        shell: {
          ...shell,
          threadsById: { a, b, c: { ...c, settledAt: "2026-12-16T00:00:00.000Z" }, d },
        },
      });
      expect(moved.settled.map((row) => row.thread.id)).toEqual(["c", "d"]);
      expect(moved.settled[1]).toBe(initial.settled[0]);
    } finally {
      derive.mockRestore();
    }
  });
  it("keeps an empty active shelf and result stable when another project streams", () => {
    const other = makeNavThread("other", "q");
    const settled = makeNavThread("settled", "p", { settledAt: T0 });
    const shell = { ...reducer.createInitialShellState(), threadsById: { other, settled } };
    const select = createNavThreadsSelector({ projectFilterId: "p" });
    const initial = select({ shell });
    expect(initial.active).toEqual([]);
    expect(initial.settled).toHaveLength(1);
    const next = select({
      shell: { ...shell, threadsById: { other: { ...other, itemCount: 1 }, settled } },
    });
    expect(next.active).toBe(initial.active);
    expect(next).toBe(initial);
  });

  it("tracks child attention on the owner's shelf and preserves pagination counts", () => {
    const root = makeNavThread("root", "p", { settledAt: T0, settledOverride: "settled" });
    const child = makeNavThread("child", "p", {
      lineage: { rootThreadId: "root", parentThreadId: "root", relationshipToParent: "subagent" },
    });
    const shell = {
      ...reducer.createInitialShellState(),
      threadsById: { root, child },
      olderSettled: {
        asOfSequence: 10,
        before: "2026-12-16T00:00:00.000Z",
        counts: [{ projectId: "p", count: 4 }],
      },
      olderSettledCursor: { settledAt: T0 },
    };
    const select = createNavThreadsSelector({ projectFilterId: "p" });
    const initial = select({ shell });
    const streaming = { ...shell, threadsById: { root, child: { ...child, itemCount: 12 } } };
    expect(select({ shell: streaming })).toBe(initial);
    const next = {
      ...shell,
      threadsById: { root, child: { ...child, pendingOperatorActionCount: 1 } },
    };
    const pending = select({ shell: next });
    expect(pending).toEqual(reducer.selectFlatNavThreads(next, { projectFilterId: "p" }));
    expect(pending.unloadedSettledCount).toBe(3);
    expect(pending.settled[0]?.childNeedsApproval).toBe(true);
    expect(pending.settled).not.toBe(initial.settled);
    expect(select({ shell: { ...next, olderSettledCursor: null } }).unloadedSettledCount).toBe(0);
  });
  it("retains per-root telemetry and driver identities across snippet and provider checks", () => {
    const select = createNavTelemetrySelector();
    const a = makeTelemetryEntry({ key: "a", subagentId: "one", owningThreadId: "a" });
    const b = makeTelemetryEntry({ key: "b", subagentId: "two", owningThreadId: "b" });
    const initial = select({ subagentTelemetryByKey: { a, b } });
    expect(select({ subagentTelemetryByKey: { a: { ...a, latestSnippet: "next" }, b } })).toBe(
      initial,
    );
    const changed = select({
      subagentTelemetryByKey: { a: { ...a, phase: "awaiting_approval" }, b },
    });
    expect(changed.get("a")?.needsApproval).toBe(true);
    expect(changed.get("b")).toBe(initial.get("b"));
    const drivers = createNavProviderSelector();
    const provider = makeProvider();
    const map = drivers({ providers: [provider] });
    expect(drivers({ providers: [{ ...provider, checkedAt: T0 }] })).toBe(map);
    expect(
      drivers({ providers: [{ ...provider, driver: "claudeAgent" }] }).get(provider.instanceId),
    ).toBe("claudeAgent");
  });
});
