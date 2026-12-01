// Answers stay in the secret store behind one-use refs; orchestration records only request status.
// Consuming tools keep values out of transcripts, projections, clients and model context.
// A `file` request instead moves its value to an owner-only file for the agent's own shell.
// A secret the user pasted in chat goes straight to such a file, with no card.
import {
  CommandId,
  SecretRef,
  SecretRequestError,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type SecretReference,
  type SecretRequestAnswerInput,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as SecretResolver from "@hobotnica/secret-provider-core/server/SecretResolver";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

const SECRET_REF_PREFIX = "secret-ref:";
const storeName = (ref: SecretRef) => `secret-request-${ref.slice(SECRET_REF_PREFIX.length)}`;
const REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;
const SECRET_REF_TTL_MS = 24 * 60 * 60 * 1000;
const STORE_NAME_PATTERN = /^(secret-request-[0-9a-f]{32})\.bin$/;
const FILE_OWNER_PATTERN = /^owner-[0-9a-f]{32}-([0-9a-f]{32})$/;
const FILE_NAME_PATTERN = /^[0-9a-f]{32}(\.partial)?$/;

const StoredSecret = Schema.fromJsonString(
  Schema.Struct({
    projectId: Schema.String,
    threadId: Schema.optionalKey(ThreadId),
    turnItemId: Schema.optionalKey(TurnItemId),
    answerGeneration: Schema.optionalKey(Schema.Int),
    value: Schema.String,
    savedAt: Schema.Number,
  }),
);
const encodeStored = Schema.encodeEffect(StoredSecret);
const decodeStored = Schema.decodeUnknownOption(StoredSecret);

type SecretRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;
/** `undefined` names the value of a request without fields. */
type FieldName = string | undefined;
const fieldNames = (item: SecretRequestItem): ReadonlyArray<FieldName> =>
  item.fields?.map((field) => field.name) ?? [undefined];

function exactFields<A>(
  fields: NonNullable<SecretRequestItem["fields"]>,
  entries: Readonly<Record<string, A>>,
) {
  return (
    fields.length >= 1 &&
    fields.length <= 8 &&
    Object.keys(entries).length === fields.length &&
    fields.every((field) => Object.hasOwn(entries, field.name))
  );
}

export class SecretRequests extends Context.Service<
  SecretRequests,
  {
    readonly revokeThreadSecrets: (
      threadId: ThreadId,
      isStillSettled: Effect.Effect<boolean, SecretRequestError>,
    ) => Effect.Effect<void, SecretRequestError>;
    readonly answer: (input: SecretRequestAnswerInput) => Effect.Effect<void, SecretRequestError>;
    readonly savedRef: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<Option.Option<SecretRef>>;
    readonly savedRefs: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<Readonly<Record<string, SecretRef>>, SecretRequestError>;
    readonly consume: (input: {
      readonly ref: SecretRef;
      readonly projectId: ProjectId;
    }) => Effect.Effect<string, SecretRequestError>;
    /** Moves a saved `file` request's values to owner-only files, one per field. */
    readonly saveToFile: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<
      { readonly file: string } | { readonly files: { readonly [name: string]: string } },
      SecretRequestError
    >;
    /** Writes a secret the user pasted in chat to an owner-only file and returns its path. */
    readonly savePasted: (input: {
      readonly threadId: ThreadId;
      /** The provider session's namespace, so two sessions' keys never share a file. */
      readonly requestNamespace: string;
      readonly requestKey: string;
      readonly value: string;
    }) => Effect.Effect<string, SecretRequestError>;
  }
>()("hobotnica/secrets/SecretRequests") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const resolver = yield* SecretResolver.SecretResolver;
  // Beside the store's own files so the same owner-only directory and cleanup rules apply.
  const filesDir = store.directory === undefined ? undefined : path.join(store.directory, "files");

  const mac = yield* Mac.Mac;
  // Keyed by the salt's hex text, as refs saved by earlier versions were.
  const refKey = yield* Mac.key(
    Mac.hmacSha256,
    new TextEncoder().encode(
      Hex.encode(yield* store.getOrCreateRandom("secret-request-salt", 32).pipe(Effect.orDie)),
    ),
  ).pipe(Effect.orDie);
  const refFor = (
    threadId: ThreadId,
    turnItemId: string,
    field?: string,
    generation?: { readonly answerGeneration: number; readonly projectId: ProjectId },
  ) =>
    mac
      .sign(
        refKey,
        new TextEncoder().encode(
          generation !== undefined
            ? JSON.stringify([
                "secret-request-generation",
                threadId,
                generation.projectId,
                turnItemId,
                generation.answerGeneration,
                field,
              ])
            : field === undefined
              ? `${threadId}\u0000${turnItemId}`
              : `${threadId}\u0000${turnItemId}\u0000${field}`,
        ),
      )
      .pipe(
        Effect.orDie,
        Effect.map((tag) => SecretRef.make(`${SECRET_REF_PREFIX}${Hex.encode(tag).slice(0, 32)}`)),
      );
  const fieldRef = (item: SecretRequestItem, projectId: ProjectId, field: FieldName) =>
    refFor(
      item.threadId,
      item.id,
      field,
      item.answerGeneration === undefined
        ? undefined
        : { answerGeneration: item.answerGeneration, projectId },
    );
  const removeAnswered = (item: SecretRequestItem, projectId: ProjectId) =>
    Effect.forEach(fieldNames(item), (field) =>
      fieldRef(item, projectId, field).pipe(Effect.flatMap((ref) => removeLogged(storeName(ref)))),
    );

  const readReferences = Effect.fn("SecretRequests.readReferences")(function* (
    entries: ReadonlyArray<readonly [FieldName, SecretReference]>,
  ) {
    const values = yield* resolver.read(
      entries.map(([, reference]) => reference),
      { fresh: true },
    );
    const resolved: Array<readonly [FieldName, string]> = [];
    for (const [index, [field, reference]] of entries.entries()) {
      const value = values[index];
      if (value === undefined || value.trim() === "") {
        return yield* new SecretRequestError({
          reason: "reference_unreadable",
          provider: yield* resolver.label(reference.provider),
        });
      }
      resolved.push([field, value]);
    }
    return resolved;
  });

  const secretLock = yield* Semaphore.make(1);
  const loadCards = (threadId: ThreadId, withRuns = false) =>
    threadManagement
      .getThreadRecords(threadId, withRuns ? ["runs", "turnItems"] : ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
  const resolveValues = Effect.fn("SecretRequests.resolveValues")(function* (
    item: SecretRequestItem,
    answer: Exclude<SecretRequestAnswerInput["answer"], { readonly type: "decline" }>,
  ): Effect.fn.Return<ReadonlyArray<readonly [FieldName, string]>, SecretRequestError> {
    const { fields } = item;
    if (fields === undefined) {
      if (answer.type === "save" && "secret" in answer) return [[undefined, answer.secret]];
      if (
        answer.type === "reference" &&
        answer.reference !== undefined &&
        answer.references === undefined
      ) {
        return yield* readReferences([[undefined, answer.reference]]);
      }
    } else if (answer.type === "save" && "values" in answer && exactFields(fields, answer.values)) {
      return fields.map(({ name }) => [name, answer.values[name]!] as const);
    } else if (
      answer.type === "reference" &&
      answer.reference === undefined &&
      answer.references !== undefined &&
      exactFields(fields, answer.references)
    ) {
      const references = answer.references;
      return yield* readReferences(fields.map(({ name }) => [name, references[name]!]));
    }
    return yield* new SecretRequestError({ reason: "fields_mismatch" });
  });

  const answer: SecretRequests["Service"]["answer"] = Effect.fn("SecretRequests.answer")(function* (
    input,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
      "secret_request.answer": input.answer.type,
    });
    const records = yield* loadCards(input.threadId, true);
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    if (item?.type !== "secret_request" || item.runId === null || item.nodeId === null) {
      return yield* new SecretRequestError({ reason: "not_found" });
    }
    if (item.secretStatus !== "pending") {
      return yield* new SecretRequestError({ reason: "already_answered" });
    }
    const run = records.runs.find((candidate) => candidate.id === item.runId);
    if (
      run === undefined ||
      run.rootNodeId !== item.nodeId ||
      ThreadManagementService.isTerminalRunStatus(run.status) ||
      !ownerIsActive(records.thread)
    ) {
      return yield* new SecretRequestError({ reason: "agent_stopped" });
    }
    const { projectId } = records.thread;
    const { runId, nodeId } = item;
    const record = (secretStatus: "pending" | "saved" | "declined", answerGeneration?: number) =>
      threadManagement
        .dispatch({
          type: "secret_request.record",
          commandId: CommandId.make(
            `secret-request:${item.id}:${secretStatus}${answerGeneration === undefined ? "" : `:${answerGeneration}`}`,
          ),
          threadId: input.threadId,
          runId,
          nodeId,
          turnItemId: item.id,
          label: item.label,
          reason: item.reason,
          ...(item.url === undefined ? {} : { url: item.url }),
          ...(item.placeholder === undefined ? {} : { placeholder: item.placeholder }),
          ...(item.delivery === undefined ? {} : { delivery: item.delivery }),
          ...(item.referenceDelivery === undefined
            ? {}
            : { referenceDelivery: item.referenceDelivery }),
          ...(item.fields === undefined ? {} : { fields: item.fields }),
          ...(answerGeneration === undefined ? {} : { answerGeneration }),
          secretStatus,
        })
        .pipe(
          Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })),
        );

    if (input.answer.type === "decline") {
      const committed = yield* record("declined").pipe(Effect.exit);
      const card = (yield* loadCards(input.threadId)).turnItems.find(
        (candidate) => candidate.id === item.id,
      );
      if (card?.type !== "secret_request" || card.secretStatus !== "declined") {
        if (card?.type === "secret_request" && card.secretStatus === "saved")
          return yield* new SecretRequestError({ reason: "already_answered" });
        if (card?.type === "secret_request" && card.secretStatus === "cancelled")
          return yield* new SecretRequestError({ reason: "agent_stopped" });
        if (Exit.isFailure(committed)) return yield* Effect.failCause(committed.cause);
        return yield* new SecretRequestError({ reason: "agent_stopped" });
      }
      yield* removeAnswered(item, projectId);
      return;
    }
    const values = yield* resolveValues(item, input.answer);
    // A restarted pending card may own an incomplete write. Retire it before reserving the next generation.
    if (item.fields !== undefined && !(yield* removeAnswered(item, projectId)).every(Boolean)) {
      return yield* new SecretRequestError({ reason: "store_failed" });
    }
    const answerGeneration =
      item.fields === undefined ? undefined : (item.answerGeneration ?? 0) + 1;
    const answerItem = answerGeneration === undefined ? item : { ...item, answerGeneration };
    const savedAt = yield* Clock.currentTimeMillis;
    const write = Effect.forEach(
      values,
      ([field, value]) =>
        Effect.gen(function* () {
          const encoded = yield* encodeStored({
            projectId,
            threadId: input.threadId,
            ...(answerGeneration === undefined ? {} : { answerGeneration, turnItemId: item.id }),
            value,
            savedAt,
          }).pipe(Effect.orDie);
          const ref = yield* fieldRef(answerItem, projectId, field);
          const bytes = new TextEncoder().encode(encoded);
          const writeValue = answerGeneration === undefined ? store.set : store.create;
          yield* writeValue(storeName(ref), bytes).pipe(
            Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
          );
        }),
      { discard: true },
    );
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (answerGeneration !== undefined) {
          yield* record("pending", answerGeneration);
          const reserved = (yield* loadCards(input.threadId)).turnItems.find(
            (candidate) => candidate.id === item.id,
          );
          if (
            reserved?.type !== "secret_request" ||
            reserved.secretStatus !== "pending" ||
            reserved.answerGeneration !== answerGeneration
          ) {
            return yield* new SecretRequestError({ reason: "agent_stopped" });
          }
        }
        yield* restore(write).pipe(Effect.onError(() => removeAnswered(answerItem, projectId)));
        const committed = yield* record("saved", answerGeneration).pipe(Effect.exit);
        const card = (yield* loadCards(input.threadId)).turnItems.find(
          (candidate) => candidate.id === item.id,
        );
        if (
          card?.type === "secret_request" &&
          card.secretStatus === "saved" &&
          card.answerGeneration === answerGeneration
        )
          return;
        yield* removeAnswered(answerItem, projectId);
        if (Exit.isFailure(committed)) return yield* Effect.failCause(committed.cause);
        return yield* new SecretRequestError({ reason: "agent_stopped" });
      }),
    );
  }, secretLock.withPermit);

  const savedRef: SecretRequests["Service"]["savedRef"] = Effect.fn("SecretRequests.savedRef")(
    function* (input) {
      const records = yield* loadCards(input.threadId);
      const card = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
      if (
        card?.type !== "secret_request" ||
        card.secretStatus !== "saved" ||
        card.fields !== undefined ||
        !ownerIsActive(records.thread)
      )
        return Option.none();
      const ref = yield* fieldRef(card, records.thread.projectId, undefined);
      yield* readRef({ ref, projectId: records.thread.projectId });
      return Option.some(ref);
    },
    (effect) => effect.pipe(secretLock.withPermit, Effect.orElseSucceed(Option.none)),
  );

  const savedRefs: SecretRequests["Service"]["savedRefs"] = Effect.fn("SecretRequests.savedRefs")(
    function* (input) {
      const records = yield* loadCards(input.threadId);
      const card = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
      if (
        card?.type !== "secret_request" ||
        card.secretStatus !== "saved" ||
        card.referenceDelivery !== true ||
        card.fields === undefined ||
        card.answerGeneration === undefined ||
        !ownerIsActive(records.thread)
      )
        return yield* new SecretRequestError({ reason: "ref_unavailable" });
      const { projectId } = records.thread;
      const entries = yield* Effect.forEach(card.fields, ({ name }) =>
        Effect.gen(function* () {
          const ref = yield* fieldRef(card, projectId, name);
          yield* readRef({ ref, projectId, expected: card });
          return [name, ref] as const;
        }),
      );
      return Object.fromEntries(entries);
    },
    secretLock.withPermit,
  );

  const removeLogged = (name: string) =>
    store.remove(name).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not delete a secret request value", {
          errorTag: error._tag,
        }).pipe(Effect.as(false)),
      ),
    );

  const consume: SecretRequests["Service"]["consume"] = (input) =>
    consumeRef(input).pipe(
      secretLock.withPermit,
      Effect.tap(() => Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "used" })),
      Effect.tapError(() =>
        Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "rejected" }),
      ),
      Effect.withSpan("SecretRequests.consume"),
    );

  /** A live ref's value, left in the store. */
  const readRef = Effect.fn("SecretRequests.readRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
    readonly expected?: SecretRequestItem;
    readonly preflightAt?: number;
  }) {
    if (!REF_PATTERN.test(input.ref))
      return yield* new SecretRequestError({ reason: "invalid_ref" });
    const stored = yield* store
      .get(storeName(input.ref))
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "read_failed", cause })));
    const decoded = Option.flatMap(stored, (bytes) =>
      decodeStored(new TextDecoder().decode(bytes)),
    );
    if (
      Option.isNone(decoded) ||
      decoded.value.projectId !== input.projectId ||
      (input.expected?.answerGeneration !== undefined &&
        (decoded.value.answerGeneration !== input.expected.answerGeneration ||
          decoded.value.threadId !== input.expected.threadId ||
          decoded.value.turnItemId !== input.expected.id))
    ) {
      return yield* new SecretRequestError({ reason: "ref_unavailable" });
    }
    if (
      (input.preflightAt ?? (yield* Clock.currentTimeMillis)) - decoded.value.savedAt >
      SECRET_REF_TTL_MS
    ) {
      if (input.preflightAt === undefined) yield* removeLogged(storeName(input.ref));
      return yield* new SecretRequestError({ reason: "ref_expired" });
    }
    return decoded.value;
  });

  const consumeRef = Effect.fn("SecretRequests.consumeRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) {
    const stored = yield* readRef(input);
    if (stored.answerGeneration !== undefined) {
      if (stored.threadId === undefined || stored.turnItemId === undefined) {
        return yield* new SecretRequestError({ reason: "ref_unavailable" });
      }
      const records = yield* loadCards(stored.threadId);
      const card = records.turnItems.find((item) => item.id === stored.turnItemId);
      if (
        !ownerIsActive(records.thread) ||
        records.thread.projectId !== input.projectId ||
        card?.type !== "secret_request" ||
        card.secretStatus !== "saved" ||
        card.answerGeneration !== stored.answerGeneration
      )
        return yield* new SecretRequestError({ reason: "ref_unavailable" });
    } else if (stored.threadId !== undefined) {
      yield* requireActiveOwner(stored.threadId);
    }

    // One use: the value moves into whatever consumed it. If it cannot be
    // deleted, it is not handed out, so a ref is never used twice.
    if (!(yield* removeLogged(storeName(input.ref)))) {
      return yield* new SecretRequestError({ reason: "consume_failed" });
    }
    return stored.value;
  });

  const lstatIfPresent = (file: string) =>
    fileSystem
      .lstat(file)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));

  const directoryIsConfined = Effect.fnUntraced(function* (dir: string) {
    if ((yield* lstatIfPresent(dir))?.type !== "Directory" || store.directory === undefined)
      return false;
    return (
      (yield* fileSystem.realPath(dir)) ===
      path.join(yield* fileSystem.realPath(store.directory), "files")
    );
  });

  const ownerPrefix = (threadId: ThreadId) =>
    refFor(threadId, "file-ownership").pipe(
      Effect.map((ref) => `owner-${ref.slice(SECRET_REF_PREFIX.length)}-`),
    );

  const recordFileOwner = Effect.fnUntraced(
    function* (threadId: ThreadId, dir: string, name: string) {
      yield* fileSystem.makeDirectory(dir, { recursive: true, mode: 0o700 });
      if (!(yield* directoryIsConfined(dir))) {
        return yield* new SecretRequestError({ reason: "store_failed" });
      }
      const marker = path.join(dir, (yield* ownerPrefix(threadId)) + name);
      yield* fileSystem
        .writeFile(marker, new Uint8Array(), { flag: "wx", mode: 0o600 })
        .pipe(
          Effect.catchReason("PlatformError", "AlreadyExists", () =>
            lstatIfPresent(marker).pipe(
              Effect.flatMap((info) =>
                info?.type === "File"
                  ? Effect.void
                  : new SecretRequestError({ reason: "store_failed" }),
              ),
            ),
          ),
        );
    },
    Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
  );

  const revokeThreadSecrets: SecretRequests["Service"]["revokeThreadSecrets"] = Effect.fn(
    "SecretRequests.revokeThreadSecrets",
  )(
    function* (threadId, isStillSettled) {
      const { thread, turnItems } = yield* loadCards(threadId);
      if (!(yield* isStillSettled)) return;
      for (const item of turnItems) {
        if (
          item.type === "secret_request" &&
          !(yield* removeAnswered(item, thread.projectId)).every(Boolean)
        ) {
          return yield* new SecretRequestError({ reason: "store_failed" });
        }
      }
      if (filesDir === undefined || !(yield* directoryIsConfined(filesDir))) return;
      const prefix = yield* ownerPrefix(threadId);
      for (const marker of yield* fileSystem.readDirectory(filesDir)) {
        const name = FILE_OWNER_PATTERN.exec(marker)?.[1];
        if (name === undefined || !marker.startsWith(prefix)) continue;
        const markerPath = path.join(filesDir, marker);
        if ((yield* lstatIfPresent(markerPath))?.type !== "File") continue;
        for (const candidate of [name, `${name}.partial`]) {
          if (!FILE_NAME_PATTERN.test(candidate)) continue;
          const file = path.join(filesDir, candidate);
          if ((yield* lstatIfPresent(file))?.type === "File") yield* fileSystem.remove(file);
        }
        yield* fileSystem.remove(markerPath);
      }
    },
    (effect) =>
      effect.pipe(
        secretLock.withPermit,
        Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
      ),
  );

  const ownerIsActive = (
    thread: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt" | "settledOverride">,
  ) =>
    thread.archivedAt == null && thread.deletedAt == null && thread.settledOverride !== "settled";

  const requireActiveOwner = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { thread } = yield* threadManagement
      .getThreadRecords(threadId, [])
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
    if (!ownerIsActive(thread)) {
      return yield* new SecretRequestError({ reason: "store_failed" });
    }
  });

  const publishSecretFiles = Effect.fn("SecretRequests.publishSecretFiles")(function* (
    dir: string,
    entries: ReadonlyArray<{ readonly file: string; readonly value: string }>,
  ) {
    const staged: string[] = [];
    const published: string[] = [];
    yield* Effect.gen(function* () {
      yield* fileSystem.chmod(dir, 0o700);
      for (const { file, value } of entries) {
        const partial = `${file}.partial`;
        yield* fileSystem.remove(partial, { force: true });
        staged.push(partial);
        yield* fileSystem.writeFile(partial, new TextEncoder().encode(value), {
          flag: "wx",
          mode: 0o600,
        });
      }
      for (const { file } of entries) {
        yield* fileSystem.rename(`${file}.partial`, file);
        published.push(file);
      }
    }).pipe(
      Effect.onError(() =>
        Effect.forEach(
          [...published, ...staged],
          (file) =>
            fileSystem
              .remove(file, { force: true })
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Could not roll back a secret file", cause),
                ),
              ),
          { discard: true },
        ),
      ),
      Effect.uninterruptible,
      Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
    );
  });

  const fileIsFresh = (info: FileSystem.File.Info, now: number) =>
    Option.exists(info.mtime, (time) => now - time.getTime() <= SECRET_REF_TTL_MS);

  const saveToFile: SecretRequests["Service"]["saveToFile"] = Effect.fn(
    "SecretRequests.saveToFile",
  )(
    function* (input) {
      const records = yield* loadCards(input.threadId);
      const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
      // Only a card that told the user the agent's commands can read the value may write it out.
      if (
        item?.type !== "secret_request" ||
        item.secretStatus !== "saved" ||
        item.delivery !== "file"
      ) {
        return yield* new SecretRequestError({ reason: "not_a_file_request" });
      }
      if (filesDir === undefined || !ownerIsActive(records.thread))
        return yield* new SecretRequestError({ reason: "store_failed" });
      const { projectId } = records.thread;
      yield* fileSystem.makeDirectory(filesDir, { recursive: true, mode: 0o700 });
      if (!(yield* directoryIsConfined(filesDir)))
        return yield* new SecretRequestError({ reason: "store_failed" });

      const now = yield* Clock.currentTimeMillis;
      const entries = yield* Effect.forEach(fieldNames(item), (field) =>
        Effect.gen(function* () {
          const ref = yield* fieldRef(item, projectId, field);
          const file = path.join(filesDir, ref.slice(SECRET_REF_PREFIX.length));
          return { field, ref, file, info: yield* lstatIfPresent(file) };
        }),
      );
      if (entries.some(({ info }) => info !== undefined && info.type !== "File")) {
        return yield* new SecretRequestError({ reason: "store_failed" });
      }
      if (entries.some(({ info }) => info?.type === "File" && !fileIsFresh(info, now))) {
        for (const { file, info } of entries) {
          if (info?.type === "File") yield* fileSystem.remove(file, { force: true });
        }
        return yield* new SecretRequestError({ reason: "ref_expired" });
      }
      const missingEntries = entries.filter(({ info }) => info === undefined);
      const staged = yield* Effect.forEach(missingEntries, ({ ref, file }) =>
        readRef({ ref, projectId, expected: item, preflightAt: now }).pipe(
          Effect.map(({ value }) => ({ file, value })),
        ),
      ).pipe(
        Effect.tapError((error) =>
          error.reason === "ref_expired" || error.reason === "ref_unavailable"
            ? Effect.forEach(
                entries.filter(({ info }) => info?.type === "File"),
                ({ file }) => fileSystem.remove(file, { force: true }),
                { discard: true },
              )
            : Effect.void,
        ),
      );
      for (const { file } of entries) {
        yield* recordFileOwner(input.threadId, filesDir, path.basename(file));
      }
      if (staged.length > 0) yield* publishSecretFiles(filesDir, staged);
      // A retry can finish deleting source copies only after the full file set exists.
      const removed = yield* Effect.forEach(entries, ({ ref }) => removeLogged(storeName(ref)));
      if (!removed.every(Boolean))
        return yield* new SecretRequestError({ reason: "consume_failed" });
      return item.fields === undefined
        ? { file: entries[0]!.file }
        : { files: Object.fromEntries(entries.map(({ field, file }) => [field, file])) };
    },
    (effect) =>
      effect.pipe(
        secretLock.withPermit,
        Effect.mapError((cause) =>
          cause._tag === "PlatformError"
            ? new SecretRequestError({ reason: "store_failed", cause })
            : cause,
        ),
      ),
  );

  const savePasted: SecretRequests["Service"]["savePasted"] = Effect.fn(
    "SecretRequests.savePasted",
  )(function* (input) {
    if (filesDir === undefined) return yield* new SecretRequestError({ reason: "store_failed" });
    const ref = yield* refFor(
      input.threadId,
      `pasted\u0000${input.requestNamespace}\u0000${input.requestKey}`,
    );
    const file = path.join(filesDir, ref.slice(SECRET_REF_PREFIX.length));
    // A retry with the same clientRequestId gets the file the first call wrote, unchanged, so a
    // command already holding that path never reads another value.
    return yield* Effect.gen(function* () {
      yield* requireActiveOwner(input.threadId);
      const now = yield* Clock.currentTimeMillis;
      yield* fileSystem.makeDirectory(filesDir, { recursive: true, mode: 0o700 });
      if (!(yield* directoryIsConfined(filesDir)))
        return yield* new SecretRequestError({ reason: "store_failed" });
      const existing = yield* lstatIfPresent(file);
      if (existing !== undefined && existing.type !== "File")
        return yield* new SecretRequestError({ reason: "store_failed" });
      if (existing !== undefined) {
        if (!fileIsFresh(existing, now)) {
          yield* fileSystem.remove(file, { force: true });
          return yield* new SecretRequestError({ reason: "ref_expired" });
        }
        yield* recordFileOwner(input.threadId, filesDir, path.basename(file));
        return file;
      }
      yield* recordFileOwner(input.threadId, filesDir, path.basename(file));
      yield* publishSecretFiles(filesDir, [{ file, value: input.value }]);
      return file;
    }).pipe(
      secretLock.withPermit,
      Effect.mapError((cause) =>
        cause._tag === "PlatformError"
          ? new SecretRequestError({ reason: "store_failed", cause })
          : cause,
      ),
    );
  });

  const sweepExpired = Effect.gen(function* () {
    if (store.directory === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const names = (yield* fileSystem.readDirectory(store.directory)).flatMap((file) => {
      const match = STORE_NAME_PATTERN.exec(file);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    let removed = 0;
    for (const name of names) {
      const stored = yield* store.get(name).pipe(Effect.result);
      if (stored._tag === "Failure") continue;
      const decoded = Option.flatMap(stored.success, (bytes) =>
        decodeStored(new TextDecoder().decode(bytes)),
      );
      if (Option.isSome(decoded) && now - decoded.value.savedAt <= SECRET_REF_TTL_MS) continue;
      if (yield* removeLogged(name)) removed += 1;
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.expired_removed": removed });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep expired secret refs", cause)),
    Effect.withSpan("SecretRequests.sweepExpired"),
  );
  const sweepExpiredFiles = Effect.gen(function* () {
    if (filesDir === undefined || !(yield* directoryIsConfined(filesDir))) return;
    const now = yield* Clock.currentTimeMillis;
    let removed = 0;
    const names = yield* fileSystem.readDirectory(filesDir);
    for (const name of names) {
      if (!FILE_NAME_PATTERN.test(name)) continue;
      const file = path.join(filesDir, name);
      const info = yield* lstatIfPresent(file);
      if (info?.type !== "File") continue;
      if (fileIsFresh(info, now)) continue;
      yield* fileSystem.remove(file);
      removed += 1;
    }
    for (const name of names) {
      const owned = FILE_OWNER_PATTERN.exec(name)?.[1];
      if (owned === undefined) continue;
      const marker = path.join(filesDir, name);
      if (
        (yield* lstatIfPresent(marker))?.type === "File" &&
        (yield* lstatIfPresent(path.join(filesDir, owned))) === undefined &&
        (yield* lstatIfPresent(path.join(filesDir, `${owned}.partial`))) === undefined
      )
        yield* fileSystem.remove(marker);
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.expired_files_removed": removed });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep expired secret files", cause)),
    Effect.withSpan("SecretRequests.sweepExpiredFiles"),
  );
  const sweep = Effect.andThen(sweepExpired, sweepExpiredFiles).pipe(secretLock.withPermit);
  yield* sweep;
  yield* sweep.pipe(
    Effect.delay("1 hour"),
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  return SecretRequests.of({
    revokeThreadSecrets,
    answer,
    savedRef,
    savedRefs,
    consume,
    saveToFile,
    savePasted,
  });
});

export const layer = Layer.effect(SecretRequests, make);
