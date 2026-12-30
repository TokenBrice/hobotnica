import { HudSelect } from "../HudSelect.tsx";
import type {
  WireModelSelection,
  WireProviderStatus,
  WireServerSettings,
  WireWsUnaryRpcMap,
} from "@hobotnica/contracts/cockpitWireTypes";
import { MAX_FAILOVER_CHAIN_LAYERS } from "@hobotnica/shared/wireConstants";
import { Gauge, ShieldAlert, Waypoints } from "lucide-react";
import { useEffect, useState } from "react";
import { useLanguage, useT } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { describeModelDisplay, localizeOptionLabel } from "../../state/modelDisplay.ts";
import { QUOTA_LOW_REMAINING_THRESHOLD_PERCENT } from "../../state/providerOptions.ts";
import { reasoningDescriptorFor } from "../../state/teamRosters.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { QuotaMicroBars } from "../QuotaMicroBars.tsx";
import { SettingsGroup, SettingsRow, SettingsStamp, SettingsSwitchRow } from "./shared.tsx";

const FAILOVER_MODE_HINTS: Readonly<Record<string, string>> = {
  manual: "A limited thread waits for you to choose how it continues.",
  "same-driver": "A limited run continues on the next eligible chain entry with the same driver.",
  "cross-provider": "A limited run continues on the next eligible chain entry from any provider.",
};

// Match the server's quotaFailoverSettingsIssue regardless of option order.
function candidateKey({ instanceId, model, options }: WireModelSelection) {
  return JSON.stringify([
    instanceId,
    model,
    (options ?? []).map(({ id, value }) => [id, value]).toSorted(),
  ]);
}

export function QuotasAndFailover({
  active = true,
  settings,
  providers,
  onActionError,
}: {
  readonly active?: boolean;
  readonly settings: WireServerSettings;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly onActionError: (message: string | null) => void;
}) {
  const t = useT("preferences");
  const tc = useT("composer");
  const language = useLanguage();
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const [refreshing, setRefreshing] = useState(false);
  const getQuotaPools = useCockpitStore((state) => state.getQuotaPools);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const [pools, setPools] = useState<
    WireWsUnaryRpcMap["orchestration.getQuotaPools"]["response"] | null
  >(null);
  const [poolError, setPoolError] = useState(false);
  const [saving, setSaving] = useState(false);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- refreshes server aggregates when provider quota snapshots change
  useEffect(() => {
    if (!active) return;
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
  }, [active, getQuotaPools, providers]);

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

  const candidateKeys = chain.map(candidateKey);

  const firstUnusedCandidate = (
    provider: WireProviderStatus,
    index: number,
    model?: string,
  ): WireModelSelection | undefined => {
    const { instanceId } = provider;
    const models = model === undefined ? provider.models : [{ slug: model }];
    const used = chain.filter((entry, slot) => slot !== index && entry.instanceId === instanceId);
    const available = models.find(
      ({ slug }) => !used.some((entry) => entry.model === slug && !entry.options?.length),
    );
    if (available) return { instanceId, model: available.slug };

    // A single-model provider can still offer distinct reasoning efforts.
    for (const { slug } of models) {
      const descriptor = reasoningDescriptorFor(provider, slug);
      if (!descriptor) continue;
      const choice = descriptor.options.find(
        ({ id }) =>
          !used.some(
            (entry) =>
              entry.model === slug &&
              entry.options?.length === 1 &&
              entry.options[0]?.id === descriptor.id &&
              entry.options[0].value === id,
          ),
      );
      if (choice)
        return { instanceId, model: slug, options: [{ id: descriptor.id, value: choice.id }] };
    }
    return undefined;
  };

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

  const modeHintSource = FAILOVER_MODE_HINTS[settings.quotaFailoverMode];
  const modeHint = modeHintSource === undefined ? null : t(modeHintSource);

  return (
    <div className="stg-stack" data-quotas-failover-section="true">
      <SettingsGroup
        id="settings-group-failover-policy"
        icon={<ShieldAlert className="h-4 w-4" />}
        title={t("Failover policy")}
        description={t("What a thread does when its model hits a quota limit.")}
      >
        <SettingsRow
          label={t("Automatic failover")}
          labelFor="quota-failover-mode"
          description={modeHint}
          control={
            <HudSelect
              id="quota-failover-mode"
              aria-label={t("Automatic failover")}
              className="w-full"
              value={settings.quotaFailoverMode}
              disabled={saving}
              onChange={(event) =>
                void save({
                  quotaFailoverMode: event.currentTarget
                    .value as WireServerSettings["quotaFailoverMode"],
                })
              }
            >
              <option value="manual">{t("Manual only")}</option>
              <option value="same-driver">{t("Same provider driver")}</option>
              <option value="cross-provider">{t("Across eligible providers")}</option>
            </HudSelect>
          }
        />
        <SettingsSwitchRow
          id="quota-auto-resume"
          title={t("Resume limited threads after reset")}
          description={t("Continue automatically when the provider reports a reset time.")}
          checked={settings.autoResumeLimitedThreads}
          disabled={saving}
          onToggle={(checked) => void save({ autoResumeLimitedThreads: checked })}
        />
      </SettingsGroup>

      <SettingsGroup
        id="settings-group-failover-chain"
        icon={<Waypoints className="h-4 w-4" />}
        title={t("Failover chain")}
        description={t(
          "When the current model hits a quota limit, try these models in order (up to {max} layers).",
          { max: MAX_FAILOVER_CHAIN_LAYERS },
        )}
        meta={
          <SettingsStamp tone={chain.length > 0 ? "info" : "muted"} mono>
            {chain.length}/{MAX_FAILOVER_CHAIN_LAYERS}
          </SettingsStamp>
        }
      >
        <ol className="stg-route">
          <li className="stg-route-node" data-state="origin">
            <span className="stg-route-index" aria-hidden="true">
              00
            </span>
            <div className="stg-route-card">
              <div className="stg-route-title">
                {t("Current model")}
                <span className="stg-route-hint">
                  {t("The model a thread runs when it is limited.")}
                </span>
              </div>
            </div>
          </li>
          {Array.from({ length: MAX_FAILOVER_CHAIN_LAYERS }, (_, index) => {
            const entry = chain[index] ?? null;
            const locked = index > chain.length;
            const slotDisabled = saving || locked;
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
            const effortCandidate = (value: string): WireModelSelection | undefined => {
              if (!entry || !descriptor) return undefined;
              const options = (entry.options ?? []).filter((option) => option.id !== descriptor.id);
              if (value !== "") options.push({ id: descriptor.id, value });
              const candidate = {
                instanceId: entry.instanceId,
                model: entry.model,
                ...(options.length > 0 ? { options } : {}),
              };
              const key = candidateKey(candidate);
              return candidateKeys.some((other, slot) => slot !== index && other === key)
                ? undefined
                : candidate;
            };
            const effortLabel = descriptor
              ? localizeOptionLabel(descriptor.label, tc)
              : t("Effort");
            const models = (provider?.models ?? []).map((candidate) =>
              describeModelDisplay(
                { ...candidate, name: candidate.name || candidate.slug },
                language,
              ),
            );
            const modelShown = models.find((candidate) => candidate.slug === entry?.model);
            const effortChoice = descriptor?.options.find((choice) => choice.id === effort);
            const effortShown = effortChoice ? localizeOptionLabel(effortChoice.label, tc) : null;
            const state = entry !== null ? "set" : locked ? "locked" : "open";

            return (
              <li
                key={index}
                data-failover-layer={index + 1}
                data-state={state}
                className="stg-route-node"
              >
                <span className="stg-route-index" aria-hidden="true">
                  {String(index + 1).padStart(2, "0")}
                </span>
                <div className="stg-route-card">
                  <div className="stg-route-title">
                    {t("Fallback {index}", { index: index + 1 })}
                    {entry !== null && (providerMissing || modelMissing) ? (
                      <SettingsStamp tone="warn">{t("Unavailable")}</SettingsStamp>
                    ) : null}
                    {locked ? (
                      <span className="stg-route-hint">
                        {t("Set fallback {index} first.", { index })}
                      </span>
                    ) : entry === null ? (
                      <span className="stg-route-hint">
                        {t("Optional. Pick a provider to add it.")}
                      </span>
                    ) : null}
                  </div>
                  <div className="stg-route-fields">
                    <label className="stg-field">
                      <span className="stg-field-label">{t("Provider")}</span>
                      <HudSelect
                        aria-label={t("Fallback {index} provider", { index: index + 1 })}
                        className="w-full"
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
                          const candidate =
                            nextProvider && firstUnusedCandidate(nextProvider, index);
                          if (candidate) updateChainSlot(index, candidate);
                        }}
                      >
                        <option value="">{t("None")}</option>
                        {providerMissing && entry !== null ? (
                          <option value={entry.instanceId}>
                            {t("{id} (unavailable)", { id: entry.instanceId })}
                          </option>
                        ) : null}
                        {providers.map((candidate) => (
                          <option
                            key={candidate.instanceId}
                            value={candidate.instanceId}
                            disabled={firstUnusedCandidate(candidate, index) === undefined}
                          >
                            {candidate.displayName ?? candidate.instanceId}
                          </option>
                        ))}
                      </HudSelect>
                    </label>
                    <label className="stg-field">
                      <span className="stg-field-label">{t("Model")}</span>
                      <HudSelect
                        aria-label={t("Fallback {index} model", { index: index + 1 })}
                        className="w-full"
                        title={modelShown?.localized ? modelShown.original : undefined}
                        value={entry?.model ?? ""}
                        disabled={saving || entry === null}
                        onChange={(event) => {
                          if (!provider || !event.currentTarget.value) return;
                          const candidate = firstUnusedCandidate(
                            provider,
                            index,
                            event.currentTarget.value,
                          );
                          if (candidate) updateChainSlot(index, candidate);
                        }}
                      >
                        {entry === null ? <option value="">{t("Select provider")}</option> : null}
                        {entry !== null && (providerMissing || modelMissing) ? (
                          <option value={entry.model}>
                            {t("{id} (unavailable)", { id: entry.model })}
                          </option>
                        ) : null}
                        {models.map((candidate) => (
                          <option
                            key={candidate.slug}
                            value={candidate.slug}
                            disabled={
                              provider !== null &&
                              !firstUnusedCandidate(provider, index, candidate.slug)
                            }
                            title={candidate.localized ? candidate.original : undefined}
                          >
                            {candidate.label}
                          </option>
                        ))}
                      </HudSelect>
                    </label>
                    <label className="stg-field">
                      <span className="stg-field-label">{effortLabel}</span>
                      <HudSelect
                        aria-label={t("Fallback {index} {option}", {
                          index: index + 1,
                          option: effortLabel,
                        })}
                        className="w-full"
                        title={
                          effortChoice && effortShown !== effortChoice.label
                            ? effortChoice.label
                            : undefined
                        }
                        value={typeof effort === "string" ? effort : ""}
                        disabled={saving || entry === null || descriptor === null}
                        onChange={(event) => {
                          const candidate = effortCandidate(event.currentTarget.value);
                          if (candidate) updateChainSlot(index, candidate);
                        }}
                      >
                        <option value="" disabled={!effortCandidate("")}>
                          {t("Default")}
                        </option>
                        {(descriptor?.options ?? []).map((choice) => {
                          const label = localizeOptionLabel(choice.label, tc);
                          return (
                            <option
                              key={choice.id}
                              value={choice.id}
                              disabled={!effortCandidate(choice.id)}
                              title={label === choice.label ? undefined : choice.label}
                            >
                              {label}
                            </option>
                          );
                        })}
                      </HudSelect>
                    </label>
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      </SettingsGroup>

      <SettingsGroup
        id="settings-group-quota-reports"
        icon={<Gauge className="h-4 w-4" />}
        title={t("Quota reports")}
        meta={
          <button
            type="button"
            className="stg-btn"
            disabled={refreshing}
            onClick={async () => {
              setRefreshing(true);
              onActionError(null);
              try {
                await refreshProviders({ limitsOnly: true });
              } catch (error) {
                onActionError(errorMessageOf(error));
              } finally {
                setRefreshing(false);
              }
            }}
          >
            {t("Refresh Codex limits")}
          </button>
        }
        description={t("Usage windows from every account currently reporting quota.")}
        padded
      >
        <div className="stg-stack">
          {poolError ? (
            <p role="status" className="stg-note" data-tone="warn">
              {t("Could not load quota reports.")}
            </p>
          ) : null}
          {pools?.length === 0 ? (
            <p className="stg-row-desc">{t("No accounts are reporting quota.")}</p>
          ) : null}
          {pools?.map(({ driver, reportingAccounts, windows }) => (
            <div key={driver} className="flex flex-col gap-1.5">
              <p className="stg-row-desc break-words">
                <span className="stg-mono text-[var(--ink-secondary)]">{driver}</span> ·{" "}
                {reportingAccounts.join(", ")}
              </p>
              <QuotaMicroBars
                layout="stacked"
                windows={windows.map((window) => ({
                  ...window,
                  shortLabel: window.label,
                  paceTickRatio: null,
                  isWarning: window.remainingPercent <= QUOTA_LOW_REMAINING_THRESHOLD_PERCENT,
                  resetCountdown: null,
                  resetsAt:
                    active && window.nextResetAt !== null
                      ? new Date(window.nextResetAt).toISOString()
                      : null,
                }))}
              />
            </div>
          ))}
        </div>
      </SettingsGroup>
    </div>
  );
}
