// Shared by the eager command strip (gesture hit-testing) and the lazy fan (artwork).

export type FanItemId = "threads" | "constellation" | "council" | "grid" | "triage" | "focus";

/** Fixed order from upward to rightward. */
export const FAN_ITEM_IDS: ReadonlyArray<FanItemId> = [
  "threads",
  "constellation",
  "council",
  "grid",
  "triage",
  "focus",
];

/** Degrees clockwise from straight up, one per item. */
export const FAN_ANGLES: ReadonlyArray<number> = [5, 20, 35, 50, 66, 82];

const FAN_CANCEL_RADIUS_PX = 24;
export const FAN_DRAG_THRESHOLD_PX = 6;
const FAN_ANGLE_TOLERANCE_DEG = 14;

/** Resolve a pointer offset from the crest center (screen axes, y down) to one wedge or null. */
export function resolveFanWedge(dx: number, dy: number): FanItemId | null {
  if (Math.hypot(dx, dy) < FAN_CANCEL_RADIUS_PX) return null;
  const angle = (Math.atan2(dx, -dy) * 180) / Math.PI;
  let best: FanItemId | null = null;
  let bestDistance = FAN_ANGLE_TOLERANCE_DEG;
  FAN_ANGLES.forEach((center, index) => {
    const distance = Math.abs(angle - center);
    if (distance <= bestDistance) {
      bestDistance = distance;
      best = FAN_ITEM_IDS[index] ?? null;
    }
  });
  return best;
}
