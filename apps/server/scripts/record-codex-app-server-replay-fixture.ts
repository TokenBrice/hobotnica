import * as NodeOS from "node:os";

import { CODEX_THREAD_CONFIG } from "../src/orchestration-v2/Adapters/codexTurnStart.ts";
import { buildCodexInitializeParams } from "../src/provider/CodexProvider.ts";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { resolveSpawnCommand } from "@hobotnica/shared/shell";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Config from "effect/Config";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as CodexClient from "effect-codex-app-server/client";

import { codexReplayRecordingOutputRecords } from "./codexReplayRecordingRecords.ts";
import {
  parseCodexReplayScenarios,
  planCollaborationMode,
  recorderThreadConfigMetadata,
  scenarioModel,
  scenarios,
  type ReplayRun,
  type ReplayScenario,
  type TurnReplayStep,
  type TurnStartInput,
  type TurnStartParams,
  type TurnStartResponse,
} from "./codexReplayScenarios.ts";
import { makeReplayRecorderDeferredRegistry } from "./replayRecorderDeferredRegistry.ts";

export { parseCodexReplayScenarios };

// Match V2 adapter frames so recordings replay unchanged.
const CODEX_CLIENT_CAPABILITIES = {
  experimentalApi: true,
  optOutNotificationMethods: ["turn/diff/updated"],
  extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
} as const;

interface Recorder {
  readonly path: string;
  readonly setVersion: (version: string) => Effect.Effect<void>;
  readonly writeRecord: (
    record: Record<string, unknown>,
  ) => Effect.Effect<void, PlatformError.PlatformError>;
  readonly flush: () => Effect.Effect<void, PlatformError.PlatformError>;
}

function defaultTranscriptUrl(scenario: ReplayScenario): URL {
  return new URL(
    `../src/orchestration-v2/testkit/fixtures/${scenario.name}/codex_transcript.ndjson`,
    import.meta.url,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function classifyJsonRpcPayload(payload: unknown): string {
  if (!isRecord(payload)) {
    return "unknown";
  }
  if (typeof payload.method === "string" && "id" in payload) {
    return "request";
  }
  if (typeof payload.method === "string") {
    return "notification";
  }
  if ("id" in payload && "error" in payload) {
    return "error_response";
  }
  if ("id" in payload && "result" in payload) {
    return "response";
  }
  return "unknown";
}

function protocolMethod(payload: unknown): string | undefined {
  return isRecord(payload) && typeof payload.method === "string" ? payload.method : undefined;
}

function protocolId(payload: unknown): string | number | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  return typeof payload.id === "string" || typeof payload.id === "number" ? payload.id : undefined;
}

function protocolResult(payload: unknown): unknown {
  return isRecord(payload) && "result" in payload ? payload.result : undefined;
}

function inferCodexVersion(payload: unknown): string | undefined {
  const result = protocolResult(payload);
  if (!isRecord(result)) {
    return undefined;
  }

  if (typeof result.userAgent === "string") {
    const match = result.userAgent.match(/\/([0-9][^\s)]*)/u);
    if (match?.[1]) {
      return match[1];
    }
  }

  const thread = result.thread;
  return isRecord(thread) && typeof thread.cliVersion === "string" ? thread.cliVersion : undefined;
}

function turnInput(prompt: string): TurnStartInput {
  return [{ type: "text", text: prompt }];
}

function getTurnId(response: TurnStartResponse): string {
  return response.turn.id;
}

const makeRecorder = Effect.fn("record-codex-app-server-replay-fixture.makeRecorder")(function* ({
  outPath,
  scenario,
  checkout,
  modelOverride,
}: {
  readonly outPath: string;
  readonly scenario: ReplayScenario;
  readonly checkout: string;
  readonly modelOverride?: string | undefined;
}): Effect.fn.Return<Recorder, PlatformError.PlatformError, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  let version = "unknown";
  const records: Array<Record<string, unknown>> = [];
  const setVersion = (nextVersion: string) =>
    Effect.sync(() => {
      version = nextVersion;
    });
  const writeRecord = (record: Record<string, unknown>) =>
    Effect.sync(() => {
      records.push(record);
    });
  const flush = () => {
    const outputRecords = codexReplayRecordingOutputRecords(records, {
      workspace: process.cwd(),
      machine: {
        home: NodeOS.homedir(),
        hostname: NodeOS.hostname(),
        checkout,
      },
    });
    return fs.writeFileString(
      outPath,
      `${[
        {
          type: "transcript_start",
          provider: "codex",
          protocol: "codex.app-server",
          version,
          scenario: scenario.name,
          metadata: {
            source: "record-codex-app-server-replay-fixture",
            fileName: scenario.fileName,
            description: scenario.description,
            model: scenarioModel(scenario, modelOverride),
            ...recorderThreadConfigMetadata(scenario),
          },
        },
        ...outputRecords,
      ]
        .map((record) => JSON.stringify(record))
        .join("\n")}\n`,
    );
  };

  return { path: outPath, setVersion, writeRecord, flush };
});

function layerCodex({ recorder }: { readonly recorder: Recorder }) {
  const clientRequestMethodById = new Map<string, string>();
  const serverRequestMethodById = new Map<string, string>();
  const clientOptions: CodexClient.CodexAppServerClientOptions = {
    logIncoming: true,
    logOutgoing: true,
    logger: Effect.fn("logger")(function (event) {
      if (event.stage === "raw") {
        return Effect.void;
      }

      const id = protocolId(event.payload);
      const idKey = id === undefined ? undefined : String(id);
      const method = protocolMethod(event.payload);
      const messageKind = classifyJsonRpcPayload(event.payload);
      let correlatedRequestMethod: string | undefined;

      if (messageKind === "request" && idKey && method) {
        if (event.direction === "outgoing") {
          clientRequestMethodById.set(idKey, method);
        } else {
          serverRequestMethodById.set(idKey, method);
        }
      }

      if (messageKind === "response" || messageKind === "error_response") {
        if (event.direction === "incoming" && idKey) {
          correlatedRequestMethod = clientRequestMethodById.get(idKey);
          clientRequestMethodById.delete(idKey);
        }
        if (event.direction === "outgoing" && idKey) {
          correlatedRequestMethod = serverRequestMethodById.get(idKey);
          serverRequestMethodById.delete(idKey);
        }
      }

      const version = inferCodexVersion(event.payload);
      const updateVersion = version ? recorder.setVersion(version) : Effect.void;

      const label = method ?? correlatedRequestMethod;
      const record =
        event.direction === "outgoing"
          ? {
              type: "expect_outbound",
              ...(label ? { label } : {}),
              frame: event.payload,
            }
          : {
              type: "emit_inbound",
              ...(label ? { label } : {}),
              frame: event.payload,
            };

      return Effect.gen(function* () {
        yield* updateVersion;
        yield* recorder.writeRecord(record);
      }).pipe(Effect.ignore);
    }),
  };

  return Layer.effect(
    CodexClient.CodexAppServerClient,
    Effect.gen(function* () {
      // Inheriting the vp shim's VP_TOOL_RECURSION makes Codex's shell `node` calls fail.
      const { VP_TOOL_RECURSION: _vpToolRecursion, ...environment } =
        yield* HostProcess.Environment;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const commandName = environment.T3_CODEX_BIN ?? environment.CODEX_BIN ?? "codex";
      const spawnCommand = yield* resolveSpawnCommand(commandName, ["app-server"], {
        env: environment,
      });
      const handle = yield* spawner.spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd: process.cwd(),
          env: environment,
          shell: spawnCommand.shell,
        }),
      );
      const context = yield* Layer.build(CodexClient.layerChildProcess(handle, clientOptions));
      return yield* Effect.service(CodexClient.CodexAppServerClient).pipe(Effect.provide(context));
    }),
  );
}

function installReplayHandlers({
  client,
  startTurn,
  completeTurn,
  startCommandExecution,
  beforeApprovalResponse,
  runningCommandProcessIds,
}: {
  readonly client: CodexClient.CodexAppServerClient["Service"];
  readonly startTurn: (turnId: string) => Effect.Effect<void>;
  readonly completeTurn: (turnId: string) => Effect.Effect<void>;
  readonly startCommandExecution: (turnId: string) => Effect.Effect<void>;
  readonly beforeApprovalResponse: () => Effect.Effect<void>;
  readonly runningCommandProcessIds: Map<string, Map<string, string>>;
}) {
  return Effect.all(
    [
      client.handleServerRequest("item/tool/requestUserInput", (payload) =>
        Effect.succeed({
          answers: Object.fromEntries(
            payload.questions.map((question) => [
              question.id,
              {
                answers:
                  question.options && question.options.length > 0
                    ? [question.options[0]!.label]
                    : ["ok"],
              },
            ]),
          ),
        }),
      ),
      client.handleServerRequest("item/commandExecution/requestApproval", () =>
        beforeApprovalResponse().pipe(Effect.as({ decision: "accept" })),
      ),
      client.handleServerRequest("item/fileChange/requestApproval", () =>
        beforeApprovalResponse().pipe(Effect.as({ decision: "accept" })),
      ),
      client.handleServerRequest("item/permissions/requestApproval", (payload) =>
        beforeApprovalResponse().pipe(
          Effect.as({
            permissions: payload.permissions,
            scope: "turn" as const,
          }),
        ),
      ),
      client.handleServerRequest("mcpServer/elicitation/request", () =>
        Effect.succeed({ action: "accept" }),
      ),
      client.handleServerRequest("item/tool/call", (payload) =>
        Effect.succeed({
          contentItems: [
            {
              text: `Replay dynamic tool handler did not execute external tool: ${payload.tool}`,
              type: "inputText" as const,
            },
          ],
          success: false,
        }),
      ),
      client.handleServerRequest("applyPatchApproval", () =>
        Effect.succeed({ decision: "approved" }),
      ),
      client.handleServerRequest("execCommandApproval", () =>
        Effect.succeed({ decision: "approved" }),
      ),
      client.handleUnknownServerRequest((method) =>
        Effect.die(new Error(`Unhandled Codex app-server request in replay recorder: ${method}`)),
      ),
      client.handleServerNotification("turn/started", (payload) =>
        startTurn(payload.turn.id).pipe(Effect.ignore),
      ),
      client.handleServerNotification("turn/completed", (payload) =>
        completeTurn(payload.turn.id).pipe(Effect.ignore),
      ),
      client.handleServerNotification("item/completed", (payload) => {
        if (payload.item.type !== "commandExecution") return Effect.void;
        runningCommandProcessIds.get(payload.turnId)?.delete(payload.item.id);
        return startCommandExecution(payload.turnId).pipe(Effect.ignore);
      }),
      client.handleServerNotification("item/started", (payload) => {
        if (payload.item.type !== "commandExecution") return Effect.void;
        const processId = payload.item.processId;
        if (payload.item.status === "inProgress" && typeof processId === "string") {
          const running = runningCommandProcessIds.get(payload.turnId) ?? new Map();
          running.set(payload.item.id, processId);
          runningCommandProcessIds.set(payload.turnId, running);
        }
        return startCommandExecution(payload.turnId).pipe(Effect.ignore);
      }),
    ],
    { discard: true },
  );
}

const runReplaySession = Effect.fn("record-codex-app-server-replay-fixture.runReplaySession")(
  function* ({
    scenario,
    run,
    recorder,
    modelOverride,
  }: {
    readonly scenario: ReplayScenario;
    readonly run: ReplayRun;
    readonly recorder: Recorder;
    readonly modelOverride?: string | undefined;
  }) {
    const startedTurns = yield* makeReplayRecorderDeferredRegistry();
    const completedTurns = yield* makeReplayRecorderDeferredRegistry();
    const startedCommandExecutions = yield* makeReplayRecorderDeferredRegistry();
    let approvalGate: Deferred.Deferred<void> | undefined;
    const getStarted = startedTurns.getOrCreate;
    const getCompletion = completedTurns.getOrCreate;
    const getCommandExecutionStarted = startedCommandExecutions.getOrCreate;
    const startTurn = startedTurns.succeed;
    const completeTurn = completedTurns.succeed;
    const startCommandExecution = startedCommandExecutions.succeed;
    const beforeApprovalResponse = () =>
      approvalGate ? Deferred.await(approvalGate) : Effect.void;
    const model = scenarioModel(scenario, modelOverride);
    const threadRuntimeParams = { cwd: process.cwd(), model, config: CODEX_THREAD_CONFIG };
    const lastTurnIdByThread = new Map<string, string>();
    const runningCommandProcessIds = new Map<string, Map<string, string>>();

    const initializeClient = Effect.gen(function* () {
      const client = yield* CodexClient.CodexAppServerClient;

      yield* installReplayHandlers({
        client,
        startTurn,
        completeTurn,
        startCommandExecution,
        beforeApprovalResponse,
        runningCommandProcessIds,
      });

      yield* client.request("initialize", {
        clientInfo: buildCodexInitializeParams().clientInfo,
        capabilities: CODEX_CLIENT_CAPABILITIES,
      });

      yield* client.notify("initialized", undefined);

      return client;
    });

    const runTurnStep = Effect.fn("record-codex-app-server-replay-fixture.runTurnStep")(function* (
      client: CodexClient.CodexAppServerClient["Service"],
      threadId: string,
      step: TurnReplayStep,
    ) {
      const turnParams: TurnStartParams = {
        approvalPolicy: "never",
        sandboxPolicy: { type: "dangerFullAccess" },
        cwd: process.cwd(),
        model,
        summary: "detailed",
        approvalsReviewer: "user",
        ...(run.interactionMode === "plan"
          ? { collaborationMode: planCollaborationMode(model) }
          : {}),
        ...run.turnDefaults,
        ...step.turnOverrides,
        input: turnInput(step.prompt),
        threadId,
      };

      if (step.type === "steeredTurn") {
        approvalGate = yield* Deferred.make<void>();
      }

      const turn = yield* client.request("turn/start", turnParams);
      const turnId = getTurnId(turn);
      const started = yield* getStarted(turnId);
      yield* getCompletion(turnId);

      if (step.type === "steeredTurn") {
        yield* Deferred.await(started);
        yield* client.request("turn/steer", {
          expectedTurnId: turnId,
          input: turnInput(step.steer),
          threadId,
        });
        if (approvalGate) {
          yield* Deferred.succeed(approvalGate, void 0);
          approvalGate = undefined;
        }
      }

      if (step.type === "interruptedTurn") {
        if (step.interruptAfterCommandExecutionStarted === true) {
          const commandExecutionStarted = yield* getCommandExecutionStarted(turnId);
          yield* Deferred.await(commandExecutionStarted);
        } else {
          yield* Effect.sleep(`${step.interruptAfterMs ?? 1_500} millis`);
        }
        yield* client.request("turn/interrupt", {
          threadId,
          turnId,
        });
        for (const processId of runningCommandProcessIds.get(turnId)?.values() ?? []) {
          yield* client.raw.request("thread/backgroundTerminals/terminate", {
            threadId,
            processId,
          });
        }
      }

      const completed = yield* getCompletion(turnId);
      yield* Deferred.await(completed);
      lastTurnIdByThread.set(threadId, turnId);
    });

    if (scenario.name === "provider_thread_resume") {
      const firstStep = run.steps[0];
      const secondStep = run.steps[1];
      if (!firstStep || !secondStep || firstStep.type === "fork" || secondStep.type === "fork") {
        throw new Error("provider_thread_resume replay recording requires two turn steps.");
      }

      const firstThread = yield* Effect.gen(function* () {
        const client = yield* initializeClient;
        const thread = yield* client.request("thread/start", threadRuntimeParams);
        yield* runTurnStep(client, thread.thread.id, firstStep);
        return thread;
      }).pipe(
        Effect.provide(
          layerCodex({
            recorder,
          }),
        ),
      );

      yield* recorder.writeRecord({
        type: "runtime_exit",
        status: "success",
      });

      yield* Effect.gen(function* () {
        const client = yield* initializeClient;
        const thread = yield* client.request("thread/resume", {
          threadId: firstThread.thread.id,
          excludeTurns: true,
          ...threadRuntimeParams,
        });
        yield* runTurnStep(client, thread.thread.id, secondStep);
      }).pipe(
        Effect.provide(
          layerCodex({
            recorder,
          }),
        ),
      );
      return;
    }

    yield* Effect.gen(function* () {
      const client = yield* initializeClient;
      const thread = yield* client.request("thread/start", {
        ...threadRuntimeParams,
        config: { ...threadRuntimeParams.config, ...run.threadConfig },
      });
      let activeThreadId = thread.thread.id;
      const threadIds = new Map<string, string>([["source", thread.thread.id]]);

      for (const step of run.steps) {
        if (step.type === "fork") {
          const sourceThreadId =
            step.from === undefined ? activeThreadId : threadIds.get(step.from);
          if (sourceThreadId === undefined) {
            throw new Error(`Unknown replay thread alias '${step.from}'.`);
          }
          const lastTurnId = lastTurnIdByThread.get(sourceThreadId);
          const forked = yield* client.request("thread/fork", {
            threadId: sourceThreadId,
            ...(lastTurnId === undefined ? {} : { lastTurnId }),
            ...threadRuntimeParams,
          });
          activeThreadId = forked.thread.id;
          if (step.as !== undefined) {
            threadIds.set(step.as, forked.thread.id);
          }
          continue;
        }

        const threadAlias = "thread" in step ? step.thread : undefined;
        const turnThreadId =
          threadAlias === undefined ? activeThreadId : threadIds.get(threadAlias);
        if (turnThreadId === undefined) {
          throw new Error(`Unknown replay thread alias '${threadAlias}'.`);
        }
        yield* runTurnStep(client, turnThreadId, step);
      }
    }).pipe(
      Effect.provide(
        layerCodex({
          recorder,
        }),
      ),
    );
  },
);

const runScenario = Effect.fn("record-codex-app-server-replay-fixture.runScenario")(function* ({
  scenario,
  outPath,
  modelOverride,
}: {
  readonly scenario: ReplayScenario;
  readonly outPath: string;
  readonly modelOverride?: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkout = path.resolve(yield* path.fromFileUrl(new URL("../../..", import.meta.url)));
  const recorder = yield* makeRecorder({ outPath, scenario, checkout, modelOverride });

  yield* fs.makeDirectory(path.dirname(outPath), { recursive: true });
  yield* Console.log(`Writing ${scenario.name} Codex replay events to ${recorder.path}`);

  yield* Effect.forEach(
    scenario.runs,
    (run) => runReplaySession({ scenario, run, recorder, modelOverride }),
    {
      concurrency: 1,
    },
  );

  yield* recorder.writeRecord({
    type: "runtime_exit",
    status: "success",
  });
  yield* recorder.flush();
});

const RecorderEnv = Config.all({
  T3_CODEX_REPLAY_OUT_DIR: Config.String("T3_CODEX_REPLAY_OUT_DIR").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  T3_CODEX_REPLAY_OUT: Config.String("T3_CODEX_REPLAY_OUT").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  T3_CODEX_REPLAY_MODEL: Config.String("T3_CODEX_REPLAY_MODEL").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  T3_CODEX_REPLAY_SCENARIOS: Config.String("T3_CODEX_REPLAY_SCENARIOS").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
});

class CodexReplayCliError extends Schema.TaggedError<CodexReplayCliError>()("CodexReplayCliError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export const recordCodexReplayCommand = Command.make(
  "record-codex-app-server-replay-fixture",
  {
    scenario: Flag.String("scenario").pipe(
      Flag.withDescription(
        "Scenario name(s) to record (repeatable or comma-separated; supports 'all' and 'tool_call'). Defaults to 'simple'.",
      ),
      Flag.atLeast(0),
    ),
    model: Flag.String("model").pipe(
      Flag.withDescription("Override the Codex model for recorded scenarios."),
      Flag.optional,
    ),
    outDir: Flag.String("out-dir").pipe(
      Flag.withDescription("Directory where scenario transcript files are written."),
      Flag.optional,
    ),
    out: Flag.String("out").pipe(
      Flag.withDescription("Output transcript path (only valid when recording a single scenario)."),
      Flag.optional,
    ),
  },
  ({ scenario: scenarioFlags, model, outDir: outDirFlag, out: outFlag }) =>
    Effect.gen(function* () {
      const recorderEnv = yield* RecorderEnv;
      const path = yield* Path.Path;
      const requestedScenarios = parseCodexReplayScenarios(
        scenarioFlags,
        recorderEnv.T3_CODEX_REPLAY_SCENARIOS,
      );
      const allScenarios = scenarios();
      const outDir = Option.getOrUndefined(outDirFlag) ?? recorderEnv.T3_CODEX_REPLAY_OUT_DIR;
      const singleOutPath = Option.getOrUndefined(outFlag) ?? recorderEnv.T3_CODEX_REPLAY_OUT;
      const modelOverride = Option.getOrUndefined(model) ?? recorderEnv.T3_CODEX_REPLAY_MODEL;
      const selected = allScenarios.filter((candidate) =>
        requestedScenarios.includes(candidate.name),
      );

      if (selected.length === 0) {
        return yield* new CodexReplayCliError({ detail: "No replay scenarios selected." });
      }
      if (singleOutPath && selected.length !== 1) {
        return yield* new CodexReplayCliError({
          detail: "--out / T3_CODEX_REPLAY_OUT can only be used with exactly one --scenario.",
        });
      }

      yield* Effect.forEach(
        selected,
        (selectedScenario) =>
          Effect.gen(function* () {
            const defaultOutPath = yield* path.fromFileUrl(defaultTranscriptUrl(selectedScenario));
            yield* runScenario({
              scenario: selectedScenario,
              outPath:
                singleOutPath ??
                (outDir ? path.join(outDir, selectedScenario.fileName) : defaultOutPath),
              modelOverride,
            });
          }),
        { concurrency: 1 },
      );
    }),
).pipe(Command.withDescription("Record Codex app-server replay fixture transcripts."));

if (import.meta.main) {
  Command.run(recordCodexReplayCommand, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
