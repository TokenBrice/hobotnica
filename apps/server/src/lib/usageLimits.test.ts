import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@hobotnica/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type LimitAccount,
  collectLimitAccounts,
  collectLimitPools,
  exhaustedUsageWindow,
  resolveProviderQuotaBuckets,
  withUsageLimitsCommands,
} from "./usageLimits.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");

const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("exhausted usage windows", () => {
  const limited = provider({
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, usedPercent: 100 }],
    },
  });

  it.each([undefined, "invalid"])("treats an unknown reset as exhausted: %s", (resetsAt) => {
    expect(
      exhaustedUsageWindow(
        provider({
          usageLimits: {
            checkedAt: limited.checkedAt,
            windows: [{ ...window, usedPercent: 100, resetsAt }],
          },
        }),
        now,
      ),
    ).toBeDefined();
  });

  it.each([
    ["codex", ["individual"], "gpt-5.5", true, undefined, undefined],
    ["opencode", ["budget_model"], "opencode/other", false, ["opencode/limited"], undefined],
    ["opencode", ["budget_model"], "opencode/limited", true, ["opencode/limited"], undefined],
    [
      "opencode",
      ["budget_set"],
      "other/model",
      false,
      ["opencode/limited", "opencode/second"],
      undefined,
    ],
    [
      "opencode",
      ["budget_set"],
      "opencode/second",
      true,
      ["opencode/limited", "opencode/second"],
      undefined,
    ],
    ["opencode", ["budget_empty"], "opencode/other", false, [], undefined],
    [
      "opencode",
      ["budget_all"],
      "anthropic/claude",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    [
      "opencode",
      ["budget_all"],
      "opencode-go/model",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", true, undefined, ["opencode", "console-custom"]],
    [
      "opencode",
      ["budget_all"],
      "console-custom/model",
      true,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", false, undefined, []],
  ] as const)(
    "matches %s pools %s to %s",
    (driver, ids, model, usesFallback, modelIds, providerIds) => {
      const snapshot = provider({
        driver: ProviderDriverKind.make(driver),
        usageLimits: {
          checkedAt: limited.checkedAt,
          windows: ids.map((id) => ({
            ...window,
            id,
            usedPercent: 100,
            ...(modelIds === undefined ? {} : { modelIds }),
            ...(providerIds === undefined ? {} : { providerIds }),
          })),
        },
      });
      expect(exhaustedUsageWindow(snapshot, now, model) !== undefined).toBe(usesFallback);
    },
  );
});

describe("resolveProviderQuotaBuckets", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";

  it("unifies local instances sharing email or credential fingerprint while separating distinct accounts", () => {
    const first = provider({
      instanceId: ProviderInstanceId.make("codex-a"),
      auth: { status: "authenticated", email: "User@example.com" },
      usageLimits: { checkedAt, credentialFingerprint: "fp-shared", windows: [window] },
    });
    const second = provider({
      instanceId: ProviderInstanceId.make("codex-b"),
      auth: { status: "authenticated" },
      usageLimits: { checkedAt, credentialFingerprint: "fp-shared", windows: [window] },
    });
    const separate = provider({
      instanceId: ProviderInstanceId.make("codex-c"),
      auth: { status: "authenticated", email: "other@example.com" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const buckets = resolveProviderQuotaBuckets([first, second, separate]);
    expect(buckets.get(first.instanceId)).toBe(buckets.get(second.instanceId));
    expect(buckets.get(separate.instanceId)).not.toBe(buckets.get(first.instanceId));
  });
});

describe("single-environment limit accounts and pools", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";
  const weekly = {
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
    resetsAt: "2026-09-06T12:00:00.000Z",
  } as const;
  const claude = ProviderDriverKind.make("claudeAgent");

  it("deduplicates local instances on the same account and preserves freshest limits and plan", () => {
    const snapshot = (
      instanceId: string,
      label: string | undefined,
      at: string,
      usedPercent: number,
    ) =>
      provider({
        driver: claude,
        instanceId: ProviderInstanceId.make(instanceId),
        auth: { status: "authenticated", email: "Same@example.com", label },
        usageLimits: { checkedAt: at, windows: [{ ...window, usedPercent }] },
      });
    const stale = snapshot("claude-1", "Claude Team Subscription", checkedAt, 40);
    const fresh = snapshot("claude-2", "Claude Max Subscription", "2026-09-03T11:30:00.000Z", 7);
    const newest = snapshot("claude-3", undefined, "2026-09-03T12:00:00.000Z", 5);
    for (const order of [
      [stale, fresh, newest],
      [stale, newest, fresh],
      [fresh, stale, newest],
      [newest, fresh, stale],
    ]) {
      const accounts = collectLimitAccounts(order);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.plan).toBe("Claude Max Subscription");
      expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(5);
    }
  });

  it("keeps distinct workspaces of the same email separate and deduplicates credential fingerprints", () => {
    const work = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude-work"),
      auth: { status: "authenticated", email: "same@example.com", workspaceId: "ws-1" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const personal = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude-personal"),
      auth: { status: "authenticated", email: "same@example.com", workspaceId: "ws-2" },
      usageLimits: { checkedAt, windows: [window] },
    });
    expect(collectLimitAccounts([work, personal])).toHaveLength(2);

    const apiA = provider({
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("opencode-a"),
      usageLimits: { checkedAt, credentialFingerprint: "fp-1", windows: [window] },
    });
    const apiB = provider({
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("opencode-b"),
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        credentialFingerprint: "fp-1",
        windows: [{ ...window, usedPercent: 65 }],
      },
    });
    const merged = collectLimitAccounts([apiA, apiB]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.limits.windows[0]?.usedPercent).toBe(65);
  });

  it("skips disabled, unavailable, or empty-window providers and aggregates pools stably", () => {
    const a = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude-a"),
      displayName: "Alpha",
      auth: { status: "authenticated", email: "a@example.com", label: "Pro" },
      usageLimits: {
        checkedAt,
        windows: [
          { ...window, usedPercent: 80, resetsAt: "2026-09-03T13:00:00.000Z" },
          { ...weekly, usedPercent: 20 },
        ],
      },
    });
    const b = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude-b"),
      displayName: "Beta",
      auth: { status: "authenticated", email: "b@example.com", label: "Pro" },
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 40 }] },
    });
    const unsupported = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude-unsupported"),
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } },
    });
    const codex = provider({
      driver: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex-a"),
      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
    });

    const accounts = collectLimitAccounts([a, b, unsupported, codex]);
    const pools = collectLimitPools(accounts, now);
    expect(pools.map((pool) => [pool.driver, pool.accounts.length])).toEqual([
      ["claudeAgent", 2],
      ["codex", 1],
    ]);
    const [session, week] = pools[0]!.windows;
    expect(session).toMatchObject({ id: "five_hour", remainingPercent: 40, usedPercent: 60 });
    expect(
      session?.resets.map((reset) => [reset.member.account.key, reset.restoresPercent]),
    ).toEqual([
      ["claude-a", 40],
      ["claude-b", 20],
    ]);
    expect(week).toMatchObject({ id: "seven_day", remainingPercent: 80 });

    // Changing reset order preserves compensated rounded percentages.
    for (const { readings, used, left } of [
      { readings: [94, 94.3, 97.9, 99.8], used: 97, left: 4 },
      { readings: [70, 87, 85.50000000000001, 1e-30, 1e-30], used: 49, left: 51 },
    ]) {
      const resetTimes = readings.map((_, index) => `2026-09-03T1${3 + index}:00:00.000Z`);
      for (const order of [resetTimes, [...resetTimes].reverse()]) {
        const [pooled] = collectLimitPools(
          readings.map((usedPercent, index) => ({
            key: `pooled-${index}`,
            driver: claude,
            displayName: `Pooled ${index}`,
            email: undefined,
            plan: undefined,
            limits: { checkedAt, windows: [{ ...window, usedPercent, resetsAt: order[index] }] },
          })),
          now,
        );
        expect(pooled?.windows[0]).toMatchObject({ usedPercent: used, remainingPercent: left });
      }
    }
  });

  it("weights Codex and Claude plan capacities when every member has a known plan", () => {
    const plus: LimitAccount = {
      key: "plus",
      driver: ProviderDriverKind.make("codex"),
      displayName: "Plus",
      email: undefined,
      plan: "ChatGPT Plus Subscription",
      limits: { checkedAt, windows: [{ ...window, id: "primary", usedPercent: 100 }] },
    };
    const pro: LimitAccount = {
      key: "pro",
      driver: ProviderDriverKind.make("codex"),
      displayName: "Pro",
      email: undefined,
      plan: "ChatGPT Pro 100 Subscription",
      limits: { checkedAt, windows: [{ ...window, id: "primary", usedPercent: 40 }] },
    };
    const [pool] = collectLimitPools([plus, pro], now);
    expect(pool?.windows[0]).toMatchObject({ usedPercent: 50, remainingPercent: 50 });
  });

  // regression: #20349 sessions stay visible while the weekly quota is exhausted
  it.each([
    ["claudeAgent", "13:00", 40, "14:00", 100],
    ["codex", "14:00", 100, "14:00", 100],
    ["claudeAgent", "15:00", 100, "15:00", 100],
    ["codex", "15:00", 40, "14:00", 60],
  ] as const)(
    "%s session resetting at %s with %i percent spent becomes usable at %s with %i percent restored",
    (driver, sessionReset, usedPercent, usableAt, restoresPercent) => {
      const at = (time: string) => `2026-09-03T${time}:00.000Z`;
      const account: LimitAccount = {
        key: "a",
        driver: ProviderDriverKind.make(driver),
        displayName: "a",
        email: undefined,
        plan: undefined,
        limits: {
          checkedAt,
          windows: [
            {
              ...window,
              id: driver === "codex" ? "primary" : window.id,
              usedPercent,
              resetsAt: at(sessionReset),
            },
            {
              ...weekly,
              id: driver === "codex" ? "secondary" : weekly.id,
              usedPercent: 100,
              resetsAt: at("14:00"),
            },
          ],
        },
      };
      const [session] = collectLimitPools([account], now)[0]!.windows;
      expect(session?.remainingPercent).toBe(0);
      expect(session?.resets[0]).toMatchObject({
        at: Date.parse(at(usableAt)),
        restoresPercent,
      });
    },
  );
});

describe("/usage-limits", () => {
  const limits = { checkedAt: "2026-09-03T11:00:00.000Z", windows: [window] };
  const selected = provider({
    usageLimits: limits,
    auth: { status: "authenticated", email: "same@example.com" },
  });

  it("advertises global and workspace commands only for drivers with local limits", () => {
    const withWorkspace = provider({
      workspaceSnapshots: [
        { cwd: "/tmp/project", checkedAt: limits.checkedAt, slashCommands: [], skills: [] },
      ],
    });
    expect(withUsageLimitsCommands([withWorkspace])[0]?.slashCommands).toEqual([]);
    const ownCommand = provider({
      slashCommands: [{ name: "usage-limits", description: "Provider's own" }],
    });
    expect(withUsageLimitsCommands([ownCommand])[0]?.slashCommands).toEqual([
      { name: "usage-limits", description: "Provider's own" },
    ]);
    expect(
      withUsageLimitsCommands([selected])[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    const unrelated = provider({ driver: ProviderDriverKind.make("claudeAgent") });
    const disabled = provider({ ...unrelated, enabled: false, usageLimits: limits });
    const mixed = withUsageLimitsCommands([selected, withWorkspace, unrelated, disabled]);
    expect(mixed.map((entry) => entry.slashCommands.map((command) => command.name))).toEqual([
      ["usage-limits"],
      ["usage-limits"],
      [],
      [],
    ]);
    expect(mixed[1]?.workspaceSnapshots?.[0]?.slashCommands.map((command) => command.name)).toEqual(
      ["usage-limits"],
    );
    expect(mixed[2]).toBe(unrelated);
    expect(mixed[3]).toBe(disabled);
  });
});
