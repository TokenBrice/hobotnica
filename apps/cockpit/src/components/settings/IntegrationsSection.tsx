import type {
  WireClaudeVilleFocusResult,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  Bell,
  BellDot,
  BellOff,
  CheckCircle2,
  CircleAlert,
  MonitorDot,
  Radio,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import {
  refreshClaudeVillePortraitStatus,
  useClaudeVillePortraitStatus,
} from "../../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import {
  type SegmentedOption,
  SegmentedControl,
  SettingsGroup,
  SettingsRow,
  SettingsSwitchRow,
  useSettingsPatch,
} from "./shared.tsx";

const CLAUDEVILLE_LOOPBACK_URL = "Loopback default (127.0.0.1:4000)";
const CLAUDEVILLE_PROTOCOL = "hobotnica-telemetry.v1";
const CLAUDEVILLE_HYPRLAND_WMCLASS = "hobotnica-desktop | chrome-127.0.0.1__-Hobotnica";
const CLAUDEVILLE_TOKEN_PATH_HINT = "$HOBOTNICA_HOME/userdata/secrets/claudeville-bridge-token";

type DesktopNotificationMode = "off" | "needs-you" | "all";

const NOTIFICATION_OPTIONS: ReadonlyArray<SegmentedOption<DesktopNotificationMode>> = [
  { id: "off", label: "Off", icon: <BellOff className="h-3.5 w-3.5" aria-hidden="true" /> },
  {
    id: "needs-you",
    label: "Needs you",
    icon: <BellDot className="h-3.5 w-3.5" aria-hidden="true" />,
  },
  { id: "all", label: "All", icon: <Bell className="h-3.5 w-3.5" aria-hidden="true" /> },
];

function countEligibleBridgeSubagents(
  telemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>,
): { readonly eligible: number; readonly total: number } {
  const entries = Object.values(telemetryByKey);
  const eligible = entries.filter((entry) => entry.origin !== "provider_native").length;
  return { eligible, total: entries.length };
}

type BridgeProbeState =
  | { readonly kind: "idle" }
  | { readonly kind: "result"; readonly result: WireClaudeVilleFocusResult }
  | { readonly kind: "error"; readonly message: string };

function BridgeProbeResult({ state }: { readonly state: BridgeProbeState }) {
  if (state.kind === "error") {
    return (
      <p role="alert" className="stg-note" data-tone="fail" data-strong="true">
        <CircleAlert className="h-4 w-4" aria-hidden="true" />
        <span>{state.message}</span>
      </p>
    );
  }
  if (state.kind !== "result") return null;
  const { result } = state;
  if (result.ok && result.status === "focused") {
    return (
      <div role="status" className="stg-note" data-tone="ready">
        <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
        <div>
          <div className="font-medium text-[var(--status-success)]">Connected / Focused</div>
          {result.detail ? <div>{result.detail}</div> : null}
        </div>
      </div>
    );
  }
  if (result.status === "unreachable") {
    return (
      <div role="status" className="stg-note" data-tone="warn">
        <AlertTriangle className="h-4 w-4" aria-hidden="true" />
        <div>
          <div className="font-medium text-[var(--status-needs-you)]">
            Offline / Unreachable: start ClaudeVille on 127.0.0.1:4000
          </div>
          {result.detail ? <div>{result.detail}</div> : null}
        </div>
      </div>
    );
  }
  return (
    <p role="alert" className="stg-note" data-tone="fail" data-strong="true">
      <CircleAlert className="h-4 w-4" aria-hidden="true" />
      <span>Bridge rejected request{result.detail ? `: ${result.detail}` : "."}</span>
    </p>
  );
}

/** General > Integrations: desktop signals and the ClaudeVille loopback bridge. */
export function IntegrationsSection({
  onActionError,
}: {
  readonly onActionError: (message: string | null) => void;
}) {
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const settings = useCockpitStore((state) => state.settings);
  const showClaudeVillePortraits = useCockpitStore(
    (state) => state.uiPrefs.showClaudeVillePortraits !== false,
  );
  const setShowClaudeVillePortraits = useCockpitStore((state) => state.setShowClaudeVillePortraits);
  const focusInClaudeVille = useCockpitStore((state) => state.focusInClaudeVille);
  const portraitStatus = useClaudeVillePortraitStatus(true);
  const { savingField, runPatch } = useSettingsPatch(onActionError);

  const [testing, setTesting] = useState(false);
  const [probeState, setProbeState] = useState<BridgeProbeState>({ kind: "idle" });

  const waylandPresence = settings?.waylandPresence === true;
  const desktopNotifications = settings?.desktopNotifications ?? "off";

  const telemetryCounts = useMemo(
    () => countEligibleBridgeSubagents(subagentTelemetryByKey),
    [subagentTelemetryByKey],
  );

  const handleTestConnection = async () => {
    if (testing) return;
    setTesting(true);
    void refreshClaudeVillePortraitStatus({ force: true });
    try {
      const result = await focusInClaudeVille({});
      setProbeState({ kind: "result", result });
    } catch (error) {
      setProbeState({ kind: "error", message: errorMessageOf(error) });
    } finally {
      setTesting(false);
    }
  };

  const bridgeFacts: ReadonlyArray<{ readonly label: string; readonly value: ReactNode }> = [
    { label: "Loopback URL", value: CLAUDEVILLE_LOOPBACK_URL },
    { label: "Protocol", value: CLAUDEVILLE_PROTOCOL },
    { label: "Hyprland WMClass", value: CLAUDEVILLE_HYPRLAND_WMCLASS },
    { label: "Token path", value: CLAUDEVILLE_TOKEN_PATH_HINT },
    {
      label: "Eligible subagents",
      value: (
        <>
          <span className="tabular-nums font-semibold text-[var(--ink-primary)]">
            {telemetryCounts.eligible}
          </span>
          <span className="text-[var(--ink-muted)]">
            {" "}
            (excludes provider-native, {telemetryCounts.total} total tracked)
          </span>
        </>
      ),
    },
  ];

  const portraitBadge = (
    <span
      role="status"
      data-claudeville-status={portraitStatus.available ? "available" : "unavailable"}
      title={
        portraitStatus.available && portraitStatus.assetVersion
          ? `Portrait asset version: ${portraitStatus.assetVersion}`
          : undefined
      }
      className="stg-stamp"
      data-tone={portraitStatus.available ? "ready" : "muted"}
    >
      <span className="stg-dot" aria-hidden="true" />
      <span>
        {portraitStatus.available
          ? portraitStatus.assetVersion
            ? `Portraits: Available · ${portraitStatus.assetVersion}`
            : "Portraits: Available"
          : "Portraits: Unavailable"}
      </span>
    </span>
  );

  return (
    <div id="settings-integrations" className="stg-stack">
      <SettingsGroup
        id="settings-group-desktop"
        icon={<MonitorDot className="h-4 w-4" />}
        title="Desktop"
        description="Local signals outside the cockpit window."
      >
        <SettingsRow
          label="Desktop notifications"
          description="Send local notify-send alerts when Hobotnica is unfocused. Needs you notifies only on approvals, questions, secrets, and paused tasks; All also notifies when runs or waves finish."
          control={
            <SegmentedControl
              label="Desktop notifications"
              value={desktopNotifications}
              options={NOTIFICATION_OPTIONS}
              disabled={savingField === "desktopNotifications"}
              onSelect={(next) =>
                void runPatch("desktopNotifications", { desktopNotifications: next })
              }
            />
          }
        />
        <SettingsSwitchRow
          id="settings-wayland-presence"
          title="Wayland / Hyprland presence"
          description="Publish local workspace status for Waybar, tray badges, and Hyprland desktop integrations."
          checked={waylandPresence}
          disabled={savingField === "waylandPresence"}
          onToggle={(nextChecked) => {
            void runPatch("waylandPresence", { waylandPresence: nextChecked });
          }}
        />
      </SettingsGroup>

      <SettingsGroup
        id="settings-group-claudeville"
        icon={<Radio className="h-4 w-4" />}
        title="ClaudeVille bridge"
        description="Streams app-owned subagent telemetry to ClaudeVille over loopback only."
        meta={portraitBadge}
      >
        <SettingsSwitchRow
          id="settings-claudeville-portraits"
          title="Show ClaudeVille agent portraits"
          description="Display pixel-art ClaudeVille villager portraits in the navigation rail, fleet, waves, and inspector when ClaudeVille is running on loopback."
          checked={showClaudeVillePortraits}
          onToggle={(nextChecked) => setShowClaudeVillePortraits(nextChecked)}
        />
        <SettingsRow
          label="Connection check"
          description="Ping ClaudeVille on loopback and raise its window if running."
          control={
            <button
              type="button"
              disabled={testing}
              onClick={() => void handleTestConnection()}
              className="stg-btn"
            >
              <Radio className="h-3.5 w-3.5" aria-hidden="true" />
              {testing ? "Testing..." : "Test Connection / Focus ClaudeVille"}
            </button>
          }
          footer={<BridgeProbeResult state={probeState} />}
        />
        <div className="stg-row">
          <div className="stg-row-label">Connection details</div>
          <dl className="stg-facts">
            {bridgeFacts.map((fact) => (
              <div key={fact.label} className="contents">
                <dt>{fact.label}</dt>
                <dd>{fact.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      </SettingsGroup>
    </div>
  );
}
