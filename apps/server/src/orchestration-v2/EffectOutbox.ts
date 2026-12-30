import {
  CheckpointScopeId,
  CommandId,
  MessageId,
  ModelSelection,
  RuntimeMode,
  ProviderInteractionMode,
  NodeId,
  NonNegativeInt,
  ProviderSessionId,
  RunAttemptId,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  UserInputAttachments,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { forkParked } from "../serverActivation.ts";

// The pending attempt identifies the restart even after its provider thread has been rebound.
export const restartEffectId = (attemptId: RunAttemptId) =>
  `effect:provider-turn.restart:${attemptId}`;

export const OrchestrationEffectRequestV2 = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("wave.member.launch"),
    waveId: Schema.String,
    seatIndex: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literals(["wave.member.prepare", "run.workspace.prepare"]),
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-runtime.continue"),
    sourceRunId: RunId,
    processLossCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    /** Set when the provider process exited under a live server; absent means a server restart. */
    cause: Schema.optional(Schema.Literal("provider_exit")),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.detach"),
    providerSessionId: ProviderSessionId,
    detail: Schema.optional(Schema.String),
    revokeMcpCredential: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-model-selection"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    modelSelection: ModelSelection,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-thread-title"),
    title: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.start"),
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.interrupt"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    subagent: Schema.optional(Schema.Struct({ id: NodeId, nativeTaskId: Schema.String })),
    restart: Schema.optional(
      Schema.Struct({
        runId: RunId,
        attemptId: RunAttemptId,
        interruptedAttemptId: RunAttemptId,
        replacementProviderSessionId: Schema.optional(ProviderSessionId),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.steer"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    modelSelection: Schema.optional(ModelSelection),
    steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.restart"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    interruptedAttemptId: RunAttemptId,
    runId: RunId,
    sessionTransition: Schema.optional(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("replace"),
          replacementProviderSessionId: ProviderSessionId,
        }),
        Schema.Struct({ type: Schema.Literal("detach") }),
      ]),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime-request.respond"),
    providerSessionId: ProviderSessionId,
    requestId: RuntimeRequestId,
    decision: Schema.optional(ProviderApprovalDecision),
    feedback: Schema.optional(Schema.String),
    answers: Schema.optional(ProviderUserInputAnswers),
    attachmentsByQuestionId: Schema.optional(UserInputAttachments),
  }),
  Schema.Struct({
    type: Schema.Literal("run.finalize"),
    runId: RunId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("run.finalize.recheck"),
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("preview.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.settle-cleanup"),
    settledAtMs: Schema.Int,
    scriptClaimed: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("attachment.cleanup"),
    attachmentIds: Schema.Array(Schema.String),
    skipReferenced: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-content.purge"),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-title.generate"),
    kind: Schema.Union([
      Schema.Struct({ type: Schema.Literal("initial"), messageId: MessageId }),
      Schema.Struct({ type: Schema.Literal("regenerate") }),
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated-tasks.stop"),
    modeLimit: Schema.optionalKey(
      Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
    ),
    ownerRunIds: Schema.optional(Schema.Array(RunId)),
    waveId: Schema.optional(Schema.String),
    reason: Schema.optional(Schema.String),
  }),
]);
export type OrchestrationEffectRequestV2 = typeof OrchestrationEffectRequestV2.Type;

export const PROCESS_LOSS_EFFECT_RECOVERY = {
  "wave.member.launch": "replay_safe",
  "wave.member.prepare": "replay_safe",
  "run.workspace.prepare": "replay_safe",
  "provider-runtime.continue": "replay_safe",
  "provider-session.detach": "replay_safe",
  "provider-session.apply-model-selection": "process_bound",
  "provider-session.apply-thread-title": "process_bound",
  "provider-turn.start": "process_bound",
  "provider-turn.interrupt": "process_bound",
  "provider-turn.steer": "process_bound",
  "provider-turn.restart": "process_bound",
  "runtime-request.respond": "process_bound",
  "run.finalize": "replay_safe",
  "run.finalize.recheck": "replay_safe",
  "preview.cleanup": "replay_safe",
  "thread.settle-cleanup": "replay_safe",
  "attachment.cleanup": "replay_safe",
  "thread-content.purge": "replay_safe",
  "thread-title.generate": "replay_safe",
  "delegated-tasks.stop": "replay_safe",
} as const satisfies Record<OrchestrationEffectRequestV2["type"], "process_bound" | "replay_safe">;

type EffectTypeForRecovery<K extends "process_bound" | "replay_safe"> = {
  [
    T in keyof typeof PROCESS_LOSS_EFFECT_RECOVERY
  ]: (typeof PROCESS_LOSS_EFFECT_RECOVERY)[T] extends K ? T : never;
}[keyof typeof PROCESS_LOSS_EFFECT_RECOVERY];

export const REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS: ReadonlyArray<
  EffectTypeForRecovery<"replay_safe">
> = (
  Object.keys(PROCESS_LOSS_EFFECT_RECOVERY) as Array<keyof typeof PROCESS_LOSS_EFFECT_RECOVERY>
).filter(
  (type): type is EffectTypeForRecovery<"replay_safe"> =>
    PROCESS_LOSS_EFFECT_RECOVERY[type] === "replay_safe",
);

export const PROCESS_BOUND_EFFECT_TYPES: ReadonlyArray<EffectTypeForRecovery<"process_bound">> = (
  Object.keys(PROCESS_LOSS_EFFECT_RECOVERY) as Array<keyof typeof PROCESS_LOSS_EFFECT_RECOVERY>
).filter(
  (type): type is EffectTypeForRecovery<"process_bound"> =>
    PROCESS_LOSS_EFFECT_RECOVERY[type] === "process_bound",
);

export const OrchestrationEffectStatusV2 = Schema.Literals([
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type OrchestrationEffectStatusV2 = typeof OrchestrationEffectStatusV2.Type;

/** Effects a thread deletion enqueues. One that failed marks the deletion as incomplete, so the thread's worktree stays. */
export const DELETION_CLEANUP_EFFECT_TYPES = [
  "provider-session.detach",
  "preview.cleanup",
  "attachment.cleanup",
  "thread-content.purge",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

/** Receipts deduplicate retries, and restart re-enqueues need far less than a week. Failed deletion cleanup is kept past it. */
export const SETTLED_EFFECT_RETENTION = Duration.days(7);
const PRUNE_BATCH_SIZE = 500;

export interface OrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly status: OrchestrationEffectStatusV2;
  readonly attemptCount: number;
  readonly availableAt: string;
  readonly leaseOwner: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly lastError: string | null;
}

export interface PendingOrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly availableAt?: DateTime.Utc;
}

export class EffectOutboxError extends Schema.TaggedError<EffectOutboxError>()(
  "EffectOutboxError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Orchestration effect outbox ${this.operation} failed${this.effectId === undefined ? "" : ` for ${this.effectId}`}.`;
  }
}

const isEffectOutboxError = Schema.is(EffectOutboxError);

export interface SettlementScriptCoUser {
  readonly threadId: ThreadId;
  readonly settledAtMs: number;
}

export interface EffectOutboxV2Shape {
  readonly withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly withDrainFence: EffectOutboxV2Shape["withAdmission"];
  readonly draining: Effect.Effect<boolean, EffectOutboxError>;

  readonly awaitAvailable: Effect.Effect<void>;
  readonly notifyAvailable: (count?: number) => Effect.Effect<void>;
  /** Persist rows only. Notify workers after the surrounding transaction commits. */
  readonly enqueue: (
    effects: ReadonlyArray<PendingOrchestrationEffectV2>,
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly get: (
    effectId: string,
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly listByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  /** A message's first steer effect: it records which runs were queued before the message. */
  readonly firstSteer: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  /** True while the run's wave or workspace preparation is still pending or running in the outbox. */
  readonly ownsWavePreparation: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  /**
   * Whether the run's delegated start waits behind its instance's in-flight limit, counting a run
   * still preparing its checkout as joining the back of the queue.
   */
  readonly awaitsDelegatedAdmission: (runId: RunId) => Effect.Effect<boolean, EffectOutboxError>;
  /** Threads whose pending delegated start is currently held behind capacity or a server drain. */
  readonly listThreadsAwaitingDelegatedAdmission: Effect.Effect<
    ReadonlySet<ThreadId>,
    EffectOutboxError
  >;
  /** Registers a coalescing wakeup for changes that may alter delegated admission queuing. */
  readonly watchAdmissionChanges: Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
  readonly hasUnclaimedProviderStart: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly hasUnsettledWork: (threadId: ThreadId) => Effect.Effect<boolean, EffectOutboxError>;
  readonly hasUnsettledSteer: (threadId: ThreadId) => Effect.Effect<boolean, EffectOutboxError>;
  readonly listDelegatedStopCommands: (
    threadId: ThreadId,
    ownerRunId: RunId,
    waveId: string | undefined,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly commandId: CommandId; readonly unsettled: boolean }>,
    EffectOutboxError
  >;
  readonly cancelUnsettled: (input: {
    readonly threadId: ThreadId;
    readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
    readonly reason: string;
    readonly preserveUnclaimedHeldStarts?: boolean;
  }) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  readonly signalCancellations: (effectIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly awaitCancellation: (effectId: string) => Effect.Effect<void>;
  readonly clearCancellation: (effectId: string) => Effect.Effect<void>;
  /** Resolves once the effect is neither pending nor running, or right away when it does not exist. */
  readonly awaitSettled: (effectId: string) => Effect.Effect<void, EffectOutboxError>;
  readonly setSettlementScriptClaim: (
    effectId: string,
    workerId: string,
    claimed: boolean,
    settledCoUsers?: ReadonlyArray<SettlementScriptCoUser>,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  /**
   * Settles effects a previous process left behind. The process-bound ones of a quarantined thread
   * keep their status and claims, and this process never claims or waits on them.
   */
  readonly reconcileAfterProcessLoss: (input?: {
    readonly quarantinedThreadIds: ReadonlyArray<ThreadId>;
  }) => Effect.Effect<{ readonly requeued: number; readonly cancelled: number }, EffectOutboxError>;
  /**
   * Effect ids of the provider starts the last `reconcileAfterProcessLoss` quarantined, whatever
   * their status is now.
   */
  readonly quarantinedStartIds: Effect.Effect<ReadonlyArray<string>>;
  readonly claimNext: (input: {
    readonly workerId: string;
    readonly excludeRestartContinuations?: boolean;
    readonly maxRunningTitleGenerations?: number;
  }) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly nextClaimableAt: (input?: {
    readonly maxRunningTitleGenerations?: number;
  }) => Effect.Effect<Option.Option<DateTime.Utc>, EffectOutboxError>;
  readonly succeed: (input: {
    readonly effectId: string;
    readonly workerId: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly retry: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly error: string;
    readonly delayMs: number;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly fail: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly error: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly pruneSettled: Effect.Effect<number, EffectOutboxError>;
}

export class EffectOutboxV2 extends Context.Service<EffectOutboxV2, EffectOutboxV2Shape>()(
  "hobotnica/orchestration-v2/EffectOutbox/EffectOutboxV2",
) {}

type EffectRow = {
  readonly effect_id: string;
  readonly command_id: string;
  readonly thread_id: string;
  readonly effect_type: string;
  readonly payload_json: string;
  readonly status: string;
  readonly attempt_count: number;
  readonly available_at: string;
  readonly lease_owner: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly last_error: string | null;
};

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));
const encodeSettlementScriptCoUsers = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ threadId: ThreadId, settledAtMs: Schema.Int })),
  ),
);
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const rowToEffect = (row: EffectRow) =>
  decodeRequest(row.payload_json).pipe(
    Effect.map((request): OrchestrationEffectV2 => ({
      id: row.effect_id,
      commandId: CommandId.make(row.command_id),
      threadId: ThreadId.make(row.thread_id),
      request,
      status: row.status as OrchestrationEffectStatusV2,
      attemptCount: row.attempt_count,
      availableAt: row.available_at,
      leaseOwner: row.lease_owner,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      lastError: row.last_error,
    })),
  );

export const layer: Layer.Layer<EffectOutboxV2, never, SqlClient.SqlClient> = Layer.effect(
  EffectOutboxV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const available = yield* Queue.dropping<void>(64);
    const admissionWatchers = new Set<Queue.Queue<void>>();
    const notifyAdmissionWatchers = Effect.suspend(() =>
      admissionWatchers.size === 0
        ? Effect.void
        : Effect.forEach([...admissionWatchers], (watcher) => Queue.offer(watcher, undefined), {
            discard: true,
          }),
    );
    const admissionPermits = 64;
    const admission = yield* Semaphore.make(admissionPermits);
    const admissionGate = yield* Semaphore.make(1);
    // Once a final check is queued, new readers cannot keep its permits perpetually occupied.
    const admit = <A, E, R>(permits: number, effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Scope.make(),
        (scope) =>
          admissionGate
            .withPermit(admission.takeScoped(permits).pipe(Scope.provide(scope)))
            .pipe(Effect.andThen(effect)),
        Scope.close,
      );
    const admissionOwners = new Set<number>();
    const withAdmission: EffectOutboxV2Shape["withAdmission"] = (effect) =>
      Effect.withFiber((fiber) =>
        admissionOwners.has(fiber.id)
          ? effect
          : admit(
              1,
              Effect.sync(() => {
                admissionOwners.add(fiber.id);
              }).pipe(
                Effect.andThen(effect),
                Effect.ensuring(
                  Effect.sync(() => {
                    admissionOwners.delete(fiber.id);
                  }),
                ),
              ),
            ),
      );
    const drainRow = sql<{ readonly draining: number }>`
      SELECT draining FROM server_drain_state WHERE id = 1
    `;
    const draining = drainRow.pipe(
      NodeSqliteClient.readOnly,
      Effect.map(([row]) => row?.draining === 1),
      Effect.mapError((cause) => new EffectOutboxError({ operation: "read drain state", cause })),
    );

    const cancellationSignals = new Map<string, Deferred.Deferred<void>>();
    // Quota continuations and delegated starts awaiting admission outlive the process that queued them.
    const unclaimedHeldStart = sql`
      status = 'pending' AND attempt_count = 0 AND effect_type = 'provider-turn.start'
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs run
        WHERE run.run_id = CASE WHEN json_valid(orchestration_v2_effect_outbox.payload_json)
            THEN json_extract(orchestration_v2_effect_outbox.payload_json, '$.runId') END
          AND run.status = 'starting'
          AND CASE WHEN json_valid(run.payload_json)
            THEN COALESCE(json_type(run.payload_json, '$.usageLimitContinuationOfRunId') = 'text', 0)
              OR COALESCE(json_type(run.payload_json, '$.delegatedAdmissionLimit') = 'integer', 0)
            ELSE 0 END
      )
    `;
    let quarantinedEffectIds: ReadonlyArray<string> = [];
    let quarantinedStartIds: ReadonlyArray<string> = [];
    const notQuarantined = (column: Statement.Fragment) =>
      quarantinedEffectIds.length === 0
        ? sql`1 = 1`
        : sql`${column} NOT IN ${sql.in(quarantinedEffectIds)}`;
    // No process is running these starts, so their runs must not hold a healthy seat's slot.
    const notQuarantinedStart = (runId: Statement.Fragment) =>
      quarantinedEffectIds.length === 0
        ? sql``
        : sql`AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_effect_outbox AS held
            WHERE held.effect_id IN ${sql.in(quarantinedEffectIds)}
              AND held.effect_type = 'provider-turn.start'
              AND held.status IN ('pending', 'running')
              AND CASE WHEN json_valid(held.payload_json)
                THEN json_extract(held.payload_json, '$.runId') END = ${runId}
          )`;
    const settledSignals = new Map<
      string,
      { readonly signal: Deferred.Deferred<void>; waiters: number }
    >();
    const signalSettled = (effectIds: ReadonlyArray<string>) =>
      Effect.forEach(
        effectIds,
        (effectId) => {
          const entry = settledSignals.get(effectId);
          if (entry === undefined) return Effect.void;
          settledSignals.delete(effectId);
          return Deferred.succeed(entry.signal, undefined);
        },
        { discard: true },
      );
    const notifyAvailable = (count = 1) =>
      Queue.offerAll(
        available,
        Array.from({ length: Math.min(64, Math.max(0, Math.floor(count))) }, () => undefined),
      ).pipe(Effect.andThen(count > 0 ? notifyAdmissionWatchers : Effect.void), Effect.asVoid);
    // A start already planned in the active projection has been admitted.
    const drainEligible = (row: "candidate" | "active") => {
      const type = sql(`${row}.effect_type`);
      const payload = sql(`${row}.payload_json`);
      return sql`(
        NOT EXISTS (SELECT 1 FROM server_drain_state WHERE id = 1 AND draining = 1)
        OR (
          ${type} NOT IN (
            'provider-turn.start', 'provider-turn.restart', 'wave.member.prepare', 'run.workspace.prepare',
            'wave.member.launch', 'provider-runtime.continue'
          )
        )
        OR (
          ${type} IN ('provider-turn.start', 'provider-turn.restart', 'wave.member.prepare', 'run.workspace.prepare')
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS admitted
            WHERE admitted.run_id = CASE WHEN json_valid(${payload})
                THEN json_extract(${payload}, '$.runId') END
              AND admitted.status IN ('preparing', 'starting', 'running', 'waiting')
          )
        )
      )`;
    };
    // Retry backoff must block later effects so turns cannot race a pending rollback.
    const claimableCandidatePredicate = (
      availableBefore?: string,
      excludeRestartContinuations = false,
      maxRunningTitleGenerations?: number,
    ) =>
      sql`
        ${
          availableBefore === undefined
            ? sql`1 = 1`
            : sql`candidate.available_at <= ${availableBefore}`
        }
        AND candidate.status = 'pending'
        AND ${notQuarantined(sql`candidate.effect_id`)}
        AND ${drainEligible("candidate")}
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_v2_effect_outbox AS active
          WHERE active.thread_id = candidate.thread_id
            -- Implied by the OR below, but only this spelling seeks the thread/status index.
            AND active.status IN ('pending', 'running')
            AND ${notQuarantined(sql`active.effect_id`)}
            AND (
              active.status = 'running'
              OR (
                active.status = 'pending'
                AND (
                  (active.effect_type = 'run.finalize.recheck' AND candidate.effect_type != 'run.finalize.recheck')
                  OR (
                    active.rowid < candidate.rowid
                    AND (candidate.effect_type != 'run.finalize.recheck' OR active.effect_type = 'run.finalize.recheck')
                  )
                )
                AND ${drainEligible("active")}
                AND ${
                  excludeRestartContinuations
                    ? sql`active.effect_type != 'provider-runtime.continue'`
                    : sql`1 = 1`
                }
              )
            )
            AND (
              (
                candidate.effect_type = 'thread-title.generate'
                AND active.effect_type = 'thread-title.generate'
              )
              OR
              (
                candidate.effect_type != 'thread-title.generate'
                AND active.effect_type != 'thread-title.generate'
              )
            )
            -- A provider may hold a steer until its subagents finish. Stop can overtake it;
            -- any unread message is requeued when the turn ends.
            AND NOT (
              candidate.effect_type = 'provider-turn.interrupt'
              AND active.effect_type = 'provider-turn.steer'
            )
        )
        AND ${
          maxRunningTitleGenerations === undefined
            ? sql`1 = 1`
            : sql`(
                candidate.effect_type != 'thread-title.generate'
                OR (
                  SELECT COUNT(*)
                  FROM orchestration_v2_effect_outbox AS running_title
                  WHERE running_title.status = 'running'
                    AND running_title.effect_type = 'thread-title.generate'
                ) < ${maxRunningTitleGenerations}
              )`
        }
      `;

    // One malformed row must not make json_extract throw for every claim sharing this CTE.
    const delegatingParent = sql`COALESCE(
      CASE WHEN json_valid(thread.payload_json)
        THEN json_extract(thread.payload_json, '$.lineage.parentThreadId') END,
      run.thread_id
    )`;
    // Built per query: the quarantine is only known once process-loss recovery has run.
    const delegatedAdmissionState = () => sql`
      delegated_waiting AS MATERIALIZED (
        SELECT start.rowid AS start_rowid, start.effect_id, run.run_id, run.thread_id,
          run.provider_instance_id AS instance_id, ${delegatingParent} AS parent_id,
          json_extract(run.payload_json, '$.delegatedAdmissionLimit') AS admission_limit
        FROM orchestration_v2_effect_outbox AS start
        JOIN orchestration_v2_projection_runs AS run
          ON run.run_id = CASE WHEN json_valid(start.payload_json)
            THEN json_extract(start.payload_json, '$.runId') END
        LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
        WHERE start.status = 'pending' AND start.attempt_count = 0
          AND start.effect_type = 'provider-turn.start' AND run.status = 'starting'
          AND CASE WHEN json_valid(run.payload_json)
            THEN json_type(run.payload_json, '$.delegatedAdmissionLimit') = 'integer' ELSE 0 END
          AND ${notQuarantined(sql`start.effect_id`)}
      ),
      delegated_parent_in_flight AS MATERIALIZED (
        SELECT run.provider_instance_id AS instance_id, ${delegatingParent} AS parent_id,
          COUNT(*) AS active
        FROM orchestration_v2_projection_runs AS run
        LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
        WHERE run.status IN ('starting', 'running')
          -- Spelled as the partial recovery index's own WHERE, which the planner requires.
          AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND CASE WHEN json_valid(run.payload_json)
            THEN json_type(run.payload_json, '$.delegatedAdmissionLimit') = 'integer' ELSE 0 END
          AND run.run_id NOT IN (SELECT run_id FROM delegated_waiting)
          ${notQuarantinedStart(sql`run.run_id`)}
        GROUP BY 1, 2
      ),
      delegated_in_flight AS MATERIALIZED (
        SELECT instance_id, SUM(active) AS active FROM delegated_parent_in_flight
        GROUP BY instance_id
      ),
      delegated_ranked AS MATERIALIZED (
        SELECT waiting.effect_id,
          COALESCE(parent.active, 0) + ROW_NUMBER() OVER (
            PARTITION BY waiting.instance_id, waiting.parent_id ORDER BY waiting.start_rowid
          ) AS fair_rank
        FROM delegated_waiting AS waiting
        LEFT JOIN delegated_parent_in_flight AS parent
          ON parent.instance_id = waiting.instance_id AND parent.parent_id = waiting.parent_id
      )
    `;
    const delegatedQueueState = () => sql`
      ${delegatedAdmissionState()},
      delegated_queue AS (
        SELECT waiting.run_id, waiting.thread_id, waiting.instance_id, waiting.admission_limit,
          ROW_NUMBER() OVER (
            PARTITION BY waiting.instance_id ORDER BY ranked.fair_rank, waiting.start_rowid
          ) AS queue_position
        FROM delegated_waiting AS waiting
        JOIN delegated_ranked AS ranked ON ranked.effect_id = waiting.effect_id
      )
    `;
    // A delegated run's first start claim is its admission; until then it waits as a pending row.
    // Per instance, a free slot (a delegated turn starting or running) goes to the parent with the
    // fewest slots and queued starts ahead, then the oldest, so one wave cannot starve another
    // parent. Each claim counts waiting and in-flight once; drains admit none.
    const withDelegatedAdmission = (
      availableBefore: string | undefined,
      excludeRestartContinuations: boolean,
      maxRunningTitleGenerations: number | undefined,
      select: (gate: Statement.Fragment) => Statement.Fragment,
    ) => sql`
      WITH ${delegatedAdmissionState()},
      delegated_admitted AS MATERIALIZED (
        SELECT ready.effect_id
        FROM (
          SELECT waiting.effect_id, waiting.instance_id, waiting.admission_limit,
            ROW_NUMBER() OVER (
              PARTITION BY waiting.instance_id ORDER BY ranked.fair_rank, waiting.start_rowid
            ) AS queue_position
          FROM delegated_waiting AS waiting
          JOIN delegated_ranked AS ranked ON ranked.effect_id = waiting.effect_id
          JOIN orchestration_v2_effect_outbox AS candidate
            ON candidate.effect_id = waiting.effect_id
          WHERE ${claimableCandidatePredicate(
            availableBefore,
            excludeRestartContinuations,
            maxRunningTitleGenerations,
          )}
        ) AS ready
        LEFT JOIN delegated_in_flight AS flight ON flight.instance_id = ready.instance_id
        WHERE ready.queue_position = 1
          AND COALESCE(flight.active, 0) < ready.admission_limit
          AND NOT EXISTS (SELECT 1 FROM server_drain_state WHERE id = 1 AND draining = 1)
      )
      ${select(sql`(
        candidate.effect_id NOT IN (SELECT effect_id FROM delegated_waiting)
        OR candidate.effect_id IN (SELECT effect_id FROM delegated_admitted)
      )`)}
    `;

    const cancellationSignal = (effectId: string) => {
      const existing = cancellationSignals.get(effectId);
      if (existing !== undefined) return existing;
      const created = Deferred.makeUnsafe<void>();
      cancellationSignals.set(effectId, created);
      return created;
    };

    const decodeRows = (operation: string, rows: ReadonlyArray<EffectRow>) =>
      Effect.forEach(rows, rowToEffect).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation, cause })),
      );

    const settle = Effect.fn("EffectOutbox.settle")(
      function* (
        effectId: string,
        workerId: string,
        status: "succeeded" | "failed",
        error: string | null,
      ) {
        const now = DateTime.formatIso(yield* DateTime.now);
        const updated = yield* sql.withTransaction(
          Effect.gen(function* () {
            const [row] = yield* sql<{
              readonly effect_type: string;
              readonly thread_id: string;
              readonly payload_json: string;
            }>`
              UPDATE orchestration_v2_effect_outbox
              SET status = ${status}, lease_owner = NULL, completed_at = ${now},
                updated_at = ${now}, last_error = ${error}
              WHERE effect_id = ${effectId} AND status = 'running' AND lease_owner = ${workerId}
              RETURNING effect_type, thread_id, payload_json
            `;
            if (row?.effect_type === "run.finalize") {
              const decoded = yield* decodeRequest(row.payload_json).pipe(Effect.option);
              if (Option.isSome(decoded) && decoded.value.type === "run.finalize") {
                const id = `effect:run.finalize.recheck:${decoded.value.runId}`;
                yield* service.enqueue([
                  {
                    id,
                    commandId: CommandId.make(`command:${id}`),
                    threadId: ThreadId.make(row.thread_id),
                    request: { type: "run.finalize.recheck", runId: decoded.value.runId },
                  },
                ]);
              }
            }
            return row !== undefined;
          }),
        );
        if (updated) {
          cancellationSignals.delete(effectId);
          yield* signalSettled([effectId]);
          yield* notifyAvailable();
        }
        return updated;
      },
      (effect, effectId, _workerId, status) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new EffectOutboxError({
                operation: status === "succeeded" ? "succeed" : "fail",
                effectId,
                cause,
              }),
          ),
        ),
    );

    const service: EffectOutboxV2Shape = {
      withAdmission,
      withDrainFence: (effect) => admit(admissionPermits, effect),
      draining,
      enqueue: Effect.fn("EffectOutbox.enqueue")(
        function* (effects) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          yield* Effect.forEach(
            effects,
            (effect) => sql`
              INSERT INTO orchestration_v2_effect_outbox (
                effect_id,
                command_id,
                thread_id,
                effect_type,
                payload_json,
                status,
                attempt_count,
                available_at,
                created_at,
                updated_at
              )
              VALUES (
                ${effect.id},
                ${effect.commandId},
                ${effect.threadId},
                ${effect.request.type},
                ${encodeRequest(effect.request)},
                'pending',
                0,
                ${DateTime.formatIso(effect.availableAt ?? now)},
                ${nowIso},
                ${nowIso}
              )
              ON CONFLICT(effect_id) DO NOTHING
            `,
            { concurrency: 1, discard: true },
          );
          // EventSink owns the corresponding post-commit notification.
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "enqueue", cause })),
      ),
      get: (effectId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE effect_id = ${effectId}
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => {
            const row = rows[0];
            return row === undefined ? Effect.succeedNone : rowToEffect(row).pipe(Effect.asSome);
          }),
          Effect.mapError((cause) => new EffectOutboxError({ operation: "get", effectId, cause })),
        ),
      awaitAvailable: Queue.take(available),
      notifyAvailable,
      listByCommandId: (commandId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE command_id = ${commandId}
          ORDER BY created_at ASC, effect_id ASC
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("list", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "list", cause }),
          ),
        ),
      firstSteer: (threadId, messageId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId}
            AND effect_type = 'provider-turn.steer'
            AND json_extract(payload_json, '$.messageId') = ${messageId}
          ORDER BY rowid ASC
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("first-steer", rows)),
          Effect.map((effects) => Option.fromNullishOr(effects[0])),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "first-steer", cause }),
          ),
        ),
      ownsWavePreparation: (threadId, runId) =>
        sql<{ readonly effect_id: string }>`
          SELECT effect_id FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId}
            AND effect_type IN ('wave.member.prepare', 'run.workspace.prepare')
            AND status IN ('pending', 'running')
            AND json_extract(payload_json, '$.runId') = ${runId}
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "owns-wave-preparation", cause }),
          ),
        ),
      awaitsDelegatedAdmission: (runId) =>
        sql<{ readonly queued: number }>`
          WITH ${delegatedQueueState()}
          SELECT 1 AS queued FROM delegated_queue AS queue
          LEFT JOIN delegated_in_flight AS flight ON flight.instance_id = queue.instance_id
          WHERE queue.run_id = ${runId}
            AND queue.queue_position > queue.admission_limit - COALESCE(flight.active, 0)
          UNION ALL
          -- A run still preparing its checkout joins the back of the queue once its start lands.
          SELECT 1 AS queued FROM orchestration_v2_projection_runs AS run
          LEFT JOIN delegated_in_flight AS flight ON flight.instance_id = run.provider_instance_id
          WHERE run.run_id = ${runId} AND run.status = 'preparing'
            AND COALESCE(flight.active, 0) + (
              SELECT COUNT(*) FROM delegated_waiting AS waiting
              WHERE waiting.instance_id = run.provider_instance_id
            ) >= CASE WHEN json_valid(run.payload_json)
              AND json_type(run.payload_json, '$.delegatedAdmissionLimit') = 'integer'
              THEN json_extract(run.payload_json, '$.delegatedAdmissionLimit') END
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "read-delegated-admission", cause }),
          ),
        ),
      listThreadsAwaitingDelegatedAdmission: Effect.suspend(
        () => sql<{ readonly thread_id: string }>`
        WITH ${delegatedQueueState()}
        SELECT DISTINCT queue.thread_id
        FROM delegated_queue AS queue
        LEFT JOIN delegated_in_flight AS flight ON flight.instance_id = queue.instance_id
        WHERE queue.queue_position > queue.admission_limit - COALESCE(flight.active, 0)
           OR EXISTS (SELECT 1 FROM server_drain_state WHERE id = 1 AND draining = 1)
      `,
      ).pipe(
        NodeSqliteClient.readOnly,
        Effect.withTracerEnabled(false),
        Effect.map(
          (rows): ReadonlySet<ThreadId> => new Set(rows.map((r) => ThreadId.make(r.thread_id))),
        ),
        Effect.mapError(
          (cause) =>
            new EffectOutboxError({ operation: "list-delegated-admission-waiting", cause }),
        ),
      ),
      watchAdmissionChanges: Effect.gen(function* () {
        const watcher = yield* Queue.sliding<void>(1);
        admissionWatchers.add(watcher);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            admissionWatchers.delete(watcher);
          }),
        );
        return Queue.take(watcher);
      }),
      hasUnclaimedProviderStart: (threadId, runId) =>
        sql`
        SELECT 1 FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId} AND status = 'pending' AND attempt_count = 0
          AND effect_type = 'provider-turn.start'
          AND CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.runId') END = ${runId}
        LIMIT 1
      `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "find-unclaimed-provider-start", cause }),
          ),
        ),
      hasUnsettledWork: (threadId) =>
        sql`
          SELECT 1 FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId} AND status IN ('pending', 'running')
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "has-unsettled-work", cause }),
          ),
        ),
      hasUnsettledSteer: (threadId) =>
        sql<{ readonly present: number }>`
          SELECT 1 AS present
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId}
            AND effect_type = 'provider-turn.steer'
            AND status IN ('pending', 'running')
            AND ${notQuarantined(sql`effect_id`)}
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "has-unsettled-steer", cause }),
          ),
        ),
      listDelegatedStopCommands: (threadId, ownerRunId, waveId) =>
        sql<{ readonly command_id: string; readonly unsettled: number }>`
          SELECT command_id, status IN ('pending', 'running') AS unsettled
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId} AND effect_type = 'delegated-tasks.stop'
            AND (json_extract(payload_json, '$.waveId') IS NULL
              OR json_extract(payload_json, '$.waveId') = ${waveId ?? null})
            AND (json_extract(payload_json, '$.ownerRunIds') IS NULL OR EXISTS (
              SELECT 1 FROM json_each(payload_json, '$.ownerRunIds') WHERE value = ${ownerRunId}
            ))
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) =>
            rows.map(({ command_id, unsettled }) => ({
              commandId: CommandId.make(command_id),
              unsettled: unsettled !== 0,
            })),
          ),
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "list-delegated-stop-commands", cause }),
          ),
        ),
      cancelUnsettled: Effect.fn("EffectOutbox.cancelUnsettled")(
        function* ({ threadId, effectTypes, reason, preserveUnclaimedHeldStarts }) {
          if (effectTypes.length === 0) return [];
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'cancelled',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${reason}
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type IN ${sql.in(effectTypes)}
              ${preserveUnclaimedHeldStarts ? sql`AND NOT (${unclaimedHeldStart})` : sql``}
            RETURNING effect_id
          `;
          return rows.map(({ effect_id }) => effect_id);
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "cancel-unsettled", cause })),
      ),
      signalCancellations: Effect.fn("EffectOutbox.signalCancellations")(function* (effectIds) {
        yield* Effect.forEach(
          effectIds,
          (effectId) => {
            const signal = cancellationSignals.get(effectId);
            return signal === undefined ? Effect.void : Deferred.succeed(signal, undefined);
          },
          { discard: true },
        );
        yield* signalSettled(effectIds);
        if (effectIds.length > 0) yield* notifyAvailable(effectIds.length);
      }),
      awaitCancellation: (effectId) => Deferred.await(cancellationSignal(effectId)),
      clearCancellation: (effectId) =>
        Effect.sync(() => {
          cancellationSignals.delete(effectId);
        }),
      awaitSettled: Effect.fn("EffectOutbox.awaitSettled")(function* (effectId) {
        // Registered before the read, so a settle right after it still resolves.
        yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            const entry = settledSignals.get(effectId) ?? {
              signal: Deferred.makeUnsafe<void>(),
              waiters: 0,
            };
            entry.waiters += 1;
            settledSignals.set(effectId, entry);
            return entry;
          }),
          ({ signal }) =>
            service
              .get(effectId)
              .pipe(
                Effect.flatMap((effect) =>
                  Option.exists(
                    effect,
                    ({ status }) => status === "pending" || status === "running",
                  )
                    ? Deferred.await(signal)
                    : signalSettled([effectId]),
                ),
              ),
          (entry) =>
            Effect.sync(() => {
              entry.waiters -= 1;
              if (entry.waiters === 0 && settledSignals.get(effectId) === entry)
                settledSignals.delete(effectId);
            }),
        );
      }),
      setSettlementScriptClaim: Effect.fn("EffectOutbox.setSettlementScriptClaim")(
        function* (effectId, workerId, claimed, settledCoUsers) {
          // Concurrent co-users tie-break on outbox enqueue order, not settledAt (auto-settle backdates it).
          const coUserConflict =
            claimed && settledCoUsers !== undefined && settledCoUsers.length > 0
              ? sql`AND NOT EXISTS (
                  SELECT 1
                  FROM json_each(${yield* encodeSettlementScriptCoUsers(settledCoUsers)}) AS co
                  JOIN orchestration_v2_effect_outbox AS peer
                    ON peer.thread_id = json_extract(co.value, '$.threadId')
                   AND peer.effect_type = 'thread.settle-cleanup'
                   AND peer.effect_id != orchestration_v2_effect_outbox.effect_id
                   AND json_extract(peer.payload_json, '$.settledAtMs') = json_extract(co.value, '$.settledAtMs')
                  WHERE (
                    (
                      (peer.created_at > orchestration_v2_effect_outbox.created_at
                        OR (
                          peer.created_at = orchestration_v2_effect_outbox.created_at
                          AND peer.effect_id > orchestration_v2_effect_outbox.effect_id
                        ))
                      AND (
                        peer.status IN ('pending', 'running')
                        OR coalesce(json_extract(peer.payload_json, '$.scriptClaimed'), 0) = 1
                      )
                    )
                    OR (
                      peer.status = 'running'
                      AND coalesce(json_extract(peer.payload_json, '$.scriptClaimed'), 0) = 1
                    )
                  )
                )`
              : sql``;
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET payload_json = json_set(payload_json, '$.scriptClaimed', json(${String(claimed)}))
            WHERE effect_id = ${effectId}
              AND effect_type = 'thread.settle-cleanup'
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND coalesce(json_extract(payload_json, '$.scriptClaimed'), 0) = ${claimed ? 0 : 1}
              ${coUserConflict}
            RETURNING effect_id
          `;
          return rows.length === 1;
        },
        (effect, effectId) =>
          effect.pipe(
            Effect.mapError(
              (cause) =>
                new EffectOutboxError({ operation: "settlement-script-claim", effectId, cause }),
            ),
          ),
      ),
      reconcileAfterProcessLoss: Effect.fn("EffectOutbox.reconcileAfterProcessLoss")(
        function* (input) {
          const quarantinedThreadIds = input?.quarantinedThreadIds ?? [];
          const processBound = sql`status IN ('pending', 'running')
          AND effect_type IN ${sql.in(PROCESS_BOUND_EFFECT_TYPES)}`;
          // Held starts are quarantined too: a claim would spend the attempt_count = 0 evidence
          // that lets a later readable restart preserve them.
          const quarantinedRows =
            quarantinedThreadIds.length === 0
              ? []
              : yield* sql<{ readonly effect_id: string; readonly effect_type: string }>`
                SELECT effect_id, effect_type FROM orchestration_v2_effect_outbox
                WHERE thread_id IN ${sql.in(quarantinedThreadIds)} AND ${processBound}
              `;
          quarantinedEffectIds = quarantinedRows.map((row) => row.effect_id);
          quarantinedStartIds = quarantinedRows.flatMap((row) =>
            row.effect_type === "provider-turn.start" ? [row.effect_id] : [],
          );
          const now = DateTime.formatIso(yield* DateTime.now);
          const cancelledRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'cancelled',
            lease_owner = NULL,
            completed_at = ${now},
            updated_at = ${now},
            last_error = 'Cancelled because the server process ended before the effect completed.'
          WHERE ${processBound} AND NOT (${unclaimedHeldStart})
            AND ${notQuarantined(sql`effect_id`)}
          RETURNING effect_id
        `;
          const requeuedRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'pending',
            lease_owner = NULL,
            available_at = ${now},
            updated_at = ${now},
            last_error = 'Requeued after the previous server process ended.'
          WHERE status = 'running'
            AND effect_type IN ${sql.in(REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS)}
          RETURNING effect_id
        `;
          return {
            requeued: requeuedRows.length,
            cancelled: cancelledRows.length,
          };
        },
        sql.withTransaction,
        Effect.tap(({ requeued }) => (requeued > 0 ? notifyAvailable(requeued) : Effect.void)),
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "reconcile-process-loss", cause }),
        ),
      ),
      quarantinedStartIds: Effect.sync(() => quarantinedStartIds),
      // The worker polls for the next effect even when there is no work to claim.
      claimNext: Effect.fnUntraced(
        function* ({ workerId, excludeRestartContinuations = false, maxRunningTitleGenerations }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          // Idle claims return empty; tracing their full SQL on every poll overwhelms useful traces.
          const claimStatement = sql<EffectRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'running',
              attempt_count = attempt_count + 1,
              lease_owner = ${workerId},
              updated_at = ${nowIso},
              last_error = NULL
            WHERE effect_id = (${withDelegatedAdmission(
              nowIso,
              excludeRestartContinuations,
              maxRunningTitleGenerations,
              (gate) => sql`
                SELECT candidate.effect_id
                FROM orchestration_v2_effect_outbox AS candidate
                WHERE ${claimableCandidatePredicate(
                  nowIso,
                  excludeRestartContinuations,
                  maxRunningTitleGenerations,
                )}
                  AND ${excludeRestartContinuations ? sql`candidate.effect_type != 'provider-runtime.continue'` : sql`1 = 1`}
                  AND ${gate}
                ORDER BY candidate.available_at ASC, candidate.created_at ASC, candidate.effect_id ASC
                LIMIT 1
              `,
            )})
            RETURNING *
          `;
          while (true) {
            const rows = yield* claimStatement.pipe(Effect.withTracerEnabled(false));
            const row = rows[0];
            if (row === undefined) return Option.none();
            const decoded = yield* Effect.result(rowToEffect(row));
            if (Result.isSuccess(decoded)) {
              cancellationSignals.set(row.effect_id, Deferred.makeUnsafe<void>());
              if (row.effect_type === "provider-turn.start") yield* notifyAdmissionWatchers;
              return Option.some(decoded.success);
            }
            // Left running, an unreadable row would block every later effect on its thread.
            yield* Effect.logWarning("Failing an orchestration effect this build cannot decode", {
              effectId: row.effect_id,
              effectType: row.effect_type,
              cause: decoded.failure,
            });
            yield* service.fail({
              effectId: row.effect_id,
              workerId,
              error: `This server build cannot decode the ${row.effect_type} effect.`,
            });
          }
        },
        withAdmission,
        Effect.mapError((cause) =>
          isEffectOutboxError(cause) ? cause : new EffectOutboxError({ operation: "claim", cause }),
        ),
      ),
      nextClaimableAt: Effect.fnUntraced(
        function* ({
          maxRunningTitleGenerations,
        }: { readonly maxRunningTitleGenerations?: number } = {}) {
          const rows = yield* sql<{
            readonly available_at: string | null;
          }>`${withDelegatedAdmission(
            undefined,
            false,
            maxRunningTitleGenerations,
            (gate) => sql`
              SELECT MIN(candidate.available_at) AS available_at
              FROM orchestration_v2_effect_outbox AS candidate
              WHERE ${claimableCandidatePredicate(undefined, false, maxRunningTitleGenerations)}
                AND ${gate}
            `,
          )}`.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
          const availableAt = rows[0]?.available_at;
          if (availableAt === undefined || availableAt === null) return Option.none();
          const parsed = DateTime.make(availableAt);
          if (Option.isNone(parsed)) {
            return yield* new EffectOutboxError({
              operation: "next-claimable",
              cause: `Invalid available_at timestamp: ${availableAt}`,
            });
          }
          return parsed;
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "next-claimable", cause }),
        ),
      ),
      succeed: ({ effectId, workerId }) => settle(effectId, workerId, "succeeded", null),
      retry: Effect.fn("EffectOutbox.retry")(
        function* ({ effectId, workerId, error, delayMs }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const availableAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: Math.max(0, delayMs) }),
          );
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'pending',
              available_at = ${availableAt},
              lease_owner = NULL,
              updated_at = ${nowIso},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
            RETURNING effect_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "retry", effectId, cause }),
            ),
          ),
      ),
      fail: ({ effectId, workerId, error }) => settle(effectId, workerId, "failed", error),
      pruneSettled: Effect.gen(function* () {
        const cutoff = DateTime.formatIso(
          DateTime.subtractDuration(yield* DateTime.now, SETTLED_EFFECT_RETENTION),
        );
        const keepsCrashBudget = sql`(
          effect_type = 'provider-runtime.continue'
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS recovery_run
            WHERE recovery_run.thread_id = orchestration_v2_effect_outbox.thread_id
              AND recovery_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
              -- An unreadable side cannot prove the budget is spent, so the row is kept.
              AND CASE WHEN json_valid(recovery_run.payload_json)
                  AND json_valid(orchestration_v2_effect_outbox.payload_json)
                THEN json_extract(recovery_run.payload_json, '$.restartContinuationOfRunId') =
                  json_extract(orchestration_v2_effect_outbox.payload_json, '$.sourceRunId')
                ELSE 1 END
          )
        )`;
        // Keep the preceding intent's crash budget for live continuations.
        // Failed rows are read separately: the prune index covers only the other two statuses.
        // Separate batch statements release the write lock between batches.
        const deleteBatch = sql<{ readonly effect_id: string }>`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE rowid IN (
            SELECT rowid
            FROM orchestration_v2_effect_outbox
            WHERE status IN ('succeeded', 'cancelled')
              AND completed_at < ${cutoff}
              AND NOT ${keepsCrashBudget}
            UNION ALL
            SELECT rowid
            FROM orchestration_v2_effect_outbox
            WHERE status = 'failed'
              AND completed_at < ${cutoff}
              AND effect_type NOT IN ${sql.in(DELETION_CLEANUP_EFFECT_TYPES)}
              AND NOT ${keepsCrashBudget}
            LIMIT ${PRUNE_BATCH_SIZE}
          )
          RETURNING effect_id
        `;
        let pruned = 0;
        while (true) {
          const deleted = (yield* deleteBatch).length;
          pruned += deleted;
          if (deleted < PRUNE_BATCH_SIZE) return pruned;
          yield* Effect.yieldNow;
        }
      }).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation: "prune-settled", cause })),
      ),
    };

    return service;
  }),
);

export const layerPruneWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const outbox = yield* EffectOutboxV2;
    yield* forkParked(
      outbox.pruneSettled.pipe(
        Effect.catch((cause) => Effect.logWarning("Failed to prune settled effects", { cause })),
        Effect.repeat(Schedule.spaced(Duration.hours(1))),
      ),
    );
  }),
);
