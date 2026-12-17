import type { WireProviderStatus, WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { ArrowUpRight, Columns2, SlidersHorizontal, X } from "lucide-react";
import { Suspense, useState } from "react";

import { type Translator, useT } from "../../i18n/index.ts";
import { type SettingsModalTab, useCockpitStore } from "../../state/cockpitStore.ts";
import type { FleetTask } from "../../state/fleetIndex.ts";
import { formatResetCountdown } from "../../state/providerOptions.ts";
import {
  balanceSummary,
  formatDashboardMoney,
  formatQuotaWindowLabel,
  formatResetDuration,
} from "../../state/quotaDisplay.ts";
import { PanelErrorBoundary, retryableLazy } from "../PanelErrorBoundary.tsx";
import { requestGridSettings, requestProviderSettings } from "../providerSettingsTarget.ts";
import { CONNECTION_META } from "./NeuralGridDiagnostics.tsx";
import {
  FAILOVER_MODE_SHORT,
  HEALTH_PILL,
  type MeshEntry,
  openThread,
  Pill,
  QuotaScale,
} from "./NeuralGridParts.tsx";
import type { DestRow, FailoverHop } from "./gridLayout.ts";
import {
  diffPlans,
  formatAge,
  type GridConsumer,
  type GridSource,
  type GridWorkload,
  type PlannedSlot,
  type QuotaReadout,
  readQuota,
  type RosterPlan,
  selectApplicableQuota,
  sourceFromKey,
  sourceLoad,
  warningTraceTarget,
} from "./gridWorkload.ts";
import {
  assessProviderCapacity,
  isMateriallyBehindPace,
  isWindowLowAt,
  resolveProviderRemediation,
} from "./providerCapacity.ts";

const LimitedThreadStrip = retryableLazy(() =>
  import("../LimitedThreadStrip.tsx").then((mod) => ({ default: mod.LimitedThreadStrip })),
);

export type OpenSettingsTab = (tab: SettingsModalTab) => void;

export const countLabel = (t: Translator, count: number, oneKey: string, manyKey: string) =>
  t(count === 1 ? oneKey : manyKey, { count });

/** Opens the listed root's fleet rail; a nested delegate's seat still names its own owner. */
function jumpToSeat(task: FleetTask): void {
  const { agent } = task;
  const threadId = task.rootThreadId ?? agent.owningThreadId;
  const store = useCockpitStore.getState();
  store.selectThread(threadId);
  store.setFleetRailOpen(threadId, true);
  store.inspectSubagent({
    key: agent.key,
    owningThreadId: agent.owningThreadId,
    subagentId: agent.subagentId,
    childThreadId: agent.childThreadId,
    origin: agent.origin,
  });
}

function balanceCaption(provider: WireProviderStatus, t: Translator): string {
  const account = provider.dashboardBalance;
  if (!account) return t("Balance unavailable");
  if (account.spentToday !== undefined) return balanceSummary(account, t);
  const amount = formatDashboardMoney(account.balance);
  return account.topUp
    ? t("Balance {amount} · Top-up detected", { amount })
    : t("Balance {amount} · No daily reading", { amount });
}

export function quotaCaption(
  provider: WireProviderStatus | null,
  t: Translator,
  now: number,
  quotaOverride?: QuotaReadout | null,
): string {
  if (provider?.driver === "deepseek" || provider?.dashboardBalance) {
    return provider ? balanceCaption(provider, t) : t("Balance unavailable");
  }
  const quota = quotaOverride ?? readQuota(provider, undefined, now);
  if ((quota.state === "reported" || quota.state === "limited") && quota.tightest) {
    const tightest = quota.tightest;
    const rawLabel =
      quota.source === "dashboard" && provider?.driver === "antigravity"
        ? tightest.label
        : tightest.shortLabel;
    return t("{percent}% left · {window}", {
      percent: Math.round(tightest.remainingPercent),
      window: formatQuotaWindowLabel(rawLabel, t),
    });
  }
  return quota.word;
}

function CloseInspectorButton({ onClose }: { readonly onClose: (() => void) | undefined }) {
  const t = useT("grid");
  if (onClose === undefined) return null;
  return (
    <button
      type="button"
      className="syn-grid-close-btn"
      data-close-inspector=""
      aria-label={t("Close inspector")}
      onClick={onClose}
    >
      <X className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  );
}

function DiagnosticsJump({ instanceId }: { readonly instanceId: string }) {
  const t = useT("grid");
  return (
    <button
      type="button"
      className="syn-grid-btn"
      data-show-diagnostics={instanceId}
      aria-label={t("Show Diagnostics for {instance}", { instance: instanceId })}
      onClick={(event) => {
        const panel = event.currentTarget
          .closest('[data-synaptic-screen="grid"]')
          ?.querySelector<HTMLDetailsElement>("details[data-grid-diagnostics]");
        if (!panel) return;
        const row = Array.from(panel.querySelectorAll<HTMLElement>("[data-diag-provider]")).find(
          (item) => item.dataset.diagProvider === instanceId,
        );
        if (!row) return;
        panel.open = true;
        const target =
          row.querySelector<HTMLButtonElement>("[data-primary-step]") ??
          row.querySelector<HTMLButtonElement>("[data-diag-nav]");
        target?.focus({ preventScroll: true });
        row.scrollIntoView?.({ block: "center", inline: "nearest" });
      }}
    >
      {t("Diagnostics")}
      <ArrowUpRight size={13} aria-hidden="true" />
    </button>
  );
}

function ProviderRoutes({
  entry,
  source,
  quota,
  now,
  showDiagnostics,
  onOpenTab,
}: {
  readonly source: GridSource;
  readonly quota: QuotaReadout | null;
  readonly entry: MeshEntry | null;
  readonly now: number;
  readonly showDiagnostics: boolean;
  readonly onOpenTab: OpenSettingsTab;
}) {
  const t = useT("grid");
  if (source.kind !== "instance" && source.kind !== "missing") return null;
  const instanceId = source.kind === "instance" ? source.instanceId : null;
  const section =
    entry?.health === "ok" &&
    !entry.refreshError &&
    !quota?.lastProbeFailed &&
    source.provider?.driver !== "deepseek" &&
    (quota?.exhausted ||
      (quota?.dialWindows.some((w) => isWindowLowAt(w, now)) ?? false) ||
      (quota?.dialWindows.length ?? 0) > 0)
      ? "limits"
      : "connections";
  return (
    <div className="syn-grid-provider-actions">
      <button
        type="button"
        className="syn-grid-btn"
        data-open-provider-settings={source.instanceId ?? undefined}
        onClick={(event) =>
          instanceId !== null
            ? requestProviderSettings(instanceId, section, event.currentTarget, onOpenTab)
            : requestGridSettings("providers", event.currentTarget, onOpenTab)
        }
      >
        <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
        {section === "limits" ? t("Limits & routing") : t("Provider settings")}
      </button>
      {instanceId !== null && showDiagnostics ? <DiagnosticsJump instanceId={instanceId} /> : null}
    </div>
  );
}

function NextStepNote({
  step,
}: {
  readonly step: { readonly kind: string; readonly text: string } | null;
}) {
  const t = useT("grid");
  if (step === null) return null;
  return (
    <div className="syn-grid-next-step" data-next-step={step.kind}>
      <span className="syn-grid-k">{t("Next step")}</span>
      <p>{step.text}</p>
    </div>
  );
}

export function consumerShare(
  workload: GridWorkload,
  consumer: GridConsumer,
  sourceKey: string,
): { readonly seats: number; readonly root: boolean } | null {
  const edge = workload.edges.find(
    (entry) => entry.consumerId === consumer.threadId && entry.sourceKey === sourceKey,
  );
  return edge === undefined ? null : { seats: edge.active + edge.paused, root: edge.root };
}

export function shareLabel(
  share: { readonly seats: number; readonly root: boolean },
  consumer: GridConsumer,
  t: Translator,
): string {
  const parts = [
    share.seats > 0
      ? t(consumer.seats.length === 1 ? "{share} of {count} seat" : "{share} of {count} seats", {
          share: share.seats,
          count: consumer.seats.length,
        })
      : null,
    share.root ? t("root") : null,
  ];
  return parts.filter((part) => part !== null).join(" · ");
}

export function consumerStatus(consumer: GridConsumer, t: Translator): string {
  return [
    consumer.limited ? t("Limited") : consumer.rootRunning ? t("Running") : null,
    consumer.thread === null ? t("Owner not resolved") : null,
    consumer.activeSeatCount > 0 ? t("{count} active", { count: consumer.activeSeatCount }) : null,
    consumer.pausedSeatCount > 0 ? t("{count} paused", { count: consumer.pausedSeatCount }) : null,
    consumer.unreportedSeatCount > 0
      ? t("{count} not loaded", { count: consumer.unreportedSeatCount })
      : null,
    consumer.pending > 0 ? t("{count} pending", { count: consumer.pending }) : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

function ThreadActions({
  threadId,
  onOpenBeside,
}: {
  readonly threadId: string;
  readonly onOpenBeside: ((threadId: string) => void) | undefined;
}) {
  const t = useT("grid");
  return (
    <span className="flex flex-wrap gap-1.5">
      <button
        type="button"
        className="syn-grid-btn"
        data-open-thread={threadId}
        onClick={() => openThread(threadId)}
      >
        <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
        {t("Open")}
      </button>
      {onOpenBeside !== undefined ? (
        <button
          type="button"
          className="syn-grid-btn"
          data-open-beside={threadId}
          onClick={() => onOpenBeside(threadId)}
        >
          <Columns2 className="h-3 w-3" aria-hidden="true" />
          {t("Open beside")}
        </button>
      ) : null}
    </span>
  );
}

/** Seats of an owner whose root is not loaded stay inert: there is no thread to open them on. */
function SeatChips({
  seats,
  inert,
}: {
  readonly seats: ReadonlyArray<GridConsumer["seats"][number]>;
  readonly inert: boolean;
}) {
  const t = useT("grid");
  if (seats.length === 0) return null;
  return (
    <span className="syn-grid-chips">
      {seats.map(({ task, agent, paused, source }) => {
        const data = {
          "data-provider-live-seat": agent.key,
          "data-phase": agent.phase,
          "data-paused": paused ? "" : undefined,
          "data-attribution": source.attribution,
        };
        const body = (
          <>
            <span className="syn-mesh-seat-dot" aria-hidden="true" />
            <span className="syn-mesh-seat-title">{agent.title}</span>
            {paused ? <span className="syn-grid-chip-word">{t("paused")}</span> : null}
            {source.attribution === "inferred" ? (
              <span className="syn-grid-chip-word">{t("inferred")}</span>
            ) : null}
          </>
        );
        return inert ? (
          <span
            key={agent.key}
            className="syn-mesh-seat-chip cursor-default"
            data-seat-inert=""
            title={t("{title} · owner not loaded, so it cannot be opened", { title: agent.title })}
            {...data}
          >
            {body}
          </span>
        ) : (
          <button
            key={agent.key}
            type="button"
            className="syn-mesh-seat-chip"
            title={t("Open {title} in Synapse", { title: agent.title })}
            aria-label={t("Open {title} in Synapse", { title: agent.title })}
            onClick={() => jumpToSeat(task)}
            {...data}
          >
            {body}
          </button>
        );
      })}
    </span>
  );
}

function QuotaReadoutBlock({
  source,
  now,
  applicableModels = [],
  compactSingleWindow = false,
}: {
  readonly source: GridSource;
  readonly now: number;
  readonly applicableModels?: ReadonlyArray<string | undefined>;
  /** When true, omits a redundant bar if only one healthy window exists (already shown on card). */
  readonly compactSingleWindow?: boolean;
}) {
  const t = useT("grid");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const assessment =
    source.provider !== null
      ? assessProviderCapacity({ provider: source.provider }, now, connectionState, {
          applicableModels,
        })
      : null;
  const quota = assessment?.quota ?? selectApplicableQuota(source.provider, applicableModels, now);
  const account = assessment?.balance;
  const cash = assessment?.isPrepaid ?? false;
  const checkedAt = assessment?.checkedAt ?? null;
  const dashboard = cash || quota.source === "dashboard";
  const age = formatAge(checkedAt, now);
  const probeFailed = assessment?.probeFailed ?? false;
  const freshness = assessment?.freshness ?? "unknown";
  const stale =
    connectionState !== "connected" || freshness === "aged" || freshness === "probe-failed";
  const applicableIds = new Set(quota.dialWindows.map((window) => window.id));
  const multipleFamilies = !cash && quota.windows.length > quota.dialWindows.length;
  const limitingModels = applicableModels
    .filter((model) => readQuota(source.provider, model, now).family === quota.family)
    .map((model) => model ?? t("Provider default"));
  const unmatchedModel =
    !cash &&
    applicableModels.length > 0 &&
    quota.dialWindows.length === 0 &&
    quota.windows.length > 0;
  const singleCompactWindow =
    compactSingleWindow && !cash && quota.windows.length === 1 && !unmatchedModel
      ? quota.windows[0]!
      : null;
  const fastBurnWindow =
    !cash && quota.dialWindows.find((window) => isMateriallyBehindPace(window, now));

  return (
    <div
      className="syn-grid-quota"
      data-quota-state={cash ? "account" : quota.state}
      data-quota-source={dashboard ? "dashboard" : "provider"}
      data-quota-stale={freshness !== "fresh" && freshness !== "unknown" ? freshness : undefined}
    >
      {!cash && quota.family !== null ? (
        <div className="syn-grid-family-line" data-quota-family={quota.family}>
          <span>{t("Model family · {family}", { family: quota.family })}</span>
          {limitingModels.length > 0 ? (
            <span className="syn-grid-minor">{limitingModels.join(", ")}</span>
          ) : null}
        </div>
      ) : null}
      {unmatchedModel ? (
        <p className="syn-grid-fine" data-quota-unmatched-model="">
          {t("No allowance window matches model {model}.", {
            model: applicableModels[0] ?? t("Provider default"),
          })}
        </p>
      ) : null}
      {account ? (
        <dl className="syn-balance" data-account-balance="">
          <div>
            <dt>{t("Balance")}</dt>
            <dd>{formatDashboardMoney(account.balance)}</dd>
          </div>
          <div>
            <dt>{t("Spent today")}</dt>
            <dd>
              {account.spentToday !== undefined
                ? formatDashboardMoney(account.spentToday)
                : account.topUp
                  ? t("Top-up")
                  : t("No daily reading")}
            </dd>
          </div>
          <div className="syn-balance-note">
            <dt>{t("Estimate")}</dt>
            <dd>
              {account.topUp
                ? t("Top-up detected. Today's spend cannot be estimated.")
                : account.spentToday !== undefined
                  ? t("Based on balance changes since the first sample today.")
                  : t("Waiting for comparable readings today.")}
            </dd>
          </div>
        </dl>
      ) : cash ? (
        <p className="syn-grid-fine">{t("Balance unavailable")}</p>
      ) : quota.windows.length === 0 ? (
        <p className="text-xs text-[var(--ink-secondary)]">
          {quota.state === "unauthenticated"
            ? t("Not authenticated. Sign in before adding seats.")
            : quota.state === "refresh-failed"
              ? quota.unavailableMessage
                ? t("Quota refresh failed: {reason}", { reason: quota.unavailableMessage })
                : t("Quota refresh failed. No window to show.")
              : quota.state === "unsupported"
                ? t("This CLI does not report quota windows.")
                : t("Quota unreported. Check the provider before adding seats.")}
        </p>
      ) : singleCompactWindow !== null ? (
        <p
          className="syn-grid-quota-summary tabular-nums"
          data-quota-window={singleCompactWindow.id}
        >
          {(() => {
            const reset = formatResetCountdown(singleCompactWindow.resetsAt ?? undefined, now);
            const label = formatQuotaWindowLabel(singleCompactWindow.label, t);
            const resetPart =
              reset === null
                ? t("No reset reported")
                : reset === "now"
                  ? t("Resets now")
                  : t("Resets in {time}", { time: formatResetDuration(reset, t) });
            return `${label} · ${resetPart}`;
          })()}
        </p>
      ) : (
        quota.windows.map((window) => {
          const applicable = !multipleFamilies || applicableIds.has(window.id);
          return (
            <QuotaScale
              key={window.id}
              window={window}
              now={now}
              tightest={applicable && quota.tightest?.id === window.id}
              applicable={applicable}
              showTightestBadge={quota.dialWindows.length > 1}
            />
          );
        })
      )}
      {fastBurnWindow ? (
        <p className="syn-grid-fine" data-pace-advisory="">
          {t("Burn pace is ahead of window elapsed time")}
        </p>
      ) : null}
      {checkedAt !== null ? (
        <span
          className="syn-grid-fine"
          data-quota-freshness={stale ? "stale" : "live"}
          data-probe-failed={probeFailed ? "" : undefined}
        >
          {connectionState !== "connected"
            ? t("Last known value · connection {state}", {
                state: t(CONNECTION_META[connectionState].label).toLowerCase(),
              })
            : t("Checked {age} · {source}", {
                age: age ?? t("at an unknown time"),
                source: dashboard ? "Caelestia" : t("provider report"),
              })}
          {connectionState !== "connected" && dashboard ? " · Caelestia" : ""}
          {probeFailed ? ` · ${t("latest refresh failed")}` : ""}
        </span>
      ) : null}
    </div>
  );
}

/** Normalized 1-based failover readout sourced directly from `failoverHops` (zero duplicate IDs). */
function FailoverPolicy({
  instanceId,
  hops,
  mode,
}: {
  readonly instanceId: string | null;
  readonly hops: ReadonlyArray<FailoverHop<MeshEntry>>;
  readonly mode: WireServerSettings["quotaFailoverMode"];
}) {
  const t = useT("grid");
  const matchedHop =
    instanceId === null
      ? null
      : (hops.find((hop) => hop.entry.provider.instanceId === instanceId) ?? null);
  const orderText = hops
    .map((hop) =>
      hop.showModel && hop.modelLabel !== null ? `${hop.label} (${hop.modelLabel})` : hop.label,
    )
    .join(" → ");
  return (
    <p className="syn-grid-fine" data-failover-policy="">
      {t("429 order · {mode}", { mode: t(FAILOVER_MODE_SHORT[mode]) })}
      {matchedHop !== null
        ? ` · ${t("#{rank} of {total}", { rank: matchedHop.rank, total: hops.length })}`
        : ` · ${t("not in the chain")}`}
      {hops.length > 1 ? ` · ${orderText}` : ""}
    </p>
  );
}

export function SourceInspector({
  source,
  entry,
  providers,
  workload,
  plan = null,
  hops,
  mode,
  now,
  applicableModels,
  onOpenBeside,
  onSelectConsumer,
  onSelectSlot,
  onOpenTab,
  onClose,
}: {
  readonly source: GridSource;
  readonly entry: MeshEntry | null;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly workload: GridWorkload;
  readonly plan?: RosterPlan | null | undefined;
  readonly hops: ReadonlyArray<FailoverHop<MeshEntry>>;
  readonly mode: WireServerSettings["quotaFailoverMode"];
  readonly now: number;
  readonly applicableModels: ReadonlyArray<string | undefined>;
  readonly onOpenBeside: ((threadId: string) => void) | undefined;
  readonly onSelectConsumer: (threadId: string) => void;
  readonly onSelectSlot?: ((slotId: string) => void) | undefined;
  readonly onOpenTab: OpenSettingsTab;
  readonly onClose?: (() => void) | undefined;
}) {
  const t = useT("grid");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const load = sourceLoad(workload, source.key);
  const affected = workload.consumers.filter((consumer) =>
    workload.edges.some(
      (edge) => edge.consumerId === consumer.threadId && edge.sourceKey === source.key,
    ),
  );
  const plannedSlots = (plan?.slots ?? []).filter((slot) => slot.source.key === source.key);
  const assessment =
    entry !== null
      ? assessProviderCapacity(entry, now, connectionState, { applicableModels })
      : null;
  const quota = assessment?.quota ?? null;
  const cash = assessment?.isPrepaid ?? false;
  const sameDriverCount =
    entry !== null
      ? providers.filter((provider) => provider.driver === entry.provider.driver).length
      : 0;
  const nextStep = resolveProviderRemediation({ source, assessment, t });
  const matchedHop =
    source.instanceId === null
      ? null
      : (hops.find((hop) => hop.entry.provider.instanceId === source.instanceId) ?? null);
  const tightestPct =
    entry?.health === "ok" && !cash && quota?.tightest != null
      ? Math.round(quota.tightest.remainingPercent)
      : null;
  const isLow =
    !cash &&
    entry?.health === "ok" &&
    !(assessment?.isApplicableExhausted ?? false) &&
    (quota?.dialWindows.some((w) => isWindowLowAt(w, now)) ?? false);
  const showDiagnostics =
    entry !== null &&
    (entry.health !== "ok" ||
      entry.refreshError !== null ||
      assessment?.freshness === "probe-failed" ||
      assessment?.freshness === "aged" ||
      assessment?.hasRefreshFailure === true);

  return (
    <section
      data-grid-inspector="source"
      data-inspector-key={source.key}
      data-provider-instance={source.instanceId ?? undefined}
      data-provider-driver={entry?.provider.driver ?? undefined}
    >
      <div className="syn-grid-inspector-head">
        <div className="min-w-0 flex-1">
          <div className="syn-grid-k" style={{ color: source.colorVar }}>
            {source.provider?.driver === "deepseek"
              ? t("API account")
              : source.kind === "instance"
                ? t("Provider inspector")
                : t("Attribution")}
          </div>
          <h2 className="syn-grid-plate-title">
            {source.label}
            {source.instanceId !== null && source.instanceId !== source.label ? (
              <span className="syn-grid-minor">{source.instanceId}</span>
            ) : null}
          </h2>
        </div>
        <div className="syn-grid-inspector-head-end">
          {matchedHop !== null ? (
            <span className="syn-grid-rank-tag" data-rank={matchedHop.rank}>
              {t("#{rank} of {total}", { rank: matchedHop.rank, total: hops.length })}
            </span>
          ) : null}
          {tightestPct !== null ? (
            <span
              className="syn-grid-inspector-stat tabular-nums"
              data-tone={tightestPct <= 0 || tightestPct < 10 ? "fail" : isLow ? "warn" : "ok"}
            >
              {t("{percent}% left", { percent: tightestPct })}
            </span>
          ) : null}
          <CloseInspectorButton onClose={onClose} />
        </div>
      </div>

      {entry !== null ? (
        <>
          {entry.health !== "ok" ||
          assessment?.isApplicableExhausted ||
          isLow ||
          assessment?.freshness === "disconnected" ||
          assessment?.freshness === "aged" ||
          assessment?.hasRefreshFailure ||
          load.limitedRoots > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {entry.health !== "ok" ? (
                <Pill tone={HEALTH_PILL[entry.health].tone}>
                  {t(HEALTH_PILL[entry.health].label)}
                </Pill>
              ) : null}
              {assessment?.isApplicableExhausted ? (
                <Pill tone="fail">{t("Allowance exhausted")}</Pill>
              ) : isLow ? (
                <Pill tone="warn">{t("Low quota")}</Pill>
              ) : null}
              {assessment?.freshness === "disconnected" || assessment?.freshness === "aged" ? (
                <Pill tone="warn">{t("Stale reading")}</Pill>
              ) : null}
              {assessment?.hasRefreshFailure ? (
                <Pill tone="fail">{t("Refresh failed")}</Pill>
              ) : null}
              {load.limitedRoots > 0 ? (
                <Pill tone="warn">
                  {countLabel(
                    t,
                    load.limitedRoots,
                    "{count} limited root",
                    "{count} limited roots",
                  )}
                </Pill>
              ) : null}
            </div>
          ) : null}
          {sameDriverCount > 1 ? (
            <p className="syn-grid-fine" data-shared-driver={entry.provider.driver}>
              {t(
                "Driver {driver} has {count} configured instances; target by instance ID to avoid ambiguity.",
                {
                  driver: entry.provider.driver,
                  count: sameDriverCount,
                },
              )}
            </p>
          ) : null}
          {entry.health === "ok" ? (
            <QuotaReadoutBlock
              source={source}
              now={now}
              applicableModels={applicableModels}
              compactSingleWindow
            />
          ) : entry.health === "auth" ? (
            <p className="text-xs text-[var(--ink-secondary)]">
              {t("Not authenticated. Sign in before adding seats.")}
            </p>
          ) : null}
          <FailoverPolicy instanceId={source.instanceId} hops={hops} mode={mode} />
          {entry.refreshError !== null ? (
            <p className="syn-mesh-refresh-error" data-model-refresh-error="">
              {t("Model refresh failed: {reason}", { reason: entry.refreshError })}
            </p>
          ) : null}
          {(entry.provider.unavailableReason ?? entry.provider.message) ? (
            <p className="syn-grid-fine">
              {entry.provider.unavailableReason ?? entry.provider.message}
            </p>
          ) : null}
        </>
      ) : (
        <p className="text-xs text-[var(--ink-secondary)]">
          {source.kind === "missing"
            ? t("Seats report instance {instance}, which no configured provider matches.", {
                instance: source.instanceId ?? "",
              })
            : source.kind === "inherited"
              ? t("Inherited from the launching thread (unresolved)")
              : t(
                  "Seats reported a driver without exactly one matching instance, so their provider is unknown.",
                )}
        </p>
      )}
      <NextStepNote step={nextStep} />
      <ProviderRoutes
        entry={entry}
        source={source}
        quota={quota}
        now={now}
        showDiagnostics={showDiagnostics}
        onOpenTab={onOpenTab}
      />
      <div className="syn-grid-k">
        {t("Affected threads")}
        {affected.length > 0 ? ` (${affected.length})` : ""}
      </div>
      {affected.length === 0 ? (
        <p className="syn-grid-fine">{t("No live work on this provider.")}</p>
      ) : (
        <ul className="syn-grid-work">
          {affected.map((consumer) => {
            const share = consumerShare(workload, consumer, source.key)!;
            return (
              <li key={consumer.threadId} data-affected-thread={consumer.threadId}>
                <button
                  type="button"
                  className="syn-grid-work-title"
                  onClick={() => onSelectConsumer(consumer.threadId)}
                >
                  <span className="truncate">{consumer.title}</span>
                  <span className="syn-grid-minor">{consumer.projectTitle}</span>
                </button>
                <span className="syn-grid-count" data-share="">
                  {shareLabel(share, consumer, t)}
                </span>
                {consumer.limited ? <Pill tone="warn">{t("Limited")}</Pill> : null}
                <SeatChips
                  seats={consumer.seats.filter((seat) => seat.source.key === source.key)}
                  inert={consumer.thread === null}
                />
                {consumer.thread !== null ? (
                  <ThreadActions threadId={consumer.threadId} onOpenBeside={onOpenBeside} />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {plannedSlots.length > 0 ? (
        <>
          <div className="syn-grid-k">{t("Planned roles")}</div>
          <ul className="syn-grid-work">
            {plannedSlots.map((slot) => (
              <li key={slot.slotId}>
                {onSelectSlot !== undefined ? (
                  <button
                    type="button"
                    className="syn-grid-work-title"
                    onClick={() => onSelectSlot(slot.slotId)}
                  >
                    <span className="truncate">{slot.label}</span>
                    <span className="syn-grid-minor">
                      {slot.access} · {slot.modelLabel}
                    </span>
                  </button>
                ) : (
                  <span className="syn-grid-work-title">
                    <span className="truncate">{slot.label}</span>
                    <span className="syn-grid-minor">
                      {slot.access} · {slot.modelLabel}
                    </span>
                  </span>
                )}
                <span className="syn-grid-count">
                  {countLabel(t, slot.count, "{count} seat", "{count} seats")}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

export function ConsumerInspector({
  consumer,
  now,
  workload,
  sources,
  hops,
  mode,
  scoped,
  onShowAllProjects,
  onOpenBeside,
  onSelectSource,
  onClose,
}: {
  readonly consumer: GridConsumer;
  readonly now: number;
  readonly workload: GridWorkload;
  readonly sources: ReadonlyArray<GridSource>;
  readonly hops: ReadonlyArray<FailoverHop<MeshEntry>>;
  readonly mode: WireServerSettings["quotaFailoverMode"];
  readonly scoped: boolean;
  readonly onShowAllProjects: () => void;
  readonly onOpenBeside: ((threadId: string) => void) | undefined;
  readonly onSelectSource: (key: string) => void;
  readonly onClose?: (() => void) | undefined;
}) {
  const t = useT("grid");
  const allocations = sources.flatMap((source) => {
    const share = consumerShare(workload, consumer, source.key);
    return share === null ? [] : [{ source, share }];
  });
  const thread = consumer.thread;
  return (
    <section data-grid-inspector="consumer" data-inspector-key={consumer.threadId}>
      <div className="syn-grid-inspector-head">
        <div className="min-w-0 flex-1">
          <div className="syn-grid-k">
            {t("Project · {project}", { project: consumer.projectTitle })}
          </div>
          <h2 className="syn-grid-plate-title">{consumer.title}</h2>
        </div>
        <CloseInspectorButton onClose={onClose} />
      </div>
      <p className="syn-grid-fine">
        {[thread?.branch, consumerStatus(consumer, t) || t("Idle")].filter(Boolean).join(" · ")}
      </p>
      {thread !== null ? (
        <ThreadActions threadId={consumer.threadId} onOpenBeside={onOpenBeside} />
      ) : null}
      <div className="syn-grid-k">{t("Provider allocation")}</div>
      <ul className="syn-grid-work">
        {allocations.map(({ source, share }) => (
          <li key={source.key} data-allocation={source.key}>
            <button
              type="button"
              className="syn-grid-work-title"
              onClick={() => onSelectSource(source.key)}
            >
              <span className="truncate">{source.label}</span>
              <span className="syn-grid-minor">{quotaCaption(source.provider, t, now)}</span>
            </button>
            <span className="syn-grid-count">{shareLabel(share, consumer, t)}</span>
          </li>
        ))}
      </ul>
      <SeatChips seats={consumer.seats} inert={thread === null} />
      {consumer.unreportedSeatCount > 0 ? (
        <p className="syn-grid-fine" data-unreported-seats={consumer.unreportedSeatCount}>
          {t(
            consumer.unreportedSeatCount === 1
              ? "{count} more live seat not loaded yet, so its provider is unknown."
              : "{count} more live seats not loaded yet, so their provider is unknown.",
            { count: consumer.unreportedSeatCount },
          )}
        </p>
      ) : null}
      {thread === null ? (
        <>
          <p className="syn-grid-fine" data-unresolved-owner="">
            {t(
              "Reported by a thread whose root is not loaded. It is not attached to a guessed root.",
            )}
          </p>
          <NextStepNote
            step={{
              kind: "unknown-owner",
              text: t(
                "Switch project scope to All projects or open the thread list to load the owning root.",
              ),
            }}
          />
          {scoped ? (
            <button type="button" className="syn-grid-btn" onClick={onShowAllProjects}>
              {t("Show all projects")}
            </button>
          ) : null}
        </>
      ) : null}
      {consumer.limited && thread !== null ? (
        <div className="syn-grid-recovery" data-grid-recovery={consumer.threadId}>
          <div className="syn-grid-k">{t("Recovery")}</div>
          <FailoverPolicy instanceId={thread.providerInstanceId} hops={hops} mode={mode} />
          <PanelErrorBoundary panelName={t("Quota limit")} inline={true}>
            <Suspense fallback={<p className="syn-grid-fine">{t("Loading switch options")}</p>}>
              <LimitedThreadStrip
                key={thread.latestRunId}
                threadId={thread.id}
                resetAt={thread.usageLimitResetAt}
              />
            </Suspense>
          </PanelErrorBoundary>
        </div>
      ) : null}
    </section>
  );
}

export function ProjectInspector({
  row,
  onSelectConsumer,
  onClose,
}: {
  readonly row: DestRow;
  readonly onSelectConsumer: (threadId: string) => void;
  readonly onClose?: (() => void) | undefined;
}) {
  const t = useT("grid");
  return (
    <section data-grid-inspector="project" data-inspector-key={row.key}>
      <div className="syn-grid-inspector-head">
        <div className="min-w-0 flex-1">
          <div className="syn-grid-k">{t("Project")}</div>
          <h2 className="syn-grid-plate-title">{row.title}</h2>
        </div>
        <CloseInspectorButton onClose={onClose} />
      </div>
      <ul className="syn-grid-work">
        {row.consumers.map((consumer) => (
          <li key={consumer.threadId}>
            <button
              type="button"
              className="syn-grid-work-title"
              onClick={() => onSelectConsumer(consumer.threadId)}
            >
              <span className="truncate">{consumer.title}</span>
              <span className="syn-grid-minor">{consumerStatus(consumer, t)}</span>
            </button>
            <span className="syn-grid-count">
              {countLabel(t, consumer.seats.length, "{count} seat", "{count} seats")}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function SlotInspector({
  slot,
  plan,
  source,
  entry,
  workload,
  now,
  onOpenTab,
  onCompare,
  comparing,
  onClose,
}: {
  readonly slot: PlannedSlot;
  readonly plan: RosterPlan;
  readonly source: GridSource;
  readonly entry: MeshEntry | null;
  readonly workload: GridWorkload;
  readonly now: number;
  readonly onOpenTab: OpenSettingsTab;
  readonly onCompare: ((slotId: string) => void) | undefined;
  readonly comparing: boolean;
  readonly onClose?: (() => void) | undefined;
}) {
  const t = useT("grid");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const warnings = plan.warnings.filter((warning) => warning.slotId === slot.slotId);
  const last = slot.firstPosition + slot.count - 1;
  const load = sourceLoad(workload, source.key);
  const slotModel = slot.seat.target?.model;
  const applicableModels: ReadonlyArray<string | undefined> = [slotModel];
  const assessment =
    entry !== null
      ? assessProviderCapacity(entry, now, connectionState, { applicableModels })
      : null;
  const quota = assessment?.quota ?? null;
  const nextStep = resolveProviderRemediation({ source, assessment, t });
  const showDiagnostics =
    entry !== null &&
    (entry.health !== "ok" ||
      entry.refreshError !== null ||
      assessment?.freshness === "probe-failed" ||
      assessment?.freshness === "aged");

  return (
    <section data-grid-inspector="slot" data-inspector-key={slot.slotId}>
      <div className="syn-grid-inspector-head">
        <div className="min-w-0 flex-1">
          <div className="syn-grid-k">{t("Role · {access}", { access: slot.access })}</div>
          <h2 className="syn-grid-plate-title">
            {slot.label}
            {slot.count > 1 ? <span className="syn-grid-minor">×{slot.count}</span> : null}
          </h2>
        </div>
        <CloseInspectorButton onClose={onClose} />
      </div>
      <dl className="syn-grid-facts">
        <dt>{t("Provider")}</dt>
        <dd>
          {source.kind === "inherited"
            ? t("Inherited from the launching thread (unresolved)")
            : slot.source.attribution === "inferred"
              ? t("{provider} (inferred from driver)", { provider: source.label })
              : source.label}
        </dd>
        <dt>{t("Model")}</dt>
        <dd>
          {slot.modelLabel}
          {slot.modelKnown === false
            ? ` · ${t("not listed")}`
            : slot.modelKnown === null && slot.seat.target?.model !== undefined
              ? ` · ${t("unverified")}`
              : ""}
        </dd>
        <dt>{t("Workspace")}</dt>
        <dd>
          {slot.isolation === "worktree"
            ? t("Own worktree")
            : slot.isolation === "shared"
              ? t("Shared checkout")
              : t("Default isolation")}
        </dd>
        <dt>{t("Order")}</dt>
        <dd data-slot-order="">
          {slot.count === 1
            ? t("Seat {position}", { position: slot.firstPosition })
            : t("Seats {first}–{last}", { first: slot.firstPosition, last })}
          {" · "}
          {slot.laterCount === 0
            ? t("first wave")
            : slot.firstWaveCount === 0
              ? t("later")
              : t("{first} first wave, {later} later", {
                  first: slot.firstWaveCount,
                  later: slot.laterCount,
                })}
        </dd>
      </dl>
      {entry !== null ? (
        <>
          <div className="syn-grid-k">{t("Applicable allowance")}</div>
          <QuotaReadoutBlock source={source} now={now} applicableModels={applicableModels} />
          <p className="syn-grid-fine" data-current-load="">
            {t("Current load · {roots} · {seats}", {
              roots: countLabel(t, load.roots, "{count} root", "{count} roots"),
              seats: countLabel(
                t,
                load.activeSeats + load.pausedSeats,
                "{count} seat",
                "{count} seats",
              ),
            })}
          </p>
        </>
      ) : null}
      {warnings.length > 0 ? (
        <ul className="syn-grid-warnings">
          {warnings.map((warning) => {
            const trace = warningTraceTarget(warning);
            return (
              <li
                key={`${warning.kind}:${warning.message}`}
                data-level={warning.level}
                data-warning={warning.kind}
                data-warning-source={warning.sourceKey}
                data-warning-slot={warning.slotId}
                data-warning-provider={trace.providerId ?? undefined}
                data-warning-diagnostics={trace.diagnosticsSection ?? undefined}
                data-warning-settings-tab={trace.settingsTab}
              >
                {warning.message}
              </li>
            );
          })}
        </ul>
      ) : null}
      <NextStepNote step={nextStep} />
      <button
        type="button"
        className="syn-grid-btn"
        data-tone="brand"
        data-compare-slot={slot.slotId}
        disabled={!onCompare}
        onClick={() => onCompare?.(slot.slotId)}
        aria-expanded={comparing}
      >
        <ArrowUpRight size={14} aria-hidden="true" />
        {t("Compare alternatives")}
      </button>
      <ProviderRoutes
        entry={entry}
        source={source}
        quota={quota}
        now={now}
        showDiagnostics={showDiagnostics}
        onOpenTab={onOpenTab}
      />
    </section>
  );
}

type IndexSort = "pending" | "seats" | "title" | "project";

export function ConsumerIndex({
  consumers,
  selectedId,
  onSelect,
}: {
  readonly consumers: ReadonlyArray<GridConsumer>;
  readonly selectedId: string | null;
  readonly onSelect: (threadId: string) => void;
}) {
  const t = useT("grid");
  const [sort, setSort] = useState<IndexSort>("pending");
  const sorted = consumers.toSorted((left, right) => {
    if (sort === "title") return left.title.localeCompare(right.title);
    if (sort === "project") {
      return (
        left.projectTitle.localeCompare(right.projectTitle) || left.title.localeCompare(right.title)
      );
    }
    const value = (consumer: GridConsumer) =>
      sort === "pending" ? consumer.pending : consumer.seats.length;
    return value(right) - value(left) || left.title.localeCompare(right.title);
  });
  const header = (key: IndexSort, label: string) => (
    <th
      scope="col"
      aria-sort={
        sort === key ? (key === "title" || key === "project" ? "ascending" : "descending") : "none"
      }
    >
      <button type="button" data-index-sort={key} onClick={() => setSort(key)}>
        {label}
      </button>
    </th>
  );
  return (
    <div className="syn-grid-index" data-grid-consumer-index="">
      <table>
        <caption className="syn-grid-k">
          {t("All live threads · {count}", { count: consumers.length })}
        </caption>
        <thead>
          <tr>
            {header("title", t("Thread"))}
            {header("project", t("Project"))}
            {header("seats", t("Seats"))}
            {header("pending", t("Pending"))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((consumer) => (
            <tr
              key={consumer.threadId}
              data-index-row={consumer.threadId}
              aria-selected={consumer.threadId === selectedId}
            >
              <td>
                <button type="button" onClick={() => onSelect(consumer.threadId)}>
                  {consumer.title}
                </button>
              </td>
              <td>{consumer.projectTitle}</td>
              <td className="tabular-nums">{consumer.seats.length}</td>
              <td className="tabular-nums">{consumer.pending}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function PlanReadiness({
  plan,
  onCompare,
  checks,
  notes,
  changes,
  sources,
  providers,
  readinessBlocked,
}: {
  readonly plan: RosterPlan | null;
  readonly onCompare: ((slotId: string) => void) | undefined;
  readonly checks: RosterPlan["warnings"];
  readonly notes: RosterPlan["warnings"];
  readonly changes: ReturnType<typeof diffPlans>;
  readonly sources: ReadonlyArray<GridSource>;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly readinessBlocked: string | null;
}) {
  const t = useT("grid");
  if (
    plan === null ||
    (checks.length === 0 && notes.length === 0 && changes.length === 0 && readinessBlocked === null)
  ) {
    return null;
  }
  const labelOf = (key: string) =>
    sources.find((source) => source.key === key)?.label ?? sourceFromKey(key, providers).label;
  return (
    <div className="syn-grid-readiness" data-grid-rosterbox="preview">
      {checks.length > 0 ? (
        <h3 data-tone="warn" data-readiness="check">
          {countLabel(t, checks.length, "Check {count} item", "Check {count} items")}
        </h3>
      ) : null}
      {checks.length + notes.length > 0 ? (
        <ul className="syn-grid-warnings" data-plan-warnings="">
          {[...checks, ...notes].map((warning) => {
            const trace = warningTraceTarget(warning);
            return (
              <li
                key={`${warning.kind}:${warning.slotId}:${warning.message}`}
                data-level={warning.level}
                data-warning={warning.kind}
                data-warning-source={warning.sourceKey}
                data-warning-slot={warning.slotId}
                data-warning-provider={trace.providerId ?? undefined}
                data-warning-diagnostics={trace.diagnosticsSection ?? undefined}
                data-warning-settings-tab={trace.settingsTab}
              >
                <button
                  type="button"
                  data-compare-warning={warning.slotId}
                  className="syn-grid-warning-link"
                  disabled={!onCompare}
                  onClick={() => onCompare?.(warning.slotId)}
                  title={t("Compare alternatives")}
                  aria-label={t("{warning}. Compare alternatives for {slot}", {
                    warning: warning.message,
                    slot:
                      plan.slots.find((slot) => slot.slotId === warning.slotId)?.label ??
                      warning.slotId,
                  })}
                >
                  {warning.message}
                  <ArrowUpRight size={13} aria-hidden="true" />
                </button>
                {trace.diagnosticsSection !== null && trace.providerId !== null ? (
                  <DiagnosticsJump instanceId={trace.providerId} />
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {changes.length > 0 ? (
        <p className="syn-grid-readiness-changes" data-plan-changes="">
          {t("Draft changes")} ·{" "}
          {changes
            .map((change) => `${labelOf(change.sourceKey)} ${change.before} → ${change.after}`)
            .join(" · ")}
        </p>
      ) : null}
      <p className="syn-grid-fine">
        {t("No seats have launched. A forecast cannot promise capacity.")}
        {readinessBlocked !== null ? ` ${readinessBlocked}.` : ""}
      </p>
    </div>
  );
}
