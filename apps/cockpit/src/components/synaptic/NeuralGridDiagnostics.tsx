import "../../styles/synaptic-diagnostics.css";

import {
  Activity,
  ChevronRight,
  Cpu,
  Keyboard,
  KeyRound,
  Lock,
  Radio,
  RefreshCw,
  Server,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Timer,
  SquareTerminal,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { useT } from "../../i18n/index.ts";
import { type SettingsModalTab, useCockpitStore } from "../../state/cockpitStore.ts";
import { formatDashboardMoney, balanceSummary } from "../../state/quotaDisplay.ts";
import { ReleaseStack } from "./ReleaseStack.tsx";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import type { CockpitRpcConnectionState } from "../../wire/rpcClient.ts";
import {
  FAILOVER_MODE_LABEL,
  HEALTH_PILL,
  type MeshEntry,
  Pill,
  type Tone,
} from "./NeuralGridParts.tsx";

type OpenSettingsTab = (tab: SettingsModalTab) => void;
type RowKind = "measured" | "policy";
type DiagPosture = "nominal" | "attention" | "fault";

const FALLBACK_ENDPOINT = "127.0.0.1:3873";
const POLICY_ROW_COUNT = 3;

export const CONNECTION_META: Readonly<
  Record<CockpitRpcConnectionState, { readonly label: string; readonly tone: Tone }>
> = {
  connected: { label: "Live", tone: "ok" },
  connecting: { label: "Connecting", tone: "warn" },
  reconnecting: { label: "Reconnecting", tone: "warn" },
  idle: { label: "Idle", tone: "neutral" },
  unauthenticated: { label: "Signed out", tone: "fail" },
  closed: { label: "Offline", tone: "fail" },
};

function readEndpointHost(): string {
  const host = globalThis.window?.location?.host;
  return host !== undefined && host.length > 0 ? host : FALLBACK_ENDPOINT;
}

function entryTone(entry: MeshEntry): Tone {
  if (entry.refreshError !== null || entry.health === "unavailable") return "fail";
  if (entry.health === "auth") return "warn";
  return "ok";
}

function ledColor(tone: Tone): string {
  switch (tone) {
    case "ok":
      return "var(--status-success)";
    case "warn":
      return "var(--status-needs-you)";
    case "fail":
      return "var(--status-failed)";
    case "cyan":
      return "var(--syn-cyan)";
    case "brand":
      return "var(--accent-brand)";
    case "neutral":
      return "var(--ink-faint)";
  }
}

/** Discrete 3-bar link state glyph derived strictly from connectionState (never synthetic latency). */
function ConnectionSignalGlyph({ state }: { readonly state: CockpitRpcConnectionState }) {
  const litBars =
    state === "connected"
      ? 3
      : state === "connecting" || state === "reconnecting"
        ? 2
        : state === "closed" || state === "unauthenticated"
          ? 1
          : 0;
  const tone = CONNECTION_META[state].tone;
  const color = ledColor(tone);
  const heights = [4, 7, 10] as const;

  return (
    <svg
      className="syn-diag-signal-svg"
      width={15}
      height={11}
      viewBox="0 0 15 11"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-signal-bars={litBars}
    >
      {heights.map((barHeight, index) => {
        const x = index * 5;
        const y = 11 - barHeight;
        const lit = index < litBars;
        return lit ? (
          <rect key={barHeight} x={x} y={y} width={3} height={barHeight} fill={color} />
        ) : (
          <rect
            key={barHeight}
            x={x + 0.5}
            y={y + 0.5}
            width={2}
            height={barHeight - 1}
            fill="none"
            stroke="var(--ink-faint)"
            strokeOpacity={0.65}
          />
        );
      })}
    </svg>
  );
}

/** Crisp inline SVG LED strip: one hardware cell per real provider entry, or hollow standby slots. */
function ProviderLedArray({
  entries,
  width = 88,
  height = 10,
  ariaLabel,
}: {
  readonly entries: ReadonlyArray<MeshEntry>;
  readonly width?: number;
  readonly height?: number;
  readonly ariaLabel?: string;
}) {
  const count = entries.length > 0 ? entries.length : 3;
  const gap = 2;
  const cellWidth = Math.max(4, Math.floor((width - gap * (count - 1)) / count));
  const totalWidth = cellWidth * count + gap * (count - 1);

  return (
    <svg
      className="syn-diag-led-svg"
      width={totalWidth}
      height={height}
      viewBox={`0 0 ${totalWidth} ${height}`}
      shapeRendering="crispEdges"
      role={ariaLabel !== undefined ? "img" : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel === undefined ? "true" : undefined}
      data-provider-led-array=""
    >
      {entries.length === 0
        ? [0, 1, 2].map((slot) => (
            <rect
              key={`standby-${slot}`}
              data-led-tone="standby"
              x={slot * (cellWidth + gap) + 0.5}
              y={0.5}
              width={Math.max(1, cellWidth - 1)}
              height={height - 1}
              fill="none"
              stroke="var(--ink-faint)"
              strokeOpacity={0.6}
            />
          ))
        : entries.map((entry, index) => {
            const tone = entryTone(entry);
            return (
              <rect
                key={entry.provider.instanceId}
                data-led-provider={entry.provider.instanceId}
                data-led-tone={tone}
                x={index * (cellWidth + gap)}
                y={0}
                width={cellWidth}
                height={height}
                fill={ledColor(tone)}
                fillOpacity={tone === "ok" ? 0.92 : 1}
              />
            );
          })}
    </svg>
  );
}

function GuardRow({
  rowKey,
  label,
  kind,
  tone,
  firstInGroup,
  icon,
  action,
  children,
  detail,
}: {
  readonly rowKey: string;
  readonly label: string;
  readonly kind: RowKind;
  readonly tone?: Tone | undefined;
  readonly firstInGroup?: boolean | undefined;
  readonly icon: ReactNode;
  readonly action?: ReactNode;
  readonly children: ReactNode;
  readonly detail?: ReactNode;
}) {
  const t = useT("grid");
  return (
    <div
      className="syn-guard-row"
      data-guard-row={rowKey}
      data-row-kind={kind}
      data-row-tone={tone}
      data-row-first={firstInGroup ? "true" : undefined}
    >
      <div className="syn-guard-head">
        <dt className="syn-guard-label">
          {icon}
          <span>{label}</span>
        </dt>
        <span className="syn-diag-kind" data-kind={kind}>
          {kind === "measured" ? t("Measured") : t("Policy")}
        </span>
      </div>
      <dd className="syn-guard-value">
        {children}
        {action !== undefined ? <span className="syn-guard-action">{action}</span> : null}
      </dd>
      {detail !== undefined ? <dd className="syn-guard-detail">{detail}</dd> : null}
    </div>
  );
}

function ProviderControls({
  entries,
  onOpenTab,
  refreshError,
  onRefreshErrorChange,
}: {
  readonly entries: ReadonlyArray<MeshEntry>;
  readonly onOpenTab: OpenSettingsTab;
  readonly refreshError: string | null;
  readonly onRefreshErrorChange: (error: string | null) => void;
}) {
  const t = useT("grid");
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const failoverMode = useCockpitStore((state) => state.settings?.quotaFailoverMode ?? "manual");
  const [refreshing, setRefreshing] = useState(false);
  const readyCount = entries.filter((entry) => entry.health === "ok").length;
  const refreshErrorCount = entries.filter((entry) => entry.refreshError !== null).length;

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    onRefreshErrorChange(null);
    try {
      await refreshProviders({ fresh: true, refreshModels: true });
    } catch (error) {
      onRefreshErrorChange(errorMessageOf(error));
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <section
      className="syn-grid-diag-block syn-diag-bay-providers"
      aria-label={t("Provider health")}
      data-provider-health=""
    >
      <div className="syn-diag-bay-head">
        <span className="syn-diag-bay-title">
          <Cpu className="h-3.5 w-3.5 text-[var(--syn-cyan)]" aria-hidden="true" />
          <h3 className="syn-grid-eyebrow">{t("Providers")}</h3>
        </span>
        <Pill tone={failoverMode === "manual" ? "neutral" : "cyan"}>
          {t(FAILOVER_MODE_LABEL[failoverMode])}
        </Pill>
      </div>

      <div className="syn-diag-provider-hero">
        <span className="syn-diag-ratio-big tabular-nums">
          {readyCount}
          <span>/{entries.length}</span>
        </span>
        <ProviderLedArray
          entries={entries}
          width={128}
          height={12}
          ariaLabel={t("{ready} of {total} providers ready", {
            ready: readyCount,
            total: entries.length,
          })}
        />
      </div>

      <p className="syn-diag-provider-summary tabular-nums">
        {t("{ready}/{total} ready · {mode}", {
          ready: readyCount,
          total: entries.length,
          mode: t(FAILOVER_MODE_LABEL[failoverMode]),
        })}
        {refreshErrorCount > 0
          ? ` · ${t(
              refreshErrorCount === 1
                ? "{count} model refresh failed"
                : "{count} model refreshes failed",
              { count: refreshErrorCount },
            )}`
          : ""}
      </p>

      {entries.length === 0 ? (
        <p className="syn-diag-empty">{t("No providers reported yet")}</p>
      ) : (
        <ul className="syn-diag-provider-list" data-diag-provider-list="">
          {entries.map((entry) => {
            const tone = entryTone(entry);
            const displayName = entry.provider.displayName;
            const name =
              displayName !== undefined && displayName.length > 0
                ? displayName
                : entry.provider.instanceId;
            const version =
              entry.provider.version !== null &&
              entry.provider.version !== undefined &&
              entry.provider.version.length > 0
                ? entry.provider.version
                : null;
            const statusPill =
              entry.refreshError !== null
                ? { label: "Refresh failed", tone: "fail" as const }
                : HEALTH_PILL[entry.health];
            const quotaPercent =
              entry.quota !== null ? Math.round(entry.quota.remainingPercent) : null;
            const quotaTone =
              entry.quota === null
                ? undefined
                : entry.quota.remainingPercent < 10
                  ? "fail"
                  : entry.quota.isWarning
                    ? "warn"
                    : undefined;
            return (
              <li
                key={entry.provider.instanceId}
                className="syn-diag-provider-row"
                data-diag-provider={entry.provider.instanceId}
                data-tone={tone}
              >
                <div className="syn-diag-provider-line">
                  <span className="syn-guard-dot" data-tone={tone} aria-hidden="true" />
                  <span className="syn-diag-provider-name">{name}</span>
                  {version !== null ? (
                    <span className="syn-diag-provider-ver" title={version}>
                      {version}
                    </span>
                  ) : null}
                  <span className="syn-diag-provider-end">
                    {entry.provider.dashboardBalance ? (
                      <span
                        className="syn-diag-provider-cash"
                        title={balanceSummary(entry.provider.dashboardBalance, t)}
                      >
                        {formatDashboardMoney(entry.provider.dashboardBalance.balance)}
                      </span>
                    ) : quotaPercent !== null ? (
                      <span className="syn-diag-gauge" data-tone={quotaTone} aria-hidden="true">
                        <i style={{ width: Math.min(100, Math.max(0, quotaPercent)) + "%" }} />
                      </span>
                    ) : null}
                    {quotaPercent !== null ? (
                      <span className="syn-diag-provider-quota tabular-nums" data-tone={quotaTone}>
                        {t("{percent}% left", { percent: quotaPercent })}
                      </span>
                    ) : null}
                    <Pill tone={statusPill.tone}>{t(statusPill.label)}</Pill>
                  </span>
                </div>
                {entry.refreshError !== null ? (
                  <p className="syn-diag-provider-err" title={entry.refreshError}>
                    {entry.refreshError}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <div className="syn-diag-actions">
        <button
          type="button"
          className="syn-grid-btn"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
        >
          <RefreshCw className="h-3 w-3" aria-hidden="true" />
          {refreshing ? t("Refreshing...") : t("Refresh All")}
        </button>
        <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("providers")}>
          <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
          {t("Configure Providers")}
        </button>
      </div>
      {refreshError !== null ? (
        <div role="alert" className="syn-diag-alert">
          {refreshError}
        </div>
      ) : null}
    </section>
  );
}

function RuntimeGuard({ onOpenTab }: { readonly onOpenTab: OpenSettingsTab }) {
  const t = useT("grid");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const authPolicy = useCockpitStore((state) => state.serverConfig.config?.auth.policy ?? null);
  const hasConfig = useCockpitStore((state) => state.serverConfig.config !== null);
  const waylandPresence = useCockpitStore(
    (state) => (state.settings ?? state.serverConfig.config?.settings)?.waylandPresence === true,
  );
  const drainState = useCockpitStore((state) => state.serverConfig.config?.drainState ?? null);
  const lastEventLoopStall = useCockpitStore(
    (state) => state.serverConfig.config?.lastEventLoopStall ?? null,
  );
  const bridgeSeats = useCockpitStore(
    (state) =>
      Object.values(state.subagentTelemetryByKey).filter((entry) => entry.origin === "app_owned")
        .length,
  );
  const connection = CONNECTION_META[connectionState];
  const bridgeTone: Tone = !hasConfig ? "neutral" : waylandPresence ? "ok" : "warn";
  const measuredCount =
    2 + (drainState?.draining === true ? 1 : 0) + (lastEventLoopStall !== null ? 1 : 0);
  const iconClass = "h-3 w-3";

  return (
    <section
      className="syn-grid-diag-block syn-diag-bay-guard"
      aria-label={t("Local runtime guard")}
    >
      <div className="syn-diag-bay-head">
        <span className="syn-diag-bay-title">
          <ShieldCheck className="h-3.5 w-3.5 text-[var(--syn-cyan)]" aria-hidden="true" />
          <h3 className="syn-grid-eyebrow">{t("LOCAL RUNTIME GUARD")}</h3>
        </span>
        <span className="syn-diag-legend" aria-hidden="true">
          <span className="syn-diag-legend-item">
            <span className="syn-guard-dot" data-tone="cyan" />
            {t("Measured")}
          </span>
          <span className="syn-diag-legend-item">
            <span className="syn-diag-policy-mark" />
            {t("Policy")}
          </span>
        </span>
      </div>

      <dl className="syn-diag-console">
        <div className="syn-diag-group-bar" data-group="measured" role="presentation">
          <span>{t("Live probes")}</span>
          <span className="tabular-nums">{measuredCount}</span>
        </div>
        <GuardRow
          rowKey="ENDPOINT"
          label={t("ENDPOINT")}
          kind="measured"
          tone={connection.tone}
          firstInGroup
          icon={<Server className={iconClass} aria-hidden="true" />}
          detail={
            authPolicy !== null
              ? t("Auth policy · {policy}", { policy: authPolicy })
              : t("Auth policy pending")
          }
        >
          <span
            className="syn-guard-dot"
            data-tone={connection.tone}
            data-connection-state={connectionState}
            aria-hidden="true"
          />
          <ConnectionSignalGlyph state={connectionState} />
          <span className="truncate font-mono">{readEndpointHost()}</span>
          <Pill tone={connection.tone}>{t(connection.label)}</Pill>
        </GuardRow>
        <GuardRow
          rowKey="CLAUDEVILLE BRIDGE"
          label={t("CLAUDEVILLE BRIDGE")}
          kind="measured"
          tone={bridgeTone}
          icon={<Radio className={iconClass} aria-hidden="true" />}
          action={
            <button
              type="button"
              className="syn-grid-btn syn-diag-btn-compact"
              onClick={() => onOpenTab("bridge")}
            >
              {t("Bridge")}
            </button>
          }
          detail={t(
            bridgeSeats === 1
              ? "{count} app-owned seat eligible to stream"
              : "{count} app-owned seats eligible to stream",
            { count: bridgeSeats },
          )}
        >
          <span className="syn-guard-dot" data-tone={bridgeTone} aria-hidden="true" />
          <span className="text-[var(--ink-secondary)]" data-bridge-status="">
            {!hasConfig
              ? t("Awaiting server config")
              : waylandPresence
                ? t("Loopback relay · Wayland presence on")
                : t("Loopback relay · Wayland presence off")}
          </span>
        </GuardRow>
        {drainState?.draining === true ? (
          <GuardRow
            rowKey="DRAIN STATE"
            label={t("DRAIN STATE")}
            kind="measured"
            tone="warn"
            icon={<Timer className={iconClass} aria-hidden="true" />}
            detail={drainState.reason ?? undefined}
          >
            <span className="syn-guard-dot" data-tone="warn" aria-hidden="true" />
            <span className="tabular-nums text-[var(--status-needs-you)]">
              {t("Draining · {count} active", { count: drainState.activeCount })}
            </span>
          </GuardRow>
        ) : null}
        {lastEventLoopStall !== null ? (
          <GuardRow
            rowKey="EVENT LOOP"
            label={t("EVENT LOOP")}
            kind="measured"
            tone="warn"
            icon={<Activity className={iconClass} aria-hidden="true" />}
          >
            <span className="syn-guard-dot" data-tone="warn" aria-hidden="true" />
            <span className="font-mono tabular-nums text-[var(--status-needs-you)]">
              {t("{duration}ms stall · {cpus} CPU", {
                duration: Math.round(lastEventLoopStall.durationMs),
                cpus: lastEventLoopStall.cpuCount,
              })}
            </span>
          </GuardRow>
        ) : null}

        <div className="syn-diag-group-bar" data-group="policy" role="presentation">
          <span>{t("Enforced policies")}</span>
          <span className="tabular-nums">{POLICY_ROW_COUNT}</span>
        </div>
        <GuardRow
          rowKey="OUTBOUND POLICY"
          label={t("OUTBOUND POLICY")}
          kind="policy"
          firstInGroup
          icon={<ShieldCheck className={iconClass} aria-hidden="true" />}
          detail={t("Enforced by source tests at build time. This view does not measure traffic.")}
        >
          <span className="syn-diag-policy-mark" aria-hidden="true" />
          <span className="text-[var(--ink-secondary)]" data-outbound-policy="">
            {t("Policy · no telemetry or update calls")}
          </span>
        </GuardRow>
        <GuardRow
          rowKey="STATE ISOLATION"
          label={t("STATE ISOLATION")}
          kind="policy"
          icon={<Lock className={iconClass} aria-hidden="true" />}
          detail={t("The server, launcher and installer refuse paths inside ~/.t3.")}
        >
          <span className="syn-diag-policy-mark" aria-hidden="true" />
          <span className="text-[var(--ink-secondary)]">
            {t("Policy · separate from stock ~/.t3")}
          </span>
        </GuardRow>
        <GuardRow
          rowKey="MCP AUTH"
          label={t("MCP AUTH")}
          kind="policy"
          icon={<KeyRound className={iconClass} aria-hidden="true" />}
        >
          <span className="syn-diag-policy-mark" aria-hidden="true" />
          <span className="text-[var(--ink-secondary)]">
            {t("Policy · per-thread bearer, subagent ceiling")}
          </span>
        </GuardRow>
      </dl>
    </section>
  );
}

function useReleaseInfo() {
  const bundleBuildInfo = useCockpitStore((state) => state.bundleBuildInfo);
  const liveBuildInfo = useCockpitStore((state) => state.serverConfig.config?.buildInfo ?? null);
  const serverVersion = useCockpitStore(
    (state) =>
      state.environment?.serverVersion ??
      state.serverConfig.config?.environment.serverVersion ??
      null,
  );
  const build = liveBuildInfo ?? bundleBuildInfo;
  const staged =
    liveBuildInfo !== null &&
    ((liveBuildInfo.stagedCommitSha !== undefined &&
      liveBuildInfo.stagedCommitSha !== liveBuildInfo.commitSha) ||
      (liveBuildInfo.stagedArtifactId !== undefined &&
        liveBuildInfo.stagedArtifactId !== liveBuildInfo.artifactId));
  const bundleStale =
    bundleBuildInfo !== null &&
    liveBuildInfo !== null &&
    bundleBuildInfo.commitSha !== liveBuildInfo.commitSha;
  return { bundleBuildInfo, liveBuildInfo, serverVersion, build, staged, bundleStale };
}

function ServiceRelease({
  onOpenTab,
  release,
}: {
  readonly onOpenTab: OpenSettingsTab;
  readonly release: ReturnType<typeof useReleaseInfo>;
}) {
  const t = useT("grid");
  const reloadUi = useCockpitStore((state) => state.reloadUi);
  const { bundleBuildInfo, liveBuildInfo, serverVersion, build, staged, bundleStale } = release;
  const observability = useCockpitStore(
    (state) => state.serverConfig.config?.observability ?? null,
  );
  const otlpActive =
    observability !== null &&
    (observability.otlpTracesEnabled ||
      observability.otlpMetricsEnabled ||
      observability.otlpLogsEnabled);
  const releaseState = bundleStale
    ? "stale"
    : staged
      ? "staged"
      : liveBuildInfo !== null && bundleBuildInfo !== null
        ? "synced"
        : "pending";

  return (
    <section
      className="syn-grid-diag-block syn-diag-bay-release"
      aria-label={t("Service release")}
      data-service-release=""
    >
      <div className="syn-diag-bay-head">
        <span className="syn-diag-bay-title">
          <Server className="h-3.5 w-3.5 text-[var(--accent-brand)]" aria-hidden="true" />
          <h3 className="syn-grid-eyebrow">{t("Service release")}</h3>
        </span>
        {build !== null ? (
          <Pill tone={build.serviceManaged ? "cyan" : "neutral"}>
            {build.serviceManaged ? t("systemd --user service") : t("Manual or dev run")}
          </Pill>
        ) : null}
      </div>

      <ReleaseStack bundle={bundleBuildInfo?.commitSha} server={liveBuildInfo?.commitSha} />
      <div className="syn-diag-release-card" data-release-state={releaseState}>
        <div className="syn-diag-release-top">
          <span className="syn-diag-version tabular-nums">
            {serverVersion !== null ? `v${serverVersion}` : t("Version pending")}
          </span>
          {staged ? <Pill tone="warn">{t("Update staged")}</Pill> : null}
          {bundleStale ? (
            <button
              type="button"
              className="syn-grid-pill syn-grid-pill-action"
              data-tone="warn"
              data-reload-bundle=""
              title={t("A newer cockpit bundle is live on the server")}
              onClick={() => reloadUi()}
            >
              <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />
              {t("Reload for new bundle")}
            </button>
          ) : null}
        </div>
        <div className="syn-diag-build-sha">
          {build !== null
            ? `${build.commitSha.slice(0, 7)} · ${build.artifactId}`
            : t("Build info not reported yet")}
        </div>
        {bundleStale || staged || observability !== null ? (
          <div className="syn-diag-build-meta">
            {bundleStale && bundleBuildInfo !== null && liveBuildInfo !== null ? (
              <span className="syn-diag-build-delta">
                {t("Bundle {bundle} → Server {live}", {
                  bundle: bundleBuildInfo.commitSha.slice(0, 7),
                  live: liveBuildInfo.commitSha.slice(0, 7),
                })}
              </span>
            ) : null}
            {staged && liveBuildInfo?.stagedCommitSha !== undefined ? (
              <span className="syn-diag-build-delta">
                {t("Staged {sha}", { sha: liveBuildInfo.stagedCommitSha.slice(0, 7) })}
              </span>
            ) : null}
            {observability !== null ? (
              <span>
                {observability.localTracingEnabled ? t("Local tracing on") : t("Local tracing off")}
                {otlpActive ? ` · ${t("OTLP active")}` : ""}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="syn-diag-actions">
        <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("general")}>
          <Settings2 className="h-3 w-3" aria-hidden="true" />
          {t("General")}
        </button>
        <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("keybindings")}>
          <Keyboard className="h-3 w-3" aria-hidden="true" />
          {t("Keybindings")}
        </button>
      </div>
    </section>
  );
}

/** On-demand control terminal for measured health, enforced policy and release telemetry. */
export function GridDiagnostics({
  entries,
  onOpenTab,
}: {
  readonly entries: ReadonlyArray<MeshEntry>;
  readonly onOpenTab: OpenSettingsTab;
}) {
  const t = useT("grid");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const focusMode = useCockpitStore((state) => state.workspace.focus);
  const release = useReleaseInfo();
  const { serverVersion, build, staged, bundleStale } = release;
  const drainDraining = useCockpitStore(
    (state) => state.serverConfig.config?.drainState?.draining === true,
  );
  const hasEventLoopStall = useCockpitStore(
    (state) => state.serverConfig.config?.lastEventLoopStall != null,
  );
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const readyCount = entries.filter((entry) => entry.health === "ok").length;
  const hasProviderFault = entries.some(
    (entry) => entry.health === "unavailable" || entry.refreshError !== null,
  );
  const issues =
    entries.filter((entry) => entry.health !== "ok" || entry.refreshError !== null).length +
    (connectionState === "connected" ? 0 : 1) +
    Number(refreshError !== null) +
    Number(drainDraining) +
    Number(hasEventLoopStall);
  const connection = CONNECTION_META[connectionState];

  const posture: DiagPosture =
    connection.tone === "fail" || hasProviderFault || refreshError !== null
      ? "fault"
      : issues > 0 || bundleStale || staged
        ? "attention"
        : "nominal";
  const issueTone: Tone = issues === 0 ? "ok" : posture === "fault" ? "fail" : "warn";

  return (
    <details
      className="syn-grid-diagnostics"
      data-grid-diagnostics=""
      data-diag-posture={posture}
      data-focus-mode={focusMode ? "true" : undefined}
    >
      <summary>
        <span className="syn-diag-ident">
          <span className="syn-diag-chevron" aria-hidden="true">
            <ChevronRight className="h-3.5 w-3.5" />
          </span>
          <SquareTerminal className="syn-diag-prompt" size={18} aria-hidden="true" />
          <span className="syn-grid-eyebrow syn-diag-title">{t("Diagnostics")}</span>
          <span
            className="syn-diag-posture-pill"
            data-tone={issueTone}
            data-diagnostics-issues={issues}
          >
            {issues === 0
              ? t("No reported issues")
              : t(issues === 1 ? "{count} issue" : "{count} issues", { count: issues })}
          </span>
        </span>

        <span className="syn-diag-summary-strip" data-diag-summary-telemetry="">
          <span className="syn-diag-summary-cell">
            <ConnectionSignalGlyph state={connectionState} />
            <span>{t(connection.label)}</span>
            <span className="syn-diag-summary-host">{readEndpointHost()}</span>
          </span>
          <span className="syn-diag-summary-cell">
            <ProviderLedArray entries={entries} width={64} height={9} />
            <span className="syn-diag-summary-ratio tabular-nums">
              {readyCount}/{entries.length}
            </span>
          </span>
          {serverVersion !== null || build !== null || bundleStale || staged ? (
            <span className="syn-diag-summary-cell">
              {serverVersion !== null ? <span>v{serverVersion}</span> : null}
              {build !== null ? (
                <span className="text-[var(--ink-muted)]">{build.commitSha.slice(0, 7)}</span>
              ) : null}
              {bundleStale ? <Pill tone="warn">{t("Bundle stale")}</Pill> : null}
              {!bundleStale && staged ? <Pill tone="warn">{t("Update staged")}</Pill> : null}
            </span>
          ) : null}
        </span>
      </summary>

      <div className="syn-grid-diag-body">
        <div className="syn-diag-deck">
          <RuntimeGuard onOpenTab={onOpenTab} />
          <ProviderControls
            entries={entries}
            onOpenTab={onOpenTab}
            refreshError={refreshError}
            onRefreshErrorChange={setRefreshError}
          />
          <ServiceRelease onOpenTab={onOpenTab} release={release} />
        </div>
      </div>
    </details>
  );
}
