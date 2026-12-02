import * as NodeBuffer from "node:buffer";
import {
  CheckpointId,
  type CheckpointScopeId,
  type ProjectId,
  type RunId,
  type ThreadId,
  TurnDiffError,
  type TurnDiffInput,
  type TurnDiffResult,
  type TurnCheckpointSummary,
  VerifyGateGitOid,
} from "@hobotnica/contracts";
import * as KeyedLock from "@hobotnica/shared/KeyedLock";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as VcsDriver from "../vcs/VcsDriver.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";

const Snapshot = Schema.Struct({
  indexTreeOid: VerifyGateGitOid,
  worktreeTreeOid: VerifyGateGitOid,
  headOid: Schema.NullOr(VerifyGateGitOid),
  headRef: Schema.NullOr(Schema.String),
});
const Manifest = Schema.Struct({
  cwd: Schema.String,
  repositories: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      checkout: Schema.NullOr(
        Schema.Struct({
          cwd: Schema.String,
          gitDir: Schema.String,
          commonDir: Schema.String,
        }),
      ),
      before: Schema.optional(Snapshot),
      after: Schema.optional(Snapshot),
    }),
  ),
  incomplete: Schema.optional(Schema.Boolean),
  reason: Schema.optional(
    Schema.Literals([
      "deadline",
      "baseline_lost",
      "capture_failed",
      "finalization_failed",
      "skipped_read_only",
    ]),
  ),
});

type Manifest = typeof Manifest.Type;
const ManifestJson = Schema.fromJsonString(Manifest);
const decodeManifest = Schema.decodeEffect(ManifestJson);
const encodeManifest = Schema.encodeSync(ManifestJson);

interface RunKey {
  readonly threadId: ThreadId;
  readonly runId: RunId;
}
interface CaptureInput extends RunKey {
  readonly scopeId: CheckpointScopeId;
}
interface BeforeInput extends CaptureInput {
  readonly cwd: string;
  readonly projectId: ProjectId;
  readonly adopted?: boolean;
  readonly workspaceAccess?: "read_only" | undefined;
}
interface Row {
  readonly state: string;
  readonly capture_session: string;
  readonly scope_id: string;
  readonly checkpoint_id: CheckpointId;
  readonly manifest_json: string;
  readonly shared_checkout_overlap: number;
  readonly provider_requested: number;
}

export class TurnCheckpointError extends Schema.TaggedError<TurnCheckpointError>()(
  "TurnCheckpointError",
  { cause: Schema.Defect() },
) {}

export class TurnCheckpointService extends Context.Service<
  TurnCheckpointService,
  {
    readonly readManifest: (
      input: RunKey,
    ) => Effect.Effect<
      { readonly checkpointId: CheckpointId; readonly manifest: Manifest } | undefined,
      TurnCheckpointError
    >;
    readonly before: (input: BeforeInput) => Effect.Effect<void>;
    readonly providerRequested: (input: RunKey) => Effect.Effect<void>;
    readonly pending: (input: RunKey) => Effect.Effect<TurnCheckpointSummary | undefined>;
    readonly after: (input: CaptureInput) => Effect.Effect<void, TurnCheckpointError>;
    readonly giveUp: (input: RunKey) => Effect.Effect<void, TurnCheckpointError>;
    readonly repair: Effect.Effect<ReadonlyArray<RunKey>, TurnCheckpointError>;
    readonly agentDiff: (input: {
      readonly threadId: ThreadId;
      readonly runId?: RunId | undefined;
      readonly repository?: string | undefined;
      readonly path?: string | undefined;
    }) => Effect.Effect<
      Omit<TurnDiffResult, "files"> & {
        readonly files: ReadonlyArray<{
          readonly path: string;
          readonly additions: number | null;
          readonly deletions: number | null;
        }>;
      },
      TurnDiffError
    >;
    readonly diff: (input: TurnDiffInput) => Effect.Effect<TurnDiffResult, TurnDiffError>;
  }
>()("hobotnica/orchestration-v2/TurnCheckpointService") {}

const hex = (id: string) => NodeBuffer.Buffer.from(id).toString("hex");
const prefix = ({ threadId, runId }: RunKey) =>
  `refs/hobotnica/checkpoints/t-${hex(threadId)}/r-${hex(runId)}`;
const slot = (key: RunKey, id: string, phase: "before" | "after") =>
  `${prefix(key)}/${id}/${phase}`;

const captureDeadline = "5 seconds";
const maxRepositories = 256;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const git = (yield* VcsDriver.VcsDriver).turnCheckpoints;
  const events = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const folders = yield* TaskFolderStore.TaskFolderStore;
  const path = yield* Path.Path;
  const locks = yield* KeyedLock.make<RunId>();
  const session = yield* (yield* SecureRandom.SecureRandom).uuidV4();

  const load = ({ threadId, runId }: RunKey) =>
    sql<Row>`
      SELECT * FROM orchestration_v2_turn_checkpoints
      WHERE thread_id = ${threadId} AND run_id = ${runId}
    `.pipe(Effect.map((rows) => rows[0]));
  const readManifest = Effect.fn("TurnCheckpointService.readManifest")(
    function* (input: RunKey) {
      const row = yield* load(input);
      if (row === undefined || row.state !== "ready") return undefined;
      return {
        checkpointId: row.checkpoint_id,
        manifest: yield* decodeManifest(row.manifest_json),
      };
    },
    Effect.mapError((cause) => new TurnCheckpointError({ cause })),
  );
  const saveManifest = ({ threadId, runId }: RunKey, manifest: Manifest) =>
    sql`
      UPDATE orchestration_v2_turn_checkpoints SET manifest_json = ${encodeManifest(manifest)}
      WHERE thread_id = ${threadId} AND run_id = ${runId}
    `;
  const saveState = ({ threadId, runId }: RunKey, state: string) =>
    sql`
      UPDATE orchestration_v2_turn_checkpoints SET state = ${state}
      WHERE thread_id = ${threadId} AND run_id = ${runId}
    `;
  const journal = (input: BeforeInput, manifest: Manifest, state: string) => sql`
    INSERT INTO orchestration_v2_turn_checkpoints
      (thread_id, run_id, scope_id, checkpoint_id, state, manifest_json, capture_session)
    VALUES (${input.threadId}, ${input.runId}, ${input.scopeId},
      ${CheckpointId.make(`turn:${hex(input.threadId)}:${hex(input.runId)}`)},
      ${state}, ${encodeManifest(manifest)}, ${session})
    ON CONFLICT(thread_id, run_id) DO NOTHING RETURNING run_id
  `;

  const inventory = Effect.fn("TurnCheckpointService.inventory")(function* (input: BeforeInput) {
    const task = yield* folders.findContaining(input.cwd);
    const project = Option.getOrUndefined(yield* projects.get(input.projectId));
    const candidates = [
      { cwd: input.cwd, nested: false },
      ...(task?.repositories.map((repo) => ({ cwd: repo.worktreePath, nested: true })) ?? []),
      ...(project?.trackedFolders ?? []).flatMap((repo) => {
        if (task?.repositories.some((mapping) => mapping.repositoryPath === repo.path)) return [];
        const relative = task === null ? "" : path.relative(task.anchor, repo.path);
        const cwd =
          task === null || relative === ".." || relative.startsWith(`..${path.sep}`)
            ? repo.path
            : path.resolve(task.root, relative);
        return [{ cwd, nested: true }];
      }),
    ];
    const repositories: Array<Manifest["repositories"][number]> = [];
    const seen = new Set<string>();
    const probed = new Set<string>();
    let incomplete = false;
    for (const candidate of candidates) {
      if (probed.has(candidate.cwd)) continue;
      if (repositories.length >= maxRepositories) {
        incomplete = true;
        break;
      }
      probed.add(candidate.cwd);
      const result = yield* Effect.result(git.repository(candidate.cwd));
      const checkout = result._tag === "Success" ? result.success : null;
      if (checkout === null && result._tag === "Success" && !candidate.nested) continue;
      if (checkout !== null && seen.has(checkout.gitDir)) continue;
      if (checkout !== null) {
        seen.add(checkout.gitDir);
        const modules = yield* Effect.result(git.submodules(checkout.cwd));
        if (modules._tag === "Success") {
          candidates.push(...modules.success.map((cwd) => ({ cwd, nested: true })));
        } else {
          incomplete = true;
        }
      }
      repositories.push({
        id: `repository-${repositories.length + 1}`,
        name: path.basename(checkout?.cwd ?? candidate.cwd).slice(0, 128) || "Repository",
        checkout,
      });
    }
    return { cwd: input.cwd, repositories, incomplete } satisfies Manifest;
  });

  const markOverlap = ({ threadId, runId }: RunKey) => sql`
    WITH peers AS (
      SELECT other.thread_id, other.run_id
      FROM orchestration_v2_turn_checkpoints AS own
      CROSS JOIN json_each(own.manifest_json, '$.repositories') AS repo
      JOIN orchestration_v2_projection_runs AS run
        ON run.thread_id <> own.thread_id
        AND (run.status IN ('starting', 'running', 'waiting')
          OR (CASE WHEN json_valid(run.payload_json) THEN json_extract(run.payload_json, '$.checkpoint.state') END) = 'pending')
      JOIN orchestration_v2_turn_checkpoints AS other
        ON other.thread_id = run.thread_id AND other.run_id = run.run_id
      CROSS JOIN json_each(other.manifest_json, '$.repositories') AS peer
      WHERE own.thread_id = ${threadId} AND own.run_id = ${runId}
        AND json_extract(repo.value, '$.checkout.gitDir') = json_extract(peer.value, '$.checkout.gitDir')
    )
    UPDATE orchestration_v2_turn_checkpoints SET shared_checkout_overlap = 1
    WHERE (thread_id, run_id) IN (SELECT thread_id, run_id FROM peers)
      OR (thread_id = ${threadId} AND run_id = ${runId} AND EXISTS (SELECT 1 FROM peers))
  `;

  const capture = Effect.fn("TurnCheckpointService.capture")(function* (
    input: CaptureInput,
    manifest: Manifest,
    phase: "before" | "after",
  ) {
    const repositories = [...manifest.repositories];
    for (const [index, entry] of repositories.entries()) {
      if (entry.checkout === null || (phase === "after" && entry.before === undefined)) continue;
      const checkout = entry.checkout;
      const excludePaths = repositories.flatMap(({ checkout: child }) => {
        if (child === null) return [];
        const relative = path.relative(checkout.cwd, child.cwd);
        return relative !== "" &&
          relative !== ".." &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative)
          ? [relative.split(path.sep).join("/")]
          : [];
      });
      const ref = slot(input, entry.id, phase);
      const snapshot = yield* git
        .capture({
          repository: checkout,
          ref,
          cacheRef: `refs/hobotnica/turn-index/t-${hex(input.threadId)}/${entry.id}`,
          excludePaths,
        })
        .pipe(Effect.option);
      if (Option.isSome(snapshot)) {
        repositories[index] = { ...entry, [phase]: snapshot.value };
        yield* saveManifest(input, { ...manifest, repositories });
      }
    }
  });

  const clean = (input: RunKey, manifest: Manifest, phase: "before" | "after", all = false) =>
    Effect.forEach(
      manifest.repositories,
      (repo) =>
        repo.checkout !== null && (all || repo[phase] === undefined)
          ? git.removeUnsealed(repo.checkout, slot(input, repo.id, phase)).pipe(Effect.ignore)
          : Effect.void,
      { concurrency: 4, discard: true },
    ).pipe(Effect.timeoutOption("1 second"), Effect.asVoid);

  const before = Effect.fn("TurnCheckpointService.before")(
    function* (input: BeforeInput) {
      const existing = yield* load(input);
      if (existing !== undefined) {
        const manifest = yield* decodeManifest(existing.manifest_json);
        if (existing.state === "before_capturing") {
          yield* clean(input, manifest, "before", true);
        }
        if (
          existing.state === "before_capturing" ||
          (existing.state === "before_ready" &&
            ((!input.adopted && existing.capture_session !== session) ||
              existing.scope_id !== input.scopeId ||
              manifest.cwd !== input.cwd))
        ) {
          yield* saveManifest(input, { ...manifest, reason: "baseline_lost" });
          yield* saveState(input, "before_lost");
        }
        return;
      }
      // A read-only run records no repositories, so writer overlap and restores never pair with it.
      if (input.workspaceAccess === "read_only") {
        yield* journal(
          input,
          { cwd: input.cwd, repositories: [], reason: "skipped_read_only" },
          "before_lost",
        );
        return;
      }
      const captureBefore = Effect.gen(function* () {
        const manifest = yield* inventory(input);
        if ((yield* journal(input, manifest, "before_capturing")).length === 0) return;
        yield* markOverlap(input);
        yield* capture(input, manifest, "before");
        const sealed = yield* load(input);
        if (sealed !== undefined)
          yield* clean(input, yield* decodeManifest(sealed.manifest_json), "before");
        yield* saveState(input, "before_ready");
      });
      let reason: NonNullable<Manifest["reason"]> = "baseline_lost";
      if (!input.adopted) {
        const result = yield* captureBefore.pipe(
          Effect.result,
          Effect.timeoutOption(captureDeadline),
        );
        if (Option.isSome(result) && result.value._tag === "Success") return;
        reason = Option.isNone(result) ? "deadline" : "capture_failed";
      }
      yield* journal(input, { cwd: input.cwd, repositories: [], reason }, "before_lost");
      const row = yield* load(input);
      if (row?.state === "before_capturing") {
        const manifest = yield* decodeManifest(row.manifest_json);
        yield* clean(input, manifest, "before");
        yield* saveManifest(input, { ...manifest, incomplete: true, reason });
        yield* saveState(input, "before_ready");
      }
    },
    (effect, { threadId, runId }) =>
      locks
        .withLock(runId, effect)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Turn baseline could not be recorded", { threadId, runId, cause }),
          ),
        ),
  );

  const providerRequested = Effect.fn("TurnCheckpointService.providerRequested")(
    function* ({ threadId, runId }: RunKey) {
      yield* sql`
        UPDATE orchestration_v2_turn_checkpoints SET provider_requested = 1
        WHERE thread_id = ${threadId} AND run_id = ${runId} AND provider_requested = 0
      `;
    },
    (effect, { threadId, runId }) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Provider request could not be recorded for the turn checkpoint", {
            threadId,
            runId,
            cause,
          }),
        ),
      ),
  );

  const pending = Effect.fn("TurnCheckpointService.pending")(
    function* (input: RunKey) {
      const row = yield* load(input);
      if (!row?.provider_requested || !row.state.startsWith("before_")) return undefined;
      const manifest = yield* decodeManifest(row.manifest_json);
      return {
        state: "pending",
        repositoryCount: manifest.repositories.length,
        changedRepositoryCount: 0,
        ...(row.shared_checkout_overlap ? { sharedCheckoutOverlap: true } : {}),
      } satisfies TurnCheckpointSummary;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const summary = (
    row: Row,
    manifest: Manifest,
    reason?: TurnCheckpointSummary["reasonCode"],
  ): TurnCheckpointSummary => {
    const paired = manifest.repositories.filter(
      (repo) => repo.before !== undefined && repo.after !== undefined,
    );
    const repositoryCount = manifest.repositories.length;
    const state =
      reason === "finalization_failed" || reason === "baseline_lost" || paired.length === 0
        ? "unavailable"
        : !manifest.incomplete && paired.length === repositoryCount
          ? "ready"
          : "partial";
    const reasonCode =
      reason ??
      manifest.reason ??
      (repositoryCount === 0 && !manifest.incomplete
        ? "no_repository"
        : state === "ready"
          ? undefined
          : "capture_failed");
    return {
      state,
      repositoryCount,
      changedRepositoryCount:
        state === "unavailable"
          ? 0
          : paired.filter((repo) => repo.before?.worktreeTreeOid !== repo.after?.worktreeTreeOid)
              .length,
      ...(reasonCode === undefined ? {} : { reasonCode }),
      ...(row.capture_session === session ? {} : { postRestart: true }),
      ...(row.shared_checkout_overlap ? { sharedCheckoutOverlap: true } : {}),
    };
  };
  const publish = (input: RunKey, checkpoint: TurnCheckpointSummary) =>
    events.withProviderBatch(
      Effect.gen(function* () {
        yield* saveState(input, checkpoint.state);
        yield* events.writeWithEffects({
          effects: [],
          events: [
            {
              ...input,
              type: "run.checkpoint.updated",
              id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
              occurredAt: yield* DateTime.now,
              payload: { runId: input.runId, checkpoint },
            },
          ],
        });
      }),
    );

  const giveUp = Effect.fn("TurnCheckpointService.giveUp")(
    function* (input: RunKey) {
      const row = yield* load(input);
      if (row === undefined || !/^(?:before_|after_capturing)/.test(row.state)) return;
      const manifest = yield* decodeManifest(row.manifest_json).pipe(
        Effect.orElseSucceed((): Manifest => ({ cwd: "", repositories: [] })),
      );
      if (row.state === "after_capturing") yield* clean(input, manifest, "after", true);
      if (row.state === "before_capturing" || !row.provider_requested)
        yield* clean(input, manifest, "before", true);
      if (row.provider_requested)
        yield* publish(input, summary(row, manifest, "finalization_failed"));
      else yield* saveState(input, "unavailable");
    },
    Effect.mapError((cause) => new TurnCheckpointError({ cause })),
  );

  const after = Effect.fn("TurnCheckpointService.after")(
    function* (input: CaptureInput) {
      const row = yield* load(input);
      if (row === undefined) return;
      if (row.state === "after_capturing" || row.state === "before_capturing")
        return yield* giveUp(input);
      if (row.state !== "before_ready" && row.state !== "before_lost") return;
      const manifest = yield* decodeManifest(row.manifest_json);
      if (!row.provider_requested) {
        yield* clean(input, manifest, "before", true);
        yield* saveState(input, "unavailable");
        return;
      }
      if (row.scope_id !== input.scopeId || row.state === "before_lost") {
        yield* publish(input, summary(row, manifest, manifest.reason ?? "baseline_lost"));
        return;
      }
      const claimed = yield* sql`
      UPDATE orchestration_v2_turn_checkpoints SET state = 'after_capturing'
      WHERE thread_id = ${input.threadId} AND run_id = ${input.runId} AND state = 'before_ready'
      RETURNING run_id
    `;
      if (claimed.length === 0) return;
      const result = yield* markOverlap(input).pipe(
        Effect.andThen(capture(input, manifest, "after")),
        Effect.timeoutOption(captureDeadline),
      );
      const sealed = (yield* load(input)) ?? row;
      const recorded = yield* decodeManifest(sealed.manifest_json);
      yield* clean(input, recorded, "after");
      const timedOut = Option.isNone(result);
      yield* publish(
        input,
        summary(
          sealed,
          timedOut ? { ...recorded, incomplete: true } : recorded,
          timedOut ? "deadline" : undefined,
        ),
      );
    },
    (effect, input) =>
      locks
        .withLock(input.runId, effect)
        .pipe(Effect.mapError((cause) => new TurnCheckpointError({ cause }))),
  );

  const repair = Effect.gen(function* () {
    const orphaned = yield* sql<{ readonly threadId: ThreadId; readonly runId: RunId }>`
      SELECT run.thread_id AS threadId, run.run_id AS runId
      FROM orchestration_v2_projection_runs AS run
      LEFT JOIN orchestration_v2_turn_checkpoints AS capture
        ON capture.thread_id = run.thread_id AND capture.run_id = run.run_id
      LEFT JOIN orchestration_v2_effect_outbox AS finalizer
        ON finalizer.effect_id = 'effect:run.finalize:' || run.run_id
      WHERE ((CASE WHEN json_valid(run.payload_json) THEN json_extract(run.payload_json, '$.checkpoint.state') END) = 'pending'
        OR (capture.state IN ('before_capturing', 'before_ready', 'before_lost', 'after_capturing')
          AND run.status IN ('completed', 'failed', 'interrupted', 'cancelled')))
        AND (finalizer.status IS NULL OR finalizer.status NOT IN ('pending', 'running'))
    `;
    for (const input of orphaned) {
      if ((yield* load(input)) === undefined) {
        yield* publish(input, {
          state: "unavailable",
          repositoryCount: 0,
          changedRepositoryCount: 0,
          reasonCode: "finalization_failed",
          postRestart: true,
        });
      } else {
        yield* giveUp(input);
      }
    }
    return orphaned;
  }).pipe(Effect.mapError((cause) => new TurnCheckpointError({ cause })));

  const diff = Effect.fn("TurnCheckpointService.diff")(function* (
    input: TurnDiffInput,
    fullPatch = false,
  ) {
    const row = yield* load(input).pipe(
      Effect.mapError(() => new TurnDiffError({ code: "diff_unavailable" })),
    );
    if (row === undefined || (row.state !== "ready" && row.state !== "partial")) {
      return yield* new TurnDiffError({ code: "not_recorded" });
    }
    const manifest = yield* decodeManifest(row.manifest_json).pipe(
      Effect.mapError(() => new TurnDiffError({ code: "diff_unavailable" })),
    );
    const repositories = manifest.repositories.map((repo) => ({
      id: repo.id,
      name: repo.name,
      state:
        repo.before === undefined || repo.after === undefined
          ? ("unavailable" as const)
          : repo.before.worktreeTreeOid === repo.after.worktreeTreeOid
            ? ("unchanged" as const)
            : ("changed" as const),
    }));
    const base = { repositories, files: [], stats: [], patch: "", truncated: false };
    if (!fullPatch && input.repositoryId === undefined && input.filePath === undefined) return base;
    const repo =
      input.repositoryId === undefined && fullPatch
        ? (manifest.repositories.find(
            ({ before, after }) =>
              before !== undefined &&
              after !== undefined &&
              before.worktreeTreeOid !== after.worktreeTreeOid,
          ) ??
          manifest.repositories.find(
            ({ before, after }) => before !== undefined && after !== undefined,
          ))
        : manifest.repositories.find(
            ({ id, name }) =>
              id === input.repositoryId || (fullPatch && name === input.repositoryId),
          );
    if (fullPatch && repo === undefined && input.repositoryId === undefined) return base;
    if (repo === undefined) return yield* new TurnDiffError({ code: "invalid_selection" });
    if (repo.checkout === null || repo.before === undefined || repo.after === undefined) {
      return yield* new TurnDiffError({ code: "diff_unavailable" });
    }
    const trees = {
      repository: repo.checkout,
      before: repo.before.worktreeTreeOid,
      after: repo.after.worktreeTreeOid,
    };
    return yield* Effect.gen(function* () {
      const listing = yield* git.files({ ...trees, stats: fullPatch });
      if (!fullPatch && input.filePath === undefined) return { ...base, ...listing };
      if (input.filePath !== undefined && !listing.files.includes(input.filePath))
        return yield* new TurnDiffError({ code: "invalid_selection" });
      const patch = yield* git.patch({
        ...trees,
        ...(input.filePath === undefined ? {} : { filePath: input.filePath }),
      });
      return {
        ...base,
        ...listing,
        patch: patch.patch,
        truncated: listing.truncated || patch.truncated,
      };
    }).pipe(
      Effect.mapError((cause) =>
        cause._tag === "TurnDiffError" ? cause : new TurnDiffError({ code: "diff_unavailable" }),
      ),
    );
  });

  const agentDiff: TurnCheckpointService["Service"]["agentDiff"] = Effect.fn(
    "TurnCheckpointService.agentDiff",
  )(function* (input) {
    const [row] = yield* sql<{ readonly run_id: RunId }>`
      SELECT run.run_id FROM orchestration_v2_projection_runs AS run
      JOIN orchestration_v2_turn_checkpoints AS checkpoint
        ON checkpoint.thread_id = run.thread_id AND checkpoint.run_id = run.run_id
      WHERE run.thread_id = ${input.threadId} AND checkpoint.state IN ('ready', 'partial')
        ${input.runId === undefined ? sql`` : sql`AND run.run_id = ${input.runId}`}
      ORDER BY run.ordinal DESC, checkpoint.rowid DESC LIMIT 1
    `.pipe(Effect.mapError(() => new TurnDiffError({ code: "diff_unavailable" })));
    if (row === undefined) return yield* new TurnDiffError({ code: "not_recorded" });
    const result = yield* diff(
      {
        threadId: input.threadId,
        runId: row.run_id,
        ...(input.repository === undefined ? {} : { repositoryId: input.repository }),
        ...(input.path === undefined ? {} : { filePath: input.path }),
      },
      true,
    );
    const { stats, files, ...rest } = result;
    return {
      ...rest,
      files:
        stats.length === 0
          ? files.map((path) => ({ path, additions: null, deletions: null }))
          : stats.filter(({ path }) => input.path === undefined || path === input.path),
    };
  });

  return TurnCheckpointService.of({
    agentDiff,
    readManifest,
    before,
    providerRequested,
    pending,
    after,
    giveUp,
    repair,
    diff: Effect.fn("TurnCheckpointService.diffForClient")(function* (input) {
      const { stats: _stats, ...result } = yield* diff(input);
      return result;
    }),
  });
});

export const layer = Layer.effect(TurnCheckpointService, make);
