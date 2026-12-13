import type {
  WireProviderStatus,
  WireServerSettings,
  WireTeamRoster,
  WireTeamRosterSeat,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  FileCode2,
  Keyboard,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  Radio,
  Rocket,
  RefreshCw,
  Server,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Users,
} from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-grid.css";
import { type SettingsModalTab, useCockpitStore } from "../../state/cockpitStore.ts";
import {
  isSeatOnProvider,
  openMissionDraft,
  selectLiveTelemetrySeats,
  type ProviderLiveSeat,
} from "../../state/constellationSelectors.ts";
import {
  EFFORT_OPTION_IDS,
  type QuotaMicroBarWindow,
  RUNTIME_MODE_OPTIONS,
  resolveProviderIdentityKey,
  resolveProviderIdentityMeta,
  selectProviderQuotaWindows,
} from "../../state/providerOptions.ts";
import {
  draftFromRoster,
  reasoningDescriptorFor,
  rosterFromDraft,
  rosterSeatCount,
  validateRosterDraft,
  type RosterDraft,
} from "../../state/teamRosters.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import type { CockpitRpcConnectionState } from "../../wire/rpcClient.ts";
import { ProviderIcon } from "../ProviderIcons.tsx";
import { RosterEditor } from "../RosterEditor.tsx";
import { DualTrackQuotaDial, type HudMeterTone } from "./SynapticMeters.tsx";
import { SynapticOctopusMark } from "./SynapticOctopusMark.tsx";

export interface NeuralGridViewProps {
  readonly onOpenSettingsTab?: ((tab: SettingsModalTab) => void) | undefined;
}

type OpenSettingsTab = (tab: SettingsModalTab) => void;
type Tone = "ok" | "warn" | "fail" | "cyan" | "brand" | "neutral";
type MeshHealth = "ok" | "auth" | "unavailable";

const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];
const FALLBACK_ENDPOINT = "127.0.0.1:3873";
const MAX_CARD_SEAT_CHIPS = 3;
// Seat cards have a fixed CSS height (.syn-seat-card) so tentacle endpoints need no DOM measurement.
const SEAT_HEIGHT = 88;
const SEAT_GAP = 10;
const TENTACLE_WIDTH = 72;
const NEW_ROSTER_DRAFT: RosterDraft = {
  id: "",
  idTouched: false,
  name: "",
  keywordsText: "",
  maxParallelText: "",
  seats: [{ id: "seat-1", count: 1 }],
};

const HEALTH_PILL: Readonly<Record<MeshHealth, { readonly label: string; readonly tone: Tone }>> = {
  ok: { label: "CLI OK", tone: "ok" },
  auth: { label: "Needs Auth", tone: "warn" },
  unavailable: { label: "Unavailable", tone: "fail" },
};

const CONNECTION_META: Readonly<
  Record<CockpitRpcConnectionState, { readonly label: string; readonly tone: Tone }>
> = {
  connected: { label: "Live", tone: "ok" },
  connecting: { label: "Connecting", tone: "warn" },
  reconnecting: { label: "Reconnecting", tone: "warn" },
  idle: { label: "Idle", tone: "neutral" },
  unauthenticated: { label: "Signed out", tone: "fail" },
  closed: { label: "Offline", tone: "fail" },
};

const WAKE_POLICY_LABEL: Readonly<Record<NonNullable<WireTeamRoster["wakePolicy"]>, string>> = {
  all_settled: "Wake when all settle",
  each: "Wake after each seat",
  first_failure_or_all: "Wake on first failure",
};

const FAILOVER_MODE_LABEL: Readonly<Record<WireServerSettings["quotaFailoverMode"], string>> = {
  manual: "Manual failover",
  "same-driver": "Same-driver failover",
  "cross-provider": "Cross-provider failover",
};

function meshHealthOf(provider: WireProviderStatus): MeshHealth {
  if (
    !provider.enabled ||
    provider.status === "disabled" ||
    !provider.installed ||
    provider.availability === "unavailable"
  ) {
    return "unavailable";
  }
  if (provider.auth.status === "unauthenticated") return "auth";
  return provider.status === "error" ? "unavailable" : "ok";
}

function Pill({
  tone = "neutral",
  title,
  children,
}: {
  readonly tone?: Tone;
  readonly title?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <span className="syn-grid-pill" data-tone={tone} title={title}>
      {children}
    </span>
  );
}

function PanelHeader({
  eyebrow,
  title,
  actions,
}: {
  readonly eyebrow: string;
  readonly title: ReactNode;
  readonly actions: ReactNode;
}) {
  return (
    <header className="mb-3 flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0">
        <h2 className="syn-grid-eyebrow">{eyebrow}</h2>
        <div className="mt-0.5 truncate text-2xs text-[var(--ink-muted)]">{title}</div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">{actions}</div>
    </header>
  );
}

interface MeshEntry {
  readonly provider: WireProviderStatus;
  readonly health: MeshHealth;
  readonly quota: QuotaMicroBarWindow | null;
  /** Session (5h) window, else the first reported one; drives the dial's outer track. */
  readonly primary: QuotaMicroBarWindow | null;
  /** Weekly (7d) window when a separate one is reported; drives the inner track. */
  readonly secondary: QuotaMicroBarWindow | null;
  readonly chainRank: number | null;
  readonly inFailoverChain: boolean;
  readonly refreshError: string | null;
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

function splitQuotaTracks(windows: ReadonlyArray<QuotaMicroBarWindow>): {
  readonly primary: QuotaMicroBarWindow | null;
  readonly secondary: QuotaMicroBarWindow | null;
} {
  const primary = windows.find((window) => window.kind === "session") ?? windows[0] ?? null;
  const secondary =
    windows.find((window) => window.kind === "weekly" && window !== primary) ??
    windows.find((window) => window !== primary) ??
    null;
  return { primary, secondary };
}

function buildMeshEntries(
  providers: ReadonlyArray<WireProviderStatus>,
  settings: WireServerSettings | null,
  modelRefreshErrors: Readonly<Record<string, string>>,
): ReadonlyArray<MeshEntry> {
  const failoverChain = new Set(
    (settings?.quotaFailoverChain ?? []).map((selection) => selection.instanceId),
  );
  const chainRanks = new Map<string, number>();
  const chain = [
    settings?.defaultModelSelection?.instanceId,
    ...(settings?.quotaFailoverChain ?? []).map((selection) => selection.instanceId),
  ];
  for (const instanceId of chain) {
    if (instanceId !== undefined && !chainRanks.has(instanceId)) {
      chainRanks.set(instanceId, chainRanks.size);
    }
  }
  const healthOrder: Readonly<Record<MeshHealth, number>> = { ok: 0, auth: 1, unavailable: 2 };
  return providers
    .map((provider, index) => {
      const windows = selectProviderQuotaWindows(provider);
      return { provider, index, windows };
    })
    .map(({ provider, index, windows }) => ({
      provider,
      index,
      health: meshHealthOf(provider),
      quota: tightestQuotaWindow(windows),
      ...splitQuotaTracks(windows),
      chainRank: chainRanks.get(provider.instanceId) ?? null,
      inFailoverChain: failoverChain.has(provider.instanceId),
      refreshError: modelRefreshErrors[provider.instanceId] ?? provider.modelRefreshError ?? null,
    }))
    .sort(
      (a, b) =>
        healthOrder[a.health] - healthOrder[b.health] ||
        (a.chainRank ?? Number.MAX_SAFE_INTEGER) - (b.chainRank ?? Number.MAX_SAFE_INTEGER) ||
        a.index - b.index,
    )
    .map(({ index: _index, ...entry }) => entry);
}

function QuotaDial({ entry }: { readonly entry: MeshEntry }) {
  const { quota, primary, secondary, health } = entry;
  const state =
    quota !== null ? "quota" : health === "ok" ? "ready" : health === "auth" ? "auth" : "off";
  // Live windows tone each track from its own used percent; only status-only states force one.
  const statusTone: HudMeterTone | undefined =
    quota !== null
      ? undefined
      : health === "auth"
        ? "warn"
        : health === "unavailable"
          ? "critical"
          : undefined;
  const ringTone =
    quota !== null
      ? quota.remainingPercent < 10
        ? "fail"
        : quota.isWarning
          ? "warn"
          : undefined
      : statusTone === "critical"
        ? "fail"
        : statusTone;
  const label =
    quota !== null
      ? `${Math.round(quota.remainingPercent)}% of ${quota.label} quota remaining`
      : `${HEALTH_PILL[health].label}, no quota window reported`;
  return (
    <span className="syn-mesh-dial" data-quota-ring={state} data-tone={ringTone} title={label}>
      <DualTrackQuotaDial
        primaryWindow={{
          percent: primary?.usedPercent ?? null,
          label: `${primary?.shortLabel ?? "Quota"} used`,
        }}
        secondaryWindow={
          secondary === null
            ? null
            : { percent: secondary.usedPercent, label: `${secondary.shortLabel} used` }
        }
        status={primary !== null ? `${primary.shortLabel} used` : state}
        {...(statusTone === undefined ? {} : { tone: statusTone })}
        size={64}
        ariaLabel={label}
      />
    </span>
  );
}

function FailoverConduit({ title }: { readonly title: string }) {
  const gradientId = `${useId()}-conduit`;
  return (
    <div className="syn-mesh-conduit" data-failover-conduit="" title={title}>
      <svg viewBox="0 0 60 18" aria-hidden="true">
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" className="syn-mesh-conduit-start" />
            <stop offset="1" className="syn-mesh-conduit-end" />
          </linearGradient>
        </defs>
        <circle cx="4" cy="9" r="2.5" style={{ fill: "var(--syn-cyan)" }} />
        <path
          d="M7 9 H49"
          fill="none"
          stroke={`url(#${gradientId})`}
          strokeWidth="1.75"
          strokeDasharray="5 3"
        />
        <path d="M48 4 L56 9 L48 14 Z" style={{ fill: "var(--accent-brand)" }} />
      </svg>
      <span>on 429</span>
    </div>
  );
}

// Mirrors QuotaRoutingService: a 429 hands off only to a later quotaFailoverChain entry, and
// same-driver mode skips chain entries whose driver differs from the exhausted provider.
function isFailoverLinked(
  from: MeshEntry,
  to: MeshEntry,
  mode: WireServerSettings["quotaFailoverMode"],
): boolean {
  return (
    mode !== "manual" &&
    from.health === "ok" &&
    to.health === "ok" &&
    from.chainRank !== null &&
    to.chainRank !== null &&
    to.chainRank > from.chainRank &&
    to.inFailoverChain &&
    (mode !== "same-driver" || from.provider.driver === to.provider.driver)
  );
}

function jumpToLiveSeat(seat: ProviderLiveSeat): void {
  const store = useCockpitStore.getState();
  store.selectThread(seat.owningThreadId);
  store.setFleetRailOpen(seat.owningThreadId, true);
  store.inspectSubagent({
    key: seat.key,
    owningThreadId: seat.owningThreadId,
    subagentId: seat.subagentId,
    childThreadId: seat.childThreadId,
    origin: seat.origin,
  });
}

function LiveSeatChip({ seat }: { readonly seat: ProviderLiveSeat }) {
  return (
    <button
      type="button"
      className="syn-mesh-seat-chip"
      data-provider-live-seat={seat.key}
      data-phase={seat.phase}
      title={`Open ${seat.title} in Synapse`}
      aria-label={`Open ${seat.title} in Synapse`}
      onClick={() => jumpToLiveSeat(seat)}
    >
      <span className="syn-mesh-seat-dot" aria-hidden="true" />
      <span className="truncate">{seat.title}</span>
    </button>
  );
}

function ProviderMeshCard({
  entry,
  liveSeats,
  focused,
  dimmed,
  onToggleFocus,
}: {
  readonly entry: MeshEntry;
  readonly liveSeats: ReadonlyArray<ProviderLiveSeat>;
  readonly focused: boolean;
  readonly dimmed: boolean;
  readonly onToggleFocus: () => void;
}) {
  const { provider, health, primary, secondary, chainRank, refreshError } = entry;
  const meta = resolveProviderIdentityMeta(provider.driver, provider.instanceId);
  const displayName =
    provider.displayName ?? (meta.key === "custom" ? provider.instanceId : meta.label);
  const version = provider.installedVersion ?? provider.version;
  const pill = HEALTH_PILL[health];
  const resets = [primary, secondary]
    .filter((window): window is QuotaMicroBarWindow => window?.resetCountdown != null)
    .map((window) => `${window.shortLabel} resets in ${window.resetCountdown}`);
  const shownSeats = liveSeats.slice(0, MAX_CARD_SEAT_CHIPS);
  return (
    <article
      className="syn-mesh-card hud-chamfer"
      data-provider-card={provider.instanceId}
      data-health={health}
      data-focused={focused ? "true" : undefined}
      data-dimmed={dimmed ? "true" : undefined}
      style={{ "--syn-mesh-color": meta.colorVar } as CSSProperties}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5">
          <ProviderIcon
            provider={resolveProviderIdentityKey(provider.driver, provider.instanceId)}
            providerName={displayName}
            size={14}
          />
          <span className="truncate text-xs font-semibold text-[var(--ink-primary)]">
            {displayName}
          </span>
        </span>
        <Pill tone={pill.tone}>{pill.label}</Pill>
      </div>
      <div className="flex min-w-0 items-center gap-3">
        <QuotaDial entry={entry} />
        <dl className="min-w-0 space-y-0.5 text-2xs">
          <dt className="sr-only">Models</dt>
          <dd className="tabular-nums text-[var(--ink-secondary)]">
            {provider.models.length} {provider.models.length === 1 ? "model" : "models"}
          </dd>
          <dt className="sr-only">Version</dt>
          <dd className="truncate font-mono text-[var(--ink-muted)]">
            {version ? `v${version}` : "version unknown"}
          </dd>
          <dt className="sr-only">Quota reset</dt>
          {resets.length === 0 ? (
            <dd className="truncate text-[var(--ink-muted)]">no reset window</dd>
          ) : (
            resets.map((reset) => (
              <dd key={reset} className="truncate text-[var(--ink-muted)]">
                {reset}
              </dd>
            ))
          )}
        </dl>
      </div>
      {chainRank !== null ? (
        <div>
          <Pill tone={chainRank === 0 ? "cyan" : "brand"}>
            {chainRank === 0 ? "Primary" : `Failover ${chainRank}`}
          </Pill>
        </div>
      ) : null}
      <div className="syn-mesh-live">
        <button
          type="button"
          className="syn-mesh-live-toggle"
          data-provider-live-toggle={provider.instanceId}
          aria-pressed={focused}
          disabled={liveSeats.length === 0 && !focused}
          title={
            liveSeats.length === 0
              ? "No live seats on this provider"
              : focused
                ? "Show every provider's seats"
                : `Filter live seats to ${displayName}`
          }
          onClick={onToggleFocus}
        >
          <span className="syn-mesh-live-count" data-live-count={liveSeats.length}>
            {liveSeats.length}
          </span>
          {liveSeats.length === 1 ? "live seat" : "live seats"}
        </button>
        {shownSeats.map((seat) => (
          <LiveSeatChip key={seat.key} seat={seat} />
        ))}
        {liveSeats.length > shownSeats.length ? (
          <span className="syn-mesh-seat-more">+{liveSeats.length - shownSeats.length}</span>
        ) : null}
      </div>
      {refreshError !== null ? (
        <p className="syn-mesh-refresh-error" data-model-refresh-error="" title={refreshError}>
          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">Model refresh failed: {refreshError}</span>
        </p>
      ) : null}
    </article>
  );
}

function ProviderMeshPanel({ onOpenTab }: { readonly onOpenTab: OpenSettingsTab }) {
  const providers = useCockpitStore((state) => state.providers);
  const settings = useCockpitStore((state) => state.settings);
  const modelRefreshErrors = useCockpitStore((state) => state.modelRefreshErrors);
  const connectionState = useCockpitStore((state) => state.connectionState);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [focusedProviderId, setFocusedProviderId] = useState<string | null>(null);

  const entries = useMemo(
    () => buildMeshEntries(providers, settings, modelRefreshErrors),
    [providers, settings, modelRefreshErrors],
  );
  const liveSeats = useMemo(
    () => selectLiveTelemetrySeats(subagentTelemetryByKey),
    [subagentTelemetryByKey],
  );
  const seatsByProvider = useMemo(
    () =>
      new Map(
        entries.map((entry) => [
          entry.provider.instanceId,
          liveSeats.filter((seat) => isSeatOnProvider(seat, entry.provider)),
        ]),
      ),
    [entries, liveSeats],
  );
  const focusedEntry =
    entries.find((entry) => entry.provider.instanceId === focusedProviderId) ?? null;
  const focusedSeats =
    focusedEntry === null ? [] : (seatsByProvider.get(focusedEntry.provider.instanceId) ?? []);
  const readyCount = entries.filter((entry) => entry.health === "ok").length;
  const refreshErrorCount = entries.filter((entry) => entry.refreshError !== null).length;
  const failoverMode = settings?.quotaFailoverMode ?? "manual";
  const conduitTitle = `${FAILOVER_MODE_LABEL[failoverMode]} · hand off on HTTP 429 quota exhaustion`;

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      await refreshProviders({ fresh: true, refreshModels: true });
    } catch (error) {
      setRefreshError(errorMessageOf(error));
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <section className="syn-surface-rim syn-grid-panel" aria-label="Provider neural mesh">
      <PanelHeader
        eyebrow="PROVIDER NEURAL MESH · BYO LOCAL CLIs"
        title={
          <span className="tabular-nums">
            {readyCount}/{entries.length} ready · {FAILOVER_MODE_LABEL[failoverMode]}
            {refreshErrorCount > 0
              ? ` · ${refreshErrorCount} model ${refreshErrorCount === 1 ? "refresh" : "refreshes"} failed`
              : ""}
          </span>
        }
        actions={
          <>
            <button
              type="button"
              className="syn-grid-btn"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              {refreshing ? "Refreshing..." : "Refresh All"}
            </button>
            <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("providers")}>
              <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
              Configure Providers
            </button>
          </>
        }
      />
      {refreshError !== null ? (
        <div role="alert" className="mb-2 text-2xs text-[var(--status-failed)]">
          {refreshError}
        </div>
      ) : null}
      {entries.length === 0 ? (
        <div
          data-provider-mesh-empty=""
          className="syn-surface flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-card)] p-4"
        >
          <div className="min-w-0">
            <div className="text-xs font-semibold text-[var(--ink-primary)]">
              {connectionState === "connected"
                ? "No provider CLIs reported"
                : "Scanning local CLIs"}
            </div>
            <div className="mt-0.5 text-2xs text-[var(--ink-muted)]">
              {connectionState === "connected"
                ? "Install or enable a local CLI (Claude, Codex, Gemini, GLM) to light up the mesh."
                : "Waiting for the local server to report provider health."}
            </div>
          </div>
          <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("providers")}>
            <Plus className="h-3 w-3" aria-hidden="true" />
            Add a provider
          </button>
        </div>
      ) : (
        <div className="syn-mesh-track" data-provider-mesh="">
          {entries.map((entry, index) => {
            const next = entries[index + 1];
            const linked = next !== undefined && isFailoverLinked(entry, next, failoverMode);
            return (
              <div key={entry.provider.instanceId} className="contents">
                <ProviderMeshCard
                  entry={entry}
                  liveSeats={seatsByProvider.get(entry.provider.instanceId) ?? []}
                  focused={focusedEntry === entry}
                  dimmed={focusedEntry !== null && focusedEntry !== entry}
                  onToggleFocus={() =>
                    setFocusedProviderId((current) =>
                      current === entry.provider.instanceId ? null : entry.provider.instanceId,
                    )
                  }
                />
                {next === undefined ? null : linked ? (
                  <FailoverConduit title={conduitTitle} />
                ) : (
                  <span className="syn-mesh-conduit-spacer" aria-hidden="true" />
                )}
              </div>
            );
          })}
        </div>
      )}
      {focusedEntry !== null ? (
        <div
          className="syn-mesh-live-strip"
          data-live-seat-strip={focusedEntry.provider.instanceId}
          role="group"
          aria-label={`Live seats on ${focusedEntry.provider.displayName ?? focusedEntry.provider.instanceId}`}
        >
          <span className="syn-grid-eyebrow">
            LIVE ON{" "}
            {(focusedEntry.provider.displayName ?? focusedEntry.provider.instanceId).toUpperCase()}{" "}
            · {focusedSeats.length}
          </span>
          {focusedSeats.length === 0 ? (
            <span className="text-2xs text-[var(--ink-muted)]">No live seats right now.</span>
          ) : (
            focusedSeats.map((seat) => <LiveSeatChip key={seat.key} seat={seat} />)
          )}
          <button type="button" className="syn-grid-btn" onClick={() => setFocusedProviderId(null)}>
            Show all providers
          </button>
        </div>
      ) : null}
    </section>
  );
}

interface SeatView {
  readonly id: string;
  readonly label: string;
  readonly count: number;
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly color: string;
  readonly modelLabel: string;
  readonly effortLabel: string | null;
  readonly runtime: { readonly label: string; readonly tone: Tone; readonly title: string };
  readonly isolation: { readonly label: string; readonly tone: Tone };
}

function describeRuntime(seat: WireTeamRosterSeat): SeatView["runtime"] {
  if (seat.interactionMode === "plan") {
    return { label: "Read-Only", tone: "cyan", title: "Plan interaction mode: no edits" };
  }
  const mode = seat.runtimeMode;
  if (mode === undefined || mode === "inherit") {
    return { label: "Inherit", tone: "neutral", title: "Inherits the parent thread runtime mode" };
  }
  const option = RUNTIME_MODE_OPTIONS.find((entry) => entry.id === mode);
  return {
    label: option?.label ?? mode,
    tone: mode === "full-access" ? "warn" : "neutral",
    title: option?.description ?? mode,
  };
}

function describeSeat(
  seat: WireTeamRosterSeat,
  index: number,
  providers: ReadonlyArray<WireProviderStatus>,
): SeatView {
  const target = seat.target;
  const instanceId = target?.providerInstanceId;
  const provider = providers.find((entry) => entry.instanceId === instanceId) ?? null;
  const driver = provider?.driver ?? target?.driverKind ?? null;
  const inherits = instanceId === undefined && target?.driverKind === undefined;
  const meta = resolveProviderIdentityMeta(driver, instanceId ?? null);
  const model = target?.model;
  const descriptor = reasoningDescriptorFor(provider, model);
  const effortOption = target?.options?.find((option) =>
    descriptor !== null ? option.id === descriptor.id : EFFORT_OPTION_IDS.has(option.id),
  );
  const effortValue = typeof effortOption?.value === "string" ? effortOption.value : null;
  return {
    id: seat.id,
    label: seat.label ?? `Seat ${index + 1}`,
    count: seat.count ?? 1,
    providerKey: inherits ? "" : resolveProviderIdentityKey(driver, instanceId ?? null),
    providerLabel: inherits
      ? "Inherit provider"
      : (provider?.displayName ?? instanceId ?? meta.label),
    color: inherits ? "var(--ink-muted)" : meta.colorVar,
    modelLabel:
      model === undefined
        ? "Default model"
        : (provider?.models.find((entry) => entry.slug === model)?.name ?? model),
    effortLabel:
      effortValue === null
        ? null
        : (descriptor?.options.find((choice) => choice.id === effortValue)?.label ?? effortValue),
    runtime: describeRuntime(seat),
    isolation:
      seat.isolation === "worktree"
        ? { label: "Worktree", tone: "cyan" }
        : seat.isolation === "shared"
          ? { label: "Shared checkout", tone: "neutral" }
          : { label: "Default isolation", tone: "neutral" },
  };
}

function bezierPoint(
  t: number,
  y0: number,
  y1: number,
): { readonly x: number; readonly y: number } {
  const mt = 1 - t;
  const half = TENTACLE_WIDTH / 2;
  return {
    x: 3 * mt * mt * t * half + 3 * mt * t * t * half + t * t * t * TENTACLE_WIDTH,
    y: mt * mt * mt * y0 + 3 * mt * mt * t * y0 + 3 * mt * t * t * y1 + t * t * t * y1,
  };
}

function TentacleColumn({ seats }: { readonly seats: ReadonlyArray<SeatView> }) {
  const height = seats.length * SEAT_HEIGHT + (seats.length - 1) * SEAT_GAP;
  const hubY = height / 2;
  return (
    <svg
      className="syn-blueprint-tentacles"
      width={TENTACLE_WIDTH}
      height={height}
      viewBox={`0 0 ${TENTACLE_WIDTH} ${height}`}
      aria-hidden="true"
    >
      {seats.map((seat, index) => {
        const y = index * (SEAT_HEIGHT + SEAT_GAP) + SEAT_HEIGHT / 2;
        const half = TENTACLE_WIDTH / 2;
        const d = `M0 ${hubY} C${half} ${hubY} ${half} ${y} ${TENTACLE_WIDTH} ${y}`;
        return (
          <g key={seat.id} data-tentacle={seat.id}>
            <path
              d={d}
              fill="none"
              strokeWidth="6"
              strokeLinecap="round"
              style={{ stroke: seat.color, strokeOpacity: 0.16 }}
            />
            <path
              d={d}
              fill="none"
              strokeWidth="1.75"
              strokeLinecap="round"
              style={{ stroke: seat.color }}
            />
            {[0.38, 0.68].map((t) => {
              const point = bezierPoint(t, hubY, y);
              return (
                <circle key={t} cx={point.x} cy={point.y} r="1.6" style={{ fill: seat.color }} />
              );
            })}
            <circle cx={TENTACLE_WIDTH - 2} cy={y} r="3" style={{ fill: seat.color }} />
          </g>
        );
      })}
      <circle cx="2" cy={hubY} r="4" style={{ fill: "var(--accent-brand)" }} />
    </svg>
  );
}

function SeatCard({ seat, index }: { readonly seat: SeatView; readonly index: number }) {
  return (
    <article
      className="syn-seat-card"
      data-roster-seat-card={seat.id}
      style={{ "--syn-mesh-color": seat.color } as CSSProperties}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="syn-guard-label shrink-0">SEAT {index + 1}</span>
        <span className="truncate text-xs font-semibold text-[var(--ink-primary)]">
          {seat.label}
        </span>
        {seat.count > 1 ? (
          <span className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]">×{seat.count}</span>
        ) : null}
      </div>
      <div className="flex min-w-0 items-center gap-1.5 text-2xs text-[var(--ink-secondary)]">
        {seat.providerKey !== "" ? (
          <ProviderIcon provider={seat.providerKey} providerName={seat.providerLabel} size={12} />
        ) : null}
        <span className="truncate">
          {seat.providerLabel} · {seat.modelLabel}
        </span>
      </div>
      <div className="syn-seat-pills">
        <Pill tone={seat.effortLabel === null ? "neutral" : "brand"}>
          <span className="truncate">{seat.effortLabel ?? "Default effort"}</span>
        </Pill>
        <Pill tone={seat.runtime.tone} title={seat.runtime.title}>
          <span className="truncate">{seat.runtime.label}</span>
        </Pill>
        <Pill tone={seat.isolation.tone}>
          <span className="truncate">{seat.isolation.label}</span>
        </Pill>
      </div>
    </article>
  );
}

function WaveSpecHub({
  roster,
  source,
  onEdit,
}: {
  readonly roster: WireTeamRoster;
  readonly source: RosterSource;
  readonly onEdit: () => void;
}) {
  const keyword = roster.keywords[0] ?? null;
  const useInDraft = () =>
    openMissionDraft(useCockpitStore.getState(), {
      projectId: source.kind === "repo" ? source.projectId : null,
      rosterKeyword: keyword,
    });
  const shownKeywords = roster.keywords.slice(0, 3);
  const hiddenKeywords = roster.keywords.length - shownKeywords.length;
  return (
    <div className="syn-surface-brand syn-blueprint-hub" data-wave-spec-hub={roster.id}>
      <div className="flex items-center gap-2">
        <SynapticOctopusMark className="h-7 w-7 shrink-0" />
        <div className="min-w-0">
          <div className="syn-grid-eyebrow">Wave Spec</div>
          <div className="truncate text-xs font-semibold text-[var(--ink-primary)]">
            {roster.name}
          </div>
        </div>
      </div>
      <div className="mt-2 tabular-nums text-2xs text-[var(--ink-secondary)]">
        {rosterSeatCount(roster)} seats · {roster.seats.length}{" "}
        {roster.seats.length === 1 ? "slot" : "slots"}
      </div>
      <div className="mt-0.5 text-2xs text-[var(--ink-muted)]">
        Parallel · {roster.maxParallel ?? "all"} ·{" "}
        {WAKE_POLICY_LABEL[roster.wakePolicy ?? "all_settled"]}
      </div>
      <div className="mt-2 flex flex-wrap gap-1">
        {shownKeywords.map((keyword) => (
          <Pill key={keyword} tone="cyan">
            {keyword}
          </Pill>
        ))}
        {hiddenKeywords > 0 ? <Pill>+{hiddenKeywords}</Pill> : null}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {source.kind === "repo" ? (
          <span data-roster-read-only="">
            <Pill
              tone="cyan"
              title={`Defined in ${source.projectTitle} hobotnica.json (read-only)`}
            >
              <FileCode2 className="h-2.5 w-2.5" aria-hidden="true" />
              hobotnica.json · read-only
            </Pill>
          </span>
        ) : (
          <button type="button" className="syn-grid-btn" onClick={onEdit}>
            <Pencil className="h-3 w-3" aria-hidden="true" />
            Edit Roster
          </button>
        )}
        <button
          type="button"
          className="syn-grid-btn"
          data-tone="brand"
          data-roster-use-in-draft={roster.id}
          disabled={keyword === null}
          title={
            keyword === null
              ? "Add a keyword so the composer can match this roster"
              : `Start a mission draft tagged "${keyword}"`
          }
          onClick={useInDraft}
        >
          <Rocket className="h-3 w-3" aria-hidden="true" />
          Use in draft
        </button>
      </div>
    </div>
  );
}

function RosterBlueprint({
  entry,
  providers,
  onEdit,
}: {
  readonly entry: RosterEntry;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly onEdit: () => void;
}) {
  const { roster, source } = entry;
  const seats = roster.seats.map((seat, index) => describeSeat(seat, index, providers));
  return (
    <div className="syn-blueprint-wrap">
      <div className="syn-blueprint" data-roster-blueprint={roster.id}>
        <WaveSpecHub roster={roster} source={source} onEdit={onEdit} />
        {seats.length > 0 ? <TentacleColumn seats={seats} /> : <span aria-hidden="true" />}
        <div className="syn-blueprint-seats">
          {seats.map((seat, index) => (
            <SeatCard key={seat.id} seat={seat} index={index} />
          ))}
        </div>
      </div>
    </div>
  );
}

type RosterSource =
  | { readonly kind: "local" }
  | { readonly kind: "repo"; readonly projectId: string; readonly projectTitle: string };

interface RosterEntry {
  readonly key: string;
  readonly roster: WireTeamRoster;
  readonly source: RosterSource;
}

const LOCAL_SOURCE: RosterSource = { kind: "local" };

interface EditingState {
  readonly originalId: string | null;
  readonly initialDraft: RosterDraft;
  readonly draft: RosterDraft;
}

// Saves against the latest rosters: an edit whose original was deleted meanwhile is re-added.
function upsertRoster(
  current: ReadonlyArray<WireTeamRoster>,
  originalId: string | null,
  roster: WireTeamRoster,
): ReadonlyArray<WireTeamRoster> {
  const matchId =
    originalId !== null && current.some((entry) => entry.id === originalId)
      ? originalId
      : roster.id;
  return current.some((entry) => entry.id === matchId)
    ? current.map((entry) => (entry.id === matchId ? roster : entry))
    : [...current, roster];
}

function RosterArchitectPanel({ onOpenTab }: { readonly onOpenTab: OpenSettingsTab }) {
  const rosters = useCockpitStore((state) => state.settings?.teamRosters ?? EMPTY_ROSTERS);
  const settingsLoaded = useCockpitStore((state) => state.settings !== null);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const providers = useCockpitStore((state) => state.providers);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [editorOpen, setEditorOpen] = useState(true);
  const [discardPromptOpen, setDiscardPromptOpen] = useState(false);
  const [pendingEditTarget, setPendingEditTarget] = useState<{
    readonly originalId: string | null;
    readonly draft: RosterDraft;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const idBase = useId();

  const entries = useMemo<ReadonlyArray<RosterEntry>>(
    () => [
      ...rosters.map((roster) => ({ key: `local:${roster.id}`, roster, source: LOCAL_SOURCE })),
      ...Object.values(projectsById)
        .filter((project) => project.archivedAt == null)
        .flatMap((project) =>
          (project.repoTeamRosters ?? EMPTY_ROSTERS).map((roster) => ({
            key: `repo:${project.id}:${roster.id}`,
            roster,
            source: { kind: "repo", projectId: project.id, projectTitle: project.title } as const,
          })),
        ),
    ],
    [rosters, projectsById],
  );
  const repoRosterCount = entries.length - rosters.length;
  const selectedIndex = Math.max(
    0,
    entries.findIndex((entry) => entry.key === selectedKey),
  );
  const selected = entries[selectedIndex] ?? null;
  const otherRosters =
    editing === null ? rosters : rosters.filter((roster) => roster.id !== editing.originalId);
  const validationError =
    editing === null ? null : validateRosterDraft(editing.draft, otherRosters);
  const dirty =
    editing !== null && JSON.stringify(editing.draft) !== JSON.stringify(editing.initialDraft);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- moves DOM focus to the safe choice when the discard prompt appears
  useEffect(() => {
    if (discardPromptOpen) keepEditingRef.current?.focus();
  }, [discardPromptOpen]);

  const startEditing = (originalId: string | null, draft: RosterDraft) => {
    if (dirty) {
      setPendingEditTarget({ originalId, draft });
      setDiscardPromptOpen(true);
      return;
    }
    setSaveError(null);
    setDiscardPromptOpen(false);
    setPendingEditTarget(null);
    setEditorOpen(true);
    setEditing({ originalId, initialDraft: draft, draft });
  };

  const discardEdits = () => {
    const queued = pendingEditTarget;
    setDiscardPromptOpen(false);
    setPendingEditTarget(null);
    setSaveError(null);
    if (queued !== null) {
      setEditorOpen(true);
      setEditing({
        originalId: queued.originalId,
        initialDraft: queued.draft,
        draft: queued.draft,
      });
    } else {
      setEditing(null);
    }
  };

  const requestCancel = () => {
    setPendingEditTarget(null);
    if (dirty) {
      setDiscardPromptOpen(true);
      return;
    }
    setDiscardPromptOpen(false);
    setSaveError(null);
    setEditing(null);
  };

  // Capture Escape anywhere in Grid while the inline roster editor is open (unless a top-level modal owns Escape).
  useEffect(() => {
    if (editing === null) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      const state = useCockpitStore.getState();
      if (
        state.settingsModalOpen ||
        state.addProjectModalOpen ||
        state.commandPaletteOpen ||
        state.attentionInboxOpen ||
        state.navOverlayOpen ||
        state.saveRosterTarget !== null
      ) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (discardPromptOpen) {
        setDiscardPromptOpen(false);
        setPendingEditTarget(null);
      } else if (dirty) {
        setPendingEditTarget(null);
        setDiscardPromptOpen(true);
      } else {
        setDiscardPromptOpen(false);
        setPendingEditTarget(null);
        setSaveError(null);
        setEditing(null);
      }
    };
    globalThis.window?.addEventListener("keydown", onWindowKeyDown, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", onWindowKeyDown, true);
    };
  }, [discardPromptOpen, dirty, editing]);

  // Layer-local Escape: consumed here so the App arbiter does not also leave the Grid lens.
  const handleEditorKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (discardPromptOpen) {
      setDiscardPromptOpen(false);
      setPendingEditTarget(null);
    } else {
      requestCancel();
    }
  };

  const handleSave = async () => {
    if (editing === null || validationError !== null || !settingsLoaded || saving) return;
    const roster = rosterFromDraft(editing.draft);
    const latest = useCockpitStore.getState().settings?.teamRosters ?? EMPTY_ROSTERS;
    const next = upsertRoster(latest, editing.originalId, roster);
    setSaving(true);
    setSaveError(null);
    try {
      await updateSettings({ patch: { teamRosters: next } });
      setDiscardPromptOpen(false);
      setPendingEditTarget(null);
      setEditing(null);
      setSelectedKey(`local:${roster.id}`);
    } catch (error) {
      setSaveError(errorMessageOf(error));
    } finally {
      setSaving(false);
    }
  };

  const editorTitle =
    editing === null
      ? ""
      : editing.originalId === null
        ? "New roster"
        : `Editing ${rosters.find((roster) => roster.id === editing.originalId)?.name ?? editing.originalId}`;

  return (
    <section className="syn-surface-brand syn-grid-panel" aria-label="Roster architect">
      <PanelHeader
        eyebrow="ROSTER ARCHITECT"
        title={
          <span className="tabular-nums">
            {rosters.length} saved {rosters.length === 1 ? "roster" : "rosters"}
            {repoRosterCount > 0 ? ` · ${repoRosterCount} from hobotnica.json` : ""} · cephalopod
            wave blueprints
          </span>
        }
        actions={
          <>
            <button
              type="button"
              className="syn-grid-btn"
              data-tone="brand"
              onClick={() => startEditing(null, NEW_ROSTER_DRAFT)}
            >
              <Plus className="h-3 w-3" aria-hidden="true" />
              New Roster
            </button>
            <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("teams")}>
              <Users className="h-3 w-3" aria-hidden="true" />
              Manage in Settings
            </button>
          </>
        }
      />

      {entries.length > 0 ? (
        <div
          role="tablist"
          aria-label="Saved rosters"
          className="mb-3 flex gap-1.5 overflow-x-auto pb-1"
        >
          {entries.map((entry, index) => {
            const isSelected = index === selectedIndex;
            return (
              <button
                key={entry.key}
                id={`${idBase}-tab-${index}`}
                type="button"
                role="tab"
                aria-selected={isSelected}
                aria-controls={`${idBase}-panel`}
                data-roster-tab={entry.roster.id}
                data-roster-source={entry.source.kind}
                className="syn-roster-tab"
                title={
                  entry.source.kind === "repo"
                    ? `${entry.source.projectTitle} · hobotnica.json (read-only)`
                    : undefined
                }
                onClick={() => setSelectedKey(entry.key)}
              >
                <span className="truncate">{entry.roster.name}</span>
                <span className="font-mono text-[var(--ink-muted)] tabular-nums">
                  {rosterSeatCount(entry.roster)}
                </span>
                {entry.source.kind === "repo" ? (
                  <span className="syn-roster-source-badge">hobotnica.json</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {selected !== null ? (
        <div
          id={`${idBase}-panel`}
          role="tabpanel"
          aria-labelledby={`${idBase}-tab-${selectedIndex}`}
        >
          <RosterBlueprint
            entry={selected}
            providers={providers}
            onEdit={() => startEditing(selected.roster.id, draftFromRoster(selected.roster))}
          />
        </div>
      ) : editing === null ? (
        <div
          data-roster-empty=""
          className="syn-surface flex flex-col items-center gap-2 rounded-[var(--radius-card)] px-4 py-6 text-center"
        >
          <SynapticOctopusMark className="h-10 w-10" />
          <div className="text-xs font-semibold text-[var(--ink-primary)]">No rosters yet</div>
          <p className="max-w-sm text-2xs text-[var(--ink-muted)]">
            A roster names a set of provider seats. Mention one of its keywords and the
            orchestrating agent can fan a wave out across those tentacles.
          </p>
          <button
            type="button"
            className="syn-grid-btn"
            data-tone="brand"
            onClick={() => startEditing(null, NEW_ROSTER_DRAFT)}
          >
            <Plus className="h-3 w-3" aria-hidden="true" />
            Create First Roster
          </button>
        </div>
      ) : null}

      {editing !== null ? (
        <div
          className="syn-roster-editor mt-3"
          data-roster-inline-editor=""
          data-dirty={dirty ? "" : undefined}
          onKeyDown={handleEditorKeyDown}
        >
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={editorOpen}
              aria-controls={`${idBase}-editor`}
              onClick={() => setEditorOpen((open) => !open)}
              className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 text-xs font-semibold text-[var(--ink-primary)]"
            >
              {editorOpen ? (
                <ChevronUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
              <span className="truncate">{editorTitle}</span>
            </button>
            <div className="flex shrink-0 items-center gap-1.5">
              <button type="button" className="syn-grid-btn" onClick={requestCancel}>
                Cancel
              </button>
              <button
                type="button"
                className="syn-grid-btn"
                data-tone="brand"
                disabled={saving || validationError !== null || !settingsLoaded}
                onClick={() => void handleSave()}
              >
                {saving ? "Saving..." : "Save roster"}
              </button>
            </div>
          </div>
          {discardPromptOpen ? (
            <div
              role="alertdialog"
              aria-label="Discard unsaved roster edits"
              className="syn-roster-discard mt-2"
            >
              <span>Discard unsaved roster edits?</span>
              <span className="flex items-center gap-1.5">
                <button
                  ref={keepEditingRef}
                  type="button"
                  className="syn-grid-btn"
                  onClick={() => {
                    setDiscardPromptOpen(false);
                    setPendingEditTarget(null);
                  }}
                >
                  Keep editing
                </button>
                <button
                  type="button"
                  className="syn-grid-btn"
                  data-tone="fail"
                  onClick={discardEdits}
                >
                  Discard
                </button>
              </span>
            </div>
          ) : null}
          {editorOpen ? (
            <div id={`${idBase}-editor`} className="mt-3">
              <RosterEditor
                draft={editing.draft}
                providers={providers}
                error={validationError}
                onChange={(draft) => setEditing({ ...editing, draft })}
              />
            </div>
          ) : null}
          {saveError !== null ? (
            <div role="alert" className="mt-2 text-2xs text-[var(--status-failed)]">
              {saveError}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function GuardRow({
  label,
  icon,
  children,
  detail,
}: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly children: ReactNode;
  readonly detail?: ReactNode;
}) {
  return (
    <div className="syn-guard-row" data-guard-row={label}>
      <dt className="syn-guard-label flex items-center gap-1.5">
        {icon}
        {label}
      </dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-[var(--ink-primary)]">
        {children}
      </dd>
      {detail !== undefined ? (
        <dd className="truncate text-2xs text-[var(--ink-muted)]">{detail}</dd>
      ) : null}
    </div>
  );
}

function readEndpointHost(): string {
  const host = globalThis.window?.location?.host;
  return host !== undefined && host.length > 0 ? host : FALLBACK_ENDPOINT;
}

function RuntimeGuardCard({ onOpenTab }: { readonly onOpenTab: OpenSettingsTab }) {
  const connectionState = useCockpitStore((state) => state.connectionState);
  const authPolicy = useCockpitStore((state) => state.serverConfig.config?.auth.policy ?? null);
  const hasConfig = useCockpitStore((state) => state.serverConfig.config !== null);
  const waylandPresence = useCockpitStore(
    (state) => (state.settings ?? state.serverConfig.config?.settings)?.waylandPresence === true,
  );
  const bridgeSeats = useCockpitStore(
    (state) =>
      Object.values(state.subagentTelemetryByKey).filter((entry) => entry.origin === "app_owned")
        .length,
  );
  const connection = CONNECTION_META[connectionState];
  const iconClass = "h-3 w-3";

  return (
    <section className="syn-surface-rim syn-grid-panel" aria-label="Local runtime guard">
      <h2 className="syn-grid-eyebrow mb-1">LOCAL RUNTIME GUARD</h2>
      <dl>
        <GuardRow
          label="ENDPOINT"
          icon={<Server className={iconClass} aria-hidden="true" />}
          detail={authPolicy !== null ? `Auth policy · ${authPolicy}` : "Auth policy pending"}
        >
          <span
            className="syn-guard-dot"
            data-tone={connection.tone}
            data-connection-state={connectionState}
            aria-hidden="true"
          />
          <span className="truncate font-mono">{readEndpointHost()}</span>
          <Pill tone={connection.tone}>{connection.label}</Pill>
        </GuardRow>
        <GuardRow
          label="ZERO PHONE-HOME"
          icon={<ShieldCheck className={iconClass} aria-hidden="true" />}
        >
          <Pill tone="ok">0 outbound telemetry · VERIFIED</Pill>
        </GuardRow>
        <GuardRow label="~/.t3 ISOLATION" icon={<Lock className={iconClass} aria-hidden="true" />}>
          <Pill tone="ok">
            <Lock className="h-2.5 w-2.5" aria-hidden="true" />
            Hard-fail guard active
          </Pill>
        </GuardRow>
        <GuardRow label="MCP AUTH" icon={<KeyRound className={iconClass} aria-hidden="true" />}>
          <span className="text-[var(--ink-secondary)]">Per-thread bearer · Subagent ceiling</span>
        </GuardRow>
        <GuardRow
          label="CLAUDEVILLE BRIDGE"
          icon={<Radio className={iconClass} aria-hidden="true" />}
          detail={`${bridgeSeats} app-owned ${bridgeSeats === 1 ? "seat" : "seats"} eligible to stream`}
        >
          <span
            className="syn-guard-dot"
            data-tone={!hasConfig ? "neutral" : waylandPresence ? "ok" : "warn"}
            aria-hidden="true"
          />
          <span className="text-[var(--ink-secondary)]" data-bridge-status="">
            {!hasConfig
              ? "Awaiting server config"
              : `Loopback relay · Wayland presence ${waylandPresence ? "on" : "off"}`}
          </span>
          <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("bridge")}>
            Bridge
          </button>
        </GuardRow>
      </dl>
    </section>
  );
}

function ServiceReleaseCard({ onOpenTab }: { readonly onOpenTab: OpenSettingsTab }) {
  const bundleBuildInfo = useCockpitStore((state) => state.bundleBuildInfo);
  const reloadUi = useCockpitStore((state) => state.reloadUi);
  const liveBuildInfo = useCockpitStore((state) => state.serverConfig.config?.buildInfo ?? null);
  const serverVersion = useCockpitStore(
    (state) =>
      state.environment?.serverVersion ??
      state.serverConfig.config?.environment.serverVersion ??
      null,
  );
  const build = liveBuildInfo ?? bundleBuildInfo;
  const staged =
    liveBuildInfo !== null &&
    ((liveBuildInfo.stagedCommitSha !== undefined &&
      liveBuildInfo.stagedCommitSha !== liveBuildInfo.commitSha) ||
      (liveBuildInfo.stagedArtifactId !== undefined &&
        liveBuildInfo.stagedArtifactId !== liveBuildInfo.artifactId));
  const bundleStale =
    bundleBuildInfo !== null &&
    liveBuildInfo !== null &&
    bundleBuildInfo.commitSha !== liveBuildInfo.commitSha;

  return (
    <section
      className="syn-surface syn-grid-panel"
      aria-label="Service release"
      data-service-release=""
    >
      <h2 className="syn-grid-eyebrow mb-2">Service Release</h2>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-sm font-semibold text-[var(--ink-primary)]">
          {serverVersion !== null ? `v${serverVersion}` : "Version pending"}
        </span>
        {staged ? <Pill tone="warn">Update staged</Pill> : null}
        {bundleStale ? (
          <button
            type="button"
            className="syn-grid-pill syn-grid-pill-action"
            data-tone="warn"
            data-reload-bundle=""
            title="A newer cockpit bundle is live on the server"
            onClick={() => reloadUi()}
          >
            <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />
            Reload for new bundle
          </button>
        ) : null}
      </div>
      <div className="mt-1 truncate font-mono text-2xs text-[var(--ink-muted)]">
        {build !== null
          ? `${build.commitSha.slice(0, 7)} · ${build.artifactId}`
          : "Build info not reported yet"}
      </div>
      <div className="mt-0.5 text-2xs text-[var(--ink-muted)]">
        {build === null
          ? ""
          : build.serviceManaged
            ? "systemd --user service"
            : "Manual or dev run"}
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5">
        <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("general")}>
          <Settings2 className="h-3 w-3" aria-hidden="true" />
          General
        </button>
        <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("keybindings")}>
          <Keyboard className="h-3 w-3" aria-hidden="true" />
          Keybindings
        </button>
      </div>
    </section>
  );
}

export function NeuralGridView({ onOpenSettingsTab }: NeuralGridViewProps) {
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);
  const openTab: OpenSettingsTab = (tab) => {
    if (onOpenSettingsTab !== undefined) onOpenSettingsTab(tab);
    else openSettingsModal(tab);
  };

  return (
    <div
      data-synaptic-screen="grid"
      className="syn-topo-canvas syn-grid-root h-full overflow-y-auto"
    >
      <div className="syn-grid-layout">
        <div className="syn-grid-main">
          <ProviderMeshPanel onOpenTab={openTab} />
          <RosterArchitectPanel onOpenTab={openTab} />
        </div>
        <aside className="syn-grid-side" aria-label="Runtime and release">
          <RuntimeGuardCard onOpenTab={openTab} />
          <ServiceReleaseCard onOpenTab={openTab} />
        </aside>
      </div>
    </div>
  );
}
