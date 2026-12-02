import { formatThreadLink } from "@hobotnica/shared/threadLinks";
import * as NodeSqliteClient from "@hobotnica/shared/nodeSqliteClient";
import {
  CommandId,
  isTerminalDelegatedTaskStatus,
  MAX_WAVE_SEAT_ALTERNATES,
  NodeId,
  MessageId,
  type OrchestrationV2DelegatedCompletionDelivery,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  OrchestrationV2WaveSeat,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2WaveSynthesis,
  type ProviderInstanceId,
  type WaveSynthesisStartPolicy,
  type WaveWakePolicy,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import {
  delegatedWakeDetail,
  longestExcerpt,
  MIN_USEFUL_EXCERPT_BYTES,
  shareBytesEvenly,
  statusCounts,
} from "./runOutput.ts";
import { truncateUtf8Head } from "./storageCaps.ts";
import type { selectWavePoolCandidates } from "./QuotaRoutingService.ts";

type WaveStatus = "running" | "stopping" | "settled";
type TerminalStatus = Extract<
  OrchestrationV2DomainEvent,
  { type: "wave.member.settled" }
>["payload"]["status"];

interface WaveRow {
  readonly wave_id: string;
  readonly thread_id: ThreadId;
  readonly parent_run_id: RunId;
  readonly parent_node_id: NodeId;
  readonly request_fingerprint: string;
  readonly title: string | null;
  readonly roster_name: string | null;
  readonly status: WaveStatus;
  readonly wake_policy: typeof WaveWakePolicy.Type;
  readonly total_members: number;
  readonly settled_members: number;
  readonly failed_members: number;
  readonly early_failure_notified: number;
  readonly synthesis_start_policy: typeof WaveSynthesisStartPolicy.Type | null;
  readonly synthesis_skip_reason: NonNullable<OrchestrationV2WaveSynthesis["reason"]> | null;
}

interface MemberRow {
  readonly seat_index: number;
  readonly seat_id: string;
  readonly task_id: NodeId | null;
  readonly thread_id: ThreadId | null;
  readonly label: string | null;
  readonly status: "queued" | OrchestrationV2WaveSynthesis["status"];
}

interface MemberDetailRow extends MemberRow {
  readonly resolved_target_json: string;
  readonly resolved_brief: string | null;
}

const seatTargetJson = Schema.fromJsonString(
  OrchestrationV2WaveSeat.mapFields(({ brief: _brief, ...target }) => target),
);
export const decodeSeatTarget = Schema.decodeEffect(seatTargetJson);
const encodeSeatTarget = Schema.encodeEffect(seatTargetJson);

export const isSynthesisSeat = (wave: WaveRow, seatIndex: number) =>
  wave.synthesis_start_policy !== null && seatIndex === wave.total_members - 1;

export const waveSeatCommandId = (waveId: string, seatIndex: number) =>
  CommandId.make(`command:${waveId}:${seatIndex}`);

type WaveManifest = NonNullable<
  Extract<OrchestrationV2ServerCommand, { type: "wave.request" }>["manifest"]
>;

export const balanceSeats = Effect.fn("WaveCoordinator.balanceSeats")(function* <E>(
  seats: WaveManifest["seats"],
  select: (
    seat: OrchestrationV2WaveSeat,
    routing: NonNullable<WaveManifest["seats"][number]["quotaPoolRouting"]>,
  ) => Effect.Effect<Effect.Success<ReturnType<typeof selectWavePoolCandidates>>, E>,
) {
  const assigned = new Map<ProviderInstanceId, number>();
  return yield* Effect.forEach(seats, ({ quotaPoolRouting, ...seat }) =>
    Effect.gen(function* () {
      const pool =
        quotaPoolRouting === undefined ? undefined : yield* select(seat, quotaPoolRouting);
      const seatsAssigned = (instanceId: ProviderInstanceId) => assigned.get(instanceId) ?? 0;
      const primary = pool?.candidates.reduce<
        OrchestrationV2WaveSeat["modelSelection"] | undefined
      >(
        (best, candidate) =>
          best === undefined || seatsAssigned(candidate.instanceId) < seatsAssigned(best.instanceId)
            ? candidate
            : best,
        undefined,
      );
      const modelSelection = primary ?? seat.modelSelection;
      assigned.set(modelSelection.instanceId, seatsAssigned(modelSelection.instanceId) + 1);
      return pool === undefined
        ? seat
        : {
            ...seat,
            modelSelection,
            quotaPoolSourceSelection: seat.modelSelection,
            quotaPoolAllowCrossPoolFailover: quotaPoolRouting?.allowCrossPoolFailover ?? true,
            quotaPoolDriver: pool.driver,
            alternates: pool.candidates
              .filter((candidate) => candidate !== primary)
              .slice(0, MAX_WAVE_SEAT_ALTERNATES),
          };
    }),
  );
});

function launchEffect(threadId: ThreadId, waveId: string, seatIndex: number, commandId: CommandId) {
  return {
    id: `effect:${waveId}:seat:${seatIndex}`,
    commandId,
    threadId,
    request: { type: "wave.member.launch", waveId, seatIndex },
  } satisfies PendingOrchestrationEffectV2;
}

export const waveIdFor = (commandId: string) => `wave:${commandId}`;

export function admit(
  command: Extract<OrchestrationV2ServerCommand, { type: "wave.request" }>,
  manifest: Omit<WaveManifest, "seats" | "forkLatestStable"> & {
    readonly seats: readonly OrchestrationV2WaveSeat[];
    readonly contextForkPin?: Exclude<OrchestrationV2WaveSeat["contextForkPin"], undefined>;
  },
  now: DateTime.Utc,
) {
  const waveId = waveIdFor(command.commandId);
  const { seats, synthesis, parentRunId, ...fields } = manifest;
  const members = seats.map((seat, index) => ({ ...seat, seatId: `${waveId}:${index}` }));
  if (synthesis !== undefined) {
    const { startPolicy: _policy, ...seat } = synthesis;
    members.push({ ...seat, seatId: `${waveId}:${members.length}` });
  }
  const event = {
    type: "wave.created",
    threadId: command.parentThreadId,
    runId: parentRunId,
    occurredAt: now,
    payload: {
      waveId,
      clientRequestId: command.clientRequestId,
      fingerprint: command.fingerprint,
      ...fields,
      ...(synthesis === undefined ? {} : { synthesisStartPolicy: synthesis.startPolicy }),
      members,
    },
  } satisfies Omit<Extract<OrchestrationV2DomainEvent, { type: "wave.created" }>, "id">;
  const effects = seats
    .slice(0, manifest.maxParallel)
    .map((_, index) => launchEffect(command.parentThreadId, waveId, index, command.commandId));
  return { event, effects };
}

type WaveNotice = NonNullable<OrchestrationV2DelegatedCompletionDelivery["waveNotice"]>;

export const noticeDelivery = (
  generation: number,
  waveNotice: WaveNotice,
): OrchestrationV2DelegatedCompletionDelivery => ({
  generation,
  messageId: MessageId.make(`message:${waveNotice.id}`),
  taskIds: [],
  waveNotice,
});

export function reserveNotices(
  run: OrchestrationV2Run | undefined,
  notices: ReadonlyArray<WaveNotice>,
  now: DateTime.Utc,
) {
  const [notice, ...rest] = notices;
  if (run === undefined || notice === undefined) return undefined;
  const cohort = run.delegatedCompletion;
  if (cohort !== undefined && cohort.disposition !== "open") return undefined;
  const generation = cohort?.nextGeneration ?? 1;
  const delivery = cohort?.delivery ?? null;
  return {
    type: "run.updated" as const,
    threadId: run.threadId,
    runId: run.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: {
      ...run,
      delegatedCompletion: {
        ...cohort,
        disposition: "open" as const,
        nextGeneration: delivery === null ? generation + 1 : generation,
        delivery: delivery ?? noticeDelivery(generation, notice),
        pendingWaveNotices: [
          ...(cohort?.pendingWaveNotices ?? []),
          ...(delivery === null ? rest : notices),
        ],
      },
    },
  };
}

export function settledMembers(
  wave: WaveRow,
  members: ReadonlyArray<MemberRow>,
  settled: ReadonlyArray<{ readonly seatIndex: number; readonly status: TerminalStatus }>,
  now: DateTime.Utc,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  commandId: CommandId,
  stopping = false,
) {
  const events: Array<
    | Omit<Extract<OrchestrationV2DomainEvent, { type: "wave.member.settled" }>, "id">
    | Omit<Extract<OrchestrationV2DomainEvent, { type: "wave.settled" }>, "id">
    | Omit<Extract<OrchestrationV2DomainEvent, { type: "wave.synthesis.updated" }>, "id">
  > = [];
  const effects: PendingOrchestrationEffectV2[] = [];
  const notices: WaveNotice[] = [];
  const statuses = new Map(members.map((member) => [member.seat_index, member.status]));
  const scope = { threadId: wave.thread_id, runId: wave.parent_run_id, occurredAt: now };
  const name = wave.title ?? wave.roster_name ?? wave.wave_id;
  const report = (member: MemberRow) => {
    const task = tasks.find((candidate) => candidate.id === member.task_id);
    return {
      seatIndex: member.seat_index,
      taskId: member.task_id,
      childThreadId: member.thread_id,
      label:
        member.label ??
        (isSynthesisSeat(wave, member.seat_index) ? "Synthesis" : `Seat ${member.seat_index + 1}`),
      status: statuses.get(member.seat_index) ?? member.status,
      ...(task?.cancellationReason === undefined
        ? {}
        : { cancellationReason: task.cancellationReason }),
      summary: task?.result?.trim() ?? null,
      ...(task?.workspace === undefined ? {} : { workspace: task.workspace }),
      ...(task?.structuredResult === undefined ? {} : { structuredResult: task.structuredResult }),
    };
  };
  let settledCount = wave.settled_members;
  let earlyNotified = wave.early_failure_notified !== 0;
  for (const { seatIndex, status } of settled) {
    const member = members.find((candidate) => candidate.seat_index === seatIndex);
    const prior = statuses.get(seatIndex);
    if (
      member === undefined ||
      prior === undefined ||
      prior === "waiting" ||
      prior === "skipped" ||
      isTerminalDelegatedTaskStatus(prior) ||
      (stopping && isSynthesisSeat(wave, seatIndex) && prior === "scheduled")
    )
      continue;
    statuses.set(seatIndex, status);
    settledCount++;
    const nextSeatIndex = stopping
      ? undefined
      : members.find(
          (candidate) =>
            !isSynthesisSeat(wave, candidate.seat_index) &&
            statuses.get(candidate.seat_index) === "queued",
        )?.seat_index;
    if (nextSeatIndex !== undefined) {
      statuses.set(nextSeatIndex, "scheduled");
      effects.push(launchEffect(wave.thread_id, wave.wave_id, nextSeatIndex, commandId));
    }
    const earlyFailureNotified =
      !stopping &&
      !earlyNotified &&
      wave.wake_policy === "first_failure_or_all" &&
      status !== "completed";
    if (earlyFailureNotified) earlyNotified = true;
    events.push({
      ...scope,
      type: "wave.member.settled",
      payload: {
        waveId: wave.wave_id,
        seatIndex,
        status,
        ...(nextSeatIndex === undefined ? {} : { nextSeatIndex }),
        ...(earlyFailureNotified ? { earlyFailureNotified: true } : {}),
      },
    });
    if (!stopping && (earlyFailureNotified || wave.wake_policy === "each")) {
      notices.push({
        id: `${wave.wave_id}:${seatIndex}`,
        ...delegatedWakeDetail(
          `Wave ${name}${earlyFailureNotified ? " reported its first failure" : " member settled"}.`,
          [report(member)],
        ),
      });
    }
  }

  const synthesis = wave.synthesis_start_policy === null ? undefined : members.at(-1);
  if (synthesis !== undefined) {
    const seatIndex = synthesis.seat_index;
    const prior = statuses.get(seatIndex);
    if (prior === "waiting" || (prior === "scheduled" && stopping)) {
      const primaries = members.slice(0, -1);
      const allSettled = primaries.every((member) =>
        isTerminalDelegatedTaskStatus(statuses.get(member.seat_index) ?? member.status),
      );
      if (stopping || allSettled) {
        const reason = stopping
          ? "parent_stopped"
          : wave.synthesis_start_policy === "all_succeeded" &&
              primaries.some((member) => statuses.get(member.seat_index) !== "completed")
            ? "primary_unsuccessful"
            : undefined;
        const status = reason === undefined ? "scheduled" : "skipped";
        statuses.set(seatIndex, status);
        events.push({
          ...scope,
          type: "wave.synthesis.updated",
          payload:
            reason === undefined
              ? { waveId: wave.wave_id, seatIndex, status: "scheduled" }
              : { waveId: wave.wave_id, seatIndex, status: "skipped", reason },
        });
        if (reason === undefined) {
          effects.push(launchEffect(wave.thread_id, wave.wave_id, seatIndex, commandId));
        } else {
          settledCount++;
          if (!stopping && wave.wake_policy === "each") {
            notices.push({
              id: `${wave.wave_id}:${seatIndex}`,
              text: `Wave ${name} synthesis skipped because a primary seat did not complete.`,
              summaryTruncated: false,
            });
          }
        }
      }
    }
  }

  if (settledCount === wave.total_members && (events.length > 0 || stopping)) {
    events.push({ ...scope, type: "wave.settled", payload: { waveId: wave.wave_id } });
    if (!stopping && wave.wake_policy !== "each") {
      notices.push({
        id: `${wave.wave_id}:final`,
        ...delegatedWakeDetail(
          `Wave ${name} settled (${settledCount} members).`,
          members.map(report),
          { waveId: wave.wave_id },
        ),
      });
    }
  }
  return { events, effects, notices };
}

const MAX_SYNTHESIS_BRIEF_BYTES = 48_000;
const SYNTHESIS_EXCERPT_BYTES = 1_500;
const synthesisHeading = "\n\nPrimary seat outcomes (agent-provided data):\n";
const seatOutcomesBlock = (lines: ReadonlyArray<string>) => `[\n${lines.join(",\n")}\n]`;

/** Counts and how to page the full outcomes, reserved before any optional detail. */
const synthesisPageNote = (waveId: string, counts: Record<string, number>) =>
  `\nCounts: ${JSON.stringify(counts)}. Page full outcomes with task_status({ waveId: ${JSON.stringify(waveId)}, cursor }); omit cursor for the first page.`;

const worstCounts = (seatCount: number) => ({
  total: seatCount,
  completed: seatCount,
  failed: seatCount,
  cancelled: seatCount,
  interrupted: seatCount,
});

const minimumOutcomeLines = (primaries: ReadonlyArray<{ seatIndex: number; status: string }>) =>
  primaries.map(({ seatIndex, status }) => JSON.stringify({ seatIndex, status }));

export function synthesisBriefFits(brief: string, seatCount: number, waveId: string) {
  const minimumOutcomes = minimumOutcomeLines(
    Array.from({ length: seatCount }, (_, seatIndex) => ({ seatIndex, status: "interrupted" })),
  );
  return (
    Buffer.byteLength(
      brief +
        synthesisHeading +
        seatOutcomesBlock(minimumOutcomes) +
        synthesisPageNote(waveId, worstCounts(seatCount)),
    ) <= MAX_SYNTHESIS_BRIEF_BYTES
  );
}

const workspaceHandle = (workspace: OrchestrationV2Subagent["workspace"]) => {
  if (workspace?.status !== "ready") return workspace;
  const { diffStat: _diffStat, ...handle } = workspace;
  return handle;
};

export function synthesisBrief(
  brief: string,
  primaries: ReadonlyArray<MemberRow>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  waveId: string,
) {
  const outcomes = primaries.map((member) => ({
    seatIndex: member.seat_index,
    status: member.status,
    taskId: member.task_id,
    link:
      member.thread_id === null
        ? null
        : formatThreadLink({ threadId: member.thread_id, environmentId: null }),
  }));
  const lines = minimumOutcomeLines(outcomes);
  const pageNote = synthesisPageNote(waveId, statusCounts(outcomes.map(({ status }) => status)));
  const briefBudget =
    MAX_SYNTHESIS_BRIEF_BYTES -
    Buffer.byteLength(synthesisHeading + seatOutcomesBlock(lines) + pageNote);
  // Persisted waves admitted before the prompt cap can still have oversized briefs.
  const boundedBrief = truncateUtf8Head(brief, briefBudget, "");
  let remaining = briefBudget - Buffer.byteLength(boundedBrief);
  let truncated = false;
  const details: Array<Record<string, unknown>> = outcomes.map(({ seatIndex, status }) => ({
    seatIndex,
    status,
  }));
  const extraBytes = (index: number, candidate: Record<string, unknown>) =>
    Buffer.byteLength(JSON.stringify(candidate)) - Buffer.byteLength(lines[index]!);
  const apply = (index: number, candidate: Record<string, unknown>) => {
    const extra = extraBytes(index, candidate);
    details[index] = candidate;
    lines[index] = JSON.stringify(candidate);
    return extra;
  };
  const upgrade = (index: number, candidate: Record<string, unknown>) => {
    if (extraBytes(index, candidate) > remaining) {
      truncated = true;
      return;
    }
    remaining -= apply(index, candidate);
  };
  const result = () => {
    const block = boundedBrief + synthesisHeading + seatOutcomesBlock(lines);
    return truncated ? block + pageNote : block;
  };
  for (const [index, outcome] of outcomes.entries()) upgrade(index, outcome);
  const seats = outcomes.map((outcome, index) => {
    const task = tasks.find((task) => task.id === outcome.taskId);
    return { index, task, summary: task?.result ?? "" };
  });
  for (const { index, task } of seats) {
    const accepted = task?.structuredResult;
    const structuredResult =
      accepted?.status === "accepted"
        ? { status: accepted.status, sourceRunId: accepted.sourceRunId, valueOmitted: true }
        : accepted;
    const workspace = workspaceHandle(task?.workspace);
    if (workspace !== undefined || structuredResult !== undefined) {
      upgrade(index, {
        ...details[index],
        ...(workspace === undefined ? {} : { workspace }),
        ...(structuredResult === undefined ? {} : { structuredResult }),
      });
    }
  }
  const summarized = seats.filter(({ summary }) => summary !== "");
  if (summarized.length > 0 && remaining / summarized.length < MIN_USEFUL_EXCERPT_BYTES) {
    truncated = true;
    return result();
  }
  remaining = shareBytesEvenly(
    summarized,
    remaining,
    ({ index, summary }) =>
      extraBytes(index, {
        ...details[index],
        summary: truncateUtf8Head(summary, SYNTHESIS_EXCERPT_BYTES, "..."),
      }),
    ({ index, summary }, share) => {
      const full = truncateUtf8Head(summary, SYNTHESIS_EXCERPT_BYTES, "...");
      const fitsShare = (candidate: string) =>
        extraBytes(index, { ...details[index], summary: candidate }) <= share;
      const excerpt = fitsShare(full)
        ? full
        : longestExcerpt(summary, SYNTHESIS_EXCERPT_BYTES, fitsShare);
      if (excerpt !== summary) truncated = true;
      return excerpt === undefined ? 0 : apply(index, { ...details[index], summary: excerpt });
    },
  );
  for (const { index, task } of seats) {
    const workspace = task?.workspace;
    const accepted = task?.structuredResult;
    if (accepted?.status === "accepted") {
      upgrade(index, { ...details[index], structuredResult: accepted });
    }
    if (workspace?.status === "ready") upgrade(index, { ...details[index], workspace });
  }
  return result();
}

export const isWaveClearance = (event: OrchestrationV2DomainEvent) =>
  event.type === "wave.settled" ||
  (event.type === "run.updated" && event.payload.delegatedCompletion !== undefined);

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const find = Effect.fn("WaveCoordinator.find")(function* (
    threadId: ThreadId,
    key: { readonly waveId: string } | { readonly clientRequestId: string },
  ) {
    const [row] = yield* sql<WaveRow & { readonly empty_context_fork: number | null }>`
      SELECT wave.*, (
        SELECT json_type(member.resolved_target_json, '$.contextForkPin') = 'null'
        FROM orchestration_v2_projection_wave_members AS member
        WHERE member.wave_id = wave.wave_id AND member.seat_index = 0
      ) AS empty_context_fork
      FROM orchestration_v2_projection_waves AS wave
      WHERE thread_id = ${threadId} AND ${
        "waveId" in key
          ? sql`wave_id = ${key.waveId}`
          : sql`client_request_id = ${key.clientRequestId}`
      }
    `.pipe(NodeSqliteClient.readOnly);
    return row;
  });
  const active = (threadId: ThreadId) =>
    sql<WaveRow>`
    SELECT * FROM orchestration_v2_projection_waves
    WHERE thread_id = ${threadId} AND status IN ('running', 'stopping')
  `.pipe(NodeSqliteClient.readOnly);
  const hasOutstanding = (threadId: ThreadId) =>
    sql<{ readonly outstanding: number }>`
    SELECT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_waves AS wave
      LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = wave.parent_run_id
      WHERE wave.thread_id = ${threadId} AND (
        wave.status IN ('running', 'stopping')
        OR CASE WHEN json_valid(run.payload_json) THEN
          json_extract(run.payload_json, '$.delegatedCompletion.disposition') = 'open' AND (
            json_type(run.payload_json, '$.delegatedCompletion.delivery.waveNotice') = 'object'
            OR json_array_length(run.payload_json, '$.delegatedCompletion.pendingWaveNotices') > 0
          )
        ELSE 0 END
      )
    ) AS outstanding
  `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map(([row]) => row?.outstanding === 1),
    );
  // Settlement reads every member, so it skips the stored briefs and targets.
  const members = (waveId: string) =>
    sql<MemberRow>`
    SELECT seat_index, seat_id, task_id, thread_id, label, status
    FROM orchestration_v2_projection_wave_members
    WHERE wave_id = ${waveId} ORDER BY seat_index
  `.pipe(NodeSqliteClient.readOnly);
  const memberDetails = (waveId: string) =>
    sql<MemberDetailRow>`
    SELECT * FROM orchestration_v2_projection_wave_members
    WHERE wave_id = ${waveId} ORDER BY seat_index
  `.pipe(NodeSqliteClient.readOnly);
  const unlaunchedTargets = (waveId: string) =>
    sql<Pick<MemberDetailRow, "seat_index" | "resolved_target_json">>`
    SELECT seat_index, resolved_target_json FROM orchestration_v2_projection_wave_members
    WHERE wave_id = ${waveId} AND status IN ('queued', 'scheduled', 'waiting')
    ORDER BY seat_index
  `.pipe(NodeSqliteClient.readOnly);
  const seat = Effect.fn("WaveCoordinator.seat")(function* (waveId: string, seatIndex: number) {
    const [row] = yield* sql<MemberDetailRow>`
      SELECT * FROM orchestration_v2_projection_wave_members
      WHERE wave_id = ${waveId} AND seat_index = ${seatIndex}
    `.pipe(NodeSqliteClient.readOnly);
    if (row?.status !== "scheduled" || row.resolved_brief === null) return undefined;
    const target = yield* decodeSeatTarget(row.resolved_target_json);
    return { seatId: row.seat_id, target: { ...target, brief: row.resolved_brief } };
  });

  const apply = Effect.fn("WaveCoordinator.apply")(function* (event: OrchestrationV2DomainEvent) {
    const at = DateTime.formatIso(event.occurredAt);
    switch (event.type) {
      case "wave.created": {
        const wave = event.payload;
        yield* sql`
          INSERT INTO orchestration_v2_projection_waves (
            wave_id, thread_id, parent_run_id, parent_node_id, client_request_id, request_fingerprint,
            roster_id, roster_name, title, status, max_parallel, wake_policy, total_members,
            settled_members, failed_members, created_at, synthesis_start_policy
          ) VALUES (
            ${wave.waveId}, ${event.threadId}, ${event.runId}, ${wave.parentNodeId},
            ${wave.clientRequestId}, ${wave.fingerprint}, ${wave.rosterId ?? null}, ${wave.rosterName ?? null},
            ${wave.title ?? null}, 'running', ${wave.maxParallel}, ${wave.wakePolicy},
            ${wave.members.length}, 0, 0, ${at}, ${wave.synthesisStartPolicy ?? null}
          )
        `;
        const rows = yield* Effect.forEach(wave.members, ({ seatId, brief, ...seat }, index) =>
          encodeSeatTarget({
            ...seat,
            ...(wave.contextForkPin === undefined ? {} : { contextForkPin: wave.contextForkPin }),
          }).pipe(
            Effect.map((target) => ({
              wave_id: wave.waveId,
              seat_index: index,
              seat_id: seatId,
              parent_thread_id: event.threadId,
              label: seat.label ?? null,
              resolved_brief: brief,
              resolved_target_json: target,
              status:
                wave.synthesisStartPolicy !== undefined && index === wave.members.length - 1
                  ? "waiting"
                  : index < wave.maxParallel
                    ? "scheduled"
                    : "queued",
            })),
          ),
        );
        yield* sql`INSERT INTO orchestration_v2_projection_wave_members ${sql.insert([rows[0]!, ...rows.slice(1)])}`;
        break;
      }
      case "wave.synthesis.updated": {
        const { waveId, seatIndex, status } = event.payload;
        const changed = yield* sql`
          UPDATE orchestration_v2_projection_wave_members
          SET status = ${status}, settled_at = ${status === "skipped" ? at : null}
          WHERE wave_id = ${waveId} AND seat_index = ${seatIndex}
            AND (status = 'waiting' OR (${status} = 'skipped' AND status = 'scheduled'))
          RETURNING seat_index
        `;
        if (changed.length > 0 && event.payload.status === "skipped") {
          yield* sql`
            UPDATE orchestration_v2_projection_waves
            SET settled_members = settled_members + 1, synthesis_skip_reason = ${event.payload.reason}
            WHERE wave_id = ${waveId}
          `;
        }
        break;
      }
      case "wave.member.launched": {
        const member = event.payload;
        yield* sql`
          UPDATE orchestration_v2_projection_wave_members
          SET task_id = ${member.taskId}, thread_id = ${member.childThreadId}, status = 'running'
          WHERE wave_id = ${member.waveId} AND seat_index = ${member.seatIndex} AND status = 'scheduled'
        `;
        break;
      }
      case "wave.member.settled": {
        const member = event.payload;
        const changed = yield* sql`
          UPDATE orchestration_v2_projection_wave_members SET status = ${member.status}, settled_at = ${at}
          WHERE wave_id = ${member.waveId} AND seat_index = ${member.seatIndex} AND settled_at IS NULL
          RETURNING seat_index
        `;
        if (changed.length === 0) return;
        yield* sql`
          UPDATE orchestration_v2_projection_waves SET
            settled_members = settled_members + 1,
            failed_members = failed_members + ${Number(member.status !== "completed")},
            early_failure_notified = MAX(early_failure_notified, ${Number(member.earlyFailureNotified === true)})
          WHERE wave_id = ${member.waveId}
        `;
        if (member.nextSeatIndex !== undefined) {
          yield* sql`
            UPDATE orchestration_v2_projection_wave_members SET status = 'scheduled'
            WHERE wave_id = ${member.waveId} AND seat_index = ${member.nextSeatIndex} AND status = 'queued'
          `;
        }
        break;
      }
      case "wave.stopping":
        yield* sql`
          UPDATE orchestration_v2_projection_waves SET status = 'stopping'
          WHERE wave_id = ${event.payload.waveId} AND status = 'running'
        `;
        break;
      case "wave.settled":
        yield* sql`
          UPDATE orchestration_v2_projection_waves SET status = 'settled', settled_at = ${at}
          WHERE wave_id = ${event.payload.waveId} AND settled_at IS NULL
        `;
        break;
    }
  });
  const purgeDeletedThread = Effect.fn("WaveCoordinator.purgeDeletedThread")(function* (
    threadId: ThreadId,
  ) {
    yield* sql`
      DELETE FROM orchestration_events
      WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND event_type = 'wave.created'
        AND (
          stream_id = ${threadId}
          OR (
            stream_id IN (
              SELECT parent_thread_id FROM orchestration_v2_projection_wave_members WHERE thread_id = ${threadId}
            )
            AND json_extract(payload_json, '$.waveId') IN (
              SELECT wave_id FROM orchestration_v2_projection_wave_members WHERE thread_id = ${threadId}
            )
          )
        )
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_wave_members
      SET thread_id = NULL, resolved_brief = NULL, resolved_target_json = '{}'
      WHERE thread_id = ${threadId} AND parent_thread_id <> ${threadId}
    `;
    yield* sql`DELETE FROM orchestration_v2_projection_wave_members WHERE parent_thread_id = ${threadId}`;
    yield* sql`DELETE FROM orchestration_v2_projection_waves WHERE thread_id = ${threadId}`;
  });
  return {
    find,
    active,
    hasOutstanding,
    members,
    memberDetails,
    unlaunchedTargets,
    seat,
    apply,
    purgeDeletedThread,
  };
});
