import type {
  WireDelegatedVerdict,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";

import { getT, type Translator } from "../../i18n/index.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { describeAgentStatus, type AgentStatusDescription } from "../../state/subagentFormat.ts";

/** Three distinct exception states: operator approval/pause, failed run, or blocking verdict. */
export type SeatExceptionKind = "needs_you" | "failed" | "blocking_verdict";

export interface SeatIdentity {
  /** Collision-free key across inherited, nested, and follow-up seats. */
  readonly id: string;
  /** Durable wire zero-based seatIndex (including 0), or null for older unnumbered seats. */
  readonly seatIndex: number | null;
  /** Compact zero-padded display number ("00", "22", "38") when recorded, else null. */
  readonly numberLabel: string | null;
}

interface InspectedSeatLike {
  readonly key: string;
  readonly owningThreadId: string;
  readonly subagentId: string;
}

interface NextBlockerStep {
  readonly target: FleetAgentEntry;
  readonly index: number;
  readonly total: number;
  readonly isFirst: boolean;
}

function resolveSeatIndex(agent: Pick<FleetAgentEntry, "seatIndex">): number | null {
  return typeof agent.seatIndex === "number" &&
    Number.isInteger(agent.seatIndex) &&
    agent.seatIndex >= 0
    ? agent.seatIndex
    : null;
}

function formatSeatNumber(seatIndex: number): string {
  return String(seatIndex).padStart(2, "0");
}

export function stableSeatId(
  agent: Pick<FleetAgentEntry, "owningThreadId" | "waveId" | "subagentId" | "key">,
): string {
  const task = agent.subagentId || agent.key;
  return `${encodeURIComponent(agent.owningThreadId)}/${encodeURIComponent(agent.waveId)}/${encodeURIComponent(task)}`;
}

export function resolveSeatIdentity(
  agent: Pick<FleetAgentEntry, "owningThreadId" | "waveId" | "subagentId" | "key" | "seatIndex">,
): SeatIdentity {
  const seatIndex = resolveSeatIndex(agent);
  return {
    id: stableSeatId(agent),
    seatIndex,
    numberLabel: seatIndex === null ? null : formatSeatNumber(seatIndex),
  };
}

export function isBlockingVerdict(verdict: WireDelegatedVerdict | null | undefined): boolean {
  return verdict != null && (verdict.verdict === "block" || (verdict.blockersCount ?? 0) > 0);
}

export function resolveSeatException(
  agent: Pick<FleetAgentEntry, "isFailed" | "structuredVerdict">,
  status: Pick<AgentStatusDescription, "kind" | "needsOperatorAttention">,
): SeatExceptionKind | null {
  if (status.needsOperatorAttention) return "needs_you";
  if (agent.isFailed || status.kind === "failed") return "failed";
  if (isBlockingVerdict(agent.structuredVerdict)) return "blocking_verdict";
  return null;
}

export function resolveAgentChildShell(
  agent: Pick<FleetAgentEntry, "childThreadId">,
  threadsById?: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): WireOrchestrationV2ThreadShell | null {
  return agent.childThreadId !== null ? (threadsById?.[agent.childThreadId] ?? null) : null;
}

export function matchesInspectedTarget(
  agent: Pick<FleetAgentEntry, "key" | "owningThreadId" | "subagentId">,
  target: InspectedSeatLike | null,
): boolean {
  if (target === null) return false;
  if (agent.subagentId && target.subagentId) {
    return agent.subagentId === target.subagentId && agent.owningThreadId === target.owningThreadId;
  }
  return agent.key === target.key;
}

export function matchesInspectedSeat(
  agent: Pick<FleetAgentEntry, "key" | "owningThreadId" | "waveId" | "subagentId">,
  inspectedSeatId: string | null | undefined,
  inspectedKey: string | null,
): boolean {
  if (inspectedSeatId !== undefined && inspectedSeatId !== null) {
    return stableSeatId(agent) === inspectedSeatId;
  }
  return (
    inspectedKey !== null &&
    (agent.key === inspectedKey ||
      agent.subagentId === inspectedKey ||
      stableSeatId(agent) === inspectedKey)
  );
}

export function collectWaveBlockers(
  agents: ReadonlyArray<FleetAgentEntry>,
  threadsById?: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): ReadonlyArray<FleetAgentEntry> {
  return agents.filter((agent) => {
    const status = describeAgentStatus(agent, resolveAgentChildShell(agent, threadsById));
    return resolveSeatException(agent, status) !== null;
  });
}

export function resolveNextBlocker(
  blockers: ReadonlyArray<FleetAgentEntry>,
  currentSeatId: string | null,
): NextBlockerStep | null {
  if (blockers.length === 0) return null;
  const currentIndex =
    currentSeatId === null
      ? -1
      : blockers.findIndex((agent) => stableSeatId(agent) === currentSeatId);
  if (currentIndex === -1) {
    return { target: blockers[0]!, index: 0, total: blockers.length, isFirst: true };
  }
  const nextIndex = (currentIndex + 1) % blockers.length;
  return {
    target: blockers[nextIndex]!,
    index: nextIndex,
    total: blockers.length,
    isFirst: false,
  };
}

/**
 * Ranks exceptions for inclusion inside capped views while strictly preserving original seat order.
 */
export function windowWaveSeats(options: {
  readonly agents: ReadonlyArray<FleetAgentEntry>;
  readonly limit: number;
  readonly threadsById?: Readonly<Record<string, WireOrchestrationV2ThreadShell>> | undefined;
  readonly pinnedSeatIds?: ReadonlySet<string> | undefined;
  readonly isPinned?: ((agent: FleetAgentEntry) => boolean) | undefined;
  readonly activeFirst?: boolean | undefined;
}): ReadonlyArray<FleetAgentEntry> {
  const { agents, limit, threadsById, pinnedSeatIds, isPinned, activeFirst = false } = options;
  if (agents.length <= limit) return agents;

  const activePinned: FleetAgentEntry[] = [];
  const revealedPinned: FleetAgentEntry[] = [];
  const needsYou: FleetAgentEntry[] = [];
  const failed: FleetAgentEntry[] = [];
  const blockingVerdicts: FleetAgentEntry[] = [];
  const active: FleetAgentEntry[] = [];
  const rest: FleetAgentEntry[] = [];

  for (const agent of agents) {
    if (isPinned?.(agent)) {
      activePinned.push(agent);
      continue;
    }
    const id = stableSeatId(agent);
    if (pinnedSeatIds?.has(id)) {
      revealedPinned.push(agent);
      continue;
    }
    const status = describeAgentStatus(agent, resolveAgentChildShell(agent, threadsById));
    const exception = resolveSeatException(agent, status);
    if (exception === "needs_you") {
      needsYou.push(agent);
    } else if (exception === "failed") {
      failed.push(agent);
    } else if (exception === "blocking_verdict") {
      blockingVerdicts.push(agent);
    } else if (activeFirst && agent.isActive) {
      active.push(agent);
    } else {
      rest.push(agent);
    }
  }

  const orderedPriority = [
    ...activePinned,
    ...revealedPinned,
    ...needsYou,
    ...failed,
    ...blockingVerdicts,
    ...active,
    ...rest,
  ];
  const kept = new Set(orderedPriority.slice(0, limit));
  return agents.filter((agent) => kept.has(agent));
}

export function formatSeatReference(
  agent: Pick<FleetAgentEntry, "seatIndex" | "title">,
  t: Translator = getT("fleet"),
): string {
  const seatIndex = resolveSeatIndex(agent);
  return seatIndex === null
    ? agent.title
    : t("Seat {index} · {title}", { index: seatIndex, title: agent.title });
}

export function exceptionDataValue(exception: SeatExceptionKind | null): string | undefined {
  switch (exception) {
    case "needs_you":
      return "needs-you";
    case "failed":
      return "failed";
    case "blocking_verdict":
      return "blocking-verdict";
    default:
      return undefined;
  }
}

export function formatBlockerJumpAriaLabel(
  step: NextBlockerStep,
  t: Translator = getT("fleet"),
): string {
  const seat = formatSeatReference(step.target, t);
  return step.isFirst
    ? t("Jump to first blocker: {seat}", { seat })
    : t("Jump to next blocker ({current} of {total}): {seat}", {
        current: step.index + 1,
        total: step.total,
        seat,
      });
}
