import {
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  type OrchestrationV2ProviderThread,
  ThreadId,
  ProviderDriverKind,
  ProviderReplayEntry,
  type ProviderReplayTranscript,
  EnvironmentId,
  ProviderSessionId,
  type OrchestrationV2UserInputQuestion,
  type ProviderUserInputAnswers,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import type { ProviderReplayGate } from "@hobotnica/provider-testing/replayGate";
import {
  type AcpAdapterV2RuntimeInput,
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
} from "@hobotnica/provider-acp/server/adapter";
import { threadFixture } from "../testkit/OrchestrationBuilders.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  bundledAgentCompileCache,
  bundledMockAgentPath,
  toMockAgentEnv,
} from "../../testUtils/bundledAcpAgents.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { assert } from "@effect/vitest";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as TestProviderHost from "@hobotnica/provider-testing/TestProviderHost";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { layerNodePlatform } from "../../testUtils/layers.ts";

export {
  bundledMockAgentPath,
  bundledReplayAgentPath,
  useBundledAcpAgents,
} from "../../testUtils/bundledAcpAgents.ts";

export const AcpReplayTranscript = Schema.Struct({
  provider: ProviderDriverKind,
  protocol: Schema.Literal("acp.ndjson-jsonrpc"),
  version: Schema.String,
  scenario: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  entries: Schema.Array(ProviderReplayEntry),
});
export type AcpReplayTranscript = typeof AcpReplayTranscript.Type;

const decodeAcpReplayTranscriptSchema = Schema.decodeUnknownEffect(AcpReplayTranscript);
const encodeReplayTranscriptJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export class AcpReplayTranscriptDecodeError extends Schema.TaggedError<AcpReplayTranscriptDecodeError>()(
  "AcpReplayTranscriptDecodeError",
  {
    expectedProvider: ProviderDriverKind,
    driver: Schema.optional(Schema.String),
    protocol: Schema.optional(Schema.String),
    scenario: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode ${this.expectedProvider} ACP replay transcript for scenario ${this.scenario ?? "<unknown>"}.`;
  }
}

const isAcpReplayTranscriptDecodeError = Schema.is(AcpReplayTranscriptDecodeError);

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

export function decodeAcpReplayTranscript(
  transcript: ProviderReplayTranscript,
  expectedProvider: ProviderDriverKind,
  options: { readonly retargetProvider?: boolean } = {},
): Effect.Effect<AcpReplayTranscript, AcpReplayTranscriptDecodeError> {
  const candidate = options.retargetProvider
    ? { ...transcript, provider: expectedProvider }
    : transcript;
  return decodeAcpReplayTranscriptSchema(candidate).pipe(
    Effect.filterOrFail(
      (decoded) => decoded.provider === expectedProvider,
      () =>
        new AcpReplayTranscriptDecodeError({
          expectedProvider,
          ...metadataFromTranscript(transcript),
          cause: `Expected provider ${expectedProvider}, received ${transcript.provider}`,
        }),
    ),
    Effect.mapError((cause) =>
      isAcpReplayTranscriptDecodeError(cause)
        ? cause
        : new AcpReplayTranscriptDecodeError({
            expectedProvider,
            ...metadataFromTranscript(transcript),
            cause,
          }),
    ),
  );
}

interface ReplayStatus {
  readonly cursor: number;
  readonly total: number;
  readonly failure?: unknown;
}

function decodeReplayStatus(raw: string): ReplayStatus {
  const value: unknown = JSON.parse(raw);
  if (
    typeof value !== "object" ||
    value === null ||
    typeof Reflect.get(value, "cursor") !== "number" ||
    typeof Reflect.get(value, "total") !== "number"
  ) {
    throw new Error("ACP replay status is malformed.");
  }
  return value as ReplayStatus;
}

export function makeAcpReplayCompletenessAssertion(
  fileSystem: FileSystem.FileSystem,
  statusPath: string,
  transcript: AcpReplayTranscript,
): Effect.Effect<void, EffectAcpErrors.AcpError> {
  return fileSystem.readFileString(statusPath).pipe(
    Effect.mapError(
      (cause) =>
        new EffectAcpErrors.AcpTransportError({
          detail: `Failed to read ACP replay status for ${transcript.scenario}`,
          cause,
        }),
    ),
    Effect.flatMap((raw) =>
      Effect.try({
        try: () => decodeReplayStatus(raw),
        catch: (cause) =>
          new EffectAcpErrors.AcpTransportError({
            detail: `Failed to decode ACP replay status for ${transcript.scenario}`,
            cause,
          }),
      }),
    ),
    Effect.flatMap((status) => {
      if (
        status.failure === undefined &&
        status.cursor === transcript.entries.length &&
        status.total === transcript.entries.length
      ) {
        return Effect.void;
      }
      return Effect.fail(
        new EffectAcpErrors.AcpTransportError({
          detail: `ACP replay did not consume all frames for ${transcript.scenario}`,
          cause: status,
        }),
      );
    }),
  );
}

function holdGatedReplayLines(
  transcript: AcpReplayTranscript,
  replayGate: ProviderReplayGate,
  failReplayGate: Effect.Effect<void>,
): NonNullable<AcpSessionRuntime.AcpSessionRuntimeOptions["transformStdout"]> {
  const inboundLabels = transcript.entries.flatMap((entry) =>
    entry.type === "emit_inbound" ? [entry.label] : [],
  );
  let inboundIndex = 0;
  const encoder = new TextEncoder();
  return (stdout) =>
    stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.mapEffect((line) => {
        const label = line.trim().length === 0 ? undefined : inboundLabels[inboundIndex++];
        return Effect.promise((signal) => replayGate.beforeEmit(label, signal)).pipe(
          Effect.as(encoder.encode(`${line}\n`)),
        );
      }),
      // The agent records a mismatch before it exits, and the client may stop reading at that exit.
      Stream.ensuring(failReplayGate),
    );
}

export function makeAcpReplayRuntime(input: {
  readonly transcript: AcpReplayTranscript;
  readonly statusPath: string;
  readonly scriptPath: string;
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly customModels?: AcpSessionRuntime.AcpSessionRuntimeOptions["customModels"];
  readonly cancelMeta?: AcpSessionRuntime.AcpSessionRuntimeOptions["cancelMeta"];
  readonly cancelBehavior?: AcpSessionRuntime.AcpSessionRuntimeOptions["cancelBehavior"];
  readonly initializeMeta?: AcpSessionRuntime.AcpSessionRuntimeOptions["initializeMeta"];
  readonly replayGate?: ProviderReplayGate;
}): (
  runtimeInput: AcpAdapterV2RuntimeInput,
) => Effect.Effect<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  SecureRandom.SecureRandom | Scope.Scope
> {
  // Transcripts exceed the kernel's 128 KiB per-environment-variable limit.
  const transcriptPath = `${input.statusPath}.transcript.json`;
  const { replayGate } = input;
  const failReplayGate = input.fileSystem.readFileString(input.statusPath).pipe(
    Effect.andThen((raw) =>
      Effect.sync(() => {
        const status = decodeReplayStatus(raw);
        if (status.failure === undefined) return;
        replayGate?.fail(
          new EffectAcpErrors.AcpTransportError({
            detail: `ACP replay failed for ${input.transcript.scenario}`,
            cause: status.failure,
          }),
        );
      }),
    ),
    // The completeness assertion reports an unreadable status.
    Effect.ignore,
  );
  return (runtimeInput) =>
    Effect.gen(function* () {
      yield* input.fileSystem
        .writeFileString(transcriptPath, encodeReplayTranscriptJson(input.transcript))
        .pipe(
          Effect.mapError(
            (cause) =>
              new EffectAcpErrors.AcpTransportError({
                detail: `Failed to write ACP replay transcript for ${input.transcript.scenario}`,
                cause,
              }),
          ),
        );
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          spawn: {
            command: process.execPath,
            args: [input.scriptPath],
            cwd: runtimeInput.cwd,
            env: {
              ...process.env,
              T3_ACP_REPLAY_TRANSCRIPT_PATH: transcriptPath,
              T3_ACP_REPLAY_STATUS_PATH: input.statusPath,
              T3_ACP_REPLAY_WORKSPACE: runtimeInput.cwd,
            },
          },
          authMethodId: "replay",
          ...(input.customModels === undefined ? {} : { customModels: input.customModels }),
          ...(input.cancelMeta === undefined ? {} : { cancelMeta: input.cancelMeta }),
          ...(input.cancelBehavior === undefined ? {} : { cancelBehavior: input.cancelBehavior }),
          ...(input.initializeMeta === undefined ? {} : { initializeMeta: input.initializeMeta }),
          ...(replayGate === undefined
            ? {}
            : {
                transformStdout: holdGatedReplayLines(input.transcript, replayGate, failReplayGate),
              }),
        }).pipe(
          Layer.provide(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
          ),
        ),
      );
      return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
    });
}

type OpenAcpTestSessionInput = Omit<
  ProviderAdapter.ProviderAdapterV2OpenSessionInput,
  "modelSelection" | "providerSessionId" | "runtimePolicy"
> &
  Partial<
    Pick<ProviderAdapter.ProviderAdapterV2OpenSessionInput, "modelSelection" | "providerSessionId">
  > &
  Partial<
    Pick<ProviderAdapter.ProviderAdapterV2RuntimePolicy, "cwd" | "runtimeMode" | "interactionMode">
  > & {
    readonly sessionScope?: Scope.Scope | undefined;
    readonly events?: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
  };

export const openAcpTestSession = Effect.fnUntraced(function* (
  adapter: Pick<ProviderAdapter.ProviderAdapterV2["Service"], "instanceId" | "openSession">,
  {
    threadId,
    providerSessionId = ProviderSessionId.make(`provider-session:${threadId}`),
    modelSelection = { instanceId: adapter.instanceId, model: "default" },
    cwd = process.cwd(),
    runtimeMode = "full-access",
    interactionMode = "default",
    sessionScope,
    events,
    ...openInput
  }: OpenAcpTestSessionInput,
) {
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    cwd,
    runtimeMode,
    interactionMode,
  });
  const opened = adapter.openSession({
    ...openInput,
    threadId,
    providerSessionId,
    modelSelection,
    runtimePolicy,
  });
  const runtime = yield* sessionScope === undefined
    ? opened
    : opened.pipe(Effect.provideService(Scope.Scope, sessionScope));
  if (events !== undefined) {
    yield* runtime.events.pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
  }
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  return { runtime, providerThread, modelSelection, runtimePolicy };
});

export function makeTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly instanceId: ProviderInstanceId;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly now: DateTime.Utc;
  readonly ordinal?: number;
  readonly modelSelection?: ModelSelection;
  readonly messageCreatedBy?: "user" | "agent";
  readonly messageCreationSource?: "web" | "mobile" | "mcp" | "provider" | "server";
  readonly messageText?: string;
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  const ordinal = input.ordinal ?? 1;
  const suffix = `${input.threadId}:${ordinal}`;
  const modelSelection =
    input.modelSelection ?? ({ instanceId: input.instanceId, model: "default" } as const);
  return {
    appThread: threadFixture({
      id: input.threadId,
      projectId: ProjectId.make(`project:${input.threadId}`),
      title: "ACP adapter test",
      providerInstanceId: input.instanceId,
      modelSelection,
      runtimeMode: "approval-required",
      activeProviderThreadId: input.providerThread.id,
      createdAt: input.now,
    }),
    threadId: input.threadId,
    runId: RunId.make(`run:${suffix}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt:${suffix}`),
    rootNodeId: NodeId.make(`node:${suffix}`),
    providerThread: input.providerThread,
    message: {
      createdBy: input.messageCreatedBy ?? "user",
      creationSource: input.messageCreationSource ?? "web",
      messageId: MessageId.make(`message:${suffix}`),
      text: input.messageText ?? "test prompt",
      attachments: [],
    },
    modelSelection,
    runtimePolicy: input.runtimePolicy,
  };
}

const layerHost = TestProviderHost.layer().pipe(Layer.provide(layerNodePlatform));

export const layerTest = Layer.mergeAll(
  DocumentText.layer.pipe(Layer.provide(layerNodePlatform)),
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
);

export const ACP_TEST_DRIVER = ProviderDriverKind.make("acp-test");

export const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export function makeMockRuntime(input: {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly mockAgentPath: string;
  readonly environment?:
    | Readonly<Record<string, string>>
    | ((runtimeOrdinal: number) => Readonly<Record<string, string>>);
  readonly protocolEvents?: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>;
  readonly cancelBehavior?: AcpSessionRuntime.AcpSessionRuntimeOptions["cancelBehavior"];
  // Also opts into replay-idle readiness, which runtimes leave off by default.
  readonly sessionLoadReplayIdleGap?: Duration.Input;
  readonly ownDescendantProcessGroups?: boolean;
  readonly ownDetachedProcessGroup?: boolean;
  readonly processGroupPlatform?: NodeJS.Platform;
  readonly processGroupTerminationGrace?: Duration.Input;
  readonly linuxCgroupController?: AcpSessionRuntime.AcpSessionRuntimeOptions["linuxCgroupController"];
  readonly posixProcessTreeController?: AcpSessionRuntime.AcpSessionRuntimeOptions["posixProcessTreeController"];
  readonly windowsProcessTreeTerminator?: AcpSessionRuntime.AcpSessionRuntimeOptions["windowsProcessTreeTerminator"];
  readonly wrapCancel?: (
    cancel: AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"];
  readonly wrapOutgoingResponse?: (
    onOutgoingResponse: NonNullable<AcpAdapterV2RuntimeInput["onOutgoingResponse"]>,
  ) => NonNullable<AcpAdapterV2RuntimeInput["onOutgoingResponse"]>;
  readonly wrapRuntime?: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    runtimeOrdinal: number,
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"];
}): AcpAdapterV2Flavor["makeRuntime"] {
  let runtimeOrdinal = 0;
  return (runtimeInput) =>
    Effect.gen(function* () {
      runtimeOrdinal += 1;
      const protocolEvents = input.protocolEvents;
      const protocolLogging =
        protocolEvents === undefined
          ? runtimeInput.protocolLogging
          : {
              ...runtimeInput.protocolLogging,
              logIncoming: true,
              logOutgoing: true,
              logger: (event: EffectAcpProtocol.AcpProtocolLogEvent) =>
                Queue.offer(protocolEvents, event).pipe(
                  Effect.andThen(runtimeInput.protocolLogging.logger?.(event) ?? Effect.void),
                  Effect.asVoid,
                ),
            };
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          ...(input.cancelBehavior === undefined ? {} : { cancelBehavior: input.cancelBehavior }),
          ...(input.sessionLoadReplayIdleGap === undefined
            ? {}
            : {
                sessionLoadReplayIdleGap: input.sessionLoadReplayIdleGap,
                sessionLoadReplayIdleReadiness: true,
              }),
          ...(input.ownDetachedProcessGroup === undefined
            ? {}
            : { ownDetachedProcessGroup: input.ownDetachedProcessGroup }),
          ...(input.ownDescendantProcessGroups === undefined
            ? {}
            : { ownDescendantProcessGroups: input.ownDescendantProcessGroups }),
          ...(input.ownDetachedProcessGroup === true
            ? { processGroupPlatform: input.processGroupPlatform ?? "linux" }
            : {}),
          ...(input.processGroupTerminationGrace === undefined
            ? {}
            : { processGroupTerminationGrace: input.processGroupTerminationGrace }),
          ...(input.linuxCgroupController === undefined
            ? {}
            : { linuxCgroupController: input.linuxCgroupController }),
          ...(input.posixProcessTreeController === undefined
            ? {}
            : { posixProcessTreeController: input.posixProcessTreeController }),
          ...(input.windowsProcessTreeTerminator === undefined
            ? {}
            : { windowsProcessTreeTerminator: input.windowsProcessTreeTerminator }),
          protocolLogging,
          spawn: {
            command: process.execPath,
            args: [input.mockAgentPath],
            cwd: runtimeInput.cwd,
            env: {
              ...toMockAgentEnv({ sessionLifecycle: true }),
              NODE_COMPILE_CACHE: yield* bundledAgentCompileCache,
              ...(typeof input.environment === "function"
                ? input.environment(runtimeOrdinal)
                : input.environment),
            },
          },
          authMethodId: "test",
          ...(input.wrapOutgoingResponse === undefined ||
          runtimeInput.onOutgoingResponse === undefined
            ? {}
            : {
                onOutgoingResponse: input.wrapOutgoingResponse(runtimeInput.onOutgoingResponse),
              }),
        }).pipe(
          Layer.provide(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
          ),
        ),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
      const wrapped = {
        ...runtime,
        ...(input.wrapCancel === undefined ? {} : { cancel: input.wrapCancel(runtime.cancel) }),
      };
      return input.wrapRuntime?.(wrapped, runtimeOrdinal) ?? wrapped;
    });
}

const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

export const makePromptInactivityHarness = Effect.fnUntraced(function* (input: {
  readonly environment: (runtimeOrdinal: number) => Readonly<Record<string, string>>;
  readonly runtimeMode?: "full-access" | "approval-required";
  readonly watchPromptOutcome?: AcpAdapterV2Flavor["watchPromptOutcome"];
  readonly wrapPrompt?: (
    prompt: AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"];
  readonly cancelled?: Deferred.Deferred<void>;
  readonly sessionScope?: Scope.Scope;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const natives: Array<AcpSessionRuntime.AcpSessionRuntime["Service"]> = [];
  const instanceId = ProviderInstanceId.make("acp-prompt-inactivity");
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      promptInactivityTimeout: "15 minutes",
      ...(input.watchPromptOutcome === undefined
        ? {}
        : { watchPromptOutcome: input.watchPromptOutcome }),
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath: yield* bundledMockAgentPath,
        environment: input.environment,
        wrapRuntime: (runtime) => {
          natives.push(runtime);
          return {
            ...runtime,
            prompt: input.wrapPrompt?.(runtime.prompt) ?? runtime.prompt,
            cancel:
              input.cancelled === undefined
                ? runtime.cancel
                : Deferred.succeed(input.cancelled, undefined).pipe(Effect.andThen(runtime.cancel)),
          };
        },
      }),
    },
    selfInvocation: yield* resolveSelfInvocation(),
  });
  const threadId = ThreadId.make("thread-acp-prompt-inactivity");
  const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-inactivity"),
    runtimeMode: input.runtimeMode ?? "full-access",
    sessionScope: input.sessionScope,
  });
  const startTurn = (ordinal: number) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
        ),
      ),
    );
  return {
    runtime,
    natives,
    providerThread,
    startTurn,
    /** A turn still running makes the next start fail, without waiting on time. */
    nextTurnRejected: (ordinal: number) =>
      startTurn(ordinal).pipe(
        Effect.flip,
        Effect.map(
          (error) =>
            isProviderAdapterProtocolError(error.cause) &&
            error.cause.reason === "previous_turn_active",
        ),
        Effect.catchCause(() => Effect.succeed(false)),
      ),
    emitUpdate: (notification: EffectAcpSchema.SessionNotification) =>
      natives.at(-1)!.request("_test/emit-update", notification),
    terminals: (count: number) =>
      runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.take(count),
        Stream.runCollect,
        Effect.map((events) =>
          Array.from(events, (event) => {
            if (event.type !== "turn.terminal") throw new Error("Expected a turn terminal");
            return event;
          }),
        ),
      ),
  };
});

export function rawProtocolMethod(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): string | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      const method = (decoded as { readonly method?: unknown }).method;
      if (typeof method === "string") return method;
    }
  }
  return undefined;
}

export function rawProtocolRequest(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): { readonly method?: unknown; readonly params?: unknown } | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      return decoded;
    }
  }
  return undefined;
}

export function rawProtocolRequestParam(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
  key: string,
): unknown {
  const params = rawProtocolRequest(event)?.params;
  return typeof params === "object" && params !== null ? Reflect.get(params, key) : undefined;
}

export function rawProtocolPromptTextBlocks(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): Array<{ type: "text"; text: string }> {
  const prompt = rawProtocolRequestParam(event, "prompt");
  if (!Array.isArray(prompt)) return [];
  return prompt.flatMap((block) =>
    typeof block === "object" &&
    block !== null &&
    Reflect.get(block, "type") === "text" &&
    typeof Reflect.get(block, "text") === "string"
      ? [{ type: "text" as const, text: Reflect.get(block, "text") as string }]
      : [],
  );
}

export const pollProtocolMethods = (events: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>) =>
  Effect.gen(function* () {
    const methods: string[] = [];
    let polled = 0;
    let event = yield* Queue.poll(events);
    while (Option.isSome(event) && polled < 256) {
      polled += 1;
      const method = rawProtocolMethod(event.value);
      if (method !== undefined) methods.push(method);
      event = yield* Queue.poll(events);
    }
    return methods;
  });

export const makeInstructionCompactionHarness = Effect.fnUntraced(function* (
  environment: Readonly<Record<string, string>>,
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const selfInvocation = yield* resolveSelfInvocation();
  const mockAgentPath = yield* bundledMockAgentPath;
  const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
  const instanceId = ProviderInstanceId.make("acp-test-instruction-compaction");
  const threadId = ThreadId.make("thread-acp-instruction-compaction");
  yield* (yield* McpProviderSessions.McpProviderSessions).set({
    environmentId: EnvironmentId.make("environment-acp-instruction-compaction"),
    threadId,
    providerSessionId: "mcp-session-acp-instruction-compaction",
    providerInstanceId: instanceId,
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader: "Bearer instruction-compaction-token",
    browserToolsAvailable: true,
  });
  type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
  let sessionUpdate: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
  let duringNextPreparation: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
  let nextPromptStopReason: "cancelled" | "refusal" | "error" | undefined;
  let duringNextPrompt: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
  let native: Runtime | undefined;
  let exitsAfterCancelling = false;
  const prepare = Effect.suspend(() => {
    const during = duringNextPreparation;
    duringNextPreparation = Effect.void;
    return during.pipe(Effect.orDie);
  });
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      supportsCompaction: true,
      buildAttachmentPrompt: () => prepare.pipe(Effect.as([])),
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment,
        wrapRuntime: (runtime) => ({
          ...runtime,
          // The captured handlers deliver frames between turns, while no prompt is in flight.
          handleSessionUpdate: (next) =>
            Effect.sync(() => {
              sessionUpdate = next;
              native = runtime;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
          // Make compaction during prompt completion deterministic at the adapter boundary.
          prompt: (payload, options) =>
            runtime.prompt(payload, options).pipe(
              Effect.tap(() => runtime.drainEvents),
              Effect.tap(() => {
                const during = duringNextPrompt;
                duringNextPrompt = Effect.void;
                return during;
              }),
              // Grok's local cancel reports `cancelled` even when the agent never saw the prompt.
              Effect.map((result) => {
                if (nextPromptStopReason === undefined) return result;
                const stopReason = nextPromptStopReason;
                nextPromptStopReason = undefined;
                return { ...result, stopReason };
              }),
            ),
        }),
      }),
    },
    selfInvocation,
    testHooks: {
      onDeferredFinalizeScheduled: (delay) =>
        (exitsAfterCancelling ? native!.notify("_test/exit", {}) : TestClock.adjust(delay)).pipe(
          Effect.orDie,
          Effect.forkDetach,
          Effect.asVoid,
        ),
    },
  });
  const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-instruction-compaction"),
  });
  const now = yield* DateTime.now;
  let ordinal = 0;
  const sessionId = "mock-session-1";
  let lastTurnEvents: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> = [];
  return {
    lastTurnEvents: () => lastTurnEvents,
    /** The agent process ends right after it answers its next prompt `cancelled`. */
    exitAfterNextCancel: Effect.sync(() => {
      nextPromptStopReason = "cancelled";
      exitsAfterCancelling = true;
    }),
    runTurn: Effect.fnUntraced(function* (messageText: string, expectedStatus = "completed") {
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: ++ordinal,
          messageText,
        }),
      );
      lastTurnEvents = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const terminal = lastTurnEvents.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" ? terminal.status : undefined,
        expectedStatus,
      );
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
          return rawProtocolPromptTextBlocks(event);
        }
      }
    }),
    idleSessionUpdate: Effect.fnUntraced(function* (update: EffectAcpSchema.SessionUpdate) {
      assert.isDefined(sessionUpdate);
      yield* sessionUpdate({ sessionId, update });
    }),
    reportNextPromptStopped: (stopReason: "cancelled" | "refusal" | "error") =>
      Effect.sync(() => {
        nextPromptStopReason = stopReason;
      }),
    sessionUpdateDuringNextPrompt: (update: EffectAcpSchema.SessionUpdate) =>
      Effect.sync(() => {
        duringNextPrompt = Effect.suspend(() => {
          assert.isDefined(sessionUpdate);
          return sessionUpdate({ sessionId, update });
        });
      }),
    sessionUpdateDuringNextPreparation: (update: EffectAcpSchema.SessionUpdate) =>
      Effect.sync(() => {
        duringNextPreparation = Effect.suspend(() => {
          assert.isDefined(sessionUpdate);
          return sessionUpdate({ sessionId, update });
        });
      }),
  };
});

export function assertReinjectedInstructions(
  blocks: Array<{ type: "text"; text: string }>,
  request: string,
) {
  const text = blocks[0]?.text ?? "";
  assert.include(text, "Hobotnica interaction mode: Default");
  assert.include(text, "## Hobotnica browser");
  assert.include(text, "Hobotnica orchestration");
  assert.include(text, `<user_request>\n${request}\n</user_request>`);
  assert.include(blocks[1]?.text ?? "", "<runtime_info>");
}

export const makeAdvertisedCompactionHarness = Effect.fnUntraced(function* (
  environment: Readonly<Record<string, string>>,
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const selfInvocation = yield* resolveSelfInvocation();
  const mockAgentPath = yield* bundledMockAgentPath;
  const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
  // Resolves after the adapter records what the agent advertised, so the refusal is deterministic.
  const commandsPublished = yield* Deferred.make<void>();
  const instanceId = ProviderInstanceId.make("acp-test-advertised-compaction");
  const threadId = ThreadId.make("thread-acp-advertised-compaction");
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      compactViaAdvertisedCommand: true,
      onAvailableCommandsUpdate: () => Deferred.succeed(commandsPublished, undefined),
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment,
      }),
    },
    selfInvocation,
  });
  const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-advertised-compaction"),
  });
  yield* Deferred.await(commandsPublished);
  const now = yield* DateTime.now;
  let ordinal = 0;
  const nextPromptTexts = () =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
          return rawProtocolPromptTextBlocks(event);
        }
      }
    });
  return {
    runtime,
    compact: (otherSession = false) =>
      Effect.gen(function* () {
        const compactThread = runtime.compactThread;
        assert.isDefined(compactThread, "compactThread must be wired for compactCommand");
        return yield* Effect.exit(
          compactThread!(
            makeTurnInput({
              threadId,
              providerThread: otherSession
                ? {
                    ...providerThread,
                    nativeThreadRef: {
                      driver: ACP_TEST_DRIVER,
                      nativeId: "other-session",
                      strength: "strong",
                    },
                  }
                : { ...providerThread, contextUsage: { usedTokens: 1234 } },
              instanceId,
              runtimePolicy,
              now,
              ordinal: ++ordinal,
              messageText: "Compact the conversation.",
            }),
          ),
        );
      }),
    nextPromptTexts,
  };
});

export const runFormElicitation = (input: {
  readonly name: string;
  readonly requestedSchema: unknown;
  readonly answer: (
    questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  ) => ProviderUserInputAnswers | undefined;
}) =>
  Effect.gen(function* () {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const mockAgentPath = yield* bundledMockAgentPath;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-acp-form-elicitation-",
    });
    const responseLog = path.join(directory, "responses.jsonl");
    const instanceId = ProviderInstanceId.make(`acp-test-form-${input.name}`);
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        makeRuntime: makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          environment: toMockAgentEnv({
            emitElicitation: true,
            elicitationSchema: input.requestedSchema,
            elicitationResponseLogPath: responseLog,
          }),
        }),
      },
      selfInvocation: yield* resolveSelfInvocation(),
    });
    const threadId = ThreadId.make(`thread-acp-form-${input.name}`);
    const { runtime, providerThread, runtimePolicy } = yield* openAcpTestSession(adapter, {
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-acp-form-${input.name}`),
      runtimeMode: "approval-required",
    });
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
      }),
    );
    const first = Option.getOrThrow(
      yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn.terminal" ||
            (event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"),
        ),
        Stream.runHead,
      ),
    );
    let questions: ReadonlyArray<OrchestrationV2UserInputQuestion> | undefined;
    if (first.type === "turn_item.updated" && first.turnItem.type === "user_input_request") {
      questions = first.turnItem.questions;
      const answers = input.answer(questions);
      yield* runtime.respondToRuntimeRequest({
        requestId: first.turnItem.requestId,
        ...(answers === undefined ? {} : { answers }),
      });
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
    }
    const responses = (yield* fileSystem.readFileString(responseLog))
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => Option.getOrThrow(decodeUnknownJson(line)));
    assert.lengthOf(responses, 1);
    return { questions, response: responses[0] };
  });

/** Submits like the web and mobile clients: an option's `value`, else its label. */
export const optionValues = (question: OrchestrationV2UserInputQuestion | undefined) =>
  question?.options.map((option) => option.value ?? option.label);
