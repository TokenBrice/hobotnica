import {
  Keyboard,
  KeyRound,
  Lock,
  Radio,
  RefreshCw,
  Server,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { type SettingsModalTab, useCockpitStore } from "../../state/cockpitStore.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import type { CockpitRpcConnectionState } from "../../wire/rpcClient.ts";
import { FAILOVER_MODE_LABEL, type MeshEntry, Pill, type Tone } from "./NeuralGridParts.tsx";

type OpenSettingsTab = (tab: SettingsModalTab) => void;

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

function GuardRow({
  label,
  icon,
  children,
  detail,
}: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly children: ReactNode;
  readonly detail?: ReactNode;
}) {
  return (
    <div className="syn-guard-row" data-guard-row={label}>
      <dt className="syn-guard-label flex items-center gap-1.5">
        {icon}
        {label}
      </dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-[var(--ink-primary)]">
        {children}
      </dd>
      {detail !== undefined ? <dd className="text-2xs text-[var(--ink-muted)]">{detail}</dd> : null}
    </div>
  );
}

function readEndpointHost(): string {
  const host = globalThis.window?.location?.host;
  return host !== undefined && host.length > 0 ? host : FALLBACK_ENDPOINT;
}

function ProviderControls({
  entries,
  onOpenTab,
}: {
  readonly entries: ReadonlyArray<MeshEntry>;
  readonly onOpenTab: OpenSettingsTab;
}) {
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const failoverMode = useCockpitStore((state) => state.settings?.quotaFailoverMode ?? "manual");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const readyCount = entries.filter((entry) => entry.health === "ok").length;
  const refreshErrorCount = entries.filter((entry) => entry.refreshError !== null).length;

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      await refreshProviders({ fresh: true, refreshModels: true });
    } catch (error) {
      setRefreshError(errorMessageOf(error));
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <section className="syn-grid-diag-block" aria-label="Provider health" data-provider-health="">
      <h3 className="syn-grid-eyebrow">Providers</h3>
      <p className="tabular-nums text-xs text-[var(--ink-secondary)]">
        {readyCount}/{entries.length} ready · {FAILOVER_MODE_LABEL[failoverMode]}
        {refreshErrorCount > 0
          ? ` · ${refreshErrorCount} model ${refreshErrorCount === 1 ? "refresh" : "refreshes"} failed`
          : ""}
      </p>
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          className="syn-grid-btn"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
        >
          <RefreshCw className="h-3 w-3" aria-hidden="true" />
          {refreshing ? "Refreshing..." : "Refresh All"}
        </button>
        <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("providers")}>
          <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
          Configure Providers
        </button>
      </div>
      {refreshError !== null ? (
        <div role="alert" className="text-2xs text-[var(--status-failed)]">
          {refreshError}
        </div>
      ) : null}
    </section>
  );
}

function RuntimeGuard({ onOpenTab }: { readonly onOpenTab: OpenSettingsTab }) {
  const connectionState = useCockpitStore((state) => state.connectionState);
  const authPolicy = useCockpitStore((state) => state.serverConfig.config?.auth.policy ?? null);
  const hasConfig = useCockpitStore((state) => state.serverConfig.config !== null);
  const waylandPresence = useCockpitStore(
    (state) => (state.settings ?? state.serverConfig.config?.settings)?.waylandPresence === true,
  );
  const bridgeSeats = useCockpitStore(
    (state) =>
      Object.values(state.subagentTelemetryByKey).filter((entry) => entry.origin === "app_owned")
        .length,
  );
  const connection = CONNECTION_META[connectionState];
  const iconClass = "h-3 w-3";

  return (
    <section className="syn-grid-diag-block" aria-label="Local runtime guard">
      <h3 className="syn-grid-eyebrow">LOCAL RUNTIME GUARD</h3>
      <dl>
        <GuardRow
          label="ENDPOINT"
          icon={<Server className={iconClass} aria-hidden="true" />}
          detail={authPolicy !== null ? `Auth policy · ${authPolicy}` : "Auth policy pending"}
        >
          <span
            className="syn-guard-dot"
            data-tone={connection.tone}
            data-connection-state={connectionState}
            aria-hidden="true"
          />
          <span className="truncate font-mono">{readEndpointHost()}</span>
          <Pill tone={connection.tone}>{connection.label}</Pill>
        </GuardRow>
        <GuardRow
          label="OUTBOUND POLICY"
          icon={<ShieldCheck className={iconClass} aria-hidden="true" />}
          detail="Enforced by source tests at build time. This view does not measure traffic."
        >
          <span className="text-[var(--ink-secondary)]" data-outbound-policy="">
            Policy · no telemetry or update calls
          </span>
        </GuardRow>
        <GuardRow
          label="STATE ISOLATION"
          icon={<Lock className={iconClass} aria-hidden="true" />}
          detail="The server, launcher and installer refuse paths inside ~/.t3."
        >
          <span className="text-[var(--ink-secondary)]">Policy · separate from stock ~/.t3</span>
        </GuardRow>
        <GuardRow label="MCP AUTH" icon={<KeyRound className={iconClass} aria-hidden="true" />}>
          <span className="text-[var(--ink-secondary)]">
            Policy · per-thread bearer, subagent ceiling
          </span>
        </GuardRow>
        <GuardRow
          label="CLAUDEVILLE BRIDGE"
          icon={<Radio className={iconClass} aria-hidden="true" />}
          detail={`${bridgeSeats} app-owned ${bridgeSeats === 1 ? "seat" : "seats"} eligible to stream`}
        >
          <span
            className="syn-guard-dot"
            data-tone={!hasConfig ? "neutral" : waylandPresence ? "ok" : "warn"}
            aria-hidden="true"
          />
          <span className="text-[var(--ink-secondary)]" data-bridge-status="">
            {!hasConfig
              ? "Awaiting server config"
              : `Loopback relay · Wayland presence ${waylandPresence ? "on" : "off"}`}
          </span>
          <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("bridge")}>
            Bridge
          </button>
        </GuardRow>
      </dl>
    </section>
  );
}

function ServiceRelease({ onOpenTab }: { readonly onOpenTab: OpenSettingsTab }) {
  const bundleBuildInfo = useCockpitStore((state) => state.bundleBuildInfo);
  const reloadUi = useCockpitStore((state) => state.reloadUi);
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

  return (
    <section className="syn-grid-diag-block" aria-label="Service release" data-service-release="">
      <h3 className="syn-grid-eyebrow">Service release</h3>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-sm font-semibold text-[var(--ink-primary)]">
          {serverVersion !== null ? `v${serverVersion}` : "Version pending"}
        </span>
        {staged ? <Pill tone="warn">Update staged</Pill> : null}
        {bundleStale ? (
          <button
            type="button"
            className="syn-grid-pill syn-grid-pill-action"
            data-tone="warn"
            data-reload-bundle=""
            title="A newer cockpit bundle is live on the server"
            onClick={() => reloadUi()}
          >
            <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />
            Reload for new bundle
          </button>
        ) : null}
      </div>
      <div className="truncate font-mono text-2xs text-[var(--ink-muted)]">
        {build !== null
          ? `${build.commitSha.slice(0, 7)} · ${build.artifactId}`
          : "Build info not reported yet"}
      </div>
      <div className="text-2xs text-[var(--ink-muted)]">
        {build === null
          ? ""
          : build.serviceManaged
            ? "systemd --user service"
            : "Manual or dev run"}
      </div>
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("general")}>
          <Settings2 className="h-3 w-3" aria-hidden="true" />
          General
        </button>
        <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("keybindings")}>
          <Keyboard className="h-3 w-3" aria-hidden="true" />
          Keybindings
        </button>
      </div>
    </section>
  );
}

/** On-demand health, policy and release facts; collapsed so live load keeps the space. */
export function GridDiagnostics({
  entries,
  onOpenTab,
}: {
  readonly entries: ReadonlyArray<MeshEntry>;
  readonly onOpenTab: OpenSettingsTab;
}) {
  const connectionState = useCockpitStore((state) => state.connectionState);
  const issues =
    entries.filter((entry) => entry.health !== "ok" || entry.refreshError !== null).length +
    (connectionState === "connected" ? 0 : 1);
  return (
    <details className="syn-grid-diagnostics" data-grid-diagnostics="">
      <summary>
        <span className="syn-grid-eyebrow">Diagnostics</span>
        <span className="text-2xs text-[var(--ink-muted)]" data-diagnostics-issues={issues}>
          {issues === 0 ? "No reported issues" : `${issues} ${issues === 1 ? "issue" : "issues"}`}
        </span>
      </summary>
      <div className="syn-grid-diag-body">
        <ProviderControls entries={entries} onOpenTab={onOpenTab} />
        <RuntimeGuard onOpenTab={onOpenTab} />
        <ServiceRelease onOpenTab={onOpenTab} />
      </div>
    </details>
  );
}
