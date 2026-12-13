import { useState, type CSSProperties, type ReactNode } from "react";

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
  type OrbitSelection,
  type OrbitSeverity,
} from "./orbitScene.ts";

const EMPTY_TAPE: ReadonlyArray<never> = [];
const EMPTY_KEYS: ReadonlyArray<string> = [];

function countWord(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function threadStatusWord(node: ConstellationThreadNode): string {
  if (node.status.label !== null) return node.status.label;
  return node.settled ? "Settled" : "Idle";
}

function threadSeverity(node: ConstellationThreadNode): OrbitSeverity {
  if (node.tone === "failed") return "failed";
  if (node.tone === "needs_you") return "attention";
  if (node.tone === "running") return "active";
  return "quiet";
}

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

/** Failures, then requests, then the rest; working and idle churn never reorders a list. */
function urgency(severity: OrbitSeverity): number {
  return severity === "failed" ? 0 : severity === "attention" ? 1 : 2;
}

const LIST_PREVIEW = 12;

/** A scoped list that opens on its most urgent rows; every row stays one action away. */
function CappedList<T>({
  items,
  label,
  noun,
  expandedByDefault,
  itemKey,
  renderItem,
}: {
  readonly items: ReadonlyArray<T>;
  readonly label: string;
  readonly noun: string;
  readonly expandedByDefault: boolean;
  readonly itemKey: (item: T) => string;
  readonly renderItem: (item: T, index: number) => ReactNode;
}) {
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
          {expanded ? `Show first ${LIST_PREVIEW}` : `Show all ${items.length} ${noun}`}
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
        {identity.label} · instance unknown
      </span>
    );
  }
  return (
    <button
      type="button"
      className="syn-orbit-provider"
      data-provider={instanceId}
      onClick={() => onOpenProvider(instanceId)}
      aria-label={`Open ${label} in Neural Grid`}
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
  if (row === null) return null;
  return (
    <button
      type="button"
      className="syn-orbit-action"
      data-tone="attention"
      onClick={() => useCockpitStore.getState().jumpToAttention(row.destination, row.focus)}
    >
      Review request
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
  const threadId = thread.thread.id;
  return (
    <div className="syn-orbit-actions" role="group" aria-label="Thread actions">
      <button
        type="button"
        className="syn-orbit-action"
        data-tone="primary"
        onClick={() => useCockpitStore.getState().selectThread(threadId)}
      >
        Open
      </button>
      {onOpenBeside !== undefined ? (
        <button type="button" className="syn-orbit-action" onClick={() => onOpenBeside(threadId)}>
          Open beside
        </button>
      ) : null}
      <button
        type="button"
        className="syn-orbit-action"
        disabled={!canLocateWave}
        title={canLocateWave ? undefined : "No wave is loaded for this thread"}
        onClick={() => onLocateWave(threadId)}
      >
        Locate wave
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
  if (seats.length === 0) return <p className="syn-orbit-muted">No child seats in this view.</p>;
  const rows = seats
    .map((seat) => ({ seat, state: classifySeat(seat.agent) }))
    .toSorted(
      (left, right) => urgency(seatSeverity(left.state)) - urgency(seatSeverity(right.state)),
    );
  return (
    <CappedList
      items={rows}
      label="Seats"
      noun="seats"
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
          <span className="syn-orbit-seat-state">{SEAT_STATE_LABEL[state]}</span>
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
  const activity = agent.isActive ? (agent.currentActivityLabel ?? agent.activeToolName) : null;
  const paths = [...new Set(agent.workingSet.map((entry) => entry.path))].slice(0, 3);
  return (
    <>
      <div className="syn-orbit-kicker">
        {cluster.title} / {thread.thread.title}
      </div>
      <h2 className="syn-orbit-inspector-title">{seatLabel(seat)}</h2>
      <p className="syn-orbit-status" data-state={state}>
        {SEAT_STATE_LABEL[state]}
        {status.detail && status.detail !== SEAT_STATE_LABEL[state] ? ` · ${status.detail}` : ""}
      </p>
      <dl className="syn-orbit-facts">
        {nested ? (
          <>
            <dt>Owner</dt>
            <dd data-slot="constellation-seat-owner">
              {ownerTitle ?? "Delegate thread"} · nested delegate
              {seat.depth > 1 ? `, ${seat.depth} levels deep` : ""}
            </dd>
          </>
        ) : null}
        <dt>Provider</dt>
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
          {seat.provider.kind === "inferred" ? " · inferred" : null}
        </dd>
        <dt>Model</dt>
        <dd>
          {agent.model === null
            ? "Unknown"
            : `${agent.model}${agent.effort ? ` · ${agent.effort}` : ""}`}
        </dd>
        <dt>Activity</dt>
        <dd>{activity ?? (agent.isActive ? "No activity reported" : "Not running")}</dd>
        <dt>Elapsed</dt>
        <dd>
          <ElapsedTimer
            startedAtMs={agent.startedAtMs}
            completedAtMs={agent.completedAtMs}
            format="compact"
          />
          {seat.totalTokens !== null ? ` · ${formatCompactTokens(seat.totalTokens)} tok` : ""}
        </dd>
        <dt>Path</dt>
        <dd className="syn-orbit-path">{seat.cwd ?? "Working directory not reported"}</dd>
        {paths.length > 0 ? (
          <>
            <dt>Working set</dt>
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
            ariaLabel={`${agent.title} recorded activity`}
          />
          <small>{countWord(tape.length, "recorded sample")}</small>
        </div>
      ) : (
        <p className="syn-orbit-muted">No recorded activity samples.</p>
      )}
      <div className="syn-orbit-actions" role="group" aria-label="Seat actions">
        <button
          type="button"
          className="syn-orbit-action"
          data-tone="primary"
          onClick={() => inspectSeat(seat)}
        >
          Inspect
        </button>
        <ReviewRequestButton row={attention} />
        <button
          type="button"
          className="syn-orbit-action"
          aria-pressed={pinned}
          onClick={() => useCockpitStore.getState().togglePinForCompare(ownerThreadId, agent.key)}
        >
          {pinned ? "Pinned for Compare" : "Pin for Compare"}
        </button>
        <button
          type="button"
          className="syn-orbit-action"
          onClick={() => useCockpitStore.getState().selectThread(ownerThreadId)}
        >
          Open owner
        </button>
        {onOpenBeside !== undefined ? (
          <button
            type="button"
            className="syn-orbit-action"
            onClick={() => onOpenBeside(ownerThreadId)}
          >
            Open owner beside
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
  const editors = collision.taskIds
    .map((taskId) => cluster.agents.find((node) => node.taskId === taskId))
    .filter((node): node is ConstellationAgentNode => node !== undefined);
  const relation = relationOfDirectories(editors.map((node) => node.cwd));
  return (
    <>
      <div className="syn-orbit-kicker">Shared edit path</div>
      <h2 className="syn-orbit-inspector-title syn-orbit-path">{collision.path}</h2>
      <p className="syn-orbit-muted">
        {countWord(editors.length, "seat")} of one thread edit this path. This is a path match, not
        a detected Git conflict.
      </p>
      <p className="syn-orbit-status" data-relation={relation}>
        {DIRECTORY_RELATION[relation]}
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
                  {ops.length > 0 ? ops.join(", ") : "op unknown"}
                </span>
                <small className="syn-orbit-path">{node.cwd ?? "directory unknown"}</small>
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function OrbitInspector(props: OrbitInspectorProps) {
  const selectedKey = props.selection === null ? "overview" : orbitSelectionId(props.selection);
  return (
    <section
      key={selectedKey}
      className="syn-orbit-inspector"
      data-slot="constellation-inspector"
      data-selection={selectedKey}
      aria-label="Selection details"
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
  if (selection === null) {
    return (
      <>
        <div className="syn-orbit-kicker">Fleet overview</div>
        <h2 className="syn-orbit-inspector-title">
          {countWord(overview.projects, "project")} · {countWord(overview.threads, "thread")} ·{" "}
          {countWord(overview.seats, "seat")}
        </h2>
        <p
          className="syn-orbit-status"
          data-state={overview.failed > 0 ? "failed" : overview.needsYou > 0 ? "needs_you" : "idle"}
        >
          {overview.needsYou > 0 ? `${overview.needsYou} needs you` : "Nothing waiting on you"}
          {overview.failed > 0 ? ` · ${overview.failed} failed` : ""}
        </p>
        <p className="syn-orbit-muted">
          Trace a project, or select a thread or seat to inspect it here.
        </p>
      </>
    );
  }
  if (selection.kind === "project" || selection.kind === "threads") {
    const cluster = clusters.find((entry) => entry.projectId === selection.projectId);
    if (cluster === undefined) return <MissingSelection onClear={() => onSelect(null)} />;
    return (
      <>
        <div className="syn-orbit-kicker">
          {selection.kind === "threads" ? "Threads not drawn" : "Project"}
        </div>
        <h2 className="syn-orbit-inspector-title">{cluster.title}</h2>
        <p className="syn-orbit-muted">
          {countWord(cluster.threads.length, "thread")} · {countWord(cluster.agents.length, "seat")}
          {cluster.project?.workspaceRoot ? ` · ${cluster.project.workspaceRoot}` : ""}
        </p>
        <div className="syn-orbit-actions" role="group" aria-label="Project actions">
          <button
            type="button"
            className="syn-orbit-action"
            onClick={() => onFilterProject(cluster.projectId)}
          >
            Filter to project
          </button>
          <button
            type="button"
            className="syn-orbit-action"
            onClick={() => onStartDraft(cluster.projectId)}
          >
            New thread here
          </button>
        </div>
        {selection.kind === "threads" ? (
          <p className="syn-orbit-muted">
            The map counts some threads in a +N mark. Select one to place it on the map.
          </p>
        ) : null}
        <CappedList
          items={cluster.threads.toSorted(
            (left, right) =>
              urgency(threadSeverity(left)) - urgency(threadSeverity(right)) ||
              compareText(left.thread.title, right.thread.title),
          )}
          label="Threads"
          noun="threads"
          expandedByDefault={selection.kind === "threads"}
          itemKey={(node) => node.thread.id}
          renderItem={(node) => (
            <button
              type="button"
              className="syn-orbit-seat-row"
              data-severity={threadSeverity(node)}
              data-thread-row={node.thread.id}
              onClick={() => onSelect({ kind: "thread", threadId: node.thread.id })}
            >
              <span>{node.thread.title}</span>
              <span className="syn-orbit-seat-state">{threadStatusWord(node)}</span>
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
        {cluster.title} / {selection.kind === "seats" ? "Seats not drawn" : "Thread"}
      </div>
      <h2 className="syn-orbit-inspector-title">{thread.thread.title}</h2>
      <p className="syn-orbit-status" data-severity={threadSeverity(thread)}>
        {threadStatusWord(thread)} · {countWord(threadSeats.length, "seat")}
      </p>
      <dl className="syn-orbit-facts">
        <dt>Provider</dt>
        <dd>
          <ProviderMark
            driver={null}
            instanceId={thread.thread.providerInstanceId}
            onOpenProvider={onOpenProvider}
          />
        </dd>
        <dt>Model</dt>
        <dd>{model.model}</dd>
        <dt>Branch</dt>
        <dd>{thread.thread.branch ?? "No branch"}</dd>
        <dt>Path</dt>
        <dd className="syn-orbit-path">
          {thread.thread.worktreePath ?? cluster.project?.workspaceRoot ?? "Project root"}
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
          The map counts some seats in a +N mark. Select one to place it on the map.
        </p>
      ) : null}
      <SeatList seats={threadSeats} onSelect={onSelect} expanded={selection.kind === "seats"} />
    </>
  );
}

function MissingSelection({ onClear }: { readonly onClear: () => void }) {
  return (
    <>
      <div className="syn-orbit-kicker">Selection</div>
      <h2 className="syn-orbit-inspector-title">No longer in this view</h2>
      <p className="syn-orbit-muted">
        The selected item left the current filter or finished updating. Nothing was opened or
        changed.
      </p>
      <div className="syn-orbit-actions">
        <button type="button" className="syn-orbit-action" onClick={onClear}>
          Clear selection
        </button>
      </div>
    </>
  );
}
