import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import { bundledMockAgentPath, toMockAgentEnv } from "../../testUtils/bundledAcpAgents.ts";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { makeAntigravityAdapterV2 } from "./AntigravityAdapterV2.ts";
import { threadFixture } from "../testkit/OrchestrationBuilders.ts";
import { layerSession, openSessionWithRunningCommand } from "./AntigravityAdapterV2.testkit.ts";

describe("AntigravityAdapterV2 work after the prompt ends", () => {
  it.effect("steers a run held open by a detached subagent without stopping it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const opened = yield* openSessionWithRunningCommand({}, profile, {
        agentVersion: "1.5.11",
        holdsFirstPrompt: false,
      });
      const { session, providerThread, usage, send, startTurn, until, throughPromptSettled } =
        opened;
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;
      const providerTurnId = prompt.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* TestClock.adjust("10 minutes");

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Also check the footnotes",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's subagents");
      assert.lengthOf(opened.prompts, 2);
      yield* write(records("mock-session-1", "messages"), "report.json", { sender: "child-1" });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "I'll have the footnotes checked too." },
      });
      yield* send(usage);
      yield* opened.releaseSteer;
      const run = [...prompt, ...(yield* until((event) => event.type === "turn.terminal"))];
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "I'll have the footnotes checked too.");
      const subagentStatuses = run.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent.status] : [],
      );
      assert.notInclude(subagentStatuses, "interrupted");
      assert.equal(subagentStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  // Files as agy 1.5.12 wrote them: the launch sits in the child's inbox, and the child's report
  // lands in the parent's inbox with no session update. Only the agent's own reply follows.
  it.effect.each([
    { reports: "after the prompt ends", duringPrompt: false },
    { reports: "while the prompt runs", duringPrompt: true },
  ])("keeps a detached subagent running until it reports $reports", ({ duringPrompt }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const report = write(records("mock-session-1", "messages"), "report.json", {
        sender: "child-1",
      });
      if (duringPrompt) yield* report;

      const { usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, profile);
      yield* startTurn(1, false);
      const statuses = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
        events.flatMap((event) =>
          event.type === "subagent.updated" ? [event.subagent.status] : [],
        );
      const prompt = yield* throughPromptSettled;
      assert.equal(statuses(prompt).at(-1), duringPrompt ? "idle" : "running");
      if (!duringPrompt) {
        yield* TestClock.adjust("10 minutes");
        yield* report;
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The researcher found it." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
      }
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.equal(statuses([...prompt, ...run]).at(-1), "idle");
      assert.equal(
        JSON.stringify(run).includes("The researcher found it."),
        !duringPrompt,
        "the reply about the report is part of the run",
      );
      assert.lengthOf(offers, 0, "the open run needs no continuation");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("reopens a child at prompt settlement and follows it through another wake", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped();
      const write = (session: string, kind: string, name: string, value: unknown) => {
        const directory = path.join(
          profile,
          "antigravity-acp",
          "brain",
          session,
          ".system_generated",
          kind,
        );
        return fs
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(fs.writeFileString(path.join(directory, name), JSON.stringify(value))),
          );
      };
      const root = "mock-session-1";
      const report = (timestamp: string) =>
        write(root, "messages", "report.json", { sender: "child-1", timestamp });
      const wake = (timestamp: string, sender = root) =>
        write("child-1", "messages", "wake.json", {
          sender,
          timestamp,
          priority: "MESSAGE_PRIORITY_HIGH",
        });
      yield* write(root, "subagents", "child-1.json", {});
      yield* write("child-1", "messages", "launch.json", {
        sender: root,
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      yield* report("2026-12-06T23:14:01Z");
      const release = yield* Deferred.make<void>();
      const { startTurn, until, throughPromptSettled, send, usage, scheduledFinalizes } =
        yield* openSessionWithRunningCommand({}, profile, undefined, {
          beforePromptEnd: Deferred.await(release),
        });
      const childStatus = (status: string) => (event: ProviderAdapter.ProviderAdapterV2Event) =>
        event.type === "subagent.updated" && event.subagent.status === status;
      yield* startTurn(1, false);
      yield* until(childStatus("idle"));
      yield* wake("2026-12-06T23:14:02Z");
      yield* Deferred.succeed(release, undefined);
      const settled = yield* throughPromptSettled;
      assert.isTrue(settled.some(childStatus("running")));
      assert.isFalse(settled.some((event) => event.type === "app_thread.created"));
      yield* report("2026-12-06T23:14:03Z");
      yield* TestClock.adjust("2 seconds");
      yield* until(childStatus("idle"));
      yield* Queue.take(scheduledFinalizes);
      yield* wake("2026-12-06T23:14:04Z");
      yield* send(usage);
      yield* until(childStatus("running"));
      yield* report("2026-12-06T23:14:05Z");
      yield* TestClock.adjust("2 seconds");
      yield* until(childStatus("idle"));
      yield* Queue.take(scheduledFinalizes);
      // A task can wake the child during the quiet window without a parent ACP update.
      yield* wake("2026-12-06T23:14:06Z", "child-1/task-2");
      yield* TestClock.adjust("3 seconds");
      const rechecked = yield* until(
        (event) => childStatus("running")(event) || event.type === "turn.terminal",
      );
      assert.isTrue(rechecked.some(childStatus("running")));
      yield* report("2026-12-06T23:14:07Z");
      yield* TestClock.adjust("2 seconds");
      yield* until(childStatus("idle"));
      yield* Queue.take(scheduledFinalizes);
      yield* TestClock.adjust("3 seconds");
      const terminal = (yield* until((event) => event.type === "turn.terminal")).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "projects Antigravity subagent transcript thinking, typed tools, and assistant reply live and keeps them when Idle",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-subagent-live-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("child-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };

        yield* writeJson(records("mock-session-1", "subagents"), "child-1.json", {
          conversationId: "child-1",
          subagentDescriptor: { role: "Codebase Researcher" },
        });
        yield* writeJson(records("child-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Read README.md",
          sourceMetadata: {
            tool: { toolCall: { id: "call_research", name: "invoke_subagent" } },
          },
        });
        // While running, the child has written thinking, a completed read_file, an edit_file, and a running command.
        yield* writeTranscript([
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Read README.md" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "Checking README.md and applying the fix.",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/README.md"' } },
              {
                name: "edit_file",
                args: {
                  Path: '"/project/README.md"',
                  Target: '"old"',
                  Replacement: '"new"',
                },
              },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' },
              },
            ],
          },
          {
            step_index: 2,
            type: "GENERIC",
            status: "DONE",
            content: "Created At: 2026-11-26T02:00:00+01:00\n1: old line",
          },
          {
            step_index: 3,
            type: "GENERIC",
            status: "DONE",
            content: "Updated README.md",
          },
        ]);

        const { usage, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, profile);
        yield* startTurn(1, false);
        const promptEvents = yield* throughPromptSettled;

        const childThread = promptEvents.find((event) => event.type === "app_thread.created");
        assert.isDefined(childThread);
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Give the live transcript follower a poll tick while the subagent is still running.
        yield* TestClock.adjust("1 second");

        // Now the child completes its command, writes its final assistant reply, and reports back to parent.
        yield* writeTranscript([
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Read README.md" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "Checking README.md and applying the fix.",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/README.md"' } },
              {
                name: "edit_file",
                args: {
                  Path: '"/project/README.md"',
                  Target: '"old"',
                  Replacement: '"new"',
                },
              },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' },
              },
            ],
          },
          {
            step_index: 2,
            type: "GENERIC",
            status: "DONE",
            content: "Created At: 2026-11-26T02:00:00+01:00\n1: old line",
          },
          {
            step_index: 3,
            type: "GENERIC",
            status: "DONE",
            content: "Updated README.md",
          },
          {
            step_index: 4,
            type: "GENERIC",
            status: "DONE",
            content: "All tests passed.",
          },
          {
            step_index: 5,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Updated README.md and verified all tests pass.",
          },
        ]);
        yield* writeJson(records("mock-session-1", "messages"), "report.json", {
          sender: "child-1",
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The researcher finished." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const tailEvents = yield* until((event) => event.type === "turn.terminal");
        const allEvents = [...promptEvents, ...tailEvents];

        const childItemsById = new Map<
          string,
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn_item.updated" }>["turnItem"]
        >();
        for (const event of allEvents) {
          if (event.type === "turn_item.updated" && event.turnItem.threadId === childThreadId) {
            childItemsById.set(String(event.turnItem.id), event.turnItem);
          }
        }
        const childItems = [...childItemsById.values()].toSorted((a, b) => a.ordinal - b.ordinal);
        assert.deepEqual(
          childItems.map((item) => item.type),
          [
            "user_message",
            "reasoning",
            "dynamic_tool",
            "file_change",
            "command_execution",
            "assistant_message",
          ],
        );
        const reasoning = childItems[1];
        assert.equal(
          reasoning?.type === "reasoning" ? reasoning.text : null,
          "Checking README.md and applying the fix.",
        );
        const readItem = childItems[2];
        assert.equal(readItem?.type === "dynamic_tool" ? readItem.toolName : null, "Read");
        assert.equal(readItem?.type === "dynamic_tool" ? readItem.output : null, "1: old line");
        const fileChange = childItems[3];
        assert.equal(
          fileChange?.type === "file_change" ? fileChange.fileName : null,
          "/project/README.md",
        );
        assert.include(
          fileChange?.type === "file_change" ? (fileChange.diffStr ?? "") : "",
          "-old",
        );
        assert.include(
          fileChange?.type === "file_change" ? (fileChange.diffStr ?? "") : "",
          "+new",
        );
        const command = childItems[4];
        assert.equal(command?.type === "command_execution" ? command.input : null, "pnpm test");
        assert.equal(
          command?.type === "command_execution" ? command.output : null,
          "All tests passed.",
        );
        assert.equal(command?.status, "completed");
        const assistant = childItems[5];
        assert.equal(
          assistant?.type === "assistant_message" ? assistant.text : null,
          "Updated README.md and verified all tests pass.",
        );

        const lastSubagent = allEvents.findLast((event) => event.type === "subagent.updated");
        assert.equal(
          lastSubagent?.type === "subagent.updated" ? lastSubagent.subagent.status : null,
          "idle",
        );
        assert.equal(
          lastSubagent?.type === "subagent.updated" ? lastSubagent.subagent.result : null,
          "Updated README.md and verified all tests pass.",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    {
      name: "a built-in type that routes to another model and level under an inheriting call",
      requested: undefined,
      reported: "gemini-test-high-tiered-high",
      launched: { instanceId: "antigravity-wake-test", model: "gemini-test-low" },
      executed: {
        instanceId: "antigravity-wake-test",
        model: "gemini-test-high",
        options: [{ id: "thought_level", value: "high" }],
      },
    },
    {
      name: "a call that names its model",
      requested: "flash",
      reported: "gemini-3.8-flash-low",
      launched: { instanceId: "antigravity-wake-test", model: "flash" },
      executed: {
        instanceId: "antigravity-wake-test",
        model: "gemini-3.8-flash",
        options: [{ id: "thought_level", value: "low" }],
      },
    },
    {
      name: "an inheriting call that runs on the parent's model and level",
      requested: "inherit",
      reported: "gemini-test-low-xhigh",
      launched: { instanceId: "antigravity-wake-test", model: "gemini-test-low" },
      executed: {
        instanceId: "antigravity-wake-test",
        model: "gemini-test-low",
        options: [{ id: "thought_level", value: "xhigh" }],
      },
    },
    {
      name: "a child whose steps report no model",
      requested: undefined,
      reported: undefined,
      launched: { instanceId: "antigravity-wake-test", model: "gemini-test-low" },
      executed: undefined,
    },
    {
      name: "a model first reported by the step that finishes the child",
      requested: undefined,
      reported: "gemini-test-high-tiered-high",
      reportedAtFinish: true,
      launched: { instanceId: "antigravity-wake-test", model: "gemini-test-low" },
      executed: {
        instanceId: "antigravity-wake-test",
        model: "gemini-test-high",
        options: [{ id: "thought_level", value: "high" }],
      },
    },
  ] as ReadonlyArray<{
    readonly name: string;
    readonly requested: string | undefined;
    readonly reported: string | undefined;
    readonly reportedAtFinish?: boolean;
    readonly launched: { readonly instanceId: string; readonly model: string };
    readonly executed:
      | {
          readonly instanceId: string;
          readonly model: string;
          readonly options: ReadonlyArray<{ readonly id: string; readonly value: string }>;
        }
      | undefined;
  }>)("labels the native subagent with what it ran on: $name", (testCase) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-subagent-model-",
      });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const writeJson = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      const ranOn = testCase.reported === undefined ? {} : { model: testCase.reported };
      const writeTranscript = (lines: ReadonlyArray<unknown>) => {
        const directory = records("child-1", "logs");
        return fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(
                path.join(directory, "transcript.jsonl"),
                `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
              ),
            ),
          );
      };
      yield* writeJson(records("mock-session-1", "subagents"), "child-1.json", {
        conversationId: "child-1",
        subagentDescriptor: { role: "Meme Illustrator" },
      });
      yield* writeJson(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        content: "Draw the meme",
        sourceMetadata: {
          tool: { toolCall: { id: "call_meme", name: "invoke_subagent" } },
        },
      });
      const opening = {
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: "Draw the meme",
      };
      const planned = {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "Composing the scene.",
        tool_calls: [{ name: "generate_image", args: { Prompt: '"meme"' } }],
        ...(testCase.reportedAtFinish === true ? {} : ranOn),
      };
      yield* writeTranscript([opening, planned]);

      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, profile, undefined, {
          profileDirectory: profile,
          thoughtLevel: "xhigh",
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_meme",
              kind: "other",
              title: "Run invoke_subagent",
              status: "completed",
              rawInput: {
                TypeName: "image-generator",
                Role: "Meme Illustrator",
                Prompt: "Draw the meme",
                ...(testCase.requested === undefined ? {} : { Model: testCase.requested }),
              },
            },
          ],
        });
      yield* startTurn(1, false);
      const promptEvents = yield* throughPromptSettled;
      const launched = promptEvents.find((event) => event.type === "app_thread.created");
      assert.deepEqual(
        launched?.type === "app_thread.created" ? launched.appThread.modelSelection : null,
        testCase.launched,
      );
      const childThreadId =
        launched?.type === "app_thread.created" ? launched.appThread.id : undefined;

      yield* TestClock.adjust("1 second");
      yield* writeTranscript([
        opening,
        planned,
        { step_index: 2, type: "GENERIC", status: "DONE", content: "Saved meme.png" },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Saved the meme.",
          ...ranOn,
        },
      ]);
      yield* writeJson(records("mock-session-1", "messages"), "report.json", {
        sender: "child-1",
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The illustrator finished." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const allEvents = [...promptEvents, ...(yield* until((e) => e.type === "turn.terminal"))];

      // The child thread is created once; the ingestor moves it to the subagent's selection.
      assert.lengthOf(
        allEvents.filter(
          (event) => event.type === "app_thread.created" && event.appThread.id === childThreadId,
        ),
        1,
      );
      const subagents = allEvents.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent] : [],
      );
      assert.equal(subagents.at(0)?.model, testCase.requested === "flash" ? "flash" : null);
      assert.equal(subagents.at(-1)?.executedModel, testCase.executed?.model);
      assert.deepEqual<unknown>(subagents.at(-1)?.modelSelection, testCase.executed);
      assert.equal(subagents.at(-1)?.status, "idle");

      // Idle goes out with the subagent's own node update, never early from a transcript read.
      const firstIdle = allEvents.findIndex(
        (event) => event.type === "subagent.updated" && event.subagent.status === "idle",
      );
      const idleNode = allEvents.findIndex(
        (event) =>
          event.type === "node.updated" &&
          event.node.id === subagents.at(-1)?.id &&
          event.node.status === "idle",
      );
      assert.isAtLeast(idleNode, 0);
      assert.isAbove(firstIdle, idleNode);
      const idle = allEvents[firstIdle];
      assert.deepEqual<unknown>(
        idle?.type === "subagent.updated" ? idle.subagent.modelSelection : undefined,
        testCase.executed,
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "labels a swarm only once every worker ran on one model, and takes it back when one differs",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-swarm-model-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeFile = (directory: string, name: string, body: string) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), body)));
        const args = { action: "add", name: "shard", brief: "Inspect", tasks: ["One", "Two"] };
        const writeWorker = Effect.fn("writeWorker")(function* (
          index: 1 | 2,
          models: ReadonlyArray<string>,
        ) {
          const workerId = `worker-${index}`;
          yield* writeFile(
            records("mock-session-1", "subagents"),
            `${workerId}.json`,
            JSON.stringify({
              conversationId: workerId,
              subagentDescriptor: { typeName: "self", role: `Swarm Worker (shard-${index})` },
            }),
          );
          yield* writeFile(
            records(workerId, "messages"),
            "launch.json",
            JSON.stringify({
              sender: "mock-session-1",
              content: `Task for shard-${index}`,
              sourceMetadata: {
                tool: {
                  conversationId: "mock-session-1",
                  toolCall: {
                    id: "call_swarm",
                    name: "swarm",
                    argumentsJson: JSON.stringify(args),
                  },
                },
              },
            }),
          );
          yield* writeFile(
            records(workerId, "logs"),
            "transcript.jsonl",
            models
              .map((model, step) =>
                JSON.stringify({
                  step_index: step + 1,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: `shard-${index} step ${step + 1}`,
                  model,
                }),
              )
              .join("\n") + "\n",
          );
        });
        const launched = { instanceId: "antigravity-wake-test", model: "gemini-test-low" };
        const ranOnHigh = {
          instanceId: "antigravity-wake-test",
          model: "gemini-test-high",
          options: [{ id: "thought_level", value: "high" }],
        };
        const swarmUpdates = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
          events.flatMap((event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm"
              ? [event.subagent]
              : [],
          );

        yield* writeWorker(1, ["gemini-test-high-tiered-high"]);
        const { startTurn, until, throughPromptSettled } = yield* openSessionWithRunningCommand(
          {},
          profile,
          undefined,
          {
            profileDirectory: profile,
            thoughtLevel: "xhigh",
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_swarm",
                kind: "other",
                title: "Run swarm",
                status: "completed",
                rawInput: args,
              },
            ],
          },
        );
        yield* startTurn(1, false);
        const shows = (text: string) => (event: ProviderAdapter.ProviderAdapterV2Event) =>
          event.type === "turn_item.updated" && JSON.stringify(event.turnItem).includes(text);
        const labeled = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          event.type === "subagent.updated" && event.subagent.executedModel !== undefined;
        const seen = [...(yield* throughPromptSettled)];
        yield* TestClock.adjust("1 second");
        seen.push(...(yield* until(shows("shard-1 step 1"))));
        yield* writeWorker(2, ["gemini-test-high-tiered-high"]);
        yield* TestClock.adjust("2 seconds");
        seen.push(...(yield* until(shows("shard-2 step 1"))));
        // Only one worker of two had reported until now, so the swarm kept its launch selection.
        assert.isFalse(seen.some(labeled));
        const agreed = swarmUpdates(yield* until(labeled)).at(-1);
        assert.equal(agreed?.executedModel, "gemini-test-high");
        assert.deepEqual<unknown>(agreed?.modelSelection, ranOnHigh);

        yield* writeWorker(2, ["gemini-test-high-tiered-high", "gemini-3.8-flash-low"]);
        yield* TestClock.adjust("5 seconds");
        const retracted = swarmUpdates(
          yield* until(
            (event) =>
              event.type === "subagent.updated" && event.subagent.executedModel === undefined,
          ),
        ).at(-1);
        assert.isUndefined(retracted?.executedModel);
        assert.deepEqual<unknown>(retracted?.modelSelection, launched);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "captures a subagent's closing assistant reply written shortly after send_message marks it Idle",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-subagent-trailing-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("child-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };

        yield* writeJson(records("mock-session-1", "subagents"), "child-1.json", {
          conversationId: "child-1",
          subagentDescriptor: { role: "Rich Format Tester" },
        });
        yield* writeJson(records("child-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Format a markdown summary",
          sourceMetadata: {
            tool: { toolCall: { id: "call_research", name: "invoke_subagent" } },
          },
        });
        const preReplySteps = [
          {
            step_index: 0,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "Format a markdown summary",
          },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "send_message", args: { Message: '"Done!"' } }],
          },
          { step_index: 2, type: "GENERIC", status: "DONE", content: "Message sent." },
        ];
        yield* writeTranscript(preReplySteps);
        yield* writeJson(records("mock-session-1", "messages"), "report.json", {
          sender: "child-1",
        });

        const { startTurn, until, throughPromptSettled, session, providerThread } =
          yield* openSessionWithRunningCommand({}, profile);
        const runKeepsIngesting = session.hasPendingBackgroundWorkForThread!(providerThread);
        yield* startTurn(1, false);
        const promptEvents = yield* throughPromptSettled;
        const childThread = promptEvents.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Child became Idle as soon as report.json landed, before its closing PLANNER_RESPONSE flushed.
        const idleSubagent = promptEvents.findLast((event) => event.type === "subagent.updated");
        assert.equal(
          idleSubagent?.type === "subagent.updated" ? idleSubagent.subagent.status : null,
          "idle",
        );
        // The run reads this probe once the root ends; it must already hold the drain at Idle.
        assert.isTrue(yield* runKeepsIngesting);

        // Closing reply lands in transcript.jsonl after Idle.
        yield* writeTranscript([
          ...preReplySteps,
          {
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |",
          },
        ]);
        yield* TestClock.adjust("2 seconds");
        const trailingEvents = yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message",
        );
        const assistantItem = trailingEvents.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message",
        );
        assert.equal(
          assistantItem?.type === "turn_item.updated" &&
            assistantItem.turnItem.type === "assistant_message"
            ? assistantItem.turnItem.text
            : null,
          "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |",
        );
        // The drain ends with a subagent event, so the run re-checks and stops ingesting.
        let pending = true;
        for (let attempt = 0; attempt < 2 && pending; attempt += 1) {
          yield* until((event) => event.type === "subagent.updated");
          pending = yield* runKeepsIngesting;
        }
        assert.isFalse(pending);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "idles a detached subagent live when it reports while the parent prompt and siblings are still running",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-subagent-live-idle-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (childId: string, lines: ReadonlyArray<unknown>) => {
          const directory = records(childId, "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };
        const registerChild = (childId: string, callId: string, role: string, promptText: string) =>
          Effect.all([
            writeJson(records("mock-session-1", "subagents"), `${childId}.json`, {
              conversationId: childId,
              subagentDescriptor: { typeName: "image-generator", role },
              state: "SUBAGENT_STATE_ALIVE",
            }),
            writeJson(records(childId, "messages"), "launch.json", {
              sender: "mock-session-1",
              content: promptText,
              sourceMetadata: {
                tool: {
                  conversationId: "mock-session-1",
                  toolCall: { id: callId, name: "invoke_subagent" },
                },
              },
            }),
          ]);

        yield* registerChild("child-a", "call_portrait_a", "Portrait Gen A", "Draw portrait A");
        yield* registerChild("child-b", "call_portrait_b", "Portrait Gen B", "Draw portrait B");
        yield* writeTranscript("child-a", [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Draw portrait A" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-test-high-tiered-high",
            tool_calls: [{ name: "generate_image", args: { Prompt: '"portrait A"' } }],
          },
        ]);
        yield* writeTranscript("child-b", [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Draw portrait B" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-test-high-tiered-high",
            tool_calls: [{ name: "generate_image", args: { Prompt: '"portrait B"' } }],
          },
        ]);

        const {
          startTurn,
          until,
          throughPromptSettled,
          scheduledFinalizes,
          session,
          providerThread,
        } = yield* openSessionWithRunningCommand({}, profile, undefined, {
          profileDirectory: profile,
          thoughtLevel: "xhigh",
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_portrait_a",
              kind: "other",
              title: "Run invoke_subagent",
              status: "completed",
              rawInput: {
                TypeName: "image-generator",
                Role: "Portrait Gen A",
                Prompt: "Draw portrait A",
              },
            },
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_portrait_b",
              kind: "other",
              title: "Run invoke_subagent",
              status: "completed",
              rawInput: {
                TypeName: "image-generator",
                Role: "Portrait Gen B",
                Prompt: "Draw portrait B",
              },
            },
          ],
        });
        yield* startTurn(1, false);
        const observed: Array<ProviderAdapter.ProviderAdapterV2Event> = [
          ...(yield* throughPromptSettled),
        ];
        const hasExecutedModel = (callId: string) =>
          observed.some(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.nativeTaskRef?.nativeId === callId &&
              event.subagent.executedModel === "gemini-test-high",
          );
        while (!hasExecutedModel("call_portrait_a") || !hasExecutedModel("call_portrait_b")) {
          observed.push(
            ...(yield* until(
              (event) =>
                event.type === "subagent.updated" &&
                event.subagent.executedModel === "gemini-test-high",
            )),
          );
        }

        // First child finishes and writes to parent's inbox while sibling is still running and no usage_update arrives.
        yield* writeTranscript("child-a", [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Draw portrait A" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-test-high-tiered-high",
            tool_calls: [{ name: "generate_image", args: { Prompt: '"portrait A"' } }],
          },
          { step_index: 2, type: "GENERIC", status: "DONE", content: "Saved portrait_a.png" },
          {
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-test-high-tiered-high",
            content: "Generated portrait_a.png and sent path to parent.",
          },
        ]);
        yield* writeJson(records("mock-session-1", "messages"), "report-a.json", {
          sender: "child-a",
          priority: "MESSAGE_PRIORITY_HIGH",
        });
        yield* writeTranscript("child-b", [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Draw portrait B" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-test-high-tiered-high",
            tool_calls: [{ name: "generate_image", args: { Prompt: '"portrait B"' } }],
          },
          { step_index: 2, type: "GENERIC", status: "DONE", content: "Rendering portrait B" },
        ]);

        yield* TestClock.adjust("1 second");
        const poll1Events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        const hasChildAIdle = () =>
          poll1Events.some(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.nativeTaskRef?.nativeId === "call_portrait_a" &&
              event.subagent.status === "idle",
          );
        const hasChildBProgress = () =>
          poll1Events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              JSON.stringify(event.turnItem).includes("Rendering portrait B"),
          );
        while (!hasChildAIdle() || !hasChildBProgress()) {
          poll1Events.push(
            ...(yield* until(
              (event) =>
                (event.type === "subagent.updated" &&
                  event.subagent.nativeTaskRef?.nativeId === "call_portrait_a" &&
                  event.subagent.status === "idle") ||
                (event.type === "turn_item.updated" &&
                  JSON.stringify(event.turnItem).includes("Rendering portrait B")),
            )),
          );
        }
        const childA = poll1Events.findLast(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_portrait_a",
        );
        assert.equal(childA?.type === "subagent.updated" ? childA.subagent.status : null, "idle");
        assert.equal(
          childA?.type === "subagent.updated" ? childA.subagent.executedModel : null,
          "gemini-test-high",
        );
        assert.equal(
          childA?.type === "subagent.updated" ? childA.subagent.result : null,
          "Generated portrait_a.png and sent path to parent.",
        );
        // Sibling child-b is still running, so the parent run stays open without a turn.terminal.
        assert.isFalse(
          poll1Events.some(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.nativeTaskRef?.nativeId === "call_portrait_b" &&
              event.subagent.status === "idle",
          ),
        );
        assert.isFalse(poll1Events.some((event) => event.type === "turn.terminal"));
        assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(providerThread));
        assert.equal(yield* Queue.size(scheduledFinalizes), 0);

        // Killing the sibling settles it live too, and lets deferred finalize close the turn.
        yield* writeJson(records("mock-session-1", "subagents"), "child-b.json", {
          conversationId: "child-b",
          subagentDescriptor: { typeName: "image-generator", role: "Portrait Gen B" },
          state: "SUBAGENT_STATE_KILLED",
        });
        yield* writeJson(records("mock-session-1", "messages"), "read.json", { "report-a": true });
        yield* TestClock.adjust("1 second");
        const childBIdleEvents = yield* until(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_portrait_b" &&
            event.subagent.status === "idle",
        );
        assert.isTrue(
          childBIdleEvents.some(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.nativeTaskRef?.nativeId === "call_portrait_b" &&
              event.subagent.status === "idle",
          ),
        );
        yield* Queue.take(scheduledFinalizes);
        yield* TestClock.adjust("3 seconds");
        const tailEvents = yield* until((event) => event.type === "turn.terminal");
        assert.equal(tailEvents.at(-1)?.type, "turn.terminal");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("ends a continuation run whose replayed reply launched a subagent", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      // No records: nothing proves a child is at work, so none may hold a run open.
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const { usage, offers, send, startTurn, throughTerminal } =
        yield* openSessionWithRunningCommand({}, profile);
      yield* startTurn(1, false);
      yield* throughTerminal;
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_follow_up",
        kind: "other",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: { TypeName: "research", Role: "Checker", Prompt: "Check it" },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Started a checker." },
      });
      yield* send(usage);
      assert.lengthOf(offers, 1, "the agent's own reply must wake the thread");
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      yield* TestClock.adjust("3 seconds");
      const terminal = (yield* throughTerminal).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 subagent reads", () => {
  it.effect("completes a read T3 served when the agent later fails it with a step error", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* bundledMockAgentPath;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-reads-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-reads-outside-",
      });
      const served = path.join(workspace, "served.ts");
      yield* fileSystem.writeFileString(served, "export {};");
      const denied = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(denied, "secret");
      const unseen = path.join(workspace, "unseen.ts");
      const retried = path.join(workspace, "retried.ts");
      const stepError = 'Model produced invalid output. ("model output error")';
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-subagent-reads-test");
      const threadId = ThreadId.make("thread-antigravity-subagent-reads");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: toMockAgentEnv({ antigravity: true }),
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              // agy_acp_server announces a subagent's client_view_file on the parent session,
              // never completes it, then fails every open call with the next step error.
              prompt: () =>
                Effect.gen(function* () {
                  if (sessionUpdate === undefined || readTextFile === undefined) {
                    return yield* Effect.die("the adapter must handle updates and reads");
                  }
                  const send = sessionUpdate;
                  const handleRead = readTextFile;
                  const update = (update: EffectAcpSchema.SessionUpdate) =>
                    send(
                      normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }),
                    );
                  // The agent's own view_file never reaches T3, so it must not take a served read.
                  const reads = [
                    ["call_native", served, "Running view_file"],
                    ["call_served", served, "Running client_view_file"],
                    ["call_missing", retried, "Running client_view_file"],
                    ["call_retried", retried, "Running client_view_file"],
                    ["call_denied", denied, "Running client_view_file"],
                    ["call_unseen", unseen, "Running client_view_file"],
                  ] as const;
                  for (const [toolCallId, target, title] of reads) {
                    yield* update({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title,
                      kind: "read",
                      status: "in_progress",
                      rawInput: { absolute_path: target },
                      locations: [{ path: target }],
                    });
                  }
                  const serve = (target: string) =>
                    handleRead(
                      { sessionId: "subagent-conversation", path: target },
                      { requestId: `read-${target}`, method: "fs/read_text_file" },
                    ).pipe(Effect.exit);
                  yield* serve(served);
                  yield* serve(retried);
                  yield* fileSystem.writeFileString(retried, "export {};").pipe(Effect.orDie);
                  yield* serve(retried);
                  yield* serve(denied);
                  for (const [toolCallId] of reads) {
                    yield* update({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "failed",
                      rawOutput: stepError,
                    });
                  }
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-subagent-reads"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: threadFixture({
          id: threadId,
          projectId: ProjectId.make("project-antigravity-subagent-reads"),
          title: "Antigravity subagent reads",
          providerInstanceId: instanceId,
          modelSelection,
          worktreePath: workspace,
          activeProviderThreadId: providerThread.id,
          createdAt: now,
        }),
        threadId,
        runId: RunId.make("run-antigravity-subagent-reads"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-subagent-reads"),
        rootNodeId: NodeId.make("node-antigravity-subagent-reads"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-subagent-reads"),
          text: "review the codebase",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const read = (nativeId: string) => {
        const event = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? { status: event.turnItem.status, output: event.turnItem.output }
          : undefined;
      };

      const firstEvent = (nativeId: string, status: string) =>
        events.findIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId &&
            event.turnItem.status === status,
        );
      // T3 completes a served read itself instead of leaving it running until the flush.
      assert.isAbove(firstEvent("call_served", "completed"), -1);
      assert.isBelow(firstEvent("call_served", "completed"), firstEvent("call_native", "failed"));
      const failed = { status: "failed" as const, output: stepError };
      assert.deepEqual(read("call_served"), { status: "completed", output: undefined });
      assert.deepEqual(read("call_retried"), { status: "completed", output: undefined });
      assert.deepEqual(read("call_native"), failed);
      assert.deepEqual(read("call_missing"), failed);
      assert.deepEqual(read("call_denied"), failed);
      assert.deepEqual(read("call_unseen"), failed);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 forwarded child tools", () => {
  it.effect("keeps the parent reply together and ignores child plans and edits", () =>
    Effect.gen(function* () {
      const child = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      const toolCallId = `${child}:edit`;
      const { startTurn, throughPromptSettled, throughTerminal, send, usage } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First, " } },
            {
              sessionUpdate: "tool_call",
              toolCallId,
              title: "Edit",
              kind: "edit",
              status: "in_progress",
            },
            {
              sessionUpdate: "tool_call_content_chunk",
              toolCallId,
              content: { type: "content", content: { type: "text", text: "child patch" } },
            },
            { sessionUpdate: "tool_call_update", toolCallId, status: "completed" },
            {
              sessionUpdate: "tool_call",
              toolCallId: `${child}:steps`,
              title: "Run update_steps",
              kind: "other",
              status: "completed",
              rawInput: { steps: [{ title: "Child checklist", status: "in_progress" }] },
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* throughTerminal));
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.status === "completed"
            ? [event.turnItem.text]
            : [],
        ),
        ["First, I'll render once the fetch finishes."],
      );
      assert.isFalse(
        events.some(
          (event) =>
            event.type === "plan.updated" ||
            (event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId?.startsWith(`${child}:`)),
        ),
      );
    }).pipe(Effect.provide(layerSession)),
  );
});
