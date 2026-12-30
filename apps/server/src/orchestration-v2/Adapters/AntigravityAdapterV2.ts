import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationV2ProviderCapabilities,
  type ProviderSetupError,
  type ServerProviderModel,
} from "@hobotnica/contracts";
import type { SelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";

import type { AntigravityAuth } from "../../provider/AntigravityAuth.ts";
import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import {
  ANTIGRAVITY_NATIVE_TOOL_INSTRUCTIONS,
  antigravityAppendsSystemPrompt,
  antigravityPermissionDisposition,
  antigravityPermissionMode,
  antigravityRuntimeModeForSessionMode,
  antigravitySessionMode,
  antigravitySteersWithPrompt,
  antigravitySubagentModelCatalog,
  applyAntigravityAcpModelSelection,
  buildAntigravityPrompt,
  type AntigravityAcpRuntimeInput,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravityRequestedSubagentModel,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  readAntigravityChildrenAtWork,
  readAntigravityPendingReply,
  readAntigravitySubagentTranscript,
} from "../../provider/acp/AntigravityChildWork.ts";
import { readAntigravityClientTextFile } from "../../provider/acp/AntigravityClientFiles.ts";
import { antigravitySessionBelongsToOtherWorkspace } from "../../provider/acp/AntigravitySessionFiles.ts";
import { watchAntigravityPromptOutcome } from "../../provider/acp/AntigravityTurnOutcome.ts";
import {
  antigravityApprovalOptions,
  antigravityChildToolSessionId,
  isAntigravityForwardedChildToolUpdate,
  antigravitySwarmAddChildSessionId,
  antigravitySwarmAddModel,
  antigravityToolOutlivesPrompt,
  antigravityCommandOutlivesPrompt,
  antigravitySubagentOutput,
  classifyAntigravitySubagentToolCall,
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  makeAntigravityReadRepair,
  makeAntigravityUpdateStepsPlans,
  makeAntigravityUserInputResponse,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@hobotnica/provider-acp/server/adapter";

const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");
const ANTIGRAVITY_DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS = 32;

const AntigravityClientFileExtraRoots = Context.Reference<ReadonlyArray<string>>(
  "hobotnica/orchestration-v2/Adapters/AntigravityAdapterV2/ClientFileExtraRoots",
  { defaultValue: () => [] },
);

const AntigravitySteering = Context.Reference<boolean>(
  "hobotnica/orchestration-v2/Adapters/AntigravityAdapterV2/Steering",
  { defaultValue: () => false },
);

const AntigravityProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

/** Thread variables reach the driver here; `makeAntigravityAcpRuntime` never reads them. */
export type AntigravityAdapterV2RuntimeInput = Omit<
  AntigravityAcpRuntimeInput,
  "spawn" | "childProcessSpawner"
> & { readonly processEnvironment?: NodeJS.ProcessEnv };

export interface AntigravityAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly selfInvocation: SelfInvocation;
  readonly makeRuntime: (
    input: AntigravityAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  readonly withProcess: AntigravityAuth["withProcess"];
  readonly defaultModel: Effect.Effect<string | undefined>;
  /** The provider's models, whose thinking levels label what native subagents ran on. */
  readonly models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionStarted?: (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd: string,
    session?: { readonly resumed: boolean },
  ) => Effect.Effect<void>;
  readonly onSessionEvent?: AcpAdapterV2Flavor["onSessionEvent"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  /** The agent's GEMINI_HOME. Its session logs show turns that ended on an upstream error. */
  readonly profileDirectory?: string;
  readonly maxConcurrentDelegatedSessions?: number;
}

/**
 * Native subagent tools report no child session ids, so children stay read-only.
 * Only permission prompts carry the launch; NativeChildWorkQuery matches their ids by this text.
 */
const extractAntigravitySubagentUpdate: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (
  toolCall,
) => {
  if (classifyAntigravitySubagentToolCall(toolCall) !== "subagent") {
    return undefined;
  }
  const status =
    toolCall.status === "failed" ? "failed" : toolCall.status === "pending" ? "pending" : "running";
  const launches = antigravitySubagentLaunches(toolCall.data.rawInput);
  const launch = launches === undefined ? undefined : describeAntigravitySubagentLaunches(launches);
  return {
    nativeTaskId: toolCall.toolCallId,
    prompt:
      launch?.prompt ??
      antigravitySubagentOutput(toolCall) ??
      toolCall.detail ??
      toolCall.title ??
      ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    title: launch?.title ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    model:
      antigravitySwarmAddModel(toolCall) ??
      antigravityRequestedSubagentModel(toolCall.data.rawInput),
    status,
    childSessionId: antigravitySwarmAddChildSessionId(toolCall),
    result: status === "failed" ? (antigravitySubagentOutput(toolCall) ?? null) : null,
  };
};

interface AntigravityFlavorServices {
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly sessionExtraRoots?: Map<string, ReadonlyArray<string>>;
}

export function makeAntigravityAcpAdapterFlavor(
  options: AntigravityAdapterV2Options & AntigravityFlavorServices,
): AcpAdapterV2Flavor {
  const { profileDirectory } = options;
  const readRepairsBySessionId = new Map<string, ReturnType<typeof makeAntigravityReadRepair>>();
  const extraRootsBySessionId =
    options.sessionExtraRoots ?? new Map<string, ReadonlyArray<string>>();
  const antigravityClientFileRoots = (cwd: string | null, extraRoots: ReadonlyArray<string> = []) =>
    Array.from(
      new Set([...(cwd === null ? [] : [cwd]), ...extraRoots, options.host.paths.attachmentsDir]),
    );
  const makeRuntime = Effect.fn("AntigravityAdapterV2.makeRuntime")(
    function* (input: AcpAdapterV2RuntimeInput) {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const runtime = yield* options
        .withProcess(
          Scope.close(scope, Exit.void),
          options.makeRuntime({
            ...input,
            clientFileReads: true,
            sessionSystemPromptAppend: ANTIGRAVITY_NATIVE_TOOL_INSTRUCTIONS,
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, scope));
      // A failed initial activation may be retried on the replacement runtime.
      const checkWorkspace = Effect.fn("AntigravityAdapterV2.checkWorkspace")(function* (
        sessionId: string,
        method: "session/load" | "session/resume",
      ) {
        if (profileDirectory === undefined) return;
        const mismatch = yield* antigravitySessionBelongsToOtherWorkspace({
          profileDirectory,
          sessionId,
          cwd: input.cwd,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, options.fileSystem),
          Effect.provideService(Path.Path, options.path),
        );
        if (mismatch) {
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            method,
            errorMessage: "The Antigravity session belongs to another workspace.",
          });
        }
      });
      // Repair keeps state across updates, so each runtime must have one session-update handler.
      const reads = makeAntigravityReadRepair();
      const plans = makeAntigravityUpdateStepsPlans();
      const initialExtraRoots = input.extraRoots ?? input.runtimePolicy.workspace?.extraRoots ?? [];
      let boundSessionId: string | undefined;
      const bindSessionId = (sessionId: string) => {
        if (
          boundSessionId !== undefined &&
          boundSessionId !== sessionId &&
          readRepairsBySessionId.get(boundSessionId) === reads
        ) {
          readRepairsBySessionId.delete(boundSessionId);
          extraRootsBySessionId.delete(boundSessionId);
        }
        boundSessionId = sessionId;
        readRepairsBySessionId.set(sessionId, reads);
      };
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          if (
            boundSessionId !== undefined &&
            readRepairsBySessionId.get(boundSessionId) === reads
          ) {
            readRepairsBySessionId.delete(boundSessionId);
            extraRootsBySessionId.delete(boundSessionId);
          }
        }),
      );
      const currentExtraRoots = () =>
        (boundSessionId === undefined ? undefined : extraRootsBySessionId.get(boundSessionId)) ??
        initialExtraRoots;
      // Served reads are reported from the read handler, so they take turns with agent updates.
      const updates = yield* Semaphore.make(1);
      let projectUpdate: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;
      return {
        ...runtime,
        handleReadTextFile: (handler) =>
          runtime.handleReadTextFile((request, context) =>
            handler(request, context).pipe(
              Effect.provideService(AntigravityClientFileExtraRoots, currentExtraRoots()),
              Effect.onExit((exit) => {
                const served = reads.attempted(request.path, Exit.isSuccess(exit));
                if (
                  served === undefined ||
                  projectUpdate === undefined ||
                  antigravityChildToolSessionId(served.toolCallId, served.sessionId) !== undefined
                )
                  return Effect.void;
                return updates
                  .withPermit(
                    projectUpdate({
                      sessionId: served.sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: served.toolCallId,
                        status: "completed",
                      },
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            ),
          ),
        handleSessionUpdate: (handler) => {
          projectUpdate = handler;
          return runtime.handleSessionUpdate((notification) => {
            // Pair child reads with fs/read_text_file before filtering the parent stream.
            const repaired = reads.repair(notification);
            if (isAntigravityForwardedChildToolUpdate(repaired)) return Effect.void;
            const update = plans(repaired);
            return update === undefined ? Effect.void : updates.withPermit(handler(update));
          });
        },
        loadSession: (sessionId, activation) =>
          checkWorkspace(sessionId, "session/load").pipe(
            Effect.andThen(() => runtime.loadSession(sessionId, activation)),
            Effect.tap(() => Effect.sync(() => bindSessionId(sessionId))),
          ),
        resumeSession: (sessionId, activation) =>
          checkWorkspace(sessionId, "session/resume").pipe(
            Effect.andThen(() => runtime.resumeSession(sessionId, activation)),
            Effect.tap(() => Effect.sync(() => bindSessionId(sessionId))),
          ),
        start: Effect.fn("AntigravityAdapterV2.start")(
          function* () {
            if (input.resumeSessionId !== undefined) {
              yield* checkWorkspace(input.resumeSessionId, "session/resume");
            }
            return yield* runtime.start();
          },
          Effect.tap((started) =>
            Effect.sync(() => bindSessionId(started.sessionId)).pipe(
              Effect.andThen(
                options.onSessionStarted?.(started, input.cwd, {
                  resumed:
                    input.resumeSessionId !== undefined &&
                    started.sessionId === input.resumeSessionId,
                }) ?? Effect.void,
              ),
            ),
          ),
        ),
      } satisfies typeof runtime;
    },
    Effect.provideService(SecureRandom.SecureRandom, options.random),
    Effect.mapError((cause): EffectAcpErrors.AcpError =>
      cause._tag === "ProviderSetupError"
        ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
        : cause,
    ),
  );

  return {
    driver: ANTIGRAVITY_PROVIDER,
    runtimeHarness: "Antigravity",
    capabilities: AntigravityProviderCapabilitiesV2,
    supportsNativeGoals: options.supportsNativeGoals ?? Effect.succeed(false),
    // Agents that advertise HTTP MCP skip the stdio bridge process; others keep stdio.
    mcpOverHttp: true,
    sessionInstructions: {
      text: ANTIGRAVITY_NATIVE_TOOL_INSTRUCTIONS,
      appendsSystemPrompt: antigravityAppendsSystemPrompt,
    },
    makeRuntime,
    buildAttachmentPrompt: ({ text, attachments, resolveAttachmentPath, promptCapabilities }) =>
      buildAntigravityPrompt({
        input: text,
        attachments,
        resolveAttachmentPath,
        promptCapabilities,
      }).pipe(
        Effect.map((blocks) => (text.trim() ? blocks.slice(1) : blocks)),
        Effect.provideService(FileSystem.FileSystem, options.fileSystem),
        Effect.provideService(Path.Path, options.path),
      ),
    // Loading history replays tool calls; resume avoids replay.
    preferResumeSession: true,
    subagentsIdleOnTurnCompletion: true,
    // A finished background command or timer wakes the agent with no prompt open: it streams a
    // reply and asks for permissions, and no prompt response ever ends that reply.
    enablePostSettleContinuation: true,
    backgroundTasksEndWithProcess: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    replyEndsWithUsageUpdate: true,
    toolOutlivesPrompt: antigravityToolOutlivesPrompt,
    // agy sometimes loses the terminal update or wake for a background command, which would
    // hold the turn in Working forever. 30 minutes still leaves long commands room.
    postSettleCommandHold: {
      timeout: "30 minutes",
      isCommand: antigravityCommandOutlivesPrompt,
    },
    // session/cancel ends the agent's running commands, so only Stop sends it once the prompt
    // has ended. A message sent while a command runs leaves the command alone.
    preserveRuntimeOnSettledInterrupt: true,
    // `agy acp` reads a prompt sent mid-turn as a steer; cancel-and-restart killed its subagents.
    steersWithPrompt: antigravitySteersWithPrompt,
    ...(options.onSessionEvent === undefined ? {} : { onSessionEvent: options.onSessionEvent }),
    applyModelSelection: Effect.fn("AntigravityAdapterV2.applyModelSelection")(function* ({
      runtime,
      modelSelection,
    }) {
      const defaultModel = yield* options.defaultModel;
      return yield* applyAntigravityAcpModelSelection({
        runtime,
        model:
          modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : modelSelection.model,
        defaultModel,
        mapError: (cause) => cause,
      });
    }),
    sessionModeForPolicy: (policy) => antigravityPermissionMode(policy.runtimeMode),
    nativeSessionMode: antigravitySessionMode,
    runtimeModeForSessionMode: antigravityRuntimeModeForSessionMode,
    clientFileSystem: {
      readTextFile: (request, cwd) =>
        Effect.flatMap(AntigravityClientFileExtraRoots, (extraRoots) =>
          readAntigravityClientTextFile({
            fileSystem: options.fileSystem,
            path: options.path,
            allowedRoots: antigravityClientFileRoots(cwd, extraRoots),
            request,
          }),
        ),
    },
    permissionDisposition: antigravityPermissionDisposition,
    approvalOptions: antigravityApprovalOptions,
    extractPermissionQuestion: (request) => {
      const question = extractAntigravityUserInputQuestion(request);
      if (question === undefined) return undefined;
      return {
        question,
        respond: (answers) => makeAntigravityUserInputResponse(request, answers),
      };
    },
    extractElicitationForm: extractAntigravityElicitationForm,
    normalizeToolCall: normalizeAntigravityToolCall,
    extractSubagentUpdate: extractAntigravitySubagentUpdate,
    supportsImagePrompts: true,
    compactViaAdvertisedCommand: true,
    requiresSignIn: isAntigravitySignInRequiredError,
    checksVersionAtHandshake: true,
    // Antigravity can leave a prompt open without updates; long tools and approvals pause this.
    promptInactivityTimeout: "15 minutes",
    reportsPerTurnPromptUsage: true,
    geminiPromptUsage: true,
    watchPromptOutcome: Effect.fn("AntigravityAdapterV2.watchPromptOutcome")(
      function* (sessionId, turnStart) {
        const steering = yield* AntigravitySteering;
        // Reset read-repair credit only when a new logical turn starts, never on mid-turn steers.
        if (turnStart === undefined && !steering) {
          readRepairsBySessionId.get(sessionId)?.reset();
        }
        if (profileDirectory === undefined) {
          return () => Effect.undefined;
        }
        return yield* watchAntigravityPromptOutcome(profileDirectory, sessionId, turnStart);
      },
    ),
    ...(profileDirectory === undefined
      ? {}
      : {
          subagentsOutlivingPrompt: ({ sessionId, nativeTaskIds }) =>
            readAntigravityChildrenAtWork({
              profileDirectory,
              rootSessionId: sessionId,
              toolCallIds: nativeTaskIds,
            }),
          readSubagentTranscript: Effect.fn("AntigravityAdapterV2.readSubagentTranscript")(
            function* ({
              sessionId,
              nativeTaskId,
              childSessionId,
              launch,
              siblings,
              finalize,
              configOptions,
              executedModels,
            }) {
              const models = options.models === undefined ? [] : yield* options.models;
              return yield* readAntigravitySubagentTranscript({
                profileDirectory,
                rootSessionId: sessionId,
                nativeTaskId,
                childSessionId,
                launch,
                siblings,
                finalize,
                catalog: antigravitySubagentModelCatalog(configOptions, models),
                executedModels,
              });
            },
          ),
          hasPendingReply: (sessionId: string) =>
            readAntigravityPendingReply({
              profileDirectory,
              sessionId,
            }),
        }),
  };
}

export const makeAntigravityAdapterV2 = Effect.fn("makeAntigravityAdapterV2")(function* (
  options: AntigravityAdapterV2Options,
) {
  const sessionExtraRoots = new Map<string, ReadonlyArray<string>>();
  const services: AntigravityFlavorServices = {
    random: yield* SecureRandom.SecureRandom,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    host: yield* ProviderHost.ProviderHost,
    sessionExtraRoots,
  };
  const adapter = yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeAntigravityAcpAdapterFlavor({ ...options, ...services }),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
  return ProviderAdapter.ProviderAdapterV2.of({
    ...adapter,
    openSession: Effect.fn("AntigravityAdapterV2.openSession")(function* (openInput) {
      const session = yield* adapter.openSession(openInput);
      return {
        ...session,
        startTurn: (turnInput) => {
          const nativeSessionId = turnInput.providerThread.nativeThreadRef?.nativeId;
          if (nativeSessionId != null) {
            sessionExtraRoots.set(
              nativeSessionId,
              turnInput.runtimePolicy.workspace?.extraRoots ?? [],
            );
          }
          return session.startTurn(turnInput);
        },
        ...(session.steerTurn === undefined
          ? {}
          : {
              steerTurn: (steerInput) =>
                session.steerTurn!(steerInput).pipe(
                  Effect.provideService(AntigravitySteering, true),
                ),
            }),
      };
    }),
    maxConcurrentDelegatedSessions:
      options.maxConcurrentDelegatedSessions ??
      ANTIGRAVITY_DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS,
  });
});
