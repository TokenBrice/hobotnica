import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ChiefOfStaffScope,
  WireOrchestrationV2ThreadShell,
  WireThreadPullRequestLink,
} from "@hobotnica/contracts/cockpitWireTypes";
import { deriveProjectSlug } from "@hobotnica/shared/path";
import { EFFORT_OPTION_ID_ORDER } from "@hobotnica/shared/wireConstants";
import { CornerDownRight, Eye, GitBranch, GitPullRequest } from "lucide-react";
import {
  memo,
  useMemo,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import "../styles/nav-rail.css";
import { useT, type Translator } from "../i18n/index.ts";
import type { ClaudeVillePortraitMood } from "../state/claudevillePortraitCache.ts";
import { formatRelativeAge } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import type { ConstellationSystem } from "../state/constellationSelectors.ts";
import { useSharedClock } from "../state/elapsedTimer.ts";
import type { AgentTone } from "../state/navSelectors.ts";
import { getOptionValue, resolveProviderIdentityMeta } from "../state/providerOptions.ts";
import { resolvePrimaryPullRequest, type ThreadCardStatus } from "../state/shellReducer.ts";
import { AgentPortrait } from "./AgentPortrait.tsx";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { createNavPlanSelector, type NavPlanReadout } from "./navThreadPlan.ts";
import { ProjectFavicon } from "./ProjectFavicon.tsx";
import { ProviderIcon, resolveProviderIconKey } from "./ProviderIcons.tsx";

const MINUTE_TICK_MS = 60_000;
// Seams stop reading as steps past this count; the trace then draws as one continuous run.
const PLAN_TRACE_MAX_SEAMS = 24;

export type ThreadTone = "needs" | "input" | "failed" | "working" | "done";

export function useNowMinute(): number {
  return useSharedClock(true, MINUTE_TICK_MS);
}

export { buildProviderDriverByInstanceId } from "../state/navSelectors.ts";

export function extractPortraitEffort(
  options: WireOrchestrationV2ThreadShell["modelSelection"]["options"],
): string | null {
  if (!options || options.length === 0) return null;
  for (const optionId of EFFORT_OPTION_ID_ORDER) {
    const value = getOptionValue(options, optionId);
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

export function resolvePortraitProviderDriver(
  instanceId: string | null | undefined,
  providerDriverByInstanceId: ReadonlyMap<string, string>,
): string | null | undefined {
  if (!instanceId) return instanceId;
  const configuredDriver = providerDriverByInstanceId.get(instanceId);
  if (
    configuredDriver === "codex" ||
    configuredDriver === "claudeAgent" ||
    configuredDriver === "antigravity"
  ) {
    return configuredDriver;
  }
  const visualKey = resolveProviderIdentityMeta(configuredDriver, instanceId).key;
  switch (visualKey) {
    case "codex":
      return "codex";
    case "claude":
      return "claudeAgent";
    case "gemini":
      return "antigravity";
    case "glm":
      return instanceId;
    default:
      return configuredDriver || instanceId;
  }
}

function collectPriorProviders(
  currentProviderKey: string,
  history: ReadonlyArray<string> | undefined,
  providerDriverByInstanceId: ReadonlyMap<string, string>,
): ReadonlyArray<string> {
  if (!history || history.length === 0) return [];
  const iconProvider = (instanceId: string) =>
    resolvePortraitProviderDriver(instanceId, providerDriverByInstanceId);
  const seenIconKeys = new Set<string>([resolveProviderIconKey(iconProvider(currentProviderKey))]);
  const priors: string[] = [];
  for (let idx = history.length - 1; idx >= 0; idx -= 1) {
    const candidate = history[idx];
    if (!candidate) continue;
    const provider = iconProvider(candidate);
    const iconKey = resolveProviderIconKey(provider);
    if (seenIconKeys.has(iconKey)) continue;
    seenIconKeys.add(iconKey);
    priors.push(provider ?? candidate);
    if (priors.length >= 2) break;
  }
  return priors;
}

export function resolvePortraitMood(status: ThreadCardStatus): ClaudeVillePortraitMood | undefined {
  switch (status.kind) {
    case "approval":
    case "input":
    case "paused":
    case "failed":
    case "limited":
      return "blocked";
    case "preparing":
    case "goal":
    case "working":
      return "working";
    case "waiting":
      return "paused";
    case "done":
      return "done";
    case "idle":
      return undefined;
  }
}

function resolvePortraitStatusPip(status: ThreadCardStatus): {
  readonly colorVar: string | null;
  readonly active: boolean;
} {
  switch (status.kind) {
    case "approval":
    case "paused":
    case "limited":
      return { colorVar: "--status-needs-you", active: true };
    case "input":
      return { colorVar: "--status-input", active: true };
    case "failed":
      return { colorVar: "--status-failed", active: true };
    case "preparing":
    case "goal":
    case "working":
      return { colorVar: "--status-working", active: true };
    case "done":
      return { colorVar: "--status-success", active: false };
    case "idle":
    case "waiting":
      return { colorVar: null, active: false };
  }
}

export function resolveThreadTone(status: ThreadCardStatus): ThreadTone | undefined {
  switch (status.kind) {
    case "approval":
    case "paused":
    case "limited":
      return "needs";
    case "input":
      return "input";
    case "failed":
      return "failed";
    case "preparing":
    case "goal":
    case "working":
      return "working";
    case "done":
      return "done";
    case "idle":
    case "waiting":
      return undefined;
  }
}

function resolvePullRequestColorClass(primaryPullRequest: WireThreadPullRequestLink): string {
  const state = primaryPullRequest.snapshot?.state;
  if (state === "merged") return "text-[var(--status-merged)]";
  if (state === "closed" || primaryPullRequest.snapshot?.checksState === "failing") {
    return "text-[var(--status-failed)]";
  }
  return "text-[var(--status-success)]";
}

function isEmphasizedThreadStatus(status: ThreadCardStatus): boolean {
  return (
    status.kind === "approval" ||
    status.kind === "input" ||
    status.kind === "paused" ||
    status.kind === "preparing" ||
    status.kind === "goal" ||
    status.kind === "working" ||
    status.kind === "done"
  );
}

export function useThreadPlanReadout(threadId: string): NavPlanReadout | null {
  const selectPlan = useMemo(() => createNavPlanSelector(threadId), [threadId]);
  return useCockpitStore(selectPlan);
}

function describePlanState(plan: NavPlanReadout, t: Translator): string {
  switch (plan.state) {
    case "completed":
      return t("plan complete");
    case "failed":
      return t("failed steps: {count}", { count: plan.failed });
    case "paused":
      return t("plan paused");
    case "running":
      return t("plan running");
    case "pending":
      return t("plan queued");
  }
}

export function ThreadPlanChip({ plan }: { readonly plan: NavPlanReadout }) {
  const t = useT("navigation");
  const label = t("Plan {done} of {count} steps, {state}", {
    done: plan.completed,
    count: plan.total,
    state: describePlanState(plan, t),
  });
  return (
    <span
      data-thread-plan={plan.planId}
      data-plan-state={plan.state}
      role="img"
      aria-label={label}
      title={label}
      className="nav-chip nav-plan-chip"
    >
      <span aria-hidden="true" className="nav-chip-label">
        {t("Plan")}
      </span>
      <span aria-hidden="true" className="nav-chip-value">
        {plan.completed}/{plan.total}
      </span>
    </span>
  );
}

export function ThreadPlanTrace({ plan }: { readonly plan: NavPlanReadout }) {
  return (
    <span
      aria-hidden="true"
      data-plan-trace={plan.state}
      data-seams={plan.total <= PLAN_TRACE_MAX_SEAMS ? "true" : undefined}
      className="nav-plan-trace"
      style={
        {
          "--nav-plan-fill": `${(plan.completed / plan.total) * 100}%`,
          "--nav-plan-steps": plan.total,
        } as CSSProperties
      }
    />
  );
}

export function ChiefOfStaffBadge({
  scope,
}: {
  readonly scope: WireOrchestrationV2ChiefOfStaffScope;
}) {
  const t = useT("navigation");
  return (
    <span
      data-chief-of-staff-badge={scope}
      title={scope === "global" ? t("Global Chief of Staff") : t("Project Chief of Staff")}
      className="nav-chief-badge"
    >
      {scope === "global" ? t("GLOBAL CoS") : t("CoS")}
    </span>
  );
}

function MissionOrigin({
  title,
  link,
}: {
  readonly title: string;
  readonly link: "launched" | "watched";
}) {
  const t = useT("navigation");
  const label =
    link === "launched" ? t("Launched by {title}", { title }) : t("Watched by {title}", { title });
  const Icon = link === "launched" ? CornerDownRight : Eye;
  return (
    <span
      role="img"
      data-mission-origin={link}
      aria-label={label}
      title={label}
      className="nav-mission-origin"
    >
      <Icon className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
      <span aria-hidden="true">{title}</span>
    </span>
  );
}

function AgentCountChip({ count, tone }: { readonly count: number; readonly tone: AgentTone }) {
  const t = useT("navigation");
  return (
    <span
      role="img"
      aria-label={t("{count} active subagents", { count })}
      data-agent-tone={tone}
      className={`nav-chip nav-agent-chip ${
        tone === "approval"
          ? "text-[var(--status-needs-you)]"
          : tone === "input"
            ? "text-[var(--status-input)]"
            : "text-[var(--status-working)]"
      }`}
    >
      <span aria-hidden="true" className="nav-chip-label">
        {t("Agents")}
      </span>
      <span aria-hidden="true" className="nav-chip-value">
        {count}
      </span>
    </span>
  );
}

/** Slot chip and 1-3 slanted cuts matching the open pane; keeps unopened rows aligned. */
function PaneLocator({
  slot,
  showSpacer = true,
}: {
  readonly slot: number;
  readonly showSpacer?: boolean;
}) {
  const t = useT("navigation");
  if (slot === 0) {
    return showSpacer ? (
      <span aria-hidden="true" data-pane-locator-spacer="" className="nav-pane-locator" />
    ) : null;
  }
  return (
    <span
      data-open-pane={slot}
      data-pane-number={slot}
      title={t("Open in pane {slot}", { slot })}
      className="nav-pane-locator"
    >
      <span className="nav-pane-slot">
        <span className="sr-only">{t("Pane")} </span>0{slot}
        <span aria-hidden="true" className="opacity-60">
          /
        </span>
      </span>
    </span>
  );
}

function ThreadCardStatusBadge({
  status,
  updatedAt,
  nowMs,
}: {
  readonly status: ThreadCardStatus;
  readonly updatedAt: string;
  readonly nowMs: number;
}) {
  const t = useT("navigation");
  switch (status.kind) {
    case "approval":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-needs-you)] tabular-nums">
          <span className="hud-rail-tag">
            {status.attentionCount > 1
              ? t("Approval · {count}", { count: status.attentionCount })
              : t("Approval")}
          </span>
        </span>
      );
    case "input":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-input)] tabular-nums">
          <span className="hud-rail-tag">
            {status.attentionCount > 1
              ? t("Input · {count}", { count: status.attentionCount })
              : t("Input")}
          </span>
        </span>
      );
    case "paused":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-needs-you)] tabular-nums">
          <span className="hud-rail-tag">
            {status.attentionCount > 1
              ? t("Paused · {count}", { count: status.attentionCount })
              : t("Paused")}
          </span>
        </span>
      );
    case "preparing":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-working)]">
          <span className="hud-rail-tag">{t("Setting up")}</span>
          {status.startedAtMs !== null ? (
            <ElapsedTimer
              startedAtMs={status.startedAtMs}
              completedAtMs={null}
              format="compact"
              className="text-2xs"
            />
          ) : null}
        </span>
      );
    case "goal":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-working)]">
          <span className="hud-rail-tag">{t("Goal")}</span>
          {status.startedAtMs !== null ? (
            <ElapsedTimer
              startedAtMs={status.startedAtMs}
              completedAtMs={null}
              format="compact"
              className="text-2xs"
            />
          ) : null}
        </span>
      );
    case "working":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-working)]">
          <span className="hud-rail-tag">{t("Working")}</span>
          {status.startedAtMs !== null ? (
            <ElapsedTimer
              startedAtMs={status.startedAtMs}
              completedAtMs={null}
              format="compact"
              className="text-2xs"
            />
          ) : null}
        </span>
      );
    case "waiting":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--ink-muted)]">
          <span className="hud-rail-tag">{t("Waiting")}</span>
          {status.startedAtMs !== null ? (
            <ElapsedTimer
              startedAtMs={status.startedAtMs}
              completedAtMs={null}
              format="compact"
              className="text-2xs"
            />
          ) : null}
        </span>
      );
    case "limited":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-needs-you)]">
          <span className="hud-rail-tag">{t("Limited")}</span>
        </span>
      );
    case "failed":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-failed)]">
          <span className="hud-rail-tag">{t("Failed")}</span>
        </span>
      );
    case "done":
      return (
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--status-success)]">
          <span className="hud-rail-tag">{t("Done")}</span>
        </span>
      );
    case "idle":
      return (
        <span className="text-2xs text-[var(--ink-muted)] tabular-nums">
          {formatRelativeAge(updatedAt, nowMs)}
        </span>
      );
  }
}

export interface ThreadCardBodyProps {
  readonly thread: WireOrchestrationV2ThreadShell;
  readonly project: WireOrchestrationProjectShell | null;
  readonly projectTitleFallback?: string | undefined;
  readonly status: ThreadCardStatus;
  readonly nowMs: number;
  readonly paneNumber: number;
  readonly showPaneLocator: boolean;
  readonly showPaneSpacer?: boolean | undefined;
  readonly hideProjectLabel?: boolean | undefined;
  readonly activeChildCount: number;
  readonly agentTone: AgentTone;
  readonly primaryPullRequest: WireThreadPullRequestLink | null;
  readonly pullRequestCount: number;
  readonly hasGitHobotnicaDraft: boolean;
  readonly providerDriverByInstanceId: ReadonlyMap<string, string>;
  readonly plan: NavPlanReadout | null;
  readonly isSelected: boolean;
  readonly showPortrait?: boolean | undefined;
  readonly statusSlotVisibilityClass?: string | undefined;
  readonly canReview?: boolean | undefined;
  readonly reviewAriaLabel?: string | undefined;
  readonly onReviewAttention?: (() => void) | undefined;
  readonly titleOverride?: ReactNode | undefined;
  /** Title of the thread that launched this one. */
  readonly launcherTitle?: string | null | undefined;
  /** Title of a Chief of Staff that watches this thread without having launched it. */
  readonly watcherTitle?: string | null | undefined;
  /** Mission readout that leads the meta row of a Chief of Staff card. */
  readonly missionReadout?: ReactNode | undefined;
  /** `"section"` relies on the sidebar's Chief of Staff header so row 1 keeps full width for the project name. */
  readonly chiefBadgeMode?: "badge" | "section" | undefined;
}

export function ThreadCardBody({
  thread,
  project,
  projectTitleFallback,
  status,
  nowMs,
  paneNumber,
  showPaneLocator,
  showPaneSpacer = true,
  hideProjectLabel = false,
  activeChildCount,
  agentTone,
  primaryPullRequest,
  pullRequestCount,
  hasGitHobotnicaDraft,
  providerDriverByInstanceId,
  plan,
  isSelected,
  showPortrait = false,
  statusSlotVisibilityClass = "",
  canReview = false,
  reviewAriaLabel,
  onReviewAttention,
  titleOverride,
  launcherTitle = null,
  watcherTitle = null,
  missionReadout,
  chiefBadgeMode = "badge",
}: ThreadCardBodyProps) {
  const t = useT("navigation");
  const isEmphasizedTitle = isSelected || isEmphasizedThreadStatus(status);
  const providerKey = thread.modelSelection.instanceId || thread.providerInstanceId;
  const portraitProvider = resolvePortraitProviderDriver(providerKey, providerDriverByInstanceId);
  const priorProviders = collectPriorProviders(
    providerKey,
    thread.providerInstanceHistory,
    providerDriverByInstanceId,
  );
  const resolvedEffort = extractPortraitEffort(thread.modelSelection.options);
  const portraitStatusPip = resolvePortraitStatusPip(status);
  const hideCurrentProviderIcon = showPortrait;
  const showBranch = Boolean(thread.branch && thread.branch.length > 0);
  const showProviderIcons = priorProviders.length > 0 || !hideCurrentProviderIcon;
  const hasMetaRow =
    missionReadout !== undefined ||
    launcherTitle !== null ||
    watcherTitle !== null ||
    hasGitHobotnicaDraft ||
    plan !== null ||
    activeChildCount > 0 ||
    primaryPullRequest !== null ||
    showBranch ||
    showProviderIcons;

  const displayTitle = thread.title || t("Untitled thread");
  const projectLabel = project?.title ?? projectTitleFallback ?? t("No project");
  const showInlineChiefBadge = chiefBadgeMode === "badge" && thread.chiefOfStaffScope !== undefined;
  const showGlobalMicroCue = chiefBadgeMode === "section" && thread.chiefOfStaffScope === "global";
  const srOnlyChiefLabel =
    chiefBadgeMode === "section" && thread.chiefOfStaffScope !== undefined
      ? thread.chiefOfStaffScope === "global"
        ? t("Global Chief of Staff")
        : t("Project Chief of Staff")
      : null;

  const cardLines = (
    <>
      {srOnlyChiefLabel !== null ? <span className="sr-only">{srOnlyChiefLabel} </span> : null}
      {showGlobalMicroCue ? (
        <div className="nav-global-cue-row">
          <span
            aria-hidden="true"
            data-chief-of-staff-badge="global"
            title={t("Global Chief of Staff")}
            className="nav-global-cue"
          >
            {t("Global")}
          </span>
        </div>
      ) : null}
      <div className="flex h-5 items-center gap-1.5">
        {hideProjectLabel ? null : (
          <ProjectFavicon project={project} title={project?.title ?? t("Scratch")} size="xs" />
        )}
        {showPaneLocator ? <PaneLocator slot={paneNumber} showSpacer={showPaneSpacer} /> : null}
        {showInlineChiefBadge ? <ChiefOfStaffBadge scope={thread.chiefOfStaffScope} /> : null}
        {hideProjectLabel ? null : (
          <span data-thread-project="true" className="nav-thread-project min-w-0 flex-1 truncate">
            {projectLabel}
          </span>
        )}
        <div
          data-thread-status-slot="true"
          className={`relative ml-auto flex shrink-0 items-center transition-opacity ${statusSlotVisibilityClass}`}
        >
          {canReview && onReviewAttention ? (
            <button
              type="button"
              data-thread-attention=""
              aria-label={reviewAriaLabel}
              onClick={onReviewAttention}
              className="pointer-events-auto inline-flex h-5 cursor-pointer items-center rounded-[var(--radius-chip)] hover:bg-[var(--surface-active)]"
            >
              <ThreadCardStatusBadge status={status} updatedAt={thread.updatedAt} nowMs={nowMs} />
            </button>
          ) : (
            <ThreadCardStatusBadge status={status} updatedAt={thread.updatedAt} nowMs={nowMs} />
          )}
        </div>
      </div>

      <div className="mt-0.5 flex min-w-0 items-start">
        {titleOverride !== undefined ? (
          titleOverride
        ) : (
          <span
            data-thread-title="true"
            title={thread.title || undefined}
            className={`line-clamp-2 min-w-0 flex-1 text-ui leading-[1.3] break-words ${
              isEmphasizedTitle
                ? "font-medium text-[var(--ink-primary)]"
                : "font-normal text-[var(--ink-secondary)] group-hover:text-[var(--ink-primary)]"
            }`}
          >
            {displayTitle}
          </span>
        )}
      </div>

      {hasMetaRow ? (
        <div className="nav-thread-meta mt-1 text-2xs">
          {missionReadout}
          {launcherTitle !== null ? <MissionOrigin title={launcherTitle} link="launched" /> : null}
          {watcherTitle !== null ? <MissionOrigin title={watcherTitle} link="watched" /> : null}
          {hasGitHobotnicaDraft ? (
            <span
              data-githobotnica-draft-badge="true"
              title={t("Draft waiting from GitHobotnica")}
              className="inline-flex shrink-0 items-center rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1 font-mono text-2xs font-medium text-[var(--accent-brand)]"
            >
              {t("Draft")}
            </span>
          ) : null}

          {plan !== null ? <ThreadPlanChip plan={plan} /> : null}

          {activeChildCount > 0 ? (
            <AgentCountChip count={activeChildCount} tone={agentTone} />
          ) : null}

          {primaryPullRequest !== null ? (
            <span
              className={`inline-flex shrink-0 items-center gap-0.5 font-mono text-2xs tabular-nums ${resolvePullRequestColorClass(primaryPullRequest)}`}
            >
              <GitPullRequest className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span>
                #{primaryPullRequest.number}
                {pullRequestCount > 1 ? ` +${pullRequestCount - 1}` : ""}
              </span>
            </span>
          ) : null}
          {showBranch ? (
            <span
              data-thread-branch="true"
              title={thread.branch ?? undefined}
              className="inline-flex min-w-0 items-center gap-1 font-mono text-[var(--ink-muted)]"
            >
              <GitBranch className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{thread.branch}</span>
            </span>
          ) : null}

          {showProviderIcons ? (
            <span className="nav-thread-providers ml-auto flex items-center gap-1">
              {priorProviders.map((prior) => (
                <ProviderIcon
                  key={prior}
                  provider={prior}
                  size={12}
                  colored
                  className="opacity-50"
                />
              ))}
              {!hideCurrentProviderIcon ? (
                <ProviderIcon provider={portraitProvider} size={13} colored />
              ) : null}
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );

  if (!showPortrait) return cardLines;

  const portraitProject = deriveProjectSlug(
    project ?? (projectTitleFallback !== undefined ? { title: projectTitleFallback } : null),
  );

  return (
    <div className="flex min-w-0 items-start gap-2">
      <AgentPortrait
        provider={portraitProvider}
        model={thread.modelSelection.model}
        effort={resolvedEffort}
        chiefOfStaffScope={thread.chiefOfStaffScope}
        project={portraitProject}
        threadId={thread.id}
        identityRevision={thread.activeProviderThreadId}
        mood={resolvePortraitMood(status)}
        size={28}
        fallbackIconSize={14}
        framed={true}
        statusDotColorVar={portraitStatusPip.colorVar}
        statusActive={portraitStatusPip.active}
        statusRingClass="ring-[var(--row-bg)]"
        className="mt-0.5"
      />
      <div className="min-w-0 flex-1">{cardLines}</div>
    </div>
  );
}

function resolveSystemAgentTone(system: ConstellationSystem, status: ThreadCardStatus): AgentTone {
  if (
    status.kind === "approval" ||
    status.kind === "paused" ||
    system.agents.some(
      (node) =>
        node.agent.isPaused ||
        node.agent.phase === "awaiting_approval" ||
        node.agent.operatorPendingActionCount > 0,
    )
  ) {
    return "approval";
  }
  if (status.kind === "input") return "input";
  return "working";
}

export interface OrchestratorThreadCardProps {
  readonly system: ConstellationSystem;
  readonly paneNumber: number;
  readonly isSelected: boolean;
  readonly isTraced?: boolean | undefined;
  readonly nowMs: number;
  readonly providerDriverByInstanceId: ReadonlyMap<string, string>;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly slotName: string;
  readonly plateAttr?: boolean | undefined;
  readonly tabIndex?: number | undefined;
  readonly ariaLabel: string;
  readonly onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  readonly onDoubleClick?: ((event: ReactMouseEvent<HTMLButtonElement>) => void) | undefined;
  readonly onPointerEnter?: ((event: ReactPointerEvent<HTMLButtonElement>) => void) | undefined;
  readonly onPointerLeave?: ((event: ReactPointerEvent<HTMLButtonElement>) => void) | undefined;
}

/** Reuses the sidebar ThreadCard visual (plan, agents, changes, PR, branch, provider, pane cuts) inside Constellation. */
export const OrchestratorThreadCard = memo(function OrchestratorThreadCard({
  system,
  paneNumber,
  isSelected,
  isTraced = false,
  nowMs,
  providerDriverByInstanceId,
  className = "",
  style,
  slotName,
  plateAttr = false,
  tabIndex,
  ariaLabel,
  onClick,
  onDoubleClick,
  onPointerEnter,
  onPointerLeave,
}: OrchestratorThreadCardProps) {
  const { thread, status } = system.thread;
  const plan = useThreadPlanReadout(thread.id);
  const hasGitHobotnicaDraft = useCockpitStore((state) =>
    state.pendingGitHobotnicaDrafts.some((draft) => draft.targetThreadId === thread.id),
  );
  const pr = resolvePrimaryPullRequest(thread);
  const activeChildCount = Math.max(
    system.thread.activeAgentCount,
    thread.activeSubagentCount ?? 0,
  );
  const agentTone = resolveSystemAgentTone(system, status);
  const tone = resolveThreadTone(status);

  return (
    <button
      type="button"
      tabIndex={tabIndex}
      data-slot={slotName}
      data-constellation-plate={plateAttr ? "true" : undefined}
      data-thread-id={thread.id}
      data-nav-pane={paneNumber || undefined}
      data-pane-number={paneNumber || undefined}
      data-selected={isSelected ? "true" : undefined}
      data-chief-scope={thread.chiefOfStaffScope}
      data-traced={isTraced ? "true" : "false"}
      data-tone={tone}
      aria-pressed={isSelected}
      aria-label={ariaLabel}
      style={style}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      className={`nav-thread nav-thread-card group relative block rounded-[var(--radius-control)] px-2.5 py-2 text-left cursor-pointer ${className}`}
    >
      {plan !== null ? <ThreadPlanTrace plan={plan} /> : null}
      <ThreadCardBody
        thread={thread}
        project={system.project}
        projectTitleFallback={system.projectTitle}
        status={status}
        nowMs={nowMs}
        paneNumber={paneNumber}
        showPaneLocator={paneNumber > 0}
        showPaneSpacer={false}
        activeChildCount={activeChildCount}
        agentTone={agentTone}
        primaryPullRequest={pr.primary}
        pullRequestCount={pr.count}
        hasGitHobotnicaDraft={hasGitHobotnicaDraft}
        providerDriverByInstanceId={providerDriverByInstanceId}
        plan={plan}
        isSelected={isSelected}
      />
    </button>
  );
});
