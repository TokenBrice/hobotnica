import {
  CommandId,
  IsoDateTime,
  ModelSelection,
  NonNegativeInt,
  ProjectId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import { toPersistenceSqlError } from "../persistence/Errors.ts";

export class CommandReceiptStoreWriteError extends Schema.TaggedError<CommandReceiptStoreWriteError>()(
  "CommandReceiptStoreWriteError",
  {
    commandId: CommandId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to write orchestration V2 command receipt ${this.commandId}.`;
  }
}

export class CommandReceiptStoreReadError extends Schema.TaggedError<CommandReceiptStoreReadError>()(
  "CommandReceiptStoreReadError",
  {
    commandId: CommandId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read orchestration V2 command receipt ${this.commandId}.`;
  }
}

export const CommandReceiptStoreV2Error = Schema.Union([
  CommandReceiptStoreWriteError,
  CommandReceiptStoreReadError,
]);
export type CommandReceiptStoreV2Error = typeof CommandReceiptStoreV2Error.Type;

export const CommandReceiptV2Status = Schema.Literals(["accepted", "rejected"]);
export type CommandReceiptV2Status = typeof CommandReceiptV2Status.Type;

export const CommandReceiptV2 = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  commandType: Schema.String,
  acceptedAt: Schema.DateTimeUtc,
  resultSequence: NonNegativeInt,
  status: CommandReceiptV2Status,
  error: Schema.NullOr(Schema.String),
  launchSelection: Schema.optionalKey(ModelSelection),
});
export type CommandReceiptV2 = typeof CommandReceiptV2.Type;

export const ProjectCommandReceiptV2 = Schema.Struct({
  commandId: CommandId,
  projectId: ProjectId,
  commandType: Schema.String,
  acceptedAt: Schema.DateTimeUtc,
  resultSequence: NonNegativeInt,
  status: CommandReceiptV2Status,
  error: Schema.NullOr(Schema.String),
});
export type ProjectCommandReceiptV2 = typeof ProjectCommandReceiptV2.Type;

type AnyCommandReceiptV2 = CommandReceiptV2 | ProjectCommandReceiptV2;

export interface CommandReceiptStoreV2Shape {
  readonly insertIfAbsent: (
    receipt: AnyCommandReceiptV2,
  ) => Effect.Effect<boolean, CommandReceiptStoreV2Error>;
  readonly upsert: (
    receipt: AnyCommandReceiptV2,
  ) => Effect.Effect<void, CommandReceiptStoreV2Error>;
  /** None for project command ids. */
  readonly getByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<Option.Option<CommandReceiptV2>, CommandReceiptStoreV2Error>;
  /** None for thread command ids. */
  readonly getProjectByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<Option.Option<ProjectCommandReceiptV2>, CommandReceiptStoreV2Error>;
}

export class CommandReceiptStoreV2 extends Context.Service<
  CommandReceiptStoreV2,
  CommandReceiptStoreV2Shape
>()("hobotnica/orchestration-v2/CommandReceiptStore/CommandReceiptStoreV2") {}

const CommandReceiptRow = Schema.Struct({
  commandId: CommandId,
  aggregateKind: Schema.Literals(["project", "thread"]),
  aggregateId: Schema.Union([ProjectId, ThreadId]),
  commandType: Schema.String,
  acceptedAt: IsoDateTime,
  resultSequence: NonNegativeInt,
  status: CommandReceiptV2Status,
  error: Schema.NullOr(Schema.String),
});
type CommandReceiptRow = typeof CommandReceiptRow.Type;

const decodeThreadReceiptFields = Schema.decodeUnknownEffect(
  CommandReceiptV2.mapFields((fields) => ({
    ...fields,
    acceptedAt: Schema.DateTimeUtcFromString,
  })),
);
const decodeProjectReceipt = Schema.decodeUnknownEffect(
  ProjectCommandReceiptV2.mapFields((fields) => ({
    ...fields,
    acceptedAt: Schema.DateTimeUtcFromString,
  })),
);

const decodeLaunchSelection = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelSelection));

const decodeThreadReceipt = Effect.fn("CommandReceiptStore.decodeThreadReceipt")(function* (
  receipt: CommandReceiptRow,
) {
  // The existing detail column holds rejection text or the accepted create's launch selection.
  const launchSelection =
    receipt.status === "accepted" &&
    receipt.commandType === "thread.create" &&
    receipt.error !== null
      ? yield* decodeLaunchSelection(receipt.error)
      : undefined;
  return yield* decodeThreadReceiptFields({
    commandId: receipt.commandId,
    threadId: receipt.aggregateId,
    commandType: receipt.commandType,
    acceptedAt: receipt.acceptedAt,
    resultSequence: receipt.resultSequence,
    status: receipt.status,
    error: launchSelection === undefined ? receipt.error : null,
    ...(launchSelection === undefined ? {} : { launchSelection }),
  });
});

function toReceiptRow(receipt: AnyCommandReceiptV2): CommandReceiptRow {
  return {
    commandId: receipt.commandId,
    ...("projectId" in receipt
      ? { aggregateKind: "project" as const, aggregateId: receipt.projectId }
      : { aggregateKind: "thread" as const, aggregateId: receipt.threadId }),
    commandType: receipt.commandType,
    acceptedAt: DateTime.formatIso(receipt.acceptedAt),
    resultSequence: receipt.resultSequence,
    status: receipt.status,
    error:
      "launchSelection" in receipt && receipt.launchSelection !== undefined
        ? JSON.stringify(receipt.launchSelection)
        : receipt.error,
  };
}

const sqlWriteFailure = (commandId: CommandId, operation: string) => {
  const toSqlError = toPersistenceSqlError(operation);
  return (cause: unknown) =>
    new CommandReceiptStoreWriteError({ commandId, cause: toSqlError(cause) });
};

export const layer = Layer.effect(
  CommandReceiptStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const insertReceipt = (receipt: typeof CommandReceiptRow.Encoded) => sql`
      INSERT INTO orchestration_command_receipts (
        command_id,
        aggregate_kind,
        aggregate_id,
        command_type,
        accepted_at,
        result_sequence,
        status,
        error
      )
      VALUES (
        ${receipt.commandId},
        ${receipt.aggregateKind},
        ${receipt.aggregateId},
        ${receipt.commandType},
        ${receipt.acceptedAt},
        ${receipt.resultSequence},
        ${receipt.status},
        ${receipt.error}
      )
    `;

    const upsertReceipt = SqlSchema.void({
      Request: CommandReceiptRow,
      execute: (receipt) => sql`
        ${insertReceipt(receipt)}
        ON CONFLICT (command_id)
        DO UPDATE SET
          aggregate_kind = excluded.aggregate_kind,
          aggregate_id = excluded.aggregate_id,
          command_type = excluded.command_type,
          accepted_at = excluded.accepted_at,
          result_sequence = excluded.result_sequence,
          status = excluded.status,
          error = excluded.error
      `,
    });

    const findReceipt = SqlSchema.findOneOption({
      Request: CommandId,
      Result: CommandReceiptRow,
      execute: (commandId) => sql`
        SELECT
          command_id AS "commandId",
          aggregate_kind AS "aggregateKind",
          aggregate_id AS "aggregateId",
          command_type AS "commandType",
          accepted_at AS "acceptedAt",
          result_sequence AS "resultSequence",
          status,
          error
        FROM orchestration_command_receipts
        WHERE command_id = ${commandId}
      `,
    });

    const getReceipt = (commandId: CommandId) =>
      findReceipt(commandId).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(toPersistenceSqlError("CommandReceiptStore.getByCommandId:query")),
      );

    return CommandReceiptStoreV2.of({
      insertIfAbsent: Effect.fn("CommandReceiptStoreV2.insertIfAbsent")(
        (receipt: AnyCommandReceiptV2) =>
          sql<{ readonly command_id: string }>`
            ${insertReceipt(toReceiptRow(receipt))}
            ON CONFLICT (command_id) DO NOTHING
            RETURNING command_id
          `.pipe(
            Effect.map((rows) => rows.length === 1),
            Effect.mapError(
              sqlWriteFailure(receipt.commandId, "CommandReceiptStore.insertIfAbsent:query"),
            ),
          ),
      ),
      upsert: Effect.fn("CommandReceiptStoreV2.upsert")((receipt: AnyCommandReceiptV2) =>
        upsertReceipt(toReceiptRow(receipt)).pipe(
          Effect.mapError(sqlWriteFailure(receipt.commandId, "CommandReceiptStore.upsert:query")),
        ),
      ),
      getByCommandId: Effect.fn("CommandReceiptStoreV2.getByCommandId")((commandId: CommandId) =>
        getReceipt(commandId).pipe(
          Effect.flatMap((receipt) =>
            Option.isNone(receipt) || receipt.value.aggregateKind !== "thread"
              ? Effect.succeedNone
              : decodeThreadReceipt(receipt.value).pipe(Effect.asSome),
          ),
          Effect.mapError((cause) => new CommandReceiptStoreReadError({ commandId, cause })),
        ),
      ),
      getProjectByCommandId: Effect.fn("CommandReceiptStoreV2.getProjectByCommandId")(
        (commandId: CommandId) =>
          getReceipt(commandId).pipe(
            Effect.flatMap((receipt) =>
              Option.isNone(receipt) || receipt.value.aggregateKind !== "project"
                ? Effect.succeedNone
                : decodeProjectReceipt({
                    commandId: receipt.value.commandId,
                    projectId: receipt.value.aggregateId,
                    commandType: receipt.value.commandType,
                    acceptedAt: receipt.value.acceptedAt,
                    resultSequence: receipt.value.resultSequence,
                    status: receipt.value.status,
                    error: receipt.value.error,
                  }).pipe(Effect.asSome),
            ),
            Effect.mapError((cause) => new CommandReceiptStoreReadError({ commandId, cause })),
          ),
      ),
    });
  }),
);
