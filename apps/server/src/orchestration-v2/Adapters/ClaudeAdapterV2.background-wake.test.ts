import * as NodePath from "node:path";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { beforeEach, vi } from "vite-plus/test";
import {
  type OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { backgroundWorkHoldsCompletion } from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import { CLAUDE_DEFAULT_INSTANCE_ID } from "./ClaudeAdapterV2.testkit.ts";
import { ClaudeAgentSdkQueryRunnerError } from "./claudeQueryErrors.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import {
  makeStubClaudeQueryRunner,
  makeStubClaudeQuery,
  DEFAULT_CLAUDE_SETTINGS,
  CLAUDE_TEST_MODEL_SELECTION,
  CLAUDE_TEST_RESTART_MODEL_SELECTION,
  CLAUDE_TEST_RUNTIME_POLICY,
  makeClaudeTestTurnInput,
  WAKE_NATIVE_SESSION,
  WAKE_TASK_ID,
  WAKE_TOOL_USE_ID,
  WAKE_TASK_DESCRIPTION,
  WAKE_SUMMARY,
  WAKE_ASSISTANT_TEXT,
  WAKE_RESULT_TEXT,
  claudeSdkFrame,
  wakeTaskStarted,
  makeAssistantTextFrame,
  makeAssistantErrorFrame,
  makeResultFrame,
  turnOneResult,
  wakeNotification,
  wakeAssistant,
  wakeTurnInit,
  wakeResult,
  STALE_TASK_NOTIFICATION_RESULT_TEXT,
  staleTaskNotificationResult,
  makeChangeSignal,
  yieldTicks,
  makeWakeHarnessWithOptions,
  makeWakeHarness,
  providerThreadRosterEvents,
  scheduleWakeupFrames,
  startScheduleWakeupTurn,
  makeSubagentTaskStartedFrame,
} from "./ClaudeAdapterV2.testkit.ts";
import { provideAdapterTestServices } from "./adapterTestServices.testkit.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const sdk = await importOriginal<typeof ClaudeSdk>();
  return { ...sdk, query: vi.fn(sdk.query), resolveSettings: vi.fn() };
});

beforeEach(() => {
  vi.mocked(ClaudeSdk.resolveSettings).mockReset().mockResolvedValue({
    effective: {},
    provenance: {},
    sources: [],
  });
});

describe("ClaudeAdapterV2 background wake turns", () => {
  it.effect(
    "uses task_started as an incremental roster fallback, keeps its tool call, and clears internal work on empty snapshot",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const emptyRoster = claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [],
          uuid: "00000000-0000-4000-8000-000000000202",
          session_id: WAKE_NATIVE_SESSION,
        });

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-roster-fallback"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "assistant",
            message: {
              model: "claude-sonnet-4-6",
              id: "msg_background_command",
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: WAKE_TOOL_USE_ID,
                  name: "Bash",
                  input: {
                    command: "python3 audit.py > audit.log 2>&1",
                    run_in_background: true,
                  },
                },
              ],
            },
            parent_tool_use_id: null,
            uuid: "background-command-launch",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        // Claude moves a long foreground command to the background mid-turn.
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "assistant",
            message: {
              model: "claude-sonnet-4-6",
              id: "msg_foreground_command",
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "toolu_moved_build",
                  name: "Bash",
                  input: { command: "vp run build" },
                },
              ],
            },
            parent_tool_use_id: null,
            uuid: "foreground-command-launch",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: "moved-build",
            tool_use_id: "toolu_moved_build",
            description: "vp run build",
            is_backgrounded: false,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000205",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [
              { task_id: WAKE_TASK_ID, task_type: "local_bash", description: "Audit" },
              { task_id: "moved-build", task_type: "local_bash", description: "vp run build" },
            ],
            uuid: "00000000-0000-4000-8000-000000000206",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        // A sleep is a timer the agent ends its turn on, so a restart must wake it.
        const sleeps = [
          ["timer", "sleep 1740; date", true],
          ["computed_timer", "sleep $((29 * 60)); date", true],
          ["quoted_timer", 'sleep "60" && date', true],
          ["single_quoted_timer", "sleep '60'; date", true],
          ["quoted_computed_timer", 'sleep "$((29 * 60))"; date', true],
          ["expanded_timer", 'sleep "${DELAY:-60}"; date', true],
          ["unit_timer", 'sleep 5m && echo "Time to check the build"', true],
          ["quoted_note_timer", 'sleep 60 && echo "Timer finished; check build"', true],
          ["endless_sleep", "sleep infinity", false],
          ["delayed_server", "sleep 5 && npm run dev", false],
          ["substituted_server", 'sleep 60; echo "$(npm run dev)"', false],
        ] as const;
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "assistant",
            message: {
              model: "claude-sonnet-4-6",
              id: "msg_background_timer",
              type: "message",
              role: "assistant",
              content: sleeps.map(([taskId, command]) => ({
                type: "tool_use",
                id: `toolu_${taskId}`,
                name: "Bash",
                input: { command, run_in_background: true },
              })),
            },
            parent_tool_use_id: null,
            uuid: "background-timer-launch",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        for (const [index, [taskId]] of sleeps.entries()) {
          yield* Queue.offer(
            harness.sdkMessages,
            claudeSdkFrame({
              type: "system",
              subtype: "task_started",
              task_id: taskId,
              tool_use_id: `toolu_${taskId}`,
              description: "Wait before the next check",
              is_backgrounded: true,
              task_type: "local_bash",
              uuid: `00000000-0000-4000-8000-00000000021${index}`,
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        }
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.awaitTerminal(1);

        const afterStart = providerThreadRosterEvents(harness.events).filter(
          (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
        );
        assert.isAtLeast(afterStart.length, 1);
        const started = (afterStart.at(-1)?.providerThread.pendingBackgroundTasks ?? [])[0];
        assert.equal(started?.taskId, WAKE_TASK_ID);
        assert.equal(started?.nativeItemId, WAKE_TOOL_USE_ID);
        assert.deepEqual(
          (afterStart.at(-1)?.providerThread.pendingBackgroundTasks ?? []).map((task) => [
            task.taskId,
            task.awaited === true,
          ]),
          [
            [WAKE_TASK_ID, false],
            ["moved-build", false],
            ...sleeps.map(([taskId, , awaited]) => [taskId, awaited]),
          ],
        );

        const command = harness.events.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.nativeItemRef?.nativeId === WAKE_TOOL_USE_ID,
        );
        assert.equal(command?.type, "turn_item.updated");
        if (command?.type !== "turn_item.updated") return;
        const details = {
          command: "python3 audit.py > audit.log 2>&1",
          itemId: command.turnItem.id,
        };
        assert.deepInclude(afterStart.at(-1)?.providerThread.pendingBackgroundTasks?.[0], details);
        const movedCommand = harness.events.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "toolu_moved_build",
        );
        assert.equal(movedCommand?.type, "turn_item.updated");
        if (movedCommand?.type !== "turn_item.updated") return;
        assert.deepInclude(afterStart.at(-1)?.providerThread.pendingBackgroundTasks?.[1], {
          taskId: "moved-build",
          command: "vp run build",
          itemId: movedCommand.turnItem.id,
        });
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [{ task_id: WAKE_TASK_ID, task_type: "local_bash", description: "Audit" }],
            uuid: "background-command-snapshot",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        assert.deepInclude(
          providerThreadRosterEvents(harness.events).at(-1)?.providerThread
            .pendingBackgroundTasks?.[0],
          details,
        );

        // A foreground command that later moves to the background keeps its tool call too.
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: "moved-shell",
            tool_use_id: "toolu_moved_shell",
            description: "Foreground build",
            is_backgrounded: false,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000204",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [
              {
                task_id: "subagent-shell",
                task_type: "local_bash",
                description: "sleep 150",
                parent_task_id: "agent-1",
              },
              {
                task_id: WAKE_TASK_ID,
                task_type: "local_bash",
                description: WAKE_TASK_DESCRIPTION,
              },
              {
                task_id: "moved-shell",
                task_type: "local_bash",
                description: "Foreground build",
              },
            ],
            uuid: "00000000-0000-4000-8000-000000000203",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* harness.until(() =>
          providerThreadRosterEvents(harness.events).some(
            (event) =>
              event.providerThread.pendingBackgroundTasks?.[0]?.parentTaskId === "agent-1" &&
              event.providerThread.pendingBackgroundTasks[1]?.nativeItemId === WAKE_TOOL_USE_ID &&
              event.providerThread.pendingBackgroundTasks[2]?.nativeItemId === "toolu_moved_shell",
          ),
        );

        yield* harness.offerAndWait(emptyRoster);
        assert.include(
          (
            providerThreadRosterEvents(harness.events).at(-1)?.providerThread
              .pendingBackgroundTasks ?? []
          ).map((task) => task.taskId),
          WAKE_TASK_ID,
        );
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(provideAdapterTestServices),
  );

  it.effect("marks a running task awaited while the session is stuck on another message", () =>
    Effect.gen(function* () {
      const stuck = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeWakeHarnessWithOptions({
        onSessionInit: () =>
          Deferred.succeed(stuck, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-busy-wait"),
          text: "Run the tests in the background.",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: WAKE_TASK_ID, task_type: "local_bash", description: "Run tests" }],
          uuid: "00000000-0000-4000-8000-000000000311",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Queue.offer(harness.sdkMessages, wakeTurnInit);
      yield* Deferred.await(stuck);

      const wait = (taskIds: ReadonlyArray<string>) =>
        harness.runtime.awaitBackgroundTasks!({
          providerThread: harness.providerThread,
          taskIds,
          awaited: true,
        });
      const awaitedIds = () =>
        (
          providerThreadRosterEvents(harness.events).at(-1)?.providerThread
            .pendingBackgroundTasks ?? []
        ).flatMap((task) => (task.awaited === true ? [task.taskId] : []));
      assert.deepStrictEqual(yield* wait([WAKE_TASK_ID]), { matched: [WAKE_TASK_ID] });
      assert.deepStrictEqual(awaitedIds(), []);
      // An ID the session has not listed waits for its answer.
      const unlisted = yield* wait(["not-listed"]).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      assert.isUndefined(unlisted.pollUnsafe());

      yield* Deferred.succeed(release, undefined);
      assert.deepStrictEqual(yield* Fiber.join(unlisted), { matched: [] });
      yield* harness.until(() => awaitedIds().includes(WAKE_TASK_ID));
    }).pipe(provideAdapterTestServices),
  );

  it.effect("does not match a wait on a task that stops with its foreground subagent", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-foreground-owned-wait"),
          text: "Run tests in subagents.",
          attachments: [],
        }),
      );
      const agentStarted = (taskId: string, toolUseId: string, isBackgrounded: boolean) =>
        claudeSdkFrame({
          type: "system",
          subtype: "task_started",
          task_id: taskId,
          tool_use_id: toolUseId,
          description: taskId,
          subagent_type: "general-purpose",
          task_type: "local_agent",
          is_backgrounded: isBackgrounded,
          uuid: `start-${toolUseId}`,
          session_id: WAKE_NATIVE_SESSION,
        });
      const shell = (taskId: string, parentTaskId?: string) => ({
        task_id: taskId,
        task_type: "local_bash",
        description: taskId,
        ...(parentTaskId === undefined ? {} : { parent_task_id: parentTaskId }),
      });
      yield* harness.offerAndWait(agentStarted("foreground-agent", "toolu_foreground", false));
      yield* harness.offerAndWait(agentStarted("background-agent", "toolu_background", true));
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [
            shell("root-shell"),
            shell("background-owned", "background-agent"),
            shell("foreground-owned", "foreground-agent"),
          ],
          uuid: "00000000-0000-4000-8000-000000000321",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const wait = (taskIds: ReadonlyArray<string>, needsUserAction = false) =>
        harness.runtime.awaitBackgroundTasks!({
          providerThread: harness.providerThread,
          taskIds,
          awaited: true,
          needsUserAction,
        });
      assert.deepStrictEqual(yield* wait(["root-shell", "background-owned", "foreground-owned"]), {
        matched: ["root-shell", "background-owned"],
      });
      const refused = { matched: [], unmatchedKind: "foreground_subagent" as const };
      // The mark stays, for a moved subagent that waits on the user after the main run ended.
      assert.deepStrictEqual(yield* wait(["foreground-owned"], true), refused);
      yield* harness.until(
        () =>
          providerThreadRosterEvents(harness.events)
            .at(-1)
            ?.providerThread.pendingBackgroundTasks?.some(
              (task) => task.taskId === "foreground-owned" && task.needsUserAction === true,
            ) === true,
      );
      // A steer moves the subagent to the background, but its tasks still stop with it.
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "task_updated",
          task_id: "foreground-agent",
          patch: { is_backgrounded: true },
          uuid: "00000000-0000-4000-8000-000000000322",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      assert.deepStrictEqual(yield* wait(["foreground-owned"]), refused);
      // A resumed subagent runs in the background, so its tasks outlive its turn.
      yield* harness.offerAndWait(agentStarted("foreground-agent", "toolu_resume", true));
      assert.deepStrictEqual(yield* wait(["foreground-owned"]), {
        matched: ["foreground-owned"],
      });
    }).pipe(provideAdapterTestServices),
  );

  it.effect("holds only the background tasks the agent marks awaited, until they end", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      const awaitBackgroundTasks = harness.runtime.awaitBackgroundTasks;
      if (awaitBackgroundTasks === undefined) {
        throw new Error("Claude adapter runtime must expose awaitBackgroundTasks.");
      }
      const roster = (tasks: ReadonlyArray<string>, uuid: string) =>
        claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: tasks.map((taskId) => ({
            task_id: taskId,
            task_type: "local_bash",
            description: taskId,
          })),
          uuid,
          session_id: WAKE_NATIVE_SESSION,
        });
      const nextRoster = Effect.fn("nextRoster")(function* (
        matches: (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) => boolean,
      ) {
        while (true) {
          const { providerThread } = yield* Queue.take(harness.providerThreadReceipts);
          const tasks = providerThread.pendingBackgroundTasks ?? [];
          if (matches(tasks)) return tasks;
        }
      });
      const marks = (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) =>
        tasks.map((task) => [task.taskId, task.awaited === true, task.needsUserAction === true]);

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-awaited-roster"),
          text: "Run the tests in the background and the dev server.",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        roster([WAKE_TASK_ID, "dev-server"], "00000000-0000-4000-8000-000000000301"),
      );
      yield* nextRoster((tasks) => tasks.length === 2);

      const marked = yield* awaitBackgroundTasks({
        providerThread: harness.providerThread,
        taskIds: [WAKE_TASK_ID, "already-finished"],
        awaited: true,
        needsUserAction: true,
      });
      assert.deepStrictEqual(marked.matched, [WAKE_TASK_ID]);
      assert.deepStrictEqual(
        marks(yield* nextRoster((tasks) => tasks.some((task) => task.awaited === true))),
        [
          [WAKE_TASK_ID, true, true],
          ["dev-server", false, false],
        ],
      );
      // A replacing level rebuilds every entry; the mark must survive it.
      yield* Queue.offer(
        harness.sdkMessages,
        roster(["dev-server", WAKE_TASK_ID], "00000000-0000-4000-8000-000000000302"),
      );
      assert.deepStrictEqual(
        marks(yield* nextRoster((tasks) => tasks[0]?.taskId === "dev-server")),
        [
          ["dev-server", false, false],
          [WAKE_TASK_ID, true, true],
        ],
      );

      // Once the task ends, a reused id starts unmarked.
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({ ...wakeNotification, uuid: "00000000-0000-4000-8000-000000000303" }),
      );
      yield* nextRoster((tasks) => tasks.length === 1);
      yield* Queue.offer(
        harness.sdkMessages,
        roster(["dev-server", WAKE_TASK_ID], "00000000-0000-4000-8000-000000000304"),
      );
      assert.deepStrictEqual(marks(yield* nextRoster((tasks) => tasks.length === 2)), [
        ["dev-server", false, false],
        [WAKE_TASK_ID, false, false],
      ]);

      yield* awaitBackgroundTasks({
        providerThread: harness.providerThread,
        taskIds: ["dev-server"],
        awaited: true,
      });
      assert.deepStrictEqual(
        marks(yield* nextRoster((tasks) => tasks.some((task) => task.awaited === true))),
        [
          ["dev-server", true, false],
          [WAKE_TASK_ID, false, false],
        ],
      );
      const wait = {
        providerThread: harness.providerThread,
        taskIds: ["dev-server"],
        awaited: true,
      };
      yield* awaitBackgroundTasks({ ...wait, needsUserAction: true });
      assert.isTrue((yield* nextRoster(() => true))[0]?.needsUserAction);
      yield* awaitBackgroundTasks(wait);
      assert.deepStrictEqual(marks(yield* nextRoster(() => true))[0], ["dev-server", true, false]);
      yield* awaitBackgroundTasks({ ...wait, needsUserAction: true });
      assert.isTrue((yield* nextRoster(() => true))[0]?.needsUserAction);
      const released = yield* awaitBackgroundTasks({
        providerThread: harness.providerThread,
        taskIds: ["dev-server"],
        awaited: false,
      });
      assert.deepStrictEqual(released.matched, ["dev-server"]);
      assert.deepStrictEqual(
        marks(yield* nextRoster((tasks) => !tasks.some((task) => task.awaited === true))),
        [
          ["dev-server", false, false],
          [WAKE_TASK_ID, false, false],
        ],
      );
      yield* Queue.offer(harness.sdkMessages, turnOneResult);
      yield* Queue.take(harness.terminalReceipts);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("keeps a running Claude monitor typed after many newer monitors end", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      let frameNumber = 0;
      const nextUuid = () => `00000000-0000-4000-8000-${String(++frameNumber).padStart(12, "0")}`;
      const monitorFrames = (index: number) => {
        const taskId = `monitor-task-${index}`;
        const toolUseId = `toolu_monitor_${index}`;
        const description = `Monitor ${index}`;
        return {
          taskId,
          start: [
            claudeSdkFrame({
              type: "assistant",
              message: {
                model: "claude-sonnet-4-6",
                id: `msg_monitor_${index}`,
                type: "message",
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: toolUseId,
                    name: "Monitor",
                    input: { description, command: "sleep 8 && echo MONITOR_DONE" },
                  },
                ],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 1 },
              },
              parent_tool_use_id: null,
              uuid: nextUuid(),
              session_id: WAKE_NATIVE_SESSION,
            }),
            claudeSdkFrame({
              type: "system",
              subtype: "task_started",
              task_id: taskId,
              tool_use_id: toolUseId,
              description,
              is_backgrounded: true,
              task_type: "local_bash",
              uuid: nextUuid(),
              session_id: WAKE_NATIVE_SESSION,
            }),
            claudeSdkFrame({
              type: "user",
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: toolUseId,
                    content: `Monitor started (task ${taskId}).`,
                  },
                ],
              },
              parent_tool_use_id: null,
              uuid: nextUuid(),
              session_id: WAKE_NATIVE_SESSION,
              tool_use_result: { taskId, persistent: false },
            }),
          ],
          end: claudeSdkFrame({
            type: "system",
            subtype: "task_notification",
            task_id: taskId,
            tool_use_id: toolUseId,
            status: "completed",
            output_file: `/tmp/claude-replay/tasks/${taskId}.output`,
            summary: `Monitor "${description}" stream ended`,
            uuid: nextUuid(),
            session_id: WAKE_NATIVE_SESSION,
          }),
        };
      };

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-many-monitors"),
          text: "Watch the deploy, then re-arm short watches.",
          attachments: [],
        }),
      );
      const longRunning = monitorFrames(0);
      for (const frame of longRunning.start) {
        yield* Queue.offer(harness.sdkMessages, frame);
      }
      for (let index = 1; index <= 65; index++) {
        const monitor = monitorFrames(index);
        for (const frame of monitor.start) {
          yield* Queue.offer(harness.sdkMessages, frame);
        }
        yield* Queue.offer(harness.sdkMessages, monitor.end);
      }
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [
            {
              task_id: longRunning.taskId,
              task_type: "local_bash",
              description: "Monitor 0",
            },
          ],
          uuid: nextUuid(),
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: nextUuid(), result: "Watching." }),
      );
      yield* harness.awaitTerminal(1);

      const roster = providerThreadRosterEvents(harness.events).at(-1)?.providerThread
        .pendingBackgroundTasks;
      const monitorItem = harness.events.find(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "toolu_monitor_0",
      );
      assert.equal(monitorItem?.type, "turn_item.updated");
      if (monitorItem?.type !== "turn_item.updated") return;
      assert.deepEqual(roster, [
        {
          taskId: longRunning.taskId,
          kind: "monitor",
          awaited: true,
          description: "Monitor 0",
          nativeItemId: "toolu_monitor_0",
          command: "sleep 8 && echo MONITOR_DONE",
          itemId: monitorItem.turnItem.id,
          sourceThreadId: harness.threadId,
        },
      ]);
      assert.isDefined(harness.runtime.awaitBackgroundTasks);
      const released = yield* harness.runtime.awaitBackgroundTasks!({
        providerThread: harness.providerThread,
        taskIds: [longRunning.taskId],
        awaited: false,
      });
      assert.deepEqual(released.matched, [longRunning.taskId]);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [
            { task_id: longRunning.taskId, task_type: "local_bash", description: "Monitor 0" },
          ],
          uuid: nextUuid(),
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      assert.equal(
        providerThreadRosterEvents(harness.events).at(-1)?.providerThread
          .pendingBackgroundTasks?.[0]?.awaited,
        undefined,
      );
    }).pipe(provideAdapterTestServices),
  );

  // Claude 2.1.323 wakes a session per Monitor event with only init, assistant and a
  // task-notification result; just the Monitor's end sends a task_notification frame.
  it.effect.each([
    { monitorWake: "ends with its own result", laterWake: "ends with its own result" },
    { monitorWake: "ends with its own result", laterWake: "is absorbed by a user turn" },
    { monitorWake: "is absorbed by a user turn", laterWake: "is absorbed by a user turn" },
  ] as const)(
    "tags a Claude Monitor event wake as a monitor update (it $monitorWake, later wake $laterWake)",
    ({ monitorWake, laterWake }) =>
      Effect.gen(function* () {
        const absorbed = laterWake === "is absorbed by a user turn";
        const monitorWakeAbsorbed = monitorWake === "is absorbed by a user turn";
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const taskId = "bi5kfx7xp";
        const toolUseId = "toolu_monitor_events";

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-monitor-event"),
            text: "Watch the mutation run and report each survivor.",
            attachments: [],
          }),
        );
        for (const frame of [
          claudeSdkFrame({
            type: "assistant",
            message: {
              model: "claude-sonnet-4-6",
              id: "msg_monitor_events",
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: toolUseId,
                  name: "Monitor",
                  input: { description: "line monitor", command: "./mutate.sh" },
                },
              ],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            },
            parent_tool_use_id: null,
            uuid: "00000000-0000-4000-8000-000000000901",
            session_id: WAKE_NATIVE_SESSION,
          }),
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: taskId,
            tool_use_id: toolUseId,
            description: "line monitor",
            is_backgrounded: true,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000902",
            session_id: WAKE_NATIVE_SESSION,
          }),
          claudeSdkFrame({
            type: "user",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: toolUseId,
                  content: `Monitor started (task ${taskId}). You will be notified on each event.`,
                },
              ],
            },
            parent_tool_use_id: null,
            uuid: "00000000-0000-4000-8000-000000000903",
            session_id: WAKE_NATIVE_SESSION,
            tool_use_result: { taskId, persistent: false },
          }),
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000904", result: "STARTED" }),
        ]) {
          yield* Queue.offer(harness.sdkMessages, frame);
        }
        yield* harness.awaitTerminal(1);

        yield* harness.offerAndWait(wakeTurnInit);
        yield* harness.offerAndWait(
          makeAssistantTextFrame({
            uuid: "00000000-0000-4000-8000-000000000905",
            text: "Covered. Waiting for the rest.",
          }),
        );
        yield* harness.awaitContinuation(1);

        const notification = harness.continuationRequests[0]?.notification;
        assert.deepEqual(
          { source: notification?.source, outcome: notification?.outcome },
          { source: { kind: "monitor" }, outcome: "updated" },
        );

        let settled = 1;
        // Claude folds a prompt into the wake turn it already opened, so one result ends both.
        const absorbWithUserTurn = Effect.fnUntraced(function* (result: SDKMessage) {
          settled += 1;
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make(`attempt-claude-monitor-event-user-${settled}`),
              text: "Any survivors yet?",
              attachments: [],
              providerTurnOrdinal: settled,
            }),
          );
          yield* harness.until(() => harness.offeredMessages.length === settled);
          yield* Queue.offer(harness.sdkMessages, result);
          yield* harness.awaitTerminal(settled);
        });
        const monitorWakeResult = makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000906",
          result: "Covered. Waiting for the rest.",
          ...(monitorWakeAbsorbed ? {} : { origin: { kind: "task-notification" } as const }),
        });
        if (monitorWakeAbsorbed) yield* absorbWithUserTurn(monitorWakeResult);
        else yield* harness.offerAndWait(monitorWakeResult);

        // A wake buffered behind the queued Monitor continuation must not run under its tag.
        for (const frame of [
          claudeSdkFrame({
            type: "system",
            subtype: "init",
            uuid: "00000000-0000-4000-8000-000000000907",
            session_id: WAKE_NATIVE_SESSION,
          }),
          makeAssistantTextFrame({
            uuid: "00000000-0000-4000-8000-000000000908",
            text: "Scheduled answer.",
          }),
        ]) {
          yield* harness.offerAndWait(frame);
        }
        const laterResult = makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000909",
          result: absorbed ? "No survivors yet." : "Scheduled answer.",
        });
        if (absorbed) yield* absorbWithUserTurn(laterResult);
        else yield* harness.offerAndWait(laterResult);
        const assistantTexts = () =>
          harness.events.flatMap((event) =>
            event.type === "message.updated" && event.message.role === "assistant"
              ? [event.message.text]
              : [],
          );
        const startContinuation = (attempt: string, providerTurnOrdinal: number) =>
          harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make(attempt),
              text: "Background task completed.",
              attachments: [],
              providerTurnOrdinal,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
            }),
          );
        yield* startContinuation("attempt-claude-monitor-event-2", settled + 1);
        yield* harness.awaitTerminal(settled + 1);
        assert.notInclude(assistantTexts(), "Scheduled answer.");
        yield* harness.awaitContinuation(2);
        // With no result of its own in the buffer, the later wake reads as another Monitor event.
        assert.equal(
          harness.continuationRequests[1]?.notification?.source.kind,
          absorbed ? "monitor" : undefined,
        );

        yield* startContinuation("attempt-claude-monitor-event-3", settled + 2);
        yield* harness.awaitTerminal(settled + 2);
        assert.equal(harness.terminalEvents()[settled + 1]?.status, "completed");
        assert.include(assistantTexts(), "Scheduled answer.");
        assert.lengthOf(harness.continuationRequests, 2);
        assert.deepInclude(
          providerThreadRosterEvents(harness.events).at(-1)?.providerThread
            .pendingBackgroundTasks?.[0],
          { taskId, kind: "monitor", awaited: true },
        );
      }).pipe(provideAdapterTestServices),
  );

  const publishedRoster = (harness: Effect.Success<typeof makeWakeHarness>) =>
    providerThreadRosterEvents(harness.events).at(-1)?.providerThread.pendingBackgroundTasks ?? [];

  it.effect.each([
    { rescheduled: false, firedAfter: "60 seconds" },
    { rescheduled: true, firedAfter: "60 seconds" },
    // Claude fires one-shot wakeups early, so the wake init can precede scheduledFor.
    { rescheduled: false, firedAfter: "30 seconds" },
  ] as const)(
    "a fired ScheduleWakeup holds completion only while its wake turn reschedules (rescheduled=$rescheduled, fired after $firedAfter)",
    ({ rescheduled, firedAfter }) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* startScheduleWakeupTurn(harness);
        assert.isTrue(backgroundWorkHoldsCompletion(publishedRoster(harness)));
        assert.isTrue(
          yield* harness.hasPendingBackgroundWork,
          "a wakeup past the idle timeout must keep the session from being released",
        );

        yield* TestClock.adjust(firedAfter);
        yield* harness.offerAndWait(wakeTurnInit);
        yield* harness.awaitContinuation(1);
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-schedule-wakeup-2"),
            text: "say WOKE",
            attachments: [],
            providerTurnOrdinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        if (rescheduled) {
          for (const frame of scheduleWakeupFrames({
            toolUseId: "toolu_schedule_wakeup_2",
            uuids: ["00000000-0000-4000-8000-000000002201", "00000000-0000-4000-8000-000000002202"],
            toolInput: { delaySeconds: 60, prompt: "say WOKE", reason: "loop", noop: false },
            scheduledFor: DateTime.toEpochMillis(now) + 60_000,
          })) {
            yield* harness.offerAndWait(frame);
          }
        }
        yield* harness.offerAndWait(
          makeAssistantTextFrame({ uuid: "00000000-0000-4000-8000-000000002203", text: "WOKE" }),
        );
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002204", result: "WOKE" }),
        );
        yield* harness.awaitTerminal(2);
        assert.equal(harness.terminalEvents()[1]?.status, "completed");
        assert.equal(backgroundWorkHoldsCompletion(publishedRoster(harness)), rescheduled);
        assert.equal(yield* harness.hasPendingBackgroundWork, rescheduled);
      }).pipe(provideAdapterTestServices),
  );

  // Frame order from a Claude Code 2.1.355 session whose MCP call outlasted its foreground limit.
  it.effect("shows a backgrounded MCP call as a background task, not a subagent", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const TOOL_USE_ID = "toolu-mcp-export";
      let sequence = 0;
      const system = (frame: object) =>
        claudeSdkFrame({
          type: "system",
          ...frame,
          uuid: `mcp-task-${++sequence}`,
          session_id: WAKE_NATIVE_SESSION,
        });
      const task = {
        task_id: "kmybut6vz",
        run_id: "0mxzlhz6z-307bd2e3",
        description: "files/export",
        task_type: "mcp_task",
      };
      const progress = (summary: string) =>
        system({
          ...task,
          subtype: "task_progress",
          tool_use_id: TOOL_USE_ID,
          usage: { total_tokens: 0, tool_uses: 0, duration_ms: 9 },
          summary,
        });
      const startTurn = Effect.fnUntraced(function* (ordinal: number, continuation: boolean) {
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-claude-mcp-task-${ordinal}`),
            text: "Export the docs.",
            attachments: [],
            providerTurnOrdinal: ordinal,
            ...(continuation
              ? {
                  messageCreatedBy: "agent" as const,
                  messageCreationSource: "provider" as const,
                }
              : {}),
          }),
        );
      });

      yield* startTurn(1, false);
      for (const frame of [
        system({ subtype: "background_tasks_changed", tasks: [task] }),
        system({ ...task, subtype: "task_started", tool_use_id: TOOL_USE_ID }),
        progress("5s"),
        makeResultFrame({ uuid: "mcp-task-launched", result: "STARTED" }),
      ]) {
        yield* harness.offerAndWait(frame);
      }
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      assert.deepEqual(publishedRoster(harness), [
        {
          taskId: task.task_id,
          kind: "background_task",
          description: "files/export",
          nativeItemId: TOOL_USE_ID,
        },
      ]);

      // Its progress reaches both an idle thread and a later turn.
      yield* harness.offerAndWait(progress("10s"));
      yield* startTurn(2, false);
      yield* harness.offerAndWait(progress("15s"));
      yield* harness.offerAndWait(makeResultFrame({ uuid: "mcp-task-later", result: "Noon." }));
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      assert.isTrue(yield* harness.hasPendingBackgroundWork);

      for (const frame of [
        system({
          ...task,
          subtype: "task_notification",
          tool_use_id: TOOL_USE_ID,
          status: "completed",
          output_file: "/tmp/kmybut6vz.output",
          summary: "files/export",
        }),
        system({ subtype: "background_tasks_changed", tasks: [] }),
        wakeTurnInit,
      ]) {
        yield* harness.offerAndWait(frame);
      }
      const continuation = yield* Queue.take(harness.continuationReceipts);
      assert.deepEqual(continuation.notification, {
        source: { kind: "background_task" },
        outcome: "completed",
        summary: 'Background task "files/export" finished',
      });
      yield* startTurn(3, true);
      yield* harness.offerAndWait(makeResultFrame({ uuid: "mcp-task-done", result: "DONE" }));
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      assert.deepEqual(publishedRoster(harness), []);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      assert.isFalse(harness.events.some((event) => event.type === "subagent.updated"));
    }).pipe(provideAdapterTestServices),
  );

  it.effect("a user turn before the wakeup fires keeps the pending wakeup's hold", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* startScheduleWakeupTurn(harness);
      yield* TestClock.adjust("10 seconds");
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-schedule-wakeup-user"),
          text: "What time is it?",
          attachments: [],
          providerTurnOrdinal: 2,
        }),
      );
      yield* harness.offerAndWait(wakeTurnInit);
      yield* harness.offerAndWait(
        makeAssistantTextFrame({ uuid: "00000000-0000-4000-8000-000000002401", text: "Noon." }),
      );
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002402", result: "Noon." }),
      );
      yield* harness.awaitTerminal(2);
      assert.equal(harness.terminalEvents()[1]?.status, "completed");
      assert.isTrue(backgroundWorkHoldsCompletion(publishedRoster(harness)));
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("a task notification waking Claude just before the wakeup keeps its hold", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-schedule-wakeup-task"),
          text: "Run the build in the background and check back in two minutes.",
          attachments: [],
        }),
      );
      yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
      for (const frame of scheduleWakeupFrames({
        toolUseId: "toolu_schedule_wakeup_fallback",
        uuids: ["00000000-0000-4000-8000-000000002501", "00000000-0000-4000-8000-000000002502"],
        toolInput: { delaySeconds: 120, prompt: "check the build", reason: "fallback" },
        scheduledFor: DateTime.toEpochMillis(now) + 120_000,
      })) {
        yield* Queue.offer(harness.sdkMessages, frame);
      }
      yield* Queue.offer(harness.sdkMessages, turnOneResult);
      yield* harness.awaitTerminal(1);

      yield* TestClock.adjust("60 seconds");
      // Claude runs an empty turn for the notification and opens the real one right after,
      // both before the wake run attaches.
      yield* harness.offerAndWait(wakeNotification);
      yield* Queue.offer(harness.sdkMessages, wakeTurnInit);
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000002503",
          result: "",
          numTurns: 0,
          origin: { kind: "task-notification" },
          terminalReason: null,
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000002504" }),
      );
      yield* harness.awaitContinuation(1);
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-schedule-wakeup-task-2"),
          text: "Background task completed.",
          attachments: [],
          providerTurnOrdinal: 2,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
        }),
      );
      yield* harness.offerAndWait(wakeAssistant);
      yield* harness.offerAndWait(wakeResult);
      yield* harness.awaitTerminal(2);
      assert.equal(harness.terminalEvents()[1]?.status, "completed");
      assert.isTrue(
        backgroundWorkHoldsCompletion(publishedRoster(harness)),
        "the wakeup is still pending after the task notification's wake turn",
      );
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([{ emptyResult: true }, { emptyResult: false }])(
    "an early wakeup after an idle task notification releases its hold (empty result: $emptyResult)",
    ({ emptyResult }) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-schedule-wakeup-notified"),
            text: "Run the build in the background and check back in two minutes.",
            attachments: [],
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        for (const frame of scheduleWakeupFrames({
          toolUseId: "toolu_schedule_wakeup_notified",
          uuids: ["00000000-0000-4000-8000-000000002601", "00000000-0000-4000-8000-000000002602"],
          toolInput: { delaySeconds: 120, prompt: "check the build", reason: "fallback" },
          scheduledFor: DateTime.toEpochMillis(now) + 120_000,
        })) {
          yield* Queue.offer(harness.sdkMessages, frame);
        }
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.awaitTerminal(1);

        yield* TestClock.adjust("10 seconds");
        yield* harness.offerAndWait(wakeNotification);
        if (emptyResult) {
          yield* harness.offerAndWait(
            makeResultFrame({
              uuid: "00000000-0000-4000-8000-000000002603",
              result: "",
              numTurns: 0,
              origin: { kind: "task-notification" },
              terminalReason: null,
            }),
          );
        }

        yield* TestClock.adjust("80 seconds");
        yield* harness.offerAndWait(wakeTurnInit);
        yield* harness.awaitContinuation(1);
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-schedule-wakeup-notified-2"),
            text: "check the build",
            attachments: [],
            providerTurnOrdinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        yield* harness.offerAndWait(
          makeAssistantTextFrame({
            uuid: "00000000-0000-4000-8000-000000002604",
            text: "Built.",
          }),
        );
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002605", result: "Built." }),
        );
        yield* harness.awaitTerminal(2);
        assert.equal(harness.terminalEvents()[1]?.status, "completed");
        assert.isFalse(backgroundWorkHoldsCompletion(publishedRoster(harness)));
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(provideAdapterTestServices),
  );

  it.effect("a failed turn on a live Claude process keeps the pending wakeup's hold", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* startScheduleWakeupTurn(
        harness,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000002103",
          result: "API Error: 529 overloaded",
          subtype: "error_during_execution",
          isError: true,
          errors: ["API Error: 529 overloaded"],
          terminalReason: "model_error",
        }),
      );
      assert.equal(harness.terminalEvents()[0]?.status, "failed");
      assert.isTrue(backgroundWorkHoldsCompletion(publishedRoster(harness)));
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
    }).pipe(provideAdapterTestServices),
  );

  // An API error fails the turn, but the CLI process and its background tasks keep running.
  const liveProcessFailedResult = makeResultFrame({
    uuid: "00000000-0000-4000-8000-000000000311",
    result: "API Error: 502 Bad Gateway",
    isError: true,
    apiErrorStatus: 502,
    terminalReason: "api_error",
  });

  it.effect("keeps background tasks waitable after a turn fails on a live process", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const awaitBackgroundTasks = harness.runtime.awaitBackgroundTasks;
      if (awaitBackgroundTasks === undefined) {
        throw new Error("Claude adapter runtime must expose awaitBackgroundTasks.");
      }
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-failed-live-roster"),
          text: "Run the build in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
      yield* Queue.offer(harness.sdkMessages, liveProcessFailedResult);
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "failed");

      assert.deepStrictEqual(
        providerThreadRosterEvents(harness.events)
          .at(-1)
          ?.providerThread.pendingBackgroundTasks?.map((task) => task.taskId),
        [WAKE_TASK_ID],
      );
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
      const marked = yield* awaitBackgroundTasks({
        providerThread: harness.providerThread,
        taskIds: [WAKE_TASK_ID],
        awaited: true,
      });
      assert.deepStrictEqual(marked.matched, [WAKE_TASK_ID]);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("clears background tasks when the Claude process exits mid-turn", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-probe-exit"),
          text: "Run the build in the background.",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(wakeTaskStarted);
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
      yield* Queue.shutdown(harness.sdkMessages);
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "failed");
      assert.deepStrictEqual(
        providerThreadRosterEvents(harness.events)
          .at(-1)
          ?.providerThread.pendingBackgroundTasks?.map((task) => task.taskId) ?? [],
        [],
      );
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      yield* harness.until(() =>
        harness.events.some((event) => event.type === "background_work.lost"),
      );
      const outcome = harness.events.flatMap((event) =>
        event.type === "background_work.lost"
          ? [`lost:${event.tasks.map((task) => task.taskId).join()}`]
          : event.type === "turn.terminal"
            ? [event.status]
            : [],
      );
      assert.deepEqual(outcome, ["failed", `lost:${WAKE_TASK_ID}`]);
      assert.lengthOf(harness.continuationRequests, 0);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("wakes the idle thread when a task outlives a turn that failed on a live process", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-failed-live-wake"),
          text: "Run the build in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
      yield* Queue.offer(harness.sdkMessages, liveProcessFailedResult);
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "failed");

      yield* harness.offerAndWait(wakeNotification);
      yield* harness.offerAndWait(wakeAssistant);
      assert.deepStrictEqual(
        harness.continuationRequests.map((request) => request.detail),
        [WAKE_SUMMARY],
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect("ScheduleWakeup stop:true releases the pending wakeup's hold", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-schedule-wakeup-stop"),
          text: "Schedule a wakeup, then cancel it.",
          attachments: [],
        }),
      );
      const frames = [
        ...scheduleWakeupFrames({
          toolUseId: "toolu_schedule_wakeup_set",
          uuids: ["00000000-0000-4000-8000-000000002301", "00000000-0000-4000-8000-000000002302"],
          toolInput: { delaySeconds: 60, prompt: "say WOKE", reason: "wake", noop: false },
          scheduledFor: DateTime.toEpochMillis(now) + 60_000,
        }),
        ...scheduleWakeupFrames({
          toolUseId: "toolu_schedule_wakeup_stop",
          uuids: ["00000000-0000-4000-8000-000000002303", "00000000-0000-4000-8000-000000002304"],
          toolInput: { stop: true },
          scheduledFor: 0,
        }),
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002305", result: "Cancelled." }),
      ];
      for (const frame of frames) yield* Queue.offer(harness.sdkMessages, frame);
      yield* harness.awaitTerminal(1);
      assert.isFalse(backgroundWorkHoldsCompletion(publishedRoster(harness)));
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("Stop on a thread waiting for a ScheduleWakeup closes Claude and drops the hold", () =>
    Effect.gen(function* () {
      let closes = 0;
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) =>
          Effect.sync(() => {
            closes++;
          }).pipe(Effect.andThen(Queue.shutdown(sdkMessages))),
      });
      yield* startScheduleWakeupTurn(harness);
      const settledThread = providerThreadRosterEvents(harness.events).at(-1)?.providerThread;
      assert.isTrue(backgroundWorkHoldsCompletion(settledThread?.pendingBackgroundTasks ?? []));
      // The wakeup alone must not refuse a model or mode change.
      assert.isFalse(yield* harness.runtime.hasPendingBackgroundWorkForThread!(settledThread!));

      yield* harness.runtime.interruptTurn({
        providerThread: settledThread ?? harness.providerThread,
        providerTurnId: harness.terminalEvents()[0]!.providerTurnId,
        requestRuntimeRestart: true,
      });

      assert.equal(closes, 1, "the wakeup lives in the CLI process, so Stop must close it");
      yield* harness.until(() => publishedRoster(harness).length === 0);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("lets the native SDK acknowledge Stop before closing its own query", () =>
    Effect.gen(function* () {
      let closes = 0;
      let acknowledge = Effect.void;
      const harness = yield* makeWakeHarnessWithOptions({
        interrupt: Effect.suspend(() => {
          assert.equal(closes, 0);
          return acknowledge;
        }),
        close: (messages) =>
          Effect.sync(() => {
            closes++;
          }).pipe(Effect.andThen(Queue.shutdown(messages))),
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("graceful-stop"),
          text: "Work until stopped",
          attachments: [],
        }),
      );
      // Real Claude answers Stop with an error result for the running tool, then the result.
      acknowledge = harness
        .offerAndWait(
          claudeSdkFrame({
            type: "user",
            uuid: "00000000-0000-4000-8000-000000000619",
            session_id: WAKE_NATIVE_SESSION,
            parent_tool_use_id: null,
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tool-running-bash",
                  is_error: true,
                  content: "The user doesn't want to proceed with this tool use.",
                },
                {
                  type: "tool_result",
                  tool_use_id: "tool-failed-bash",
                  is_error: true,
                  content: "Process exited with code 1",
                },
              ],
            },
            tool_result_meta: [{ id: "tool-running-bash", non_execution_kind: "user-rejected" }],
          }),
        )
        .pipe(
          Effect.andThen(
            harness.offerAndWait(
              makeResultFrame({
                uuid: "00000000-0000-4000-8000-000000000620",
                result: "",
                subtype: "error_during_execution",
                errors: ["Error: Request was aborted."],
                terminalReason: "aborted_tools",
              }),
            ),
          ),
        );
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        ),
      );
      const active = harness.events.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      if (active?.type !== "provider_turn.updated")
        return yield* Effect.die("Missing running native turn");
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "assistant",
          uuid: "00000000-0000-4000-8000-000000000618",
          session_id: WAKE_NATIVE_SESSION,
          parent_tool_use_id: null,
          message: {
            id: "msg_running_bash",
            model: "claude-sonnet-4-6",
            type: "message",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "tool-running-bash",
                name: "Bash",
                input: { command: "sleep 60" },
              },
              {
                type: "tool_use",
                id: "tool-failed-bash",
                name: "Bash",
                input: { command: "exit 1" },
              },
            ],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        }),
      );
      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId: active.providerTurn.id,
        requestRuntimeRestart: true,
      });
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
      assert.equal(closes, 1);
      assert.lengthOf(harness.terminalEvents(), 1);
      const stoppedTool = harness.events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "tool-running-bash",
      );
      const failedTool = harness.events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "tool-failed-bash",
      );
      assert.equal(
        failedTool?.type === "turn_item.updated" ? failedTool.turnItem.status : undefined,
        "failed",
      );
      assert.equal(
        stoppedTool?.type === "turn_item.updated" ? stoppedTool.turnItem.status : undefined,
        "interrupted",
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect("bounds an unacknowledged native Stop and settles its turn once", () =>
    Effect.gen(function* () {
      let closes = 0;
      const interruptStarted = yield* Deferred.make<void>();
      const harness = yield* makeWakeHarnessWithOptions({
        interrupt: Deferred.succeed(interruptStarted, undefined).pipe(Effect.andThen(Effect.never)),
        close: (messages) =>
          Effect.sync(() => {
            closes++;
          }).pipe(Effect.andThen(Queue.shutdown(messages))),
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("unacknowledged-stop"),
          text: "Work until stopped",
          attachments: [],
        }),
      );
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        ),
      );
      const active = harness.events.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      if (active?.type !== "provider_turn.updated")
        return yield* Effect.die("Missing running native turn");
      const stop = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: active.providerTurn.id,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(interruptStarted);
      assert.equal(closes, 0);
      yield* TestClock.adjust("11 seconds");
      yield* Fiber.join(stop);
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
      assert.equal(closes, 1);
      assert.lengthOf(harness.terminalEvents(), 1);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("preserves settled background work until an explicit stop", () =>
    Effect.gen(function* () {
      let closes = 0;
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) =>
          Effect.sync(() => {
            closes++;
          }).pipe(Effect.andThen(Queue.shutdown(sdkMessages))),
      });
      const now = yield* DateTime.now;
      const attemptId = RunAttemptId.make("attempt-claude-settled-stop");
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId,
          text: "Run the build in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
      yield* Queue.offer(harness.sdkMessages, turnOneResult);
      yield* harness.awaitTerminal(1);
      const settledThread = providerThreadRosterEvents(harness.events).at(-1)?.providerThread;
      assert.equal(settledThread?.pendingBackgroundTasks?.[0]?.taskId, WAKE_TASK_ID);
      assert.isTrue(yield* harness.hasPendingBackgroundWork);

      const replacementAttempt = yield* harness.runtime
        .startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: {
              ...harness.providerThread,
              nativeThreadRef: {
                ...harness.providerThread.nativeThreadRef!,
                nativeId: "replacement-session",
              },
            },
            now,
            attemptId: RunAttemptId.make("attempt-claude-background-replacement"),
            text: "Continue in a fresh session.",
            attachments: [],
            providerTurnOrdinal: 2,
          }),
        )
        .pipe(Effect.result);
      assert.equal(replacementAttempt._tag, "Failure");
      assert.equal(closes, 0);
      assert.isTrue(yield* harness.hasPendingBackgroundWork);

      yield* harness.runtime.interruptTurn({
        providerThread: settledThread ?? harness.providerThread,
        providerTurnId: harness.terminalEvents()[0]!.providerTurnId,
        requestRuntimeRestart: true,
      });

      assert.equal(closes, 1, "Stop must close the CLI process that owns the task");
      yield* harness.until(
        () =>
          (providerThreadRosterEvents(harness.events).at(-1)?.providerThread.pendingBackgroundTasks
            ?.length ?? 0) === 0,
      );
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      assert.lengthOf(harness.continuationRequests, 0);
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    { teardown: "before Stop" as const },
    { teardown: "during Stop's interrupt write" as const },
  ])("Stop with session teardown $teardown does not fail on the closed CLI", ({ teardown }) =>
    Effect.gen(function* () {
      const sessionScope = yield* Scope.make();
      let queryClosed = false;
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) =>
          Effect.sync(() => {
            queryClosed = true;
          }).pipe(Effect.andThen(Queue.shutdown(sdkMessages))),
        interrupt: Effect.suspend(() =>
          teardown === "before Stop" ? Effect.void : Scope.close(sessionScope, Exit.void),
        ).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              queryClosed
                ? Effect.fail(
                    new ClaudeAgentSdkQueryRunnerError({
                      method: "interrupt",
                      cause: new Error("ProcessTransport is not ready for writing"),
                    }),
                  )
                : Effect.void,
            ),
          ),
        ),
      }).pipe(Scope.provide(sessionScope));
      const now = yield* DateTime.now;
      const attemptId = RunAttemptId.make("attempt-claude-closed-scope-stop");
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId,
          text: "Hand this thread off to a worktree.",
          attachments: [],
        }),
      );
      // A workspace handoff detaches the session, closing its scope while the turn streams.
      if (teardown === "before Stop") {
        yield* Scope.close(sessionScope, Exit.void);
        assert.isTrue(queryClosed);
      }

      const interrupted = yield* Effect.exit(
        harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CLAUDE_PROVIDER,
            nativeTurnId: `turn:${attemptId}`,
          }),
          requestRuntimeRestart: true,
        }),
      );

      assert.isTrue(Exit.isSuccess(interrupted), String(interrupted));
      assert.isTrue(queryClosed);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("a settled Stop leaves a turn that replaced the closing process alone", () =>
    Effect.gen(function* () {
      const changes = yield* makeChangeSignal;
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-v2-settled-stop-replaced-",
      });
      const processQueues: Array<Queue.Queue<SDKMessage>> = [];
      const firstCloseRequested = yield* Deferred.make<void>();
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CLAUDE_SETTINGS,
        environment: {},
        attachmentsDir,
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }).pipe(Effect.andThen(changes.notify)),
        },
        queryRunner: makeStubClaudeQueryRunner({
          allocateSessionId: Effect.succeed(WAKE_NATIVE_SESSION),
          open: () =>
            Effect.gen(function* () {
              const sdkMessages = yield* Queue.unbounded<SDKMessage>();
              const isFirstProcess = processQueues.length === 0;
              processQueues.push(sdkMessages);
              return makeStubClaudeQuery({
                messages: Stream.fromQueue(sdkMessages),
                close: isFirstProcess
                  ? Deferred.succeed(firstCloseRequested, undefined).pipe(Effect.asVoid)
                  : Queue.shutdown(sdkMessages),
              });
            }),
        }),
      });
      const threadId = ThreadId.make("thread-claude-settled-stop-replaced");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-settled-stop"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            events.push(event);
          }).pipe(Effect.andThen(changes.notify)),
        ),
        Effect.forkScoped,
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("Claude adapter runtime must expose hasPendingBackgroundWork.");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const terminals = () => events.filter((event) => event.type === "turn.terminal");
      const now = yield* DateTime.now;

      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-settled-stop-replaced-a"),
          text: "Run the build in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(processQueues[0]!, wakeTaskStarted);
      yield* Queue.offer(processQueues[0]!, turnOneResult);
      yield* changes.until(() => terminals().length === 1);
      const settledThread = providerThreadRosterEvents(events).at(-1)?.providerThread;
      const settledTurn = terminals()[0];
      assert.equal(settledThread?.pendingBackgroundTasks?.[0]?.taskId, WAKE_TASK_ID);

      const stop = yield* runtime
        .interruptTurn({
          providerThread: settledThread ?? providerThread,
          providerTurnId: settledTurn!.providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(firstCloseRequested);

      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread: { ...providerThread, status: "active" },
          now,
          attemptId: RunAttemptId.make("attempt-claude-settled-stop-replaced-b"),
          text: "Start another background build.",
          attachments: [],
          providerTurnOrdinal: 2,
          modelSelection: {
            ...CLAUDE_TEST_MODEL_SELECTION,
            model: "claude-haiku-4-5-20251001",
          },
        }),
      );
      assert.lengthOf(processQueues, 2);
      const replacementTaskId = "replacement-task";
      yield* Queue.offer(
        processQueues[1]!,
        claudeSdkFrame({
          ...wakeTaskStarted,
          task_id: replacementTaskId,
          uuid: "00000000-0000-4000-8000-000000000905",
        }),
      );
      yield* changes.until(
        () =>
          providerThreadRosterEvents(events).at(-1)?.providerThread.pendingBackgroundTasks?.[0]
            ?.taskId === replacementTaskId,
      );

      yield* Queue.shutdown(processQueues[0]!);
      yield* Fiber.join(stop);
      assert.isTrue(yield* hasPendingBackgroundWork);
      yield* yieldTicks(50);
      const latestThread = providerThreadRosterEvents(events).at(-1)?.providerThread;
      assert.equal(latestThread?.status, "active");
      assert.deepEqual(
        latestThread?.pendingBackgroundTasks?.map((task) => task.taskId),
        [replacementTaskId],
      );

      yield* Queue.offer(
        processQueues[1]!,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000906",
          result: "Started another build.",
        }),
      );
      yield* changes.until(() => terminals().length === 2);
      yield* Queue.offer(
        processQueues[1]!,
        claudeSdkFrame({
          ...wakeNotification,
          task_id: replacementTaskId,
          uuid: "00000000-0000-4000-8000-000000000907",
        }),
      );
      yield* Queue.offer(
        processQueues[1]!,
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-000000000908",
          text: WAKE_ASSISTANT_TEXT,
        }),
      );
      yield* changes.until(() => continuationRequests.length === 1);
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each(["full-access", "approval-required"] as const)(
    "keeps a queued wake turn's tool callback with its continuation in %s mode",
    (runtimeMode) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode,
          interactionMode: "default",
          cwd: "/workspace",
        });
        const firstAttempt = RunAttemptId.make("attempt-claude-wake-callback-1");
        const userAttempt = RunAttemptId.make("attempt-claude-wake-callback-2");
        const continuationAttempt = RunAttemptId.make("attempt-claude-wake-callback-3");
        const planToolUseId = "toolu_01WakePlanExitPlanMode";
        const planMarkdown = "# Wake plan\n\n1. Report the background result.";
        const stamp = (frame: SDKMessage, promptIndex: number) =>
          claudeSdkFrame({
            ...frame,
            user_message_uuid: harness.promptUuid(promptIndex),
          });
        const runOf = (attemptId: RunAttemptId) => RunId.make(`run-${attemptId}`);
        const planToolUse = claudeSdkFrame({
          type: "assistant",
          message: {
            model: "claude-sonnet-4-6",
            id: "msg_wake_plan",
            type: "message",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: planToolUseId,
                name: "ExitPlanMode",
                input: { plan: planMarkdown },
              },
            ],
          },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-000000000741",
          session_id: WAKE_NATIVE_SESSION,
        });
        const planToolResult = claudeSdkFrame({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: planToolUseId,
                content:
                  "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
                is_error: true,
              },
            ],
          },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-000000000742",
          session_id: WAKE_NATIVE_SESSION,
        });

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: firstAttempt,
            text: "Run the build in the background.",
            attachments: [],
            runtimePolicy,
          }),
        );
        yield* Queue.offer(harness.sdkMessages, stamp(wakeTaskStarted, 0));
        yield* Queue.offer(
          harness.sdkMessages,
          stamp(
            makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000740", result: "STARTED" }),
            0,
          ),
        );
        yield* harness.awaitTerminal(1);

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: userAttempt,
            text: "Reply with exactly: USER_REPLY",
            attachments: [],
            runtimePolicy,
            providerTurnOrdinal: 2,
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeNotification);
        // The SDK asks for permission only after streaming the tool_use.
        yield* harness.offerAndWait(planToolUse);
        const canUseTool = harness.getOpenedOptions()?.canUseTool;
        assert.isFunction(canUseTool);
        const callback = yield* Effect.promise(() =>
          canUseTool!(
            "ExitPlanMode",
            { plan: planMarkdown },
            {
              signal: new AbortController().signal,
              toolUseID: planToolUseId,
              requestId: "request-wake-plan",
            },
          ),
        );
        assert.equal(callback?.behavior, "deny");
        assert.include(
          callback?.behavior === "deny" ? callback.message : "",
          "The client captured your proposed plan",
        );
        yield* Queue.offer(harness.sdkMessages, planToolResult);
        yield* Queue.offer(harness.sdkMessages, wakeResult);
        yield* harness.awaitContinuation(1);

        yield* Queue.offer(
          harness.sdkMessages,
          stamp(
            makeAssistantTextFrame({
              uuid: "00000000-0000-4000-8000-000000000743",
              text: "USER_REPLY",
            }),
            1,
          ),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          stamp(
            makeResultFrame({
              uuid: "00000000-0000-4000-8000-000000000744",
              result: "USER_REPLY",
            }),
            1,
          ),
        );
        yield* harness.awaitTerminal(2);

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: continuationAttempt,
            text: "Background task completed.",
            attachments: [],
            runtimePolicy,
            providerTurnOrdinal: 3,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        yield* harness.awaitTerminal(3);

        const latestItems = new Map(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" ? [[String(event.turnItem.id), event.turnItem]] : [],
          ),
        );
        const planTool = [...latestItems.values()].find(
          (item) => item.type === "dynamic_tool" && item.nativeItemRef?.nativeId === planToolUseId,
        );
        const proposedPlans = [...latestItems.values()].filter(
          (item) => item.type === "proposed_plan",
        );
        const plans = harness.events.flatMap((event) =>
          event.type === "plan.updated" && event.plan.kind === "proposed_plan" ? [event.plan] : [],
        );
        const planToolRuns = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === planToolUseId &&
          event.turnItem.type === "dynamic_tool"
            ? [event.turnItem.runId]
            : [],
        );
        assert.isNotEmpty(planToolRuns);
        assert.isTrue(planToolRuns.every((runId) => runId === runOf(continuationAttempt)));
        assert.equal(planTool?.runId, runOf(continuationAttempt));
        assert.lengthOf(proposedPlans, 1);
        assert.equal(proposedPlans[0]?.runId, runOf(continuationAttempt));
        assert.isTrue(plans.length > 0);
        assert.isTrue(plans.every((plan) => plan.runId === runOf(continuationAttempt)));
        const userRunItems = [...latestItems.values()].filter(
          (item) => item.runId === runOf(userAttempt),
        );
        assert.deepEqual(
          userRunItems.map((item) => item.type),
          ["assistant_message"],
        );
      }).pipe(provideAdapterTestServices),
  );

  it.effect("buffers wake output and requests a single continuation run", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-1"),
          text: "Run the build in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
      yield* Queue.offer(harness.sdkMessages, turnOneResult);
      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
      assert.lengthOf(harness.continuationRequests, 0);

      yield* harness.offerAndWait(wakeNotification);
      assert.lengthOf(harness.continuationRequests, 0);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);

      yield* Queue.offer(harness.sdkMessages, wakeAssistant);
      yield* harness.awaitContinuation(1);
      assert.equal(harness.continuationRequests[0]?.threadId, harness.threadId);
      assert.equal(harness.continuationRequests[0]?.providerThreadId, harness.providerThread.id);
      assert.equal(harness.continuationRequests[0]?.driver, CLAUDE_PROVIDER);
      assert.equal(harness.continuationRequests[0]?.detail, WAKE_SUMMARY);

      yield* harness.offerAndWait(wakeResult);
      assert.lengthOf(harness.continuationRequests, 1);
      assert.lengthOf(harness.terminalEvents(), 1);
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
    }).pipe(provideAdapterTestServices),
  );

  it.effect(
    "replays a burst of buffered assistant frames once in order before the wake result",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const start = (ordinal: number) =>
          harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("burst-" + ordinal),
              text: "Run a build",
              attachments: [],
              providerTurnOrdinal: ordinal,
              ...(ordinal === 2
                ? { messageCreatedBy: "agent" as const, messageCreationSource: "provider" as const }
                : {}),
            }),
          );
        yield* start(1);
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.awaitTerminal(1);
        yield* harness.offerAndWait(wakeNotification);
        const texts = Array.from({ length: 128 }, (_, index) => "burst-" + index);
        for (const [index, text] of texts.entries()) {
          yield* Queue.offer(
            harness.sdkMessages,
            makeAssistantTextFrame({
              uuid: "00000000-0000-4000-8000-" + String(1000 + index).padStart(12, "0"),
              text,
            }),
          );
        }
        yield* harness.offerAndWait(wakeResult);
        yield* start(2);
        yield* harness.awaitTerminal(2);
        assert.deepEqual(
          harness.events.flatMap((e) =>
            e.type === "message.updated" && e.message.text.startsWith("burst-")
              ? [e.message.text]
              : [],
          ),
          texts,
        );
        assert.lengthOf(harness.continuationRequests, 1);
      }).pipe(provideAdapterTestServices),
  );

  it.effect("starts the wake run when Claude opens the wake turn, before its output", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-init-1"),
          text: "Run the build in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
      yield* Queue.offer(harness.sdkMessages, turnOneResult);
      yield* harness.awaitTerminal(1);

      yield* harness.offerAndWait(wakeNotification);
      assert.lengthOf(harness.continuationRequests, 0);
      yield* harness.offerAndWait(wakeTurnInit);
      assert.lengthOf(harness.continuationRequests, 1);
      assert.equal(harness.continuationRequests[0]?.detail, WAKE_SUMMARY);

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-init-2"),
          text: "Background task completed.",
          attachments: [],
          providerTurnOrdinal: 2,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
        }),
      );
      assert.lengthOf(harness.terminalEvents(), 1);

      yield* harness.offerAndWait(wakeAssistant);
      yield* harness.offerAndWait(wakeResult);
      yield* harness.awaitTerminal(2);
      assert.equal(harness.terminalEvents()[1]?.status, "completed");
      assert.lengthOf(harness.continuationRequests, 1);
      assert.isTrue(
        harness.events.some(
          (event) => event.type === "message.updated" && event.message.text === WAKE_RESULT_TEXT,
        ),
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect("offers a later wake after an earlier wake's continuation dispatch failed", () =>
    Effect.gen(function* () {
      const SECOND_TASK_ID = "b2ndwake";
      const SECOND_TOOL_USE_ID = "toolu_second_wake";
      const SECOND_SUMMARY = 'Background command "Second sleep" completed (exit code 0)';
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-dispatch-failed-1"),
          text: "Run two builds in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          ...wakeTaskStarted,
          task_id: SECOND_TASK_ID,
          tool_use_id: SECOND_TOOL_USE_ID,
          description: "Second sleep",
          uuid: "00000000-0000-4000-8000-000000000121",
        }),
      );
      yield* Queue.offer(harness.sdkMessages, turnOneResult);
      yield* harness.awaitTerminal(1);

      yield* harness.offerAndWait(wakeNotification);
      yield* harness.offerAndWait(wakeTurnInit);
      assert.lengthOf(harness.continuationRequests, 1);
      yield* harness.offerAndWait(wakeAssistant);
      yield* harness.offerAndWait(wakeResult);

      // A failed dispatch never attaches the wake turn; clearIfCurrent is the only release.
      const failed = harness.continuationRequests[0]!;
      assert.isDefined(failed.clearIfCurrent);
      yield* failed.clearIfCurrent!();
      yield* harness.until(
        () =>
          !(
            providerThreadRosterEvents(harness.events).at(-1)?.providerThread
              .pendingBackgroundTasks ?? []
          ).some((task) => task.taskId === WAKE_TASK_ID),
      );

      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...wakeNotification,
          task_id: SECOND_TASK_ID,
          tool_use_id: SECOND_TOOL_USE_ID,
          output_file: `/tmp/claude-replay/tasks/${SECOND_TASK_ID}.output`,
          summary: SECOND_SUMMARY,
          uuid: "00000000-0000-4000-8000-000000000123",
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000000124" }),
      );
      assert.lengthOf(harness.continuationRequests, 2);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("keeps a newer wake's output when a stale continuation request is cleared", () =>
    Effect.gen(function* () {
      const SECOND_TASK_ID = "b2ndwake";
      const SECOND_TOOL_USE_ID = "toolu_second_wake";
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-stale-clear-1"),
          text: "Run two builds in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          ...wakeTaskStarted,
          task_id: SECOND_TASK_ID,
          tool_use_id: SECOND_TOOL_USE_ID,
          description: "Second sleep",
          uuid: "00000000-0000-4000-8000-000000000131",
        }),
      );
      yield* Queue.offer(harness.sdkMessages, turnOneResult);
      yield* harness.awaitTerminal(1);

      yield* harness.offerAndWait(wakeNotification);
      yield* harness.offerAndWait(wakeTurnInit);
      assert.lengthOf(harness.continuationRequests, 1);
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-stale-clear-2"),
          text: "Background task completed.",
          attachments: [],
          providerTurnOrdinal: 2,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
        }),
      );
      yield* harness.offerAndWait(wakeAssistant);
      yield* harness.offerAndWait(wakeResult);
      yield* harness.awaitTerminal(2);

      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...wakeNotification,
          task_id: SECOND_TASK_ID,
          tool_use_id: SECOND_TOOL_USE_ID,
          output_file: `/tmp/claude-replay/tasks/${SECOND_TASK_ID}.output`,
          uuid: "00000000-0000-4000-8000-000000000133",
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000000134" }),
      );
      assert.lengthOf(harness.continuationRequests, 2);

      yield* harness.continuationRequests[0]!.onRunEndedWithoutStarting!();
      yield* harness.offerAndWait(
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-000000000135",
          text: "Second build done.",
        }),
      );
      yield* harness.offerAndWait(
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000136",
          result: "Second build done.",
          origin: { kind: "task-notification" },
        }),
      );
      assert.lengthOf(harness.continuationRequests, 2);
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-stale-clear-3"),
          text: "Background task completed.",
          attachments: [],
          providerTurnOrdinal: 3,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
        }),
      );
      yield* harness.awaitTerminal(3);
      assert.isTrue(
        harness.events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Second build done.",
        ),
        "clearing the first wake's request must not discard the second wake's output",
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect("offers the next wake when a cancelled wake's release arrives after it opened", () =>
    Effect.gen(function* () {
      const SECOND_TASK_ID = "b2ndwake";
      const SECOND_TOOL_USE_ID = "toolu_second_wake";
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-late-release"),
          text: "Run two builds in the background.",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(wakeTaskStarted);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...wakeTaskStarted,
          task_id: SECOND_TASK_ID,
          tool_use_id: SECOND_TOOL_USE_ID,
          uuid: "00000000-0000-4000-8000-000000000141",
        }),
      );
      yield* harness.offerAndWait(turnOneResult);
      yield* harness.awaitTerminal(1);

      yield* harness.offerAndWait(wakeNotification);
      yield* harness.offerAndWait(wakeTurnInit);
      yield* harness.offerAndWait(wakeAssistant);
      yield* harness.offerAndWait(wakeResult);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...wakeNotification,
          task_id: SECOND_TASK_ID,
          tool_use_id: SECOND_TOOL_USE_ID,
          uuid: "00000000-0000-4000-8000-000000000142",
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000000143" }),
      );
      assert.lengthOf(harness.continuationRequests, 1);

      yield* harness.continuationRequests[0]!.onRunEndedWithoutStarting!();
      yield* harness.offerAndWait(
        claudeSdkFrame({ ...wakeAssistant, uuid: "00000000-0000-4000-8000-000000000144" }),
      );
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000145", result: "Done." }),
      );
      assert.lengthOf(
        harness.continuationRequests,
        2,
        "the wake that opened before the cancelled wake's release must get its own continuation",
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect("does not offer a wake again when it is cancelled before its first root frame", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-early-cancel"),
          text: "Start an agent in the background.",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(claudeSdkFrame({ ...wakeTaskStarted, task_type: "local_agent" }));
      yield* harness.offerAndWait(turnOneResult);
      yield* harness.awaitTerminal(1);

      yield* harness.offerAndWait(wakeNotification);
      assert.lengthOf(harness.continuationRequests, 1);
      yield* harness.continuationRequests[0]!.onRunEndedWithoutStarting!();
      yield* harness.offerAndWait(wakeTurnInit);
      yield* harness.offerAndWait(wakeAssistant);
      yield* harness.offerAndWait(wakeResult);
      assert.lengthOf(
        harness.continuationRequests,
        1,
        "the cancelled wake must not be offered again",
      );

      yield* harness.offerAndWait(
        claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000000146" }),
      );
      assert.lengthOf(harness.continuationRequests, 2, "the next wake must be offered");
    }).pipe(provideAdapterTestServices),
  );

  it.effect("offers a later task's wake when a cancelled wake never opens", () =>
    Effect.gen(function* () {
      const SECOND_TASK_ID = "b2ndwake";
      const SECOND_TOOL_USE_ID = "toolu_second_wake";
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-never-opens"),
          text: "Start an agent and a build in the background.",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(claudeSdkFrame({ ...wakeTaskStarted, task_type: "local_agent" }));
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...wakeTaskStarted,
          task_id: SECOND_TASK_ID,
          tool_use_id: SECOND_TOOL_USE_ID,
          uuid: "00000000-0000-4000-8000-000000000151",
        }),
      );
      yield* harness.offerAndWait(turnOneResult);
      yield* harness.awaitTerminal(1);

      // Claude never opens a wake for the agent's notification.
      yield* harness.offerAndWait(wakeNotification);
      assert.lengthOf(harness.continuationRequests, 1);
      yield* harness.continuationRequests[0]!.onRunEndedWithoutStarting!();

      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...wakeNotification,
          task_id: SECOND_TASK_ID,
          tool_use_id: SECOND_TOOL_USE_ID,
          output_file: `/tmp/claude-replay/tasks/${SECOND_TASK_ID}.output`,
          uuid: "00000000-0000-4000-8000-000000000152",
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000000153" }),
      );
      yield* harness.offerAndWait(
        makeAssistantTextFrame({ uuid: "00000000-0000-4000-8000-000000000154", text: "Built." }),
      );
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000155", result: "Built." }),
      );
      assert.lengthOf(
        harness.continuationRequests,
        2,
        "the build's wake must get its own continuation",
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect("offers a cancelled wake once when an empty lifecycle result precedes its turn", () =>
    Effect.gen(function* () {
      const SECOND_TASK_ID = "b2ndwake";
      const SECOND_TOOL_USE_ID = "toolu_second_wake";
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-empty-lifecycle"),
          text: "Run two builds in the background.",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(wakeTaskStarted);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...wakeTaskStarted,
          task_id: SECOND_TASK_ID,
          tool_use_id: SECOND_TOOL_USE_ID,
          uuid: "00000000-0000-4000-8000-000000000171",
        }),
      );
      yield* harness.offerAndWait(turnOneResult);
      yield* harness.awaitTerminal(1);

      yield* harness.offerAndWait(wakeNotification);
      yield* harness.offerAndWait(wakeTurnInit);
      assert.lengthOf(harness.continuationRequests, 1);
      yield* harness.offerAndWait(
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000172",
          result: "",
          numTurns: 0,
          origin: { kind: "task-notification" },
          terminalReason: null,
        }),
      );
      yield* harness.continuationRequests[0]!.onRunEndedWithoutStarting!();
      yield* harness.offerAndWait(
        claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000000173" }),
      );
      yield* harness.offerAndWait(wakeAssistant);
      yield* harness.offerAndWait(wakeResult);
      assert.lengthOf(
        harness.continuationRequests,
        1,
        "the cancelled wake must not be offered again",
      );

      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...wakeNotification,
          task_id: SECOND_TASK_ID,
          tool_use_id: SECOND_TOOL_USE_ID,
          output_file: `/tmp/claude-replay/tasks/${SECOND_TASK_ID}.output`,
          uuid: "00000000-0000-4000-8000-000000000174",
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000000175" }),
      );
      assert.lengthOf(harness.continuationRequests, 2, "the next wake must be offered");
    }).pipe(provideAdapterTestServices),
  );

  it.effect("does not offer a cancelled wake again for its trailing empty lifecycle result", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-trailing-lifecycle"),
          text: "Run a build in the background.",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(wakeTaskStarted);
      yield* harness.offerAndWait(turnOneResult);
      yield* harness.awaitTerminal(1);

      yield* harness.offerAndWait(wakeNotification);
      yield* harness.offerAndWait(wakeTurnInit);
      yield* harness.offerAndWait(wakeAssistant);
      yield* harness.offerAndWait(wakeResult);
      yield* harness.offerAndWait(
        claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000000176" }),
      );
      yield* harness.offerAndWait(
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000177",
          result: "",
          numTurns: 0,
          origin: { kind: "task-notification" },
          terminalReason: null,
        }),
      );
      assert.lengthOf(harness.continuationRequests, 1);
      yield* harness.continuationRequests[0]!.onRunEndedWithoutStarting!();
      assert.lengthOf(
        harness.continuationRequests,
        1,
        "a lifecycle result after the cancelled wake must not open another continuation",
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each(["none", "before", "after", "sibling"] as const)(
    "keeps an exited background command on the roster until its wake run starts (empty level %s notification)",
    (emptyLevel) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const secondTaskId = "second-owed-wake";
        const taskIds = emptyLevel === "sibling" ? [WAKE_TASK_ID, secondTaskId] : [WAKE_TASK_ID];
        const wakeAttemptId = RunAttemptId.make("attempt-claude-wake-roster-2");
        const emptyRoster = claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [],
          uuid: "00000000-0000-4000-8000-000000000204",
          session_id: WAKE_NATIVE_SESSION,
        });

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-roster-1"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(wakeTaskStarted);
        if (emptyLevel === "sibling")
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...wakeTaskStarted,
              task_id: secondTaskId,
              tool_use_id: "toolu_second_owed_wake",
              uuid: "00000000-0000-4000-8000-000000000205",
            }),
          );
        const awaitBackgroundTasks = harness.runtime.awaitBackgroundTasks;
        assert.isDefined(awaitBackgroundTasks);
        yield* awaitBackgroundTasks!({
          providerThread: harness.providerThread,
          taskIds,
          awaited: true,
          needsUserAction: true,
        });
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.awaitTerminal(1);
        assert.isTrue(
          providerThreadRosterEvents(harness.events).at(-1)?.providerThread
            .pendingBackgroundTasks?.[0]?.needsUserAction,
        );
        const afterFirstTurn = harness.events.length;
        if (emptyLevel === "before" || emptyLevel === "sibling")
          yield* harness.offerAndWait(emptyRoster);
        yield* harness.offerAndWait(wakeNotification);
        if (emptyLevel === "after") yield* harness.offerAndWait(emptyRoster);
        // Query replacement reads the internal roster, which the exit already cleared.
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        yield* harness.offerAndWait(wakeTurnInit);
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: wakeAttemptId,
            text: "Background task completed.",
            attachments: [],
            providerTurnOrdinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        yield* harness.offerAndWait(wakeAssistant);
        yield* harness.offerAndWait(wakeResult);
        yield* harness.awaitTerminal(2);

        const wakeStart = harness.events.findIndex(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.runAttemptId === wakeAttemptId,
        );
        assert.isAbove(wakeStart, -1);
        const rosters = harness.events.flatMap((event, index) =>
          event.type === "provider_thread.updated" &&
          event.providerThread.id === harness.providerThread.id &&
          index >= afterFirstTurn
            ? [
                {
                  beforeWake: index < wakeStart,
                  pendingWork: event.pendingBackgroundWork === true,
                  taskIds: (event.providerThread.pendingBackgroundTasks ?? []).map((task) => [
                    task.taskId,
                    task.awaited === true,
                    task.needsUserAction === true,
                  ]),
                },
              ]
            : [],
        );
        assert.deepEqual(
          rosters.filter((roster) => roster.beforeWake).map((roster) => roster.taskIds),
          rosters
            .filter((roster) => roster.beforeWake)
            .map(() => taskIds.map((id) => [id, true, false])),
        );
        assert.isTrue(
          rosters.filter((roster) => roster.beforeWake).every((roster) => roster.pendingWork),
        );
        assert.deepEqual(
          rosters.at(-1)?.taskIds,
          emptyLevel === "sibling" ? [[secondTaskId, true, false]] : [],
        );
        if (emptyLevel === "sibling") {
          assert.isTrue(rosters.at(-1)?.pendingWork);
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...wakeNotification,
              task_id: secondTaskId,
              tool_use_id: "toolu_second_owed_wake",
              uuid: "00000000-0000-4000-8000-000000000206",
            }),
          );
          yield* harness.offerAndWait(
            claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000000207" }),
          );
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("attempt-claude-owed-sibling-3"),
              text: "Second command completed.",
              attachments: [],
              providerTurnOrdinal: 3,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
            }),
          );
          yield* harness.offerAndWait(
            makeAssistantTextFrame({
              uuid: "00000000-0000-4000-8000-000000000208",
              text: "Second command finished.",
            }),
          );
          yield* harness.offerAndWait(
            makeResultFrame({
              uuid: "00000000-0000-4000-8000-000000000209",
              result: "Second command finished.",
              origin: { kind: "task-notification" },
            }),
          );
          yield* harness.awaitTerminal(3);
          assert.deepEqual(
            providerThreadRosterEvents(harness.events).at(-1)?.providerThread
              .pendingBackgroundTasks,
            [],
          );
        }
      }).pipe(provideAdapterTestServices),
  );

  it.effect.each([true, false])(
    "carries a rejected wake rate limit into the continuation failure (event=%s)",
    (standaloneEvent) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const resetsAt = 1790298600;

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-limit-1"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* Queue.take(harness.terminalReceipts);

        yield* Queue.offer(harness.sdkMessages, wakeNotification);
        if (standaloneEvent) {
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "rate_limit_event",
              rate_limit_info: {
                status: "rejected",
                rateLimitType: "five_hour",
                resetsAt,
                overageStatus: "rejected",
              },
              uuid: "00000000-0000-4000-8000-000000000630",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        }
        assert.lengthOf(harness.continuationRequests, 0);
        yield* harness.offerAndWait(
          makeAssistantErrorFrame({
            uuid: "00000000-0000-4000-8000-000000000631",
            error: "rate_limit",
            apiErrorParams: {
              rate_limit_info: {
                status: "rejected",
                rateLimitType: "five_hour",
                // A conflicting embedded time must not replace the event for this window.
                resetsAt: standaloneEvent ? resetsAt + 3_600 : resetsAt,
              },
            },
          }),
        );
        assert.lengthOf(harness.continuationRequests, 1);
        yield* harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000632",
            result: "You've hit your session limit · resets 11:10am (Australia/Sydney)",
            isError: true,
            apiErrorStatus: 429,
            terminalReason: "api_error",
            origin: { kind: "task-notification" },
          }),
        );
        assert.lengthOf(harness.continuationRequests, 1);

        // An empty session-task lifecycle result arriving before T3 opens the
        // wake run must not replace the root's terminal usage-limit result.
        yield* harness.offerAndWait(wakeTurnInit);
        yield* harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000633",
            result: "",
            numTurns: 0,
            origin: { kind: "task-notification" },
            terminalReason: null,
          }),
        );

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-limit-2"),
            text: "Background task completed.",
            attachments: [],
            providerTurnOrdinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal?.status, "failed");
        if (terminal === undefined || terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "usage_limit");
        assert.equal(terminal.failure.resetAt, "2026-09-25T01:10:00.000Z");
        if (standaloneEvent) {
          const pause = yield* Queue.take(harness.systemNoticeReceipts);
          assert.equal(pause.turnItem.type, "system_notice");
          if (pause.turnItem.type !== "system_notice") return;
          assert.include(pause.turnItem.message, "This turn is paused until the 5-hour limit");
        }
      }).pipe(provideAdapterTestServices),
  );

  it.effect(
    "dates a buffered wake gateway limit from its arrival, not the continuation replay",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-gateway-1"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* Queue.take(harness.terminalReceipts);

        yield* Queue.offer(harness.sdkMessages, wakeNotification);
        yield* harness.offerAndWait(
          makeAssistantErrorFrame({
            uuid: "00000000-0000-4000-8000-000000000634",
            error: "server_error",
          }),
        );
        assert.lengthOf(harness.continuationRequests, 1);
        const arrivedAt = yield* DateTime.now;
        yield* harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000635",
            result:
              'API Error: 503 [cpa/claude-opus-5-5] [429]: {"type":"error","error":{"type":"rate_limit_error","message":"All credentials are cooling down"}} (reset after 2h54m21s)',
            isError: true,
            apiErrorStatus: 503,
            terminalReason: "api_error",
            origin: { kind: "task-notification" },
          }),
        );

        yield* TestClock.adjust("1 hour");
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-wake-gateway-2"),
            text: "Background task completed.",
            attachments: [],
            providerTurnOrdinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "usage_limit");
        assert.equal(
          terminal.failure.resetAt,
          DateTime.formatIso(
            DateTime.makeUnsafe(
              DateTime.toEpochMillis(arrivedAt) + (2 * 3_600 + 54 * 60 + 21) * 1_000,
            ),
          ),
        );
      }).pipe(provideAdapterTestServices),
  );

  it.effect("leaves buffered wake messages for the continuation queued behind a user turn", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const settingsPath = NodePath.join(directory, "settings.json");
      yield* fileSystem.writeFileString(settingsPath, "{}");
      const harness = yield* makeWakeHarnessWithOptions({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs: `--settings "${settingsPath}"` },
      });
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-4a"),
          text: "Run the build in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
      yield* Queue.offer(harness.sdkMessages, turnOneResult);
      yield* harness.awaitTerminal(1);
      yield* Queue.offer(harness.sdkMessages, wakeNotification);
      yield* Queue.offer(harness.sdkMessages, wakeResult);
      yield* harness.awaitContinuation(1);

      yield* fileSystem.remove(settingsPath);
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-4b"),
          text: "How is the build going?",
          attachments: [],
          providerTurnOrdinal: 2,
        }),
      );

      yield* harness.until(() => harness.offeredMessages.length === 2);
      assert.lengthOf(harness.terminalEvents(), 1);
      assert.isTrue(yield* harness.hasPendingBackgroundWork);

      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000105",
          result: "The build passed; nothing else pending.",
        }),
      );
      yield* harness.awaitTerminal(2);
      assert.equal(harness.terminalEvents()[1]?.status, "completed");
      assert.isFalse(
        harness.events.some(
          (event) => event.type === "message.updated" && event.message.text === WAKE_RESULT_TEXT,
        ),
      );

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-4c"),
          text: "Background task completed.",
          attachments: [],
          providerTurnOrdinal: 3,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
        }),
      );
      yield* harness.awaitTerminal(3);
      assert.equal(harness.terminalEvents()[2]?.status, "completed");
      assert.lengthOf(harness.offeredMessages, 2);
      assert.isTrue(
        harness.events.some(
          (event) => event.type === "message.updated" && event.message.text === WAKE_RESULT_TEXT,
        ),
      );
      assert.isFalse(
        harness.events.some(
          (event) =>
            event.type !== "provider_thread.updated" &&
            JSON.stringify(event).includes(WAKE_TASK_ID),
        ),
      );
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("settles a continuation whose wake turn a user turn absorbed", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-absorbed-1"),
          text: "Run the build in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
      yield* Queue.offer(harness.sdkMessages, wakeNotification);
      yield* Queue.offer(harness.sdkMessages, turnOneResult);
      yield* harness.awaitTerminal(1);
      yield* harness.offerAndWait(wakeTurnInit);
      yield* harness.offerAndWait(wakeAssistant);
      yield* harness.awaitContinuation(1);

      // Claude folds this prompt into the wake turn it already opened, so one result ends both.
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-absorbed-2"),
          text: "Any update on the pull request?",
          attachments: [],
          providerTurnOrdinal: 2,
        }),
      );
      yield* harness.until(() => harness.offeredMessages.length === 2);
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000140",
          result: "Checks passed and the pull request is up to date.",
        }),
      );
      yield* harness.awaitTerminal(2);

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-absorbed-3"),
          text: "Background task completed.",
          attachments: [],
          providerTurnOrdinal: 3,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
        }),
      );
      yield* harness.awaitTerminal(3);
      assert.equal(harness.terminalEvents()[2]?.status, "completed");
      assert.isTrue(
        harness.events.some(
          (event) => event.type === "message.updated" && event.message.text === WAKE_ASSISTANT_TEXT,
        ),
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each(["before", "after"] as const)(
    "offers a later wake when a wake a user turn absorbed is cancelled %s that turn ends",
    (cancelled) =>
      Effect.gen(function* () {
        const SECOND_TASK_ID = "b2ndwake";
        const SECOND_TOOL_USE_ID = "toolu_second_wake";
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-absorbed-cancel-1"),
            text: "Run two builds in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            ...wakeTaskStarted,
            task_id: SECOND_TASK_ID,
            tool_use_id: SECOND_TOOL_USE_ID,
            uuid: "00000000-0000-4000-8000-000000000191",
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeNotification);
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.awaitTerminal(1);
        yield* harness.offerAndWait(wakeTurnInit);
        yield* harness.offerAndWait(wakeAssistant);
        yield* harness.awaitContinuation(1);

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-absorbed-cancel-2"),
            text: "Any update on the pull request?",
            attachments: [],
            providerTurnOrdinal: 2,
          }),
        );
        yield* harness.until(() => harness.offeredMessages.length === 2);
        if (cancelled === "before") {
          yield* harness.continuationRequests[0]!.onRunEndedWithoutStarting!();
        }
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000192",
            result: "Checks passed and the pull request is up to date.",
          }),
        );
        yield* harness.awaitTerminal(2);
        if (cancelled === "after") {
          yield* harness.continuationRequests[0]!.onRunEndedWithoutStarting!();
        }

        yield* harness.offerAndWait(
          claudeSdkFrame({
            ...wakeNotification,
            task_id: SECOND_TASK_ID,
            tool_use_id: SECOND_TOOL_USE_ID,
            output_file: `/tmp/claude-replay/tasks/${SECOND_TASK_ID}.output`,
            uuid: "00000000-0000-4000-8000-000000000193",
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000000194" }),
        );
        assert.lengthOf(harness.continuationRequests, 2, "the later wake must be offered");
      }).pipe(provideAdapterTestServices),
  );

  it.effect("ignores a zero-turn task-notification origin result during a normal user turn", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      const probeAssistantText = "Probe after stale task-notification result.";
      const recoveryAssistantText = "Recovered after the interrupt; continuing.";
      const staleResultText = STALE_TASK_NOTIFICATION_RESULT_TEXT;
      const hasMessageText = (text: string) =>
        harness.events.some(
          (event) => event.type === "message.updated" && event.message.text === text,
        );

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-stale-notif-1"),
          text: "Continue after interrupt.",
          attachments: [],
        }),
      );
      yield* harness.until(() => harness.offeredMessages.length === 1);

      // After interrupt recovery, stale task notifications and their results can precede the root stream.
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "task_notification",
          task_id: "task-stale-stopped",
          tool_use_id: "toolu-stale-stopped",
          status: "stopped",
          output_file: "/tmp/task-stale-stopped.log",
          summary: "",
          uuid: "00000000-0000-4000-8000-000000000107",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Queue.offer(harness.sdkMessages, staleTaskNotificationResult);
      yield* Queue.offer(
        harness.sdkMessages,
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-00000000010a",
          text: probeAssistantText,
        }),
      );

      yield* harness.until(() => hasMessageText(probeAssistantText));
      assert.lengthOf(harness.terminalEvents(), 0);
      assert.isFalse(hasMessageText(staleResultText));

      yield* Queue.offer(
        harness.sdkMessages,
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-000000000108",
          text: recoveryAssistantText,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000109",
          result: recoveryAssistantText,
        }),
      );

      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      assert.isTrue(hasMessageText(recoveryAssistantText));
      assert.isFalse(hasMessageText(staleResultText));
    }).pipe(provideAdapterTestServices),
  );

  it.effect(
    "emits one interrupted terminal for a positive task-notification result racing interrupt",
    () =>
      Effect.gen(function* () {
        const closeGate = yield* Deferred.make<void>();
        const testScope = yield* Scope.Scope;
        yield* Scope.addFinalizer(testScope, Deferred.succeed(closeGate, undefined));
        const interruptStarted = yield* Deferred.make<void>();
        const harness = yield* makeWakeHarnessWithOptions({
          close: (sdkMessages) =>
            Deferred.await(closeGate).pipe(Effect.andThen(Queue.shutdown(sdkMessages))),
          stopTask: () => Effect.void,
          interrupt: Deferred.succeed(interruptStarted, undefined),
        });
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const attemptId = RunAttemptId.make("attempt-claude-interrupt-positive-notif");
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: CLAUDE_PROVIDER,
          nativeTurnId: `turn:${attemptId}`,
        });

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId,
            text: "Stop this task.",
            attachments: [],
          }),
        );
        yield* harness.runtime
          .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(interruptStarted);
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000115",
            result: "Late result after interrupt.",
            numTurns: 7,
            origin: { kind: "task-notification" },
          }),
        );
        const terminalized = Exit.isSuccess(yield* harness.awaitTerminal(1).pipe(Effect.exit));
        yield* Deferred.succeed(closeGate, undefined);
        assert.isTrue(terminalized);
        assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
        assert.lengthOf(harness.terminalEvents(), 1);
      }).pipe(provideAdapterTestServices),
  );

  it.effect("settles a continuation turn immediately when no wake output is buffered", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-3"),
          text: "Background task completed.",
          attachments: [],
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
        }),
      );

      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      assert.lengthOf(harness.offeredMessages, 0);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("resets Waiting roster and wake eligibility when the CLI process is replaced", () =>
    Effect.gen(function* () {
      const changes = yield* makeChangeSignal;
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-v2-process-reset-",
      });
      const processQueues: Array<Queue.Queue<SDKMessage>> = [];
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CLAUDE_SETTINGS,
        environment: {},
        attachmentsDir,
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }).pipe(Effect.andThen(changes.notify)),
        },
        queryRunner: makeStubClaudeQueryRunner({
          allocateSessionId: Effect.succeed(WAKE_NATIVE_SESSION),
          open: () =>
            Effect.gen(function* () {
              const sdkMessages = yield* Queue.unbounded<SDKMessage>();
              processQueues.push(sdkMessages);
              return makeStubClaudeQuery({
                messages: Stream.fromQueue(sdkMessages),
                close: Queue.shutdown(sdkMessages),
              });
            }),
        }),
      });
      const threadId = ThreadId.make("thread-claude-process-reset");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-process-reset"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            events.push(event);
          }).pipe(Effect.andThen(changes.notify)),
        ),
        Effect.forkScoped,
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("Claude adapter runtime must expose hasPendingBackgroundWork.");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const now = yield* DateTime.now;

      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-process-reset-a"),
          text: "Run the build in the background.",
          attachments: [],
        }),
      );
      assert.equal(processQueues.length, 1);
      const firstProcess = processQueues[0]!;
      yield* Queue.offer(firstProcess, wakeTaskStarted);
      yield* Queue.offer(
        firstProcess,
        claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [],
          uuid: "00000000-0000-4000-8000-000000000603",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Queue.offer(firstProcess, turnOneResult);
      yield* changes.until(() => events.some((event) => event.type === "turn.terminal"));
      assert.isFalse(yield* hasPendingBackgroundWork);

      const alternateModel = CLAUDE_TEST_RESTART_MODEL_SELECTION;
      const activeProviderThread = {
        ...providerThread,
        status: "active" as const,
      } satisfies OrchestrationV2ProviderThread;
      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread: activeProviderThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-process-reset-b"),
          text: "Continue after process restart.",
          attachments: [],
          providerTurnOrdinal: 2,
          modelSelection: alternateModel,
        }),
      );
      assert.equal(processQueues.length, 2);

      yield* changes.until(() =>
        providerThreadRosterEvents(events).some(
          (event) =>
            event.providerThread.status === "active" &&
            (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0 &&
            event.providerThread.updatedAt !== undefined,
        ),
      );
      assert.isFalse(yield* hasPendingBackgroundWork);
      const emptyActiveRosterEvents = providerThreadRosterEvents(events).filter(
        (event) =>
          event.providerThread.status === "active" &&
          (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
      );
      assert.isAtLeast(emptyActiveRosterEvents.length, 1);
      assert.deepEqual(
        emptyActiveRosterEvents.at(-1)?.providerThread.pendingBackgroundTasks ?? [],
        [],
      );
      assert.equal(emptyActiveRosterEvents.at(-1)?.providerThread.status, "active");

      const secondProcess = processQueues[1]!;
      yield* Queue.offer(secondProcess, wakeNotification);
      yield* yieldTicks(50);
      assert.lengthOf(continuationRequests, 0);

      yield* Queue.offer(
        secondProcess,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000602",
          result: "Process restart turn finished.",
        }),
      );
      yield* changes.until(
        () => events.filter((event) => event.type === "turn.terminal").length === 2,
      );
    }).pipe(provideAdapterTestServices),
  );
});

describe("ClaudeAdapterV2 adjacent wakes", () => {
  const SECOND_TASK_ID = "bsecondtask";
  const SECOND_TOOL_USE_ID = "toolu_second_task";
  const quotaResult = (uuid: string) =>
    makeResultFrame({
      uuid,
      result: "You've hit your session limit · resets 11:10am (Australia/Sydney)",
      isError: true,
      apiErrorStatus: 429,
      terminalReason: "api_error",
      origin: { kind: "task-notification" },
    });
  const secondNotification = claudeSdkFrame({
    type: "system",
    subtype: "task_notification",
    task_id: SECOND_TASK_ID,
    tool_use_id: SECOND_TOOL_USE_ID,
    status: "completed",
    output_file: "/tmp/second.output",
    summary: "Second task done",
    uuid: "00000000-0000-4000-8000-000000000e02",
    session_id: WAKE_NATIVE_SESSION,
  });
  const secondInit = claudeSdkFrame({
    ...wakeTurnInit,
    uuid: "00000000-0000-4000-8000-000000000e03",
  });
  const secondReply = makeAssistantTextFrame({
    uuid: "00000000-0000-4000-8000-000000000e04",
    text: "SECOND_DONE",
  });

  const makeTwoTaskThread = Effect.gen(function* () {
    const harness = yield* makeWakeHarness;
    const startTurn = Effect.fnUntraced(function* (ordinal: number) {
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-adjacent-${ordinal}`),
          text: "Run both tasks in the background.",
          attachments: [],
          providerTurnOrdinal: ordinal,
          ...(ordinal === 1
            ? {}
            : { messageCreatedBy: "agent" as const, messageCreationSource: "provider" as const }),
        }),
      );
    });
    yield* startTurn(1);
    for (const frame of [
      wakeTaskStarted,
      claudeSdkFrame({
        ...wakeTaskStarted,
        task_id: SECOND_TASK_ID,
        tool_use_id: SECOND_TOOL_USE_ID,
        uuid: "00000000-0000-4000-8000-000000000e01",
      }),
      turnOneResult,
    ]) {
      yield* harness.offerAndWait(frame);
    }
    yield* Queue.take(harness.terminalReceipts);
    const texts = (ordinal: number) =>
      harness.events.flatMap((event) =>
        event.type === "message.updated" &&
        event.message.role === "assistant" &&
        event.message.runId === RunId.make(`run-attempt-adjacent-${ordinal}`)
          ? [event.message.text]
          : [],
      );
    return { harness, startTurn, texts };
  });

  it.effect("reports a wake's quota failure even though the next buffered wake succeeded", () =>
    Effect.gen(function* () {
      const { harness, startTurn, texts } = yield* makeTwoTaskThread;
      for (const frame of [
        wakeNotification,
        wakeTurnInit,
        quotaResult("00000000-0000-4000-8000-000000000e10"),
        secondNotification,
        secondInit,
        secondReply,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000e11",
          result: "SECOND_DONE",
          origin: { kind: "task-notification" },
        }),
      ]) {
        yield* harness.offerAndWait(frame);
      }
      assert.lengthOf(harness.continuationRequests, 1);

      yield* startTurn(2);
      const first = yield* Queue.take(harness.terminalReceipts);
      assert.equal(first.status, "failed");
      assert.equal(first.failure?.class, "usage_limit");
      assert.lengthOf(harness.continuationRequests, 2);

      yield* startTurn(3);
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      assert.notInclude(texts(2), "SECOND_DONE");
      assert.include(texts(3), "SECOND_DONE");
      assert.lengthOf(harness.continuationRequests, 2);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("keeps a wake that is still answering out of the finished one before it", () =>
    Effect.gen(function* () {
      const { harness, startTurn, texts } = yield* makeTwoTaskThread;
      for (const frame of [
        wakeNotification,
        wakeTurnInit,
        wakeAssistant,
        wakeResult,
        secondNotification,
        secondInit,
        secondReply,
      ]) {
        yield* harness.offerAndWait(frame);
      }

      yield* startTurn(2);
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      assert.include(texts(2), "WAKE_DONE");
      assert.notInclude(texts(2), "SECOND_DONE");
      assert.lengthOf(harness.continuationRequests, 2);

      yield* harness.offerAndWait(quotaResult("00000000-0000-4000-8000-000000000e12"));
      yield* startTurn(3);
      const second = yield* Queue.take(harness.terminalReceipts);
      assert.equal(second.status, "failed");
      assert.equal(second.failure?.class, "usage_limit");
      assert.include(texts(3), "SECOND_DONE");
    }).pipe(provideAdapterTestServices),
  );
});

describe("ClaudeAdapterV2 Stop outcomes", () => {
  const interruptError = new ClaudeAgentSdkQueryRunnerError({
    method: "interrupt",
    cause: new Error("write failed"),
  });

  const startStoppableTurn = Effect.fnUntraced(function* (
    harness: Effect.Success<ReturnType<typeof makeWakeHarnessWithOptions>>,
    ordinal: number,
  ) {
    const attemptId = RunAttemptId.make(`attempt-stop-outcome-${ordinal}`);
    yield* harness.runtime.startTurn(
      makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId,
        text: "Work until stopped.",
        attachments: [],
        providerTurnOrdinal: ordinal,
      }),
    );
    return harness.runtime.interruptTurn({
      providerThread: harness.providerThread,
      providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: CLAUDE_PROVIDER,
        nativeTurnId: `turn:${attemptId}`,
      }),
      requestRuntimeRestart: true,
    });
  });

  it.effect("cancels background work when Claude answers Stop before its process exits", () =>
    Effect.gen(function* () {
      let acknowledge = Effect.void;
      const harness = yield* makeWakeHarnessWithOptions({
        interrupt: Effect.suspend(() => acknowledge),
        close: Queue.shutdown,
      });
      yield* startStoppableTurn(harness, 1).pipe(Effect.asVoid);
      for (const frame of [
        wakeTaskStarted,
        makeSubagentTaskStartedFrame({
          taskId: "task-stop-outcome",
          toolUseId: "toolu-stop-outcome",
          uuid: "00000000-0000-4000-8000-000000000f01",
        }),
        claudeSdkFrame({
          type: "assistant",
          parent_tool_use_id: "toolu-stop-outcome",
          message: {
            model: "claude-sonnet-4-6",
            id: "msg_stop_outcome",
            type: "message",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu-stop-outcome-bash",
                name: "Bash",
                input: { command: "sleep 600" },
              },
            ],
          },
          uuid: "00000000-0000-4000-8000-000000000f02",
          session_id: WAKE_NATIVE_SESSION,
        }),
        turnOneResult,
      ]) {
        yield* harness.offerAndWait(frame);
      }
      yield* Queue.take(harness.terminalReceipts);

      const stop = yield* startStoppableTurn(harness, 2);
      acknowledge = harness.offerAndWait(
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000f03",
          result: "",
          subtype: "error_during_execution",
          terminalReason: "aborted_streaming",
        }),
      );
      yield* stop;
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
      const last = (find: (event: ProviderAdapter.ProviderAdapterV2Event) => string | undefined) =>
        harness.events.flatMap((event) => find(event) ?? []).at(-1);
      yield* harness.until(
        () =>
          last((event) =>
            event.type === "subagent.updated" ? event.subagent.status : undefined,
          ) !== "running",
      );
      assert.equal(
        last((event) => (event.type === "subagent.updated" ? event.subagent.status : undefined)),
        "cancelled",
      );
      assert.equal(
        last((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "toolu-stop-outcome-bash"
            ? event.turnItem.status
            : undefined,
        ),
        "interrupted",
      );
      assert.isFalse(harness.events.some((event) => event.type === "background_work.lost"));
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    { outcome: "reply", failed: false },
    { outcome: "quota failure", failed: true },
  ])("settles on Claude's $outcome after a Stop it never received", ({ failed }) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({ interrupt: Effect.fail(interruptError) });
      const stop = yield* startStoppableTurn(harness, 1);
      yield* Effect.flip(stop);
      yield* harness.offerAndWait(
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000f10",
          result: failed ? "You've hit your session limit" : "Done.",
          ...(failed
            ? { isError: true, apiErrorStatus: 429, terminalReason: "api_error" as const }
            : {}),
        }),
      );
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, failed ? "failed" : "completed");
      assert.equal(terminal.failure?.class, failed ? "usage_limit" : undefined);
    }).pipe(provideAdapterTestServices),
  );

  it.effect("a failed Stop leaves another Stop of the same turn in force", () =>
    Effect.gen(function* () {
      const firstSent = yield* Deferred.make<void>();
      const answerFirst = yield* Deferred.make<void>();
      let attempts = 0;
      const harness = yield* makeWakeHarnessWithOptions({
        interrupt: Effect.suspend(() =>
          ++attempts === 1
            ? Deferred.succeed(firstSent, undefined).pipe(
                Effect.andThen(Deferred.await(answerFirst)),
              )
            : Effect.fail(interruptError),
        ),
        close: Queue.shutdown,
      });
      const stop = yield* startStoppableTurn(harness, 1);
      const first = yield* stop.pipe(Effect.forkChild);
      yield* Deferred.await(firstSent);
      yield* Effect.flip(stop);
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000f20", result: "Done." }),
      );
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
      yield* Deferred.succeed(answerFirst, undefined);
      yield* Fiber.join(first);
    }).pipe(provideAdapterTestServices),
  );
});
