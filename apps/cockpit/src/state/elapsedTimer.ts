import { sourceText, type Translator } from "../i18n/index.ts";
import { subscribeSharedTick, useSharedClock } from "./sharedClock.ts";

export { useSharedClock };

// oxlint-disable-next-line hobotnica/no-em-dash-copy -- missing-timestamp placeholder glyph, not prose copy
const EMPTY_DURATION_PLACEHOLDER = "—";

const QUIET_DURATION_THRESHOLD_MS = 90_000;

export type ElapsedTimerFormat = "detailed" | "compact" | "quiet";

const activeElements = new Map<HTMLElement, (nowMs: number) => void>();
let unsubscribeSharedTick: (() => void) | null = null;

export function formatCompactDuration(ms: number, t: Translator = sourceText): string {
  const seconds = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1_000) : 0;
  if (seconds < 60) return t("{seconds}s", { seconds });
  if (seconds < 3_600) return t("{minutes}m", { minutes: Math.floor(seconds / 60) });
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  return minutes > 0 ? t("{hours}h {minutes}m", { hours, minutes }) : t("{hours}h", { hours });
}

export function formatQuietDuration(
  updatedAtMs: number,
  nowMs: number = Date.now(),
  t: Translator = sourceText,
): string {
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0 || !Number.isFinite(nowMs)) return "";
  const diffMs = nowMs - updatedAtMs;
  if (diffMs < QUIET_DURATION_THRESHOLD_MS) return "";
  return t("quiet {duration}", { duration: formatCompactDuration(diffMs, t) });
}

export function formatElapsedDuration(
  startedAtMs: number,
  completedAtMs: number | null,
  nowMs: number = Date.now(),
  format: ElapsedTimerFormat = "detailed",
  t: Translator = sourceText,
): string {
  if (format === "quiet") {
    if (completedAtMs !== null) return "";
    return formatQuietDuration(startedAtMs, nowMs, t);
  }
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) return EMPTY_DURATION_PLACEHOLDER;
  const endMs = completedAtMs !== null ? completedAtMs : nowMs;
  if (!Number.isFinite(endMs)) return EMPTY_DURATION_PLACEHOLDER;
  return formatDurationMs(Math.floor((endMs - startedAtMs) / 1_000) * 1_000, format, t);
}

export function formatDurationMs(
  durationMs: number,
  format: "detailed" | "compact" = "detailed",
  t: Translator = sourceText,
): string {
  if (format === "compact") return formatCompactDuration(durationMs, t);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return t("{seconds}s", { seconds: 0 });
  if (durationMs < 60_000) {
    const seconds = durationMs / 1_000;
    if (Number.isInteger(seconds)) return t("{seconds}s", { seconds });
    const [whole, tenth] = seconds.toFixed(1).split(".");
    return tenth === "0"
      ? t("{seconds}s", { seconds: whole! })
      : t("{seconds}.{tenth}s", { seconds: whole!, tenth: tenth! });
  }
  const totalSeconds = Math.floor(durationMs / 1_000);
  if (totalSeconds < 3_600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = String(totalSeconds % 60).padStart(2, "0");
    return t("{minutes}m {seconds}s", { minutes, seconds });
  }
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = String(Math.floor((totalSeconds % 3_600) / 60)).padStart(2, "0");
  return t("{hours}h {minutes}m", { hours, minutes });
}

function stopSharedIntervalIfIdle(): void {
  if (activeElements.size === 0 && unsubscribeSharedTick !== null) {
    unsubscribeSharedTick();
    unsubscribeSharedTick = null;
  }
}

function tickActiveElements(nowMs: number): void {
  for (const [element, update] of activeElements) {
    if (!element.isConnected) {
      activeElements.delete(element);
      continue;
    }
    update(nowMs);
  }
  stopSharedIntervalIfIdle();
}

function ensureSharedIntervalRunning(): void {
  if (unsubscribeSharedTick !== null) return;
  unsubscribeSharedTick = subscribeSharedTick(tickActiveElements);
}

function subscribeClock(element: HTMLElement, live: boolean, update: (nowMs: number) => void) {
  update(Date.now());
  if (!live) {
    activeElements.delete(element);
    stopSharedIntervalIfIdle();
    return () => undefined;
  }
  activeElements.set(element, update);
  ensureSharedIntervalRunning();
  return () => {
    if (activeElements.get(element) === update) {
      activeElements.delete(element);
      stopSharedIntervalIfIdle();
    }
  };
}

export function registerElapsedElement(
  element: HTMLElement,
  startedAtMs: number,
  completedAtMs: number | null,
  format: ElapsedTimerFormat = "detailed",
  t: Translator = sourceText,
): () => void {
  let lastText: string | undefined;
  const live = completedAtMs === null && Number.isFinite(startedAtMs) && startedAtMs > 0;
  return subscribeClock(element, live, (nowMs) => {
    const text = formatElapsedDuration(startedAtMs, completedAtMs, nowMs, format, t);
    if (text === lastText) return;
    element.textContent = text;
    lastText = text;
  });
}

// One shared time scale moves every lane in a wave without rendering any React rows per tick.
export function registerWaveScale(element: HTMLElement, start: number, end: number | null) {
  return subscribeClock(element, end === null && start > 0, (now) => {
    element.style.setProperty("--wave-duration", String(Math.max(1, (end ?? now) - start)));
  });
}

export function getActiveElapsedTimerCount(): number {
  return activeElements.size;
}

export function getElapsedTimerListenerCountForTest(): number {
  return activeElements.size;
}

export function resetElapsedTimerForTest(): void {
  activeElements.clear();
  if (unsubscribeSharedTick !== null) {
    unsubscribeSharedTick();
    unsubscribeSharedTick = null;
  }
}
