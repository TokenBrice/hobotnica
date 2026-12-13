import type { WireSubagentWorkingSetOp } from "@hobotnica/contracts/cockpitWireTypes";
import { useState, type CSSProperties, type ReactNode } from "react";

import "../../../styles/synaptic-constellation-inspector.css";
import { useT } from "../../../i18n/index.ts";
import type { AttentionInboxRow } from "../../../state/attentionInbox.ts";
import { formatCompactTokens } from "../../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../../state/cockpitStore.ts";
import type {
  ConstellationAgentNode,
  ConstellationCluster,
  ConstellationCollision,
  ConstellationThreadNode,
} from "../../../state/constellationSelectors.ts";
import type { FleetTask } from "../../../state/fleetIndex.ts";
import { resolveProviderIdentityMeta } from "../../../state/providerOptions.ts";
import { describeAgentStatus } from "../../../state/subagentFormat.ts";
import { ElapsedTimer } from "../../ElapsedTimer.tsx";
import { NeuralTapeSpark } from "../SynapticMeters.tsx";
import {
  ORBIT_W,
  SEAT_STATE_LABEL,
  allocateOrbitVisibility,
  classifySeat,
  directOwnerThreadId,
  orbitSelectionId,
  seatBudgetForPlotWidth,
  seatLabel,
  seatSelection,
  seatSeverity,
  seatStateLabel,
  severityUrgency,
  threadSeverity,
  threadStatusLabel,
  type OrbitSelection,
  type OrbitSeverity,
  type OrbitVisibilityAllocation,
} from "./orbitScene.ts";

const EMPTY_TAPE: ReadonlyArray<never> = [];
const EMPTY_KEYS: ReadonlyArray<string> = [];

export type PaneSlotNumber = 1 | 2 | 3;

export function resolveWorkspacePaneOrder(
  order: ReadonlyArray<string | null>,
  activeThreadId: string | null,
): ReadonlyArray<string | null> {
  if (order.includes(activeThreadId)) return order;
  return activeThreadId === null ? [] : [activeThreadId];
}

export function resolvePaneNumber(
  order: ReadonlyArray<string | null>,
  threadId: string | null,
): PaneSlotNumber | null {
  if (threadId === null) return null;
  const index = order.indexOf(threadId);
  return index === 0 || index === 1 || index === 2 ? ((index + 1) as PaneSlotNumber) : null;
}

export function formatPaneNumber(pane: PaneSlotNumber): string {
  return String(pane).padStart(2, "0");
}

export function PaneTicks({ pane }: { readonly pane: PaneSlotNumber }) {
  return (
    <svg
      className="syn-const-pane-ticks"
      data-slot="constellation-pane-ticks"
      data-pane-number={pane}
      data-lit-ticks={pane}
      width={20}
      height={12}
      viewBox="0 0 20 12"
      aria-hidden="true"
    >
      {[0, 1, 2].map((index) => (
        <path
          key={index}
          d={`M ${5 + index * 5} 1.5 L ${2 + index * 5} 10.5`}
          data-lit={index < pane ? "true" : "false"}
        />
      ))}
    </svg>
  );
}

export type MissingSelectionContext =
  | {
      readonly kind: "seat_completed";
      readonly state: "done" | "failed" | "stopped";
      readonly seatTitle: string;
      readonly ownerThreadId: string;
      readonly rootThreadId: string;
      readonly ownerTitle: string | null;
      readonly rootTitle: string | null;
      readonly nested: boolean;
      readonly waveId: string | null;
      readonly waveLabel: string | null;
      readonly canRevealOwner: boolean;
      readonly canRevealWave: boolean;
    }
  | {
      readonly kind: "outside_project_filter";
      readonly itemTitle: string | null;
      readonly projectId: string;
      readonly projectTitle: string;
    }
  | {
      readonly kind: "outside_scope";
      readonly itemTitle: string | null;
      readonly reason: "settled" | "live";
      readonly ownerThreadId: string | null;
      readonly canRevealWave: boolean;
      readonly waveId: string | null;
    }
  | {
      readonly kind: "unavailable";
      readonly ownerThreadId: string | null;
      readonly ownerTitle: string | null;
      readonly canRevealOwner: boolean;
      readonly canRevealWave: boolean;
    };

const WORKING_SET_OP_LABEL: Readonly<Record<WireSubagentWorkingSetOp, string>> = {
  edit: "edit",
  exec: "exec",
  read: "read",
  search: "search",
  write: "write",
};

function compareText(left: string, right: string): number {
  return left.localeCompare(right) || (left < right ? -1 : left > right ? 1 : 0);
}

function seatsOfThread(cluster: ConstellationCluster, threadId: string) {
  return cluster.agents
    .filter((node) => node.owningThreadId === threadId)
    .toSorted(
      (left, right) =>
        compareText(left.agent.subagentId, right.agent.subagentId) ||
        compareText(left.taskId, right.taskId),
    );
}

const LIST_PREVIEW = 12;

/** A scoped list that opens on its most urgent rows; every row stays one action away. */
function CappedList<T>({
  items,
  label,
  kind,
  expandedByDefault,
  itemKey,
  renderItem,
}: {
  readonly items: ReadonlyArray<T>;
  readonly label: string;
  readonly kind: "seats" | "threads";
  readonly expandedByDefault: boolean;
  readonly itemKey: (item: T) => string;
  readonly renderItem: (item: T, index: number) => ReactNode;
}) {
  const t = useT("constellation");
  const [expanded, setExpanded] = useState(expandedByDefault);
  const shown = expanded ? items : items.slice(0, LIST_PREVIEW);
  return (
    <>
      <ul className="syn-orbit-seat-list" aria-label={label}>
        {shown.map((item, index) => (
          <li key={itemKey(item)}>{renderItem(item, index)}</li>
        ))}
      </ul>
      {items.length > LIST_PREVIEW ? (
        <button
          type="button"
          className="syn-orbit-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded
            ? t("Show first {count}", { count: LIST_PREVIEW })
            : t(kind === "seats" ? "Show all {count} seats" : "Show all {count} threads", {
                count: items.length,
              })}
        </button>
      ) : null}
    </>
  );
}

/* Inspector: what the selection is, and the explicit actions it enables. Seats are found by task
 * identity; runtime keys and the reporting thread are used only for the store calls that need them. */

function inspectSeat(node: ConstellationAgentNode): void {
  const store = useCockpitStore.getState();
  const { agent } = node;
  store.selectThread(node.owningThreadId);
  store.setFleetRailOpen(node.owningThreadId, true);
  store.inspectSubagent({
    key: agent.key,
    owningThreadId: agent.owningThreadId,
    subagentId: agent.subagentId,
    childThreadId: agent.childThreadId,
    origin: agent.origin,
  });
}

function useDestinationPane(threadId: string | null) {
  const order = useCockpitStore((state) => state.workspace.order);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const effectiveOrder = resolveWorkspacePaneOrder(order, activeThreadId);
  const paneNumber = resolvePaneNumber(effectiveOrder, threadId);
  const allPanesOccupied = effectiveOrder.length >= 3;
  const hasDraft = useCockpitStore((state) => {
    if (threadId === null) return false;
    const draft = state.draftsByThreadId[threadId];
    return draft !== undefined && (draft.text.trim().length > 0 || draft.attachments.length > 0);
  });
  return { paneNumber, allPanesOccupied, hasDraft };
}

function OwnerBreadcrumb({
  cluster,
  thread,
  paneNumber,
  hasDraft,
  onSelect,
  seatText,
  nestedOwner,
}: {
  readonly cluster: ConstellationCluster;
  readonly thread: ConstellationThreadNode;
  readonly paneNumber: PaneSlotNumber | null;
  readonly hasDraft: boolean;
  readonly onSelect: (selection: OrbitSelection) => void;
  readonly seatText?: string | undefined;
  readonly nestedOwner?: {
    readonly title: string | null;
    readonly depth: number;
    readonly loaded: boolean;
  } | null;
}) {
  const t = useT("constellation");
  const unresolvedDirectOwner = nestedOwner != null && !nestedOwner.loaded;
  return (
    <div
      className="syn-const-owner-trace"
      data-slot="constellation-owner-breadcrumb"
      data-pane-number={paneNumber ?? undefined}
      data-pane-loaded={paneNumber !== null ? "true" : "false"}
      data-unresolved={unresolvedDirectOwner ? "true" : undefined}
    >
      {unresolvedDirectOwner ? null : (
        <span
          className="syn-const-owner-filament"
          data-slot="constellation-owner-filament"
          aria-hidden="true"
        />
      )}
      <div className="syn-const-owner-head">
        {paneNumber !== null ? (
          <span className="syn-const-pane-badge" data-slot="constellation-pane-badge">
            {formatPaneNumber(paneNumber)}
          </span>
        ) : null}
        <button
          type="button"
          className="syn-const-owner-link"
          data-level="project"
          onClick={() => onSelect({ kind: "project", projectId: cluster.projectId })}
        >
          {cluster.title}
        </button>
        {paneNumber !== null ? <PaneTicks pane={paneNumber} /> : null}
      </div>
      <button
        type="button"
        className="syn-const-owner-link"
        data-level="thread"
        onClick={() => onSelect({ kind: "thread", threadId: thread.thread.id })}
      >
        {thread.thread.title}
      </button>
      {nestedOwner != null ? (
        <div className="syn-const-owner-direct" data-slot="constellation-seat-owner">
          <span>{t("Direct owner")}:</span>
          <strong>{nestedOwner.title ?? t("Delegate thread")}</strong>
          <span>
            ·{" "}
            {nestedOwner.depth > 1
              ? t("nested delegate, {count} levels deep", { count: nestedOwner.depth })
              : t("nested delegate")}
          </span>
          {!nestedOwner.loaded ? <span>· {t("Direct owner not loaded")}</span> : null}
        </div>
      ) : null}
      {seatText !== undefined ? (
        <div className="syn-const-owner-seat" data-slot="constellation-owner-seat">
          {seatText}
        </div>
      ) : null}
      {paneNumber !== null && hasDraft ? (
        <div className="syn-const-owner-meta" data-slot="constellation-draft-preserved">
          {t("Draft preserved")}
        </div>
      ) : paneNumber === null ? (
        <div className="syn-const-owner-meta">{t("Not open in workspace")}</div>
      ) : null}
    </div>
  );
}

function ProviderMark({
  driver,
  instanceId,
  onOpenProvider,
}: {
  readonly driver: string | null;
  readonly instanceId: string | null;
  readonly onOpenProvider: (instanceId: string) => void;
}) {
  const t = useT("constellation");
  const identity = resolveProviderIdentityMeta(driver, instanceId);
  const label =
    instanceId !== null && instanceId !== identity.key
      ? `${identity.label} · ${instanceId}`
      : identity.label;
  if (instanceId === null) {
    return (
      <span className="syn-orbit-provider" data-provider="unknown">
        <span
          className="syn-orbit-provider-mark"
          style={{ "--orbit-provider": identity.colorVar } as CSSProperties}
          aria-hidden="true"
        />
        {t("{label} · instance unknown", { label: identity.label })}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="syn-orbit-provider"
      data-provider={instanceId}
      onClick={() => onOpenProvider(instanceId)}
      aria-label={t("Open {label} in Neural Grid", { label })}
    >
      <span
        className="syn-orbit-provider-mark"
        style={{ "--orbit-provider": identity.colorVar } as CSSProperties}
        aria-hidden="true"
      />
      {label}
    </button>
  );
}

function relationOfDirectories(
  cwds: ReadonlyArray<string | null>,
): "same" | "different" | "unknown" {
  if (cwds.some((cwd) => cwd === null)) return "unknown";
  return new Set(cwds).size <= 1 ? "same" : "different";
}

const DIRECTORY_RELATION: Readonly<Record<"same" | "different" | "unknown", string>> = {
  same: "Same working directory",
  different: "Different working directories",
  unknown: "Working directory unknown for at least one editor",
};

export interface OrbitInspectorProps {
  readonly clusters: ReadonlyArray<ConstellationCluster>;
  readonly selection: OrbitSelection | null;
  readonly onSelect: (selection: OrbitSelection | null) => void;
  readonly attentionRows: ReadonlyArray<AttentionInboxRow>;
  readonly onLocateWave: (threadId: string) => void;
  readonly onFilterProject: (projectId: string) => void;
  readonly canLocateWave: (threadId: string) => boolean;
  readonly onOpenProvider: (instanceId: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
  readonly onStartDraft: (projectId?: string | null) => void;
  readonly overview: {
    readonly projects: number;
    readonly threads: number;
    readonly seats: number;
    readonly needsYou: number;
    readonly failed: number;
  };
  /** Optional exact visibility allocation matching the active map plot width and scale. */
  readonly overflow?: OrbitVisibilityAllocation | null | undefined;
  /** Live seats whose ownership chain cannot resolve to a listed root; drawn with no route. */
  readonly unownedTasks?: ReadonlyArray<FleetTask> | undefined;
  readonly selectedUnownedTaskId?: string | null | undefined;
  readonly onSelectUnowned?: ((taskId: string | null) => void) | undefined;
  /** Factual reason when the current selection left the visible filter or completed during a detour. */
  readonly missingContext?: MissingSelectionContext | null | undefined;
  readonly onRevealMissingOwner?: ((threadId: string) => void) | undefined;
  readonly onRevealMissingWave?: ((threadId: string, waveId?: string | null) => void) | undefined;
  readonly onShowAllProjects?: (() => void) | undefined;
  readonly onShowAllScope?: (() => void) | undefined;
}

function findThread(clusters: ReadonlyArray<ConstellationCluster>, threadId: string) {
  for (const cluster of clusters) {
    const thread = cluster.threads.find((node) => node.thread.id === threadId);
    if (thread !== undefined) return { cluster, thread };
  }
  return null;
}

function attentionFor(
  rows: ReadonlyArray<AttentionInboxRow>,
  match: (row: AttentionInboxRow) => boolean,
): AttentionInboxRow | null {
  return rows.find(match) ?? null;
}

function ReviewRequestButton({ row }: { readonly row: AttentionInboxRow | null }) {
  const t = useT("constellation");
  if (row === null) return null;
  return (
    <button
      type="button"
      className="syn-orbit-action"
      data-tone="attention"
      onClick={() => useCockpitStore.getState().jumpToAttention(row.destination, row.focus)}
    >
      {t("Review request")}
    </button>
  );
}

function ThreadActions({
  thread,
  attention,
  onLocateWave,
  canLocateWave,
  onOpenBeside,
  paneNumber,
  allPanesOccupied,
}: {
  readonly thread: ConstellationThreadNode;
  readonly attention: AttentionInboxRow | null;
  readonly onLocateWave: (threadId: string) => void;
  readonly canLocateWave: boolean;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
  readonly paneNumber: PaneSlotNumber | null;
  readonly allPanesOccupied: boolean;
}) {
  const t = useT("constellation");
  const threadId = thread.thread.id;
  return (
    <div className="syn-orbit-actions" role="group" aria-label={t("Thread actions")}>
      {paneNumber !== null ? (
        <button
          type="button"
          className="syn-orbit-action syn-const-return-btn"
          data-tone="primary"
          data-slot="constellation-return-pane"
          data-pane-number={paneNumber}
          onClick={() => useCockpitStore.getState().selectThread(threadId)}
        >
          <span>{t("Return to pane {pane}", { pane: formatPaneNumber(paneNumber) })}</span>
          <span className="syn-const-return-arrow" aria-hidden="true">
            →
          </span>
        </button>
      ) : (
        <button
          type="button"
          className="syn-orbit-action"
          data-tone="primary"
          onClick={() => useCockpitStore.getState().selectThread(threadId)}
        >
          {t("Open")}
        </button>
      )}
      {onOpenBeside !== undefined && paneNumber === null ? (
        <button
          type="button"
          className="syn-orbit-action"
          data-slot={allPanesOccupied ? "constellation-replace-pane" : "constellation-open-beside"}
          onClick={() => onOpenBeside(threadId)}
        >
          {allPanesOccupied ? t("Choose pane to replace") : t("Open beside")}
        </button>
      ) : null}
      <button
        type="button"
        className="syn-orbit-action"
        disabled={!canLocateWave}
        title={canLocateWave ? undefined : t("No wave is loaded for this thread")}
        onClick={() => onLocateWave(threadId)}
      >
        {t("Locate wave")}
      </button>
      <ReviewRequestButton row={attention} />
    </div>
  );
}

function SeatList({
  seats,
  onSelect,
  expanded,
  label,
}: {
  readonly seats: ReadonlyArray<ConstellationAgentNode>;
  readonly onSelect: (selection: OrbitSelection) => void;
  readonly expanded: boolean;
  readonly label?: string | undefined;
}) {
  const t = useT("constellation");
  if (seats.length === 0)
    return <p className="syn-orbit-muted">{t("No child seats in this view.")}</p>;
  const rows = seats
    .map((seat) => ({ seat, state: classifySeat(seat.agent) }))
    .toSorted(
      (left, right) =>
        severityUrgency(seatSeverity(left.state)) - severityUrgency(seatSeverity(right.state)),
    );
  return (
    <CappedList
      items={rows}
      label={label ?? t("Seats")}
      kind="seats"
      expandedByDefault={expanded}
      itemKey={(row) => row.seat.taskId}
      renderItem={({ seat, state }, index) => (
        <button
          type="button"
          className="syn-orbit-seat-row"
          data-state={state}
          data-seat-row={seat.taskId}
          onClick={() => onSelect(seatSelection(seat))}
        >
          <small>{String(index + 1).padStart(2, "0")}</small>
          <span>{seatLabel(seat)}</span>
          <span className="syn-orbit-seat-state">{seatStateLabel(state, t)}</span>
        </button>
      )}
    />
  );
}

function OverflowSeatsPanel({
  omittedSeats,
  drawnSeats,
  onSelect,
}: {
  readonly omittedSeats: ReadonlyArray<ConstellationAgentNode>;
  readonly drawnSeats: ReadonlyArray<ConstellationAgentNode>;
  readonly onSelect: (selection: OrbitSelection) => void;
}) {
  const t = useT("constellation");
  const [showDrawn, setShowDrawn] = useState(false);
  return (
    <>
      <div data-slot="constellation-omitted-seats">
        <div className="syn-const-overflow-head">
          {t(
            omittedSeats.length === 1
              ? "{count} seat omitted from map"
              : "{count} seats omitted from map",
            { count: omittedSeats.length },
          )}
        </div>
        <SeatList seats={omittedSeats} onSelect={onSelect} expanded label={t("Seats not drawn")} />
      </div>
      {drawnSeats.length > 0 ? (
        <div data-slot="constellation-drawn-seats">
          <button
            type="button"
            className="syn-orbit-more"
            data-slot="constellation-toggle-drawn-seats"
            aria-expanded={showDrawn}
            onClick={() => setShowDrawn((current) => !current)}
          >
            {showDrawn
              ? t("Hide seats drawn on map")
              : t(
                  drawnSeats.length === 1
                    ? "Show {count} seat drawn on map"
                    : "Show {count} seats drawn on map",
                  { count: drawnSeats.length },
                )}
          </button>
          {showDrawn ? (
            <SeatList
              seats={drawnSeats}
              onSelect={onSelect}
              expanded
              label={t("Seats drawn on map")}
            />
          ) : null}
        </div>
      ) : null}
    </>
  );
}

interface ThreadRowItem {
  readonly node: ConstellationThreadNode;
  readonly severity: OrbitSeverity;
}

function ThreadRowsList({
  rows,
  label,
  expanded,
  onSelect,
}: {
  readonly rows: ReadonlyArray<ThreadRowItem>;
  readonly label: string;
  readonly expanded: boolean;
  readonly onSelect: (selection: OrbitSelection) => void;
}) {
  const t = useT("constellation");
  return (
    <CappedList
      items={rows}
      label={label}
      kind="threads"
      expandedByDefault={expanded}
      itemKey={({ node }) => node.thread.id}
      renderItem={({ node, severity }) => (
        <button
          type="button"
          className="syn-orbit-seat-row"
          data-severity={severity}
          data-thread-row={node.thread.id}
          onClick={() => onSelect({ kind: "thread", threadId: node.thread.id })}
        >
          <span>{node.thread.title}</span>
          <span className="syn-orbit-seat-state">{threadStatusLabel(node, t)}</span>
        </button>
      )}
    />
  );
}

function OverflowThreadsPanel({
  omittedRows,
  drawnRows,
  onSelect,
}: {
  readonly omittedRows: ReadonlyArray<ThreadRowItem>;
  readonly drawnRows: ReadonlyArray<ThreadRowItem>;
  readonly onSelect: (selection: OrbitSelection) => void;
}) {
  const t = useT("constellation");
  const [showDrawn, setShowDrawn] = useState(false);
  return (
    <>
      <div data-slot="constellation-omitted-threads">
        <div className="syn-const-overflow-head">
          {t(
            omittedRows.length === 1
              ? "{count} thread omitted from map"
              : "{count} threads omitted from map",
            { count: omittedRows.length },
          )}
        </div>
        <ThreadRowsList
          rows={omittedRows}
          label={t("Threads not drawn")}
          expanded
          onSelect={onSelect}
        />
      </div>
      {drawnRows.length > 0 ? (
        <div data-slot="constellation-drawn-threads">
          <button
            type="button"
            className="syn-orbit-more"
            data-slot="constellation-toggle-drawn-threads"
            aria-expanded={showDrawn}
            onClick={() => setShowDrawn((current) => !current)}
          >
            {showDrawn
              ? t("Hide threads drawn on map")
              : t(
                  drawnRows.length === 1
                    ? "Show {count} thread drawn on map"
                    : "Show {count} threads drawn on map",
                  { count: drawnRows.length },
                )}
          </button>
          {showDrawn ? (
            <ThreadRowsList
              rows={drawnRows}
              label={t("Threads drawn on map")}
              expanded
              onSelect={onSelect}
            />
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function SeatDetail({
  seat,
  cluster,
  thread,
  attention,
  onSelect,
  onOpenProvider,
  onOpenBeside,
}: {
  readonly seat: ConstellationAgentNode;
  readonly cluster: ConstellationCluster;
  readonly thread: ConstellationThreadNode;
  readonly attention: AttentionInboxRow | null;
  readonly onSelect: (selection: OrbitSelection) => void;
  readonly onOpenProvider: (instanceId: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}) {
  const t = useT("constellation");
  const { agent } = seat;
  // A nested delegate's seat belongs to the thread that reported it, not the listed root.
  const ownerThreadId = directOwnerThreadId(seat);
  const nested = ownerThreadId !== seat.owningThreadId;
  const childShell = useCockpitStore((state) =>
    agent.childThreadId === null ? null : (state.shell.threadsById[agent.childThreadId] ?? null),
  );
  const ownerShell = useCockpitStore((state) =>
    nested ? (state.shell.threadsById[ownerThreadId] ?? null) : thread.thread,
  );
  const tape = useCockpitStore((state) => state.neuralTapeBySeatKey[agent.key] ?? EMPTY_TAPE);
  const pinned = useCockpitStore((state) =>
    (state.pinnedCompareKeysByThreadId[ownerThreadId] ?? EMPTY_KEYS).includes(agent.key),
  );
  const { paneNumber, allPanesOccupied, hasDraft } = useDestinationPane(ownerThreadId);
  const status = describeAgentStatus(agent, childShell);
  const state = classifySeat(agent);
  const stateText = seatStateLabel(state, t);
  const detailText = status.detail;
  const activity = agent.isActive ? (agent.currentActivityLabel ?? agent.activeToolName) : null;
  const paths = [...new Set(agent.workingSet.map((entry) => entry.path))].slice(0, 3);
  return (
    <>
      <div className="syn-orbit-kicker">
        {cluster.title} / {thread.thread.title}
      </div>
      <h2 className="syn-orbit-inspector-title">{seatLabel(seat)}</h2>
      <p className="syn-orbit-status" data-state={state}>
        {stateText}
        {detailText && status.detail !== SEAT_STATE_LABEL[state] && detailText !== stateText
          ? ` · ${detailText}`
          : ""}
      </p>
      <OwnerBreadcrumb
        cluster={cluster}
        thread={thread}
        paneNumber={paneNumber}
        hasDraft={hasDraft}
        onSelect={onSelect}
        seatText={seatLabel(seat)}
        nestedOwner={
          nested
            ? {
                title: ownerShell?.title ?? null,
                depth: seat.depth,
                loaded: ownerShell !== null,
              }
            : null
        }
      />
      <dl className="syn-orbit-facts">
        <dt>{t("Provider")}</dt>
        <dd>
          <ProviderMark
            driver={agent.providerDriver}
            instanceId={
              seat.provider.kind === "inferred"
                ? seat.provider.instanceId
                : agent.providerInstanceId
            }
            onOpenProvider={onOpenProvider}
          />
          {seat.provider.kind === "inferred" ? ` · ${t("inferred")}` : null}
        </dd>
        <dt>{t("Model")}</dt>
        <dd>
          {agent.model === null
            ? t("Unknown")
            : `${agent.model}${agent.effort ? ` · ${agent.effort}` : ""}`}
        </dd>
        <dt>{t("Activity")}</dt>
        <dd>{activity ?? (agent.isActive ? t("No activity reported") : t("Not running"))}</dd>
        <dt>{t("Elapsed")}</dt>
        <dd>
          <ElapsedTimer
            startedAtMs={agent.startedAtMs}
            completedAtMs={agent.completedAtMs}
            format="compact"
          />
          {seat.totalTokens !== null
            ? ` · ${t("{tokens} tok", { tokens: formatCompactTokens(seat.totalTokens) })}`
            : ""}
        </dd>
        <dt>{t("Path")}</dt>
        <dd className="syn-orbit-path">{seat.cwd ?? t("Working directory not reported")}</dd>
        {paths.length > 0 ? (
          <>
            <dt>{t("Working set")}</dt>
            <dd className="syn-orbit-path">{paths.join(", ")}</dd>
          </>
        ) : null}
      </dl>
      {tape.length > 0 ? (
        <div className="syn-orbit-tape" data-slot="constellation-seat-tape">
          <NeuralTapeSpark
            samples={tape}
            width={180}
            height={18}
            ariaLabel={t("{title} recorded activity", { title: agent.title })}
          />
          <small>
            {t(tape.length === 1 ? "{count} recorded sample" : "{count} recorded samples", {
              count: tape.length,
            })}
          </small>
        </div>
      ) : (
        <p className="syn-orbit-muted">{t("No recorded activity samples.")}</p>
      )}
      <div className="syn-orbit-actions" role="group" aria-label={t("Seat actions")}>
        {paneNumber !== null ? (
          <button
            type="button"
            className="syn-orbit-action syn-const-return-btn"
            data-tone="primary"
            data-slot="constellation-return-pane"
            data-pane-number={paneNumber}
            onClick={() => useCockpitStore.getState().selectThread(ownerThreadId)}
          >
            <span>{t("Return to pane {pane}", { pane: formatPaneNumber(paneNumber) })}</span>
            <span className="syn-const-return-arrow" aria-hidden="true">
              →
            </span>
          </button>
        ) : null}
        <button
          type="button"
          className="syn-orbit-action"
          data-tone={paneNumber === null ? "primary" : undefined}
          onClick={() => inspectSeat(seat)}
        >
          {t("Inspect")}
        </button>
        <ReviewRequestButton row={attention} />
        <button
          type="button"
          className="syn-orbit-action"
          aria-pressed={pinned}
          onClick={() => useCockpitStore.getState().togglePinForCompare(ownerThreadId, agent.key)}
        >
          {pinned ? t("Pinned for Compare") : t("Pin for Compare")}
        </button>
        {paneNumber === null ? (
          <button
            type="button"
            className="syn-orbit-action"
            onClick={() => useCockpitStore.getState().selectThread(ownerThreadId)}
          >
            {t("Open owner")}
          </button>
        ) : null}
        {onOpenBeside !== undefined && paneNumber === null ? (
          <button
            type="button"
            className="syn-orbit-action"
            data-slot={
              allPanesOccupied ? "constellation-replace-pane" : "constellation-open-beside"
            }
            onClick={() => onOpenBeside(ownerThreadId)}
          >
            {allPanesOccupied ? t("Choose pane to replace") : t("Open owner beside")}
          </button>
        ) : null}
      </div>
    </>
  );
}

function UnownedSeatDetail({
  task,
  onOpenProvider,
  onClear,
}: {
  readonly task: FleetTask;
  readonly onOpenProvider: (instanceId: string) => void;
  readonly onClear: () => void;
}) {
  const t = useT("constellation");
  const { agent } = task;
  const state = classifySeat(agent);
  const title = agent.role ? `${agent.role} · ${agent.title}` : agent.title;
  const activity = agent.isActive ? (agent.currentActivityLabel ?? agent.activeToolName) : null;
  const paths = [...new Set(agent.workingSet.map((entry) => entry.path))].slice(0, 3);
  return (
    <>
      <div className="syn-orbit-kicker">{t("Ownership unresolved")}</div>
      <h2 className="syn-orbit-inspector-title">{title}</h2>
      <p className="syn-orbit-status" data-state={state}>
        {seatStateLabel(state, t)}
      </p>
      <div
        className="syn-const-owner-trace"
        data-slot="constellation-owner-breadcrumb"
        data-pane-loaded="false"
        data-unresolved="true"
      >
        <div className="syn-const-owner-head">
          <strong>{t("Owner thread unknown")}</strong>
        </div>
        <p className="syn-orbit-muted">
          {t("Direct owner thread is not loaded. No route is drawn.")}
        </p>
        <div className="syn-const-owner-seat">{task.owningThreadId}</div>
      </div>
      <dl className="syn-orbit-facts">
        <dt>{t("Provider")}</dt>
        <dd>
          <ProviderMark
            driver={agent.providerDriver}
            instanceId={
              task.provider.kind === "inferred"
                ? task.provider.instanceId
                : agent.providerInstanceId
            }
            onOpenProvider={onOpenProvider}
          />
          {task.provider.kind === "inferred" ? ` · ${t("inferred")}` : null}
        </dd>
        <dt>{t("Model")}</dt>
        <dd>
          {agent.model === null
            ? t("Unknown")
            : `${agent.model}${agent.effort ? ` · ${agent.effort}` : ""}`}
        </dd>
        <dt>{t("Activity")}</dt>
        <dd>{activity ?? (agent.isActive ? t("No activity reported") : t("Not running"))}</dd>
        <dt>{t("Elapsed")}</dt>
        <dd>
          <ElapsedTimer
            startedAtMs={agent.startedAtMs}
            completedAtMs={agent.completedAtMs}
            format="compact"
          />
          {task.totalTokens !== null
            ? ` · ${t("{tokens} tok", { tokens: formatCompactTokens(task.totalTokens) })}`
            : ""}
        </dd>
        <dt>{t("Path")}</dt>
        <dd className="syn-orbit-path">{task.cwd ?? t("Working directory not reported")}</dd>
        {paths.length > 0 ? (
          <>
            <dt>{t("Working set")}</dt>
            <dd className="syn-orbit-path">{paths.join(", ")}</dd>
          </>
        ) : null}
      </dl>
      <div className="syn-orbit-actions">
        <button type="button" className="syn-orbit-action" onClick={onClear}>
          {t("Back to overview")}
        </button>
      </div>
    </>
  );
}

function PathDetail({
  collision,
  cluster,
  onSelect,
}: {
  readonly collision: ConstellationCollision;
  readonly cluster: ConstellationCluster;
  readonly onSelect: (selection: OrbitSelection) => void;
}) {
  const t = useT("constellation");
  const editors = collision.taskIds
    .map((taskId) => cluster.agents.find((node) => node.taskId === taskId))
    .filter((node): node is ConstellationAgentNode => node !== undefined);
  const relation = relationOfDirectories(editors.map((node) => node.cwd));
  return (
    <>
      <div className="syn-orbit-kicker">{t("Shared edit path")}</div>
      <h2 className="syn-orbit-inspector-title syn-orbit-path">{collision.path}</h2>
      <p className="syn-orbit-muted">
        {t(
          editors.length === 1
            ? "{count} seat of one thread edit this path. This is a path match, not a detected Git conflict."
            : "{count} seats of one thread edit this path. This is a path match, not a detected Git conflict.",
          { count: editors.length },
        )}
      </p>
      <p className="syn-orbit-status" data-relation={relation}>
        {t(DIRECTORY_RELATION[relation])}
      </p>
      <ul className="syn-orbit-seat-list">
        {editors.map((node) => {
          const ops = [
            ...new Set(
              node.agent.workingSet
                .filter((entry) => entry.path === collision.path)
                .map((entry) => entry.op),
            ),
          ];
          return (
            <li key={node.taskId}>
              <button
                type="button"
                className="syn-orbit-seat-row"
                onClick={() => onSelect(seatSelection(node))}
              >
                <span>{seatLabel(node)}</span>
                <span className="syn-orbit-seat-state">
                  {ops.length > 0
                    ? ops.map((op) => t(WORKING_SET_OP_LABEL[op])).join(", ")
                    : t("op unknown")}
                </span>
                <small className="syn-orbit-path">{node.cwd ?? t("directory unknown")}</small>
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function OverviewPanel({
  clusters,
  overview,
  unownedTasks,
  onSelect,
  onSelectUnowned,
}: {
  readonly clusters: ReadonlyArray<ConstellationCluster>;
  readonly overview: OrbitInspectorProps["overview"];
  readonly unownedTasks: ReadonlyArray<FleetTask>;
  readonly onSelect: (selection: OrbitSelection | null) => void;
  readonly onSelectUnowned?: ((taskId: string | null) => void) | undefined;
}) {
  const t = useT("constellation");
  const order = useCockpitStore((state) => state.workspace.order);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const effectiveOrder = resolveWorkspacePaneOrder(order, activeThreadId);

  const urgentSeat = clusters
    .flatMap((cluster) =>
      cluster.agents.map((seat) => {
        const state = classifySeat(seat.agent);
        return { cluster, seat, state, severity: seatSeverity(state) };
      }),
    )
    .filter((item) => item.severity === "failed" || item.severity === "attention")
    .toSorted((left, right) => severityUrgency(left.severity) - severityUrgency(right.severity))[0];

  const urgentThread =
    urgentSeat === undefined
      ? clusters
          .flatMap((cluster) =>
            cluster.threads.map((thread) => ({
              cluster,
              thread,
              severity: threadSeverity(thread, cluster.agents),
            })),
          )
          .filter((item) => item.severity === "failed" || item.severity === "attention")
          .toSorted(
            (left, right) => severityUrgency(left.severity) - severityUrgency(right.severity),
          )[0]
      : undefined;

  return (
    <>
      <div className="syn-orbit-kicker">{t("Fleet overview")}</div>
      <h2 className="syn-orbit-inspector-title">
        {t(overview.projects === 1 ? "{count} project" : "{count} projects", {
          count: overview.projects,
        })}{" "}
        ·{" "}
        {t(overview.threads === 1 ? "{count} thread" : "{count} threads", {
          count: overview.threads,
        })}{" "}
        ·{" "}
        {t(overview.seats === 1 ? "{count} seat" : "{count} seats", {
          count: overview.seats,
        })}
      </h2>
      <p
        className="syn-orbit-status"
        data-state={overview.failed > 0 ? "failed" : overview.needsYou > 0 ? "needs_you" : "idle"}
      >
        {overview.needsYou > 0
          ? t("{count} needs you", { count: overview.needsYou })
          : t("Nothing waiting on you")}
        {overview.failed > 0 ? ` · ${t("{count} failed", { count: overview.failed })}` : ""}
      </p>
      <p className="syn-orbit-muted">
        {t("Trace a project, or select a thread or seat to inspect it here.")}
      </p>
      {clusters.length > 0 ? (
        <ul className="syn-const-overview-list" aria-label={t("Projects in view")}>
          {clusters.map((cluster) => {
            const openPane =
              cluster.threads
                .map((node) => resolvePaneNumber(effectiveOrder, node.thread.id))
                .find((pane): pane is PaneSlotNumber => pane !== null) ?? null;
            const worst = cluster.threads.reduce<OrbitSeverity>(
              (acc, node) => {
                const next = threadSeverity(node, cluster.agents);
                return severityUrgency(next) < severityUrgency(acc) ? next : acc;
              },
              cluster.agents.length > 0 ? "active" : "quiet",
            );
            return (
              <li key={cluster.projectId}>
                <button
                  type="button"
                  className="syn-const-overview-row"
                  data-severity={worst}
                  data-pane-number={openPane ?? undefined}
                  data-overview-project={cluster.projectId}
                  onClick={() => onSelect({ kind: "project", projectId: cluster.projectId })}
                >
                  {openPane !== null ? (
                    <span className="syn-const-pane-badge" data-slot="constellation-pane-badge">
                      {formatPaneNumber(openPane)}
                    </span>
                  ) : null}
                  <span className="syn-const-overview-row-main">
                    <span className="syn-const-overview-row-title">{cluster.title}</span>
                    <span className="syn-const-overview-row-counts">
                      {t(cluster.threads.length === 1 ? "{count} thread" : "{count} threads", {
                        count: cluster.threads.length,
                      })}{" "}
                      ·{" "}
                      {t(cluster.agents.length === 1 ? "{count} seat" : "{count} seats", {
                        count: cluster.agents.length,
                      })}
                    </span>
                  </span>
                  {openPane !== null ? <PaneTicks pane={openPane} /> : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {urgentSeat !== undefined ? (
        <button
          type="button"
          className="syn-const-attention-card"
          data-slot="constellation-attention-callout"
          data-state={urgentSeat.state}
          onClick={() => onSelect(seatSelection(urgentSeat.seat))}
        >
          <span className="syn-const-attention-kicker">{seatStateLabel(urgentSeat.state, t)}</span>
          <span className="syn-const-attention-title">{seatLabel(urgentSeat.seat)}</span>
          <span className="syn-const-attention-meta">{urgentSeat.cluster.title}</span>
        </button>
      ) : urgentThread !== undefined ? (
        <button
          type="button"
          className="syn-const-attention-card"
          data-slot="constellation-attention-callout"
          data-severity={urgentThread.severity}
          onClick={() => onSelect({ kind: "thread", threadId: urgentThread.thread.thread.id })}
        >
          <span className="syn-const-attention-kicker">
            {threadStatusLabel(urgentThread.thread, t)}
          </span>
          <span className="syn-const-attention-title">{urgentThread.thread.thread.title}</span>
          <span className="syn-const-attention-meta">{urgentThread.cluster.title}</span>
        </button>
      ) : null}
      {unownedTasks.length > 0 ? (
        <div className="syn-const-gap-card" data-slot="constellation-unowned-gap">
          <div className="syn-orbit-kicker">{t("Ownership unresolved")}</div>
          <p className="syn-orbit-muted">
            {t("Direct owner thread is not loaded. No route is drawn.")}
          </p>
          <ul className="syn-orbit-seat-list" aria-label={t("Seats without a known owner")}>
            {unownedTasks.map((task) => {
              const state = classifySeat(task.agent);
              const title = task.agent.role
                ? `${task.agent.role} · ${task.agent.title}`
                : task.agent.title;
              return (
                <li key={task.taskId}>
                  <button
                    type="button"
                    className="syn-orbit-seat-row"
                    data-state={state}
                    data-unowned-row={task.taskId}
                    onClick={() => onSelectUnowned?.(task.taskId)}
                  >
                    <span>{title}</span>
                    <span className="syn-orbit-seat-state">{seatStateLabel(state, t)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </>
  );
}

export function OrbitInspector(props: OrbitInspectorProps) {
  const t = useT("constellation");
  const selectedKey =
    props.selection !== null
      ? orbitSelectionId(props.selection)
      : props.selectedUnownedTaskId != null
        ? `unowned:${props.selectedUnownedTaskId}`
        : "overview";
  return (
    <section
      key={selectedKey}
      className="syn-orbit-inspector"
      data-slot="constellation-inspector"
      data-selection={selectedKey}
      aria-label={t("Selection details")}
      aria-live="polite"
    >
      <InspectorBody {...props} />
    </section>
  );
}

function ThreadDetailBody({
  cluster,
  thread,
  threadSeats,
  selection,
  omittedSeatIds,
  attention,
  onSelect,
  onLocateWave,
  canLocateWave,
  onOpenProvider,
  onOpenBeside,
}: {
  readonly cluster: ConstellationCluster;
  readonly thread: ConstellationThreadNode;
  readonly threadSeats: ReadonlyArray<ConstellationAgentNode>;
  readonly selection: Extract<OrbitSelection, { readonly kind: "thread" | "seats" }>;
  readonly omittedSeatIds: ReadonlySet<string> | null;
  readonly attention: AttentionInboxRow | null;
  readonly onSelect: (selection: OrbitSelection) => void;
  readonly onLocateWave: (threadId: string) => void;
  readonly canLocateWave: boolean;
  readonly onOpenProvider: (instanceId: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}) {
  const t = useT("constellation");
  const { paneNumber, allPanesOccupied, hasDraft } = useDestinationPane(thread.thread.id);
  const model = thread.thread.modelSelection;
  const omittedSeats =
    selection.kind === "seats" && omittedSeatIds !== null
      ? threadSeats.filter((seat) => omittedSeatIds.has(seat.taskId))
      : [];
  const drawnSeats =
    omittedSeats.length > 0 && omittedSeatIds !== null
      ? threadSeats.filter((seat) => !omittedSeatIds.has(seat.taskId))
      : [];
  return (
    <>
      <div className="syn-orbit-kicker">
        {cluster.title} / {selection.kind === "seats" ? t("Seats not drawn") : t("Thread")}
      </div>
      <h2 className="syn-orbit-inspector-title">{thread.thread.title}</h2>
      <p className="syn-orbit-status" data-severity={threadSeverity(thread, threadSeats)}>
        {threadStatusLabel(thread, t)} ·{" "}
        {t(threadSeats.length === 1 ? "{count} seat" : "{count} seats", {
          count: threadSeats.length,
        })}
      </p>
      <OwnerBreadcrumb
        cluster={cluster}
        thread={thread}
        paneNumber={paneNumber}
        hasDraft={hasDraft}
        onSelect={onSelect}
      />
      <dl className="syn-orbit-facts">
        <dt>{t("Provider")}</dt>
        <dd>
          <ProviderMark
            driver={null}
            instanceId={thread.thread.providerInstanceId}
            onOpenProvider={onOpenProvider}
          />
        </dd>
        <dt>{t("Model")}</dt>
        <dd>{model.model}</dd>
        <dt>{t("Branch")}</dt>
        <dd>{thread.thread.branch ?? t("No branch")}</dd>
        <dt>{t("Path")}</dt>
        <dd className="syn-orbit-path">
          {thread.thread.worktreePath ?? cluster.project?.workspaceRoot ?? t("Project root")}
        </dd>
      </dl>
      <ThreadActions
        thread={thread}
        attention={attention}
        onLocateWave={onLocateWave}
        canLocateWave={canLocateWave}
        onOpenBeside={onOpenBeside}
        paneNumber={paneNumber}
        allPanesOccupied={allPanesOccupied}
      />
      {selection.kind === "seats" ? (
        <p className="syn-orbit-muted">
          {t("The map counts some seats in a +N mark. Select one to place it on the map.")}
        </p>
      ) : null}
      {omittedSeats.length > 0 ? (
        <OverflowSeatsPanel
          omittedSeats={omittedSeats}
          drawnSeats={drawnSeats}
          onSelect={onSelect}
        />
      ) : (
        <SeatList seats={threadSeats} onSelect={onSelect} expanded={selection.kind === "seats"} />
      )}
    </>
  );
}

function InspectorBody({
  clusters,
  selection,
  onSelect,
  attentionRows,
  onLocateWave,
  onFilterProject,
  canLocateWave,
  onOpenProvider,
  onOpenBeside,
  onStartDraft,
  overview,
  overflow = null,
  unownedTasks = [],
  selectedUnownedTaskId = null,
  onSelectUnowned,
  missingContext = null,
  onRevealMissingOwner,
  onRevealMissingWave,
  onShowAllProjects,
  onShowAllScope,
}: OrbitInspectorProps) {
  const t = useT("constellation");
  if (selection === null) {
    if (selectedUnownedTaskId !== null) {
      const task = unownedTasks.find((entry) => entry.taskId === selectedUnownedTaskId);
      if (task !== undefined) {
        return (
          <UnownedSeatDetail
            task={task}
            onOpenProvider={onOpenProvider}
            onClear={() => onSelectUnowned?.(null)}
          />
        );
      }
      return (
        <MissingSelection
          context={null}
          onClear={() => onSelectUnowned?.(null)}
          onRevealOwner={onRevealMissingOwner}
          onRevealWave={onRevealMissingWave}
          onShowAllProjects={onShowAllProjects}
          onShowAllScope={onShowAllScope}
        />
      );
    }
    return (
      <OverviewPanel
        clusters={clusters}
        overview={overview}
        unownedTasks={unownedTasks}
        onSelect={onSelect}
        onSelectUnowned={onSelectUnowned}
      />
    );
  }
  const resolvedOverflow =
    selection.kind === "seats" || selection.kind === "threads"
      ? (overflow ??
        allocateOrbitVisibility(clusters, {
          seatBudget: seatBudgetForPlotWidth(ORBIT_W),
          scale: 1,
          selection,
        }))
      : null;

  if (selection.kind === "project" || selection.kind === "threads") {
    const cluster = clusters.find((entry) => entry.projectId === selection.projectId);
    if (cluster === undefined) {
      return (
        <MissingSelection
          context={missingContext}
          onClear={() => onSelect(null)}
          onRevealOwner={onRevealMissingOwner}
          onRevealWave={onRevealMissingWave}
          onShowAllProjects={onShowAllProjects}
          onShowAllScope={onShowAllScope}
        />
      );
    }
    const seatsByThread = new Map<string, ConstellationAgentNode[]>();
    for (const seat of cluster.agents) {
      const list = seatsByThread.get(seat.owningThreadId);
      if (list === undefined) seatsByThread.set(seat.owningThreadId, [seat]);
      else list.push(seat);
    }
    const threadRows: ReadonlyArray<ThreadRowItem> = cluster.threads
      .map((node) => ({
        node,
        severity: threadSeverity(node, seatsByThread.get(node.thread.id)),
      }))
      .toSorted(
        (left, right) =>
          severityUrgency(left.severity) - severityUrgency(right.severity) ||
          compareText(left.node.thread.title, right.node.thread.title) ||
          compareText(left.node.thread.id, right.node.thread.id),
      );
    const omittedThreadIds =
      selection.kind === "threads"
        ? (resolvedOverflow?.hiddenThreadIdsByProject.get(cluster.projectId) ?? null)
        : null;
    const omittedThreadSet =
      omittedThreadIds !== null && omittedThreadIds.length > 0 ? new Set(omittedThreadIds) : null;
    const omittedRows =
      omittedThreadSet !== null
        ? threadRows.filter((row) => omittedThreadSet.has(row.node.thread.id))
        : [];
    const drawnRows =
      omittedRows.length > 0 && omittedThreadSet !== null
        ? threadRows.filter((row) => !omittedThreadSet.has(row.node.thread.id))
        : [];
    return (
      <>
        <div className="syn-orbit-kicker">
          {selection.kind === "threads" ? t("Threads not drawn") : t("Project")}
        </div>
        <h2 className="syn-orbit-inspector-title">{cluster.title}</h2>
        <p className="syn-orbit-muted">
          {t(cluster.threads.length === 1 ? "{count} thread" : "{count} threads", {
            count: cluster.threads.length,
          })}{" "}
          ·{" "}
          {t(cluster.agents.length === 1 ? "{count} seat" : "{count} seats", {
            count: cluster.agents.length,
          })}
          {cluster.project?.workspaceRoot ? ` · ${cluster.project.workspaceRoot}` : ""}
        </p>
        <div className="syn-orbit-actions" role="group" aria-label={t("Project actions")}>
          <button
            type="button"
            className="syn-orbit-action"
            onClick={() => onFilterProject(cluster.projectId)}
          >
            {t("Filter to project")}
          </button>
          <button
            type="button"
            className="syn-orbit-action"
            onClick={() => onStartDraft(cluster.projectId)}
          >
            {t("New thread here")}
          </button>
        </div>
        {selection.kind === "threads" ? (
          <p className="syn-orbit-muted">
            {t("The map counts some threads in a +N mark. Select one to place it on the map.")}
          </p>
        ) : null}
        {omittedRows.length > 0 ? (
          <OverflowThreadsPanel
            omittedRows={omittedRows}
            drawnRows={drawnRows}
            onSelect={onSelect}
          />
        ) : (
          <ThreadRowsList
            rows={threadRows}
            label={t("Threads")}
            expanded={selection.kind === "threads"}
            onSelect={onSelect}
          />
        )}
      </>
    );
  }
  const found = findThread(clusters, selection.threadId);
  if (found === null) {
    return (
      <MissingSelection
        context={missingContext}
        onClear={() => onSelect(null)}
        onRevealOwner={onRevealMissingOwner}
        onRevealWave={onRevealMissingWave}
        onShowAllProjects={onShowAllProjects}
        onShowAllScope={onShowAllScope}
      />
    );
  }
  const { cluster, thread } = found;
  const threadSeats = seatsOfThread(cluster, thread.thread.id);
  if (selection.kind === "seat") {
    const seat = threadSeats.find((node) => node.taskId === selection.taskId);
    if (seat === undefined) {
      return (
        <MissingSelection
          context={missingContext}
          onClear={() => onSelect(null)}
          onRevealOwner={onRevealMissingOwner}
          onRevealWave={onRevealMissingWave}
          onShowAllProjects={onShowAllProjects}
          onShowAllScope={onShowAllScope}
        />
      );
    }
    const attention = attentionFor(
      attentionRows,
      (row) =>
        (seat.agent.childThreadId !== null && row.thread.id === seat.agent.childThreadId) ||
        (row.action !== null &&
          seat.agent.operatorPendingActions.some(
            (action) =>
              action.targetThreadId === row.thread.id && action.requestId === row.action?.id,
          )),
    );
    return (
      <SeatDetail
        seat={seat}
        cluster={cluster}
        thread={thread}
        attention={attention}
        onSelect={onSelect}
        onOpenProvider={onOpenProvider}
        onOpenBeside={onOpenBeside}
      />
    );
  }
  if (selection.kind === "path") {
    const collision = cluster.collisions.find(
      (entry) => entry.threadId === selection.threadId && entry.path === selection.path,
    );
    if (collision === undefined) {
      return (
        <MissingSelection
          context={missingContext}
          onClear={() => onSelect(null)}
          onRevealOwner={onRevealMissingOwner}
          onRevealWave={onRevealMissingWave}
          onShowAllProjects={onShowAllProjects}
          onShowAllScope={onShowAllScope}
        />
      );
    }
    return <PathDetail collision={collision} cluster={cluster} onSelect={onSelect} />;
  }
  const attention = attentionFor(
    attentionRows,
    (row) => row.thread.id === thread.thread.id || row.destination === thread.thread.id,
  );
  const omittedIds =
    selection.kind === "seats"
      ? (resolvedOverflow?.hiddenSeatTaskIdsByThread.get(thread.thread.id) ?? null)
      : null;
  const omittedSeatIds = omittedIds !== null && omittedIds.length > 0 ? new Set(omittedIds) : null;
  return (
    <ThreadDetailBody
      cluster={cluster}
      thread={thread}
      threadSeats={threadSeats}
      selection={selection}
      omittedSeatIds={omittedSeatIds}
      attention={attention}
      onSelect={onSelect}
      onLocateWave={onLocateWave}
      canLocateWave={canLocateWave(thread.thread.id)}
      onOpenProvider={onOpenProvider}
      onOpenBeside={onOpenBeside}
    />
  );
}

function MissingSelection({
  context,
  onClear,
  onRevealOwner,
  onRevealWave,
  onShowAllProjects,
  onShowAllScope,
}: {
  readonly context: MissingSelectionContext | null;
  readonly onClear: () => void;
  readonly onRevealOwner?: ((threadId: string) => void) | undefined;
  readonly onRevealWave?: ((threadId: string, waveId?: string | null) => void) | undefined;
  readonly onShowAllProjects?: (() => void) | undefined;
  readonly onShowAllScope?: (() => void) | undefined;
}) {
  const t = useT("constellation");

  if (context?.kind === "seat_completed") {
    const title =
      context.state === "failed"
        ? t("Seat failed")
        : context.state === "stopped"
          ? t("Seat stopped")
          : t("Seat completed");
    return (
      <>
        <div className="syn-orbit-kicker">{t("Selection updated")}</div>
        <h2 className="syn-orbit-inspector-title" data-slot="constellation-missing-event">
          {title}
        </h2>
        <div className="syn-const-detour-card">
          <p className="syn-orbit-status" data-state={context.state}>
            {context.seatTitle}
          </p>
          {context.ownerTitle !== null ? (
            <p className="syn-orbit-muted">
              {t("Owner")}: {context.ownerTitle}
              {context.nested ? ` · ${t("nested delegate")}` : ""}
            </p>
          ) : null}
          <p className="syn-orbit-muted">
            {t(
              "This seat left live totals during your detour. Completed evidence stays separate from current live totals.",
            )}
          </p>
        </div>
        <div className="syn-orbit-actions">
          {context.canRevealOwner && onRevealOwner !== undefined ? (
            <button
              type="button"
              className="syn-orbit-action"
              data-tone="primary"
              onClick={() => onRevealOwner(context.rootThreadId)}
            >
              {t("Reveal owner")}
            </button>
          ) : null}
          {context.canRevealWave && onRevealWave !== undefined ? (
            <button
              type="button"
              className="syn-orbit-action"
              onClick={() => onRevealWave(context.rootThreadId, context.waveId)}
            >
              {t("Review completed wave")}
            </button>
          ) : null}
          <button type="button" className="syn-orbit-action" onClick={onClear}>
            {t("Clear selection")}
          </button>
        </div>
      </>
    );
  }

  if (context?.kind === "outside_project_filter") {
    return (
      <>
        <div className="syn-orbit-kicker">{t("Selection updated")}</div>
        <h2 className="syn-orbit-inspector-title" data-slot="constellation-missing-event">
          {t("Outside project filter")}
        </h2>
        <div className="syn-const-detour-card">
          {context.itemTitle !== null ? (
            <p className="syn-orbit-status">{context.itemTitle}</p>
          ) : null}
          <p className="syn-orbit-muted">
            {t("Belongs to {project}, which is hidden by the active project filter.", {
              project: context.projectTitle,
            })}
          </p>
        </div>
        <div className="syn-orbit-actions">
          {onShowAllProjects !== undefined ? (
            <button
              type="button"
              className="syn-orbit-action"
              data-tone="primary"
              onClick={onShowAllProjects}
            >
              {t("Show all projects")}
            </button>
          ) : null}
          <button type="button" className="syn-orbit-action" onClick={onClear}>
            {t("Clear selection")}
          </button>
        </div>
      </>
    );
  }

  if (context?.kind === "outside_scope") {
    const title = context.reason === "settled" ? t("Thread settled") : t("Thread returned to live");
    return (
      <>
        <div className="syn-orbit-kicker">{t("Selection updated")}</div>
        <h2 className="syn-orbit-inspector-title" data-slot="constellation-missing-event">
          {title}
        </h2>
        <div className="syn-const-detour-card">
          {context.itemTitle !== null ? (
            <p className="syn-orbit-status">{context.itemTitle}</p>
          ) : null}
          <p className="syn-orbit-muted">
            {context.reason === "settled"
              ? t(
                  "This thread left the Live filter during your detour. Completed evidence stays separate from current live totals.",
                )
              : t("This thread became active again and left the Settled filter.")}
          </p>
        </div>
        <div className="syn-orbit-actions">
          {onShowAllScope !== undefined ? (
            <button
              type="button"
              className="syn-orbit-action"
              data-tone="primary"
              onClick={onShowAllScope}
            >
              {t("Show all threads")}
            </button>
          ) : null}
          {context.canRevealWave && context.ownerThreadId !== null && onRevealWave !== undefined ? (
            <button
              type="button"
              className="syn-orbit-action"
              onClick={() => onRevealWave(context.ownerThreadId!, context.waveId)}
            >
              {t("Review completed wave")}
            </button>
          ) : null}
          <button type="button" className="syn-orbit-action" onClick={onClear}>
            {t("Clear selection")}
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="syn-orbit-kicker">{t("Selection")}</div>
      <h2 className="syn-orbit-inspector-title" data-slot="constellation-missing-event">
        {t("No longer in this view")}
      </h2>
      <p className="syn-orbit-muted">
        {t(
          "The selected item left the current filter or finished updating. Nothing was opened or changed.",
        )}
      </p>
      <div className="syn-orbit-actions">
        {context?.canRevealOwner &&
        context.ownerThreadId !== null &&
        onRevealOwner !== undefined ? (
          <button
            type="button"
            className="syn-orbit-action"
            data-tone="primary"
            onClick={() => onRevealOwner(context.ownerThreadId!)}
          >
            {t("Reveal owner")}
          </button>
        ) : null}
        {context?.canRevealWave && context.ownerThreadId !== null && onRevealWave !== undefined ? (
          <button
            type="button"
            className="syn-orbit-action"
            onClick={() => onRevealWave(context.ownerThreadId!)}
          >
            {t("Review completed wave")}
          </button>
        ) : null}
        <button type="button" className="syn-orbit-action" onClick={onClear}>
          {t("Clear selection")}
        </button>
      </div>
    </>
  );
}
