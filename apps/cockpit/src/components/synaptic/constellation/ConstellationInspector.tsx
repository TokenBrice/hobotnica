import type { WireSubagentWorkingSetOp } from "@hobotnica/contracts/cockpitWireTypes";
import { X } from "lucide-react";
import {
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";

import "../../../styles/synaptic-constellation-field.css";
import { useT } from "../../../i18n/index.ts";
import type { AttentionInboxRow } from "../../../state/attentionInbox.ts";
import { formatCompactTokens } from "../../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../../state/cockpitStore.ts";
import type {
  ConstellationAgentNode,
  ConstellationCollision,
  ConstellationSystem,
  ConstellationThreadNode,
} from "../../../state/constellationSelectors.ts";
import type { FleetTask } from "../../../state/fleetIndex.ts";
import { resolveProviderIdentityMeta } from "../../../state/providerOptions.ts";
import { findChildAttentionOwner } from "../../../state/shellReducer.ts";
import { describeAgentStatus } from "../../../state/subagentFormat.ts";
import { usePinnedSeatKeys } from "../../../state/usePinnedSeatKeys.ts";
import { ElapsedTimer } from "../../ElapsedTimer.tsx";
import { NeuralTapeSpark } from "../SynapticMeters.tsx";
import {
  isNarrowConstellationViewport,
  subscribeNarrowConstellationViewport,
} from "./constellationPainter.ts";
import {
  SEAT_STATE_LABEL,
  classifySeat,
  commandTierLabel,
  directOwnerThreadId,
  seatLabel,
  seatSelection,
  seatSeverity,
  seatStateLabel,
  selectionMarkId,
  severityUrgency,
  threadSeverity,
  threadStatusLabel,
  type ConstellationSelection,
} from "./constellationScene.ts";

const EMPTY_TAPE: ReadonlyArray<never> = [];
const LIST_PREVIEW = 12;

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

export function paneSlotsFromOrder(
  order: ReadonlyArray<string | null>,
): Readonly<Record<string, PaneSlotNumber>> {
  const slots: Record<string, PaneSlotNumber> = {};
  for (let i = 0; i < Math.min(3, order.length); i += 1) {
    const id = order[i];
    if (typeof id === "string" && id.length > 0 && slots[id] === undefined) {
      slots[id] = (i + 1) as PaneSlotNumber;
    }
  }
  return slots;
}

function formatPaneNumber(pane: PaneSlotNumber): string {
  return String(pane).padStart(2, "0");
}

function PaneTicks({ pane }: { readonly pane: PaneSlotNumber }) {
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

export function inspectSeat(node: ConstellationAgentNode): void {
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

const DIRECTORY_RELATION: Readonly<Record<"same" | "different" | "unknown", string>> = {
  same: "Same working directory",
  different: "Different working directories",
  unknown: "Working directory unknown for at least one editor",
};

function compareText(left: string, right: string): number {
  return left.localeCompare(right) || (left < right ? -1 : left > right ? 1 : 0);
}

function relationOfDirectories(
  cwds: ReadonlyArray<string | null>,
): "same" | "different" | "unknown" {
  if (cwds.some((cwd) => cwd === null)) return "unknown";
  return new Set(cwds).size <= 1 ? "same" : "different";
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

function OwnerBreadcrumb({
  system,
  paneNumber,
  hasDraft,
  onSelect,
  seatText,
  nestedOwner,
}: {
  readonly system: ConstellationSystem;
  readonly paneNumber: PaneSlotNumber | null;
  readonly hasDraft: boolean;
  readonly onSelect: (selection: ConstellationSelection) => void;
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
      <div className="syn-const-owner-head">
        {paneNumber !== null ? (
          <span className="syn-const-pane-badge" data-slot="constellation-pane-badge">
            {formatPaneNumber(paneNumber)}
          </span>
        ) : null}
        <span>{system.projectTitle}</span>
        {paneNumber !== null ? <PaneTicks pane={paneNumber} /> : null}
      </div>
      <button
        type="button"
        className="syn-const-owner-link"
        data-level="thread"
        onClick={() => onSelect({ kind: "thread", threadId: system.thread.thread.id })}
      >
        {system.thread.thread.title}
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

function CappedSeatList({
  items,
  label,
  expandedByDefault,
  renderItem,
}: {
  readonly items: ReadonlyArray<ConstellationAgentNode>;
  readonly label: string;
  readonly expandedByDefault: boolean;
  readonly renderItem: (item: ConstellationAgentNode, index: number) => ReactNode;
}) {
  const t = useT("constellation");
  const [expanded, setExpanded] = useState(expandedByDefault);
  const shown = expanded ? items : items.slice(0, LIST_PREVIEW);
  return (
    <>
      <ul className="syn-orbit-seat-list" aria-label={label}>
        {shown.map((item, index) => (
          <li key={item.taskId}>{renderItem(item, index)}</li>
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
            : t("Show all {count} seats", { count: items.length })}
        </button>
      ) : null}
    </>
  );
}

function SeatList({
  seats,
  onSelect,
  expanded,
  label,
}: {
  readonly seats: ReadonlyArray<ConstellationAgentNode>;
  readonly onSelect: (selection: ConstellationSelection) => void;
  readonly expanded: boolean;
  readonly label?: string | undefined;
}) {
  const t = useT("constellation");
  if (seats.length === 0) {
    return <p className="syn-orbit-muted">{t("No active child agents")}</p>;
  }
  const ordered = seats.toSorted(
    (left, right) =>
      severityUrgency(seatSeverity(classifySeat(left.agent))) -
        severityUrgency(seatSeverity(classifySeat(right.agent))) ||
      compareText(left.agent.subagentId, right.agent.subagentId) ||
      compareText(left.taskId, right.taskId),
  );
  return (
    <CappedSeatList
      items={ordered}
      label={label ?? t("Seats")}
      expandedByDefault={expanded}
      renderItem={(seat, index) => {
        const state = classifySeat(seat.agent);
        const identity = resolveProviderIdentityMeta(
          seat.agent.providerDriver,
          seat.agent.providerInstanceId,
        );
        return (
          <button
            type="button"
            className="syn-orbit-seat-row"
            data-state={state}
            data-seat-row={seat.taskId}
            onClick={() => onSelect(seatSelection(seat))}
          >
            <span
              className="syn-orbit-provider-mark"
              style={{ "--orbit-provider": identity.colorVar } as CSSProperties}
              aria-hidden="true"
            />
            <span>{seatLabel(seat)}</span>
            <small>{String(index + 1).padStart(2, "0")}</small>
            <span className="syn-orbit-seat-state">{seatStateLabel(state, t)}</span>
          </button>
        );
      }}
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
  readonly onSelect: (selection: ConstellationSelection) => void;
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
          <span aria-hidden="true">→</span>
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

function CardHeader({
  kicker,
  title,
  onClose,
  titleClassName,
}: {
  readonly kicker: string;
  readonly title: string;
  readonly onClose: () => void;
  readonly titleClassName?: string;
}) {
  const t = useT("constellation");
  return (
    <div className="syn-star-inspector-head">
      <div className="syn-star-inspector-head-copy">
        <div className="syn-orbit-kicker">{kicker}</div>
        <h2
          className={
            titleClassName
              ? `syn-orbit-inspector-title ${titleClassName}`
              : "syn-orbit-inspector-title"
          }
        >
          {title}
        </h2>
      </div>
      <button
        type="button"
        className="syn-star-inspector-close"
        data-slot="constellation-inspector-close"
        aria-label={t("Close inspector")}
        title={t("Close inspector")}
        onClick={onClose}
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

function WatchLink({
  peer,
  incoming = false,
  visit,
}: {
  readonly peer: ConstellationSystem["watchTargets"][number];
  readonly incoming?: boolean;
  readonly visit: (threadId: string, beside: boolean) => void;
}) {
  const t = useT("constellation");
  return (
    <button
      type="button"
      className="syn-const-origin syn-const-watch"
      data-slot={incoming ? "constellation-watcher" : "constellation-watch-target"}
      data-thread-id={peer.threadId}
      title={t("Shift+click to open beside")}
      onClick={(event) => visit(peer.threadId, event.shiftKey)}
    >
      <span>{incoming ? t("Watched by {title}", { title: peer.title }) : peer.title}</span>
      {peer.watchCount > 1 ? <span>×{peer.watchCount}</span> : null}
      {peer.wakeGroups.map((group) => (
        <span
          key={group}
          className="syn-const-wake-group"
          title={t("Wake group {group}", { group })}
        >
          {group}
        </span>
      ))}
    </button>
  );
}

function ThreadDetailBody({
  system,
  systems,
  selection,
  onRevealThread,
  hiddenSeatIds,
  showMapOverflowHint,
  attentionRows,
  onSelect,
  onClose,
  onLocateWave,
  canLocateWave,
  onOpenProvider,
  onOpenBeside,
}: {
  readonly system: ConstellationSystem;
  readonly systems: ReadonlyArray<ConstellationSystem>;
  readonly selection: Extract<ConstellationSelection, { readonly kind: "thread" | "seats" }>;
  readonly onRevealThread?: ((threadId: string) => void) | undefined;
  readonly hiddenSeatIds: ReadonlySet<string> | null;
  readonly showMapOverflowHint: boolean;
  readonly attentionRows: ReadonlyArray<AttentionInboxRow>;
  readonly onSelect: (selection: ConstellationSelection) => void;
  readonly onClose: () => void;
  readonly onLocateWave: (threadId: string) => void;
  readonly canLocateWave: boolean;
  readonly onOpenProvider: (instanceId: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}) {
  const t = useT("constellation");
  const { thread, agents, launcher, launchedByThreadId, launchedThreads } = system;
  const tier = commandTierLabel(system.chiefOfStaffScope, t);
  const visit = (threadId: string, beside: boolean, open = false) => {
    const state = useCockpitStore.getState();
    if (beside) (onOpenBeside ?? state.openThreadBeside)(threadId);
    else if (!open && systems.some((entry) => entry.thread.thread.id === threadId)) {
      onSelect({ kind: "thread", threadId });
      onRevealThread?.(threadId);
    } else state.selectThread(threadId);
  };
  const { paneNumber, allPanesOccupied, hasDraft } = useDestinationPane(thread.thread.id);
  const attention = useCockpitStore((state) =>
    attentionFor(
      attentionRows,
      (row) =>
        row.thread.id === thread.thread.id ||
        row.destination === thread.thread.id ||
        findChildAttentionOwner(state.shell.threadsById, row.thread) === thread.thread.id,
    ),
  );
  const omittedSeats =
    selection.kind === "seats" && hiddenSeatIds !== null
      ? agents.filter((seat) => hiddenSeatIds.has(seat.taskId))
      : [];
  const drawnSeats =
    omittedSeats.length > 0 && hiddenSeatIds !== null
      ? agents.filter((seat) => !hiddenSeatIds.has(seat.taskId))
      : [];
  const tokenSummary =
    system.tokenTotal > 0
      ? ` · ${t("{tokens} tok", { tokens: formatCompactTokens(system.tokenTotal) })}`
      : "";
  return (
    <>
      <CardHeader
        kicker={
          selection.kind === "seats"
            ? `${system.projectTitle} / ${t("Seats not drawn")}`
            : system.projectTitle
        }
        title={thread.thread.title}
        onClose={onClose}
      />
      {tier !== null ? (
        <strong className="syn-const-tier" data-scope={system.chiefOfStaffScope}>
          {tier}
        </strong>
      ) : null}
      {launchedByThreadId !== null ? (
        <button
          type="button"
          className="syn-const-origin"
          data-slot="constellation-launcher"
          disabled={launcher?.deletedAt != null}
          title={
            launcher?.deletedAt != null
              ? t("Launcher no longer available")
              : t("Shift+click to open beside")
          }
          onClick={(event) => visit(launchedByThreadId, event.shiftKey)}
        >
          {t("Launched by {title}", { title: launcher?.title || launchedByThreadId })}
        </button>
      ) : null}
      {system.watchedBy.map((watcher) => (
        <WatchLink key={watcher.threadId} peer={watcher} incoming visit={visit} />
      ))}
      <p className="syn-orbit-status" data-severity={threadSeverity(thread, agents)}>
        {threadStatusLabel(thread, t)} ·{" "}
        {t(agents.length === 1 ? "{count} seat" : "{count} seats", { count: agents.length })}
        {tokenSummary}
      </p>
      <OwnerBreadcrumb
        system={system}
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
        <dd>{thread.thread.modelSelection.model}</dd>
        <dt>{t("Branch")}</dt>
        <dd>{thread.thread.branch ?? t("No branch")}</dd>
        <dt>{t("Path")}</dt>
        <dd className="syn-orbit-path">
          {thread.thread.worktreePath ?? system.project?.workspaceRoot ?? t("Project root")}
        </dd>
      </dl>
      {system.unreportedTaskCount > 0 ? (
        <p className="syn-orbit-muted">
          {t("{count} not loaded", { count: system.unreportedTaskCount })}
        </p>
      ) : null}
      <ThreadActions
        thread={thread}
        attention={attention}
        onLocateWave={onLocateWave}
        canLocateWave={canLocateWave}
        onOpenBeside={onOpenBeside}
        paneNumber={paneNumber}
        allPanesOccupied={allPanesOccupied}
      />
      {system.watchTargets.length > 0 ? (
        <section className="syn-const-launches" data-slot="constellation-active-watches">
          <h3 className="syn-orbit-kicker">{t("Active watches")}</h3>
          {system.watchTargets.map((target) => (
            <WatchLink key={target.threadId} peer={target} visit={visit} />
          ))}
        </section>
      ) : null}
      {tier !== null || launchedThreads.length > 0 ? (
        <section className="syn-const-launches" data-slot="constellation-launches">
          <h3 className="syn-orbit-kicker">{t("Launched Orchestrators")}</h3>
          {launchedThreads.length === 0 ? (
            <p className="syn-orbit-muted">{t("No launches loaded")}</p>
          ) : null}
          {launchedThreads.map((child) => (
            <div
              className="syn-const-launch"
              key={child.thread.id}
              data-thread-id={child.thread.id}
            >
              <button
                type="button"
                className="syn-const-owner-link"
                title={t("Shift+click to open beside")}
                onClick={(event) => visit(child.thread.id, event.shiftKey)}
              >
                {child.thread.title}
              </button>
              <span className="syn-orbit-status" data-severity={threadSeverity(child)}>
                {threadStatusLabel(child, t)}
              </span>
              <button
                type="button"
                className="syn-orbit-action"
                title={t("Shift+click to open beside")}
                aria-label={t("Open {title}", { title: child.thread.title })}
                onClick={(event) => visit(child.thread.id, event.shiftKey, true)}
              >
                {t("Open")}
              </button>
            </div>
          ))}
        </section>
      ) : null}
      {selection.kind === "seats" && showMapOverflowHint ? (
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
        <SeatList seats={agents} onSelect={onSelect} expanded={selection.kind === "seats"} />
      )}
    </>
  );
}

function SeatDetailBody({
  seat,
  system,
  attention,
  onSelect,
  onClose,
  onOpenProvider,
  onOpenBeside,
}: {
  readonly seat: ConstellationAgentNode;
  readonly system: ConstellationSystem;
  readonly attention: AttentionInboxRow | null;
  readonly onSelect: (selection: ConstellationSelection) => void;
  readonly onClose: () => void;
  readonly onOpenProvider: (instanceId: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}) {
  const t = useT("constellation");
  const { agent } = seat;
  const ownerThreadId = directOwnerThreadId(seat);
  const nested = ownerThreadId !== seat.owningThreadId;
  const childShell = useCockpitStore((state) =>
    agent.childThreadId === null ? null : (state.shell.threadsById[agent.childThreadId] ?? null),
  );
  const ownerShell = useCockpitStore((state) =>
    nested ? (state.shell.threadsById[ownerThreadId] ?? null) : system.thread.thread,
  );
  const tape = useCockpitStore((state) => state.neuralTapeBySeatKey[agent.key] ?? EMPTY_TAPE);
  const pinned = usePinnedSeatKeys(ownerThreadId).includes(agent.key);
  const { paneNumber, allPanesOccupied, hasDraft } = useDestinationPane(ownerThreadId);
  const status = describeAgentStatus(agent, childShell);
  const state = classifySeat(agent);
  const stateText = seatStateLabel(state, t);
  const detailText = status.detail;
  const activity = agent.isActive ? (agent.currentActivityLabel ?? agent.activeToolName) : null;
  const paths = [...new Set(agent.workingSet.map((entry) => entry.path))].slice(0, 3);

  return (
    <>
      <CardHeader
        kicker={`${system.projectTitle} / ${system.thread.thread.title}`}
        title={seatLabel(seat)}
        onClose={onClose}
      />
      <p className="syn-orbit-status" data-state={state}>
        {stateText}
        {detailText && status.detail !== SEAT_STATE_LABEL[state] && detailText !== stateText
          ? ` · ${detailText}`
          : ""}
      </p>
      <OwnerBreadcrumb
        system={system}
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
            width={176}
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
            <span aria-hidden="true">→</span>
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

function PathDetailBody({
  collision,
  system,
  onSelect,
  onClose,
}: {
  readonly collision: ConstellationCollision;
  readonly system: ConstellationSystem;
  readonly onSelect: (selection: ConstellationSelection) => void;
  readonly onClose: () => void;
}) {
  const t = useT("constellation");
  const editors = collision.taskIds
    .map((taskId) => system.agents.find((node) => node.taskId === taskId))
    .filter((node): node is ConstellationAgentNode => node !== undefined);
  const relation = relationOfDirectories(editors.map((node) => node.cwd));
  return (
    <>
      <CardHeader
        kicker={t("Shared edit path")}
        title={collision.path}
        titleClassName="syn-orbit-path"
        onClose={onClose}
      />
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

function OverflowCollisionsDetailBody({
  collisions,
  system,
  onSelect,
  onClose,
}: {
  readonly collisions: ReadonlyArray<ConstellationCollision>;
  readonly system: ConstellationSystem;
  readonly onSelect: (selection: ConstellationSelection) => void;
  readonly onClose: () => void;
}) {
  const t = useT("constellation");
  return (
    <>
      <CardHeader
        kicker={t("Shared edit in overflow")}
        title={system.thread.thread.title}
        onClose={onClose}
      />
      <p className="syn-orbit-status" data-severity="attention">
        {t(
          collisions.length === 1
            ? "{count} shared edit path in overflow"
            : "{count} shared edit paths in overflow",
          { count: collisions.length },
        )}
      </p>
      <p className="syn-orbit-muted">
        {t(
          "These paths involve subagents omitted from the map. Select a path to inspect every editor.",
        )}
      </p>
      <ul
        className="syn-orbit-seat-list"
        data-slot="constellation-overflow-collisions"
        aria-label={t("Shared edit paths in overflow")}
      >
        {collisions.map((collision) => {
          const editorCount = collision.seatTitles.length;
          return (
            <li key={`${collision.threadId}:${collision.path}`}>
              <button
                type="button"
                className="syn-orbit-seat-row"
                data-state="needs_you"
                data-overflow-collision-path={collision.path}
                onClick={() =>
                  onSelect({
                    kind: "path",
                    threadId: collision.threadId,
                    path: collision.path,
                  })
                }
              >
                <span className="syn-orbit-path min-w-0 flex-1 truncate">{collision.path}</span>
                <small className="syn-orbit-seat-state">
                  {t(editorCount === 1 ? "{count} editor" : "{count} editors", {
                    count: editorCount,
                  })}
                </small>
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function UnownedDetailBody({
  task,
  allTasks,
  onSelectUnowned,
  onOpenProvider,
  onClose,
}: {
  readonly task: FleetTask | null;
  readonly allTasks: ReadonlyArray<FleetTask>;
  readonly onSelectUnowned: (taskId: string | null) => void;
  readonly onOpenProvider: (instanceId: string) => void;
  readonly onClose: () => void;
}) {
  const t = useT("constellation");
  if (task === null) {
    return (
      <>
        <CardHeader
          kicker={t("Ownership unresolved")}
          title={t(allTasks.length === 1 ? "{count} seat" : "{count} seats", {
            count: allTasks.length,
          })}
          onClose={onClose}
        />
        <p className="syn-orbit-muted">
          {t("Direct owner thread is not loaded. No route is drawn.")}
        </p>
        <ul className="syn-orbit-seat-list" aria-label={t("Seats without a known owner")}>
          {allTasks.map((entry) => {
            const state = classifySeat(entry.agent);
            const title = entry.agent.role
              ? `${entry.agent.role} · ${entry.agent.title}`
              : entry.agent.title;
            return (
              <li key={entry.taskId}>
                <button
                  type="button"
                  className="syn-orbit-seat-row"
                  data-state={state}
                  data-unowned-row={entry.taskId}
                  onClick={() => onSelectUnowned(entry.taskId)}
                >
                  <span>{title}</span>
                  <span className="syn-orbit-seat-state">{seatStateLabel(state, t)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </>
    );
  }

  const { agent } = task;
  const state = classifySeat(agent);
  const title = agent.role ? `${agent.role} · ${agent.title}` : agent.title;
  const activity = agent.isActive ? (agent.currentActivityLabel ?? agent.activeToolName) : null;
  const paths = [...new Set(agent.workingSet.map((entry) => entry.path))].slice(0, 3);
  return (
    <>
      <CardHeader kicker={t("Ownership unresolved")} title={title} onClose={onClose} />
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
    </>
  );
}

function MissingSelectionBody({
  context,
  onClear,
  onRevealOwner,
  onRevealWave,
  onShowAllScope,
}: {
  readonly context: MissingSelectionContext | null;
  readonly onClear: () => void;
  readonly onRevealOwner?: ((threadId: string) => void) | undefined;
  readonly onRevealWave?: ((threadId: string, waveId?: string | null) => void) | undefined;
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
        <CardHeader kicker={t("Selection updated")} title={title} onClose={onClear} />
        <div className="syn-const-detour-card" data-slot="constellation-missing-event">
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

  if (context?.kind === "outside_scope") {
    const title = context.reason === "settled" ? t("Thread settled") : t("Thread returned to live");
    return (
      <>
        <CardHeader kicker={t("Selection updated")} title={title} onClose={onClear} />
        <div className="syn-const-detour-card" data-slot="constellation-missing-event">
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
      <CardHeader kicker={t("Selection")} title={t("No longer in this view")} onClose={onClear} />
      <p className="syn-orbit-muted" data-slot="constellation-missing-event">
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

export interface ConstellationInspectorProps {
  readonly systems: ReadonlyArray<ConstellationSystem>;
  readonly selection: ConstellationSelection | null;
  readonly onSelect: (selection: ConstellationSelection | null) => void;
  readonly onRevealThread?: (threadId: string) => void;
  readonly onDismiss?: (() => void) | undefined;
  readonly showMapOverflowHint?: boolean | undefined;
  readonly attentionRows: ReadonlyArray<AttentionInboxRow>;
  readonly onLocateWave: (threadId: string) => void;
  readonly canLocateWave: (threadId: string) => boolean;
  readonly onOpenProvider: (instanceId: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
  readonly hiddenSeatIdsByThread?: ReadonlyMap<string, ReadonlyArray<string>> | undefined;
  readonly overflowCollisionsByThread?:
    | ReadonlyMap<string, ReadonlyArray<ConstellationCollision>>
    | undefined;
  readonly unownedTasks?: ReadonlyArray<FleetTask> | undefined;
  readonly selectedUnownedTaskId?: string | null | undefined;
  readonly onSelectUnowned?: ((taskId: string | null) => void) | undefined;
  readonly missingContext?: MissingSelectionContext | null | undefined;
  readonly onRevealMissingOwner?: ((threadId: string) => void) | undefined;
  readonly onRevealMissingWave?: ((threadId: string, waveId?: string | null) => void) | undefined;
  readonly onShowAllScope?: (() => void) | undefined;
  readonly portRef?: RefObject<HTMLSpanElement | null> | undefined;
}

/** On-demand floating chamfered HUD card: unmounted when nothing is selected. */
export function ConstellationInspector({
  systems,
  selection,
  onSelect,
  onRevealThread,
  onDismiss,
  showMapOverflowHint = true,
  attentionRows,
  onLocateWave,
  canLocateWave,
  onOpenProvider,
  onOpenBeside,
  hiddenSeatIdsByThread,
  overflowCollisionsByThread,
  unownedTasks = [],
  selectedUnownedTaskId = null,
  onSelectUnowned,
  missingContext = null,
  onRevealMissingOwner,
  onRevealMissingWave,
  onShowAllScope,
  portRef,
}: ConstellationInspectorProps) {
  const t = useT("constellation");
  const narrowSheet = useSyncExternalStore(
    subscribeNarrowConstellationViewport,
    isNarrowConstellationViewport,
    () => false,
  );
  if (selection === null && selectedUnownedTaskId === null) return null;

  const dismiss = () => {
    if (onDismiss !== undefined) {
      onDismiss();
      return;
    }
    onSelect(null);
    onSelectUnowned?.(null);
  };

  const selectedKey =
    selection !== null ? selectionMarkId(selection) : `unowned:${selectedUnownedTaskId}`;

  let content: ReactNode;
  if (selection === null && selectedUnownedTaskId !== null) {
    if (selectedUnownedTaskId === "__list__") {
      content = (
        <UnownedDetailBody
          task={null}
          allTasks={unownedTasks}
          onSelectUnowned={(id) => onSelectUnowned?.(id)}
          onOpenProvider={onOpenProvider}
          onClose={dismiss}
        />
      );
    } else {
      const task = unownedTasks.find((entry) => entry.taskId === selectedUnownedTaskId);
      content =
        task !== undefined ? (
          <UnownedDetailBody
            task={task}
            allTasks={unownedTasks}
            onSelectUnowned={(id) => onSelectUnowned?.(id)}
            onOpenProvider={onOpenProvider}
            onClose={dismiss}
          />
        ) : (
          <MissingSelectionBody
            context={null}
            onClear={dismiss}
            onRevealOwner={onRevealMissingOwner}
            onRevealWave={onRevealMissingWave}
            onShowAllScope={onShowAllScope}
          />
        );
    }
  } else if (selection !== null) {
    const system = systems.find((entry) => entry.thread.thread.id === selection.threadId);
    if (system === undefined) {
      content = (
        <MissingSelectionBody
          context={missingContext}
          onClear={dismiss}
          onRevealOwner={onRevealMissingOwner}
          onRevealWave={onRevealMissingWave}
          onShowAllScope={onShowAllScope}
        />
      );
    } else if (selection.kind === "seat") {
      const seat = system.agents.find((node) => node.taskId === selection.taskId);
      if (seat === undefined) {
        content = (
          <MissingSelectionBody
            context={missingContext}
            onClear={dismiss}
            onRevealOwner={onRevealMissingOwner}
            onRevealWave={onRevealMissingWave}
            onShowAllScope={onShowAllScope}
          />
        );
      } else {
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
        content = (
          <SeatDetailBody
            seat={seat}
            system={system}
            attention={attention}
            onSelect={onSelect}
            onClose={dismiss}
            onOpenProvider={onOpenProvider}
            onOpenBeside={onOpenBeside}
          />
        );
      }
    } else if (selection.kind === "path") {
      const collision = system.collisions.find(
        (entry) => entry.threadId === selection.threadId && entry.path === selection.path,
      );
      content =
        collision !== undefined ? (
          <PathDetailBody
            collision={collision}
            system={system}
            onSelect={onSelect}
            onClose={dismiss}
          />
        ) : (
          <MissingSelectionBody
            context={missingContext}
            onClear={dismiss}
            onRevealOwner={onRevealMissingOwner}
            onRevealWave={onRevealMissingWave}
            onShowAllScope={onShowAllScope}
          />
        );
    } else if (selection.kind === "overflow-collisions") {
      const overflowList =
        overflowCollisionsByThread?.get(system.thread.thread.id) ?? system.collisions;
      content =
        overflowList.length > 0 ? (
          <OverflowCollisionsDetailBody
            collisions={overflowList}
            system={system}
            onSelect={onSelect}
            onClose={dismiss}
          />
        ) : (
          <MissingSelectionBody
            context={missingContext}
            onClear={dismiss}
            onRevealOwner={onRevealMissingOwner}
            onRevealWave={onRevealMissingWave}
            onShowAllScope={onShowAllScope}
          />
        );
    } else {
      const hiddenList = hiddenSeatIdsByThread?.get(system.thread.thread.id) ?? null;
      const hiddenSeatIds =
        hiddenList !== null && hiddenList.length > 0 ? new Set(hiddenList) : null;
      content = (
        <ThreadDetailBody
          system={system}
          systems={systems}
          selection={selection}
          onRevealThread={onRevealThread}
          hiddenSeatIds={hiddenSeatIds}
          showMapOverflowHint={showMapOverflowHint}
          attentionRows={attentionRows}
          onSelect={onSelect}
          onClose={dismiss}
          onLocateWave={onLocateWave}
          canLocateWave={canLocateWave(system.thread.thread.id)}
          onOpenProvider={onOpenProvider}
          onOpenBeside={onOpenBeside}
        />
      );
    }
  }

  return (
    <aside className="syn-star-inspector-host" data-constellation-chrome="true">
      <section
        key={selectedKey}
        className="syn-star-inspector-card"
        data-slot="constellation-inspector"
        data-selection={selectedKey}
        aria-label={t("Selection details")}
        aria-live="polite"
      >
        <span
          ref={portRef}
          className="syn-star-inspector-port"
          data-slot="constellation-inspector-port"
          data-port-edge={narrowSheet ? "top" : "left"}
          aria-hidden="true"
        />
        {content}
      </section>
    </aside>
  );
}
