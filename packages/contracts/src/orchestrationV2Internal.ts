import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  CommandId,
  ForwardCompatibleUnionArray,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  isUnknownUnionMember,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2ThreadOpens,
} from "./orchestrationV2Core.ts";
import { ThreadTitleRegenerationOutcome } from "./threadTitle.ts";

export const OrchestrationV2CreationFields = {
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
} as const;

// Open stats only rank search results, so a value this build cannot read (an
// older or newer shape) becomes null instead of failing the whole thread.
export const LenientThreadOpens = Schema.NullOr(OrchestrationV2ThreadOpens).pipe(
  Schema.catchDecoding(() => Effect.succeedSome(null)),
);

export const OrchestrationV2LastTitleRegeneration = Schema.Struct({
  ...ThreadTitleRegenerationOutcome.fields,
  requestId: CommandId,
  completedAt: Schema.DateTimeUtc,
});

export const ContextForkSource = Schema.Struct({ threadId: ThreadId, runId: RunId });

export const OrchestrationV2ForkSource = Schema.Union([
  Schema.Struct({ type: Schema.Literal("run"), threadId: ThreadId, runId: RunId }),
  Schema.Struct({ type: Schema.Literal("node"), nodeId: NodeId }),
  Schema.Struct({
    type: Schema.Literal("provider_thread"),
    providerThreadId: ProviderThreadId,
    providerTurnId: Schema.optional(ProviderTurnId),
  }),
]);

export const QuotaRecoveryChain = Schema.Struct({
  originalFailedRunId: RunId,
  visitedSelections: Schema.Array(ModelSelection),
  visitedBuckets: Schema.Array(Schema.String),
  nextEligibleSwitchAt: Schema.Number,
});

/**
 * Wire-only, for clients that opted in with `acceptDedupedBodies` or `dedupeBodies=1`: the field
 * was blanked because an earlier record on the same response or stream holds the same value.
 * Restore with `@hobotnica/shared/orchestrationV2DedupedBodies`; never store or forward a marked
 * value. Clients restore only these fields, so blanking another field needs a new opt-in.
 */
export const DedupedBodyMarker = Schema.optionalKey(Schema.Literal(true));

/**
 * Wire-only: `result` is a prefix cut at the transport cap. `orchestration.getTurnItem` returns
 * more of it, still marked when it exceeds that larger cap too. Travels with a deduped body.
 */
export const TruncatedBodyMarker = Schema.optionalKey(Schema.Literal(true));

export const OrchestrationV2NotificationOutcome = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "updated",
  "unknown",
]);

/** One pull request's part of a wake, which stands alone once the others are outdated. */
export const PullRequestWakeSection = Schema.Struct({
  text: Schema.String,
  outcome: OrchestrationV2NotificationOutcome,
  summary: TrimmedNonEmptyString,
});

export type TurnItemDateTimeSchema =
  | typeof Schema.DateTimeUtc
  | typeof Schema.DateTimeUtcFromString;

// Dropping unknown rows validates every decoded row a second time. Lists of only known rows, nearly
// all of them, pass the first member; the rest are retried through the compatible codec.
const knownRowsFirst = <Row extends Schema.Top, Compatible extends Schema.Top>(
  row: Row,
  compatible: Compatible,
): Compatible => Schema.Union([Schema.Array(row), compatible]) as unknown as Compatible;

export const turnItemArray = <
  Members extends ReadonlyArray<Schema.Top & { readonly fields: object }>,
>(
  union: Schema.Union<Members>,
) => knownRowsFirst(union, ForwardCompatibleUnionArray(union.members, "type"));

export const projectedTurnItemArray = <Row extends Schema.Top, Item extends Schema.Top>(
  row: Row,
  rowWithUnknownItem: Item,
) =>
  knownRowsFirst(
    row,
    Schema.Array(rowWithUnknownItem).pipe(
      Schema.decodeTo(
        Schema.Array(Schema.toType(row)),
        SchemaTransformation.transform<ReadonlyArray<Row["Type"]>, ReadonlyArray<Item["Type"]>>({
          decode: (rows) =>
            rows.filter(
              (projected) => !isUnknownUnionMember((projected as { readonly item: unknown }).item),
            ) as ReadonlyArray<Row["Type"]>,
          encode: (rows) => rows,
        }),
      ),
    ),
  );
