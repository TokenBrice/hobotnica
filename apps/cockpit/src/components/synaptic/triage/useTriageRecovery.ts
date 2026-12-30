import { useState } from "react";

import type { Translator } from "../../../i18n/index.ts";
import { buildMessageDispatch } from "../../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../../state/cockpitStore.ts";
import {
  checkStalledSeatSteer,
  type StalledSeat,
  type StalledSteerBlock,
} from "../../../state/triageBlastRadius.ts";

export type RecoveryAction = "steer" | "stop" | "resume";

export const RECOVERY_SHORTCUTS: ReadonlyArray<
  readonly [letter: string, code: string, action: RecoveryAction]
> = [
  ["s", "KeyS", "steer"],
  ["k", "KeyK", "stop"],
  ["r", "KeyR", "resume"],
];

const STEER_BLOCK_NOTICE: Readonly<Record<StalledSteerBlock, string>> = {
  settled: "{title} already settled. Nothing to steer.",
  idle: "{title} has no live run to steer. Use Resume to start a new turn.",
  run_changed: "{title} moved to another run since it flatlined. Review it again.",
  waiting: "{title} is waiting on background work or another thread now.",
};

/** Interface copy stays untranslated until render so a notice follows a language switch. */
export type TriageNotice =
  | { readonly copy: string; readonly values?: Parameters<Translator>[1] }
  | { readonly error: string };

export const STEER_STATUS_TEXT = "status?";
const RESUME_TEXT = "Continue the task from where you stopped.";

function resolveSeatRunId(seat: StalledSeat): string | null {
  const marker = seat.waveId?.indexOf(":wave-") ?? -1;
  if (seat.waveId && marker > 0) return seat.waveId.slice(0, marker);
  const owner = useCockpitStore.getState().shell.threadsById[seat.owningThreadId];
  return owner?.activeRunId ?? owner?.latestRunId ?? null;
}

/** Steers, stops or resumes a flatlined seat after rechecking that it is still the same live run. */
export function useTriageRecovery(onNotice: (notice: TriageNotice | null) => void) {
  const [recoveryBusy, setRecoveryBusy] = useState(false);

  const runRecovery = async (seat: StalledSeat, action: RecoveryAction) => {
    if (recoveryBusy) return;
    const state = useCockpitStore.getState();
    if (action !== "stop" && (seat.origin !== "app_owned" || seat.childThreadId === null)) {
      onNotice({ copy: "Provider-native seats can only be stopped from the cockpit." });
      return;
    }
    // Stale telemetry can outlive the child run: a steer must land on the same live run.
    const steer =
      action === "steer"
        ? checkStalledSeatSteer(seat, {
            telemetryByKey: state.subagentTelemetryByKey,
            threadsById: state.shell.threadsById,
          })
        : null;
    if (steer !== null && !steer.ok) {
      onNotice({ copy: STEER_BLOCK_NOTICE[steer.reason], values: { title: seat.title } });
      return;
    }
    const entry = state.subagentTelemetryByKey[seat.key];
    const child =
      seat.childThreadId === null ? undefined : state.shell.threadsById[seat.childThreadId];
    const seatStillLive =
      entry !== undefined &&
      entry.completedAtMs === null &&
      entry.workState !== "paused" &&
      entry.subagentId === seat.subagentId &&
      entry.owningThreadId === seat.owningThreadId &&
      entry.childThreadId === seat.childThreadId &&
      entry.origin === seat.origin &&
      (child?.activeRunId ?? null) === seat.childRunId;
    if (!seatStillLive) {
      onNotice({
        copy: "That stalled seat is no longer live or changed. Review the queue before recovering.",
      });
      return;
    }
    setRecoveryBusy(true);
    onNotice(null);
    try {
      if (action === "stop") {
        await state.stopSubagent(seat.owningThreadId, {
          subagentId: seat.subagentId,
          childThreadId: seat.childThreadId,
          runId: resolveSeatRunId(seat),
        });
        onNotice({ copy: "Stop sent to {title}.", values: { title: seat.title } });
      } else {
        const childThreadId = seat.childThreadId!;
        // Only an explicit Resume may start a new run; Steer targets the verified live run.
        const activeRunId =
          steer?.ok === true
            ? steer.runId
            : (state.shell.threadsById[childThreadId]?.activeRunId ?? null);
        await state.dispatchCommand(
          buildMessageDispatch(childThreadId, activeRunId, {
            text: action === "steer" ? STEER_STATUS_TEXT : RESUME_TEXT,
            attachments: [],
            modelSelection: null,
            freshContext: false,
            intent: activeRunId === null ? "send" : "steer",
          }),
        );
        onNotice({
          copy: action === "steer" ? "Asked {title} for status." : "Resumed {title}.",
          values: { title: seat.title },
        });
      }
    } catch (error) {
      onNotice({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      setRecoveryBusy(false);
    }
  };

  return { recoveryBusy, runRecovery };
}
