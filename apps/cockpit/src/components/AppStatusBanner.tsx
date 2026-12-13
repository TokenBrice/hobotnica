import { useT } from "../i18n/index.ts";
import type {
  WireServerBuildInfo,
  WireServerDrainState,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Hourglass, RotateCw, WifiOff } from "lucide-react";
import { useEffect, useState } from "react";

import type { CockpitRpcConnectionState } from "../wire/rpcClient.ts";
import { useCockpitStore, type ChunkReloadState } from "../state/cockpitStore.ts";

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
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (deadlineMs === null || drain.reason !== null) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [deadlineMs, drain.reason]);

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
  "shrink-0 cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] px-2 py-0.5 text-2xs font-medium hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-50";

export function AppStatusBanner() {
  const t = useT("shell");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const buildInfo = useCockpitStore((state) => state.serverConfig.config?.buildInfo);
  const drainState = useCockpitStore((state) => state.serverConfig.config?.drainState);
  const bundleBuildInfo = useCockpitStore((state) => state.bundleBuildInfo);
  const chunkReload = useCockpitStore((state) => state.chunkReloadRequired);
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const status = resolveAppStatus({
    connectionState,
    buildInfo,
    drainState,
    bundleBuildInfo,
    chunkReload,
  });
  if (status === null) return null;

  const runAction = (action: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    void action()
      .catch((error: unknown) => {
        setActionError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setBusy(false));
  };

  if (status.kind === "disconnected") {
    return (
      <div
        role="status"
        data-app-status="disconnected"
        data-connection-banner="true"
        className="flex shrink-0 items-center justify-center gap-2 border-b border-[var(--status-needs-you)]/30 bg-[var(--status-needs-you-surface)] px-4 py-1 text-xs text-[var(--status-needs-you)]"
      >
        <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">
          {t("Connection {state}. Changes will resume automatically when reconnected.", {
            state: t(status.connectionState),
          })}
        </span>
      </div>
    );
  }

  if (status.kind === "draining") {
    const { drain } = status;
    return (
      <div
        role="region"
        aria-label={t("Server drain status")}
        data-app-status="draining"
        className="shrink-0 space-y-1 border-b border-[var(--status-working)]/30 bg-[var(--status-working-surface)] px-4 py-1.5 text-xs text-[var(--status-working)]"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Hourglass className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium">{t("Draining for restart")}</span>
            <span className="tabular-nums">
              · {t("{count} active", { count: drain.activeCount })}
            </span>
            <span>·</span>
            <DrainDeadline drain={drain} />
            <span className="text-[var(--ink-muted)]">
              {t("New messages queue until after restart.")}
            </span>
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => runAction(() => useCockpitStore.getState().cancelDrain())}
            className={`ml-auto ${ACTION_BUTTON_CLASS}`}
          >
            {t("Cancel drain")}
          </button>
        </div>
        {drain.blockers.length > 0 ? (
          <ul aria-label={t("Drain blockers")} className="flex flex-wrap gap-1.5">
            {drain.blockers.map((blocker) => (
              <li key={`${blocker.threadId}:${blocker.kind}`}>
                <button
                  type="button"
                  onClick={() => useCockpitStore.getState().selectThread(blocker.threadId)}
                  className="cursor-pointer rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1.5 py-0.5 text-2xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                >
                  <span className="font-medium">
                    {threadsById[blocker.threadId]?.title || blocker.threadId}
                  </span>
                  <span className="text-[var(--ink-muted)]">
                    {" "}
                    · {t(BLOCKER_KIND_LABELS[blocker.kind] ?? blocker.kind)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {actionError ? (
          <p role="alert" className="text-2xs text-[var(--status-failed)]">
            {actionError}
          </p>
        ) : null}
      </div>
    );
  }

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
  return (
    <div
      role="region"
      aria-label={t("Build update status")}
      data-app-status="build-ready"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--status-success)]/30 bg-[var(--status-success-surface)] px-4 py-1 text-xs text-[var(--status-success)]"
    >
      <RotateCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span role="status" className="min-w-0 flex-1 truncate">
        {message}
      </span>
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
      {actionError ? (
        <span role="alert" className="w-full text-2xs text-[var(--status-failed)]">
          {actionError}
        </span>
      ) : null}
    </div>
  );
}
