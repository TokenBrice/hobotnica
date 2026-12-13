import { useT } from "../../i18n/index.ts";
import { AlertTriangle, Search } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef } from "react";

import "../../styles/synaptic.css";
import { IS_MAC } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  resolveProviderIdentityMeta,
  selectProviderQuotaWindows,
  type QuotaMicroBarWindow,
} from "../../state/providerOptions.ts";
import { selectFleetIndex, selectFleetScope } from "../../state/fleetIndex.ts";
import { QuotaMicroBars } from "../QuotaMicroBars.tsx";
import { HudLedMeter, type HudMeterTone } from "./SynapticMeters.tsx";

const PROVIDER_ABBR: Readonly<Record<string, string>> = {
  claude: "CL",
  gemini: "GM",
  codex: "CX",
  deepseek: "DS",
  grok: "GK",
  glm: "GL",
};

const PALETTE_SHORTCUT = IS_MAC ? "⌘K" : "Ctrl+K";

export interface SynapticTopbarProps {
  readonly onProvider?: (id: string) => void;
  /** Synapse hands the bar's middle to the live stream header, which portals into the slot. */
  readonly fusedStream?: boolean | undefined;
  readonly streamSlotRef?: ((element: HTMLDivElement | null) => void) | undefined;
  /** Narrow and half-tile widths fold host and secondary quotas into the runtime popover. */
  readonly compact?: boolean | undefined;
}

interface QuotaChip {
  readonly id: string;
  readonly abbr: string;
  readonly label: string;
  readonly remaining: number;
  readonly tone: HudMeterTone;
}

const QUOTA_TONE_INK: Readonly<Record<HudMeterTone, string>> = {
  default: "var(--ink-secondary)",
  success: "var(--status-success)",
  warn: "var(--status-needs-you)",
  critical: "var(--status-failed)",
};

function quotaChipTone(window: QuotaMicroBarWindow): HudMeterTone {
  if (window.remainingPercent < 10) return "critical";
  return window.isWarning ? "warn" : "default";
}

export const SynapticTopbar = memo(function SynapticTopbar({
  onProvider,
  fusedStream = false,
  streamSlotRef,
  compact = false,
}: SynapticTopbarProps = {}) {
  const t = useT("shell");
  const activeLens = useCockpitStore((state) => state.activeLens);
  const connectionState = useCockpitStore((state) => state.connectionState);
  const globalNeedsYouCount = useCockpitStore((state) => state.globalNeedsYouCount);
  const providers = useCockpitStore((state) => state.providers);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const setActiveLens = useCockpitStore((state) => state.setActiveLens);
  const setCommandPaletteOpen = useCockpitStore((state) => state.setCommandPaletteOpen);

  // Escape closes the popover through the App's topmost-layer arbiter, not a local listener.
  const runtimeOpen = useCockpitStore((state) => state.runtimePopoverOpen);
  const setRuntimeOpen = useCockpitStore((state) => state.setRuntimePopoverOpen);
  const runtimeContainerRef = useRef<HTMLDivElement | null>(null);
  const runtimeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const runtimeWasOpenRef = useRef(false);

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

  const activeSeats = useCockpitStore((state) =>
    state.activeLens === "constellation"
      ? selectFleetScope(selectFleetIndex(state), { projectId: state.selectedProjectFilterId })
          .counts.liveSeatCount
      : 0,
  );
  const projectFilter = useCockpitStore((state) => state.selectedProjectFilterId);
  const repoCount = useMemo(
    () =>
      Object.values(projectsById).filter(
        (project) =>
          project.archivedAt == null && (projectFilter === null || project.id === projectFilter),
      ).length,
    [projectsById, projectFilter],
  );

  const activeThread = activeThreadId ? (threadsById[activeThreadId] ?? null) : null;
  const activeProject = activeThread ? (projectsById[activeThread.projectId] ?? null) : null;

  const quotaProviders = useMemo(
    () =>
      providers.flatMap((provider) => {
        if (!provider.enabled || provider.status === "disabled") return [];
        const windows = selectProviderQuotaWindows(provider);
        if (windows.length === 0) return [];
        return [
          {
            provider,
            windows,
            displayName: provider.displayName ?? provider.instanceId,
          },
        ];
      }),
    [providers],
  );

  const quotaChips = useMemo<ReadonlyArray<QuotaChip>>(
    () =>
      quotaProviders.slice(0, 3).map(({ provider, windows, displayName }) => {
        const tightest = windows.reduce((lowest, window) =>
          window.remainingPercent < lowest.remainingPercent ? window : lowest,
        );
        const identity = resolveProviderIdentityMeta(provider.driver, provider.instanceId);
        return {
          id: provider.instanceId,
          abbr: PROVIDER_ABBR[identity.key] ?? displayName.slice(0, 2).toUpperCase(),
          label: t("{name}: {percent}% remaining", {
            name: displayName,
            percent: Math.round(tightest.remainingPercent),
          }),
          remaining: Math.round(tightest.remainingPercent),
          tone: quotaChipTone(tightest),
        };
      }),
    [quotaProviders, t],
  );

  const breadcrumb = useMemo(() => {
    switch (activeLens) {
      case "constellation":
        return t("CONSTELLATION // {projects} REPOS · {seats} ACTIVE SEATS", {
          projects: repoCount,
          seats: activeSeats,
        });
      case "synapse":
        if (activeThread) {
          const projectPrefix = activeProject ? `${activeProject.title} / ` : "";
          return `${t("SYNAPSE")} // ${projectPrefix}${activeThread.title || t("Untitled thread")}`;
        }
        return t("SYNAPSE // NEW MISSION");
      case "council":
        return activeThread
          ? `${t("COUNCIL ARENA")} // ${activeThread.title || t("Wave Verdict Matrix")}`
          : t("COUNCIL ARENA // VERDICT MATRIX");
      case "triage":
        return t("ATTENTION TRIAGE // {count} PENDING", { count: globalNeedsYouCount });
      case "grid":
        return t("NEURAL GRID // PROVIDERS & ROSTERS");
    }
  }, [activeLens, activeProject, activeThread, activeSeats, repoCount, globalNeedsYouCount, t]);

  const hostLabel =
    typeof globalThis.window !== "undefined" && globalThis.window.location?.host
      ? globalThis.window.location.host
      : "127.0.0.1:3873";

  const connectionColor =
    connectionState === "connected"
      ? "var(--status-success)"
      : connectionState === "reconnecting" || connectionState === "connecting"
        ? "var(--status-needs-you)"
        : "var(--status-failed)";

  const showQuotaChips = !fusedStream && !compact && quotaChips.length > 0;
  const showHostInline = !fusedStream && !compact;
  const needsYouLabel = compact
    ? String(globalNeedsYouCount)
    : t("{count} NEEDS YOU", { count: globalNeedsYouCount });

  return (
    <header
      data-slot="synaptic-topbar"
      data-fused-stream={fusedStream ? "true" : "false"}
      data-compact={compact ? "true" : "false"}
      className="relative flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--hairline-subtle)] bg-[var(--surface-rail)] px-3 select-none"
    >
      <div className={`flex min-w-0 items-center gap-2.5 ${fusedStream ? "h-full flex-1" : ""}`}>
        {compact && fusedStream ? null : (
          <>
            <button
              type="button"
              onClick={() => setActiveLens("constellation")}
              className="cockpit-brand-wordmark shrink-0 cursor-pointer text-sm leading-none font-bold tracking-[-0.02em]"
            >
              Хоботница
            </button>
            <span className="h-3.5 w-px shrink-0 bg-[var(--hairline-strong)]" aria-hidden="true" />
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
            className="truncate font-mono text-[10.5px] tracking-wider text-[var(--ink-secondary)]"
          >
            {breadcrumb}
          </span>
        )}
      </div>

      {fusedStream ? null : (
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          aria-label={t("Search fleet, threads, or spawn wave")}
          className="hidden h-7 w-full max-w-xs cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-2.5 text-2xs text-[var(--ink-muted)] transition-colors hover:border-[var(--syn-cyan-border)] hover:text-[var(--ink-primary)] md:flex"
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <Search className="h-3 w-3 shrink-0 text-[var(--syn-cyan)]" aria-hidden="true" />
            <span className="truncate">{t("Search fleet, threads, or spawn wave...")}</span>
          </span>
          <kbd className="cockpit-kbd shrink-0">{PALETTE_SHORTCUT}</kbd>
        </button>
      )}

      <div className="flex shrink-0 items-center gap-2">
        {showQuotaChips ? (
          <div
            title={t("View provider quota & failover mesh")}
            data-slot="synaptic-quota-chips"
            className="inline-flex cursor-pointer items-center gap-2 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-2 py-1 transition-colors hover:border-[var(--syn-cyan-border)]"
          >
            {quotaChips.map((chip) => (
              <button
                type="button"
                onClick={() => {
                  if (onProvider) onProvider(chip.id);
                  else setActiveLens("grid");
                }}
                aria-label={t("Open Neural Grid, {provider}", { provider: chip.label })}
                key={chip.id}
                title={chip.label}
                data-quota-chip={chip.id}
                className="inline-flex items-center gap-1 font-mono text-[10px] tabular-nums"
              >
                <span className="text-[var(--ink-muted)]">{chip.abbr}</span>
                <HudLedMeter
                  percent={chip.remaining}
                  segments={8}
                  width={32}
                  height={8}
                  tone={chip.tone}
                  ariaLabel={chip.label}
                />
                <span className="font-semibold" style={{ color: QUOTA_TONE_INK[chip.tone] }}>
                  {chip.remaining}%
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {globalNeedsYouCount === 0 ? null : (
          <button
            type="button"
            onClick={() => setActiveLens("triage")}
            aria-label={t("Open Attention Triage ({count} pending)", {
              count: globalNeedsYouCount,
            })}
            className={`inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border px-2 font-mono text-[10px] font-semibold tabular-nums transition-colors ${
              globalNeedsYouCount > 0
                ? "border-[var(--status-needs-you)]/45 bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)] hover:brightness-110"
                : "border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            }`}
          >
            <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{needsYouLabel}</span>
          </button>
        )}

        <div ref={runtimeContainerRef} className="relative shrink-0">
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
            className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] px-2 font-mono text-[10px] transition-colors ${
              runtimeOpen
                ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            }`}
          >
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: connectionColor }}
            />
            {showHostInline ? <span>{hostLabel}</span> : null}
          </button>

          {runtimeOpen ? (
            <div
              role="dialog"
              aria-label={t("Runtime status")}
              data-topmost-layer="runtime-popover"
              data-slot="synaptic-runtime-popover"
              className="absolute top-full right-0 z-[var(--z-popover)] mt-1.5 w-[264px] rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-3 shadow-[var(--shadow-popover)]"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[10px] tracking-wider text-[var(--ink-secondary)]">
                  {t("LOCAL RUNTIME")}
                </span>
                <span
                  className="inline-flex items-center gap-1.5 font-mono text-2xs"
                  style={{ color: connectionColor }}
                >
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: connectionColor }}
                  />
                  {t(connectionState)}
                </span>
              </div>
              <p className="tabular-nums mt-2 font-mono text-xs text-[var(--ink-primary)]">
                {hostLabel}
              </p>
              {quotaProviders.length > 0 ? (
                <div className="mt-3 flex flex-col gap-1.5 border-t border-[var(--hairline-subtle)] pt-2">
                  {quotaProviders.map(({ provider, windows, displayName }) => (
                    <div key={provider.instanceId} className="space-y-1">
                      <p className="break-words text-2xs text-[var(--ink-secondary)]">
                        {displayName}
                      </p>
                      <QuotaMicroBars windows={windows} layout="stacked" />
                    </div>
                  ))}
                </div>
              ) : null}
              <button
                type="button"
                onClick={() => {
                  setRuntimeOpen(false);
                  setActiveLens("grid");
                }}
                className="mt-3 inline-flex h-7 w-full cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] font-mono text-2xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--syn-cyan-border)] hover:text-[var(--ink-primary)]"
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
    </header>
  );
});
