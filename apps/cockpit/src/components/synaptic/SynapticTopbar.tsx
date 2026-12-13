import { AlertTriangle, Search } from "lucide-react";
import { memo, useMemo } from "react";

import "../../styles/synaptic.css";
import { IS_MAC } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  resolveProviderIdentityMeta,
  selectProviderQuotaWindows,
  type QuotaMicroBarWindow,
} from "../../state/providerOptions.ts";
import { isLiveShellThread } from "../../state/shellReducer.ts";

const PROVIDER_ABBR: Readonly<Record<string, string>> = {
  claude: "CL",
  gemini: "GM",
  codex: "CX",
  deepseek: "DS",
  grok: "GK",
  glm: "GL",
};

const PALETTE_SHORTCUT = IS_MAC ? "⌘K" : "Ctrl+K";

export const SynapticTopbar = memo(function SynapticTopbar() {
  const activeLens = useCockpitStore((state) => state.activeLens);
  const connectionState = useCockpitStore((state) => state.connectionState);
  const globalNeedsYouCount = useCockpitStore((state) => state.globalNeedsYouCount);
  const providers = useCockpitStore((state) => state.providers);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const setActiveLens = useCockpitStore((state) => state.setActiveLens);
  const setCommandPaletteOpen = useCockpitStore((state) => state.setCommandPaletteOpen);

  const fleetSummary = useMemo(() => {
    let repoCount = 0;
    for (const project of Object.values(projectsById)) {
      if (project.archivedAt == null) repoCount += 1;
    }
    // Root threads already count their live child seats; child threads would count them twice.
    let activeSeats = 0;
    for (const thread of Object.values(threadsById)) {
      if (!isLiveShellThread(thread) || thread.lineage.relationshipToParent === "subagent") {
        continue;
      }
      if (projectsById[thread.projectId]?.archivedAt != null) continue;
      activeSeats += thread.activeSubagentCount ?? 0;
    }
    return { repoCount, activeSeats };
  }, [projectsById, threadsById]);

  const activeThread = activeThreadId ? (threadsById[activeThreadId] ?? null) : null;
  const activeProject = activeThread ? (projectsById[activeThread.projectId] ?? null) : null;

  const quotaChips = useMemo(() => {
    const items: Array<{
      readonly id: string;
      readonly abbr: string;
      readonly label: string;
      readonly remaining: number;
      readonly color: string;
      readonly isWarning: boolean;
    }> = [];
    for (const provider of providers) {
      if (!provider.enabled || provider.status === "disabled") continue;
      const tightest = selectProviderQuotaWindows(provider).reduce<QuotaMicroBarWindow | null>(
        (lowest, window) =>
          lowest === null || window.remainingPercent < lowest.remainingPercent ? window : lowest,
        null,
      );
      if (tightest === null) continue;
      const identity = resolveProviderIdentityMeta(provider.driver, provider.instanceId);
      const displayName = provider.displayName ?? provider.instanceId;
      items.push({
        id: provider.instanceId,
        abbr: PROVIDER_ABBR[identity.key] ?? displayName.slice(0, 2).toUpperCase(),
        label: `${displayName}: ${Math.round(tightest.remainingPercent)}% remaining`,
        remaining: Math.round(tightest.remainingPercent),
        color: identity.colorVar,
        isWarning: tightest.isWarning,
      });
      if (items.length >= 3) break;
    }
    return items;
  }, [providers]);

  const breadcrumb = useMemo(() => {
    switch (activeLens) {
      case "constellation":
        return `CONSTELLATION // ${fleetSummary.repoCount} REPOS · ${fleetSummary.activeSeats} ACTIVE SEATS`;
      case "synapse":
        if (activeThread) {
          const projectPrefix = activeProject ? `${activeProject.title} / ` : "";
          return `SYNAPSE // ${projectPrefix}${activeThread.title || "Untitled thread"}`;
        }
        return "SYNAPSE // NEW MISSION";
      case "council":
        return activeThread
          ? `COUNCIL ARENA // ${activeThread.title || "Wave Verdict Matrix"}`
          : "COUNCIL ARENA // VERDICT MATRIX";
      case "triage":
        return `ATTENTION TRIAGE // ${globalNeedsYouCount} PENDING`;
      case "grid":
        return "NEURAL GRID // PROVIDERS, FAILOVER & ROSTERS";
    }
  }, [activeLens, activeProject, activeThread, fleetSummary, globalNeedsYouCount]);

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

  return (
    <header
      data-slot="synaptic-topbar"
      className="relative flex h-9 shrink-0 items-center justify-between gap-3 border-b border-[var(--hairline-subtle)] bg-[var(--surface-rail)] px-3 select-none"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <button
          type="button"
          onClick={() => setActiveLens("constellation")}
          className="cockpit-brand-wordmark shrink-0 cursor-pointer text-sm leading-none font-bold tracking-[-0.02em]"
        >
          Хоботница
        </button>
        <span className="h-3.5 w-px shrink-0 bg-[var(--hairline-strong)]" aria-hidden="true" />
        <span className="truncate font-mono text-[10.5px] tracking-wider text-[var(--ink-secondary)]">
          {breadcrumb}
        </span>
      </div>

      <button
        type="button"
        onClick={() => setCommandPaletteOpen(true)}
        aria-label="Search fleet, threads, or spawn wave"
        className="hidden h-7 w-full max-w-xs cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-2.5 text-2xs text-[var(--ink-muted)] transition-colors hover:border-[var(--syn-cyan-border)] hover:text-[var(--ink-primary)] md:flex"
      >
        <span className="flex min-w-0 items-center gap-1.5 truncate">
          <Search className="h-3 w-3 shrink-0 text-[var(--syn-cyan)]" aria-hidden="true" />
          <span className="truncate">Search fleet, threads, or spawn wave...</span>
        </span>
        <kbd className="cockpit-kbd shrink-0">{PALETTE_SHORTCUT}</kbd>
      </button>

      <div className="flex shrink-0 items-center gap-2">
        {quotaChips.length > 0 ? (
          <button
            type="button"
            onClick={() => setActiveLens("grid")}
            title="View provider quota & failover mesh"
            className="hidden cursor-pointer items-center gap-2 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-2 py-1 transition-colors hover:border-[var(--syn-cyan-border)] lg:inline-flex"
          >
            {quotaChips.map((chip) => (
              <span
                key={chip.id}
                title={chip.label}
                className="inline-flex items-center gap-1 font-mono text-[10px] tabular-nums"
              >
                <span className="text-[var(--ink-muted)]">{chip.abbr}</span>
                <span
                  className="font-semibold"
                  style={{ color: chip.isWarning ? "var(--status-needs-you)" : chip.color }}
                >
                  {chip.remaining}%
                </span>
              </span>
            ))}
          </button>
        ) : null}

        <button
          type="button"
          onClick={() => setActiveLens("triage")}
          aria-label={`Open Attention Triage (${globalNeedsYouCount} pending)`}
          className={`inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border px-2 font-mono text-[10px] font-semibold tabular-nums transition-colors ${
            globalNeedsYouCount > 0
              ? "border-[var(--status-needs-you)]/45 bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)] hover:brightness-110"
              : "border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          }`}
        >
          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{globalNeedsYouCount > 0 ? `${globalNeedsYouCount} NEEDS YOU` : "0 PENDING"}</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveLens("grid")}
          title={`Local runtime: ${hostLabel} (${connectionState})`}
          className="hidden cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] sm:inline-flex"
        >
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: connectionColor }}
          />
          <span>{hostLabel}</span>
        </button>
      </div>

      <span
        aria-hidden="true"
        className="syn-ribbon-line pointer-events-none absolute right-0 bottom-0 left-0 h-px"
      />
    </header>
  );
});
