import { nativeModelUsage } from "@hobotnica/shared/usageWindows";
import { useT } from "../../i18n/index.ts";
import { AlertTriangle, Zap } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";

import "../../styles/synaptic.css";
import { useCockpitStore, type CockpitStoreState } from "../../state/cockpitStore.ts";
import { selectConstellationTopbarSummary } from "../../state/constellationTopbarSummary.ts";
import { subscribeSharedTick } from "../../state/sharedClock.ts";
import { cancelHudImpulse, triggerHudImpulse } from "../../state/hudImpulse.ts";

const LOOPBACK_IPV4_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/u;

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "::1" || normalized === "[::1]" || /^\[::1\]:\d+$/u.test(normalized)) {
    return true;
  }
  const hostname = normalized.split(":")[0] ?? "";
  return hostname === "localhost" || LOOPBACK_IPV4_RE.test(hostname);
}

export interface SynapticTopbarProps {
  /** Synapse hands the bar's middle to the live stream header, which portals into the slot. */
  readonly fusedStream?: boolean | undefined;
  readonly streamSlotRef?: ((element: HTMLDivElement | null) => void) | undefined;
  /** Narrow and half-tile widths fold inline host text and compact attention badges. */
  readonly compact?: boolean | undefined;
}

function splitStatusLine(line: string): readonly [string, string | null] {
  const splitIndex = line.indexOf(" // ");
  if (splitIndex === -1) return [line, null];
  return [line.slice(0, splitIndex), line.slice(splitIndex + 4)];
}

interface OverdriveFleetCounters {
  readonly active: number;
  readonly settled: number;
  readonly totalFailed: number;
  readonly liveFailed: number;
  readonly collision: number;
  readonly exhausted: number;
  readonly resetAt: number;
}

function normalizeCollisionPath(rawPath: string): string {
  return rawPath.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
}

function computeOverdriveFleetSignal(
  telemetry: CockpitStoreState["subagentTelemetryByKey"],
  providers: CockpitStoreState["providers"],
) {
  let active = 0;
  let settled = 0;
  let totalFailed = 0;
  const activeSeats: Array<CockpitStoreState["subagentTelemetryByKey"][string]> = [];
  const failedSeats: Array<CockpitStoreState["subagentTelemetryByKey"][string]> = [];
  const activeWaveKeys = new Set<string>();
  const supersededSubagentIds = new Set<string>();

  for (const entry of Object.values(telemetry)) {
    if (entry.origin === "root") continue;
    if (entry.supersedes) {
      supersededSubagentIds.add(`${entry.owningThreadId}\u0000${entry.supersedes}`);
    }
    if (entry.phase === "failed") {
      totalFailed += 1;
      failedSeats.push(entry);
      continue;
    }
    if (entry.phase === "completed") {
      settled += 1;
      continue;
    }
    if (
      entry.completedAtMs === null &&
      entry.workState !== "paused" &&
      entry.phase !== "interrupted"
    ) {
      active += 1;
      activeSeats.push(entry);
      if (entry.waveId !== null) {
        activeWaveKeys.add(`${entry.owningThreadId}\u0000${entry.waveId}`);
      }
    }
  }

  let liveFailed = 0;
  for (const seat of failedSeats) {
    if (supersededSubagentIds.has(`${seat.owningThreadId}\u0000${seat.subagentId}`)) continue;
    if (
      seat.completedAtMs === null ||
      (seat.waveId !== null && activeWaveKeys.has(`${seat.owningThreadId}\u0000${seat.waveId}`))
    ) {
      liveFailed += 1;
    }
  }

  let collision = 0;
  if (activeSeats.length > 1) {
    const writersByPath = new Map<string, string>();
    const collidedPaths = new Set<string>();
    for (const seat of activeSeats) {
      const scope = seat.cwd ?? seat.owningThreadId;
      for (const item of seat.workingSet) {
        if (item.op !== "edit" && item.op !== "write") continue;
        const normalized = normalizeCollisionPath(item.path);
        if (normalized.length === 0) continue;
        const key = `${scope}\u0000${normalized}`;
        const writer = writersByPath.get(key);
        if (writer === undefined) writersByPath.set(key, seat.key);
        else if (writer !== seat.key) collidedPaths.add(key);
      }
    }
    collision = collidedPaths.size;
  }

  let exhausted = 0;
  let resetAt = Infinity;
  if (activeSeats.length > 0) {
    const now = Date.now();
    const activeModels = new Map<string, Set<string | undefined>>();
    for (const seat of activeSeats) {
      const key =
        seat.providerInstanceId !== null
          ? `instance:${seat.providerInstanceId}`
          : `driver:${seat.providerDriver}`;
      const models = activeModels.get(key) ?? new Set<string | undefined>();
      models.add(seat.model ?? undefined);
      activeModels.set(key, models);
    }
    for (const provider of providers) {
      if (!provider.enabled || provider.status === "disabled") continue;
      const instance = activeModels.get(`instance:${provider.instanceId}`);
      const driver = activeModels.get(`driver:${provider.driver}`);
      if (!instance && !driver) continue;
      if (provider.driver === "deepseek") {
        if (provider.dashboardBalance !== undefined && provider.dashboardBalance.balance <= 0) {
          exhausted += 1;
        }
        continue;
      }
      for (const model of [...(instance ?? []), ...(driver ?? [])]) {
        const usage = nativeModelUsage(provider, now, model);
        if (usage.headroom !== "exhausted") continue;
        exhausted += 1;
        const reset = Date.parse(usage.exhaustedWindow?.resetsAt ?? "");
        if (Number.isFinite(reset)) resetAt = Math.min(resetAt, reset);
        break;
      }
    }
  }

  return {
    resetAt,
    signal: `${active}:${settled}:${totalFailed}:${liveFailed}:${collision}:${exhausted}:${resetAt}`,
  };
}

let cachedOverdriveSignal: {
  readonly telemetry: CockpitStoreState["subagentTelemetryByKey"];
  readonly providers: CockpitStoreState["providers"];
  readonly signal: string;
  readonly resetAt: number;
} | null = null;

function selectOverdriveFleetSignal(state: CockpitStoreState): string {
  if (state.hudIntensity !== "overdrive") return "";
  if (
    cachedOverdriveSignal !== null &&
    cachedOverdriveSignal.telemetry === state.subagentTelemetryByKey &&
    cachedOverdriveSignal.providers === state.providers &&
    (cachedOverdriveSignal.resetAt === Infinity || cachedOverdriveSignal.resetAt > Date.now())
  ) {
    return cachedOverdriveSignal.signal;
  }
  const { signal, resetAt } = computeOverdriveFleetSignal(
    state.subagentTelemetryByKey,
    state.providers,
  );
  cachedOverdriveSignal = {
    telemetry: state.subagentTelemetryByKey,
    providers: state.providers,
    resetAt,
    signal,
  };
  return signal;
}

function parseOverdriveSignal(signal: string): OverdriveFleetCounters | null {
  if (signal.length === 0) return null;
  const [active, settled, totalFailed, liveFailed, collision, exhausted, resetAt] = signal
    .split(":")
    .map(Number);
  return {
    active: active || 0,
    settled: settled || 0,
    totalFailed: totalFailed || 0,
    liveFailed: liveFailed || 0,
    collision: collision || 0,
    exhausted: exhausted || 0,
    resetAt: resetAt ?? Infinity,
  };
}

const noTick = () => () => {};

function selectHasOverdriveRootActivity(state: CockpitStoreState): boolean {
  if (state.hudIntensity !== "overdrive") return false;
  for (const thread of Object.values(state.shell.threadsById)) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    if (thread.activeRunId != null || thread.status === "running") return true;
  }
  return false;
}

function isSplitSynapse(state: CockpitStoreState): boolean {
  return (
    state.activeLens === "synapse" && !state.workspace.focus && state.workspace.order.length > 1
  );
}

export const SynapticTopbar = memo(function SynapticTopbar({
  fusedStream = false,
  streamSlotRef,
  compact = false,
}: SynapticTopbarProps = {}) {
  const t = useT("shell");
  const activeLens = useCockpitStore((state) => state.activeLens);
  const connectionState = useCockpitStore((state) => state.connectionState);
  const globalNeedsYouCount = useCockpitStore((state) => state.globalNeedsYouCount);
  const setActiveLens = useCockpitStore((state) => state.setActiveLens);

  // Escape closes the popover through the App's topmost-layer arbiter, not a local listener.
  const runtimeOpen = useCockpitStore((state) => state.runtimePopoverOpen);
  const setRuntimeOpen = useCockpitStore((state) => state.setRuntimePopoverOpen);
  const runtimeContainerRef = useRef<HTMLDivElement | null>(null);
  const runtimeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const runtimeWasOpenRef = useRef(false);
  const impulseRailRef = useRef<HTMLSpanElement | null>(null);
  const prevOverdriveRef = useRef<OverdriveFleetCounters | null>(null);

  const overdriveSignal = useCockpitStore(selectOverdriveFleetSignal);
  const overdriveRootActive = useCockpitStore(selectHasOverdriveRootActivity);
  const overdriveCounters = useMemo(() => parseOverdriveSignal(overdriveSignal), [overdriveSignal]);
  // Wake the cached selector at a quota reset even when no new telemetry arrives.
  const resetAt = overdriveCounters?.resetAt ?? Infinity;
  useSyncExternalStore(
    Number.isFinite(resetAt) ? subscribeSharedTick : noTick,
    () => Date.now() >= resetAt,
    () => false,
  );
  const isOverdrive = overdriveCounters !== null;
  const hasOverdriveActivity = isOverdrive && (overdriveCounters.active > 0 || overdriveRootActive);
  const hasOverdriveFault =
    overdriveCounters !== null &&
    (overdriveCounters.collision > 0 ||
      overdriveCounters.liveFailed > 0 ||
      overdriveCounters.exhausted > 0);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- subscribes to prefers-reduced-motion media query and cancels any in-flight WAAPI impulse on motion reduction or unmount
  useEffect(() => {
    const rail = impulseRailRef.current;
    const matchMedia = globalThis.window?.matchMedia;
    const reducedMotionQuery =
      typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
    const handleReducedMotionChange = (event: MediaQueryListEvent) => {
      if (event.matches) cancelHudImpulse(impulseRailRef.current ?? rail);
    };
    if (reducedMotionQuery !== null) {
      if (typeof reducedMotionQuery.addEventListener === "function") {
        reducedMotionQuery.addEventListener("change", handleReducedMotionChange);
      } else if (typeof reducedMotionQuery.addListener === "function") {
        reducedMotionQuery.addListener(handleReducedMotionChange);
      }
    }
    return () => {
      if (reducedMotionQuery !== null) {
        if (typeof reducedMotionQuery.removeEventListener === "function") {
          reducedMotionQuery.removeEventListener("change", handleReducedMotionChange);
        } else if (typeof reducedMotionQuery.removeListener === "function") {
          reducedMotionQuery.removeListener(handleReducedMotionChange);
        }
      }
      cancelHudImpulse(rail);
    };
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fires or cancels a finite Overdrive WAAPI impulse on real fleet transitions without polling
  useEffect(() => {
    if (overdriveCounters === null) {
      prevOverdriveRef.current = null;
      cancelHudImpulse(impulseRailRef.current);
      return;
    }
    const prev = prevOverdriveRef.current;
    prevOverdriveRef.current = overdriveCounters;
    if (prev === null) return;
    if (
      overdriveCounters.collision > prev.collision ||
      overdriveCounters.liveFailed > prev.liveFailed ||
      overdriveCounters.totalFailed > prev.totalFailed ||
      overdriveCounters.exhausted > prev.exhausted
    ) {
      triggerHudImpulse(impulseRailRef.current, "fault");
    } else if (overdriveCounters.active > prev.active) {
      triggerHudImpulse(impulseRailRef.current, "cyan");
    } else if (overdriveCounters.settled > prev.settled) {
      triggerHudImpulse(impulseRailRef.current, "success");
    }
  }, [overdriveCounters]);

  useEffect(() => {
    if (!runtimeOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (runtimeContainerRef.current?.contains(event.target as Node)) return;
      setRuntimeOpen(false);
    };
    globalThis.document?.addEventListener("mousedown", handlePointerDown);
    return () => {
      globalThis.document?.removeEventListener("mousedown", handlePointerDown);
    };
  }, [runtimeOpen, setRuntimeOpen]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- returns focus to the trigger when an Escape close removes the focused popover from the DOM
  useLayoutEffect(() => {
    const wasOpen = runtimeWasOpenRef.current;
    runtimeWasOpenRef.current = runtimeOpen;
    if (!wasOpen || runtimeOpen) return;
    const active = globalThis.document?.activeElement ?? null;
    if (active === null || active === globalThis.document?.body) runtimeTriggerRef.current?.focus();
  }, [runtimeOpen]);

  const constellationSummary = useCockpitStore((state) =>
    !fusedStream && state.activeLens === "constellation"
      ? selectConstellationTopbarSummary(state)
      : "0:0",
  );
  const [orchestratorCount, activeSeats] = useMemo(() => {
    const [roots, seats] = constellationSummary.split(":");
    return [Number(roots) || 0, Number(seats) || 0] as const;
  }, [constellationSummary]);
  const splitPaneCount = useCockpitStore((state) =>
    !fusedStream && isSplitSynapse(state) ? state.workspace.order.length : 0,
  );
  const hasActiveThread = useCockpitStore((state) =>
    !fusedStream &&
    !isSplitSynapse(state) &&
    (state.activeLens === "synapse" || state.activeLens === "council")
      ? Boolean(state.activeThreadId && state.shell.threadsById[state.activeThreadId])
      : false,
  );
  const activeThreadTitle = useCockpitStore((state) => {
    if (
      fusedStream ||
      isSplitSynapse(state) ||
      (state.activeLens !== "synapse" && state.activeLens !== "council")
    ) {
      return "";
    }
    return state.activeThreadId ? (state.shell.threadsById[state.activeThreadId]?.title ?? "") : "";
  });
  const activeProjectTitle = useCockpitStore((state) => {
    if (
      fusedStream ||
      isSplitSynapse(state) ||
      state.activeLens !== "synapse" ||
      !state.activeThreadId
    ) {
      return "";
    }
    const thread = state.shell.threadsById[state.activeThreadId];
    return thread ? (state.shell.projectsById[thread.projectId]?.title ?? "") : "";
  });

  const breadcrumb = useMemo(() => {
    if (fusedStream) return "";
    switch (activeLens) {
      case "constellation":
        return t("CONSTELLATION // ORCHESTRATORS {orchestrators} · ACTIVE AGENTS {seats}", {
          orchestrators: orchestratorCount,
          seats: activeSeats,
        });
      case "synapse":
        if (splitPaneCount > 1) {
          return t("SYNAPSE // {count} PANES", { count: splitPaneCount });
        }
        if (hasActiveThread) {
          const projectPrefix = activeProjectTitle ? `${activeProjectTitle} / ` : "";
          return `${t("SYNAPSE")} // ${projectPrefix}${activeThreadTitle || t("Untitled thread")}`;
        }
        return t("SYNAPSE // NEW MISSION");
      case "council":
        return hasActiveThread
          ? `${t("COUNCIL ARENA")} // ${activeThreadTitle || t("Wave Verdict Matrix")}`
          : t("COUNCIL ARENA // VERDICT MATRIX");
      case "triage":
        return t("ATTENTION TRIAGE // {count} PENDING", { count: globalNeedsYouCount });
      case "grid":
        return t("NEURAL GRID // PROVIDERS & ROSTERS");
    }
  }, [
    fusedStream,
    activeLens,
    splitPaneCount,
    activeProjectTitle,
    activeThreadTitle,
    hasActiveThread,
    activeSeats,
    orchestratorCount,
    globalNeedsYouCount,
    t,
  ]);

  const [lensName, lensDetail] = useMemo(() => splitStatusLine(breadcrumb), [breadcrumb]);

  const hostLabel =
    typeof globalThis.window !== "undefined" && globalThis.window.location?.host
      ? globalThis.window.location.host
      : "127.0.0.1:3873";

  const showHostInline =
    !fusedStream && !compact && !(connectionState === "connected" && isLoopbackHost(hostLabel));
  const needsYouLabel = compact
    ? String(globalNeedsYouCount)
    : t("{count} NEEDS YOU", { count: globalNeedsYouCount });

  return (
    <header
      data-slot="synaptic-topbar"
      data-fused-stream={fusedStream ? "true" : "false"}
      data-compact={compact ? "true" : "false"}
      data-overdrive-active={hasOverdriveActivity ? "true" : undefined}
      data-overdrive-fault={hasOverdriveFault ? "true" : undefined}
      className="syn-topbar relative flex h-11 shrink-0 items-center justify-between gap-3 px-3 select-none"
    >
      <div className="flex h-full min-w-0 flex-1 items-center gap-2.5">
        {compact && fusedStream ? null : (
          <>
            <button
              type="button"
              onClick={() => setActiveLens("constellation")}
              className="syn-topbar-brand cockpit-brand-wordmark shrink-0 cursor-pointer text-sm leading-none font-bold tracking-[-0.02em]"
            >
              Хоботница
            </button>
            <span className="syn-topbar-sep shrink-0" aria-hidden="true" />
          </>
        )}
        {fusedStream ? (
          <div
            ref={streamSlotRef}
            id="synaptic-topbar-stream-slot"
            data-slot="synaptic-topbar-stream-slot"
            className="flex h-full min-w-0 flex-1 items-center"
          />
        ) : (
          <span
            data-slot="synaptic-topbar-lens"
            title={breadcrumb}
            className="flex min-w-0 flex-1 items-baseline overflow-hidden leading-tight"
          >
            <span className="syn-topbar-lens-name">{lensName}</span>
            {lensDetail === null ? null : (
              <>
                <span className="syn-topbar-lens-sep" aria-hidden="true">
                  {" // "}
                </span>
                <span className="syn-topbar-lens-detail">{lensDetail}</span>
              </>
            )}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {isOverdrive && !compact ? (
          <span aria-hidden="true" data-slot="overdrive-badge" className="syn-topbar-overdrive">
            <Zap className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t("OVERDRIVE")}</span>
            <svg className="syn-topbar-osc" viewBox="0 0 34 12" fill="none" aria-hidden="true">
              <g className="syn-topbar-osc-wave">
                <path
                  d="M0 6 L5 6 L8 2 L11 10 L14 4 L17 7 L22 6 L27 6 L30 2 L33 10 L36 4 L39 7 L44 6 L49 6 L52 2 L55 10 L58 4 L61 7 L68 6"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </g>
            </svg>
          </span>
        ) : null}
        {globalNeedsYouCount <= 0 ? null : (
          <button
            type="button"
            onClick={() => setActiveLens("triage")}
            aria-current={activeLens === "triage" ? "page" : undefined}
            aria-label={t("Open Attention Triage ({count} pending)", {
              count: globalNeedsYouCount,
            })}
            className="syn-topbar-alert"
          >
            <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{needsYouLabel}</span>
          </button>
        )}

        <div
          ref={runtimeContainerRef}
          data-connection={connectionState}
          className="syn-topbar-runtime-wrap relative shrink-0"
        >
          <button
            ref={runtimeTriggerRef}
            type="button"
            onClick={() => setRuntimeOpen(!runtimeOpen)}
            aria-haspopup="dialog"
            aria-expanded={runtimeOpen}
            aria-label={t("Local runtime {host} ({state})", {
              host: hostLabel,
              state: t(connectionState),
            })}
            title={t("Local runtime: {host} ({state})", {
              host: hostLabel,
              state: t(connectionState),
            })}
            data-slot="synaptic-runtime-trigger"
            className="syn-topbar-runtime"
          >
            <span aria-hidden="true" className="syn-topbar-led" />
            {showHostInline ? <span>{hostLabel}</span> : null}
          </button>

          {runtimeOpen ? (
            <div
              role="dialog"
              aria-label={t("Runtime status")}
              data-topmost-layer="runtime-popover"
              data-slot="synaptic-runtime-popover"
              className="syn-runtime-popover absolute top-full right-0 z-[var(--z-popover)] mt-1.5 rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="syn-runtime-eyebrow font-mono text-[10px] leading-none font-semibold tracking-[0.12em] text-[var(--ink-muted)] uppercase">
                  {t("LOCAL RUNTIME")}
                </span>
                <span className="syn-runtime-state inline-flex items-center gap-1.5 font-mono text-[11px] leading-none font-medium">
                  <span aria-hidden="true" className="syn-topbar-led" />
                  {t(connectionState)}
                </span>
              </div>
              <p className="syn-runtime-host mt-2.5 rounded-[var(--radius-chip)] border border-[var(--hairline-subtle)] bg-[var(--surface-code)] px-2 py-1.5 font-mono text-xs font-medium text-[var(--ink-primary)] tabular-nums">
                {hostLabel}
              </p>
              <button
                type="button"
                onClick={() => {
                  setRuntimeOpen(false);
                  setActiveLens("grid");
                }}
                className="syn-runtime-link mt-2.5 inline-flex h-[30px] w-full cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-panel)] font-mono text-[11px] leading-none font-medium text-[var(--ink-secondary)]"
              >
                {t("Open Neural Grid")}
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <span
        aria-hidden="true"
        className="syn-ribbon-line pointer-events-none absolute right-0 bottom-0 left-0 h-px"
      />
      <span
        ref={impulseRailRef}
        aria-hidden="true"
        data-overdrive-impulse-rail=""
        className="pointer-events-none absolute right-0 bottom-0 left-0 h-[2px]"
      />
    </header>
  );
});
