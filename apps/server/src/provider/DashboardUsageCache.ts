import {
  AntigravitySettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerProvider,
  type ServerProviderDashboardBalance,
  type ServerProviderUsageLimits,
  type ServerSettings,
} from "@hobotnica/contracts";
import { deepseekClient } from "@hobotnica/provider-deepseek/client";
import { DeepSeekSettings } from "@hobotnica/provider-deepseek/settings";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { readOwnedFile } from "../security/privateFile.ts";
import { GLM_API_KEY_NAMES } from "../settingsSecrets.ts";
import { GLM_ACP_INSTANCE_ID, isGlmAcpRepairCandidate } from "./GlmAcpDiscovery.ts";

/**
 * Display-only quota and balance readings that the local AI usage dashboard caches in
 * `~/.cache/ai-usage-widget/usage-state.json`. Hobotnica never runs the dashboard, never
 * reads its credentials, and never lets routing read these readings.
 */

const STATE_FILE_NAME = "usage-state.json";
// The dashboard also keeps 30 days of balance samples in this file.
const STATE_FILE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_TIMESTAMP_CHARS = 40;
const MAX_ANTIGRAVITY_ENTRIES = 32;
const DASHBOARD_READING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DASHBOARD_READING_MAX_SKEW_MS = 5 * 60 * 1000;
// No local day is longer than 25 hours, so an older day start cannot be today in any time zone.
const DASHBOARD_DAY_MAX_MS = 25 * 60 * 60 * 1000;
const DASHBOARD_BALANCE_CURRENCY = "USD";
const WATCH_DEBOUNCE = "150 millis";

const SESSION_MINS = 5 * 60;
const WEEKLY_MINS = 7 * 24 * 60;

type DashboardKey = "antigravity" | "grok" | "zai";

interface DashboardWindow {
  readonly id: string;
  readonly kind: "session" | "weekly";
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAtMs?: number;
  readonly windowDurationMins: number;
}

interface DashboardReading {
  readonly updatedAtMs: number;
  readonly failed: boolean;
  readonly windows: ReadonlyArray<DashboardWindow>;
}

interface DashboardBalanceReading {
  readonly updatedAtMs: number;
  readonly failed: boolean;
  readonly balance: number;
  /** The day the dashboard counted from, with its spend unless a top-up hid it. */
  readonly today?: { readonly sinceMs: number; readonly burn?: number; readonly topUp: boolean };
}

type DashboardUsageState = Partial<Record<DashboardKey, DashboardReading>> & {
  readonly deepseek?: DashboardBalanceReading;
};
export type DashboardUsageSnapshot = Partial<Record<DashboardKey, ServerProviderUsageLimits>> & {
  readonly deepseek?: ServerProviderDashboardBalance;
};

const EMPTY_STATE: DashboardUsageState = {};

const StateFile = Schema.Struct({
  _providers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  antigravity: Schema.optionalKey(Schema.Unknown),
  grok: Schema.optionalKey(Schema.Unknown),
  zai: Schema.optionalKey(Schema.Unknown),
  deepseek: Schema.optionalKey(Schema.Unknown),
});
const decodeStateFile = Schema.decodeUnknownOption(Schema.fromJsonString(StateFile));

const ProviderMeta = Schema.Struct({
  updated_at: Schema.Finite,
  error: Schema.optionalKey(Schema.Unknown),
});
const decodeProviderMeta = Schema.decodeUnknownOption(ProviderMeta);

const AntigravityState = Schema.Struct({ windows: Schema.Array(Schema.Unknown) });
const decodeAntigravityState = Schema.decodeUnknownOption(AntigravityState);

const AntigravityWindow = Schema.Struct({
  group: Schema.Literals(["gemini", "3p"]),
  window: Schema.Literals(["5h", "weekly"]),
  pct: Schema.Unknown,
  reset_at: Schema.optionalKey(Schema.Unknown),
});
const decodeAntigravityWindow = Schema.decodeUnknownOption(AntigravityWindow);

const FlatState = Schema.Struct({
  _five_hour_pct: Schema.optionalKey(Schema.Unknown),
  _five_hour_reset: Schema.optionalKey(Schema.Unknown),
  _week_pct: Schema.optionalKey(Schema.Unknown),
  _week_reset: Schema.optionalKey(Schema.Unknown),
});
const decodeFlatState = Schema.decodeUnknownOption(FlatState);

// Only these fields are read; the balance history and raw API objects beside them are ignored.
const DeepSeekState = Schema.Struct({
  _total_balance: Schema.Finite,
  _currency: Schema.Literal(DASHBOARD_BALANCE_CURRENCY),
  _today: Schema.optionalKey(Schema.Unknown),
});
const decodeDeepSeekState = Schema.decodeUnknownOption(DeepSeekState);

const DeepSeekToday = Schema.Struct({
  burn: Schema.NullOr(Schema.Unknown),
  currency: Schema.Literal(DASHBOARD_BALANCE_CURRENCY),
  since: Schema.Finite,
  top_up: Schema.Boolean,
});
const decodeDeepSeekToday = Schema.decodeUnknownOption(DeepSeekToday);

const decodePercent = Schema.decodeUnknownOption(Schema.Finite);
const decodeTimestamp = Schema.decodeUnknownOption(
  Schema.String.check(Schema.isMaxLength(MAX_TIMESTAMP_CHARS)),
);

// Python's isoformat can carry microseconds; the fraction is cut to what an instant holds.
const ISO_INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

/** Undefined for a missing or null reset, null for one that cannot be trusted. */
function resetInstantMs(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  const text = Option.getOrUndefined(decodeTimestamp(value));
  const match = text === undefined ? null : ISO_INSTANT.exec(text);
  if (!match) return null;
  const fraction = (match[2] ?? "").slice(0, 3).padEnd(3, "0");
  const instant = DateTime.make(`${match[1]}.${fraction}${match[3]}`);
  return Option.isSome(instant) ? DateTime.toEpochMillis(instant.value) : null;
}

function usedPercent(value: unknown): number | undefined {
  const percent = Option.getOrUndefined(decodePercent(value));
  if (percent === undefined || percent < 0) return undefined;
  return Math.min(100, percent);
}

function dashboardWindow(
  spec: Omit<DashboardWindow, "usedPercent" | "resetsAtMs">,
  percentValue: unknown,
  resetValue: unknown,
): DashboardWindow | undefined {
  const percent = usedPercent(percentValue);
  const resetsAtMs = resetInstantMs(resetValue);
  if (percent === undefined || resetsAtMs === null) return undefined;
  return {
    ...spec,
    usedPercent: percent,
    ...(resetsAtMs === undefined ? {} : { resetsAtMs }),
  };
}

const ANTIGRAVITY_WINDOWS = [
  { group: "gemini", window: "5h", id: "gemini-5h", label: "Gemini 5h" },
  { group: "gemini", window: "weekly", id: "gemini-weekly", label: "Gemini weekly" },
  { group: "3p", window: "5h", id: "third-party-5h", label: "Claude/GPT 5h" },
  { group: "3p", window: "weekly", id: "third-party-weekly", label: "Claude/GPT weekly" },
] as const;

function antigravityWindows(value: unknown): ReadonlyArray<DashboardWindow> {
  const state = Option.getOrUndefined(decodeAntigravityState(value));
  if (state === undefined) return [];
  const entries = state.windows
    .slice(0, MAX_ANTIGRAVITY_ENTRIES)
    .flatMap((entry) => Option.toArray(decodeAntigravityWindow(entry)));
  return ANTIGRAVITY_WINDOWS.flatMap((spec) => {
    // The first entry for a group and window wins, so ids stay distinct.
    const entry = entries.find(
      (candidate) => candidate.group === spec.group && candidate.window === spec.window,
    );
    if (entry === undefined) return [];
    const window = dashboardWindow(
      {
        id: spec.id,
        label: spec.label,
        ...(spec.window === "5h"
          ? { kind: "session", windowDurationMins: SESSION_MINS }
          : { kind: "weekly", windowDurationMins: WEEKLY_MINS }),
      },
      entry.pct,
      entry.reset_at,
    );
    return window === undefined ? [] : [window];
  });
}

function flatWindows(value: unknown, withSession: boolean): ReadonlyArray<DashboardWindow> {
  const state = Option.getOrUndefined(decodeFlatState(value));
  if (state === undefined) return [];
  const session = withSession
    ? dashboardWindow(
        { id: "five-hour", kind: "session", label: "5h", windowDurationMins: SESSION_MINS },
        state._five_hour_pct,
        state._five_hour_reset,
      )
    : undefined;
  const weekly = dashboardWindow(
    { id: "weekly", kind: "weekly", label: "Weekly", windowDurationMins: WEEKLY_MINS },
    state._week_pct,
    state._week_reset,
  );
  return [session, weekly].filter((window) => window !== undefined);
}

function readingFor(
  key: DashboardKey,
  meta: Readonly<Record<string, unknown>> | undefined,
  windows: ReadonlyArray<DashboardWindow>,
): DashboardReading | undefined {
  const decoded = Option.getOrUndefined(decodeProviderMeta(meta?.[key]));
  if (decoded === undefined || windows.length === 0) return undefined;
  const updatedAtMs = Math.round(decoded.updated_at * 1000);
  if (!Number.isSafeInteger(updatedAtMs) || updatedAtMs <= 0) return undefined;
  // The dashboard keeps the last good reading beside the failure; only the failure is told.
  const failed = decoded.error !== undefined && decoded.error !== null && decoded.error !== "";
  return { updatedAtMs, failed, windows };
}

const epochMillis = (seconds: number) => {
  const millis = Math.round(seconds * 1000);
  return Number.isSafeInteger(millis) && millis > 0 ? millis : undefined;
};

function deepSeekToday(value: unknown): DashboardBalanceReading["today"] {
  const today = Option.getOrUndefined(decodeDeepSeekToday(value));
  const sinceMs = today === undefined ? undefined : epochMillis(today.since);
  if (today === undefined || sinceMs === undefined) return undefined;
  // A top-up hides the day's spend, so its burn is never told as spend.
  if (today.top_up) return { sinceMs, topUp: true };
  const burn = Option.getOrUndefined(decodePercent(today.burn));
  return burn === undefined || burn < 0 ? undefined : { sinceMs, burn, topUp: false };
}

function deepSeekReading(
  meta: Readonly<Record<string, unknown>> | undefined,
  value: unknown,
): DashboardBalanceReading | undefined {
  const decoded = Option.getOrUndefined(decodeProviderMeta(meta?.["deepseek"]));
  const state = Option.getOrUndefined(decodeDeepSeekState(value));
  const updatedAtMs = decoded === undefined ? undefined : epochMillis(decoded.updated_at);
  if (decoded === undefined || state === undefined || updatedAtMs === undefined) return undefined;
  const today = deepSeekToday(state._today);
  return {
    updatedAtMs,
    failed: Boolean(decoded.error),
    balance: state._total_balance,
    ...(today === undefined ? {} : { today }),
  };
}

/**
 * Validates the dashboard's cache file, keeping only Antigravity, Grok, and Z.AI quotas and the
 * DeepSeek balance.
 */
function parseDashboardUsageState(text: string): DashboardUsageState {
  const file = Option.getOrUndefined(decodeStateFile(text));
  if (file === undefined) return EMPTY_STATE;
  const meta = file._providers;
  const antigravity = readingFor("antigravity", meta, antigravityWindows(file.antigravity));
  const grok = readingFor("grok", meta, flatWindows(file.grok, false));
  const zai = readingFor("zai", meta, flatWindows(file.zai, true));
  const deepseek = deepSeekReading(meta, file.deepseek);
  return {
    ...(antigravity === undefined ? {} : { antigravity }),
    ...(grok === undefined ? {} : { grok }),
    ...(zai === undefined ? {} : { zai }),
    ...(deepseek === undefined ? {} : { deepseek }),
  };
}

const isoAt = (epochMillis: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMillis));

const freshReading = (updatedAtMs: number, nowMs: number) => {
  const ageMs = nowMs - updatedAtMs;
  return ageMs >= -DASHBOARD_READING_MAX_SKEW_MS && ageMs <= DASHBOARD_READING_MAX_AGE_MS;
};

/**
 * Today's figures need a day that holds both the reading and now; the cockpit drops them at the
 * viewer's own midnight, which the server cannot know.
 */
function projectDashboardBalance(
  reading: DashboardBalanceReading | undefined,
  nowMs: number,
): ServerProviderDashboardBalance | undefined {
  if (reading === undefined || !freshReading(reading.updatedAtMs, nowMs)) return undefined;
  const today = reading.today;
  const current =
    today !== undefined &&
    today.sinceMs <= reading.updatedAtMs + DASHBOARD_READING_MAX_SKEW_MS &&
    today.sinceMs <= nowMs + DASHBOARD_READING_MAX_SKEW_MS &&
    nowMs - today.sinceMs < DASHBOARD_DAY_MAX_MS
      ? today
      : undefined;
  return {
    balance: reading.balance,
    currency: DASHBOARD_BALANCE_CURRENCY,
    checkedAt: isoAt(reading.updatedAtMs),
    ...(current?.burn === undefined ? {} : { spentToday: current.burn }),
    ...(current === undefined ? {} : { since: isoAt(current.sinceMs) }),
    ...(current?.topUp === true ? { topUp: true } : {}),
    ...(reading.failed ? { lastProbeFailed: true } : {}),
  };
}

/**
 * A reading lasts while the window it describes can still be current: until its reset, or for
 * the window's length when it names no reset, and never past seven days or from the future.
 */
function projectDashboardUsage(state: DashboardUsageState, nowMs: number): DashboardUsageSnapshot {
  const snapshot: Partial<Record<DashboardKey, ServerProviderUsageLimits>> = {};
  for (const key of ["antigravity", "grok", "zai"] as const) {
    const reading = state[key];
    if (reading === undefined || !freshReading(reading.updatedAtMs, nowMs)) continue;
    const ageMs = nowMs - reading.updatedAtMs;
    const windows = reading.windows.filter((window) =>
      window.resetsAtMs === undefined
        ? ageMs < window.windowDurationMins * 60_000
        : window.resetsAtMs > nowMs,
    );
    if (windows.length === 0) continue;
    snapshot[key] = {
      checkedAt: isoAt(reading.updatedAtMs),
      windows: windows.map(({ resetsAtMs, ...window }) => ({
        ...window,
        ...(resetsAtMs === undefined ? {} : { resetsAt: isoAt(resetsAtMs) }),
      })),
      ...(reading.failed ? { lastProbeFailed: true as const } : {}),
    };
  }
  const deepseek = projectDashboardBalance(state.deepseek, nowMs);
  return deepseek === undefined ? snapshot : { ...snapshot, deepseek };
}

const antigravityDriver = ProviderDriverKind.make("antigravity");
const grokDriver = ProviderDriverKind.make("grok");
const acpRegistryDriver = ProviderDriverKind.make("acpRegistry");
const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);
const decodeDeepSeekSettings = Schema.decodeUnknownOption(DeepSeekSettings);
const DEEPSEEK_API_KEY_NAME = deepseekClient.environmentFields[0].name;
const GLM_BASE_URL_ENV_NAME = "ACP_GLM_BASE_URL";
const GLM_CODING_PLAN_BASE_URL = "https://api.z.ai/api/coding/paas/v4";

// Non-account `glm-acp-agent` runtime tuning variables (including the GLM settings card's own
// `ACP_GLM_MAX_TOKENS` and `ACP_GLM_MAX_TURNS`) stay on the default Z.AI account and endpoint;
// non-default endpoints, credential/home overrides, and unknown variables remain rejected.
const GLM_DASHBOARD_ALLOWED_ENV_NAMES: ReadonlySet<string> = new Set([
  ...GLM_API_KEY_NAMES,
  "ACP_GLM_MAX_TOKENS",
  "ACP_GLM_MAX_TURNS",
  "ACP_GLM_MODEL",
  "ACP_GLM_AVAILABLE_MODELS",
  "ACP_GLM_COMMAND_TIMEOUT_MS",
  "ACP_GLM_COMMAND_OUTPUT_LIMIT_BYTES",
  "ACP_GLM_TOOL_RESULT_LIMIT_BYTES",
  "ACP_GLM_READ_FILE_LIMIT_BYTES",
  "ACP_GLM_LIST_FILES_MAX_ENTRIES",
  "ACP_GLM_LIST_FILES_LIMIT_BYTES",
  "ACP_GLM_THINKING",
  "ACP_GLM_STREAM_THINKING",
  "ACP_GLM_STREAM_IDLE_TIMEOUT_MS",
  "ACP_GLM_PROMPT_IMAGES",
  "ACP_GLM_DEBUG",
]);

// Earlier GLM settings saves wrote the default Coding Plan URL into `ACP_GLM_BASE_URL`; keeping
// that exact endpoint still targets the same Coding Plan quota the dashboard reports.
function isDefaultGlmCodingPlanBaseUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!URL.canParse(trimmed)) return false;
  const parsed = new URL(trimmed);
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return false;
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.href === GLM_CODING_PLAN_BASE_URL;
}

function isAllowedGlmDashboardEnv(variable: {
  readonly name: string;
  readonly value: unknown;
}): boolean {
  const name = variable.name.trim().toUpperCase();
  if (GLM_DASHBOARD_ALLOWED_ENV_NAMES.has(name)) return true;
  return name === GLM_BASE_URL_ENV_NAME && isDefaultGlmCodingPlanBaseUrl(variable.value);
}

const environmentNames = (entry: ProviderInstanceConfig) =>
  (entry.environment ?? []).map((variable) => variable.name.toUpperCase());

/**
 * The dashboard reads the machine's own sign-ins, so its readings belong only to the default
 * instance that uses them: overridden environments or other sign-in methods may be other accounts.
 */
const DASHBOARD_TARGETS: ReadonlyArray<{
  readonly key: keyof DashboardUsageSnapshot;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly hasDefaultEntry: boolean;
  readonly accepts: (instanceId: ProviderInstanceId, entry: ProviderInstanceConfig) => boolean;
}> = [
  {
    key: "antigravity",
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: antigravityDriver,
    hasDefaultEntry: true,
    accepts: (_, entry) =>
      environmentNames(entry).length === 0 &&
      Option.exists(
        decodeAntigravitySettings(entry.config ?? {}),
        (settings) => settings.authMethod === "oauth-personal",
      ),
  },
  {
    key: "grok",
    instanceId: ProviderInstanceId.make("grok"),
    driver: grokDriver,
    hasDefaultEntry: true,
    accepts: (_, entry) => environmentNames(entry).length === 0,
  },
  {
    key: "zai",
    instanceId: GLM_ACP_INSTANCE_ID,
    driver: acpRegistryDriver,
    hasDefaultEntry: false,
    accepts: (instanceId, entry) =>
      isGlmAcpRepairCandidate(instanceId, entry) &&
      (entry.environment ?? []).every(isAllowedGlmDashboardEnv),
  },
  {
    // DeepSeek takes its key only from the instance, so only a saved native instance with no
    // other endpoint, variable, or private home can be the dashboard's account.
    key: "deepseek",
    instanceId: ProviderInstanceId.make("deepseek"),
    driver: deepseekClient.driverKind,
    hasDefaultEntry: false,
    accepts: (_, entry) =>
      environmentNames(entry).every((name) => name === DEEPSEEK_API_KEY_NAME) &&
      Option.exists(
        decodeDeepSeekSettings(entry.config ?? {}),
        (settings) => !settings.dshHomePath?.trim(),
      ),
  },
];

/** Puts each reading on its one owning instance and clears it from every other provider. */
export function withDashboardReadings(
  providers: ReadonlyArray<ServerProvider>,
  snapshot: DashboardUsageSnapshot,
  instanceConfigs: ServerSettings["providerInstances"],
): ReadonlyArray<ServerProvider> {
  const owned = new Map<ProviderInstanceId, ServerProviderUsageLimits>();
  const balances = new Map<ProviderInstanceId, ServerProviderDashboardBalance>();
  for (const target of DASHBOARD_TARGETS) {
    if (snapshot[target.key] === undefined) continue;
    const entry = Object.hasOwn(instanceConfigs, target.instanceId)
      ? instanceConfigs[target.instanceId]
      : target.hasDefaultEntry
        ? { driver: target.driver }
        : undefined;
    const rows = providers.filter((provider) => provider.instanceId === target.instanceId);
    if (
      entry === undefined ||
      entry.driver !== target.driver ||
      rows.length !== 1 ||
      rows[0]?.driver !== target.driver ||
      !target.accepts(target.instanceId, entry)
    ) {
      continue;
    }
    if (target.key === "deepseek") {
      if (snapshot.deepseek !== undefined) balances.set(target.instanceId, snapshot.deepseek);
    } else {
      const limits = snapshot[target.key];
      if (limits !== undefined) owned.set(target.instanceId, limits);
    }
  }
  return providers.map((provider) => {
    const limits = owned.get(provider.instanceId);
    const balance = balances.get(provider.instanceId);
    if (
      limits === undefined &&
      balance === undefined &&
      provider.dashboardUsageLimits === undefined &&
      provider.dashboardBalance === undefined
    ) {
      return provider;
    }
    const { dashboardUsageLimits: _limits, dashboardBalance: _balance, ...rest } = provider;
    return {
      ...rest,
      ...(limits === undefined ? {} : { dashboardUsageLimits: limits }),
      ...(balance === undefined ? {} : { dashboardBalance: balance }),
    };
  });
}

const sameSnapshot = (left: DashboardUsageSnapshot, right: DashboardUsageSnapshot) =>
  JSON.stringify(left) === JSON.stringify(right);

export class DashboardUsageCache extends Context.Service<
  DashboardUsageCache,
  {
    /** Reads the cache file when its identity changed and tells subscribers about a new snapshot. */
    readonly read: Effect.Effect<DashboardUsageSnapshot>;
    /** Snapshots after this subscription, from any read or a change while the stream runs. */
    readonly subscribeChanges: Effect.Effect<
      Stream.Stream<DashboardUsageSnapshot>,
      never,
      Scope.Scope
    >;
  }
>()("hobotnica/provider/DashboardUsageCache") {}

const make = Effect.fn("DashboardUsageCache.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const uid = yield* HostProcess.UserId;
  const directory = path.resolve(home, ".cache", "ai-usage-widget");
  const filename = path.join(directory, STATE_FILE_NAME);
  const parsed = yield* Ref.make<{ readonly identity: string; state: DashboardUsageState }>({
    identity: "",
    state: EMPTY_STATE,
  });
  const published = yield* Ref.make<DashboardUsageSnapshot>({});
  const changes = yield* Effect.acquireRelease(
    PubSub.sliding<DashboardUsageSnapshot>(1),
    PubSub.shutdown,
  );
  const readLock = yield* Semaphore.make(1);

  const ownedDirectory = fs.lstat(directory).pipe(
    Effect.map((info) => info.type === "Directory" && Option.getOrUndefined(info.uid) === uid),
    Effect.orElseSucceed(() => false),
  );

  // Metadata decides whether the file is read: repeated events on an unchanged file cost one lstat.
  const loadState = readLock.withPermits(1)(
    Effect.gen(function* () {
      if (uid === undefined || !(yield* ownedDirectory)) return EMPTY_STATE;
      const info = yield* fs.lstat(filename).pipe(Effect.option);
      if (
        Option.isNone(info) ||
        info.value.type !== "File" ||
        Option.getOrUndefined(info.value.uid) !== uid ||
        Number(info.value.size) > STATE_FILE_MAX_BYTES
      ) {
        return EMPTY_STATE;
      }
      const identity = [
        info.value.dev,
        Option.getOrUndefined(info.value.ino),
        info.value.size,
        Option.getOrUndefined(info.value.mtime)?.getTime(),
      ].join(":");
      const cached = yield* Ref.get(parsed);
      if (cached.identity === identity) return cached.state;
      const state = yield* readOwnedFile(filename, uid, STATE_FILE_MAX_BYTES).pipe(
        Effect.map(parseDashboardUsageState),
        Effect.orElseSucceed(() => EMPTY_STATE),
      );
      yield* Ref.set(parsed, { identity, state });
      return state;
    }),
  );

  const read = Effect.gen(function* () {
    const state = yield* loadState;
    const snapshot = projectDashboardUsage(state, DateTime.toEpochMillis(yield* DateTime.now));
    const changed = yield* Ref.modify(published, (previous) =>
      sameSnapshot(previous, snapshot) ? [false, previous] : [true, snapshot],
    );
    if (changed) yield* PubSub.publish(changes, snapshot);
    return snapshot;
  }).pipe(Effect.withSpan("DashboardUsageCache.read"));

  // Lives only while a config stream runs. A missing or unsafe directory leaves refresh-only reads.
  const watchFile = Stream.unwrap(
    Effect.gen(function* () {
      if (uid === undefined || !(yield* ownedDirectory)) return Stream.empty;
      const ready = yield* Deferred.make<void>();
      return Stream.merge(
        // A change between the caller's first read and the watch's start is read here.
        Stream.fromEffect(Deferred.await(ready)),
        fs.watch(directory, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) }).pipe(
          Stream.filter((event) => path.resolve(directory, event.path) === filename),
          Stream.as(undefined),
          Stream.debounce(WATCH_DEBOUNCE),
        ),
      ).pipe(Stream.catch(() => Stream.empty));
    }),
  ).pipe(Stream.mapEffect(() => read));

  const subscribeChanges = PubSub.subscribe(changes).pipe(
    Effect.map((subscription) =>
      Stream.merge(Stream.fromSubscription(subscription), watchFile.pipe(Stream.drain)),
    ),
  );

  return DashboardUsageCache.of({ read, subscribeChanges });
});

export const layer = Layer.effect(DashboardUsageCache, make());
