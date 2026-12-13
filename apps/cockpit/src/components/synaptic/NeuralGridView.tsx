import {
  formatQuotaWindowLabel,
  formatDashboardMoney,
  balanceSummary,
} from "../../state/quotaDisplay.ts";
import { BalanceMark } from "./BalanceMark.tsx";
import { HudSelect } from "../HudSelect.tsx";
import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { ArrowUpRight, Columns2, Plus, SlidersHorizontal } from "lucide-react";
import {
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type ReactNode,
  type RefObject,
  Suspense,
  useMemo,
  useState,
} from "react";

import { type Translator, useT } from "../../i18n/index.ts";
import "../../styles/cyber-hud.css";
import "../../styles/synaptic-grid.css";
import { type SettingsModalTab, useCockpitStore } from "../../state/cockpitStore.ts";
import { selectConstellationProjects } from "../../state/constellationSelectors.ts";
import type { FleetTask } from "../../state/fleetIndex.ts";
import { resolveProviderIdentityKey } from "../../state/providerOptions.ts";
import { PanelErrorBoundary, retryableLazy } from "../PanelErrorBoundary.tsx";
import { ProviderIcon } from "../ProviderIcons.tsx";
import { CONNECTION_META, GridDiagnostics } from "./NeuralGridDiagnostics.tsx";
import {
  buildMeshEntries,
  FAILOVER_MODE_LABEL,
  type GridRoute,
  GridRoutes,
  handlePortKeyDown,
  HEALTH_PILL,
  isFailoverLinked,
  type MeshEntry,
  openThread,
  Pill,
  QuotaDial,
  QuotaScale,
  usePortFocusKeeper,
} from "./NeuralGridParts.tsx";
import {
  draftReadiness,
  previewRosters,
  RosterArchitectPanel,
  type StartDraft,
  useRosterWorkbench,
} from "./NeuralGridRoster.tsx";
import { useQuotaProviders, useQuotaClock } from "./useQuotaProviders.ts";
import { SynapticOctopusMark } from "./SynapticOctopusMark.tsx";
import {
  buildDestRows,
  type DestRow,
  emptyPinnedRows,
  liveEngagedKeys,
  MAX_VISIBLE_ENDPOINTS,
  partitionSources,
  pinRows,
  planSourceOrder,
  routesCollapsed,
  type Socket,
  socketsFor,
} from "./gridLayout.ts";
import {
  dedupeWarnings,
  diffPlans,
  formatAge,
  type GridConsumer,
  type GridSource,
  type GridWorkload,
  instanceSourceKey,
  missingSourceKey,
  planRoster,
  type PlannedSlot,
  readQuota,
  type RosterPlan,
  selectGridWorkload,
  sourceFromKey,
  sourceLoad,
} from "./gridWorkload.ts";

const LimitedThreadStrip = retryableLazy(() =>
  import("../LimitedThreadStrip.tsx").then((mod) => ({ default: mod.LimitedThreadStrip })),
);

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

type OpenSettingsTab = (tab: SettingsModalTab) => void;
type Mode = "live" | "preview";
type Selection =
  | { readonly kind: "source"; readonly key: string }
  | { readonly kind: "consumer"; readonly id: string }
  | { readonly kind: "project"; readonly id: string }
  | { readonly kind: "slot"; readonly id: string };

const countLabel = (t: Translator, count: number, oneKey: string, manyKey: string) =>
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

function Port({
  colorVar,
  pressed,
  lit,
  dim,
  variant,
  portKey,
  socket,
  onSelect,
  data,
  label,
  children,
}: {
  readonly colorVar: string;
  readonly pressed: boolean;
  readonly lit: boolean;
  readonly dim: boolean;
  readonly variant: "row" | "tile";
  readonly portKey: string;
  /** Route-facing socket; standby tiles have none. */
  readonly socket: Socket | null;
  readonly onSelect: () => void;
  readonly data: Readonly<Record<`data-${string}`, string | number | undefined>>;
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="syn-grid-port"
      data-port=""
      data-port-key={portKey}
      data-variant={variant}
      data-lit={lit ? "" : undefined}
      data-dim={dim ? "" : undefined}
      aria-pressed={pressed}
      aria-label={label}
      style={{ "--grid-port-color": colorVar } as CSSProperties}
      onClick={onSelect}
      onKeyDown={handlePortKeyDown}
      {...data}
    >
      {children}
      {socket !== null ? (
        <span
          className="syn-grid-socket"
          data-socket={socket.state}
          data-socket-hot={socket.hot ? "" : undefined}
          aria-hidden="true"
        />
      ) : null}
    </button>
  );
}

function SourceGlyph({ source }: { readonly source: GridSource }) {
  return (
    <span className="syn-grid-glyph" data-glyph={source.kind} aria-hidden="true">
      {source.kind === "inherited" ? "↺" : source.kind === "missing" ? "!" : "?"}
    </span>
  );
}

function ProviderName({ source }: { readonly source: GridSource }) {
  const provider = source.provider;
  return (
    <strong className="syn-grid-port-name">
      {provider !== null ? (
        <ProviderIcon
          provider={resolveProviderIdentityKey(provider.driver, provider.instanceId)}
          providerName={source.label}
          size={13}
        />
      ) : null}
      <span className="truncate">{source.label}</span>
    </strong>
  );
}

/** Shows the instance id when the display name hides it or several instances share a driver. */
function instanceCaption(
  provider: WireProviderStatus,
  providers: ReadonlyArray<WireProviderStatus>,
): string | null {
  const shared = providers.filter((entry) => entry.driver === provider.driver).length > 1;
  const named =
    provider.displayName &&
    provider.displayName.toLowerCase() !== provider.instanceId.toLowerCase();
  if (provider.driver === provider.instanceId) return shared ? provider.instanceId : null;
  return shared || named ? `${provider.instanceId} · ${provider.driver}` : null;
}

function quotaCaption(provider: WireProviderStatus | null, t: Translator): string {
  if (provider?.dashboardBalance) return balanceSummary(provider.dashboardBalance, t);
  if (provider?.driver === "deepseek") return t("Balance unavailable");
  const quota = readQuota(provider);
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

function Heading({ label, count }: { readonly label: string; readonly count?: string }) {
  return (
    <>
      <span>{label}</span>
      {count !== undefined ? <span className="syn-grid-heading-count">{count}</span> : null}
    </>
  );
}

function GridNetwork({
  label,
  sourceHeading,
  routeHeading,
  destHeading,
  rows,
  dests,
  standby,
  standbyHeading,
  routes,
  collapsed,
  idle,
  sourceEmpty,
  data,
  rootRef,
  onFocus,
  onBlur,
}: {
  readonly label: string;
  readonly sourceHeading: ReactNode;
  readonly routeHeading: ReactNode;
  readonly destHeading: ReactNode;
  readonly rows: ReadonlyArray<ReactNode>;
  readonly dests: ReadonlyArray<ReactNode>;
  readonly standby: ReadonlyArray<ReactNode>;
  readonly standbyHeading: { readonly label: string; readonly count: string };
  readonly routes: ReadonlyArray<GridRoute>;
  readonly collapsed: boolean;
  /** Replaces the routed columns when nothing is routed at all. */
  readonly idle: ReactNode;
  readonly sourceEmpty: ReactNode;
  readonly data: Readonly<Record<`data-${string}`, string>>;
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly onFocus: (event: ReactFocusEvent<HTMLElement>) => void;
  readonly onBlur: (event: ReactFocusEvent<HTMLElement>) => void;
}) {
  const t = useT("grid");
  const rowCount = Math.max(rows.length, dests.length, 1);
  return (
    <div
      ref={rootRef}
      className="syn-grid-network"
      role="group"
      aria-label={label}
      onFocus={onFocus}
      onBlur={onBlur}
      {...data}
    >
      {idle ?? (
        <>
          <div className="syn-grid-col">
            <div className="syn-grid-heading">{sourceHeading}</div>
            <div className="syn-grid-ports" data-port-column="source">
              {rows.length === 0 ? sourceEmpty : rows}
            </div>
          </div>
          <div className="syn-grid-wire">
            <div className="syn-grid-heading syn-grid-heading-centre">{routeHeading}</div>
            <GridRoutes rows={rowCount} routes={routes} collapsed={collapsed} />
          </div>
          <div className="syn-grid-col">
            <div className="syn-grid-heading">{destHeading}</div>
            <div className="syn-grid-ports" data-port-column="dest">
              {dests.length === 0 ? (
                <div className="syn-grid-ports-empty">{t("Nothing connected")}</div>
              ) : (
                dests
              )}
            </div>
          </div>
        </>
      )}
      {standby.length > 0 ? (
        <div
          className="syn-grid-standby"
          role="group"
          aria-label={standbyHeading.label}
          data-grid-standby=""
        >
          <div className="syn-grid-heading">
            <Heading label={standbyHeading.label} count={standbyHeading.count} />
          </div>
          <div className="syn-grid-rack" data-port-column="standby">
            {standby}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function edgeCount(edge: GridWorkload["edges"][number]): number {
  return edge.active + edge.paused + (edge.root ? 1 : 0);
}

function consumerShare(
  workload: GridWorkload,
  consumer: GridConsumer,
  sourceKey: string,
): { readonly seats: number; readonly root: boolean } | null {
  const edge = workload.edges.find(
    (entry) => entry.consumerId === consumer.threadId && entry.sourceKey === sourceKey,
  );
  return edge === undefined ? null : { seats: edge.active + edge.paused, root: edge.root };
}

function shareLabel(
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

function consumerStatus(consumer: GridConsumer, t: Translator): string {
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

function QuotaReadoutBlock({ source }: { readonly source: GridSource }) {
  const t = useT("grid");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const quota = readQuota(source.provider);
  const account = source.provider?.dashboardBalance;
  const cash = source.provider?.driver === "deepseek";
  const checkedAt = cash ? (account?.checkedAt ?? null) : quota.checkedAt;
  const dashboard = cash || quota.source === "dashboard";
  const now = useQuotaClock(
    checkedAt,
    quota.windows.some((w) => w.resetsAt !== null),
  );
  const age = formatAge(checkedAt, now);
  const stale = connectionState !== "connected";
  return (
    <div
      className="syn-grid-quota"
      data-quota-state={cash ? "account" : quota.state}
      data-quota-source={dashboard ? "dashboard" : "provider"}
    >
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
                : t("Unavailable")}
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
              ? t("Quota refresh failed. No window to show.")
              : quota.state === "unsupported"
                ? t("This CLI does not report quota windows.")
                : t("Quota unreported. Check the provider before adding seats.")}
        </p>
      ) : (
        quota.windows.map((window) => <QuotaScale key={window.id} window={window} now={now} />)
      )}
      {checkedAt !== null ? (
        <span className="syn-grid-fine" data-quota-freshness={stale ? "stale" : "live"}>
          {stale
            ? t("Last known value · connection {state}", {
                state: t(CONNECTION_META[connectionState].label).toLowerCase(),
              })
            : t("Checked {age} · {source}", {
                age: age ?? t("at an unknown time"),
                source: dashboard ? "Caelestia" : t("provider report"),
              })}
          {stale && dashboard ? " · Caelestia" : ""}
          {account?.lastProbeFailed || quota.lastProbeFailed
            ? ` · ${t("latest refresh failed")}`
            : ""}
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

function SourceInspector({
  source,
  entry,
  workload,
  onOpenBeside,
  onSelectConsumer,
  onOpenTab,
}: {
  readonly source: GridSource;
  readonly entry: MeshEntry | null;
  readonly workload: GridWorkload;
  readonly onOpenBeside: ((threadId: string) => void) | undefined;
  readonly onSelectConsumer: (threadId: string) => void;
  readonly onOpenTab: OpenSettingsTab;
}) {
  const t = useT("grid");
  const load = sourceLoad(workload, source.key);
  const affected = workload.consumers.filter((consumer) =>
    workload.edges.some(
      (edge) => edge.consumerId === consumer.threadId && edge.sourceKey === source.key,
    ),
  );
  return (
    <section data-grid-inspector="source" data-inspector-key={source.key}>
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
            {load.limitedRoots > 0 ? (
              <Pill tone="warn">
                {countLabel(t, load.limitedRoots, "{count} limited root", "{count} limited roots")}
              </Pill>
            ) : null}
          </div>
          <QuotaReadoutBlock source={source} />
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
      {source.kind === "instance" ? (
        <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("providers")}>
          <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
          {t("Provider settings")}
        </button>
      ) : null}
    </section>
  );
}

function ConsumerInspector({
  consumer,
  workload,
  sources,
  onOpenBeside,
  onSelectSource,
}: {
  readonly consumer: GridConsumer;
  readonly workload: GridWorkload;
  readonly sources: ReadonlyArray<GridSource>;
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
        <p className="syn-grid-fine" data-unresolved-owner="">
          {t(
            "Reported by a thread whose root is not loaded. It is not attached to a guessed root.",
          )}
        </p>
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

function ProjectInspector({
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

type IndexSort = "pending" | "seats" | "title" | "project";

function ConsumerIndex({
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

function SlotInspector({
  slot,
  plan,
  source,
}: {
  readonly slot: PlannedSlot;
  readonly plan: RosterPlan;
  readonly source: GridSource;
}) {
  const t = useT("grid");
  const warnings = plan.warnings.filter((warning) => warning.slotId === slot.slotId);
  const last = slot.firstPosition + slot.count - 1;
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
      {warnings.length > 0 ? (
        <ul className="syn-grid-warnings">
          {warnings.map((warning) => (
            <li key={warning.message} data-level={warning.level}>
              {warning.message}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function PlanSourceInspector({
  source,
  entry,
  plan,
  workload,
}: {
  readonly source: GridSource;
  readonly entry: MeshEntry | null;
  readonly plan: RosterPlan;
  readonly workload: GridWorkload;
}) {
  const t = useT("grid");
  const slots = plan.slots.filter((slot) => slot.source.key === source.key);
  const load = sourceLoad(workload, source.key);
  return (
    <section data-grid-inspector="plan-source" data-inspector-key={source.key}>
      <div className="syn-grid-k" style={{ color: source.colorVar }}>
        {entry?.provider.driver === "deepseek"
          ? t("API account")
          : entry !== null
            ? t("Quota remaining")
            : t("Target")}
      </div>
      <h2 className="syn-grid-plate-title">{source.label}</h2>
      {entry !== null ? <QuotaReadoutBlock source={source} /> : null}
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
                <span className="syn-grid-minor">{slot.access}</span>
              </span>
              <span className="syn-grid-count">
                {countLabel(t, slot.count, "{count} seat", "{count} seats")}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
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
  const [scope, setScope] = useState<string | null>(projectFilterId);
  // The shared filter Grid last adopted; a scope that differs from it is the operator's own pick.
  const [syncedFilter, setSyncedFilter] = useState<string | null>(projectFilterId);
  const [revealKey, setRevealKey] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("live");
  const [liveSelection, setLiveSelection] = useState<Selection | null>(null);
  const [planSelection, setPlanSelection] = useState<Selection | null>(null);
  const focusKeeper = usePortFocusKeeper();
  const request = providerRequest ?? initialProviderId ?? null;
  const requestedId = providerRequest?.id ?? initialProviderId ?? null;
  const requestedKey = requestedId
    ? providers.some((provider) => provider.instanceId === requestedId)
      ? instanceSourceKey(requestedId)
      : missingSourceKey(requestedId)
    : null;
  const [seenInitialProvider, setSeenInitialProvider] = useState(request);
  const freshRequest = request !== seenInitialProvider;
  const filterMoved = projectFilterId !== syncedFilter;
  if (freshRequest) {
    // A new hand-off target replaces the operator's pick, like arriving fresh.
    setSeenInitialProvider(request);
    setLiveSelection(null);
    setMode("live");
    if (request !== null && !filterMoved) setRevealKey(requestedKey);
  }
  if (filterMoved) {
    // Kept mounted across lenses: follow a filter changed elsewhere unless the operator chose a
    // Grid scope since, and a fresh hand-off always arrives in the filter it was made from.
    setSyncedFilter(projectFilterId);
    if (freshRequest || scope === syncedFilter) {
      setScope(projectFilterId);
      setLiveSelection(null);
    }
  }
  const projects = useMemo(() => selectConstellationProjects({ shell }), [shell]);
  // An archived or removed project falls back to all projects everywhere, rosters included.
  const scopedProject = projects.find((project) => project.id === scope) ?? null;
  const workbench = useRosterWorkbench(scopedProject?.id ?? null);
  const changeScope = (next: string | null) => {
    setScope(next);
    setLiveSelection(null);
  };

  const openTab: OpenSettingsTab = (tab) => {
    if (onOpenSettingsTab !== undefined) onOpenSettingsTab(tab);
    else openSettingsModal(tab);
  };
  const entries = useMemo(
    () => buildMeshEntries(providers, settings, modelRefreshErrors),
    [providers, settings, modelRefreshErrors],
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
    () => (shownRoster === null ? null : planRoster(shownRoster, providers, t)),
    [shownRoster, providers, t],
  );
  const savedPlan = useMemo(
    () => (savedRoster === null ? null : planRoster(savedRoster, providers, t)),
    [savedRoster, providers, t],
  );
  const changes =
    plan !== null && savedPlan !== null && draftRoster !== null ? diffPlans(savedPlan, plan) : [];

  const entryByKey = new Map(
    entries.map((entry) => [instanceSourceKey(entry.provider.instanceId), entry]),
  );
  const planOrder = planSourceOrder(plan);
  const extraKeys =
    mode === "live" ? workload.extraSourceKeys : planOrder.filter((key) => !entryByKey.has(key));
  const sources: ReadonlyArray<GridSource> = [
    ...entries.map((entry) =>
      sourceFromKey(instanceSourceKey(entry.provider.instanceId), providers),
    ),
    ...extraKeys.map((key) => sourceFromKey(key, providers)),
  ];
  const sourceByKey = new Map(sources.map((source) => [source.key, source]));

  // Routed rows: sources with live load (kept while the scope stays busy) or with planned seats.
  const engagedLive = useMemo(() => liveEngagedKeys(workload), [workload]);
  const scopeKey = scopedProject?.id ?? "";
  const [pinned, setPinned] = useState(() => emptyPinnedRows(scopeKey));
  const nextPinned = pinRows(pinned, scopeKey, engagedLive);
  if (nextPinned !== pinned) setPinned(nextPinned);
  const { rows: rowSources, standby: standbySources } =
    mode === "live"
      ? partitionSources(sources, nextPinned.keys)
      : partitionSources(sources, new Set(planOrder), planOrder);
  const rowIndex = new Map(rowSources.map((source, index) => [source.key, index]));
  const failoverMode = settings?.quotaFailoverMode ?? "manual";
  const conduitTitle = t("{mode} · hand off on HTTP 429 quota exhaustion", {
    mode: t(FAILOVER_MODE_LABEL[failoverMode]),
  });

  const { rows: destRows, aggregated } = buildDestRows(workload.consumers);
  const destIndexOfConsumer = new Map<string, number>();
  destRows.forEach((row, index) => {
    for (const consumer of row.consumers) destIndexOfConsumer.set(consumer.threadId, index);
  });
  const isValidLive = (selection: Selection | null): selection is Selection =>
    selection !== null &&
    ((selection.kind === "source" && sourceByKey.has(selection.key)) ||
      (selection.kind === "consumer" && destIndexOfConsumer.has(selection.id)) ||
      (selection.kind === "project" && destRows.some((row) => row.key === selection.id)));
  if (revealKey !== null) {
    // A manual scope stays unless it hides the handed-off source; then the shared filter wins.
    setRevealKey(null);
    if (!sourceByKey.has(revealKey) && scope !== projectFilterId) setScope(projectFilterId);
  }
  // A pinned row can settle while others still work; tracing it would ghost every live route.
  const firstEngagedRow = rowSources.find((source) => engagedLive.has(source.key));
  const defaultLive: Selection | null =
    requestedKey !== null && sourceByKey.has(requestedKey)
      ? { kind: "source", key: requestedKey }
      : sources.length > 0
        ? { kind: "source", key: (firstEngagedRow ?? rowSources[0] ?? sources[0]!).key }
        : null;
  if (liveSelection !== null && !isValidLive(liveSelection)) {
    // A vanished pick is dropped, not parked: it must not resurrect later with a recovery action.
    setLiveSelection(null);
  }
  const live = isValidLive(liveSelection) ? liveSelection : defaultLive;

  const slotIndex = new Map((plan?.slots ?? []).map((slot, index) => [slot.slotId, index]));
  const isValidPlan = (selection: Selection | null): selection is Selection =>
    selection !== null &&
    ((selection.kind === "source" && sourceByKey.has(selection.key)) ||
      (selection.kind === "slot" && slotIndex.has(selection.id)));
  const firstPlanned = plan?.slots[0];
  const defaultPlan: Selection | null =
    firstPlanned !== undefined && sourceByKey.has(firstPlanned.source.key)
      ? { kind: "source", key: firstPlanned.source.key }
      : null;
  if (planSelection !== null && !isValidPlan(planSelection)) setPlanSelection(null);
  const planned = isValidPlan(planSelection) ? planSelection : defaultPlan;

  const selection = mode === "live" ? live : planned;
  // Only an operator's own pick dims unrelated endpoints; the arrival default never does.
  const explicitSelection =
    mode === "live" ? isValidLive(liveSelection) : isValidPlan(planSelection);
  const select = (next: Selection) =>
    mode === "live" ? setLiveSelection(next) : setPlanSelection(next);

  let routes: ReadonlyArray<GridRoute>;
  if (mode === "live") {
    const merged = new Map<string, GridRoute>();
    for (const edge of workload.edges) {
      const from = rowIndex.get(edge.sourceKey);
      const to = destIndexOfConsumer.get(edge.consumerId);
      if (from === undefined || to === undefined) continue;
      const row = destRows[to]!;
      const id = `${edge.sourceKey}>${row.key}`;
      const memberHot =
        live !== null &&
        ((live.kind === "source" && live.key === edge.sourceKey) ||
          (live.kind === "consumer" && live.id === edge.consumerId) ||
          (live.kind === "project" && live.id === row.key));
      const previous = merged.get(id);
      const limited = edge.limited || previous?.state === "limited";
      merged.set(id, {
        id,
        from,
        to,
        count: (previous?.count ?? 0) + edgeCount(edge),
        colorVar: limited ? "var(--status-needs-you)" : rowSources[from]!.colorVar,
        hot: (previous?.hot ?? false) || memberHot,
        planned: false,
        state: limited
          ? "limited"
          : edge.active === 0 &&
              !edge.root &&
              (previous === undefined || previous.state === "paused")
            ? "paused"
            : undefined,
      });
    }
    routes = [...merged.values()];
  } else {
    routes = (plan?.slots ?? []).flatMap((slot, to) => {
      const from = rowIndex.get(slot.source.key);
      if (from === undefined || slot.count === 0) return [];
      return [
        {
          id: `${slot.source.key}>${slot.slotId}`,
          from,
          to,
          count: slot.count,
          colorVar: rowSources[from]!.colorVar,
          hot:
            planned !== null &&
            ((planned.kind === "source" && planned.key === slot.source.key) ||
              (planned.kind === "slot" && planned.id === slot.slotId)),
          planned: true,
          state: slot.source.attribution === "inferred" ? ("inferred" as const) : undefined,
        },
      ];
    });
  }
  const destCount = mode === "live" ? destRows.length : (plan?.slots.length ?? 0);
  const collapsed = routesCollapsed(rowSources.length, destCount);
  const hotRoutes = routes.filter((route) => route.hot);
  const litSources = new Set(hotRoutes.map((route) => route.from));
  const litDests = new Set(hotRoutes.map((route) => route.to));
  const tracing = explicitSelection && hotRoutes.length > 0;
  const sourceSockets = socketsFor(routes, "from", rowSources.length);
  const destSockets = socketsFor(routes, "to", destCount);

  const linkedAfter = (list: ReadonlyArray<GridSource>) =>
    new Set(
      list.flatMap((source, index) => {
        const entry = entryByKey.get(source.key);
        const next = list[index + 1];
        const nextEntry = next === undefined ? undefined : entryByKey.get(next.key);
        return entry !== undefined &&
          nextEntry !== undefined &&
          isFailoverLinked(entry, nextEntry, failoverMode)
          ? [source.key]
          : [];
      }),
    );
  const linkedRows = mode === "live" ? linkedAfter(rowSources) : new Set<string>();
  const linkedStandby = mode === "live" ? linkedAfter(standbySources) : new Set<string>();

  const renderSource = (source: GridSource, index: number, variant: "row" | "tile") => {
    const entry = entryByKey.get(source.key) ?? null;
    const pressed = selection?.kind === "source" && selection.key === source.key;
    const lit = variant === "row" && !pressed && litSources.has(index);
    const load = sourceLoad(workload, source.key);
    const plannedCount = plan?.bySource.get(source.key) ?? 0;
    const before = savedPlan?.bySource.get(source.key) ?? 0;
    const linked = (variant === "row" ? linkedRows : linkedStandby).has(source.key);
    const caption = entry !== null ? instanceCaption(entry.provider, providers) : null;
    const loadText =
      [
        load.roots > 0 ? countLabel(t, load.roots, "{count} root", "{count} roots") : null,
        load.activeSeats > 0
          ? countLabel(t, load.activeSeats, "{count} seat", "{count} seats")
          : null,
        load.pausedSeats > 0 ? t("{count} paused", { count: load.pausedSeats }) : null,
        load.pending > 0 ? t("{count} pending", { count: load.pending }) : null,
        load.limitedRoots > 0 ? t("{count} limited", { count: load.limitedRoots }) : null,
      ]
        .filter((part) => part !== null)
        .join(" · ") || t("Idle");
    return (
      <Port
        key={source.key}
        portKey={source.key}
        variant={variant}
        colorVar={source.colorVar}
        pressed={pressed}
        lit={lit}
        dim={tracing && !pressed && !lit}
        socket={variant === "row" ? (sourceSockets[index] ?? null) : null}
        label={t("{source}, {status}, {load}", {
          source: source.label,
          status:
            entry !== null
              ? quotaCaption(entry.provider, t)
              : source.kind === "missing"
                ? t("not configured")
                : t("attribution unknown"),
          load:
            mode === "live"
              ? loadText
              : countLabel(t, plannedCount, "{count} planned seat", "{count} planned seats"),
        })}
        onSelect={() => select({ kind: "source", key: source.key })}
        data={{
          "data-provider-card": source.instanceId ?? source.key,
          "data-source-kind": source.kind,
          "data-health": entry?.health,
        }}
      >
        {entry?.provider.driver === "deepseek" ? (
          <BalanceMark available={!!entry.provider.dashboardBalance} />
        ) : entry !== null ? (
          <QuotaDial entry={entry} />
        ) : (
          <SourceGlyph source={source} />
        )}
        <span className="syn-grid-port-text">
          <ProviderName source={source} />
          {caption !== null ? <span className="syn-grid-minor">{caption}</span> : null}
          <span
            className="syn-grid-minor"
            data-quota-caption=""
            data-balance-caption={entry?.provider.dashboardBalance ? "" : undefined}
          >
            {entry !== null
              ? entry.health === "ok"
                ? quotaCaption(entry.provider, t)
                : `${t(HEALTH_PILL[entry.health].label)} · ${quotaCaption(entry.provider, t)}`
              : source.kind === "missing"
                ? t("Not configured")
                : source.kind === "inherited"
                  ? t("Thread default")
                  : t("Attribution unknown")}
          </span>
          {mode === "live" ? (
            <span
              className="syn-grid-minor syn-grid-load"
              data-live-count={load.activeSeats + load.pausedSeats}
            >
              {loadText}
            </span>
          ) : (
            <span className="syn-grid-minor syn-grid-load" data-planned-count={plannedCount}>
              {plannedCount > 0
                ? countLabel(t, plannedCount, "{count} planned seat", "{count} planned seats")
                : t("Not in plan")}
              {draftRoster !== null && savedPlan !== null && before !== plannedCount
                ? ` · ${t("was {count}", { count: before })}`
                : ""}
            </span>
          )}
        </span>
        {linked ? (
          <span className="syn-grid-conduit" data-failover-conduit="" title={conduitTitle}>
            {variant === "row" ? "↓" : "→"} {t("on 429")}
          </span>
        ) : null}
        {entry?.refreshError ? (
          <span
            className="syn-grid-flag"
            data-tone="fail"
            title={t("Model refresh failed: {reason}", { reason: entry.refreshError })}
          >
            {t("refresh failed")}
          </span>
        ) : null}
      </Port>
    );
  };
  const sourcePorts = rowSources.map((source, index) => renderSource(source, index, "row"));
  const standbyPorts = standbySources.map((source, index) => renderSource(source, index, "tile"));

  const selectedSourceKey = selection?.kind === "source" ? selection.key : null;
  const destPorts =
    mode === "live"
      ? destRows.map((row, index) => {
          const pressed =
            (selection?.kind === "consumer" &&
              row.kind === "consumer" &&
              selection.id === row.key) ||
            (selection?.kind === "project" && selection.id === row.key);
          const lit = !pressed && litDests.has(index);
          const consumer = row.consumers[0]!;
          const share =
            selectedSourceKey !== null && row.kind === "consumer"
              ? consumerShare(workload, consumer, selectedSourceKey)
              : null;
          const total = row.consumers.reduce((sum, member) => sum + member.seats.length, 0);
          const limited = row.consumers.some((member) => member.limited);
          const rowSubtitle =
            row.kind === "project"
              ? countLabel(t, row.consumers.length, "{count} thread", "{count} threads")
              : row.subtitle;
          return (
            <Port
              key={row.key}
              portKey={`${row.kind}:${row.key}`}
              variant="row"
              colorVar={limited ? "var(--status-needs-you)" : "var(--syn-cyan)"}
              pressed={pressed}
              lit={lit}
              dim={tracing && !pressed && !lit}
              socket={destSockets[index] ?? null}
              label={`${row.title}, ${rowSubtitle}`}
              onSelect={() =>
                select(
                  row.kind === "consumer"
                    ? { kind: "consumer", id: row.key }
                    : { kind: "project", id: row.key },
                )
              }
              data={{
                [row.kind === "consumer" ? "data-grid-consumer" : "data-grid-project"]: row.key,
                "data-limited": limited ? "" : undefined,
              }}
            >
              <span className="syn-grid-port-text">
                <strong className="syn-grid-port-name">
                  <span className="truncate">{row.title}</span>
                </strong>
                <span className="syn-grid-minor">{rowSubtitle}</span>
                <span className="syn-grid-minor">
                  {row.kind === "consumer" ? consumerStatus(consumer, t) || t("Idle") : null}
                  {limited ? (
                    <span className="syn-grid-flag" data-tone="warn">
                      {t("limited")}
                    </span>
                  ) : null}
                </span>
              </span>
              <span
                className="syn-grid-load-count"
                data-share={share !== null ? shareLabel(share, consumer, t) : undefined}
              >
                {share !== null
                  ? shareLabel(share, consumer, t)
                  : countLabel(t, total, "{count} seat", "{count} seats")}
              </span>
            </Port>
          );
        })
      : (plan?.slots ?? []).map((slot, index) => {
          const pressed = selection?.kind === "slot" && selection.id === slot.slotId;
          const lit = !pressed && litDests.has(index);
          const source =
            sourceByKey.get(slot.source.key) ?? sourceFromKey(slot.source.key, providers);
          const warns = plan!.warnings.filter(
            (warning) => warning.slotId === slot.slotId && warning.level === "check",
          );
          return (
            <Port
              key={slot.slotId}
              portKey={`slot:${slot.slotId}`}
              variant="row"
              colorVar={source.colorVar}
              pressed={pressed}
              lit={lit}
              dim={tracing && !pressed && !lit}
              socket={destSockets[index] ?? null}
              label={`${slot.label}, ${slot.access}, ${countLabel(t, slot.count, "{count} seat", "{count} seats")}`}
              onSelect={() => select({ kind: "slot", id: slot.slotId })}
              data={{ "data-roster-seat-card": slot.slotId }}
            >
              <span className="syn-grid-port-text">
                <strong className="syn-grid-port-name">
                  <span className="truncate">{slot.label}</span>
                </strong>
                <span className="syn-grid-minor syn-grid-access">
                  {slot.access} ·{" "}
                  {slot.isolation === "worktree"
                    ? t("Worktree")
                    : slot.isolation === "shared"
                      ? t("Shared checkout")
                      : t("Default isolation")}
                </span>
                <span className="syn-grid-minor">
                  {source.label} · {slot.modelLabel}
                  {warns.length > 0 ? (
                    <span className="syn-grid-flag" data-tone="warn">
                      {t("check")}
                    </span>
                  ) : null}
                </span>
              </span>
              <span className="syn-grid-load-count">{slot.count > 1 ? `×${slot.count}` : "1"}</span>
            </Port>
          );
        });

  let inspector: ReactNode = (
    <p className="syn-grid-fine">{t("Select a provider or destination.")}</p>
  );
  const selectSourceKey = (key: string) => select({ kind: "source", key });
  const selectConsumer = (threadId: string) => setLiveSelection({ kind: "consumer", id: threadId });
  if (mode === "live" && live !== null) {
    if (live.kind === "source") {
      const source = sourceByKey.get(live.key)!;
      inspector = (
        <SourceInspector
          source={source}
          entry={entryByKey.get(source.key) ?? null}
          workload={workload}
          onOpenBeside={onOpenBeside}
          onSelectConsumer={selectConsumer}
          onOpenTab={openTab}
        />
      );
    } else if (live.kind === "consumer") {
      const consumer = workload.consumers.find((entry) => entry.threadId === live.id)!;
      inspector = (
        <ConsumerInspector
          consumer={consumer}
          workload={workload}
          sources={sources}
          onOpenBeside={onOpenBeside}
          onSelectSource={selectSourceKey}
        />
      );
    } else if (live.kind === "project") {
      const row = destRows.find((entry) => entry.key === live.id)!;
      inspector = <ProjectInspector row={row} onSelectConsumer={selectConsumer} />;
    }
  } else if (mode === "preview" && plan !== null && planned !== null) {
    if (planned.kind === "slot") {
      const slot = plan.slots[slotIndex.get(planned.id)!]!;
      inspector = (
        <SlotInspector
          slot={slot}
          plan={plan}
          source={sourceByKey.get(slot.source.key) ?? sourceFromKey(slot.source.key, providers)}
        />
      );
    } else if (planned.kind === "source") {
      const source = sourceByKey.get(planned.key)!;
      inspector = (
        <PlanSourceInspector
          source={source}
          entry={entryByKey.get(source.key) ?? null}
          plan={plan}
          workload={workload}
        />
      );
    }
  }

  const shownWarnings = dedupeWarnings(plan?.warnings ?? []);
  const checks = shownWarnings.filter((warning) => warning.level === "check");
  const notes = shownWarnings.filter((warning) => warning.level === "note");
  const pad = (value: number) => String(value).padStart(2, "0");
  const configuredInUse = entries.filter((entry) =>
    engagedLive.has(instanceSourceKey(entry.provider.instanceId)),
  ).length;
  const unattributed = workload.extraSourceKeys.reduce((sum, key) => {
    const load = sourceLoad(workload, key);
    return sum + load.roots + load.activeSeats + load.pausedSeats;
  }, 0);
  const totals: ReadonlyArray<{
    readonly key: string;
    readonly value: string;
    readonly label: string;
    readonly attention?: boolean;
  }> =
    mode === "live"
      ? [
          { key: "roots", value: pad(workload.totals.roots), label: t("Roots") },
          { key: "seats", value: pad(workload.totals.activeSeats), label: t("Active seats") },
          ...(workload.totals.pausedSeats > 0
            ? [{ key: "paused", value: pad(workload.totals.pausedSeats), label: t("Paused") }]
            : []),
          ...(workload.totals.unreportedSeats > 0
            ? [
                {
                  key: "unreported",
                  value: pad(workload.totals.unreportedSeats),
                  label: t("Not loaded"),
                },
              ]
            : []),
          ...(unattributed > 0
            ? [
                {
                  key: "unattributed",
                  value: pad(unattributed),
                  label: t("Unattributed"),
                  attention: true,
                },
              ]
            : []),
          {
            key: "pending",
            value: pad(workload.totals.pending),
            label: t("Requests"),
            attention: workload.totals.pending > 0,
          },
          ...(workload.totals.limited > 0
            ? [
                {
                  key: "limited",
                  value: pad(workload.totals.limited),
                  label: t("Limited"),
                  attention: true,
                },
              ]
            : []),
          {
            key: "providers",
            value: `${pad(configuredInUse)}/${pad(entries.length)}`,
            label: t("Providers in use"),
          },
        ]
      : plan === null
        ? []
        : [
            { key: "seats", value: pad(plan.totalSeats), label: t("Seats") },
            {
              key: "first-wave",
              value: pad(plan.firstWave),
              label: plan.maxParallel === null ? t("Parallel") : t("First wave"),
            },
            { key: "later", value: pad(plan.later), label: t("Later") },
            { key: "providers", value: pad(planOrder.length), label: t("Providers") },
            {
              key: "checks",
              value: pad(checks.length),
              label: t("Checks"),
              attention: checks.length > 0,
            },
          ];
  const scopeLabel = scopedProject?.title ?? t("All projects");
  const selectedEntry = workbench.selected;
  const readiness = selectedEntry === null ? null : draftReadiness(workbench, selectedEntry);

  const idle =
    sources.length === 0 ? (
      <div data-provider-mesh-empty="" className="syn-grid-idle">
        <div className="syn-grid-idle-title">
          {connectionState === "connected"
            ? t("No provider CLIs reported")
            : t("Scanning local CLIs")}
        </div>
        <p className="syn-grid-fine">
          {connectionState === "connected"
            ? t("Install or enable a local CLI (Claude, Codex, Gemini, GLM) to light up the grid.")
            : t("Waiting for the local server to report provider health.")}
        </p>
        <button type="button" className="syn-grid-btn" onClick={() => openTab("providers")}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          {t("Add a provider")}
        </button>
      </div>
    ) : rowSources.length > 0 || destCount > 0 ? null : mode === "live" ? (
      <div className="syn-grid-idle" data-grid-idle="live">
        <div className="syn-grid-idle-title">
          {t("No live load in {scope}", { scope: scopeLabel })}
        </div>
        <p className="syn-grid-fine">
          {t("Routes light up here when a root or seat starts. Every provider stands by below.")}
        </p>
      </div>
    ) : (
      <div className="syn-grid-idle" data-grid-idle="preview">
        <div className="syn-grid-idle-title">
          {plan === null ? t("No roster selected") : t("This roster plans no seats")}
        </div>
        <p className="syn-grid-fine">
          {plan === null
            ? t("Pick or create a roster to see how its seats would route.")
            : t("Add a seat to route it to a provider.")}
        </p>
      </div>
    );

  return (
    <div
      data-synaptic-screen="grid"
      className="syn-topo-canvas syn-grid-root h-full overflow-y-auto"
    >
      <section className="syn-grid-frame" aria-label={t("Neural Grid")} data-grid-mode={mode}>
        <header className="syn-grid-bar">
          <SynapticOctopusMark className="h-7 w-7 shrink-0" />
          <span className="syn-grid-code">{t("Neural grid")}</span>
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
          <nav className="syn-grid-modes" aria-label={t("Grid mode")}>
            <button
              type="button"
              aria-pressed={mode === "live"}
              data-grid-mode-toggle="live"
              onClick={() => setMode("live")}
            >
              {t("Live load")}
            </button>
            <button
              type="button"
              aria-pressed={mode === "preview"}
              data-grid-mode-toggle="preview"
              onClick={() => setMode("preview")}
            >
              {t("Roster preview")}
              {mode === "live" && workbench.dirty ? (
                <>
                  <span className="syn-grid-mode-dot" aria-hidden="true" />
                  <span className="sr-only">{t(", unsaved roster edits")}</span>
                </>
              ) : null}
            </button>
          </nav>
        </header>
        <div
          className="syn-grid-layout"
          data-grid-rail={mode === "preview" ? "" : undefined}
          data-grid-editing={mode === "preview" && workbench.editing !== null ? "" : undefined}
        >
          {mode === "preview" ? (
            <div className="syn-grid-rail">
              <RosterArchitectPanel
                workbench={workbench}
                onOpenTab={openTab}
                onStartDraft={onStartDraft}
                readiness={
                  <PlanReadiness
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
          ) : null}
          <div className="syn-grid-main">
            <div className="syn-grid-head">
              <div className="min-w-0">
                <span className="syn-grid-k">
                  {mode === "live"
                    ? t("{scope} / Now", { scope: scopeLabel })
                    : t("{scope} / Roster preview", { scope: scopeLabel })}
                  {mode === "live" && connectionState !== "connected"
                    ? ` · ${t(CONNECTION_META[connectionState].label)}`
                    : ""}
                </span>
                <h1 className="syn-grid-title">
                  <span className="truncate">
                    {mode === "live"
                      ? t("Provider load")
                      : shownRoster?.name.trim() || t("No roster selected")}
                  </span>
                  {mode === "preview" && draftRoster !== null ? (
                    <span className="syn-grid-flag" data-tone="brand">
                      {t("draft")}
                    </span>
                  ) : null}
                </h1>
                {mode === "live" &&
                scopedProject !== null &&
                workload.totals.pendingElsewhere > 0 ? (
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
              <dl className="syn-grid-totals" data-grid-totals="">
                {totals.map((total) => (
                  <div
                    key={total.key}
                    data-grid-total={total.key}
                    data-attention={total.attention ? "" : undefined}
                  >
                    <dd className="tabular-nums">{total.value}</dd>
                    <dt>{total.label}</dt>
                  </div>
                ))}
              </dl>
            </div>
            <GridNetwork
              label={
                mode === "live"
                  ? t("Provider sources and live consumers")
                  : t("Planned roster distribution")
              }
              sourceHeading={
                <Heading
                  label={t("Providers")}
                  count={
                    mode === "live"
                      ? t("{count} routed", { count: rowSources.length })
                      : t("{count} in plan", { count: rowSources.length })
                  }
                />
              }
              routeHeading={
                mode === "live" ? (
                  <Heading label={t("Routes")} count={String(routes.length)} />
                ) : (
                  <Heading label={t("Planned seats")} count={String(plan?.totalSeats ?? 0)} />
                )
              }
              destHeading={
                mode === "live" ? (
                  <Heading
                    label={aggregated ? t("Projects") : t("Threads")}
                    count={String(destCount)}
                  />
                ) : (
                  <Heading label={t("Roles")} count={String(destCount)} />
                )
              }
              rows={sourcePorts}
              dests={destPorts}
              standby={standbyPorts}
              standbyHeading={
                mode === "live"
                  ? {
                      label: t("Standby"),
                      count: t("{count} idle", { count: standbySources.length }),
                    }
                  : { label: t("Not in this roster"), count: String(standbySources.length) }
              }
              routes={routes}
              collapsed={collapsed}
              idle={idle}
              sourceEmpty={
                <div className="syn-grid-ports-empty" data-grid-unattributed="">
                  {t("No provider attributed yet")}
                </div>
              }
              data={
                mode === "live"
                  ? { "data-provider-mesh": "" }
                  : { "data-roster-blueprint": shownRoster?.id ?? "" }
              }
              rootRef={focusKeeper.rootRef}
              onFocus={focusKeeper.onFocus}
              onBlur={focusKeeper.onBlur}
            />
            {mode === "live" && (aggregated || rowSources.length > MAX_VISIBLE_ENDPOINTS) ? (
              <ConsumerIndex
                consumers={workload.consumers}
                selectedId={live?.kind === "consumer" ? live.id : null}
                onSelect={selectConsumer}
              />
            ) : null}
          </div>
          <aside className="syn-grid-plate" aria-label={t("Inspector")}>
            {inspector}
          </aside>
        </div>
        {mode === "live" ? (
          <LiveRosterBox dirty={workbench.dirty} onPreview={() => setMode("preview")} />
        ) : null}
      </section>
      <GridDiagnostics entries={entries} onOpenTab={openTab} />
    </div>
  );
}

function LiveRosterBox({
  dirty,
  onPreview,
}: {
  readonly dirty: boolean;
  readonly onPreview: () => void;
}) {
  const t = useT("grid");
  return (
    <div className="syn-grid-rosterbox" data-grid-rosterbox="live">
      <div className="min-w-0">
        <h3>{dirty ? t("Unsaved roster edits") : t("Plan the next wave")}</h3>
        <p>
          {dirty
            ? t("Your local roster draft is kept. Return to the preview to save or discard it.")
            : t("See how a roster would distribute its seats before starting a draft.")}
        </p>
      </div>
      <button
        type="button"
        className="syn-grid-btn syn-grid-cta"
        data-tone="brand"
        onClick={onPreview}
      >
        {dirty ? t("Resume roster edits") : t("Preview roster")} ↗
      </button>
    </div>
  );
}

function PlanReadiness({
  plan,
  checks,
  notes,
  changes,
  sources,
  providers,
  readinessBlocked,
}: {
  readonly plan: RosterPlan | null;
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
          {[...checks, ...notes].map((warning) => (
            <li key={warning.message} data-level={warning.level} data-warning={warning.kind}>
              {warning.message}
            </li>
          ))}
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
