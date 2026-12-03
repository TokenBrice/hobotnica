import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
  ProviderInstanceId,
  RunAttemptId,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import { TestClock } from "effect/testing";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_THREAD_CONFIG, buildCodexTurnStartParams } from "./codexTurnStart.ts";
import { CODEX_DRIVER_KIND } from "./codexIdentity.ts";
import {
  CODEX_TEST_MODEL_SELECTION,
  CODEX_TEST_RUNTIME_POLICY,
  makeCodexTestTurnInput,
  makeCodexReplayTurn,
  codexReplayPreamble,
  makeCodexReplayTranscript,
  withReplayRequestId,
  makeCodexReplayHarness,
} from "./CodexAdapterV2.testkit.ts";

describe("CodexAdapterV2 post-settle continuation", () => {
  // regression: #36520 MCP servers can tell a delegate_task child from a user thread
  it.effect("starts delegate_task children with the subagent thread source", () =>
    Effect.gen(function* () {
      const scenario = "delegated-thread-source";
      const preamble = codexReplayPreamble({
        nativeThreadId: "delegated-parent-thread",
        nativeTurnId: "unused",
        prompt: "unused",
      }).slice(0, 5);
      const childStart = codexReplayPreamble({
        nativeThreadId: "delegated-child-thread",
        nativeTurnId: "unused",
        prompt: "unused",
      })
        .slice(3, 5)
        .map((entry) => withReplayRequestId(entry, 3))
        .map((entry) =>
          entry.type === "expect_outbound" &&
          Predicate.isObject(entry.frame) &&
          Predicate.isObject(entry.frame["params"])
            ? {
                ...entry,
                frame: {
                  ...entry.frame,
                  params: { ...entry.frame["params"], threadSource: "subagent" },
                },
              }
            : entry,
        );
      const threadSources: Array<unknown> = [];
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({ scenario, entries: [...preamble, ...childStart] }),
        () => Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "thread/start" && Predicate.isObject(params)) {
              threadSources.push(params["threadSource"]);
            }
          }),
      );
      const childThreadId = (yield* IdAllocator.IdAllocatorV2).derive.delegatedTaskThread({
        commandId: CommandId.make(`mcp:${scenario}:delegate-task:child`),
      });
      yield* harness.runtime.ensureThread({
        threadId: childThreadId,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      assert.deepEqual(threadSources, [undefined, "subagent"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const RESUME_SCENARIO = "codex-resume-subagent";

  const RESUME_NATIVE_THREAD = "native-codex-resume-thread";

  const RESUME_NATIVE_TURN = "native-codex-resume-root-turn";

  const RESUME_CHILD_THREAD = "native-codex-resume-child-thread";

  const RESUME_CHILD_TURN_1 = "native-codex-resume-child-turn-1";

  const RESUME_CHILD_TURN_2 = "native-codex-resume-child-turn-2";

  const RESUME_PROMPT = "Spawn a sub-agent, nudge it, and reply NUDGED.";

  const childAgentMessage = (input: {
    readonly id: string;
    readonly text: string;
    readonly turnId: string;
    readonly completedAtMs: number;
    readonly afterMs?: number;
    readonly omitPhase?: boolean;
  }): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `item/completed/${input.id}`,
    ...(input.afterMs === undefined ? {} : { afterMs: input.afterMs }),
    frame: {
      method: "item/completed",
      params: {
        item: {
          type: "agentMessage",
          id: input.id,
          text: input.text,
          ...(input.omitPhase ? {} : { phase: "final_answer" as const }),
          memoryCitation: null,
        },
        threadId: RESUME_CHILD_THREAD,
        turnId: input.turnId,
        completedAtMs: input.completedAtMs,
      },
    },
  });

  const childTurnStarted = (
    turnId: string,
    afterMs?: number,
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `turn/started/${turnId}`,
    ...(afterMs === undefined ? {} : { afterMs }),
    frame: {
      method: "turn/started",
      params: {
        threadId: RESUME_CHILD_THREAD,
        turn: {
          ...makeCodexReplayTurn({ id: turnId, status: "inProgress" }),
          startedAt: turnId === RESUME_CHILD_TURN_2 ? 1782622470 : 1782622440,
        },
      },
    },
  });

  const childTurnCompleted = (
    turnId: string,
    afterMs?: number,
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `turn/completed/${turnId}`,
    ...(afterMs === undefined ? {} : { afterMs }),
    frame: {
      method: "turn/completed",
      params: {
        threadId: RESUME_CHILD_THREAD,
        turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
      },
    },
  });

  const resumeSubagentTranscript = makeCodexReplayTranscript({
    scenario: RESUME_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: RESUME_NATIVE_THREAD,
        nativeTurnId: RESUME_NATIVE_TURN,
        prompt: RESUME_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/completed/subAgentActivity-started",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "subAgentActivity",
              id: "call-codex-resume-spawn",
              kind: "started",
              agentThreadId: RESUME_CHILD_THREAD,
              agentPath: "/root/resume_agent",
            },
            threadId: RESUME_NATIVE_THREAD,
            turnId: RESUME_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      childTurnStarted(RESUME_CHILD_TURN_1),
      childAgentMessage({
        id: "child-first-answer",
        text: "CODEX_FIRST_DONE",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442000,
      }),
      childAgentMessage({
        id: "child-first-answer-empty",
        text: "",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442001,
        omitPhase: true,
      }),
      childAgentMessage({
        id: "child-first-answer-duplicate",
        text: "CODEX_FIRST_DONE",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442002,
      }),
      childTurnCompleted(RESUME_CHILD_TURN_1, 100),
      {
        type: "emit_inbound",
        label: "item/completed/root-answer",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "root-answer-resume",
              text: "NUDGED",
              phase: "final_answer",
              memoryCitation: null,
            },
            threadId: RESUME_NATIVE_THREAD,
            turnId: RESUME_NATIVE_TURN,
            completedAtMs: 1782622443000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed/root",
        frame: {
          method: "turn/completed",
          params: {
            threadId: RESUME_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: RESUME_NATIVE_TURN, status: "completed" }),
          },
        },
      },
      childTurnStarted(RESUME_CHILD_TURN_2, 30_000),
      childAgentMessage({
        id: "child-resume-answer",
        text: "CODEX_RESUME_DONE",
        turnId: RESUME_CHILD_TURN_2,
        completedAtMs: 1782622480000,
        afterMs: 30_000,
      }),
      childTurnCompleted(RESUME_CHILD_TURN_2),
    ],
  });

  it.effect("wakes the parent when a native child finishes after the parent's turn", () =>
    Effect.gen(function* () {
      const entries = resumeSubagentTranscript.entries;
      const labelIndex = (label: string) =>
        entries.findIndex((entry) => entry.type === "emit_inbound" && entry.label === label);
      const rootCompleted = labelIndex("turn/completed/root");
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...entries.slice(0, labelIndex(`turn/started/${RESUME_CHILD_TURN_1}`) + 1),
            ...entries.slice(rootCompleted - 1, rootCompleted + 1),
            childAgentMessage({
              id: "child-late-answer",
              text: "NATIVE_CHILD_16900_DONE",
              turnId: RESUME_CHILD_TURN_1,
              completedAtMs: 1782622480000,
              afterMs: 60_000,
            }),
            childTurnCompleted(RESUME_CHILD_TURN_1),
          ],
        }),
      );

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-late-child"),
          text: RESUME_PROMPT,
        }),
      );
      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      assert.lengthOf(harness.continuationRequests, 0);

      yield* TestClock.adjust("60 seconds");
      yield* harness.until(
        () => harness.subagentUpdates().at(-1)?.subagent.result === "NATIVE_CHILD_16900_DONE",
      );
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "completed");
      assert.lengthOf(harness.continuationRequests, 1);
      assert.include(harness.continuationRequests[0]?.detail, "NATIVE_CHILD_16900_DONE");
      assert.equal(harness.continuationRequests[0]?.delivery, "message_text");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const lateChildPrefix = () => {
    const entries = resumeSubagentTranscript.entries;
    const labelIndex = (label: string) =>
      entries.findIndex((entry) => entry.type === "emit_inbound" && entry.label === label);
    const rootCompleted = labelIndex("turn/completed/root");
    return {
      spawned: entries.slice(0, labelIndex(`turn/started/${RESUME_CHILD_TURN_1}`) + 1),
      rootFinished: entries.slice(rootCompleted - 1, rootCompleted + 1),
    };
  };

  it.effect.each(["completed", "failed", "interrupted", "starting", "replied-last"] as const)(
    "handles a late native child after the capacity retry %s",
    (parentStatus) =>
      Effect.gen(function* () {
        const retriedTurnId = "native-capacity-recovered-parent";
        const retrying = yield* Deferred.make<void>();
        const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [
          ...lateChildPrefix().spawned,
          {
            type: "emit_inbound",
            frame: {
              method: "turn/completed",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                turn: {
                  ...makeCodexReplayTurn({ id: RESUME_NATIVE_TURN, status: "failed" }),
                  error: {
                    message: "Selected model is at capacity.",
                    codexErrorInfo: "serverOverloaded",
                  },
                },
              },
            },
          },
          {
            type: "expect_outbound",
            frame: {
              id: 4,
              method: "turn/start",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                input: [],
                cwd: "/workspace",
                model: "gpt-5.4",
                approvalPolicy: "never",
                approvalsReviewer: "user",
                sandboxPolicy: { type: "dangerFullAccess" },
                summary: "auto",
                collaborationMode: { mode: "default", settings: { model: "gpt-5.4" } },
              },
            },
          },
          ...(parentStatus === "starting" ? [childTurnCompleted(RESUME_CHILD_TURN_1)] : []),
          {
            type: "emit_inbound",
            frame: {
              id: 4,
              result: {
                turn: makeCodexReplayTurn({ id: retriedTurnId, status: "inProgress" }),
              },
            },
          },
          {
            type: "emit_inbound",
            frame: {
              method: "turn/started",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                turn: makeCodexReplayTurn({ id: retriedTurnId, status: "inProgress" }),
              },
            },
          },
          {
            type: "emit_inbound",
            frame: {
              method: "turn/completed",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                turn: {
                  ...makeCodexReplayTurn({
                    id: retriedTurnId,
                    status:
                      parentStatus === "starting" || parentStatus === "replied-last"
                        ? "completed"
                        : parentStatus,
                  }),
                  error:
                    parentStatus === "failed"
                      ? { message: "Recovery failed.", codexErrorInfo: "internalServerError" }
                      : null,
                },
              },
            },
          },
          childAgentMessage({
            id: "child-after-capacity",
            text: "CAPACITY_CHILD_DONE",
            turnId: RESUME_CHILD_TURN_1,
            completedAtMs: 1782622480000,
            afterMs: 60_000,
          }),
          childTurnCompleted(RESUME_CHILD_TURN_1),
        ];
        if (parentStatus === "replied-last") {
          entries.push(...entries.splice(lateChildPrefix().spawned.length + 2, 1));
        }
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({ scenario: "capacity-late-child", entries }),
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "running"
              ? Deferred.succeed(retrying, undefined)
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("capacity-late-child"),
            text: RESUME_PROMPT,
          }),
        );
        yield* Deferred.await(retrying);
        yield* TestClock.adjust("2 seconds");
        if (parentStatus === "interrupted") assert.isEmpty(harness.terminalEvents());
        else {
          yield* harness.awaitTerminal(1);
          const terminal = harness.terminalEvents()[0];
          if (terminal?.status === "failed") assert.isTrue(terminal.childTurnsContinue);
        }
        yield* TestClock.adjust("60 seconds");
        yield* harness.until(
          () => harness.subagentUpdates().at(-1)?.subagent.status === "completed",
        );
        yield* harness.awaitTerminal(1);
        assert.lengthOf(
          harness.continuationRequests,
          parentStatus === "completed" || parentStatus === "replied-last" ? 1 : 0,
        );
        if (parentStatus === "completed" || parentStatus === "replied-last")
          assert.include(harness.continuationRequests[0]?.detail, "CAPACITY_CHILD_DONE");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("stops native children when capacity retry startup fails", () =>
    Effect.gen(function* () {
      const retrying = yield* Deferred.make<void>();
      const starting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const interrupts: unknown[] = [];
      let starts = 0;
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "capacity-start-fails-stop-child",
          entries: [
            ...lateChildPrefix().spawned,
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  turn: {
                    ...makeCodexReplayTurn({ id: RESUME_NATIVE_TURN, status: "failed" }),
                    error: { message: "At capacity", codexErrorInfo: "serverOverloaded" },
                  },
                },
              },
            },
            {
              type: "expect_outbound",
              frame: {
                id: 4,
                method: "turn/start",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  input: [],
                  cwd: "/workspace",
                  model: "gpt-5.4",
                  approvalPolicy: "never",
                  approvalsReviewer: "user",
                  sandboxPolicy: { type: "dangerFullAccess" },
                  summary: "auto",
                  collaborationMode: { mode: "default", settings: { model: "gpt-5.4" } },
                },
              },
            },
            {
              type: "emit_inbound",
              frame: { id: 4, error: { code: -32603, message: "Start failed" } },
            },
            {
              type: "expect_outbound",
              frame: {
                id: 5,
                method: "turn/interrupt",
                params: { threadId: RESUME_CHILD_THREAD, turnId: RESUME_CHILD_TURN_1 },
              },
            },
            { type: "emit_inbound", frame: { id: 5, result: {} } },
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_CHILD_THREAD,
                  turn: makeCodexReplayTurn({ id: RESUME_CHILD_TURN_1, status: "interrupted" }),
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.status === "running"
            ? Deferred.succeed(retrying, undefined)
            : Effect.void,
        (method, params) =>
          Effect.gen(function* () {
            if (method === "turn/interrupt") interrupts.push(params);
            if (method === "turn/start" && ++starts === 2) {
              yield* Deferred.succeed(starting, undefined);
              yield* Deferred.await(release);
            }
          }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("capacity-start-fails-stop-child"),
          text: RESUME_PROMPT,
        }),
      );
      yield* Deferred.await(retrying);
      const root = harness.events.find((event) => event.type === "provider_turn.updated");
      assert.equal(root?.type, "provider_turn.updated");
      if (root?.type !== "provider_turn.updated") return;
      yield* TestClock.adjust("2 seconds");
      yield* Deferred.await(starting);
      const stopping = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: root.providerTurn.id,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(stopping);
      assert.lengthOf(interrupts, 1);
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "interrupted");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("names a late child spawned without a prompt in its wake", () =>
    Effect.gen(function* () {
      const { spawned, rootFinished } = lateChildPrefix();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...spawned.map((entry) =>
              entry.type === "emit_inbound" &&
              entry.label === "item/completed/subAgentActivity-started"
                ? {
                    ...entry,
                    frame: {
                      method: "item/completed",
                      params: {
                        item: {
                          type: "collabAgentToolCall",
                          id: "call-codex-resume-spawn",
                          tool: "spawnAgent",
                          status: "completed",
                          senderThreadId: RESUME_NATIVE_THREAD,
                          receiverThreadIds: [RESUME_CHILD_THREAD],
                          agentsStates: {},
                        },
                        threadId: RESUME_NATIVE_THREAD,
                        turnId: RESUME_NATIVE_TURN,
                        completedAtMs: 1782622441000,
                      },
                    },
                  }
                : entry,
            ),
            ...rootFinished,
            childAgentMessage({
              id: "child-late-answer",
              text: "UNPROMPTED_CHILD_DONE",
              turnId: RESUME_CHILD_TURN_1,
              completedAtMs: 1782622480000,
              afterMs: 60_000,
            }),
            childTurnCompleted(RESUME_CHILD_TURN_1),
          ],
        }),
      );

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-unprompted-child"),
          text: RESUME_PROMPT,
        }),
      );
      yield* harness.awaitTerminal(1);
      yield* TestClock.adjust("60 seconds");
      yield* harness.until(() => harness.continuationRequests.length > 0);
      const subagent = harness.subagentUpdates().at(-1)?.subagent;
      assert.equal(subagent?.prompt, "");
      assert.equal(
        harness.continuationRequests[0]?.detail,
        `Subagent completed: ${subagent?.id}\n\nResult:\nUNPROMPTED_CHILD_DONE`,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("wakes the root only when its direct child finishes, not a grandchild", () =>
    Effect.gen(function* () {
      const grandchildThread = "native-codex-resume-grandchild-thread";
      const grandchildTurn = "native-codex-resume-grandchild-turn";
      const { spawned, rootFinished } = lateChildPrefix();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...spawned,
            {
              type: "emit_inbound",
              label: "item/completed/grandchild-spawn",
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    type: "subAgentActivity",
                    id: "call-codex-grandchild-spawn",
                    kind: "started",
                    agentThreadId: grandchildThread,
                    agentPath: "/root/resume_agent/grandchild",
                  },
                  threadId: RESUME_CHILD_THREAD,
                  turnId: RESUME_CHILD_TURN_1,
                  completedAtMs: 1782622441500,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/started/grandchild",
              frame: {
                method: "turn/started",
                params: {
                  threadId: grandchildThread,
                  turn: makeCodexReplayTurn({ id: grandchildTurn, status: "inProgress" }),
                },
              },
            },
            ...rootFinished,
            {
              type: "emit_inbound",
              label: "item/completed/grandchild-answer",
              afterMs: 30_000,
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    type: "agentMessage",
                    id: "grandchild-answer",
                    text: "GRANDCHILD_DONE",
                    phase: "final_answer",
                    memoryCitation: null,
                  },
                  threadId: grandchildThread,
                  turnId: grandchildTurn,
                  completedAtMs: 1782622470000,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/completed/grandchild",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: grandchildThread,
                  turn: makeCodexReplayTurn({ id: grandchildTurn, status: "completed" }),
                },
              },
            },
            childAgentMessage({
              id: "child-late-answer",
              text: "CHILD_AFTER_GRANDCHILD",
              turnId: RESUME_CHILD_TURN_1,
              completedAtMs: 1782622500000,
              afterMs: 30_000,
            }),
            childTurnCompleted(RESUME_CHILD_TURN_1),
          ],
        }),
      );

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-late-grandchild"),
          text: RESUME_PROMPT,
        }),
      );
      yield* harness.awaitTerminal(1);

      yield* TestClock.adjust("30 seconds");
      yield* harness.until(() =>
        harness.subagentUpdates().some((event) => event.subagent.result === "GRANDCHILD_DONE"),
      );
      assert.lengthOf(harness.continuationRequests, 0);

      yield* TestClock.adjust("30 seconds");
      yield* harness.until(() => harness.continuationRequests.length > 0);
      assert.lengthOf(harness.continuationRequests, 1);
      assert.include(harness.continuationRequests[0]?.detail, "CHILD_AFTER_GRANDCHILD");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("leaves a late child's result to the root's next turn when one is running", () =>
    Effect.gen(function* () {
      const secondPrompt = "Wait for the sub-agent.";
      const secondTurn = "native-codex-resume-root-turn-2";
      const { spawned, rootFinished } = lateChildPrefix();
      // Reuse the preamble's turn/start exchange under the session's next request id.
      const secondTurnStart = codexReplayPreamble({
        nativeThreadId: RESUME_NATIVE_THREAD,
        nativeTurnId: secondTurn,
        prompt: secondPrompt,
      })
        .slice(-3)
        .map((entry) =>
          entry.type !== "runtime_exit" &&
          typeof entry.frame === "object" &&
          entry.frame !== null &&
          "id" in entry.frame
            ? { ...entry, frame: { ...entry.frame, id: 4 } }
            : entry,
        );
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...spawned,
            ...rootFinished,
            ...secondTurnStart,
            childAgentMessage({
              id: "child-late-answer",
              text: "CHILD_DURING_SECOND_TURN",
              turnId: RESUME_CHILD_TURN_1,
              completedAtMs: 1782622480000,
            }),
            childTurnCompleted(RESUME_CHILD_TURN_1),
            {
              type: "emit_inbound",
              label: "turn/completed/root-2",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  turn: makeCodexReplayTurn({ id: secondTurn, status: "completed" }),
                },
              },
            },
          ],
        }),
      );

      const turnInput = (index: number, text: string) =>
        Effect.gen(function* () {
          return {
            ...makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(`attempt-codex-active-root-${index}`),
              text,
            }),
            runOrdinal: index,
            providerTurnOrdinal: index,
          };
        });
      yield* harness.runtime.startTurn(yield* turnInput(1, RESUME_PROMPT));
      yield* harness.awaitTerminal(1);
      yield* harness.runtime.startTurn(yield* turnInput(2, secondPrompt));
      yield* harness.awaitTerminal(2);
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.result, "CHILD_DURING_SECOND_TURN");
      assert.lengthOf(harness.continuationRequests, 0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each(["model/rerouted"] as const)(
    "keeps %s child metadata when an older lookup finishes later",
    (method) =>
      Effect.gen(function* () {
        const releaseMetadata = yield* Deferred.make<void>();
        const observed = yield* Deferred.make<void>();
        const model = "gpt-5.6-sol";
        const notification: CodexReplay.CodexAppServerReplayEntry = {
          type: "emit_inbound",
          frame: {
            method,
            params: {
              threadId: RESUME_CHILD_THREAD,
              turnId: RESUME_CHILD_TURN_1,
              fromModel: "gpt-6-astra",
              toModel: model,
              reason: "highRiskCyberActivity",
            },
          },
        };
        const initialSettings: CodexReplay.CodexAppServerReplayEntry = {
          type: "emit_inbound",
          frame: {
            method: "thread/settings/updated",
            params: {
              threadId: RESUME_CHILD_THREAD,
              threadSettings: {
                model: "gpt-6-astra",
                effort: "low",
                serviceTier: "ultrafast",
                modelProvider: "openai",
                cwd: "/workspace",
                approvalPolicy: "never",
                approvalsReviewer: "auto_review",
                collaborationMode: { mode: "default", settings: { model: "gpt-6-astra" } },
                sandboxPolicy: { type: "dangerFullAccess" },
              },
            },
          },
        };
        const harness = yield* makeCodexReplayHarness(
          {
            ...resumeSubagentTranscript,
            entries: resumeSubagentTranscript.entries.flatMap((entry) =>
              entry.type === "emit_inbound" && entry.label === "turn/completed/root"
                ? [entry, initialSettings, notification]
                : [entry],
            ),
          },
          (event) =>
            event.type === "subagent.updated" && event.subagent.model === model
              ? Deferred.succeed(observed, undefined)
              : Effect.void,
          undefined,
          (threadId) =>
            Deferred.await(releaseMetadata).pipe(
              Effect.as({ thread: { id: threadId }, model: "gpt-6-astra" }),
            ),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-child-model-update"),
            text: RESUME_PROMPT,
          }),
        );
        yield* TestClock.adjust("100 millis");
        yield* Deferred.await(observed);
        assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "completed");
        yield* Deferred.succeed(releaseMetadata, undefined);
        yield* TestClock.adjust("30 seconds");
        assert.equal(harness.subagentUpdates().at(-1)?.subagent.model, model);
        assert.deepEqual(harness.subagentUpdates().at(-1)?.subagent.modelSelection?.options, [
          { id: "reasoningEffort", value: "low" },
          { id: "serviceTier", value: "ultrafast" },
        ]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each(["activity", "spawn", "activity then spawn"] as const)(
    "creates a child from %s without the parent's effort",
    (source) =>
      Effect.gen(function* () {
        const created = yield* Deferred.make<OrchestrationV2AppThread>();
        const completed = yield* Deferred.make<OrchestrationV2Subagent>();
        const activity = {
          type: "subAgentActivity",
          id: "call-codex-resume-spawn",
          kind: "started",
          agentThreadId: RESUME_CHILD_THREAD,
          agentPath: "/root/resume_agent",
        };
        const spawn = {
          type: "collabAgentToolCall",
          id: "call-codex-resume-spawn",
          tool: "spawnAgent",
          status: "completed",
          senderThreadId: RESUME_NATIVE_THREAD,
          receiverThreadIds: [RESUME_CHILD_THREAD],
          model: "gpt-5.4",
          reasoningEffort: "high",
          agentsStates: { [RESUME_CHILD_THREAD]: { status: "completed", message: "finished" } },
        };
        const items =
          source === "activity" ? [activity] : source === "spawn" ? [spawn] : [activity, spawn];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: RESUME_SCENARIO,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: RESUME_NATIVE_THREAD,
                nativeTurnId: RESUME_NATIVE_TURN,
                prompt: RESUME_PROMPT,
                effort: "low",
              }),
              ...items.map((item) => ({
                type: "emit_inbound" as const,
                frame: {
                  method: "item/completed",
                  params: {
                    item,
                    threadId: RESUME_NATIVE_THREAD,
                    turnId: RESUME_NATIVE_TURN,
                    completedAtMs: 1782622441000,
                  },
                },
              })),
            ],
          }),
          (event) =>
            event.type === "app_thread.created"
              ? Deferred.succeed(created, event.appThread)
              : event.type === "subagent.updated" && event.subagent.status === "completed"
                ? Deferred.succeed(completed, event.subagent)
                : Effect.void,
        );
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-child-effort"),
            text: RESUME_PROMPT,
          }),
          modelSelection: {
            ...CODEX_TEST_MODEL_SELECTION,
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        });
        const child = yield* Deferred.await(created);
        assert.equal(
          child.modelSelection.options?.find(({ id }) => id === "reasoningEffort")?.value,
          source === "spawn" ? "high" : undefined,
        );
        if (source !== "activity") {
          const task = yield* Deferred.await(completed);
          assert.equal(
            task.modelSelection?.options?.find(({ id }) => id === "reasoningEffort")?.value,
            "high",
          );
          assert.lengthOf(
            harness.events.filter((event) => event.type === "app_thread.created"),
            1,
          );
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("preserves a subagent result across a trailing empty final and resume", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(resumeSubagentTranscript);
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-resume"),
          text: RESUME_PROMPT,
        }),
      );
      yield* harness.until(() =>
        harness.subagentUpdates().some((event) => event.subagent.result === "CODEX_FIRST_DONE"),
      );
      assert.lengthOf(
        harness.subagentUpdates().filter((event) => event.subagent.result === "CODEX_FIRST_DONE"),
        1,
      );
      yield* TestClock.adjust("100 millis");
      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      const settledUpdates = harness.subagentUpdates();
      const firstCompletion = settledUpdates[settledUpdates.length - 1];
      assert.equal(firstCompletion?.subagent.status, "completed");
      assert.equal(firstCompletion?.subagent.result, "CODEX_FIRST_DONE");
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      const settledUpdateCount = settledUpdates.length;

      yield* TestClock.adjust("30 seconds");
      yield* harness.until(() => harness.subagentUpdates().length > settledUpdateCount);
      const reopened = harness.subagentUpdates()[settledUpdateCount];
      assert.equal(reopened?.subagent.status, "running");
      assert.equal(DateTime.toEpochMillis(reopened!.subagent.startedAt!), 1782622470000);
      assert.isNull(reopened!.subagent.completedAt);
      assert.isTrue(yield* harness.hasPendingBackgroundWork);

      yield* TestClock.adjust("30 seconds");
      yield* harness.until(() => {
        const updates = harness.subagentUpdates();
        const latest = updates[updates.length - 1];
        return (
          latest !== undefined &&
          latest.subagent.status === "completed" &&
          latest.subagent.result === "CODEX_RESUME_DONE"
        );
      });
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      assert.lengthOf(harness.terminalEvents(), 1);
      // The first child turn finished inside the root turn; only the resume wakes it.
      assert.lengthOf(harness.continuationRequests, 1);
      assert.include(harness.continuationRequests[0]?.detail, "CODEX_RESUME_DONE");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    ["shutdown", "cancelled"],
    ["activity-completed", "completed"],
    ["late-activity-completed", "completed"],
    ["stale-running", "completed"],
    ["duplicate-completed", "completed"],
  ] as const)(
    "normalizes subagent %s without losing its lifecycle",
    ([nativeStatus, expectedStatus]) =>
      Effect.gen(function* () {
        const marker = yield* Deferred.make<void>();
        const firstCompletion = yield* Deferred.make<void>();
        const stateEntry = (
          status: string,
          id: string,
        ): Extract<CodexReplay.CodexAppServerReplayEntry, { type: "emit_inbound" }> => ({
          type: "emit_inbound",
          label: id,
          frame: {
            method: "item/completed",
            params: {
              threadId: RESUME_NATIVE_THREAD,
              turnId: RESUME_NATIVE_TURN,
              item: {
                type: "collabAgentToolCall",
                id,
                tool: "listAgents",
                status: "completed",
                senderThreadId: RESUME_NATIVE_THREAD,
                receiverThreadIds: [RESUME_CHILD_THREAD],
                agentsStates: { [RESUME_CHILD_THREAD]: { status, message: null } },
              },
            },
          },
        });
        const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [
          ...codexReplayPreamble({
            nativeThreadId: RESUME_NATIVE_THREAD,
            nativeTurnId: RESUME_NATIVE_TURN,
            prompt: RESUME_PROMPT,
          }),
          resumeSubagentTranscript.entries.find(
            (e) =>
              e.type === "emit_inbound" && e.label === "item/completed/subAgentActivity-started",
          )!,
        ];
        if (nativeStatus === "late-activity-completed") {
          entries.push(
            resumeSubagentTranscript.entries.find(
              (e) => e.type === "emit_inbound" && e.label === "turn/completed/root",
            )!,
          );
        }
        if (nativeStatus === "activity-completed" || nativeStatus === "late-activity-completed") {
          entries.push({
            type: "emit_inbound",
            label: "activity-done",
            frame: {
              method: "item/completed",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                turnId: RESUME_NATIVE_TURN,
                item: {
                  type: "subAgentActivity",
                  id: "activity-done",
                  kind: "completed",
                  agentThreadId: RESUME_CHILD_THREAD,
                  agentPath: "/root/resume_agent",
                },
              },
            },
          });
        } else if (nativeStatus === "stale-running" || nativeStatus === "duplicate-completed") {
          entries.push(stateEntry("completed", "child-completed"), {
            ...stateEntry(
              nativeStatus === "stale-running" ? "running" : "completed",
              "trailing-snapshot",
            ),
            afterMs: 100,
          });
        } else {
          entries.push(stateEntry(nativeStatus, "status-update"));
        }
        if (nativeStatus === "late-activity-completed") {
          entries.push({
            type: "emit_inbound",
            label: "late-marker",
            frame: {
              method: "turn/started",
              params: {
                threadId: RESUME_CHILD_THREAD,
                turn: makeCodexReplayTurn({ id: RESUME_CHILD_TURN_1, status: "inProgress" }),
              },
            },
          });
        } else {
          entries.push({
            type: "emit_inbound",
            label: "marker",
            frame: {
              method: "item/completed",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                turnId: RESUME_NATIVE_TURN,
                item: {
                  type: "agentMessage",
                  id: "marker",
                  text: "LIFECYCLE_MARKER",
                  phase: "final_answer",
                  memoryCitation: null,
                },
              },
            },
          });
        }
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({ scenario: `subagent-${nativeStatus}`, entries }),
          (event) =>
            (event.type === "message.updated" && event.message.text === "LIFECYCLE_MARKER") ||
            (nativeStatus === "late-activity-completed" &&
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId === RESUME_CHILD_TURN_1)
              ? Deferred.succeed(marker, undefined)
              : event.type === "subagent.updated" && event.subagent.status === "completed"
                ? Deferred.succeed(firstCompletion, undefined)
                : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`subagent-${nativeStatus}`),
            text: RESUME_PROMPT,
          }),
        );
        if (nativeStatus === "stale-running" || nativeStatus === "duplicate-completed") {
          yield* Deferred.await(firstCompletion);
          yield* TestClock.adjust("100 millis");
        }
        yield* Deferred.await(marker);
        const latest = harness.subagentUpdates().at(-1)!.subagent;
        assert.equal(latest.status, expectedStatus);
        if (nativeStatus === "duplicate-completed") {
          const first = harness.subagentUpdates().find((e) => e.subagent.status === "completed")!;
          assert.equal(
            DateTime.toEpochMillis(latest.completedAt!),
            DateTime.toEpochMillis(first.subagent.completedAt!),
          );
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  describe("native goals", () => {
    const nativeThreadId = "goal-thread";
    const objective = "Ship the feature";
    const codexGoal = (status: string, tokensUsed: number) => ({
      threadId: nativeThreadId,
      objective,
      status,
      tokenBudget: null,
      tokensUsed,
      timeUsedSeconds: 3,
      createdAt: 1782622440,
      updatedAt: 1782622450,
    });
    const notification = (
      label: string,
      method: string,
      params: unknown,
    ): CodexReplay.CodexAppServerReplayEntry => ({
      type: "emit_inbound",
      label,
      frame: { method, params },
    });
    const request = (id: number, method: string, params: unknown, result: unknown) =>
      [
        { type: "expect_outbound", label: method, frame: { id, method, params } },
        { type: "emit_inbound", label: method, frame: { id, result } },
      ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>;
    const withReplayRequestId = (
      entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
      id: number,
    ) =>
      entries.map((entry) =>
        "frame" in entry && Predicate.isObject(entry.frame) && "id" in entry.frame
          ? { ...entry, frame: { ...entry.frame, id } }
          : entry,
      );
    const sessionStart = codexReplayPreamble({
      nativeThreadId,
      nativeTurnId: "unused",
      prompt: "unused",
    }).slice(0, 5);
    const goalTurnInput = (
      harness: {
        readonly threadId: ThreadId;
        readonly providerThread: OrchestrationV2ProviderThread;
      },
      text: string,
    ) =>
      DateTime.now.pipe(
        Effect.map((now) =>
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("goal-attempt"),
            text,
          }),
        ),
      );
    const providerGoals = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((event) =>
        event.type === "provider_thread.updated" ? [event.providerThread.goal?.status ?? null] : [],
      );

    it.effect("keeps a /goal run open across the turns Codex continues on its own", () =>
      Effect.gen(function* () {
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-continuation",
          entries: [
            ...sessionStart,
            ...request(3, "thread/goal/get", { threadId: nativeThreadId }, { goal: null }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, objective, status: "paused" },
              { goal: codexGoal("paused", 0) },
            ),
            ...withReplayRequestId(
              codexReplayPreamble({
                nativeThreadId,
                nativeTurnId: "goal-turn-1",
                prompt: objective,
                sentPrompt: `This thread's goal is already set. Do not call create_goal. Start working on it now: ${objective}`,
              }).slice(5),
              5,
            ),
            ...request(
              6,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "active" },
              { goal: codexGoal("active", 0) },
            ),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-1",
              goal: codexGoal("active", 0),
            }),
            notification("first turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-1", status: "completed" }),
            }),
            notification("continuation", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "inProgress" }),
            }),
            notification("goal complete", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-2",
              goal: codexGoal("complete", 1200),
            }),
            notification("continuation done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "completed" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, `/goal ${objective}`));
        yield* harness.firstTerminal;

        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const providerTurnId = (nativeTurnId: string) =>
          idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER_KIND,
            nativeTurnId,
          });
        assert.deepEqual(
          harness.terminalEvents().map((event) => [event.providerTurnId, event.status]),
          [[providerTurnId("goal-turn-2"), "completed"]],
        );
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running"
              ? [
                  [
                    event.providerTurn.id,
                    event.providerTurn.runAttemptId,
                    event.providerTurn.ordinal,
                  ],
                ]
              : [],
          ),
          [
            [providerTurnId("goal-turn-1"), RunAttemptId.make("goal-attempt"), 1],
            [providerTurnId("goal-turn-2"), RunAttemptId.make("goal-attempt"), 2],
          ],
        );
        // The goal is set paused until its first turn starts; only the result shows.
        assert.notInclude(providerGoals(harness.events), "paused");
        assert.equal(providerGoals(harness.events).at(-1), "complete");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("rejects an oversized /goal objective before any goal request", () =>
      Effect.gen(function* () {
        const oversized = "x".repeat(4001);
        const requests: string[] = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({ scenario: "goal-oversized", entries: sessionStart }),
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        const start = yield* harness.runtime
          .startTurn(yield* goalTurnInput(harness, `/goal ${oversized}`))
          .pipe(Effect.result);

        assert.deepEqual(
          requests.filter((method) => method.startsWith("thread/goal/") || method === "turn/start"),
          [],
        );
        assert.equal(start._tag, "Failure");
        if (start._tag === "Failure") {
          const { message } = makeProviderFailure({ cause: start.failure });
          assert.match(message, /4,?001/u);
          assert.match(message, /4,?000/u);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("sends a /goal objective at the 4000 character limit unchanged", () =>
      Effect.gen(function* () {
        const atLimit = "y".repeat(4000);
        const goal = (status: string) => ({ ...codexGoal(status, 0), objective: atLimit });
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-at-limit",
          entries: [
            ...sessionStart,
            ...request(3, "thread/goal/get", { threadId: nativeThreadId }, { goal: null }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, objective: atLimit, status: "paused" },
              { goal: goal("paused") },
            ),
            ...withReplayRequestId(
              codexReplayPreamble({
                nativeThreadId,
                nativeTurnId: "goal-turn-limit",
                prompt: atLimit,
                sentPrompt: `This thread's goal is already set. Do not call create_goal. Start working on it now: ${atLimit}`,
              }).slice(5),
              5,
            ),
            ...request(
              6,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "active" },
              { goal: goal("active") },
            ),
            notification("goal complete", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-limit",
              goal: goal("complete"),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-limit", status: "completed" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, `/goal ${atLimit}`));
        yield* harness.firstTerminal;

        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("settles a run held for the next goal turn when Stop arrives in between", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop-between-turns",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("active", 11),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 10) },
            ),
            notification("goal paused", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("paused", 10),
            }),
          ],
        });
        const requests: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-hold-attempt"),
            text: prompt,
          }),
        );
        const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CODEX_DRIVER_KIND,
          nativeTurnId: "goal-turn",
        });
        const turnStatuses = () =>
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.id === providerTurnId
              ? [event.providerTurn.status]
              : [],
          );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.tokensUsed === 11,
          ),
        );
        assert.deepEqual(turnStatuses(), ["running"]);
        assert.lengthOf(harness.terminalEvents(), 0);

        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId,
        });
        yield* harness.firstTerminal;

        assert.notInclude(requests, "turn/interrupt");
        assert.deepEqual(turnStatuses(), ["running", "completed"]);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["interrupted"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("moves a Stop that names an earlier goal turn to the turn Codex continued with", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop-after-continuation",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn-a", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-a",
              goal: codexGoal("active", 10),
            }),
            notification("first turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-a", status: "completed" }),
            }),
            notification("continuation", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-b", status: "inProgress" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-b",
              goal: codexGoal("active", 11),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 11) },
            ),
            ...request(
              5,
              "turn/interrupt",
              { threadId: nativeThreadId, turnId: "goal-turn-b" },
              {},
            ),
            notification("continuation interrupted", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-b", status: "interrupted" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-successor-attempt"),
            text: prompt,
          }),
        );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.tokensUsed === 11,
          ),
        );
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CODEX_DRIVER_KIND,
            nativeTurnId: "goal-turn-a",
          }),
          requestRuntimeRestart: true,
        });
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["interrupted"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("pauses a goal Codex does not continue before its run settles", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-continuation-expired",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("active", 11),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 11) },
            ),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-expired-attempt"),
            text: prompt,
          }),
        );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.tokensUsed === 11,
          ),
        );
        assert.lengthOf(harness.terminalEvents(), 0);
        yield* TestClock.adjust("5 seconds");
        yield* harness.firstTerminal;

        assert.deepEqual(providerGoals(harness.events), ["active", "active", "paused"]);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("pauses a goal at once while a delegated task will wake the thread", () =>
      Effect.gen(function* () {
        const lookupStarted = yield* Deferred.make<void>();
        const lookupAnswered = yield* Deferred.make<void>();
        const turnStart = (id: number, text: string) =>
          Effect.map(
            buildCodexTurnStartParams({
              nativeThreadId,
              codexInput: [{ type: "text", text }],
              runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
              modelSelection: CODEX_TEST_MODEL_SELECTION,
              hasHobotnicaMcp: true,
              browserToolsAvailable: true,
            }),
            (params): CodexReplay.CodexAppServerReplayEntry => ({
              type: "expect_outbound",
              label: "turn/start",
              frame: { id, method: "turn/start", params },
            }),
          );
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-paused-for-wake",
          entries: [
            ...sessionStart,
            yield* turnStart(3, "Delegate and wait"),
            ...withReplayRequestId(
              codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt: "" }).slice(
                6,
              ),
              3,
            ),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            // Codex continues before the wake lookup answers.
            notification("continuation", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "inProgress" }),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 10) },
            ),
            ...request(
              5,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 10) },
            ),
            ...request(
              6,
              "turn/interrupt",
              { threadId: nativeThreadId, turnId: "goal-turn-2" },
              {},
            ),
            ...request(
              7,
              "thread/goal/get",
              { threadId: nativeThreadId },
              { goal: codexGoal("paused", 10) },
            ),
            yield* turnStart(8, "Child finished"),
            ...withReplayRequestId(
              codexReplayPreamble({ nativeThreadId, nativeTurnId: "wake-turn", prompt: "" }).slice(
                6,
              ),
              8,
            ),
            ...request(
              9,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "active" },
              { goal: codexGoal("active", 10) },
            ),
            notification("goal resumed", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "wake-turn",
              goal: codexGoal("active", 10),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("test"),
          threadId: harness.threadId,
          providerSessionId: "wake-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer test",
          browserToolsAvailable: true,
          hasPendingWake: Deferred.succeed(lookupStarted, undefined).pipe(
            Effect.andThen(Deferred.await(lookupAnswered)),
            Effect.as(true),
          ),
        });
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, "Delegate and wait"));
        yield* Deferred.await(lookupStarted);
        yield* Deferred.succeed(lookupAnswered, undefined);
        // Settles without waiting out the continuation grace.
        yield* harness.firstTerminal;
        assert.deepEqual(providerGoals(harness.events), ["active", "paused"]);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
        yield* harness.until(() => harness.terminalEvents().length === 1);
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running"
              ? [event.providerTurn.ordinal]
              : [],
          ),
          [1],
        );

        // Inspecting the goal must not cancel its resume on the wake.
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, "/goal"));
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, "Child finished"));
        yield* harness.until(() => providerGoals(harness.events).at(-1) === "active");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("stops a turn Codex starts while the expiry pause is in flight", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-continuation-during-expiry",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("active", 11),
            }),
            {
              type: "expect_outbound",
              label: "pause",
              frame: {
                id: 4,
                method: "thread/goal/set",
                params: { threadId: nativeThreadId, status: "paused" },
              },
            },
            notification("goal paused", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("paused", 11),
            }),
            notification("late continuation", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "inProgress" }),
            }),
            ...request(
              5,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 11) },
            ),
            ...request(
              6,
              "turn/interrupt",
              { threadId: nativeThreadId, turnId: "goal-turn-2" },
              {},
            ),
            {
              type: "emit_inbound",
              label: "paused",
              frame: { id: 4, result: { goal: codexGoal("paused", 11) } },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-race-attempt"),
            text: prompt,
          }),
        );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.tokensUsed === 11,
          ),
        );
        yield* TestClock.adjust("5 seconds");
        yield* harness.firstTerminal;

        assert.deepEqual(
          harness.terminalEvents().map((event) => [event.providerTurnId, event.status]),
          [
            [
              (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
                driver: CODEX_DRIVER_KIND,
                nativeTurnId: "goal-turn",
              }),
              "completed",
            ],
          ],
        );
        assert.equal(providerGoals(harness.events).at(-1), "paused");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("settles the run when Codex never answers the expiry pause", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-expiry-pause-unanswered",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("active", 11),
            }),
            {
              type: "expect_outbound",
              label: "pause",
              frame: {
                id: 4,
                method: "thread/goal/set",
                params: { threadId: nativeThreadId, status: "paused" },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-unanswered-attempt"),
            text: prompt,
          }),
        );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.tokensUsed === 11,
          ),
        );
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("10 seconds");
        yield* harness.firstTerminal;

        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("Stop prevents a capacity retry while pausing its goal", () =>
      Effect.gen(function* () {
        const nativeTurnId = "goal-capacity-stop";
        const prompt = "Keep going";
        const retrying = yield* Deferred.make<void>();
        const pausing = yield* Deferred.make<void>();
        const requests: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "goal-capacity-stop",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
              notification("goal active", "thread/goal/updated", {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                goal: codexGoal("active", 10),
              }),
              notification("capacity failure", "turn/completed", {
                threadId: nativeThreadId,
                turn: {
                  ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }),
                  error: {
                    message: "Selected model is at capacity.",
                    codexErrorInfo: "serverOverloaded",
                  },
                },
              }),
              {
                type: "expect_outbound",
                frame: {
                  id: 4,
                  method: "thread/goal/set",
                  params: { threadId: nativeThreadId, status: "paused" },
                },
              },
              {
                type: "emit_inbound",
                afterMs: 3_000,
                frame: { id: 4, result: { goal: codexGoal("paused", 10) } },
              },
            ],
          }),
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "running"
              ? Deferred.succeed(retrying, undefined)
              : Effect.void,
          (method) =>
            Effect.gen(function* () {
              requests.push(method);
              if (method === "thread/goal/set") yield* Deferred.succeed(pausing, undefined);
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-capacity-stop"),
            text: prompt,
          }),
        );
        yield* Deferred.await(retrying);
        const stopping = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
              driver: CODEX_DRIVER_KIND,
              nativeTurnId,
            }),
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(pausing);
        yield* TestClock.adjust("3 seconds");
        assert.lengthOf(
          requests.filter((method) => method === "turn/start"),
          1,
        );
        yield* Fiber.join(stopping);
        yield* harness.awaitTerminal(1);
        assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("pauses an active goal before Stop interrupts its turn", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 10) },
            ),
            ...request(5, "turn/interrupt", { threadId: nativeThreadId, turnId: "goal-turn" }, {}),
            notification("interrupted", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "interrupted" }),
            }),
          ],
        });
        const requests: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-stop-attempt"),
            text: prompt,
          }),
        );
        yield* harness.until(() => providerGoals(harness.events).includes("active"));
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CODEX_DRIVER_KIND,
            nativeTurnId: "goal-turn",
          }),
        });
        yield* harness.firstTerminal;

        assert.deepEqual(requests.slice(-2), ["thread/goal/set", "turn/interrupt"]);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["interrupted"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    // regression: #21865 goal turns Codex continues after a server restart ran with no UI
    it.effect.each(["decoded", "undecodable"] as const)(
      "pauses a goal turn Codex starts on a resumed thread whose response is %s",
      (resumeResponse) =>
        Effect.gen(function* () {
          const transcript = makeCodexReplayTranscript({
            scenario: "goal-turn-after-resume",
            entries: [
              ...sessionStart,
              ...request(
                3,
                "thread/resume",
                {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  config: CODEX_THREAD_CONFIG,
                },
                resumeResponse === "decoded"
                  ? { thread: { id: nativeThreadId, updatedAt: 1782622450 } }
                  : { thread: { id: nativeThreadId } },
              ),
              notification("goal resumed", "thread/goal/updated", {
                threadId: nativeThreadId,
                turnId: null,
                goal: codexGoal("active", 10),
              }),
              notification("goal continuation", "turn/started", {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: "orphan-goal-turn", status: "inProgress" }),
              }),
              ...request(
                4,
                "thread/goal/set",
                { threadId: nativeThreadId, status: "paused" },
                { goal: codexGoal("paused", 10) },
              ),
              ...request(
                5,
                "turn/interrupt",
                { threadId: nativeThreadId, turnId: "orphan-goal-turn" },
                {},
              ),
              notification("interrupted", "turn/completed", {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: "orphan-goal-turn", status: "interrupted" }),
              }),
            ],
          });
          const requests: Array<[string, unknown]> = [];
          const interrupted = yield* Deferred.make<void>();
          const harness = yield* makeCodexReplayHarness(
            transcript,
            () => Effect.void,
            (method, params) =>
              Effect.sync(() => {
                requests.push([method, params]);
              }).pipe(
                Effect.andThen(
                  method === "turn/interrupt"
                    ? Deferred.succeed(interrupted, undefined)
                    : Effect.void,
                ),
              ),
          );
          const resumed = yield* harness.runtime
            .resumeThread({
              providerThread: harness.providerThread,
              modelSelection: CODEX_TEST_MODEL_SELECTION,
              runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
            })
            .pipe(Effect.exit);
          assert.equal(Exit.isSuccess(resumed), resumeResponse === "decoded");
          yield* Deferred.await(interrupted);
          const goalStatuses = () =>
            harness.events.flatMap((event) =>
              event.type === "provider_thread.updated"
                ? [event.providerThread.goal?.status ?? null]
                : [],
            );
          yield* harness.until(() => goalStatuses().length > 0);
          assert.deepEqual(goalStatuses(), ["active"]);
          assert.deepEqual(requests.slice(-2), [
            ["thread/goal/set", { threadId: nativeThreadId, status: "paused" }],
            ["turn/interrupt", { threadId: nativeThreadId, turnId: "orphan-goal-turn" }],
          ]);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              McpProviderSessions.layer,
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        ),
    );
  });
});
