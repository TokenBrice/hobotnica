import type {
  WireProviderOptionSelection,
  WireProviderStatus,
  WireTeamRosterSeat,
} from "@hobotnica/contracts/cockpitWireTypes";
import { ArrowRight, Check, SlidersHorizontal, X } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { type Translator, useLanguage, useT } from "../../i18n/index.ts";
import { type SettingsModalTab, useCockpitStore } from "../../state/cockpitStore.ts";
import { describeModelDisplay, localizeOptionLabel } from "../../state/modelDisplay.ts";
import {
  EFFORT_OPTION_IDS,
  findEffortDescriptor,
  formatResetCountdown,
  type QuotaMicroBarWindow,
  resolveModelOptionDescriptors,
  resolveProviderIdentityKey,
  resolveProviderIdentityMeta,
} from "../../state/providerOptions.ts";
import {
  formatDashboardMoney,
  formatQuotaWindowLabel,
  formatResetDuration,
} from "../../state/quotaDisplay.ts";
import { nextSeatId, type RosterDraft, rosterFromDraft } from "../../state/teamRosters.ts";
import "../../styles/synaptic-roster-alternatives.css";
import { requestGridSettings, requestProviderSettings } from "../providerSettingsTarget.ts";
import { HudSelect } from "../HudSelect.tsx";
import { ProviderIcon } from "../ProviderIcons.tsx";
import { CONNECTION_META } from "./NeuralGridDiagnostics.tsx";
import { HEALTH_PILL, Pill } from "./NeuralGridParts.tsx";
import {
  dedupeWarnings,
  diffPlans,
  formatAge,
  planRoster,
  type QuotaReadout,
  readQuota,
  settingsFailoverRank,
  quotaFreshness,
  sourceFromKey,
} from "./gridWorkload.ts";
import { useQuotaClock, useQuotaProviders } from "./useQuotaProviders.ts";

type CandidateHealth =
  | "ok"
  | "disabled"
  | "not-installed"
  | "unavailable"
  | "error"
  | "unauthenticated";

type AllowanceBucket = "healthy" | "low" | "unknown" | "refresh-failed" | "exhausted";

type SplitScope = "one" | "all";

interface OptionReconciliation {
  readonly options: ReadonlyArray<WireProviderOptionSelection>;
  readonly kept: ReadonlyArray<string>;
  readonly mapped: ReadonlyArray<string>;
  readonly dropped: ReadonlyArray<string>;
}

interface EvaluatedCandidate {
  readonly provider: WireProviderStatus;
  readonly label: string;
  readonly caption: string | null;
  readonly colorVar: string;
  readonly health: CandidateHealth;
  readonly eligible: boolean;
  readonly isCurrentProvider: boolean;
  readonly effectiveModel: string | undefined;
  readonly modelDisplayLabel: string;
  readonly modelFamily: string | null;
  readonly quota: QuotaReadout;
  readonly bucket: AllowanceBucket;
  readonly isCash: boolean;
  readonly checkedAt: string | null;
  readonly refreshError: string | null;
  readonly chainRank: number;
  readonly originalIndex: number;
}

function candidateHealthOf(provider: WireProviderStatus): CandidateHealth {
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  if (!provider.installed) return "not-installed";
  if (provider.availability === "unavailable") return "unavailable";
  if (provider.status === "error") return "error";
  if (provider.auth.status === "unauthenticated") return "unauthenticated";
  return "ok";
}

function instanceCaptionOf(
  provider: WireProviderStatus,
  providers: ReadonlyArray<WireProviderStatus>,
): string | null {
  const shared = providers.filter((entry) => entry.driver === provider.driver).length > 1;
  const named =
    provider.displayName !== undefined &&
    provider.displayName.toLowerCase() !== provider.instanceId.toLowerCase();
  if (provider.driver === provider.instanceId) return shared ? provider.instanceId : null;
  return shared || named ? `${provider.instanceId} · ${provider.driver}` : null;
}

function modelFamilyOf(provider: WireProviderStatus, model: string | undefined): string | null {
  if (provider.driver !== "antigravity") return null;
  if (!model || /^(?:(?:google|models)\/)?(?:gemini|gemma)(?:[-._]|$)/i.test(model.trim())) {
    return "Gemini";
  }
  if (/claude|gpt/i.test(model)) return "Claude/GPT";
  return null;
}

function resolveInitialModel(
  provider: WireProviderStatus,
  currentModel: string | undefined,
): string | undefined {
  if (currentModel !== undefined && provider.models.some((entry) => entry.slug === currentModel)) {
    return currentModel;
  }
  return undefined;
}

function reconcileSeatOptions(
  sourceProvider: WireProviderStatus | null,
  sourceModel: string | undefined,
  targetProvider: WireProviderStatus,
  targetModel: string | undefined,
  currentOptions: ReadonlyArray<WireProviderOptionSelection> | undefined,
  tc: Translator,
): OptionReconciliation {
  if (!currentOptions || currentOptions.length === 0) {
    return { options: [], kept: [], mapped: [], dropped: [] };
  }
  const targetDescriptors = resolveModelOptionDescriptors(targetProvider, targetModel);
  const targetById = new Map(targetDescriptors.map((descriptor) => [descriptor.id, descriptor]));
  const sourceDescriptors =
    sourceProvider === null ? [] : resolveModelOptionDescriptors(sourceProvider, sourceModel);
  const sourceById = new Map(sourceDescriptors.map((descriptor) => [descriptor.id, descriptor]));
  const sourceEffortId = findEffortDescriptor(sourceDescriptors)?.id ?? null;
  const targetEffort = findEffortDescriptor(targetDescriptors) ?? null;

  const options: WireProviderOptionSelection[] = [];
  const usedIds = new Set<string>();
  const kept: string[] = [];
  const mapped: string[] = [];
  const dropped: string[] = [];

  for (const selection of currentOptions) {
    const direct = targetById.get(selection.id);
    if (direct !== undefined && !usedIds.has(direct.id)) {
      const compatible =
        direct.type === "select"
          ? typeof selection.value === "string" &&
            direct.options.some((choice) => choice.id === selection.value)
          : typeof selection.value === "boolean";
      if (compatible) {
        usedIds.add(direct.id);
        options.push({ id: direct.id, value: selection.value });
        kept.push(localizeOptionLabel(direct.label, tc));
        continue;
      }
    }

    const isEffort =
      (selection.id === sourceEffortId || EFFORT_OPTION_IDS.has(selection.id)) &&
      typeof selection.value === "string";
    if (
      isEffort &&
      targetEffort !== null &&
      !usedIds.has(targetEffort.id) &&
      targetEffort.options.some((choice) => choice.id === selection.value)
    ) {
      usedIds.add(targetEffort.id);
      options.push({ id: targetEffort.id, value: selection.value });
      mapped.push(localizeOptionLabel(targetEffort.label, tc));
      continue;
    }

    const sourceDesc = sourceById.get(selection.id);
    dropped.push(sourceDesc ? localizeOptionLabel(sourceDesc.label, tc) : selection.id);
  }

  return { options, kept, mapped, dropped };
}

function buildTarget(
  provider: WireProviderStatus,
  model: string | undefined,
  options: ReadonlyArray<WireProviderOptionSelection>,
): NonNullable<WireTeamRosterSeat["target"]> {
  return {
    providerInstanceId: provider.instanceId,
    ...(model === undefined ? {} : { model }),
    ...(options.length > 0 ? { options } : {}),
  };
}

function targetsMatch(
  current: WireTeamRosterSeat["target"],
  proposed: NonNullable<WireTeamRosterSeat["target"]>,
): boolean {
  if (current === undefined) return false;
  if (current.driverKind !== undefined) return false;
  if (current.providerInstanceId !== proposed.providerInstanceId) return false;
  if ((current.model ?? undefined) !== (proposed.model ?? undefined)) return false;
  return JSON.stringify(current.options ?? []) === JSON.stringify(proposed.options ?? []);
}

function buildProposedDraft(
  draft: RosterDraft,
  slotIndex: number,
  target: NonNullable<WireTeamRosterSeat["target"]>,
  scope: SplitScope,
): RosterDraft {
  const original = draft.seats[slotIndex]!;
  const currentCount = original.count ?? 1;
  if (scope === "one" && currentCount > 1) {
    const remainingSeat: WireTeamRosterSeat = { ...original, count: currentCount - 1 };
    const splitSeat: WireTeamRosterSeat = {
      ...original,
      id: nextSeatId(draft.seats),
      count: 1,
      target,
    };
    return {
      ...draft,
      seats: [
        ...draft.seats.slice(0, slotIndex),
        remainingSeat,
        splitSeat,
        ...draft.seats.slice(slotIndex + 1),
      ],
    };
  }
  const updatedSeat: WireTeamRosterSeat = { ...original, target };
  return {
    ...draft,
    seats: draft.seats.map((seat, index) => (index === slotIndex ? updatedSeat : seat)),
  };
}

function allowanceBucketOf(provider: WireProviderStatus, quota: QuotaReadout): AllowanceBucket {
  if (provider.driver === "deepseek") {
    const balance = provider.dashboardBalance;
    if (balance === undefined) return "unknown";
    if (balance.lastProbeFailed) return "refresh-failed";
    return balance.balance <= 0 ? "exhausted" : "healthy";
  }
  if (quota.state === "limited") return "exhausted";
  if (quota.state === "refresh-failed") return "refresh-failed";
  if (quota.state === "reported") return quota.tightest?.isWarning ? "low" : "healthy";
  return "unknown";
}

function unavailableDetails(
  provider: WireProviderStatus,
  health: Exclude<CandidateHealth, "ok">,
  t: Translator,
): { readonly pill: string; readonly reason: string; readonly nextStep: string } {
  switch (health) {
    case "disabled":
      return {
        pill: t("Disabled"),
        reason: t("{provider} is disabled", {
          provider: provider.displayName ?? provider.instanceId,
        }),
        nextStep: t("Enable in Provider settings"),
      };
    case "not-installed":
      return {
        pill: t("Not installed"),
        reason: t("{provider} is not installed", {
          provider: provider.displayName ?? provider.instanceId,
        }),
        nextStep: t("Install CLI or configure in Provider settings"),
      };
    case "unauthenticated":
      return {
        pill: t(HEALTH_PILL.auth.label),
        reason: t("Sign in before assigning seats"),
        nextStep: t("Provider settings"),
      };
    case "error":
      return {
        pill: t("Provider error"),
        reason: provider.message ?? t("Provider error"),
        nextStep: t("Check Diagnostics or Provider settings"),
      };
    case "unavailable":
      return {
        pill: t(HEALTH_PILL.unavailable.label),
        reason: provider.unavailableReason ?? provider.message ?? t("Unavailable"),
        nextStep: t("Check Diagnostics or Provider settings"),
      };
  }
}

function CandidateWindowRow({
  window,
  tightest,
  now,
  t,
}: {
  readonly window: QuotaMicroBarWindow;
  readonly tightest: boolean;
  readonly now: number;
  readonly t: Translator;
}) {
  const remaining = Math.round(window.remainingPercent);
  const exhausted = remaining <= 0;
  const tone = exhausted
    ? "fail"
    : window.remainingPercent < 10
      ? "fail"
      : window.isWarning
        ? "warn"
        : "ok";
  const label = formatQuotaWindowLabel(window.label, t);
  const shortLabel = formatQuotaWindowLabel(window.shortLabel, t);
  const reset = formatResetCountdown(window.resetsAt ?? undefined, now);
  return (
    <div
      className="syn-alt-window"
      data-alt-window={window.id}
      data-tone={tone}
      data-tightest={tightest ? "" : undefined}
      data-exhausted={exhausted ? "" : undefined}
    >
      <span className="truncate">{label}</span>
      <span
        className="syn-alt-meter"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={remaining}
        aria-label={t("{window} remaining", { window: label })}
        style={{ "--alt-meter": `${remaining}%` } as CSSProperties}
      />
      <span className="tabular-nums">{t("{percent}% left", { percent: remaining })}</span>
      <span className="syn-alt-window-reset">
        {reset === null
          ? t("No reset reported")
          : reset === "now"
            ? t("{window} resets in now", { window: shortLabel })
            : t("{window} resets in {time}", {
                window: shortLabel,
                time: formatResetDuration(reset, t),
              })}
      </span>
    </div>
  );
}

interface RosterAlternativesProps {
  readonly draft: RosterDraft;
  readonly slotId: string;
  readonly repoReadOnly: boolean;
  readonly repoShadowed: boolean;
  readonly saving?: boolean | undefined;
  readonly onSwitchToLocal?: (() => void) | undefined;
  readonly onSelectSlot: (slotId: string) => void;
  readonly onApplyDraft: (nextDraft: RosterDraft) => void;
  readonly onClose: () => void;
  readonly onOpenTab: (tab: SettingsModalTab) => void;
}

export function RosterAlternatives({
  draft,
  slotId,
  repoReadOnly,
  repoShadowed,
  saving = false,
  onSwitchToLocal,
  onSelectSlot,
  onApplyDraft,
  onClose,
  onOpenTab,
}: RosterAlternativesProps) {
  const t = useT("grid");
  const tc = useT("composer");
  const language = useLanguage();
  const reportedProviders = useCockpitStore((state) => state.providers);
  const providers = useQuotaProviders(reportedProviders);
  const settings = useCockpitStore((state) => state.settings);
  const modelRefreshErrors = useCockpitStore((state) => state.modelRefreshErrors);
  const connectionState = useCockpitStore((state) => state.connectionState);

  const [stagedProviderId, setStagedProviderId] = useState<string | null>(null);
  const [stagedModel, setStagedModel] = useState<string | undefined>(undefined);
  const [stagedScope, setStagedScope] = useState<SplitScope>("one");

  const firstOptionRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const titleId = useId();

  const currentRoster = useMemo(() => rosterFromDraft(draft), [draft]);
  const currentPlan = useMemo(
    () => planRoster(currentRoster, providers, t, modelRefreshErrors),
    [currentRoster, providers, t, modelRefreshErrors],
  );
  const slotIndex = draft.seats.findIndex((entry) => entry.id === slotId);
  const seat = slotIndex === -1 ? null : draft.seats[slotIndex]!;
  const plannedSlot = slotIndex === -1 ? null : (currentPlan.slots[slotIndex] ?? null);

  const currentSource = useMemo(
    () => (plannedSlot === null ? null : sourceFromKey(plannedSlot.source.key, providers)),
    [plannedSlot, providers],
  );
  const currentProviderId =
    plannedSlot !== null && plannedSlot.source.key.startsWith("instance:")
      ? plannedSlot.source.key.slice("instance:".length)
      : null;

  const chainRanks = useMemo(() => settingsFailoverRank(settings), [settings]);

  const evaluated = useMemo<ReadonlyArray<EvaluatedCandidate>>(() => {
    const currentModel = seat?.target?.model;
    return providers.map((provider, originalIndex) => {
      const health = candidateHealthOf(provider);
      const isStaged = provider.instanceId === stagedProviderId;
      // Preserve the user's staged model verbatim if a refresh drops it so we never silently fall back to default.
      const effectiveModel = isStaged ? stagedModel : resolveInitialModel(provider, currentModel);
      const quota = readQuota(provider, effectiveModel);
      const bucket = allowanceBucketOf(provider, quota);
      const meta = resolveProviderIdentityMeta(provider.driver, provider.instanceId);
      const listedModel =
        effectiveModel === undefined
          ? undefined
          : provider.models.find((entry) => entry.slug === effectiveModel);
      const modelDisplayLabel =
        effectiveModel === undefined
          ? t("Default model")
          : listedModel !== undefined
            ? describeModelDisplay(
                { ...listedModel, name: listedModel.name || listedModel.slug },
                language,
              ).label
            : effectiveModel;
      const isCash = provider.driver === "deepseek";
      const checkedAt = isCash ? (provider.dashboardBalance?.checkedAt ?? null) : quota.checkedAt;
      return {
        provider,
        label: provider.displayName ?? (meta.key === "custom" ? provider.instanceId : meta.label),
        caption: instanceCaptionOf(provider, providers),
        colorVar: meta.colorVar,
        health,
        eligible: health === "ok",
        isCurrentProvider: currentProviderId === provider.instanceId,
        effectiveModel,
        modelDisplayLabel,
        modelFamily: modelFamilyOf(provider, effectiveModel),
        quota,
        bucket,
        isCash,
        checkedAt,
        refreshError: modelRefreshErrors[provider.instanceId] ?? provider.modelRefreshError ?? null,
        chainRank: chainRanks.get(provider.instanceId) ?? Number.MAX_SAFE_INTEGER,
        originalIndex,
      };
    });
  }, [
    providers,
    seat?.target?.model,
    stagedProviderId,
    stagedModel,
    t,
    language,
    currentProviderId,
    modelRefreshErrors,
    chainRanks,
  ]);

  const eligibleCandidates = useMemo(
    () =>
      evaluated
        .filter((candidate) => candidate.eligible)
        .toSorted((left, right) => {
          // Use configured order, keeping targets stationary when an allowance or model changes.
          return left.chainRank - right.chainRank || left.originalIndex - right.originalIndex;
        }),
    [evaluated],
  );

  const unavailableCandidates = useMemo(
    () => evaluated.filter((candidate) => !candidate.eligible),
    [evaluated],
  );

  const latestCheckedAt = useMemo(() => {
    let latest: string | null = null;
    for (const candidate of evaluated) {
      if (candidate.checkedAt !== null && (latest === null || candidate.checkedAt > latest)) {
        latest = candidate.checkedAt;
      }
    }
    return latest;
  }, [evaluated]);

  const hasResets = useMemo(
    () =>
      evaluated.some((candidate) =>
        candidate.quota.dialWindows.some((window) => window.resetsAt !== null),
      ),
    [evaluated],
  );
  const now = useQuotaClock(latestCheckedAt, hasResets);

  useEffect(() => {
    (firstOptionRef.current ?? closeButtonRef.current)?.focus();
  }, []);

  const selectCandidate = (candidate: EvaluatedCandidate) => {
    if (saving) return;
    setStagedProviderId(candidate.provider.instanceId);
    setStagedModel(resolveInitialModel(candidate.provider, seat?.target?.model));
  };

  const stagedCandidate =
    stagedProviderId === null
      ? null
      : (eligibleCandidates.find((entry) => entry.provider.instanceId === stagedProviderId) ??
        null);
  const stagedModelUnavailable =
    stagedCandidate !== null &&
    stagedModel !== undefined &&
    !stagedCandidate.provider.models.some((entry) => entry.slug === stagedModel);
  const effectiveStagedModel = stagedCandidate !== null ? stagedModel : undefined;

  const optionSync = useMemo(
    () =>
      stagedCandidate === null || seat === null
        ? null
        : reconcileSeatOptions(
            currentSource?.provider ?? null,
            seat.target?.model,
            stagedCandidate.provider,
            effectiveStagedModel,
            seat.target?.options,
            tc,
          ),
    [stagedCandidate, seat, currentSource?.provider, effectiveStagedModel, tc],
  );

  const proposedTarget = useMemo(
    () =>
      stagedCandidate === null || optionSync === null
        ? null
        : buildTarget(stagedCandidate.provider, effectiveStagedModel, optionSync.options),
    [stagedCandidate, effectiveStagedModel, optionSync],
  );

  const seatCount = seat?.count ?? 1;
  const effectiveScope: SplitScope = seatCount > 1 ? stagedScope : "all";
  const sameAsCurrent =
    seat !== null && proposedTarget !== null && targetsMatch(seat.target, proposedTarget);

  const proposedDraft = useMemo(
    () =>
      seat === null || proposedTarget === null || slotIndex === -1
        ? null
        : buildProposedDraft(draft, slotIndex, proposedTarget, effectiveScope),
    [draft, slotIndex, seat, proposedTarget, effectiveScope],
  );

  const proposedPlan = useMemo(
    () =>
      proposedDraft === null
        ? null
        : planRoster(rosterFromDraft(proposedDraft), providers, t, modelRefreshErrors),
    [proposedDraft, providers, t, modelRefreshErrors],
  );

  const seatDeltas = useMemo(
    () => (proposedPlan === null ? [] : diffPlans(currentPlan, proposedPlan)),
    [currentPlan, proposedPlan],
  );

  const checksBefore = useMemo(
    () => dedupeWarnings(currentPlan.warnings).filter((w) => w.level === "check").length,
    [currentPlan.warnings],
  );
  const checksAfter = useMemo(
    () =>
      proposedPlan === null
        ? checksBefore
        : dedupeWarnings(proposedPlan.warnings).filter((w) => w.level === "check").length,
    [proposedPlan, checksBefore],
  );

  const handleRadioKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (saving) return;
    const last = eligibleCandidates.length - 1;
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = Math.min(last, index + 1);
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = Math.max(0, index - 1);
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = last;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const target = eligibleCandidates[nextIndex];
    if (target === undefined) return;
    selectCandidate(target);
    radioRefs.current[nextIndex]?.focus();
  };

  const labelOfSource = (sourceKey: string) => sourceFromKey(sourceKey, providers).label;
  const staleConnection = connectionState !== "connected";

  if (seat === null || plannedSlot === null) {
    return (
      <section
        className="syn-alt-panel"
        aria-labelledby={titleId}
        data-roster-alternatives=""
        data-slot-id={slotId}
      >
        <div className="syn-alt-head">
          <div className="min-w-0">
            <div className="syn-grid-eyebrow">{t("Compare alternatives")}</div>
            <h3 id={titleId} className="syn-alt-title">
              {t("Selected seat is no longer in this roster.")}
            </h3>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="syn-alt-close"
            aria-label={t("Close comparison")}
            disabled={saving}
            onClick={onClose}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </section>
    );
  }

  const slotWarnings = currentPlan.warnings.filter((warning) => warning.slotId === slotId);
  const preservedDetails = [
    plannedSlot.access,
    plannedSlot.isolation === "worktree"
      ? t("Own worktree")
      : plannedSlot.isolation === "shared"
        ? t("Shared checkout")
        : t("Default isolation"),
    seat.briefTemplate ? t("Brief kept") : null,
    seat.outputSchema ? t("Schema kept") : null,
  ].filter((part): part is string => part !== null);

  const canApply =
    !saving &&
    !repoShadowed &&
    !stagedModelUnavailable &&
    stagedCandidate !== null &&
    proposedDraft !== null &&
    !sameAsCurrent;

  const stagedModels = (stagedCandidate?.provider.models ?? []).map((entry) =>
    describeModelDisplay({ ...entry, name: entry.name || entry.slug }, language),
  );
  const stagedModelShown = stagedModels.find((entry) => entry.slug === effectiveStagedModel);
  const currentModelKept =
    seat.target?.model !== undefined && effectiveStagedModel === seat.target.model;

  return (
    <section
      className="syn-alt-panel"
      aria-labelledby={titleId}
      data-roster-alternatives=""
      data-slot-id={slotId}
    >
      <div className="syn-alt-head">
        <div className="min-w-0">
          <div className="syn-grid-eyebrow">
            {t("Compare alternatives")} ·{" "}
            {t("Connected · {ready}/{total}", {
              ready: eligibleCandidates.length,
              total: evaluated.length,
            })}
          </div>
          <h3 id={titleId} className="syn-alt-title">
            {plannedSlot.label}
            {seatCount > 1 ? ` · ×${seatCount}` : ""}
          </h3>
        </div>
        <button
          ref={closeButtonRef}
          type="button"
          className="syn-alt-close"
          aria-label={t("Close comparison")}
          disabled={saving}
          onClick={onClose}
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {currentPlan.slots.length > 1 ? (
        <div className="syn-alt-slot-bar">
          <label className="syn-alt-slot-picker">
            <span className="sr-only">{t("Planned seat to compare")}</span>
            <HudSelect
              aria-label={t("Planned seat to compare")}
              data-alt-slot-select=""
              disabled={saving}
              value={slotId}
              onChange={(event) => onSelectSlot(event.target.value)}
            >
              {currentPlan.slots.map((entry) => (
                <option key={entry.slotId} value={entry.slotId}>
                  {entry.count > 1 ? `${entry.label} (×${entry.count})` : entry.label}
                </option>
              ))}
            </HudSelect>
          </label>
        </div>
      ) : null}

      <div className="syn-alt-current" data-alt-current="">
        <div className="syn-alt-meta">{t("Current assignment")}</div>
        <div className="syn-alt-current-row">
          <strong className="truncate">{currentSource?.label ?? t("Unknown provider")}</strong>
          <span className="syn-alt-meta">· {plannedSlot.modelLabel}</span>
          <span className="syn-alt-meta">· {preservedDetails.join(" · ")}</span>
        </div>
        {slotWarnings.length > 0 ? (
          <ul className="syn-grid-warnings">
            {slotWarnings.map((warning) => (
              <li key={`${warning.kind}:${warning.message}`} data-level={warning.level}>
                {warning.message}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {repoShadowed ? (
        <div className="syn-alt-notice" role="note" data-alt-shadowed="">
          <span>
            {t(
              "A local roster already overrides this hobotnica.json definition. Switch to it to apply edits.",
            )}
          </span>
          {onSwitchToLocal !== undefined ? (
            <button
              type="button"
              className="syn-grid-btn"
              disabled={saving}
              onClick={onSwitchToLocal}
            >
              {t("Switch to local roster")}
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        role="radiogroup"
        aria-label={t("Eligible alternatives")}
        className="syn-alt-list"
        data-alt-eligible-list=""
      >
        {eligibleCandidates.length === 0 ? (
          <div className="syn-alt-unavail-item" data-alt-empty="">
            <span className="syn-grid-fine">{t("No eligible providers connected right now.")}</span>
            <button
              type="button"
              className="syn-grid-btn"
              onClick={(event) => requestGridSettings("providers", event.currentTarget, onOpenTab)}
            >
              <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
              {t("Provider settings")}
            </button>
          </div>
        ) : (
          eligibleCandidates.map((candidate, index) => {
            const checked = stagedProviderId === candidate.provider.instanceId;
            const tabIndex = stagedCandidate === null ? (index === 0 ? 0 : -1) : checked ? 0 : -1;
            const age = formatAge(candidate.checkedAt, now);
            const account = candidate.provider.dashboardBalance;
            const isDashboard = candidate.isCash || candidate.quota.source === "dashboard";
            const probeFailed =
              Boolean(account?.lastProbeFailed) || candidate.quota.lastProbeFailed;
            const fresh = quotaFreshness(candidate.checkedAt, connectionState, probeFailed, now);
            const stale = fresh === "disconnected" || fresh === "aged" || fresh === "probe-failed";
            return (
              <button
                key={candidate.provider.instanceId}
                ref={(node) => {
                  radioRefs.current[index] = node;
                  if (index === 0) firstOptionRef.current = node;
                }}
                type="button"
                role="radio"
                aria-checked={checked}
                disabled={saving}
                tabIndex={tabIndex}
                className="syn-alt-card"
                data-alt-candidate={candidate.provider.instanceId}
                data-bucket={candidate.bucket}
                data-current={candidate.isCurrentProvider ? "" : undefined}
                style={{ "--alt-accent": candidate.colorVar } as CSSProperties}
                onClick={() => selectCandidate(candidate)}
                onKeyDown={(event) => handleRadioKeyDown(event, index)}
              >
                <div className="syn-alt-card-head">
                  <span className="syn-alt-provider">
                    <ProviderIcon
                      provider={resolveProviderIdentityKey(
                        candidate.provider.driver,
                        candidate.provider.instanceId,
                      )}
                      providerName={candidate.label}
                      size={13}
                    />
                    <span className="truncate">{candidate.label}</span>
                  </span>
                  <span className="syn-alt-pills">
                    {candidate.isCurrentProvider ? <Pill tone="cyan">{t("Current")}</Pill> : null}
                    <Pill tone="ok">{t(HEALTH_PILL.ok.label)}</Pill>
                    {candidate.bucket === "exhausted" ? (
                      <Pill tone="fail">
                        {candidate.isCash ? t("Zero balance") : t("Exhausted")}
                      </Pill>
                    ) : candidate.bucket === "refresh-failed" ? (
                      <Pill tone="warn">{t("Refresh failed")}</Pill>
                    ) : candidate.bucket === "unknown" ? (
                      <Pill>
                        {candidate.isCash
                          ? t("Balance unavailable")
                          : candidate.quota.state === "unsupported"
                            ? t("Not reported by this CLI")
                            : t("Quota unknown")}
                      </Pill>
                    ) : null}
                    {stale && candidate.checkedAt !== null ? (
                      <Pill tone="warn">{t("Stale")}</Pill>
                    ) : null}
                  </span>
                </div>

                {candidate.caption !== null || candidate.modelFamily !== null ? (
                  <div className="syn-alt-meta">
                    {[
                      candidate.caption,
                      candidate.modelFamily !== null
                        ? t("Family · {family}", { family: candidate.modelFamily })
                        : null,
                      candidate.modelDisplayLabel,
                    ]
                      .filter((part): part is string => part !== null)
                      .join(" · ")}
                  </div>
                ) : (
                  <div className="syn-alt-meta">{candidate.modelDisplayLabel}</div>
                )}

                {candidate.isCash ? (
                  account !== undefined ? (
                    <div className="syn-alt-balance" data-alt-balance="">
                      <span
                        className="syn-alt-balance-amount tabular-nums"
                        data-zero={account.balance <= 0 ? "" : undefined}
                      >
                        {formatDashboardMoney(account.balance)}
                      </span>
                      <span className="syn-alt-meta tabular-nums">
                        {account.topUp
                          ? t("Top-up detected")
                          : account.spentToday !== undefined
                            ? t("~{spent} today", {
                                spent: formatDashboardMoney(account.spentToday),
                              })
                            : t("No daily reading yet")}
                      </span>
                    </div>
                  ) : (
                    <div className="syn-alt-meta" data-alt-balance-missing="">
                      {t("Balance unavailable")}
                    </div>
                  )
                ) : candidate.quota.dialWindows.length > 0 ? (
                  <div className="syn-alt-windows">
                    {candidate.quota.dialWindows.map((window) => (
                      <CandidateWindowRow
                        key={window.id}
                        window={window}
                        tightest={window === candidate.quota.tightest}
                        now={now}
                        t={t}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="syn-alt-meta" data-alt-quota-state={candidate.quota.state}>
                    {candidate.quota.state === "refresh-failed"
                      ? t("Quota refresh failed")
                      : candidate.quota.state === "unsupported"
                        ? t("Not reported by this CLI")
                        : t("Quota unknown")}
                  </div>
                )}

                {candidate.checkedAt !== null ? (
                  <div className="syn-alt-meta" data-alt-freshness={stale ? "stale" : "live"}>
                    {staleConnection
                      ? t("Last known value · connection {state}", {
                          state: t(CONNECTION_META[connectionState].label).toLowerCase(),
                        })
                      : t("Checked {age} · {source}", {
                          age: age ?? t("at an unknown time"),
                          source: isDashboard ? "Caelestia" : t("provider report"),
                        })}
                    {probeFailed ? ` · ${t("latest refresh failed")}` : ""}
                  </div>
                ) : null}

                {candidate.refreshError !== null ? (
                  <div className="syn-mesh-refresh-error" data-alt-refresh-error="">
                    {t("Model refresh failed: {reason}", { reason: candidate.refreshError })}
                  </div>
                ) : null}
              </button>
            );
          })
        )}
      </div>

      {stagedCandidate !== null && optionSync !== null && proposedTarget !== null ? (
        <div
          className="syn-alt-stage"
          data-alt-staged-preview={stagedCandidate.provider.instanceId}
        >
          <div className="syn-grid-eyebrow">{t("Staged preview")}</div>

          <label className="syn-alt-field">
            <span className="syn-alt-meta">{t("Candidate model")}</span>
            <HudSelect
              aria-label={t("Candidate model")}
              aria-invalid={stagedModelUnavailable || undefined}
              data-alt-model-select=""
              disabled={saving}
              title={stagedModelShown?.localized ? stagedModelShown.original : undefined}
              value={effectiveStagedModel ?? ""}
              onChange={(event) => {
                if (saving) return;
                setStagedModel(event.target.value === "" ? undefined : event.target.value);
              }}
            >
              <option value="">{t("Provider default")}</option>
              {stagedModelUnavailable && effectiveStagedModel !== undefined ? (
                <option value={effectiveStagedModel} disabled>
                  {t("{model} (unavailable)", { model: effectiveStagedModel })}
                </option>
              ) : null}
              {stagedModels.map((entry) => (
                <option
                  key={entry.slug}
                  value={entry.slug}
                  title={entry.localized ? entry.original : undefined}
                >
                  {entry.label}
                </option>
              ))}
            </HudSelect>
          </label>

          {stagedModelUnavailable && effectiveStagedModel !== undefined ? (
            <p className="syn-grid-hub-blocked" role="alert" data-alt-model-unavailable="">
              {t(
                "Model {model} is no longer listed for {provider}. Choose an available model or provider default.",
                { model: effectiveStagedModel, provider: stagedCandidate.label },
              )}
            </p>
          ) : null}

          {seatCount > 1 ? (
            <div className="syn-alt-field">
              <span className="syn-alt-meta">{t("Seat scope")}</span>
              <div className="syn-alt-scope-group" role="group" aria-label={t("Seat scope")}>
                <button
                  type="button"
                  className="syn-alt-scope-btn"
                  data-alt-scope="one"
                  disabled={saving}
                  aria-pressed={effectiveScope === "one"}
                  onClick={() => setStagedScope("one")}
                >
                  {t("1 seat (split from ×{count})", { count: seatCount })}
                </button>
                <button
                  type="button"
                  className="syn-alt-scope-btn"
                  data-alt-scope="all"
                  disabled={saving}
                  aria-pressed={effectiveScope === "all"}
                  onClick={() => setStagedScope("all")}
                >
                  {t("All {count} seats in slot", { count: seatCount })}
                </button>
              </div>
              <span className="syn-alt-meta" data-alt-scope-note="">
                {effectiveScope === "one"
                  ? t("Splits 1 seat from this group and leaves {remaining} on {provider}.", {
                      remaining: seatCount - 1,
                      provider: currentSource?.label ?? t("Unknown provider"),
                    })
                  : t("Moves all {count} seats in this slot.", { count: seatCount })}
              </span>
            </div>
          ) : null}

          {stagedCandidate.bucket === "exhausted" ? (
            <p className="syn-grid-hub-blocked" data-alt-exhausted-warn="">
              {t("Allowance exhausted. Wait for reset or pick another provider.")}
            </p>
          ) : null}

          <ul className="syn-alt-diff-list" data-alt-diff="">
            <li>
              {currentSource?.label ?? t("Unknown provider")}{" "}
              <ArrowRight className="inline h-3 w-3" aria-hidden="true" /> {stagedCandidate.label}
              {stagedCandidate.caption !== null ? ` (${stagedCandidate.caption})` : ""}
            </li>
            <li>
              {seatDeltas.length > 0
                ? `${t("Draft changes")} · ${seatDeltas
                    .map(
                      (delta) =>
                        `${labelOfSource(delta.sourceKey)} ${delta.before} → ${delta.after}`,
                    )
                    .join(" · ")}`
                : t("No changes to provider counts.")}
            </li>
            <li data-alt-readiness-delta="">
              {t("Readiness · {before} → {after}", {
                before:
                  checksBefore > 0
                    ? t(checksBefore === 1 ? "Check {count} item" : "Check {count} items", {
                        count: checksBefore,
                      })
                    : t("Ready for a draft"),
                after:
                  checksAfter > 0
                    ? t(checksAfter === 1 ? "Check {count} item" : "Check {count} items", {
                        count: checksAfter,
                      })
                    : t("Ready for a draft"),
              })}
            </li>
            {stagedModelUnavailable && effectiveStagedModel !== undefined ? (
              <li data-alt-model-compat="">
                {t("Model unavailable: {model}", { model: effectiveStagedModel })}
              </li>
            ) : seat.target?.model !== undefined || effectiveStagedModel !== undefined ? (
              <li data-alt-model-compat="">
                {currentModelKept
                  ? t("Model kept: {model}", { model: stagedCandidate.modelDisplayLabel })
                  : effectiveStagedModel === undefined
                    ? t("Model reset to provider default")
                    : t("Model selected: {model}", { model: stagedCandidate.modelDisplayLabel })}
              </li>
            ) : null}
            {optionSync.kept.length > 0 ? (
              <li data-alt-options-kept="">
                {t("Options kept: {options}", { options: optionSync.kept.join(", ") })}
              </li>
            ) : null}
            {optionSync.mapped.length > 0 ? (
              <li data-alt-options-mapped="">
                {t("Options mapped: {options}", { options: optionSync.mapped.join(", ") })}
              </li>
            ) : null}
            {optionSync.dropped.length > 0 ? (
              <li data-alt-options-dropped="">
                {t("Incompatible options cleared: {options}", {
                  options: optionSync.dropped.join(", "),
                })}
              </li>
            ) : null}
            <li>{t("Preserved: {details}", { details: preservedDetails.join(" · ") })}</li>
          </ul>

          {sameAsCurrent && !stagedModelUnavailable ? (
            <p className="syn-alt-meta" data-alt-noop="">
              {t("Same target as current slot")}
            </p>
          ) : null}

          <p className="syn-grid-fine">
            {repoReadOnly
              ? t("Creates an unsaved local override draft. hobotnica.json stays read-only.")
              : t("Applies to your unsaved draft only. Save remains separate.")}
          </p>

          <div className="syn-alt-actions">
            <button type="button" className="syn-grid-btn" disabled={saving} onClick={onClose}>
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="syn-grid-btn"
              data-tone="brand"
              data-alt-apply=""
              disabled={!canApply}
              onClick={() => {
                if (!canApply || proposedDraft === null) return;
                onApplyDraft(proposedDraft);
              }}
            >
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              {repoReadOnly ? t("Create local override draft") : t("Apply to draft")}
            </button>
          </div>
        </div>
      ) : eligibleCandidates.length > 0 ? (
        <p className="syn-grid-fine" data-alt-prompt="">
          {t("Choose an eligible provider above to preview the change.")}
        </p>
      ) : null}

      <p className="syn-grid-fine" data-alt-informational="">
        {t(
          "Cached readings are informational and never change routing, guarantee capacity or redirect a running agent.",
        )}
      </p>

      {unavailableCandidates.length > 0 ? (
        <div className="syn-alt-unavailable" data-alt-unavailable-list="">
          <div className="syn-grid-eyebrow">{t("Unavailable providers")}</div>
          {unavailableCandidates.map((candidate) => {
            const detail = unavailableDetails(
              candidate.provider,
              candidate.health as Exclude<CandidateHealth, "ok">,
              t,
            );
            return (
              <div
                key={candidate.provider.instanceId}
                className="syn-alt-unavail-item"
                data-alt-unavailable={candidate.provider.instanceId}
                data-health={candidate.health}
              >
                <div className="syn-alt-unavail-info">
                  <span className="syn-alt-provider">
                    <span className="truncate">{candidate.label}</span>
                    <Pill tone={candidate.health === "unauthenticated" ? "warn" : "fail"}>
                      {detail.pill}
                    </Pill>
                  </span>
                  {candidate.caption !== null ? (
                    <span className="syn-alt-meta">{candidate.caption}</span>
                  ) : null}
                  <span className="syn-alt-meta">
                    {detail.reason} · {detail.nextStep}
                  </span>
                </div>
                <button
                  type="button"
                  className="syn-grid-btn"
                  onClick={(event) =>
                    requestProviderSettings(
                      candidate.provider.instanceId,
                      "connections",
                      event.currentTarget,
                      onOpenTab,
                    )
                  }
                >
                  <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
                  {t("Provider settings")}
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
