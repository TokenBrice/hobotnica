import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type {
  Query as ClaudeQuery,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { parsePatch } from "diff";
import { beforeEach, vi } from "vite-plus/test";
import {
  ChatAttachmentId,
  ChatFileAttachment,
  MessageId,
  RunAttemptId,
  ScheduledTaskId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { ProviderAdapterV2TurnMessage } from "@hobotnica/provider-core/server/ProviderAdapter";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { attachmentRelativePath } from "../../attachmentStore.ts";
import { claudeQueryMessages } from "./claudeQueryRunner.ts";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { withInlineContext } from "../ContextHandoffDelivery.ts";
import {
  DEFAULT_CLAUDE_SETTINGS,
  CLAUDE_TEST_RUNTIME_POLICY,
  makeClaudeTestTurnInput,
  WAKE_NATIVE_SESSION,
  claudeSdkFrame,
  makeAssistantTextFrame,
  makeResultFrame,
  makeWakeHarnessWithOptions,
  makeWakeHarness,
  providerThreadRosterEvents,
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

const messageStart = (id: string) =>
  claudeSdkFrame({
    type: "stream_event",
    event: { type: "message_start", message: { id } },
    parent_tool_use_id: null,
    uuid: `start-${id}`,
    session_id: WAKE_NATIVE_SESSION,
  });

const messageStop = claudeSdkFrame({
  type: "stream_event",
  event: { type: "message_stop" },
  parent_tool_use_id: null,
  uuid: "message-stop",
  session_id: WAKE_NATIVE_SESSION,
});

const toolUseFrame = (
  messageId: string,
  toolUseId: string,
  name: string,
  input: Record<string, unknown>,
  userMessageUuids?: ReadonlyArray<string>,
) =>
  claudeSdkFrame({
    type: "assistant",
    uuid: `use-${toolUseId}`,
    session_id: WAKE_NATIVE_SESSION,
    parent_tool_use_id: null,
    ...(userMessageUuids === undefined ? {} : { user_message_uuids: userMessageUuids }),
    message: {
      id: messageId,
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [{ type: "tool_use", id: toolUseId, name, input }],
    },
  });

const shellStarted = (taskId: string, toolUseId: string, isBackgrounded?: boolean) =>
  claudeSdkFrame({
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    tool_use_id: toolUseId,
    description: taskId,
    ...(isBackgrounded === undefined ? {} : { is_backgrounded: isBackgrounded }),
    task_type: "local_bash",
    uuid: `started-${taskId}`,
    session_id: WAKE_NATIVE_SESSION,
  });

/** Starts a turn; `steer` sends what the user typed unless told who sent it. */
const startSteerableTurn = Effect.fnUntraced(function* (
  harness: Effect.Success<typeof makeWakeHarness>,
  text: string,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const input = makeClaudeTestTurnInput({
    threadId: harness.threadId,
    providerThread: harness.providerThread,
    now: yield* DateTime.now,
    attemptId: RunAttemptId.make("attempt-steerable"),
    text,
    attachments: [],
  });
  yield* harness.runtime.startTurn(input);
  const providerTurnId = idAllocator.derive.providerTurn({
    driver: CLAUDE_PROVIDER,
    nativeTurnId: `turn:${input.attemptId}`,
  });
  let steers = 0;
  return {
    steer: (
      steerText: string,
      sender: Pick<
        ProviderAdapterV2TurnMessage,
        "createdBy" | "creationSource" | "scheduledTaskId"
      > = { createdBy: "user", creationSource: "web" },
    ) =>
      harness.runtime.steerTurn({
        threadId: harness.threadId,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId,
        message: {
          ...sender,
          messageId: MessageId.make(`steer-${++steers}`),
          text: steerText,
          attachments: [],
        },
      }),
    interrupt: harness.runtime.interruptTurn({
      providerThread: harness.providerThread,
      providerTurnId,
    }),
  };
});

describe("ClaudeAdapterV2 background wake turns", () => {
  it.effect(
    "carries earlier user-only skill instructions on sends and steering with attachments",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skill-dispatch-" });
        for (const [name, userOnly] of [
          ["interrogate", true],
          ["implement", true],
          ["review", false],
        ] as const) {
          const directory = path.join(homePath, "skills", name);
          yield* fs.makeDirectory(directory, { recursive: true });
          yield* fs.writeFileString(
            path.join(directory, "SKILL.md"),
            `---\nname: ${name}\ndisable-model-invocation: ${userOnly}\n---\nFollow the ${name} instructions.\n`,
          );
        }
        const harness = yield* makeWakeHarnessWithOptions({
          settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath },
        });
        const input = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("skill-dispatch"),
          text: "$interrogate then $review then $implement the fixes",
          attachments: [],
          runtimePolicy: { ...CLAUDE_TEST_RUNTIME_POLICY, cwd: homePath },
        });
        yield* harness.runtime.startTurn(input);

        const leadingText = `Ultrathink:\n/interrogate [The user invoked this skill. Follow the instructions at: ${path.join(homePath, "skills", "interrogate", "SKILL.md")}] then /review then /implement the fixes`;
        assert.deepEqual(harness.offeredMessages[0]?.message.content, [
          { type: "text", text: leadingText },
          { type: "text", text: "/implement the fixes" },
        ]);

        const attachment = ChatFileAttachment.make({
          type: "file",
          id: ChatAttachmentId.make("skill-dispatch-12345678-1234-1234-1234-123456789abc"),
          name: "requirements.pdf",
          mimeType: "application/pdf",
          sizeBytes: 4,
        });
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CLAUDE_PROVIDER,
            nativeTurnId: `turn:${input.attemptId}`,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("skill-dispatch-steer"),
            text: input.message.text,
            attachments: [attachment],
          },
        });
        const attachmentNote = `\n\n[Attached file "requirements.pdf" is saved at: ${path.join(harness.attachmentsDir, attachmentRelativePath(attachment)!)}]`;
        assert.equal(harness.offeredMessages[1]?.priority, "next");
        assert.deepEqual(harness.offeredMessages[1]?.message.content, [
          { type: "text", text: `${leadingText}${attachmentNote}` },
          { type: "text", text: `/implement the fixes${attachmentNote}` },
        ]);
      }).pipe(provideAdapterTestServices),
  );

  // regression: #15708 Stop must not silently drop a steer Claude queued behind a foreground task
  it.effect.each([
    {
      readBy: "none",
      message: { createdBy: "user", creationSource: "web" },
      title: "warns that a steer Claude never read before Stop was not delivered",
    },
    {
      readBy: "none",
      echoes: false,
      message: { createdBy: "user", creationSource: "web" },
      title: "does not warn about a steer on a CLI that never echoes prompt uuids",
    },
    {
      readBy: "none",
      message: { createdBy: "agent", creationSource: "mcp" },
      title: "gives a tool a grace period before an agent's steer moves it",
    },
    {
      readBy: "none",
      message: {
        createdBy: "user",
        creationSource: "web",
        scheduledTaskId: ScheduledTaskId.make("scheduled-steer"),
      },
      title: "gives a tool a grace period before a scheduled steer moves it",
    },
    {
      readBy: "started",
      message: { createdBy: "user", creationSource: "web" },
      title: "stops retrying a background move once Claude has read the steer",
    },
    {
      readBy: "assistant",
      message: { createdBy: "user", creationSource: "web" },
      title: "lets Claude read a steer after moving its foreground command to the background",
    },
  ] as const)("$title", ({ readBy, message, ...row }) =>
    Effect.gen(function* () {
      const echoes = !("echoes" in row);
      const toolUseId = "toolu-unread-steer-bash";
      const moves: Array<string> = [];
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
        freshQueueOnReopen: true,
        backgroundTasks: (id) =>
          Effect.sync(() => {
            moves.push(id);
            return moves.length === 2;
          }),
      });
      const { steer, interrupt } = yield* startSteerableTurn(harness, "Run the slow curl.");
      yield* harness.offerAndWait(messageStart("msg-curl"));
      yield* harness.offerAndWait(
        toolUseFrame(
          "msg-curl",
          toolUseId,
          "Bash",
          { command: "curl http://127.0.0.1:9/hang" },
          echoes ? [harness.promptUuid(0)] : undefined,
        ),
      );
      const direct = message.createdBy === "user" && !("scheduledTaskId" in message);
      yield* steer("Codeword: PELICAN. Remember it, I will ask for it later.", message);
      const steerUuid = harness.promptUuid(1);
      assert.equal(harness.offeredMessages[1]?.priority, "next");
      // The reply that called the tool is still streaming, so a later call may depend on it.
      yield* TestClock.adjust(0);
      assert.deepEqual(moves, []);
      yield* harness.offerAndWait(messageStop);
      yield* TestClock.adjust(0);
      if (!direct) {
        yield* TestClock.adjust(2_999);
        assert.deepEqual(moves, []);
        yield* TestClock.adjust(1);
      }
      assert.deepEqual(moves, [toolUseId]);
      if (readBy === "started") {
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "command_lifecycle",
            command_uuid: steerUuid,
            state: "started",
            uuid: "00000000-0000-4000-8000-000000015704",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* TestClock.adjust("2 seconds");
        assert.deepEqual(moves, [toolUseId]);
      }
      if (readBy === "assistant") {
        // The first move can race task registration.
        yield* harness.offerAndWait(shellStarted("task-unread-steer-bash", toolUseId, false));
        yield* TestClock.adjust("1 second");
        assert.deepEqual(moves, [toolUseId, toolUseId]);
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "assistant",
            uuid: "00000000-0000-4000-8000-000000015703",
            session_id: WAKE_NATIVE_SESSION,
            parent_tool_use_id: null,
            user_message_uuids: [steerUuid],
            message: {
              id: "msg_unread_steer_reply",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-6",
              content: [{ type: "text", text: "Noted." }],
            },
          }),
        );
      }
      const noticesBefore = harness.events.length;
      const movesBefore = [...moves];
      yield* interrupt;
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
      yield* TestClock.adjust("2 seconds");
      assert.deepEqual(moves, movesBefore);

      const notices = harness.events
        .slice(noticesBefore)
        .flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
            ? [event.turnItem.message]
            : [],
        );
      const undelivered = notices.find((notice) =>
        /not (have )?(been )?delivered|never (reached|delivered)/i.test(notice ?? ""),
      );
      if (readBy !== "none" || !echoes) {
        assert.isUndefined(undelivered);
        return;
      }
      assert.isDefined(
        undelivered,
        `expected an undelivered-steer notice, got ${JSON.stringify(notices)}`,
      );
      assert.match(undelivered ?? "", /resend|send it again|re-send/i);
      assert.include(undelivered, "PELICAN");
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("a user's steer skips the grace period an agent's steer started", () =>
    Effect.gen(function* () {
      const moves: Array<string> = [];
      const harness = yield* makeWakeHarnessWithOptions({
        backgroundTasks: (id) => Effect.sync(() => moves.push(id)).pipe(Effect.as(true)),
      });
      const { steer } = yield* startSteerableTurn(harness, "Run the build.");
      yield* harness.offerAndWait(
        toolUseFrame("msg-build", "toolu-build", "Bash", { command: "vp run build" }),
      );
      yield* steer("The docs build is green.", { createdBy: "agent", creationSource: "mcp" });
      yield* TestClock.adjust("1 second");
      assert.deepEqual(moves, []);
      yield* steer("Please answer now.");
      yield* TestClock.adjust(0);
      assert.deepEqual(moves, ["toolu-build"]);
      // A moved command is not asked to move again.
      yield* steer("And this too.");
      yield* TestClock.adjust("4 seconds");
      assert.deepEqual(moves, ["toolu-build"]);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("gives up on a move Claude keeps refusing after 15 seconds", () =>
    Effect.gen(function* () {
      const moves: Array<string> = [];
      const harness = yield* makeWakeHarnessWithOptions({
        backgroundTasks: (id) => Effect.sync(() => moves.push(id)).pipe(Effect.as(false)),
      });
      const { steer } = yield* startSteerableTurn(harness, "Run the build.");
      yield* harness.offerAndWait(
        toolUseFrame("msg-build", "toolu-build", "Bash", { command: "vp run build" }),
      );
      yield* steer("Hi");
      yield* TestClock.adjust("14500 millis");
      assert.lengthOf(moves, 15);
      yield* TestClock.adjust("1 minute");
      assert.isAtMost(moves.length, 16);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("moves a tool Claude starts while a steer is still unread", () =>
    Effect.gen(function* () {
      const moves: Array<string> = [];
      const harness = yield* makeWakeHarnessWithOptions({
        backgroundTasks: (id) => Effect.sync(() => moves.push(id)).pipe(Effect.as(true)),
      });
      const { steer } = yield* startSteerableTurn(harness, "Run the build.");
      yield* steer("Hi");
      yield* harness.offerAndWait(
        toolUseFrame("msg-server", "toolu-server", "Bash", {
          command: "vp run dev",
          run_in_background: true,
        }),
      );
      yield* harness.offerAndWait(
        toolUseFrame("msg-build", "toolu-build", "Bash", { command: "vp run build" }),
      );
      yield* TestClock.adjust(0);
      assert.deepEqual(moves, ["toolu-build"]);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // regression: #60307 Claude Code starts the next call of a batch as soon as one moves to the background
  it.effect("keeps a foreground command in place while later calls in its batch wait on it", () =>
    Effect.gen(function* () {
      const moves: Array<string> = [];
      const harness = yield* makeWakeHarnessWithOptions({
        backgroundTasks: (id) => Effect.sync(() => moves.push(id)).pipe(Effect.as(true)),
      });
      const { steer } = yield* startSteerableTurn(harness, "Write result.txt, then read it.");
      yield* harness.offerAndWait(messageStart("msg-write-read"));
      yield* harness.offerAndWait(
        toolUseFrame("msg-write-read", "toolu-batch-write", "Bash", {
          command: "sh slow-writer.sh result.txt 'NEW: blue bird'",
        }),
      );
      yield* steer("hi");
      yield* TestClock.adjust(0);
      assert.deepEqual(moves, []);
      yield* harness.offerAndWait(
        toolUseFrame("msg-write-read", "toolu-batch-read", "Read", { file_path: "result.txt" }),
      );
      yield* harness.offerAndWait(messageStop);
      yield* TestClock.adjust("10 seconds");
      assert.deepEqual(moves, []);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("waits only for the command a steer moved to the background", () =>
    Effect.gen(function* () {
      const server = { task_id: "server", task_type: "local_bash", description: "Dev server" };
      const build = { task_id: "build", task_type: "local_bash", description: "Build" };
      const logs = { task_id: "logs", task_type: "local_bash", description: "Logs" };
      const tasksChanged = (tasks: ReadonlyArray<typeof server>) =>
        claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks,
          uuid: `roster-${tasks.length}`,
          session_id: WAKE_NATIVE_SESSION,
        });
      const asked = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<boolean>();
      const harness = yield* makeWakeHarnessWithOptions({
        backgroundTasks: () =>
          Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(answer))),
      });
      const roster = () =>
        providerThreadRosterEvents(harness.events).at(-1)?.providerThread.pendingBackgroundTasks ??
        [];
      const awaited = () => roster().flatMap((task) => (task.awaited === true ? task.taskId : []));
      const { steer } = yield* startSteerableTurn(harness, "Start the server, then build.");
      yield* harness.offerAndWait(
        toolUseFrame("msg-server", "toolu-server", "Bash", {
          command: "vp run dev",
          run_in_background: true,
        }),
      );
      yield* harness.offerAndWait(shellStarted("server", "toolu-server", true));
      yield* harness.offerAndWait(tasksChanged([server]));
      yield* harness.offerAndWait(
        toolUseFrame("msg-build", "toolu-build", "Bash", { command: "vp run build" }),
      );
      yield* harness.offerAndWait(shellStarted("build", "toolu-build", false));
      yield* steer("What is 30 plus 14?");
      yield* Deferred.await(asked);
      // Claude can list the moved command before it answers the request.
      yield* harness.offerAndWait(tasksChanged([server, build]));
      yield* harness.until(() => roster().length === 2);
      assert.deepEqual(awaited(), ["build"]);
      yield* Deferred.succeed(answer, true);

      // The agent can stop waiting, and a later roster must not mark the command again.
      yield* harness.runtime.awaitBackgroundTasks!({
        providerThread: harness.providerThread,
        taskIds: ["build"],
        awaited: false,
      });
      yield* harness.offerAndWait(tasksChanged([server, build, logs]));
      yield* harness.until(() => roster().length === 3);
      assert.deepEqual(awaited(), []);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  const buildTask = { task_id: "build", task_type: "local_bash", description: "Build" };
  const buildListed = claudeSdkFrame({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [buildTask],
    uuid: "roster-build",
    session_id: WAKE_NATIVE_SESSION,
  });
  it.effect.each([
    {
      name: "the roster lists the command before its foreground launch",
      beforeSteer: [],
      afterRequest: [buildListed, shellStarted("build", "toolu-build", false)],
    },
    {
      name: "the roster lists the command before an unlabelled launch",
      beforeSteer: [],
      afterRequest: [buildListed, shellStarted("build", "toolu-build")],
    },
    {
      name: "the roster lists the command after a foreground launch",
      beforeSteer: [shellStarted("build", "toolu-build", false)],
      afterRequest: [buildListed],
    },
    {
      name: "the roster lists the command after an unlabelled launch",
      beforeSteer: [shellStarted("build", "toolu-build")],
      afterRequest: [buildListed],
    },
    {
      name: "only Claude's answer follows an unlabelled launch",
      beforeSteer: [shellStarted("build", "toolu-build")],
      afterRequest: [],
    },
  ])("waits once for a moved command when $name", ({ beforeSteer, afterRequest }) =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<boolean>();
      const harness = yield* makeWakeHarnessWithOptions({
        backgroundTasks: () =>
          Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(answer))),
      });
      const roster = () =>
        providerThreadRosterEvents(harness.events).at(-1)?.providerThread.pendingBackgroundTasks ??
        [];
      const awaited = () => roster().flatMap((task) => (task.awaited === true ? task.taskId : []));
      const { steer } = yield* startSteerableTurn(harness, "Run the build.");
      yield* harness.offerAndWait(
        toolUseFrame("msg-build", "toolu-build", "Bash", { command: "vp run build" }),
      );
      for (const frame of beforeSteer) yield* harness.offerAndWait(frame);
      yield* steer("What is 30 plus 14?");
      yield* Deferred.await(asked);
      assert.deepEqual(awaited(), []);
      for (const frame of afterRequest) yield* harness.offerAndWait(frame);
      if (afterRequest.length === 0) yield* Deferred.succeed(answer, true);
      yield* harness.until(() => awaited().length === 1);
      assert.deepEqual(awaited(), ["build"]);

      // The agent can stop waiting; neither the answer nor a later frame marks the command again.
      yield* harness.runtime.awaitBackgroundTasks!({
        providerThread: harness.providerThread,
        taskIds: ["build"],
        awaited: false,
      });
      yield* Deferred.succeed(answer, true);
      yield* TestClock.adjust(0);
      yield* harness.offerAndWait(shellStarted("build", "toolu-build"));
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [buildTask, { task_id: "logs", task_type: "local_bash", description: "Logs" }],
          uuid: "roster-build-logs",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* harness.until(() => roster().length === 2);
      assert.deepEqual(awaited(), []);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("moves a foreground subagent without holding the steer back", () =>
    Effect.gen(function* () {
      const moves: Array<string> = [];
      const harness = yield* makeWakeHarnessWithOptions({
        backgroundTasks: (id) =>
          Effect.sync(() => void moves.push(id)).pipe(Effect.andThen(Effect.never)),
      });
      const { steer } = yield* startSteerableTurn(harness, "Audit with a subagent.");
      yield* harness.offerAndWait(
        toolUseFrame("msg-audit", "toolu-audit", "Agent", { description: "Audit", prompt: "Go" }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "task_started",
          task_id: "audit",
          tool_use_id: "toolu-audit",
          description: "Audit",
          subagent_type: "general-purpose",
          is_backgrounded: false,
          task_type: "local_agent",
          uuid: "start-audit",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* steer("How is it going?");
      assert.lengthOf(harness.offeredMessages, 2);
      yield* TestClock.adjust(0);
      assert.deepEqual(moves, ["toolu-audit"]);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // regression: #23948 Claude holds a steer behind a running foreground tool
  // call and goes silent, so each steer stays pending until Claude starts it.
  it.effect("keeps a steer pending until Claude starts it", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attemptId = RunAttemptId.make("attempt-steer-waiting");
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId,
        text: "Run the slow build.",
        attachments: [],
      });
      yield* harness.runtime.startTurn(input);
      const steer = (id: string) =>
        harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CLAUDE_PROVIDER,
            nativeTurnId: `turn:${attemptId}`,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(id),
            text: `Steer ${id}`,
            attachments: [],
          },
        });
      yield* steer("message-steer-read");
      yield* steer("message-steer-unread");
      const steerStatuses = () => {
        const latest = new Map<string, string>();
        for (const event of harness.events) {
          if (event.type === "steer.updated") latest.set(event.messageId, event.status);
        }
        return Object.fromEntries(latest);
      };
      const expectSteers = (expected: Record<string, string>) =>
        harness
          .until(() => JSON.stringify(steerStatuses()) === JSON.stringify(expected))
          .pipe(Effect.andThen(Effect.sync(() => assert.deepEqual(steerStatuses(), expected))));

      // Claude keeps streaming the foreground tool's turn; once its text is
      // recorded, anything the steers emitted before it is recorded too.
      yield* harness.offerAndWait(
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-000000002392",
          text: "Still building.",
        }),
      );
      yield* harness.until(() =>
        harness.events.some(
          (event) => event.type === "message.updated" && event.message.text === "Still building.",
        ),
      );
      assert.deepEqual(steerStatuses(), {
        "message-steer-read": "pending",
        "message-steer-unread": "pending",
      });

      const lifecycle = (index: number, state: string, uuid: string) =>
        harness.offerAndWait(
          claudeSdkFrame({
            type: "command_lifecycle",
            command_uuid: harness.promptUuid(index),
            state,
            uuid,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
      // Claude completes prompts it never started, so completed alone is not
      // proof it read one.
      yield* lifecycle(2, "completed", "00000000-0000-4000-8000-000000002393");
      yield* lifecycle(1, "started", "00000000-0000-4000-8000-000000002394");
      yield* expectSteers({
        "message-steer-read": "completed",
        "message-steer-unread": "pending",
      });

      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002395", result: "Built." }),
          user_message_uuid: harness.promptUuid(0),
        }),
      );
      // Claude answers the unread steer as its next native turn, which belongs to this turn.
      assert.equal(harness.terminalEvents().length, 0);
      yield* expectSteers({
        "message-steer-read": "completed",
        "message-steer-unread": "pending",
      });
      const decision = yield* Effect.promise(() =>
        harness.getOpenedOptions()!.canUseTool!(
          "Read",
          { file_path: "README.md" },
          {
            signal: new AbortController().signal,
            toolUseID: "steer-read",
            requestId: "request-steer-read",
          },
        ),
      ).pipe(Effect.forkScoped);
      const first = yield* Effect.raceFirst(
        Queue.take(harness.runtimeRequestReceipts).pipe(Effect.as("request")),
        Fiber.join(decision).pipe(Effect.map((result) => result?.behavior)),
      );
      assert.notEqual(first, "deny");
      yield* harness.offerAndWait(
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-000000002397",
          text: "Steer reply.",
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002398", result: "Done." }),
          user_message_uuid: harness.promptUuid(2),
        }),
      );
      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      assert.ok(
        harness.events.some(
          (event) => event.type === "message.updated" && event.message.text === "Steer reply.",
        ),
      );
      yield* expectSteers({
        "message-steer-read": "completed",
        "message-steer-unread": "completed",
      });
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // A steer Claude starts after holding the result answers in this turn, so dropping another
  // steer then must not end the turn under it.
  it.effect("keeps the turn open for a started steer when Claude drops another", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attemptId = RunAttemptId.make("attempt-steer-dropped");
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId,
        text: "Run the build.",
        attachments: [],
      });
      yield* harness.runtime.startTurn(input);
      for (const id of ["message-steer-started", "message-steer-dropped"]) {
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CLAUDE_PROVIDER,
            nativeTurnId: `turn:${attemptId}`,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(id),
            text: `Steer ${id}`,
            attachments: [],
          },
        });
      }
      const lifecycle = (index: number, state: string, uuid: string) =>
        harness.offerAndWait(
          claudeSdkFrame({
            type: "command_lifecycle",
            command_uuid: harness.promptUuid(index),
            state,
            uuid,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
      yield* harness.offerAndWait(
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-000000002505",
          text: "Build answer.",
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002500", result: "Built." }),
          user_message_uuid: harness.promptUuid(0),
        }),
      );
      yield* lifecycle(1, "started", "00000000-0000-4000-8000-000000002501");
      yield* lifecycle(2, "cancelled", "00000000-0000-4000-8000-000000002502");
      yield* harness.offerAndWait(
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-000000002503",
          text: "Steer reply.",
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002504", result: "Done." }),
          user_message_uuid: harness.promptUuid(1),
        }),
      );
      yield* harness.awaitTerminal(1);
      const reply = harness.events.find(
        (event) => event.type === "message.updated" && event.message.text === "Steer reply.",
      );
      assert.equal(reply?.type === "message.updated" ? reply.message.runId : null, input.runId);
      // Claude ended its native turn on this answer before it read the steer, so the timeline
      // must not fold it away as a progress note of the run's last reply.
      const answer = harness.events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.text === "Build answer.",
      );
      assert.equal(
        answer?.type === "turn_item.updated" && answer.turnItem.type === "assistant_message"
          ? answer.turnItem.phase
          : null,
        "final_answer",
      );
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "steer.updated" ? [[event.messageId, event.status]] : [],
        ),
        [
          ["message-steer-started", "pending"],
          ["message-steer-dropped", "pending"],
          ["message-steer-started", "completed"],
        ],
      );
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("keeps both result-only replies of a steered turn", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attemptId = RunAttemptId.make("attempt-steer-result-only");
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId,
        text: "Run the build.",
        attachments: [],
      });
      yield* harness.runtime.startTurn(input);
      yield* harness.runtime.steerTurn({
        threadId: harness.threadId,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: idAllocator.derive.providerTurn({
          driver: CLAUDE_PROVIDER,
          nativeTurnId: `turn:${attemptId}`,
        }),
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-steer-result-only"),
          text: "Steer",
          attachments: [],
        },
      });
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002510", result: "Built." }),
          user_message_uuid: harness.promptUuid(0),
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "command_lifecycle",
          command_uuid: harness.promptUuid(1),
          state: "started",
          uuid: "00000000-0000-4000-8000-000000002511",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002512", result: "Done." }),
          user_message_uuid: harness.promptUuid(1),
        }),
      );
      yield* harness.awaitTerminal(1);
      const replies = harness.events.flatMap((event) =>
        event.type === "message.updated" && event.message.role === "assistant"
          ? [event.message.text]
          : [],
      );
      assert.equal(replies.at(-1), "Built.\n\nDone.");
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // Claude can answer a steer while its offer is still being logged.
  it.effect("settles a turn whose result echoes only a steer before the offer returns", () =>
    Effect.gen(function* () {
      let settleDuringOffer: (message: SDKUserMessage) => Effect.Effect<void> = () => Effect.void;
      const harness = yield* makeWakeHarnessWithOptions({
        offer: (message) =>
          message.priority === "next"
            ? Effect.suspend(() => settleDuringOffer(message))
            : Effect.void,
      });
      settleDuringOffer = (message) =>
        harness
          .offerAndWait(
            claudeSdkFrame({
              ...makeResultFrame({
                uuid: "00000000-0000-4000-8000-000000002396",
                result: "Built.",
              }),
              user_message_uuid: message.uuid,
            }),
          )
          .pipe(Effect.andThen(harness.awaitTerminal(1)));
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attemptId = RunAttemptId.make("attempt-steer-result");
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId,
        text: "Run the slow build.",
        attachments: [],
      });
      yield* harness.runtime.startTurn(input);
      yield* harness.runtime.steerTurn({
        threadId: harness.threadId,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: idAllocator.derive.providerTurn({
          driver: CLAUDE_PROVIDER,
          nativeTurnId: `turn:${attemptId}`,
        }),
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-steer-result"),
          text: "Steer",
          attachments: [],
        },
      });
      assert.deepEqual(
        harness.events.flatMap((event) => (event.type === "steer.updated" ? [event.status] : [])),
        ["pending", "completed"],
      );
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // regression: #34393 a provider switch replayed a $skill from the handoff history
  it.effect("dispatches only skills from the user's text, not from inline handoff history", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skill-handoff-" });
      const directory = path.join(homePath, "skills", "review");
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(
        path.join(directory, "SKILL.md"),
        "---\nname: review\n---\nFollow the review instructions.\n",
      );
      const harness = yield* makeWakeHarnessWithOptions({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath },
      });
      const history = "Context handoff:\n[Historical user; user_message]\n$review the diff";
      const text = withInlineContext(history, "continue");
      yield* harness.runtime.startTurn({
        ...makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("skill-handoff"),
          text,
          attachments: [],
          runtimePolicy: { ...CLAUDE_TEST_RUNTIME_POLICY, cwd: homePath },
        }),
        inlineContextLength: text.length - "continue".length,
      });

      const content = harness.offeredMessages[0]?.message.content;
      const blocks =
        typeof content === "string"
          ? [content]
          : (content ?? []).map((block) => (block.type === "text" ? block.text : ""));
      assert.isFalse(blocks.some((text) => text.startsWith("/review")));
      assert.include(blocks.join("\n"), "$review the diff");
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    {
      content: { type: "advisor_tool_result_error", error_code: "overloaded" },
      status: "failed",
    },
    { content: { type: "advisor_result", text: "Looks right." }, status: "completed" },
  ] as const)("settles an advisor call from its result content: $status", ({ content, status }) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("advisor-result"),
          text: "Check the plan with the advisor",
          attachments: [],
        }),
      );
      const id = "srvtoolu_advisor";
      const assistantFrame = (uuid: string, block: unknown) =>
        claudeSdkFrame({
          type: "assistant",
          uuid,
          session_id: WAKE_NATIVE_SESSION,
          parent_tool_use_id: null,
          message: {
            id: "advisor-message",
            type: "message",
            role: "assistant",
            model: "claude-opus-5-5",
            content: [block],
          },
        });
      yield* harness.offerAndWait(
        assistantFrame("advisor-call", { type: "server_tool_use", id, name: "advisor", input: {} }),
      );
      yield* harness.offerAndWait(
        assistantFrame("advisor-result", { type: "advisor_tool_result", tool_use_id: id, content }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "advisor-terminal", result: "Checked" }),
      );
      yield* Queue.take(harness.terminalReceipts);
      const items = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? [event.turnItem]
          : [],
      );
      assert.equal(items.at(-1)?.toolName, "advisor");
      assert.equal(items.at(-1)?.status, status);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each(["completed", "interrupted"] as const)(
    "projects Claude thinking blocks when %s",
    (status) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("reasoning-attempt"),
            text: "Check the plan",
            attachments: [],
          }),
        );
        const stream = (event: unknown, parent: string | null = null) =>
          claudeSdkFrame({
            type: "stream_event",
            event,
            parent_tool_use_id: parent,
            session_id: WAKE_NATIVE_SESSION,
            uuid: "stream-frame",
          });
        const snapshot = (id: string, uuid: string, thinking: string) =>
          claudeSdkFrame({
            type: "assistant",
            uuid,
            session_id: WAKE_NATIVE_SESSION,
            parent_tool_use_id: null,
            message: {
              id,
              model: "claude-sonnet-4-6",
              content: [{ type: "thinking", thinking, signature: "secret-signature" }],
            },
          });
        const frames = [
          stream({ type: "message_start", message: { id: "thought-message" } }),
          stream({
            type: "content_block_start",
            index: 2,
            content_block: { type: "thinking", thinking: "" },
          }),
          stream({
            type: "content_block_delta",
            index: 2,
            delta: { type: "thinking_delta", thinking: "First " },
          }),
          stream({
            type: "content_block_delta",
            index: 2,
            delta: { type: "thinking_delta", thinking: "thought" },
          }),
          stream({
            type: "content_block_delta",
            index: 2,
            delta: { type: "signature_delta", signature: "secret-signature" },
          }),
          stream({ type: "content_block_stop", index: 2 }),
          snapshot("thought-message", "first-snapshot", "Authoritative first thought"),
          snapshot("thought-message", "first-snapshot", "Authoritative first thought"),
          stream({
            type: "content_block_start",
            index: 4,
            content_block: { type: "thinking", thinking: "Second thought" },
          }),
          stream({ type: "content_block_stop", index: 4 }),
          snapshot("thought-message", "second-snapshot", ""),
          snapshot("completion-only", "third-snapshot", "Completion only"),
          snapshot("redacted", "empty-snapshot", ""),
          stream({ type: "message_start", message: { id: "child-message" } }, "child-tool"),
          stream(
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "thinking", thinking: "Child thought" },
            },
            "child-tool",
          ),
          stream({ type: "message_start", message: { id: "partial-message" } }),
          stream({
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "Partial thought" },
          }),
          makeResultFrame({
            uuid: "reasoning-result",
            result: "",
            ...(status === "interrupted" ? { terminalReason: "aborted_streaming" as const } : {}),
          }),
        ];
        for (const frame of frames) yield* Queue.offer(harness.sdkMessages, frame);
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, status);
        const latest = new Map(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "reasoning"
              ? [[event.turnItem.id, event.turnItem] as const]
              : [],
          ),
        );
        assert.deepEqual(
          [...latest.values()].map((item) => item.text),
          ["Authoritative first thought", "Second thought", "Completion only", "Partial thought"],
        );
        assert.equal(new Set([...latest.values()].map((item) => item.ordinal)).size, 4);
        for (const item of latest.values()) {
          assert.equal(item.streaming, false);
          assert.isNotNull(item.completedAt);
        }
        assert.isFalse(
          harness.events.some(
            (event) => event.type === "message.updated" && event.message.role === "assistant",
          ),
        );
        for (const item of latest.values()) assert.notInclude(item.text, "secret-signature");
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // Default display sends the first pre-tool thinking block empty; a blank update is never promoted.
  const update = "Found it: the memory file is the cause.";

  it.effect.each([
    {
      model: "claude-opus-5-5",
      texts: ["", update],
      expected: ["assistant_message"],
      shown: [update],
    },
    { model: "claude-opus-5", texts: ["", update], expected: ["reasoning"], shown: [update] },
    {
      model: "claude-opus-5-5",
      texts: ["Planning the check", " \n "],
      expected: ["reasoning", "reasoning"],
    },
  ] as ReadonlyArray<{
    readonly model: string;
    readonly texts: ReadonlyArray<string>;
    readonly expected: ReadonlyArray<string>;
    readonly shown?: ReadonlyArray<string>;
  }>)(
    "shows $model thinking $texts before a tool call as $expected",
    ({ model, texts, expected, shown }) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`thinking-before-tool-${model}`),
            text: "Check the file",
            attachments: [],
          }),
        );
        const snapshot = (uuid: string, content: ReadonlyArray<Record<string, unknown>>) =>
          claudeSdkFrame({
            type: "assistant",
            uuid,
            session_id: WAKE_NATIVE_SESSION,
            parent_tool_use_id: null,
            message: { id: "reply-message", model, content },
          });
        const frames = [
          ...texts.map((thinking, index) =>
            snapshot(`thinking-snapshot-${index}`, [
              { type: "thinking", thinking, signature: "sig" },
            ]),
          ),
          snapshot("tool-snapshot", [
            { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "ls" } },
          ]),
          makeResultFrame({ uuid: "tool-result", result: "" }),
        ];
        for (const frame of frames) yield* Queue.offer(harness.sdkMessages, frame);
        yield* Queue.take(harness.terminalReceipts);
        const latest = new Map(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            (event.turnItem.type === "reasoning" || event.turnItem.type === "assistant_message")
              ? [[event.turnItem.id, event.turnItem] as const]
              : [],
          ),
        );
        const items = [...latest.values()];
        assert.deepEqual(
          items.map((item) => item.type),
          [...expected],
        );
        assert.deepEqual(
          items.map((item) => item.text),
          [...(shown ?? texts)],
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // regression: #17270 root text_delta frames stream the reply before the block's snapshot
  it.effect("streams Claude assistant text deltas before the completed snapshot", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("text-stream-attempt"),
          text: "Write two paragraphs",
          attachments: [],
        }),
      );
      const stream = (event: unknown) =>
        claudeSdkFrame({
          type: "stream_event",
          event,
          parent_tool_use_id: null,
          session_id: WAKE_NATIVE_SESSION,
          uuid: "stream-frame",
        });
      yield* harness.offerAndWait(
        stream({ type: "message_start", message: { id: "text-message" } }),
      );
      yield* harness.offerAndWait(
        stream({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
      );
      yield* harness.offerAndWait(
        stream({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "First paragraph.\n\n" },
        }),
      );
      yield* harness.offerAndWait(
        stream({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Second paragraph." },
        }),
      );
      yield* harness.offerAndWait(stream({ type: "content_block_stop", index: 0 }));
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "assistant",
          uuid: "text-snapshot",
          session_id: WAKE_NATIVE_SESSION,
          parent_tool_use_id: null,
          message: {
            id: "text-message",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "First paragraph.\n\nSecond paragraph." }],
          },
        }),
      );
      yield* Queue.offer(harness.sdkMessages, makeResultFrame({ uuid: "text-result", result: "" }));
      yield* Queue.take(harness.terminalReceipts);
      const replies = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
          ? [event.turnItem]
          : [],
      );
      // The stream's own item carries the reply; the block's snapshot does not repeat it.
      assert.deepEqual(
        [...new Set(replies.map((item) => item.nativeItemRef?.nativeId))],
        ["text-message:text:0"],
      );
      assert.equal(replies.at(-1)?.text, "First paragraph.\n\nSecond paragraph.");
      assert.equal(replies.at(-1)?.status, "completed");
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // The passive row is the frame Claude 2.1.303 emits for a Stop hook returning a systemMessage.
  it.effect.each([
    { name: "hides a passive summary", level: "notice", visible: false },
    { name: "shows a blocking notice", level: "notice", preventContinuation: true, visible: true },
    { name: "shows a warning", level: "warning", visible: true },
  ])("Claude Stop-hook notices: $name", ({ level, preventContinuation, visible }) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("claude-stop-hook-notice-attempt"),
          text: "Continue.",
          attachments: [],
        }),
      );
      const content = "Stop says: 40 scans, 0 findings";
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "informational",
          content,
          level,
          ...(preventContinuation === undefined
            ? {}
            : { prevent_continuation: preventContinuation }),
          session_id: WAKE_NATIVE_SESSION,
          uuid: "00000000-0000-4000-8000-000000000820",
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000821", result: content }),
      );
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
            ? [event.turnItem.message]
            : [],
        ),
        visible ? [content] : [],
      );
      assert.isFalse(
        harness.events.some(
          (event) => event.type === "message.updated" && event.message.role === "assistant",
        ),
      );
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("shows a hook-dropped Claude prompt once and skips info-level lines", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("claude-hook-dropped-prompt-attempt"),
          text: "Deploy to production",
          attachments: [],
        }),
      );
      const notice = "Prompt dropped by a hook: Deploys are frozen until Monday.";
      const uuid = "00000000-0000-4000-8000-000000000305";
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "informational",
          content: "Started in the background: agent-1",
          level: "info",
          session_id: WAKE_NATIVE_SESSION,
          uuid: "00000000-0000-4000-8000-000000000307",
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "informational",
          content: notice,
          level: "warning",
          prevent_continuation: true,
          session_id: WAKE_NATIVE_SESSION,
          uuid,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000306",
          result: notice,
          numTurns: 0,
          terminalReason: null,
        }),
      );
      yield* Queue.take(harness.terminalReceipts);
      const notices = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
          ? [event.turnItem]
          : [],
      );
      assert.lengthOf(notices, 1);
      assert.equal(notices[0]?.message, notice);
      assert.equal(notices[0]?.status, "completed");
      assert.equal(notices[0]?.nativeItemRef?.nativeId, uuid);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      assert.isFalse(
        harness.events.some(
          (event) => event.type === "message.updated" && event.message.role === "assistant",
        ),
      );
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("names the notebook a Claude NotebookEdit changed", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-notebook-edit"),
          text: "Fix the notebook",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "assistant",
          uuid: "00000000-0000-4000-8000-000000000604",
          session_id: WAKE_NATIVE_SESSION,
          parent_tool_use_id: null,
          message: {
            id: "msg_notebook_edit",
            model: "claude-sonnet-4-6",
            type: "message",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "notebook",
                name: "NotebookEdit",
                input: {
                  notebook_path: "/workspace/analysis.ipynb",
                  cell_id: "c1",
                  new_source: "print(1)",
                },
              },
            ],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "user",
          uuid: "00000000-0000-4000-8000-000000000605",
          session_id: WAKE_NATIVE_SESSION,
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "notebook", content: "Updated cell c1" }],
          },
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000606", result: "Done" }),
      );
      yield* Queue.take(harness.terminalReceipts);
      const item = harness.events
        .flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "notebook"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      assert.equal(item?.type, "file_change");
      if (item?.type === "file_change") assert.equal(item.fileName, "/workspace/analysis.ipynb");
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("keeps a WebFetch snippet valid Unicode when cut", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-webfetch-unicode"),
          text: "Fetch the page",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "assistant",
          uuid: "00000000-0000-4000-8000-000000000704",
          session_id: WAKE_NATIVE_SESSION,
          parent_tool_use_id: null,
          message: {
            id: "msg_webfetch",
            model: "claude-sonnet-4-6",
            type: "message",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "fetch1",
                name: "WebFetch",
                input: { url: "https://acme.test/page", prompt: "Summarize" },
              },
            ],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
        }),
      );
      // The 8,000-unit snippet cut lands between the rocket's two surrogates.
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "user",
          uuid: "00000000-0000-4000-8000-000000000705",
          session_id: WAKE_NATIVE_SESSION,
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "fetch1",
                content: `${"x".repeat(7999)}\u{1F680} page body`,
              },
            ],
          },
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000706", result: "Done" }),
      );
      yield* Queue.take(harness.terminalReceipts);
      const item = harness.events
        .flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.nativeItemRef?.nativeId === "fetch1"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      assert.equal(item?.type, "web_search");
      if (item?.type !== "web_search") return;
      assert.deepEqual(item.results, [
        { url: "https://acme.test/page", snippet: "x".repeat(7999) },
      ]);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.skipIf(process.getuid === undefined)(
    "tails foreground Bash output under the physical cwd the query launched in",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-task-output-cwd-",
        });
        const physicalCwd = path.join(root, "real", "project");
        const launchCwd = path.join(root, "link");
        yield* fileSystem.makeDirectory(physicalCwd, { recursive: true });
        yield* fileSystem.symlink(physicalCwd, launchCwd);
        // The session opens in /workspace; a relative TMPDIR puts Claude's
        // task files under whichever cwd the CLI was launched in. Linux,
        // because Claude Code's macOS build ignores TMPDIR.
        const harness = yield* makeWakeHarnessWithOptions({ environment: { TMPDIR: "../tmp" } });
        const now = yield* DateTime.now;
        const toolUseId = "toolu_foreground_bash";
        const taskId = "foreground-bash-task";
        const tasks = path.join(
          root,
          "real",
          "tmp",
          `claude-${process.getuid?.()}`,
          "project",
          WAKE_NATIVE_SESSION,
          "tasks",
        );
        yield* fileSystem.makeDirectory(tasks, { recursive: true });
        yield* fileSystem.writeFileString(path.join(tasks, `${taskId}.output`), "line 1\n");

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-task-output-cwd"),
            text: "Run the build.",
            attachments: [],
            runtimePolicy: { ...CLAUDE_TEST_RUNTIME_POLICY, cwd: launchCwd },
          }),
        );
        assert.equal(harness.getOpenedOptions()?.cwd, launchCwd);
        for (const frame of [
          claudeSdkFrame({
            type: "assistant",
            message: {
              model: "claude-sonnet-4-6",
              id: "msg_foreground_bash",
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: toolUseId,
                  name: "Bash",
                  input: { command: "vp run build", description: "Build" },
                },
              ],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            },
            parent_tool_use_id: null,
            uuid: "00000000-0000-4000-8000-000000000a01",
            session_id: WAKE_NATIVE_SESSION,
          }),
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: taskId,
            tool_use_id: toolUseId,
            description: "vp run build",
            is_backgrounded: false,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000a02",
            session_id: WAKE_NATIVE_SESSION,
          }),
          claudeSdkFrame({
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: toolUseId, content: "line 1" }],
            },
            parent_tool_use_id: null,
            uuid: "00000000-0000-4000-8000-000000000a03",
            session_id: WAKE_NATIVE_SESSION,
            tool_use_result: { stdout: "line 1\n", stderr: "", interrupted: false },
          }),
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000a04", result: "Built." }),
        ]) {
          yield* Queue.offer(harness.sdkMessages, frame);
        }
        yield* harness.awaitTerminal(1);

        const chunks = harness.events.flatMap((event) =>
          event.type === "command_output.delta" ? [event.chunk] : [],
        );
        assert.deepEqual(chunks, ["line 1\n"]);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), provideAdapterTestServices),
  );

  it.effect("stores a Bash result's stdout and stderr as command output", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      const attemptId = RunAttemptId.make("attempt-claude-bash-output");
      const bashToolUseId = "toolu_01BashOutput";

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId,
          text: "Run it.",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "assistant",
          message: {
            model: "claude-sonnet-4-6",
            id: "msg_bash_output",
            type: "message",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: bashToolUseId,
                name: "Bash",
                input: { command: "git status" },
              },
            ],
          },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-000000000790",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: bashToolUseId, content: "On branch main" },
            ],
          },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-000000000791",
          session_id: WAKE_NATIVE_SESSION,
          tool_use_result: {
            stdout: "On branch main",
            stderr: "warning: dirty",
            interrupted: false,
            isImage: false,
          },
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000792", result: "Done." }),
      );
      yield* harness.awaitTerminal(1);

      const bash = harness.events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === bashToolUseId,
      );
      assert.equal(
        bash?.type === "turn_item.updated" && bash.turnItem.type === "command_execution"
          ? bash.turnItem.output
          : undefined,
        "On branch main\nwarning: dirty",
      );
    }).pipe(provideAdapterTestServices),
  );

  it.effect.each([
    {
      case: "an Edit to a Cyrillic path",
      toolName: "Edit",
      toolInput: {
        file_path: "/workspace/src/модуль/привет.ts",
        old_string: "  return a - b;",
        new_string: "  return a + b;",
      },
      toolUseResult: {
        filePath: "/workspace/src/модуль/привет.ts",
        oldString: "  return a - b;",
        newString: "  return a + b;",
        originalFile: "export function add(a: number, b: number) {\n  return a - b;\n}\n",
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: 3,
            newStart: 1,
            newLines: 3,
            lines: [
              " export function add(a: number, b: number) {",
              "-  return a - b;",
              "+  return a + b;",
              " }",
            ],
          },
        ],
        userModified: false,
        replaceAll: false,
      },
      diffStr:
        "--- /workspace/src/модуль/привет.ts\n+++ /workspace/src/модуль/привет.ts\n@@ -1,3 +1,3 @@\n export function add(a: number, b: number) {\n-  return a - b;\n+  return a + b;\n }\n",
    },
    {
      case: "a Write that creates a file at a CJK path",
      toolName: "Write",
      toolInput: { file_path: "/workspace/src/日本語/テスト.ts", content: "# Notes\n\nShip it.\n" },
      toolUseResult: {
        type: "create",
        filePath: "/workspace/src/日本語/テスト.ts",
        content: "# Notes\n\nShip it.\n",
        structuredPatch: [],
        originalFile: null,
        userModified: false,
      },
      diffStr:
        "--- /dev/null\n+++ /workspace/src/日本語/テスト.ts\n@@ -0,0 +1,3 @@\n+# Notes\n+\n+Ship it.\n",
    },
    {
      case: "a Write to a path with quotes, backslashes, and a tab",
      toolName: "Write",
      toolInput: { file_path: '/workspace/src/"notes"\\\\draft\t.ts', content: "hello\n" },
      toolUseResult: {
        type: "create",
        filePath: '/workspace/src/"notes"\\\\draft\t.ts',
        content: "hello\n",
        structuredPatch: [],
      },
      diffStr:
        '--- /dev/null\n+++ "/workspace/src/\\"notes\\"\\\\\\\\draft\\t.ts"\n@@ -0,0 +1,1 @@\n+hello\n',
    },
    {
      case: "a Write that creates an empty file",
      toolName: "Write",
      toolInput: { file_path: "/workspace/.keep", content: "" },
      toolUseResult: {
        type: "create",
        filePath: "/workspace/.keep",
        content: "",
        structuredPatch: [],
        originalFile: null,
        userModified: false,
      },
      diffStr: undefined,
    },
  ])("stores the diff panel patch for $case", (testCase) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const toolUseId = `toolu_01${testCase.toolName}Patch`;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-claude-${testCase.toolName}-patch`),
          text: "Change it.",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "assistant",
          message: {
            model: "claude-sonnet-4-6",
            id: `msg_${testCase.toolName}_patch`,
            type: "message",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: toolUseId,
                name: testCase.toolName,
                input: testCase.toolInput,
              },
            ],
          },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-000000000793",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: toolUseId,
                content: `The file ${testCase.toolInput.file_path} has been updated successfully.`,
              },
            ],
          },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-000000000794",
          session_id: WAKE_NATIVE_SESSION,
          tool_use_result: testCase.toolUseResult,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000795", result: "Done." }),
      );
      yield* harness.awaitTerminal(1);

      const fileChange = harness.events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === toolUseId,
      );
      assert(
        fileChange?.type === "turn_item.updated" && fileChange.turnItem.type === "file_change",
      );
      const { diffStr } = fileChange.turnItem;
      assert.equal(diffStr, testCase.diffStr);
      if (diffStr !== undefined) {
        assert.equal(parsePatch(diffStr)[0]?.newFileName, testCase.toolInput.file_path);
      }
    }).pipe(provideAdapterTestServices),
  );

  it.effect("releases output held for a prompt echo when the stream ends", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
      });
      const now = yield* DateTime.now;
      const firstAttempt = RunAttemptId.make("attempt-claude-echo-1");
      const secondAttempt = RunAttemptId.make("attempt-claude-echo-2");
      const stamp = (frame: SDKMessage, promptIndex: number) =>
        claudeSdkFrame({
          ...frame,
          user_message_uuid: harness.promptUuid(promptIndex),
        });
      const assistantTexts = () =>
        harness.events.flatMap((event) =>
          event.type === "message.updated" && event.message.role === "assistant"
            ? [event.message.text]
            : [],
        );

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: firstAttempt,
          text: "First.",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        stamp(
          makeAssistantTextFrame({ uuid: "00000000-0000-4000-8000-000000000701", text: "One." }),
          0,
        ),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        stamp(makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000702", result: "One." }), 0),
      );
      yield* harness.awaitTerminal(1);

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: secondAttempt,
          text: "Second.",
          attachments: [],
          providerTurnOrdinal: 2,
        }),
      );
      yield* harness.offerAndWait(
        makeAssistantTextFrame({ uuid: "00000000-0000-4000-8000-000000000703", text: "Two." }),
      );
      assert.deepEqual(assistantTexts(), ["One."]);

      yield* Queue.shutdown(harness.sdkMessages);
      yield* harness.awaitTerminal(2);
      assert.deepEqual(assistantTexts(), ["One.", "Two."]);
      assert.equal(harness.terminalEvents()[1]?.status, "failed");
    }).pipe(provideAdapterTestServices),
  );

  // regression: #16897 a prompt whose uuid the session already holds must not hang or end early
  it.effect("keeps a started prompt running until its result", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-started-prompt"),
          text: "Bump this PR to the latest main.",
          attachments: [],
        }),
      );
      const lifecycle = (state: string, uuid: string) =>
        claudeSdkFrame({
          type: "command_lifecycle",
          command_uuid: harness.promptUuid(0),
          state,
          uuid,
          session_id: WAKE_NATIVE_SESSION,
        });
      yield* Queue.offer(
        harness.sdkMessages,
        lifecycle("queued", "00000000-0000-4000-8000-000000000791"),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        lifecycle("started", "00000000-0000-4000-8000-000000000792"),
      );
      // The CLI can report the prompt completed before its turn's result.
      yield* Queue.offer(
        harness.sdkMessages,
        lifecycle("completed", "00000000-0000-4000-8000-000000000793"),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000794", result: "Done." }),
          user_message_uuid: harness.promptUuid(0),
        }),
      );
      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(provideAdapterTestServices),
  );
});

describe("ClaudeAdapterV2 query message stream", () => {
  it.effect("closes the query when the message stream is interrupted mid-read", () =>
    Effect.gen(function* () {
      let closed = false;
      let releaseRead = () => {};
      const readStarted = Promise.withResolvers<void>();
      // Keep the read pending until close() releases it.
      // oxlint-disable-next-line require-yield
      async function* sdkMessages(): AsyncGenerator<SDKMessage, void> {
        for (;;) {
          if (closed) return;
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
            readStarted.resolve();
          });
        }
      }
      const generator = sdkMessages();
      const close = () => {
        closed = true;
        releaseRead();
      };
      const query = {
        next: () => generator.next(),
        return: async (value?: void) => {
          close();
          return generator.return(value);
        },
        throw: (error?: unknown) => generator.throw(error),
        [Symbol.asyncIterator]: () => generator,
        close,
      } as unknown as ClaudeQuery;

      const scope = yield* Scope.make();
      yield* Stream.fromAsyncIterable(claudeQueryMessages(query), (cause) => cause).pipe(
        Stream.runForEach(() => Effect.void),
        Effect.forkIn(scope),
      );
      yield* Effect.promise(() => readStarted.promise);

      // The raw async generator's return() queues behind its pending read and deadlocks scope close.
      yield* Scope.close(scope, Exit.void);
      assert.isTrue(closed);
    }),
  );
});
