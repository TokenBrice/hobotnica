const TICK_INTERVAL_MS = 1_000;

export type ElapsedTimerFormat = "detailed" | "compact";

interface RegisteredElapsedEntry {
  readonly startedAtMs: number;
  readonly format: ElapsedTimerFormat;
  lastText: string;
}

const activeElements = new Map<HTMLElement, RegisteredElapsedEntry>();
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

export function formatElapsedDuration(
  startedAtMs: number,
  completedAtMs: number | null,
  nowMs: number = Date.now(),
  format: ElapsedTimerFormat = "detailed",
): string {
  if (!Number.isFinite(startedAtMs)) return "0s";
  const endMs = completedAtMs !== null ? completedAtMs : nowMs;
  if (!Number.isFinite(endMs)) return "0s";
  const diffMs = Math.max(0, endMs - startedAtMs);
  if (format === "compact") {
    return formatCompactDuration(diffMs);
  }
  const totalSeconds = Math.floor(diffMs / 1_000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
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
  for (const [element, entry] of activeElements) {
    if (!element.isConnected) {
      activeElements.delete(element);
      continue;
    }
    const nextText = formatElapsedDuration(entry.startedAtMs, null, nowMs, entry.format);
    if (nextText !== entry.lastText) {
      entry.lastText = nextText;
      element.textContent = nextText;
    }
  }
  stopSharedIntervalIfIdle();
}

function ensureSharedIntervalRunning(): void {
  if (sharedIntervalId !== null) return;
  sharedIntervalId = setInterval(tickActiveElements, TICK_INTERVAL_MS);
}

export function registerElapsedElement(
  element: HTMLElement,
  startedAtMs: number,
  completedAtMs: number | null,
  format: ElapsedTimerFormat = "detailed",
): () => void {
  const initialText = formatElapsedDuration(startedAtMs, completedAtMs, Date.now(), format);
  element.textContent = initialText;

  if (completedAtMs !== null) {
    activeElements.delete(element);
    stopSharedIntervalIfIdle();
    return () => undefined;
  }

  const entry: RegisteredElapsedEntry = {
    startedAtMs,
    format,
    lastText: initialText,
  };
  activeElements.set(element, entry);
  ensureSharedIntervalRunning();

  return () => {
    if (activeElements.get(element) === entry) {
      activeElements.delete(element);
      stopSharedIntervalIfIdle();
    }
  };
}

export function getActiveElapsedTimerCount(): number {
  return activeElements.size;
}
