import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import {
  ProviderAdapterV2RuntimePolicy,
  type ProviderAdapterV2TurnInput,
} from "@hobotnica/provider-core/server/ProviderAdapter";

export type DelegatedRetry = NonNullable<ProviderAdapterV2TurnInput["retryDelegatedTurn"]>;

export const WorkerRetrySubmit = Schema.Struct({
  argument: Schema.Unknown,
  replayPrompt: Schema.Boolean,
});

export function toWireTurn({ retryDelegatedTurn: _retry, ...input }: ProviderAdapterV2TurnInput) {
  return toWire(input);
}

export const WorkerStartedAttempt = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  attemptId: RunAttemptId,
  providerTurnOrdinal: Schema.Int,
  runtimePolicy: ProviderAdapterV2RuntimePolicy,
});

export const WorkerAttemptInput = Schema.Struct({
  ...WorkerStartedAttempt.fields,
  runOrdinal: Schema.Int,
  providerThread: Schema.Struct({ id: ProviderThreadId }),
});

export const WorkerMcpConfig = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  providerSessionId: Schema.NonEmptyString,
  providerInstanceId: ProviderInstanceId,
  endpoint: Schema.NonEmptyString,
  authorizationHeader: Schema.String.check(Schema.isPattern(/^Bearer [A-Za-z0-9_-]+$/u)),
  browserToolsAvailable: Schema.Boolean,
  forge: Schema.optionalKey(Schema.Boolean),
  capabilities: Schema.Array(Schema.String),
});

export const operations = [
  "ensureThread",
  "resumeThread",
  "injectHistory",
  "startTurn",
  "resumeTurn",
  "compactThread",
  "steerTurn",
  "applyModelSelection",
  "applyThreadTitle",
  "stopTask",
  "awaitBackgroundTasks",
  "interruptTurn",
  "stopSubagent",
  "unloadThread",
  "readThreadSnapshot",
  "uploadFeedback",
  "prepareRollback",
  "rollbackThread",
  "forkThread",
  "nativeTurnKept",
  "hasPendingBackgroundWorkForThread",
] as const;

export type WorkerOperation = (typeof operations)[number];

export function toWire(value: unknown): unknown {
  if (DateTime.isDateTime(value)) return { __workerWire: ["utc", DateTime.toEpochMillis(value)] };
  if (Array.isArray(value)) return value.map(toWire);
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value).map(([key, item]) => [key, toWire(item)]);
  return "__workerWire" in value
    ? { __workerWire: ["entries", entries] }
    : Object.fromEntries(entries);
}

export function fromWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fromWire);
  if (typeof value !== "object" || value === null) return value;
  if (
    "__workerWire" in value &&
    Array.isArray(value.__workerWire) &&
    Object.keys(value).length === 1
  ) {
    const [kind, data] = value.__workerWire;
    if (kind === "utc" && typeof data === "number") return DateTime.makeUnsafe(data);
    if (kind === "entries" && Array.isArray(data)) {
      return Object.fromEntries(
        data.flatMap((entry: unknown) =>
          Array.isArray(entry) && typeof entry[0] === "string"
            ? [[entry[0], fromWire(entry[1])]]
            : [],
        ),
      );
    }
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fromWire(item)]));
}
