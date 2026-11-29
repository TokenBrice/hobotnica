import { useEffect, useRef, useState } from "react";

import {
  buildClaudeVillePortraitUrl,
  notifyClaudeVillePortraitLoadError,
  useClaudeVillePortraitStatus,
} from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { ProviderIcon } from "./ProviderIcons.tsx";

const HIGH_PRIORITY_STATUS_COLORS = new Set([
  "var(--status-needs-you)",
  "var(--status-input)",
  "var(--status-failed)",
]);

export interface AgentPortraitProps {
  readonly provider: string | null | undefined;
  readonly providerName?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly nativeSessionId?: string | null | undefined;
  readonly subagentId?: string | null | undefined;
  readonly size?: number | undefined;
  readonly fallbackIconSize?: number | undefined;
  readonly dimmed?: boolean | undefined;
  readonly framed?: boolean | undefined;
  readonly statusDotColorVar?: string | null | undefined;
  readonly statusActive?: boolean | undefined;
  readonly statusRingClass?: string | undefined;
  readonly className?: string | undefined;
  readonly onPortraitReadyChange?: ((ready: boolean) => void) | undefined;
}

export function AgentPortrait({
  provider,
  providerName,
  model,
  effort,
  threadId,
  nativeSessionId,
  subagentId,
  size = 24,
  fallbackIconSize,
  dimmed = false,
  framed = true,
  statusDotColorVar,
  statusActive,
  statusRingClass,
  className,
  onPortraitReadyChange,
}: AgentPortraitProps) {
  const showClaudeVillePortraits = useCockpitStore(
    (state) => state.uiPrefs.showClaudeVillePortraits !== false,
  );
  const portraitStatus = useClaudeVillePortraitStatus(showClaudeVillePortraits);

  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);

  const requestSize: 32 | 64 = size > 32 ? 64 : 32;
  const innerSize = framed ? Math.max(1, size - 2) : size;
  const usePixelatedRendering =
    innerSize >= requestSize ? innerSize % requestSize === 0 : requestSize % innerSize === 0;

  const candidateUrl =
    showClaudeVillePortraits && portraitStatus.available && portraitStatus.checked
      ? buildClaudeVillePortraitUrl({
          provider,
          model,
          effort,
          threadId,
          nativeSessionId,
          subagentId,
          size: requestSize,
          assetVersion: portraitStatus.assetVersion,
        })
      : null;
  const candidateKey =
    candidateUrl !== null ? `${candidateUrl}#${portraitStatus.statusEpoch}` : null;

  const isFailed = candidateKey !== null && failedKey === candidateKey;
  const isReady = candidateUrl !== null && loadedUrl === candidateUrl && !isFailed;
  const needsPreload = candidateUrl !== null && !isReady && !isFailed;

  const lastReportedReadyRef = useRef<boolean | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- notifies parent callback when portrait readiness transitions between fallback and loaded image
  useEffect(() => {
    if (lastReportedReadyRef.current === isReady) return;
    lastReportedReadyRef.current = isReady;
    onPortraitReadyChange?.(isReady);
  }, [isReady, onPortraitReadyChange]);

  const resolvedFallbackIconSize = fallbackIconSize ?? Math.max(10, Math.round(size * 0.6));
  const resolvedStatusColor = statusDotColorVar
    ? statusDotColorVar.startsWith("--")
      ? `var(${statusDotColorVar})`
      : statusDotColorVar
    : null;
  const isHighPriorityStatus =
    resolvedStatusColor !== null && HIGH_PRIORITY_STATUS_COLORS.has(resolvedStatusColor);

  const containerClasses = [
    "relative inline-flex shrink-0 items-center justify-center",
    framed
      ? "rounded-[var(--radius-chip)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)]"
      : "",
    dimmed ? "opacity-65" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span
      aria-hidden="true"
      data-agent-portrait={isReady ? "ready" : "fallback"}
      className={containerClasses}
      style={{ width: size, height: size }}
    >
      {isReady && candidateUrl !== null ? (
        <img
          src={candidateUrl}
          alt=""
          style={{ imageRendering: usePixelatedRendering ? "pixelated" : "auto" }}
          className="h-full w-full object-contain"
          onError={() => {
            setFailedKey(candidateKey);
            setLoadedUrl((prev) => (prev === candidateUrl ? null : prev));
            notifyClaudeVillePortraitLoadError();
          }}
        />
      ) : (
        <ProviderIcon
          provider={provider}
          providerName={providerName}
          size={resolvedFallbackIconSize}
          colored
        />
      )}
      {needsPreload && candidateUrl !== null ? (
        <img
          key={candidateKey}
          src={candidateUrl}
          alt=""
          className="hidden"
          onLoad={() => {
            setLoadedUrl(candidateUrl);
            setFailedKey((prev) => (prev === candidateKey ? null : prev));
          }}
          onError={() => {
            setFailedKey(candidateKey);
            setLoadedUrl((prev) => (prev === candidateUrl ? null : prev));
            notifyClaudeVillePortraitLoadError();
          }}
        />
      ) : null}
      {resolvedStatusColor !== null ? (
        <span
          data-agent-portrait-status="true"
          data-status-active={statusActive ? "true" : "false"}
          className={`pointer-events-none absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ${
            statusRingClass ?? "ring-[var(--surface-panel)]"
          }`}
          style={{
            backgroundColor: resolvedStatusColor,
            opacity: statusActive === false && !isHighPriorityStatus ? 0.7 : 1,
          }}
        />
      ) : null}
    </span>
  );
}
