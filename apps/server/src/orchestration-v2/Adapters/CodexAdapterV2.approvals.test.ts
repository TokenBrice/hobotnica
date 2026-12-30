import {
  type OrchestrationV2RuntimeRequest,
  type ProviderApprovalDecision,
  RunAttemptId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as CodexReplay from "effect-codex-app-server/testing/replay";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  CODEX_TEST_RUNTIME_POLICY,
  makeCodexTestTurnInput,
  makeCodexReplayTurn,
  codexReplayPreamble,
  makeCodexReplayTranscript,
  makeCodexReplayHarness,
  assistantMessages,
} from "./CodexAdapterV2.testkit.ts";
import { provideAdapterTestServices } from "./adapterTestServices.testkit.ts";

describe("CodexAdapterV2 post-settle continuation", () => {
  it.effect.each([
    { serverName: "hobotnica", asked: true, expected: { own: true } },
    { serverName: "hobotnica-direct", asked: true, expected: { own: true } },
    // A server Hobotnica did not register, or a request Hobotnica did not make: named as ever.
    { serverName: "deploys", asked: true, expected: { own: false } },
    { serverName: "hobotnica", asked: false, expected: { own: false } },
  ] as const)(
    "shows an approval from $serverName (asked by T3 Code: $asked) as T3 Code's own: $expected.own",
    ({ serverName, asked, expected }) =>
      Effect.gen(function* () {
        const nativeThreadId = "own-approval-thread";
        const nativeTurnId = "own-approval-turn";
        const prompt = "Open a pull request.";
        const message = "Push tools and run this repository's hook file .husky/pre-push?";
        const pushHooks = { branch: "tools", files: [".husky/pre-push"], commands: [] };
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `own-approval-${serverName}-${asked}`,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId,
                nativeTurnId,
                prompt,
                turnPolicy: {
                  approvalPolicy: "on-request",
                  sandboxPolicy: { type: "workspaceWrite" },
                },
              }),
              {
                type: "emit_inbound",
                frame: {
                  id: 0,
                  method: "mcpServer/elicitation/request",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    serverName,
                    mode: "form",
                    message,
                    requestedSchema: { type: "object", properties: {} },
                  },
                },
              },
              {
                type: "expect_outbound",
                frame: { id: 0, result: { action: "accept", content: {} } },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const ownAsked = asked
          ? yield* sessions.recordApprovalRequest(harness.threadId, { message, pushHooks })
          : undefined;
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("own-approval-attempt"),
          text: prompt,
        });
        yield* harness.runtime.startTurn({
          ...turnInput,
          runtimePolicy: { ...turnInput.runtimePolicy, runtimeMode: "auto-accept-edits" },
        });
        const request = yield* Queue.take(pending);
        const card = harness.events.findLast(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        );
        const item = card?.type === "turn_item.updated" ? card.turnItem : undefined;
        assert.deepInclude(item, { prompt: message });
        if (expected.own) {
          assert.deepInclude(item, { pushHooks });
          assert.notProperty(item, "appName");
        } else {
          assert.deepInclude(item, { appName: serverName });
          assert.notProperty(item, "pushHooks");
        }
        if (ownAsked !== undefined) {
          assert.notProperty(
            yield* sessions.findApprovalRequest(harness.threadId, message),
            "approved",
          );
        }
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.id,
          decision: "accept",
        });
        yield* harness.firstTerminal;
        // What the person answered in the app stays with the request T3 Code made, and with
        // no other: a request under T3's server name that T3 Code did not make gets none.
        if (ownAsked !== undefined) {
          const kept = yield* sessions.takeApprovalRequest(harness.threadId, ownAsked);
          if (expected.own) assert.deepInclude(kept, { approved: true });
          else assert.notProperty(kept, "approved");
        }
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each(["plan", "default"] as const)(
    "shows what T3 Code's own tool asks to the person in a Full access turn (%s mode)",
    (interactionMode) =>
      Effect.gen(function* () {
        const nativeThreadId = "own-approval-full-access-thread";
        const nativeTurnId = "own-approval-full-access-turn";
        const prompt = "Open a pull request.";
        const message = "Push tools and run this repository's hook file .husky/pre-push?";
        const pushHooks = { branch: "tools", files: [".husky/pre-push"], commands: [] };
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `own-approval-full-access-${interactionMode}`,
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt, interactionMode }),
              {
                type: "emit_inbound",
                frame: {
                  id: 0,
                  method: "mcpServer/elicitation/request",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    serverName: "hobotnica",
                    mode: "form",
                    message,
                    requestedSchema: { type: "object", properties: {} },
                  },
                },
              },
              { type: "expect_outbound", frame: { id: 0, result: { action: "decline" } } },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const ownAsked = yield* sessions.recordApprovalRequest(harness.threadId, {
          message,
          pushHooks,
        });
        // Another call's request, answered while this one waits, leaves this one T3 Code's own.
        const answered = yield* sessions.recordApprovalRequest(harness.threadId, {
          message: "Push docs and run this repository's hook file .husky/pre-push?",
        });
        yield* sessions.forgetApprovalRequest(harness.threadId, answered);
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`own-approval-full-access-${interactionMode}-attempt`),
          text: prompt,
        });
        yield* harness.runtime.startTurn({
          ...turnInput,
          runtimePolicy: {
            ...turnInput.runtimePolicy,
            runtimeMode: "full-access",
            interactionMode,
          },
        });
        const request = yield* Effect.raceFirst(
          Queue.take(pending),
          harness.firstTerminal.pipe(
            Effect.andThen(Effect.die("T3 Code's own request was answered without the person")),
          ),
        );
        const card = harness.events.findLast(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        );
        assert.deepInclude(card?.type === "turn_item.updated" ? card.turnItem : undefined, {
          prompt: message,
          pushHooks,
        });
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.id,
          decision: "decline",
        });
        yield* harness.firstTerminal;
        assert.deepInclude(yield* sessions.takeApprovalRequest(harness.threadId, ownAsked), {
          approved: false,
        });
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each([
    { runtimeMode: "full-access", turnIdKind: "present" },
    { runtimeMode: "auto-accept-edits", turnIdKind: "null" },
  ] as const)(
    "handles MCP access approvals in $runtimeMode with a $turnIdKind turn id",
    ({ runtimeMode, turnIdKind }) =>
      Effect.gen(function* () {
        const nativeThreadId = "mcp-approval-thread";
        const nativeTurnId = "mcp-approval-turn";
        const prompt = "Read the dashboard in Chrome.";
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `mcp-approval-${turnIdKind}`,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId,
                nativeTurnId,
                prompt,
                ...(runtimeMode === "full-access"
                  ? {}
                  : {
                      turnPolicy: {
                        approvalPolicy: "on-request",
                        sandboxPolicy: { type: "workspaceWrite" },
                      },
                    }),
              }),
              {
                type: "emit_inbound",
                frame: {
                  id: 0,
                  method: "mcpServer/elicitation/request",
                  params: {
                    threadId: nativeThreadId,
                    turnId: turnIdKind === "null" ? null : nativeTurnId,
                    serverName: "browser",
                    mode: "form",
                    message: "Allow ChatGPT to use Google Chrome?",
                    requestedSchema: {
                      type: "object",
                      properties: { approval: { type: "string", enum: ["once", "always"] } },
                      required: ["approval"],
                    },
                  },
                },
              },
              {
                type: "expect_outbound",
                frame: { id: 0, result: { action: "accept", content: { approval: "once" } } },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`mcp-approval-${turnIdKind}-attempt`),
          text: prompt,
        });
        yield* harness.runtime.startTurn({
          ...turnInput,
          runtimePolicy: { ...turnInput.runtimePolicy, runtimeMode },
        });
        if (runtimeMode === "full-access") {
          const request = yield* Effect.raceFirst(
            harness.firstTerminal.pipe(Effect.as(undefined)),
            Queue.take(pending),
          );
          assert.isUndefined(request, "Full access must not wait for an MCP approval");
          assert.deepEqual(
            harness.terminalEvents().map((event) => event.status),
            ["completed"],
          );
          return;
        }
        const request = yield* Effect.raceFirst(
          Queue.take(pending),
          harness.firstTerminal.pipe(Effect.andThen(Effect.die("MCP approval was not presented"))),
        );
        assert.equal(request.kind, "mcp-elicitation");
        const approvals = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "approval_request" &&
          event.turnItem.requestId === request.id
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          approvals.map((approval) => [approval.threadId, approval.appName, approval.prompt]),
          [[harness.threadId, "Google Chrome", "Allow ChatGPT to use Google Chrome?"]],
        );
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.id,
          decision: "accept",
        });
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each([
    { name: "dangerous command", networkApprovalContext: undefined, asks: false },
    {
      name: "managed-network command",
      networkApprovalContext: { host: "example.com", protocol: "https" },
      asks: true,
    },
  ] as const)("full access asks about a $name: $asks", ({ networkApprovalContext, asks }) =>
    Effect.gen(function* () {
      const nativeThreadId = "command-approval-thread";
      const nativeTurnId = "command-approval-turn";
      const prompt = "Clean node_modules.";
      const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "full-access-command-approval",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
            {
              type: "emit_inbound",
              frame: {
                id: 0,
                method: "item/commandExecution/requestApproval",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  itemId: "exec-rm",
                  command: "/bin/bash -lc 'rm -rf ./node_modules'",
                  startedAtMs: 0,
                  ...(networkApprovalContext === undefined ? {} : { networkApprovalContext }),
                },
              },
            },
            ...(asks
              ? []
              : ([
                  { type: "expect_outbound", frame: { id: 0, result: { decision: "accept" } } },
                  {
                    type: "emit_inbound",
                    frame: {
                      method: "turn/completed",
                      params: {
                        threadId: nativeThreadId,
                        turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                      },
                    },
                  },
                ] as const)),
          ],
        }),
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
            ? Queue.offer(pending, event.runtimeRequest)
            : Effect.void,
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("command-approval-attempt"),
        text: prompt,
      });
      yield* harness.runtime.startTurn({
        ...turnInput,
        runtimePolicy: { ...turnInput.runtimePolicy, runtimeMode: "full-access" },
      });
      const request = yield* Effect.raceFirst(
        harness.firstTerminal.pipe(Effect.as(undefined)),
        Queue.take(pending),
      );
      assert.equal(request?.kind, asks ? "command" : undefined);
      if (!asks) {
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("keeps an asynchronous Codex question actionable after the turn completes", () =>
    Effect.gen(function* () {
      const nativeThreadId = "async-question-thread";
      const nativeTurnId = "async-question-turn";
      const usage = {
        totalTokens: 15,
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 5,
        reasoningOutputTokens: 1,
      };
      const transcript = makeCodexReplayTranscript({
        scenario: "async-question-and-billed-usage",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId,
            prompt: "Continue while I decide.",
          }),
          {
            type: "emit_inbound",
            label: "question",
            frame: {
              method: "item/completed",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                item: {
                  type: "agentMessage",
                  id: "async-question-item",
                  text: "Which branch?",
                  delivery: "async",
                  questions: [{ title: "Which branch?", options: ["main", "dev"] }],
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "usage",
            frame: {
              method: "thread/tokenUsage/updated",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                tokenUsage: { total: usage, last: usage, modelContextWindow: 200_000 },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "complete",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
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
          attemptId: RunAttemptId.make("async-question-attempt"),
          text: "Continue while I decide.",
        }),
      );
      yield* harness.firstTerminal;
      const requests = harness.events.flatMap((event) =>
        event.type === "runtime_request.updated" ? [event.runtimeRequest] : [],
      );
      assert.lengthOf(requests, 1);
      assert.equal(requests[0]?.status, "pending");
      assert.deepEqual(requests[0]?.responseCapability, { type: "message" });
      const questionItem = harness.events.find(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      assert.equal(questionItem?.type, "turn_item.updated");
      if (
        questionItem?.type === "turn_item.updated" &&
        questionItem.turnItem.type === "user_input_request"
      ) {
        assert.deepEqual(
          questionItem.turnItem.questions[0]?.options.map((option) => option.label),
          ["main", "dev"],
        );
        assert.equal(questionItem.turnItem.responseMode, "message");
        assert.equal(questionItem.turnItem.questions[0]?.attachmentsAllowedInMessage, true);
      }
      const questionNode = harness.events.find(
        (event) => event.type === "node.updated" && event.node.id === requests[0]?.nodeId,
      );
      assert.equal(questionNode?.type === "node.updated" && questionNode.node.countsForRun, false);
      const contextReport = harness.events.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.tokenUsage !== undefined,
      );
      assert.equal(contextReport?.type, "provider_turn.updated");
      if (contextReport?.type === "provider_turn.updated") {
        assert.equal(
          contextReport.providerTurn.runAttemptId,
          RunAttemptId.make("async-question-attempt"),
        );
        assert.equal(contextReport.providerTurn.providerThreadId, harness.providerThread.id);
        assert.equal(contextReport.providerTurn.tokenUsage?.usedTokens, 15);
        assert.equal(contextReport.providerTurn.tokenUsage?.maxTokens, 200_000);
      }
      const completed = harness.events.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.equal(completed?.type, "provider_turn.updated");
      if (completed?.type === "provider_turn.updated") {
        assert.deepEqual(completed.providerTurn.turnTokenUsage, {
          usageStatus: "complete",
          usageScope: "main_agent",
          hasSubagents: false,
          inputTokens: 10,
          cachedInputTokens: 2,
          outputTokens: 5,
          reasoningTokens: 1,
        });
      }
      assert.isEmpty(assistantMessages(harness.events));
    }).pipe(provideAdapterTestServices),
  );

  it.effect("returns a Codex question's answer under its native question id", () =>
    Effect.gen(function* () {
      const nativeThreadId = "question-id-thread";
      const nativeTurnId = "question-id-turn";
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-question-native-id",
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Pick one." }),
          {
            type: "emit_inbound",
            label: "question",
            frame: {
              id: 100,
              method: "item/tool/requestUserInput",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                itemId: "question-id-item",
                isBlocking: true,
                questions: [
                  {
                    id: " choice ",
                    header: "Choice",
                    question: "Which option?",
                    options: [{ label: "A", description: "Option A" }],
                  },
                ],
              },
            },
          },
          {
            type: "expect_outbound",
            label: "answer",
            frame: { id: 100, result: { answers: { " choice ": { answers: ["A"] } } } },
          },
          {
            type: "emit_inbound",
            label: "complete",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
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
          attemptId: RunAttemptId.make("question-id-attempt"),
          text: "Pick one.",
        }),
      );
      const questionItem = () =>
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"
            ? [event.turnItem]
            : [],
        )[0];
      const request = () =>
        harness.events.flatMap((event) =>
          event.type === "runtime_request.updated" ? [event.runtimeRequest] : [],
        )[0];
      yield* harness.until(() => questionItem() !== undefined && request() !== undefined);
      const publishedId = questionItem()!.questions[0]!.id;
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: request()!.id,
        answers: { [publishedId]: ["A"] },
      });
      yield* harness.firstTerminal;
    }).pipe(provideAdapterTestServices),
  );

  it.effect("stops asking for commands the user allowed for the session", () =>
    Effect.gen(function* () {
      const nativeThreadId = "session-approval-thread";
      const turnIds = [
        "session-approval-turn-1",
        "session-approval-turn-2",
        "session-approval-turn-3",
      ];
      const turnPolicies = {
        "approval-required": {
          approvalPolicy: "untrusted",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "readOnly" },
        },
        "full-access": {
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "dangerFullAccess" },
        },
      } as const;
      const turnModes = ["approval-required", "full-access", "approval-required"] as const;
      const turnText = (index: number) => `Review round ${index + 1}.`;
      const startTurn = (index: number): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "expect_outbound",
          label: `turn ${index + 1} turn/start`,
          frame: {
            id: 3 + index,
            method: "turn/start",
            params: {
              threadId: nativeThreadId,
              input: [{ type: "text", text: turnText(index) }],
              cwd: "/workspace",
              model: "gpt-5.4",
              ...turnPolicies[turnModes[index]!],
              summary: "auto",
              collaborationMode: { mode: "default", settings: { model: "gpt-5.4" } },
            },
          },
        },
        {
          type: "emit_inbound",
          label: `turn ${index + 1} turn/start`,
          frame: {
            id: 3 + index,
            result: { turn: makeCodexReplayTurn({ id: turnIds[index]!, status: "inProgress" }) },
          },
        },
        turnEvent("turn/started", turnIds[index]!),
      ];
      const approval = (input: {
        readonly id: number;
        readonly turnId: string;
        readonly kind: "commandExecution" | "fileChange";
        readonly itemId: string;
        readonly decision: string;
      }): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "emit_inbound",
          label: `${input.itemId} approval`,
          frame: {
            id: input.id,
            method: `item/${input.kind}/requestApproval`,
            params: {
              threadId: nativeThreadId,
              turnId: input.turnId,
              itemId: input.itemId,
              startedAtMs: 1782622441000,
              ...(input.kind === "commandExecution" ? { command: `cat ${input.itemId}` } : {}),
            },
          },
        },
        {
          type: "expect_outbound",
          label: `${input.itemId} decision`,
          frame: { id: input.id, result: { decision: input.decision } },
        },
      ];
      const turnEvent = (
        method: "turn/started" | "turn/completed",
        turnId: string,
      ): CodexReplay.CodexAppServerReplayEntry => ({
        type: "emit_inbound",
        label: `${turnId} ${method}`,
        frame: {
          method,
          params: {
            threadId: nativeThreadId,
            turn: makeCodexReplayTurn({
              id: turnId,
              status: method === "turn/started" ? "inProgress" : "completed",
            }),
          },
        },
      });
      const [patchRequest, patchDecision] = approval({
        id: 102,
        turnId: turnIds[0]!,
        kind: "fileChange",
        itemId: "first-patch",
        decision: "acceptForSession",
      });
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-session-approvals",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: turnIds[0]!,
            prompt: turnText(0),
          }).slice(0, -3),
          ...startTurn(0),
          ...approval({
            id: 100,
            turnId: turnIds[0]!,
            kind: "commandExecution",
            itemId: "first-command",
            decision: "acceptForSession",
          }),
          patchRequest!,
          ...approval({
            id: 101,
            turnId: turnIds[0]!,
            kind: "commandExecution",
            itemId: "second-command",
            decision: "acceptForSession",
          }),
          turnEvent("turn/completed", turnIds[0]!),
          ...startTurn(1),
          patchDecision!,
          turnEvent("turn/completed", turnIds[1]!),
          ...startTurn(2),
          ...approval({
            id: 103,
            turnId: turnIds[2]!,
            kind: "commandExecution",
            itemId: "third-command",
            decision: "accept",
          }),
          ...approval({
            id: 104,
            turnId: turnIds[2]!,
            kind: "fileChange",
            itemId: "second-patch",
            decision: "accept",
          }),
          turnEvent("turn/completed", turnIds[2]!),
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const requests = () => [
        ...new Map(
          harness.events.flatMap((event) =>
            event.type === "runtime_request.updated"
              ? [[event.runtimeRequest.id, event.runtimeRequest] as const]
              : [],
          ),
        ).values(),
      ];
      const answer = (
        count: number,
        kind: "command" | "file-change",
        decision: ProviderApprovalDecision,
      ) =>
        Effect.gen(function* () {
          yield* harness.until(() => requests().length === count);
          const request = requests()[count - 1]!;
          assert.equal(request.kind, kind);
          yield* harness.runtime.respondToRuntimeRequest({ requestId: request.id, decision });
        });

      const runTurn = (index: number) =>
        Effect.gen(function* () {
          yield* harness.runtime.startTurn({
            ...makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(`session-approvals-${index + 1}`),
              text: turnText(index),
            }),
            runOrdinal: index + 1,
            providerTurnOrdinal: index + 1,
            runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, runtimeMode: turnModes[index]! },
          });
        });

      yield* runTurn(0);
      yield* answer(1, "command", "acceptForSession");
      yield* harness.until(() => requests().length === 2);
      yield* harness.awaitTerminal(1);
      yield* runTurn(1);
      yield* answer(2, "file-change", "acceptForSession");
      yield* harness.awaitTerminal(2);
      yield* runTurn(2);
      yield* answer(3, "command", "accept");
      yield* answer(4, "file-change", "accept");
      yield* harness.awaitTerminal(3);
      assert.lengthOf(requests(), 4);
    }).pipe(provideAdapterTestServices),
  );

  describe("Codex file-change approval paths", () => {
    const nativeThreadId = "file-approval-thread";
    const nativeTurnId = "file-approval-turn";
    const prompt = "Edit the files.";
    type FileUpdateChange = CodexSchema.V2ItemStartedNotification__FileUpdateChange;
    const addA: FileUpdateChange = { path: "/w/a.ts", kind: { type: "add" }, diff: "export {};" };
    const updateB: FileUpdateChange = {
      path: "/w/b.ts",
      kind: { type: "update", move_path: null },
      diff: "@@",
    };
    const renameC: FileUpdateChange = {
      path: "/w/c.ts",
      kind: { type: "update", move_path: "/w/d.ts" },
      diff: "@@",
    };

    const deleteE: FileUpdateChange = { path: "/w/e.ts", kind: { type: "delete" }, diff: "gone" };

    const fileChange = (
      phase: "started" | "completed",
      turnId: string,
      itemId: string,
      changes: ReadonlyArray<FileUpdateChange>,
    ): CodexReplay.CodexAppServerReplayEntry => ({
      type: "emit_inbound",
      label: `${phase} ${itemId}`,
      frame: {
        method: `item/${phase}`,
        params: {
          threadId: nativeThreadId,
          turnId,
          ...(phase === "started" ? { startedAtMs: 1 } : { completedAtMs: 3 }),
          item: {
            type: "fileChange",
            id: itemId,
            status: phase === "started" ? "inProgress" : "completed",
            changes,
          },
        },
      },
    });

    const approval = (input: {
      readonly id: number;
      readonly turnId: string;
      readonly itemId: string;
    }): Array<CodexReplay.CodexAppServerReplayEntry> => [
      {
        type: "emit_inbound",
        label: `approval ${input.itemId}`,
        frame: {
          id: input.id,
          method: "item/fileChange/requestApproval",
          params: {
            threadId: nativeThreadId,
            turnId: input.turnId,
            itemId: input.itemId,
            startedAtMs: 2,
            reason: null,
            grantRoot: null,
          },
        },
      },
      {
        type: "expect_outbound",
        label: `approval ${input.itemId}`,
        frame: { id: input.id, result: { decision: "accept" } },
      },
    ];

    const turnCompleted = (turnId: string): CodexReplay.CodexAppServerReplayEntry => ({
      type: "emit_inbound",
      label: `complete ${turnId}`,
      frame: {
        method: "turn/completed",
        params: {
          threadId: nativeThreadId,
          turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
        },
      },
    });

    const startApprovalTurn = (
      scenario: string,
      entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
    ) =>
      Effect.gen(function* () {
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: [...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }), ...entries],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`${scenario}-attempt`),
            text: prompt,
          }),
        );
        return {
          harness,
          answerNext: Queue.take(pending).pipe(
            Effect.tap((request) =>
              harness.runtime.respondToRuntimeRequest({
                requestId: request.id,
                decision: "accept",
              }),
            ),
          ),
        };
      });

    const approvalItem = (
      events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
      request: OrchestrationV2RuntimeRequest,
    ) =>
      events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "approval_request" &&
        event.turnItem.requestId === request.id
          ? [event.turnItem]
          : [],
      )[0];

    it.effect("answers without waiting for late paths or borrowing another item's paths", () =>
      Effect.gen(function* () {
        const { harness, answerNext } = yield* startApprovalTurn("file-approval-after", [
          fileChange("started", nativeTurnId, "other-patch", [updateB]),
          // Late details cannot arrive until the approval response has been sent.
          ...approval({ id: 0, turnId: nativeTurnId, itemId: "patch-a" }),
          fileChange("started", nativeTurnId, "patch-a", [addA]),
          fileChange("completed", nativeTurnId, "patch-a", [addA]),
          fileChange("completed", nativeTurnId, "other-patch", [updateB]),
          turnCompleted(nativeTurnId),
        ]);
        const request = yield* answerNext;
        yield* harness.firstTerminal;

        const items = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "approval_request" &&
          event.turnItem.requestId === request.id
            ? [event.turnItem]
            : [],
        );
        assert.equal(request.nativeRequestRef?.nativeId, "patch-a");
        assert.isNotEmpty(items);
        for (const item of items) {
          assert.equal(item.requestKind, "file-change");
          assert.isUndefined(item.prompt);
        }
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
    );

    it.effect("matches file paths to items approved out of order", () =>
      Effect.gen(function* () {
        const { harness, answerNext } = yield* startApprovalTurn("file-approval-concurrent", [
          fileChange("started", nativeTurnId, "patch-a", [renameC, deleteE, addA]),
          fileChange("started", nativeTurnId, "patch-b", [updateB]),
          ...approval({ id: 0, turnId: nativeTurnId, itemId: "patch-b" }),
          fileChange("completed", nativeTurnId, "patch-b", [updateB]),
          ...approval({ id: 1, turnId: nativeTurnId, itemId: "patch-a" }),
          fileChange("completed", nativeTurnId, "patch-a", [renameC, deleteE, addA]),
          turnCompleted(nativeTurnId),
        ]);
        const first = yield* answerNext;
        const second = yield* answerNext;
        yield* harness.firstTerminal;

        assert.deepEqual(
          [first, second].map((request) => [
            request.nativeRequestRef?.nativeId,
            approvalItem(harness.events, request)?.prompt,
          ]),
          [
            ["patch-b", "update /w/b.ts"],
            ["patch-a", "add /w/a.ts\nupdate /w/c.ts -> /w/d.ts\ndelete /w/e.ts"],
          ],
        );
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
    );

    it.effect("wraps single additions and deletions as patches and preserves updates", () =>
      Effect.gen(function* () {
        const addition = { ...addA, diff: "function f() {\n\n  return 1;\n}\n" };
        const { harness } = yield* startApprovalTurn("file-change-single", [
          fileChange("completed", nativeTurnId, "create", [addition]),
          fileChange("completed", nativeTurnId, "delete", [deleteE]),
          fileChange("completed", nativeTurnId, "update", [updateB]),
          turnCompleted(nativeTurnId),
        ]);
        yield* harness.firstTerminal;
        const patches = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "file_change"
            ? [event.turnItem.diffStr]
            : [],
        );
        assert.deepEqual(patches, [
          'diff --git "a//w/a.ts" "b//w/a.ts"\n--- /dev/null\n+++ "b//w/a.ts"\n@@ -0,0 +1,4 @@\n+function f() {\n+\n+  return 1;\n+}\n',
          'diff --git "a//w/e.ts" "b//w/e.ts"\n--- "a//w/e.ts"\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-gone\n\\ No newline at end of file\n',
          updateB.diff,
        ]);
      }).pipe(Effect.scoped, provideAdapterTestServices),
    );

    it.effect("keeps every path of a completed multi-file patch", () =>
      Effect.gen(function* () {
        const { harness } = yield* startApprovalTurn("file-change-multi-path", [
          fileChange("started", nativeTurnId, "patch-a", [renameC, deleteE, addA]),
          fileChange("completed", nativeTurnId, "patch-a", [renameC, deleteE, addA]),
          turnCompleted(nativeTurnId),
        ]);
        yield* harness.firstTerminal;

        const fileChanges = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "file_change"
            ? [event.turnItem]
            : [],
        );
        assert.lengthOf(fileChanges, 1);
        assert.equal(fileChanges[0]?.fileName, "/w/c.ts");
        assert.deepEqual(fileChanges[0]?.changes, [
          { operation: "update", path: "/w/d.ts", oldPath: "/w/c.ts" },
          { operation: "delete", path: "/w/e.ts" },
          { operation: "add", path: "/w/a.ts" },
        ]);
        assert.equal(
          fileChanges[0]?.diffStr,
          [
            'diff --git "a//w/c.ts" "b//w/d.ts"',
            '--- "a//w/c.ts"',
            '+++ "b//w/d.ts"',
            "@@",
            'diff --git "a//w/e.ts" "b//w/e.ts"',
            '--- "a//w/e.ts"',
            "+++ /dev/null",
            "@@ -1,1 +0,0 @@",
            "-gone",
            "\\ No newline at end of file",
            'diff --git "a//w/a.ts" "b//w/a.ts"',
            "--- /dev/null",
            '+++ "b//w/a.ts"',
            "@@ -0,0 +1,1 @@",
            "+export {};",
            "\\ No newline at end of file",
            "",
          ].join("\n"),
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
    );

    it.effect("shows what an approval grants apart from the reason the model gave", () =>
      Effect.gen(function* () {
        const reason = "Needed to build the project.";
        const permissions = {
          fileSystem: {
            write: ["/w/out"],
            entries: [
              { access: "write", path: { type: "path", path: "/w/out" } },
              { access: "write", path: { type: "special", value: { kind: "root" } } },
              { access: "read", path: { type: "glob_pattern", pattern: "/w/docs/**/*.md" } },
              { access: "write", path: { type: "special", value: { kind: "unknown", path: "" } } },
            ],
          },
          network: { enabled: true },
        } satisfies CodexSchema.PermissionsRequestApprovalParams["permissions"];
        const request = (
          id: number,
          method: string,
          params: Record<string, unknown>,
          result: Record<string, unknown>,
        ): Array<CodexReplay.CodexAppServerReplayEntry> => [
          {
            type: "emit_inbound",
            label: method,
            frame: {
              id,
              method,
              params: { threadId: nativeThreadId, turnId: nativeTurnId, startedAtMs: 2, ...params },
            },
          },
          { type: "expect_outbound", label: method, frame: { id, result } },
        ];
        const manyFiles = Array.from({ length: 21 }, (_, index) => ({
          ...addA,
          path: `/w/${String(index).padStart(2, "0")}.ts`,
        }));
        const { harness, answerNext } = yield* startApprovalTurn("approval-scope", [
          ...request(
            0,
            "item/permissions/requestApproval",
            { itemId: "permissions", cwd: "/w", reason, permissions },
            { permissions, scope: "turn" },
          ),
          ...request(
            1,
            "item/commandExecution/requestApproval",
            {
              itemId: "command",
              cwd: "/w/app",
              reason,
              command: "pnpm install",
              networkApprovalContext: { host: "example.com", protocol: "https" },
            },
            { decision: "accept" },
          ),
          fileChange("started", nativeTurnId, "patch", manyFiles),
          ...request(
            2,
            "item/fileChange/requestApproval",
            { itemId: "patch", reason, grantRoot: "/w" },
            { decision: "accept" },
          ),
          fileChange("completed", nativeTurnId, "patch", manyFiles),
          ...request(
            3,
            "execCommandApproval",
            {
              callId: "legacy",
              conversationId: nativeThreadId,
              command: ["pnpm", "run", "build"],
              cwd: "/w/app",
              parsedCmd: [],
              reason,
            },
            { decision: "approved" },
          ),
          turnCompleted(nativeTurnId),
        ]);
        const requests = [
          yield* answerNext,
          yield* answerNext,
          yield* answerNext,
          yield* answerNext,
        ];
        yield* harness.firstTerminal;

        assert.deepEqual(
          requests.map((pending) => {
            const item = approvalItem(harness.events, pending);
            return [item?.prompt, item?.reason];
          }),
          [
            [
              "write /w/out\nwrite / (entire filesystem)\nread /w/docs/**/*.md\nwrite unknown path\nnetwork",
              reason,
            ],
            ["pnpm install\ncwd /w/app\nnetwork https example.com", reason],
            [[...manyFiles.map((file) => `add ${file.path}`), "write /w"].join("\n"), reason],
            ["pnpm run build\ncwd /w/app", reason],
          ],
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
    );

    it.effect("classifies permission requests that only list sandbox entries", () =>
      Effect.gen(function* () {
        const permissionRequest = (
          id: number,
          itemId: string,
          entries: CodexSchema.PermissionsRequestApprovalParams__AdditionalFileSystemPermissions["entries"],
        ): Array<CodexReplay.CodexAppServerReplayEntry> => [
          {
            type: "emit_inbound",
            label: `permissions ${itemId}`,
            frame: {
              id,
              method: "item/permissions/requestApproval",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                itemId,
                cwd: "/w",
                startedAtMs: 2,
                permissions: { fileSystem: { entries } },
              },
            },
          },
          {
            type: "expect_outbound",
            label: `permissions ${itemId}`,
            frame: { id, result: { permissions: { fileSystem: { entries } }, scope: "turn" } },
          },
        ];
        const { harness, answerNext } = yield* startApprovalTurn("permission-entries", [
          ...permissionRequest(0, "write-glob", [
            { access: "read", path: { type: "path", path: "/w/src" } },
            { access: "write", path: { type: "glob_pattern", pattern: "/w/out/**" } },
          ]),
          ...permissionRequest(1, "read-glob", [
            { access: "read", path: { type: "glob_pattern", pattern: "/w/docs/**" } },
          ]),
          turnCompleted(nativeTurnId),
        ]);
        const write = yield* answerNext;
        const read = yield* answerNext;
        yield* harness.firstTerminal;

        assert.deepEqual(
          [write, read].map((request) => [
            request.kind,
            approvalItem(harness.events, request)?.requestKind,
          ]),
          [
            ["file-change", "file-change"],
            ["file-read", "file-read"],
          ],
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
    );

    it.effect.each([
      {
        name: "plan mode",
        policy: { interactionMode: "plan" as const },
      },
      {
        name: "explicit approvalPolicy",
        policy: { approvalPolicy: "on-request" as const },
      },
      {
        name: "explicit readOnly sandboxPolicy",
        policy: { sandboxPolicy: { type: "readOnly" as const } },
      },
      {
        name: "read_only workspaceAccess",
        policy: { workspaceAccess: "read_only" as const },
      },
    ])(
      "presents an approval card for external MCP elicitations in full-access when constrained by $name",
      ({ name, policy }) =>
        Effect.gen(function* () {
          const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
          const turnPolicy = {
            ...(policy.approvalPolicy === undefined
              ? {}
              : { approvalPolicy: policy.approvalPolicy }),
            ...(policy.sandboxPolicy === undefined ? {} : { sandboxPolicy: policy.sandboxPolicy }),
          };
          const harness = yield* makeCodexReplayHarness(
            makeCodexReplayTranscript({
              scenario: `mcp-elicitation-constrained-${name.replace(/\s+/g, "-")}`,
              entries: [
                ...codexReplayPreamble({
                  nativeThreadId,
                  nativeTurnId,
                  prompt: "Call external MCP",
                  ...(policy.interactionMode === "plan" ? { interactionMode: "plan" } : {}),
                  ...(Object.keys(turnPolicy).length > 0 ? { turnPolicy } : {}),
                }),
                {
                  type: "emit_inbound",
                  frame: {
                    id: 0,
                    method: "mcpServer/elicitation/request",
                    params: {
                      threadId: nativeThreadId,
                      turnId: nativeTurnId,
                      serverName: "external-db",
                      mode: "form",
                      message: "Allow external-db to run query?",
                      requestedSchema: {
                        type: "object",
                        properties: { approval: { type: "string", enum: ["once", "always"] } },
                        required: ["approval"],
                      },
                    },
                  },
                },
                {
                  type: "expect_outbound",
                  frame: { id: 0, result: { action: "decline" } },
                },
                turnCompleted(nativeTurnId),
              ],
            }),
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
                ? Queue.offer(pending, event.runtimeRequest)
                : Effect.void,
          );
          const turnInput = makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`mcp-constrained-${name.replace(/\s+/g, "-")}`),
            text: "Call external MCP",
          });
          yield* harness.runtime.startTurn({
            ...turnInput,
            runtimePolicy: {
              ...turnInput.runtimePolicy,
              runtimeMode: "full-access",
              ...policy,
            },
          });
          const request = yield* Effect.raceFirst(
            Queue.take(pending),
            harness.firstTerminal.pipe(
              Effect.andThen(Effect.die(`MCP elicitation auto-accepted under ${name}`)),
            ),
          );
          assert.equal(request.kind, "mcp-elicitation");
          yield* harness.runtime.respondToRuntimeRequest({
            requestId: request.id,
            decision: "decline",
          });
          yield* harness.firstTerminal;
        }).pipe(Effect.scoped, provideAdapterTestServices),
    );

    it.effect("presents an approval card for command approvals in full-access plan mode", () =>
      Effect.gen(function* () {
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "command-approval-full-access-plan",
            entries: [
              ...codexReplayPreamble({
                nativeThreadId,
                nativeTurnId,
                prompt: "Plan a change",
                interactionMode: "plan",
              }),
              {
                type: "emit_inbound",
                frame: {
                  id: 0,
                  method: "item/commandExecution/requestApproval",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    itemId: "cmd-plan-1",
                    command: "rm -rf /tmp/plan-check",
                    cwd: "/w/app",
                  },
                },
              },
              {
                type: "expect_outbound",
                frame: { id: 0, result: { decision: "decline" } },
              },
              turnCompleted(nativeTurnId),
            ],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("cmd-plan-attempt"),
          text: "Plan a change",
        });
        yield* harness.runtime.startTurn({
          ...turnInput,
          runtimePolicy: {
            ...turnInput.runtimePolicy,
            runtimeMode: "full-access",
            interactionMode: "plan",
          },
        });
        const request = yield* Effect.raceFirst(
          Queue.take(pending),
          harness.firstTerminal.pipe(
            Effect.andThen(Effect.die("Command approval auto-accepted in plan mode")),
          ),
        );
        assert.equal(request.kind, "command");
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.id,
          decision: "decline",
        });
        yield* harness.firstTerminal;
      }).pipe(Effect.scoped, provideAdapterTestServices),
    );

    it.effect(
      "assigns distinct request ids, turn item ids, and monotonic ordinals to repeated form elicitations from one server",
      () =>
        Effect.gen(function* () {
          const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
          const elicitation = (id: number, message: string) => [
            {
              type: "emit_inbound" as const,
              frame: {
                id,
                method: "mcpServer/elicitation/request",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  serverName: "server-a",
                  mode: "form",
                  message,
                  requestedSchema: {
                    type: "object",
                    properties: { approval: { type: "string", enum: ["once"] } },
                    required: ["approval"],
                  },
                },
              },
            },
            {
              type: "expect_outbound" as const,
              frame: { id, result: { action: "accept", content: { approval: "once" } } },
            },
          ];
          const harness = yield* makeCodexReplayHarness(
            makeCodexReplayTranscript({
              scenario: "repeated-form-elicitation-same-server",
              entries: [
                ...codexReplayPreamble({
                  nativeThreadId,
                  nativeTurnId,
                  prompt: "Run two server-a calls",
                  turnPolicy: {
                    approvalPolicy: "on-request",
                    sandboxPolicy: { type: "workspaceWrite" },
                  },
                }),
                ...elicitation(0, "Allow server-a step 1?"),
                ...elicitation(1, "Allow server-a step 2?"),
                turnCompleted(nativeTurnId),
              ],
            }),
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
                ? Queue.offer(pending, event.runtimeRequest)
                : Effect.void,
          );
          const turnInput = makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("repeated-form-elicitation"),
            text: "Run two server-a calls",
          });
          yield* harness.runtime.startTurn({
            ...turnInput,
            runtimePolicy: { ...turnInput.runtimePolicy, runtimeMode: "auto-accept-edits" },
          });
          const first = yield* Queue.take(pending);
          yield* harness.runtime.respondToRuntimeRequest({
            requestId: first.id,
            decision: "accept",
          });
          const second = yield* Queue.take(pending);
          yield* harness.runtime.respondToRuntimeRequest({
            requestId: second.id,
            decision: "accept",
          });
          yield* harness.firstTerminal;

          assert.notEqual(first.id, second.id);
          assert.notEqual(first.nativeRequestRef?.nativeId, second.nativeRequestRef?.nativeId);
          const firstItem = approvalItem(harness.events, first);
          const secondItem = approvalItem(harness.events, second);
          assert.isDefined(firstItem);
          assert.isDefined(secondItem);
          assert.notEqual(firstItem?.id, secondItem?.id);
          assert.isBelow(firstItem?.ordinal ?? 0, secondItem?.ordinal ?? 0);
        }).pipe(Effect.scoped, provideAdapterTestServices),
    );
  });
});
