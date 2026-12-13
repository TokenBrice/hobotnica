import type {
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireServerSettings,
  WireTeamRoster,
  WireTeamRosterSeat,
} from "@hobotnica/contracts/cockpitWireTypes";

import { getT, type Translator } from "../../i18n/index.ts";
import {
  attributeProvider,
  selectFleetIndex,
  selectFleetScope,
  type FleetIndexSourceState,
  type FleetProviderAttribution,
  type FleetTask,
} from "../../state/fleetIndex.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import {
  resolveProviderIdentityMeta,
  type QuotaMicroBarWindow,
} from "../../state/providerOptions.ts";
import { displayQuotaWindows } from "../../state/quotaDisplay.ts";
import { parseIsoMs } from "../../state/valueHelpers.ts";

/* Pure Neural Grid model: provider sources, owning root consumers and the routes between them. */

export type GridSourceKind = "instance" | "missing" | "inherited" | "unknown";
export type GridAttribution = "exact" | "inferred" | "missing" | "unknown";

export interface GridSourceRef {
  readonly key: string;
  readonly attribution: GridAttribution;
}

export interface GridSource {
  readonly key: string;
  readonly kind: GridSourceKind;
  readonly provider: WireProviderStatus | null;
  /** Reported instance id for instance and missing sources. */
  readonly instanceId: string | null;
  readonly label: string;
  readonly colorVar: string;
}

const UNKNOWN_SOURCE_KEY = "unknown";
const INHERITED_SOURCE_KEY = "inherited";

export const instanceSourceKey = (instanceId: string) => `instance:${instanceId}`;
export const missingSourceKey = (instanceId: string) => `missing:${instanceId}`;

/** Maps the shared fleet attribution onto Grid source keys; an unconfigured ID stays visible. */
function toSourceRef(attribution: FleetProviderAttribution): GridSourceRef {
  switch (attribution.kind) {
    case "exact":
    case "inferred":
      return { key: instanceSourceKey(attribution.instanceId), attribution: attribution.kind };
    case "reported":
      return { key: missingSourceKey(attribution.instanceId), attribution: "missing" };
    case "unknown":
      return { key: UNKNOWN_SOURCE_KEY, attribution: "unknown" };
  }
}

function resolveSourceRef(
  providers: ReadonlyArray<Pick<WireProviderStatus, "instanceId" | "driver">>,
  instanceId: string | null | undefined,
  driver: string | null | undefined,
): GridSourceRef {
  return toSourceRef(
    attributeProvider(
      { providerInstanceId: instanceId || null, providerDriver: driver || null },
      providers,
    ),
  );
}

export function sourceFromKey(
  key: string,
  providers: ReadonlyArray<WireProviderStatus>,
): GridSource {
  if (key.startsWith("instance:")) {
    const instanceId = key.slice("instance:".length);
    const provider = providers.find((entry) => entry.instanceId === instanceId) ?? null;
    const meta = resolveProviderIdentityMeta(provider?.driver ?? null, instanceId);
    return {
      key,
      kind: "instance",
      provider,
      instanceId,
      label:
        provider?.displayName ??
        (meta.key === "custom" || provider === null ? instanceId : meta.label),
      colorVar: meta.colorVar,
    };
  }
  if (key.startsWith("missing:")) {
    const instanceId = key.slice("missing:".length);
    return {
      key,
      kind: "missing",
      provider: null,
      instanceId,
      label: instanceId,
      colorVar: "var(--status-failed)",
    };
  }
  if (key === INHERITED_SOURCE_KEY) {
    return {
      key,
      kind: "inherited",
      provider: null,
      instanceId: null,
      label: getT("grid")("Inherited"),
      colorVar: "var(--ink-muted)",
    };
  }
  return {
    key: UNKNOWN_SOURCE_KEY,
    kind: "unknown",
    provider: null,
    instanceId: null,
    label: getT("grid")("Unknown provider"),
    colorVar: "var(--ink-muted)",
  };
}

export interface GridSeat {
  readonly task: FleetTask;
  readonly agent: FleetAgentEntry;
  readonly source: GridSourceRef;
  readonly paused: boolean;
  readonly pending: number;
}

export interface GridConsumer {
  readonly threadId: string;
  /** Listed root; null for an owner whose chain the shell cannot resolve. */
  readonly thread: WireOrchestrationV2ThreadShell | null;
  readonly title: string;
  readonly projectId: string | null;
  readonly projectTitle: string;
  /** Present while the root itself has a run or is limited. */
  readonly root: GridSourceRef | null;
  readonly rootRunning: boolean;
  readonly limited: boolean;
  readonly seats: ReadonlyArray<GridSeat>;
  readonly activeSeatCount: number;
  readonly pausedSeatCount: number;
  /** Live children the shell counts but no loaded fleet reports, so no provider is known. */
  readonly unreportedSeatCount: number;
  /** Operator requests on the root and its children; paused tasks are not requests. */
  readonly pending: number;
  /** Seats with at least one request, apart from the request count. */
  readonly pendingSeatCount: number;
  readonly updatedAtMs: number;
}

export interface GridEdge {
  readonly sourceKey: string;
  readonly consumerId: string;
  readonly root: boolean;
  readonly active: number;
  readonly paused: number;
  readonly limited: boolean;
}

export interface GridSourceLoad {
  readonly roots: number;
  readonly activeSeats: number;
  readonly pausedSeats: number;
  readonly pending: number;
  readonly limitedRoots: number;
  readonly inferredSeats: number;
}

export interface GridWorkload {
  readonly consumers: ReadonlyArray<GridConsumer>;
  readonly edges: ReadonlyArray<GridEdge>;
  /** Keys of sources that only exist because something reported them (missing or unknown). */
  readonly extraSourceKeys: ReadonlyArray<string>;
  readonly loadBySource: ReadonlyMap<string, GridSourceLoad>;
  readonly totals: {
    /** Roots with a run or a limit; each also counts once on its provider. */
    readonly roots: number;
    readonly activeSeats: number;
    readonly pausedSeats: number;
    readonly unreportedSeats: number;
    readonly pending: number;
    readonly pendingSeats: number;
    readonly limited: number;
    /** Requests outside the project scope, so a filter never hides them silently. */
    readonly pendingElsewhere: number;
  };
}

export type GridWorkloadState = FleetIndexSourceState;

const EMPTY_LOAD: GridSourceLoad = {
  roots: 0,
  activeSeats: 0,
  pausedSeats: 0,
  pending: 0,
  limitedRoots: 0,
  inferredSeats: 0,
};

function isLimitedRoot(thread: WireOrchestrationV2ThreadShell): boolean {
  return thread.status === "failed" && thread.lastErrorClass === "usage_limit";
}

function toSeat(task: FleetTask): GridSeat {
  return {
    task,
    agent: task.agent,
    source: toSourceRef(task.provider),
    paused: task.agent.isPaused,
    pending: task.agent.operatorPendingActionCount,
  };
}

function seatCounts(seats: ReadonlyArray<GridSeat>) {
  const paused = seats.filter((seat) => seat.paused).length;
  return {
    activeSeatCount: seats.length - paused,
    pausedSeatCount: paused,
    seatPending: seats.reduce((total, seat) => total + seat.pending, 0),
    pendingSeatCount: seats.filter((seat) => seat.pending > 0).length,
  };
}

/** Every live consumer of the shared fleet index, before project scoping. */
function buildConsumers(state: GridWorkloadState, t: Translator): ReadonlyArray<GridConsumer> {
  const scope = selectFleetScope(selectFleetIndex(state), { includeSettled: true });
  const projectTitle = (projectId: string | null, fallback: string) =>
    (projectId === null ? undefined : state.shell.projectsById[projectId]?.title) ?? fallback;
  const consumers: GridConsumer[] = [];
  for (const root of scope.roots) {
    const { thread } = root;
    const limited = isLimitedRoot(thread);
    // Settled roots stay out of live load unless a quota limit needs recovery.
    if (root.settled && !limited) continue;
    const seats = root.liveTasks.map(toSeat);
    const counts = seatCounts(seats);
    // Shell child attention covers children whose fleet is not loaded; never add both.
    const pending =
      root.ownRequestCount + Math.max(counts.seatPending, root.attention.childRequestCount);
    if (
      seats.length === 0 &&
      !limited &&
      !root.running &&
      pending === 0 &&
      root.unreportedTaskCount === 0
    ) {
      continue;
    }
    consumers.push({
      threadId: thread.id,
      thread,
      title: thread.title,
      projectId: thread.projectId,
      projectTitle: projectTitle(thread.projectId, thread.projectId),
      root: root.running || limited ? toSourceRef(root.rootProvider) : null,
      rootRunning: root.running,
      limited,
      seats,
      activeSeatCount: counts.activeSeatCount,
      pausedSeatCount: counts.pausedSeatCount,
      unreportedSeatCount: root.unreportedTaskCount,
      pending,
      pendingSeatCount: counts.pendingSeatCount,
      updatedAtMs: parseIsoMs(thread.updatedAt) ?? 0,
    });
  }
  // Orphans group under their reporting owner, never under a guessed root.
  const orphansByOwner = new Map<string, FleetTask[]>();
  for (const task of scope.unowned) {
    const list = orphansByOwner.get(task.owningThreadId);
    if (list === undefined) orphansByOwner.set(task.owningThreadId, [task]);
    else list.push(task);
  }
  for (const [ownerId, tasks] of orphansByOwner) {
    const seats = tasks.map(toSeat);
    const counts = seatCounts(seats);
    const owner = state.shell.threadsById[ownerId];
    const projectId = tasks[0]!.projectId;
    consumers.push({
      threadId: ownerId,
      thread: null,
      title: owner?.title ?? ownerId,
      projectId,
      projectTitle: projectTitle(projectId, t("Owner not loaded")),
      root: null,
      rootRunning: false,
      limited: false,
      seats,
      activeSeatCount: counts.activeSeatCount,
      pausedSeatCount: counts.pausedSeatCount,
      unreportedSeatCount: 0,
      pending: counts.seatPending,
      pendingSeatCount: counts.pendingSeatCount,
      updatedAtMs: 0,
    });
  }
  return consumers;
}

/**
 * Live consumers in scope, from the same reconciled fleet index as the map: unsettled roots with
 * a run, requests or live seats, limited roots, and orphan owners whose chain cannot resolve.
 */
export function selectGridWorkload(
  state: GridWorkloadState,
  projectId: string | null,
  t: Translator = getT("grid"),
): GridWorkload {
  const { providers } = state;
  const all = buildConsumers(state, t);
  const consumers = (
    projectId === null ? [...all] : all.filter((consumer) => consumer.projectId === projectId)
  ).toSorted(
    (left, right) =>
      Number(right.limited) - Number(left.limited) ||
      right.pending - left.pending ||
      right.seats.length - left.seats.length ||
      right.updatedAtMs - left.updatedAtMs ||
      left.threadId.localeCompare(right.threadId),
  );

  const edgeMap = new Map<string, GridEdge>();
  const load = new Map<string, GridSourceLoad>();
  const bump = (key: string, patch: Partial<GridSourceLoad>) => {
    const current = load.get(key) ?? EMPTY_LOAD;
    load.set(key, {
      roots: current.roots + (patch.roots ?? 0),
      activeSeats: current.activeSeats + (patch.activeSeats ?? 0),
      pausedSeats: current.pausedSeats + (patch.pausedSeats ?? 0),
      pending: current.pending + (patch.pending ?? 0),
      limitedRoots: current.limitedRoots + (patch.limitedRoots ?? 0),
      inferredSeats: current.inferredSeats + (patch.inferredSeats ?? 0),
    });
  };
  const edgeFor = (sourceKey: string, consumerId: string) => {
    const id = `${sourceKey}\u0000${consumerId}`;
    const edge = edgeMap.get(id) ?? {
      sourceKey,
      consumerId,
      root: false,
      active: 0,
      paused: 0,
      limited: false,
    };
    return { id, edge };
  };
  for (const consumer of consumers) {
    if (consumer.root !== null) {
      const { id, edge } = edgeFor(consumer.root.key, consumer.threadId);
      edgeMap.set(id, { ...edge, root: true, limited: consumer.limited });
      bump(consumer.root.key, { roots: 1, limitedRoots: consumer.limited ? 1 : 0 });
    }
    for (const seat of consumer.seats) {
      const { id, edge } = edgeFor(seat.source.key, consumer.threadId);
      edgeMap.set(id, {
        ...edge,
        active: edge.active + (seat.paused ? 0 : 1),
        paused: edge.paused + (seat.paused ? 1 : 0),
      });
      bump(seat.source.key, {
        activeSeats: seat.paused ? 0 : 1,
        pausedSeats: seat.paused ? 1 : 0,
        pending: seat.pending,
        inferredSeats: seat.source.attribution === "inferred" ? 1 : 0,
      });
    }
  }
  const known = new Set(providers.map((provider) => instanceSourceKey(provider.instanceId)));
  const extraSourceKeys = [...load.keys()]
    .filter((key) => !known.has(key))
    .toSorted((left, right) =>
      left === UNKNOWN_SOURCE_KEY
        ? 1
        : right === UNKNOWN_SOURCE_KEY
          ? -1
          : left.localeCompare(right),
    );
  const sum = (list: ReadonlyArray<GridConsumer>, pick: (consumer: GridConsumer) => number) =>
    list.reduce((total, consumer) => total + pick(consumer), 0);
  const pending = sum(consumers, (consumer) => consumer.pending);
  return {
    consumers,
    edges: [...edgeMap.values()],
    extraSourceKeys,
    loadBySource: load,
    totals: {
      roots: consumers.filter((consumer) => consumer.root !== null).length,
      activeSeats: sum(consumers, (consumer) => consumer.activeSeatCount),
      pausedSeats: sum(consumers, (consumer) => consumer.pausedSeatCount),
      unreportedSeats: sum(consumers, (consumer) => consumer.unreportedSeatCount),
      pending,
      pendingSeats: sum(consumers, (consumer) => consumer.pendingSeatCount),
      limited: consumers.filter((consumer) => consumer.limited).length,
      pendingElsewhere: sum(all, (consumer) => consumer.pending) - pending,
    },
  };
}

export function sourceLoad(workload: GridWorkload, key: string): GridSourceLoad {
  return workload.loadBySource.get(key) ?? EMPTY_LOAD;
}

export type QuotaReadoutState =
  | "reported"
  | "limited"
  | "unknown"
  | "unauthenticated"
  | "refresh-failed"
  | "unsupported";

export interface QuotaReadout {
  readonly state: QuotaReadoutState;
  readonly word: string;
  readonly source: "provider" | "dashboard";
  readonly dialWindows: ReadonlyArray<QuotaMicroBarWindow>;
  readonly windows: ReadonlyArray<QuotaMicroBarWindow>;
  readonly tightest: QuotaMicroBarWindow | null;
  readonly checkedAt: string | null;
  /** The provider's last probe failed while older windows are still shown. */
  readonly lastProbeFailed: boolean;
}

const QUOTA_WORD: Readonly<Record<QuotaReadoutState, string>> = {
  reported: "Reported",
  limited: "Limited",
  unknown: "Quota unknown",
  unauthenticated: "Not authenticated",
  "refresh-failed": "Refresh failed",
  unsupported: "Not reported by this CLI",
};

const KNOWN_QUOTA_WINDOW_LABELS: ReadonlySet<string> = new Set([
  "Gemini 5h",
  "Gemini weekly",
  "Claude/GPT 5h",
  "Claude/GPT weekly",
  "5h",
  "7d",
  "30d",
  "Session",
  "Weekly",
  "Monthly",
  "Monthly credit limit",
  "Monthly spend",
]);

/** Translates server-defined Caelestia/provider quota labels only; arbitrary labels pass through. */
export function formatQuotaWindowLabel(label: string, t: Translator = getT("grid")): string {
  if (KNOWN_QUOTA_WINDOW_LABELS.has(label)) return t(label);
  if (label.startsWith("Weekly · ")) {
    const scope = label.slice("Weekly · ".length);
    if (scope.length > 0) return t("Weekly · {scope}", { scope });
  }
  return label;
}

const RESET_DAYS_HOURS = /^(\d+)d (\d+)h$/u;
const RESET_DAYS = /^(\d+)d$/u;
const RESET_HOURS_MINUTES = /^(\d+)h (\d+)m$/u;
const RESET_HOURS = /^(\d+)h$/u;
const RESET_MINUTES = /^(\d+)m$/u;

export function formatResetDuration(duration: string, t: Translator = getT("grid")): string {
  if (duration === "now") return t("now");
  if (duration === "<1m") return t("<1m");
  let match = RESET_DAYS_HOURS.exec(duration);
  if (match !== null) return t("{days}d {hours}h", { days: match[1]!, hours: match[2]! });
  match = RESET_DAYS.exec(duration);
  if (match !== null) return t("{days}d", { days: match[1]! });
  match = RESET_HOURS_MINUTES.exec(duration);
  if (match !== null) return t("{hours}h {minutes}m", { hours: match[1]!, minutes: match[2]! });
  match = RESET_HOURS.exec(duration);
  if (match !== null) return t("{hours}h", { hours: match[1]! });
  match = RESET_MINUTES.exec(duration);
  if (match !== null) return t("{minutes}m", { minutes: match[1]! });
  return duration;
}

function tightestQuotaWindow(
  windows: ReadonlyArray<QuotaMicroBarWindow>,
): QuotaMicroBarWindow | null {
  let tightest: QuotaMicroBarWindow | null = null;
  for (const window of windows) {
    if (tightest === null || window.remainingPercent < tightest.remainingPercent) tightest = window;
  }
  return tightest;
}

export function readQuota(provider: WireProviderStatus | null, model?: string): QuotaReadout {
  const { windows, dialWindows, limits, dashboard } = displayQuotaWindows(provider, model);
  const tightest = tightestQuotaWindow(dialWindows);
  const state: QuotaReadoutState =
    provider?.auth.status === "unauthenticated"
      ? "unauthenticated"
      : tightest !== null
        ? tightest.remainingPercent <= 0
          ? "limited"
          : "reported"
        : limits?.unavailable?.reason === "probeFailed" || limits?.lastProbeFailed === true
          ? "refresh-failed"
          : limits?.unavailable?.reason === "unsupported"
            ? "unsupported"
            : "unknown";
  return {
    state,
    word: getT("grid")(QUOTA_WORD[state]),
    source: dashboard ? "dashboard" : "provider",
    dialWindows,
    windows,
    tightest,
    checkedAt: limits?.checkedAt ?? null,
    lastProbeFailed: limits?.lastProbeFailed === true && windows.length > 0,
  };
}

export function formatAge(fromIso: string | null, nowMs: number): string | null {
  const fromMs = parseIsoMs(fromIso);
  if (fromMs === null) return null;
  const t = getT("grid");
  const minutes = Math.max(0, Math.floor((nowMs - fromMs) / 60_000));
  if (minutes < 1) return t("just now");
  if (minutes < 60) return t("{count}m ago", { count: minutes });
  const hours = Math.floor(minutes / 60);
  return hours < 48
    ? t("{count}h ago", { count: hours })
    : t("{count}d ago", { count: Math.floor(hours / 24) });
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Milliseconds until `formatAge` would print a different label; null when the time is unknown. */
export function msUntilAgeChanges(fromIso: string | null, nowMs: number): number | null {
  const fromMs = parseIsoMs(fromIso);
  if (fromMs === null) return null;
  const elapsed = Math.max(0, nowMs - fromMs);
  const step = elapsed < 48 * HOUR_MS ? (elapsed < HOUR_MS ? MINUTE_MS : HOUR_MS) : 24 * HOUR_MS;
  const boundary = fromMs + (Math.floor(elapsed / step) + 1) * step;
  const wait = Math.max(1_000, boundary - nowMs);
  // A future-dated report (clock skew) re-checks hourly instead of sleeping until it ages.
  return nowMs < fromMs ? Math.min(HOUR_MS, wait) : wait;
}

export type PlanWarningKind =
  | "missing"
  | "disabled"
  | "unavailable"
  | "unauthenticated"
  | "model-unknown"
  | "low-quota"
  | "quota-unknown"
  | "shared-checkout"
  | "inherited"
  | "ambiguous";

export interface PlanWarning {
  readonly kind: PlanWarningKind;
  readonly sourceKey: string;
  readonly slotId: string;
  readonly message: string;
  /** Blocking issues need a fix before a draft; notes are informational. */
  readonly level: "check" | "note";
}

export interface PlannedSlot {
  readonly slotId: string;
  readonly index: number;
  readonly label: string;
  readonly count: number;
  readonly source: GridSourceRef;
  readonly modelLabel: string;
  readonly modelKnown: boolean | null;
  readonly access: string;
  readonly readOnly: boolean;
  readonly isolation: "worktree" | "shared" | "default";
  /** Expanded seat positions, 1-based across the roster. */
  readonly firstPosition: number;
  readonly firstWaveCount: number;
  readonly laterCount: number;
  readonly seat: WireTeamRosterSeat;
}

export interface RosterPlan {
  readonly slots: ReadonlyArray<PlannedSlot>;
  readonly totalSeats: number;
  readonly firstWave: number;
  readonly later: number;
  readonly maxParallel: number | null;
  readonly bySource: ReadonlyMap<string, number>;
  readonly warnings: ReadonlyArray<PlanWarning>;
}

const SEAT_RUNTIME_MODE_LABEL: Readonly<
  Record<Exclude<NonNullable<WireTeamRosterSeat["runtimeMode"]>, "inherit">, string>
> = {
  "full-access": "Full access",
  auto: "auto",
  "auto-accept-edits": "auto accept edits",
  "approval-required": "approval required",
};

function seatAccess(
  seat: WireTeamRosterSeat,
  t: Translator,
): {
  readonly label: string;
  readonly readOnly: boolean;
} {
  if (seat.interactionMode === "plan") return { label: t("Read only"), readOnly: true };
  const mode = seat.runtimeMode;
  if (mode === undefined || mode === "inherit")
    return { label: t("Inherited access"), readOnly: false };
  return { label: t(SEAT_RUNTIME_MODE_LABEL[mode]), readOnly: false };
}

/** Expands counts in slot order; the first `maxParallel` seats launch together, the rest wait. */
export function planRoster(
  roster: WireTeamRoster,
  providers: ReadonlyArray<WireProviderStatus>,
  t: Translator = getT("grid"),
): RosterPlan {
  const total = roster.seats.reduce((sum, seat) => sum + Math.max(0, seat.count ?? 1), 0);
  const maxParallel =
    typeof roster.maxParallel === "number" && roster.maxParallel > 0 ? roster.maxParallel : null;
  const firstWaveTotal = maxParallel === null ? total : Math.min(total, maxParallel);
  const bySource = new Map<string, number>();
  const warnings: PlanWarning[] = [];
  let position = 1;
  const slots = roster.seats.map((seat, index): PlannedSlot => {
    const count = Math.max(0, seat.count ?? 1);
    const target = seat.target;
    const inherits = target?.providerInstanceId === undefined && target?.driverKind === undefined;
    const source: GridSourceRef = inherits
      ? { key: INHERITED_SOURCE_KEY, attribution: "unknown" }
      : resolveSourceRef(providers, target?.providerInstanceId, target?.driverKind);
    const provider =
      source.key.startsWith("instance:") && !inherits
        ? (providers.find((entry) => instanceSourceKey(entry.instanceId) === source.key) ?? null)
        : null;
    const model = target?.model;
    const modelEntry =
      model === undefined ? undefined : provider?.models.find((entry) => entry.slug === model);
    const modelKnown =
      model === undefined || provider === null || provider.models.length === 0
        ? null
        : modelEntry !== undefined;
    const access = seatAccess(seat, t);
    const firstWaveCount = Math.max(0, Math.min(count, firstWaveTotal - (position - 1)));
    const slot: PlannedSlot = {
      slotId: seat.id,
      index,
      label: seat.label ?? t("Seat {index}", { index: index + 1 }),
      count,
      source,
      modelLabel: model === undefined ? t("Default model") : (modelEntry?.name ?? model),
      modelKnown,
      access: access.label,
      readOnly: access.readOnly,
      isolation: seat.isolation ?? "default",
      firstPosition: position,
      firstWaveCount,
      laterCount: count - firstWaveCount,
      seat,
    };
    position += count;
    bySource.set(source.key, (bySource.get(source.key) ?? 0) + count);
    const warn = (kind: PlanWarningKind, message: string, level: PlanWarning["level"] = "check") =>
      warnings.push({ kind, sourceKey: source.key, slotId: seat.id, message, level });
    if (inherits) {
      warn(
        "inherited",
        t("{slot} inherits the launching thread's provider", { slot: slot.label }),
        "note",
      );
    } else if (source.attribution === "missing") {
      warn(
        "missing",
        t("{slot} targets {provider}, which is not configured", {
          slot: slot.label,
          provider: String(target?.providerInstanceId ?? ""),
        }),
      );
    } else if (source.attribution === "unknown") {
      warn(
        "ambiguous",
        t("{slot} names driver {driver} without a single matching instance", {
          slot: slot.label,
          driver: String(target?.driverKind ?? ""),
        }),
      );
    }
    if (provider !== null) {
      const name = provider.displayName ?? provider.instanceId;
      if (modelKnown === false) {
        warn(
          "model-unknown",
          t("{provider} does not list model {model}", {
            provider: name,
            model: String(model ?? ""),
          }),
        );
      }
      if (!provider.enabled || provider.status === "disabled") {
        warn("disabled", t("{provider} is disabled", { provider: name }));
      } else if (!provider.installed) {
        warn("unavailable", t("{provider} is not installed", { provider: name }));
      } else if (provider.availability === "unavailable") {
        warn(
          "unavailable",
          provider.unavailableReason
            ? t("{provider} is unavailable: {reason}", {
                provider: name,
                reason: provider.unavailableReason,
              })
            : t("{provider} is unavailable", { provider: name }),
        );
      } else if (provider.status === "error") {
        warn(
          "unavailable",
          provider.message
            ? t("{provider} reports an error: {reason}", {
                provider: name,
                reason: provider.message,
              })
            : t("{provider} reports an error", { provider: name }),
        );
      } else if (provider.auth.status === "unauthenticated") {
        warn("unauthenticated", t("{provider} is not authenticated", { provider: name }));
      } else {
        const quota = readQuota(provider, model);
        if (quota.tightest !== null && quota.tightest.isWarning) {
          warn(
            "low-quota",
            t("{provider} has {percent}% left in its {window} window", {
              provider: name,
              percent: Math.round(quota.tightest.remainingPercent),
              window: formatQuotaWindowLabel(quota.tightest.label, t),
            }),
          );
        } else if (quota.tightest === null) {
          warn("quota-unknown", t("{provider} has no reported quota", { provider: name }), "note");
        }
      }
    }
    if (seat.isolation === "shared" && !access.readOnly) {
      warn("shared-checkout", t("{slot} writes in a shared checkout", { slot: slot.label }));
    }
    return slot;
  });
  return {
    slots,
    totalSeats: total,
    firstWave: firstWaveTotal,
    later: total - firstWaveTotal,
    maxParallel,
    bySource,
    warnings,
  };
}

/**
 * Provider-level warnings repeat for every slot on that provider. Plans keep every per-slot copy
 * so each slot shows its own checks; only a combined list collapses repeats to the first.
 */
export function dedupeWarnings(warnings: ReadonlyArray<PlanWarning>): ReadonlyArray<PlanWarning> {
  const seen = new Set<string>();
  return warnings.filter((warning) => {
    const key = `${warning.level}\u0000${warning.kind}\u0000${warning.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Per-source seat deltas between the saved roster and a local draft, sorted by source key. */
export function diffPlans(
  before: RosterPlan,
  after: RosterPlan,
): ReadonlyArray<{ readonly sourceKey: string; readonly before: number; readonly after: number }> {
  const keys = new Set([...before.bySource.keys(), ...after.bySource.keys()]);
  return [...keys]
    .toSorted()
    .map((sourceKey) => ({
      sourceKey,
      before: before.bySource.get(sourceKey) ?? 0,
      after: after.bySource.get(sourceKey) ?? 0,
    }))
    .filter((entry) => entry.before !== entry.after);
}

export const ROUTE_VIEW_WIDTH = 240;
/** Viewbox units per row; CSS scales rows uniformly so endpoints stay aligned. */
export const ROUTE_ROW_UNITS = 88;
const ROUTE_FAN = 10;

export interface RouteSpec {
  readonly id: string;
  readonly from: number;
  readonly to: number;
  readonly count: number;
}

export interface PlacedRoute extends RouteSpec {
  readonly d: string;
  readonly width: number;
  /** Endpoint heights in viewbox units, for the plugs drawn at each socket. */
  readonly y: number;
  readonly z: number;
}

/** Capped width scale so one huge fleet cannot swallow the bundle. */
function routeWidth(count: number): number {
  return Math.round((1 + Math.min(Math.max(count, 1), 6) * 1.45) * 100) / 100;
}

/** Fans routes sharing an endpoint around the row centre, ordered by the far endpoint. */
export function placeRoutes(routes: ReadonlyArray<RouteSpec>): ReadonlyArray<PlacedRoute> {
  const fanOffset = (key: (route: RouteSpec) => number, far: (route: RouteSpec) => number) => {
    const groups = new Map<number, RouteSpec[]>();
    for (const route of routes) groups.set(key(route), [...(groups.get(key(route)) ?? []), route]);
    const offsets = new Map<string, number>();
    for (const group of groups.values()) {
      const ordered = group.toSorted(
        (left, right) => far(left) - far(right) || left.id.localeCompare(right.id),
      );
      const spread = Math.min(ROUTE_FAN, (ROUTE_ROW_UNITS * 0.6) / Math.max(1, ordered.length));
      ordered.forEach((route, index) =>
        offsets.set(route.id, (index - (ordered.length - 1) / 2) * spread),
      );
    }
    return offsets;
  };
  const fromOffsets = fanOffset(
    (route) => route.from,
    (route) => route.to,
  );
  const toOffsets = fanOffset(
    (route) => route.to,
    (route) => route.from,
  );
  const centre = (row: number) => row * ROUTE_ROW_UNITS + ROUTE_ROW_UNITS / 2;
  return routes.map((route) => {
    const y = Math.round((centre(route.from) + (fromOffsets.get(route.id) ?? 0)) * 100) / 100;
    const z = Math.round((centre(route.to) + (toOffsets.get(route.id) ?? 0)) * 100) / 100;
    const w = ROUTE_VIEW_WIDTH;
    return {
      ...route,
      y,
      z,
      width: routeWidth(route.count),
      d: `M0 ${y} H16 C${w * 0.47} ${y} ${w * 0.53} ${z} ${w - 16} ${z} H${w}`,
    };
  });
}

/** Default selection first, then the quota failover chain, each instance ranked once. */
export function settingsFailoverRank(
  settings: WireServerSettings | null,
): ReadonlyMap<string, number> {
  const ranks = new Map<string, number>();
  const chain = [
    settings?.defaultModelSelection?.instanceId,
    ...(settings?.quotaFailoverChain ?? []).map((selection) => selection.instanceId),
  ];
  for (const instanceId of chain) {
    if (instanceId !== undefined && !ranks.has(instanceId)) ranks.set(instanceId, ranks.size);
  }
  return ranks;
}
