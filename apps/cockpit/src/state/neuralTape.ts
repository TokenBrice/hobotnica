import type {
  WireOrchestrationV2SubagentTelemetryFrame,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
  WireSubagentWorkingSetEntry,
} from "@hobotnica/contracts/cockpitWireTypes";

export type NeuralTapeKind = "idle" | "read" | "tool" | "edit" | "gate" | "error";

export interface NeuralTapeSample {
  readonly kind: NeuralTapeKind;
  /** Normalized 0..1 activity level for the waveform height. */
  readonly intensity: number;
  readonly atMs: number;
}

export type NeuralTape = ReadonlyArray<NeuralTapeSample>;
export type NeuralTapeBySeatKey = Readonly<Record<string, NeuralTape>>;

export type ShellPosture = "nominal" | "working" | "hazard" | "collision";

export interface WorkspaceDiffStat {
  readonly additions: number;
  readonly deletions: number;
  readonly filesChanged: number;
}

export const NEURAL_TAPE_CAPACITY = 24;

const KIND_INTENSITY: Readonly<Record<NeuralTapeKind, number>> = {
  idle: 0.06,
  read: 0.4,
  tool: 0.65,
  edit: 0.9,
  gate: 0.8,
  error: 1,
};

const TERMINAL_PHASES = new Set<WireSubagentTelemetryEntry["phase"]>([
  "completed",
  "failed",
  "interrupted",
]);

const EDIT_TOOL_RE = /(?:^|[._:/-])(?:edit|write|patch|apply|multi_?edit|str_replace|create)/i;
const READ_TOOL_RE = /(?:^|[._:/-])(?:read|view|grep|glob|search|find|list|ls|fetch)/i;

const clampIntensity = (value: number) => Math.min(1, Math.max(0, value));

function kindFromWorkingSetOp(op: WireSubagentWorkingSetEntry["op"]): NeuralTapeKind {
  if (op === "edit" || op === "write") return "edit";
  if (op === "read" || op === "search") return "read";
  return "tool";
}

function sample(kind: NeuralTapeKind, atMs: number): NeuralTapeSample {
  return { kind, intensity: KIND_INTENSITY[kind], atMs };
}

/** Classifies one telemetry observation; gates and failures outrank whatever tool is running. */
export function neuralTapeSampleFromTelemetry(entry: WireSubagentTelemetryEntry): NeuralTapeSample {
  const atMs = entry.updatedAtMs;
  if (entry.phase === "failed") return sample("error", atMs);
  if (entry.phase === "awaiting_approval" || entry.pendingActions.length > 0) {
    return sample("gate", atMs);
  }
  if (TERMINAL_PHASES.has(entry.phase) || entry.workState === "paused") return sample("idle", atMs);
  const tool = entry.activeToolName;
  if (tool) {
    if (EDIT_TOOL_RE.test(tool)) return sample("edit", atMs);
    if (READ_TOOL_RE.test(tool)) return sample("read", atMs);
    return sample("tool", atMs);
  }
  const latest = entry.workingSet.at(-1);
  if (latest !== undefined && latest.at >= atMs - 5_000) {
    return sample(kindFromWorkingSetOp(latest.op), atMs);
  }
  return entry.phase === "thinking" ? sample("read", atMs) : sample("idle", atMs);
}

/** Seeds a tape from the working set's own timestamps, oldest first, capped to the ring size. */
export function seedNeuralTapeFromWorkingSet(
  workingSet: ReadonlyArray<WireSubagentWorkingSetEntry>,
): NeuralTape {
  return workingSet
    .filter((entry) => Number.isFinite(entry.at))
    .toSorted((left, right) => left.at - right.at)
    .slice(-NEURAL_TAPE_CAPACITY)
    .map((entry) => sample(kindFromWorkingSetOp(entry.op), entry.at));
}

/**
 * Returns a new tape with `next` appended, keeping the newest NEURAL_TAPE_CAPACITY samples.
 * A sample older than the tail is dropped and one at the tail's instant replaces it, so replayed
 * upserts never stretch the waveform. Returns the input tape when nothing changes.
 */
export function appendNeuralTapeSample(
  tape: NeuralTape | undefined,
  next: NeuralTapeSample,
): NeuralTape {
  const normalized = { ...next, intensity: clampIntensity(next.intensity) };
  const current = tape ?? [];
  const last = current.at(-1);
  if (last !== undefined) {
    if (normalized.atMs < last.atMs) return current;
    if (normalized.atMs === last.atMs) {
      return last.kind === normalized.kind && last.intensity === normalized.intensity
        ? current
        : [...current.slice(0, -1), normalized];
    }
  }
  const appended = [...current, normalized];
  return appended.length > NEURAL_TAPE_CAPACITY
    ? appended.slice(appended.length - NEURAL_TAPE_CAPACITY)
    : appended;
}

function recordEntry(tapes: Record<string, NeuralTape>, entry: WireSubagentTelemetryEntry): void {
  const existing = tapes[entry.key] ?? seedNeuralTapeFromWorkingSet(entry.workingSet);
  tapes[entry.key] = appendNeuralTapeSample(existing, neuralTapeSampleFromTelemetry(entry));
}

/**
 * Folds one telemetry frame into the per-seat tapes. Snapshots keep history only for seats they
 * still list; removes prune. Returns the same object when the frame changes no tape.
 */
export function applyNeuralTapeFrame(
  tapes: NeuralTapeBySeatKey,
  frame: WireOrchestrationV2SubagentTelemetryFrame,
): NeuralTapeBySeatKey {
  if (frame.type === "remove") {
    if (!frame.keys.some((key) => Object.hasOwn(tapes, key))) return tapes;
    const next = { ...tapes };
    for (const key of frame.keys) delete next[key];
    return next;
  }
  const next: Record<string, NeuralTape> = {};
  if (frame.type === "upsert") Object.assign(next, tapes);
  for (const entry of frame.entries) {
    if (frame.type === "snapshot" && Object.hasOwn(tapes, entry.key)) {
      next[entry.key] ??= tapes[entry.key]!;
    }
    recordEntry(next, entry);
  }
  const keys = Object.keys(next);
  const unchanged =
    keys.length === Object.keys(tapes).length && keys.every((key) => next[key] === tapes[key]);
  return unchanged ? tapes : next;
}

/** Milliseconds since the seat's last turn activity, or null when it never reported any. */
export function computeSeatFlatlineMs(
  lastTurnActivityAtMs: number | null | undefined,
  nowMs: number,
): number | null {
  if (typeof lastTurnActivityAtMs !== "number" || !Number.isFinite(lastTurnActivityAtMs)) {
    return null;
  }
  return Math.max(0, nowMs - lastTurnActivityAtMs);
}

const DIFF_STAT_SUMMARY_RE =
  /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/;

/** Reads the `git diff --stat` summary line; null when it is missing or was truncated away. */
export function parseWorkspaceDiffStat(
  diffStat: string | null | undefined,
): WorkspaceDiffStat | null {
  if (!diffStat) return null;
  const lines = diffStat.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = DIFF_STAT_SUMMARY_RE.exec(lines[index]!);
    if (match === null) continue;
    return {
      filesChanged: Number(match[1]),
      additions: Number(match[2] ?? 0),
      deletions: Number(match[3] ?? 0),
    };
  }
  return null;
}

export interface ShellPostureInput {
  readonly globalNeedsYouCount: number;
  readonly subagentTelemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>;
  readonly shell: {
    readonly threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
  };
}

function isActiveSeat(entry: WireSubagentTelemetryEntry): boolean {
  return (
    entry.origin !== "root" &&
    entry.completedAtMs === null &&
    entry.workState !== "paused" &&
    !TERMINAL_PHASES.has(entry.phase)
  );
}

function normalizePath(path: string): string {
  return path
    .trim()
    .replace(/\\/gu, "/")
    .replace(/\/+/gu, "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/\/+$/u, "");
}

interface SeatSignals {
  readonly collision: boolean;
  readonly activeSeat: boolean;
}

const seatSignalsByTelemetry = new WeakMap<object, SeatSignals>();
const runningByThreads = new WeakMap<object, boolean>();

function readSeatSignals(telemetry: ShellPostureInput["subagentTelemetryByKey"]): SeatSignals {
  const cached = seatSignalsByTelemetry.get(telemetry);
  if (cached !== undefined) return cached;
  const activeSeats = Object.values(telemetry).filter(isActiveSeat);
  // Two live seats writing one path in the same checkout (cwd, else mission) collide.
  const writersByPath = new Map<string, string>();
  let collision = false;
  for (const entry of activeSeats.length > 1 ? activeSeats : []) {
    const scope = entry.cwd ?? entry.owningThreadId;
    for (const item of entry.workingSet) {
      if (item.op !== "edit" && item.op !== "write") continue;
      const path = normalizePath(item.path);
      if (path.length === 0) continue;
      const key = `${scope}\u0000${path}`;
      const writer = writersByPath.get(key);
      if (writer === undefined) writersByPath.set(key, entry.key);
      else if (writer !== entry.key) collision = true;
    }
  }
  const signals = { collision, activeSeat: activeSeats.length > 0 };
  seatSignalsByTelemetry.set(telemetry, signals);
  return signals;
}

function hasRunningThread(threadsById: ShellPostureInput["shell"]["threadsById"]): boolean {
  const cached = runningByThreads.get(threadsById);
  if (cached !== undefined) return cached;
  const running = Object.values(threadsById).some(
    (thread) =>
      thread.activityRunStatus === "preparing" ||
      thread.activityRunStatus === "starting" ||
      thread.activityRunStatus === "running" ||
      thread.status === "starting" ||
      thread.status === "running",
  );
  runningByThreads.set(threadsById, running);
  return running;
}

/** Whole-shell posture, most urgent first: collision, then needs-you hazard, then work. */
export function deriveShellPosture(state: ShellPostureInput): ShellPosture {
  const seats = readSeatSignals(state.subagentTelemetryByKey);
  if (seats.collision) return "collision";
  if (state.globalNeedsYouCount > 0) return "hazard";
  if (seats.activeSeat || hasRunningThread(state.shell.threadsById)) return "working";
  return "nominal";
}
