import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ThreadLaunchWorkspaceStrategy,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { matchRosters, resolveRosters } from "@hobotnica/shared/rosterMatch";
import {
  BellRing,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  LayoutGrid,
  Plus,
  Radar,
  Rocket,
  TriangleAlert,
  Users,
} from "lucide-react";
import {
  memo,
  useMemo,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
} from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-constellation.css";
import { deriveAttentionInbox, type AttentionInboxRow } from "../../state/attentionInbox.ts";
import { formatCompactTokens } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  fiberCurvePath,
  fiberStrokeWidth,
  resolveFiberPhase,
  selectConstellationClusters,
  selectConstellationFleetPulse,
  selectConstellationProjects,
  type ConstellationAgentNode,
  type ConstellationCluster,
  type ConstellationCollision,
  type ConstellationFleetPulse,
  type ConstellationProviderPool,
  type ConstellationThreadNode,
  type FiberCurve,
  type FiberPhase,
  type FiberPoint,
} from "../../state/constellationSelectors.ts";
import { pickDefaultModelSelection } from "../../state/modelSelection.ts";
import { NEW_THREAD_DRAFT_KEY } from "../../state/store/pendingLaunch.ts";
import {
  resolveEffectiveDefaultRuntimeMode,
  resolveProviderIdentityMeta,
  type QuotaMicroBarWindow,
} from "../../state/providerOptions.ts";
import { describeAgentStatus } from "../../state/subagentFormat.ts";
import { ElapsedTimer } from "../ElapsedTimer.tsx";
import { ProjectFavicon } from "../ProjectFavicon.tsx";
import { DualTrackQuotaDial, type HudMeterTone } from "./SynapticMeters.tsx";
import { SynapticOctopusMark } from "./SynapticOctopusMark.tsx";
import { FiberTelemetryMarks } from "./SynapticWaveGraph.tsx";

export interface ConstellationViewProps {
  readonly onStartDraft: (projectId?: string | null) => void;
}

type SettledScope = "active" | "all" | "settled";
type ConstellationMode = "grid" | "radar";

const MODE_OPTIONS: ReadonlyArray<{ readonly id: ConstellationMode; readonly label: string }> = [
  { id: "grid", label: "GRID" },
  { id: "radar", label: "ORBITAL RADAR" },
];

const SCOPE_OPTIONS: ReadonlyArray<{ readonly id: SettledScope; readonly label: string }> = [
  { id: "active", label: "Active" },
  { id: "all", label: "All" },
  { id: "settled", label: "Settled" },
];

const MAX_SATELLITES = 6;
const MAX_MISSION_CHIPS = 4;
const MAX_COLLISION_BANNERS = 3;
const MAX_ATTENTION_ROWS = 3;
const SAT_HEIGHT = 64;
const SAT_GAP = 10;
const TENTACLE_WIDTH = 84;
const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];

const ATTENTION_KIND_LABELS: Readonly<Record<string, string>> = {
  approval: "Approval",
  question: "Question",
  secret: "Secret",
  paused_task: "Paused",
};

function pathTail(path: string | null | undefined): string | null {
  const parts = path?.split(/[\\/]+/u).filter((part) => part.length > 0);
  return parts?.at(-1) ?? null;
}

function inspectAgent(node: ConstellationAgentNode): void {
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

function openCollision(cluster: ConstellationCluster, collision: ConstellationCollision): void {
  const store = useCockpitStore.getState();
  store.selectThread(collision.threadId);
  store.setFleetRailOpen(collision.threadId, true);
  const seat = cluster.agents.find((node) => node.agent.key === collision.seatKeys[0]);
  if (seat !== undefined) {
    const { agent } = seat;
    store.inspectSubagent({
      key: agent.key,
      owningThreadId: agent.owningThreadId,
      subagentId: agent.subagentId,
      childThreadId: agent.childThreadId,
      origin: agent.origin,
    });
  }
  store.setActiveLens("synapse");
}

function openThread(threadId: string): void {
  useCockpitStore.getState().selectThread(threadId);
}

function orderSatellites(
  agents: ReadonlyArray<ConstellationAgentNode>,
): ReadonlyArray<ConstellationAgentNode> {
  return agents.toSorted(
    (left, right) =>
      Number(right.colliding) - Number(left.colliding) ||
      Number(right.agent.operatorPendingActionCount > 0) -
        Number(left.agent.operatorPendingActionCount > 0) ||
      left.agent.startedAtMs - right.agent.startedAtMs,
  );
}

function satelliteAnchorY(index: number): number {
  return index * (SAT_HEIGHT + SAT_GAP) + SAT_HEIGHT / 2;
}

interface TentacleFieldProps {
  readonly satellites: ReadonlyArray<ConstellationAgentNode>;
  readonly collisions: ReadonlyArray<ConstellationCollision>;
  /** Fixed-height slots in the satellite column, including an overflow slot without a tentacle. */
  readonly slotCount: number;
}

function TentacleField({ satellites, collisions, slotCount }: TentacleFieldProps) {
  const height = slotCount * (SAT_HEIGHT + SAT_GAP) - SAT_GAP;
  const coreY = height / 2;
  const w = TENTACLE_WIDTH;
  const maxTokens = Math.max(0, ...satellites.map((node) => node.totalTokens ?? 0));
  const indexByKey = new Map(satellites.map((node, index) => [node.agent.key, index]));
  const chords = collisions.flatMap((collision) => {
    const indices = collision.seatKeys
      .map((key) => indexByKey.get(key))
      .filter((index): index is number => index !== undefined)
      .toSorted((left, right) => left - right);
    return indices.slice(1).map((index, position) => {
      const from = satelliteAnchorY(indices[position]!);
      const to = satelliteAnchorY(index);
      return {
        key: `${collision.threadId}:${collision.path}:${index}`,
        d: `M ${w} ${from} C ${w - 30} ${from}, ${w - 30} ${to}, ${w} ${to}`,
      };
    });
  });
  return (
    <svg
      className="syn-const-tentacles"
      data-slot="constellation-tentacles"
      width={w}
      height={height}
      viewBox={`0 0 ${w} ${height}`}
      aria-hidden="true"
    >
      {satellites.map((node, index) => {
        const y = satelliteAnchorY(index);
        const color = resolveProviderIdentityMeta(
          node.agent.providerDriver,
          node.agent.providerInstanceId,
        ).colorVar;
        const curve: FiberCurve = [
          { x: 0, y: coreY },
          { x: w * 0.55, y: coreY },
          { x: w * 0.45, y },
          { x: w, y },
        ];
        const d = fiberCurvePath(curve);
        const phase = resolveFiberPhase(node.agent);
        const strokeWidth = fiberStrokeWidth(node.totalTokens, maxTokens);
        return (
          <g
            key={node.agent.key}
            data-phase={phase}
            style={{ color, "--syn-fiber-w": `${strokeWidth}px` } as CSSProperties}
          >
            <path className="syn-const-tentacle-glow" d={d} />
            <path
              className="syn-const-tentacle"
              data-tentacle-seat={node.agent.key}
              data-provider-color={color}
              data-stroke-width={strokeWidth}
              d={d}
            />
            <FiberTelemetryMarks phase={phase} toolCount={node.agent.toolCount} curve={curve} />
          </g>
        );
      })}
      {chords.map((chord) => (
        <g key={chord.key} className="syn-const-chord" data-slot="collision-arc">
          <path className="syn-const-chord-outer" d={chord.d} />
          <path className="syn-const-chord-inner" d={chord.d} />
        </g>
      ))}
      <circle className="syn-const-anchor" cx={1.5} cy={coreY} r={2.5} />
    </svg>
  );
}

interface SatelliteCardProps {
  readonly node: ConstellationAgentNode;
}

const SatelliteCard = memo(function SatelliteCard({ node }: SatelliteCardProps) {
  const childShell = useCockpitStore((state) =>
    node.agent.childThreadId === null
      ? null
      : (state.shell.threadsById[node.agent.childThreadId] ?? null),
  );
  const { agent } = node;
  const identity = resolveProviderIdentityMeta(agent.providerDriver, agent.providerInstanceId);
  const status = describeAgentStatus(agent, childShell);
  const tone =
    status.tone === "working"
      ? "running"
      : status.tone === "needs_you" || status.tone === "input"
        ? "needs_you"
        : status.tone;
  const label = agent.role ? `${agent.role} · ${agent.title}` : agent.title;
  const worktree = pathTail(node.cwd);
  return (
    <button
      type="button"
      className="syn-const-sat"
      data-seat-key={agent.key}
      data-colliding={node.colliding ? "true" : "false"}
      style={{ "--syn-seat-color": identity.colorVar } as CSSProperties}
      onClick={() => inspectAgent(node)}
      title={`${label} · ${identity.label}`}
      aria-label={`Inspect ${label}`}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="syn-const-dot" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--ink-primary)]">
          {label}
        </span>
        <span className="syn-const-pill" data-tone={tone}>
          {status.label}
        </span>
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-[var(--ink-muted)]">
        {worktree !== null ? (
          <span className="syn-const-pill min-w-0" title={node.cwd ?? undefined}>
            <GitBranch className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{worktree}</span>
          </span>
        ) : null}
        <span className="font-mono text-[10px] tabular-nums">
          {formatCompactTokens(node.totalTokens ?? 0)} tok
        </span>
        <ElapsedTimer
          startedAtMs={agent.startedAtMs}
          completedAtMs={agent.completedAtMs}
          format="compact"
          className="ml-auto font-mono text-[10px]"
        />
      </span>
    </button>
  );
});

function threadToneLabel(node: ConstellationThreadNode): string {
  if (node.status.label !== null) return node.status.label;
  return node.settled ? "Settled" : "Idle";
}

interface ClusterProps {
  readonly cluster: ConstellationCluster;
}

const ConstellationClusterView = memo(function ConstellationClusterView({ cluster }: ClusterProps) {
  const satellites = useMemo(() => orderSatellites(cluster.agents), [cluster.agents]);
  const [expanded, setExpanded] = useState(false);
  const overflowCount = Math.max(0, satellites.length - MAX_SATELLITES);
  const visible = expanded ? satellites : satellites.slice(0, MAX_SATELLITES);
  const { featured } = cluster;
  const otherThreads = cluster.threads.filter((node) => node.thread.id !== featured.thread.id);
  const worktreeLabel =
    cluster.worktreeBranch ?? pathTail(cluster.worktreePath) ?? featured.thread.branch;
  const pr = cluster.pullRequest;
  const prTone = pr === null ? undefined : pr.state === "merged" ? "pr-merged" : `pr-${pr.state}`;

  return (
    <section
      className="syn-const-cluster"
      data-slot="constellation-cluster"
      data-project-id={cluster.projectId}
      data-collision={cluster.collisions.length > 0 ? "true" : "false"}
      aria-label={`${cluster.title} mission cluster`}
    >
      <div className="syn-const-row">
        <button
          type="button"
          className="syn-const-core syn-surface-rim"
          data-slot="constellation-core"
          data-tone={featured.tone}
          onClick={() => openThread(featured.thread.id)}
          aria-label={`Open ${featured.thread.title}`}
        >
          <span className="flex min-w-0 items-center gap-2">
            <ProjectFavicon project={cluster.project} title={cluster.title} size="md" />
            <span className="min-w-0 flex-1 truncate text-[11px] font-semibold tracking-wide text-[var(--ink-secondary)] uppercase">
              {cluster.title}
            </span>
            <span className="syn-const-pill" title="Live missions in this project">
              {cluster.threads.length} {cluster.threads.length === 1 ? "mission" : "missions"}
            </span>
          </span>
          <span className="line-clamp-2 text-sm leading-snug font-medium text-[var(--ink-primary)]">
            {featured.thread.title}
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="syn-const-pill" data-tone={featured.tone}>
              {threadToneLabel(featured)}
            </span>
            {worktreeLabel ? (
              <span
                className="syn-const-pill min-w-0"
                title={cluster.worktreePath ?? worktreeLabel}
              >
                <FolderGit2 className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{worktreeLabel}</span>
              </span>
            ) : null}
            {pr !== null ? (
              <span
                className="syn-const-pill"
                data-tone={prTone}
                data-slot="constellation-pr"
                title={`${pr.repository}#${pr.number}`}
              >
                <GitPullRequest className="h-2.5 w-2.5" aria-hidden="true" />#{pr.number}
                {pr.isDraft ? " draft" : ` ${pr.state}`}
              </span>
            ) : null}
            {cluster.needsYouCount > 0 ? (
              <span className="syn-const-pill" data-tone="needs_you">
                {cluster.needsYouCount} needs you
              </span>
            ) : null}
          </span>
        </button>

        {visible.length > 0 ? (
          <>
            <TentacleField
              satellites={visible}
              collisions={cluster.collisions}
              slotCount={visible.length + (overflowCount > 0 ? 1 : 0)}
            />
            <div className="syn-const-sats" role="list" aria-label="Active child agents">
              {visible.map((node) => (
                <div key={node.agent.key} role="listitem" className="min-w-0">
                  <SatelliteCard node={node} />
                </div>
              ))}
              {overflowCount > 0 ? (
                <div role="listitem" className="min-w-0">
                  <button
                    type="button"
                    className="syn-const-sat syn-const-more"
                    data-slot="constellation-more-seats"
                    aria-expanded={expanded}
                    onClick={() => setExpanded((current) => !current)}
                  >
                    <Users className="h-3 w-3" aria-hidden="true" />
                    {expanded ? "Show fewer seats" : `+${overflowCount} more seats`}
                  </button>
                </div>
              ) : null}
            </div>
          </>
        ) : (
          <p className="syn-const-no-seats">No active child agents</p>
        )}
      </div>
      {otherThreads.length > 0 ? (
        <div className="syn-const-missions">
          {otherThreads.slice(0, MAX_MISSION_CHIPS).map((node) => (
            <button
              key={node.thread.id}
              type="button"
              className="syn-const-chip"
              data-thread-id={node.thread.id}
              onClick={() => openThread(node.thread.id)}
              title={`${node.thread.title} · ${threadToneLabel(node)}`}
            >
              <span className="syn-const-pill" data-tone={node.tone}>
                {threadToneLabel(node)}
              </span>
              <span className="truncate">{node.thread.title}</span>
            </button>
          ))}
          {otherThreads.length > MAX_MISSION_CHIPS ? (
            <span className="syn-const-pill">+{otherThreads.length - MAX_MISSION_CHIPS}</span>
          ) : null}
        </div>
      ) : null}

      {cluster.collisions.slice(0, MAX_COLLISION_BANNERS).map((collision) => (
        <button
          key={`${collision.threadId}:${collision.path}`}
          type="button"
          className="syn-const-collision"
          data-slot="constellation-collision"
          onClick={() => openCollision(cluster, collision)}
          title={`${collision.seatTitles.join(", ")} are editing ${collision.path}`}
        >
          <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="syn-const-collision-label">FILE COLLISION · {collision.path}</span>
          <span className="min-w-0 flex-1 truncate text-right">
            {collision.seatTitles.join(" ⇄ ")}
          </span>
        </button>
      ))}
      {cluster.collisions.length > MAX_COLLISION_BANNERS ? (
        <p className="mt-1 font-mono text-[10px] text-[var(--status-failed)]">
          +{cluster.collisions.length - MAX_COLLISION_BANNERS} more colliding paths
        </p>
      ) : null}
    </section>
  );
});

function AttentionStream({ rows }: { readonly rows: ReadonlyArray<AttentionInboxRow> }) {
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const top = rows.slice(0, MAX_ATTENTION_ROWS);
  return (
    <aside
      className="syn-const-dock syn-const-attention syn-surface"
      data-slot="constellation-attention"
      aria-label="Live attention signal stream"
    >
      <header className="mb-2 flex items-center gap-2">
        <BellRing className="h-3.5 w-3.5 text-[var(--status-needs-you)]" aria-hidden="true" />
        <span className="text-[11px] font-semibold tracking-wide text-[var(--ink-secondary)] uppercase">
          Attention stream
        </span>
        <span className="syn-const-pill ml-auto" data-tone={rows.length > 0 ? "needs_you" : ""}>
          {rows.length}
        </span>
      </header>
      {top.length === 0 ? (
        <p className="py-2 text-xs text-[var(--ink-muted)]">No pending signals. Fleet is clear.</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {top.map((row) => {
            const destination = threadsById[row.destination] ?? row.thread;
            const project = projectsById[row.thread.projectId];
            return (
              <li
                key={row.key}
                className="flex items-center gap-2 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] px-2 py-1.5"
              >
                <span className="syn-const-pill" data-tone="needs_you">
                  {row.action === null
                    ? "More"
                    : (ATTENTION_KIND_LABELS[row.action.kind] ?? "Action")}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-xs text-[var(--ink-primary)]">{row.label}</span>
                  <span className="truncate text-[10px] text-[var(--ink-muted)]">
                    {project?.title ?? "Project"} · {destination.title}
                  </span>
                </span>
                <button
                  type="button"
                  className="syn-const-chip"
                  onClick={() =>
                    useCockpitStore.getState().jumpToAttention(row.destination, row.focus)
                  }
                  aria-label={`Review ${row.label}`}
                >
                  Review
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <button
        type="button"
        className="syn-const-chip mt-2 w-full justify-center"
        onClick={() => useCockpitStore.getState().setActiveLens("triage")}
      >
        Open Triage Deck
      </button>
    </aside>
  );
}

interface OmniLauncherProps {
  readonly projects: ReadonlyArray<WireOrchestrationProjectShell>;
  readonly preferredProjectId: string | null;
  readonly onStartDraft: (projectId?: string | null) => void;
}

function OmniLauncher({ projects, preferredProjectId, onStartDraft }: OmniLauncherProps) {
  const providers = useCockpitStore((state) => state.providers);
  const settings = useCockpitStore((state) => state.settings);
  const launchingThreadId = useCockpitStore((state) => state.launchingThreadId);
  const [projectChoice, setProjectChoice] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [worktreeOverride, setWorktreeOverride] = useState<boolean | null>(null);
  const [rosterId, setRosterId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const project =
    projects.find((candidate) => candidate.id === projectChoice) ??
    projects.find((candidate) => candidate.id === preferredProjectId) ??
    projects[0] ??
    null;
  const overrides = project === null ? undefined : settings?.projectSettingsOverrides?.[project.id];
  const defaultWorktree =
    (overrides?.defaultThreadEnvMode ??
      project?.defaultThreadEnvMode ??
      settings?.defaultThreadEnvMode) === "worktree";
  const useWorktree = worktreeOverride ?? defaultWorktree;
  const localRosters = settings?.teamRosters ?? EMPTY_ROSTERS;
  const rosters = useMemo(
    () =>
      resolveRosters(localRosters, project?.repoTeamRosters ?? EMPTY_ROSTERS).filter(
        (roster) => roster.keywords.length > 0,
      ),
    [localRosters, project?.repoTeamRosters],
  );
  const roster = rosters.find((candidate) => candidate.id === rosterId) ?? null;
  const busy = submitting || launchingThreadId !== null;

  const resolveWorkspaceStrategy = async (
    root: string,
  ): Promise<WireOrchestrationV2ThreadLaunchWorkspaceStrategy> => {
    if (!useWorktree) return { type: "root" };
    const startFromOrigin =
      overrides?.newWorktreesStartFromOrigin ?? settings?.newWorktreesStartFromOrigin ?? true;
    let baseRef = "";
    try {
      const { refs } = await useCockpitStore
        .getState()
        .listVcsRefs(root, { includeMatchingRemoteRefs: true, limit: 60 });
      baseRef =
        refs.find((ref) => ref.isDefault && ref.isRemote === startFromOrigin)?.name ??
        refs.find((ref) => ref.isDefault)?.name ??
        refs[0]?.name ??
        "";
    } catch {
      baseRef = "";
    }
    return { type: "worktree", baseRef: baseRef || "main", startFromOrigin };
  };

  const resolveDirective = (trimmed: string, repoRosters: ReadonlyArray<WireTeamRoster>) => {
    const keyword = roster?.keywords[0];
    const rosterMatched =
      roster === null ||
      matchRosters(trimmed, localRosters, repoRosters).some((matched) => matched.id === roster.id);
    return rosterMatched || keyword === undefined ? trimmed : `${keyword}: ${trimmed}`;
  };

  // The draft composer replaces this lens, so typed text must move into the new-thread draft.
  const continueInDraft = (projectId: string | null, directive: string) => {
    if (directive.length > 0) {
      useCockpitStore.getState().updateThreadDraft(NEW_THREAD_DRAFT_KEY, (current) => ({
        ...current,
        text:
          current.text.trim().length === 0
            ? directive
            : `${current.text.trimEnd()}\n\n${directive}`,
      }));
      setText("");
      setRosterId("");
    }
    onStartDraft(projectId);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const trimmed = text.trim();
    if (trimmed.length > 0 && settings === null) {
      setError("Settings are still loading. Your directive is kept; launch again in a moment.");
      return;
    }
    if (project === null) {
      continueInDraft(null, trimmed.length === 0 ? "" : resolveDirective(trimmed, EMPTY_ROSTERS));
      return;
    }
    if (trimmed.length === 0) {
      onStartDraft(project.id);
      return;
    }
    const message = resolveDirective(trimmed, project.repoTeamRosters ?? EMPTY_ROSTERS);
    const modelSelection = pickDefaultModelSelection(
      providers,
      settings,
      overrides?.defaultModelSelection ?? project.defaultModelSelection,
    );
    if (modelSelection === null) {
      continueInDraft(project.id, message);
      return;
    }
    const firstLine = trimmed.split("\n")[0]?.trim() ?? "";
    setSubmitting(true);
    setError(null);
    try {
      const workspaceStrategy = await resolveWorkspaceStrategy(project.workspaceRoot);
      await useCockpitStore.getState().launchThread({
        creationSource: "web",
        projectId: project.id,
        title: firstLine.slice(0, 72) || "New mission",
        generateTitle: true,
        modelSelection,
        selectionSource: "default",
        runtimeMode: resolveEffectiveDefaultRuntimeMode({
          projectDefaultRuntimeMode: overrides?.defaultRuntimeMode,
          settingsDefaultRuntimeMode: settings?.defaultRuntimeMode,
        }),
        ...(overrides?.defaultInteractionMode === undefined
          ? {}
          : { interactionMode: overrides.defaultInteractionMode }),
        workspaceStrategy,
        initialMessage: { text: message, attachments: [] },
      });
      setText("");
      setRosterId("");
    } catch (launchError) {
      setError(launchError instanceof Error ? launchError.message : String(launchError));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      className="syn-const-dock syn-const-launch syn-surface-brand"
      data-slot="constellation-launcher"
      aria-label="Omni-directive quick launcher"
      onSubmit={(event) => void handleSubmit(event)}
    >
      <div className="flex items-center gap-2">
        <Rocket className="h-4 w-4 shrink-0 text-[var(--accent-brand)]" aria-hidden="true" />
        <input
          type="text"
          className="syn-const-input flex-1"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="Launch mission, steer fleet, or pick a roster..."
          aria-label="Mission directive"
          disabled={busy}
        />
        <button type="submit" className="syn-const-cta" disabled={busy}>
          {busy ? "Launching" : "Launch"}
        </button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <select
          className="syn-const-select"
          aria-label="Mission project"
          value={project?.id ?? ""}
          onChange={(event) => setProjectChoice(event.target.value || null)}
          disabled={projects.length === 0}
        >
          {projects.length === 0 ? <option value="">No projects</option> : null}
          {projects.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.title}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="syn-const-chip"
          data-active={useWorktree ? "true" : "false"}
          aria-pressed={useWorktree}
          onClick={() => setWorktreeOverride(!useWorktree)}
        >
          <GitBranch className="h-3 w-3" aria-hidden="true" />
          {useWorktree ? "New worktree" : "Project root"}
        </button>
        <select
          className="syn-const-select"
          aria-label="Saved roster"
          value={roster?.id ?? ""}
          onChange={(event) => setRosterId(event.target.value)}
          disabled={rosters.length === 0}
        >
          <option value="">{rosters.length === 0 ? "No saved rosters" : "No roster"}</option>
          {rosters.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.name}
            </option>
          ))}
        </select>
        {error !== null ? (
          <span role="alert" className="min-w-0 truncate text-xs text-[var(--status-failed)]">
            {error}
          </span>
        ) : null}
      </div>
    </form>
  );
}

function splitPoolWindows(pool: ConstellationProviderPool) {
  const primary = pool.windows.find((window) => window.kind === "session") ?? pool.windows[0];
  const secondary =
    pool.windows.find((window) => window.kind === "weekly" && window !== primary) ??
    pool.windows.find((window) => window !== primary);
  return { primary, secondary };
}

/** Same polarity and thresholds as the topbar chips and QuotaMicroBars: fuel left, amber on warning. */
function quotaWindowTone(window: QuotaMicroBarWindow): HudMeterTone {
  if (window.remainingPercent < 10) return "critical";
  return window.isWarning ? "warn" : "default";
}

function poolDialTone(pool: ConstellationProviderPool): HudMeterTone {
  if (pool.health === "down") return "critical";
  const tightest = pool.windows.reduce<QuotaMicroBarWindow | null>(
    (current, window) =>
      current === null || window.remainingPercent < current.remainingPercent ? window : current,
    null,
  );
  if (tightest !== null) return quotaWindowTone(tightest);
  return pool.health === "strained" ? "warn" : "default";
}

function ProviderQuotaDial({ pool }: { readonly pool: ConstellationProviderPool }) {
  const remaining = pool.remainingPercent;
  const { primary, secondary } = splitPoolWindows(pool);
  const readout = remaining === null ? "n/a" : `${Math.round(remaining)}% left`;
  const tone = poolDialTone(pool);
  const resets = [primary, secondary]
    .filter((window) => window?.resetCountdown != null)
    .map((window) => `${window!.shortLabel} ${window!.resetCountdown}`);
  return (
    <button
      type="button"
      className="syn-const-ring-btn"
      data-slot="constellation-provider-ring"
      data-health={pool.health}
      style={{ "--syn-seat-color": pool.colorVar } as CSSProperties}
      onClick={() => useCockpitStore.getState().setActiveLens("grid")}
      data-quota-tone={tone}
      aria-label={`${pool.label} quota ${remaining === null ? "unreported" : `${Math.round(remaining)}% remaining`} · ${pool.status}`}
    >
      <DualTrackQuotaDial
        primaryWindow={{
          percent: primary?.remainingPercent ?? null,
          label: `${primary?.shortLabel ?? "Quota"} left`,
        }}
        secondaryWindow={
          secondary === undefined
            ? null
            : { percent: secondary.remainingPercent, label: `${secondary.shortLabel} left` }
        }
        tone={tone}
        size={40}
        ariaLabel={`${pool.label} quota dial`}
        className="syn-const-dial"
      />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-xs font-medium text-[var(--ink-primary)]">{pool.label}</span>
        <span className="font-mono text-[10px] text-[var(--ink-muted)]">
          {readout} · {pool.activeSeatCount} live · {pool.status}
        </span>
        {resets.length > 0 ? (
          <span className="truncate font-mono text-[10px] text-[var(--ink-muted)]">
            reset {resets.join(" · ")}
          </span>
        ) : null}
      </span>
    </button>
  );
}

function FleetPulseHud({ pulse }: { readonly pulse: ConstellationFleetPulse }) {
  const metrics = [
    { label: "Active seats", value: String(pulse.activeSeatCount) },
    { label: "Missions", value: String(pulse.activeRootThreadCount) },
    { label: "Worktrees", value: String(pulse.activeWorktreeCount) },
    { label: "Tokens", value: formatCompactTokens(pulse.activeTokenTotal) },
  ];
  return (
    <aside
      className="syn-const-dock syn-const-hud syn-surface"
      data-slot="constellation-hud"
      aria-label="Fleet pulse and provider pools"
    >
      <header className="mb-2 flex items-center gap-2">
        <Radar className="h-3.5 w-3.5 text-[var(--syn-cyan)]" aria-hidden="true" />
        <span className="text-[11px] font-semibold tracking-wide text-[var(--ink-secondary)] uppercase">
          Fleet pulse
        </span>
      </header>
      <dl className="grid grid-cols-2 gap-1.5">
        {metrics.map((metric) => (
          <div key={metric.label} className="syn-const-metric">
            <dt className="text-[10px] text-[var(--ink-muted)]">{metric.label}</dt>
            <dd className="font-mono text-base text-[var(--ink-primary)] tabular-nums">
              {metric.value}
            </dd>
          </div>
        ))}
      </dl>
      <h3 className="mt-3 mb-1 text-[10px] font-semibold tracking-wide text-[var(--ink-muted)] uppercase">
        Provider pools
      </h3>
      {pulse.providerPools.length === 0 ? (
        <p className="text-xs text-[var(--ink-muted)]">No providers enabled.</p>
      ) : (
        <div className="flex flex-col gap-0.5">
          {pulse.providerPools.map((pool) => (
            <ProviderQuotaDial key={pool.instanceId} pool={pool} />
          ))}
        </div>
      )}
    </aside>
  );
}

/* Orbital radar: a deterministic polar map; every coordinate derives from cluster order alone. */

const ORBIT_W = 760;
const ORBIT_H = 480;
// Headroom above and below the ring so top and bottom repo labels never clip the viewBox.
const ORBIT_PAD_Y = 24;
const ORBIT_CX = ORBIT_W / 2;
const ORBIT_CY = ORBIT_H / 2;
const ORBIT_INNER_R = 84;
const ORBIT_MID_R = 148;
const ORBIT_OUTER_R = 210;
const ORBIT_CREST = 72;
const ORBIT_CREST_EDGE = 30;
const ORBIT_SEAT_W = 26;
const ORBIT_SEAT_H = 16;
const ORBIT_MAX_SEATS = 16;
const ORBIT_MAX_MISSIONS = 4;
const ORBIT_MAX_FILES = 3;
const ORBIT_LABEL_MAX = 16;

const ORBIT_RINGS = [
  { id: "inner", radius: ORBIT_INNER_R, label: "INNER: ACTIVE SEATS" },
  { id: "mid", radius: ORBIT_MID_R, label: "MID: WORKTREES & MISSIONS" },
  { id: "outer", radius: ORBIT_OUTER_R, label: "OUTER: REPOS & SHARED FILES" },
] as const;

// Degree reticles sit on the roomy intercardinals; the cardinal axes keep only the crosshair.
const ORBIT_RETICLES = [45, 135, 225, 315] as const;
// A reticle closer than this to a repo or file label is dropped instead of overprinting it.
const ORBIT_RETICLE_CLEARANCE_DEG = 18;
// Sector 0 centres midway between the 000° crosshair and the 045° reticle.
const ORBIT_SECTOR_OFFSET_DEG = 22.5;

const roundOrbit = (value: number) => Math.round(value * 100) / 100;

function angularDistance(a: number, b: number): number {
  const delta = Math.abs((((a - b) % 360) + 360) % 360);
  return Math.min(delta, 360 - delta);
}

function polarPoint(radius: number, degrees: number): FiberPoint {
  const rad = (degrees * Math.PI) / 180;
  return {
    x: roundOrbit(ORBIT_CX + radius * Math.sin(rad)),
    y: roundOrbit(ORBIT_CY - radius * Math.cos(rad)),
  };
}

function chamferPoints(center: FiberPoint, width: number, height: number, cut: number): string {
  const left = center.x - width / 2;
  const right = center.x + width / 2;
  const top = center.y - height / 2;
  const bottom = center.y + height / 2;
  return [
    [left + cut, top],
    [right - cut, top],
    [right, top + cut],
    [right, bottom - cut],
    [right - cut, bottom],
    [left + cut, bottom],
    [left, bottom - cut],
    [left, top + cut],
  ]
    .map(([x, y]) => `${roundOrbit(x!)},${roundOrbit(y!)}`)
    .join(" ");
}

function truncateLabel(label: string, max = ORBIT_LABEL_MAX): string {
  return label.length > max ? `${label.slice(0, max - 1)}…` : label;
}

function seatMonogram(node: ConstellationAgentNode): string {
  const source = node.agent.role ?? node.agent.title;
  const letters = source.replace(/[^\p{L}\p{N}]+/gu, "");
  return (letters.slice(0, 2) || "··").toUpperCase();
}

/** Outward label anchor: left half reads right-to-left so text never crosses the rings. */
function outwardAnchor(point: FiberPoint): "start" | "middle" | "end" {
  if (point.x > ORBIT_CX + 4) return "start";
  if (point.x < ORBIT_CX - 4) return "end";
  return "middle";
}

interface OrbitSeat {
  readonly node: ConstellationAgentNode;
  readonly cluster: ConstellationCluster;
  readonly point: FiberPoint;
  readonly curve: FiberCurve;
  readonly phase: FiberPhase;
  readonly strokeWidth: number;
  readonly color: string;
  readonly label: string;
}

interface OrbitMission {
  readonly thread: ConstellationThreadNode;
  readonly point: FiberPoint;
  readonly repoPoint: FiberPoint;
}

interface OrbitRepo {
  readonly cluster: ConstellationCluster;
  readonly angle: number;
  readonly point: FiberPoint;
  readonly labelPoint: FiberPoint;
}

interface OrbitFile {
  readonly cluster: ConstellationCluster;
  readonly collision: ConstellationCollision;
  readonly angle: number;
  readonly point: FiberPoint;
  readonly labelPoint: FiberPoint;
}

interface OrbitChord {
  readonly key: string;
  readonly cluster: ConstellationCluster;
  readonly collision: ConstellationCollision;
  readonly d: string;
  readonly pill: FiberPoint | null;
}

interface OrbitLink {
  readonly key: string;
  readonly d: string;
}

interface OrbitalLayout {
  readonly seats: ReadonlyArray<OrbitSeat>;
  readonly missions: ReadonlyArray<OrbitMission & { readonly cluster: ConstellationCluster }>;
  readonly repos: ReadonlyArray<OrbitRepo>;
  readonly files: ReadonlyArray<OrbitFile>;
  readonly chords: ReadonlyArray<OrbitChord>;
  readonly links: ReadonlyArray<OrbitLink>;
  readonly reticles: ReadonlyArray<number>;
  readonly hiddenSeatCount: number;
}

function spread(start: number, span: number, count: number, index: number): number {
  return start + (span * (index + 0.5)) / Math.max(1, count);
}

function layoutOrbitalRadar(clusters: ReadonlyArray<ConstellationCluster>): OrbitalLayout {
  let seatBudget = ORBIT_MAX_SEATS;
  let hiddenSeatCount = 0;
  const plans = clusters.map((cluster) => {
    const ordered = orderSatellites(cluster.agents);
    const seats = ordered.slice(0, Math.max(0, seatBudget));
    seatBudget -= seats.length;
    hiddenSeatCount += ordered.length - seats.length;
    const missions = cluster.threads.slice(0, ORBIT_MAX_MISSIONS);
    const files = cluster.collisions.slice(0, ORBIT_MAX_FILES);
    const weight = Math.max(1, seats.length, missions.length, files.length + 1);
    return { cluster, seats, missions, files, weight };
  });
  const totalWeight = plans.reduce((sum, plan) => sum + plan.weight, 0) || 1;
  const maxTokens = Math.max(
    0,
    ...plans.flatMap((plan) => plan.seats.map((node) => node.totalTokens ?? 0)),
  );

  const seats: OrbitSeat[] = [];
  const missions: Array<OrbitMission & { readonly cluster: ConstellationCluster }> = [];
  const repos: OrbitRepo[] = [];
  const files: OrbitFile[] = [];
  const links: OrbitLink[] = [];
  // Sector 0 centres off the cardinal axes, where a wide viewBox has the least vertical room.
  let cursor = ORBIT_SECTOR_OFFSET_DEG - (360 * (plans[0]?.weight ?? 1)) / totalWeight / 2;
  for (const plan of plans) {
    const span = (360 * plan.weight) / totalWeight;
    const start = cursor;
    cursor += span;
    const centre = start + span / 2;
    const { cluster } = plan;

    const repoPoint = polarPoint(ORBIT_OUTER_R, centre);
    repos.push({
      cluster,
      angle: roundOrbit(centre),
      point: repoPoint,
      labelPoint: polarPoint(ORBIT_OUTER_R + 18, centre),
    });
    plan.files.forEach((collision, index) => {
      // Shared files flank their repo on the outer ring, alternating sides.
      const step = Math.min(span / (plan.files.length + 1), 22);
      const offset = (index % 2 === 0 ? 1 : -1) * step * (Math.floor(index / 2) + 1);
      files.push({
        cluster,
        collision,
        angle: roundOrbit(centre + offset),
        point: polarPoint(ORBIT_OUTER_R, centre + offset),
        labelPoint: polarPoint(ORBIT_OUTER_R + 14, centre + offset),
      });
    });

    const missionPointById = new Map<string, FiberPoint>();
    plan.missions.forEach((thread, index) => {
      const point = polarPoint(ORBIT_MID_R, spread(start, span, plan.missions.length, index));
      missionPointById.set(thread.thread.id, point);
      missions.push({ cluster, thread, point, repoPoint });
      links.push({
        key: `mission:${thread.thread.id}`,
        d: `M ${point.x} ${point.y} L ${repoPoint.x} ${repoPoint.y}`,
      });
    });

    plan.seats.forEach((node, index) => {
      const angle = spread(start, span, plan.seats.length, index);
      const point = polarPoint(ORBIT_INNER_R, angle);
      const curve: FiberCurve = [
        polarPoint(ORBIT_CREST_EDGE, angle),
        polarPoint(ORBIT_INNER_R * 0.48, angle - 18),
        polarPoint(ORBIT_INNER_R * 0.78, angle + 12),
        polarPoint(ORBIT_INNER_R - ORBIT_SEAT_H / 2, angle),
      ];
      seats.push({
        node,
        cluster,
        point,
        curve,
        phase: resolveFiberPhase(node.agent),
        strokeWidth: fiberStrokeWidth(node.totalTokens, maxTokens),
        color: resolveProviderIdentityMeta(node.agent.providerDriver, node.agent.providerInstanceId)
          .colorVar,
        label: node.agent.role ? `${node.agent.role} · ${node.agent.title}` : node.agent.title,
      });
      const missionPoint =
        missionPointById.get(node.owningThreadId) ?? missionPointById.values().next().value;
      if (missionPoint !== undefined) {
        links.push({
          key: `seat:${node.agent.key}`,
          d: `M ${point.x} ${point.y} L ${missionPoint.x} ${missionPoint.y}`,
        });
      }
    });
  }

  const seatByKey = new Map(seats.map((seat) => [seat.node.agent.key, seat]));
  const chords = clusters.flatMap((cluster) =>
    cluster.collisions.flatMap((collision) => {
      const placed = collision.seatKeys
        .map((key) => seatByKey.get(key))
        .filter((seat): seat is OrbitSeat => seat !== undefined);
      return placed.slice(1).map((to, index): OrbitChord => {
        const from = placed[index]!;
        const control = {
          x: roundOrbit(ORBIT_CX + ((from.point.x + to.point.x) / 2 - ORBIT_CX) * 0.35),
          y: roundOrbit(ORBIT_CY + ((from.point.y + to.point.y) / 2 - ORBIT_CY) * 0.35),
        };
        // A quadratic chord's midpoint sits halfway between its chord midpoint and control.
        const mid = {
          x: roundOrbit(0.25 * from.point.x + 0.5 * control.x + 0.25 * to.point.x),
          y: roundOrbit(0.25 * from.point.y + 0.5 * control.y + 0.25 * to.point.y),
        };
        return {
          key: `${collision.threadId}:${collision.path}:${to.node.agent.key}`,
          cluster,
          collision,
          d: `M ${from.point.x} ${from.point.y} Q ${control.x} ${control.y} ${to.point.x} ${to.point.y}`,
          pill: index === 0 ? mid : null,
        };
      });
    }),
  );

  const labelAngles = [...repos, ...files].map((node) => node.angle);
  const reticles = ORBIT_RETICLES.filter((degrees) =>
    labelAngles.every((angle) => angularDistance(angle, degrees) >= ORBIT_RETICLE_CLEARANCE_DEG),
  );

  return { seats, missions, repos, files, chords, links, reticles, hiddenSeatCount };
}

function activationProps(label: string, onActivate: () => void) {
  return {
    role: "button",
    tabIndex: 0,
    "aria-label": label,
    onClick: onActivate,
    onKeyDown: (event: KeyboardEvent<SVGGElement>) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      onActivate();
    },
  } as const;
}

function OrbitalRadar({ clusters }: { readonly clusters: ReadonlyArray<ConstellationCluster> }) {
  const layout = useMemo(() => layoutOrbitalRadar(clusters), [clusters]);
  const crestScale = ORBIT_CREST / ORBIT_H;
  return (
    <div className="syn-orbit-wrap" data-slot="constellation-radar">
      <svg
        className="syn-orbit"
        viewBox={`0 ${-ORBIT_PAD_Y} ${ORBIT_W} ${ORBIT_H + 2 * ORBIT_PAD_Y}`}
        preserveAspectRatio="xMidYMid meet"
        role="group"
        aria-label="Cephalopod orbital map"
      >
        <g className="syn-orbit-grid" aria-hidden="true">
          {ORBIT_RINGS.map((ring) => (
            <circle
              key={ring.id}
              className="syn-orbit-ring"
              data-orbit-ring={ring.id}
              cx={ORBIT_CX}
              cy={ORBIT_CY}
              r={ring.radius}
            />
          ))}
          <path
            className="syn-orbit-crosshair"
            d={`M ${ORBIT_CX} ${ORBIT_CY - ORBIT_OUTER_R} V ${ORBIT_CY + ORBIT_OUTER_R} M ${ORBIT_CX - ORBIT_OUTER_R} ${ORBIT_CY} H ${ORBIT_CX + ORBIT_OUTER_R}`}
          />
          {layout.reticles.map((degrees) => {
            const inner = polarPoint(ORBIT_OUTER_R + 3, degrees);
            const outer = polarPoint(ORBIT_OUTER_R + 11, degrees);
            const label = polarPoint(ORBIT_OUTER_R + 22, degrees);
            return (
              <g key={degrees} data-orbit-reticle={degrees}>
                <line
                  className="syn-orbit-reticle"
                  x1={inner.x}
                  y1={inner.y}
                  x2={outer.x}
                  y2={outer.y}
                />
                <text
                  className="syn-orbit-reticle-label"
                  x={label.x}
                  y={label.y + 3}
                  textAnchor={outwardAnchor(label)}
                >
                  {`${String(degrees).padStart(3, "0")}°`}
                </text>
              </g>
            );
          })}
        </g>

        <g className="syn-orbit-links" aria-hidden="true">
          {layout.links.map((link) => (
            <path key={link.key} className="syn-orbit-link" d={link.d} />
          ))}
        </g>

        <g className="syn-orbit-chords" aria-hidden="true">
          {layout.chords.map((chord) => (
            <g key={chord.key} className="syn-orbit-chord" data-orbit-chord={chord.collision.path}>
              <path className="syn-const-chord-outer" d={chord.d} />
              <path className="syn-const-chord-inner" d={chord.d} />
            </g>
          ))}
        </g>

        {layout.seats.map((seat) => {
          const { agent } = seat.node;
          return (
            <g
              key={agent.key}
              className="syn-orbit-seat"
              data-orbit-seat={agent.key}
              data-phase={seat.phase}
              data-colliding={seat.node.colliding ? "true" : "false"}
              style={
                { color: seat.color, "--syn-fiber-w": `${seat.strokeWidth}px` } as CSSProperties
              }
            >
              <path
                className="syn-orbit-fiber"
                data-orbit-fiber={agent.key}
                data-stroke-width={seat.strokeWidth}
                d={fiberCurvePath(seat.curve)}
              />
              <FiberTelemetryMarks
                phase={seat.phase}
                toolCount={agent.toolCount}
                curve={seat.curve}
              />
              <g
                className="syn-orbit-node"
                data-orbit-node="seat"
                {...activationProps(`Inspect ${seat.label}`, () => inspectAgent(seat.node))}
              >
                <title>{`${seat.label} · ${formatCompactTokens(seat.node.totalTokens ?? 0)} tok`}</title>
                <polygon
                  className="syn-orbit-node-focus"
                  points={chamferPoints(seat.point, ORBIT_SEAT_W + 8, ORBIT_SEAT_H + 8, 6)}
                />
                <polygon
                  className="syn-orbit-node-body"
                  points={chamferPoints(seat.point, ORBIT_SEAT_W, ORBIT_SEAT_H, 4)}
                />
                <text
                  className="syn-orbit-node-text"
                  x={seat.point.x}
                  y={seat.point.y + 3}
                  textAnchor="middle"
                >
                  {seatMonogram(seat.node)}
                </text>
              </g>
            </g>
          );
        })}

        {layout.missions.map((mission) => (
          <g
            key={mission.thread.thread.id}
            className="syn-orbit-node"
            data-orbit-node="mission"
            data-orbit-mission={mission.thread.thread.id}
            data-tone={mission.thread.tone}
            {...activationProps(`Open ${mission.thread.thread.title}`, () =>
              openThread(mission.thread.thread.id),
            )}
          >
            <title>
              {[
                mission.thread.thread.title,
                mission.thread.thread.branch,
                threadToneLabel(mission.thread),
              ]
                .filter((part) => part !== null && part !== undefined && part !== "")
                .join(" · ")}
            </title>
            <polygon
              className="syn-orbit-node-focus"
              points={chamferPoints(mission.point, 24, 18, 5)}
            />
            <polygon
              className="syn-orbit-node-body"
              points={chamferPoints(mission.point, 16, 10, 3)}
            />
            <text
              className="syn-orbit-node-label"
              x={mission.point.x}
              y={mission.point.y + 18}
              textAnchor="middle"
            >
              {truncateLabel(mission.thread.thread.title)}
            </text>
          </g>
        ))}

        {layout.repos.map((repo) => (
          <g
            key={repo.cluster.projectId}
            className="syn-orbit-node"
            data-orbit-node="repo"
            data-orbit-repo={repo.cluster.projectId}
            data-orbit-angle={repo.angle}
            data-collision={repo.cluster.collisions.length > 0 ? "true" : "false"}
            {...activationProps(
              `Open ${repo.cluster.title} mission ${repo.cluster.featured.thread.title}`,
              () => openThread(repo.cluster.featured.thread.id),
            )}
          >
            <title>{`${repo.cluster.title} · ${repo.cluster.threads.length} missions`}</title>
            <polygon
              className="syn-orbit-node-focus"
              points={chamferPoints(repo.point, 32, 22, 7)}
            />
            <polygon
              className="syn-orbit-node-body"
              points={chamferPoints(repo.point, 24, 14, 5)}
            />
            <text
              className="syn-orbit-node-label syn-orbit-repo-label"
              x={repo.labelPoint.x}
              y={repo.labelPoint.y + 3}
              textAnchor={outwardAnchor(repo.labelPoint)}
            >
              {truncateLabel(repo.cluster.title.toUpperCase(), 20)}
            </text>
          </g>
        ))}

        {layout.files.map((file) => (
          <g
            key={`${file.collision.threadId}:${file.collision.path}`}
            className="syn-orbit-node"
            data-orbit-node="file"
            data-orbit-file={file.collision.path}
            data-orbit-angle={file.angle}
            {...activationProps(`Resolve collision on ${file.collision.path}`, () =>
              openCollision(file.cluster, file.collision),
            )}
          >
            <title>{`${file.collision.path} · ${file.collision.seatTitles.join(" ⇄ ")}`}</title>
            <polygon
              className="syn-orbit-node-focus"
              points={chamferPoints(file.point, 20, 20, 6)}
            />
            <polygon
              className="syn-orbit-node-body"
              points={chamferPoints(file.point, 12, 12, 4)}
            />
            <text
              className="syn-orbit-node-label syn-orbit-file-label"
              x={file.labelPoint.x}
              y={file.labelPoint.y + 3}
              textAnchor={outwardAnchor(file.labelPoint)}
            >
              {truncateLabel(pathTail(file.collision.path) ?? file.collision.path)}
            </text>
          </g>
        ))}

        {layout.chords.map((chord) =>
          chord.pill === null ? null : (
            <g
              key={`pill:${chord.key}`}
              className="syn-orbit-pill"
              data-orbit-collision-pill={chord.collision.seatKeys.length}
              {...activationProps(
                `${chord.collision.seatKeys.length} seats colliding on ${chord.collision.path}`,
                () => openCollision(chord.cluster, chord.collision),
              )}
            >
              <polygon
                className="syn-orbit-node-focus"
                points={chamferPoints(chord.pill, 30, 20, 6)}
              />
              <polygon
                className="syn-orbit-pill-body"
                points={chamferPoints(chord.pill, 22, 13, 4)}
              />
              <text
                className="syn-orbit-pill-text"
                x={chord.pill.x}
                y={chord.pill.y + 3}
                textAnchor="middle"
              >
                {`${chord.collision.seatKeys.length}!`}
              </text>
            </g>
          ),
        )}

        <g
          className="syn-orbit-crest"
          transform={`translate(${roundOrbit(ORBIT_CX * (1 - crestScale))} ${roundOrbit(ORBIT_CY * (1 - crestScale))}) scale(${roundOrbit(crestScale * 1000) / 1000})`}
          aria-hidden="true"
        >
          <SynapticOctopusMark
            className="syn-orbit-crest-mark"
            posture={
              layout.chords.length > 0
                ? "collision"
                : layout.seats.some((seat) => seat.phase === "gate")
                  ? "hazard"
                  : layout.seats.length > 0
                    ? "working"
                    : "nominal"
            }
          />
        </g>
      </svg>
      <div className="syn-orbit-legend" data-slot="constellation-radar-legend">
        {ORBIT_RINGS.map((ring) => (
          <span key={ring.id} className="syn-orbit-legend-item">
            <span
              aria-hidden="true"
              className="syn-orbit-legend-swatch"
              data-orbit-legend={ring.id}
            />
            {ring.label}
          </span>
        ))}
        {layout.hiddenSeatCount > 0 ? (
          <span
            className="syn-orbit-legend-item syn-orbit-legend-overflow"
            data-orbit-overflow={layout.hiddenSeatCount}
          >
            {`+${layout.hiddenSeatCount} SEATS OFF-RADAR`}
          </span>
        ) : null}
      </div>
    </div>
  );
}

interface EmptyConstellationProps {
  readonly hasProjects: boolean;
  readonly scope: SettledScope;
  readonly onNewMission: () => void;
}

function EmptyConstellation({ hasProjects, scope, onNewMission }: EmptyConstellationProps) {
  const title = !hasProjects
    ? "No projects in orbit"
    : scope === "settled"
      ? "No settled missions"
      : "All quiet in the constellation";
  const detail = !hasProjects
    ? "Add a project to start launching missions."
    : "No live missions match this view. Launch one to bring the fleet online.";
  return (
    <div className="syn-const-empty syn-surface" data-slot="constellation-empty">
      <Radar className="h-6 w-6 text-[var(--syn-cyan)]" aria-hidden="true" />
      <h2 className="text-sm font-semibold text-[var(--ink-primary)]">{title}</h2>
      <p className="text-xs text-[var(--ink-muted)]">{detail}</p>
      <div className="flex flex-wrap justify-center gap-2">
        <button
          type="button"
          className="syn-const-chip"
          onClick={() => useCockpitStore.getState().openAddProjectModal()}
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
          Add Project
        </button>
        <button type="button" className="syn-const-cta" onClick={onNewMission}>
          <Plus className="h-3 w-3" aria-hidden="true" />
          New Mission
        </button>
      </div>
    </div>
  );
}

export function ConstellationView({ onStartDraft }: ConstellationViewProps) {
  const shell = useCockpitStore((state) => state.shell);
  const activeThread = useCockpitStore((state) => state.activeThread);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsByThreadId = useCockpitStore((state) => state.threadSubagentsByThreadId);
  const providers = useCockpitStore((state) => state.providers);
  const selectedProjectFilterId = useCockpitStore((state) => state.selectedProjectFilterId);
  const setSelectedProjectFilterId = useCockpitStore((state) => state.setSelectedProjectFilterId);
  const [scope, setScope] = useState<SettledScope>("active");
  const [mode, setMode] = useState<ConstellationMode>("grid");

  const projectId =
    selectedProjectFilterId !== null && shell.projectsById[selectedProjectFilterId] !== undefined
      ? selectedProjectFilterId
      : null;
  const source = useMemo(
    () => ({
      shell,
      activeThread,
      subagentTelemetryByKey,
      threadSubagentsByThreadId,
      providers,
    }),
    [activeThread, providers, shell, subagentTelemetryByKey, threadSubagentsByThreadId],
  );
  const clusters = useMemo(
    () =>
      selectConstellationClusters(source, {
        projectId,
        includeSettled: scope !== "active",
        settledOnly: scope === "settled",
      }),
    [projectId, scope, source],
  );
  const pulse = useMemo(
    () => selectConstellationFleetPulse(source, { projectId }),
    [projectId, source],
  );
  const projects = useMemo(() => selectConstellationProjects({ shell }), [shell]);
  const attentionRows = useMemo(() => deriveAttentionInbox(shell), [shell]);
  const launchProjectId = projectId ?? clusters[0]?.projectId ?? null;

  return (
    <section
      className="syn-const-root syn-topo-canvas"
      data-slot="constellation-view"
      aria-label="Constellation mission control"
    >
      <div className="syn-const-filterbar" role="toolbar" aria-label="Constellation filters">
        <button
          type="button"
          className="syn-const-chip"
          data-active={projectId === null ? "true" : "false"}
          aria-pressed={projectId === null}
          onClick={() => setSelectedProjectFilterId(null)}
        >
          All projects
        </button>
        {projects.map((project) => (
          <button
            key={project.id}
            type="button"
            className="syn-const-chip"
            data-active={projectId === project.id ? "true" : "false"}
            aria-pressed={projectId === project.id}
            onClick={() => setSelectedProjectFilterId(projectId === project.id ? null : project.id)}
          >
            <ProjectFavicon project={project} size="xs" />
            <span className="truncate">{project.title}</span>
          </button>
        ))}
        <span className="ml-auto" />
        <div
          className="syn-const-seg syn-const-mode"
          role="group"
          aria-label="Constellation view mode"
          data-slot="constellation-mode"
        >
          {MODE_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              className="syn-const-chip"
              data-active={mode === option.id ? "true" : "false"}
              data-mode={option.id}
              aria-pressed={mode === option.id}
              onClick={() => setMode(option.id)}
            >
              {option.id === "grid" ? (
                <LayoutGrid className="h-3 w-3" aria-hidden="true" />
              ) : (
                <Radar className="h-3 w-3" aria-hidden="true" />
              )}
              {option.label}
            </button>
          ))}
        </div>
        <div className="syn-const-seg" role="group" aria-label="Mission scope">
          {SCOPE_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              className="syn-const-chip"
              data-active={scope === option.id ? "true" : "false"}
              aria-pressed={scope === option.id}
              onClick={() => setScope(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <button type="button" className="syn-const-cta" onClick={() => onStartDraft(projectId)}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          New Mission
        </button>
      </div>

      <div className="syn-const-body" data-slot="constellation-body" data-mode={mode}>
        <div className="syn-const-field">
          {clusters.length === 0 ? (
            <EmptyConstellation
              hasProjects={projects.length > 0}
              scope={scope}
              onNewMission={() => onStartDraft(projectId)}
            />
          ) : mode === "radar" ? (
            <OrbitalRadar clusters={clusters} />
          ) : (
            <div className="syn-const-clusters">
              {clusters.map((cluster) => (
                <ConstellationClusterView key={cluster.projectId} cluster={cluster} />
              ))}
            </div>
          )}
        </div>

        <div className="syn-const-dock-row">
          <AttentionStream rows={attentionRows} />
          <OmniLauncher
            projects={projects}
            preferredProjectId={launchProjectId}
            onStartDraft={onStartDraft}
          />
        </div>
        <FleetPulseHud pulse={pulse} />
      </div>
    </section>
  );
}
