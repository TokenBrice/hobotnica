import { ServerBuildInfo } from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { writeFileStringAtomically } from "@hobotnica/shared/atomicWrite";
import packageJson from "../package.json" with { type: "json" };
import type * as ServerConfig from "./config.ts";

import { isProcessAlive, legacyOwnerIsLive, readProcessStartedAt } from "./legacyServerOwner.ts";
import * as ProcessRunner from "./processRunner.ts";
import { withoutParentSpan } from "./serverActivation.ts";
import { isServerOwnershipHeld } from "./serverOwnershipLock.ts";
import { resolveLocalOrigin } from "./startupAccess.ts";

export const PersistedServerRuntimeState = Schema.Struct({
  version: Schema.Literal(1),
  pid: Schema.Int,
  processStartedAt: Schema.optional(Schema.String),
  ownerId: Schema.optional(Schema.String),
  controlSocketPath: Schema.optional(Schema.String),
  host: Schema.optional(Schema.String),
  port: Schema.Int,
  origin: Schema.String,
  // Dev is single-origin: browsers must pair through this URL, not `origin`.
  devUrl: Schema.optional(Schema.String),
  startedAt: Schema.String,
  serviceManaged: Schema.optional(Schema.Boolean),
  serverVersion: Schema.optional(Schema.String),
  buildInfo: Schema.optional(ServerBuildInfo),
});
export type PersistedServerRuntimeState = typeof PersistedServerRuntimeState.Type;

export class ServerRuntimeStateError extends Schema.TaggedError<ServerRuntimeStateError>()(
  "ServerRuntimeStateError",
  {
    operation: Schema.Literals(["persist", "read", "decode", "clear"]),
    statePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} server runtime state at ${this.statePath}.`;
  }
}

const decodePersistedServerRuntimeState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedServerRuntimeState),
);

export const makePersistedServerRuntimeState = Effect.fn(
  "serverRuntimeState.makePersistedServerRuntimeState",
)(function* (input: {
  readonly config: Pick<ServerConfig.ServerConfig["Service"], "host" | "devUrl">;
  readonly port: number;
  readonly serviceManaged?: boolean;
  readonly buildInfo?: ServerBuildInfo;
}) {
  const now = yield* DateTime.now;
  const processStartedAt = yield* readProcessStartedAt(process.pid);
  return {
    version: 1,
    pid: process.pid,
    ...(processStartedAt === undefined ? {} : { processStartedAt }),
    ...(input.config.host ? { host: input.config.host } : {}),
    port: input.port,
    origin: resolveLocalOrigin(input.config.host, input.port),
    ...(input.config.devUrl ? { devUrl: input.config.devUrl.toString() } : {}),
    startedAt: DateTime.formatIso(now),
    ...(input.serviceManaged ? { serviceManaged: true } : {}),
    serverVersion: packageJson.version,
    ...(input.buildInfo === undefined ? {} : { buildInfo: input.buildInfo }),
  } satisfies PersistedServerRuntimeState;
});

export const persistServerRuntimeState = (input: {
  readonly path: string;
  readonly state: PersistedServerRuntimeState;
}) =>
  writeFileStringAtomically({
    filePath: input.path,
    contents: `${JSON.stringify(input.state)}\n`,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ServerRuntimeStateError({
          operation: "persist",
          statePath: input.path,
          cause,
        }),
    ),
  );

const PUBLISH_RETRY_MAX = Duration.seconds(30);
const PUBLISH_WARNING_INTERVAL_MS = Duration.toMillis(Duration.minutes(5));

/**
 * Publishes `initial`, then every differing build from `changes`, retrying a failed write until it
 * lands or a newer build replaces it. Returns once the first write was attempted; the rest runs in
 * the caller's scope. Without the retry, one failed write hides a running server from the CLI.
 * @public
 */
export const publishRuntimeStateLoop = Effect.fn("serverRuntimeState.publishRuntimeStateLoop")(
  function* <A, E, R, E2, R2>(options: {
    readonly initial: A;
    readonly changes: Stream.Stream<A, E2, R2>;
    readonly isSame: (left: A, right: A) => boolean;
    readonly publish: (value: A) => Effect.Effect<void, E, R>;
  }) {
    const attempted = yield* Deferred.make<void>();
    let published: Option.Option<A> = Option.none();
    let warnedAt: number | undefined;

    // A newer build may interrupt the wait between attempts, but never a write.
    const attempt = Effect.fnUntraced(function* (value: A) {
      const exit = yield* Effect.exit(options.publish(value));
      yield* Deferred.succeed(attempted, undefined);
      if (Exit.isSuccess(exit)) {
        published = Option.some(value);
        return true;
      }
      const now = yield* Clock.currentTimeMillis;
      if (warnedAt === undefined || now - warnedAt >= PUBLISH_WARNING_INTERVAL_MS) {
        warnedAt = now;
        yield* Effect.logWarning("Failed to persist server runtime state. Retrying.", {
          cause: exit.cause,
        });
      }
      return false;
    }, Effect.uninterruptible);

    const publishUntilWritten = Effect.fnUntraced(function* (value: A) {
      if (Option.isSome(published) && options.isSame(published.value, value)) return;
      let delay = Duration.seconds(1);
      while (!(yield* attempt(value))) {
        yield* Effect.sleep(delay);
        delay = Duration.min(Duration.times(delay, 2), PUBLISH_RETRY_MAX);
      }
    });

    yield* Stream.concat(Stream.succeed(options.initial), options.changes).pipe(
      Stream.changesWith(options.isSame),
      Stream.switchMap((value) => Stream.fromEffect(publishUntilWritten(value))),
      Stream.runDrain,
      withoutParentSpan,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.await(attempted);
  },
);

export const clearPersistedServerRuntimeState = Effect.fn(
  "serverRuntimeState.clearPersistedServerRuntimeState",
)(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(path, { force: true }).pipe(
    Effect.mapError(
      (cause) =>
        new ServerRuntimeStateError({
          operation: "clear",
          statePath: path,
          cause,
        }),
    ),
    Effect.catchTags({
      ServerRuntimeStateError: (error) =>
        Effect.logWarning(error.message).pipe(
          Effect.annotateLogs({
            operation: error.operation,
            statePath: error.statePath,
            cause: error,
          }),
        ),
    }),
  );
});

export const readPersistedServerRuntimeState = Effect.fn(
  "serverRuntimeState.readPersistedServerRuntimeState",
)(
  function* (path: string) {
    const fs = yield* FileSystem.FileSystem;
    const raw = yield* fs.readFileString(path).pipe(
      Effect.matchEffect({
        onFailure: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.fail(
                new ServerRuntimeStateError({
                  operation: "read",
                  statePath: path,
                  cause,
                }),
              ),
        onSuccess: (contents) => Effect.succeedSome(contents),
      }),
    );
    if (Option.isNone(raw)) {
      return Option.none<PersistedServerRuntimeState>();
    }

    const trimmed = raw.value.trim();
    if (trimmed.length === 0) {
      return Option.none<PersistedServerRuntimeState>();
    }

    return yield* decodePersistedServerRuntimeState(trimmed).pipe(
      Effect.asSome,
      Effect.mapError(
        (cause) =>
          new ServerRuntimeStateError({
            operation: "decode",
            statePath: path,
            cause,
          }),
      ),
    );
  },
  Effect.catchTags({
    ServerRuntimeStateError: (error) =>
      Effect.logWarning(error.message).pipe(
        Effect.annotateLogs({
          operation: error.operation,
          statePath: error.statePath,
          cause: error,
        }),
        Effect.as(Option.none<PersistedServerRuntimeState>()),
      ),
  }),
);

export const readLiveServerRuntimeState = Effect.fn(
  "serverRuntimeState.readLiveServerRuntimeState",
)(function* (path: string) {
  const record = yield* readPersistedServerRuntimeState(path);
  if (Option.isNone(record)) return record;
  const state = record.value;
  const processRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const live =
    state.ownerId === undefined
      ? yield* Option.isSome(processRunner)
          ? legacyOwnerIsLive(state).pipe(
              Effect.provideService(ProcessRunner.ProcessRunner, processRunner.value),
            )
          : legacyOwnerIsLive(state).pipe(Effect.provide(ProcessRunner.layer))
      : isProcessAlive(state.pid) &&
        isServerOwnershipHeld(path) &&
        (state.processStartedAt === undefined ||
          (yield* readProcessStartedAt(state.pid)) === state.processStartedAt);
  return live ? record : Option.none<PersistedServerRuntimeState>();
});
