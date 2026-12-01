import { RuntimeRequestId } from "@hobotnica/contracts";
import { ProviderAdapterTurnStartError } from "@hobotnica/provider-core/server/ProviderAdapter";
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
import {
  fromWire,
  toWireTurn,
  WorkerAttemptInput,
  WorkerRetrySubmit,
  type DelegatedRetry,
} from "./RuntimeWire.ts";
import { listenWorker, MAX_FRAME_BYTES, type WorkerConnection } from "./Transport.ts";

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
  revalidateDelegatedRetry: Schema.optionalKey(Schema.Literal(true)),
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
  Schema.Struct({ type: Schema.Literal("retry"), argument: Schema.Unknown }),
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
const isAttempt = Schema.is(WorkerAttemptInput);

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
  let leaseEnded = yield* Deferred.make<void>();
  let ended: typeof Ended.Type | undefined;
  let failed = false;
  const wakeReader = SubscriptionRef.update(tail, (current) => current + 1);
  const append = (event: unknown, keep = false) =>
    journal.append(event, keep).pipe(Effect.tap(() => wakeReader));
  const retries = new Set<{
    readonly lease: string;
    readonly claimed: Deferred.Deferred<WorkerConnection>;
    readonly finished: Deferred.Deferred<void>;
  }>();
  const retryThroughController = (lease: string, revoked: Deferred.Deferred<void>) => {
    const retry: DelegatedRetry = Effect.fn("ProviderWorkerHost.delegatedRetry")(function* (
      turn: Parameters<DelegatedRetry>[0],
      submit: Parameters<DelegatedRetry>[1],
    ) {
      const failure = (cause: unknown) =>
        new ProviderAdapterTurnStartError({
          driver: turn.providerThread.driver,
          threadId: turn.threadId,
          providerThreadId: turn.providerThread.id,
          runId: turn.runId,
          cause,
        });
      const unavailable = failure("The delegated retry controller is unavailable.");
      if (lease !== activeLease || ended !== undefined) return yield* unavailable;
      const claimed = yield* Deferred.make<WorkerConnection>();
      const finished = yield* Deferred.make<void>();
      const pending = { lease, claimed, finished };
      const whileAttached = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.raceFirst(
          effect,
          Deferred.await(revoked).pipe(Effect.andThen(Effect.fail(unavailable))),
        );
      // Keep turn input off the journal and leave the operation lane open for revalidation RPCs.
      retries.add(pending);
      yield* Effect.gen(function* () {
        yield* wakeReader;
        const port = yield* whileAttached(Deferred.await(claimed));
        yield* port.write({ type: "retry", argument: toWireTurn(turn) });
        const { argument, replayPrompt } = yield* whileAttached(port.read(WorkerRetrySubmit));
        const next = fromWire(argument);
        if (
          !isAttempt(next) ||
          next.attemptId !== turn.attemptId ||
          next.runId !== turn.runId ||
          next.threadId !== turn.threadId ||
          next.providerTurnOrdinal !== turn.providerTurnOrdinal ||
          next.providerThread.id !== turn.providerThread.id
        )
          return yield* failure("The controller submitted a different delegated attempt.");
        const result = yield* operations
          .withPermit(
            Effect.suspend(() =>
              lease === activeLease
                ? submit({ ...next, retryDelegatedTurn: retry } as typeof turn, replayPrompt)
                : Effect.fail(unavailable),
            ),
          )
          .pipe(Effect.result);
        yield* port
          .write(
            result._tag === "Success"
              ? { type: "result" }
              : { type: "error", error: result.failure },
          )
          .pipe(Effect.ignore);
        if (result._tag === "Failure") return yield* result.failure;
      }).pipe(
        Effect.mapError((cause) =>
          cause._tag === "ProviderAdapterTurnStartError" ? cause : failure(cause),
        ),
        Effect.ensuring(
          Effect.sync(() => retries.delete(pending)).pipe(
            Effect.andThen(Deferred.succeed(finished, undefined)),
          ),
        ),
      );
    });
    return retry;
  };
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
        }).pipe(
          Effect.andThen(Deferred.succeed(leaseEnded, undefined)),
          Effect.andThen(wakeReader),
        ),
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
      yield* Deferred.succeed(leaseEnded, undefined);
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
      yield* Deferred.succeed(leaseEnded, undefined);
      leaseEnded = yield* Deferred.make<void>();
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
        const argument =
          command.operation === "startTurn" &&
          command.revalidateDelegatedRetry &&
          typeof command.argument === "object" &&
          command.argument !== null
            ? {
                ...command.argument,
                retryDelegatedTurn: retryThroughController(command.lease, leaseEnded),
              }
            : command.argument;
        const result = yield* Effect.result(runtime.invoke(command.operation, argument));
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
        const version = yield* SubscriptionRef.get(tail);
        const status = yield* journal.status;
        if (
          status.available &&
          !failed &&
          ended === undefined &&
          command.after === status.lastSeq &&
          ![...retries].some((retry) => retry.lease === command.lease)
        ) {
          yield* SubscriptionRef.changes(tail).pipe(
            Stream.filter((next) => next > version),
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
      if (reply.type === "events" && reply.events.length === 0 && command.type === "read") {
        const pending = [...retries].find(
          (retry) => retry.lease === command.lease && retry.lease === activeLease,
        );
        if (pending !== undefined) {
          retries.delete(pending);
          yield* Deferred.succeed(pending.claimed, port);
          return yield* Deferred.await(pending.finished);
        }
      }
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
