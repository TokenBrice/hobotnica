import { GitBranch, LayoutGrid, Plus, Sparkles, TriangleAlert, Users } from "lucide-react";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type RefObject,
  type UIEvent,
} from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-constellation.css";
import { useT } from "../../i18n/index.ts";
import { deriveAttentionInbox } from "../../state/attentionInbox.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { registerSessionTeardown } from "../../state/store/sessionTeardown.ts";
import {
  fiberCurvePath,
  fiberStrokeWidth,
  formatConstellationTokens,
  resolveFiberPhase,
  selectConstellationProjects,
  selectConstellationSystems,
  selectVisibleUnownedTasks,
  type ConstellationAgentNode,
  type ConstellationCollision,
  type ConstellationSystem,
  type FiberCurve,
} from "../../state/constellationSelectors.ts";
import { attributeProvider, selectFleetIndex, type FleetTask } from "../../state/fleetIndex.ts";
import { groupFleetAgentsByWave, selectThreadFleet } from "../../state/fleetReducer.ts";
import { resolveStorage } from "../../state/localPersistence.ts";
import { resolveProviderIdentityMeta } from "../../state/providerOptions.ts";
import { useElementSize, useObservedMeasurement } from "../../state/useElementSize.ts";
import { chiefOfStaffRank, selectOlderSettledCursorForScope } from "../../state/shellReducer.ts";
import {
  describeAgentStatus,
  resolveAgentCwd,
  resolveTotalTokens,
} from "../../state/subagentFormat.ts";
import { ElapsedTimer } from "../ElapsedTimer.tsx";
import {
  buildProviderDriverByInstanceId,
  OrchestratorThreadCard,
  useNowMinute,
} from "../ThreadCardParts.tsx";
import { ConstellationField } from "./constellation/ConstellationField.tsx";
import {
  isNarrowConstellationViewport,
  subscribeNarrowConstellationViewport,
} from "./constellation/constellationPainter.ts";
import {
  ConstellationInspector,
  inspectSeat,
  paneSlotsFromOrder,
  resolvePaneNumber,
  resolveWorkspacePaneOrder,
  type MissingSelectionContext,
} from "./constellation/ConstellationInspector.tsx";
import {
  buildConstellationScene,
  classifySeat,
  commandTierLabel,
  directOwnerThreadId,
  seatLabel,
  seatSelection,
  seatSeverity,
  selectionMarkId,
  severityUrgency,
  type ConstellationSelection,
  type StarPoint,
} from "./constellation/constellationScene.ts";
import { FiberTelemetryMarks } from "./SynapticWaveGraph.tsx";

export interface ConstellationLocateWave {
  readonly threadId: string;
  readonly waveId: string;
}

export interface ConstellationViewProps {
  readonly onStartDraft: (projectId?: string | null) => void;
  /** Opens a thread beside the current work under the workspace pane policy. */
  readonly onOpenBeside?: (threadId: string) => void;
  /** Opens Neural Grid scoped to one provider instance; defaults to the Grid lens. */
  readonly onOpenProvider?: (instanceId: string) => void;
  /** Enters wave review focused on that thread; a new value re-enters review. */
  readonly locateWave?: ConstellationLocateWave | null;
  /** Registered with App's single Escape arbiter to dismiss the floating inspector first. */
  readonly dismissInspectorRef?: RefObject<(() => boolean) | null> | undefined;
  /** Optional explicit per-system satellite budget override (primarily for tests). */
  readonly seatBudgetPerSystem?: number | undefined;
}

type SettledScope = "live" | "all" | "settled";
type ConstellationMode = "holo" | "cards";

const MODE_OPTIONS: ReadonlyArray<{ readonly id: ConstellationMode; readonly label: string }> = [
  { id: "holo", label: "Star map" },
  { id: "cards", label: "Cards" },
];

const SCOPE_OPTIONS: ReadonlyArray<{ readonly id: SettledScope; readonly label: string }> = [
  { id: "live", label: "Live" },
  { id: "all", label: "All" },
  { id: "settled", label: "Settled" },
];

const VIEW_STORAGE_KEY = "hobotnica.cockpit.v1.constellationView";

/** Flat and Index were retired; a stored choice of either migrates to the star map. */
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
const MAX_COLLISION_BANNERS = 3;
const SAT_HEIGHT = 64;
const SAT_GAP = 10;
const TENTACLE_WIDTH = 84;

const sameStarPoint = (left: StarPoint | null, right: StarPoint | null) =>
  left !== null && right !== null && left.x === right.x && left.y === right.y;

function useInspectorPort(
  stageRef: RefObject<HTMLElement | null>,
  portRef: RefObject<HTMLSpanElement | null>,
  active: boolean,
  inspectorKey: string | null,
  narrowViewport: boolean,
): StarPoint | null {
  const measure = useCallback((): StarPoint | undefined => {
    const currentHost = stageRef.current;
    const currentDot = portRef.current;
    if (currentHost === null || currentDot === null) return undefined;
    const hostRect = currentHost.getBoundingClientRect();
    const dotRect = currentDot.getBoundingClientRect();
    if (hostRect.width === 0 || hostRect.height === 0) return undefined;
    if (narrowViewport) {
      const cardRect = currentDot.parentElement?.getBoundingClientRect();
      if (cardRect !== undefined && cardRect.width > 0) {
        return {
          x: Math.round(cardRect.left + cardRect.width / 2 - hostRect.left),
          y: Math.round(cardRect.top - hostRect.top),
        };
      }
    }
    return {
      x: Math.round(dotRect.left + dotRect.width / 2 - hostRect.left),
      y: Math.round(dotRect.top + dotRect.height / 2 - hostRect.top),
    };
  }, [narrowViewport, portRef, stageRef]);
  const targets = useCallback(
    () => [stageRef.current, portRef.current?.parentElement],
    [portRef, stageRef],
  );
  const resetKey =
    inspectorKey === null ? null : `${inspectorKey}|${narrowViewport ? "top" : "left"}`;
  const port = useObservedMeasurement<StarPoint | null>({
    enabled: active && inspectorKey !== null,
    resetKey,
    initialValue: null,
    measure,
    equals: sameStarPoint,
    targets,
    observeWindowResize: true,
  });
  return active ? port : null;
}

type FocusRestoreTarget =
  | { readonly kind: "star"; readonly id: string; readonly fallbackId?: string }
  | { readonly kind: "card-thread"; readonly threadId: string }
  | { readonly kind: "card-seat"; readonly taskId: string }
  | { readonly kind: "unowned-pill" }
  | { readonly kind: "unowned-card"; readonly taskId: string };

function findRestoreElement(stage: HTMLElement, target: FocusRestoreTarget): HTMLElement | null {
  if (target.kind === "star") {
    for (const el of stage.querySelectorAll<HTMLElement>("[data-star-id]")) {
      if (el.dataset.starId === target.id) return el;
    }
    if (target.fallbackId !== undefined) {
      for (const el of stage.querySelectorAll<HTMLElement>("[data-star-id]")) {
        if (el.dataset.starId === target.fallbackId) return el;
      }
    }
    return null;
  }
  if (target.kind === "card-seat") {
    for (const el of stage.querySelectorAll<HTMLElement>("[data-seat-task]")) {
      if (el.dataset.seatTask === target.taskId) return el;
    }
    return null;
  }
  if (target.kind === "card-thread") {
    for (const el of stage.querySelectorAll<HTMLElement>('[data-slot="constellation-core"]')) {
      if (el.dataset.threadId === target.threadId) return el;
    }
    return null;
  }
  if (target.kind === "unowned-pill") {
    return stage.querySelector<HTMLElement>('[data-slot="constellation-unowned-pill"]');
  }
  for (const el of stage.querySelectorAll<HTMLElement>("[data-unowned-task]")) {
    if (el.dataset.unownedTask === target.taskId) return el;
  }
  return stage.querySelector<HTMLElement>('[data-slot="constellation-unowned"] button');
}

function pathTail(path: string | null | undefined): string | null {
  const parts = path?.split(/[\\/]+/u).filter((part) => part.length > 0);
  return parts?.at(-1) ?? null;
}

function orderSatellites(
  agents: ReadonlyArray<ConstellationAgentNode>,
  selectedTaskId: string | null,
): ReadonlyArray<ConstellationAgentNode> {
  return agents.toSorted(
    (left, right) =>
      Number(right.taskId === selectedTaskId) - Number(left.taskId === selectedTaskId) ||
      Number(right.colliding) - Number(left.colliding) ||
      severityUrgency(seatSeverity(classifySeat(left.agent))) -
        severityUrgency(seatSeverity(classifySeat(right.agent))) ||
      Number(right.agent.operatorPendingActionCount > 0) -
        Number(left.agent.operatorPendingActionCount > 0) ||
      left.agent.startedAtMs - right.agent.startedAtMs,
  );
}

function satelliteAnchorY(index: number): number {
  return index * (SAT_HEIGHT + SAT_GAP) + SAT_HEIGHT / 2;
}

function TentacleField({
  satellites,
  collisions,
  slotCount,
}: {
  readonly satellites: ReadonlyArray<ConstellationAgentNode>;
  readonly collisions: ReadonlyArray<ConstellationCollision>;
  readonly slotCount: number;
}) {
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

const SatelliteCard = memo(function SatelliteCard({
  node,
  selected,
  onSelect,
}: {
  readonly node: ConstellationAgentNode;
  readonly selected: boolean;
  readonly onSelect: (selection: ConstellationSelection) => void;
}) {
  const t = useT("constellation");
  const { agent } = node;
  const directOwnerId = directOwnerThreadId(node);
  const nested = directOwnerId !== node.owningThreadId;
  const childShell = useCockpitStore((state) =>
    agent.childThreadId === null ? null : (state.shell.threadsById[agent.childThreadId] ?? null),
  );
  const directOwnerTitle = useCockpitStore((state) =>
    nested ? (state.shell.threadsById[directOwnerId]?.title ?? null) : null,
  );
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
      data-seat-task={node.taskId}
      data-direct-owner={directOwnerId}
      data-colliding={node.colliding ? "true" : "false"}
      aria-pressed={selected}
      style={{ "--syn-seat-color": identity.colorVar } as CSSProperties}
      onClick={() => onSelect(seatSelection(node))}
      title={`${label} · ${identity.label}`}
      aria-label={t("Select {label}", { label })}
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
      <span className="syn-const-sat-strip" data-slot="constellation-sat-strip">
        {nested ? (
          <span
            className="syn-const-pill min-w-0"
            data-slot="constellation-seat-direct-owner"
            title={directOwnerTitle ?? t("Delegate thread")}
          >
            <span className="truncate">{directOwnerTitle ?? t("Delegate thread")}</span>
          </span>
        ) : worktree !== null ? (
          <span className="syn-const-pill min-w-0" title={node.cwd ?? undefined}>
            <GitBranch className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{worktree}</span>
          </span>
        ) : null}
        <span className="syn-const-sat-telemetry">
          <span
            className="syn-const-sat-tokens"
            data-slot="constellation-sat-tokens"
            data-telemetry={node.totalTokens === null ? "unknown" : "reported"}
            title={node.totalTokens === null ? t("Tokens not reported") : undefined}
          >
            {t("{tokens} tok", { tokens: formatConstellationTokens(node.totalTokens) })}
          </span>
          <ElapsedTimer
            startedAtMs={agent.startedAtMs}
            completedAtMs={agent.completedAtMs}
            format="compact"
            className="syn-const-sat-elapsed"
          />
        </span>
      </span>
    </button>
  );
});

/** Orchestrator-first card row (no wrapping project node). */
const OrchestratorSystemCard = memo(function OrchestratorSystemCard({
  system,
  selection,
  onSelect,
  onOpenThread,
  effectivePaneOrder,
  nowMs,
  providerDriverByInstanceId,
}: {
  readonly system: ConstellationSystem;
  readonly selection: ConstellationSelection | null;
  readonly onSelect: (selection: ConstellationSelection) => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly effectivePaneOrder: ReadonlyArray<string | null>;
  readonly nowMs: number;
  readonly providerDriverByInstanceId: ReadonlyMap<string, string>;
}) {
  const t = useT("constellation");
  const [expanded, setExpanded] = useState(false);
  const [collisionsExpanded, setCollisionsExpanded] = useState(false);

  const threadId = system.thread.thread.id;
  const tier = commandTierLabel(system.chiefOfStaffScope, t);
  const launchedCount = system.launchedThreadIds.length;
  const watchCount = system.activeWatches.length;
  const selectedTaskId =
    selection?.kind === "seat" && selection.threadId === threadId ? selection.taskId : null;
  const satellites = useMemo(
    () => orderSatellites(system.agents, selectedTaskId),
    [selectedTaskId, system.agents],
  );
  const overflowCount = Math.max(0, satellites.length - MAX_SATELLITES);
  const visible = expanded ? satellites : satellites.slice(0, MAX_SATELLITES);

  const isSelected =
    (selection?.kind === "thread" || selection?.kind === "seats") &&
    selection.threadId === threadId;
  const isTraced = selection?.threadId === threadId;
  const pane = resolvePaneNumber(effectivePaneOrder, threadId);
  const visibleCollisions = collisionsExpanded
    ? system.collisions
    : system.collisions.slice(0, MAX_COLLISION_BANNERS);

  return (
    <section
      className="syn-const-system-card"
      data-slot="constellation-system-card"
      data-scope={system.chiefOfStaffScope ?? undefined}
      data-thread-id={threadId}
      data-collision={system.collisions.length > 0 ? "true" : "false"}
      aria-label={system.thread.thread.title}
    >
      {tier !== null ||
      launchedCount > 0 ||
      watchCount > 0 ||
      system.launchedByThreadId !== null ? (
        <header className="syn-const-command-head">
          {tier !== null ? <strong>{tier}</strong> : null}
          {system.launchedByThreadId !== null ? (
            <span>
              {t("Launched by {title}", {
                title: system.launcher?.title || system.launchedByThreadId,
              })}
            </span>
          ) : null}
          {launchedCount > 0 || tier !== null ? (
            <span>{t("Launched · {count}", { count: launchedCount })}</span>
          ) : null}
          {watchCount > 0 ? (
            <span className="syn-const-watch-count">
              {t("Watching · {count}", { count: watchCount })}
            </span>
          ) : null}
        </header>
      ) : null}
      <div
        className="syn-const-row"
        data-slot="constellation-thread-group"
        data-thread-id={threadId}
      >
        <OrchestratorThreadCard
          system={system}
          paneNumber={pane ?? 0}
          isSelected={isSelected}
          isTraced={isTraced}
          nowMs={nowMs}
          providerDriverByInstanceId={providerDriverByInstanceId}
          className="syn-const-core"
          slotName="constellation-core"
          ariaLabel={t("Select {title}", { title: system.thread.thread.title })}
          onClick={() => onSelect({ kind: "thread", threadId })}
          onDoubleClick={() => onOpenThread(threadId)}
        />

        {visible.length === 0 ? (
          <p className="syn-const-no-seats">{t("No active child agents")}</p>
        ) : (
          <>
            <TentacleField
              satellites={visible}
              collisions={system.collisions}
              slotCount={visible.length + (overflowCount > 0 ? 1 : 0)}
            />
            <div className="syn-const-sats" role="list" aria-label={t("Active child agents")}>
              {visible.map((node) => (
                <div key={node.taskId} role="listitem" className="min-w-0">
                  <SatelliteCard
                    node={node}
                    selected={selectedTaskId === node.taskId}
                    onSelect={onSelect}
                  />
                </div>
              ))}
              {overflowCount > 0 ? (
                <div role="listitem" className="min-w-0">
                  <button
                    type="button"
                    className="syn-const-sat syn-const-more"
                    data-slot="constellation-more-seats"
                    aria-expanded={expanded}
                    onClick={() => {
                      const next = !expanded;
                      setExpanded(next);
                      if (next && selectedTaskId === null) {
                        onSelect({ kind: "seats", threadId });
                      }
                    }}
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
        )}
      </div>

      {visibleCollisions.map((collision) => {
        const collisionSelected =
          selection?.kind === "path" &&
          selection.threadId === collision.threadId &&
          selection.path === collision.path;
        return (
          <button
            key={`${collision.threadId}:${collision.path}`}
            type="button"
            className="syn-const-collision"
            data-slot="constellation-collision"
            aria-pressed={collisionSelected}
            onClick={() =>
              onSelect({ kind: "path", threadId: collision.threadId, path: collision.path })
            }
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
        );
      })}
      {system.collisions.length > MAX_COLLISION_BANNERS ? (
        <button
          type="button"
          className="syn-const-chip mt-2"
          data-slot="constellation-more-collisions"
          aria-expanded={collisionsExpanded}
          onClick={() => setCollisionsExpanded((current) => !current)}
        >
          {collisionsExpanded
            ? t("Show fewer shared edit paths")
            : t("+{count} more shared edit paths", {
                count: system.collisions.length - MAX_COLLISION_BANNERS,
              })}
        </button>
      ) : null}
    </section>
  );
});

function UnownedCardsSection({
  tasks,
  selectedTaskId,
  onSelectUnowned,
}: {
  readonly tasks: ReadonlyArray<FleetTask>;
  readonly selectedTaskId: string | null;
  readonly onSelectUnowned: (taskId: string) => void;
}) {
  const t = useT("constellation");
  return (
    <section
      className="syn-const-system-card syn-const-unowned"
      data-slot="constellation-unowned"
      aria-label={t("Ownership unresolved")}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold tracking-wide text-[var(--status-needs-you)] uppercase">
          {t("Ownership unresolved")}
        </span>
        <span className="syn-const-pill" data-tone="needs_you">
          {t(tasks.length === 1 ? "{count} seat" : "{count} seats", { count: tasks.length })}
        </span>
      </div>
      <p className="mt-1 text-xs text-[var(--ink-muted)]">
        {t("Direct owner thread is not loaded. No route is drawn.")}
      </p>
      <div
        className="syn-const-unowned-list"
        role="list"
        aria-label={t("Seats without a known owner")}
      >
        {tasks.map((task) => {
          const { agent } = task;
          const identity = resolveProviderIdentityMeta(
            agent.providerDriver,
            agent.providerInstanceId,
          );
          const state = classifySeat(agent);
          const label = agent.role ? `${agent.role} · ${agent.title}` : agent.title;
          return (
            <button
              key={task.taskId}
              type="button"
              role="listitem"
              className="syn-const-sat"
              data-unowned-task={task.taskId}
              aria-pressed={selectedTaskId === task.taskId}
              style={{ "--syn-seat-color": identity.colorVar } as CSSProperties}
              onClick={() => onSelectUnowned(task.taskId)}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="syn-const-dot" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--ink-primary)]">
                  {label}
                </span>
                <span
                  className="syn-const-pill"
                  data-tone={state === "failed" ? "failed" : "needs_you"}
                >
                  {t("Owner unknown")}
                </span>
              </span>
              <span className="syn-const-sat-strip" data-slot="constellation-sat-strip">
                <span className="min-w-0 flex-1 truncate font-mono text-[10px]">
                  {task.owningThreadId}
                </span>
                <span className="syn-const-sat-telemetry">
                  <span
                    className="syn-const-sat-tokens"
                    data-slot="constellation-sat-tokens"
                    data-telemetry={task.totalTokens === null ? "unknown" : "reported"}
                    title={task.totalTokens === null ? t("Tokens not reported") : undefined}
                  >
                    {t("{tokens} tok", { tokens: formatConstellationTokens(task.totalTokens) })}
                  </span>
                  <ElapsedTimer
                    startedAtMs={agent.startedAtMs}
                    completedAtMs={agent.completedAtMs}
                    format="compact"
                    className="syn-const-sat-elapsed"
                  />
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function EmptyConstellation({
  hasProjects,
  scope,
  unownedCount,
  onNewThread,
  onShowAll,
  onReviewWave,
}: {
  readonly hasProjects: boolean;
  readonly scope: SettledScope;
  readonly unownedCount: number;
  readonly onNewThread: () => void;
  readonly onShowAll: (() => void) | null;
  readonly onReviewWave: (() => void) | null;
}) {
  const t = useT("constellation");
  const title =
    unownedCount > 0
      ? t("No orchestrators in this view")
      : !hasProjects
        ? t("No projects in orbit")
        : scope === "settled"
          ? t("No settled threads")
          : t("Nothing live in the constellation");
  const detail =
    unownedCount > 0
      ? t(
          "Seats without a loaded owner are still tracked. Open the unresolved ownership notice below to inspect them.",
        )
      : !hasProjects
        ? t("Open a project to start a thread.")
        : t("No thread in this view is running or waiting. Nothing is drawn that is not real.");
  return (
    <div className="syn-const-empty syn-surface" data-slot="constellation-empty">
      <Sparkles className="h-6 w-6 text-[var(--syn-cyan)]" aria-hidden="true" />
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
        {onShowAll !== null ? (
          <button type="button" className="syn-const-chip" onClick={onShowAll}>
            {t("Show all threads")}
          </button>
        ) : null}
        {onReviewWave !== null ? (
          <button type="button" className="syn-const-chip" onClick={onReviewWave}>
            {t("Review completed wave")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/* Session memory restores selection, scope and cards scroll across lens detours within one auth session. */
let rememberedSelection: ConstellationSelection | null = null;
let rememberedUnownedTaskId: string | null = null;
let rememberedScope: SettledScope = "live";
let rememberedCardsScrollTop = 0;

registerSessionTeardown(() => {
  rememberedSelection = null;
  rememberedUnownedTaskId = null;
  rememberedScope = "live";
  rememberedCardsScrollTop = 0;
});

type ReviewTarget = ConstellationLocateWave;

function reviewKey(target: ReviewTarget | null | undefined): string | null {
  return target === null || target === undefined ? null : `${target.threadId}\n${target.waveId}`;
}

function selectionPresentInSystems(
  systems: ReadonlyArray<ConstellationSystem>,
  selection: ConstellationSelection | null,
): boolean {
  if (selection === null) return true;
  const system = systems.find((entry) => entry.thread.thread.id === selection.threadId);
  if (system === undefined) return false;
  if (selection.kind === "seat") {
    return system.agents.some((node) => node.taskId === selection.taskId);
  }
  if (selection.kind === "path") {
    return system.collisions.some((entry) => entry.path === selection.path);
  }
  if (selection.kind === "overflow-collisions") {
    return system.collisions.length > 0;
  }
  return true;
}

export function ConstellationView({
  onStartDraft,
  onOpenBeside,
  onOpenProvider,
  locateWave = null,
  dismissInspectorRef,
  seatBudgetPerSystem,
}: ConstellationViewProps) {
  const t = useT("constellation");
  const tApprovals = useT("approvals");
  // oxlint-disable-next-line hobotnica/no-broad-shell-selector -- the map draws every thread and project
  const shell = useCockpitStore((state) => state.shell);
  const activeThread = useCockpitStore((state) => state.activeThread);
  const rootThreadsById = useCockpitStore((state) => state.rootThreadsById);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const workspaceOrder = useCockpitStore((state) => state.workspace.order);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsByThreadId = useCockpitStore((state) => state.threadSubagentsByThreadId);
  const providers = useCockpitStore((state) => state.providers);
  const selectedWaveIdByThreadId = useCockpitStore((state) => state.selectedWaveIdByThreadId);
  const nowMs = useNowMinute();
  const providerDriverByInstanceId = useMemo(
    () => buildProviderDriverByInstanceId(providers),
    [providers],
  );

  const stageRef = useRef<HTMLDivElement | null>(null);
  const cardsScrollRef = useRef<HTMLDivElement | null>(null);
  const revealMarkRef = useRef<((id: string) => void) | null>(null);
  const portRef = useRef<HTMLSpanElement | null>(null);
  const pendingFocusRestoreRef = useRef<FocusRestoreTarget | null>(null);
  const stageSize = useElementSize(stageRef);
  const narrowViewport = useSyncExternalStore(
    subscribeNarrowConstellationViewport,
    isNarrowConstellationViewport,
    () => false,
  );
  const inspectorPortEdge: "left" | "top" = narrowViewport ? "top" : "left";

  const [scope, setScopeState] = useState<SettledScope>(rememberedScope);
  const [view, setView] = useState<ConstellationMode>(readPersistedView);
  const [review, setReview] = useState<ReviewTarget | null>(locateWave);
  const [appliedLocate, setAppliedLocate] = useState<string | null>(reviewKey(locateWave));
  const [selection, setSelectionState] = useState<ConstellationSelection | null>(
    locateWave === null ? rememberedSelection : { kind: "thread", threadId: locateWave.threadId },
  );
  const [selectedUnownedTaskId, setSelectedUnownedState] = useState<string | null>(
    locateWave === null ? rememberedUnownedTaskId : null,
  );

  const setSelection = useCallback((next: ConstellationSelection | null) => {
    rememberedSelection = next;
    rememberedUnownedTaskId = null;
    setSelectedUnownedState(null);
    setSelectionState(next);
  }, []);

  const setSelectedUnowned = useCallback((taskId: string | null) => {
    rememberedUnownedTaskId = taskId;
    setSelectedUnownedState(taskId);
    if (taskId !== null) {
      rememberedSelection = null;
      setSelectionState(null);
    }
  }, []);

  const setScope = useCallback((next: SettledScope) => {
    rememberedScope = next;
    setScopeState(next);
    setReview(null);
  }, []);

  const dismissInspector = useCallback(
    (restoreFocus: boolean) => {
      if (selection === null && selectedUnownedTaskId === null) return false;
      if (restoreFocus) {
        const stage = stageRef.current;
        const inspector = stage?.querySelector('[data-slot="constellation-inspector"]') ?? null;
        const activeEl = globalThis.document?.activeElement ?? null;
        if (inspector !== null && activeEl !== null && inspector.contains(activeEl)) {
          if (selection !== null) {
            pendingFocusRestoreRef.current =
              view === "holo"
                ? {
                    kind: "star",
                    id: selectionMarkId(selection),
                    ...(selection.kind === "path"
                      ? { fallbackId: `overflow-collisions:${selection.threadId}` }
                      : {}),
                  }
                : selection.kind === "seat"
                  ? { kind: "card-seat", taskId: selection.taskId }
                  : { kind: "card-thread", threadId: selection.threadId };
          } else if (selectedUnownedTaskId !== null) {
            pendingFocusRestoreRef.current =
              view === "holo"
                ? { kind: "unowned-pill" }
                : { kind: "unowned-card", taskId: selectedUnownedTaskId };
          }
        }
      } else {
        pendingFocusRestoreRef.current = null;
      }
      setSelection(null);
      setSelectedUnowned(null);
      return true;
    },
    [selectedUnownedTaskId, selection, setSelectedUnowned, setSelection, view],
  );

  // Register floating inspector dismissal with App's single Escape arbiter (no local window listener).
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- exposes inspector dismissal hook to App's capture-phase Escape arbiter
  useLayoutEffect(() => {
    if (dismissInspectorRef === undefined) return;
    dismissInspectorRef.current = () => dismissInspector(true);
    return () => {
      dismissInspectorRef.current = null;
    };
  }, [dismissInspector, dismissInspectorRef]);

  const inspectorOpen = selection !== null || selectedUnownedTaskId !== null;
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores keyboard focus to the star or card trigger after inspector unmount
  useLayoutEffect(() => {
    if (inspectorOpen) return;
    const target = pendingFocusRestoreRef.current;
    if (target === null) return;
    pendingFocusRestoreRef.current = null;
    const stage = stageRef.current;
    if (stage === null) return;
    findRestoreElement(stage, target)?.focus({ preventScroll: true });
  }, [inspectorOpen]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores Cards scrollTop on mount, Activity reveal, and mode switch
  useLayoutEffect(() => {
    if (view !== "cards") return;
    const host = cardsScrollRef.current;
    if (host !== null && rememberedCardsScrollTop > 0) {
      host.scrollTop = rememberedCardsScrollTop;
    }
  }, [view]);

  const onCardsScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    rememberedCardsScrollTop = event.currentTarget.scrollTop;
  }, []);

  const revealThread = (threadId: string) => {
    const cards = cardsScrollRef.current;
    if (cards === null) {
      revealMarkRef.current?.(selectionMarkId({ kind: "thread", threadId }));
      return;
    }
    findRestoreElement(cards, { kind: "card-thread", threadId })
      ?.closest('[data-slot="constellation-system-card"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };

  const locateKey = reviewKey(locateWave);
  if (locateKey !== appliedLocate) {
    setAppliedLocate(locateKey);
    if (locateWave !== null) {
      setReview(locateWave);
      setSelectedUnownedState(null);
      setSelectionState({ kind: "thread", threadId: locateWave.threadId });
    }
  }

  const chooseView = (next: ConstellationMode) => {
    writePersistedView(next);
    setView(next);
  };

  const projects = useMemo(() => selectConstellationProjects({ shell }), [shell]);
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
      providers,
      rootThreadsById,
      shell,
      subagentTelemetryByKey,
      threadSubagentsByThreadId,
    ],
  );

  const systems = useMemo(
    () =>
      selectConstellationSystems(source, {
        includeSettled: scope !== "live",
        settledOnly: scope === "settled",
      }),
    [scope, source],
  );

  const unownedTasks = useMemo(() => {
    if (review !== null) return [] as ReadonlyArray<FleetTask>;
    return selectVisibleUnownedTasks(source, {
      includeSettled: scope !== "live",
      settledOnly: scope === "settled",
    });
  }, [review, scope, source]);

  const attentionRows = useMemo(() => deriveAttentionInbox(shell, tApprovals), [shell, tApprovals]);

  const waveFor = useCallback(
    (
      threadId: string,
      completedOnly = false,
      preferredWaveId?: string | null,
    ): ReviewTarget | null => {
      const waves = groupFleetAgentsByWave(
        selectThreadFleet(source, threadId),
        "all",
        shell.threadsById,
      );
      const eligible = completedOnly
        ? waves.filter((wave) => wave.activeCount === 0 && wave.pausedCount === 0)
        : waves;
      const preferred = preferredWaveId ?? selectedWaveIdByThreadId[threadId];
      const wave = eligible.find((entry) => entry.waveId === preferred) ?? eligible[0];
      return wave === undefined ? null : { threadId, waveId: wave.waveId };
    },
    [selectedWaveIdByThreadId, shell.threadsById, source],
  );

  const locate = useCallback(
    (threadId: string, preferredWaveId?: string | null) => {
      const target = waveFor(threadId, false, preferredWaveId);
      if (target === null) return;
      setReview(target);
      setSelection({ kind: "thread", threadId });
    },
    [setSelection, waveFor],
  );

  const reviewState = useMemo(() => {
    if (review === null) return null;
    const fleet = selectThreadFleet(source, review.threadId);
    const waves = groupFleetAgentsByWave(fleet, "all", shell.threadsById);
    const wave = waves.find((entry) => entry.waveId === review.waveId) ?? null;
    const thread = shell.threadsById[review.threadId] ?? null;
    let system: ConstellationSystem | null = null;
    if (wave !== null && thread !== null) {
      const base = selectConstellationSystems(source, { includeSettled: true }).find(
        (entry) => entry.thread.thread.id === thread.id,
      );
      if (base !== undefined) {
        const members = new Set(wave.agents.map((agent) => `${thread.id}/${agent.subagentId}`));
        const collisions = base.collisions.flatMap<ConstellationCollision>((collision) => {
          const inWave = (_: unknown, index: number) => members.has(collision.taskIds[index]!);
          const taskIds = collision.taskIds.filter(inWave);
          if (taskIds.length < 2) return [];
          if (taskIds.length === collision.taskIds.length) return [collision];
          const workingDirectories = collision.workingDirectories.filter(inWave);
          return [
            {
              ...collision,
              taskIds,
              seatKeys: collision.seatKeys.filter(inWave),
              seatTitles: collision.seatTitles.filter(inWave),
              workingDirectories,
              directoryRelation: workingDirectories.includes(null)
                ? "unknown"
                : new Set(workingDirectories).size === 1
                  ? "same"
                  : "different",
            },
          ];
        });
        const colliding = new Set(collisions.flatMap((collision) => collision.taskIds));
        const agents: ConstellationAgentNode[] = wave.agents.map((agent) => ({
          agent,
          owningThreadId: thread.id,
          taskId: `${thread.id}/${agent.subagentId}`,
          depth: 0,
          provider: attributeProvider(agent, source.providers),
          cwd: resolveAgentCwd(agent, subagentTelemetryByKey, shell.threadsById),
          totalTokens: resolveTotalTokens(agent.tokenUsage),
          colliding: colliding.has(`${thread.id}/${agent.subagentId}`),
        }));
        system = {
          ...base,
          agents,
          collisions,
          needsYouCount: wave.needsYouCount + wave.pausedCount,
          tokenTotal: agents.reduce((sum, node) => sum + (node.totalTokens ?? 0), 0),
        };
      }
    }
    return { wave, thread, system, totalSeats: fleet.length };
  }, [review, shell.threadsById, source, subagentTelemetryByKey]);

  const inReview = reviewState !== null;
  const shownSystems = useMemo<ReadonlyArray<ConstellationSystem>>(
    () =>
      reviewState === null ? systems : reviewState.system === null ? [] : [reviewState.system],
    [reviewState, systems],
  );

  const effectivePaneOrder = useMemo(
    () => resolveWorkspacePaneOrder(workspaceOrder, activeThreadId),
    [activeThreadId, workspaceOrder],
  );
  const paneSlots = useMemo(() => paneSlotsFromOrder(effectivePaneOrder), [effectivePaneOrder]);

  // Derive omitted seats & overflow collisions only when an overflow mark is selected.
  const holoOverflow = useMemo(() => {
    if (
      view !== "holo" ||
      (selection?.kind !== "seats" && selection?.kind !== "overflow-collisions")
    ) {
      return null;
    }
    const scene = buildConstellationScene(shownSystems, {
      width: stageSize.width > 0 ? stageSize.width : 1200,
      height: stageSize.height > 0 ? stageSize.height : 720,
      selection,
      ...(seatBudgetPerSystem !== undefined ? { seatBudgetPerSystem } : {}),
      t,
    });
    const hiddenSeatIdsByThread = new Map<string, ReadonlyArray<string>>();
    const overflowCollisionsByThread = new Map<string, ReadonlyArray<ConstellationCollision>>();
    for (const mark of scene.systems) {
      if (mark.overflow !== null) {
        hiddenSeatIdsByThread.set(mark.threadId, mark.overflow.hiddenTaskIds);
      }
      if (mark.overflowCollision !== null) {
        overflowCollisionsByThread.set(mark.threadId, mark.overflowCollision.collisions);
      }
    }
    return { hiddenSeatIdsByThread, overflowCollisionsByThread };
  }, [seatBudgetPerSystem, selection, shownSystems, stageSize.height, stageSize.width, t, view]);

  const missingContext = useMemo<MissingSelectionContext | null>(() => {
    if (selection === null || selectionPresentInSystems(shownSystems, selection)) return null;
    const index = selectFleetIndex(source);
    const root = index.rootsById.get(selection.threadId) ?? null;

    if (selection.kind === "seat" && root !== null) {
      const task = root.tasks.find((entry) => entry.taskId === selection.taskId);
      if (task !== undefined) {
        const seatState = classifySeat(task.agent);
        if (seatState === "done" || seatState === "failed" || seatState === "stopped") {
          const directOwnerId = task.agent.owningThreadId;
          const nested = directOwnerId !== root.thread.id;
          const ownerTitle = nested
            ? (shell.threadsById[directOwnerId]?.title ?? null)
            : root.thread.title;
          const waves = groupFleetAgentsByWave(
            selectThreadFleet(source, root.thread.id),
            "all",
            shell.threadsById,
          );
          const matchingWave =
            waves.find((entry) => entry.waveId === task.agent.waveId) ??
            waves.find((entry) => entry.activeCount === 0 && entry.pausedCount === 0) ??
            waves[0] ??
            null;
          return {
            kind: "seat_completed",
            state: seatState,
            seatTitle: seatLabel({
              agent: task.agent,
              owningThreadId: root.thread.id,
              taskId: task.taskId,
              depth: task.depth,
              provider: task.provider,
              cwd: task.cwd,
              totalTokens: task.totalTokens,
              colliding: false,
            }),
            ownerThreadId: directOwnerId,
            rootThreadId: root.thread.id,
            ownerTitle,
            rootTitle: root.thread.title,
            nested,
            waveId: matchingWave?.waveId ?? null,
            waveLabel:
              matchingWave === null
                ? null
                : (matchingWave.rosterName ??
                  t("Wave {number}", { number: matchingWave.waveNumber })),
            canRevealOwner: true,
            canRevealWave: matchingWave !== null,
          };
        }
      }
    }

    if (root !== null) {
      if ((scope === "live" && root.settled) || (scope === "settled" && !root.settled)) {
        const completedWave = waveFor(root.thread.id, true);
        return {
          kind: "outside_scope",
          itemTitle: root.thread.title,
          reason: root.settled ? "settled" : "live",
          ownerThreadId: root.thread.id,
          canRevealWave: completedWave !== null,
          waveId: completedWave?.waveId ?? null,
        };
      }
      const fallbackWave = waveFor(root.thread.id, true) ?? waveFor(root.thread.id);
      return {
        kind: "unavailable",
        ownerThreadId: root.thread.id,
        ownerTitle: root.thread.title,
        canRevealOwner: true,
        canRevealWave: fallbackWave !== null,
      };
    }

    return null;
  }, [scope, selection, shell.threadsById, shownSystems, source, t, waveFor]);

  const revealMissingOwner = useCallback(
    (threadId: string) => {
      const root = selectFleetIndex(source).rootsById.get(threadId);
      setReview(null);
      if (root !== undefined) {
        if ((scope === "live" && root.settled) || (scope === "settled" && !root.settled)) {
          rememberedScope = "all";
          setScopeState("all");
        }
      }
      setSelection({ kind: "thread", threadId });
    },
    [scope, setSelection, source],
  );

  const revealMissingWave = useCallback(
    (threadId: string, preferredWaveId?: string | null) => {
      const target =
        waveFor(threadId, false, preferredWaveId) ?? waveFor(threadId, true) ?? waveFor(threadId);
      if (target === null) return;
      setReview(target);
      if (selection?.kind === "seat" && selection.threadId === threadId) {
        const fleet = selectThreadFleet(source, threadId);
        const waves = groupFleetAgentsByWave(fleet, "all", shell.threadsById);
        const targetWave = waves.find((entry) => entry.waveId === target.waveId);
        const seatInWave = targetWave?.agents.some(
          (agent) => `${threadId}/${agent.subagentId}` === selection.taskId,
        );
        setSelection(seatInWave ? selection : { kind: "thread", threadId });
        return;
      }
      setSelection({ kind: "thread", threadId });
    },
    [selection, setSelection, shell.threadsById, source, waveFor],
  );

  const openProvider = (instanceId: string) => {
    if (onOpenProvider !== undefined) onOpenProvider(instanceId);
    else useCockpitStore.getState().setActiveLens("grid");
  };

  const activeWave = useMemo(() => {
    if (activeThreadId === null || shownSystems.length > 0 || inReview) return null;
    const thread = shell.threadsById[activeThreadId];
    if (thread === undefined || thread.archivedAt != null || thread.deletedAt != null) return null;
    return waveFor(activeThreadId, true);
  }, [activeThreadId, inReview, shell.threadsById, shownSystems.length, waveFor]);

  const hasAnyThreads = useMemo(
    () =>
      Object.values(shell.threadsById).some((thread) => {
        if (thread.archivedAt != null || thread.deletedAt != null) return false;
        const project = shell.projectsById[thread.projectId];
        return project === undefined || project.archivedAt == null;
      }),
    [shell.projectsById, shell.threadsById],
  );

  const waveLabel =
    reviewState?.wave != null
      ? (reviewState.wave.rosterName ?? t("Wave {number}", { number: reviewState.wave.waveNumber }))
      : null;

  const partial =
    scope !== "live" && !inReview && selectOlderSettledCursorForScope(shell, null) !== null;
  const loadOlder = useCockpitStore((state) => state.loadOlderSettledThreads);

  const inspectorKey =
    selection !== null
      ? selectionMarkId(selection)
      : selectedUnownedTaskId !== null
        ? `unowned:${selectedUnownedTaskId}`
        : null;
  const inspectorPort = useInspectorPort(
    stageRef,
    portRef,
    view === "holo" && selection !== null && missingContext === null,
    inspectorKey,
    narrowViewport,
  );

  const wave = reviewState?.wave ?? null;

  const renderMainStage = () => {
    if (reviewState !== null && reviewState.system === null) {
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

    if (shownSystems.length === 0) {
      if (view === "cards" && unownedTasks.length > 0) {
        return (
          <div ref={cardsScrollRef} onScroll={onCardsScroll} className="syn-const-cards-scroll">
            <div className="syn-const-clusters">
              <UnownedCardsSection
                tasks={unownedTasks}
                selectedTaskId={selectedUnownedTaskId}
                onSelectUnowned={setSelectedUnowned}
              />
            </div>
          </div>
        );
      }
      return (
        <>
          <EmptyConstellation
            hasProjects={projects.length > 0}
            scope={scope}
            unownedCount={unownedTasks.length}
            onNewThread={() => onStartDraft(null)}
            onShowAll={scope === "live" && hasAnyThreads ? () => setScope("all") : null}
            onReviewWave={
              activeWave === null
                ? null
                : () => {
                    setReview(activeWave);
                    setSelection({ kind: "thread", threadId: activeWave.threadId });
                  }
            }
          />
          {view === "holo" && unownedTasks.length > 0 ? (
            <div className="syn-star-bottom-left" data-constellation-chrome="true">
              <button
                type="button"
                className="syn-star-unowned-pill"
                data-slot="constellation-unowned-pill"
                onClick={() => setSelectedUnowned("__list__")}
              >
                {t("Ownership unresolved · {count}", { count: unownedTasks.length })}
              </button>
            </div>
          ) : null}
        </>
      );
    }

    if (view === "cards") {
      return (
        <div ref={cardsScrollRef} onScroll={onCardsScroll} className="syn-const-cards-scroll">
          <div className="syn-const-clusters">
            {shownSystems
              .toSorted(
                (a, b) => chiefOfStaffRank(a.thread.thread) - chiefOfStaffRank(b.thread.thread),
              )
              .map((system) => (
                <OrchestratorSystemCard
                  key={system.thread.thread.id}
                  system={system}
                  selection={selection}
                  onSelect={setSelection}
                  onOpenThread={(threadId) => useCockpitStore.getState().selectThread(threadId)}
                  effectivePaneOrder={effectivePaneOrder}
                  nowMs={nowMs}
                  providerDriverByInstanceId={providerDriverByInstanceId}
                />
              ))}
            {unownedTasks.length > 0 ? (
              <UnownedCardsSection
                tasks={unownedTasks}
                selectedTaskId={selectedUnownedTaskId}
                onSelectUnowned={setSelectedUnowned}
              />
            ) : null}
          </div>
        </div>
      );
    }

    return (
      <ConstellationField
        systems={shownSystems}
        revealMarkRef={revealMarkRef}
        selection={selection}
        onSelect={setSelection}
        onDismiss={() => dismissInspector(false)}
        onOpenThread={(threadId) => useCockpitStore.getState().selectThread(threadId)}
        onInspectSeat={inspectSeat}
        paneSlots={paneSlots}
        inspectorPort={inspectorPort}
        inspectorPortEdge={inspectorPortEdge}
        unownedCount={unownedTasks.length}
        onSelectUnowned={() => setSelectedUnowned("__list__")}
        seatBudgetPerSystem={seatBudgetPerSystem}
      />
    );
  };

  return (
    <section
      ref={stageRef}
      className="syn-const-root"
      data-slot="constellation-view"
      data-mode={view}
      data-inspector-open={inspectorOpen ? "true" : "false"}
      aria-label={t("Constellation mission control")}
    >
      {/* Full-bleed stage occupying 100% of the viewport between topbar and bottom dock. */}
      <div className="syn-const-stage" data-slot="constellation-body" data-mode={view}>
        {renderMainStage()}
      </div>

      {/* Minimal floating top-right scope & view controls (no project filter bar, no quotas). */}
      <div
        className="syn-const-corner-hud"
        data-constellation-chrome="true"
        role="toolbar"
        aria-label={t("Constellation controls")}
      >
        {partial ? (
          <button
            type="button"
            className="syn-const-chip"
            disabled={shell.olderSettledLoading}
            onClick={() => void loadOlder(undefined).catch(() => undefined)}
          >
            {shell.olderSettledLoading ? t("Loading older threads…") : t("Load older threads")}
          </button>
        ) : null}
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
              className="syn-const-chip syn-const-mode-btn"
              data-active={view === option.id ? "true" : "false"}
              data-mode={option.id}
              aria-pressed={view === option.id}
              aria-label={t(option.label)}
              title={t(option.label)}
              onClick={() => chooseView(option.id)}
            >
              {option.id === "cards" ? (
                <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Floating top-center wave review banner when invoked via Locate wave. */}
      {reviewState !== null ? (
        <div
          className="syn-const-review"
          data-slot="constellation-review"
          data-constellation-chrome="true"
          role="status"
        >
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
          <button
            type="button"
            className="syn-const-chip"
            data-slot="constellation-leave-review"
            onClick={() => setReview(null)}
          >
            {t("Leave review")}
          </button>
        </div>
      ) : null}

      {/* On-demand floating HUD inspector card (unmounted when nothing is selected). */}
      <ConstellationInspector
        systems={shownSystems}
        selection={selection}
        onSelect={setSelection}
        onRevealThread={revealThread}
        onDismiss={() => dismissInspector(true)}
        showMapOverflowHint={view === "holo"}
        attentionRows={attentionRows}
        onLocateWave={locate}
        canLocateWave={(threadId) => waveFor(threadId) !== null}
        onOpenProvider={openProvider}
        onOpenBeside={onOpenBeside}
        hiddenSeatIdsByThread={holoOverflow?.hiddenSeatIdsByThread}
        overflowCollisionsByThread={holoOverflow?.overflowCollisionsByThread}
        unownedTasks={unownedTasks}
        selectedUnownedTaskId={selectedUnownedTaskId}
        onSelectUnowned={setSelectedUnowned}
        missingContext={missingContext}
        onRevealMissingOwner={revealMissingOwner}
        onRevealMissingWave={revealMissingWave}
        onShowAllScope={() => setScope("all")}
        portRef={portRef}
      />
    </section>
  );
}
