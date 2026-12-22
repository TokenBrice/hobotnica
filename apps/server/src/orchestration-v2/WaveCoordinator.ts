import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import {
  CommandId,
  isTerminalDelegatedTaskStatus,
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
  type WaveSynthesisStartPolicy,
  type WaveWakePolicy,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import { delegatedWakeDetail } from "./runOutput.ts";
import { truncateUtf8Head } from "./storageCaps.ts";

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
  /** Non-null only on waves admitted with a synthesis seat before that seat was removed. */
  readonly synthesis_start_policy: typeof WaveSynthesisStartPolicy.Type | null;
  readonly synthesis_skip_reason: "primary_unsuccessful" | "parent_stopped" | null;
}

interface MemberRow {
  readonly seat_index: number;
  readonly seat_id: string;
  readonly task_id: NodeId | null;
  readonly thread_id: ThreadId | null;
  readonly label: string | null;
  readonly status: "queued" | "waiting" | "scheduled" | "running" | "skipped" | TerminalStatus;
}

interface MemberStateRow extends MemberRow {
  /** The label as admitted. `label` also says why an unlaunched seat failed. */
  readonly seat_label: string | null;
  readonly launch_failure_reason: string | null;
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

/** The trailing seat of a wave admitted with synthesis before upgrade; it never launches now. */
export const isLegacySynthesisSeat = (wave: WaveRow, seatIndex: number) =>
  wave.synthesis_start_policy !== null && seatIndex === wave.total_members - 1;

export const waveSeatCommandId = (waveId: string, seatIndex: number) =>
  CommandId.make(`command:${waveId}:${seatIndex}`);

type WaveManifest = NonNullable<
  Extract<OrchestrationV2ServerCommand, { type: "wave.request" }>["manifest"]
>;

function launchEffect(threadId: ThreadId, waveId: string, seatIndex: number, commandId: CommandId) {
  return {
    id: `effect:${waveId}:seat:${seatIndex}`,
    commandId,
    threadId,
    request: { type: "wave.member.launch", waveId, seatIndex },
  } satisfies PendingOrchestrationEffectV2;
}

const waveIdFor = (commandId: string) => `wave:${commandId}`;

export function admit(
  command: Extract<OrchestrationV2ServerCommand, { type: "wave.request" }>,
  manifest: Omit<WaveManifest, "seats" | "forkLatestStable"> & {
    readonly seats: readonly OrchestrationV2WaveSeat[];
    readonly contextForkPin?: Exclude<OrchestrationV2WaveSeat["contextForkPin"], undefined>;
  },
  now: DateTime.Utc,
) {
  const waveId = waveIdFor(command.commandId);
  const { seats, parentRunId, ...fields } = manifest;
  const members = seats.map((seat, index) => ({ ...seat, seatId: `${waveId}:${index}` }));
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

/** The row of a seat that failed before it had a task, when no reason was recorded. */
const WAVE_SEAT_NOT_LAUNCHED = "Seat did not launch.";
const LAUNCH_FAILURE_REASON_BYTES = 240;
// Wave pages cut labels to 96 bytes; a short name leaves room for the reason after it.
const FAILED_SEAT_NAME_BYTES = 32;

export const boundLaunchFailureReason = (reason: string) =>
  truncateUtf8Head(
    reason.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim(),
    LAUNCH_FAILURE_REASON_BYTES,
    "…",
  );

/** The launch failure being settled; `members` reports it before its event is stored. */
export const SettlingLaunchFailure = Context.Reference<
  { readonly waveId: string; readonly seatIndex: number; readonly reason: string } | undefined
>("hobotnica/orchestration-v2/WaveCoordinator/SettlingLaunchFailure", {
  defaultValue: () => undefined,
});

const unlaunchedLabel = (label: string | null, reason: string) =>
  `${label === null ? "" : `${truncateUtf8Head(label, FAILED_SEAT_NAME_BYTES, "…")}: `}did not launch: ${reason}`;

export function settledMembers(
  wave: WaveRow,
  members: ReadonlyArray<MemberStateRow>,
  settled: ReadonlyArray<{ readonly seatIndex: number; readonly status: TerminalStatus }>,
  now: DateTime.Utc,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  commandId: CommandId,
  stopping = false,
) {
  const events: Array<
    | Omit<Extract<OrchestrationV2DomainEvent, { type: "wave.member.settled" }>, "id">
    | Omit<Extract<OrchestrationV2DomainEvent, { type: "wave.settled" }>, "id">
  > = [];
  const effects: PendingOrchestrationEffectV2[] = [];
  const notices: WaveNotice[] = [];
  const statuses = new Map(members.map((member) => [member.seat_index, member.status]));
  const scope = { threadId: wave.thread_id, runId: wave.parent_run_id, occurredAt: now };
  const name = wave.title ?? wave.roster_name ?? wave.wave_id;
  const report = (member: MemberStateRow) => {
    const task = tasks.find((candidate) => candidate.id === member.task_id);
    const status = statuses.get(member.seat_index) ?? member.status;
    return {
      seatIndex: member.seat_index,
      taskId: member.task_id,
      childThreadId: member.thread_id,
      ...(member.seat_label === null ? {} : { label: member.seat_label }),
      status,
      ...(task?.cancellationReason === undefined
        ? {}
        : { cancellationReason: task.cancellationReason }),
      summary:
        member.task_id === null && status === "failed"
          ? (member.launch_failure_reason ?? WAVE_SEAT_NOT_LAUNCHED)
          : (task?.result?.trim() ?? null),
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
      isTerminalDelegatedTaskStatus(prior)
    )
      continue;
    statuses.set(seatIndex, status);
    settledCount++;
    const nextSeatIndex = stopping
      ? undefined
      : members.find((candidate) => statuses.get(candidate.seat_index) === "queued")?.seat_index;
    if (nextSeatIndex !== undefined) {
      statuses.set(nextSeatIndex, "scheduled");
      effects.push(launchEffect(wave.thread_id, wave.wave_id, nextSeatIndex, commandId));
    }
    const earlyFailureNotified =
      !stopping &&
      !earlyNotified &&
      settledCount < wave.total_members &&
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
        ...(status === "failed" && member.task_id === null && member.launch_failure_reason !== null
          ? { launchFailureReason: member.launch_failure_reason }
          : {}),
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
          { waveId: wave.wave_id, partial: true },
        ),
      });
    }
  }

  // A legacy synthesis seat waits on the primaries, then settles as cancelled without launching.
  const legacySynthesis = wave.synthesis_start_policy === null ? undefined : members.at(-1);
  if (legacySynthesis !== undefined) {
    const seatIndex = legacySynthesis.seat_index;
    const prior = statuses.get(seatIndex);
    const primariesSettled = members
      .slice(0, -1)
      .every((member) =>
        isTerminalDelegatedTaskStatus(statuses.get(member.seat_index) ?? member.status),
      );
    if ((prior === "waiting" || prior === "scheduled") && (stopping || primariesSettled)) {
      statuses.set(seatIndex, "cancelled");
      settledCount++;
      events.push({
        ...scope,
        type: "wave.member.settled",
        payload: { waveId: wave.wave_id, seatIndex, status: "cancelled" },
      });
      if (!stopping && wave.wake_policy === "each") {
        notices.push({
          id: `${wave.wave_id}:${seatIndex}`,
          ...delegatedWakeDetail(`Wave ${name} member settled.`, [report(legacySynthesis)], {
            waveId: wave.wave_id,
            partial: true,
          }),
        });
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
  const members = Effect.fn("WaveCoordinator.members")(function* (waveId: string) {
    const rows = yield* sql<Omit<MemberStateRow, "seat_label">>`
      SELECT seat_index, seat_id, task_id, thread_id, label, status,
        CASE WHEN status = 'failed' AND task_id IS NULL
          THEN json_extract(resolved_target_json, '$.launchFailureReason') END AS launch_failure_reason
      FROM orchestration_v2_projection_wave_members
      WHERE wave_id = ${waveId} ORDER BY seat_index
    `.pipe(NodeSqliteClient.readOnly);
    const settling = yield* SettlingLaunchFailure;
    return rows.map((row): MemberStateRow => {
      const reason =
        settling?.waveId === waveId && settling.seatIndex === row.seat_index
          ? settling.reason
          : row.launch_failure_reason;
      return {
        ...row,
        seat_label: row.label,
        label: reason === null ? row.label : unlaunchedLabel(row.label, reason),
        launch_failure_reason: reason,
      };
    });
  });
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
      // Replay-only: waves recorded before synthesis seats were removed.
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
            ${
              member.launchFailureReason === undefined
                ? sql``
                : sql`, resolved_target_json = json_set(
                    resolved_target_json, '$.launchFailureReason', ${member.launchFailureReason}
                  )`
            }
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
