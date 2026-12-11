const TICK_INTERVAL_MS = 1_000;
// oxlint-disable-next-line hobotnica/no-em-dash-copy -- missing-timestamp placeholder glyph, not prose copy
const EMPTY_DURATION_PLACEHOLDER = "—";

const QUIET_DURATION_THRESHOLD_MS = 90_000;

export type ElapsedTimerFormat = "detailed" | "compact" | "quiet";

const activeElements = new Map<HTMLElement, (nowMs: number) => void>();
let sharedIntervalId: ReturnType<typeof setInterval> | null = null;

export function formatCompactDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1_000) return "0s";
  const totalSeconds = Math.floor(ms / 1_000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  if (totalSeconds < 3_600) {
    const minutes = Math.floor(totalSeconds / 60);
    return `${minutes}m`;
  }
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

export function formatQuietDuration(updatedAtMs: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0 || !Number.isFinite(nowMs)) {
    return "";
  }
  const diffMs = nowMs - updatedAtMs;
  if (diffMs < QUIET_DURATION_THRESHOLD_MS) {
    return "";
  }
  return `quiet ${formatCompactDuration(diffMs)}`;
}

export function formatElapsedDuration(
  startedAtMs: number,
  completedAtMs: number | null,
  nowMs: number = Date.now(),
  format: ElapsedTimerFormat = "detailed",
): string {
  if (format === "quiet") {
    if (completedAtMs !== null) return "";
    return formatQuietDuration(startedAtMs, nowMs);
  }
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) return EMPTY_DURATION_PLACEHOLDER;
  const endMs = completedAtMs !== null ? completedAtMs : nowMs;
  if (!Number.isFinite(endMs)) return EMPTY_DURATION_PLACEHOLDER;
  return formatDurationMs(Math.floor((endMs - startedAtMs) / 1_000) * 1_000, format);
}

export function formatDurationMs(
  durationMs: number,
  format: "detailed" | "compact" = "detailed",
): string {
  if (format === "compact") {
    return formatCompactDuration(durationMs);
  }
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "0s";
  if (durationMs < 60_000) {
    const seconds = durationMs / 1_000;
    return `${Number.isInteger(seconds) ? seconds : Number(seconds.toFixed(1))}s`;
  }
  const totalSeconds = Math.floor(durationMs / 1_000);
  if (totalSeconds < 3_600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

function stopSharedIntervalIfIdle(): void {
  if (activeElements.size === 0 && sharedIntervalId !== null) {
    clearInterval(sharedIntervalId);
    sharedIntervalId = null;
  }
}

function tickActiveElements(): void {
  const nowMs = Date.now();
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
  if (sharedIntervalId !== null) return;
  sharedIntervalId = setInterval(tickActiveElements, TICK_INTERVAL_MS);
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
): () => void {
  let lastText: string | undefined;
  const live = completedAtMs === null && Number.isFinite(startedAtMs) && startedAtMs > 0;
  return subscribeClock(element, live, (nowMs) => {
    const text = formatElapsedDuration(startedAtMs, completedAtMs, nowMs, format);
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
