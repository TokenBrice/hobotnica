import type {
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
  WireTeamRoster,
  WireServerProviderUsageLimits,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { dashboardSnapshot, msUntilAgeChanges } from "../../state/quotaDisplay.ts";
import { selectFleetIndex, selectFleetScope } from "../../state/fleetIndex.ts";
import { createInitialShellState } from "../../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../../state/threadSync.ts";
import {
  makeClaudeProvider,
  makeNavThread,
  makePause,
  makeProject,
  makeProjection,
  makeProvider,
  makeSubagentRecord,
  makeTelemetryEntry,
  makeThreadShell,
  T0,
  T0_MS,
} from "../../testUtils/cockpitDataFixtures.ts";
import {
  dedupeWarnings,
  diffPlans,
  formatAge,
  type GridWorkloadState,
  planRoster,
  providerShortCodes,
  quotaFreshness,
  readQuota,
  selectApplicableQuota,
  selectGridWorkload,
  sourceFromKey,
  sourceLoad,
  warningTraceTarget,
} from "./gridWorkload.ts";

const providers = [
  makeProvider(),
  makeProvider({ instanceId: "codex-work", displayName: "Codex Work" }),
  makeClaudeProvider(),
];

function seat(
  key: string,
  owningThreadId: string,
  overrides: Partial<WireSubagentTelemetryEntry> = {},
): WireSubagentTelemetryEntry {
  return makeTelemetryEntry({ key, subagentId: key, owningThreadId, ...overrides });
}

function source(
  threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
  telemetry: ReadonlyArray<WireSubagentTelemetryEntry>,
  overrides: Partial<GridWorkloadState> = {},
): GridWorkloadState {
  return {
    shell: {
      ...createInitialShellState(),
      projectsById: {
        "proj-a": makeProject({ id: "proj-a", title: "Alpha" }),
        "proj-b": makeProject({ id: "proj-b", title: "Beta" }),
      },
      threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
    },
    activeThread: createInitialActiveThreadState(),
    subagentTelemetryByKey: Object.fromEntries(telemetry.map((entry) => [entry.key, entry])),
    threadSubagentsByThreadId: {},
    providers,
    ...overrides,
  };
}

const request = (summary: string) => ({
  kind: "approval" as const,
  summary,
  targetThreadId: "target",
  audience: "operator" as const,
  awaitingSinceMs: T0_MS,
});

describe("selectGridWorkload", () => {
  const rootA = makeNavThread("root-a", "proj-a", {
    activeRunId: "run-a",
    status: "running",
    providerInstanceId: "codex",
  });
  const delegate = makeThreadShell("delegate", {
    projectId: "proj-a",
    lineage: { parentThreadId: "root-a", relationshipToParent: "subagent", rootThreadId: "root-a" },
  });
  const rootB = makeNavThread("root-b", "proj-b", { providerInstanceId: "claudeAgent" });
  const settled = makeNavThread("settled", "proj-b", { settledAt: T0 });
  const telemetry = [
    seat("exact", "root-a", { providerInstanceId: "codex-work" }),
    seat("inferred", "root-a", { providerInstanceId: null, providerDriver: "claudeAgent" }),
    seat("ambiguous", "root-b", { providerInstanceId: null, providerDriver: "codex" }),
    seat("ghost", "root-b", { providerInstanceId: "ghost" }),
    seat("paused", "root-a", { phase: "interrupted", workState: "paused", pause: makePause() }),
    seat("nested", "delegate"),
    seat("orphan", "never-synced", { pendingActions: [request("Approve orphan")] }),
    seat("stale", "settled"),
    seat("done", "root-a", { phase: "completed", completedAtMs: T0_MS + 5 }),
  ];
  const state = source([rootA, delegate, rootB, settled], telemetry);

  it("attributes seats through the shared index and adds up to the same scoped totals", () => {
    const workload = selectGridWorkload(state, null);
    expect(workload.consumers.map((consumer) => consumer.threadId)).toEqual([
      "never-synced",
      "root-a",
      "root-b",
    ]);
    const rootSeats = workload.consumers.find((consumer) => consumer.threadId === "root-a")!;
    // The nested delegate's seat lands on its listed root, once.
    expect(rootSeats.seats.map((entry) => [entry.agent.key, entry.source.key]).toSorted()).toEqual([
      ["exact", "instance:codex-work"],
      ["inferred", "instance:claudeAgent"],
      ["nested", "instance:codex"],
      ["paused", "instance:codex"],
    ]);
    expect(workload.extraSourceKeys).toEqual(["missing:ghost", "unknown"]);
    expect([sourceLoad(workload, "instance:codex").roots, workload.totals.roots]).toEqual([1, 1]);

    const loads = [...workload.loadBySource.values()];
    const scope = selectFleetScope(selectFleetIndex(state));
    expect(workload.totals).toMatchObject({
      activeSeats: scope.counts.liveSeatCount,
      pausedSeats: scope.counts.pausedSeatCount,
    });
    expect(loads.reduce((total, load) => total + load.activeSeats, 0)).toBe(
      workload.totals.activeSeats,
    );
    expect(loads.reduce((total, load) => total + load.pausedSeats, 0)).toBe(1);
    expect(loads.reduce((total, load) => total + load.inferredSeats, 0)).toBe(1);
  });

  it("keeps an orphan on its unresolved owner and counts its requests outside a project", () => {
    const global = selectGridWorkload(state, null);
    const orphan = global.consumers[0]!;
    expect([orphan.thread, orphan.root, orphan.projectTitle, orphan.pending]).toEqual([
      null,
      null,
      "Owner not loaded",
      1,
    ]);
    expect([global.totals.pending, global.totals.pendingElsewhere]).toEqual([1, 0]);

    const beta = selectGridWorkload(state, "proj-b");
    expect(beta.consumers.map((consumer) => consumer.threadId)).toEqual(["root-b"]);
    expect([beta.totals.pending, beta.totals.pendingElsewhere]).toEqual([0, 1]);
  });

  it("separates requests from affected seats, paused tasks and children it has not loaded", () => {
    const child = makeThreadShell("child-q", {
      projectId: "proj-a",
      lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" },
      pendingOperatorActionCount: 1,
      pendingOperatorActions: [{ kind: "question", id: "q", summary: "Which?", createdAt: T0 }],
    });
    const root = makeNavThread("root", "proj-a", {
      activeSubagentCount: 4,
      pendingOperatorActionCount: 1,
      pendingOperatorActions: [{ kind: "paused_task", id: "p", summary: "Paused", createdAt: T0 }],
    });
    const workload = selectGridWorkload(
      source(
        [root, child],
        [
          seat("asks", "root", {
            childThreadId: "child-q",
            pendingActions: [request("One"), request("Two")],
          }),
          seat("quiet", "root"),
        ],
      ),
      null,
    );
    const [consumer] = workload.consumers;
    // Two seat requests already cover the child's shell question; the paused task is no request.
    expect(consumer).toMatchObject({
      pending: 2,
      pendingSeatCount: 1,
      activeSeatCount: 2,
      unreportedSeatCount: 2,
      root: null,
    });
    expect(workload.totals).toMatchObject({ pending: 2, pendingSeats: 1, unreportedSeats: 2 });
  });

  it("reads mounted root sessions and keeps settled roots out unless limited", () => {
    const mounted = makeNavThread("mounted", "proj-a");
    const limited = makeNavThread("limited", "proj-b", {
      status: "failed",
      lastErrorClass: "usage_limit",
      settledAt: T0,
      providerInstanceId: "claudeAgent",
    });
    const workload = selectGridWorkload(
      source([mounted, limited, settled], [seat("stale", "settled")], {
        rootThreadsById: {
          mounted: {
            ...createInitialActiveThreadState(),
            threadId: "mounted",
            projection: makeProjection("mounted", {
              subagents: [makeSubagentRecord({ id: "m1", threadId: "mounted", status: "running" })],
            }),
          },
        },
      }),
      null,
    );
    expect(workload.consumers.map((consumer) => consumer.threadId)).toEqual(["limited", "mounted"]);
    expect(workload.consumers[0]!.root).toEqual({
      key: "instance:claudeAgent",
      attribution: "exact",
    });
    expect(workload.totals).toMatchObject({ limited: 1, roots: 1, activeSeats: 1 });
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
    const odd = planRoster(
      {
        ...roster,
        seats: [
          { id: "ghost", target: { providerInstanceId: "ghost" } },
          { id: "two", target: { driverKind: "codex" } },
        ],
      },
      providers,
    );
    // An unconfigured instance stays visible; a driver with two instances is never guessed.
    expect(odd.slots.map((slot) => slot.source)).toEqual([
      { key: "missing:ghost", attribution: "missing" },
      { key: "unknown", attribution: "unknown" },
    ]);
  });

  it("treats a missing parallel limit as one full wave and keeps inheritance labeled", () => {
    const { maxParallel: _limit, ...withoutLimit } = roster;
    const plan = planRoster(withoutLimit, providers);
    expect([plan.firstWave, plan.later, plan.maxParallel]).toEqual([6, 0, null]);
    expect(plan.warnings.find((warning) => warning.slotId === "c")?.kind).toBe("inherited");
  });

  it("checks slots whose provider is not installed, unavailable or reporting an error", () => {
    const plan = planRoster(
      {
        id: "w",
        name: "W",
        keywords: ["w"],
        seats: [
          { id: "absent", target: { providerInstanceId: "absent" } },
          { id: "away", target: { providerInstanceId: "away" } },
          { id: "broken", target: { providerInstanceId: "broken" } },
          { id: "off", target: { providerInstanceId: "off" } },
        ],
      },
      [
        makeProvider({ instanceId: "absent", displayName: "Absent", installed: false }),
        makeProvider({
          instanceId: "away",
          displayName: "Away",
          availability: "unavailable",
          unavailableReason: "binary not on PATH",
        }),
        makeProvider({
          instanceId: "broken",
          displayName: "Broken",
          status: "error",
          message: "exit 1",
        }),
        // Disabled wins over the rest, so one slot never stacks contradictory checks.
        makeProvider({ instanceId: "off", displayName: "Off", enabled: false, installed: false }),
      ],
    );
    expect(
      plan.warnings.map((warning) => [
        warning.slotId,
        warning.kind,
        warning.level,
        warning.message,
      ]),
    ).toEqual([
      ["absent", "unavailable", "check", "Absent is not installed"],
      ["away", "unavailable", "check", "Away is unavailable: binary not on PATH"],
      ["broken", "unavailable", "check", "Broken reports an error: exit 1"],
      ["off", "disabled", "check", "Off is disabled"],
    ]);
  });

  it("keeps provider checks on every slot and collapses them only for a combined list", () => {
    const shared = planRoster(
      {
        id: "s",
        name: "S",
        keywords: ["s"],
        seats: [
          { id: "one", label: "one", target: { providerInstanceId: "codex" } },
          { id: "two", label: "two", target: { providerInstanceId: "codex" } },
        ],
      },
      [makeProvider({ auth: { status: "unauthenticated" } })],
    );
    expect(shared.warnings.map((warning) => [warning.slotId, warning.kind])).toEqual([
      ["one", "unauthenticated"],
      ["two", "unauthenticated"],
    ]);
    expect(dedupeWarnings(shared.warnings).map((warning) => warning.slotId)).toEqual(["one"]);
    // Same text at a different level or kind is a different line.
    const note = { ...shared.warnings[0]!, level: "note" as const };
    expect(dedupeWarnings([...shared.warnings, note])).toHaveLength(2);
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
  const antigravity = makeProvider({
    instanceId: "antigravity",
    driver: "antigravity",
    dashboardUsageLimits: {
      checkedAt: T0,
      windows: [
        {
          id: "gemini-5h",
          label: "Gemini 5h",
          kind: "session",
          usedPercent: 3,
          windowDurationMins: 300,
        },
        {
          id: "gemini-weekly",
          label: "Gemini weekly",
          kind: "weekly",
          usedPercent: 10,
          windowDurationMins: 10080,
        },
        {
          id: "third-party-5h",
          label: "Claude/GPT 5h",
          kind: "session",
          usedPercent: 0,
          windowDurationMins: 300,
        },
        {
          id: "third-party-weekly",
          label: "Claude/GPT weekly",
          kind: "weekly",
          usedPercent: 96,
          windowDurationMins: 10080,
        },
      ],
    },
  });

  it("shows both Antigravity families separately and advises the requested model only", () => {
    expect(readQuota(antigravity, undefined, T0_MS).windows).toHaveLength(4);
    expect(readQuota(antigravity, undefined, T0_MS).tightest?.remainingPercent).toBe(90);
    expect(
      readQuota(antigravity, "gemini-4-neon", T0_MS).dialWindows.map((w) => w.remainingPercent),
    ).toEqual([97, 90]);
    expect(
      readQuota(antigravity, "claude-opus", T0_MS).dialWindows.map((w) => w.remainingPercent),
    ).toEqual([100, 4]);
    expect(readQuota(antigravity, "models/gemma-4", T0_MS).tightest?.remainingPercent).toBe(90);
    const onlyThirdParty = {
      ...antigravity,
      dashboardUsageLimits: {
        checkedAt: T0,
        windows: antigravity.dashboardUsageLimits!.windows.slice(2),
      },
    };
    expect(readQuota(onlyThirdParty, undefined, T0_MS).tightest).toBeNull();
    expect(readQuota(onlyThirdParty, undefined, T0_MS).windows).toHaveLength(2);
    expect(readQuota(antigravity, "unknown", T0_MS).tightest).toBeNull();
    expect(readQuota(antigravity, undefined, T0_MS).family).toBe("Gemini");
    expect(readQuota(antigravity, "claude-opus", T0_MS).family).toBe("Claude/GPT");
    expect(selectApplicableQuota(antigravity, ["gemini-4-neon", "claude-opus"]).family).toBe(
      "Claude/GPT",
    );
    expect(
      selectApplicableQuota(antigravity, ["gemini-4-neon", "claude-opus"]).tightest
        ?.remainingPercent,
    ).toBe(4);
    const plan = planRoster(
      {
        id: "test",
        name: "Test",
        keywords: ["test"],
        seats: ["gpt-5", "gemini-4-neon"].map((model) => ({
          id: model,
          target: { providerInstanceId: "antigravity", model },
        })),
      },
      [antigravity],
    );
    expect(plan.warnings.filter((w) => w.kind === "low-quota").map((w) => w.slotId)).toEqual([
      "gpt-5",
    ]);
  });

  it("uses an available provider report first without editing provider data", () => {
    const provider = {
      ...antigravity,
      usageLimits: {
        checkedAt: T0,
        windows: [{ id: "weekly", kind: "weekly" as const, label: "Weekly", usedPercent: 85 }],
      },
    };
    const quota = readQuota(provider, undefined, T0_MS);
    expect(quota.source).toBe("provider");
    expect(quota.tightest?.remainingPercent).toBe(15);
    expect(quota.windows).toHaveLength(1);
    expect(antigravity.dashboardUsageLimits?.windows).toHaveLength(4);
    expect(antigravity.usageLimits).toBeUndefined();
  });

  it("expires readings without a reset after one window and discards out-of-range timestamps", () => {
    const at = (ms: number) => dashboardSnapshot([antigravity], T0_MS + ms);
    const hour = 60 * 60_000;
    expect(at(0).deadline).toBe(T0_MS + 5 * hour);
    expect(at(5 * hour).providers[0]?.dashboardUsageLimits?.windows.map((w) => w.kind)).toEqual([
      "weekly",
      "weekly",
    ]);
    expect(at(168 * hour).providers[0]?.dashboardUsageLimits).toBeUndefined();
    expect(at(-hour).providers[0]?.dashboardUsageLimits).toBeUndefined();
    expect(at(-hour).deadline).toBe(Infinity);
  });

  it("keeps unknown, unauthenticated, refresh failure and exhaustion distinct", () => {
    expect(readQuota(makeProvider(), undefined, T0_MS).state).toBe("unknown");
    expect(
      readQuota(makeProvider({ auth: { status: "unauthenticated" } }), undefined, T0_MS).state,
    ).toBe("unauthenticated");
    expect(
      readQuota(
        makeProvider({
          usageLimits: { checkedAt: T0, windows: [], unavailable: { reason: "probeFailed" } },
        }),
        undefined,
        T0_MS,
      ).state,
    ).toBe("refresh-failed");
    const stale = readQuota(
      makeProvider({
        usageLimits: {
          checkedAt: T0,
          lastProbeFailed: true,
          windows: [{ id: "5h", kind: "session", label: "5h session", usedPercent: 100 }],
        },
      }),
      undefined,
      T0_MS,
    );
    expect([stale.state, stale.lastProbeFailed, stale.exhausted]).toEqual([
      "refresh-failed",
      true,
      false,
    ]);
    expect(stale.tightest?.resetCountdown).toBeNull();
    expect(quotaFreshness(T0, "connected", false, T0_MS + 3_600_000)).toBe("fresh");
    expect(quotaFreshness(T0, "reconnecting", false, T0_MS + 60_000)).toBe("disconnected");
    expect(quotaFreshness(T0, "connected", true, T0_MS + 60_000)).toBe("probe-failed");
    expect(quotaFreshness(T0, "connected", false, T0_MS + 7 * 3_600_000)).toBe("aged");
    expect(quotaFreshness(null, "connected", false, T0_MS)).toBe("unknown");
  });

  it("checks all native quota constraints independently of the displayed dials", () => {
    const full = { id: "primary", kind: "session" as const, label: "5h", usedPercent: 100 };
    const plan = (limits: Omit<WireServerProviderUsageLimits, "checkedAt">) =>
      planRoster(
        {
          id: "team",
          name: "Team",
          keywords: ["team"],
          seats: [{ id: "s1", target: { providerInstanceId: "codex" } }],
        },
        [makeProvider({ usageLimits: { checkedAt: T0, ...limits } })],
        undefined,
        {},
        T0_MS,
      ).warnings.map(({ kind }) => kind);
    expect(plan({ windows: [{ ...full, resetsAt: T0 }] })).toEqual(["quota-unknown"]);
    expect(plan({ windows: [], zeroSpendCap: true })).toEqual(["quota-exhausted"]);
    expect(
      plan({
        windows: [
          { ...full, usedPercent: 12 },
          { ...full, id: "monthly", kind: "monthly", label: "Monthly" },
        ],
      }),
    ).toEqual(["quota-exhausted"]);
    expect(plan({ windows: [full], lastProbeFailed: true })).toEqual(["refresh-failed"]);
  });

  it("classifies exhausted allowances, failed refreshes and prepaid gaps with traceability targets", () => {
    const plan = planRoster(
      {
        id: "capacity",
        name: "Capacity",
        keywords: ["capacity"],
        seats: [
          { id: "s-exhausted", target: { providerInstanceId: "claudeAgent" } },
          { id: "s-failed", target: { providerInstanceId: "codex" } },
          { id: "s-cash-missing", target: { providerInstanceId: "deepseek-missing" } },
          { id: "s-cash-zero", target: { providerInstanceId: "deepseek-zero" } },
          { id: "s-cash-ok", target: { providerInstanceId: "deepseek-ok" } },
          {
            id: "s-shared",
            target: { providerInstanceId: "deepseek-ok" },
            isolation: "shared",
          },
        ],
      },
      [
        makeClaudeProvider({
          usageLimits: {
            checkedAt: T0,
            windows: [{ id: "7d", kind: "weekly", label: "Weekly", usedPercent: 100 }],
          },
        }),
        makeProvider({
          modelRefreshError: "exit 1",
          usageLimits: { checkedAt: T0, windows: [], unavailable: { reason: "probeFailed" } },
        }),
        makeProvider({
          instanceId: "deepseek-missing",
          driver: "deepseek",
          displayName: "DeepSeek Missing",
        }),
        makeProvider({
          instanceId: "deepseek-zero",
          driver: "deepseek",
          displayName: "DeepSeek Zero",
          dashboardBalance: { checkedAt: T0, balance: 0, currency: "USD" },
        }),
        makeProvider({
          instanceId: "deepseek-ok",
          driver: "deepseek",
          displayName: "DeepSeek OK",
          dashboardBalance: { checkedAt: T0, balance: 34.73, currency: "USD" },
        }),
      ],
    );
    expect(plan.warnings.map((warning) => [warning.slotId, warning.kind, warning.level])).toEqual([
      ["s-exhausted", "quota-exhausted", "check"],
      ["s-failed", "refresh-failed", "check"],
      ["s-failed", "refresh-failed", "check"],
      ["s-cash-missing", "balance-unavailable", "note"],
      ["s-cash-zero", "quota-exhausted", "check"],
      ["s-shared", "shared-checkout", "check"],
    ]);
    expect(warningTraceTarget(plan.warnings[0]!)).toEqual({
      providerId: "claudeAgent",
      diagnosticsSection: null,
      settingsTab: "providers",
    });
    expect(warningTraceTarget(plan.warnings[1]!)).toEqual({
      providerId: "codex",
      diagnosticsSection: "provider-health",
      settingsTab: "providers",
    });
    expect(warningTraceTarget(plan.warnings.at(-1)!)).toEqual({
      providerId: "deepseek-ok",
      diagnosticsSection: null,
      settingsTab: "teams",
    });
  });

  it("formats check age without inventing a time", () => {
    expect(formatAge(null, 0)).toBeNull();
    expect(formatAge(T0, Date.parse(T0) + 30_000)).toBe("just now");
    expect(formatAge(T0, Date.parse(T0) + 3 * 3_600_000)).toBe("3h ago");
  });

  it("waits exactly until the age label changes, and never for long on a future stamp", () => {
    const at = (elapsedMs: number) => msUntilAgeChanges(T0, T0_MS + elapsedMs);
    expect(msUntilAgeChanges(null, T0_MS)).toBeNull();
    expect(at(30_000)).toBe(30_000);
    expect(at(3 * 60_000 + 15_000)).toBe(45_000);
    expect(at(59 * 60_000)).toBe(60_000);
    expect(at(3 * 3_600_000 + 60_000)).toBe(59 * 60_000);
    expect(at(50 * 3_600_000)).toBe(22 * 3_600_000);
    expect(at(-5 * 3_600_000)).toBe(3_600_000);
    // Each wait lands on a boundary where the printed label really differs.
    for (const elapsed of [0, 59_000, 61_000, 3_599_000, 47 * 3_600_000, 3 * 86_400_000 + 1]) {
      const wait = at(elapsed)!;
      expect(formatAge(T0, T0_MS + elapsed + wait)).not.toBe(formatAge(T0, T0_MS + elapsed));
      expect(formatAge(T0, T0_MS + elapsed + wait - 1_000)).toBe(formatAge(T0, T0_MS + elapsed));
    }
  });
});

describe("providerShortCodes", () => {
  it("assigns canonical 3-letter codes and disambiguates multiple instances sharing a driver", () => {
    const all = [
      makeProvider(),
      makeProvider({ instanceId: "codex-work", displayName: "Codex Work" }),
      makeClaudeProvider(),
      makeProvider({ instanceId: "glm", driver: "glm", displayName: "GLM" }),
      makeProvider({ instanceId: "deepseek", driver: "deepseek", displayName: "DeepSeek" }),
    ];
    const sources = [
      ...all.map((provider) => sourceFromKey(`instance:${provider.instanceId}`, all)),
      sourceFromKey("missing:ghost", all),
      sourceFromKey("unknown", all),
    ];
    const codes = providerShortCodes(sources);
    expect(codes.get("instance:codex")).toBe("CDX1");
    expect(codes.get("instance:codex-work")).toBe("CDX2");
    expect(codes.get("instance:claudeAgent")).toBe("CLA");
    expect(codes.get("instance:glm")).toBe("GLM");
    expect(codes.get("instance:deepseek")).toBe("DSK");
    expect(codes.get("missing:ghost")).toBe("MIS");
    expect(codes.get("unknown")).toBe("UNK");
  });
});
