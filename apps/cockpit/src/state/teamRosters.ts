import type {
  WireProviderOptionSelection,
  WireProviderStatus,
  WireSelectProviderOptionDescriptor,
  WireTeamRoster,
  WireTeamRosterSeat,
} from "@hobotnica/contracts/cockpitWireTypes";

import type { FleetWaveGroup } from "./fleetReducer.ts";
import { getT } from "../i18n/index.ts";
import { EFFORT_OPTION_IDS, resolveModelOptionDescriptors } from "./providerOptions.ts";

// Mirrors MAX_WAVE_SEATS in @hobotnica/contracts (cockpit imports contracts as types only).
export const MAX_ROSTER_SEATS = 100;
// Mirrors MAX_EACH_WAKE_SEATS in @hobotnica/contracts.
const MAX_EACH_WAKE_SEATS = 20;

export interface RosterDraft {
  readonly id: string;
  readonly idTouched: boolean;
  readonly name: string;
  readonly keywordsText: string;
  readonly maxParallelText: string;
  readonly seats: ReadonlyArray<WireTeamRosterSeat>;
  readonly wakePolicy?: WireTeamRoster["wakePolicy"];
}

export function rosterSeatCount(roster: Pick<WireTeamRoster, "seats">): number {
  return roster.seats.reduce((total, seat) => total + (seat.count ?? 1), 0);
}

export function slugifyRosterId(name: string): string {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
}

export function availableRosterId(id: string, rosters: ReadonlyArray<WireTeamRoster>): string {
  const used = new Set(rosters.map((roster) => roster.id));
  if (!used.has(id)) return id;
  let candidate = `${id}-copy`;
  for (let index = 2; used.has(candidate); index += 1) candidate = `${id}-copy-${index}`;
  return candidate;
}

export function parseRosterKeywords(raw: string): ReadonlyArray<string> {
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const entry of raw.split(",")) {
    const keyword = entry.trim();
    if (keyword.length === 0 || seen.has(keyword.toLowerCase())) continue;
    seen.add(keyword.toLowerCase());
    keywords.push(keyword);
  }
  return keywords;
}

export function genericRosterKeywords(keywords: ReadonlyArray<string>): ReadonlyArray<string> {
  return keywords.filter((keyword) => !/\s/u.test(keyword) && keyword.length < 6);
}

export function draftFromRoster(roster: WireTeamRoster): RosterDraft {
  return {
    id: roster.id,
    idTouched: true,
    name: roster.name,
    keywordsText: roster.keywords.join(", "),
    maxParallelText: roster.maxParallel === undefined ? "" : String(roster.maxParallel),
    seats: roster.seats,
    ...(roster.wakePolicy === undefined ? {} : { wakePolicy: roster.wakePolicy }),
  };
}

export function rosterFromDraft(draft: RosterDraft): WireTeamRoster {
  const maxParallel = Number(draft.maxParallelText);
  return {
    id: draft.id.trim(),
    name: draft.name.trim(),
    keywords: parseRosterKeywords(draft.keywordsText),
    seats: draft.seats.map((seat) => {
      const { count, target, ...rest } = seat;
      return {
        ...rest,
        ...(count === undefined ? {} : { count }),
        ...(target === undefined ? {} : { target }),
      };
    }),
    ...(draft.maxParallelText.trim().length > 0 && Number.isFinite(maxParallel)
      ? { maxParallel }
      : {}),
    ...(draft.wakePolicy === undefined ? {} : { wakePolicy: draft.wakePolicy }),
  };
}

export function validateRosterDraft(
  draft: RosterDraft,
  otherRosters: ReadonlyArray<WireTeamRoster>,
): string | null {
  // Callers validate during render, so the message follows the current interface language.
  const t = getT("preferences");
  const roster = rosterFromDraft(draft);
  if (roster.name.length === 0) return t("Name is required.");
  if (roster.id.length === 0) return t("ID is required.");
  if (otherRosters.some((other) => other.id === roster.id)) {
    return t('Another roster already uses the ID "{id}".', { id: roster.id });
  }
  if (roster.keywords.length === 0) return t("Add at least one keyword.");
  if (roster.seats.length === 0) return t("Add at least one seat.");
  if (roster.seats.some((seat) => !Number.isInteger(seat.count ?? 1) || (seat.count ?? 1) < 1)) {
    return t("Seat counts must be positive whole numbers.");
  }
  if (rosterSeatCount(roster) > MAX_ROSTER_SEATS) {
    return t("A roster can expand to at most {max} seats.", { max: MAX_ROSTER_SEATS });
  }
  if (roster.wakePolicy === "each" && rosterSeatCount(roster) > MAX_EACH_WAKE_SEATS) {
    return t("Waking after each seat allows at most {max} seats.", { max: MAX_EACH_WAKE_SEATS });
  }
  if (
    draft.maxParallelText.trim().length > 0 &&
    (!Number.isInteger(roster.maxParallel) || (roster.maxParallel ?? 0) < 1)
  ) {
    return t("Max parallel must be a positive whole number.");
  }
  return null;
}

export function nextSeatId(seats: ReadonlyArray<WireTeamRosterSeat>): string {
  const used = new Set(seats.map((seat) => seat.id));
  let index = seats.length + 1;
  while (used.has(`seat-${index}`)) index += 1;
  return `seat-${index}`;
}

export function reasoningDescriptorFor(
  provider: WireProviderStatus | null,
  model: string | undefined,
): WireSelectProviderOptionDescriptor | null {
  if (provider === null) return null;
  const selects = resolveModelOptionDescriptors(provider, model).filter(
    (descriptor): descriptor is WireSelectProviderOptionDescriptor => descriptor.type === "select",
  );
  return (
    selects.find((descriptor) => descriptor.role === "reasoning") ??
    selects.find((descriptor) => EFFORT_OPTION_IDS.has(descriptor.id)) ??
    null
  );
}

export interface RosterSourceAgent {
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly effort: string | null;
}

// Keep only reusable configuration. Wave cards can unmount or refresh while the editor is open.
export function rosterTargetForWave(threadId: string, wave: FleetWaveGroup) {
  return {
    threadId,
    waveId: wave.waveId,
    agents: wave.agents.map(({ providerInstanceId, model, effort }) => ({
      providerInstanceId,
      model,
      effort,
    })),
    defaultName: wave.agents.find((agent) => agent.rosterName)?.rosterName ?? "",
  };
}

export function seatsFromAgents(
  agents: ReadonlyArray<RosterSourceAgent>,
  providers: ReadonlyArray<WireProviderStatus>,
): ReadonlyArray<WireTeamRosterSeat> {
  const seats = new Map<string, WireTeamRosterSeat>();
  for (const agent of agents) {
    const provider =
      providers.find((entry) => entry.instanceId === agent.providerInstanceId) ?? null;
    const model = agent.model ?? undefined;
    const descriptor = agent.effort === null ? null : reasoningDescriptorFor(provider, model);
    const options: ReadonlyArray<WireProviderOptionSelection> =
      descriptor !== null && agent.effort !== null
        ? [{ id: descriptor.id, value: agent.effort }]
        : [];
    const key = JSON.stringify([agent.providerInstanceId, model, options]);
    const existing = seats.get(key);
    if (existing !== undefined) {
      seats.set(key, { ...existing, count: (existing.count ?? 1) + 1 });
      continue;
    }
    seats.set(key, {
      id: `seat-${seats.size + 1}`,
      count: 1,
      ...(agent.providerInstanceId === null && model === undefined
        ? {}
        : {
            target: {
              ...(agent.providerInstanceId === null
                ? {}
                : { providerInstanceId: agent.providerInstanceId }),
              ...(model === undefined ? {} : { model }),
              ...(options.length > 0 ? { options } : {}),
            },
          }),
    });
  }
  return [...seats.values()];
}
