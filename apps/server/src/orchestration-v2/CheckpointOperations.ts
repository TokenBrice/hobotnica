import * as NodeBuffer from "node:buffer";
import {
  ApplyCheckpointError,
  type ApplyCheckpointInput,
  CheckpointId,
  CheckpointPhase,
  CheckpointRequest,
  CommandId,
  type OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThreadJson,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  RunId,
  TaskFolder,
  ThreadId,
  VerifyGateGitOid,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  isActiveHistoryRun,
  latestExecutedRun,
  runRanAfter,
} from "@hobotnica/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { assertNotStockT3Home, StockT3HomeForbiddenError } from "@hobotnica/shared/devHome";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import * as VcsDriver from "../vcs/VcsDriver.ts";
import { VerificationOracleService } from "../vcs/VerificationOracleService.ts";
import {
  canonicalWorkspacePath,
  setCheckpointFence,
  taskFolderWorkspaceRoots,
  withFreshCheckpointReservation,
  withWorkspaceLease,
  workspaceRootsOverlap,
} from "../workspace/workspaceLease.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import {
  CHECKPOINT_BLOCKED_EFFECT_TYPES,
  type PendingOrchestrationEffectV2,
} from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import { providerTurnForRun } from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import type * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import type { ThreadManagementService } from "./ThreadManagementService.ts";
import * as TurnCheckpointService from "./TurnCheckpointService.ts";

const Repository = Schema.Struct({
  cwd: Schema.String,
  gitDir: Schema.String,
  commonDir: Schema.String,
});
const Snapshot = Schema.Struct({
  indexTreeOid: VerifyGateGitOid,
  worktreeTreeOid: VerifyGateGitOid,
  headOid: Schema.NullOr(VerifyGateGitOid),
  headRef: Schema.NullOr(Schema.String),
});
const Boundary = Schema.Struct({
  checkpointId: CheckpointId,
  nativeThreadId: Schema.String,
  originalHead: Schema.NullOr(Schema.String),
  firstRemovedTurn: Schema.String,
  expectedRetainedHead: Schema.NullOr(Schema.String),
  originalTurns: Schema.optional(Schema.Array(Schema.String)),
  replacementSessionId: Schema.optional(Schema.String),
});
const Journal = Schema.Struct({
  request: CheckpointRequest,
  roots: Schema.Array(Schema.String),
  cwd: Schema.String,
  checkpointId: CheckpointId,
  repositories: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      checkout: Repository,
      target: Snapshot,
      preimage: Schema.optional(Snapshot),
      forkPath: Schema.optional(Schema.String),
    }),
  ),
  affectedRunIds: Schema.Array(RunId),
  retainedRunId: Schema.optional(RunId),
  boundary: Schema.optional(Boundary),
  providerThread: Schema.optional(OrchestrationV2ProviderThreadJson),
  forkRoot: Schema.optional(Schema.String),
  taskFolder: Schema.optional(TaskFolder),
  pinDirectories: Schema.optional(Schema.Array(Schema.String)),
  greenTargetsPrepared: Schema.optional(Schema.Boolean),
  repairFrom: Schema.optional(CheckpointPhase),
});
type Journal = typeof Journal.Type;
const decodeJournal = Schema.decodeEffect(Schema.fromJsonString(Journal));
const encodeJournal = Schema.encodeSync(Schema.fromJsonString(Journal));

const isApplyError = Schema.is(ApplyCheckpointError);
const isForbiddenPath = Schema.is(StockT3HomeForbiddenError);

const decodeManifestPins = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      repositories: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          checkout: Schema.NullOr(Repository),
          before: Schema.optional(Snapshot),
          after: Schema.optional(Snapshot),
        }),
      ),
    }),
  ),
);

type ApplyDependencies = {
  readonly providerSessions: ProviderSessionManager.ProviderSessionManagerV2["Service"];
  readonly dispatch: ThreadManagementService["Service"]["dispatch"];
};

type Row = {
  readonly request_id: CommandId;
  readonly thread_id: ThreadId;
  readonly phase: CheckpointPhase;
  readonly journal_json: string;
};

const terminal = (phase: CheckpointPhase) => phase === "completed" || phase === "failed";
const busy = (run: OrchestrationV2Run) =>
  run.completedAt === null || run.checkpoint?.state === "pending";
const hex = (id: string) => NodeBuffer.Buffer.from(id).toString("hex");
const operationPin = (row: Row, repositoryId: string, phase: "before" | "after") =>
  `refs/hobotnica/checkpoints/t-${hex(row.thread_id)}/o-${hex(row.request_id)}/${repositoryId}/${phase}`;
const error = (code: ApplyCheckpointError["code"], detail: string) =>
  new ApplyCheckpointError({ code, detail });
const equalSnapshot = (a: VcsDriver.VcsTurnTreeSnapshot, b: VcsDriver.VcsTurnTreeSnapshot) =>
  a.headOid === b.headOid &&
  a.headRef === b.headRef &&
  a.indexTreeOid === b.indexTreeOid &&
  a.worktreeTreeOid === b.worktreeTreeOid;
const equalIdentity = (a: VcsDriver.VcsTurnRepository | null, b: VcsDriver.VcsTurnRepository) =>
  a?.cwd === b.cwd && a.gitDir === b.gitDir && a.commonDir === b.commonDir;

function scopePaths(path: Path.Path, cwd: string, roots: ReadonlyArray<string>) {
  return roots.flatMap((candidate) => {
    const relative = path.relative(cwd, candidate);
    return relative === "" ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
      ? []
      : [relative.split(path.sep).join("/")];
  });
}

const classify = (
  current: VcsDriver.VcsTurnTreeSnapshot,
  preimage: VcsDriver.VcsTurnTreeSnapshot,
  target: VcsDriver.VcsTurnTreeSnapshot,
) =>
  equalSnapshot(current, target)
    ? "at_target"
    : equalSnapshot(current, preimage)
      ? "untouched"
      : "divergent";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  const git = (yield* VcsDriver.VcsDriver).turnCheckpoints;
  const folders = Option.getOrUndefined(yield* Effect.serviceOption(TaskFolderStore));
  const events = yield* EventSink.EventSinkV2;
  const checkpoints = yield* TurnCheckpointService.TurnCheckpointService;
  const verification = Option.getOrUndefined(
    yield* Effect.serviceOption(VerificationOracleService),
  );
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadLocks = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const policy = yield* RuntimePolicy.RuntimePolicyV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const namespace = yield* random.uuidV4();
  const fenced = new Set<CommandId>();

  const setFence = (requestId: CommandId, roots: ReadonlyArray<string> | null) =>
    setCheckpointFence(`${namespace}:${requestId}`, roots).pipe(
      Effect.tap(() =>
        Effect.sync(() => (roots === null ? fenced.delete(requestId) : fenced.add(requestId))),
      ),
    );
  yield* Effect.addFinalizer(() =>
    Effect.forEach(fenced, (id) => setFence(id, null), { discard: true }),
  );

  const active = sql<Row>`
    SELECT * FROM orchestration_v2_checkpoint_operations WHERE phase NOT IN ('completed', 'failed')
  `;
  for (const row of yield* active) {
    yield* setFence(row.request_id, (yield* decodeJournal(row.journal_json)).roots);
  }

  const load = (requestId: CommandId) =>
    sql<Row>`
    SELECT * FROM orchestration_v2_checkpoint_operations WHERE request_id = ${requestId}
  `.pipe(Effect.map(([row]) => row));

  const operationEvent = Effect.fn("CheckpointOperations.operationEvent")(function* (
    row: Row,
    journal: Journal,
    failure?: ApplyCheckpointError,
  ) {
    const target = journal.request;
    return {
      type: "thread.checkpoint-operation.updated",
      id: yield* ids.allocate.event({ threadId: row.thread_id }),
      threadId: row.thread_id,
      occurredAt: yield* DateTime.now,
      payload: {
        checkpointOperation: {
          requestId: row.request_id,
          kind: target.type,
          phase: row.phase,
          targetId: target.type === "restore_green" ? target.expectedResultId : target.runId,
          ...(failure === undefined
            ? {}
            : {
                failureCode: failure.code === "owner_required" ? "unavailable" : failure.code,
                ...(failure.detail === undefined ? {} : { detail: failure.detail }),
              }),
        },
      },
    } satisfies OrchestrationV2DomainEvent;
  });

  const plan = Effect.fn("CheckpointOperations.plan")(function* (
    threadId: ThreadId,
    request: CheckpointRequest,
  ) {
    if (request.type === "restore_green") {
      if (verification === undefined)
        return yield* error("unavailable", "Verification restore is unavailable.");
      const { cwd, repositories, pinDirectories } = yield* verification.greenRestorePlan(
        threadId,
        request.expectedResultId,
      );
      return {
        request,
        cwd,
        repositories,
        pinDirectories,
        roots: repositories.map(({ checkout }) => checkout.cwd),
        checkpointId: CheckpointId.make(`verify:${request.expectedResultId}`),
        affectedRunIds: [],
      };
    }
    const projection = yield* projections.getThreadRecords(threadId, [
      "runs",
      "providerSessions",
      "providerThreads",
      "providerTurns",
      "attempts",
    ]);
    if (projection.thread.deletedAt !== null || projection.thread.linkOrigin != null) {
      return yield* error("unavailable", "Checkpoint operations require a live local thread.");
    }
    const selected = projection.runs.find((run) => run.id === request.runId);
    if (selected === undefined || selected.completedAt === null || !isActiveHistoryRun(selected)) {
      return yield* error("unavailable", "This run has no usable checkpoint.");
    }
    const checkpoint = yield* checkpoints.readManifest({ threadId, runId: selected.id });
    if (checkpoint === undefined || checkpoint.manifest.repositories.length === 0) {
      return yield* error("unavailable", "A complete checkpoint is required.");
    }
    const manifest = checkpoint.manifest;
    const repositories = manifest.repositories.flatMap((repo) => {
      const target = request.type === "rewind" ? repo.before : repo.after;
      return repo.checkout === null || target === undefined
        ? []
        : [{ id: repo.id, checkout: repo.checkout, target }];
    });
    if (repositories.length !== manifest.repositories.length || manifest.incomplete) {
      return yield* error("unavailable", "A complete checkpoint is required.");
    }
    const rootRepository = repositories[0]?.checkout.cwd;
    const cwd =
      rootRepository === undefined
        ? manifest.cwd
        : path.relative(manifest.cwd, rootRepository) === ".." ||
            path.relative(manifest.cwd, rootRepository).startsWith(`..${path.sep}`)
          ? rootRepository
          : manifest.cwd;
    const roots = [...new Set([cwd, ...repositories.map((repo) => repo.checkout.cwd)])];
    const base = { request, roots, cwd, checkpointId: checkpoint.checkpointId, repositories };
    if (request.type === "fork") {
      if (
        request.targetThreadId === threadId ||
        (yield* projections.getThread(request.targetThreadId).pipe(Effect.option))._tag === "Some"
      ) {
        return yield* error("conflict", "The target thread already exists.");
      }
      const forkRoot = path.resolve(config.worktreesDir, `checkpoint-${yield* random.uuidV4()}`);
      const sourceFolder = folders === undefined ? null : yield* folders.findContaining(cwd);
      const sourceRoot = sourceFolder?.root ?? cwd;
      const projectPath = path.join(forkRoot, scopePaths(path, sourceRoot, [cwd])[0] ?? "");
      const forkRepos = [];
      const mappings = [];
      for (const repo of repositories) {
        if (repo.target.headOid === null) {
          return yield* error(
            "unavailable",
            "A checkpoint repository has no recorded base commit.",
          );
        }
        const relative = scopePaths(path, sourceRoot, [repo.checkout.cwd])[0];
        const forkPath =
          relative !== undefined
            ? path.join(forkRoot, relative)
            : repo.checkout.cwd === sourceRoot
              ? forkRoot
              : path.join(forkRoot, "repositories", repo.id);
        forkRepos.push({ ...repo, forkPath });
        if (forkPath !== projectPath) {
          const source = sourceFolder?.repositories.find(
            ({ worktreePath }) => worktreePath === repo.checkout.cwd,
          );
          mappings.push({
            name: source?.name ?? path.basename(repo.checkout.cwd),
            repositoryPath: source?.repositoryPath ?? repo.checkout.cwd,
            worktreePath: forkPath,
          });
        }
      }
      const taskFolder =
        mappings.length === 0
          ? undefined
          : {
              root: forkRoot,
              projectId: projection.thread.projectId,
              projectRoot: sourceFolder?.projectRoot ?? cwd,
              anchor: sourceFolder?.anchor ?? cwd,
              projectPath,
              projectIsWorktree: forkRepos.some((repo) => repo.forkPath === projectPath),
              repositories: mappings,
            };
      return {
        ...base,
        roots: [...roots, forkRoot],
        repositories: forkRepos,
        forkRoot,
        ...(taskFolder === undefined ? {} : { taskFolder }),
        affectedRunIds: [],
      };
    }
    const latest = latestExecutedRun(projection.runs);
    if (
      latest?.id !== request.expectedLatestRunId ||
      projection.runs.some(busy) ||
      projection.providerThreads.some((thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0)
    ) {
      return yield* error("conflict", "The thread changed or still has pending work.");
    }
    const affected = projection.runs.filter(
      (run) => isActiveHistoryRun(run) && (run.id === selected.id || runRanAfter(run, selected)),
    );
    const retained = latestExecutedRun(projection.runs.filter((run) => !affected.includes(run)));
    const providerThread = projection.providerThreads.find(
      ({ id }) => id === projection.thread.activeProviderThreadId,
    );
    const session = projection.providerSessions.find(
      ({ id }) => id === providerThread?.providerSessionId,
    );
    if (
      providerThread === undefined ||
      providerThread.nativeThreadRef?.strength !== "strong" ||
      !session?.capabilities.checkpointing.providerCanRollbackConversation ||
      affected.some(
        (run) => run.startedAt !== null && run.providerThreadId !== providerThread.id,
      ) ||
      (retained !== null && retained.providerThreadId !== providerThread.id) ||
      providerTurnForRun(projection, selected)?.nativeTurnRef == null ||
      (retained !== null && providerTurnForRun(projection, retained)?.nativeTurnRef == null)
    ) {
      return yield* error(
        "fork_available",
        "The provider cannot rewind this exact conversation boundary. Fork at the checkpoint instead.",
      );
    }
    return {
      ...base,
      affectedRunIds: affected.map((run) => run.id),
      ...(retained === null ? {} : { retainedRunId: retained.id }),
    };
  });

  const currentRoots = Effect.fn("CheckpointOperations.currentRoots")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* projections.getThread(threadId);
    if (thread.worktreeCleanupState !== undefined)
      return yield* error("conflict", "The worktree is fenced for cleanup.");
    const folder =
      folders === undefined || thread.worktreePath === null
        ? null
        : yield* folders.findContaining(thread.worktreePath);
    return {
      folder,
      roots:
        folder === null
          ? thread.worktreePath === null
            ? []
            : [thread.worktreePath]
          : taskFolderWorkspaceRoots(folder),
    };
  });

  const requireRecordedLayout = Effect.fn("CheckpointOperations.requireRecordedLayout")(function* (
    folder: TaskFolder | null,
    journal: Journal,
  ) {
    if (folder === null) return;
    const recorded = new Set(journal.repositories.map(({ checkout }) => checkout.cwd));
    const retained = [
      ...(folder.projectIsWorktree ? [folder.projectPath] : []),
      ...folder.repositories.map(({ worktreePath }) => worktreePath),
    ];
    for (const root of retained) {
      if (!recorded.has(yield* canonicalWorkspacePath(fs, path, root)))
        return yield* error(
          "conflict",
          "The task folder's repositories changed since this checkpoint.",
        );
    }
  });

  const request = Effect.fn("TurnCheckpointService.request")(
    function* ({ threadId, commandId, operation }: ApplyCheckpointInput) {
      const requestId = operation.type === "resume" ? operation.requestId : commandId;
      const commandType = "thread.checkpoint.request";
      const previous = yield* receipts.getByCommandId(commandId);
      if (Option.isSome(previous)) {
        if (
          previous.value.threadId !== threadId ||
          previous.value.commandType !== commandType ||
          previous.value.status !== "accepted"
        )
          return yield* error("conflict", "The command ID is already in use.");
        return { requestId, sequence: previous.value.resultSequence };
      }
      const existing = operation.type === "resume" ? yield* load(requestId) : undefined;
      const saved =
        existing?.thread_id === threadId && existing.phase === "repair_required"
          ? yield* decodeJournal(existing.journal_json)
          : undefined;
      const journal = operation.type === "resume" ? saved : yield* plan(threadId, operation);
      if (journal === undefined)
        return yield* error("conflict", "This checkpoint does not require repair.");
      yield* requireRecordedLayout((yield* currentRoots(threadId)).folder, journal);
      const phase = operation.type === "resume" ? saved?.repairFrom : "requested";
      if (phase === undefined || terminal(phase) || phase === "repair_required") {
        return yield* error("conflict", "This checkpoint cannot resume.");
      }
      const row = {
        request_id: requestId,
        thread_id: threadId,
        phase,
        journal_json: encodeJournal(journal),
      };
      const event = yield* operationEvent(row, journal);
      let installed = false;
      const commit = events.withProviderBatch(
        Effect.gen(function* () {
          if (operation.type === "resume") {
            const updated = yield* sql`UPDATE orchestration_v2_checkpoint_operations
            SET phase = ${phase} WHERE request_id = ${requestId} AND thread_id = ${threadId}
              AND phase = 'repair_required' RETURNING request_id`;
            if (updated.length !== 1) return yield* error("conflict", "Checkpoint phase changed.");
          } else {
            // This transaction serializes with outbox claims before installing the fence.
            const [starting] = yield* sql`
              SELECT 1 FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${threadId} AND status = 'running'
                AND effect_type IN ${sql.in(CHECKPOINT_BLOCKED_EFFECT_TYPES)}
              LIMIT 1
            `;
            if (starting !== undefined) {
              return yield* error(
                "conflict",
                "A provider start or workspace preparation is in flight.",
              );
            }
            for (const pending of yield* active) {
              if (
                pending.thread_id === threadId ||
                workspaceRootsOverlap(
                  path,
                  journal.roots,
                  (yield* decodeJournal(pending.journal_json)).roots,
                )
              ) {
                return yield* error(
                  "conflict",
                  "A checkpoint operation already fences this checkout.",
                );
              }
            }
            yield* sql`INSERT INTO orchestration_v2_checkpoint_operations
            (request_id, thread_id, phase, kind, journal_json)
            VALUES (${requestId}, ${threadId}, ${phase}, ${journal.request.type}, ${row.journal_json})`;
          }
          if (!fenced.has(requestId)) {
            yield* setFence(requestId, journal.roots);
            installed = true;
          }
          const result = yield* events.commitCommand({
            commandId,
            threadId,
            commandType,
            acceptedAt: event.occurredAt,
            events: [event],
            effects: [
              {
                id: `effect:${commandId}:checkpoint.apply`,
                commandId,
                threadId,
                request: { type: "checkpoint.apply", requestId },
              },
            ],
          });
          if (!result.committed)
            return yield* error("conflict", "The command ID is already in use.");
          return result;
        }),
      );
      const committed = yield* commit.pipe(
        Effect.onError(() => (installed ? setFence(requestId, null) : Effect.void)),
        Effect.uninterruptible,
      );
      return { requestId, sequence: committed.receipt.resultSequence };
    },
    (effect, { threadId }) =>
      withFreshCheckpointReservation(fs, path, currentRoots(threadId), () =>
        threadLocks.withLock(threadId, effect),
      ).pipe(
        Effect.mapError((cause) =>
          isApplyError(cause)
            ? cause
            : error("unavailable", "Could not record the checkpoint operation."),
        ),
      ),
  );

  const advance = Effect.fn("TurnCheckpointService.advance")(function* (
    row: Row,
    phase: CheckpointPhase,
    journal: Journal,
    extra: ReadonlyArray<OrchestrationV2DomainEvent> = [],
    failure?: ApplyCheckpointError,
    effects: ReadonlyArray<PendingOrchestrationEffectV2> = [],
  ) {
    const next = { ...row, phase, journal_json: encodeJournal(journal) };
    const event = yield* operationEvent(next, journal, failure);
    yield* events.withProviderBatch(
      Effect.gen(function* () {
        const updated = yield* sql`
        UPDATE orchestration_v2_checkpoint_operations SET phase = ${phase}, journal_json = ${next.journal_json}
        WHERE request_id = ${row.request_id} AND phase = ${row.phase} AND journal_json = ${row.journal_json}
        RETURNING request_id
      `;
        if (updated.length !== 1) return yield* error("conflict", "Checkpoint phase changed.");
        yield* events.writeWithEffects({ events: [...extra, event], effects });
      }),
    );
    return next;
  });

  const observe = (journal: Journal, repo: Journal["repositories"][number], ref?: string) =>
    git.capture({
      repository: repo.checkout,
      cacheRef: "",
      excludePaths: scopePaths(
        path,
        repo.checkout.cwd,
        journal.repositories.map(({ checkout }) => checkout.cwd),
      ),
      ...(ref === undefined ? {} : { ref }),
    });

  const assertNoPeers = Effect.fn("CheckpointOperations.assertNoPeers")(function* (
    row: Row,
    journal: Journal,
  ) {
    const activePeers = yield* sql<{ readonly cwd: string }>`
      WITH active_runs AS (
        SELECT run.thread_id, capture.manifest_json
        FROM orchestration_v2_projection_runs AS run
        LEFT JOIN orchestration_v2_turn_checkpoints AS capture
          ON capture.thread_id = run.thread_id AND capture.run_id = run.run_id
        WHERE run.thread_id <> ${row.thread_id}
          AND (run.status IN ('preparing', 'running', 'waiting')
            OR (run.status = 'starting' AND capture.provider_requested = 1)
            OR json_extract(run.payload_json, '$.checkpoint.state') = 'pending')
      ), working_threads AS (
        SELECT thread_id FROM active_runs
        UNION
        SELECT thread_id FROM orchestration_v2_projection_provider_threads
        WHERE thread_id <> ${row.thread_id}
          AND json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
      ), checkouts AS (
        SELECT coalesce(json_extract(thread.payload_json, '$.worktreePath'), project.workspace_root) AS cwd
        FROM working_threads AS active
        JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = active.thread_id
        JOIN projection_projects AS project ON project.project_id = thread.project_id
        WHERE thread.deleted_at IS NULL
        UNION
        SELECT json_extract(repo.value, '$.checkout.cwd') AS cwd
        FROM active_runs AS active CROSS JOIN json_each(active.manifest_json, '$.repositories') AS repo
      )
      SELECT DISTINCT cwd FROM checkouts WHERE cwd IS NOT NULL
    `;
    for (const peer of activePeers) {
      const cwd = yield* canonicalWorkspacePath(fs, path, peer.cwd);
      if (workspaceRootsOverlap(path, [cwd], journal.roots)) {
        return yield* error("conflict", "Another thread is using an overlapping checkout.");
      }
    }
  });

  const requireInventory = Effect.fn("CheckpointOperations.requireInventory")(function* (
    journal: Journal,
  ) {
    const byRoot = new Map(journal.repositories.map((repo) => [repo.checkout.cwd, repo]));
    for (const repo of journal.repositories) {
      if (
        !equalIdentity(yield* git.repository(repo.checkout.cwd), repo.checkout) ||
        (yield* git.submodules(repo.checkout.cwd)).some((cwd) => !byRoot.has(cwd))
      ) {
        return yield* error("conflict", "A checkout or populated submodule changed.");
      }
    }
  });

  const nativeInput = Effect.fn("CheckpointOperations.nativeInput")(function* (
    row: Row,
    journal: Journal,
    { providerSessions }: ApplyDependencies,
  ) {
    if (journal.request.type !== "rewind")
      return yield* error("unavailable", "This operation has no provider rollback.");
    const projection = yield* projections.getThreadRecords(row.thread_id, [
      "runs",
      "providerSessions",
      "providerThreads",
      "providerTurns",
      "attempts",
    ]);
    const selected = projection.runs.find(
      (run) => run.id === (journal.request.type === "rewind" && journal.request.runId),
    );
    const retained = projection.runs.find((run) => run.id === journal.retainedRunId);
    const latest = latestExecutedRun(projection.runs);
    const providerThread = projection.providerThreads.find(
      ({ id }) => id === projection.thread.activeProviderThreadId,
    );
    const session = projection.providerSessions.find(
      ({ id }) => id === providerThread?.providerSessionId,
    );
    const firstRemovedTurn =
      selected && providerTurnForRun(projection, selected)?.nativeTurnRef?.nativeId;
    const expectedOriginalHead =
      latest && providerTurnForRun(projection, latest)?.nativeTurnRef?.nativeId;
    const retainedTurn = retained && providerTurnForRun(projection, retained);
    if (
      latest?.id !== journal.request.expectedLatestRunId ||
      projection.runs.some(busy) ||
      providerThread?.nativeThreadRef?.nativeId == null ||
      !session?.capabilities.checkpointing.providerCanRollbackConversation ||
      !firstRemovedTurn ||
      !expectedOriginalHead ||
      (retained !== undefined && retainedTurn?.nativeTurnRef == null)
    ) {
      return yield* error(
        "fork_available",
        "The provider no longer has a verified rollback boundary.",
      );
    }
    const runtimePolicy = yield* policy.resolve({
      thread: projection.thread,
      modelSelection: latest.modelSelection,
    });
    const runtime = yield* providerSessions.open({
      threadId: row.thread_id,
      providerSessionId: session.id,
      modelSelection: latest.modelSelection,
      runtimePolicy,
      resumeFromSession: session,
      initialNativeThreadId: providerThread.nativeThreadRef.nativeId,
      requireInitialNativeThread: true,
    });
    if (runtime.prepareRollback === undefined) {
      return yield* error(
        "fork_available",
        "The provider cannot verify an exact rollback boundary.",
      );
    }
    const target: ProviderAdapter.ProviderAdapterV2RollbackTarget =
      retainedTurn === undefined || retained === undefined
        ? { type: "thread_start", appRunOrdinal: 0, checkpointId: journal.checkpointId }
        : {
            type: "provider_turn",
            appRunOrdinal: retained.ordinal,
            providerTurn: retainedTurn,
            checkpointId: journal.checkpointId,
          };
    return {
      runtime,
      runtimePolicy,
      sessionId: session.id,
      modelSelection: latest.modelSelection,
      firstRemovedTurn,
      expectedOriginalHead,
      input: {
        providerThread,
        target,
        providerThreadTurns: projection.providerTurns.filter(
          (turn) => turn.providerThreadId === providerThread.id,
        ),
      },
    };
  });

  const finishRewind = Effect.fn("CheckpointOperations.finishRewind")(function* (
    row: Row,
    journal: Journal,
  ) {
    const commit = events.withProviderBatch(
      Effect.gen(function* () {
        const projection = yield* projections.getThreadRecords(row.thread_id, [
          "runs",
          "subagents",
          "contextHandoffs",
          "contextTransfers",
        ]);
        const emitted: OrchestrationV2DomainEvent[] = [];
        const now = yield* DateTime.now;
        const metadata = { threadId: row.thread_id, occurredAt: now };
        const id = () => ids.allocate.event({ threadId: row.thread_id });
        const affected = new Set(journal.affectedRunIds);
        if (journal.providerThread === undefined)
          return yield* error("conflict", "The saved provider pointer is unavailable.");
        const providerThread = journal.providerThread;
        emitted.push(
          {
            ...metadata,
            id: yield* id(),
            type: "provider-thread.updated",
            providerInstanceId: providerThread.providerInstanceId,
            payload: providerThread,
          },
          {
            ...metadata,
            id: yield* id(),
            type: "thread.metadata-updated",
            payload: {
              ...projection.thread,
              activeProviderThreadId: providerThread.id,
              updatedAt: now,
            },
          },
        );
        for (const run of projection.runs) {
          if (!affected.has(run.id)) continue;
          emitted.push({
            ...metadata,
            id: yield* id(),
            type: "run.updated",
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            payload: {
              ...run,
              status: "rolled_back",
              rolledBackAt: now,
              ...(run.delegatedCompletion === undefined
                ? {}
                : {
                    delegatedCompletion: {
                      ...run.delegatedCompletion,
                      disposition: "disposed",
                      delivery: null,
                    },
                  }),
            },
          });
        }
        for (const handoff of projection.contextHandoffs) {
          if (!affected.has(handoff.targetRunId)) continue;
          emitted.push({
            ...metadata,
            id: yield* id(),
            type: "context-handoff.updated",
            payload: { ...handoff, status: "superseded", updatedAt: now },
          });
        }
        for (const transfer of projection.contextTransfers) {
          if (transfer.targetRunId === null || !affected.has(transfer.targetRunId)) continue;
          emitted.push({
            ...metadata,
            id: yield* id(),
            type: "context-transfer.updated",
            payload: { ...transfer, status: "superseded", updatedAt: now },
          });
        }
        for (const task of projection.subagents) {
          if (task.runId === null || !affected.has(task.runId)) continue;
          const {
            workState: _workState,
            pause: _pause,
            autoResumePending: _pending,
            ...rest
          } = task;
          emitted.push({
            ...metadata,
            id: yield* id(),
            type: "subagent.updated",
            runId: task.runId,
            nodeId: task.id,
            payload: {
              ...rest,
              status: "rolled_back",
              completedAt: task.completedAt ?? now,
              updatedAt: now,
              completionDelivery: { state: "disposed", observedByRunId: null },
            },
          });
        }
        const commandId = CommandId.make(`${row.request_id}:stop-rewound-delegates`);
        const settleTasks = projection.subagents.some(
          (task) => task.origin === "app_owned" && task.runId !== null && affected.has(task.runId),
        );
        yield* advance(
          row,
          "completed",
          journal,
          emitted,
          undefined,
          settleTasks
            ? [
                {
                  id: `effect:${commandId}:delegated-tasks.stop`,
                  commandId,
                  threadId: row.thread_id,
                  request: {
                    type: "delegated-tasks.stop",
                    ownerRunIds: journal.affectedRunIds,
                    reason: "The owning turn was rewound.",
                  },
                },
              ]
            : [],
        );
      }),
    );
    return yield* events.withDelegatedHistoryFence(commit);
  });

  const cleanupFork = Effect.fn("CheckpointOperations.cleanupFork")(function* (journal: Journal) {
    for (const repo of journal.repositories.toSorted(
      (a, b) => b.forkPath!.length - a.forkPath!.length,
    )) {
      yield* git.removeForkWorktree(repo.checkout, repo.forkPath!, repo.target.headOid!);
    }
    if (journal.taskFolder !== undefined && folders !== undefined) {
      yield* folders.remove(journal.taskFolder.root);
    }
  });

  const prepareFork = Effect.fn("CheckpointOperations.prepareFork")(function* (
    row: Row,
    journal: Journal,
  ) {
    const { request, forkRoot, taskFolder } = journal;
    if (request.type !== "fork" || forkRoot === undefined)
      return yield* error("unavailable", "The fork plan is missing.");
    const forkWorkspacePath = taskFolder?.projectPath ?? forkRoot;
    const commandId = CommandId.make(`${row.request_id}:checkpoint-fork`);
    const prior = yield* receipts.getByCommandId(commandId);
    if (
      Option.isSome(prior) &&
      prior.value.status === "accepted" &&
      prior.value.commandType === "thread.fork" &&
      prior.value.threadId === request.targetThreadId
    ) {
      const existing = yield* projections.getThread(request.targetThreadId);
      if (existing.worktreePath !== forkWorkspacePath)
        return yield* error("conflict", "Fork workspace does not match its receipt.");
      return { current: row, command: null };
    }
    if ((yield* canonicalWorkspacePath(fs, path, forkRoot)) !== forkRoot) {
      return yield* error("conflict", "The isolated fork path was redirected.");
    }
    yield* fs.makeDirectory(forkRoot, { recursive: true, mode: 0o700 });
    let current = row;
    if (row.phase === "requested") current = yield* advance(row, "restoring", journal);
    const repos = journal.repositories.toSorted((a, b) => a.forkPath!.length - b.forkPath!.length);
    yield* fs.makeDirectory(forkWorkspacePath, { recursive: true, mode: 0o700 });
    const command = yield* Effect.gen(function* () {
      const checkouts = [];
      for (const repo of repos) {
        const cwd = repo.forkPath!;
        if ((yield* canonicalWorkspacePath(fs, path, cwd)) !== cwd) {
          return yield* error("conflict", "A fork repository path was redirected.");
        }
        yield* fs.makeDirectory(path.dirname(cwd), { recursive: true });
        const checkout = yield* git.forkWorktree(repo.checkout, cwd, repo.target.headOid!);
        checkouts.push({ ...repo, checkout, target: { ...repo.target, headRef: null } });
      }
      const destination = { ...journal, repositories: checkouts };
      for (const repo of destination.repositories) {
        const preimage = yield* observe(destination, repo);
        if (preimage.headOid !== repo.target.headOid || preimage.headRef !== null) {
          return yield* error("conflict", "The isolated base checkout changed.");
        }
        if (!equalSnapshot(preimage, repo.target)) {
          yield* git.restore({ repository: repo.checkout, preimage, target: repo.target });
        }
        if (!equalSnapshot(yield* observe(destination, repo), repo.target)) {
          return yield* error("conflict", "Could not verify the isolated checkout.");
        }
      }
      if (taskFolder !== undefined && folders !== undefined) yield* folders.put(taskFolder);
      return {
        type: "thread.fork",
        commandId,
        sourceThreadId: row.thread_id,
        targetThreadId: request.targetThreadId,
        sourcePoint: { type: "run", runId: request.runId },
        createdBy: "user",
        creationSource: "web",
        workspaceOverride: { worktreePath: forkWorkspacePath, branch: null },
      } satisfies OrchestrationV2ServerCommand;
    }).pipe(Effect.onError(() => cleanupFork(journal).pipe(Effect.ignoreCause({ log: true }))));

    return { current, command };
  });

  const work = Effect.fn("CheckpointOperations.work")(function* (
    start: Row,
    initial: Journal,
    dependencies: ApplyDependencies,
  ) {
    let row = start;
    let journal = initial;
    if (journal.request.type === "rewind") {
      const thread = yield* projections.getThread(row.thread_id);
      const workspace = yield* policy.resolve({ thread, modelSelection: thread.modelSelection });
      const cwd =
        workspace.cwd === null ? null : yield* canonicalWorkspacePath(fs, path, workspace.cwd);
      if (cwd === null || !workspaceRootsOverlap(path, [cwd], [journal.cwd])) {
        return yield* error(
          "fork_available",
          "The thread moved to a different checkout. Fork at the recorded checkpoint.",
        );
      }
    }
    yield* requireInventory(journal);
    yield* assertNoPeers(row, journal);
    if (row.phase === "requested") {
      if (journal.request.type === "restore_green" && !journal.greenTargetsPrepared) {
        if (verification === undefined)
          return yield* error("unavailable", "Verification restore is unavailable.");
        const plan = yield* verification.greenRestorePlan(
          row.thread_id,
          journal.request.expectedResultId,
        );
        if (
          plan.repositories.length !== journal.repositories.length ||
          plan.repositories.some((repo, index) => {
            const recorded = journal.repositories[index];
            return (
              recorded === undefined ||
              !equalIdentity(repo.checkout, recorded.checkout) ||
              !equalSnapshot(repo.target, recorded.target)
            );
          })
        ) {
          return yield* error(
            "conflict",
            "The verified checkout changed after the restore request.",
          );
        }
        const repositories = yield* verification.verifyGreenRestorePins(plan);
        for (const repo of repositories) {
          const ref = operationPin(row, repo.id, "after");
          yield* git.removeUnsealed(repo.checkout, ref);
          yield* git.pinSnapshot(repo.checkout, ref, repo.target);
        }
        journal = { ...journal, repositories, greenTargetsPrepared: true };
        row = yield* advance(row, "requested", journal);
      }
      const prepared = { ...journal, repositories: [...journal.repositories] };
      for (const [index, repo] of prepared.repositories.entries()) {
        if (repo.preimage !== undefined) continue;
        const ref = operationPin(row, repo.id, "before");
        yield* git.removeUnsealed(repo.checkout, ref);
        const preimage = yield* observe(journal, repo, ref);
        if (preimage.headOid !== repo.target.headOid || preimage.headRef !== repo.target.headRef) {
          yield* git.removePin(repo.checkout, ref, preimage);
          return yield* journal.request.type === "restore_green"
            ? error("conflict", "A checkout HEAD moved after the restore request.")
            : error(
                "fork_available",
                "HEAD moved since the checkpoint. Fork at the recorded commit instead.",
              );
        }
        prepared.repositories[index] = { ...repo, preimage };
        row = yield* advance(row, "requested", prepared);
      }
      journal = prepared;
      row = yield* advance(row, "prepared", journal);
    }
    if (row.phase === "prepared") {
      for (const repo of journal.repositories) {
        const current = yield* observe(journal, repo);
        if (
          repo.preimage === undefined ||
          classify(current, repo.preimage, repo.target) === "divergent"
        ) {
          yield* advance(
            row,
            "repair_required",
            { ...journal, repairFrom: row.phase },
            [],
            error("conflict", "A repository changed after its backup was recorded."),
          );
          return;
        }
        yield* git.restore({
          repository: repo.checkout,
          preimage: current,
          target: repo.target,
          checkOnly: true,
        });
      }
      if (journal.request.type === "rewind") {
        const { runtime, input, firstRemovedTurn, expectedOriginalHead } = yield* nativeInput(
          row,
          journal,
          dependencies,
        );
        const boundary = yield* runtime.prepareRollback!({
          ...input,
          firstRemovedTurn,
          expectedOriginalHead,
        }).pipe(
          Effect.mapError(() =>
            error(
              "fork_available",
              "The provider could not verify this boundary. Fork at the checkpoint instead.",
            ),
          ),
        );
        journal = { ...journal, boundary };
        row = yield* advance(row, "provider_in_flight", journal);
      }
    }
    if (row.phase === "provider_in_flight") {
      if (journal.boundary === undefined)
        return yield* error("conflict", "The native rollback boundary is missing.");
      const { runtime, runtimePolicy, sessionId, modelSelection, input } = yield* nativeInput(
        row,
        journal,
        dependencies,
      );
      const applied = yield* runtime.rollbackThread({ ...input, boundary: journal.boundary });
      const providerThread = { ...applied.providerThread, id: input.providerThread.id };
      yield* dependencies.providerSessions.forgetLoadedProviderThread({
        providerSessionId: sessionId,
        threadId: row.thread_id,
        providerThread: input.providerThread,
        runtimePolicy,
        modelSelection,
      });
      journal = { ...journal, providerThread };
      row = yield* advance(row, "provider_applied", journal);
    }
    if (row.phase === "provider_applied" || row.phase === "prepared") {
      row = yield* advance(row, "restoring", journal);
    }
    if (row.phase === "restoring") {
      const plan = [];
      for (const repo of journal.repositories) {
        if (repo.preimage === undefined)
          return yield* error("conflict", "The repository backup is missing.");
        const state = classify(yield* observe(journal, repo), repo.preimage, repo.target);
        if (state === "divergent")
          return yield* error(
            "conflict",
            "A repository diverged from both its backup and target. Reconcile it before resuming.",
          );
        if (state === "untouched")
          plan.push({ repository: repo.checkout, preimage: repo.preimage, target: repo.target });
      }
      for (const repo of plan) yield* git.restore(repo);
      yield* requireInventory(journal);
      for (const repo of journal.repositories) {
        if (!equalSnapshot(yield* observe(journal, repo), repo.target)) {
          return yield* error("conflict", "A repository did not reach its recorded target.");
        }
      }
      if (journal.request.type === "rewind") yield* finishRewind(row, journal);
      else yield* advance(row, "completed", journal);
    }
  });

  const apply = Effect.fn("TurnCheckpointService.apply")(function* (
    requestId: CommandId,
    dependencies: ApplyDependencies,
  ) {
    const row = yield* load(requestId);
    if (row === undefined || row.phase === "repair_required") return;
    const journal = yield* decodeJournal(row.journal_json);
    const releasePins = (current: Row, saved: Journal) =>
      Effect.forEach(
        saved.repositories,
        (repo) =>
          Effect.gen(function* () {
            if (repo.preimage !== undefined) {
              yield* git.removePin(
                repo.checkout,
                operationPin(current, repo.id, "before"),
                repo.preimage,
              );
            }
            if (saved.greenTargetsPrepared) {
              yield* git.removePin(
                repo.checkout,
                operationPin(current, repo.id, "after"),
                repo.target,
              );
            }
          }),
        { discard: true },
      );
    const reconcile = Effect.fn("CheckpointOperations.reconcile")(function* (cause: unknown) {
      const current = yield* load(requestId);
      if (current === undefined || terminal(current.phase)) return;
      const saved = yield* decodeJournal(current.journal_json);
      const failed =
        !isForbiddenPath(cause) && (current.phase === "requested" || current.phase === "prepared");
      if (!isApplyError(cause))
        yield* Effect.logWarning("Checkpoint operation failed", { requestId, cause });
      yield* advance(
        current,
        failed ? "failed" : "repair_required",
        failed ? saved : { ...saved, repairFrom: current.phase },
        [],
        isApplyError(cause)
          ? cause
          : error(
              "unavailable",
              failed
                ? "The checkout or provider could not be prepared."
                : "Verify the affected worktrees and provider history before resuming.",
            ),
      );
    });
    const locked = Effect.gen(function* () {
      if (!terminal(row.phase)) {
        const directories = new Set([
          ...journal.roots,
          ...(journal.pinDirectories ?? []),
          ...journal.repositories.flatMap(({ checkout }) => [
            checkout.cwd,
            checkout.gitDir,
            checkout.commonDir,
          ]),
        ]);
        yield* Effect.forEach(directories, (directory) => assertNotStockT3Home(directory), {
          discard: true,
        });
        if (journal.request.type === "fork") return yield* prepareFork(row, journal);
        yield* work(row, journal, dependencies);
      }
    });
    const keys = [...new Set(journal.repositories.map(({ checkout }) => checkout.cwd))].toSorted();
    const commonDirs = [
      ...new Set([
        ...journal.repositories.map(({ checkout }) => checkout.commonDir),
        ...(journal.pinDirectories ?? []),
      ]),
    ]
      .filter((directory) => !keys.includes(directory))
      .toSorted();
    const useWorkspace = <A, E>(effect: Effect.Effect<A, E>) =>
      withFreshCheckpointReservation(
        fs,
        path,
        currentRoots(row.thread_id).pipe(
          Effect.map(({ roots, folder }) => ({ roots: [...journal.roots, ...roots], folder })),
        ),
        ({ folder }) =>
          [...keys, ...commonDirs].reduceRight(
            (operation, key) => withWorkspaceLease(key, operation),
            requireRecordedLayout(folder, journal).pipe(Effect.andThen(effect)),
          ),
      );
    yield* Effect.gen(function* () {
      const preparedFork = yield* useWorkspace(locked);
      if (preparedFork !== undefined) {
        const { command, current } = preparedFork;
        if (command !== null) {
          yield* dependencies.dispatch(command).pipe(
            Effect.onError(() =>
              Effect.gen(function* () {
                const receipt = yield* receipts.getByCommandId(command.commandId);
                if (Option.isNone(receipt) || receipt.value.status !== "accepted") {
                  yield* useWorkspace(cleanupFork(journal));
                }
              }).pipe(Effect.ignoreCause({ log: true })),
            ),
          );
        }
        yield* advance(current, "completed", journal);
      }
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => reconcile(Option.getOrElse(Cause.findErrorOption(cause), () => cause)),
      ),
    );
    const current = yield* load(requestId);
    if (current !== undefined && terminal(current.phase)) {
      yield* setFence(requestId, null);
      yield* useWorkspace(releasePins(current, yield* decodeJournal(current.journal_json)));
    }
  });

  const cleanup = Effect.fn("TurnCheckpointService.cleanup")(function* (threadId: ThreadId) {
    const rows = yield* sql<{ readonly run_id: RunId; readonly manifest_json: string }>`
      SELECT checkpoint.run_id, checkpoint.manifest_json
      FROM orchestration_v2_turn_checkpoints AS checkpoint
      WHERE checkpoint.thread_id = ${threadId}
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads AS source
          WHERE source.thread_id = ${threadId} AND source.deleted_at IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads AS child
          WHERE child.deleted_at IS NULL AND json_extract(child.payload_json, '$.forkedFrom.threadId') = ${threadId}
            AND json_extract(child.payload_json, '$.forkedFrom.runId') = checkpoint.run_id
        )
    `;
    for (const row of rows) {
      const manifest = yield* decodeManifestPins(row.manifest_json);
      for (const repo of manifest.repositories) {
        if (repo.checkout === null) continue;
        const checkout = repo.checkout;
        yield* withWorkspaceLease(
          checkout.commonDir,
          Effect.forEach(
            ["before", "after"] as const,
            (phase) => {
              const snapshot = repo[phase];
              return snapshot === undefined
                ? Effect.void
                : git.removePin(
                    checkout,
                    `refs/hobotnica/checkpoints/t-${hex(threadId)}/r-${hex(row.run_id)}/${repo.id}/${phase}`,
                    snapshot,
                  );
            },
            { discard: true },
          ),
        );
      }
    }
  });
  return { request, apply, cleanup };
});

export class CheckpointOperations extends Context.Service<
  CheckpointOperations,
  Effect.Success<typeof make>
>()("hobotnica/orchestration-v2/CheckpointOperations") {}

export const layer = Layer.effect(CheckpointOperations, make.pipe(Effect.orDie));
