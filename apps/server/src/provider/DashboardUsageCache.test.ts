import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerSettings,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  DashboardUsageCache,
  type DashboardUsageSnapshot,
  layer,
  withDashboardReadings,
} from "./DashboardUsageCache.ts";

const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-13T18:00:00.000Z"));
const NOW_SECONDS = NOW / 1000;
const READ_AT = NOW - 10 * 60_000;
const HOUR = 60 * 60 * 1000;
const DAY_START = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-12T23:00:00.000Z"));
const DAY_START_SECONDS = DAY_START / 1000;

const state = (overrides: Record<string, unknown> = {}) => ({
  fetched_at: NOW_SECONDS,
  _providers: {
    antigravity: { updated_at: NOW_SECONDS - 600, error: null },
    grok: { updated_at: NOW_SECONDS - 600.4, error: "Request timed out for someone@example.com" },
    zai: { updated_at: NOW_SECONDS - 600, error: null },
    deepseek: { updated_at: NOW_SECONDS - 600, error: "" },
    claude: { updated_at: NOW_SECONDS, error: null },
  },
  antigravity: {
    windows: [
      {
        group: "gemini",
        label: "Gemini 5h <b>injected</b>",
        pct: 3.2,
        reset_at: "2026-12-13T20:17:15Z",
        window: "5h",
        dim: false,
      },
      {
        group: "gemini",
        label: "Gemini Weekly",
        pct: 10.5,
        reset_at: "2026-12-20T00:23:57Z",
        window: "weekly",
      },
      { group: "3p", label: "Claude/GPT 5h", pct: 0, reset_at: null, window: "5h" },
      {
        group: "3p",
        label: "Claude/GPT Weekly",
        pct: 50,
        reset_at: "2026-12-15T10:34:04Z",
        window: "weekly",
      },
      { group: "gemini", label: "Duplicate", pct: 99, reset_at: null, window: "5h" },
      { group: "vertex", label: "Unknown group", pct: 1, reset_at: null, window: "5h" },
    ],
  },
  grok: {
    _week_pct: 0,
    _week_reset: "2026-12-20T10:37:10.659358+00:00",
    email: "someone@example.com",
  },
  zai: {
    _five_hour_pct: 16,
    _five_hour_reset: "2026-12-13T19:19:29Z",
    _week_pct: 66,
    _week_reset: "2026-12-15T15:07:38Z",
    _tools_pct: 5,
  },
  deepseek: {
    _total_balance: 0,
    _currency: "USD",
    _today: { burn: 0, currency: "USD", since: DAY_START_SECONDS, top_up: false, note: "x" },
    balance_infos: [{ currency: "USD", total_balance: "0.00", granted_balance: "granted-raw" }],
    _history: [{ at: NOW_SECONDS - 86_400, total: 12.5, key: "sk-history-leak" }],
  },
  claude: { five_hour: { utilization: 10 } },
  ...overrides,
});

// The service runs in the test's scope against a temporary home, never the user's own cache.
const cacheIn = Effect.fn("cacheIn")(function* (home: string) {
  const context = yield* Layer.build(layer).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
  );
  return Context.get(context, DashboardUsageCache);
});

const dashboardHome = Effect.fn("dashboardHome")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-dashboard-usage-" });
  const directory = path.join(home, ".cache", "ai-usage-widget");
  yield* fs.makeDirectory(directory, { recursive: true });
  const filename = path.join(directory, "usage-state.json");
  // A rename gives the file a new identity, as the dashboard's own atomic writes do.
  const write = (contents: unknown) => {
    const replacement = path.join(directory, "usage-state-tmp");
    return fs
      .writeFileString(
        replacement,
        typeof contents === "string" ? contents : JSON.stringify(contents),
      )
      .pipe(Effect.andThen(fs.rename(replacement, filename)));
  };
  return { home, directory, filename, write };
});

it.effect(
  "projects Antigravity, Grok, and Z.AI quotas and the DeepSeek balance without copying file text",
  () =>
    Effect.gen(function* () {
      const { home, write } = yield* dashboardHome();
      yield* write(state());
      yield* TestClock.setTime(NOW);
      const snapshot = yield* (yield* cacheIn(home)).read;
      expect(snapshot).toEqual({
        antigravity: {
          checkedAt: "2026-12-13T17:50:00.000Z",
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini 5h",
              usedPercent: 3.2,
              resetsAt: "2026-12-13T20:17:15.000Z",
              windowDurationMins: 300,
            },
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Gemini weekly",
              usedPercent: 10.5,
              resetsAt: "2026-12-20T00:23:57.000Z",
              windowDurationMins: 10_080,
            },
            {
              id: "third-party-5h",
              kind: "session",
              label: "Claude/GPT 5h",
              usedPercent: 0,
              windowDurationMins: 300,
            },
            {
              id: "third-party-weekly",
              kind: "weekly",
              label: "Claude/GPT weekly",
              usedPercent: 50,
              resetsAt: "2026-12-15T10:34:04.000Z",
              windowDurationMins: 10_080,
            },
          ],
        },
        grok: {
          checkedAt: "2026-12-13T17:49:59.600Z",
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 0,
              resetsAt: "2026-12-20T10:37:10.659Z",
              windowDurationMins: 10_080,
            },
          ],
          lastProbeFailed: true,
        },
        zai: {
          checkedAt: "2026-12-13T17:50:00.000Z",
          windows: [
            {
              id: "five-hour",
              kind: "session",
              label: "5h",
              usedPercent: 16,
              resetsAt: "2026-12-13T19:19:29.000Z",
              windowDurationMins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 66,
              resetsAt: "2026-12-15T15:07:38.000Z",
              windowDurationMins: 10_080,
            },
          ],
        },
        deepseek: {
          balance: 0,
          currency: "USD",
          checkedAt: "2026-12-13T17:50:00.000Z",
          spentToday: 0,
          since: "2026-12-12T23:00:00.000Z",
        },
      });
      const wire = JSON.stringify(snapshot);
      for (const leaked of [
        "example.com",
        "timed out",
        "injected",
        "Duplicate",
        'claude"',
        "granted",
        "sk-history-leak",
        "12.5",
        "note",
      ]) {
        expect(wire).not.toContain(leaked);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps a reading only while the window it describes can still be current", () =>
  Effect.gen(function* () {
    const { home, write } = yield* dashboardHome();
    yield* write(state());
    const cache = yield* cacheIn(home);
    const at = (epochMillis: number) =>
      TestClock.setTime(epochMillis).pipe(Effect.andThen(cache.read));
    // A reading from the future beyond clock skew is not trusted; a small skew is.
    expect(yield* at(READ_AT - 6 * 60_000)).toEqual({});
    expect(Object.keys(yield* at(READ_AT - 4 * 60_000))).toEqual([
      "antigravity",
      "grok",
      "zai",
      "deepseek",
    ]);
    // A window whose reset passed no longer describes current usage.
    const afterGeminiReset = yield* at(
      DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-13T20:30:00Z")),
    );
    expect(afterGeminiReset.antigravity?.windows.map((window) => window.id)).toEqual([
      "gemini-weekly",
      "third-party-5h",
      "third-party-weekly",
    ]);
    // A window without a reset lasts its own length from the reading.
    const afterSession = yield* at(READ_AT + 5 * HOUR + 1);
    expect(afterSession.antigravity?.windows.map((window) => window.id)).toEqual([
      "gemini-weekly",
      "third-party-weekly",
    ]);
    expect(yield* at(READ_AT + 7 * 24 * HOUR + 1)).toEqual({});
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("drops malformed values instead of guessing", () =>
  Effect.gen(function* () {
    const { home, write } = yield* dashboardHome();
    const cache = yield* cacheIn(home);
    yield* TestClock.setTime(NOW);
    const read = (contents: unknown) => write(contents).pipe(Effect.andThen(cache.read));
    expect(yield* read("not json")).toEqual({});
    expect(yield* read("[]")).toEqual({});
    expect(yield* read(state({ _providers: undefined }))).toEqual({});
    expect(
      yield* read(
        state({
          _providers: {
            antigravity: { updated_at: String(NOW_SECONDS) },
            grok: { updated_at: true },
            zai: { error: null },
          },
        }),
      ),
    ).toEqual({});
    const zai = (fields: Record<string, unknown>) =>
      read(state({ zai: fields })).pipe(
        Effect.map((snapshot) =>
          snapshot.zai?.windows.map((window) => [window.id, window.usedPercent]),
        ),
      );
    expect(yield* zai({ _five_hour_pct: "16", _week_pct: true })).toBeUndefined();
    expect(yield* zai({ _five_hour_pct: -1, _week_pct: 140 })).toEqual([["weekly", 100]]);
    expect(
      yield* zai({
        _five_hour_pct: 16,
        _five_hour_reset: "tomorrow",
        _week_pct: 66,
        _week_reset: `2026-12-15T15:07:38${".1".padEnd(40, "1")}Z`,
      }),
    ).toBeUndefined();
    expect(
      (yield* read(state({ antigravity: { windows: "gemini" } }))).antigravity,
    ).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("tells today's DeepSeek spend only for a known, current, same-currency day", () =>
  Effect.gen(function* () {
    const { home, write } = yield* dashboardHome();
    const cache = yield* cacheIn(home);
    yield* TestClock.setTime(NOW);
    const balance = (deepseek: unknown, meta: unknown = { updated_at: NOW_SECONDS - 600 }) =>
      write(state({ deepseek, _providers: { deepseek: meta } })).pipe(
        Effect.andThen(cache.read),
        Effect.map((snapshot) => snapshot.deepseek),
      );
    const withToday = (today: unknown, total: unknown = 7.25) =>
      balance({ _total_balance: total, _currency: "USD", _today: today });
    const today = (fields: Record<string, unknown>) => ({
      burn: 1.5,
      currency: "USD",
      since: DAY_START_SECONDS,
      top_up: false,
      ...fields,
    });
    const base = { balance: 7.25, currency: "USD", checkedAt: "2026-12-13T17:50:00.000Z" };
    const since = "2026-12-12T23:00:00.000Z";

    expect(yield* withToday(today({}))).toEqual({ ...base, spentToday: 1.5, since });
    expect(yield* withToday(today({ burn: 0 }), 0)).toEqual({
      ...base,
      balance: 0,
      spentToday: 0,
      since,
    });
    // A top-up hides the day's spend: the day is told, its burn is not.
    expect(yield* withToday(today({ burn: 4, top_up: true }))).toEqual({
      ...base,
      since,
      topUp: true,
    });
    // Unknown, invalid, foreign-currency, or stale days carry no spend and no day.
    for (const unknownDay of [
      null,
      undefined,
      today({ burn: null }),
      today({ burn: "1.5" }),
      today({ burn: -0.5 }),
      today({ currency: "CNY" }),
      today({ top_up: "false" }),
      today({ since: String(DAY_START_SECONDS) }),
      today({ since: 0 }),
      today({ since: NOW_SECONDS - 25 * 3600 }),
      today({ since: NOW_SECONDS + 10 * 60 }),
      // A day that starts after the reading cannot be the reading's day.
      today({ since: NOW_SECONDS - 60 }),
    ]) {
      expect(yield* withToday(unknownDay)).toEqual(base);
    }
    // The balance itself needs a finite USD figure and the dashboard's own probe time.
    expect(yield* withToday(today({}), "7.25")).toBeUndefined();
    expect(yield* withToday(today({}), null)).toBeUndefined();
    expect(
      yield* balance({ _total_balance: 7.25, _currency: "CNY", _today: today({}) }),
    ).toBeUndefined();
    expect(yield* balance({ _total_balance: 7.25, _today: today({}) })).toBeUndefined();
    expect(yield* balance({ _total_balance: 7.25, _currency: "USD" }, null)).toBeUndefined();
    expect(
      yield* balance(
        { _total_balance: 7.25, _currency: "USD" },
        { updated_at: NOW_SECONDS - 600, error: "HTTP 401" },
      ),
    ).toEqual({ ...base, lastProbeFailed: true });
    for (const error of [null, "", false, 0]) {
      expect(
        yield* balance(
          { _total_balance: 7.25, _currency: "USD" },
          { updated_at: NOW_SECONDS - 600, error },
        ),
      ).toEqual(base);
    }

    // The day ends for the server once no time zone can still be in it; the balance lasts longer.
    yield* write(state());
    yield* TestClock.setTime(DAY_START + 25 * HOUR - 1);
    expect((yield* cache.read).deepseek?.spentToday).toBe(0);
    yield* TestClock.setTime(DAY_START + 25 * HOUR);
    expect((yield* cache.read).deepseek).toEqual({
      balance: 0,
      currency: "USD",
      checkedAt: "2026-12-13T17:50:00.000Z",
    });
    yield* TestClock.setTime(READ_AT + 7 * 24 * HOUR + 1);
    expect((yield* cache.read).deepseek).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

const providerRow = (instanceId: string, driver: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-13T17:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});

const limits = (windowCount: number): ServerProviderUsageLimits => ({
  checkedAt: "2026-12-13T17:50:00.000Z",
  windows: Array.from({ length: windowCount }, (_, index) => ({
    id: `window-${index}`,
    kind: "weekly",
    label: "Weekly",
    usedPercent: index,
  })),
});
const dashboardBalance = {
  balance: 0,
  currency: "USD",
  checkedAt: "2026-12-13T17:50:00.000Z",
  spentToday: 0,
  since: "2026-12-12T23:00:00.000Z",
} as const;
const snapshot: DashboardUsageSnapshot = {
  antigravity: limits(4),
  grok: limits(1),
  zai: limits(2),
  deepseek: dashboardBalance,
};

const dashboardOwners = (
  providers: ReadonlyArray<ServerProvider>,
  configs: Record<string, unknown> = {},
) =>
  withDashboardReadings(
    providers,
    snapshot,
    configs as ServerSettings["providerInstances"],
  ).flatMap((provider) =>
    provider.dashboardUsageLimits === undefined
      ? []
      : [[provider.instanceId, provider.dashboardUsageLimits.windows.length]],
  );

const glmConfig = {
  driver: "acpRegistry",
  config: { commandPath: "/usr/bin/glm-acp-agent" },
  environment: [{ name: "Z_AI_API_KEY", value: "", sensitive: true }],
};

it("attributes readings only to the default local Antigravity, Grok, and GLM instances", () => {
  const codex = { ...providerRow("codex", "codex"), usageLimits: limits(1) };
  const stale = {
    ...providerRow("antigravity-work", "antigravity"),
    dashboardUsageLimits: limits(1),
  };
  const providers = [
    providerRow("antigravity", "antigravity"),
    stale,
    providerRow("grok", "grok"),
    providerRow("glm-acp", "acpRegistry"),
    codex,
  ];
  const overlaid = withDashboardReadings(providers, snapshot, {
    "glm-acp": glmConfig,
  } as ServerSettings["providerInstances"]);
  expect(
    overlaid.flatMap((provider) =>
      provider.dashboardUsageLimits === undefined ? [] : [provider.instanceId],
    ),
  ).toEqual(["antigravity", "grok", "glm-acp"]);
  // Another account's row loses a stale reading; quota rows keep their own limits untouched.
  expect(overlaid[1]).toEqual(providerRow("antigravity-work", "antigravity"));
  expect(overlaid[4]).toBe(codex);
  // A GLM instance without stored configuration cannot prove its flavor.
  expect(dashboardOwners(providers)).toEqual([
    ["antigravity", 4],
    ["grok", 1],
  ]);
  // GLM settings card and runtime tuning variables keep the same Z.AI account and endpoint,
  // including an explicit Coding Plan `ACP_GLM_BASE_URL` saved by earlier versions.
  expect(
    dashboardOwners([providerRow("glm-acp", "acpRegistry")], {
      "glm-acp": {
        ...glmConfig,
        environment: [
          ...glmConfig.environment,
          {
            name: "ACP_GLM_BASE_URL",
            value: "https://api.z.ai/api/coding/paas/v4",
            sensitive: false,
          },
          { name: "ACP_GLM_MAX_TOKENS", value: "98304", sensitive: false },
          { name: "ACP_GLM_MAX_TURNS", value: "250", sensitive: false },
          { name: "acp_glm_stream_thinking", value: "false", sensitive: false },
        ],
      },
    }),
  ).toEqual([["glm-acp", 2]]);
  expect(
    dashboardOwners([providerRow("glm-acp", "acpRegistry")], {
      "glm-acp": {
        ...glmConfig,
        environment: [
          {
            name: "ACP_GLM_BASE_URL",
            value: "https://API.Z.AI:443/api/coding/paas/v4/",
            sensitive: false,
          },
          { name: "ACP_GLM_MAX_TOKENS", value: "65536", sensitive: false },
        ],
      },
    }),
  ).toEqual([["glm-acp", 2]]);
});

it("refuses readings when an instance id, driver, flavor, or account is ambiguous", () => {
  const rows = [
    providerRow("antigravity", "antigravity"),
    providerRow("grok", "grok"),
    providerRow("glm-acp", "acpRegistry"),
  ];
  // Wrong driver on a default id, and two rows claiming one id.
  expect(
    dashboardOwners([providerRow("antigravity", "codex"), rows[1]!, rows[1]!], {
      "glm-acp": glmConfig,
    }),
  ).toEqual([]);
  expect(dashboardOwners(rows, { grok: { driver: "codex" }, "glm-acp": glmConfig })).toEqual([
    ["antigravity", 4],
    ["glm-acp", 2],
  ]);
  expect(
    dashboardOwners(rows, {
      antigravity: { driver: "antigravity", config: { authMethod: "gemini-api-key" } },
      grok: {
        driver: "grok",
        environment: [{ name: "HOME", value: "/srv/other", sensitive: false }],
      },
      "glm-acp": { ...glmConfig, config: { commandPath: "/usr/bin/opencode" } },
    }),
  ).toEqual([]);
  expect(
    dashboardOwners(rows, {
      antigravity: {
        driver: "antigravity",
        environment: [{ name: "GEMINI_API_KEY", value: "", sensitive: true }],
      },
      "glm-acp": {
        ...glmConfig,
        environment: [
          { name: "Z_AI_BASE_URL", value: "https://example.invalid", sensitive: false },
        ],
      },
    }),
  ).toEqual([["grok", 1]]);
  for (const foreignVar of [
    { name: "ACP_GLM_BASE_URL", value: "https://api.z.ai/api/paas/v4", sensitive: false },
    { name: "ACP_GLM_BASE_URL", value: "https://example.invalid", sensitive: false },
    { name: "ACP_GLM_BASE_URL", value: "http://api.z.ai/api/coding/paas/v4", sensitive: false },
    {
      name: "ACP_GLM_BASE_URL",
      value: "https://api.z.ai/api/coding/paas/v4?other=1",
      sensitive: false,
    },
    { name: "ACP_GLM_BASE_URL", value: "", sensitive: false },
    { name: "XDG_CONFIG_HOME", value: "/srv/other-config", sensitive: false },
    { name: "HOME", value: "/srv/other", sensitive: false },
    { name: "ACP_GLM_SESSION_DIR", value: "/srv/other-sessions", sensitive: false },
    { name: "HTTPS_PROXY", value: "http://127.0.0.1:8080", sensitive: false },
  ]) {
    expect(
      dashboardOwners([providerRow("glm-acp", "acpRegistry")], {
        "glm-acp": { ...glmConfig, environment: [...glmConfig.environment, foreignVar] },
      }),
    ).toEqual([]);
  }
});

it("attributes the balance only to a saved native DeepSeek instance with its own key", () => {
  const deepseek = providerRow("deepseek", "deepseek");
  const staleBalance = { ...providerRow("deepseek-work", "deepseek"), dashboardBalance };
  const codex = { ...providerRow("codex", "codex"), usageLimits: limits(1) };
  const balanceOwners = (
    providers: ReadonlyArray<ServerProvider>,
    configs: Record<string, unknown> = {},
  ) =>
    withDashboardReadings(
      providers,
      snapshot,
      configs as ServerSettings["providerInstances"],
    ).flatMap((provider) => (provider.dashboardBalance === undefined ? [] : [provider.instanceId]));
  const keyed = {
    driver: "deepseek",
    config: { enabled: true },
    environment: [{ name: "DEEPSEEK_API_KEY", value: "", sensitive: true }],
  };

  // An unsaved default instance cannot hold a key, so it owns no account's balance.
  expect(balanceOwners([deepseek])).toEqual([]);
  expect(balanceOwners([deepseek], { deepseek: { driver: "deepseek" } })).toEqual(["deepseek"]);
  const overlaid = withDashboardReadings([deepseek, staleBalance, codex], snapshot, {
    deepseek: keyed,
    "deepseek-work": keyed,
  } as ServerSettings["providerInstances"]);
  expect(overlaid[0]).toEqual({ ...deepseek, dashboardBalance });
  // Quota and balance stay apart: neither reading lands in the other or in `usageLimits`.
  expect(overlaid[0]?.dashboardUsageLimits).toBeUndefined();
  expect(overlaid[0]?.usageLimits).toBeUndefined();
  expect(overlaid[1]).toEqual(providerRow("deepseek-work", "deepseek"));
  expect(overlaid[2]).toBe(codex);

  for (const foreign of [
    { ...keyed, driver: "acpRegistry" },
    {
      ...keyed,
      environment: [
        ...keyed.environment,
        { name: "DEEPSEEK_BASE_URL", value: "https://example.invalid", sensitive: false },
      ],
    },
    { ...keyed, environment: [{ name: "HOME", value: "/srv/other", sensitive: false }] },
    { ...keyed, config: { dshHomePath: "~/other-deepseek" } },
    { ...keyed, config: { maxSessionsPerProcess: 0 } },
  ]) {
    expect(balanceOwners([deepseek], { deepseek: foreign })).toEqual([]);
  }
  expect(balanceOwners([providerRow("deepseek", "acpRegistry")], { deepseek: keyed })).toEqual([]);
  expect(balanceOwners([deepseek, deepseek], { deepseek: keyed })).toEqual([]);
  // A blank home path is the default home.
  expect(
    balanceOwners([deepseek], { deepseek: { ...keyed, config: { dshHomePath: " " } } }),
  ).toEqual(["deepseek"]);
});

it.effect("reads only an owned regular file, and rereads it only when its metadata changes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* TestClock.setTime(NOW);
    const missingHome = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-dashboard-none-" });
    expect(yield* (yield* cacheIn(missingHome)).read).toEqual({});

    const { home, directory, filename, write } = yield* dashboardHome();
    yield* write(state());
    // Whole seconds survive the float conversion in utimes exactly.
    yield* fs.utimes(filename, NOW_SECONDS, NOW_SECONDS);
    const cache = yield* cacheIn(home);
    expect((yield* cache.read).antigravity?.windows[0]?.usedPercent).toBe(3.2);

    // Same identity, size, and mtime: the parsed state is reused without reading the file.
    yield* fs.writeFileString(filename, JSON.stringify(state()).replace('"pct":3.2', '"pct":4.2'));
    yield* fs.utimes(filename, NOW_SECONDS, NOW_SECONDS);
    expect((yield* cache.read).antigravity?.windows[0]?.usedPercent).toBe(3.2);
    yield* fs.utimes(filename, NOW_SECONDS, NOW_SECONDS + 60);
    expect((yield* cache.read).antigravity?.windows[0]?.usedPercent).toBe(4.2);

    const target = path.join(home, "target.json");
    yield* fs.writeFileString(target, JSON.stringify(state()));
    yield* fs.remove(filename);
    yield* fs.symlink(target, filename);
    expect(yield* cache.read).toEqual({});

    yield* write(" ".repeat(2 * 1024 * 1024 + 1));
    expect(yield* cache.read).toEqual({});

    const linkedHome = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-dashboard-link-" });
    yield* fs.makeDirectory(path.join(linkedHome, ".cache"));
    yield* fs.symlink(directory, path.join(linkedHome, ".cache", "ai-usage-widget"));
    yield* write(state());
    expect(yield* (yield* cacheIn(linkedHome)).read).toEqual({});
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("tells subscribers about refresh reads and watched replacements once each", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* TestClock.setTime(NOW);
    const { home, directory, filename, write } = yield* dashboardHome();
    yield* write(state());
    const watcherReady = yield* Queue.unbounded<void>();
    const fileEvents = yield* Queue.unbounded<void>();
    const cache = yield* cacheIn(home).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        watch: (watchedPath, options) =>
          fs
            .watch(watchedPath, {
              ...options,
              onReady: () => {
                options?.onReady?.();
                Queue.offerUnsafe(watcherReady, undefined);
              },
            })
            .pipe(
              Stream.tap((event) =>
                path.resolve(directory, event.path) === filename
                  ? Queue.offer(fileEvents, undefined)
                  : Effect.void,
              ),
            ),
      }),
    );
    const received = yield* Queue.unbounded<number | undefined>();
    const changes = yield* cache.subscribeChanges;
    expect((yield* cache.read).zai?.windows[0]?.usedPercent).toBe(16);
    yield* changes.pipe(
      Stream.runForEach((snapshot) => Queue.offer(received, snapshot.zai?.windows[0]?.usedPercent)),
      Effect.forkScoped,
    );
    expect(yield* Queue.take(received)).toBe(16);
    yield* Queue.take(watcherReady);

    // An unchanged reread publishes nothing; a refresh that sees new data publishes it.
    yield* cache.read;
    yield* write(state({ zai: { _five_hour_pct: 20, _week_pct: 66 } }));
    expect((yield* cache.read).zai?.windows[0]?.usedPercent).toBe(20);
    expect(yield* Queue.take(received)).toBe(20);

    // The watch reads a replacement once its events settle.
    yield* Queue.take(fileEvents);
    yield* write(state({ zai: { _five_hour_pct: 30, _week_pct: 66 } }));
    yield* Queue.take(fileEvents);
    yield* TestClock.adjust("150 millis");
    expect(yield* Queue.take(received)).toBe(30);
  }).pipe(Effect.provide(NodeServices.layer)),
);
