import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";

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
  moreSevere,
  orbitSelectionId,
  seatLabel,
  seatMarkId,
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

/* Index: every project, thread, seat and shared path in the current data, searchable. */

interface IndexRow {
  readonly id: string;
  readonly selection: OrbitSelection;
  readonly level: 0 | 1 | 2;
  readonly title: string;
  readonly meta: string;
  readonly severity: OrbitSeverity;
  readonly search: string;
  readonly ancestors: ReadonlyArray<string>;
}

function buildIndexRows(clusters: ReadonlyArray<ConstellationCluster>): ReadonlyArray<IndexRow> {
  const rows: IndexRow[] = [];
  for (const cluster of clusters.toSorted((left, right) => compareText(left.title, right.title))) {
    const projectId = `project:${cluster.projectId}`;
    const seatStates = cluster.agents.map((node) => classifySeat(node.agent));
    const needs = seatStates.filter((state) => seatSeverity(state) === "attention").length;
    const failed = seatStates.filter((state) => state === "failed").length;
    rows.push({
      id: projectId,
      selection: { kind: "project", projectId: cluster.projectId },
      level: 0,
      title: cluster.title,
      meta: [
        countWord(cluster.threads.length, "thread"),
        countWord(cluster.agents.length, "seat"),
        needs > 0 ? `${needs} needs you` : null,
        failed > 0 ? `${failed} failed` : null,
      ]
        .filter((part): part is string => part !== null)
        .join(" · "),
      severity: cluster.threads.reduce<OrbitSeverity>(
        (worst, node) => moreSevere(worst, threadSeverity(node)),
        failed > 0 ? "failed" : needs > 0 ? "attention" : "quiet",
      ),
      search: cluster.title.toLowerCase(),
      ancestors: [],
    });
    const threads = cluster.threads.toSorted(
      (left, right) =>
        compareText(left.thread.title, right.thread.title) ||
        compareText(left.thread.id, right.thread.id),
    );
    for (const thread of threads) {
      const threadId = `thread:${thread.thread.id}`;
      const seats = seatsOfThread(cluster, thread.thread.id);
      rows.push({
        id: threadId,
        selection: { kind: "thread", threadId: thread.thread.id },
        level: 1,
        title: thread.thread.title,
        meta: `${threadStatusWord(thread)} · ${countWord(seats.length, "seat")}`,
        severity: threadSeverity(thread),
        search: `${thread.thread.title} ${thread.thread.branch ?? ""}`.toLowerCase(),
        ancestors: [projectId],
      });
      for (const seat of seats) {
        const state = classifySeat(seat.agent);
        const identity = resolveProviderIdentityMeta(
          seat.agent.providerDriver,
          seat.agent.providerInstanceId,
        );
        rows.push({
          id: seatMarkId(seat.taskId),
          selection: seatSelection(seat),
          level: 2,
          title: seatLabel(seat),
          meta: `${SEAT_STATE_LABEL[state]} · ${identity.label}`,
          severity: seatSeverity(state),
          search: `${seatLabel(seat)} ${seat.cwd ?? ""} ${identity.label}`.toLowerCase(),
          ancestors: [projectId, threadId],
        });
      }
      for (const collision of cluster.collisions.filter(
        (entry) => entry.threadId === thread.thread.id,
      )) {
        rows.push({
          id: `path:${collision.threadId}:${collision.path}`,
          selection: { kind: "path", threadId: collision.threadId, path: collision.path },
          level: 2,
          title: collision.path,
          meta: `Shared edit path · ${countWord(collision.taskIds.length, "editor")}`,
          severity: "attention",
          search: collision.path.toLowerCase(),
          ancestors: [projectId, threadId],
        });
      }
    }
  }
  return rows;
}

export interface OrbitIndexProps {
  readonly clusters: ReadonlyArray<ConstellationCluster>;
  readonly selection: OrbitSelection | null;
  readonly onSelect: (selection: OrbitSelection) => void;
  readonly variant: "rail" | "full";
  /** Older settled history has not been paged in, so counts are partial. */
  readonly partial: boolean;
}

export function OrbitIndex({ clusters, selection, onSelect, variant, partial }: OrbitIndexProps) {
  const [query, setQuery] = useState("");
  const [focusId, setFocusId] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const rows = useMemo(() => buildIndexRows(clusters), [clusters]);
  const needle = query.trim().toLowerCase();
  const visibleRows = useMemo(() => {
    if (needle.length === 0) return rows;
    const keep = new Set<string>();
    for (const row of rows) {
      if (!row.search.includes(needle)) continue;
      keep.add(row.id);
      for (const ancestor of row.ancestors) keep.add(ancestor);
    }
    return rows.filter((row) => keep.has(row.id));
  }, [needle, rows]);
  const selectedId = selection === null ? null : orbitSelectionId(selection);
  const rovingId =
    (focusId !== null && visibleRows.some((row) => row.id === focusId) ? focusId : null) ??
    (selectedId !== null && visibleRows.some((row) => row.id === selectedId) ? selectedId : null) ??
    visibleRows[0]?.id ??
    null;

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const index = visibleRows.findIndex((row) => row.id === rovingId);
    const target =
      event.key === "ArrowDown"
        ? visibleRows[Math.min(visibleRows.length - 1, index + 1)]
        : event.key === "ArrowUp"
          ? visibleRows[Math.max(0, index - 1)]
          : event.key === "Home"
            ? visibleRows[0]
            : event.key === "End"
              ? visibleRows.at(-1)
              : undefined;
    if (target === undefined) return;
    event.preventDefault();
    setFocusId(target.id);
    rowRefs.current.get(target.id)?.focus();
  };

  const seatTotal = clusters.reduce((sum, cluster) => sum + cluster.agents.length, 0);
  const threadTotal = clusters.reduce((sum, cluster) => sum + cluster.threads.length, 0);

  return (
    <nav
      className="syn-orbit-index"
      data-slot="constellation-index"
      data-variant={variant}
      aria-label="Constellation index"
    >
      <div className="syn-orbit-index-head">
        <input
          type="search"
          className="syn-const-input syn-orbit-index-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search projects, threads, seats, paths"
          aria-label="Search the constellation index"
        />
        <p className="syn-orbit-index-count" aria-live="polite">
          {countWord(clusters.length, "project")} · {countWord(threadTotal, "thread")} ·{" "}
          {countWord(seatTotal, "seat")}
          {partial ? " · older settled history not loaded" : ""}
        </p>
      </div>
      {visibleRows.length === 0 ? (
        <p className="syn-orbit-index-empty">
          {rows.length === 0 ? "Nothing in this view." : `No match for “${query.trim()}”.`}
        </p>
      ) : (
        <ul className="syn-orbit-index-list" onKeyDown={onKeyDown}>
          {visibleRows.map((row) => (
            <li key={row.id}>
              <button
                ref={(element) => {
                  if (element === null) rowRefs.current.delete(row.id);
                  else rowRefs.current.set(row.id, element);
                }}
                type="button"
                className="syn-orbit-index-row"
                data-index-id={row.id}
                data-level={row.level}
                data-severity={row.severity}
                tabIndex={rovingId === row.id ? 0 : -1}
                aria-current={selectedId === row.id ? "true" : undefined}
                onFocus={() => setFocusId(row.id)}
                onClick={() => onSelect(row.selection)}
              >
                <span className="syn-orbit-index-title">{row.title}</span>
                <span className="syn-orbit-index-meta">{row.meta}</span>
                {selectedId === row.id ? (
                  <span className="syn-orbit-index-current">Selected</span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </nav>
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
}: {
  readonly seats: ReadonlyArray<ConstellationAgentNode>;
  readonly onSelect: (selection: OrbitSelection) => void;
}) {
  if (seats.length === 0) return <p className="syn-orbit-muted">No child seats in this view.</p>;
  return (
    <ul className="syn-orbit-seat-list">
      {seats.map((seat, index) => {
        const state = classifySeat(seat.agent);
        return (
          <li key={seat.taskId}>
            <button
              type="button"
              className="syn-orbit-seat-row"
              data-state={state}
              onClick={() => onSelect(seatSelection(seat))}
            >
              <small>{String(index + 1).padStart(2, "0")}</small>
              <span>{seatLabel(seat)}</span>
              <span className="syn-orbit-seat-state">{SEAT_STATE_LABEL[state]}</span>
            </button>
          </li>
        );
      })}
    </ul>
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
        <ul className="syn-orbit-seat-list" aria-label="Threads">
          {cluster.threads
            .toSorted((left, right) => compareText(left.thread.title, right.thread.title))
            .map((node) => (
              <li key={node.thread.id}>
                <button
                  type="button"
                  className="syn-orbit-seat-row"
                  data-severity={threadSeverity(node)}
                  onClick={() => onSelect({ kind: "thread", threadId: node.thread.id })}
                >
                  <span>{node.thread.title}</span>
                  <span className="syn-orbit-seat-state">{threadStatusWord(node)}</span>
                </button>
              </li>
            ))}
        </ul>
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
      <SeatList seats={threadSeats} onSelect={onSelect} />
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
