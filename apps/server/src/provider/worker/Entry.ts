// @effect-diagnostics nodeBuiltinImport:off -- This worker owns the Codex app-server process and its stdio pipes.
import * as NodeChildProcess from "node:child_process";
import * as Scope from "effect/Scope";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CodexSettings,
  EnvironmentId,
  ModelSelection,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Digest from "effect/crypto/Digest";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Adapter from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as SecretStore from "../../security/ServerSecretStore.ts";
import * as Broker from "../CodexManagedTokenBroker.ts";
import { isWorkerToolRetryable } from "../../mcp/McpHttpServer.ts";
import { describeWorkerAttempt, makeWorkerAttempts } from "./AttemptMetadata.ts";
import { makeWorkerMcpProxy } from "./McpProxy.ts";
import { runProviderWorkerHost } from "./Host.ts";
import * as Identity from "./Identity.ts";
import { decodeRecord } from "./Registry.ts";
import { ownsScope, scopePrefix } from "./Scope.ts";
import {
  fromWire,
  operations,
  type WorkerOperation,
  toWire,
  WorkerMcpConfig,
  WorkerAttemptInput,
  WorkerStartedAttempt,
} from "./RuntimeWire.ts";

const decodeOpen = Schema.decodeUnknownEffect(
  Schema.Struct({
    settings: CodexSettings,
    environment: Schema.Record(Schema.String, Schema.String),
    input: Schema.Struct({
      threadId: ThreadId,
      providerSessionId: ProviderSessionId,
      modelSelection: ModelSelection,
      runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
      promptSuggestions: Schema.optional(Schema.Boolean),
      initialNativeThreadId: Schema.optionalKey(Schema.String),
      requireInitialNativeThread: Schema.optional(Schema.Boolean),
      initialProviderItemIdentityVersion: Schema.optionalKey(Schema.Literal(2)),
      resumeFromSession: Schema.optional(Schema.Unknown),
    }),
  }),
);
const decodeIdentity = Schema.decodeUnknownEffect(Identity.WorkerIdentity);
const decodeMcpConfig = Schema.decodeUnknownEffect(WorkerMcpConfig);
const encodeAttempt = Schema.encodeEffect(Schema.fromJsonString(WorkerStartedAttempt));
const decodeAttempt = Schema.decodeUnknownEffect(WorkerAttemptInput);
const isOperation = (candidate: string): candidate is WorkerOperation =>
  operations.some((operation) => operation === candidate);

class WorkerEntryError extends Schema.TaggedError<WorkerEntryError>()("WorkerEntryError", {
  operation: Schema.String,
}) {
  override get message() {
    return `Provider worker rejected ${this.operation}.`;
  }
}

export const forwardWorkerEvents = Effect.fn("ProviderWorker.forwardEvents")(function* (
  events: Stream.Stream<
    ProviderAdapter.ProviderAdapterV2Event,
    ProviderAdapter.ProviderAdapterV2Error
  >,
  queue: Queue.Queue<unknown, ProviderAdapter.ProviderAdapterV2Error | Cause.Done>,
) {
  yield* Stream.runForEach(events, (event) => Queue.offer(queue, toWire(event))).pipe(
    Effect.onExit((exit) =>
      Exit.isSuccess(exit) ? Queue.end(queue) : Queue.failCause(queue, exit.cause),
    ),
    Effect.ignoreCause,
  );
});

const program = Effect.fn("ProviderWorker.entry")(function* (
  recordFile: string,
  launchSecret: string,
  pid: number,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const env = yield* HostProcess.Environment;
  const uid = yield* HostProcess.UserId;
  const directory = path.dirname(recordFile);
  const stateDir = yield* assertNotStockT3Home(path.dirname(directory));
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (runtimeDir === undefined || directory !== path.join(stateDir, "provider-workers")) {
    return yield* new WorkerEntryError({ operation: "bootstrap" });
  }
  const info = yield* fs.lstat(recordFile);
  if (
    info.type !== "File" ||
    Option.getOrUndefined(info.uid) !== uid ||
    (info.mode & 0o777) !== 0o600
  ) {
    return yield* new WorkerEntryError({ operation: "metadata" });
  }
  const record = yield* fs.readFileString(recordFile).pipe(Effect.flatMap(decodeRecord));
  const identity = yield* decodeIdentity(record.identity);
  const incarnation = identity.workerIncarnationId;
  const prefix = scopePrefix(yield* fs.realPath(stateDir));
  if (
    !ownsScope(prefix, record.unit) ||
    record.unit !== `${prefix}${incarnation}.scope` ||
    recordFile !== path.join(directory, `worker-${incarnation}.json`) ||
    launchSecret !== path.join(directory, `launch-${incarnation}.bin`)
  )
    return yield* new WorkerEntryError({ operation: "identity" });
  const socketParent = yield* Identity.socketDirectory(runtimeDir);
  const environmentId = EnvironmentId.make(
    (yield* fs.readFileString(path.join(stateDir, "environment-id"))).trim(),
  );
  const redactedValues = new Set<string>();
  yield* runProviderWorkerHost({
    endpoint: record.endpoint,
    runtimeDir,
    identity,
    launchSecret,
    journalDirectory: path.join(directory, `journal-${incarnation}`),
    ...(record.journalLimits === undefined ? {} : { journalLimits: record.journalLimits }),
    redactedValues,
    ready: Effect.void,
    open: Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const runtimeScope = yield* Scope.fork(scope);
      const dependencies = yield* Layer.buildWithScope(
        Layer.mergeAll(
          Adapter.layerAppServerClientFactoryWithSpawn(NodeChildProcess.spawn),
          IdAllocator.layer,
          McpProviderSessions.layer,
          Broker.layerAt(socketParent).pipe(
            Layer.provide(SecretStore.layerAt(path.join(stateDir, "secrets"))),
            Layer.provide(
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(environmentId),
              }),
            ),
            Layer.provide(FetchHttpClient.layer),
          ),
        ).pipe(
          Layer.provide(PortScanner.layer),
          Layer.provide(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
        ),
        scope,
      );
      const digest = yield* Digest.Digest;
      const idAllocator = Context.get(dependencies, IdAllocator.IdAllocatorV2);
      const factory = Context.get(dependencies, Adapter.CodexAppServerClientFactory);
      const mcpSessions = Context.get(dependencies, McpProviderSessions.McpProviderSessions);
      const broker = Context.get(dependencies, Broker.CodexManagedTokenBroker);
      const brokerEndpoint = yield* broker.endpoint;
      const mcpProxy = yield* makeWorkerMcpProxy(isWorkerToolRetryable);
      const queue = yield* Queue.unbounded<
        unknown,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      let session: ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined;
      let firstOpen = false;
      const started = makeWorkerAttempts();
      const mcp = new Map<ThreadId, typeof WorkerMcpConfig.Type>();
      const invoke = Effect.fn("ProviderWorker.invoke")(function* (
        operation: string,
        argument: unknown,
      ) {
        if (operation === "mcp.configure") {
          const config = yield* decodeMcpConfig(argument);
          if (
            config.providerInstanceId !== identity.providerInstanceId ||
            config.environmentId !== environmentId
          ) {
            return yield* new WorkerEntryError({ operation });
          }
          mcp.set(config.threadId, config);
          redactedValues.add(config.authorizationHeader.slice("Bearer ".length));
          yield* mcpProxy.configure(config.authorizationHeader, config.endpoint);
          yield* mcpSessions.set({
            ...config,
            endpoint: mcpProxy.endpoint,
            capabilities: new Set(config.capabilities),
          });
          return;
        }
        if (operation === "open") {
          if (firstOpen) return yield* new WorkerEntryError({ operation });
          firstOpen = true;
          const input = yield* decodeOpen(argument);
          for (const [key, value] of Object.entries(input.environment)) {
            if (/(?:TOKEN|SECRET|PASSWORD|API_KEY|AUTHORIZATION)/iu.test(key))
              redactedValues.add(value);
          }
          const adapter = yield* Adapter.makeCodexAdapterV2({
            instanceId: identity.providerInstanceId,
            settings: input.settings,
            environment: input.environment,
            clientFactory: factory,
            endEventsOnCleanExit: true,
            digest,
            fileSystem: fs,
            idAllocator,
            serverConfig: { attachmentsDir: path.join(stateDir, "attachments") },
          }).pipe(Effect.provideService(McpProviderSessions.McpProviderSessions, mcpSessions));
          const { resumeFromSession, promptSuggestions, requireInitialNativeThread, ...open } =
            input.input;
          const runtime = yield* adapter
            .openSession({
              ...open,
              ...(requireInitialNativeThread === undefined ? {} : { requireInitialNativeThread }),
              ...(promptSuggestions === undefined
                ? {}
                : { promptSuggestions: Effect.succeed(promptSuggestions) }),
              ...(resumeFromSession === undefined
                ? {}
                : {
                    resumeFromSession: fromWire(resumeFromSession) as NonNullable<
                      ProviderAdapter.ProviderAdapterV2OpenSessionInput["resumeFromSession"]
                    >,
                  }),
            })
            .pipe(Effect.provideService(Scope.Scope, runtimeScope));
          session = runtime;
          yield* forwardWorkerEvents(runtime.events, queue).pipe(Effect.forkIn(scope));
          return toWire(runtime.providerSession);
        }
        if (session === undefined) return yield* new WorkerEntryError({ operation });
        if (operation === "pendingBackgroundWork")
          return yield* session.hasPendingBackgroundWork ?? Effect.succeed(false);
        if (!isOperation(operation)) return yield* new WorkerEntryError({ operation: "method" });
        const method = session[operation] as
          | ((
              arg: unknown,
              options?: unknown,
            ) => Effect.Effect<unknown, ProviderAdapter.ProviderAdapterV2Error>)
          | undefined;
        if (method === undefined) return yield* new WorkerEntryError({ operation });
        const decoded = fromWire(argument);
        if (operation === "hasPendingBackgroundWorkForThread" && Array.isArray(decoded)) {
          return yield* method(decoded[0], decoded[1]);
        }
        if (
          operation === "startTurn" ||
          operation === "resumeTurn" ||
          operation === "compactThread"
        ) {
          const attempt = yield* decodeAttempt(decoded).pipe(
            Effect.mapError(() => new WorkerEntryError({ operation })),
          );
          const metadata = describeWorkerAttempt(attempt);
          const encoded = yield* encodeAttempt(metadata).pipe(
            Effect.mapError(() => new WorkerEntryError({ operation })),
          );
          if (started.size() >= 128 || Buffer.byteLength(encoded) > 8192)
            return yield* new WorkerEntryError({ operation });
          started.record(attempt, metadata);
          return toWire(
            yield* method(decoded).pipe(
              Effect.onError(() => Effect.sync(() => started.discard(attempt.attemptId))),
            ),
          );
        }
        return toWire(yield* method(decoded));
      });
      return {
        events: Stream.fromQueue(queue),
        abort: Scope.close(runtimeScope, Exit.void).pipe(Effect.ignoreCause),
        invoke,
        journaled: started.journaled,
        acknowledged: started.acknowledge,
        describe: Effect.sync(() => {
          const attempts = started.describe();
          const activeThreads = new Set(attempts.map(({ threadId }) => threadId));
          return {
            pid,
            brokerEndpoint,
            providerSession: toWire(session?.providerSession),
            started: attempts,
            mcp: [...activeThreads].flatMap((threadId) => {
              const config = mcp.get(threadId);
              return config === undefined ? [] : [config];
            }),
          };
        }),
        respond: (requestId: RuntimeRequestId, response: unknown) =>
          session === undefined
            ? Effect.fail(new WorkerEntryError({ operation: "respond" }))
            : session.respondToRuntimeRequest({
                ...(fromWire(
                  response,
                ) as ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput),
                requestId,
              }),
      };
    }),
  });
});

export async function runProviderWorkerCli(args: ReadonlyArray<string>, pid: number) {
  const recordFile = args[0];
  const launchSecret = args[1];
  if (recordFile === undefined || launchSecret === undefined)
    throw new Error("Missing provider worker launch metadata.");
  await Effect.runPromise(
    program(recordFile, launchSecret, pid).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
}
