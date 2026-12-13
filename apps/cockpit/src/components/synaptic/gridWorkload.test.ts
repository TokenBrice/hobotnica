import type { WireTeamRoster } from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { makeClaudeProvider, makeProvider, T0 } from "../../testUtils/cockpitFixtures.ts";
import {
  diffPlans,
  formatAge,
  placeRoutes,
  planRoster,
  readQuota,
  resolveSourceRef,
  ROUTE_ROW_UNITS,
  routeWidth,
} from "./gridWorkload.ts";

const providers = [
  makeProvider(),
  makeProvider({ instanceId: "codex-work", displayName: "Codex Work" }),
  makeClaudeProvider(),
];

describe("resolveSourceRef", () => {
  it("prefers instance ids, infers a lone driver, and buckets ambiguity as unknown", () => {
    expect(resolveSourceRef(providers, "codex-work", "codex")).toEqual({
      key: "instance:codex-work",
      attribution: "exact",
    });
    expect(resolveSourceRef(providers, null, "claudeAgent")).toEqual({
      key: "instance:claudeAgent",
      attribution: "inferred",
    });
    expect(resolveSourceRef(providers, null, "codex")).toEqual({
      key: "unknown",
      attribution: "unknown",
    });
    expect(resolveSourceRef(providers, null, null).key).toBe("unknown");
    expect(resolveSourceRef(providers, "ghost", "codex")).toEqual({
      key: "missing:ghost",
      attribution: "missing",
    });
  });
});

describe("planRoster", () => {
  const roster: WireTeamRoster = {
    id: "r",
    name: "R",
    keywords: ["r"],
    maxParallel: 2,
    seats: [
      { id: "a", count: 3, target: { providerInstanceId: "codex" } },
      { id: "b", count: 2, target: { driverKind: "claudeAgent" } },
      { id: "c" },
    ],
  };

  it("expands counts in slot order and splits the first wave from later seats", () => {
    const plan = planRoster(roster, providers);
    expect([plan.totalSeats, plan.firstWave, plan.later]).toEqual([6, 2, 4]);
    expect(
      plan.slots.map((slot) => [
        slot.slotId,
        slot.firstPosition,
        slot.firstWaveCount,
        slot.laterCount,
      ]),
    ).toEqual([
      ["a", 1, 2, 1],
      ["b", 4, 0, 2],
      ["c", 6, 0, 1],
    ]);
    expect(Object.fromEntries(plan.bySource)).toEqual({
      "instance:codex": 3,
      "instance:claudeAgent": 2,
      inherited: 1,
    });
    expect(plan.slots[1]!.source.attribution).toBe("inferred");
  });

  it("treats a missing parallel limit as one full wave and keeps inheritance labeled", () => {
    const { maxParallel: _limit, ...withoutLimit } = roster;
    const plan = planRoster(withoutLimit, providers);
    expect([plan.firstWave, plan.later, plan.maxParallel]).toEqual([6, 0, null]);
    expect(plan.warnings.find((warning) => warning.slotId === "c")?.kind).toBe("inherited");
  });

  it("reports the per-source change between a saved roster and a draft", () => {
    const before = planRoster(roster, providers);
    const after = planRoster(
      { ...roster, seats: [{ ...roster.seats[0]!, count: 1 }, roster.seats[1]!, roster.seats[2]!] },
      providers,
    );
    expect(diffPlans(before, after)).toEqual([
      { sourceKey: "instance:codex", before: 3, after: 1 },
    ]);
  });
});

describe("readQuota", () => {
  it("keeps unknown, unauthenticated, refresh failure and exhaustion distinct", () => {
    expect(readQuota(makeProvider()).state).toBe("unknown");
    expect(readQuota(makeProvider({ auth: { status: "unauthenticated" } })).state).toBe(
      "unauthenticated",
    );
    expect(
      readQuota(
        makeProvider({
          usageLimits: { checkedAt: T0, windows: [], unavailable: { reason: "probeFailed" } },
        }),
      ).state,
    ).toBe("refresh-failed");
    const exhausted = readQuota(
      makeProvider({
        usageLimits: {
          checkedAt: T0,
          lastProbeFailed: true,
          windows: [{ id: "5h", kind: "session", label: "5h session", usedPercent: 100 }],
        },
      }),
    );
    expect([exhausted.state, exhausted.lastProbeFailed]).toEqual(["limited", true]);
    expect(exhausted.tightest?.resetCountdown).toBeNull();
  });

  it("formats check age without inventing a time", () => {
    expect(formatAge(null, 0)).toBeNull();
    expect(formatAge(T0, Date.parse(T0) + 30_000)).toBe("just now");
    expect(formatAge(T0, Date.parse(T0) + 3 * 3_600_000)).toBe("3h ago");
  });
});

describe("placeRoutes", () => {
  it("fans shared endpoints symmetrically around the row centre and caps width", () => {
    const placed = placeRoutes([
      { id: "a", from: 0, to: 0, count: 1 },
      { id: "b", from: 0, to: 1, count: 20 },
    ]);
    const startY = (d: string) => Number(/^M0 ([\d.]+)/u.exec(d)![1]);
    const centre = ROUTE_ROW_UNITS / 2;
    expect(placed.map((route) => startY(route.d) - centre)).toEqual([-5, 5]);
    expect(placed[1]!.width).toBe(routeWidth(6));
    expect(routeWidth(0)).toBe(routeWidth(1));
    expect(placed[1]!.d.endsWith(`H240`)).toBe(true);
  });
});
