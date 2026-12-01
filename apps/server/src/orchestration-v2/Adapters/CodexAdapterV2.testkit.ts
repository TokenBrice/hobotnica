import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CodexSettings, type ProviderReplayTranscript } from "@hobotnica/contracts";
import * as CodexClient from "effect-codex-app-server/client";
import type * as CodexError from "effect-codex-app-server/errors";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as ServerConfig from "../../config.ts";
import * as WorkerClient from "../../provider/worker/Client.ts";
import { runProviderWorkerHost } from "../../provider/worker/Host.ts";
import * as WorkerIdentity from "../../provider/worker/Identity.ts";
import { fromWire, operations, toWire } from "../../provider/worker/RuntimeWire.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { ProviderAdapterDriverCreateError } from "@hobotnica/provider-core/server/adapterDriver";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import {
  makeReplayServerConfig,
  type OrchestratorV2ProviderReplayHarness,
} from "../testkit/ProviderReplayHarness.ts";
import type { ProviderReplayGate } from "@hobotnica/provider-testing/replayGate";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";

const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});

const openThroughWorker = Effect.fn("CodexReplay.openThroughWorker")(
  function* (
    adapter: ProviderAdapter.ProviderAdapterV2["Service"],
    input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
  ) {
    const clock = yield* Clock.Clock;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runtimeDir = yield* fs.makeTempDirectoryScoped({
      directory: "/dev/shm",
      prefix: "hb-replay-",
    });
    const state = yield* fs.makeTempDirectoryScoped();
    const identity = {
      version: WorkerIdentity.protocolVersion,
      hobotnicaHome: state,
      providerInstanceId: input.modelSelection.instanceId,
      workerIncarnationId: "a0123456789bcdef",
    } satisfies WorkerIdentity.WorkerIdentity;
    const endpoint = yield* WorkerIdentity.workerSocketPath(
      yield* WorkerIdentity.socketDirectory(runtimeDir),
      identity.workerIncarnationId,
    );
    const launchSecret = path.join(state, "launch.bin");
    const secret = Buffer.alloc(32, 23);
    yield* fs.writeFile(launchSecret, secret, { mode: 0o600 });
    const ready = yield* Deferred.make<void>();
    const host = yield* runProviderWorkerHost({
      endpoint,
      identity,
      runtimeDir,
      launchSecret,
      journalDirectory: path.join(state, "journal"),
      ready: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
      redactedValues: [],
      open: adapter.openSession(input).pipe(
        Effect.map((session) => ({
          events: session.events.pipe(Stream.map(toWire)),
          respond: () => Effect.die("Unexpected worker runtime request"),
          describe: Effect.succeed(toWire(session.providerSession)),
          invoke: (operation: string, argument: unknown) => {
            const key = operations.find((key) => key === operation);
            if (operation === "pendingBackgroundWork") return Effect.succeed(false);
            const method = key === undefined ? undefined : session[key];
            if (method === undefined)
              return Effect.die(`Unexpected worker operation: ${operation}`);
            return method(fromWire(argument) as never).pipe(Effect.map(toWire));
          },
        })),
        Effect.provideService(Clock.Clock, clock),
      ),
    }).pipe(TestClock.withLive, Effect.forkScoped);
    yield* Effect.raceFirst(Deferred.await(ready), Fiber.join(host));
    const record = { identity, endpoint, unit: "codex-replay.scope" };
    // Virtual backoff time must not expire authenticating sockets in flight.
    const connection = yield* WorkerClient.connect(record, secret).pipe(TestClock.withLive);
    const remote = yield* WorkerClient.runtime(
      {
        ...connection,
        invoke: (...args) => TestClock.withLive(connection.invoke(...args)),
        acknowledge: (through) => TestClock.withLive(connection.acknowledge(through)),
        read: (after, revalidate) =>
          TestClock.withLive(
            connection.read(
              after,
              revalidate === undefined
                ? undefined
                : (argument, port) =>
                    revalidate(argument, port).pipe(Effect.provideService(Clock.Clock, clock)),
            ),
          ),
      },
      fromWire(connection.attached.description),
      {
        stop: () => connection.stop.pipe(TestClock.withLive, Effect.orDie, Effect.as(undefined)),
      },
      record,
    );
    yield* Deferred.succeed(WorkerClient.getWorkerSession(remote.runtime)!.replayReady, undefined);
    return remote.runtime;
  },
  (effect, _adapter, input) =>
    effect.pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            providerSessionId: input.providerSessionId,
            cause,
          }),
      ),
    ),
);

export class CodexReplayTranscriptDecodeError extends Schema.TaggedError<CodexReplayTranscriptDecodeError>()(
  "CodexReplayTranscriptDecodeError",
  {
    driver: Schema.optional(Schema.String),
    protocol: Schema.optional(Schema.String),
    scenario: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode Codex app-server replay transcript for scenario ${this.scenario ?? "<unknown>"}.`;
  }
}

export const CodexOrchestratorReplayHarnessError = Schema.Union([
  CodexReplayTranscriptDecodeError,
  CodexReplay.CodexAppServerReplayError,
  ProviderAdapterDriverCreateError,
]);
export type CodexOrchestratorReplayHarnessError = typeof CodexOrchestratorReplayHarnessError.Type;

export function withCodexReplayChildMetadata(
  client: CodexClient.CodexAppServerClient["Service"],
  transcript: CodexReplay.CodexAppServerReplayTranscript,
  readMetadata: (
    threadId: string,
    method: "thread/read" | "thread/resume",
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError> = (threadId) =>
    Effect.succeed({ thread: { id: threadId }, model: null }),
): CodexClient.CodexAppServerClient["Service"] {
  const childThreadIds = new Set(
    transcript.entries.flatMap((entry) => {
      if (entry.type !== "emit_inbound" || !Predicate.isObject(entry.frame)) return [];
      const params = entry.frame.params;
      if (!Predicate.isObject(params) || !Predicate.isObject(params.item)) return [];
      const item = params.item;
      if (item.type === "subAgentActivity" && typeof item.agentThreadId === "string") {
        return [item.agentThreadId];
      }
      return item.type === "collabAgentToolCall" && Array.isArray(item.receiverThreadIds)
        ? item.receiverThreadIds.filter(Predicate.isString)
        : [];
    }),
  );
  return {
    ...client,
    raw: {
      ...client.raw,
      request: (method, params) =>
        (method === "thread/read" || method === "thread/resume") &&
        Predicate.isObject(params) &&
        (method === "thread/read" ? params.includeTurns === false : params.excludeTurns === true) &&
        typeof params.threadId === "string" &&
        childThreadIds.has(params.threadId)
          ? readMetadata(params.threadId, method)
          : client.raw.request(method, params),
    },
  };
}

function metadataFromTranscript(transcript: ProviderReplayTranscript): {
  readonly provider?: string;
  readonly protocol?: string;
  readonly scenario?: string;
} {
  return {
    provider: transcript.provider,
    protocol: transcript.protocol,
    scenario: transcript.scenario,
  };
}

export function layer(input: {
  readonly transcript: CodexReplay.CodexAppServerReplayTranscript;
  readonly driver?: CodexReplay.CodexAppServerReplayDriver;
  readonly worker?: boolean;
}) {
  const layerReplay =
    input.driver === undefined
      ? CodexReplay.layerReplay(input.transcript)
      : CodexReplay.layerReplayWithDriver(input.driver);
  const layerReplayClientFactory = Layer.succeed(CodexAdapterV2.CodexAppServerClientFactory, {
    open: (openInput) =>
      Effect.gen(function* () {
        const context = yield* Layer.build(layerReplay).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CodexAdapterV2.CODEX_DRIVER_KIND,
                providerSessionId: openInput.providerSessionId,
                cause,
              }),
          ),
        );
        return yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
          Effect.map((client) => withCodexReplayChildMetadata(client, input.transcript)),
          Effect.provide(context),
        );
      }),
  });
  const layerServerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    makeReplayServerConfig(input.transcript.scenario).pipe(Effect.orDie),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  const layerRegistry = ProviderAdapterRegistry.layerFromAdaptersEffect(
    CodexAdapterV2.createCodexAdapterV2({
      instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
      displayName: undefined,
      environment: [],
      enabled: true,
      config: DEFAULT_CODEX_SETTINGS,
    }).pipe(
      Effect.map((adapter) => [
        input.worker === true
          ? { ...adapter, openSession: (session) => openThroughWorker(adapter, session) }
          : adapter,
      ]),
    ),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerReplayClientFactory,
        layerServerConfig,
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer,
      ),
    ),
  );

  return layerRegistry;
}

const decodeCodexAppServerReplayTranscript = Schema.decodeUnknownEffect(
  CodexReplay.CodexAppServerReplayTranscript,
);

export const CodexOrchestratorReplayHarness: OrchestratorV2ProviderReplayHarness<
  CodexReplay.CodexAppServerReplayTranscript,
  CodexOrchestratorReplayHarnessError
> = {
  driver: CodexAdapterV2.CODEX_DRIVER_KIND,
  decodeTranscript: (transcript) =>
    decodeCodexAppServerReplayTranscript(transcript).pipe(
      Effect.mapError(
        (cause) =>
          new CodexReplayTranscriptDecodeError({
            ...metadataFromTranscript(transcript),
            cause,
          }),
      ),
    ),
  makeProviderAdapterRegistryLayer: (
    transcript,
    options: { readonly replayGate?: ProviderReplayGate } = {},
  ) => {
    return Layer.effectContext(
      Effect.gen(function* () {
        const replayGate = options.replayGate;
        if (replayGate !== undefined) {
          yield* Effect.addFinalizer(() => Effect.sync(() => replayGate.releaseAll()));
        }
        const driver = yield* CodexReplay.makeReplayDriver(
          transcript,
          replayGate === undefined
            ? {}
            : {
                beforeEmitInbound: (entry) =>
                  Effect.promise((signal) => replayGate.beforeEmit(entry.label, signal)),
              },
        );
        return yield* Layer.build(layer({ transcript, driver }));
      }),
    );
  },
};
