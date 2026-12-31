import { sanitizeProjectSlug } from "@hobotnica/shared/path";
import { useEffect, useState, type CSSProperties } from "react";

import {
  buildClaudeVillePortraitUrl,
  isClaudeVilleChiefOfStaffScope,
  isClaudeVillePortraitMood,
  notifyClaudeVillePortraitLoadError,
  useClaudeVillePortraitStatus,
  type ClaudeVilleChiefOfStaffScope,
  type ClaudeVillePortraitMood,
} from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { resolveProviderVisualMeta } from "../state/providerOptions.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-workspace.css";
import { ProviderIcon } from "./ProviderIcons.tsx";
import { ProviderSpeciesAura } from "./ProviderSpeciesAura.tsx";

export const PORTRAIT_MOOD_DWELL_MS = 1_500;

const HIGH_PRIORITY_STATUS_COLORS = new Set([
  "var(--status-needs-you)",
  "var(--status-input)",
  "var(--status-failed)",
]);

const HAZARD_STATUS_COLORS = new Set(["var(--status-needs-you)", "var(--status-input)"]);

/** Reticle LED shape: hazard and fault outrank the active/idle split. */
type PortraitLedState = "hazard" | "fault" | "active" | "idle";

function resolvePortraitLedState(
  statusColor: string,
  statusActive: boolean | undefined,
): PortraitLedState {
  if (HAZARD_STATUS_COLORS.has(statusColor)) return "hazard";
  if (statusColor === "var(--status-failed)") return "fault";
  return statusActive ? "active" : "idle";
}

export interface AgentPortraitProps {
  readonly provider: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
  readonly chiefOfStaffScope?: ClaudeVilleChiefOfStaffScope | null | undefined;
  readonly project?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly nativeSessionId?: string | null | undefined;
  readonly identityRevision?: string | null | undefined;
  readonly subagentId?: string | null | undefined;
  readonly mood?: ClaudeVillePortraitMood | null | undefined;
  readonly size?: number | undefined;
  readonly fallbackIconSize?: number | undefined;
  readonly dimmed?: boolean | undefined;
  readonly framed?: boolean | undefined;
  readonly statusDotColorVar?: string | null | undefined;
  readonly statusActive?: boolean | undefined;
  readonly statusRingClass?: string | undefined;
  readonly className?: string | undefined;
}

export function AgentPortrait({
  provider,
  model,
  effort,
  chiefOfStaffScope,
  project,
  threadId,
  nativeSessionId,
  identityRevision,
  subagentId,
  mood,
  size = 24,
  fallbackIconSize,
  dimmed = false,
  framed = true,
  statusDotColorVar,
  statusActive,
  statusRingClass,
  className,
}: AgentPortraitProps) {
  const showClaudeVillePortraits = useCockpitStore(
    (state) => state.uiPrefs.showClaudeVillePortraits !== false,
  );
  const portraitStatus = useClaudeVillePortraitStatus(showClaudeVillePortraits);

  const requestSize: 32 | 64 = size > 32 ? 64 : 32;
  const innerSize = framed ? Math.max(1, size - 2) : size;
  const usePixelatedRendering =
    innerSize >= requestSize ? innerSize % requestSize === 0 : requestSize % innerSize === 0;

  const normalizedMood = isClaudeVillePortraitMood(mood) ? mood : undefined;
  const normalizedChiefOfStaffScope = isClaudeVilleChiefOfStaffScope(chiefOfStaffScope)
    ? chiefOfStaffScope
    : undefined;
  const normalizedProject = sanitizeProjectSlug(project);
  const identityKey = `${provider ?? ""}\u0000${model ?? ""}\u0000${effort ?? ""}\u0000${normalizedChiefOfStaffScope ?? ""}\u0000${normalizedProject ?? ""}\u0000${threadId ?? ""}\u0000${nativeSessionId ?? ""}\u0000${subagentId ?? ""}\u0000${requestSize}`;

  const [settledMoodState, setSettledMoodState] = useState<{
    readonly identityKey: string;
    readonly mood: ClaudeVillePortraitMood | undefined;
  }>(() => ({ identityKey, mood: normalizedMood }));
  const [displayedPortrait, setDisplayedPortrait] = useState<{
    readonly identityKey: string;
    readonly url: string;
  } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);

  const effectiveSettledMood =
    settledMoodState.identityKey === identityKey ? settledMoodState.mood : normalizedMood;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- applies 1500 ms dwell before requesting a new mood portrait so transient mood flips never churn requests
  useEffect(() => {
    if (settledMoodState.identityKey !== identityKey) {
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (!cancelled) {
          setSettledMoodState({ identityKey, mood: normalizedMood });
        }
      });
      return () => {
        cancelled = true;
      };
    }
    if (settledMoodState.mood === normalizedMood) return;
    const timer = setTimeout(() => {
      setSettledMoodState({ identityKey, mood: normalizedMood });
    }, PORTRAIT_MOOD_DWELL_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [identityKey, normalizedMood, settledMoodState.identityKey, settledMoodState.mood]);

  const portraitsActive =
    showClaudeVillePortraits && portraitStatus.available && portraitStatus.checked;
  const candidateUrl = portraitsActive
    ? buildClaudeVillePortraitUrl({
        provider,
        model,
        effort,
        chiefOfStaffScope: normalizedChiefOfStaffScope,
        project: normalizedProject,
        threadId,
        nativeSessionId,
        subagentId,
        mood: effectiveSettledMood,
        size: requestSize,
        assetVersion: portraitStatus.assetVersion,
        revision: identityRevision,
      })
    : null;
  const candidateKey =
    candidateUrl !== null ? `${candidateUrl}#${portraitStatus.statusEpoch}` : null;

  // Keep the last loaded portrait visible for this identity during mood or assetVersion preloads.
  const visibleUrl =
    portraitsActive && displayedPortrait !== null && displayedPortrait.identityKey === identityKey
      ? displayedPortrait.url
      : null;
  const isCandidateFailed = candidateKey !== null && failedKey === candidateKey;
  const isReady = visibleUrl !== null;
  const needsPreload = candidateUrl !== null && candidateUrl !== visibleUrl && !isCandidateFailed;

  const resolvedFallbackIconSize = fallbackIconSize ?? Math.max(10, Math.round(size * 0.6));
  const resolvedStatusColor = statusDotColorVar
    ? statusDotColorVar.startsWith("--")
      ? `var(${statusDotColorVar})`
      : statusDotColorVar
    : null;
  const isHighPriorityStatus =
    resolvedStatusColor !== null && HIGH_PRIORITY_STATUS_COLORS.has(resolvedStatusColor);

  const containerClasses = [
    "hud-portrait relative inline-flex shrink-0 items-center justify-center",
    dimmed ? "opacity-65" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  const portraitStyle = {
    width: size,
    height: size,
    "--hud-portrait-c": resolveProviderVisualMeta(provider).colorVar,
  } as CSSProperties;

  return (
    <span
      aria-hidden="true"
      data-agent-portrait={isReady ? "ready" : "fallback"}
      data-framed={framed ? "true" : undefined}
      className={containerClasses}
      style={portraitStyle}
    >
      {visibleUrl !== null ? (
        <img
          src={visibleUrl}
          alt=""
          style={{ imageRendering: usePixelatedRendering ? "pixelated" : "auto" }}
          className="h-full w-full object-contain"
          onError={() => {
            setFailedKey(`${visibleUrl}#${portraitStatus.statusEpoch}`);
            setDisplayedPortrait((prev) => (prev?.url === visibleUrl ? null : prev));
            notifyClaudeVillePortraitLoadError();
          }}
        />
      ) : (
        <>
          <ProviderSpeciesAura provider={provider} effort={effort} size={size} framed={framed} />
          <ProviderIcon
            provider={provider}
            size={resolvedFallbackIconSize}
            colored
            className="relative"
          />
        </>
      )}
      {needsPreload && candidateUrl !== null ? (
        <img
          key={candidateKey}
          src={candidateUrl}
          alt=""
          className="hidden"
          onLoad={() => {
            setDisplayedPortrait({ identityKey, url: candidateUrl });
            setFailedKey((prev) => (prev === candidateKey ? null : prev));
          }}
          onError={() => {
            setFailedKey(candidateKey);
            // Keep any previously loaded portrait for this identity visible instead of flashing fallback.
            setDisplayedPortrait((prev) => (prev?.url === candidateUrl ? null : prev));
            notifyClaudeVillePortraitLoadError();
          }}
        />
      ) : null}
      {resolvedStatusColor !== null ? (
        <span
          data-agent-portrait-status="true"
          data-status-active={statusActive ? "true" : "false"}
          data-led={resolvePortraitLedState(resolvedStatusColor, statusActive)}
          className={`hud-portrait-led ring-2 ${statusRingClass ?? "ring-[var(--surface-panel)]"}`}
          style={{
            backgroundColor: resolvedStatusColor,
            color: resolvedStatusColor,
            opacity: statusActive === false && !isHighPriorityStatus ? 0.7 : 1,
          }}
        />
      ) : null}
    </span>
  );
}
