import type {
  WireModelSelection,
  WireProviderStatus,
  WireServerSettings,
  WireWsUnaryRpcMap,
} from "@hobotnica/contracts/cockpitWireTypes";
import { useEffect, useState } from "react";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { formatResetCountdown } from "../../state/providerOptions.ts";
import { reasoningDescriptorFor } from "../../state/teamRosters.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { QuotaMicroBars } from "../QuotaMicroBars.tsx";
import { SettingsSwitchRow } from "./shared.tsx";

const MAX_FAILOVER_CHAIN_LAYERS = 3;

export function QuotasAndFailover({
  settings,
  providers,
  onActionError,
}: {
  readonly settings: WireServerSettings;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly onActionError: (message: string | null) => void;
}) {
  const getQuotaPools = useCockpitStore((state) => state.getQuotaPools);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const [pools, setPools] = useState<
    WireWsUnaryRpcMap["orchestration.getQuotaPools"]["response"] | null
  >(null);
  const [poolError, setPoolError] = useState(false);
  const [saving, setSaving] = useState(false);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- refreshes server aggregates when provider quota snapshots change
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(getQuotaPools)
      .then(
        (next) => {
          if (cancelled) return;
          setPools(next);
          setPoolError(false);
        },
        () => {
          if (!cancelled) setPoolError(true);
        },
      );
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- provider status changes invalidate the server aggregates
  }, [getQuotaPools, providers]);

  const save = async (patch: Parameters<typeof updateSettings>[0]["patch"]) => {
    setSaving(true);
    onActionError(null);
    try {
      await updateSettings({ patch });
      return true;
    } catch (error) {
      onActionError(errorMessageOf(error));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const chain = settings.quotaFailoverChain ?? [];

  const updateChainSlot = (index: number, nextEntry: WireModelSelection | null) => {
    const nextChain = [...chain];
    if (nextEntry === null) {
      nextChain.splice(index, 1);
    } else if (index < nextChain.length) {
      nextChain[index] = nextEntry;
    } else {
      nextChain.push(nextEntry);
    }
    void save({ quotaFailoverChain: nextChain });
  };

  const inputClass =
    "w-full min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50";
  const labelTextClass = "text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]";

  return (
    <section className="space-y-2.5 text-xs" data-quotas-failover-section="true">
      <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
        Quotas &amp; Failover
      </h3>
      <div className="space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor="quota-failover-mode" className="font-medium text-[var(--ink-primary)]">
            Automatic failover
          </label>
          <select
            id="quota-failover-mode"
            aria-label="Automatic failover"
            className="w-64 max-w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            value={settings.quotaFailoverMode}
            disabled={saving}
            onChange={(event) =>
              void save({
                quotaFailoverMode: event.currentTarget
                  .value as WireServerSettings["quotaFailoverMode"],
              })
            }
          >
            <option value="manual">Manual only</option>
            <option value="same-driver">Same provider driver</option>
            <option value="cross-provider">Across eligible providers</option>
          </select>
        </div>
        <SettingsSwitchRow
          id="quota-auto-resume"
          title="Resume limited threads after reset"
          description="Continue automatically when the provider reports a reset time."
          checked={settings.autoResumeLimitedThreads}
          disabled={saving}
          onToggle={(checked) => void save({ autoResumeLimitedThreads: checked })}
        />
        <div className="space-y-2.5 border-t border-[var(--hairline-subtle)] pt-3">
          <div className="space-y-0.5">
            <h4 className="font-medium text-[var(--ink-primary)]">Failover chain</h4>
            <p className="text-2xs text-[var(--ink-muted)]">
              When the current model hits a quota limit, try these models in order (up to{" "}
              {MAX_FAILOVER_CHAIN_LAYERS} layers).
            </p>
          </div>
          <div className="space-y-2">
            {Array.from({ length: MAX_FAILOVER_CHAIN_LAYERS }, (_, index) => {
              const entry = chain[index] ?? null;
              const slotDisabled = saving || index > chain.length;
              const provider = entry
                ? (providers.find((candidate) => candidate.instanceId === entry.instanceId) ?? null)
                : null;
              const providerMissing = entry !== null && provider === null;
              const modelMissing =
                entry !== null &&
                provider !== null &&
                !provider.models.some((candidate) => candidate.slug === entry.model);
              const descriptor =
                entry !== null ? reasoningDescriptorFor(provider, entry.model) : null;
              const effort =
                descriptor && entry
                  ? entry.options?.find((option) => option.id === descriptor.id)?.value
                  : undefined;
              const effortLabel = descriptor?.label ?? "Effort";

              return (
                <div
                  key={index}
                  data-failover-layer={index + 1}
                  className="space-y-2 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] p-2.5"
                >
                  <div className="text-2xs font-medium text-[var(--ink-secondary)]">
                    Fallback {index + 1}
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <label className="flex min-w-0 flex-col gap-1">
                      <span className={labelTextClass}>Provider</span>
                      <select
                        aria-label={`Fallback ${index + 1} provider`}
                        className={inputClass}
                        value={entry?.instanceId ?? ""}
                        disabled={slotDisabled}
                        onChange={(event) => {
                          const nextInstanceId = event.currentTarget.value;
                          if (nextInstanceId === "") {
                            updateChainSlot(index, null);
                            return;
                          }
                          const nextProvider = providers.find(
                            (candidate) => candidate.instanceId === nextInstanceId,
                          );
                          const defaultModel = nextProvider?.models[0]?.slug;
                          if (defaultModel === undefined) return;
                          updateChainSlot(index, {
                            instanceId: nextInstanceId,
                            model: defaultModel,
                          });
                        }}
                      >
                        <option value="">None</option>
                        {providerMissing && entry !== null ? (
                          <option value={entry.instanceId}>{entry.instanceId} (unavailable)</option>
                        ) : null}
                        {providers.map((candidate) => (
                          <option
                            key={candidate.instanceId}
                            value={candidate.instanceId}
                            disabled={candidate.models.length === 0}
                          >
                            {candidate.displayName ?? candidate.instanceId}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex min-w-0 flex-col gap-1">
                      <span className={labelTextClass}>Model</span>
                      <select
                        aria-label={`Fallback ${index + 1} model`}
                        className={inputClass}
                        value={entry?.model ?? ""}
                        disabled={saving || entry === null}
                        onChange={(event) => {
                          if (entry === null) return;
                          const nextModel = event.currentTarget.value;
                          if (nextModel === "") return;
                          updateChainSlot(index, {
                            instanceId: entry.instanceId,
                            model: nextModel,
                          });
                        }}
                      >
                        {entry === null ? <option value="">Select provider</option> : null}
                        {entry !== null && (providerMissing || modelMissing) ? (
                          <option value={entry.model}>{entry.model} (unavailable)</option>
                        ) : null}
                        {(provider?.models ?? []).map((candidate) => (
                          <option key={candidate.slug} value={candidate.slug}>
                            {candidate.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex min-w-0 flex-col gap-1">
                      <span className={labelTextClass}>{effortLabel}</span>
                      <select
                        aria-label={`Fallback ${index + 1} ${effortLabel}`}
                        className={inputClass}
                        value={typeof effort === "string" ? effort : ""}
                        disabled={saving || entry === null || descriptor === null}
                        onChange={(event) => {
                          if (entry === null || descriptor === null) return;
                          const others = (entry.options ?? []).filter(
                            (option) => option.id !== descriptor.id,
                          );
                          const nextOptions =
                            event.currentTarget.value === ""
                              ? others
                              : [
                                  ...others,
                                  { id: descriptor.id, value: event.currentTarget.value },
                                ];
                          updateChainSlot(
                            index,
                            nextOptions.length > 0
                              ? {
                                  instanceId: entry.instanceId,
                                  model: entry.model,
                                  options: nextOptions,
                                }
                              : {
                                  instanceId: entry.instanceId,
                                  model: entry.model,
                                },
                          );
                        }}
                      >
                        <option value="">Default</option>
                        {(descriptor?.options ?? []).map((choice) => (
                          <option key={choice.id} value={choice.id}>
                            {choice.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        <div className="space-y-2 border-t border-[var(--hairline-subtle)] pt-3">
          <h4 className="font-medium text-[var(--ink-primary)]">Reporting accounts</h4>
          {poolError ? (
            <p role="status" className="text-2xs text-[var(--ink-muted)]">
              Could not load quota reports.
            </p>
          ) : null}
          {pools?.length === 0 ? (
            <p className="text-2xs text-[var(--ink-muted)]">No accounts are reporting quota.</p>
          ) : null}
          {pools?.map(({ driver, reportingAccounts, windows }) => (
            <div key={driver} className="space-y-1">
              <p className="break-words text-2xs text-[var(--ink-secondary)]">
                {driver} · {reportingAccounts.join(", ")}
              </p>
              <QuotaMicroBars
                layout="stacked"
                windows={windows.map((window) => ({
                  ...window,
                  shortLabel: window.label,
                  paceTickRatio: null,
                  isWarning: window.remainingPercent < 20,
                  resetCountdown: formatResetCountdown(
                    window.nextResetAt === null
                      ? undefined
                      : new Date(window.nextResetAt).toISOString(),
                    Date.now(),
                  ),
                }))}
              />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
