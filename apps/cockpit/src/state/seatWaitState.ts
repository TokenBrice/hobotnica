import type { WireSubagentActivityPhase } from "@hobotnica/contracts/cockpitWireTypes";

import { getT, type Translator } from "../i18n/index.ts";
import { computeSeatFlatlineMs } from "./neuralTape.ts";

/** Unexplained silence (no active tool, background task, or wait) before a seat reads as flatlined. */
const SEAT_FLATLINE_THRESHOLD_MS = 5 * 60_000;

/** Silence while a foreground tool or command runs (e.g. silent test suites or builds) before flatlining. */
const SEAT_TOOL_FLATLINE_THRESHOLD_MS = 15 * 60_000;

export interface SeatWaitSignals {
  readonly awaitingAdmission?: boolean | undefined;
  readonly lastTurnActivityAtMs?: number | null | undefined;
  readonly phase?: WireSubagentActivityPhase | undefined;
  readonly activeToolName?: string | null | undefined;
  readonly pendingBackgroundTasks?: number | undefined;
  readonly blockedOnThreadWait?: boolean | undefined;
  readonly activeSubagentCount?: number | undefined;
}

export type SeatWaitState =
  | { readonly kind: "background"; readonly count: number }
  | { readonly kind: "thread_wait" }
  | { readonly kind: "flatline"; readonly flatlineMs: number };

function isSeatToolRunning(seat: Pick<SeatWaitSignals, "phase" | "activeToolName">): boolean {
  return (
    seat.phase === "tool_running" ||
    (typeof seat.activeToolName === "string" && seat.activeToolName.trim().length > 0)
  );
}

function resolveSeatFlatlineThresholdMs(
  seat: Pick<SeatWaitSignals, "phase" | "activeToolName">,
): number {
  return isSeatToolRunning(seat) ? SEAT_TOOL_FLATLINE_THRESHOLD_MS : SEAT_FLATLINE_THRESHOLD_MS;
}

/** Epoch ms when an active seat crosses its flatline threshold, or null when silence is explained. */
export function resolveSeatFlatlineDeadlineMs(
  seat: SeatWaitSignals,
  running: boolean,
): number | null {
  if (
    !running ||
    seat.awaitingAdmission === true ||
    (seat.pendingBackgroundTasks ?? 0) > 0 ||
    seat.blockedOnThreadWait === true ||
    (seat.activeSubagentCount ?? 0) > 0
  ) {
    return null;
  }
  const at = seat.lastTurnActivityAtMs;
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
  return at + resolveSeatFlatlineThresholdMs(seat);
}

/**
 * Tells a waiting or tool-running seat apart from a hung one. Background tasks, thread waits, and
 * active child subagents explain silence; running tools get a longer quiet budget; only `running`
 * seats can flatline at all.
 */
export function resolveSeatWaitState(
  seat: SeatWaitSignals,
  running: boolean,
  nowMs: number,
): SeatWaitState | null {
  if (!running || seat.awaitingAdmission === true) return null;
  const background = seat.pendingBackgroundTasks ?? 0;
  if (background > 0) return { kind: "background", count: background };
  if (seat.blockedOnThreadWait === true) return { kind: "thread_wait" };
  if ((seat.activeSubagentCount ?? 0) > 0) return null;
  const flatlineMs = computeSeatFlatlineMs(seat.lastTurnActivityAtMs, nowMs);
  const thresholdMs = resolveSeatFlatlineThresholdMs(seat);
  return flatlineMs !== null && flatlineMs >= thresholdMs ? { kind: "flatline", flatlineMs } : null;
}

export function formatFlatlineDuration(ms: number, t: Translator = getT("approvals")): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return t("{minutes}m", { minutes });
  return t("{hours}h {minutes}m", {
    hours: Math.floor(minutes / 60),
    minutes: String(minutes % 60).padStart(2, "0"),
  });
}

/** Pass the caller's `useT("approvals")` so a memoized label relabels when the language changes. */
export function formatSeatWaitState(
  state: SeatWaitState,
  t: Translator = getT("approvals"),
): string {
  switch (state.kind) {
    case "background":
      return t(state.count === 1 ? "⧗ WAITING · {count} BG TASK" : "⧗ WAITING · {count} BG TASKS", {
        count: state.count,
      });
    case "thread_wait":
      return t("⧗ THREAD WAIT");
    case "flatline":
      return t("FLATLINE {duration}", {
        duration: formatFlatlineDuration(state.flatlineMs, t),
      });
  }
}
