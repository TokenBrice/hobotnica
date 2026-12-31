import {
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/testing/replay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import {
  CHIEF_OF_STAFF_REVOKED_SECTION,
  chiefOfStaffOrchestrationSection,
} from "@hobotnica/provider-core/server/orchestrationInstructions";
import { holdsChiefOfStaffInstructions } from "./CodexAdapterV2.threads.ts";
import { buildCodexTurnStartParams, CODEX_THREAD_CONFIG } from "./codexTurnStart.ts";
import {
  CODEX_TEST_THREAD_TITLE,
  withConfigReadBeforeTurnStart,
  CODEX_TEST_MODEL_SELECTION,
  CODEX_TEST_RUNTIME_POLICY,
  makeCodexTestTurnInput,
  makeCodexReplayTurn,
  codexReplayPreamble,
  makeCodexReplayTranscript,
  withReplayRequestId,
  makeCodexReplayHarness,
} from "./CodexAdapterV2.testkit.ts";
import { provideAdapterTestServices } from "./adapterTestServices.testkit.ts";

describe("CodexAdapterV2 post-settle continuation", () => {
  it.effect.each([
    { codex: "accepts", reply: { result: {} } },
    { codex: "rejects", reply: { error: { code: -32601, message: "Method not found" } } },
  ] as const)(
    "a steer that changes the service tier still steers when Codex $codex the settings update",
    ({ codex, reply }) =>
      Effect.gen(function* () {
        const nativeThreadId = `steer-tier-thread-${codex}`;
        const nativeTurnId = `steer-tier-turn-${codex}`;
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `steer-service-tier-${codex}`,
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work." }),
              {
                type: "expect_outbound",
                label: "thread/settings/update",
                frame: {
                  id: 4,
                  method: "thread/settings/update",
                  params: { threadId: nativeThreadId, serviceTier: "fast" },
                },
              },
              { type: "emit_inbound", frame: { id: 4, ...reply } },
              {
                type: "expect_outbound",
                label: "turn/steer",
                frame: {
                  id: 5,
                  method: "turn/steer",
                  params: {
                    threadId: nativeThreadId,
                    clientUserMessageId: "message-steer-tier-attempt",
                    expectedTurnId: nativeTurnId,
                    input: [{ type: "text", text: "Hurry up." }],
                  },
                },
              },
              { type: "emit_inbound", frame: { id: 5, result: { turnId: nativeTurnId } } },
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
        );
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("steer-tier-attempt"),
          text: "Work.",
        });
        yield* harness.runtime.startTurn(turnInput);
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId,
          ),
        );
        const providerTurnId = harness.events.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0];
        assert.isDefined(providerTurnId);
        if (providerTurnId === undefined) return;
        yield* harness.runtime.steerTurn({
          ...turnInput,
          providerTurnId,
          modelSelection: {
            ...CODEX_TEST_MODEL_SELECTION,
            options: [{ id: "serviceTier", value: "fast" }],
          },
          message: { ...turnInput.message, text: "Hurry up." },
        });
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, "completed");
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // regression: #38541 an MCP app note that changes mid-turn reaches the next steer, once.
  it.effect("steers carry MCP app notes Codex has not been sent", () =>
    Effect.gen(function* () {
      const nativeThreadId = "steer-app-context-thread";
      const nativeTurnId = "steer-app-context-turn";
      const note = "<external_mcp_app_item-1>Pressed: blue</external_mcp_app_item-1>";
      const steerFrame = (id: number, input: ReadonlyArray<string>) =>
        [
          {
            type: "expect_outbound",
            label: "turn/steer",
            frame: {
              id,
              method: "turn/steer",
              params: {
                threadId: nativeThreadId,
                clientUserMessageId: "message-steer-app-context-attempt",
                expectedTurnId: nativeTurnId,
                input: input.map((text) => ({ type: "text", text })),
              },
            },
          },
          { type: "emit_inbound", frame: { id, result: { turnId: nativeTurnId } } },
        ] as const;
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "steer-app-context",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work." }),
            ...steerFrame(4, [note, "What did the app report?"]),
            ...steerFrame(5, ["And now?"]),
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
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("steer-app-context-attempt"),
        text: "Work.",
      });
      yield* harness.runtime.startTurn(turnInput);
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId,
        ),
      );
      const providerTurnId = harness.events.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0];
      assert.isDefined(providerTurnId);
      if (providerTurnId === undefined) return;
      const appContext = [{ key: "mcp_app_item-1", text: "Pressed: blue" }];
      yield* harness.runtime.steerTurn({
        ...turnInput,
        providerTurnId,
        appContext,
        message: { ...turnInput.message, text: "What did the app report?" },
      });
      yield* harness.runtime.steerTurn({
        ...turnInput,
        providerTurnId,
        appContext,
        message: { ...turnInput.message, text: "And now?" },
      });
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect.each([
    { cliVersion: "0.156.1", outcome: "both", statuses: ["pending", "completed"] },
    { cliVersion: "0.171.0", outcome: "started", statuses: ["pending", "completed"] },
    { cliVersion: "1.0.0", outcome: "completed", statuses: ["pending", "completed"] },
    { cliVersion: "0.171.0", outcome: "rejected", statuses: ["pending", "completed"] },
    { cliVersion: "0.171.0", outcome: "dropped", statuses: ["pending"] },
    { cliVersion: "0.155.0", outcome: "legacy", statuses: [] },
    { cliVersion: "unknown", outcome: "legacy", statuses: [] },
  ] as const)(
    "tracks steer delivery on Codex $cliVersion ($outcome)",
    ({ cliVersion, outcome, statuses }) =>
      Effect.gen(function* () {
        const nativeThreadId = "steer-thread";
        const nativeTurnId = "steer-turn";
        const messageId = MessageId.make("steer-message");
        const text = "Use the smaller change.";
        const receipt = (
          method: string,
          threadId = nativeThreadId,
          clientId: string = messageId,
        ) => ({
          type: "emit_inbound" as const,
          frame: {
            method,
            params: {
              threadId,
              turnId: nativeTurnId,
              item: {
                type: "userMessage",
                id: "steer-item",
                clientId,
                content: [{ type: "text", text, text_elements: [] }],
              },
            },
          },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `steer-${outcome}`,
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work.", cliVersion }),
              {
                type: "expect_outbound",
                frame: {
                  id: 4,
                  method: "turn/steer",
                  params: {
                    threadId: nativeThreadId,
                    ...(outcome === "legacy" ? {} : { clientUserMessageId: messageId }),
                    expectedTurnId: nativeTurnId,
                    input: [{ type: "text", text }],
                  },
                },
              },
              // An item can precede the response, and its two lifecycle events share a client id.
              ...(outcome === "both" || outcome === "started" ? [receipt("item/started")] : []),
              ...(outcome === "both" || outcome === "completed" ? [receipt("item/completed")] : []),
              ...(outcome === "dropped"
                ? [
                    receipt("item/started", "child"),
                    receipt("item/completed", nativeThreadId, "other-message"),
                  ]
                : []),
              {
                type: "emit_inbound",
                frame:
                  outcome === "rejected"
                    ? { id: 4, error: { code: -32600, message: "no active turn to steer" } }
                    : { id: 4, result: { turnId: nativeTurnId } },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({
                      id: nativeTurnId,
                      status: outcome === "dropped" ? "interrupted" : "completed",
                    }),
                  },
                },
              },
            ],
          }),
        );
        const input = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("steer-attempt"),
          text: "Work.",
        });
        yield* harness.runtime.startTurn(input);
        const active = () => harness.events.find((event) => event.type === "provider_turn.updated");
        yield* harness.until(() => active() !== undefined);
        const event = active();
        assert.isDefined(event);
        const steer = harness.runtime.steerTurn({
          ...input,
          providerTurnId: event.providerTurn.id,
          message: { ...input.message, messageId, text },
        });
        if (outcome === "rejected") {
          const error = yield* Effect.flip(steer);
          assert.nestedPropertyVal(error, "cause.errorMessage", "no active turn to steer");
        } else {
          yield* steer;
        }
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.events.filter((event) => event.type === "steer.updated"),
          statuses.map((status) => ({
            type: "steer.updated" as const,
            driver: ProviderDriverKind.make("codex"),
            threadId: harness.threadId,
            runId: input.runId,
            messageId,
            status,
          })),
        );
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("starts a Chief of Staff thread's turn with its role instructions", () =>
    Effect.gen(function* () {
      const nativeThreadId = "chief-thread";
      const nativeTurnId = "chief-turn";
      const chiefOfStaffScope = "project";
      const params = yield* buildCodexTurnStartParams({
        nativeThreadId,
        codexInput: [{ type: "text", text: "work" }],
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        hasHobotnicaMcp: true,
        browserToolsAvailable: true,
        chiefOfStaffScope,
      });
      assert.equal(
        params.additionalContext?.hobotnica_orchestration_04?.value,
        chiefOfStaffOrchestrationSection(chiefOfStaffScope),
      );
      const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
      // The replay refuses a turn/start whose params differ from these.
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "chief-of-staff-turn",
          entries: [
            ...entries.slice(0, 5),
            {
              type: "expect_outbound",
              label: "chief turn",
              frame: { id: 3, method: "turn/start", params },
            },
            ...entries.slice(6),
            {
              type: "emit_inbound",
              label: "done",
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
      );
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-codex-chief"),
        threadId: harness.threadId,
        providerSessionId: "chief-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer test",
        browserToolsAvailable: true,
      });
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("chief-attempt"),
        text: "work",
      });
      yield* harness.runtime.startTurn({
        ...turnInput,
        appThread: { ...turnInput.appThread, chiefOfStaffScope },
      });
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect(
    "relists tools when the staff role changes, and revokes a lost role's instructions",
    () =>
      Effect.gen(function* () {
        const nativeThreadId = "role-change-thread";
        const paramsFor = (role: {
          readonly chiefOfStaffScope?: "project";
          readonly heldChiefOfStaffInstructions?: boolean;
        }) =>
          buildCodexTurnStartParams({
            nativeThreadId,
            codexInput: [{ type: "text", text: "work" }],
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            hasHobotnicaMcp: true,
            browserToolsAvailable: true,
            ...role,
          });
        const ordinary = yield* paramsFor({});
        assert.notProperty(ordinary.additionalContext, "hobotnica_orchestration_04");
        const chief = yield* paramsFor({ chiefOfStaffScope: "project" });
        const revoked = yield* paramsFor({ heldChiefOfStaffInstructions: true });
        assert.deepEqual(revoked.additionalContext, {
          ...ordinary.additionalContext,
          hobotnica_orchestration_04: {
            kind: "application",
            value: CHIEF_OF_STAFF_REVOKED_SECTION,
          },
        });

        const preamble = withConfigReadBeforeTurnStart(
          codexReplayPreamble({ nativeThreadId, nativeTurnId: "unused", prompt: "work" }),
        );
        const firstTurn = preamble.findIndex(
          (entry) => entry.type === "expect_outbound" && entry.label === "thread/name/set",
        );
        const started = preamble.flatMap((entry) =>
          entry.type === "emit_inbound" && entry.label === "thread/start"
            ? [(entry.frame as { readonly result: { readonly thread: object } }).result]
            : [],
        )[0]!;
        let id = 3;
        const exchange = (method: string, params: unknown, result: unknown) => {
          id += 1;
          return [
            { type: "expect_outbound" as const, label: method, frame: { id, method, params } },
            { type: "emit_inbound" as const, label: method, frame: { id, result } },
          ];
        };
        const notify = (method: string, params: unknown) => ({
          type: "emit_inbound" as const,
          label: method,
          frame: { method, params },
        });
        const nameThread = () =>
          exchange(
            "thread/name/set",
            { threadId: nativeThreadId, name: CODEX_TEST_THREAD_TITLE },
            {},
          );
        const readConfig = () =>
          exchange(
            "config/read",
            { cwd: "/workspace", includeLayers: false },
            { config: {}, origins: {} },
          );
        const reload = () => [
          ...exchange(
            "thread/unsubscribe",
            { threadId: nativeThreadId },
            { status: "unsubscribed" },
          ),
          notify("thread/closed", { threadId: nativeThreadId }),
          ...exchange(
            "thread/resume",
            { threadId: nativeThreadId, excludeTurns: true, config: CODEX_THREAD_CONFIG },
            { thread: { id: nativeThreadId, updatedAt: 1782622450 } },
          ),
        ];
        const turn = (nativeTurnId: string, params: unknown) => [
          ...exchange("turn/start", params, {
            turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
          }),
          ...(["inProgress", "completed"] as const).map((status) =>
            notify(status === "completed" ? "turn/completed" : "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status }),
            }),
          ),
        ];
        // The replay refuses any other request, so an unchanged role must not reload the thread.
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "role-change",
            entries: [
              ...preamble.slice(0, firstTurn),
              ...nameThread(),
              ...readConfig(),
              ...turn("ordinary", ordinary),
              ...readConfig(),
              ...reload(),
              ...turn("promoted", chief),
              // Closing the native thread also dropped its name, which the next turn restores.
              ...nameThread(),
              ...readConfig(),
              ...turn("still-chief", chief),
              ...readConfig(),
              ...reload(),
              ...turn("demoted", revoked),
              ...exchange("config/read", { includeLayers: false }, { config: {}, origins: {} }),
              ...exchange(
                "thread/fork",
                { threadId: nativeThreadId, excludeTurns: true, config: CODEX_THREAD_CONFIG },
                {
                  ...started,
                  thread: {
                    ...started.thread,
                    id: "role-change-fork",
                    sessionId: "role-change-fork",
                    forkedFromId: nativeThreadId,
                  },
                },
              ),
            ],
          }),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { backgroundCompaction: Effect.succeed(false), explicitConfigReads: true },
        );
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-codex-role-change"),
          threadId: harness.threadId,
          providerSessionId: "role-change-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer test",
          browserToolsAvailable: true,
        });
        let providerThread = harness.providerThread;
        for (const [index, chiefOfStaffScope] of (
          [undefined, "project", "project", undefined] as const
        ).entries()) {
          const turnInput = makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`role-change-${index}`),
            text: "work",
          });
          yield* harness.runtime.startTurn({
            ...turnInput,
            appThread: {
              ...turnInput.appThread,
              ...(chiefOfStaffScope === undefined ? {} : { chiefOfStaffScope }),
            },
          });
          yield* harness.awaitTerminal(index + 1);
          // The next turn starts from the stored thread, as it does after a server restart.
          for (const event of harness.events) {
            if (event.type === "provider_thread.updated") providerThread = event.providerThread;
          }
          assert.equal(holdsChiefOfStaffInstructions(providerThread), index > 0);
        }
        assert.deepEqual(
          harness.terminalEvents().map(({ status }) => status),
          ["completed", "completed", "completed", "completed"],
        );
        // A fork copies the conversation, so its first turn revokes the role it never had.
        const fork = yield* harness.runtime.forkThread({
          sourceProviderThread: providerThread,
          targetThreadId: ThreadId.make("thread-role-change-fork"),
        });
        assert.isTrue(holdsChiefOfStaffInstructions(fork));
        assert.isFalse(holdsChiefOfStaffInstructions(harness.providerThread));
      }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  it.effect("adds the session MCP server and gives stdio servers the thread id", () =>
    Effect.gen(function* () {
      const scenario = "launch-mcp-servers";
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-codex-mcp"),
        threadId: ThreadId.make(`thread-${scenario}`),
        providerSessionId: `provider-session-${scenario}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-codex-token",
        browserToolsAvailable: true,
      });
      const requests: Array<unknown> = [];
      const preamble = codexReplayPreamble({
        nativeThreadId: "launch-mcp-thread",
        nativeTurnId: "unused",
        prompt: "unused",
      });
      yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario,
          entries: [
            ...preamble.slice(0, 3),
            {
              type: "expect_outbound",
              label: "config/read",
              frame: { id: 2, method: "config/read", params: { includeLayers: false } },
            },
            {
              type: "emit_inbound",
              label: "config/read",
              frame: {
                id: 2,
                result: {
                  config: {
                    mcp_servers: {
                      envprobe: { command: "python3", env: { FOO: "bar" } },
                      remote: { url: "https://example.com/mcp" },
                      "dotted.name": { command: "node" },
                    },
                  },
                  origins: {},
                },
              },
            },
            ...preamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 3)),
          ],
        }),
        () => Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "thread/start") requests.push(params);
          }),
      );
      assert.deepEqual(requests, [
        {
          cwd: "/workspace",
          model: "gpt-5.4",
          config: {
            "tools.update_plan.enabled": true,
            mcp_optional_startup_grace_ms: 10_000,
            "features.concurrent_reasoning_summaries": true,
            "shell_environment_policy.set.HOBOTNICA_THREAD_ID": `thread-${scenario}`,
            "mcp_servers.envprobe.env.HOBOTNICA_THREAD_ID": `thread-${scenario}`,
            "mcp_servers.hobotnica": {
              url: "http://127.0.0.1:43123/mcp",
              tool_timeout_sec: 3_900,
              http_headers: { Authorization: "Bearer secret-codex-token" },
              disabled_tools: ["hobotnica_thread_wait", "delegate_task"],
            },
            "mcp_servers.hobotnica-direct": {
              url: "http://127.0.0.1:43123/mcp",
              tool_timeout_sec: 3_900,
              http_headers: { Authorization: "Bearer secret-codex-token" },
              enabled_tools: ["hobotnica_thread_wait", "delegate_task"],
              omit_tools_from: ["code_mode", "deferred"],
            },
          },
        },
      ]);
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );

  // regression: #15839 launch-arg MCP servers survive the thread's t3-code server
  it.effect("replays historical and dotted MCP config while enforcing other thread config", () =>
    Effect.gen(function* () {
      const recordedServer = {
        url: "http://127.0.0.1:41000/mcp",
        http_headers: { Authorization: "Bearer recorded-token" },
      };
      const currentConfig = {
        "tools.update_plan.enabled": true,
        "mcp_servers.hobotnica": {
          url: "http://127.0.0.1:42000/mcp",
          http_headers: { Authorization: "Bearer current-token" },
        },
        "mcp_servers.extra.command": "cat",
      };
      for (const recordedMcp of [
        { mcp_servers: { hobotnica: recordedServer } },
        { "mcp_servers.hobotnica": recordedServer, "mcp_servers.extra.command": "echo" },
      ]) {
        const entries = codexReplayPreamble({
          nativeThreadId: "replayed-mcp-thread",
          nativeTurnId: "unused",
          prompt: "unused",
        })
          .slice(3, 5)
          .map((entry) => withReplayRequestId(entry, 1));
        entries[0] = {
          type: "expect_outbound",
          frame: {
            id: 1,
            method: "thread/start",
            params: { config: { "tools.update_plan.enabled": true, ...recordedMcp } },
          },
        };
        entries.push({
          ...entries[0],
          frame: {
            id: 2,
            method: "thread/start",
            params: { config: { "tools.update_plan.enabled": true, ...recordedMcp } },
          },
        });
        const driver = yield* CodexReplay.makeReplayDriver(
          makeCodexReplayTranscript({
            scenario: "mcp-config-normalization",
            entries,
          }),
        );
        yield* Effect.gen(function* () {
          const client = yield* CodexClient.CodexAppServerClient;
          const response = yield* client.request("thread/start", { config: currentConfig });
          assert.equal(response.thread.id, "replayed-mcp-thread");
          assert.isNull((yield* Ref.get(driver.state)).failure);
          yield* client
            .request("thread/start", {
              config: { ...currentConfig, "tools.update_plan.enabled": false },
            })
            .pipe(Effect.flip);
          assert.instanceOf(
            (yield* Ref.get(driver.state)).failure,
            CodexReplay.CodexAppServerReplayFrameMismatchError,
          );
        }).pipe(Effect.provide(CodexReplay.layerReplayWithDriver(driver)));
      }
    }),
  );

  it.effect.each(["before", "during"] as const)(
    "surfaces a user MCP server that fails to start %s the turn",
    (timing) =>
      Effect.gen(function* () {
        const nativeThreadId = "mcp-startup-failed-thread";
        const nativeTurnId = "mcp-startup-failed-turn";
        const startupError =
          "MCP client for `example_mcp` failed to start: MCP startup failed: handshaking with MCP server failed";
        const startup: Array<CodexReplay.CodexAppServerReplayEntry> = [
          {
            type: "emit_inbound",
            label: "mcp-starting",
            frame: {
              method: "mcpServer/startupStatus/updated",
              params: {
                threadId: nativeThreadId,
                name: "example_mcp",
                status: "starting",
                error: null,
                failureReason: null,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "mcp-failed",
            frame: {
              method: "mcpServer/startupStatus/updated",
              params: {
                threadId: nativeThreadId,
                name: "example_mcp",
                status: "failed",
                error: startupError,
                failureReason: null,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "mcp-not-logged-in",
            frame: {
              method: "mcpServer/startupStatus/updated",
              params: {
                threadId: nativeThreadId,
                name: "login_mcp",
                status: "failed",
                // Verbatim from codex-cli 0.171.0, which sets no failureReason for it.
                error:
                  "The login_mcp MCP server is not logged in. Run `codex mcp login login_mcp`.",
                failureReason: null,
              },
            },
          },
        ];
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId,
          prompt: "use example_mcp",
        });
        const turnStart = preamble.findIndex(
          (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
        );
        const transcript = makeCodexReplayTranscript({
          scenario: "codex-mcp-startup-failed",
          entries: [
            ...(timing === "before"
              ? [...preamble.slice(0, turnStart), ...startup, ...preamble.slice(turnStart)]
              : [...preamble, ...startup]),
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
            attemptId: RunAttemptId.make("mcp-startup-failed-attempt"),
            text: "use example_mcp",
          }),
        );
        yield* harness.firstTerminal;
        const notices = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
            ? [[event.turnItem.title, event.turnItem.message]]
            : [],
        );
        assert.deepEqual(notices, [
          ["MCP server example_mcp failed to start", startupError],
          [
            "MCP server login_mcp failed to start",
            "The login_mcp MCP server is not logged in. Run `codex mcp login login_mcp`.",
          ],
        ]);
      }).pipe(provideAdapterTestServices),
  );

  it.effect("preserves updated_at on external app context sent in turn/steer", () =>
    Effect.gen(function* () {
      const nativeThreadId = "steer-updated-at-thread";
      const nativeTurnId = "steer-updated-at-turn";
      const updatedAt = "2026-12-30T02:03:04.000Z";
      const note = `<external_mcp_app_item-1 updated_at="${updatedAt}">Pressed: red</external_mcp_app_item-1>`;
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "steer-app-context-updated-at",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work." }),
            {
              type: "expect_outbound",
              label: "turn/steer",
              frame: {
                id: 4,
                method: "turn/steer",
                params: {
                  threadId: nativeThreadId,
                  clientUserMessageId: "message-steer-updated-at",
                  expectedTurnId: nativeTurnId,
                  input: [
                    { type: "text", text: note },
                    { type: "text", text: "Check now" },
                  ],
                },
              },
            },
            { type: "emit_inbound", frame: { id: 4, result: { turnId: nativeTurnId } } },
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
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("steer-updated-at"),
        text: "Work.",
      });
      yield* harness.runtime.startTurn(turnInput);
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId,
        ),
      );
      const providerTurnId = harness.events.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0];
      assert.isDefined(providerTurnId);
      if (providerTurnId === undefined) return;
      yield* harness.runtime.steerTurn({
        ...turnInput,
        providerTurnId,
        appContext: [{ key: "mcp_app_item-1", text: "Pressed: red", updatedAt }],
        message: { ...turnInput.message, text: "Check now" },
      });
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(Effect.scoped, provideAdapterTestServices),
  );
});
