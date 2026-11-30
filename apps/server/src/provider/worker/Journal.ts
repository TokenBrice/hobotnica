import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_EVENTS = 5_000;
const SECRET_KEY = /(?:authorization(?:header)?|apikey|token|password|secret|credential)$/iu;
const SECRET_TEXT =
  /\bBearer [A-Za-z0-9._~+/=-]+|\bsk-[A-Za-z0-9_-]{10,}|\b(?:gh[pousr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+)\b|\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/giu;

export class WorkerJournalError extends Schema.TaggedError<WorkerJournalError>()(
  "WorkerJournalError",
  {
    reason: Schema.Literals(["overflow", "invalid-sequence", "storage"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `Provider worker journal is unavailable (${this.reason}).`;
  }
}

export const journalJson = (value: unknown, secrets: Iterable<string>) =>
  JSON.stringify(value, (key, value: unknown) => {
    if (SECRET_KEY.test(key.replace(/[^a-z0-9]/giu, ""))) return "[REDACTED]";
    if (typeof value !== "string") return value;
    let text = value.replace(SECRET_TEXT, "[REDACTED]");
    for (const secret of secrets) {
      if (secret.length > 0) text = text.replaceAll(secret, "[REDACTED]");
    }
    return text;
  });

export const makeJournal = Effect.fn("ProviderWorker.makeJournal")(function* (
  directory: string,
  options: {
    readonly maxBytes?: number;
    readonly maxEvents?: number;
    readonly secrets: Iterable<string>;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
  const overflow = new WorkerJournalError({ reason: "overflow" });
  const invalidSequence = new WorkerJournalError({ reason: "invalid-sequence" });

  yield* fs.makeDirectory(directory, { mode: 0o700 });
  const directoryHandle = yield* fs.open(directory, { flag: "r" });
  const write = Effect.fn("ProviderWorker.Journal.write")(function* (
    file: string,
    contents: Uint8Array,
  ) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(path.join(directory, file), { flag: "wx", mode: 0o600 });
        yield* handle.writeAll(contents);
        yield* handle.sync;
      }),
    );
    yield* directoryHandle.sync;
  });

  const unread = new Map<number, { readonly size: number; readonly keep: boolean }>();
  let lastSeq = 0;
  let acknowledged = 0;
  let bytes = 0;
  let retained = 0;
  let failed: WorkerJournalError | undefined;
  const check = Effect.suspend(() => (failed === undefined ? Effect.void : Effect.fail(failed)));
  const storageError = (cause: unknown) => {
    const error = new WorkerJournalError({ reason: "storage", cause });
    failed = error;
    return error;
  };
  const canReplayFrom = (seq: number) =>
    Number.isSafeInteger(seq) && seq >= acknowledged && seq <= lastSeq;
  const filename = (seq: number) => `${seq}.json`;

  return {
    append: Effect.fn("ProviderWorker.Journal.append")(
      function* (event: unknown, keep = false) {
        yield* check;
        const seq = lastSeq + 1;
        const encoded = Buffer.from(journalJson({ seq, event }, options.secrets), "utf8");
        if (retained >= maxEvents || bytes + encoded.byteLength > maxBytes) {
          failed = overflow;
          yield* write("overflow", Buffer.alloc(0)).pipe(Effect.mapError(storageError));
          return yield* overflow;
        }
        yield* write(filename(seq), encoded).pipe(Effect.mapError(storageError));
        lastSeq = seq;
        bytes += encoded.byteLength;
        retained++;
        unread.set(seq, { size: encoded.byteLength, keep });
        return seq;
      },
      (effect) => lock.withPermit(Effect.uninterruptible(effect)),
    ),
    replay: Effect.fn("ProviderWorker.Journal.replay")(
      function* (after: number, limit: number) {
        yield* check;
        if (!canReplayFrom(after)) return yield* invalidSequence;
        const lines: string[] = [];
        const through = Math.min(lastSeq, after + Math.trunc(limit));
        for (let seq = after + 1; seq <= through; seq++) {
          lines.push(
            yield* fs
              .readFileString(path.join(directory, filename(seq)))
              .pipe(Effect.mapError(storageError)),
          );
        }
        return lines;
      },
      (effect) => lock.withPermit(effect),
    ),
    acknowledge: Effect.fn("ProviderWorker.Journal.acknowledge")(
      function* (through: number) {
        yield* check;
        if (!Number.isSafeInteger(through) || through < 0 || through > lastSeq) {
          return yield* invalidSequence;
        }
        for (const [seq, { size, keep }] of unread) {
          if (seq > through) break;
          if (!keep) {
            yield* fs
              .remove(path.join(directory, filename(seq)))
              .pipe(Effect.mapError(storageError));
            bytes -= size;
            retained--;
          }
          unread.delete(seq);
        }
        yield* directoryHandle.sync.pipe(Effect.mapError(storageError));
        acknowledged = Math.max(acknowledged, through);
      },
      (effect) => lock.withPermit(Effect.uninterruptible(effect)),
    ),
    status: Effect.sync(() => ({
      lastSeq,
      acknowledged,
      available: failed === undefined,
    })),
  };
});
