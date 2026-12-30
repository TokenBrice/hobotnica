import { useT } from "../i18n/index.ts";
import type {
  WireServerBuildInfo,
  WireServerDrainState,
} from "@hobotnica/contracts/cockpitWireTypes";
import { AlertTriangle, Hourglass, RotateCw, WifiOff } from "lucide-react";
import { useState, type CSSProperties, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";

import type { CockpitRpcConnectionState } from "../wire/rpcClient.ts";
import { useCockpitStore, type ChunkReloadState } from "../state/cockpitStore.ts";
import type { PendingLaunch } from "../state/store/types.ts";
import { useSharedClock } from "../state/sharedClock.ts";

type DrainBlockerKind = WireServerDrainState["blockers"][number]["kind"];

const BLOCKER_KIND_LABELS: Readonly<Record<DrainBlockerKind, string>> = {
  active_run: "Active run",
  background_command: "Background command",
  pending_request: "Pending request",
  leased_start: "Starting run",
};

// "idle" precedes the first connect and "unauthenticated" is owned by AuthGate.
const DISCONNECTED_STATES: ReadonlySet<CockpitRpcConnectionState> = new Set([
  "connecting",
  "reconnecting",
  "closed",
]);

export type AppStatus =
  | { readonly kind: "disconnected"; readonly connectionState: CockpitRpcConnectionState }
  | { readonly kind: "draining"; readonly drain: WireServerDrainState }
  | {
      readonly kind: "build_ready";
      readonly staged: WireServerBuildInfo | null;
      readonly bundleStale: boolean;
      readonly chunkReload: ChunkReloadState | null;
    };

export function hasStagedRelease(buildInfo: WireServerBuildInfo | undefined): boolean {
  if (buildInfo?.stagedCommitSha === undefined && buildInfo?.stagedArtifactId === undefined) {
    return false;
  }
  return (
    (buildInfo.stagedCommitSha !== undefined &&
      buildInfo.stagedCommitSha !== buildInfo.commitSha) ||
    (buildInfo.stagedArtifactId !== undefined &&
      buildInfo.stagedArtifactId !== buildInfo.artifactId)
  );
}

export function resolveAppStatus(input: {
  readonly connectionState: CockpitRpcConnectionState;
  readonly buildInfo: WireServerBuildInfo | undefined;
  readonly drainState: WireServerDrainState | undefined;
  readonly bundleBuildInfo: WireServerBuildInfo | null;
  readonly chunkReload: ChunkReloadState | null;
}): AppStatus | null {
  if (DISCONNECTED_STATES.has(input.connectionState)) {
    return { kind: "disconnected", connectionState: input.connectionState };
  }
  if (input.drainState?.draining === true) {
    return { kind: "draining", drain: input.drainState };
  }
  const { buildInfo, bundleBuildInfo } = input;
  const staged = hasStagedRelease(buildInfo) ? (buildInfo ?? null) : null;
  const bundleStale =
    bundleBuildInfo !== null &&
    buildInfo !== undefined &&
    (bundleBuildInfo.artifactId !== buildInfo.artifactId ||
      bundleBuildInfo.commitSha !== buildInfo.commitSha);
  if (staged === null && !bundleStale && input.chunkReload === null) return null;
  return { kind: "build_ready", staged, bundleStale, chunkReload: input.chunkReload };
}

export function shortSha(value: string): string {
  return value.slice(0, 7);
}

function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function DrainDeadline({ drain }: { readonly drain: WireServerDrainState }) {
  const t = useT("shell");
  const deadlineMs = drain.deadlineAt === null ? null : Date.parse(drain.deadlineAt);
  const nowMs = useSharedClock(deadlineMs !== null && drain.reason === null, 1_000);

  if (drain.reason === "restart") {
    return <span className="font-medium">{t("Restarting server...")}</span>;
  }
  if (drain.reason === "deadline") {
    return <span className="font-medium">{t("Drain deadline reached")}</span>;
  }
  if (drain.reason !== null) {
    return (
      <span className="font-medium text-[var(--status-failed)]">
        {t("Restart failed: {reason}", { reason: drain.reason })}
      </span>
    );
  }
  if (deadlineMs !== null && deadlineMs <= nowMs) {
    return <span className="font-medium">{t("Drain deadline reached")}</span>;
  }
  if (deadlineMs === null || Number.isNaN(deadlineMs))
    return <span>{t("Restarts when idle")}</span>;
  return (
    <span className="tabular-nums">
      {t("Deadline in {time}", { time: formatCountdown(deadlineMs - nowMs) })}
    </span>
  );
}

const ACTION_BUTTON_CLASS =
  "shrink-0 cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-50";

type HazardTone = "rose" | "amber" | "cyan";

const HAZARD_TONE_TOKENS: Readonly<
  Record<HazardTone, { readonly accent: string; readonly surface: string }>
> = {
  rose: { accent: "var(--status-failed)", surface: "var(--status-failed-surface)" },
  amber: { accent: "var(--status-needs-you)", surface: "var(--status-needs-you-surface)" },
  cyan: { accent: "var(--syn-cyan)", surface: "var(--syn-cyan-surface)" },
};

function hazardRailStyle(tone: HazardTone): CSSProperties {
  const { accent, surface } = HAZARD_TONE_TOKENS[tone];
  return {
    backgroundColor: surface,
    backgroundImage: `repeating-linear-gradient(-45deg, color-mix(in oklab, ${accent} 78%, transparent) 0 4px, transparent 4px 8px)`,
    backgroundRepeat: "no-repeat",
    backgroundPosition: "0 0",
    backgroundSize: "100% 3px",
    borderBottom: `1px solid color-mix(in oklab, ${accent} 34%, transparent)`,
    color: accent,
    paddingTop: "6px",
    paddingBottom: "5px",
  };
}

function hazardStampStyle(tone: HazardTone): CSSProperties {
  const { accent } = HAZARD_TONE_TOKENS[tone];
  return {
    border: `1px solid color-mix(in oklab, ${accent} 55%, transparent)`,
    backgroundColor: `color-mix(in oklab, ${accent} 12%, var(--surface-canvas))`,
    color: accent,
    fontFamily: "var(--font-mono)",
    fontSize: "10px",
    lineHeight: "16px",
    letterSpacing: "0.14em",
  };
}

function HazardRailBanner({
  tone,
  statusAttr,
  connectionBanner,
  ariaLabel,
  stamp,
  stampKey,
  icon,
  statusContent,
  actions,
  children,
  actionError,
}: {
  readonly tone: HazardTone;
  readonly statusAttr: "disconnected" | "draining" | "build-ready";
  readonly connectionBanner?: boolean | undefined;
  readonly ariaLabel: string;
  readonly stamp: string;
  readonly stampKey: "offline" | "draining" | "update-ready";
  readonly icon: ReactNode;
  readonly statusContent: ReactNode;
  readonly actions?: ReactNode | undefined;
  readonly children?: ReactNode | undefined;
  readonly actionError: string | null;
}) {
  return (
    <div
      role="region"
      aria-label={ariaLabel}
      data-app-status={statusAttr}
      data-connection-banner={connectionBanner ? "true" : undefined}
      data-hazard-rail={tone}
      style={hazardRailStyle(tone)}
      className="shrink-0 space-y-1 px-4 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {icon}
        <span
          data-status-stamp={stampKey}
          style={hazardStampStyle(tone)}
          className="inline-flex shrink-0 items-center rounded-[var(--radius-chip)] px-1.5 font-semibold uppercase"
        >
          {stamp}
        </span>
        <span
          role="status"
          className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-[var(--ink-primary)]"
        >
          {statusContent}
        </span>
        {actions ? <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div> : null}
      </div>
      {children}
      {actionError ? (
        <p role="alert" className="text-2xs text-[var(--status-failed)]">
          {actionError}
        </p>
      ) : null}
    </div>
  );
}

function DrainingBlockersList({
  blockers,
}: {
  readonly blockers: WireServerDrainState["blockers"];
}) {
  const t = useT("shell");
  const titlesByThreadId = useCockpitStore(
    useShallow((state) => {
      const titles: Record<string, string> = {};
      for (const blocker of blockers) {
        const title = state.shell.threadsById[blocker.threadId]?.title;
        if (title) titles[blocker.threadId] = title;
      }
      return titles;
    }),
  );

  return (
    <ul aria-label={t("Drain blockers")} className="flex flex-wrap gap-1.5">
      {blockers.map((blocker) => (
        <li key={`${blocker.threadId}:${blocker.kind}`}>
          <button
            type="button"
            onClick={() => useCockpitStore.getState().selectThread(blocker.threadId)}
            className="cursor-pointer rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1.5 py-0.5 text-2xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            <span className="font-medium">
              {titlesByThreadId[blocker.threadId] || blocker.threadId}
            </span>
            <span className="text-[var(--ink-muted)]">
              {" "}
              · {t(BLOCKER_KIND_LABELS[blocker.kind] ?? blocker.kind)}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function FailedLaunchesBanner({
  failedLaunches,
  connectionState,
}: {
  readonly failedLaunches: ReadonlyArray<PendingLaunch>;
  readonly connectionState: CockpitRpcConnectionState;
}) {
  const t = useT("shell");
  const launchingThreadId = useCockpitStore((state) => state.launchingThreadId);
  const projectTitlesById = useCockpitStore(
    useShallow((state) => {
      const titles: Record<string, string> = {};
      for (const pending of failedLaunches) {
        const title = state.shell.projectsById[pending.input.projectId]?.title;
        if (title) titles[pending.input.projectId] = title;
      }
      return titles;
    }),
  );
  const [retryingProjectId, setRetryingProjectId] = useState<string | null>(null);
  const [actionErrorByProjectId, setActionErrorByProjectId] = useState<
    Readonly<Record<string, string>>
  >({});

  const retryDisabled = launchingThreadId !== null || DISCONNECTED_STATES.has(connectionState);

  const handleRetry = (projectId: string) => {
    setRetryingProjectId(projectId);
    setActionErrorByProjectId((prev) => {
      if (!(projectId in prev)) return prev;
      const { [projectId]: _removed, ...rest } = prev;
      return rest;
    });
    void useCockpitStore
      .getState()
      .retryFailedLaunch(projectId)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        const stillSameRejection = useCockpitStore
          .getState()
          .failedLaunches.some(
            (item) => item.input.projectId === projectId && item.rejection === message,
          );
        if (!stillSameRejection) {
          setActionErrorByProjectId((prev) => ({ ...prev, [projectId]: message }));
        }
      })
      .finally(() => {
        setRetryingProjectId((current) => (current === projectId ? null : current));
      });
  };

  const handleDiscard = (projectId: string) => {
    setActionErrorByProjectId((prev) => {
      if (!(projectId in prev)) return prev;
      const { [projectId]: _removed, ...rest } = prev;
      return rest;
    });
    useCockpitStore.getState().discardFailedLaunch(projectId);
  };

  return (
    <>
      {failedLaunches.map((pending) => {
        const projectId = pending.input.projectId;
        const projectTitle = projectTitlesById[projectId];
        const isRetrying = retryingProjectId === projectId;
        const actionError = actionErrorByProjectId[projectId] ?? null;
        return (
          <div
            key={projectId}
            role="region"
            aria-label={t("Pending launch status")}
            data-failed-launch={projectId}
            data-hazard-rail="rose"
            style={hazardRailStyle("rose")}
            className="shrink-0 space-y-1 px-4 text-xs"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span
                data-status-stamp="launch-failed"
                style={hazardStampStyle("rose")}
                className="inline-flex shrink-0 items-center rounded-[var(--radius-chip)] px-1.5 font-semibold uppercase"
              >
                {t("LAUNCH FAILED")}
              </span>
              <span
                role="status"
                className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-[var(--ink-primary)]"
              >
                <span className="font-medium">{t("Pending launch failed")}</span>
                {projectTitle ? (
                  <span className="text-[var(--ink-secondary)]">· {projectTitle}</span>
                ) : null}
                {pending.rejection ? (
                  <span className="truncate text-[var(--ink-muted)]">· {pending.rejection}</span>
                ) : null}
              </span>
              <div className="ml-auto flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  disabled={retryDisabled || isRetrying}
                  onClick={() => handleRetry(projectId)}
                  className={ACTION_BUTTON_CLASS}
                >
                  {t("Retry")}
                </button>
                <button
                  type="button"
                  disabled={isRetrying}
                  onClick={() => handleDiscard(projectId)}
                  className={ACTION_BUTTON_CLASS}
                >
                  {t("Discard")}
                </button>
              </div>
            </div>
            {actionError ? (
              <p role="alert" className="text-2xs text-[var(--status-failed)]">
                {actionError}
              </p>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

export function AppStatusBanner() {
  const t = useT("shell");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const buildInfo = useCockpitStore((state) => state.serverConfig.config?.buildInfo);
  const drainState = useCockpitStore((state) => state.serverConfig.config?.drainState);
  const bundleBuildInfo = useCockpitStore((state) => state.bundleBuildInfo);
  const chunkReload = useCockpitStore((state) => state.chunkReloadRequired);
  const failedLaunches = useCockpitStore((state) => state.failedLaunches);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const status = resolveAppStatus({
    connectionState,
    buildInfo,
    drainState,
    bundleBuildInfo,
    chunkReload,
  });
  const hasFailedLaunches = failedLaunches.length > 0;
  if (status === null && !hasFailedLaunches) return null;

  const runAction = (action: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    void action()
      .catch((error: unknown) => {
        setActionError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setBusy(false));
  };

  let statusBanner: ReactNode = null;
  if (status?.kind === "disconnected") {
    statusBanner = (
      <HazardRailBanner
        tone="rose"
        statusAttr="disconnected"
        connectionBanner
        ariaLabel={t("Connection status")}
        stamp={t("OFFLINE")}
        stampKey="offline"
        icon={<WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
        statusContent={
          <span className="truncate">
            {t("Connection {state}. Changes will resume automatically when reconnected.", {
              state: t(status.connectionState),
            })}
          </span>
        }
        actions={
          status.connectionState === "closed" ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => runAction(() => useCockpitStore.getState().initialize())}
              className={ACTION_BUTTON_CLASS}
            >
              {t("Reconnect")}
            </button>
          ) : null
        }
        actionError={actionError}
      />
    );
  } else if (status?.kind === "draining") {
    const { drain } = status;
    statusBanner = (
      <HazardRailBanner
        tone="amber"
        statusAttr="draining"
        ariaLabel={t("Server drain status")}
        stamp={t("DRAINING")}
        stampKey="draining"
        icon={<Hourglass className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
        statusContent={
          <>
            <span className="font-medium">{t("Draining for restart")}</span>
            <span className="font-mono tabular-nums text-[var(--ink-secondary)]">
              · {t("{count} active", { count: drain.activeCount })}
            </span>
            <span className="text-[var(--ink-muted)]">·</span>
            <DrainDeadline drain={drain} />
            <span className="text-[var(--ink-muted)]">
              {t("New messages queue until after restart.")}
            </span>
          </>
        }
        actions={
          <button
            type="button"
            disabled={busy}
            onClick={() => runAction(() => useCockpitStore.getState().cancelDrain())}
            className={ACTION_BUTTON_CLASS}
          >
            {t("Cancel drain")}
          </button>
        }
        actionError={actionError}
      >
        {drain.blockers.length > 0 ? <DrainingBlockersList blockers={drain.blockers} /> : null}
      </HazardRailBanner>
    );
  } else if (status?.kind === "build_ready") {
    const { staged, bundleStale, chunkReload: chunk } = status;
    const message = chunk
      ? chunk.reloadedRecently
        ? t("This panel is still missing after reloading. The server build may be incomplete.")
        : t("App updated on server. Reload to open this panel.")
      : bundleStale
        ? t("A new Hobotnica build is running. Reload to use it.")
        : t("New build ready: {build}", {
            build: shortSha(staged?.stagedCommitSha ?? staged?.stagedArtifactId ?? ""),
          });
    statusBanner = (
      <HazardRailBanner
        tone="cyan"
        statusAttr="build-ready"
        ariaLabel={t("Build update status")}
        stamp={t("UPDATE READY")}
        stampKey="update-ready"
        icon={<RotateCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
        statusContent={<span className="truncate">{message}</span>}
        actions={
          <>
            {staged !== null ? (
              staged.serviceManaged ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    runAction(() =>
                      useCockpitStore
                        .getState()
                        .requestDrainAndRestart(
                          staged.stagedCommitSha === undefined
                            ? {}
                            : { stagedRelease: staged.stagedCommitSha },
                        ),
                    )
                  }
                  className={ACTION_BUTTON_CLASS}
                >
                  {t("Drain & Restart when idle")}
                </button>
              ) : (
                <span className="text-2xs text-[var(--ink-muted)]">
                  {t("Not service-managed: run")} <code>hobotnica update activate</code>{" "}
                  {t("and restart the server.")}
                </span>
              )
            ) : null}
            {chunk !== null || bundleStale ? (
              <button
                type="button"
                onClick={() => useCockpitStore.getState().reloadUi()}
                className={ACTION_BUTTON_CLASS}
              >
                {t("Reload UI")}
              </button>
            ) : null}
          </>
        }
        actionError={actionError}
      />
    );
  }

  return (
    <>
      {statusBanner}
      {hasFailedLaunches ? (
        <FailedLaunchesBanner failedLaunches={failedLaunches} connectionState={connectionState} />
      ) : null}
    </>
  );
}
