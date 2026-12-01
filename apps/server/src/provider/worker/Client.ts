import {
  OrchestrationV2ProviderSession,
  ProviderDriverKind,
  type ProviderTurnId,
  type RunAttemptId,
  type ThreadId,
} from "@hobotnica/contracts";
import type * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { WorkerCommand, WorkerReply } from "./Host.ts";
import * as Identity from "./Identity.ts";
import type { WorkerRecord, WorkerRegistry } from "./Registry.ts";
import {
  fromWire,
  operations,
  toWire,
  toWireTurn,
  WorkerAttemptInput,
  type DelegatedRetry,
} from "./RuntimeWire.ts";
import type { FrameConsumer } from "./Replay.ts";
import { connectWorker, type WorkerConnection } from "./Transport.ts";

export const WorkerRandom = SecureRandom.SecureRandom;

const CODEX = ProviderDriverKind.make("codex");
const decodeIdentity = Schema.decodeUnknownEffect(Identity.WorkerIdentity);
const isEvent = Schema.is(ProviderAdapter.ProviderAdapterV2Event);
const isSession = Schema.is(OrchestrationV2ProviderSession);
const isProviderError = Schema.is(ProviderAdapter.ProviderAdapterV2Error);
const isAttempt = Schema.is(WorkerAttemptInput);
const isTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);

class WorkerCallError extends Schema.TaggedError<WorkerCallError>()("WorkerCallError", {
  operation: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `Provider worker could not complete ${this.operation}.`;
  }
}

export const connect = Effect.fn("ProviderWorker.Client.connect")(function* (
  record: WorkerRecord,
  secret: Uint8Array,
) {
  const random = yield* SecureRandom.SecureRandom;
  const identity = yield* decodeIdentity(record.identity);
  const call = Effect.fn("ProviderWorker.Client.call")(
    function* (
      command: typeof WorkerCommand.Type,
      onRetry?: (argument: unknown, port: WorkerConnection) => Effect.Effect<void>,
    ) {
      const port = yield* connectWorker({ endpoint: record.endpoint, identity, secret });
      yield* port.write(command);
      const reply = yield* port.read(WorkerReply);
      if (reply.type === "retry" && onRetry !== undefined) {
        yield* onRetry(reply.argument, port);
        return { type: "events", events: [] } as const;
      }
      return reply;
    },
    Effect.scoped,
    Effect.provideService(SecureRandom.SecureRandom, random),
  );

  const attached = yield* call({ type: "attach" }).pipe(
    Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 60 }),
    Effect.timeout("5 seconds"),
  );
  if (attached.type !== "attached") return yield* new WorkerCallError({ operation: "attach" });
  const lease = attached.lease;
  const invoke = Effect.fn("ProviderWorker.Client.invoke")(function* (
    operation: string,
    argument?: unknown,
    revalidateDelegatedRetry?: true,
  ) {
    const reply = yield* call({
      type: "invoke",
      lease,
      operation,
      ...(argument === undefined ? {} : { argument: toWire(argument) }),
      ...(revalidateDelegatedRetry === undefined ? {} : { revalidateDelegatedRetry }),
    });
    if (reply.type === "result") return fromWire(reply.value);
    if (reply.type === "error") {
      const error = fromWire(reply.error);
      if (isProviderError(error)) return yield* error;
    }
    return yield* new WorkerCallError({ operation });
  });

  const verifyReply = (reply: typeof WorkerReply.Type) =>
    reply.type === "ok" ? Effect.void : Effect.fail(new WorkerCallError({ operation: "control" }));

  const read = Effect.fn("ProviderWorker.Client.read")(function* (
    after: number,
    onRetry?: (argument: unknown, port: WorkerConnection) => Effect.Effect<void>,
  ) {
    const reply = yield* call({ type: "read", lease, after }, onRetry);
    if (reply.type === "ended") {
      if (reply.cause !== undefined)
        return yield* new WorkerCallError({ operation: "read", cause: reply.cause });
      return undefined;
    }
    if (reply.type !== "events") return yield* new WorkerCallError({ operation: "read" });
    return reply.events;
  });
  const acknowledge = (through: number) =>
    call({ type: "ack", lease, through }).pipe(Effect.flatMap(verifyReply));

  return {
    attached,
    invoke,
    read,
    acknowledge,
    disconnect: call({ type: "disconnect", lease }).pipe(Effect.flatMap(verifyReply)),
    stop: call({ type: "stop", lease }).pipe(Effect.flatMap(verifyReply)),
    respond: (input: ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput) =>
      call({ type: "respond", lease, requestId: input.requestId, response: toWire(input) }).pipe(
        Effect.flatMap(verifyReply),
      ),
  };
});

type Connection = Effect.Success<ReturnType<typeof connect>>;
type Runtime = ProviderAdapter.ProviderAdapterV2SessionRuntime;
type InvokeResults = {
  [K in (typeof operations)[number]]: NonNullable<Runtime[K]> extends (
    ...args: never[]
  ) => Effect.Effect<infer A, unknown, unknown>
    ? A
    : never;
};

export const runtime = Effect.fn("ProviderWorker.Client.runtime")(function* (
  connection: Connection,
  session: unknown,
  registry: Pick<WorkerRegistry["Service"], "stop">,
  record: WorkerRecord,
  mcpSessions?: McpProviderSessions.McpProviderSessions["Service"],
) {
  if (!isSession(session)) return yield* new WorkerCallError({ operation: "session" });
  const transportError = (cause: unknown) =>
    isProviderError(cause)
      ? cause
      : new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: CODEX,
          providerSessionId: session.id,
          cause,
        });
  const invoke = <K extends keyof InvokeResults>(
    operation: K,
    argument: unknown,
    revalidateDelegatedRetry?: true,
  ) =>
    connection.invoke(operation, argument, revalidateDelegatedRetry).pipe(
      Effect.map((value) => value as InvokeResults[K]),
      Effect.mapError(transportError),
    );

  const replayReady = yield* Deferred.make<void>();
  const configuredMcp = new Map<ThreadId, string>();
  const syncMcp = Effect.fn("ProviderWorker.Client.syncMcp")(function* (threadId: ThreadId | null) {
    if (threadId === null || mcpSessions === undefined) return;
    const config = yield* mcpSessions.read(threadId);
    if (config === undefined || configuredMcp.get(threadId) === config.providerSessionId) return;
    const { hasPendingWake: _wake, capabilities, ...rest } = config;
    yield* connection.invoke("mcp.configure", { ...rest, capabilities: [...(capabilities ?? [])] });
    configuredMcp.set(threadId, config.providerSessionId);
  }, Effect.mapError(transportError));
  const consumers = new Set<FrameConsumer>();
  const retries = new Map<
    RunAttemptId,
    { revalidate: DelegatedRetry; providerTurnId?: ProviderTurnId }
  >();
  const revalidateRetry = Effect.fn("ProviderWorker.Client.revalidateRetry")(
    function* (argument: unknown, port: WorkerConnection) {
      const turn = fromWire(argument);
      if (!isAttempt(turn)) return;
      const callback = retries.get(turn.attemptId);
      if (callback === undefined) return;
      yield* callback.revalidate(
        turn as ProviderAdapter.ProviderAdapterV2TurnInput,
        (next, replayPrompt) =>
          Effect.gen(function* () {
            yield* port.write({ argument: toWireTurn(next), replayPrompt });
            const reply = yield* port.read(WorkerReply);
            if (reply.type === "result") return;
            if (reply.type === "error" && isTurnStartError(reply.error)) return yield* reply.error;
            return yield* new WorkerCallError({ operation: "delegated retry" });
          }).pipe(
            Effect.uninterruptible,
            Effect.mapError((cause) =>
              isTurnStartError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: CODEX,
                    threadId: next.threadId,
                    providerThreadId: next.providerThread.id,
                    runId: next.runId,
                    cause,
                  }),
            ),
          ),
      );
    },
    (effect) => Effect.ignore(effect),
  );
  const frames = (start: number) =>
    Stream.unwrap(
      Effect.sync(() => {
        let after = start;
        return Stream.fromEffectRepeat(
          Effect.gen(function* () {
            const frames = yield* connection.read(after, revalidateRetry);
            if (frames === undefined) return yield* Cause.done();
            return yield* Effect.forEach(frames, (frame) =>
              Effect.gen(function* () {
                if (frame.seq !== after + 1)
                  return yield* new WorkerCallError({ operation: "sequence" });
                after = frame.seq;
                const event = fromWire(frame.event);
                if (isEvent(event)) {
                  if (event.type === "provider_turn.updated") {
                    const { id, runAttemptId, status } = event.providerTurn;
                    if (runAttemptId !== null && (status === "pending" || status === "running")) {
                      const retry = retries.get(runAttemptId);
                      if (retry !== undefined) retry.providerTurnId = id;
                    }
                  } else if (event.type === "turn.terminal") {
                    for (const [attemptId, retry] of retries) {
                      if (retry.providerTurnId === event.providerTurnId) retries.delete(attemptId);
                    }
                  }
                  return { seq: after, event };
                }
                if (
                  typeof event === "object" &&
                  event !== null &&
                  "type" in event &&
                  event.type === "response-written"
                ) {
                  return { seq: after, event: undefined };
                }
                return yield* new WorkerCallError({ operation: "decode" });
              }),
            );
          }).pipe(
            Effect.mapError((error) => (Cause.isDone(error) ? error : transportError(error))),
          ),
        ).pipe(Stream.flattenIterable);
      }),
    );

  let disconnected = false;
  let stopped = false;
  const disconnect = connection.disconnect.pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        disconnected = true;
      }),
    ),
  );
  const stop = Effect.suspend(() =>
    disconnected || stopped
      ? Effect.void
      : registry.stop(record).pipe(
          Effect.mapError(transportError),
          Effect.tap(() =>
            Effect.sync(() => {
              stopped = true;
            }),
          ),
        ),
  );
  return {
    runtime: {
      instanceId: record.identity.providerInstanceId,
      driver: CODEX,
      providerSessionId: session.id,
      providerSession: session,
      events: Stream.empty,
      [workerSession]: {
        frames,
        consumers,
        replayReady,
        connection,
        record,
        transportError,
        disconnect,
        stop,
      },
      backgroundTasksEndWithProcess: true,
      hasPendingBackgroundWork: connection.invoke("pendingBackgroundWork").pipe(
        Effect.map((value) => value === true),
        Effect.orElseSucceed(() => true),
      ),
      hasPendingBackgroundWorkForThread: (thread, options) =>
        invoke("hasPendingBackgroundWorkForThread", [thread, options]).pipe(
          Effect.orElseSucceed(() => true),
        ),
      ensureThread: (input) =>
        syncMcp(input.threadId).pipe(Effect.andThen(invoke("ensureThread", input))),
      resumeThread: (input) =>
        syncMcp(input.threadId ?? input.providerThread.appThreadId).pipe(
          Effect.andThen(invoke("resumeThread", input)),
        ),
      injectHistory: (input) => invoke("injectHistory", input),
      startTurn: ({ retryDelegatedTurn, ...input }) =>
        retryDelegatedTurn === undefined
          ? invoke("startTurn", input)
          : Effect.suspend(() => {
              const callback = { revalidate: retryDelegatedTurn };
              retries.set(input.attemptId, callback);
              return invoke("startTurn", input, true).pipe(
                Effect.uninterruptible,
                Effect.onError(() =>
                  Effect.sync(() => {
                    if (retries.get(input.attemptId) === callback) retries.delete(input.attemptId);
                  }),
                ),
              );
            }),
      resumeTurn: (input) => invoke("resumeTurn", input),
      compactThread: (input) => invoke("compactThread", input),
      steerTurn: (input) => invoke("steerTurn", input),
      applyModelSelection: (input) => invoke("applyModelSelection", input),
      applyThreadTitle: (input) => invoke("applyThreadTitle", input),
      stopTask: (input) => invoke("stopTask", input),
      awaitBackgroundTasks: (input) => invoke("awaitBackgroundTasks", input),
      interruptTurn: (input) => invoke("interruptTurn", input),
      stopSubagent: (input) => invoke("stopSubagent", input),
      unloadThread: (input) => invoke("unloadThread", input),
      respondToRuntimeRequest: (input) =>
        connection.respond(input).pipe(Effect.mapError(transportError)),
      readThreadSnapshot: (input) => invoke("readThreadSnapshot", input),
      uploadFeedback: (input) => invoke("uploadFeedback", input),
      prepareRollback: (input) => invoke("prepareRollback", input),
      rollbackThread: (input) => invoke("rollbackThread", input),
      forkThread: (input) => invoke("forkThread", input),
      nativeTurnKept: (input) => invoke("nativeTurnKept", input),
    } satisfies Runtime & { readonly [workerSession]: object },
    disconnect,
    stop,
    connection,
    record,
  };
});

const workerSession = Symbol("providerWorkerSession");
type Metadata = Effect.Success<ReturnType<typeof runtime>>["runtime"][typeof workerSession];

export function getWorkerSession(runtime: Runtime): Metadata | undefined {
  return (runtime as Runtime & { readonly [workerSession]?: Metadata })[workerSession];
}

export const open = Effect.fn("ProviderWorker.Client.open")(function* (
  registry: WorkerRegistry["Service"],
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
  resolve: (brokerEndpoint: string) => Effect.Effect<
    {
      readonly settings: unknown;
      readonly environment: NodeJS.ProcessEnv;
    },
    import("@hobotnica/contracts").ProviderSetupError,
    import("effect/Scope").Scope
  >,
  mcpSessions: McpProviderSessions.McpProviderSessions["Service"],
) {
  const launched = yield* registry.launch(input.modelSelection.instanceId);
  const remote = yield* Effect.gen(function* () {
    const connection = yield* connect(launched.record, launched.secret);
    const description = connection.attached.description;
    if (
      typeof description !== "object" ||
      description === null ||
      !("brokerEndpoint" in description) ||
      typeof description.brokerEndpoint !== "string" ||
      !("pid" in description) ||
      typeof description.pid !== "number"
    ) {
      return yield* new WorkerCallError({ operation: "broker" });
    }
    yield* registry.recordProcess(launched.record, description.pid);
    const options = yield* resolve(description.brokerEndpoint);
    const { promptSuggestions, ...sessionInput } = input;
    const session = yield* connection.invoke("open", {
      ...options,
      environment: Object.fromEntries(
        Object.entries(options.environment).filter(([, value]) => value !== undefined),
      ),
      input: {
        ...sessionInput,
        promptSuggestions: yield* promptSuggestions ?? Effect.succeed(false),
      },
    });
    const remote = yield* runtime(connection, session, registry, launched.record, mcpSessions);
    yield* Deferred.succeed(remote.runtime[workerSession].replayReady, undefined);
    yield* Effect.addFinalizer(() => remote.stop.pipe(Effect.ignore));
    return remote.runtime;
  }).pipe(Effect.onError(() => registry.stop(launched.record).pipe(Effect.ignore)));
  return remote;
});
