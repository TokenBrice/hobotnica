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
  SquareTerminal,
  Timer,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { useT } from "../../i18n/index.ts";
import { type SettingsModalTab, useCockpitStore } from "../../state/cockpitStore.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import type { CockpitRpcConnectionState } from "../../wire/rpcClient.ts";
import { requestGridSettings, requestProviderSettings } from "../providerSettingsTarget.ts";
import { HEALTH_PILL, type MeshEntry, Pill, type Tone } from "./NeuralGridParts.tsx";
import { operationalDetailOf, operationalToneOf } from "./providerCapacity.ts";
import { ReleaseStack } from "./ReleaseStack.tsx";

type OpenSettingsTab = (tab: SettingsModalTab) => void;
type RowKind = "measured" | "policy";
type DiagPosture = "nominal" | "attention" | "fault";

interface ProviderRuntimeRow {
  readonly entry: MeshEntry;
  readonly operationalTone: Tone;
}

const FALLBACK_ENDPOINT = "127.0.0.1:3873";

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

function ProviderRatio({ ready, total }: { readonly ready: number; readonly total: number }) {
  const t = useT("grid");
  return (
    <span
      className="syn-diag-ratio tabular-nums"
      role="img"
      aria-label={t("{ready} of {total} providers ready", { ready, total })}
    >
      <span>{ready}</span>
      <span className="syn-diag-divider">/</span>
      <span>{total}</span>
    </span>
  );
}

/** Crisp inline SVG LED strip: one hardware cell per real provider entry reflecting runtime health only. */
function ProviderLedArray({
  rows,
  width = 64,
  height = 9,
}: {
  readonly rows: ReadonlyArray<ProviderRuntimeRow>;
  readonly width?: number;
  readonly height?: number;
}) {
  const count = rows.length > 0 ? rows.length : 3;
  const gap = 2;
  const cellWidth = Math.max(3, Math.floor((width - gap * (count - 1)) / count));
  const totalWidth = cellWidth * count + gap * (count - 1);

  return (
    <svg
      className="syn-diag-led-svg"
      width={totalWidth}
      height={height}
      viewBox={`0 0 ${totalWidth} ${height}`}
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-provider-led-array=""
    >
      {rows.length === 0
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
        : rows.map(({ entry, operationalTone }, index) => (
            <rect
              key={entry.provider.instanceId}
              data-led-provider={entry.provider.instanceId}
              data-led-tone={operationalTone}
              x={index * (cellWidth + gap)}
              y={0}
              width={cellWidth}
              height={height}
              fill={ledColor(operationalTone)}
              fillOpacity={operationalTone === "ok" ? 0.92 : 1}
            />
          ))}
    </svg>
  );
}

/** Compact 22px dual-layer chip glyph for the synced Service Release strip. */
function ReleaseMiniMark({ drift }: { readonly drift: boolean }) {
  return (
    <svg
      className="syn-diag-release-mark"
      width={22}
      height={22}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M12 13.5 3.5 9.25 12 5l8.5 4.25L12 13.5Z"
        stroke={drift ? "var(--status-needs-you)" : "var(--syn-cyan)"}
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M3.5 14.5 12 18.75l8.5-4.25"
        stroke="var(--accent-brand)"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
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
  rows,
  onOpenTab,
  refreshError,
  onRefreshErrorChange,
}: {
  readonly rows: ReadonlyArray<ProviderRuntimeRow>;
  readonly onOpenTab: OpenSettingsTab;
  readonly refreshError: string | null;
  readonly onRefreshErrorChange: (error: string | null) => void;
}) {
  const t = useT("grid");
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const [refreshing, setRefreshing] = useState(false);

  const refreshErrorCount = rows.filter(({ entry }) => entry.refreshError !== null).length;

  const driverCounts = new Map<string, number>();
  for (const { entry } of rows) {
    const driverKey = entry.provider.driver.toLowerCase();
    driverCounts.set(driverKey, (driverCounts.get(driverKey) ?? 0) + 1);
  }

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
          <h3 className="syn-grid-eyebrow">{t("Provider runtimes")}</h3>
        </span>
      </div>

      {refreshErrorCount > 0 ? (
        <p className="syn-diag-provider-summary tabular-nums">
          {t(
            refreshErrorCount === 1
              ? "{count} model refresh failed"
              : "{count} model refreshes failed",
            { count: refreshErrorCount },
          )}
        </p>
      ) : null}

      {rows.length === 0 ? (
        <p className="syn-diag-empty">{t("No providers reported yet")}</p>
      ) : (
        <ul className="syn-diag-provider-list" data-diag-provider-list="">
          {rows.map(({ entry, operationalTone }) => {
            const instanceId = entry.provider.instanceId;
            const displayName = entry.provider.displayName;
            const name =
              displayName !== undefined && displayName.length > 0 ? displayName : instanceId;
            const sharedDriver = (driverCounts.get(entry.provider.driver.toLowerCase()) ?? 0) > 1;
            const accessibleName =
              sharedDriver && name.toLowerCase() !== instanceId.toLowerCase()
                ? `${name} (${instanceId})`
                : name;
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
            const operationalDetail = operationalDetailOf(entry, t);
            const hasFault = operationalTone !== "ok";

            return (
              <li
                key={instanceId}
                className="syn-diag-provider-row"
                data-diag-provider={instanceId}
                data-tone={operationalTone}
                data-operational-tone={operationalTone}
              >
                <div className="syn-diag-provider-line">
                  <span className="syn-diag-provider-ident">
                    <span
                      className="syn-guard-dot"
                      data-tone={operationalTone}
                      aria-hidden="true"
                    />
                    <span className="syn-diag-provider-name">{name}</span>
                    {sharedDriver ? (
                      <span
                        className="syn-diag-provider-id"
                        data-diag-instance-id={instanceId}
                        title={instanceId}
                      >
                        {instanceId}
                      </span>
                    ) : null}
                    {version !== null ? (
                      <span className="syn-diag-provider-ver" title={version}>
                        {version}
                      </span>
                    ) : null}
                  </span>
                  <span className="syn-diag-provider-end">
                    <Pill tone={statusPill.tone}>{t(statusPill.label)}</Pill>
                    <button
                      type="button"
                      className="syn-diag-nav-btn"
                      data-diag-nav="connections"
                      data-diag-nav-instance={instanceId}
                      data-primary-step={hasFault ? "true" : undefined}
                      data-tone={hasFault ? operationalTone : undefined}
                      aria-label={t("Open {name} in Connections", { name: accessibleName })}
                      onClick={(event) =>
                        requestProviderSettings(
                          instanceId,
                          "connections",
                          event.currentTarget,
                          onOpenTab,
                        )
                      }
                    >
                      {t("Connection")}
                    </button>
                  </span>
                </div>

                {operationalDetail !== null ? (
                  <p
                    className="syn-diag-provider-detail"
                    data-tone={entry.health === "auth" ? "warn" : "fail"}
                  >
                    {operationalDetail}
                  </p>
                ) : null}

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
        <button
          type="button"
          className="syn-grid-btn"
          onClick={(event) => requestGridSettings("providers", event.currentTarget, onOpenTab)}
        >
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
  const bridgeTone: Tone = !hasConfig ? "neutral" : waylandPresence ? "ok" : "neutral";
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
              onClick={(event) => requestGridSettings("bridge", event.currentTarget, onOpenTab)}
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
      </dl>

      <details className="syn-diag-policies" data-diag-policies="">
        <summary className="syn-diag-policies-summary">
          <span className="syn-diag-policies-lead">
            <span className="syn-diag-policy-mark" aria-hidden="true" />
            <span className="syn-diag-policies-title">{t("Enforced policies")}</span>
            <span className="syn-diag-policies-brief">
              {t("No telemetry · ~/.t3 isolated · Per-thread MCP auth")}
            </span>
          </span>
          <span className="syn-diag-policies-toggle">
            {t("Details")}
            <ChevronRight className="syn-diag-policies-chevron h-3 w-3" aria-hidden="true" />
          </span>
        </summary>
        <dl className="syn-diag-console syn-diag-policies-list">
          <GuardRow
            rowKey="OUTBOUND POLICY"
            label={t("OUTBOUND POLICY")}
            kind="policy"
            firstInGroup
            icon={<ShieldCheck className={iconClass} aria-hidden="true" />}
            detail={t(
              "Enforced by source tests at build time. This view does not measure traffic.",
            )}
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
      </details>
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
  const showVisualDrift = bundleStale || staged;

  return (
    <section
      className="syn-grid-diag-block syn-diag-bay-release"
      aria-label={t("Service release")}
      data-service-release=""
      data-release-state={releaseState}
    >
      <div className="syn-diag-release-strip">
        <div className="syn-diag-release-main">
          <ReleaseMiniMark drift={showVisualDrift} />
          <div className="syn-diag-release-info">
            <div className="syn-diag-release-top">
              <h3 className="syn-grid-eyebrow">{t("Service release")}</h3>
              <span className="syn-diag-version tabular-nums">
                {serverVersion !== null ? `v${serverVersion}` : t("Version pending")}
              </span>
              {releaseState === "synced" ? <Pill tone="ok">{t("Synced")}</Pill> : null}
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
              {build !== null ? (
                <Pill tone={build.serviceManaged ? "cyan" : "neutral"}>
                  {build.serviceManaged ? t("systemd --user service") : t("Manual or dev run")}
                </Pill>
              ) : null}
            </div>
            <div className="syn-diag-build-meta">
              {bundleStale && bundleBuildInfo !== null && liveBuildInfo !== null ? (
                <span className="syn-diag-build-delta">
                  {t("Bundle {bundle} → Server {live}", {
                    bundle: bundleBuildInfo.commitSha.slice(0, 7),
                    live: liveBuildInfo.commitSha.slice(0, 7),
                  })}
                </span>
              ) : releaseState === "synced" &&
                bundleBuildInfo !== null &&
                liveBuildInfo !== null ? (
                <span className="syn-diag-build-sha">
                  {t("Cockpit {bundle} = Server {live}", {
                    bundle: bundleBuildInfo.commitSha.slice(0, 7),
                    live: liveBuildInfo.commitSha.slice(0, 7),
                  })}
                </span>
              ) : (
                <span className="syn-diag-build-sha">
                  {build !== null
                    ? `${build.commitSha.slice(0, 7)} · ${build.artifactId}`
                    : t("Build info not reported yet")}
                </span>
              )}
              {staged && liveBuildInfo?.stagedCommitSha !== undefined ? (
                <span className="syn-diag-build-delta">
                  {t("Staged {sha}", { sha: liveBuildInfo.stagedCommitSha.slice(0, 7) })}
                </span>
              ) : null}
              {observability !== null ? (
                <span>
                  {observability.localTracingEnabled
                    ? t("Local tracing on")
                    : t("Local tracing off")}
                  {otlpActive ? ` · ${t("OTLP active")}` : ""}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        <div className="syn-diag-actions">
          <button
            type="button"
            className="syn-grid-btn"
            onClick={(event) => requestGridSettings("general", event.currentTarget, onOpenTab)}
          >
            <Settings2 className="h-3 w-3" aria-hidden="true" />
            {t("General")}
          </button>
          <button
            type="button"
            className="syn-grid-btn"
            onClick={(event) => requestGridSettings("keybindings", event.currentTarget, onOpenTab)}
          >
            <Keyboard className="h-3 w-3" aria-hidden="true" />
            {t("Keybindings")}
          </button>
        </div>
      </div>

      {showVisualDrift ? (
        <ReleaseStack bundle={bundleBuildInfo?.commitSha} server={liveBuildInfo?.commitSha} />
      ) : null}
    </section>
  );
}

/** On-demand control terminal for measured runtime health, enforced policy and release telemetry. */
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

  const rows: ReadonlyArray<ProviderRuntimeRow> = entries.map((entry) => ({
    entry,
    operationalTone: operationalToneOf(entry.health, entry.refreshError),
  }));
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
            <ProviderLedArray rows={rows} width={64} height={9} />
            <ProviderRatio ready={readyCount} total={entries.length} />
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
            rows={rows}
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
