import { selectThreadFleet } from "../fleetReducer.ts";
import type { CockpitStoreState, CouncilOrigin } from "./types.ts";

type FleetState = Parameters<typeof selectThreadFleet>[0];
type PinState = FleetState &
  Pick<CockpitStoreState, "pinnedCompareKeysByThreadId" | "pinnedTaskIds">;
const NONE: readonly string[] = [];

// A child thread is an alias only until a follow-up task shares it. Capture the durable task now.
export function captureCouncilOrigin(
  state: FleetState,
  threadId: string,
  keys: readonly string[],
): CouncilOrigin {
  const fleet = selectThreadFleet(state, threadId);
  const requested = new Set(keys);
  const matches = fleet.filter((a) => requested.has(a.key));
  const first = matches[0];
  const complete = first && matches.length === keys.length;
  const wave =
    complete &&
    matches.every((a) => a.waveId === first.waveId) &&
    fleet.filter((a) => a.waveId === first.waveId).length === matches.length;
  return {
    threadId,
    tasks: Object.fromEntries(matches.map((a) => [a.key, a.subagentId])),
    ...(complete ? { waveId: wave ? first.waveId : null } : {}),
  };
}

export function pinnedSeatKeys(state: PinState, threadId: string | null) {
  if (!threadId) return NONE;
  const keys = state.pinnedCompareKeysByThreadId[threadId] ?? NONE;
  const tasks = state.pinnedTaskIds[threadId];
  if (!keys.length || !tasks) return keys;
  const fleet = selectThreadFleet(state, threadId);
  const byId = new Map(fleet.map((agent) => [agent.subagentId, agent.key]));
  return keys.map((key) => {
    const id = Object.hasOwn(tasks, key) ? tasks[key] : undefined;
    return id === undefined ? key : (byId.get(id) ?? id);
  });
}
