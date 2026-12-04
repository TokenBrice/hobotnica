import type {
  WireClaudeVilleFocusResult,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { AlertTriangle, CheckCircle2, Radio } from "lucide-react";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import {
  refreshClaudeVillePortraitStatus,
  useClaudeVillePortraitStatus,
} from "../../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { SettingsSwitchRow } from "./shared.tsx";

const CLAUDEVILLE_LOOPBACK_URL = "Loopback default (127.0.0.1:4000)";
const CLAUDEVILLE_PROTOCOL = "hobotnica-telemetry.v1";
const CLAUDEVILLE_HYPRLAND_WMCLASS = "hobotnica-desktop | chrome-127.0.0.1__-Hobotnica";
const CLAUDEVILLE_TOKEN_PATH_HINT = "$HOBOTNICA_HOME/userdata/secrets/claudeville-bridge-token";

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

export function IntegrationsSection({
  focus,
  onActionError,
}: {
  readonly focus: boolean;
  readonly onActionError: (message: string | null) => void;
}) {
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const settings = useCockpitStore((state) => state.settings);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const showClaudeVillePortraits = useCockpitStore(
    (state) => state.uiPrefs.showClaudeVillePortraits !== false,
  );
  const setShowClaudeVillePortraits = useCockpitStore((state) => state.setShowClaudeVillePortraits);
  const focusInClaudeVille = useCockpitStore((state) => state.focusInClaudeVille);
  const portraitStatus = useClaudeVillePortraitStatus(true);

  const [testing, setTesting] = useState(false);
  const [savingSwitch, setSavingSwitch] = useState<string | null>(null);
  const [probeState, setProbeState] = useState<BridgeProbeState>({ kind: "idle" });
  const scrollIntoViewOnMount = useCallback((node: HTMLElement | null) => {
    node?.scrollIntoView?.({ block: "start" });
  }, []);

  const waylandPresence = settings?.waylandPresence === true;
  const desktopNotifications = settings?.desktopNotifications ?? "off";

  const updateIntegrationSetting = async (
    fieldKey: string,
    patch: Parameters<typeof updateSettings>[0]["patch"],
  ) => {
    setSavingSwitch(fieldKey);
    onActionError(null);
    try {
      await updateSettings({ patch });
    } catch (error) {
      onActionError(errorMessageOf(error));
    } finally {
      setSavingSwitch(null);
    }
  };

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

  return (
    <section
      id="settings-integrations"
      ref={focus ? scrollIntoViewOnMount : undefined}
      className="space-y-2.5"
    >
      <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
        Integrations
      </h3>

      <div className="space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="font-medium text-[var(--ink-primary)]">ClaudeVille bridge</div>
            <div className="text-2xs text-[var(--ink-muted)]">
              Streams app-owned subagent telemetry to ClaudeVille over loopback only.
            </div>
          </div>
          <span
            role="status"
            data-claudeville-status={portraitStatus.available ? "available" : "unavailable"}
            title={
              portraitStatus.available && portraitStatus.assetVersion
                ? `Portrait asset version: ${portraitStatus.assetVersion}`
                : undefined
            }
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-2xs font-medium ${
              portraitStatus.available
                ? "bg-[var(--status-success-surface)] text-[var(--status-success)]"
                : "bg-[var(--surface-chip)] text-[var(--ink-muted)]"
            }`}
          >
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{
                backgroundColor: portraitStatus.available
                  ? "var(--status-success)"
                  : "var(--ink-muted)",
              }}
            />
            <span>
              {portraitStatus.available
                ? portraitStatus.assetVersion
                  ? `Portraits: Available · ${portraitStatus.assetVersion}`
                  : "Portraits: Available"
                : "Portraits: Unavailable"}
            </span>
          </span>
        </div>

        <SettingsSwitchRow
          id="settings-claudeville-portraits"
          title="Show ClaudeVille agent portraits"
          description="Display pixel-art ClaudeVille villager portraits in the navigation rail, fleet, waves, and inspector when ClaudeVille is running on loopback."
          checked={showClaudeVillePortraits}
          onToggle={(nextChecked) => setShowClaudeVillePortraits(nextChecked)}
        />

        <SettingsSwitchRow
          id="settings-wayland-presence"
          title="Wayland / Hyprland presence"
          description="Publish local workspace status for Waybar, tray badges, and Hyprland desktop integrations."
          checked={waylandPresence}
          disabled={savingSwitch === "waylandPresence"}
          onToggle={(nextChecked) => {
            void updateIntegrationSetting("waylandPresence", { waylandPresence: nextChecked });
          }}
        />

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
          <div className="min-w-0 flex-1">
            <div className="font-medium text-[var(--ink-primary)]">Desktop notifications</div>
            <div className="text-2xs text-[var(--ink-muted)]">
              Send local notify-send alerts when Hobotnica is unfocused. Needs you notifies only on
              approvals, questions, secrets, and paused tasks; All also notifies when runs or waves
              finish.
            </div>
          </div>
          <div
            role="group"
            aria-label="Desktop notifications"
            className="inline-flex shrink-0 rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5"
          >
            {(
              [
                { id: "off", label: "Off" },
                { id: "needs-you", label: "Needs you" },
                { id: "all", label: "All" },
              ] as const
            ).map((option) => {
              const selected = desktopNotifications === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={selected}
                  disabled={savingSwitch === "desktopNotifications"}
                  onClick={() => {
                    if (!selected) {
                      void updateIntegrationSetting("desktopNotifications", {
                        desktopNotifications: option.id,
                      });
                    }
                  }}
                  className={`cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-2xs font-medium transition-colors disabled:opacity-50 ${
                    selected
                      ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                      : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 border-t border-[var(--hairline-subtle)] pt-3 text-2xs">
          {bridgeFacts.map((fact) => (
            <div key={fact.label} className="contents">
              <dt className="text-[var(--ink-muted)]">{fact.label}</dt>
              <dd className="min-w-0 font-mono break-all text-[var(--ink-secondary)]">
                {fact.value}
              </dd>
            </div>
          ))}
        </dl>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
          <div className="text-2xs text-[var(--ink-muted)]">
            Ping ClaudeVille on loopback and raise its window if running.
          </div>
          <button
            type="button"
            disabled={testing}
            onClick={() => void handleTestConnection()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Radio className="h-3.5 w-3.5" />
            {testing ? "Testing..." : "Test Connection / Focus ClaudeVille"}
          </button>
        </div>

        {probeState.kind === "result" ? (
          probeState.result.ok && probeState.result.status === "focused" ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--status-success)]/35 bg-[var(--status-success-surface)] px-3 py-2 text-2xs text-[var(--status-success)]"
            >
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div>
                <div className="font-medium">Connected / Focused</div>
                {probeState.result.detail ? (
                  <div className="text-2xs text-[var(--ink-secondary)]">
                    {probeState.result.detail}
                  </div>
                ) : null}
              </div>
            </div>
          ) : probeState.result.status === "unreachable" ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--status-needs-you)]/40 bg-[var(--status-needs-you-surface)] px-3 py-2 text-2xs text-[var(--status-needs-you)]"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div>
                <div className="font-medium">
                  Offline / Unreachable: start ClaudeVille on 127.0.0.1:4000
                </div>
                {probeState.result.detail ? (
                  <div className="text-2xs text-[var(--ink-secondary)]">
                    {probeState.result.detail}
                  </div>
                ) : null}
              </div>
            </div>
          ) : (
            <div
              role="alert"
              className="rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-2 text-2xs text-[var(--status-failed)]"
            >
              Bridge rejected request
              {probeState.result.detail ? `: ${probeState.result.detail}` : "."}
            </div>
          )
        ) : null}

        {probeState.kind === "error" ? (
          <div
            role="alert"
            className="rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-2 text-2xs text-[var(--status-failed)]"
          >
            {probeState.message}
          </div>
        ) : null}
      </div>
    </section>
  );
}
