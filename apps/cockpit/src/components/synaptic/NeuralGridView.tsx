import { formatResetDuration } from "../../state/quotaDisplay.ts";
import { HudSelect } from "../HudSelect.tsx";
import { hudSelectOwnsEscape } from "../hudSelectModel.ts";
import { requestGridSettings } from "../providerSettingsTarget.ts";
import { Activity, Plus, RefreshCw } from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from "react";

import { useT } from "../../i18n/index.ts";
import "../../styles/cyber-hud.css";
import "../../styles/synaptic-grid.css";
import { hasBlockingModal, isImeKeyEvent } from "../../state/cockpitHelpers.ts";
import { type SettingsModalTab, useCockpitStore } from "../../state/cockpitStore.ts";
import { selectConstellationProjects } from "../../state/constellationSelectors.ts";
import { formatResetCountdown, resolveProviderIdentityKey } from "../../state/providerOptions.ts";
import { ProviderIcon } from "../ProviderIcons.tsx";
import { CONNECTION_META, GridDiagnostics } from "./NeuralGridDiagnostics.tsx";
import {
  ConsumerIndex,
  ConsumerInspector,
  countLabel,
  type OpenSettingsTab,
  PlanReadiness,
  ProjectInspector,
  quotaCaption,
  SlotInspector,
  SourceInspector,
} from "./NeuralGridInspectors.tsx";
import {
  buildMeshEntries,
  CardQuotaBars,
  FAILOVER_MODE_LABEL,
  FailoverChainPanel,
  handlePortKeyDown,
  HEALTH_PILL,
  RoutingMatrixPanel,
  RowBalanceReadout,
  UnknownQuotaTrack,
  usePortFocusKeeper,
} from "./NeuralGridParts.tsx";
import {
  draftReadiness,
  previewRosters,
  RosterArchitectPanel,
  type StartDraft,
  useRosterWorkbench,
} from "./NeuralGridRoster.tsx";
import { useQuotaClock, useQuotaProviders } from "./useQuotaProviders.ts";
import { SynapticOctopusMark } from "./SynapticOctopusMark.tsx";
import {
  buildDestRows,
  buildFailoverChain,
  buildRoutingMatrix,
  liveEngagedKeys,
  MAX_VISIBLE_ENDPOINTS,
  planSourceOrder,
} from "./gridLayout.ts";
import {
  dedupeWarnings,
  diffPlans,
  formatAge,
  type GridSource,
  instanceSourceKey,
  missingSourceKey,
  planRoster,
  providerShortCodes,
  readQuota,
  selectGridWorkload,
  sourceFromKey,
  sourceLoad,
} from "./gridWorkload.ts";
import type { WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import {
  assessProviderCapacity,
  instanceCaptionOf,
  isWindowLowAt,
  type ProviderCapacityAssessment,
  secondaryQuotaPoolOf,
  summarizeProviderClock,
} from "./providerCapacity.ts";

export interface NeuralGridViewProps {
  readonly providerRequest?: { readonly id: string } | null;
  readonly onOpenSettingsTab?: ((tab: SettingsModalTab) => void) | undefined;
  /** Provider instance to select on arrival, for example when following a provider from the map. */
  readonly initialProviderId?: string | null | undefined;
  /** Opens a thread beside the current work instead of replacing it. */
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
  /**
   * Shows the new-thread draft after "Use in draft" folded the roster keyword into it. The parent
   * then owns the project filter and navigation; without it the draft opens in place.
   */
  readonly onStartDraft?: StartDraft | undefined;
}

type Selection =
  | { readonly kind: "source"; readonly key: string }
  | { readonly kind: "consumer"; readonly id: string }
  | { readonly kind: "project"; readonly id: string }
  | { readonly kind: "slot"; readonly id: string };

function defaultModelsForSource(
  settings: WireServerSettings | null,
  instanceId: string | null,
): ReadonlyArray<string | undefined> {
  if (
    instanceId !== null &&
    settings?.defaultModelSelection?.instanceId === instanceId &&
    settings.defaultModelSelection.model
  ) {
    return [settings.defaultModelSelection.model];
  }
  return [];
}

function sameSelection(left: Selection | null, right: Selection): boolean {
  if (left === null || left.kind !== right.kind) return false;
  if (left.kind === "source" && right.kind === "source") return left.key === right.key;
  if (left.kind !== "source" && right.kind !== "source") return left.id === right.id;
  return false;
}

function ProviderName({ source }: { readonly source: GridSource }) {
  const provider = source.provider;
  return (
    <strong className="syn-grid-card-name">
      {provider !== null ? (
        <ProviderIcon
          provider={resolveProviderIdentityKey(provider.driver, provider.instanceId)}
          providerName={source.label}
          size={14}
        />
      ) : (
        <span className="syn-grid-glyph" data-glyph={source.kind} aria-hidden="true">
          {source.kind === "inherited" ? "↺" : source.kind === "missing" ? "!" : "?"}
        </span>
      )}
      <span className="truncate">{source.label}</span>
    </strong>
  );
}

export function NeuralGridView({
  onOpenSettingsTab,
  initialProviderId,
  providerRequest,
  onOpenBeside,
  onStartDraft,
}: NeuralGridViewProps) {
  const t = useT("grid");
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const providers = useQuotaProviders(useCockpitStore((state) => state.providers));
  const settings = useCockpitStore((state) => state.settings);
  const modelRefreshErrors = useCockpitStore((state) => state.modelRefreshErrors);
  const connectionState = useCockpitStore((state) => state.connectionState);
  const shell = useCockpitStore((state) => state.shell);
  const activeThread = useCockpitStore((state) => state.activeThread);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsByThreadId = useCockpitStore((state) => state.threadSubagentsByThreadId);
  const rootThreadsById = useCockpitStore((state) => state.rootThreadsById);
  const projectFilterId = useCockpitStore((state) => state.selectedProjectFilterId);
  const bundleBuildInfo = useCockpitStore((state) => state.bundleBuildInfo);
  const liveBuildInfo = useCockpitStore((state) => state.serverConfig.config?.buildInfo ?? null);
  const drainDraining = useCockpitStore(
    (state) => state.serverConfig.config?.drainState?.draining === true,
  );
  const hasEventLoopStall = useCockpitStore(
    (state) => state.serverConfig.config?.lastEventLoopStall != null,
  );

  const [scope, setScope] = useState<string | null>(projectFilterId);
  // The shared filter Grid last adopted; a scope that differs from it is the operator's own pick.
  const [syncedFilter, setSyncedFilter] = useState<string | null>(projectFilterId);
  const [revealKey, setRevealKey] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const request = providerRequest ?? initialProviderId ?? null;
  const requestedId = providerRequest?.id ?? initialProviderId ?? null;
  const requestedKey = requestedId
    ? providers.some((provider) => provider.instanceId === requestedId)
      ? instanceSourceKey(requestedId)
      : missingSourceKey(requestedId)
    : null;

  // Collapsible contextual Inspector: closed by default so the grid breathes full-width,
  // opening on explicit hand-off or when the operator selects a card, mission, project, or slot.
  const [pickedSelection, setPickedSelection] = useState<Selection | null>(() =>
    requestedKey !== null ? { kind: "source", key: requestedKey } : null,
  );
  const [seenInitialProvider, setSeenInitialProvider] = useState(request);
  const inspectorTriggerRef = useRef<HTMLElement | null>(null);
  const {
    rootRef: focusRootRef,
    onFocus: handleGridFocus,
    onBlur: handleGridBlur,
  } = usePortFocusKeeper();

  const freshRequest = request !== seenInitialProvider;
  const filterMoved = projectFilterId !== syncedFilter;
  if (freshRequest) {
    // A new hand-off target opens the Inspector on that provider, like arriving fresh.
    setSeenInitialProvider(request);
    setPickedSelection(requestedKey !== null ? { kind: "source", key: requestedKey } : null);
    if (request !== null && !filterMoved) setRevealKey(requestedKey);
  }
  if (filterMoved) {
    // Kept mounted across lenses: follow a filter changed elsewhere unless the operator chose a
    // Grid scope since, and a fresh hand-off always arrives in the filter it was made from.
    setSyncedFilter(projectFilterId);
    if (freshRequest || scope === syncedFilter) {
      setScope(projectFilterId);
      if (!freshRequest) setPickedSelection(null);
    }
  }

  const projects = useMemo(() => selectConstellationProjects({ shell }), [shell]);
  // An archived or removed project falls back to all projects everywhere, rosters included.
  const scopedProject = projects.find((project) => project.id === scope) ?? null;
  const workbench = useRosterWorkbench(scopedProject?.id ?? null);
  const changeScope = (next: string | null) => {
    setScope(next);
    setPickedSelection(null);
  };

  const openTab: OpenSettingsTab = (tab) => {
    if (onOpenSettingsTab !== undefined) onOpenSettingsTab(tab);
    else openSettingsModal(tab);
  };

  // Every configured provider can hold the newest sample or the next reset countdown.
  const { newestCheckedAt: clockCheckedAt, hasResetCountdown: clockCountdown } =
    summarizeProviderClock(
      providers.map((provider) => ({ provider, quota: readQuota(provider, undefined, 0) })),
    );
  const now = useQuotaClock(clockCheckedAt, clockCountdown);

  const entries = useMemo(
    () => buildMeshEntries(providers, settings, modelRefreshErrors, now),
    [providers, settings, modelRefreshErrors, now],
  );
  const workload = useMemo(
    () =>
      selectGridWorkload(
        {
          shell,
          activeThread,
          rootThreadsById,
          subagentTelemetryByKey,
          threadSubagentsByThreadId,
          providers,
        },
        scopedProject?.id ?? null,
        t,
      ),
    [
      shell,
      activeThread,
      rootThreadsById,
      subagentTelemetryByKey,
      threadSubagentsByThreadId,
      providers,
      scopedProject,
      t,
    ],
  );

  const { saved: savedRoster, draft: draftRoster } = previewRosters(workbench);
  const shownRoster = draftRoster ?? savedRoster;
  const plan = useMemo(
    () =>
      shownRoster === null ? null : planRoster(shownRoster, providers, t, modelRefreshErrors, now),
    [shownRoster, providers, t, modelRefreshErrors, now],
  );
  const savedPlan = useMemo(
    () =>
      savedRoster === null ? null : planRoster(savedRoster, providers, t, modelRefreshErrors, now),
    [savedRoster, providers, t, modelRefreshErrors, now],
  );
  const changes =
    plan !== null && savedPlan !== null && draftRoster !== null ? diffPlans(savedPlan, plan) : [];

  const entryByKey = useMemo(
    () => new Map(entries.map((entry) => [instanceSourceKey(entry.provider.instanceId), entry])),
    [entries],
  );

  const planOrder = useMemo(() => planSourceOrder(plan), [plan]);
  const extraKeys = useMemo(() => {
    const seen = new Set(entryByKey.keys());
    const keys: string[] = [];
    for (const key of workload.extraSourceKeys) {
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
    for (const key of planOrder) {
      if (!seen.has(key) && key !== "inherited") {
        seen.add(key);
        keys.push(key);
      }
    }
    return keys;
  }, [entryByKey, workload.extraSourceKeys, planOrder]);

  const sources = useMemo<ReadonlyArray<GridSource>>(
    () => [
      ...entries.map((entry) =>
        sourceFromKey(instanceSourceKey(entry.provider.instanceId), providers),
      ),
      ...extraKeys.map((key) => sourceFromKey(key, providers)),
    ],
    [entries, extraKeys, providers],
  );
  const sourceByKey = useMemo(
    () => new Map(sources.map((source) => [source.key, source])),
    [sources],
  );
  const shortCodes = useMemo(() => providerShortCodes(sources), [sources]);

  const engagedLive = useMemo(() => liveEngagedKeys(workload), [workload]);
  const failoverMode = settings?.quotaFailoverMode ?? "manual";
  const conduitTitle = t("{mode} · hand off on HTTP 429 quota exhaustion", {
    mode: t(FAILOVER_MODE_LABEL[failoverMode]),
  });

  const { rows: destRows, aggregated } = useMemo(
    () => buildDestRows(workload.consumers),
    [workload.consumers],
  );
  const routingMatrix = useMemo(
    () => buildRoutingMatrix(workload, sources, destRows),
    [workload, sources, destRows],
  );
  const consumerIds = useMemo(
    () => new Set(workload.consumers.map((consumer) => consumer.threadId)),
    [workload.consumers],
  );
  const slotIndex = useMemo(
    () => new Map((plan?.slots ?? []).map((slot, index) => [slot.slotId, index])),
    [plan],
  );

  let revealingScope = false;
  if (revealKey !== null) {
    // A manual scope stays unless it hides the handed-off source; then the shared filter wins.
    setRevealKey(null);
    if (!sourceByKey.has(revealKey) && scope !== projectFilterId) {
      revealingScope = true;
      setScope(projectFilterId);
    }
  }

  const isValidSelection = (selection: Selection | null): selection is Selection =>
    selection !== null &&
    ((selection.kind === "source" && sourceByKey.has(selection.key)) ||
      (selection.kind === "consumer" && consumerIds.has(selection.id)) ||
      (selection.kind === "project" && destRows.some((row) => row.key === selection.id)) ||
      (selection.kind === "slot" && slotIndex.has(selection.id)));

  if (!revealingScope && pickedSelection !== null && !isValidSelection(pickedSelection)) {
    // A vanished pick is dropped, not parked: it must not resurrect later with a recovery action.
    setPickedSelection(null);
  }

  const selection = isValidSelection(pickedSelection) ? pickedSelection : null;

  const rememberTrigger = () => {
    const active = globalThis.document?.activeElement;
    if (active instanceof HTMLElement && !active.closest("[data-grid-inspector]")) {
      inspectorTriggerRef.current = active;
    }
  };

  const select = (next: Selection, { toggle = false }: { readonly toggle?: boolean } = {}) => {
    if (toggle && sameSelection(selection, next)) {
      setPickedSelection(null);
      return;
    }
    rememberTrigger();
    setPickedSelection(next);
  };

  const closeInspector = () => {
    setPickedSelection(null);
    const trigger = inspectorTriggerRef.current;
    inspectorTriggerRef.current = null;
    if (trigger !== null && trigger.isConnected) {
      trigger.focus({ preventScroll: true });
    }
  };

  // Escape closes the collapsible Inspector before falling back to App lens navigation.
  const inspectorOpen = selection !== null;
  const workbenchOwnsEscape = workbench.editing !== null || workbench.comparingSlotId !== null;
  useEffect(() => {
    if (!inspectorOpen || workbenchOwnsEscape) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        hudSelectOwnsEscape(event.target) ||
        event.defaultPrevented ||
        isImeKeyEvent(event) ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      const state = useCockpitStore.getState();
      if (hasBlockingModal(state) || state.navOverlayOpen) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setPickedSelection(null);
      const trigger = inspectorTriggerRef.current;
      inspectorTriggerRef.current = null;
      if (trigger !== null && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    };
    globalThis.window?.addEventListener("keydown", onWindowKeyDown, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", onWindowKeyDown, true);
    };
  }, [inspectorOpen, workbenchOwnsEscape]);

  const compareSlot = (slotId: string) => {
    if (workbench.saving || !slotIndex.has(slotId)) return;
    rememberTrigger();
    setPickedSelection({ kind: "slot", id: slotId });
    workbench.compareSeat(slotId);
  };

  // Live capacity cards stay decoupled from roster tab previews so hovering/switching rosters
  // never mutates live fleet telemetry.
  const assessmentByKey = useMemo(() => {
    const map = new Map<string, ProviderCapacityAssessment>();
    for (const entry of entries) {
      const key = instanceSourceKey(entry.provider.instanceId);
      map.set(
        key,
        assessProviderCapacity(entry, now, connectionState, {
          applicableModels: defaultModelsForSource(settings, entry.provider.instanceId),
        }),
      );
    }
    return map;
  }, [entries, now, connectionState, settings]);

  const failoverHops = useMemo(
    () =>
      buildFailoverChain({
        entries,
        settings,
        now,
        connectionState,
        sourcesByKey: sourceByKey,
        shortCodes,
      }),
    [entries, settings, now, connectionState, sourceByKey, shortCodes],
  );
  const hopsByKey = useMemo(() => {
    const map = new Map<string, Array<(typeof failoverHops)[number]>>();
    for (const hop of failoverHops) {
      const existing = map.get(hop.sourceKey);
      if (existing === undefined) map.set(hop.sourceKey, [hop]);
      else existing.push(hop);
    }
    return map;
  }, [failoverHops]);

  // Highlight providers engaged by the currently selected mission/project/slot.
  const litSourceKeys = useMemo(() => {
    const keys = new Set<string>();
    if (selection === null) return keys;
    if (selection.kind === "consumer") {
      for (const edge of workload.edges) {
        if (edge.consumerId === selection.id) keys.add(edge.sourceKey);
      }
    } else if (selection.kind === "project") {
      const row = destRows.find((entry) => entry.key === selection.id);
      if (row !== undefined) {
        const ids = new Set(row.consumers.map((consumer) => consumer.threadId));
        for (const edge of workload.edges) {
          if (ids.has(edge.consumerId)) keys.add(edge.sourceKey);
        }
      }
    } else if (selection.kind === "slot" && plan !== null) {
      const slot = plan.slots[slotIndex.get(selection.id) ?? -1];
      if (slot !== undefined) keys.add(slot.source.key);
    }
    return keys;
  }, [selection, workload.edges, destRows, plan, slotIndex]);

  const selectedSourceKey = selection?.kind === "source" ? selection.key : null;
  const selectedConsumerId = selection?.kind === "consumer" ? selection.id : null;
  const selectedProjectId = selection?.kind === "project" ? selection.id : null;
  const selectedSlotId = selection?.kind === "slot" ? selection.id : null;

  const connectedCount = entries.filter((entry) => entry.health === "ok").length;
  const exhaustedCount = [...assessmentByKey.values()].filter(
    (item) => item.isApplicableExhausted,
  ).length;
  const refreshFailedCount = [...assessmentByKey.values()].filter(
    (item) => item.hasRefreshFailure,
  ).length;
  const configuredInUse = entries.filter((entry) =>
    engagedLive.has(instanceSourceKey(entry.provider.instanceId)),
  ).length;
  const activeLoadTotal = workload.totals.activeSeats + workload.totals.roots;
  const unattributed = workload.extraSourceKeys.reduce((sum, key) => {
    const load = sourceLoad(workload, key);
    return sum + load.roots + load.activeSeats + load.pausedSeats;
  }, 0);

  const runtimeFault =
    CONNECTION_META[connectionState].tone === "fail" ||
    entries.some((entry) => entry.health === "unavailable" || entry.refreshError !== null);
  const bundleStale =
    bundleBuildInfo !== null &&
    liveBuildInfo !== null &&
    bundleBuildInfo.commitSha !== liveBuildInfo.commitSha;
  const runtimeIssues =
    entries.filter((entry) => entry.health !== "ok" || entry.refreshError !== null).length +
    (connectionState === "connected" ? 0 : 1) +
    Number(drainDraining) +
    Number(hasEventLoopStall);
  const diagDotTone: "ok" | "warn" | "fail" = runtimeFault
    ? "fail"
    : runtimeIssues > 0 || bundleStale
      ? "warn"
      : "ok";

  const shownWarnings = dedupeWarnings(plan?.warnings ?? []);
  const checks = shownWarnings.filter((warning) => warning.level === "check");
  const notes = shownWarnings.filter((warning) => warning.level === "note");

  const scopeLabel = scopedProject?.title ?? t("All projects");
  const selectedEntry = workbench.selected;
  const readiness = selectedEntry === null ? null : draftReadiness(workbench, selectedEntry);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await refreshProviders({ fresh: true, refreshModels: true });
    } catch {
      // Refresh errors surface through provider status / Diagnostics without disrupting Grid.
    } finally {
      setRefreshing(false);
    }
  };

  const openDiagnosticsPanel = (trigger: HTMLElement) => {
    const panel = trigger
      .closest('[data-synaptic-screen="grid"]')
      ?.querySelector<HTMLDetailsElement>("details[data-grid-diagnostics]");
    if (!panel) return;
    panel.open = true;
    panel.scrollIntoView?.({ block: "start", inline: "nearest" });
    panel.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
  };

  const selectSourceKey = (key: string) => select({ kind: "source", key }, { toggle: true });
  const selectConsumer = (threadId: string) => select({ kind: "consumer", id: threadId });
  const selectProject = (projectKey: string) => select({ kind: "project", id: projectKey });
  const selectSlot = (slotId: string) => select({ kind: "slot", id: slotId }, { toggle: true });

  let inspector: ReactNode = null;
  if (selection !== null) {
    if (selection.kind === "source") {
      const source = sourceByKey.get(selection.key)!;
      inspector = (
        <SourceInspector
          source={source}
          entry={entryByKey.get(source.key) ?? null}
          providers={providers}
          workload={workload}
          plan={plan}
          hops={failoverHops}
          mode={failoverMode}
          now={now}
          applicableModels={defaultModelsForSource(settings, source.instanceId)}
          onOpenBeside={onOpenBeside}
          onSelectConsumer={selectConsumer}
          onSelectSlot={selectSlot}
          onOpenTab={openTab}
          onClose={closeInspector}
        />
      );
    } else if (selection.kind === "consumer") {
      const consumer = workload.consumers.find((entry) => entry.threadId === selection.id)!;
      inspector = (
        <ConsumerInspector
          consumer={consumer}
          now={now}
          workload={workload}
          sources={sources}
          hops={failoverHops}
          mode={failoverMode}
          scoped={scopedProject !== null}
          onShowAllProjects={() => changeScope(null)}
          onOpenBeside={onOpenBeside}
          onSelectSource={(key) => select({ kind: "source", key })}
          onClose={closeInspector}
        />
      );
    } else if (selection.kind === "project") {
      const row = destRows.find((entry) => entry.key === selection.id)!;
      inspector = (
        <ProjectInspector row={row} onSelectConsumer={selectConsumer} onClose={closeInspector} />
      );
    } else if (selection.kind === "slot" && plan !== null) {
      const slot = plan.slots[slotIndex.get(selection.id)!]!;
      const slotSource =
        sourceByKey.get(slot.source.key) ?? sourceFromKey(slot.source.key, providers);
      inspector = (
        <SlotInspector
          onCompare={workbench.saving ? undefined : compareSlot}
          comparing={workbench.comparingSlotId === slot.slotId}
          slot={slot}
          plan={plan}
          source={slotSource}
          entry={entryByKey.get(slotSource.key) ?? null}
          workload={workload}
          now={now}
          onOpenTab={openTab}
          onClose={closeInspector}
        />
      );
    }
  }

  return (
    <div
      data-synaptic-screen="grid"
      className="syn-topo-canvas syn-grid-root h-full overflow-y-auto"
    >
      <section className="syn-grid-frame" aria-label={t("Neural Grid")}>
        <header className="syn-grid-hero">
          <div className="syn-grid-hero-ident">
            <SynapticOctopusMark className="h-7 w-7 shrink-0" />
            <div className="min-w-0">
              <h1 className="syn-grid-hero-title">{t("Neural Grid")}</h1>
              {scopedProject !== null || connectionState !== "connected" ? (
                <div className="syn-grid-k">
                  {[
                    scopedProject !== null ? scopedProject.title : null,
                    connectionState !== "connected"
                      ? t(CONNECTION_META[connectionState].label)
                      : null,
                  ]
                    .filter((part) => part !== null)
                    .join(" · ")}
                </div>
              ) : null}
            </div>
          </div>

          <div className="syn-grid-hero-controls">
            <label className="syn-grid-scope">
              <span className="sr-only">{t("Project scope")}</span>
              <HudSelect
                aria-label={t("Project scope")}
                data-grid-scope=""
                value={scopedProject?.id ?? ""}
                onChange={(event) =>
                  changeScope(event.target.value === "" ? null : event.target.value)
                }
              >
                <option value="">{t("All projects")}</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.title}
                  </option>
                ))}
              </HudSelect>
            </label>
            <button
              type="button"
              className="syn-grid-btn"
              data-grid-refresh=""
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              {refreshing ? t("Refreshing...") : t("Refresh")}
            </button>
            <button
              type="button"
              className="syn-grid-btn"
              data-grid-open-diagnostics=""
              onClick={(event) => openDiagnosticsPanel(event.currentTarget)}
            >
              <span className="syn-grid-status-dot" data-tone={diagDotTone} aria-hidden="true" />
              <Activity className="h-3.5 w-3.5" aria-hidden="true" />
              {t("Diagnostics")}
            </button>
            {scopedProject !== null && workload.totals.pendingElsewhere > 0 ? (
              <button
                type="button"
                className="syn-grid-btn"
                data-grid-pending-elsewhere={workload.totals.pendingElsewhere}
                onClick={() => changeScope(null)}
              >
                {t(
                  workload.totals.pendingElsewhere === 1
                    ? "{count} request in other projects · show all"
                    : "{count} requests in other projects · show all",
                  { count: workload.totals.pendingElsewhere },
                )}
              </button>
            ) : null}
          </div>

          <div className="syn-grid-hero-kpis" data-grid-totals="">
            {entries.length > 0 ? (
              <div
                className="syn-grid-kpi"
                data-tone={
                  connectedCount === entries.length ? "ok" : connectedCount === 0 ? "fail" : "warn"
                }
              >
                <span
                  className="syn-grid-kpi-val tabular-nums"
                  data-grid-connected={`${connectedCount}/${entries.length}`}
                >
                  {t("{connected}/{total}", { connected: connectedCount, total: entries.length })}
                </span>
                <span className="syn-grid-kpi-label">{t("Providers ready")}</span>
              </div>
            ) : null}

            <div className="syn-grid-kpi" data-tone="cyan" data-grid-total="seats">
              <span className="syn-grid-kpi-val tabular-nums">{activeLoadTotal}</span>
              <span className="syn-grid-kpi-label">
                {workload.totals.roots > 0 ? t("Active load") : t("Active seats")}
              </span>
            </div>

            {entries.length > 0 ? (
              <div className="syn-grid-kpi" data-tone="neutral" data-grid-total="providers">
                <span className="syn-grid-kpi-val tabular-nums">
                  {t("{connected}/{total}", {
                    connected: configuredInUse,
                    total: entries.length,
                  })}
                </span>
                <span className="syn-grid-kpi-label">{t("In use")}</span>
              </div>
            ) : null}

            {workload.totals.pausedSeats > 0 ? (
              <div className="syn-grid-kpi" data-tone="neutral" data-grid-total="paused">
                <span className="syn-grid-kpi-val tabular-nums">{workload.totals.pausedSeats}</span>
                <span className="syn-grid-kpi-label">{t("Paused")}</span>
              </div>
            ) : null}

            {workload.totals.unreportedSeats > 0 ? (
              <div className="syn-grid-kpi" data-tone="neutral" data-grid-total="unreported">
                <span className="syn-grid-kpi-val tabular-nums">
                  {workload.totals.unreportedSeats}
                </span>
                <span className="syn-grid-kpi-label">{t("Not loaded")}</span>
              </div>
            ) : null}

            {unattributed > 0 ? (
              <div className="syn-grid-kpi" data-tone="warn" data-grid-total="unattributed">
                <span className="syn-grid-kpi-val tabular-nums">{unattributed}</span>
                <span className="syn-grid-kpi-label">{t("Unattributed")}</span>
              </div>
            ) : null}

            {workload.totals.pending > 0 ? (
              <div className="syn-grid-kpi" data-tone="warn" data-grid-total="pending">
                <span className="syn-grid-kpi-val tabular-nums">{workload.totals.pending}</span>
                <span className="syn-grid-kpi-label">{t("Requests")}</span>
              </div>
            ) : null}

            {workload.totals.limited > 0 ? (
              <div className="syn-grid-kpi" data-tone="warn" data-grid-total="limited">
                <span className="syn-grid-kpi-val tabular-nums">{workload.totals.limited}</span>
                <span className="syn-grid-kpi-label">{t("Limited")}</span>
              </div>
            ) : null}

            {exhaustedCount > 0 ? (
              <div className="syn-grid-kpi" data-tone="fail">
                <span
                  className="syn-grid-kpi-val tabular-nums"
                  data-grid-exhausted={exhaustedCount}
                >
                  {exhaustedCount}
                </span>
                <span className="syn-grid-kpi-label">{t("Exhausted")}</span>
              </div>
            ) : null}

            {refreshFailedCount > 0 ? (
              <div className="syn-grid-kpi" data-tone="fail">
                <span
                  className="syn-grid-kpi-val tabular-nums"
                  data-grid-refresh-failed={refreshFailedCount}
                >
                  {refreshFailedCount}
                </span>
                <span className="syn-grid-kpi-label">{t("Refresh failed")}</span>
              </div>
            ) : null}
          </div>
        </header>

        <div
          className="syn-grid-layout"
          data-inspector-open={inspector !== null ? "true" : undefined}
        >
          <div className="syn-grid-main">
            {entries.length > 0 ? (
              <FailoverChainPanel
                hops={failoverHops}
                mode={failoverMode}
                selectedSourceKey={selectedSourceKey}
                onSelectSource={selectSourceKey}
                onConfigure={(trigger) => requestGridSettings("providers", trigger, openTab)}
              />
            ) : null}

            {sources.length === 0 ? (
              <div data-provider-mesh-empty="" className="syn-grid-idle">
                <div className="syn-grid-idle-title">
                  {connectionState === "connected"
                    ? t("No provider CLIs reported")
                    : t("Scanning local CLIs")}
                </div>
                <p className="syn-grid-fine">
                  {connectionState === "connected"
                    ? t(
                        "Install or enable a local CLI (Claude, Codex, Gemini, GLM) to light up the grid.",
                      )
                    : t("Waiting for the local server to report provider health.")}
                </p>
                <button type="button" className="syn-grid-btn" onClick={() => openTab("providers")}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  {t("Add a provider")}
                </button>
              </div>
            ) : (
              <div
                ref={focusRootRef}
                className="syn-grid-matrix"
                role="group"
                aria-label={t("Provider capacity matrix")}
                data-provider-mesh=""
                data-port-column="providers"
                onFocus={handleGridFocus}
                onBlur={handleGridBlur}
              >
                {sources.map((source) => {
                  const entry = entryByKey.get(source.key) ?? null;
                  const assessment = assessmentByKey.get(source.key) ?? null;
                  const sourceHops = hopsByKey.get(source.key) ?? [];
                  const hop = sourceHops[0] ?? null;
                  const spilloverHop =
                    sourceHops.find(
                      (item) => item.exhausted && item.spilloverTargetRank !== null,
                    ) ?? null;
                  const catchingHop =
                    sourceHops.find((item) => item.catchingFromRank !== null) ?? null;
                  const load = sourceLoad(workload, source.key);
                  const liveTotal = load.roots + load.activeSeats + load.pausedSeats;
                  const plannedCount = plan?.bySource.get(source.key) ?? 0;
                  const caption =
                    entry !== null ? instanceCaptionOf(entry.provider, providers) : null;
                  const quota = assessment?.quota ?? null;
                  const secondaryPool =
                    entry?.health === "ok" && quota !== null
                      ? secondaryQuotaPoolOf(entry.provider, quota)
                      : null;
                  const secondaryPoolPct =
                    secondaryPool !== null
                      ? Math.round(secondaryPool.tightest.remainingPercent)
                      : null;
                  const secondaryPoolLow =
                    secondaryPool !== null && isWindowLowAt(secondaryPool.tightest, now);
                  const cash = assessment?.isPrepaid ?? false;
                  const account =
                    entry?.health === "ok" ? entry.provider.dashboardBalance : undefined;
                  const checkedAt =
                    assessment !== null && (!cash || entry?.health === "ok")
                      ? assessment.checkedAt
                      : null;
                  const freshness =
                    assessment !== null && (!cash || entry?.health === "ok")
                      ? assessment.freshness
                      : "unknown";
                  const exhausted = assessment?.isApplicableExhausted ?? false;
                  const stale =
                    assessment !== null && (!cash || entry?.health === "ok")
                      ? assessment.stale
                      : false;
                  const isLow =
                    !exhausted &&
                    !cash &&
                    entry?.health === "ok" &&
                    quota?.state === "reported" &&
                    quota.dialWindows.some((w) => isWindowLowAt(w, now));
                  const pressed = selection?.kind === "source" && selection.key === source.key;
                  const lit = !pressed && litSourceKeys.has(source.key);

                  const cardState:
                    | "exhausted"
                    | "low"
                    | "healthy"
                    | "prepaid"
                    | "unknown"
                    | "refresh-failed"
                    | "auth"
                    | "unavailable" =
                    entry === null
                      ? "unknown"
                      : entry.health === "unavailable"
                        ? "unavailable"
                        : entry.health === "auth"
                          ? "auth"
                          : exhausted
                            ? "exhausted"
                            : entry.refreshError !== null ||
                                quota?.state === "refresh-failed" ||
                                freshness === "probe-failed"
                              ? "refresh-failed"
                              : cash
                                ? "prepaid"
                                : isLow
                                  ? "low"
                                  : quota?.state === "reported"
                                    ? "healthy"
                                    : "unknown";

                  // Healthy is the silent default: render a state badge only on genuine exception.
                  const stateBadge =
                    cardState === "exhausted"
                      ? { label: t("Exhausted"), tone: "fail" as const }
                      : cardState === "low"
                        ? { label: t("Low quota"), tone: "warn" as const }
                        : cardState === "prepaid" && account === undefined
                          ? { label: t("Unavailable"), tone: "warn" as const }
                          : cardState === "refresh-failed"
                            ? { label: t("Refresh failed"), tone: "fail" as const }
                            : cardState === "auth"
                              ? { label: t("Needs Auth"), tone: "warn" as const }
                              : cardState === "unavailable"
                                ? { label: t("Unavailable"), tone: "fail" as const }
                                : cardState === "unknown"
                                  ? { label: t("Unknown"), tone: "neutral" as const }
                                  : null;

                  const rankTag = hop !== null ? `#${hop.rank}` : null;

                  const activeLoadParts = [
                    load.roots > 0
                      ? countLabel(t, load.roots, "{count} root", "{count} roots")
                      : null,
                    load.activeSeats > 0
                      ? countLabel(t, load.activeSeats, "{count} seat", "{count} seats")
                      : null,
                    load.pausedSeats > 0 ? t("{count} paused", { count: load.pausedSeats }) : null,
                    load.pending > 0 ? t("{count} pending", { count: load.pending }) : null,
                    load.limitedRoots > 0
                      ? t("{count} limited", { count: load.limitedRoots })
                      : null,
                  ].filter((part) => part !== null);
                  const activeLoadText = activeLoadParts.join(" · ");
                  const ariaLoadText = activeLoadText || t("Idle");

                  const ariaStatus =
                    entry !== null
                      ? [
                          entry.health === "ok" ? null : t(HEALTH_PILL[entry.health].label),
                          entry.health === "ok"
                            ? quotaCaption(entry.provider, t, now, quota)
                            : null,
                        ]
                          .filter((part) => part !== null)
                          .join(", ")
                      : source.kind === "missing"
                        ? t("not configured")
                        : t("attribution unknown");

                  const ageText = formatAge(checkedAt, now);
                  const exhaustedReset =
                    exhausted && quota?.tightest?.resetsAt
                      ? formatResetCountdown(quota.tightest.resetsAt, now)
                      : null;

                  const hatchedStamp =
                    entry === null
                      ? source.kind === "missing"
                        ? t("Not configured")
                        : t("Attribution unknown")
                      : entry.health === "auth"
                        ? t("Not authenticated")
                        : entry.health === "unavailable"
                          ? t("Unavailable")
                          : quota?.state === "refresh-failed"
                            ? t("Refresh failed")
                            : quota?.state === "unsupported"
                              ? t("CLI does not report quota windows")
                              : t("Unknown");

                  const hatchedDetail =
                    entry === null
                      ? null
                      : entry.health !== "ok"
                        ? (entry.provider.unavailableReason ?? entry.provider.message ?? null)
                        : quota?.state === "refresh-failed"
                          ? quota.unavailableMessage
                          : quota?.state === "unknown"
                            ? t("Quota unknown")
                            : null;

                  const cardBorderColor = exhausted
                    ? "var(--status-failed)"
                    : cardState === "low"
                      ? "var(--status-needs-you)"
                      : source.colorVar;

                  return (
                    <button
                      key={source.key}
                      type="button"
                      className="syn-grid-card"
                      data-port=""
                      data-port-key={source.key}
                      data-provider-card={source.instanceId ?? source.key}
                      data-source-kind={source.kind}
                      data-health={entry?.health}
                      data-card-state={cardState}
                      data-quota-exhausted={exhausted ? "" : undefined}
                      data-quota-stale={stale ? freshness : undefined}
                      data-model-family={quota?.family ?? undefined}
                      data-lit={lit ? "" : undefined}
                      aria-pressed={pressed}
                      aria-label={t("{source}, {status}, {load}", {
                        source: source.label,
                        status: ariaStatus,
                        load: ariaLoadText,
                      })}
                      style={{ "--grid-port-color": cardBorderColor } as CSSProperties}
                      onClick={() => selectSourceKey(source.key)}
                      onKeyDown={handlePortKeyDown}
                    >
                      <span className="syn-grid-card-head">
                        <span className="syn-grid-card-ident">
                          <ProviderName source={source} />
                          {rankTag !== null ? (
                            <span className="syn-grid-rank-tag" data-rank={hop?.rank ?? undefined}>
                              {rankTag}
                            </span>
                          ) : null}
                        </span>
                        <span className="syn-grid-card-badges">
                          {stateBadge !== null ? (
                            <span className="syn-grid-state-badge" data-tone={stateBadge.tone}>
                              {stateBadge.label}
                            </span>
                          ) : null}
                          {liveTotal > 0 ? (
                            <span
                              className="syn-grid-load-badge tabular-nums"
                              data-live-count={load.activeSeats + load.pausedSeats}
                              data-active=""
                            >
                              {activeLoadText}
                            </span>
                          ) : null}
                        </span>
                      </span>

                      {caption !== null ? (
                        <span className="syn-grid-card-caption truncate">{caption}</span>
                      ) : null}

                      <span className="syn-grid-card-body">
                        {entry?.health === "ok" && cash ? (
                          <RowBalanceReadout account={account} freshness={freshness} />
                        ) : entry !== null &&
                          entry.health === "ok" &&
                          quota !== null &&
                          quota.dialWindows.length > 0 ? (
                          <CardQuotaBars quota={quota} colorVar={source.colorVar} now={now} />
                        ) : (
                          <UnknownQuotaTrack
                            state={
                              entry === null
                                ? source.kind
                                : entry.health !== "ok"
                                  ? entry.health
                                  : (quota?.state ?? "unknown")
                            }
                            stamp={hatchedStamp}
                            detail={hatchedDetail}
                          />
                        )}
                      </span>

                      <span className="syn-grid-card-foot">
                        <span className="syn-grid-card-foot-note truncate">
                          {spilloverHop !== null ? (
                            <span
                              className="syn-grid-foot-spillover"
                              data-failover-spillover=""
                              data-failover-conduit=""
                              title={conduitTitle}
                            >
                              {t("On 429 → #{rank} {provider}", {
                                rank: spilloverHop.spilloverTargetRank!,
                                provider: spilloverHop.spilloverTargetLabel ?? "",
                              })}
                            </span>
                          ) : catchingHop !== null ? (
                            <span className="syn-grid-foot-catching" data-failover-catching="">
                              {t("Fallback for #{rank} on 429", {
                                rank: catchingHop.catchingFromRank!,
                              })}
                            </span>
                          ) : exhausted && exhaustedReset !== null ? (
                            <span className="syn-grid-foot-spillover">
                              {exhaustedReset === "now"
                                ? t("Resets now")
                                : t("Resets in {time}", {
                                    time: formatResetDuration(exhaustedReset, t),
                                  })}
                            </span>
                          ) : entry?.refreshError ? (
                            <span
                              className="syn-grid-foot-fail"
                              title={t("Model refresh failed: {reason}", {
                                reason: entry.refreshError,
                              })}
                            >
                              {t("Refresh failed")}
                            </span>
                          ) : stale ? (
                            <span
                              className={
                                freshness === "probe-failed"
                                  ? "syn-grid-foot-fail"
                                  : "syn-grid-foot-warn"
                              }
                            >
                              {freshness === "probe-failed" ? t("Refresh failed") : t("Stale")}
                            </span>
                          ) : secondaryPool !== null && secondaryPoolPct !== null ? (
                            <span
                              className={
                                secondaryPoolPct <= 0
                                  ? "syn-grid-foot-fail"
                                  : secondaryPoolLow
                                    ? "syn-grid-foot-warn"
                                    : "syn-grid-foot-muted"
                              }
                              data-secondary-pool={secondaryPool.family}
                            >
                              {t("+1 pool {percent}%", { percent: secondaryPoolPct })}
                            </span>
                          ) : plannedCount > 0 ? (
                            <span className="syn-grid-plan-chip" data-planned-count={plannedCount}>
                              {countLabel(t, plannedCount, "{count} planned", "{count} planned")}
                            </span>
                          ) : cash && entry?.health === "ok" ? (
                            <span className="syn-grid-foot-muted">Caelestia</span>
                          ) : null}
                        </span>
                        <span className="syn-grid-card-foot-meta tabular-nums">
                          {plannedCount > 0 &&
                          (spilloverHop !== null ||
                            catchingHop !== null ||
                            (exhausted && exhaustedReset !== null) ||
                            Boolean(entry?.refreshError) ||
                            stale ||
                            (secondaryPool !== null && secondaryPoolPct !== null)) ? (
                            <span className="syn-grid-plan-chip" data-planned-count={plannedCount}>
                              {countLabel(t, plannedCount, "{count} planned", "{count} planned")}
                            </span>
                          ) : null}
                          {ageText !== null ? <span>{ageText}</span> : null}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="syn-grid-lower-deck">
              <div className="syn-grid-lower-left">
                <RoutingMatrixPanel
                  matrix={routingMatrix}
                  aggregated={aggregated}
                  scopeLabel={scopeLabel}
                  selectedConsumerId={selectedConsumerId}
                  selectedProjectId={selectedProjectId}
                  selectedSourceKey={selectedSourceKey}
                  onSelectConsumer={selectConsumer}
                  onSelectProject={selectProject}
                  onSelectSource={(key) => select({ kind: "source", key })}
                />
                {aggregated || sources.length > MAX_VISIBLE_ENDPOINTS ? (
                  <ConsumerIndex
                    consumers={workload.consumers}
                    selectedId={selectedConsumerId}
                    onSelect={selectConsumer}
                  />
                ) : null}
              </div>

              <div className="syn-grid-lower-right">
                <RosterArchitectPanel
                  workbench={workbench}
                  onOpenTab={openTab}
                  onStartDraft={onStartDraft}
                  onCompareSlot={compareSlot}
                  plan={plan}
                  selectedSlotId={selectedSlotId}
                  onSelectSlot={selectSlot}
                  now={now}
                  readiness={
                    <PlanReadiness
                      onCompare={workbench.saving ? undefined : compareSlot}
                      plan={plan}
                      checks={checks}
                      notes={notes}
                      changes={changes}
                      sources={sources}
                      providers={providers}
                      readinessBlocked={readiness?.blocked ?? null}
                    />
                  }
                />
              </div>
            </div>
          </div>

          {inspector !== null ? (
            <aside className="syn-grid-plate" aria-label={t("Inspector")}>
              {inspector}
            </aside>
          ) : null}
        </div>
      </section>
      <GridDiagnostics entries={entries} onOpenTab={openTab} />
    </div>
  );
}
