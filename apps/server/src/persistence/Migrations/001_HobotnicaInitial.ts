import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { DEFERRED_COMMAND_MESSAGE_CONDITION } from "../../orchestration-v2/deferredCommandMessage.ts";
import { createMessageSearchTriggers } from "../../orchestration-v2/messageSearchIndex.ts";

/**
 * Golden initial SQLite schema. PRAGMAs stay in Sqlite.ts outside the migrator tx.
 * Tables tagged REMOVE IN 1C drop with auth/ in Stage 1c.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // KEEP_CORE: Permanent Hobotnica core tables and indexes (30 tables)

  yield* sql`
    CREATE TABLE orchestration_events (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL UNIQUE,
          aggregate_kind TEXT NOT NULL,
          stream_id TEXT NOT NULL,
          stream_version INTEGER NOT NULL,
          event_type TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          command_id TEXT,
          causation_event_id TEXT,
          correlation_id TEXT,
          actor_kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          metadata_json TEXT NOT NULL
        , application_event_version INTEGER NOT NULL DEFAULT 1)
  `;
  yield* sql`
    CREATE INDEX idx_orch_events_command_id
        ON orchestration_events(command_id)
  `;
  yield* sql`
    CREATE INDEX idx_orch_events_stream_sequence
        ON orchestration_events(aggregate_kind, stream_id, sequence)
  `;
  yield* sql`
    CREATE UNIQUE INDEX idx_orch_events_stream_version
        ON orchestration_events(aggregate_kind, stream_id, stream_version)
  `;
  yield* sql`
    CREATE INDEX idx_orchestration_events_agent_stream_sequence
        ON orchestration_events(stream_id, sequence)
        WHERE application_event_version = 2 AND aggregate_kind = 'thread'
  `;
  yield* sql`
    CREATE INDEX idx_orchestration_events_application_high_water
        ON orchestration_events(sequence)
        WHERE aggregate_kind = 'project'
          OR (application_event_version = 2 AND aggregate_kind = 'thread')
  `;
  yield* sql`
    CREATE INDEX idx_orchestration_events_application_sequence
        ON orchestration_events(application_event_version, sequence)
  `;
  yield* sql`
    CREATE INDEX orchestration_events_v2_created_threads_idx
        ON orchestration_events(stream_id)
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
          AND event_type = 'thread.created'
  `;
  yield* sql`
    CREATE INDEX idx_orchestration_events_streaming_snapshots
        ON orchestration_events(
          stream_id,
          event_type,
          json_extract(payload_json, '$.id'),
          sequence
        )
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
          AND event_type IN ('message.updated', 'turn-item.updated')
          AND json_extract(payload_json, '$.streaming') = 1
  `;

  yield* sql`
    CREATE TABLE orchestration_command_receipts (
          command_id TEXT PRIMARY KEY,
          aggregate_kind TEXT NOT NULL,
          aggregate_id TEXT NOT NULL,
          accepted_at TEXT NOT NULL,
          result_sequence INTEGER NOT NULL,
          status TEXT NOT NULL,
          error TEXT
        , command_type TEXT NOT NULL DEFAULT 'legacy')
  `;
  yield* sql`
    CREATE INDEX idx_orch_command_receipts_aggregate
        ON orchestration_command_receipts(aggregate_kind, aggregate_id)
  `;
  yield* sql`
    CREATE INDEX idx_orch_command_receipts_sequence
        ON orchestration_command_receipts(result_sequence)
  `;

  yield* sql`
    CREATE TABLE "orchestration_v2_effect_outbox" (
          effect_id TEXT PRIMARY KEY,
          command_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          effect_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')
          ),
          attempt_count INTEGER NOT NULL DEFAULT 0,
          available_at TEXT NOT NULL,
          lease_owner TEXT,
          lease_expires_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT,
          last_error TEXT
        )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_effect_outbox_claim_idx
        ON orchestration_v2_effect_outbox(status, available_at, lease_expires_at, created_at)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_effect_outbox_command_idx
        ON orchestration_v2_effect_outbox(command_id, effect_id)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_effect_outbox_thread_status_idx
        ON orchestration_v2_effect_outbox(thread_id, status, effect_type)
  `;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_metadata (
          projection_name TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL,
          last_sequence INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        )
  `;

  yield* sql`
    CREATE TABLE orchestration_v2_turn_item_positions (
          thread_id TEXT NOT NULL,
          turn_item_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          PRIMARY KEY (thread_id, turn_item_id),
          UNIQUE (thread_id, ordinal)
        )
  `;

  yield* sql`
    CREATE TABLE projection_projects (
          project_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          workspace_root TEXT NOT NULL,
          scripts_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT
        , default_model_selection_json TEXT, default_thread_env_mode TEXT, favicon_path TEXT, auto_pull INTEGER NOT NULL DEFAULT 0, project_icon_json TEXT, pinned_at TEXT, archived_at TEXT, has_custom_title INTEGER NOT NULL DEFAULT 0, tracked_folders_json TEXT NOT NULL DEFAULT '[]')
  `;
  yield* sql`
    CREATE INDEX idx_projection_projects_updated_at
        ON projection_projects(updated_at)
  `;
  yield* sql`
    CREATE INDEX idx_projection_projects_workspace_root_deleted_at
        ON projection_projects(workspace_root, deleted_at)
  `;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_threads (
          thread_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          title TEXT NOT NULL,
          default_provider TEXT NOT NULL,
          runtime_mode TEXT NOT NULL,
          interaction_mode TEXT NOT NULL,
          active_provider_thread_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          archived_at TEXT,
          deleted_at TEXT,
          payload_json TEXT NOT NULL
        , provider_instance_id TEXT, fork_run_ids_json TEXT)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
        ON orchestration_v2_projection_threads(
          updated_at,
          thread_id,
          project_id,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
          CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
        )
        WHERE deleted_at IS NULL AND archived_at IS NULL
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_threads_project_updated_idx ON orchestration_v2_projection_threads(project_id, updated_at)`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_root_thread_idx
        ON orchestration_v2_projection_threads(
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END
        )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_subagent_result_idx
        ON orchestration_v2_projection_threads(
          thread_id, json_extract(payload_json, '$.lineage.parentThreadId')
        )
        WHERE CASE WHEN json_valid(payload_json) THEN
          json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
          AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
          AND json_extract(payload_json, '$.forkedFrom.type') = 'node'
          ELSE 0 END
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_worktree_path_idx
        ON orchestration_v2_projection_threads(
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
        )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_worktree_path_key_idx
        ON orchestration_v2_projection_threads(
          CASE WHEN json_valid(payload_json)
            THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/'))
          END
        )
  `;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_runs (
          run_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          provider TEXT NOT NULL,
          provider_thread_id TEXT,
          status TEXT NOT NULL,
          requested_at TEXT NOT NULL,
          completed_at TEXT,
          payload_json TEXT NOT NULL
        , provider_instance_id TEXT)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_delegated_delivery_idx
        ON orchestration_v2_projection_runs(thread_id)
        WHERE CASE WHEN json_valid(payload_json)
          THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
          ELSE 0 END
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_delegated_task_idx
        ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.delegatedTaskId'))
        WHERE json_valid(payload_json) AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_hidden_items_idx
        ON orchestration_v2_projection_runs(thread_id, status, run_id)
        WHERE status IN ('rolled_back', 'queued', 'cancelled')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_last_executed_idx
        ON orchestration_v2_projection_runs(
          thread_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
        )
        WHERE status <> 'queued'
          AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_runs_provider_thread_idx ON orchestration_v2_projection_runs(provider_thread_id)`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_recovery_idx
        ON orchestration_v2_projection_runs(status, thread_id)
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_run_status_idx
        ON orchestration_v2_projection_runs(run_id, status)
  `;
  yield* sql`CREATE UNIQUE INDEX orchestration_v2_projection_runs_thread_ordinal_idx ON orchestration_v2_projection_runs(thread_id, ordinal)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_runs_thread_status_idx ON orchestration_v2_projection_runs(thread_id, status)`;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_run_attempts (
          attempt_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          attempt_ordinal INTEGER NOT NULL,
          root_node_id TEXT NOT NULL,
          provider TEXT NOT NULL,
          provider_thread_id TEXT NOT NULL,
          provider_turn_id TEXT,
          status TEXT NOT NULL,
          payload_json TEXT NOT NULL
        , provider_instance_id TEXT)
  `;
  yield* sql`CREATE UNIQUE INDEX orchestration_v2_projection_run_attempts_run_ordinal_idx ON orchestration_v2_projection_run_attempts(run_id, attempt_ordinal)`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_run_attempts_superseded_idx
        ON orchestration_v2_projection_run_attempts(thread_id, run_id, root_node_id)
        WHERE status = 'superseded'
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_run_attempts_thread_idx ON orchestration_v2_projection_run_attempts(thread_id, run_id)`;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_nodes (
          node_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          run_id TEXT,
          parent_node_id TEXT,
          root_node_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          provider_thread_id TEXT,
          provider_turn_id TEXT,
          runtime_request_id TEXT,
          checkpoint_scope_id TEXT,
          started_at TEXT,
          completed_at TEXT,
          payload_json TEXT NOT NULL
        )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_nodes_live_idx
        ON orchestration_v2_projection_nodes(thread_id)
        WHERE status IN ('pending', 'starting', 'running', 'waiting')
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_nodes_parent_idx ON orchestration_v2_projection_nodes(parent_node_id)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_nodes_provider_turn_idx ON orchestration_v2_projection_nodes(provider_turn_id)`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_nodes_settled_leaf_idx
        ON orchestration_v2_projection_nodes(
          thread_id,
          (kind IN ('tool_call', 'assistant_message', 'reasoning')
            AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
            AND run_id IS NOT NULL)
        )
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_nodes_thread_run_idx ON orchestration_v2_projection_nodes(thread_id, run_id)`;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_provider_sessions (
          provider_session_id TEXT PRIMARY KEY,
          thread_id TEXT,
          provider TEXT NOT NULL,
          status TEXT NOT NULL,
          model TEXT,
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        , driver TEXT, provider_instance_id TEXT)
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_provider_sessions_instance_status_idx ON orchestration_v2_projection_provider_sessions(provider_instance_id, status)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_provider_sessions_provider_status_idx ON orchestration_v2_projection_provider_sessions(provider, status)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_provider_sessions_thread_idx ON orchestration_v2_projection_provider_sessions(thread_id)`;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_provider_session_bindings (
          provider_session_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          PRIMARY KEY (provider_session_id, thread_id)
        )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_session_bindings_thread_idx
        ON orchestration_v2_projection_provider_session_bindings(thread_id)
  `;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_provider_threads (
          provider_thread_id TEXT PRIMARY KEY,
          thread_id TEXT,
          owner_node_id TEXT,
          provider TEXT NOT NULL,
          provider_session_id TEXT,
          status TEXT NOT NULL,
          first_run_ordinal INTEGER,
          last_run_ordinal INTEGER,
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        , driver TEXT, provider_instance_id TEXT)
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_provider_threads_instance_status_idx ON orchestration_v2_projection_provider_threads(provider_instance_id, status)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_provider_threads_owner_idx ON orchestration_v2_projection_provider_threads(owner_node_id)`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_threads_pending_tasks_idx
        ON orchestration_v2_projection_provider_threads(thread_id)
        WHERE CASE WHEN json_valid(payload_json)
          THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
          ELSE 0 END
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_provider_threads_session_idx ON orchestration_v2_projection_provider_threads(provider_session_id)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_provider_threads_thread_idx ON orchestration_v2_projection_provider_threads(thread_id)`;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_provider_turns (
          provider_turn_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          provider_thread_id TEXT NOT NULL,
          node_id TEXT NOT NULL,
          run_attempt_id TEXT,
          ordinal INTEGER NOT NULL,
          status TEXT NOT NULL,
          started_at TEXT,
          completed_at TEXT,
          payload_json TEXT NOT NULL
        )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_turns_attempt_idx
        ON orchestration_v2_projection_provider_turns(run_attempt_id)
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_provider_turns_thread_idx ON orchestration_v2_projection_provider_turns(thread_id)`;
  yield* sql`CREATE UNIQUE INDEX orchestration_v2_projection_provider_turns_thread_ordinal_idx ON orchestration_v2_projection_provider_turns(provider_thread_id, ordinal)`;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_runtime_requests (
          runtime_request_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          node_id TEXT NOT NULL,
          provider_turn_id TEXT,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          resolved_at TEXT,
          payload_json TEXT NOT NULL
        )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_requests_recovery_idx
        ON orchestration_v2_projection_runtime_requests(thread_id)
        WHERE status = 'pending'
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_runtime_requests_provider_turn_idx ON orchestration_v2_projection_runtime_requests(provider_turn_id)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_runtime_requests_thread_status_idx ON orchestration_v2_projection_runtime_requests(thread_id, status)`;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_messages (
          message_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          run_id TEXT,
          node_id TEXT,
          role TEXT NOT NULL,
          streaming INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        , search_text TEXT)
  `;
  // Create general indexes before increasingly selective partial indexes so SQLite's LIFO tie-breaker prefers the most selective partial index.
  yield* sql`CREATE INDEX orchestration_v2_projection_messages_node_idx ON orchestration_v2_projection_messages(node_id)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_messages_run_idx ON orchestration_v2_projection_messages(run_id)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_messages_thread_created_idx ON orchestration_v2_projection_messages(thread_id, created_at, message_id)`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_messages_latest_user_idx
        ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
        WHERE role = 'user'
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_messages_delegated_task_idx
        ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
        WHERE role = 'user' AND json_valid(payload_json) AND (
      json_extract(payload_json, '$.notification.source.kind') = 'monitor'
      OR json_extract(payload_json, '$.delegatedCompletion') IS NOT NULL
    )
  `;
  yield* sql.unsafe(`
    CREATE INDEX orchestration_v2_projection_messages_deferred_command_idx
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE ${DEFERRED_COMMAND_MESSAGE_CONDITION}
  `);

  yield* sql`
    CREATE TABLE orchestration_v2_projection_plans (
          plan_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          run_id TEXT,
          node_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          payload_json TEXT NOT NULL
        )
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_plans_run_idx ON orchestration_v2_projection_plans(run_id)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_plans_thread_idx ON orchestration_v2_projection_plans(thread_id)`;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_turn_items (
          turn_item_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          run_id TEXT,
          node_id TEXT,
          provider_thread_id TEXT,
          provider_turn_id TEXT,
          parent_item_id TEXT,
          ordinal INTEGER NOT NULL,
          type TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        , inline_work_output INTEGER NOT NULL DEFAULT 0)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_active_ordinal_idx
        ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id)
        WHERE status IN ('pending', 'running', 'waiting')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_active_run_idx
        ON orchestration_v2_projection_turn_items(thread_id, run_id)
        WHERE status IN ('pending', 'running', 'waiting')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_conversation_idx
        ON orchestration_v2_projection_turn_items(thread_id, ordinal, type, run_id)
        WHERE type NOT IN (
          'command_execution', 'reasoning', 'file_change', 'file_search', 'web_search', 'dynamic_tool'
        )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_failed_error_idx
        ON orchestration_v2_projection_turn_items(
          thread_id, run_id, node_id, updated_at DESC, ordinal DESC, turn_item_id DESC
        )
        WHERE type = 'error' AND status = 'failed'
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_message_ordinal_idx
        ON orchestration_v2_projection_turn_items(
          thread_id, json_extract(payload_json, '$.messageId'), ordinal
        )
        WHERE type IN ('user_message', 'assistant_message') AND json_valid(payload_json)
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_turn_items_node_ordinal_idx ON orchestration_v2_projection_turn_items(node_id, ordinal)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_turn_items_provider_turn_idx ON orchestration_v2_projection_turn_items(provider_turn_id)`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_queued_input_idx
        ON orchestration_v2_projection_turn_items(run_id)
        WHERE type = 'user_message'
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.inputIntent') = 'queued_turn'
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_recovery_idx
        ON orchestration_v2_projection_turn_items(thread_id)
        WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
          AND status IN ('pending', 'running', 'waiting')
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_turn_items_run_ordinal_idx ON orchestration_v2_projection_turn_items(run_id, ordinal)`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_shell_pending_idx
        ON orchestration_v2_projection_turn_items(thread_id, run_id)
        WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
          AND status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_stop_request_idx
        ON orchestration_v2_projection_turn_items(thread_id, run_id)
        WHERE type = 'run_interrupt_request'
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id)`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_thread_run_idx
        ON orchestration_v2_projection_turn_items(thread_id, run_id)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_thread_type_idx
        ON orchestration_v2_projection_turn_items(thread_id, type, status)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_usage_limit_idx
        ON orchestration_v2_projection_turn_items(thread_id)
        WHERE type = 'error' AND status = 'failed'
          AND CASE WHEN json_valid(payload_json) THEN
            json_extract(payload_json, '$.failure.class') = 'usage_limit'
            ELSE 0 END
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_user_message_idx
        ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id)
        WHERE type = 'user_message'
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_waiting_link_idx
        ON orchestration_v2_projection_turn_items(thread_id, updated_at DESC, turn_item_id DESC)
        WHERE type = 'link_request' AND status = 'waiting'
  `;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_checkpoint_scopes (
          scope_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          run_id TEXT,
          node_id TEXT NOT NULL,
          parent_scope_id TEXT,
          provider_thread_id TEXT,
          kind TEXT NOT NULL,
          ordinal_within_parent INTEGER NOT NULL,
          advances_app_run_count INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        )
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_checkpoint_scopes_parent_idx ON orchestration_v2_projection_checkpoint_scopes(parent_scope_id)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_checkpoint_scopes_thread_idx ON orchestration_v2_projection_checkpoint_scopes(thread_id)`;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_context_handoffs (
          context_handoff_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          target_run_id TEXT NOT NULL,
          to_provider_thread_id TEXT NOT NULL,
          strategy TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        )
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_context_handoffs_target_run_idx ON orchestration_v2_projection_context_handoffs(target_run_id)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_context_handoffs_thread_idx ON orchestration_v2_projection_context_handoffs(thread_id)`;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_context_transfers (
          context_transfer_id TEXT PRIMARY KEY,
          source_thread_id TEXT NOT NULL,
          target_thread_id TEXT NOT NULL,
          target_run_id TEXT,
          type TEXT NOT NULL,
          status TEXT NOT NULL,
          source_provider TEXT,
          target_provider TEXT,
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        , source_provider_instance_id TEXT, target_provider_instance_id TEXT)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_context_transfers_fork_idx
        ON orchestration_v2_projection_context_transfers(target_thread_id)
        WHERE type = 'fork'
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_context_transfers_source_thread_status_idx
        ON orchestration_v2_projection_context_transfers(source_thread_id, status)
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_context_transfers_target_run_idx ON orchestration_v2_projection_context_transfers(target_run_id)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_context_transfers_target_thread_idx ON orchestration_v2_projection_context_transfers(target_thread_id, status)`;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_subagents (
          subagent_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          run_id TEXT,
          parent_node_id TEXT NOT NULL,
          provider TEXT NOT NULL,
          provider_thread_id TEXT,
          child_thread_id TEXT,
          origin TEXT NOT NULL,
          status TEXT NOT NULL,
          started_at TEXT,
          completed_at TEXT,
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        , driver TEXT, provider_instance_id TEXT, completion_delivery_state TEXT)
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_subagents_child_thread_idx ON orchestration_v2_projection_subagents(child_thread_id)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_subagents_parent_node_idx ON orchestration_v2_projection_subagents(parent_node_id)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_subagents_provider_thread_idx ON orchestration_v2_projection_subagents(provider_thread_id)`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_routable_idx
        ON orchestration_v2_projection_subagents(thread_id, subagent_id)
        WHERE origin = 'provider_native' AND status = 'completed'
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_settled_idx
        ON orchestration_v2_projection_subagents(thread_id, status, completion_delivery_state, run_id)
  `;
  yield* sql`CREATE INDEX orchestration_v2_projection_subagents_thread_idx ON orchestration_v2_projection_subagents(thread_id, started_at, subagent_id)`;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_turn_item_counts (
          thread_id TEXT NOT NULL,
          run_key TEXT NOT NULL,
          item_count INTEGER NOT NULL,
          PRIMARY KEY (thread_id, run_key)
        ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_thread_item_counts (
          thread_id TEXT PRIMARY KEY,
          item_count INTEGER NOT NULL
        ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(
          text,
          content = '',
          contentless_delete = 1,
          tokenize = 'trigram remove_diacritics 1'
        )
  `;

  yield* sql`
    CREATE TABLE issue_tracker_accounts (
          tracker TEXT NOT NULL,
          account_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (tracker, account_id)
        ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE issue_tracker_bindings (
          project_id TEXT PRIMARY KEY,
          tracker TEXT NOT NULL,
          scope TEXT NOT NULL,
          updated_at TEXT NOT NULL
        , additional_scopes TEXT NOT NULL DEFAULT '[]', account_id TEXT) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE layout_command_approvals (
          project_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          command_hash TEXT NOT NULL,
          approved_at TEXT NOT NULL,
          PRIMARY KEY (project_id, kind)
        )
  `;

  yield* sql`
    CREATE TABLE task_folders (
          root TEXT PRIMARY KEY,
          real_root TEXT NOT NULL,
          project_id TEXT NOT NULL,
          project_root TEXT NOT NULL,
          anchor TEXT NOT NULL,
          project_path TEXT NOT NULL,
          project_is_worktree INTEGER NOT NULL,
          repositories_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        )
  `;
  yield* sql`CREATE INDEX idx_task_folders_real_root ON task_folders (real_root)`;

  yield* sql`
    CREATE TABLE provider_session_runtime (
          thread_id TEXT PRIMARY KEY,
          provider_name TEXT NOT NULL,
          adapter_key TEXT NOT NULL,
          runtime_mode TEXT NOT NULL DEFAULT 'full-access',
          status TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          resume_cursor_json TEXT,
          runtime_payload_json TEXT
        , provider_instance_id TEXT)
  `;
  yield* sql`
    CREATE INDEX idx_provider_session_runtime_instance
        ON provider_session_runtime(provider_instance_id)
  `;
  yield* sql`
    CREATE INDEX idx_provider_session_runtime_provider
        ON provider_session_runtime(provider_name)
  `;
  yield* sql`
    CREATE INDEX idx_provider_session_runtime_status
        ON provider_session_runtime(status)
  `;

  // KEEP_CORE: Triggers (3 FTS5 + 3 turn_item_counts + 5 thread_item_counts)

  // FTS5 message search triggers (3 triggers on orchestration_v2_projection_messages)
  yield* createMessageSearchTriggers(sql);

  // Turn item count & thread item count triggers (8 triggers)
  yield* sql`
    CREATE TRIGGER orchestration_v2_turn_item_counts_insert
        AFTER INSERT ON orchestration_v2_projection_turn_items
        BEGIN
          INSERT INTO orchestration_v2_projection_turn_item_counts (thread_id, run_key, item_count)
          VALUES (new.thread_id, COALESCE(new.run_id, ''), 1)
          ON CONFLICT (thread_id, run_key) DO UPDATE SET item_count = item_count + 1;
        END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_turn_item_counts_update
        AFTER UPDATE OF thread_id, run_id ON orchestration_v2_projection_turn_items
        WHEN old.thread_id IS NOT new.thread_id OR old.run_id IS NOT new.run_id
        BEGIN
          UPDATE orchestration_v2_projection_turn_item_counts SET item_count = item_count - 1
          WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '');
          DELETE FROM orchestration_v2_projection_turn_item_counts
          WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '') AND item_count <= 0;
          INSERT INTO orchestration_v2_projection_turn_item_counts (thread_id, run_key, item_count)
          VALUES (new.thread_id, COALESCE(new.run_id, ''), 1)
          ON CONFLICT (thread_id, run_key) DO UPDATE SET item_count = item_count + 1;
        END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_turn_item_counts_delete
        AFTER DELETE ON orchestration_v2_projection_turn_items
        BEGIN
          UPDATE orchestration_v2_projection_turn_item_counts SET item_count = item_count - 1
          WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '');
          DELETE FROM orchestration_v2_projection_turn_item_counts
          WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '') AND item_count <= 0;
        END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_thread_item_counts_count_insert
        AFTER INSERT ON orchestration_v2_projection_turn_item_counts
        WHEN new.run_key = ''
          OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE run_id = new.run_key)
        BEGIN
          INSERT INTO orchestration_v2_projection_thread_item_counts (thread_id, item_count)
          VALUES (new.thread_id, new.item_count)
          ON CONFLICT (thread_id) DO UPDATE SET item_count = item_count + excluded.item_count;
        END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_thread_item_counts_count_update
        AFTER UPDATE ON orchestration_v2_projection_turn_item_counts
        BEGIN
          UPDATE orchestration_v2_projection_thread_item_counts
          SET item_count = item_count - old.item_count
          WHERE thread_id = old.thread_id
            AND (old.run_key = ''
              OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE run_id = old.run_key));
          INSERT INTO orchestration_v2_projection_thread_item_counts (thread_id, item_count)
          SELECT new.thread_id, new.item_count
          WHERE new.run_key = ''
            OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE run_id = new.run_key)
          ON CONFLICT (thread_id) DO UPDATE SET item_count = item_count + excluded.item_count;
          DELETE FROM orchestration_v2_projection_thread_item_counts
          WHERE thread_id = old.thread_id AND item_count <= 0;
        END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_thread_item_counts_count_delete
        AFTER DELETE ON orchestration_v2_projection_turn_item_counts
        WHEN old.run_key = ''
          OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE run_id = old.run_key)
        BEGIN
          UPDATE orchestration_v2_projection_thread_item_counts
          SET item_count = item_count - old.item_count
          WHERE thread_id = old.thread_id;
          DELETE FROM orchestration_v2_projection_thread_item_counts
          WHERE thread_id = old.thread_id AND item_count <= 0;
        END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_thread_item_counts_run_insert
        AFTER INSERT ON orchestration_v2_projection_runs
        BEGIN
          INSERT INTO orchestration_v2_projection_thread_item_counts (thread_id, item_count)
          SELECT thread_id, COUNT(*)
          FROM orchestration_v2_projection_turn_items
          WHERE run_id = new.run_id
          GROUP BY thread_id
          ON CONFLICT (thread_id) DO UPDATE SET item_count = item_count + excluded.item_count;
        END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_thread_item_counts_run_delete
        AFTER DELETE ON orchestration_v2_projection_runs
        BEGIN
          UPDATE orchestration_v2_projection_thread_item_counts
          SET item_count = item_count - (
            SELECT COUNT(*)
            FROM orchestration_v2_projection_turn_items item
            WHERE item.run_id = old.run_id
              AND item.thread_id = orchestration_v2_projection_thread_item_counts.thread_id
          )
          WHERE thread_id IN (
            SELECT thread_id FROM orchestration_v2_projection_turn_items WHERE run_id = old.run_id
          );
          DELETE FROM orchestration_v2_projection_thread_item_counts
          WHERE item_count <= 0 AND thread_id IN (
            SELECT thread_id FROM orchestration_v2_projection_turn_items WHERE run_id = old.run_id
          );
        END
  `;
});
