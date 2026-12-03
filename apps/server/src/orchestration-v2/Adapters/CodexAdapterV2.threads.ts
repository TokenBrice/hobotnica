import {
  providerSessionRecord,
  providerThreadRecord,
} from "@hobotnica/provider-core/server/adapterSession";
import { type ServerProviderModel, ThreadId } from "@hobotnica/contracts";
import { modelSelectionsEqual } from "@hobotnica/shared/model";
import type {
  ModelSelection,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  ProviderInstanceId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import {
  CODEX_DRIVER_KIND as CODEX_PROVIDER,
  CodexProviderCapabilitiesV2,
} from "./codexIdentity.ts";

// How long Stop waits for Codex to end the turn before the user is offered Force stop.

export function normalizeCodexThreadLoadModelSelection(selection: ModelSelection): ModelSelection {
  // Codex applies effort on turn/start; resume discards its pinned request effort.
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
  readonly cwd: string | null;
  readonly model: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderSession {
  return providerSessionRecord({
    ...input,
    driver: CODEX_PROVIDER,
    capabilities: CodexProviderCapabilitiesV2,
    cwd: input.cwd ?? process.cwd(),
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
