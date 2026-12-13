import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { ArrowUpRight, Columns2, Plus, SlidersHorizontal } from "lucide-react";
import { type CSSProperties, type ReactNode, Suspense, useEffect, useMemo, useState } from "react";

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
} from "./NeuralGridParts.tsx";
import {
  draftReadiness,
  previewRosters,
  RosterArchitectPanel,
  type RosterWorkbench,
  type StartDraft,
  useRosterWorkbench,
} from "./NeuralGridRoster.tsx";
import { SynapticOctopusMark } from "./SynapticOctopusMark.tsx";
import {
  dedupeWarnings,
  diffPlans,
  formatAge,
  type GridConsumer,
  type GridSource,
  type GridWorkload,
  instanceSourceKey,
  missingSourceKey,
  msUntilAgeChanges,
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

/** Beyond this many endpoints per side, other routes collapse and projects aggregate. */
const MAX_VISIBLE_ENDPOINTS = 8;
const UNLOADED_PROJECT = "\u0000unloaded";

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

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
  onSelect,
  data,
  label,
  children,
}: {
  readonly colorVar: string;
  readonly pressed: boolean;
  readonly lit: boolean;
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
      data-lit={lit ? "" : undefined}
      aria-pressed={pressed}
      aria-label={label}
      style={{ "--grid-port-color": colorVar } as CSSProperties}
      onClick={onSelect}
      onKeyDown={handlePortKeyDown}
      {...data}
    >
      {children}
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
  const named = provider.displayName !== undefined && provider.displayName !== provider.instanceId;
  return shared || named ? `${provider.instanceId} · ${provider.driver}` : null;
}

function quotaCaption(provider: WireProviderStatus | null): string {
  const quota = readQuota(provider);
  if (quota.state === "reported" || quota.state === "limited") {
    const tightest = quota.tightest!;
    return `${Math.round(tightest.remainingPercent)}% left · ${tightest.shortLabel}`;
  }
  return quota.word;
}

function GridNetwork({
  label,
  sourceHeading,
  routeHeading,
  destHeading,
  sources,
  dests,
  routes,
  collapsed,
  empty,
  data,
}: {
  readonly label: string;
  readonly sourceHeading: string;
  readonly routeHeading: string;
  readonly destHeading: string;
  readonly sources: ReadonlyArray<ReactNode>;
  readonly dests: ReadonlyArray<ReactNode>;
  readonly routes: ReadonlyArray<GridRoute>;
  readonly collapsed: boolean;
  readonly empty?: ReactNode;
  readonly data: Readonly<Record<`data-${string}`, string>>;
}) {
  const rows = Math.max(sources.length, dests.length, 1);
  return (
    <div className="syn-grid-network" role="group" aria-label={label} {...data}>
      <div className="syn-grid-col">
        <div className="syn-grid-heading">{sourceHeading}</div>
        <div className="syn-grid-ports" data-port-column="source">
          {sources.length === 0 ? empty : sources}
        </div>
      </div>
      <div className="syn-grid-wire">
        <div className="syn-grid-heading syn-grid-heading-centre">{routeHeading}</div>
        <GridRoutes rows={rows} routes={routes} collapsed={collapsed} />
      </div>
      <div className="syn-grid-col">
        <div className="syn-grid-heading">{destHeading}</div>
        <div className="syn-grid-ports" data-port-column="dest">
          {dests.length === 0 ? (
            <div className="syn-grid-ports-empty">Nothing connected</div>
          ) : (
            dests
          )}
        </div>
      </div>
    </div>
  );
}

interface DestRow {
  readonly key: string;
  readonly kind: "consumer" | "project";
  readonly title: string;
  readonly subtitle: string;
  readonly consumers: ReadonlyArray<GridConsumer>;
}

function buildDestRows(consumers: ReadonlyArray<GridConsumer>): {
  readonly rows: ReadonlyArray<DestRow>;
  readonly aggregated: boolean;
} {
  if (consumers.length <= MAX_VISIBLE_ENDPOINTS) {
    return {
      aggregated: false,
      rows: consumers.map((consumer) => ({
        key: consumer.threadId,
        kind: "consumer",
        title: consumer.title,
        subtitle: consumer.projectTitle,
        consumers: [consumer],
      })),
    };
  }
  const groups = new Map<string, GridConsumer[]>();
  for (const consumer of consumers) {
    const key = consumer.projectId ?? UNLOADED_PROJECT;
    groups.set(key, [...(groups.get(key) ?? []), consumer]);
  }
  return {
    aggregated: true,
    rows: [...groups.entries()].map(([key, members]) => ({
      key,
      kind: "project",
      title: members[0]!.projectTitle,
      subtitle: plural(members.length, "thread"),
      consumers: members,
    })),
  };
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
): string {
  const parts = [
    share.seats > 0 ? `${share.seats} of ${plural(consumer.seats.length, "seat")}` : null,
    share.root ? "root" : null,
  ];
  return parts.filter((part) => part !== null).join(" · ");
}

function consumerStatus(consumer: GridConsumer): string {
  return [
    consumer.limited ? "Limited" : consumer.rootRunning ? "Running" : null,
    consumer.thread === null ? "Owner not resolved" : null,
    consumer.activeSeatCount > 0 ? `${consumer.activeSeatCount} active` : null,
    consumer.pausedSeatCount > 0 ? `${consumer.pausedSeatCount} paused` : null,
    consumer.unreportedSeatCount > 0 ? `${consumer.unreportedSeatCount} not loaded` : null,
    consumer.pending > 0 ? `${consumer.pending} pending` : null,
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
  return (
    <span className="flex flex-wrap gap-1.5">
      <button
        type="button"
        className="syn-grid-btn"
        data-open-thread={threadId}
        onClick={() => openThread(threadId)}
      >
        <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
        Open
      </button>
      {onOpenBeside !== undefined ? (
        <button
          type="button"
          className="syn-grid-btn"
          data-open-beside={threadId}
          onClick={() => onOpenBeside(threadId)}
        >
          <Columns2 className="h-3 w-3" aria-hidden="true" />
          Open beside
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
            {paused ? <span className="syn-grid-chip-word">paused</span> : null}
            {source.attribution === "inferred" ? (
              <span className="syn-grid-chip-word">inferred</span>
            ) : null}
          </>
        );
        return inert ? (
          <span
            key={agent.key}
            className="syn-mesh-seat-chip cursor-default"
            data-seat-inert=""
            title={`${agent.title} · owner not loaded, so it cannot be opened`}
            {...data}
          >
            {body}
          </span>
        ) : (
          <button
            key={agent.key}
            type="button"
            className="syn-mesh-seat-chip"
            title={`Open ${agent.title} in Synapse`}
            aria-label={`Open ${agent.title} in Synapse`}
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

/**
 * Wall-clock reading that advances only when the age label would change. Activity runs the
 * cleanup while Grid is hidden, and a hidden document schedules nothing until it shows again.
 */
function useAgeNow(fromIso: string | null): number {
  const [now, setNow] = useState(Date.now);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps a wall-clock timer and page visibility in step with the shown age label
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = undefined;
      if (globalThis.document?.visibilityState === "hidden") return;
      const current = Date.now();
      setNow(current);
      const wait = msUntilAgeChanges(fromIso, current);
      if (wait !== null) timer = setTimeout(arm, wait);
    };
    arm();
    globalThis.document?.addEventListener("visibilitychange", arm);
    return () => {
      clearTimeout(timer);
      globalThis.document?.removeEventListener("visibilitychange", arm);
    };
  }, [fromIso]);
  return now;
}

function QuotaReadoutBlock({ source }: { readonly source: GridSource }) {
  const connectionState = useCockpitStore((state) => state.connectionState);
  const quota = readQuota(source.provider);
  const now = useAgeNow(quota.checkedAt);
  const age = formatAge(quota.checkedAt, now);
  const stale = connectionState !== "connected";
  return (
    <div className="syn-grid-quota" data-quota-state={quota.state}>
      {quota.windows.length === 0 ? (
        <p className="text-xs text-[var(--ink-secondary)]">
          {quota.state === "unauthenticated"
            ? "Not authenticated. Sign in before adding seats."
            : quota.state === "refresh-failed"
              ? "Quota refresh failed. No window to show."
              : quota.state === "unsupported"
                ? "This CLI does not report quota windows."
                : "Quota unreported. Check the provider before adding seats."}
        </p>
      ) : (
        quota.windows.map((window) => <QuotaScale key={window.id} window={window} />)
      )}
      {quota.checkedAt !== null ? (
        <span className="syn-grid-fine" data-quota-freshness={stale ? "stale" : "live"}>
          {stale
            ? `Last known value · connection ${CONNECTION_META[connectionState].label.toLowerCase()}`
            : `Checked ${age ?? "at an unknown time"} · provider report`}
          {quota.lastProbeFailed ? " · latest refresh failed" : ""}
        </span>
      ) : null}
    </div>
  );
}

function FailoverPolicy({ instanceId }: { readonly instanceId: string | null }) {
  const settings = useCockpitStore((state) => state.settings);
  const mode = settings?.quotaFailoverMode ?? "manual";
  const chain = [settings?.defaultModelSelection, ...(settings?.quotaFailoverChain ?? [])].filter(
    (entry) => entry != null,
  );
  const rank =
    instanceId === null ? -1 : chain.findIndex((entry) => entry.instanceId === instanceId);
  return (
    <p className="syn-grid-fine" data-failover-policy="">
      Policy · {FAILOVER_MODE_LABEL[mode]}
      {rank === 0 ? " · Primary" : rank > 0 ? ` · Failover ${rank}` : " · not in the chain"}
      {chain.length > 1 ? ` · order ${chain.map((entry) => entry.instanceId).join(" → ")}` : ""}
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
  const load = sourceLoad(workload, source.key);
  const affected = workload.consumers.filter((consumer) =>
    workload.edges.some(
      (edge) => edge.consumerId === consumer.threadId && edge.sourceKey === source.key,
    ),
  );
  return (
    <section data-grid-inspector="source" data-inspector-key={source.key}>
      <div className="syn-grid-k" style={{ color: source.colorVar }}>
        {source.kind === "instance" ? "Quota remaining" : "Attribution"}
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
            <Pill tone={HEALTH_PILL[entry.health].tone}>{HEALTH_PILL[entry.health].label}</Pill>
            {load.limitedRoots > 0 ? (
              <Pill tone="warn">{plural(load.limitedRoots, "limited root")}</Pill>
            ) : null}
          </div>
          <QuotaReadoutBlock source={source} />
          <FailoverPolicy instanceId={source.instanceId} />
          {entry.refreshError !== null ? (
            <p className="syn-mesh-refresh-error" data-model-refresh-error="">
              Model refresh failed: {entry.refreshError}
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
            ? `Seats report instance ${source.instanceId}, which no configured provider matches.`
            : "Seats reported a driver without exactly one matching instance, so their provider is unknown."}
        </p>
      )}
      <div className="syn-grid-k">Affected threads</div>
      {affected.length === 0 ? (
        <p className="syn-grid-fine">No live work on this provider.</p>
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
                  {shareLabel(share, consumer)}
                </span>
                {consumer.limited ? <Pill tone="warn">Limited</Pill> : null}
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
          Provider settings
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
  const allocations = sources.flatMap((source) => {
    const share = consumerShare(workload, consumer, source.key);
    return share === null ? [] : [{ source, share }];
  });
  const thread = consumer.thread;
  return (
    <section data-grid-inspector="consumer" data-inspector-key={consumer.threadId}>
      <div className="syn-grid-k">Project · {consumer.projectTitle}</div>
      <h2 className="syn-grid-plate-title">{consumer.title}</h2>
      <p className="syn-grid-fine">
        {[thread?.branch, consumerStatus(consumer) || "Idle"].filter(Boolean).join(" · ")}
      </p>
      {thread !== null ? (
        <ThreadActions threadId={consumer.threadId} onOpenBeside={onOpenBeside} />
      ) : null}
      <div className="syn-grid-k">Provider allocation</div>
      <ul className="syn-grid-work">
        {allocations.map(({ source, share }) => (
          <li key={source.key} data-allocation={source.key}>
            <button
              type="button"
              className="syn-grid-work-title"
              onClick={() => onSelectSource(source.key)}
            >
              <span className="truncate">{source.label}</span>
              <span className="syn-grid-minor">{quotaCaption(source.provider)}</span>
            </button>
            <span className="syn-grid-count">{shareLabel(share, consumer)}</span>
          </li>
        ))}
      </ul>
      <SeatChips seats={consumer.seats} inert={thread === null} />
      {consumer.unreportedSeatCount > 0 ? (
        <p className="syn-grid-fine" data-unreported-seats={consumer.unreportedSeatCount}>
          {plural(consumer.unreportedSeatCount, "more live seat")} not loaded yet, so{" "}
          {consumer.unreportedSeatCount === 1 ? "its" : "their"} provider is unknown.
        </p>
      ) : null}
      {thread === null ? (
        <p className="syn-grid-fine" data-unresolved-owner="">
          Reported by a thread whose root is not loaded. It is not attached to a guessed root.
        </p>
      ) : null}
      {consumer.limited && thread !== null ? (
        <div className="syn-grid-recovery" data-grid-recovery={consumer.threadId}>
          <div className="syn-grid-k">Recovery</div>
          <FailoverPolicy instanceId={thread.providerInstanceId} />
          <PanelErrorBoundary panelName="Quota limit" inline={true}>
            <Suspense fallback={<p className="syn-grid-fine">Loading switch options</p>}>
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
  return (
    <section data-grid-inspector="project" data-inspector-key={row.key}>
      <div className="syn-grid-k">Project</div>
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
              <span className="syn-grid-minor">{consumerStatus(consumer)}</span>
            </button>
            <span className="syn-grid-count">{plural(consumer.seats.length, "seat")}</span>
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
        <caption className="syn-grid-k">All live threads · {consumers.length}</caption>
        <thead>
          <tr>
            {header("title", "Thread")}
            {header("project", "Project")}
            {header("seats", "Seats")}
            {header("pending", "Pending")}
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
  const warnings = plan.warnings.filter((warning) => warning.slotId === slot.slotId);
  const last = slot.firstPosition + slot.count - 1;
  return (
    <section data-grid-inspector="slot" data-inspector-key={slot.slotId}>
      <div className="syn-grid-k">Role · {slot.access}</div>
      <h2 className="syn-grid-plate-title">
        {slot.label}
        {slot.count > 1 ? <span className="syn-grid-minor">×{slot.count}</span> : null}
      </h2>
      <dl className="syn-grid-facts">
        <dt>Provider</dt>
        <dd>
          {source.kind === "inherited"
            ? "Inherited from the launching thread (unresolved)"
            : `${source.label}${slot.source.attribution === "inferred" ? " (inferred from driver)" : ""}`}
        </dd>
        <dt>Model</dt>
        <dd>
          {slot.modelLabel}
          {slot.modelKnown === false
            ? " · not listed"
            : slot.modelKnown === null && slot.seat.target?.model !== undefined
              ? " · unverified"
              : ""}
        </dd>
        <dt>Workspace</dt>
        <dd>
          {slot.isolation === "worktree"
            ? "Own worktree"
            : slot.isolation === "shared"
              ? "Shared checkout"
              : "Default isolation"}
        </dd>
        <dt>Order</dt>
        <dd data-slot-order="">
          {slot.count === 1 ? `Seat ${slot.firstPosition}` : `Seats ${slot.firstPosition}–${last}`}
          {" · "}
          {slot.laterCount === 0
            ? "first wave"
            : slot.firstWaveCount === 0
              ? "later"
              : `${slot.firstWaveCount} first wave, ${slot.laterCount} later`}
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
  const slots = plan.slots.filter((slot) => slot.source.key === source.key);
  const load = sourceLoad(workload, source.key);
  return (
    <section data-grid-inspector="plan-source" data-inspector-key={source.key}>
      <div className="syn-grid-k" style={{ color: source.colorVar }}>
        {entry !== null ? "Quota remaining" : "Target"}
      </div>
      <h2 className="syn-grid-plate-title">{source.label}</h2>
      {entry !== null ? <QuotaReadoutBlock source={source} /> : null}
      <p className="syn-grid-fine" data-current-load="">
        Current load · {plural(load.roots, "root")} ·{" "}
        {plural(load.activeSeats + load.pausedSeats, "seat")}
      </p>
      <div className="syn-grid-k">Planned roles</div>
      {slots.length === 0 ? (
        <p className="syn-grid-fine">This roster plans no seats here.</p>
      ) : (
        <ul className="syn-grid-work">
          {slots.map((slot) => (
            <li key={slot.slotId}>
              <span className="syn-grid-work-title">
                <span className="truncate">{slot.label}</span>
                <span className="syn-grid-minor">{slot.access}</span>
              </span>
              <span className="syn-grid-count">{plural(slot.count, "seat")}</span>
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
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);
  const providers = useCockpitStore((state) => state.providers);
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
      ),
    [
      shell,
      activeThread,
      rootThreadsById,
      subagentTelemetryByKey,
      threadSubagentsByThreadId,
      providers,
      scopedProject,
    ],
  );
  const { saved: savedRoster, draft: draftRoster } = previewRosters(workbench);
  const shownRoster = draftRoster ?? savedRoster;
  const plan = useMemo(
    () => (shownRoster === null ? null : planRoster(shownRoster, providers)),
    [shownRoster, providers],
  );
  const savedPlan = useMemo(
    () => (savedRoster === null ? null : planRoster(savedRoster, providers)),
    [savedRoster, providers],
  );
  const changes =
    plan !== null && savedPlan !== null && draftRoster !== null ? diffPlans(savedPlan, plan) : [];

  const entryByKey = new Map(
    entries.map((entry) => [instanceSourceKey(entry.provider.instanceId), entry]),
  );
  const extraKeys =
    mode === "live"
      ? workload.extraSourceKeys
      : [...(plan?.bySource.keys() ?? [])].filter((key) => !entryByKey.has(key)).toSorted();
  const sources: ReadonlyArray<GridSource> = [
    ...entries.map((entry) =>
      sourceFromKey(instanceSourceKey(entry.provider.instanceId), providers),
    ),
    ...extraKeys.map((key) => sourceFromKey(key, providers)),
  ];
  const sourceIndex = new Map(sources.map((source, index) => [source.key, index]));
  const failoverMode = settings?.quotaFailoverMode ?? "manual";
  const conduitTitle = `${FAILOVER_MODE_LABEL[failoverMode]} · hand off on HTTP 429 quota exhaustion`;

  const { rows: destRows, aggregated } = buildDestRows(workload.consumers);
  const destIndexOfConsumer = new Map<string, number>();
  destRows.forEach((row, index) => {
    for (const consumer of row.consumers) destIndexOfConsumer.set(consumer.threadId, index);
  });
  const isValidLive = (selection: Selection | null): selection is Selection =>
    selection !== null &&
    ((selection.kind === "source" && sourceIndex.has(selection.key)) ||
      (selection.kind === "consumer" && destIndexOfConsumer.has(selection.id)) ||
      (selection.kind === "project" && destRows.some((row) => row.key === selection.id)));
  if (revealKey !== null) {
    // A manual scope stays unless it hides the handed-off source; then the shared filter wins.
    setRevealKey(null);
    if (!sourceIndex.has(revealKey) && scope !== projectFilterId) setScope(projectFilterId);
  }
  const defaultLive: Selection | null =
    requestedKey !== null && sourceIndex.has(requestedKey)
      ? { kind: "source", key: requestedKey }
      : sources.length > 0
        ? {
            kind: "source",
            key:
              sources.find((source) => {
                const load = sourceLoad(workload, source.key);
                return load.roots + load.activeSeats + load.pausedSeats > 0;
              })?.key ?? sources[0]!.key,
          }
        : null;
  if (liveSelection !== null && !isValidLive(liveSelection)) {
    // A vanished pick is dropped, not parked: it must not resurrect later with a recovery action.
    setLiveSelection(null);
  }
  const live = isValidLive(liveSelection) ? liveSelection : defaultLive;

  const slotIndex = new Map((plan?.slots ?? []).map((slot, index) => [slot.slotId, index]));
  const isValidPlan = (selection: Selection | null): selection is Selection =>
    selection !== null &&
    ((selection.kind === "source" && sourceIndex.has(selection.key)) ||
      (selection.kind === "slot" && slotIndex.has(selection.id)));
  const firstPlanned = plan?.slots[0];
  const defaultPlan: Selection | null =
    firstPlanned !== undefined && sourceIndex.has(firstPlanned.source.key)
      ? { kind: "source", key: firstPlanned.source.key }
      : null;
  if (planSelection !== null && !isValidPlan(planSelection)) setPlanSelection(null);
  const planned = isValidPlan(planSelection) ? planSelection : defaultPlan;

  const selection = mode === "live" ? live : planned;
  const select = (next: Selection) =>
    mode === "live" ? setLiveSelection(next) : setPlanSelection(next);

  let routes: ReadonlyArray<GridRoute>;
  if (mode === "live") {
    const merged = new Map<string, GridRoute & { hotMembers: boolean }>();
    for (const edge of workload.edges) {
      const from = sourceIndex.get(edge.sourceKey);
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
      const source = sources[from]!;
      merged.set(id, {
        id,
        from,
        to,
        count: (previous?.count ?? 0) + edgeCount(edge),
        colorVar:
          edge.limited || previous?.state === "limited"
            ? "var(--status-needs-you)"
            : source.colorVar,
        hot: (previous?.hot ?? false) || memberHot,
        hotMembers: (previous?.hotMembers ?? false) || memberHot,
        planned: false,
        state:
          edge.limited || previous?.state === "limited"
            ? "limited"
            : edge.active === 0 &&
                !edge.root &&
                (previous === undefined || previous.state === "paused")
              ? "paused"
              : undefined,
      });
    }
    routes = [...merged.values()].map(({ hotMembers: _hot, ...route }) => route);
  } else {
    routes = (plan?.slots ?? []).flatMap((slot, to) => {
      const from = sourceIndex.get(slot.source.key);
      if (from === undefined || slot.count === 0) return [];
      const source = sources[from]!;
      return [
        {
          id: `${slot.source.key}>${slot.slotId}`,
          from,
          to,
          count: slot.count,
          colorVar: source.colorVar,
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
  const collapsed = sources.length > MAX_VISIBLE_ENDPOINTS || destCount > MAX_VISIBLE_ENDPOINTS;
  const litSources = new Set(routes.filter((route) => route.hot).map((route) => route.from));
  const litDests = new Set(routes.filter((route) => route.hot).map((route) => route.to));

  const sourcePorts = sources.map((source, index) => {
    const entry = entryByKey.get(source.key) ?? null;
    const pressed = selection?.kind === "source" && selection.key === source.key;
    const load = sourceLoad(workload, source.key);
    const plannedCount = plan?.bySource.get(source.key) ?? 0;
    const before = savedPlan?.bySource.get(source.key) ?? 0;
    const next = entries[index + 1];
    const linked =
      entry !== null &&
      next !== undefined &&
      entries[index] === entry &&
      isFailoverLinked(entry, next, failoverMode);
    const caption = entry !== null ? instanceCaption(entry.provider, providers) : null;
    const loadText =
      [
        load.roots > 0 ? plural(load.roots, "root") : null,
        load.activeSeats > 0 ? plural(load.activeSeats, "seat") : null,
        load.pausedSeats > 0 ? `${load.pausedSeats} paused` : null,
        load.pending > 0 ? `${load.pending} pending` : null,
        load.limitedRoots > 0 ? `${load.limitedRoots} limited` : null,
      ]
        .filter((part) => part !== null)
        .join(" · ") || "Idle";
    return (
      <Port
        key={source.key}
        colorVar={source.colorVar}
        pressed={pressed}
        lit={!pressed && litSources.has(index)}
        label={`${source.label}, ${entry !== null ? quotaCaption(entry.provider) : source.kind === "missing" ? "not configured" : "attribution unknown"}, ${mode === "live" ? loadText : plural(plannedCount, "planned seat")}`}
        onSelect={() => select({ kind: "source", key: source.key })}
        data={{
          "data-provider-card": source.instanceId ?? source.key,
          "data-source-kind": source.kind,
          "data-health": entry?.health,
        }}
      >
        {entry !== null ? <QuotaDial entry={entry} /> : <SourceGlyph source={source} />}
        <span className="syn-grid-port-text">
          <ProviderName source={source} />
          {caption !== null ? <span className="syn-grid-minor">{caption}</span> : null}
          <span className="syn-grid-minor" data-quota-caption="">
            {entry !== null
              ? `${entry.health === "ok" ? "" : `${HEALTH_PILL[entry.health].label} · `}${quotaCaption(entry.provider)}`
              : source.kind === "missing"
                ? "Not configured"
                : source.kind === "inherited"
                  ? "Thread default"
                  : "Attribution unknown"}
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
              {plannedCount > 0 ? `${plural(plannedCount, "planned seat")}` : "Not in plan"}
              {draftRoster !== null && savedPlan !== null && before !== plannedCount
                ? ` · was ${before}`
                : ""}
            </span>
          )}
        </span>
        {mode === "live" && linked ? (
          <span className="syn-grid-conduit" data-failover-conduit="" title={conduitTitle}>
            ↓ on 429
          </span>
        ) : null}
        {entry?.refreshError ? (
          <span
            className="syn-grid-flag"
            data-tone="fail"
            title={`Model refresh failed: ${entry.refreshError}`}
          >
            refresh failed
          </span>
        ) : null}
      </Port>
    );
  });

  const selectedSourceKey = selection?.kind === "source" ? selection.key : null;
  const destPorts =
    mode === "live"
      ? destRows.map((row, index) => {
          const pressed =
            (selection?.kind === "consumer" &&
              row.kind === "consumer" &&
              selection.id === row.key) ||
            (selection?.kind === "project" && selection.id === row.key);
          const consumer = row.consumers[0]!;
          const share =
            selectedSourceKey !== null && row.kind === "consumer"
              ? consumerShare(workload, consumer, selectedSourceKey)
              : null;
          const total = row.consumers.reduce((sum, member) => sum + member.seats.length, 0);
          const limited = row.consumers.some((member) => member.limited);
          return (
            <Port
              key={row.key}
              colorVar={limited ? "var(--status-needs-you)" : "var(--syn-cyan)"}
              pressed={pressed}
              lit={!pressed && litDests.has(index)}
              label={`${row.title}, ${row.subtitle}`}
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
                <span className="syn-grid-minor">{row.subtitle}</span>
                <span className="syn-grid-minor">
                  {row.kind === "consumer" ? consumerStatus(consumer) || "Idle" : null}
                  {limited ? (
                    <span className="syn-grid-flag" data-tone="warn">
                      limited
                    </span>
                  ) : null}
                </span>
              </span>
              <span
                className="syn-grid-load-count"
                data-share={share !== null ? shareLabel(share, consumer) : undefined}
              >
                {share !== null ? shareLabel(share, consumer) : plural(total, "seat")}
              </span>
            </Port>
          );
        })
      : (plan?.slots ?? []).map((slot, index) => {
          const pressed = selection?.kind === "slot" && selection.id === slot.slotId;
          const warns = plan!.warnings.filter(
            (warning) => warning.slotId === slot.slotId && warning.level === "check",
          );
          return (
            <Port
              key={slot.slotId}
              colorVar={
                sources[sourceIndex.get(slot.source.key) ?? -1]?.colorVar ?? "var(--ink-muted)"
              }
              pressed={pressed}
              lit={!pressed && litDests.has(index)}
              label={`${slot.label}, ${slot.access}, ${plural(slot.count, "seat")}`}
              onSelect={() => select({ kind: "slot", id: slot.slotId })}
              data={{ "data-roster-seat-card": slot.slotId }}
            >
              <span className="syn-grid-port-text">
                <strong className="syn-grid-port-name">
                  <span className="truncate">{slot.label}</span>
                </strong>
                <span className="syn-grid-minor">
                  {slot.access} ·{" "}
                  {slot.isolation === "worktree"
                    ? "Worktree"
                    : slot.isolation === "shared"
                      ? "Shared checkout"
                      : "Default isolation"}
                </span>
                <span className="syn-grid-minor">
                  {sources[sourceIndex.get(slot.source.key) ?? -1]?.label ?? "Unknown"} ·{" "}
                  {slot.modelLabel}
                  {warns.length > 0 ? (
                    <span className="syn-grid-flag" data-tone="warn">
                      check
                    </span>
                  ) : null}
                </span>
              </span>
              <span className="syn-grid-load-count">{slot.count > 1 ? `×${slot.count}` : "1"}</span>
            </Port>
          );
        });

  let inspector: ReactNode = <p className="syn-grid-fine">Select a provider or destination.</p>;
  const selectSourceKey = (key: string) => select({ kind: "source", key });
  const selectConsumer = (threadId: string) => setLiveSelection({ kind: "consumer", id: threadId });
  if (mode === "live" && live !== null) {
    if (live.kind === "source") {
      const source = sources[sourceIndex.get(live.key)!]!;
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
          source={
            sources[sourceIndex.get(slot.source.key)!] ?? sourceFromKey(slot.source.key, providers)
          }
        />
      );
    } else if (planned.kind === "source") {
      const source = sources[sourceIndex.get(planned.key)!]!;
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

  const totals =
    mode === "live"
      ? [
          ["roots", workload.totals.roots, "Roots"],
          ["seats", workload.totals.activeSeats, "Active seats"],
          ...(workload.totals.pausedSeats > 0
            ? [["paused", workload.totals.pausedSeats, "Paused"] as const]
            : []),
          ...(workload.totals.unreportedSeats > 0
            ? [["unreported", workload.totals.unreportedSeats, "Not loaded"] as const]
            : []),
          ["pending", workload.totals.pending, "Requests"],
          ...(workload.totals.limited > 0
            ? [["limited", workload.totals.limited, "Limited"] as const]
            : []),
        ]
      : plan === null
        ? []
        : [
            ["seats", plan.totalSeats, "Seats"],
            ["first-wave", plan.firstWave, plan.maxParallel === null ? "Parallel" : "First wave"],
            ["later", plan.later, "Later"],
          ];
  const scopeLabel = scopedProject?.title ?? "All projects";
  const shownWarnings = dedupeWarnings(plan?.warnings ?? []);
  const checks = shownWarnings.filter((warning) => warning.level === "check");
  const notes = shownWarnings.filter((warning) => warning.level === "note");
  const selectedEntry = workbench.selected;
  const readiness = selectedEntry === null ? null : draftReadiness(workbench, selectedEntry);

  return (
    <div
      data-synaptic-screen="grid"
      className="syn-topo-canvas syn-grid-root h-full overflow-y-auto"
    >
      <section className="syn-grid-frame" aria-label="Neural Grid" data-grid-mode={mode}>
        <header className="syn-grid-bar">
          <SynapticOctopusMark className="h-7 w-7 shrink-0" />
          <span className="syn-grid-code">Neural grid</span>
          <label className="syn-grid-scope">
            <span className="sr-only">Project scope</span>
            <select
              aria-label="Project scope"
              data-grid-scope=""
              value={scopedProject?.id ?? ""}
              onChange={(event) =>
                changeScope(event.target.value === "" ? null : event.target.value)
              }
            >
              <option value="">All projects</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.title}
                </option>
              ))}
            </select>
          </label>
          <nav className="syn-grid-modes" aria-label="Grid mode">
            <button
              type="button"
              aria-pressed={mode === "live"}
              data-grid-mode-toggle="live"
              onClick={() => setMode("live")}
            >
              Live load
            </button>
            <button
              type="button"
              aria-pressed={mode === "preview"}
              data-grid-mode-toggle="preview"
              onClick={() => setMode("preview")}
            >
              Roster preview
            </button>
          </nav>
        </header>
        <div className="syn-grid-head">
          <div className="min-w-0">
            <span className="syn-grid-k">
              {mode === "live" ? `${scopeLabel} / Now` : `${scopeLabel} / Roster preview`}
              {mode === "live" && connectionState !== "connected"
                ? ` · ${CONNECTION_META[connectionState].label}`
                : ""}
            </span>
            <h1 className="syn-grid-title">
              {mode === "live" ? "Provider load" : shownRoster?.name.trim() || "No roster selected"}
              {mode === "preview" && draftRoster !== null ? (
                <span className="syn-grid-flag" data-tone="brand">
                  draft
                </span>
              ) : null}
            </h1>
            {mode === "live" && scopedProject !== null && workload.totals.pendingElsewhere > 0 ? (
              <button
                type="button"
                className="syn-grid-btn"
                data-grid-pending-elsewhere={workload.totals.pendingElsewhere}
                onClick={() => changeScope(null)}
              >
                {plural(workload.totals.pendingElsewhere, "request")} in other projects · show all
              </button>
            ) : null}
          </div>
          <dl className="syn-grid-totals" data-grid-totals="">
            {totals.map(([key, value, label]) => (
              <div key={key} data-grid-total={key}>
                <dd className="tabular-nums">{String(value).padStart(2, "0")}</dd>
                <dt>{label}</dt>
              </div>
            ))}
          </dl>
        </div>
        <div className="syn-grid-body">
          <GridNetwork
            label={
              mode === "live"
                ? "Provider sources and live consumers"
                : "Planned roster distribution"
            }
            sourceHeading="Providers"
            routeHeading={mode === "live" ? "Active seats" : "Planned seats"}
            destHeading={
              mode === "live" ? (aggregated ? "Project" : "Project / thread") : "Role / access"
            }
            sources={sourcePorts}
            dests={destPorts}
            routes={routes}
            collapsed={collapsed}
            data={
              mode === "live"
                ? { "data-provider-mesh": "" }
                : { "data-roster-blueprint": shownRoster?.id ?? "" }
            }
            empty={
              <div data-provider-mesh-empty="" className="syn-grid-empty">
                <div className="text-sm font-semibold text-[var(--ink-primary)]">
                  {connectionState === "connected"
                    ? "No provider CLIs reported"
                    : "Scanning local CLIs"}
                </div>
                <div className="text-xs text-[var(--ink-muted)]">
                  {connectionState === "connected"
                    ? "Install or enable a local CLI (Claude, Codex, Gemini, GLM) to light up the grid."
                    : "Waiting for the local server to report provider health."}
                </div>
                <button type="button" className="syn-grid-btn" onClick={() => openTab("providers")}>
                  <Plus className="h-3 w-3" aria-hidden="true" />
                  Add a provider
                </button>
              </div>
            }
          />
          <aside className="syn-grid-plate" aria-label="Inspector" aria-live="polite">
            {inspector}
          </aside>
        </div>
        {mode === "live" && (aggregated || sources.length > MAX_VISIBLE_ENDPOINTS) ? (
          <ConsumerIndex
            consumers={workload.consumers}
            selectedId={live?.kind === "consumer" ? live.id : null}
            onSelect={selectConsumer}
          />
        ) : null}
        <RosterBox
          mode={mode}
          workbench={workbench}
          plan={plan}
          checks={checks}
          notes={notes}
          changes={changes}
          sources={sources}
          providers={providers}
          readinessBlocked={readiness?.blocked ?? null}
          onPreview={() => setMode("preview")}
        />
      </section>
      {mode === "preview" ? (
        <RosterArchitectPanel
          workbench={workbench}
          onOpenTab={openTab}
          onStartDraft={onStartDraft}
        />
      ) : null}
      <GridDiagnostics entries={entries} onOpenTab={openTab} />
    </div>
  );
}

function RosterBox({
  mode,
  workbench,
  plan,
  checks,
  notes,
  changes,
  sources,
  providers,
  readinessBlocked,
  onPreview,
}: {
  readonly mode: Mode;
  readonly workbench: RosterWorkbench;
  readonly plan: RosterPlan | null;
  readonly checks: RosterPlan["warnings"];
  readonly notes: RosterPlan["warnings"];
  readonly changes: ReturnType<typeof diffPlans>;
  readonly sources: ReadonlyArray<GridSource>;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly readinessBlocked: string | null;
  readonly onPreview: () => void;
}) {
  if (mode === "live") {
    return (
      <div className="syn-grid-rosterbox" data-grid-rosterbox="live">
        <div className="min-w-0">
          <h3>{workbench.dirty ? "Unsaved roster edits" : "Plan the next wave"}</h3>
          <p>
            {workbench.dirty
              ? "Your local roster draft is kept. Return to the preview to save or discard it."
              : "See how a roster would distribute its seats before starting a draft."}
          </p>
        </div>
        <button
          type="button"
          className="syn-grid-btn syn-grid-cta"
          data-tone="brand"
          onClick={onPreview}
        >
          {workbench.dirty ? "Resume roster edits" : "Preview roster"} ↗
        </button>
      </div>
    );
  }
  const labelOf = (key: string) =>
    sources.find((source) => source.key === key)?.label ?? sourceFromKey(key, providers).label;
  return (
    <div className="syn-grid-rosterbox" data-grid-rosterbox="preview">
      <div className="min-w-0">
        {plan === null ? (
          <>
            <h3>No roster to preview</h3>
            <p>Create a roster below to see how it would distribute seats.</p>
          </>
        ) : (
          <>
            <h3
              data-tone={checks.length > 0 ? "warn" : "ok"}
              data-readiness={checks.length > 0 ? "check" : "ready"}
            >
              {checks.length > 0 ? `Check ${plural(checks.length, "item")}` : "Ready for a draft"}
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
              <p data-plan-changes="">
                Draft changes ·{" "}
                {changes
                  .map(
                    (change) => `${labelOf(change.sourceKey)} ${change.before} → ${change.after}`,
                  )
                  .join(" · ")}
              </p>
            ) : null}
            <p className="syn-grid-fine">
              No seats have launched. A forecast cannot promise capacity.
              {readinessBlocked !== null ? ` ${readinessBlocked}.` : ""}
            </p>
          </>
        )}
      </div>
    </div>
  );
}
