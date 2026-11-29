import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { upsertRunLedger } from "../../orchestration-v2/RunLedger.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_v2_run_ledger (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      parent_thread_id TEXT,
      wave_id TEXT,
      provider_instance_id TEXT,
      model TEXT,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      duration_ms INTEGER,
      turn_count INTEGER,
      usage_status TEXT NOT NULL DEFAULT 'unknown',
      input_tokens INTEGER,
      cached_input_tokens INTEGER,
      output_tokens INTEGER,
      is_ack_run INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_run_ledger_thread_completed_idx
      ON orchestration_v2_run_ledger (thread_id, completed_at)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_run_ledger_wave_idx ON orchestration_v2_run_ledger (wave_id)
  `;
  yield* upsertRunLedger(sql);
});
