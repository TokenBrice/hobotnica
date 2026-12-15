import { CommandId, ThreadId } from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as PersistenceErrors from "./Errors.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as SqliteTestkit from "./Sqlite.testkit.ts";

const layerCommandReceipts = CommandReceiptStore.layer.pipe(
  Layer.provideMerge(SqliteTestkit.layerMemoryFreshMigrations),
);
const isReceiptWriteError = Schema.is(CommandReceiptStore.CommandReceiptStoreWriteError);
const isPersistenceSqlError = Schema.is(PersistenceErrors.PersistenceSqlError);

describe("persistence error redaction", () => {
  it.effect("reports command receipt SQL failures without copying the written row", () =>
    Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const rejection = "receipt-error-secret-sentinel";
      const acceptedAt = "2026-06-20T00:00:00.000Z";
      const receipt = {
        commandId: CommandId.make("command-redaction"),
        threadId: ThreadId.make("thread-redaction"),
        commandType: "thread.create",
        acceptedAt: DateTime.makeUnsafe(acceptedAt),
        resultSequence: 1,
        status: "rejected" as const,
        error: rejection,
      };

      yield* receipts.upsert(receipt);
      yield* sql`DROP TABLE orchestration_command_receipts`;
      const failure = yield* Effect.flip(receipts.upsert(receipt));

      assert(isReceiptWriteError(failure));
      assert.equal(failure.commandId, receipt.commandId);
      const sqlFailure = failure.cause;
      assert(isPersistenceSqlError(sqlFailure));
      assert.equal(sqlFailure.operation, "CommandReceiptStore.upsert:query");
      assert.include(sqlFailure.message, "SQL error in CommandReceiptStore");
      for (const error of [failure, sqlFailure]) {
        assert.notInclude(error.message, rejection);
        assert.notInclude(error.message, acceptedAt);
      }
    }).pipe(Effect.provide(layerCommandReceipts)),
  );
});
