import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { ArrowUpRight, Columns2, SlidersHorizontal } from "lucide-react";
import { Suspense, useState } from "react";

import { type Translator, useT } from "../../i18n/index.ts";
import { type SettingsModalTab, useCockpitStore } from "../../state/cockpitStore.ts";
import type { FleetTask } from "../../state/fleetIndex.ts";
import {
  balanceSummary,
  formatDashboardMoney,
  formatQuotaWindowLabel,
} from "../../state/quotaDisplay.ts";
import { PanelErrorBoundary, retryableLazy } from "../PanelErrorBoundary.tsx";
import { requestGridSettings, requestProviderSettings } from "../providerSettingsTarget.ts";
import { CONNECTION_META } from "./NeuralGridDiagnostics.tsx";
import {
  FAILOVER_MODE_LABEL,
  HEALTH_PILL,
  type MeshEntry,
  openThread,
  Pill,
  QuotaScale,
} from "./NeuralGridParts.tsx";
import type { DestRow } from "./gridLayout.ts";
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
import { assessProviderCapacity, resolveProviderRemediation } from "./providerCapacity.ts";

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
  quotaOverride?: QuotaReadout | null,
): string {
  if (provider?.driver === "deepseek" || provider?.dashboardBalance) {
    return provider ? balanceCaption(provider, t) : t("Balance unavailable");
  }
  const quota = quotaOverride ?? readQuota(provider);
  if (quota.state === "reported" || quota.state === "limited") {
    const tightest = quota.tightest!;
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
  onOpenTab,
}: {
  readonly source: GridSource;
  readonly quota: QuotaReadout | null;
  readonly entry: MeshEntry | null;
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
    (quota?.exhausted || quota?.tightest?.isWarning)
      ? "limits"
      : "connections";
  return (
    <div className="syn-grid-provider-actions">
      {instanceId !== null ? <DiagnosticsJump instanceId={instanceId} /> : null}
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
            <span className="truncate">{agent.title}</span>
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
}: {
  readonly source: GridSource;
  readonly now: number;
  readonly applicableModels?: ReadonlyArray<string | undefined>;
}) {
  const t = useT("grid");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const assessment =
    source.provider !== null
      ? assessProviderCapacity({ provider: source.provider }, now, connectionState, {
          applicableModels,
        })
      : null;
  const quota = assessment?.quota ?? selectApplicableQuota(source.provider, applicableModels);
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
    .filter((model) => readQuota(source.provider, model).family === quota.family)
    .map((model) => model ?? t("Provider default"));
  const unmatchedModel =
    !cash &&
    applicableModels.length > 0 &&
    quota.dialWindows.length === 0 &&
    quota.windows.length > 0;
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

function FailoverPolicy({ instanceId }: { readonly instanceId: string | null }) {
  const t = useT("grid");
  const settings = useCockpitStore((state) => state.settings);
  const mode = settings?.quotaFailoverMode ?? "manual";
  const chain = [settings?.defaultModelSelection, ...(settings?.quotaFailoverChain ?? [])].filter(
    (entry) => entry != null,
  );
  const rank =
    instanceId === null ? -1 : chain.findIndex((entry) => entry.instanceId === instanceId);
  return (
    <p className="syn-grid-fine" data-failover-policy="">
      {t("Policy · {mode}", { mode: t(FAILOVER_MODE_LABEL[mode]) })}
      {rank === 0
        ? ` · ${t("Primary")}`
        : rank > 0
          ? ` · ${t("Failover {rank}", { rank })}`
          : ` · ${t("not in the chain")}`}
      {chain.length > 1
        ? ` · ${t("order {order}", { order: chain.map((entry) => entry.instanceId).join(" → ") })}`
        : ""}
    </p>
  );
}

export function SourceInspector({
  source,
  entry,
  providers,
  workload,
  now,
  applicableModels,
  onOpenBeside,
  onSelectConsumer,
  onOpenTab,
}: {
  readonly source: GridSource;
  readonly entry: MeshEntry | null;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly workload: GridWorkload;
  readonly now: number;
  readonly applicableModels: ReadonlyArray<string | undefined>;
  readonly onOpenBeside: ((threadId: string) => void) | undefined;
  readonly onSelectConsumer: (threadId: string) => void;
  readonly onOpenTab: OpenSettingsTab;
}) {
  const t = useT("grid");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const load = sourceLoad(workload, source.key);
  const affected = workload.consumers.filter((consumer) =>
    workload.edges.some(
      (edge) => edge.consumerId === consumer.threadId && edge.sourceKey === source.key,
    ),
  );
  const assessment =
    entry !== null
      ? assessProviderCapacity(entry, now, connectionState, { applicableModels })
      : null;
  const quota = assessment?.quota ?? null;
  const sameDriverCount =
    entry !== null
      ? providers.filter((provider) => provider.driver === entry.provider.driver).length
      : 0;
  const nextStep = resolveProviderRemediation({ source, assessment, t });
  return (
    <section
      data-grid-inspector="source"
      data-inspector-key={source.key}
      data-provider-instance={source.instanceId ?? undefined}
      data-provider-driver={entry?.provider.driver ?? undefined}
    >
      <div className="syn-grid-k" style={{ color: source.colorVar }}>
        {source.provider?.driver === "deepseek"
          ? t("API account")
          : source.kind === "instance"
            ? t("Quota remaining")
            : t("Attribution")}
      </div>
      <h2 className="syn-grid-plate-title">
        {source.label}
        {source.instanceId !== null && source.instanceId !== source.label ? (
          <span className="syn-grid-minor">{source.instanceId}</span>
        ) : null}
      </h2>
      {entry !== null ? (
        <>
          <div className="flex flex-wrap gap-1.5">
            <Pill tone={HEALTH_PILL[entry.health].tone}>{t(HEALTH_PILL[entry.health].label)}</Pill>
            {assessment?.isApplicableExhausted ? (
              <Pill tone="warn">{t("Allowance exhausted")}</Pill>
            ) : null}
            {assessment?.freshness === "disconnected" || assessment?.freshness === "aged" ? (
              <Pill tone="warn">{t("Stale reading")}</Pill>
            ) : null}
            {assessment?.hasRefreshFailure ? <Pill tone="fail">{t("Refresh failed")}</Pill> : null}
            {load.limitedRoots > 0 ? (
              <Pill tone="warn">
                {countLabel(t, load.limitedRoots, "{count} limited root", "{count} limited roots")}
              </Pill>
            ) : null}
          </div>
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
          <QuotaReadoutBlock source={source} now={now} applicableModels={applicableModels} />
          <FailoverPolicy instanceId={source.instanceId} />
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
            : t(
                "Seats reported a driver without exactly one matching instance, so their provider is unknown.",
              )}
        </p>
      )}
      <NextStepNote step={nextStep} />
      <ProviderRoutes entry={entry} source={source} quota={quota} onOpenTab={onOpenTab} />
      <div className="syn-grid-k">{t("Affected threads")}</div>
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
    </section>
  );
}

export function ConsumerInspector({
  consumer,
  workload,
  sources,
  scoped,
  onShowAllProjects,
  onOpenBeside,
  onSelectSource,
}: {
  readonly consumer: GridConsumer;
  readonly workload: GridWorkload;
  readonly sources: ReadonlyArray<GridSource>;
  readonly scoped: boolean;
  readonly onShowAllProjects: () => void;
  readonly onOpenBeside: ((threadId: string) => void) | undefined;
  readonly onSelectSource: (key: string) => void;
}) {
  const t = useT("grid");
  const allocations = sources.flatMap((source) => {
    const share = consumerShare(workload, consumer, source.key);
    return share === null ? [] : [{ source, share }];
  });
  const thread = consumer.thread;
  return (
    <section data-grid-inspector="consumer" data-inspector-key={consumer.threadId}>
      <div className="syn-grid-k">
        {t("Project · {project}", { project: consumer.projectTitle })}
      </div>
      <h2 className="syn-grid-plate-title">{consumer.title}</h2>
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
              <span className="syn-grid-minor">{quotaCaption(source.provider, t)}</span>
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
          <FailoverPolicy instanceId={thread.providerInstanceId} />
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
}: {
  readonly row: DestRow;
  readonly onSelectConsumer: (threadId: string) => void;
}) {
  const t = useT("grid");
  return (
    <section data-grid-inspector="project" data-inspector-key={row.key}>
      <div className="syn-grid-k">{t("Project")}</div>
      <h2 className="syn-grid-plate-title">{row.title}</h2>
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
}) {
  const t = useT("grid");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const warnings = plan.warnings.filter((warning) => warning.slotId === slot.slotId);
  const last = slot.firstPosition + slot.count - 1;
  const load = sourceLoad(workload, source.key);
  const slotModel = slot.seat.target?.model;
  const applicableModels = slotModel ? [slotModel] : [];
  const assessment =
    entry !== null
      ? assessProviderCapacity(entry, now, connectionState, { applicableModels })
      : null;
  const quota = assessment?.quota ?? null;
  const nextStep = resolveProviderRemediation({ source, assessment, t });
  return (
    <section data-grid-inspector="slot" data-inspector-key={slot.slotId}>
      <div className="syn-grid-k">{t("Role · {access}", { access: slot.access })}</div>
      <h2 className="syn-grid-plate-title">
        {slot.label}
        {slot.count > 1 ? <span className="syn-grid-minor">×{slot.count}</span> : null}
      </h2>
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
      <ProviderRoutes entry={entry} source={source} quota={quota} onOpenTab={onOpenTab} />
    </section>
  );
}

export function PlanSourceInspector({
  source,
  entry,
  providers,
  plan,
  workload,
  now,
  applicableModels,
  onOpenTab,
}: {
  readonly source: GridSource;
  readonly entry: MeshEntry | null;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly plan: RosterPlan;
  readonly workload: GridWorkload;
  readonly now: number;
  readonly applicableModels: ReadonlyArray<string | undefined>;
  readonly onOpenTab: OpenSettingsTab;
}) {
  const t = useT("grid");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const slots = plan.slots.filter((slot) => slot.source.key === source.key);
  const load = sourceLoad(workload, source.key);
  const assessment =
    entry !== null
      ? assessProviderCapacity(entry, now, connectionState, { applicableModels })
      : null;
  const quota = assessment?.quota ?? null;
  const sameDriverCount =
    entry !== null
      ? providers.filter((provider) => provider.driver === entry.provider.driver).length
      : 0;
  const nextStep = resolveProviderRemediation({ source, assessment, t });
  return (
    <section
      data-grid-inspector="plan-source"
      data-inspector-key={source.key}
      data-provider-instance={source.instanceId ?? undefined}
      data-provider-driver={entry?.provider.driver ?? undefined}
    >
      <div className="syn-grid-k" style={{ color: source.colorVar }}>
        {entry?.provider.driver === "deepseek"
          ? t("API account")
          : entry !== null
            ? t("Quota remaining")
            : t("Target")}
      </div>
      <h2 className="syn-grid-plate-title">
        {source.label}
        {source.instanceId !== null && source.instanceId !== source.label ? (
          <span className="syn-grid-minor">{source.instanceId}</span>
        ) : null}
      </h2>
      {entry !== null ? (
        <>
          <div className="flex flex-wrap gap-1.5">
            <Pill tone={HEALTH_PILL[entry.health].tone}>{t(HEALTH_PILL[entry.health].label)}</Pill>
            {assessment?.isApplicableExhausted ? (
              <Pill tone="warn">{t("Allowance exhausted")}</Pill>
            ) : null}
            {assessment?.freshness === "disconnected" || assessment?.freshness === "aged" ? (
              <Pill tone="warn">{t("Stale reading")}</Pill>
            ) : null}
            {assessment?.hasRefreshFailure ? <Pill tone="fail">{t("Refresh failed")}</Pill> : null}
          </div>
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
          {(entry.provider.unavailableReason ?? entry.provider.message) ? (
            <p className="syn-grid-fine">
              {entry.provider.unavailableReason ?? entry.provider.message}
            </p>
          ) : null}
          <QuotaReadoutBlock source={source} now={now} applicableModels={applicableModels} />
          {entry.refreshError !== null ? (
            <p className="syn-mesh-refresh-error" data-model-refresh-error="">
              {t("Model refresh failed: {reason}", { reason: entry.refreshError })}
            </p>
          ) : null}
        </>
      ) : null}
      <NextStepNote step={nextStep} />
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
      <div className="syn-grid-k">{t("Planned roles")}</div>
      {slots.length === 0 ? (
        <p className="syn-grid-fine">{t("This roster plans no seats here.")}</p>
      ) : (
        <ul className="syn-grid-work">
          {slots.map((slot) => (
            <li key={slot.slotId}>
              <span className="syn-grid-work-title">
                <span className="truncate">{slot.label}</span>
                <span className="syn-grid-minor">
                  {slot.access} · {slot.modelLabel}
                </span>
              </span>
              <span className="syn-grid-count">
                {countLabel(t, slot.count, "{count} seat", "{count} seats")}
              </span>
            </li>
          ))}
        </ul>
      )}
      <ProviderRoutes entry={entry} source={source} quota={quota} onOpenTab={onOpenTab} />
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
  if (plan === null) return null;
  const labelOf = (key: string) =>
    sources.find((source) => source.key === key)?.label ?? sourceFromKey(key, providers).label;
  return (
    <div className="syn-grid-readiness" data-grid-rosterbox="preview">
      <h3
        data-tone={checks.length > 0 ? "warn" : "ok"}
        data-readiness={checks.length > 0 ? "check" : "ready"}
      >
        {checks.length > 0
          ? countLabel(t, checks.length, "Check {count} item", "Check {count} items")
          : t("Ready for a draft")}
      </h3>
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
