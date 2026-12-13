import type { WireSubagentWorkingSetOp } from "@hobotnica/contracts/cockpitWireTypes";
import { useState, type CSSProperties, type ReactNode } from "react";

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
import { resolveProviderIdentityMeta } from "../../../state/providerOptions.ts";
import { describeAgentStatus } from "../../../state/subagentFormat.ts";
import { ElapsedTimer } from "../../ElapsedTimer.tsx";
import { NeuralTapeSpark } from "../SynapticMeters.tsx";
import {
  SEAT_STATE_LABEL,
  classifySeat,
  orbitSelectionId,
  seatLabel,
  seatSelection,
  seatSeverity,
  seatStateLabel,
  severityUrgency,
  threadSeverity,
  threadStatusLabel,
  type OrbitSelection,
} from "./orbitScene.ts";

const EMPTY_TAPE: ReadonlyArray<never> = [];
const EMPTY_KEYS: ReadonlyArray<string> = [];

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
}: {
  readonly thread: ConstellationThreadNode;
  readonly attention: AttentionInboxRow | null;
  readonly onLocateWave: (threadId: string) => void;
  readonly canLocateWave: boolean;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}) {
  const t = useT("constellation");
  const threadId = thread.thread.id;
  return (
    <div className="syn-orbit-actions" role="group" aria-label={t("Thread actions")}>
      <button
        type="button"
        className="syn-orbit-action"
        data-tone="primary"
        onClick={() => useCockpitStore.getState().selectThread(threadId)}
      >
        {t("Open")}
      </button>
      {onOpenBeside !== undefined ? (
        <button type="button" className="syn-orbit-action" onClick={() => onOpenBeside(threadId)}>
          {t("Open beside")}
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
}: {
  readonly seats: ReadonlyArray<ConstellationAgentNode>;
  readonly onSelect: (selection: OrbitSelection) => void;
  readonly expanded: boolean;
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
      label={t("Seats")}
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

function SeatDetail({
  seat,
  cluster,
  thread,
  attention,
  onOpenProvider,
  onOpenBeside,
}: {
  readonly seat: ConstellationAgentNode;
  readonly cluster: ConstellationCluster;
  readonly thread: ConstellationThreadNode;
  readonly attention: AttentionInboxRow | null;
  readonly onOpenProvider: (instanceId: string) => void;
  readonly onOpenBeside?: ((threadId: string) => void) | undefined;
}) {
  const t = useT("constellation");
  const { agent } = seat;
  // A nested delegate's seat belongs to the thread that reported it, not the listed root.
  const ownerThreadId = agent.owningThreadId;
  const nested = ownerThreadId !== seat.owningThreadId;
  const childShell = useCockpitStore((state) =>
    agent.childThreadId === null ? null : (state.shell.threadsById[agent.childThreadId] ?? null),
  );
  const ownerTitle = useCockpitStore((state) =>
    nested ? (state.shell.threadsById[ownerThreadId]?.title ?? null) : null,
  );
  const tape = useCockpitStore((state) => state.neuralTapeBySeatKey[agent.key] ?? EMPTY_TAPE);
  const pinned = useCockpitStore((state) =>
    (state.pinnedCompareKeysByThreadId[ownerThreadId] ?? EMPTY_KEYS).includes(agent.key),
  );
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
      <dl className="syn-orbit-facts">
        {nested ? (
          <>
            <dt>{t("Owner")}</dt>
            <dd data-slot="constellation-seat-owner">
              {ownerTitle ?? t("Delegate thread")} ·{" "}
              {seat.depth > 1
                ? t("nested delegate, {count} levels deep", { count: seat.depth })
                : t("nested delegate")}
            </dd>
          </>
        ) : null}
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
        <button
          type="button"
          className="syn-orbit-action"
          data-tone="primary"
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
        <button
          type="button"
          className="syn-orbit-action"
          onClick={() => useCockpitStore.getState().selectThread(ownerThreadId)}
        >
          {t("Open owner")}
        </button>
        {onOpenBeside !== undefined ? (
          <button
            type="button"
            className="syn-orbit-action"
            onClick={() => onOpenBeside(ownerThreadId)}
          >
            {t("Open owner beside")}
          </button>
        ) : null}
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

export function OrbitInspector(props: OrbitInspectorProps) {
  const t = useT("constellation");
  const selectedKey = props.selection === null ? "overview" : orbitSelectionId(props.selection);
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
}: OrbitInspectorProps) {
  const t = useT("constellation");
  if (selection === null) {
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
      </>
    );
  }
  if (selection.kind === "project" || selection.kind === "threads") {
    const cluster = clusters.find((entry) => entry.projectId === selection.projectId);
    if (cluster === undefined) return <MissingSelection onClear={() => onSelect(null)} />;
    const seatsByThread = new Map<string, ConstellationAgentNode[]>();
    for (const seat of cluster.agents) {
      const list = seatsByThread.get(seat.owningThreadId);
      if (list === undefined) seatsByThread.set(seat.owningThreadId, [seat]);
      else list.push(seat);
    }
    const threadRows = cluster.threads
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
        <CappedList
          items={threadRows}
          label={t("Threads")}
          kind="threads"
          expandedByDefault={selection.kind === "threads"}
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
      </>
    );
  }
  const found = findThread(clusters, selection.threadId);
  if (found === null) return <MissingSelection onClear={() => onSelect(null)} />;
  const { cluster, thread } = found;
  const threadSeats = seatsOfThread(cluster, thread.thread.id);
  if (selection.kind === "seat") {
    const seat = threadSeats.find((node) => node.taskId === selection.taskId);
    if (seat === undefined) return <MissingSelection onClear={() => onSelect(null)} />;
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
        onOpenProvider={onOpenProvider}
        onOpenBeside={onOpenBeside}
      />
    );
  }
  if (selection.kind === "path") {
    const collision = cluster.collisions.find(
      (entry) => entry.threadId === selection.threadId && entry.path === selection.path,
    );
    if (collision === undefined) return <MissingSelection onClear={() => onSelect(null)} />;
    return <PathDetail collision={collision} cluster={cluster} onSelect={onSelect} />;
  }
  const attention = attentionFor(
    attentionRows,
    (row) => row.thread.id === thread.thread.id || row.destination === thread.thread.id,
  );
  const model = thread.thread.modelSelection;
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
        canLocateWave={canLocateWave(thread.thread.id)}
        onOpenBeside={onOpenBeside}
      />
      {selection.kind === "seats" ? (
        <p className="syn-orbit-muted">
          {t("The map counts some seats in a +N mark. Select one to place it on the map.")}
        </p>
      ) : null}
      <SeatList seats={threadSeats} onSelect={onSelect} expanded={selection.kind === "seats"} />
    </>
  );
}

function MissingSelection({ onClear }: { readonly onClear: () => void }) {
  const t = useT("constellation");
  return (
    <>
      <div className="syn-orbit-kicker">{t("Selection")}</div>
      <h2 className="syn-orbit-inspector-title">{t("No longer in this view")}</h2>
      <p className="syn-orbit-muted">
        {t(
          "The selected item left the current filter or finished updating. Nothing was opened or changed.",
        )}
      </p>
      <div className="syn-orbit-actions">
        <button type="button" className="syn-orbit-action" onClick={onClear}>
          {t("Clear selection")}
        </button>
      </div>
    </>
  );
}
