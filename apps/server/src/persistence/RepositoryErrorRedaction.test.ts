import { CommandId, ThreadId } from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as PersistenceErrors from "./Errors.ts";
import * as OrchestrationCommandReceipts from "./OrchestrationCommandReceipts.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const layerCommandReceipts = OrchestrationCommandReceipts.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

describe("persistence error redaction", () => {
  it.effect("reports repository SQL failures without copying the written row", () =>
    Effect.gen(function* () {
      const receipts = yield* OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository;
      const sql = yield* SqlClient.SqlClient;
      const rejection = "receipt-error-secret-sentinel";
      const acceptedAt = "2026-06-20T00:00:00.000Z";
      const receipt = {
        commandId: CommandId.make("command-redaction"),
        aggregateKind: "thread" as const,
        aggregateId: ThreadId.make("thread-redaction"),
        commandType: "thread.create",
        acceptedAt,
        resultSequence: 1,
        status: "rejected" as const,
        error: rejection,
      };

      yield* receipts.upsert(receipt);
      yield* sql`DROP TABLE orchestration_command_receipts`;
      const sqlFailure = yield* Effect.flip(receipts.upsert(receipt));

      assert.instanceOf(sqlFailure, PersistenceErrors.PersistenceSqlError);
      assert.equal(sqlFailure.operation, "OrchestrationCommandReceiptRepository.upsert:query");
      assert.include(sqlFailure.message, "SQL error in OrchestrationCommandReceiptRepository");
      assert.notInclude(sqlFailure.message, rejection);
      assert.notInclude(sqlFailure.message, acceptedAt);
    }).pipe(Effect.provide(layerCommandReceipts)),
  );
});
