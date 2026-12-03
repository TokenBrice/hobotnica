import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProviderInstanceId, RunAttemptId, ThreadId } from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { CODEX_THREAD_CONFIG } from "./codexTurnStart.ts";
import {
  CODEX_TEST_MODEL_SELECTION,
  makeCodexTestTurnInput,
  makeCodexReplayTurn,
  codexReplayPreamble,
  makeCodexReplayTranscript,
  withReplayRequestId,
  makeCodexReplayHarness,
} from "./CodexAdapterV2.testkit.ts";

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

  it.effect("signs a Codex MCP server in only while it isn't connected in the thread", () =>
    Effect.gen(function* () {
      const nativeThreadId = "mcp-sign-in-thread";
      const status = (
        id: number,
        runtimeStatus: string,
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "expect_outbound",
          label: "mcpServerStatus/list",
          frame: {
            id,
            method: "mcpServerStatus/list",
            params: { serverName: "linear", threadId: nativeThreadId, detail: "toolsAndAuthOnly" },
          },
        },
        {
          type: "emit_inbound",
          label: "mcpServerStatus/list",
          frame: {
            id,
            result: {
              data: [
                {
                  name: "linear",
                  runtimeStatus,
                  authStatus: "oAuth",
                  tools: {},
                  resources: [],
                  resourceTemplates: [],
                },
              ],
            },
          },
        },
      ];
      const authorizationUrl =
        "https://linear.example/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A50123%2Fcallback%2Fabc&state=s1";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-mcp-sign-in",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused",
              prompt: "work",
            }).slice(0, 5),
            ...status(3, "connected"),
            ...status(4, "authenticationRequired"),
            {
              type: "expect_outbound",
              label: "mcpServer/oauth/login",
              frame: {
                id: 5,
                method: "mcpServer/oauth/login",
                params: { name: "linear", threadId: nativeThreadId },
              },
            },
            {
              type: "emit_inbound",
              label: "mcpServer/oauth/login",
              frame: { id: 5, result: { authorizationUrl } },
            },
            // A browser on Codex's machine reached its callback page before anything was pasted.
            {
              type: "emit_inbound",
              label: "mcpServer/oauthLogin/completed",
              frame: {
                method: "mcpServer/oauthLogin/completed",
                params: { name: "linear", threadId: nativeThreadId, success: true },
              },
            },
          ],
        }),
      );
      const mcpSignIn = harness.runtime.mcpSignIn;
      assert.isDefined(mcpSignIn);
      const input = { providerThread: harness.providerThread, server: "linear" };
      assert.deepEqual(yield* mcpSignIn.start(input), { authorizationUrl: null });
      assert.deepEqual(yield* mcpSignIn.start(input), { authorizationUrl });
      yield* mcpSignIn.complete({
        ...input,
        callbackUrl: "127.0.0.1:50123/callback/abc?code=c1&state=s1",
      });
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

  it.effect.each(["before", "during"] as const)(
    "surfaces a user MCP server that fails to start %s the turn, with a sign-in when it needs one",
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
            ? [[event.turnItem.title, event.turnItem.mcpSignIn?.server ?? null]]
            : [],
        );
        assert.deepEqual(notices, [
          ["MCP server example_mcp failed to start", null],
          ["MCP server login_mcp failed to start", "login_mcp"],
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

  const MCP_APP_RESOURCE = "ui://weather/dashboard";

  const MCP_APP_HTML = "<!doctype html><html><body><p>Weather</p><script>1</script></body></html>";

  it.effect("resumes an unloaded native thread and retries an MCP resource read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "mcp-resource-thread-recovery";
        const nativeThreadId = `native-${scenario}`;
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "unused-turn",
          prompt: "unused-prompt",
        }).slice(0, 5);

        const resourceResult = {
          contents: [
            {
              uri: MCP_APP_RESOURCE,
              mimeType: "text/html;profile=mcp-app",
              text: MCP_APP_HTML,
              _meta: { ui: { csp: { connectDomains: ["https://api.weather.test"] } } },
            },
          ],
        };

        const transcript = makeCodexReplayTranscript({
          scenario,
          entries: [
            ...preamble,
            {
              type: "expect_outbound",
              label: "initial MCP resource read",
              frame: {
                id: 3,
                method: "mcpServer/resource/read",
                params: {
                  threadId: nativeThreadId,
                  server: "weather",
                  uri: MCP_APP_RESOURCE,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "native thread is unloaded",
              frame: {
                id: 3,
                error: {
                  code: -32600,
                  message: `thread not found: ${nativeThreadId}`,
                },
              },
            },
            {
              type: "expect_outbound",
              label: "resume unloaded native thread",
              frame: {
                id: 4,
                method: "thread/resume",
                params: {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  config: CODEX_THREAD_CONFIG,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "native thread resumed",
              frame: {
                id: 4,
                result: {
                  thread: { id: nativeThreadId, updatedAt: 1782622450 },
                },
              },
            },
            {
              type: "expect_outbound",
              label: "retry MCP resource read",
              frame: {
                id: 5,
                method: "mcpServer/resource/read",
                params: {
                  threadId: nativeThreadId,
                  server: "weather",
                  uri: MCP_APP_RESOURCE,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "MCP resource read succeeds",
              frame: { id: 5, result: resourceResult },
            },
          ],
        });

        const resumeParams: Array<unknown> = [];
        const harness = yield* makeCodexReplayHarness(transcript, undefined, (method, params) =>
          Effect.sync(() => {
            if (method === "thread/resume") resumeParams.push(params);
          }),
        );
        const mcpApps = harness.runtime.mcpApps;
        assert.ok(mcpApps, "Codex runtime should expose MCP apps");

        const result = yield* mcpApps.readResource({
          providerThread: harness.providerThread,
          server: "weather",
          uri: MCP_APP_RESOURCE,
        });

        assert.deepEqual(result, resourceResult);
        // The shared app-server session's cwd and model belong to whichever thread opened it.
        // Codex must resume this thread with its own saved cwd, or it loads another
        // project's MCP servers and drops this project's.
        assert.equal(resumeParams.length, 1);
        assert.ok(!Predicate.hasProperty(resumeParams[0], "cwd"), "resume must not send a cwd");
        assert.ok(!Predicate.hasProperty(resumeParams[0], "model"), "resume must not send a model");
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
    ),
  );
});
