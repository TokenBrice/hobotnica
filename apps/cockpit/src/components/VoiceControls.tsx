import type { WireVoiceShortcutBinding } from "@hobotnica/contracts/cockpitWireTypes";
import { Mic, Square, X } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { useSharedClock } from "../state/sharedClock.ts";
import { errorMessageOf } from "../state/valueHelpers.ts";
import {
  cancelRecording,
  CLIPPING_PEAK,
  dismissNotice,
  getVoiceLevelSnapshot,
  startFromPane,
  skipCleanup,
  stopRecording,
  subscribeVoiceLevels,
  useVoiceSession,
} from "../state/voiceSession.ts";

const COUNTDOWN_MS = 15_000;

function VoiceLevelMeter() {
  const t = useT("composer");
  const { levels, peaks, next, silent, clipping } = useSyncExternalStore(
    subscribeVoiceLevels,
    getVoiceLevelSnapshot,
  );
  return (
    <>
      <svg
        aria-hidden="true"
        width="72"
        height="18"
        viewBox="0 0 72 18"
        shapeRendering="crispEdges"
      >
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
      {silent ? (
        <span role="status" className="text-[var(--status-needs-you)]">
          {t("No sound detected")}
        </span>
      ) : clipping ? (
        <span className="text-[var(--status-failed)]">{t("Clipping")}</span>
      ) : null}
    </>
  );
}

function ElapsedTimer({
  startedAtMs,
  maxDurationMs,
}: {
  readonly startedAtMs: number | null;
  readonly maxDurationMs: number | null;
}) {
  const t = useT("composer");
  const now = useSharedClock(startedAtMs !== null, 1000);
  const elapsed = startedAtMs === null ? 0 : Math.max(0, Math.floor((now - startedAtMs) / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  const remainingMs =
    startedAtMs === null || maxDurationMs === null
      ? null
      : Math.max(0, startedAtMs + maxDurationMs - now);
  return (
    <>
      <span className="font-mono tabular-nums">
        {pad(Math.floor(elapsed / 60))}:{pad(elapsed % 60)}
      </span>
      {remainingMs !== null && remainingMs <= COUNTDOWN_MS ? (
        <span
          className="font-mono tabular-nums text-[var(--status-needs-you)]"
          title={t("Time remaining")}
        >
          0:{pad(Math.ceil(remainingMs / 1000))}
        </span>
      ) : null}
    </>
  );
}

function formatShortcut(binding: WireVoiceShortcutBinding) {
  const { ctrlKey, altKey, shiftKey, metaKey, key, code } = binding;
  const label =
    key.length === 1 && key.trim() ? key.toUpperCase() : code.replace(/^(?:Key|Digit)/u, "");
  return [ctrlKey && "Ctrl", altKey && "Alt", shiftKey && "Shift", metaKey && "Meta", label]
    .filter(Boolean)
    .join("+");
}

const NEXT_LANGUAGE: Readonly<Record<string, string>> = { auto: "en", en: "fr" };

function LanguageToggle() {
  const t = useT("composer");
  const language = useCockpitStore((state) => state.settings?.voice?.language ?? "auto");
  const [saving, setSaving] = useState(false);
  const label = language === "auto" ? t("Auto") : language.toUpperCase();
  const title = t("Dictation language: {language}", { language: label });
  const cycle = async () => {
    const { updateSettings, setLastError } = useCockpitStore.getState();
    setSaving(true);
    try {
      await updateSettings({ patch: { voice: { language: NEXT_LANGUAGE[language] ?? "auto" } } });
    } catch (error) {
      setLastError(errorMessageOf(error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <button
      type="button"
      className="hud-attach"
      title={title}
      aria-label={title}
      disabled={saving}
      onClick={() => void cycle()}
    >
      {label}
    </button>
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
    maxDurationMs,
    truncatedByCap,
    transport,
    queuedSubmitIntent,
  } = useVoiceSession();
  const shortcut = useCockpitStore((state) => state.settings?.voice?.shortcut);
  const owner = ownerDraftKey === draftKey;
  if (phase === "idle" || (phase === "error" && !owner)) {
    const startLabel = shortcut
      ? t("Start recording ({shortcut})", { shortcut: formatShortcut(shortcut) })
      : t("Start recording");
    return (
      <>
        {triggerHost
          ? createPortal(
              <>
                <button
                  type="button"
                  className="hud-attach"
                  title={startLabel}
                  aria-label={startLabel}
                  onClick={() => startFromPane(draftKey, { projectId, threadId, getTextarea })}
                >
                  <Mic size={16} aria-hidden="true" />
                </button>
                <LanguageToggle />
              </>,
              triggerHost,
            )
          : null}
        {owner && truncatedByCap ? (
          <div className="flex items-center gap-2 px-2 text-xs text-[var(--status-needs-you)]">
            <span role="status">{t("Recording limit reached")}</span>
            <button
              type="button"
              className="hud-attach"
              title={t("Dismiss notice")}
              aria-label={t("Dismiss notice")}
              onClick={dismissNotice}
            >
              <X size={14} />
            </button>
          </div>
        ) : null}
      </>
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
          onClick={dismissNotice}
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
          <VoiceLevelMeter />
          <ElapsedTimer startedAtMs={localStartedAtMs} maxDurationMs={maxDurationMs} />
        </>
      ) : (
        <span role="status">
          {!owner
            ? recording
              ? t("Recording in another pane")
              : t("Processing audio in another pane")
            : phase === "cleaning"
              ? t("Cleaning transcript...")
              : transport === "dual_pass"
                ? t("Final pass...")
                : t("Transcribing...")}
        </span>
      )}
      {owner && phase === "transcribing" && transport === "batch" ? (
        <span className="text-[var(--ink-secondary)]">{t("Batch")}</span>
      ) : null}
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
