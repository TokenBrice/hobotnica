import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CodexSettings,
  defaultInstanceIdForDriver,
  type ProviderReplayTranscript,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as CodexClient from "effect-codex-app-server/client";
import type * as CodexError from "effect-codex-app-server/errors";
import * as CodexReplay from "effect-codex-app-server/testing/replay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../config.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { ProviderAdapterDriverCreateError } from "@hobotnica/provider-core/server/adapterDriver";
import * as ProviderAdapterRegistryTestkit from "../ProviderAdapterRegistry.testkit.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import {
  makeReplayServerConfig,
  type OrchestratorV2ProviderReplayHarness,
} from "../testkit/ProviderReplayHarness.ts";
import type { ProviderReplayGate } from "@hobotnica/provider-testing/replayGate";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";
import { CODEX_DRIVER_KIND } from "./codexIdentity.ts";

export const CODEX_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(CODEX_DRIVER_KIND);
import { type CodexAdapterV2Options } from "./CodexAdapterV2.types.ts";
import { CodexAppServerClientFactory } from "./codexAppServer.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as FileSystem from "effect/FileSystem";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import packageJson from "../../../package.json" with { type: "json" };
import type * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import type { CodexAppServerClientFactoryShape } from "./codexAppServer.ts";
import { CODEX_THREAD_CONFIG } from "./codexTurnStart.ts";
import { threadFixture } from "../testkit/OrchestrationBuilders.ts";
import { layerNodePlatform } from "../../testUtils/layers.ts";

export const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});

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

export class CodexReplayIncompleteError extends Schema.TaggedError<CodexReplayIncompleteError>()(
  "CodexReplayIncompleteError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    remaining: Schema.Number,
    nextEntry: Schema.Unknown,
  },
) {
  override get message(): string {
    return `Codex app-server replay ended with ${this.remaining} unconsumed entries at cursor ${this.cursor} in scenario ${this.scenario}. Next entry: ${JSON.stringify(this.nextEntry)}.`;
  }
}

/** Fails unless the replay consumed its whole transcript without a mismatch. */
export const assertCodexReplayComplete = Effect.fn("CodexReplay.assertComplete")(function* (
  driver: CodexReplay.CodexAppServerReplayDriver,
) {
  const { cursor, failure } = yield* Ref.get(driver.state);
  if (failure !== null) return yield* failure;
  const { entries, scenario } = driver.transcript;
  if (cursor !== entries.length) {
    return yield* new CodexReplayIncompleteError({
      scenario,
      cursor,
      remaining: entries.length - cursor,
      nextEntry: entries[cursor],
    });
  }
});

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
  /** Aborted as soon as `driver` records a mismatch, so no scenario step waits for a dead replay. */
  readonly replayGate?: ProviderReplayGate;
}) {
  const { driver, replayGate } = input;
  const layerReplay =
    driver === undefined
      ? CodexReplay.layerReplay(input.transcript)
      : CodexReplay.layerReplayWithDriver(driver);
  const layerReplayClientFactory = Layer.succeed(CodexAppServerClientFactory, {
    open: (openInput) =>
      Effect.gen(function* () {
        const context = yield* Layer.build(layerReplay).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CODEX_DRIVER_KIND,
                providerSessionId: openInput.providerSessionId,
                cause,
              }),
          ),
        );
        const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
          Effect.provide(context),
        );
        if (driver !== undefined && replayGate !== undefined) {
          yield* client.awaitTermination.pipe(
            Effect.catch(() => Ref.get(driver.state)),
            Effect.tap(({ failure }) =>
              failure === null ? Effect.void : Effect.sync(() => replayGate.fail(failure)),
            ),
            Effect.forkScoped,
          );
        }
        return withCodexReplayChildMetadata(client, input.transcript);
      }),
  });
  const layerServerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    makeReplayServerConfig(input.transcript.scenario).pipe(Effect.orDie),
  ).pipe(Layer.provide(layerNodePlatform));
  const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdaptersEffect(
    CodexAdapterV2.createCodexAdapterV2({
      instanceId: CODEX_DEFAULT_INSTANCE_ID,
      displayName: undefined,
      environment: [],
      enabled: true,
      config: DEFAULT_CODEX_SETTINGS,
    }).pipe(Effect.map((adapter) => [adapter])),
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
  driver: CODEX_DRIVER_KIND,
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
        const driver = yield* CodexReplay.makeReplayDriver(
          transcript,
          replayGate === undefined
            ? {}
            : {
                beforeEmitInbound: (entry) =>
                  Effect.promise((signal) => replayGate.beforeEmit(entry.label, signal)),
              },
        );
        // Runs after the session manager released its sessions, whose shutdown only logs failures.
        yield* Effect.addFinalizer(() => assertCodexReplayComplete(driver).pipe(Effect.orDie));
        if (replayGate !== undefined) {
          yield* Effect.addFinalizer(() => Effect.sync(() => replayGate.releaseAll()));
        }
        return yield* Layer.build(
          layer({ transcript, driver, ...(replayGate === undefined ? {} : { replayGate }) }),
        );
      }),
    );
  },
};

const replayTranscriptJson = Schema.fromJsonString(CodexReplay.CodexAppServerReplayTranscript);

export const encodeReplayTranscriptJson = Schema.encodeEffect(replayTranscriptJson);

export const decodeReplayTranscriptJson = Schema.decodeUnknownEffect(replayTranscriptJson);

export const encodeStringJson = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

export const CODEX_TEST_MODEL_SELECTION = {
  instanceId: CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;

export const CODEX_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

export const CODEX_TEST_THREAD_TITLE = "Codex continuation test";

function makeCodexTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
}): OrchestrationV2AppThread {
  return threadFixture({
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: CODEX_TEST_THREAD_TITLE,
    providerInstanceId: CODEX_DEFAULT_INSTANCE_ID,
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    activeProviderThreadId: input.providerThread.id,
    createdAt: input.now,
  });
}

export function makeCodexTestTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  return {
    appThread: makeCodexTestAppThread(input),
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: input.text,
      attachments: [],
    },
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
  };
}

export function makeCodexReplayTurn(input: {
  readonly id: string;
  readonly status: "inProgress" | "completed" | "interrupted" | "failed";
}): Record<string, unknown> {
  const terminal =
    input.status === "completed" || input.status === "interrupted" || input.status === "failed";
  return {
    id: input.id,
    items: [],
    itemsView: "notLoaded",
    status: input.status,
    error: null,
    startedAt: 1782622440,
    completedAt: terminal ? 1782622450 : null,
    durationMs: null,
  };
}

export function codexReplayPreamble(input: {
  readonly cliVersion?: string;
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly prompt: string;
  readonly sentPrompt?: string;
  readonly effort?: string;
  readonly threadConfig?: Readonly<Record<string, unknown>>;
  readonly interactionMode?: "plan" | "default";
  readonly turnPolicy?: Pick<
    typeof CodexClient.V2TurnStartParams.Type,
    "approvalPolicy" | "sandboxPolicy"
  >;
}): Array<CodexReplay.CodexAppServerReplayEntry> {
  return [
    {
      type: "expect_outbound",
      label: "initialize",
      frame: {
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "Hobotnica", title: "Hobotnica", version: packageJson.version },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: ["turn/diff/updated"],
            extensions: {
              "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
            },
          },
        },
      },
    },
    {
      type: "emit_inbound",
      label: "initialize",
      frame: {
        id: 1,
        result: {
          userAgent: `Hobotnica/${input.cliVersion ?? "0.156.1"}`,
          codexHome: "/tmp/codex-home",
          platformFamily: "unix",
          platformOs: "macos",
        },
      },
    },
    { type: "expect_outbound", label: "initialized", frame: { method: "initialized" } },
    {
      type: "expect_outbound",
      label: "thread/start",
      frame: {
        id: 2,
        method: "thread/start",
        params: { config: { ...CODEX_THREAD_CONFIG, ...input.threadConfig } },
      },
    },
    {
      type: "emit_inbound",
      label: "thread/start",
      frame: {
        id: 2,
        result: {
          thread: {
            id: input.nativeThreadId,
            sessionId: input.nativeThreadId,
            projectId: null,
            forkedFromId: null,
            preview: "",
            ephemeral: false,
            modelProvider: "openai",
            createdAt: 1782622440,
            updatedAt: 1782622440,
            status: { type: "idle" },
            path: `/tmp/${input.nativeThreadId}.jsonl`,
            cwd: "/workspace",
            cliVersion: "0.144.0",
            source: "vscode",
            threadSource: null,
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns: [],
          },
          model: "gpt-5.4",
          modelProvider: "openai",
          serviceTier: null,
          cwd: "/workspace",
          instructionSources: [],
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
          reasoningEffort: "medium",
        },
      },
    },
    {
      type: "expect_outbound",
      label: "turn/start",
      frame: {
        id: 3,
        method: "turn/start",
        params: {
          threadId: input.nativeThreadId,
          input: [{ type: "text", text: input.sentPrompt ?? input.prompt }],
          cwd: "/workspace",
          model: "gpt-5.4",
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "dangerFullAccess" },
          ...input.turnPolicy,
          summary: "auto",
          ...(input.effort === undefined ? {} : { effort: input.effort }),
          collaborationMode: {
            mode: input.interactionMode ?? "default",
            settings: {
              model: "gpt-5.4",
              ...(input.effort === undefined ? {} : { reasoning_effort: input.effort }),
            },
          },
        },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/start",
      frame: {
        id: 3,
        result: { turn: makeCodexReplayTurn({ id: input.nativeTurnId, status: "inProgress" }) },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/started",
      frame: {
        method: "turn/started",
        params: {
          threadId: input.nativeThreadId,
          turn: makeCodexReplayTurn({ id: input.nativeTurnId, status: "inProgress" }),
        },
      },
    },
  ];
}

/**
 * Every turn/start follows a config/read, and a thread's first turn on a connection names it
 * unless the transcript names it itself. A thread start, resume or fork follows a config/read
 * unless it retries a failed request or the transcript reads config itself. Inserts those
 * exchanges and shifts later client ids.
 */
export function withConfigReadBeforeTurnStart(
  entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
  threadName = CODEX_TEST_THREAD_TITLE,
): Array<CodexReplay.CodexAppServerReplayEntry> {
  const result: Array<CodexReplay.CodexAppServerReplayEntry> = [];
  let offset = 0;
  let clientIds = new Map<number, number>();
  let namedThreads = new Set<unknown>();
  let transcriptReads = 0;
  let previousOutbound: { readonly method: string; readonly id: number } | undefined;
  let failedMethod: string | undefined;
  for (const entry of entries) {
    const frame = entry.type === "runtime_exit" ? undefined : entry.frame;
    if (!Predicate.isObject(frame) || typeof frame.id !== "number") {
      result.push(entry);
      continue;
    }
    if (entry.type === "expect_outbound" && typeof frame.method === "string") {
      const params = Predicate.isObject(frame.params) ? frame.params : {};
      if (frame.method === "initialize") {
        offset = 0;
        clientIds = new Map();
        namedThreads = new Set();
      }
      if (frame.method === "thread/name/set") namedThreads.add(params.threadId);
      const exchanges: Array<readonly [string, unknown, unknown]> = [];
      const isThreadRequest =
        frame.method === "thread/start" ||
        frame.method === "thread/resume" ||
        frame.method === "thread/fork";
      if (frame.method === "config/read") transcriptReads += 1;
      else if (isThreadRequest && transcriptReads > 0) transcriptReads -= 1;
      else if (
        isThreadRequest &&
        failedMethod !== frame.method &&
        previousOutbound?.method !== "thread/unarchive"
      ) {
        exchanges.push([
          "config/read",
          { ...(params.cwd === undefined ? {} : { cwd: params.cwd }), includeLayers: false },
          { config: {}, origins: {} },
        ]);
      }
      if (frame.method === "turn/start") {
        if (!namedThreads.has(params.threadId)) {
          namedThreads.add(params.threadId);
          exchanges.push(["thread/name/set", { threadId: params.threadId, name: threadName }, {}]);
        }
        exchanges.push([
          "config/read",
          { cwd: params.cwd, includeLayers: false },
          { config: {}, origins: {} },
        ]);
      }
      for (const [method, requestParams, response] of exchanges) {
        const id = frame.id + offset;
        result.push(
          {
            type: "expect_outbound",
            label: method,
            frame: { id, method, params: requestParams },
          },
          { type: "emit_inbound", label: method, frame: { id, result: response } },
        );
        offset += 1;
      }
      previousOutbound = { method: frame.method, id: frame.id };
      failedMethod = undefined;
      clientIds.set(frame.id, frame.id + offset);
      result.push(withReplayRequestId(entry, frame.id + offset));
      continue;
    }
    if (entry.type === "emit_inbound" && frame.id === previousOutbound?.id && "error" in frame) {
      failedMethod = previousOutbound.method;
    }
    const mapped = clientIds.get(frame.id);
    result.push(
      entry.type === "emit_inbound" && frame.method === undefined && mapped !== undefined
        ? withReplayRequestId(entry, mapped)
        : entry,
    );
  }
  return result;
}

export function withConfigReads(
  transcript: CodexReplay.CodexAppServerReplayTranscript,
  threadName?: string,
): CodexReplay.CodexAppServerReplayTranscript {
  return { ...transcript, entries: withConfigReadBeforeTurnStart(transcript.entries, threadName) };
}

export function makeCodexReplayTranscript(input: {
  readonly scenario: string;
  readonly entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>;
}): CodexReplay.CodexAppServerReplayTranscript {
  return {
    provider: "codex",
    protocol: "codex.app-server",
    version: "0.144.0",
    scenario: input.scenario,
    entries: input.entries,
  };
}

export function withReplayRequestId(
  entry: CodexReplay.CodexAppServerReplayEntry,
  id: number,
): CodexReplay.CodexAppServerReplayEntry {
  return entry.type !== "runtime_exit" && Predicate.isObject(entry.frame)
    ? { ...entry, frame: { ...entry.frame, id } }
    : entry;
}

// The harness notifies after every recorded event or continuation, so a wait
// re-checks exactly when the state it reads changes. Subscribing before the
// first check means a change that lands in between is not lost.
const makeChangeSignal = Effect.gen(function* () {
  const changes = yield* PubSub.unbounded<void>();
  const until = (predicate: () => boolean): Effect.Effect<void> =>
    Effect.scoped(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        while (!predicate()) yield* PubSub.take(subscription);
      }),
    );
  return { notify: PubSub.publish(changes, undefined), until };
});

export const makeCodexReplayHarness = (
  transcript: CodexReplay.CodexAppServerReplayTranscript,
  onEvent: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<unknown> = () =>
    Effect.void,
  onRequest: (method: string, params: unknown) => Effect.Effect<void> = () => Effect.void,
  readChildMetadata?: Parameters<typeof withCodexReplayChildMetadata>[2],
  beforeEmitInbound?: CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"],
  onUsageLimits?: CodexAdapterV2Options["onUsageLimits"],
  onNotification: (method: string) => Effect.Effect<void> = () => Effect.void,
  models?: CodexAdapterV2Options["models"],
  options?: {
    readonly backgroundCompaction: Effect.Effect<boolean>;
    readonly explicitConfigReads?: boolean;
  },
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig(
      transcript.scenario,
    ).pipe(Effect.orDie);
    const changes = yield* makeChangeSignal;
    const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
      [];
    const driver = yield* CodexReplay.makeReplayDriver(
      options?.explicitConfigReads ? transcript : withConfigReads(transcript),
      beforeEmitInbound === undefined ? {} : { beforeEmitInbound },
    );
    const clientFactory: CodexAppServerClientFactoryShape = {
      open: (openInput) =>
        Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CODEX_DRIVER_KIND,
                providerSessionId: openInput.providerSessionId,
                cause,
              }),
          ),
          Effect.flatMap((context) =>
            Effect.service(CodexClient.CodexAppServerClient).pipe(
              Effect.map((client) =>
                withCodexReplayChildMetadata(client, transcript, readChildMetadata),
              ),
              Effect.map(
                (client) =>
                  ({
                    ...client,
                    request: (method, params) =>
                      onRequest(method, params).pipe(
                        Effect.andThen(client.request(method, params)),
                      ),
                    handleServerNotification: (method, handler) =>
                      client.handleServerNotification(method, (payload) =>
                        onNotification(method).pipe(Effect.andThen(handler(payload))),
                      ),
                    raw: {
                      ...client.raw,
                      request: (method, params) =>
                        onRequest(method, params).pipe(
                          Effect.andThen(client.raw.request(method, params)),
                        ),
                    },
                  }) satisfies CodexClient.CodexAppServerClient["Service"],
              ),
              Effect.provide(context),
            ),
          ),
        ),
    };
    const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
      instanceId: CODEX_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_CODEX_SETTINGS,
      environment: {},
      clientFactory,
      ...(onUsageLimits ? { onUsageLimits } : {}),
      ...(models ? { models } : {}),
      ...(options ? { backgroundCompaction: options.backgroundCompaction } : {}),
      digest: yield* Digest.Digest,
      fileSystem,
      idAllocator,
      serverConfig,
      continuationRequests: {
        offer: (request) =>
          Effect.sync(() => {
            continuationRequests.push(request);
          }).pipe(Effect.andThen(changes.notify)),
      },
    });
    const threadId = ThreadId.make(`thread-${transcript.scenario}`);
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-${transcript.scenario}`),
      modelSelection: CODEX_TEST_MODEL_SELECTION,
      runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: CODEX_TEST_MODEL_SELECTION,
      runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
    });
    const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
    const firstTerminal = yield* Deferred.make<void>();
    yield* runtime.events.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          events.push(event);
        }).pipe(
          Effect.andThen(
            event.type === "turn.terminal"
              ? Deferred.succeed(firstTerminal, undefined)
              : Effect.void,
          ),
          Effect.andThen(changes.notify),
          Effect.andThen(onEvent(event)),
        ),
      ),
      Effect.forkScoped,
    );
    if (runtime.hasPendingBackgroundWork === undefined) {
      return yield* Effect.die("Codex adapter runtime must expose hasPendingBackgroundWork.");
    }
    const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
    const terminalEvents = () =>
      events.filter(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
          event.type === "turn.terminal",
      );
    const subagentUpdates = () =>
      events.filter(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "subagent.updated" }> =>
          event.type === "subagent.updated",
      );
    return {
      runtime,
      providerThread,
      threadId,
      serverConfig,
      events,
      continuationRequests,
      terminalEvents,
      subagentUpdates,
      hasPendingBackgroundWork,
      firstTerminal: Deferred.await(firstTerminal),
      until: changes.until,
      awaitTerminal: (count: number) => changes.until(() => terminalEvents().length >= count),
    };
  });

export const assistantMessages = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
  events.filter(
    (
      event,
    ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "message.updated" }> =>
      event.type === "message.updated" && event.message.role === "assistant",
  );

const BG_SCENARIO = "codex-bg-exec-wake";

export const BG_NATIVE_THREAD = "native-codex-bg-thread";

export const BG_NATIVE_TURN = "native-codex-bg-turn";

export const BG_COMMAND_ITEM = "call-codex-bg-command";

const BG_COMMAND = "sleep 20 && echo CODEX_BG_WAKE_DONE";

export const BG_PROMPT = "Start the sleep in the background and reply STARTED.";

export const backgroundCommandItem = (
  status: "inProgress" | "completed",
): Record<string, unknown> => ({
  type: "commandExecution",
  id: BG_COMMAND_ITEM,
  command: BG_COMMAND,
  cwd: "/workspace",
  processId: "4242",
  source: "unifiedExecStartup",
  status,
  commandActions: [{ type: "unknown", command: BG_COMMAND }],
  aggregatedOutput: status === "completed" ? "CODEX_BG_WAKE_DONE\n" : null,
  exitCode: status === "completed" ? 0 : null,
  durationMs: status === "completed" ? 25_000 : null,
});

export const backgroundExecTranscript = makeCodexReplayTranscript({
  scenario: BG_SCENARIO,
  entries: [
    ...codexReplayPreamble({
      nativeThreadId: BG_NATIVE_THREAD,
      nativeTurnId: BG_NATIVE_TURN,
      prompt: BG_PROMPT,
    }),
    {
      type: "emit_inbound",
      label: "item/started/command",
      frame: {
        method: "item/started",
        params: {
          item: backgroundCommandItem("inProgress"),
          threadId: BG_NATIVE_THREAD,
          turnId: BG_NATIVE_TURN,
          startedAtMs: 1782622440500,
        },
      },
    },
    {
      type: "emit_inbound",
      label: "item/completed/root-answer",
      frame: {
        method: "item/completed",
        params: {
          item: {
            type: "agentMessage",
            id: "root-answer-bg",
            text: "STARTED",
            phase: "final_answer",
            memoryCitation: null,
          },
          threadId: BG_NATIVE_THREAD,
          turnId: BG_NATIVE_TURN,
          completedAtMs: 1782622441000,
        },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/completed",
      frame: {
        method: "turn/completed",
        params: {
          threadId: BG_NATIVE_THREAD,
          turn: makeCodexReplayTurn({ id: BG_NATIVE_TURN, status: "completed" }),
        },
      },
    },
    {
      type: "emit_inbound",
      label: "item/completed/command-late",
      afterMs: 30_000,
      frame: {
        method: "item/completed",
        params: {
          item: backgroundCommandItem("completed"),
          threadId: BG_NATIVE_THREAD,
          turnId: BG_NATIVE_TURN,
          completedAtMs: 1782622465500,
        },
      },
    },
  ],
});
