import { Mic, Square, X } from "lucide-react";
import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { useSharedClock } from "../state/sharedClock.ts";
import {
  cancelRecording,
  dismissError,
  getVoiceLevelSnapshot,
  startFromPane,
  skipCleanup,
  stopRecording,
  subscribeVoiceLevels,
  useVoiceSession,
} from "../state/voiceSession.ts";

// Speech RMS never nears full scale, so clipping shows only in the sample peak.
const CLIPPING_PEAK = 0.98;

function VoiceLevelMeter() {
  const { levels, peaks, next } = useSyncExternalStore(subscribeVoiceLevels, getVoiceLevelSnapshot);
  return (
    <svg aria-hidden="true" width="72" height="18" viewBox="0 0 72 18" shapeRendering="crispEdges">
      {Array.from({ length: 24 }, (_, i) => {
        const index = (next + levels.length - 24 + i) % levels.length;
        const height = 2 + Math.round(Math.sqrt(levels[index]!) * 8) * 2;
        return (
          <rect
            key={i}
            x={i * 3}
            y={(18 - height) / 2}
            width={2}
            height={height}
            fill={peaks[index]! >= CLIPPING_PEAK ? "var(--status-failed)" : "var(--accent-brand)"}
          />
        );
      })}
    </svg>
  );
}

function ElapsedTimer({ startedAtMs }: { readonly startedAtMs: number | null }) {
  const now = useSharedClock(startedAtMs !== null, 1000);
  const elapsed = startedAtMs === null ? 0 : Math.max(0, Math.floor((now - startedAtMs) / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    <span className="font-mono tabular-nums">
      {pad(Math.floor(elapsed / 60))}:{pad(elapsed % 60)}
    </span>
  );
}

interface VoiceControlsProps {
  readonly draftKey: string;
  readonly projectId: string | null;
  readonly threadId?: string | null | undefined;
  readonly triggerHost: HTMLElement | null;
  readonly getTextarea: () => HTMLTextAreaElement | null;
}

export function VoiceControls({
  draftKey,
  projectId,
  threadId,
  triggerHost,
  getTextarea,
}: VoiceControlsProps) {
  const t = useT("composer");
  const {
    phase,
    ownerDraftKey,
    errorMessage,
    localStartedAtMs,
    truncatedByCap,
    queuedSubmitIntent,
    remote,
  } = useVoiceSession();
  const owner = ownerDraftKey === draftKey;
  if (phase === "idle" || (phase === "error" && !owner)) {
    if (!triggerHost) return null;
    return createPortal(
      <button
        type="button"
        className="hud-attach"
        title={t("Start recording")}
        aria-label={t("Start recording")}
        onClick={() => startFromPane(draftKey, { projectId, threadId, getTextarea })}
      >
        <Mic size={16} aria-hidden="true" />
      </button>,
      triggerHost,
    );
  }

  if (phase === "error") {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center gap-2 px-2 text-xs text-[var(--status-failed)]"
      >
        <span className="min-w-0 break-words">{errorMessage}</span>
        <button
          type="button"
          className="cursor-pointer font-medium text-[var(--ink-primary)] hover:underline"
          onClick={() => useCockpitStore.getState().openSettingsModal("voice")}
        >
          {t("Voice settings")}
        </button>
        <button
          type="button"
          className="hud-attach"
          aria-label={t("Dismiss error")}
          onClick={dismissError}
        >
          <X size={14} />
        </button>
      </div>
    );
  }

  const recording = phase === "starting" || phase === "recording";
  return (
    <div className="flex flex-wrap items-center gap-1.5 rounded-full bg-[var(--surface-chip)] px-2 py-1 text-xs text-[var(--ink-primary)]">
      {owner && recording ? (
        <>
          <span role="status" className="sr-only">
            {phase === "starting" ? t("Starting microphone...") : t("Recording")}
          </span>
          {remote ? <Mic size={14} aria-hidden="true" /> : <VoiceLevelMeter />}
          <ElapsedTimer startedAtMs={localStartedAtMs} />
        </>
      ) : (
        <span role="status">
          {!owner
            ? recording
              ? t("Recording in another pane")
              : t("Processing audio in another pane")
            : phase === "cleaning"
              ? t("Cleaning transcript...")
              : t("Transcribing...")}
        </span>
      )}
      {owner && queuedSubmitIntent !== null ? (
        <span role="status">{t("Sending after transcription...")}</span>
      ) : null}
      {phase === "cleaning" ? (
        <>
          <button
            type="button"
            className="cursor-pointer font-medium text-[var(--ink-primary)] hover:underline"
            onClick={() => void skipCleanup()}
          >
            {t("Skip cleanup")}
          </button>
          {errorMessage && <span role="alert">{errorMessage}</span>}
        </>
      ) : null}
      {truncatedByCap ? <span>{t("Recording limit reached")}</span> : null}
      {recording ? (
        <button
          type="button"
          className="hud-attach"
          title={t("Stop recording")}
          aria-label={t("Stop recording")}
          disabled={phase === "starting"}
          onClick={() => void stopRecording()}
        >
          <Square size={13} fill="var(--status-failed)" stroke="var(--status-failed)" />
        </button>
      ) : null}
      <button
        type="button"
        className="hud-attach"
        title={t("Cancel recording (Esc)")}
        aria-label={t("Cancel recording (Esc)")}
        onClick={cancelRecording}
      >
        <X size={16} />
      </button>
    </div>
  );
}
