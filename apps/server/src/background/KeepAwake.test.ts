import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  events as testEvents,
  runFixture,
  subagentFixture,
  turnItemFixture,
} from "../orchestration-v2/testkit/OrchestrationBuilders.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as KeepAwake from "./KeepAwake.ts";

describe("KeepAwake.holdWhileWanted", () => {
  it.effect("keeps one hold across a gap shorter than the grace and releases after it", () =>
    Effect.gen(function* () {
      const wanted = yield* Queue.unbounded<boolean>();
      const transitions = yield* Queue.unbounded<"held" | "released">();
      const hold = Effect.acquireRelease(Queue.offer(transitions, "held"), () =>
        Queue.offer(transitions, "released"),
      ).pipe(Effect.andThen(Effect.never), Effect.scoped);
      yield* KeepAwake.holdWhileWanted(Stream.fromQueue(wanted), hold, "60 seconds").pipe(
        Effect.forkScoped,
      );

      yield* Queue.offer(wanted, true);
      expect(yield* Queue.take(transitions)).toBe("held");

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(wanted, true);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.size(transitions)).toBe(0);

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.take(transitions)).toBe("released");
      expect(yield* Queue.size(transitions)).toBe(0);
    }),
  );
});

it.effect("subscribes to runs only while enabled and reads a new snapshot on reactivation", () =>
  Effect.gen(function* () {
    const enabled = yield* Queue.unbounded<boolean>();
    const states = yield* Queue.unbounded<boolean>();
    const closed = yield* Queue.unbounded<void>();
    let subscriptions = 0;
    const active = Stream.suspend(() => {
      subscriptions++;
      return Stream.succeed(subscriptions === 1).pipe(
        Stream.concat(Stream.never),
        Stream.ensuring(Queue.offer(closed, undefined)),
      );
    });
    yield* KeepAwake.activeWhileEnabled(Stream.fromQueue(enabled), active).pipe(
      Stream.runForEach((busy) => Queue.offer(states, busy)),
      Effect.forkScoped,
    );
    yield* Queue.offer(enabled, false);
    expect(yield* Queue.take(states)).toBe(false);
    expect(subscriptions).toBe(0);
    yield* Queue.offer(enabled, true);
    expect(yield* Queue.take(states)).toBe(true);
    yield* Queue.offer(enabled, false);
    yield* Queue.take(closed);
    expect(yield* Queue.take(states)).toBe(false);
    yield* Queue.offer(enabled, true);
    expect(yield* Queue.take(states)).toBe(false);
    expect(subscriptions).toBe(2);
  }),
);

describe("KeepAwake.inhibitorCommand", () => {
  it("runs PowerShell by its System32 path on Windows", () => {
    expect(
      KeepAwake.inhibitorCommand("win32", 1, false, { SYSTEMROOT: String.raw`D:\Windows` })
        ?.command,
    ).toBe(String.raw`D:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
  });
});

const at = "2026-09-01T00:00:00.000Z";

const insertThread = Effect.fnUntraced(function* (id: string, deleted: boolean, payload = "{}") {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, created_at, updated_at, deleted_at, payload_json
    ) VALUES (${id}, 'project-1', ${id}, ${at}, ${at}, ${deleted ? at : null}, ${payload})
  `;
});

const insertAgent = Effect.fnUntraced(function* (
  id: string,
  threadId: string,
  origin: OrchestrationV2Subagent["origin"],
  status: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json
    ) VALUES (${id}, ${threadId}, 'node', 'claudeAgent', ${origin}, ${status}, ${at}, '{}')
  `;
});

const insertRun = Effect.fnUntraced(function* (id: string, ordinal: number, status: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json
    ) VALUES (${id}, 'thread-1', ${ordinal}, 'codex', ${status}, ${at}, '{}')
  `;
});

describe("KeepAwake.hasActiveWork", () => {
  it.effect("only preparing, starting, and running runs keep the machine awake", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* insertRun("run-completed", 1, "completed");
      yield* insertRun("run-queued", 2, "queued");
      yield* insertRun("run-waiting", 3, "waiting");
      expect(yield* KeepAwake.hasActiveWork).toBe(false);

      for (const [index, status] of (["preparing", "starting", "running"] as const).entries()) {
        const id = `run-${status}`;
        yield* insertRun(id, 4 + index, status);
        expect(yield* KeepAwake.hasActiveWork).toBe(true);
        yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${id}`;
        expect(yield* KeepAwake.hasActiveWork).toBe(false);
      }
    }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
  );

  it.effect("holds for background tasks the agent waits on, except on a deleted thread", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const insertProviderThread = (id: string, payload: string) => sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES (${id}, ${`thread-${id}`}, 'claudeAgent', 'idle', ${at}, ${payload})
      `;
      const roster = (...pendingBackgroundTasks: ReadonlyArray<object>) =>
        JSON.stringify({ pendingBackgroundTasks });

      yield* insertProviderThread("finished", roster());
      yield* insertProviderThread("unreadable", "{broken");
      // A background command the agent does not wait on is usually a dev server.
      yield* insertProviderThread(
        "dev-server",
        roster({ kind: "command", taskId: "task-0" }, { kind: "monitor", taskId: "task-1" }),
      );
      // A deleted thread's tasks are never cleared, since restart recovery skips deleted threads.
      yield* insertThread("thread-deleted", true);
      yield* insertProviderThread("deleted", roster({ kind: "subagent", taskId: "task-2" }));
      expect(yield* KeepAwake.hasActiveWork).toBe(false);

      for (const task of [
        { kind: "command", taskId: "task-3", awaited: true },
        { kind: "subagent", taskId: "task-4" },
        { kind: "background_task", taskId: "task-5" },
      ]) {
        yield* insertProviderThread("held", roster(task));
        expect(yield* KeepAwake.hasActiveWork).toBe(true);
        yield* sql`DELETE FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = 'held'`;
        expect(yield* KeepAwake.hasActiveWork).toBe(false);
      }
    }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
  );

  it.effect("holds for a running native subagent, but not for a pull request watch", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* insertThread("deleted", true);
      yield* insertThread(
        "live",
        false,
        JSON.stringify({ pullRequests: [{ number: 1, watch: { checksPending: true } }] }),
      );
      yield* insertThread("archived", false);
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at} WHERE thread_id = 'archived'`;
      yield* insertAgent("archived-owner", "archived", "provider_native", "running");
      yield* insertAgent("deleted-owner", "deleted", "provider_native", "running");
      yield* insertAgent("app-owned", "live", "app_owned", "running");
      yield* insertAgent("settled", "live", "provider_native", "completed");
      expect(yield* KeepAwake.hasActiveWork).toBe(false);

      yield* insertAgent("native", "live", "provider_native", "running");
      expect(yield* KeepAwake.hasActiveWork).toBe(true);

      const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
      yield* KeepAwake.hasActiveWork.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      expect(statements).toHaveLength(1);
      const [query, params] = statements[0]!;
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
        params,
      ))
        .map((row) => row.detail)
        .join("\n");
      expect(plan).toContain(
        "SEARCH orchestration_v2_projection_runs USING COVERING INDEX orchestration_v2_projection_runs_recovery_idx",
      );
      expect(plan).toContain("orchestration_v2_projection_provider_threads_pending_tasks_idx");
      expect(plan).toContain("orchestration_v2_projection_subagents_running_native_idx");
    }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
  );
});

it.effect("follows work to its end past a large unrelated event and repeated progress", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-1");
    const streamFailed = yield* Deferred.make<void>();
    const signals = yield* Queue.unbounded<boolean>();
    yield* (yield* KeepAwake.activeWork).pipe(
      Stream.runForEach((busy) => Queue.offer(signals, busy)),
      Effect.provide(
        Logger.layer(
          [
            Logger.make(
              ({ logLevel }) =>
                logLevel === "Warn" && Deferred.doneUnsafe(streamFailed, Effect.void),
            ),
          ],
          { mergeWithExisting: false },
        ),
      ),
      Effect.forkScoped,
    );
    const next = Effect.raceFirst(
      Queue.take(signals),
      Deferred.await(streamFailed).pipe(Effect.as("stream failed" as const)),
    );
    const publish = (...events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      store.appendAgentEvents({ events }).pipe(Effect.flatMap(store.publishCommitted));
    expect(yield* next).toBe(false);

    const providerInstanceId = ProviderInstanceId.make("claudeAgent");
    const runId = RunId.make("run-1");
    const run = (id: string, status: OrchestrationV2Run["status"]) =>
      testEvents.runUpdated({
        id: `event:${id}`,
        occurredAt: now,
        payload: runFixture({
          id: runId,
          threadId,
          modelSelection: { instanceId: providerInstanceId, model: "claude-opus-5" },
          userMessageId: MessageId.make("message-1"),
          status,
          queuePosition: null,
          requestedAt: now,
        }),
      });
    const agent = (id: string, status: OrchestrationV2Subagent["status"], workState?: "paused") =>
      testEvents.subagentUpdated({
        id: `event:${id}`,
        occurredAt: now,
        payload: subagentFixture({
          id: NodeId.make("agent-1"),
          threadId,
          runId,
          parentNodeId: NodeId.make("node-1"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId,
          prompt: "Review the change.",
          ...(workState === undefined ? {} : { workState }),
          status,
          updatedAt: now,
        }),
      });

    // The command is over the live buffer's byte budget on its own.
    yield* insertRun(runId, 1, "running");
    yield* publish(
      testEvents.turnItemUpdated({
        id: "event:large-tool-output",
        occurredAt: now,
        payload: turnItemFixture({
          type: "command_execution",
          id: TurnItemId.make("tool:large"),
          threadId,
          runId: null,
          nodeId: null,
          ordinal: 1,
          status: "running",
          input: "x".repeat(9 * 1024 * 1024),
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        }),
      }),
      run("run-started", "running"),
    );
    expect(yield* next).toBe(true);

    // The run ends while its agent keeps going, and only the agent's end is read again.
    yield* insertThread(threadId, false);
    yield* insertAgent("agent-1", threadId, "provider_native", "running");
    yield* publish(agent("agent-started", "running"));
    expect(yield* next).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
    yield* publish(run("run-ended", "completed"));
    expect(yield* next).toBe(true);
    yield* publish(agent("agent-progress-1", "running"), agent("agent-progress-2", "running"));
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed'`;
    yield* publish(agent("agent-ended", "completed"));
    expect(yield* next).toBe(false);
    // Reads for the progress notes would have queued more signals before this one.
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'running'`;
    yield* publish(agent("agent-resumed", "running"));
    expect(yield* next).toBe(true);
    expect(yield* Queue.size(signals)).toBe(0);

    // A paused agent still reports running, but its projected status follows workState.
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'paused'`;
    yield* publish(agent("agent-paused", "running", "paused"));
    expect(yield* next).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'running'`;
    yield* publish(agent("agent-restarted", "running"));
    expect(yield* next).toBe(true);
  }).pipe(
    Effect.provide(
      OrchestrationEventStore.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory)),
    ),
  ),
);
