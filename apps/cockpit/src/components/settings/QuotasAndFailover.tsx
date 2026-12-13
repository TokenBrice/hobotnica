import { HudSelect } from "../HudSelect.tsx";
import type {
  WireModelSelection,
  WireProviderStatus,
  WireServerSettings,
  WireWsUnaryRpcMap,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Gauge, ShieldAlert, Waypoints } from "lucide-react";
import { useEffect, useState } from "react";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { formatResetCountdown } from "../../state/providerOptions.ts";
import { reasoningDescriptorFor } from "../../state/teamRosters.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { QuotaMicroBars } from "../QuotaMicroBars.tsx";
import { SettingsGroup, SettingsRow, SettingsStamp, SettingsSwitchRow } from "./shared.tsx";

const MAX_FAILOVER_CHAIN_LAYERS = 3;

const FAILOVER_MODE_HINTS: Readonly<Record<string, string>> = {
  manual: "A limited thread waits for you to choose how it continues.",
  "same-driver": "A limited run continues on the next eligible chain entry with the same driver.",
  "cross-provider": "A limited run continues on the next eligible chain entry from any provider.",
};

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

  const modeHint = FAILOVER_MODE_HINTS[settings.quotaFailoverMode] ?? null;

  return (
    <div className="stg-stack" data-quotas-failover-section="true">
      <SettingsGroup
        id="settings-group-failover-policy"
        icon={<ShieldAlert className="h-4 w-4" />}
        title="Failover policy"
        description="What a thread does when its model hits a quota limit."
      >
        <SettingsRow
          label="Automatic failover"
          labelFor="quota-failover-mode"
          description={modeHint}
          control={
            <HudSelect
              id="quota-failover-mode"
              aria-label="Automatic failover"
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
              <option value="manual">Manual only</option>
              <option value="same-driver">Same provider driver</option>
              <option value="cross-provider">Across eligible providers</option>
            </HudSelect>
          }
        />
        <SettingsSwitchRow
          id="quota-auto-resume"
          title="Resume limited threads after reset"
          description="Continue automatically when the provider reports a reset time."
          checked={settings.autoResumeLimitedThreads}
          disabled={saving}
          onToggle={(checked) => void save({ autoResumeLimitedThreads: checked })}
        />
      </SettingsGroup>

      <SettingsGroup
        id="settings-group-failover-chain"
        icon={<Waypoints className="h-4 w-4" />}
        title="Failover chain"
        description={`When the current model hits a quota limit, try these models in order (up to ${MAX_FAILOVER_CHAIN_LAYERS} layers).`}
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
                Current model
                <span className="stg-route-hint">The model a thread runs when it is limited.</span>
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
            const effortLabel = descriptor?.label ?? "Effort";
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
                    Fallback {index + 1}
                    {entry !== null && (providerMissing || modelMissing) ? (
                      <SettingsStamp tone="warn">Unavailable</SettingsStamp>
                    ) : null}
                    {locked ? (
                      <span className="stg-route-hint">Set fallback {index} first.</span>
                    ) : entry === null ? (
                      <span className="stg-route-hint">Optional. Pick a provider to add it.</span>
                    ) : null}
                  </div>
                  <div className="stg-route-fields">
                    <label className="stg-field">
                      <span className="stg-field-label">Provider</span>
                      <HudSelect
                        aria-label={`Fallback ${index + 1} provider`}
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
                      </HudSelect>
                    </label>
                    <label className="stg-field">
                      <span className="stg-field-label">Model</span>
                      <HudSelect
                        aria-label={`Fallback ${index + 1} model`}
                        className="w-full"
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
                      </HudSelect>
                    </label>
                    <label className="stg-field">
                      <span className="stg-field-label">{effortLabel}</span>
                      <HudSelect
                        aria-label={`Fallback ${index + 1} ${effortLabel}`}
                        className="w-full"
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
        title="Quota reports"
        description="Usage windows from every account currently reporting quota."
        padded
      >
        <div className="stg-stack">
          {poolError ? (
            <p role="status" className="stg-note" data-tone="warn">
              Could not load quota reports.
            </p>
          ) : null}
          {pools?.length === 0 ? (
            <p className="stg-row-desc">No accounts are reporting quota.</p>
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
      </SettingsGroup>
    </div>
  );
}
