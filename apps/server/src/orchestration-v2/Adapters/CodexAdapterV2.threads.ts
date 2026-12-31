import {
  providerSessionRecord,
  providerThreadRecord,
} from "@hobotnica/provider-core/server/adapterSession";
import type {
  ServerProviderModel,
  ThreadId,
  ModelSelection,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  ProviderInstanceId,
} from "@hobotnica/contracts";
import { getModelSelectionStringOptionValue, modelSelectionsEqual } from "@hobotnica/shared/model";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import {
  CODEX_DRIVER_KIND as CODEX_PROVIDER,
  CodexProviderCapabilitiesV2,
} from "./codexIdentity.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type * as CodexSchema from "effect-codex-app-server/schema";
import { codexDefaultReasoningEffortOverride } from "../../provider/CodexProvider.ts";
import { codexThreadRuntimeParams } from "./codexTurnStart.ts";
import { codexStdioMcpServerNames } from "./CodexAdapterV2.protocol.ts";
import { getCodexServiceTierOptionValue } from "../../codexModelOptions.ts";
import type { CodexAppServerUnresponsiveError } from "./CodexAdapterV2.failures.ts";
import type { CodexThreadOps, CodexThreadsContext } from "./CodexAdapterV2.types.ts";

type ThreadOps = CodexThreadOps<CodexAppServerUnresponsiveError>;

// An omitted effort falls back to config.toml, which can name a value the model rejects.
export function withCodexCatalogEffort(
  models: ReadonlyArray<ServerProviderModel>,
  selection: ModelSelection,
): ModelSelection {
  if (getModelSelectionStringOptionValue(selection, "reasoningEffort") !== undefined)
    return selection;
  const descriptor = models
    .find((model) => model.slug === selection.model)
    ?.capabilities?.optionDescriptors?.find((option) => option.id === "reasoningEffort");
  const value =
    (descriptor?.type === "select" ? descriptor.currentValue : undefined) ??
    codexDefaultReasoningEffortOverride(selection.model);
  return value === undefined
    ? selection
    : {
        ...selection,
        options: [...(selection.options ?? []), { id: "reasoningEffort", value }],
      };
}

export function codexThreadLoadParams(
  input: Omit<Parameters<typeof codexThreadRuntimeParams>[0], "modelSelection"> & {
    readonly modelSelection?: ModelSelection;
    readonly models: ReadonlyArray<ServerProviderModel>;
    readonly config: CodexSchema.V2ConfigReadResponse__Config | undefined;
    readonly backgroundCompaction: boolean;
    readonly supportsCompactionThreshold: boolean;
  },
): ReturnType<typeof codexThreadRuntimeParams> {
  const params = codexThreadRuntimeParams({
    ...input,
    stdioMcpServers: codexStdioMcpServerNames(input.config?.mcp_servers),
  });
  const effort =
    input.modelSelection === undefined
      ? undefined
      : getModelSelectionStringOptionValue(
          withCodexCatalogEffort(input.models, input.modelSelection),
          "reasoningEffort",
        );
  // A custom blocking token limit can be below the requested 85% threshold.
  const late =
    input.supportsCompactionThreshold &&
    input.config !== undefined &&
    input.config.model_auto_compact_token_limit == null;
  return {
    ...params,
    config: {
      ...params.config,
      ...(effort === undefined ? {} : { model_reasoning_effort: effort }),
      ...(input.backgroundCompaction
        ? {
            "features.async_compaction": late
              ? { enabled: true, model_async_compact_threshold_percent: 85 }
              : true,
            suppress_unstable_features_warning: true,
          }
        : {}),
    },
  };
}

export function normalizeCodexThreadLoadModelSelection(selection: ModelSelection): ModelSelection {
  // Later effort changes go on turn/start. A fresh native load also needs its initial effort.
  const { options, ...rest } = selection;
  const loadOptions = options?.filter((option) => option.id !== "reasoningEffort");
  return { ...rest, ...(loadOptions?.length ? { options: loadOptions } : {}) };
}

// Reasoning-effort changes preserve the tokenizer and context window; other changes need fresh telemetry.
export function canReuseCodexContextUsage(previous: ModelSelection, next: ModelSelection): boolean {
  return modelSelectionsEqual(
    {
      ...previous,
      options: (previous.options ?? []).filter((option) => option.id !== "reasoningEffort"),
    },
    { ...next, options: (next.options ?? []).filter((option) => option.id !== "reasoningEffort") },
  );
}

export function codexTimestamp(seconds: number | null | undefined): DateTime.Utc {
  return seconds === null || seconds === undefined
    ? DateTime.nowUnsafe()
    : DateTime.makeUnsafe(seconds * 1000);
}

export function codexCyberAccess(
  models: ReadonlyArray<ServerProviderModel>,
  model: string,
): { readonly defaultProgram: string | undefined } | undefined {
  const descriptor = models
    .find((candidate) => candidate.slug === model)
    ?.capabilities?.optionDescriptors?.find((candidate) => candidate.id === "cyberAccessProgram");
  return descriptor?.type === "select" ? { defaultProgram: descriptor.currentValue } : undefined;
}

export function providerSession(input: {
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly cwd: string;
  readonly model: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderSession {
  return providerSessionRecord({
    ...input,
    driver: CODEX_PROVIDER,
    capabilities: CodexProviderCapabilitiesV2,
    cwd: input.cwd,
  });
}

export function providerThreadFromCodexThread(input: {
  readonly appThreadId: ThreadId | null;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly ownerNodeId: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly thread: {
    readonly createdAt: number;
    readonly forkedFromId?: string | null;
    readonly id: string;
    readonly updatedAt: number;
  };
  readonly forkedFrom?: OrchestrationV2ProviderThread["forkedFrom"];
}): OrchestrationV2ProviderThread {
  return providerThreadRecord({
    ...input,
    id: input.idAllocator.derive.providerThread({
      driver: CODEX_PROVIDER,
      nativeThreadId: input.thread.id,
    }),
    driver: CODEX_PROVIDER,
    nativeThreadId: input.thread.id,
    createdAt: codexTimestamp(input.thread.createdAt),
    updatedAt: codexTimestamp(input.thread.updatedAt),
  });
}

const CHIEF_OF_STAFF_INSTRUCTIONS = "chief-of-staff";

/** Codex resends its other instructions every turn, so its record only marks the role's. */
export const holdsChiefOfStaffInstructions = ({
  nativeMetadata,
  nativeThreadRef,
}: OrchestrationV2ProviderThread) => {
  const delivered = nativeMetadata?.deliveredInstructions;
  return (
    delivered?.instructions === CHIEF_OF_STAFF_INSTRUCTIONS &&
    delivered.nativeThreadId === nativeThreadRef?.nativeId
  );
};

export const withChiefOfStaffInstructions = (
  providerThread: OrchestrationV2ProviderThread,
): OrchestrationV2ProviderThread => {
  const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
  return nativeThreadId == null
    ? providerThread
    : {
        ...providerThread,
        nativeMetadata: {
          ...providerThread.nativeMetadata,
          deliveredInstructions: { nativeThreadId, instructions: CHIEF_OF_STAFF_INSTRUCTIONS },
        },
      };
};

export const CodexChildSelection = Schema.Struct({
  thread: Schema.Struct({ id: Schema.String }),
  model: Schema.NullOr(Schema.String),
  reasoningEffort: Schema.optional(Schema.NullOr(Schema.String)),
  serviceTier: Schema.optional(Schema.NullOr(Schema.String)),
});
export const decodeCodexChildModel = Schema.decodeUnknownEffect(CodexChildSelection);

export const decodeCodexChildThread = Schema.decodeUnknownEffect(
  Schema.Struct({
    thread: Schema.Struct({
      id: Schema.String,
      model: Schema.optional(Schema.NullOr(Schema.String)),
      reasoningEffort: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  }),
);

export const makeCodexThreads = (ctx: CodexThreadsContext<CodexAppServerUnresponsiveError>) => {
  const { client, adapterOptions, scope } = ctx.adapter;
  const { appliedThreadNames, deferredThreadNames, threadClosings, activeTurns } = ctx.state;
  const { ops } = ctx;
  // Codex queues turn/start behind thread/name/set, which waits for all native resumes.
  let nativeResumesInFlight = 0;

  const applyThreadName = Effect.fn("CodexAdapterV2.applyThreadName")(function* (
    threadId: string,
    name: string,
  ) {
    deferredThreadNames.delete(threadId);
    if (appliedThreadNames.get(threadId) === name) return;
    if (nativeResumesInFlight > 0) {
      deferredThreadNames.set(threadId, name);
      return;
    }
    const renamed = yield* client
      .request("thread/name/set", { threadId, name })
      .pipe(Effect.timeout("10 seconds"), Effect.isSuccess);
    if (renamed) appliedThreadNames.set(threadId, name);
    else appliedThreadNames.delete(threadId);
  });

  const unsubscribeNativeThread = Effect.fn("CodexAdapterV2.unsubscribeNativeThread")(function* (
    threadId: string,
  ) {
    // A resume can already be waiting on this entry.
    const closing = threadClosings.get(threadId) ?? (yield* Deferred.make<void>());
    threadClosings.set(threadId, closing);
    const response = yield* client.request("thread/unsubscribe", { threadId }).pipe(
      ops.withAppServerDeadline("thread/unsubscribe"),
      Effect.onError(() =>
        Effect.suspend(() => {
          if (threadClosings.get(threadId) !== closing) return Effect.void;
          threadClosings.delete(threadId);
          return Deferred.succeed(closing, undefined).pipe(Effect.asVoid);
        }),
      ),
    );
    if (response.status !== "unsubscribed" && threadClosings.get(threadId) === closing) {
      threadClosings.delete(threadId);
      if (ctx.state.loadedBackgroundCompaction.get(threadId) !== "unloaded") {
        ctx.state.loadedBackgroundCompaction.delete(threadId);
      }
      yield* Deferred.succeed(closing, undefined);
    }
  });

  const requestThreadResume: ThreadOps["requestThreadResume"] = (threadId, params) =>
    Effect.acquireUseRelease(
      Effect.sync(() => nativeResumesInFlight++),
      () => client.raw.request("thread/resume", { threadId, ...params }),
      () =>
        Effect.suspend(() => {
          nativeResumesInFlight--;
          if (nativeResumesInFlight > 0 || deferredThreadNames.size === 0) return Effect.void;
          // A newer title or thread/closed can supersede a queued rename before it is sent.
          return Effect.forEach(
            [...deferredThreadNames.keys()],
            (id) => {
              const name = deferredThreadNames.get(id);
              return name === undefined ? Effect.void : applyThreadName(id, name);
            },
            { discard: true },
          ).pipe(Effect.forkIn(scope), Effect.asVoid);
        }),
    ).pipe(
      // A probe can stop waiting, but Codex keeps resuming until it replies or the session ends.
      Effect.forkIn(scope, { startImmediately: true }),
      Effect.flatMap(Fiber.join),
    );

  // Codex refuses to resume a session archived elsewhere until it is unarchived, and
  // one it is still unloading after thread/unsubscribe until it emits thread/closed.
  const resumeNativeThread = Effect.fn("CodexAdapterV2.resumeNativeThread")(function* (
    threadId: string,
    params: Record<string, unknown>,
  ) {
    const resume = requestThreadResume(threadId, params);
    return yield* resume.pipe(
      Effect.catchTags({
        CodexAppServerRequestError: (cause) => {
          if (/\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(cause.errorMessage)) {
            return client.raw
              .request("thread/unarchive", { threadId })
              .pipe(Effect.andThen(resume));
          }
          if (/\bthread \S+ is closing\b/i.test(cause.errorMessage)) {
            const closing = threadClosings.get(threadId);
            return (
              closing === undefined
                ? Effect.void
                : Deferred.await(closing).pipe(Effect.timeoutOption("10 seconds"))
            ).pipe(Effect.andThen(resume));
          }
          return Effect.fail(cause);
        },
      }),
    );
  });

  // turn/steer carries no settings, and the turns Codex starts on its own reuse the thread's.
  const applyServiceTier = Effect.fn("CodexAdapterV2.applyServiceTier")(function* (
    threadId: string,
    modelSelection: ModelSelection | undefined,
  ) {
    const serviceTier =
      adapterOptions.resolveRuntime === undefined
        ? getCodexServiceTierOptionValue(modelSelection)
        : undefined;
    if (serviceTier === undefined) return;
    const applied = yield* client.request("thread/settings/update", { threadId, serviceTier }).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.logWarning("orchestration-v2.codex-service-tier-update-failed", {
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
    if (!applied) return;
    for (const turn of (yield* Ref.get(activeTurns)).values()) {
      if (turn.providerThread.nativeThreadRef?.nativeId === threadId) {
        turn.appliedServiceTier = serviceTier;
      }
    }
  });

  return {
    applyThreadName,
    unsubscribeNativeThread,
    requestThreadResume,
    resumeNativeThread,
    applyServiceTier,
  } satisfies Omit<ThreadOps, "withAppServerDeadline">;
};
