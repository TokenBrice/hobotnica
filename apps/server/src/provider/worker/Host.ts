import { RuntimeRequestId } from "@hobotnica/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Identity from "./Identity.ts";
import { journalJson, makeJournal, WorkerJournalError } from "./Journal.ts";
import { listenWorker, MAX_FRAME_BYTES } from "./Transport.ts";

const Seq = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const Event = Schema.Struct({ seq: Seq, event: Schema.Unknown });
const decodeEvent = Schema.decodeEffect(Schema.fromJsonString(Event));
const Lease = { lease: Identity.Nonce };
const Read = Schema.Struct({ ...Lease, type: Schema.Literal("read"), after: Seq });
const Ack = Schema.Struct({ ...Lease, type: Schema.Literal("ack"), through: Seq });
const Respond = Schema.Struct({
  ...Lease,
  type: Schema.Literal("respond"),
  requestId: RuntimeRequestId,
  response: Schema.Unknown,
});
const Invoke = Schema.Struct({
  ...Lease,
  type: Schema.Literal("invoke"),
  operation: Schema.String,
  argument: Schema.optional(Schema.Unknown),
});
export const WorkerCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("attach") }),
  Read,
  Ack,
  Respond,
  Invoke,
  Schema.Struct({ ...Lease, type: Schema.Literals(["disconnect", "stop"]) }),
]);

const Ended = Schema.Struct({ type: Schema.Literal("ended"), cause: Schema.optional(Schema.Json) });
const encodeCause = Schema.encodeSync(Schema.Defect());
const decodeCause = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

export const WorkerReply = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("attached"),
    lease: Identity.Nonce,
    availableThrough: Seq,
    writtenResponses: Schema.Array(RuntimeRequestId),
    description: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({ type: Schema.Literal("events"), events: Schema.Array(Event) }),
  Ended,
  Schema.Struct({ type: Schema.Literal("ok") }),
  Schema.Struct({ type: Schema.Literal("result"), value: Schema.optional(Schema.Unknown) }),
  Schema.Struct({ type: Schema.Literal("error"), error: Schema.Unknown }),
  Schema.Struct({
    type: Schema.Literal("refused"),
    reason: Schema.Literals(["fenced", "journal", "response"]),
  }),
]);

const encodeReply = Schema.encodeOption(Schema.fromJsonString(WorkerReply));

export const runProviderWorkerHost = Effect.fn("ProviderWorkerHost.run")(function* <
  E,
  E2,
  R,
  R2,
>(input: {
  readonly endpoint: string;
  readonly runtimeDir: string;
  readonly identity: Identity.WorkerIdentity;
  readonly launchSecret: string;
  readonly journalDirectory: string;
  readonly journalLimits?: { readonly maxBytes?: number; readonly maxEvents?: number };
  readonly open: Effect.Effect<
    {
      readonly events: Stream.Stream<unknown, E, R>;
      readonly respond: (
        requestId: RuntimeRequestId,
        response: unknown,
      ) => Effect.Effect<void, E, R>;
      readonly invoke?: (operation: string, argument: unknown) => Effect.Effect<unknown, E, R>;
      readonly describe?: Effect.Effect<unknown, never, R>;
      readonly journaled?: (event: unknown, seq: number) => void;
      readonly acknowledged?: (seq: number) => void;
      readonly abort?: Effect.Effect<void, never, R>;
    },
    E2,
    R2 | Scope.Scope
  >;
  readonly ready: Effect.Effect<void>;
  readonly redactedValues: Iterable<string>;
}) {
  const directory = yield* Identity.socketDirectory(input.runtimeDir);
  const endpoint = yield* Identity.workerSocketPath(directory, input.identity.workerIncarnationId);
  if (input.endpoint !== endpoint)
    return yield* new Identity.WorkerIdentityError({ operation: "socket" });
  const secret = yield* Identity.readLaunchSecret(input.launchSecret);
  yield* Identity.unlinkWorkerSocket(endpoint);
  const random = yield* SecureRandom.SecureRandom;
  const stopped = yield* Deferred.make<void>();
  const operations = yield* Semaphore.make(1);
  const control = yield* Semaphore.make(1);
  const tail = yield* SubscriptionRef.make(0);
  const secrets = {
    *[Symbol.iterator]() {
      yield Buffer.from(secret).toString("hex");
      yield Buffer.from(secret).toString("base64url");
      yield* input.redactedValues;
    },
  };
  const journal = yield* makeJournal(input.journalDirectory, { ...input.journalLimits, secrets });
  const runtime = yield* input.open;
  const written = new Set<RuntimeRequestId>();
  let activeLease: string | undefined;
  let ended: typeof Ended.Type | undefined;
  let failed = false;
  const append = (event: unknown, keep = false) =>
    journal
      .append(event, keep)
      .pipe(Effect.tap((seq) => SubscriptionRef.update(tail, (current) => Math.max(current, seq))));
  yield* Stream.runForEach(runtime.events, (event) =>
    append(event).pipe(Effect.tap((seq) => Effect.sync(() => runtime.journaled?.(event, seq)))),
  ).pipe(
    Effect.onError(() => runtime.abort ?? Effect.void),
    Effect.onExit((exit) =>
      control.withPermit(
        Effect.sync(() => {
          if (Exit.isSuccess(exit)) {
            ended = { type: "ended" };
          } else {
            const cause = journalJson(encodeCause(Cause.squash(exit.cause)), secrets);
            ended = {
              type: "ended",
              cause:
                Buffer.byteLength(cause) < MAX_FRAME_BYTES / 2
                  ? decodeCause(cause)
                  : "Provider event stream failed with oversized diagnostics.",
            };
          }
        }).pipe(Effect.andThen(SubscriptionRef.set(tail, Number.MAX_SAFE_INTEGER))),
      ),
    ),
    Effect.ignoreCause,
    Effect.forkScoped,
  );

  const dispatch = Effect.fn("ProviderWorkerHost.dispatch")(function* (
    command: typeof WorkerCommand.Type,
  ): Effect.fn.Return<typeof WorkerReply.Type, WorkerJournalError, R> {
    if (command.type !== "attach" && activeLease !== command.lease) {
      return { type: "refused", reason: "fenced" };
    }
    if (command.type === "disconnect" || command.type === "stop") {
      activeLease = undefined;
      return { type: "ok" };
    }
    const status = yield* journal.status;
    if (
      !status.available ||
      failed ||
      (ended !== undefined && (command.type === "respond" || command.type === "invoke"))
    )
      return { type: "refused", reason: "journal" };
    if (command.type === "attach") {
      activeLease = Buffer.from(yield* random.randomBytes(32).pipe(Effect.orDie)).toString("hex");
      const reply = {
        type: "attached",
        lease: activeLease,
        availableThrough: status.lastSeq,
        writtenResponses: [...written],
        ...(runtime.describe === undefined ? {} : { description: yield* runtime.describe }),
      } as const;
      const encoded = encodeReply(reply);
      if (Option.isNone(encoded) || Buffer.byteLength(encoded.value) > MAX_FRAME_BYTES) {
        activeLease = undefined;
        return { type: "refused", reason: "journal" };
      }
      return reply;
    }
    switch (command.type) {
      case "read": {
        const lines = yield* journal.replay(command.after, 1);
        const events = yield* Effect.forEach(lines, (line) => decodeEvent(line)).pipe(
          Effect.mapError((cause) => new WorkerJournalError({ reason: "storage", cause })),
        );
        return events.length === 0 &&
          ended !== undefined &&
          command.after === (yield* journal.status).lastSeq
          ? ended
          : { type: "events", events };
      }
      case "ack":
        yield* journal.acknowledge(command.through);
        runtime.acknowledged?.(command.through);
        return { type: "ok" };
      case "respond": {
        if (written.has(command.requestId)) return { type: "ok" };
        const delivered = yield* Effect.result(
          runtime.respond(command.requestId, command.response),
        );
        if (delivered._tag === "Failure") {
          failed = true;
          return { type: "refused", reason: "response" };
        }
        // The response effect returns after the native write callback fires.
        yield* append({ type: "response-written", requestId: command.requestId }, true).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              failed = true;
            }),
          ),
        );
        written.add(command.requestId);
        return { type: "ok" };
      }
      case "invoke": {
        if (runtime.invoke === undefined) return { type: "refused", reason: "fenced" };
        const result = yield* Effect.result(runtime.invoke(command.operation, command.argument));
        return result._tag === "Success"
          ? { type: "result", ...(result.success === undefined ? {} : { value: result.success }) }
          : { type: "error", error: result.failure };
      }
    }
  });

  yield* listenWorker({
    endpoint,
    identity: input.identity,
    secret,
    serve: Effect.fn("ProviderWorkerHost.serve")(function* (port) {
      const command = yield* port.read(WorkerCommand);
      if (command.type === "read" && activeLease === command.lease) {
        const status = yield* journal.status;
        if (
          status.available &&
          !failed &&
          ended === undefined &&
          command.after === status.lastSeq
        ) {
          yield* SubscriptionRef.changes(tail).pipe(
            Stream.filter((seq) => seq > command.after),
            Stream.runHead,
            Effect.timeoutOption("2 seconds"),
          );
        }
      }
      const execute = dispatch(command);
      const fenced =
        command.type === "invoke"
          ? operations.withPermit(execute)
          : command.type === "attach"
            ? operations.withPermit(control.withPermit(execute))
            : control.withPermit(execute);
      const reply = yield* fenced.pipe(
        Effect.uninterruptible,
        Effect.catchTags({
          WorkerJournalError: () =>
            Effect.succeed({
              type: "refused",
              reason: "journal",
            } as const),
        }),
      );
      yield* port
        .write(reply)
        .pipe(
          Effect.ensuring(
            command.type === "stop" && reply.type === "ok"
              ? Deferred.succeed(stopped, undefined)
              : Effect.void,
          ),
        );
    }),
  });
  yield* input.ready;
  yield* Deferred.await(stopped);
});
