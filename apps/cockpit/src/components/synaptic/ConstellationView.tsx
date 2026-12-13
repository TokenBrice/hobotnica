import { useQuotaProviders, useQuotaClock } from "./useQuotaProviders.ts";
import { formatQuotaWindowLabel, formatResetDuration } from "../../state/quotaDisplay.ts";
import { HudSelect } from "../HudSelect.tsx";
import { attributeProvider } from "../../state/fleetIndex.ts";
import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ThreadLaunchWorkspaceStrategy,
  WireOrchestrationV2ThreadShell,
  WireServerProviderState,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { matchRosters, resolveRosters } from "@hobotnica/shared/rosterMatch";
import {
  BellRing,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  LayoutGrid,
  Orbit,
  Plus,
  Radar,
  Rocket,
  TriangleAlert,
  Users,
} from "lucide-react";
import {
  memo,
  useCallback,
  useMemo,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-constellation.css";
import { useT } from "../../i18n/index.ts";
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
  type FiberCurve,
} from "../../state/constellationSelectors.ts";
import { groupFleetAgentsByWave, selectThreadFleet } from "../../state/fleetReducer.ts";
import { selectOlderSettledCursorForScope } from "../../state/shellReducer.ts";
import { resolveStorage } from "../../state/localPersistence.ts";
import { pickDefaultModelSelection } from "../../state/modelSelection.ts";
import { NEW_THREAD_DRAFT_KEY } from "../../state/store/pendingLaunch.ts";
import {
  formatResetCountdown,
  resolveEffectiveDefaultRuntimeMode,
  resolveProviderIdentityMeta,
  type QuotaMicroBarWindow,
} from "../../state/providerOptions.ts";
import {
  describeAgentStatus,
  resolveAgentCwd,
  resolveTotalTokens,
} from "../../state/subagentFormat.ts";
import { ElapsedTimer } from "../ElapsedTimer.tsx";
import { ProjectFavicon } from "../ProjectFavicon.tsx";
import { OrbitInspector } from "./orbit/OrbitPanels.tsx";
import { OrbitalInstrument } from "./orbit/OrbitalInstrument.tsx";
import {
  classifySeat,
  seatSeverity,
  threadStatusLabel,
  type OrbitSelection,
} from "./orbit/orbitScene.ts";
import { DualTrackQuotaDial, type HudMeterTone } from "./SynapticMeters.tsx";
import { FiberTelemetryMarks } from "./SynapticWaveGraph.tsx";

export interface ConstellationLocateWave {
  readonly threadId: string;
  readonly waveId: string;
}

export interface ConstellationViewProps {
  readonly compactFilter?: boolean;
  readonly onStartDraft: (projectId?: string | null) => void;
  /** Opens a thread beside the current work under the workspace pane policy. */
  readonly onOpenBeside?: (threadId: string) => void;
  /** Opens Neural Grid scoped to one provider instance; defaults to the Grid lens. */
  readonly onOpenProvider?: (instanceId: string) => void;
  /** Enters wave review with the camera on that thread; a new value re-enters review. */
  readonly locateWave?: ConstellationLocateWave | null;
}

type SettledScope = "live" | "all" | "settled";
type ConstellationMode = "holo" | "cards";

const MODE_OPTIONS: ReadonlyArray<{ readonly id: ConstellationMode; readonly label: string }> = [
  { id: "holo", label: "HOLO" },
  { id: "cards", label: "CARDS" },
];

const SCOPE_OPTIONS: ReadonlyArray<{ readonly id: SettledScope; readonly label: string }> = [
  { id: "live", label: "Live" },
  { id: "all", label: "All" },
  { id: "settled", label: "Settled" },
];

const VIEW_STORAGE_KEY = "hobotnica.cockpit.v1.constellationView";

/** Flat and Index were retired; a stored choice of either migrates to Holo. */
function readPersistedView(): ConstellationMode {
  try {
    const storage = resolveStorage();
    const value = storage?.getItem(VIEW_STORAGE_KEY) ?? null;
    if (value === "cards") return "cards";
    if (value === "flat" || value === "index") storage?.setItem(VIEW_STORAGE_KEY, "holo");
  } catch {
    // Unreadable storage opens the default view.
  }
  return "holo";
}

function writePersistedView(view: ConstellationMode): void {
  try {
    resolveStorage()?.setItem(VIEW_STORAGE_KEY, view);
  } catch {
    // Storage can be full or blocked; the view still switches for this session.
  }
}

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

const PROVIDER_STATUS_LABEL: Readonly<Record<WireServerProviderState, string>> = {
  ready: "ready",
  warning: "warning",
  error: "error",
  disabled: "disabled",
};

const PR_STATE_LABEL: Readonly<Record<"open" | "closed" | "merged", string>> = {
  open: "open",
  closed: "closed",
  merged: "merged",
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
  const seat = cluster.agents.find((node) => node.taskId === collision.taskIds[0]);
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
  const indexByKey = new Map(satellites.map((node, index) => [node.taskId, index]));
  const chords = collisions.flatMap((collision) => {
    const indices = collision.taskIds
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
            key={node.taskId}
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
  const t = useT("constellation");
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
      aria-label={t("Inspect {label}", { label })}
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
          {t("{tokens} tok", { tokens: formatCompactTokens(node.totalTokens ?? 0) })}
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

interface ClusterProps {
  readonly cluster: ConstellationCluster;
}

const ConstellationClusterView = memo(function ConstellationClusterView({ cluster }: ClusterProps) {
  const t = useT("constellation");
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
      aria-label={t("{title} mission cluster", { title: cluster.title })}
    >
      <div className="syn-const-row">
        <button
          type="button"
          className="syn-const-core syn-surface-rim"
          data-slot="constellation-core"
          data-tone={featured.tone}
          onClick={() => openThread(featured.thread.id)}
          aria-label={t("Open {title}", { title: featured.thread.title })}
        >
          <span className="flex min-w-0 items-center gap-2">
            <ProjectFavicon project={cluster.project} title={cluster.title} size="md" />
            <span className="min-w-0 flex-1 truncate text-[11px] font-semibold tracking-wide text-[var(--ink-secondary)] uppercase">
              {cluster.title}
            </span>
            <span className="syn-const-pill" title={t("Live missions in this project")}>
              {t(cluster.threads.length === 1 ? "{count} mission" : "{count} missions", {
                count: cluster.threads.length,
              })}
            </span>
          </span>
          <span className="line-clamp-2 text-sm leading-snug font-medium text-[var(--ink-primary)]">
            {featured.thread.title}
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="syn-const-pill" data-tone={featured.tone}>
              {threadStatusLabel(featured, t)}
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
                <GitPullRequest className="h-2.5 w-2.5" aria-hidden="true" />#{pr.number}{" "}
                {t(pr.isDraft ? "draft" : PR_STATE_LABEL[pr.state])}
              </span>
            ) : null}
            {cluster.needsYouCount > 0 ? (
              <span className="syn-const-pill" data-tone="needs_you">
                {t("{count} needs you", { count: cluster.needsYouCount })}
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
            <div className="syn-const-sats" role="list" aria-label={t("Active child agents")}>
              {visible.map((node) => (
                <div key={node.taskId} role="listitem" className="min-w-0">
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
                    {expanded
                      ? t("Show fewer seats")
                      : t("+{count} more seats", { count: overflowCount })}
                  </button>
                </div>
              ) : null}
            </div>
          </>
        ) : (
          <p className="syn-const-no-seats">{t("No active child agents")}</p>
        )}
      </div>
      {otherThreads.length > 0 ? (
        <div className="syn-const-missions">
          {otherThreads.slice(0, MAX_MISSION_CHIPS).map((node) => {
            const statusText = threadStatusLabel(node, t);
            return (
              <button
                key={node.thread.id}
                type="button"
                className="syn-const-chip"
                data-thread-id={node.thread.id}
                onClick={() => openThread(node.thread.id)}
                title={`${node.thread.title} · ${statusText}`}
              >
                <span className="syn-const-pill" data-tone={node.tone}>
                  {statusText}
                </span>
                <span className="truncate">{node.thread.title}</span>
              </button>
            );
          })}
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
          title={t("{seats} edit {path} (path match, not a detected conflict)", {
            seats: collision.seatTitles.join(", "),
            path: collision.path,
          })}
        >
          <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="syn-const-collision-label">
            {t("SHARED EDIT PATH · {path}", { path: collision.path })}
          </span>
          <span className="min-w-0 flex-1 truncate text-right">
            {collision.seatTitles.join(" ⇄ ")}
          </span>
        </button>
      ))}
      {cluster.collisions.length > MAX_COLLISION_BANNERS ? (
        <p className="mt-1 font-mono text-[10px] text-[var(--status-failed)]">
          {t("+{count} more shared edit paths", {
            count: cluster.collisions.length - MAX_COLLISION_BANNERS,
          })}
        </p>
      ) : null}
    </section>
  );
});

function AttentionStream({ rows }: { readonly rows: ReadonlyArray<AttentionInboxRow> }) {
  const t = useT("constellation");
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const top = rows.slice(0, MAX_ATTENTION_ROWS);
  return (
    <aside
      className="syn-const-dock syn-const-attention syn-surface"
      data-slot="constellation-attention"
      aria-label={t("Live attention signal stream")}
    >
      <header className="mb-2 flex items-center gap-2">
        <BellRing className="h-3.5 w-3.5 text-[var(--status-needs-you)]" aria-hidden="true" />
        <span className="text-[11px] font-semibold tracking-wide text-[var(--ink-secondary)] uppercase">
          {t("Attention stream")}
        </span>
        <span className="syn-const-pill ml-auto" data-tone={rows.length > 0 ? "needs_you" : ""}>
          {rows.length}
        </span>
      </header>
      {top.length === 0 ? (
        <p className="py-2 text-xs text-[var(--ink-muted)]">
          {t("No pending signals. Fleet is clear.")}
        </p>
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
                    ? t("More")
                    : t(ATTENTION_KIND_LABELS[row.action.kind] ?? "Action")}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-xs text-[var(--ink-primary)]">{row.label}</span>
                  <span className="truncate text-[10px] text-[var(--ink-muted)]">
                    {project?.title ?? t("Project")} · {destination.title}
                  </span>
                </span>
                <button
                  type="button"
                  className="syn-const-chip"
                  onClick={() =>
                    useCockpitStore.getState().jumpToAttention(row.destination, row.focus)
                  }
                  aria-label={t("Review {label}", { label: row.label })}
                >
                  {t("Review")}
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
        {t("Open Triage Deck")}
      </button>
    </aside>
  );
}

interface OmniLauncherProps {
  readonly projects: ReadonlyArray<WireOrchestrationProjectShell>;
  readonly preferredProjectId: string | null;
  readonly onStartDraft: (projectId?: string | null) => void;
}

type LauncherError =
  | { readonly kind: "settings_loading" }
  | { readonly kind: "message"; readonly message: string };

function OmniLauncher({ projects, preferredProjectId, onStartDraft }: OmniLauncherProps) {
  const t = useT("constellation");
  const providers = useCockpitStore((state) => state.providers);
  const settings = useCockpitStore((state) => state.settings);
  const launchingThreadId = useCockpitStore((state) => state.launchingThreadId);
  const [projectChoice, setProjectChoice] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [worktreeOverride, setWorktreeOverride] = useState<boolean | null>(null);
  const [rosterId, setRosterId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<LauncherError | null>(null);

  const project =
    projectChoice !== null
      ? (projects.find((candidate) => candidate.id === projectChoice) ?? null)
      : (projects.find((candidate) => candidate.id === preferredProjectId) ?? projects[0] ?? null);
  const missingProject = projectChoice !== null && project === null;
  const keepDestination = () => {
    if (projectChoice === null && project !== null) setProjectChoice(project.id);
  };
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
    if (busy || missingProject) return;
    const trimmed = text.trim();
    if (trimmed.length > 0 && settings === null) {
      setError({ kind: "settings_loading" });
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
      const { activeThreadId, activeLens } = useCockpitStore.getState();
      const workspaceStrategy = await resolveWorkspaceStrategy(project.workspaceRoot);
      await useCockpitStore.getState().launchThread(
        {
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
        },
        { activeThreadId, activeLens },
      );
      setText("");
      setRosterId("");
    } catch (launchError) {
      setError({
        kind: "message",
        message: launchError instanceof Error ? launchError.message : String(launchError),
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      className="syn-const-dock syn-const-launch syn-surface-brand"
      data-slot="constellation-launcher"
      aria-label={t("Omni-directive quick launcher")}
      onSubmit={(event) => void handleSubmit(event)}
    >
      <div className="flex items-center gap-2">
        <Rocket className="h-4 w-4 shrink-0 text-[var(--accent-brand)]" aria-hidden="true" />
        <input
          type="text"
          className="syn-const-input flex-1"
          value={text}
          onChange={(event) => {
            keepDestination();
            setText(event.target.value);
          }}
          placeholder={t("Launch mission, steer fleet, or pick a roster...")}
          aria-label={t("Mission directive")}
          disabled={busy}
        />
        <button type="submit" className="syn-const-cta" disabled={busy || missingProject}>
          {busy ? t("Launching") : t("Launch")}
        </button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <HudSelect
          density="compact"
          className="syn-const-select"
          aria-label={t("Mission project")}
          value={project?.id ?? ""}
          onChange={(event) => setProjectChoice(event.target.value || null)}
          disabled={busy || projects.length === 0}
        >
          {missingProject ? (
            <option value="" disabled>
              {t("Project unavailable · choose another")}
            </option>
          ) : projects.length === 0 ? (
            <option value="">{t("No projects")}</option>
          ) : null}
          {projects.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.title}
            </option>
          ))}
        </HudSelect>
        <button
          type="button"
          className="syn-const-chip"
          data-active={useWorktree ? "true" : "false"}
          aria-pressed={useWorktree}
          disabled={busy}
          onClick={() => {
            keepDestination();
            setWorktreeOverride(!useWorktree);
          }}
        >
          <GitBranch className="h-3 w-3" aria-hidden="true" />
          {useWorktree ? t("New worktree") : t("Project root")}
        </button>
        <HudSelect
          density="compact"
          className="syn-const-select"
          aria-label={t("Saved roster")}
          value={roster?.id ?? ""}
          onChange={(event) => {
            keepDestination();
            setRosterId(event.target.value);
          }}
          disabled={busy || rosters.length === 0}
        >
          <option value="">{rosters.length === 0 ? t("No saved rosters") : t("No roster")}</option>
          {rosters.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.name}
            </option>
          ))}
        </HudSelect>
        {error !== null ? (
          <span role="alert" className="min-w-0 truncate text-xs text-[var(--status-failed)]">
            {error.kind === "settings_loading"
              ? t("Settings are still loading. Your directive is kept; launch again in a moment.")
              : error.message}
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

function ProviderQuotaDial({
  pool,
  now,
  onOpenProvider,
}: {
  readonly pool: ConstellationProviderPool;
  readonly now: number;
  readonly onOpenProvider: (instanceId: string) => void;
}) {
  const t = useT("constellation");
  const remaining = pool.remainingPercent;
  const { primary, secondary } = splitPoolWindows(pool);
  const readout =
    remaining === null ? t("n/a") : t("{percent}% left", { percent: Math.round(remaining) });
  const statusLabel = t(PROVIDER_STATUS_LABEL[pool.status]);
  const tone = poolDialTone(pool);
  const resets = [primary, secondary].flatMap((window) => {
    if (!window?.resetsAt) return [];
    const duration = formatResetCountdown(window.resetsAt, now);
    return duration
      ? [`${formatQuotaWindowLabel(window.shortLabel)} ${formatResetDuration(duration)}`]
      : [];
  });
  return (
    <button
      type="button"
      className="syn-const-ring-btn"
      data-slot="constellation-provider-ring"
      data-health={pool.health}
      style={{ "--syn-seat-color": pool.colorVar } as CSSProperties}
      onClick={() => onOpenProvider(pool.instanceId)}
      data-quota-tone={tone}
      aria-label={
        remaining === null
          ? t("{label} quota unreported · {status}", { label: pool.label, status: statusLabel })
          : t("{label} quota {percent}% remaining · {status}", {
              label: pool.label,
              percent: Math.round(remaining),
              status: statusLabel,
            })
      }
    >
      <DualTrackQuotaDial
        primaryWindow={{
          percent: primary?.remainingPercent ?? null,
          label: t("{label} left", {
            label: primary ? formatQuotaWindowLabel(primary.shortLabel) : t("Quota"),
          }),
        }}
        secondaryWindow={
          secondary === undefined
            ? null
            : {
                percent: secondary.remainingPercent,
                label: t("{label} left", { label: formatQuotaWindowLabel(secondary.shortLabel) }),
              }
        }
        tone={tone}
        size={40}
        ariaLabel={t("{label} quota dial", { label: pool.label })}
        className="syn-const-dial"
      />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-xs font-medium text-[var(--ink-primary)]">{pool.label}</span>
        <span className="font-mono text-[10px] text-[var(--ink-muted)]">
          {readout} · {t("{count} live", { count: pool.activeSeatCount })} · {statusLabel}
          {pool.rootRunCount > 0
            ? ` · ${t(pool.rootRunCount === 1 ? "{count} root" : "{count} roots", {
                count: pool.rootRunCount,
              })}`
            : null}
          {pool.inferredSeatCount > 0
            ? ` · ${t("{count} inferred", { count: pool.inferredSeatCount })}`
            : null}
        </span>
        {resets.length > 0 ? (
          <span className="truncate font-mono text-[10px] text-[var(--ink-muted)]">
            {t("reset {resets}", { resets: resets.join(" · ") })}
          </span>
        ) : null}
      </span>
    </button>
  );
}

interface FleetPulseHudProps {
  readonly pulse: ConstellationFleetPulse;
  readonly onOpenProvider: (instanceId: string) => void;
  readonly sinceLastVisit: VisitDiff | null;
  /** Contextual detail for the current selection, kept above counts and launch affordances. */
  readonly children?: ReactNode;
}

function FleetPulseHud({ pulse, onOpenProvider, sinceLastVisit, children }: FleetPulseHudProps) {
  const t = useT("constellation");
  const now = useQuotaClock(
    null,
    pulse.providerPools.some((pool) => pool.windows.some((w) => w.resetsAt !== null)),
  );
  const metrics = [
    { id: "active-seats", label: t("Active seats"), value: String(pulse.activeSeatCount) },
    { id: "missions", label: t("Missions"), value: String(pulse.activeRootThreadCount) },
    { id: "worktrees", label: t("Worktrees"), value: String(pulse.activeWorktreeCount) },
    { id: "tokens", label: t("Tokens"), value: formatCompactTokens(pulse.activeTokenTotal) },
  ];
  return (
    <aside
      className="syn-const-dock syn-const-hud syn-surface"
      data-slot="constellation-hud"
      aria-label={t("Selection, fleet pulse and provider pools")}
    >
      {children}
      <header className="mb-2 flex items-center gap-2">
        <Radar className="h-3.5 w-3.5 text-[var(--syn-cyan)]" aria-hidden="true" />
        <span className="text-[11px] font-semibold tracking-wide text-[var(--ink-secondary)] uppercase">
          {t("Fleet pulse")}
        </span>
      </header>
      <dl className="grid grid-cols-2 gap-1.5">
        {metrics.map((metric) => (
          <div key={metric.id} className="syn-const-metric">
            <dt className="text-[10px] text-[var(--ink-muted)]">{metric.label}</dt>
            <dd className="font-mono text-base text-[var(--ink-primary)] tabular-nums">
              {metric.value}
            </dd>
          </div>
        ))}
      </dl>
      {pulse.unreportedSeatCount > 0 ||
      pulse.unownedSeatCount > 0 ||
      pulse.pausedSeatCount > 0 ||
      pulse.unattributedSeatCount > 0 ? (
        <p className="my-2 text-xs text-[var(--ink-secondary)]">
          {[
            pulse.unreportedSeatCount > 0
              ? t("{count} not loaded", { count: pulse.unreportedSeatCount })
              : null,
            pulse.unownedSeatCount > 0
              ? t("{count} without a known root", { count: pulse.unownedSeatCount })
              : null,
            pulse.pausedSeatCount > 0
              ? t("{count} paused", { count: pulse.pausedSeatCount })
              : null,
            pulse.unattributedSeatCount > 0
              ? t("{count} outside enabled pools", { count: pulse.unattributedSeatCount })
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      ) : null}
      {sinceLastVisit !== null ? (
        <p className="syn-const-since" data-slot="constellation-since-visit">
          {t(
            "All projects · Since your visit {minutes} min ago, {added} new · {settled} left live · {waiting} newly waiting",
            {
              minutes: sinceLastVisit.minutesAgo,
              added: sinceLastVisit.added,
              settled: sinceLastVisit.settled,
              waiting: sinceLastVisit.waiting,
            },
          )}
          {sinceLastVisit.truncated ? ` · ${t("partial baseline")}` : ""}
        </p>
      ) : null}
      <h3 className="mt-3 mb-1 text-[10px] font-semibold tracking-wide text-[var(--ink-muted)] uppercase">
        {t("Provider pools")}
      </h3>
      {pulse.providerPools.length === 0 ? (
        <p className="text-xs text-[var(--ink-muted)]">{t("No providers enabled.")}</p>
      ) : (
        <div className="flex flex-col gap-0.5">
          {pulse.providerPools.map((pool) => (
            <ProviderQuotaDial
              key={pool.instanceId}
              now={now}
              pool={pool}
              onOpenProvider={onOpenProvider}
            />
          ))}
        </div>
      )}
    </aside>
  );
}

interface EmptyConstellationProps {
  readonly hasProjects: boolean;
  readonly scope: SettledScope;
  readonly onNewThread: () => void;
  readonly onReviewWave: (() => void) | null;
}

function EmptyConstellation({
  hasProjects,
  scope,
  onNewThread,
  onReviewWave,
}: EmptyConstellationProps) {
  const t = useT("constellation");
  const title = !hasProjects
    ? t("No projects in orbit")
    : scope === "settled"
      ? t("No settled threads")
      : t("Nothing live in the constellation");
  const detail = !hasProjects
    ? t("Open a project to start a thread.")
    : t("No thread in this view is running or waiting. Nothing is drawn that is not real.");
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
          {t("Open a project")}
        </button>
        <button type="button" className="syn-const-cta" onClick={onNewThread}>
          <Plus className="h-3 w-3" aria-hidden="true" />
          {t("New thread")}
        </button>
        {onReviewWave !== null ? (
          <button type="button" className="syn-const-chip" onClick={onReviewWave}>
            {t("Review completed wave")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/* Since-last-visit counts: a bounded in-memory baseline, dropped on disconnect or session change. */

const MAX_BASELINE_KEYS = 512;

interface VisitBaseline {
  readonly seatKeys: ReadonlySet<string>;
  readonly waitingKeys: ReadonlySet<string>;
  readonly atMs: number;
  readonly truncated: boolean;
}

interface VisitDiff {
  readonly added: number;
  readonly settled: number;
  readonly waiting: number;
  readonly minutesAgo: number;
  readonly truncated: boolean;
}

let lastVisitBaseline: VisitBaseline | null = null;
let visitDelta: VisitDiff | null = null;

/* Return restores the same selection and filters within one auth session. */
let rememberedSelection: OrbitSelection | null = null;
let rememberedScope: SettledScope = "live";
/** Project filters chosen this session, most recent first; null until the first choice. */
let rememberedRecentProjects: ReadonlyArray<string> | null = null;

useCockpitStore.subscribe((state, previous) => {
  const sessionChanged =
    state.session !== previous.session || state.authStatus !== previous.authStatus;
  if (sessionChanged) {
    rememberedSelection = null;
    rememberedScope = "live";
    rememberedRecentProjects = null;
  }
  if (sessionChanged || state.connectionState !== "connected") {
    lastVisitBaseline = null;
    visitDelta = null;
  } else if (state.activeLens !== previous.activeLens) {
    if (previous.activeLens === "constellation") {
      lastVisitBaseline = snapshotVisit(selectConstellationClusters(previous), Date.now());
    } else if (state.activeLens === "constellation" && lastVisitBaseline !== null) {
      visitDelta = diffVisit(
        lastVisitBaseline,
        snapshotVisit(selectConstellationClusters(state), Date.now()),
      );
    }
  }
});

function snapshotVisit(clusters: ReadonlyArray<ConstellationCluster>, atMs: number): VisitBaseline {
  const seats = clusters.flatMap((cluster) => cluster.agents);
  const keys = seats.map((node) => node.taskId);
  const waiting = seats
    .filter((node) => seatSeverity(classifySeat(node.agent)) === "attention")
    .map((node) => node.taskId);
  return {
    seatKeys: new Set(keys.slice(0, MAX_BASELINE_KEYS)),
    waitingKeys: new Set(waiting.slice(0, MAX_BASELINE_KEYS)),
    atMs,
    truncated: keys.length > MAX_BASELINE_KEYS,
  };
}

function diffVisit(baseline: VisitBaseline, current: VisitBaseline): VisitDiff {
  let added = 0;
  let waiting = 0;
  for (const key of current.seatKeys) if (!baseline.seatKeys.has(key)) added += 1;
  for (const key of current.waitingKeys) if (!baseline.waitingKeys.has(key)) waiting += 1;
  let settled = 0;
  for (const key of baseline.seatKeys) if (!current.seatKeys.has(key)) settled += 1;
  return {
    added,
    settled,
    waiting,
    minutesAgo: Math.max(1, Math.round((current.atMs - baseline.atMs) / 60_000)),
    truncated: baseline.truncated || current.truncated,
  };
}

/* Project filter: All, a few recent projects as chips, and one chooser for the rest. */

const RECENT_PROJECT_CHIPS = 3;
const MAX_REMEMBERED_PROJECTS = 8;

/** Projects by their newest live thread update, newest first. */
function seedRecentProjects(
  projects: ReadonlyArray<WireOrchestrationProjectShell>,
  threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): ReadonlyArray<string> {
  const latest = new Map<string, string>();
  for (const thread of Object.values(threadsById)) {
    if (thread.archivedAt != null || thread.deletedAt != null) continue;
    const current = latest.get(thread.projectId);
    if (current === undefined || thread.updatedAt > current) {
      latest.set(thread.projectId, thread.updatedAt);
    }
  }
  const stamp = (project: WireOrchestrationProjectShell) => latest.get(project.id) ?? "";
  return projects
    .filter((project) => latest.has(project.id))
    .toSorted((left, right) =>
      stamp(left) < stamp(right) ? 1 : stamp(left) > stamp(right) ? -1 : 0,
    )
    .slice(0, MAX_REMEMBERED_PROJECTS)
    .map((project) => project.id);
}

/** A few projects fit as chips; past that, recents become chips and the rest go to the chooser. */
function splitProjectChips(
  projects: ReadonlyArray<WireOrchestrationProjectShell>,
  recents: ReadonlyArray<string>,
  selectedId: string | null,
  limit: number,
) {
  if (projects.length <= limit + 1) return { chips: projects, overflow: [] };
  const byId = new Map(projects.map((project) => [project.id, project]));
  const ordered = [
    ...new Set([...recents.filter((id) => byId.has(id)), ...projects.map((project) => project.id)]),
  ];
  let ids = ordered.slice(0, limit);
  // The active filter is always visible as a pressed chip.
  if (selectedId !== null && byId.has(selectedId) && !ids.includes(selectedId)) {
    ids = [selectedId, ...ids.slice(0, limit - 1)];
  }
  const shown = new Set(ids);
  return {
    chips: ids.map((id) => byId.get(id)!),
    overflow: projects.filter((project) => !shown.has(project.id)),
  };
}

interface ProjectFilterProps {
  readonly compact: boolean;
  readonly projects: ReadonlyArray<WireOrchestrationProjectShell>;
  readonly recents: ReadonlyArray<string>;
  readonly selectedId: string | null;
  /** `promote` moves the project to the front of the recent chips. */
  readonly onChoose: (projectId: string | null, promote: boolean) => void;
}

function ProjectFilter({ projects, recents, selectedId, onChoose, compact }: ProjectFilterProps) {
  const t = useT("constellation");
  const { chips, overflow } = splitProjectChips(
    projects,
    recents,
    selectedId,
    compact ? 1 : RECENT_PROJECT_CHIPS,
  );
  return (
    <div
      className="syn-const-projects"
      role="group"
      aria-label={t("Project filter")}
      data-slot="constellation-project-filter"
    >
      <button
        type="button"
        className="syn-const-chip"
        data-active={selectedId === null ? "true" : "false"}
        aria-pressed={selectedId === null}
        onClick={() => onChoose(null, false)}
      >
        {t("All projects")}
      </button>
      {chips.map((project) => (
        <button
          key={project.id}
          type="button"
          className="syn-const-chip syn-const-project-chip"
          data-project-chip={project.id}
          data-active={selectedId === project.id ? "true" : "false"}
          aria-pressed={selectedId === project.id}
          title={project.title}
          onClick={() => onChoose(selectedId === project.id ? null : project.id, false)}
        >
          <ProjectFavicon project={project} size="xs" />
          <span className="truncate">{project.title}</span>
        </button>
      ))}
      {overflow.length > 0 ? (
        <HudSelect
          density="compact"
          className="syn-const-select syn-const-project-select"
          aria-label={t("More projects")}
          value=""
          onChange={(event) => {
            if (event.target.value !== "") onChoose(event.target.value, true);
          }}
        >
          <option value="">{t("More projects ({count})", { count: overflow.length })}</option>
          {overflow.map((project) => (
            <option key={project.id} value={project.id}>
              {project.title}
            </option>
          ))}
        </HudSelect>
      ) : null}
    </div>
  );
}

type ReviewTarget = ConstellationLocateWave;

function reviewKey(target: ReviewTarget | null | undefined): string | null {
  return target === null || target === undefined ? null : `${target.threadId}\n${target.waveId}`;
}

export function ConstellationView({
  compactFilter = false,
  onStartDraft,
  onOpenBeside,
  onOpenProvider,
  locateWave = null,
}: ConstellationViewProps) {
  const t = useT("constellation");
  const tApprovals = useT("approvals");
  const shell = useCockpitStore((state) => state.shell);
  const activeThread = useCockpitStore((state) => state.activeThread);
  const rootThreadsById = useCockpitStore((state) => state.rootThreadsById);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsByThreadId = useCockpitStore((state) => state.threadSubagentsByThreadId);
  const providers = useQuotaProviders(useCockpitStore((state) => state.providers));
  const selectedWaveIdByThreadId = useCockpitStore((state) => state.selectedWaveIdByThreadId);
  const selectedProjectFilterId = useCockpitStore((state) => state.selectedProjectFilterId);
  const setSelectedProjectFilterId = useCockpitStore((state) => state.setSelectedProjectFilterId);

  const [scope, setScopeState] = useState<SettledScope>(rememberedScope);
  const [view, setView] = useState<ConstellationMode>(readPersistedView);
  const [recentProjectIds, setRecentProjectIds] = useState(rememberedRecentProjects);
  const [review, setReview] = useState<ReviewTarget | null>(locateWave);
  const [appliedLocate, setAppliedLocate] = useState<string | null>(reviewKey(locateWave));
  const [selection, setSelectionState] = useState<OrbitSelection | null>(
    locateWave === null ? rememberedSelection : { kind: "thread", threadId: locateWave.threadId },
  );

  const setSelection = (next: OrbitSelection | null) => {
    rememberedSelection = next;
    setSelectionState(next);
  };
  const setScope = (next: SettledScope) => {
    rememberedScope = next;
    setScopeState(next);
    setReview(null);
  };

  // A new locate request re-enters review even when the lens is already mounted.
  const locateKey = reviewKey(locateWave);
  if (locateKey !== appliedLocate) {
    setAppliedLocate(locateKey);
    if (locateWave !== null) {
      setReview(locateWave);
      setSelectionState({ kind: "thread", threadId: locateWave.threadId });
    }
  }

  const chooseView = (next: ConstellationMode) => {
    writePersistedView(next);
    setView(next);
  };

  const projects = useMemo(() => selectConstellationProjects({ shell }), [shell]);
  const projectId = projects.some((project) => project.id === selectedProjectFilterId)
    ? selectedProjectFilterId
    : null;
  let recentProjects = recentProjectIds;
  if (recentProjects === null && projects.length > 0) {
    // Seeded once per visit, so live activity never reshuffles chips under the pointer.
    recentProjects = seedRecentProjects(projects, shell.threadsById);
    setRecentProjectIds(recentProjects);
  }
  const chooseProject = (id: string | null, promote: boolean) => {
    setReview(null);
    setSelectedProjectFilterId(id);
    if (!promote || id === null) return;
    const next = [id, ...(recentProjects ?? []).filter((other) => other !== id)].slice(
      0,
      MAX_REMEMBERED_PROJECTS,
    );
    rememberedRecentProjects = next;
    setRecentProjectIds(next);
  };
  const source = useMemo(
    () => ({
      shell,
      activeThread,
      rootThreadsById,
      subagentTelemetryByKey,
      threadSubagentsByThreadId,
      providers,
    }),
    [
      activeThread,
      rootThreadsById,
      providers,
      shell,
      subagentTelemetryByKey,
      threadSubagentsByThreadId,
    ],
  );
  const clusters = useMemo(
    () =>
      selectConstellationClusters(source, {
        projectId,
        includeSettled: scope !== "live",
        settledOnly: scope === "settled",
      }),
    [projectId, scope, source],
  );
  const pulse = useMemo(
    () => selectConstellationFleetPulse(source, { projectId }),
    [projectId, source],
  );
  const attentionRows = useMemo(() => deriveAttentionInbox(shell, tApprovals), [shell, tApprovals]);

  const waveFor = useCallback(
    (threadId: string, completedOnly = false): ReviewTarget | null => {
      const waves = groupFleetAgentsByWave(
        selectThreadFleet(source, threadId),
        "all",
        shell.threadsById,
      );
      const eligible = completedOnly
        ? waves.filter((wave) => wave.activeCount === 0 && wave.pausedCount === 0)
        : waves;
      const preferred = selectedWaveIdByThreadId[threadId];
      const wave = eligible.find((entry) => entry.waveId === preferred) ?? eligible[0];
      return wave === undefined ? null : { threadId, waveId: wave.waveId };
    },
    [source, shell.threadsById, selectedWaveIdByThreadId],
  );
  const locate = (threadId: string) => {
    const target = waveFor(threadId);
    if (target === null) return;
    setReview(target);
    setSelection({ kind: "thread", threadId });
  };

  const reviewState = useMemo(() => {
    if (review === null) return null;
    const fleet = selectThreadFleet(source, review.threadId);
    const waves = groupFleetAgentsByWave(fleet, "all", shell.threadsById);
    const wave = waves.find((entry) => entry.waveId === review.waveId) ?? null;
    const thread = shell.threadsById[review.threadId] ?? null;
    let cluster: ConstellationCluster | null = null;
    if (wave !== null && thread !== null) {
      const base = selectConstellationClusters(source, {
        projectId: thread.projectId,
        includeSettled: true,
      }).find((entry) => entry.projectId === thread.projectId);
      const threadNode = base?.threads.find((node) => node.thread.id === thread.id);
      if (base !== undefined && threadNode !== undefined) {
        const agents: ConstellationAgentNode[] = wave.agents.map((agent) => ({
          agent,
          owningThreadId: thread.id,
          taskId: `${thread.id}/${agent.subagentId}`,
          depth: 0,
          provider: attributeProvider(agent, source.providers),
          cwd: resolveAgentCwd(agent, subagentTelemetryByKey, shell.threadsById),
          totalTokens: resolveTotalTokens(agent.tokenUsage),
          colliding: false,
        }));
        cluster = {
          ...base,
          threads: [threadNode],
          featured: threadNode,
          agents,
          collisions: [],
          needsYouCount: wave.needsYouCount + wave.pausedCount,
          tokenTotal: agents.reduce((sum, node) => sum + (node.totalTokens ?? 0), 0),
        };
      }
    }
    return { wave, thread, cluster, totalSeats: fleet.length };
  }, [review, shell.threadsById, source, subagentTelemetryByKey]);

  const inReview = reviewState !== null;
  const shownClusters = useMemo<ReadonlyArray<ConstellationCluster>>(
    () =>
      reviewState === null ? clusters : reviewState.cluster === null ? [] : [reviewState.cluster],
    [clusters, reviewState],
  );

  const visitDiff = useCockpitStore(() => visitDelta);

  const openProvider = (instanceId: string) => {
    if (onOpenProvider !== undefined) onOpenProvider(instanceId);
    else useCockpitStore.getState().setActiveLens("grid");
  };
  const activeWave = useMemo(() => {
    if (activeThreadId === null || shownClusters.length > 0 || inReview) return null;
    const thread = shell.threadsById[activeThreadId];
    if (
      thread === undefined ||
      (projectId !== null && thread.projectId !== projectId) ||
      thread.archivedAt != null ||
      thread.deletedAt != null
    )
      return null;
    return waveFor(activeThreadId, true);
  }, [activeThreadId, inReview, projectId, shell.threadsById, shownClusters.length, waveFor]);
  const launchProjectId =
    reviewState?.cluster?.projectId ?? projectId ?? clusters[0]?.projectId ?? null;
  const projectTitle =
    reviewState?.cluster?.title ??
    (projectId === null
      ? t("All projects")
      : (shell.projectsById[projectId]?.title ?? t("Project")));
  const scopeLabel = inReview
    ? t("Review wave")
    : t(SCOPE_OPTIONS.find((option) => option.id === scope)?.label ?? "Live");
  const heading = `${projectTitle}　/　${scopeLabel}`;
  const waveLabel =
    reviewState?.wave != null
      ? (reviewState.wave.rosterName ?? t("Wave {number}", { number: reviewState.wave.waveNumber }))
      : null;
  const plotTitle =
    waveLabel !== null ? t("{wave} review", { wave: waveLabel }) : t("Orbital radar");
  const partial =
    scope !== "live" && !inReview && selectOlderSettledCursorForScope(shell, projectId) !== null;
  const loadOlder = useCockpitStore((state) => state.loadOlderSettledThreads);
  const seatStates = shownClusters.flatMap((cluster) =>
    cluster.agents.map((node) => classifySeat(node.agent)),
  );
  const overview = {
    projects: shownClusters.length,
    threads: shownClusters.reduce((sum, cluster) => sum + cluster.threads.length, 0),
    seats: seatStates.length,
    needsYou: shownClusters.reduce((count, cluster) => count + cluster.needsYouCount, 0),
    failed: seatStates.filter((state) => state === "failed").length,
  };

  const renderField = () => {
    if (reviewState !== null && reviewState.cluster === null) {
      return (
        <div className="syn-const-empty syn-surface" data-slot="constellation-review-missing">
          <h2 className="text-sm font-semibold text-[var(--ink-primary)]">
            {t("This wave is not loaded")}
          </h2>
          <p className="text-xs text-[var(--ink-muted)]">
            {t("Its seats are not in the current fleet data. Nothing is drawn in their place.")}
          </p>
          <button type="button" className="syn-const-chip" onClick={() => setReview(null)}>
            {t("Leave review")}
          </button>
        </div>
      );
    }
    if (shownClusters.length === 0) {
      return (
        <EmptyConstellation
          hasProjects={projects.length > 0}
          scope={scope}
          onNewThread={() => onStartDraft(projectId)}
          onReviewWave={
            activeWave === null
              ? null
              : () => {
                  setReview(activeWave);
                  setSelection({ kind: "thread", threadId: activeWave.threadId });
                }
          }
        />
      );
    }
    if (view === "cards") {
      return (
        <div className="syn-const-clusters">
          {shownClusters.map((cluster) => (
            <ConstellationClusterView key={cluster.projectId} cluster={cluster} />
          ))}
        </div>
      );
    }
    return (
      <OrbitalInstrument
        clusters={shownClusters}
        selection={selection}
        onSelect={setSelection}
        heading={heading}
        title={plotTitle}
        attentionCount={overview.needsYou}
      />
    );
  };

  const wave = reviewState?.wave ?? null;

  return (
    <section
      className="syn-const-root syn-topo-canvas"
      data-slot="constellation-view"
      aria-label={t("Constellation mission control")}
    >
      <div className="syn-const-filterbar" role="toolbar" aria-label={t("Constellation filters")}>
        <ProjectFilter
          compact={compactFilter}
          projects={projects}
          recents={recentProjects ?? []}
          selectedId={projectId}
          onChoose={chooseProject}
        />
        <div
          className="syn-const-seg syn-const-mode"
          role="group"
          aria-label={t("Constellation view")}
          data-slot="constellation-mode"
        >
          {MODE_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              className="syn-const-chip"
              data-active={view === option.id ? "true" : "false"}
              data-mode={option.id}
              aria-pressed={view === option.id}
              onClick={() => chooseView(option.id)}
            >
              {option.id === "cards" ? (
                <LayoutGrid className="h-3 w-3" aria-hidden="true" />
              ) : (
                <Orbit className="h-3 w-3" aria-hidden="true" />
              )}
              {t(option.label)}
            </button>
          ))}
        </div>
        <div
          className="syn-const-seg"
          role="group"
          aria-label={t("Thread scope")}
          data-slot="constellation-scope"
        >
          {SCOPE_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              className="syn-const-chip"
              data-active={!inReview && scope === option.id ? "true" : "false"}
              aria-pressed={!inReview && scope === option.id}
              onClick={() => setScope(option.id)}
            >
              {t(option.label)}
            </button>
          ))}
          {inReview ? (
            <button
              type="button"
              className="syn-const-chip"
              data-active="true"
              aria-pressed="true"
              data-slot="constellation-review-chip"
              onClick={() => setReview(null)}
              aria-label={t("Review wave, select to leave review")}
            >
              {t("Review wave ×")}
            </button>
          ) : null}
        </div>
        {partial ? (
          <button
            type="button"
            className="syn-const-chip"
            disabled={shell.olderSettledLoading}
            onClick={() =>
              void loadOlder(projectId ? [projectId] : undefined).catch(() => undefined)
            }
          >
            {shell.olderSettledLoading ? t("Loading older threads…") : t("Load older threads")}
          </button>
        ) : null}
        <button type="button" className="syn-const-cta" onClick={() => onStartDraft(projectId)}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          {t("New thread")}
        </button>
      </div>

      {reviewState !== null ? (
        <div className="syn-const-review" data-slot="constellation-review" role="status">
          <span className="syn-const-review-kicker">{t("Review wave")}</span>
          <strong>
            {wave === null || waveLabel === null
              ? t("Wave not loaded")
              : t("{wave} · {completed} of {total} done", {
                  wave: waveLabel,
                  completed: wave.completedCount,
                  total: wave.totalCount,
                })}
          </strong>
          {wave !== null && wave.failedCount > 0 ? (
            <span data-tone="failed">{t("{count} failed", { count: wave.failedCount })}</span>
          ) : null}
          {wave !== null && wave.activeCount > 0 ? (
            <span>{t("{count} still running", { count: wave.activeCount })}</span>
          ) : null}
          <span>{t("{count} total in thread", { count: reviewState.totalSeats })}</span>
          <span className="syn-const-review-note">{t("Live totals are unchanged")}</span>
          <button
            type="button"
            className="syn-const-chip ml-auto"
            data-slot="constellation-leave-review"
            onClick={() => setReview(null)}
          >
            {t("Leave review")}
          </button>
        </div>
      ) : null}

      <div className="syn-const-body" data-slot="constellation-body" data-mode={view}>
        <div className="syn-const-field">{renderField()}</div>

        <div className="syn-const-dock-row">
          <AttentionStream rows={attentionRows} />
          <OmniLauncher
            projects={projects}
            preferredProjectId={launchProjectId}
            onStartDraft={onStartDraft}
          />
        </div>
        <FleetPulseHud pulse={pulse} onOpenProvider={openProvider} sinceLastVisit={visitDiff}>
          {view === "cards" ? null : (
            <OrbitInspector
              clusters={shownClusters}
              selection={selection}
              onSelect={setSelection}
              attentionRows={attentionRows}
              onFilterProject={(id) => chooseProject(id, true)}
              onLocateWave={locate}
              canLocateWave={(threadId) => waveFor(threadId) !== null}
              onOpenProvider={openProvider}
              onOpenBeside={onOpenBeside}
              onStartDraft={onStartDraft}
              overview={overview}
            />
          )}
        </FleetPulseHud>
      </div>
    </section>
  );
}
