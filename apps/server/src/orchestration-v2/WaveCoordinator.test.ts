import { layerTestSubagentActivity } from "../mcp/McpToolAccess.testkit.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  GitCommandError,
  EventId,
  EnvironmentId,
  type OrchestrationV2Run,
  isDelegatedAppThread,
  isTerminalDelegatedTaskStatus,
  type ServerProvider,
  TeamRoster,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ContextTransferId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  OrchestratorMcpDelegateWaveInput,
  type OrchestratorMcpWaveStatusResult,
  OrchestrationV2WaveSeat,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Subagent,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { ChildProcessSpawner } from "effect/process";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as Tracer from "effect/Tracer";
import { McpSchema, McpServer } from "effect/ai";

import { McpInvocationContext, type McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../mcp/ThreadMetadataMcpService.ts";
import * as OrchestratorHandlers from "../mcp/toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import * as ThreadMcpHandlers from "../mcp/toolkits/thread/handlers.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { VerificationOracleService } from "../vcs/VerificationOracleService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import { DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS } from "./DelegatedAdmission.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { rootTurnRunning } from "./ProviderTurnStartService.testkit.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { effectiveQuotaPolicy } from "./QuotaRoutingService.ts";
import { matchedRosterContext } from "./MatchedRosterContext.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import * as SubagentActivityHub from "./SubagentActivityHub.ts";
import * as WaveCoordinator from "./WaveCoordinator.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const encodeCapabilities = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const decodeSeatTarget = Schema.decodeEffect(
  Schema.fromJsonString(
    OrchestrationV2WaveSeat.mapFields(({ brief: _brief, ...target }) => target),
  ),
);
const altInstanceId = ProviderInstanceId.make("claudeAgent");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Wave tests settle recorded runs without provider processes"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const altAdapter = {
  ...adapter,
  instanceId: altInstanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const readOnlyInstanceId = ProviderInstanceId.make("read-only-pool");
const readOnlyAdapter = {
  ...adapter,
  instanceId: readOnlyInstanceId,
  maxConcurrentDelegatedSessions: 128,
  defaultReadOnlyForResearchDelegates: true,
} as ProviderAdapter.ProviderAdapterV2["Service"];

const admissionInstanceId = ProviderInstanceId.make("admission-pool");
const admissionAdapter = {
  ...adapter,
  instanceId: admissionInstanceId,
  maxConcurrentDelegatedSessions: 4,
} as ProviderAdapter.ProviderAdapterV2["Service"];

const nestedInstanceId = ProviderInstanceId.make("nested-pool");
const nestedAdapter = {
  ...admissionAdapter,
  instanceId: nestedInstanceId,
} as ProviderAdapter.ProviderAdapterV2["Service"];

const database = SqlitePersistence.layerMemory;
const settingsLayer = ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false });
const harness = ProviderReplayHarness.layerWithRegistry(
  { name: "durable-wave" },
  ProviderAdapterRegistry.layerFromAdapters([
    adapter,
    altAdapter,
    readOnlyAdapter,
    admissionAdapter,
    nestedAdapter,
  ]),
  { databaseLayer: database, runEffectWorker: false, serverSettingsLayer: settingsLayer },
);
const storage = Layer.mergeAll(
  SubagentActivityHub.layer.pipe(Layer.provideMerge(harness)),
  Layer.mergeAll(
    CommandReceiptStore.layer,
    ProjectionMaintenance.layer,
    ProjectionStore.layer,
  ).pipe(Layer.provide(database)),
  database,
);
const layerTest = ProviderRuntimeRecoveryService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(storage, settingsLayer, IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
  ),
  Layer.provideMerge(Layer.merge(storage, settingsLayer)),
);

const seed = Effect.fn("WaveTest.seed")(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`command:${name}:create`),
    threadId,
    projectId: ProjectId.make("project:durable-wave"),
    createdBy: "user",
    creationSource: "web",
    title: "Wave parent",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:${name}:message`),
    messageId: MessageId.make(`message:${name}:prompt`),
    threadId,
    createdBy: "user",
    creationSource: "web",
    text: "Start a wave",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const run = projection.runs[0]!;
  assert.isNotNull(run.rootNodeId);
  return { threadId, runId: run.id, rootNodeId: run.rootNodeId! };
});

const request = (
  parent: Effect.Success<ReturnType<typeof seed>>,
  key: string,
  wakePolicy: "all_settled" | "first_failure_or_all" | "each",
  count: number,
  maxParallel = count,
) => ({
  type: "wave.request" as const,
  commandId: CommandId.make(`command:${parent.threadId}:${key}`),
  parentThreadId: parent.threadId,
  clientRequestId: key,
  fingerprint: key,
  manifest: {
    parentRunId: parent.runId,
    parentNodeId: parent.rootNodeId,
    rosterName: "Review Council",
    wakePolicy,
    maxParallel,
    seats: Array.from({ length: count }, (_, index) => ({
      label: `Reviewer ${index + 1}`,
      brief: `Seat ${index + 1} brief`,
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
    })),
  },
});

const synthesisRequest = (
  parent: Effect.Success<ReturnType<typeof seed>>,
  wakePolicy: "all_settled" | "first_failure_or_all" | "each",
  startPolicy: "all_succeeded" | "all_settled",
  count = 2,
) => {
  const command = request(parent, "synthesis", wakePolicy, count, 1);
  return {
    ...command,
    manifest: {
      ...command.manifest,
      synthesis: {
        ...command.manifest.seats[0]!,
        label: "Combine findings",
        brief: "Summarize the primary results.",
        startPolicy,
        outputSchema: { type: "object" },
      },
    },
  };
};

const launch = Effect.fn("WaveTest.launch")(function* (
  parentThreadId: ThreadId,
  waveId: string,
  seatIndex: number,
  finalAttempt = true,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.dispatch({
    type: "wave.member.launch",
    commandId: WaveCoordinator.waveSeatCommandId(waveId, seatIndex),
    parentThreadId,
    waveId,
    seatIndex,
    finalAttempt,
  });
});

const finish = Effect.fn("WaveTest.finish")(function* (
  threadId: ThreadId,
  status: "completed" | "interrupted" | "failed" | "cancelled" | "rolled_back" = "completed",
  recorded?: Deferred.Deferred<void>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
  const run = runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:${run.id}:${status}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status, completedAt: now },
      },
    ],
  });
  if (recorded !== undefined) yield* Deferred.succeed(recorded, undefined);
  yield* orchestrator.recoverDelegatedTask(threadId, { completedRunId: run.id });
});

/** A wave page member's full task result, or undefined for a compact handle or no task. */
const fullTask = (member: OrchestratorMcpWaveStatusResult["members"][number] | undefined) =>
  member?.task !== null && member?.task !== undefined && "childThreadId" in member.task
    ? member.task
    : undefined;

/** Every member of the wave, read page by page, checking each whole tool result stays bounded. */
const pageWave = Effect.fn("WaveTest.pageWave")(function* (
  mcp: OrchestratorMcpService.OrchestratorMcpService["Service"],
  scope: McpInvocationScope,
  waveId: string,
) {
  const members: Array<OrchestratorMcpWaveStatusResult["members"][number]> = [];
  let cursor: string | undefined;
  do {
    const page = yield* mcp.taskStatus(scope, {
      waveId,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (!("members" in page)) throw new Error("Expected a wave page");
    assert.isAtMost(OrchestratorMcpService.callToolResultBytes(page), 30_000);
    assert.isAtLeast(page.members.length, 1);
    members.push(...page.members);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return members;
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "wave-page-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "wave-page-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const finishWithOutput = Effect.fn("WaveTest.finishWithOutput")(function* (
  threadId: ThreadId,
  text: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
  const run = runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:${run.id}:output`),
        type: "message.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: MessageId.make(`message:${run.id}:output`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          role: "assistant",
          text,
          attachments: [],
          createdBy: "agent",
          creationSource: "provider",
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      },
    ],
  });
  yield* finish(threadId);
});

it.effect.each(
  (
    [
      "ready",
      "large diffstat",
      "verified",
      "different verified state",
      "git failure",
      "absent",
      "queued cancellation",
      "checkpointless interrupt",
      "exhausted",
    ] as const
  ).flatMap((outcome) => [false, true].map((wave) => ({ outcome, wave }))),
)("settles the first $outcome workspace result for wave=$wave", ({ outcome, wave }) =>
  Effect.gen(function* () {
    const branch = "hbt/child/ordered-result";
    const cwd = "/child-checkout";
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    const clean = outcome === "verified" || outcome === "different verified state";
    const ready = clean || outcome === "ready" || outcome === "large diffstat";
    const hasFinalizer = ready || outcome === "git failure" || outcome === "exhausted";
    const retryRecovery = wave && (outcome === "ready" || outcome === "exhausted");
    const diffStat =
      outcome === "large diffstat" ? "src/界.ts | 5 +++++\n".repeat(80) : "README.md | 2 ++";
    const finalizationGitLayer = Layer.mock(GitVcsDriver.GitVcsDriver)({
      resolveCommit: () => Effect.succeed({ commitSha: head }),
      execute: ({ args, maxOutputBytes, appendTruncationMarker }) => {
        if (outcome === "exhausted") return Effect.die("Finalizer failed unexpectedly");
        if (outcome === "git failure")
          return Effect.fail(
            new GitCommandError({
              operation: "capture",
              command: "git",
              cwd,
              detail: "Git checkout is unavailable",
            }),
          );
        if (args[0] === "diff" && outcome === "large diffstat") {
          assert.equal(maxOutputBytes, 1024);
          assert.isTrue(appendTruncationMarker);
          assert.isAbove(Buffer.byteLength(diffStat), 1024);
        }
        const stdout =
          new Map([
            ["rev-parse", ""],
            ["symbolic-ref", branch],
            ["rev-list", "2"],
            ["--no-optional-locks", clean ? "" : "?? new.txt\0"],
            ["diff", diffStat],
          ]).get(args[0]!) ?? "";
        return Effect.succeed({
          stdout,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          exitCode: ChildProcessSpawner.ExitCode(0),
        });
      },
    });
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: `workspace-${outcome}-${wave}` },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: database, runEffectWorker: false, finalizationGitLayer },
    ).pipe(
      Layer.provide(
        Layer.mock(VerificationOracleService)({
          matchesFinalWorkspace: (_threadId, capturedCwd, capturedHead) =>
            Effect.sync(() => {
              assert.equal(capturedCwd, cwd);
              assert.equal(capturedHead, head);
              return outcome === "verified";
            }),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("ordered-artifact");
      const workspaceStrategy = { type: "worktree" as const, baseRef: "main", baseCommitSha: base };
      let child: ThreadId;
      let waveId: string | undefined;
      if (wave) {
        const command = request(parent, "workspace", "all_settled", 1);
        const result = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: [
              {
                ...command.manifest.seats[0]!,
                workspaceStrategy,
                workspaceReservationDirectory: "/worktrees",
              },
            ],
          },
        });
        waveId = result.wave!.waveId;
        child = childId(yield* launch(parent.threadId, waveId, 0));
      } else {
        const admitted = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("command:ordered-artifact:child"),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "Prepare a standalone checkout",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
          completionWake: "always",
          workspaceStrategy,
          workspaceReservationDirectory: "/worktrees",
        });
        child = admitted.storedEvents.find(({ event }) => event.type === "thread.created")!.event
          .threadId;
      }
      const { thread, runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const run = runs[0]!;
      assert.equal(run.status, "preparing");
      assert.isNull(thread.branch);
      assert.isNull(thread.worktreePath);
      assert.match(
        run.workspacePreparation?.branch ?? "",
        /^hbt\/child\/[a-z0-9-]+-[a-f0-9]{16}$/u,
      );
      assert.match(
        run.workspacePreparation?.type === "worktree"
          ? (run.workspacePreparation.reservationPath ?? "")
          : "",
        /^\/worktrees\/child-[a-f0-9]{16}$/u,
      );
      const preparation = yield* outbox.get(
        `effect:${waveId === undefined ? "command:ordered-artifact:child" : WaveCoordinator.waveSeatCommandId(waveId, 0)}:prepare`,
      );
      assert.deepEqual(Option.getOrThrow(preparation).request, {
        type: "run.workspace.prepare",
        runId: run.id,
      });
      if (hasFinalizer) {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:ordered-artifact:bind"),
          threadId: child,
          branch,
          worktreePath: cwd,
        });
      }
      const now = yield* DateTime.now;
      const finalizeId = `effect:run.finalize:${run.id}`;
      if (outcome === "absent") {
        yield* orchestrator.dispatch({
          type: "prepared-run.fail",
          commandId: CommandId.make("command:ordered-artifact:fail"),
          threadId: child,
          runId: run.id,
          failure: { class: "unknown", message: "No worktree", code: null, retryable: false },
        });
      } else if (outcome === "queued cancellation" || outcome === "checkpointless interrupt") {
        if (outcome === "queued cancellation") {
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:${run.id}:test-queue`),
                type: "run.updated",
                threadId: child,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "queued", queueHeld: true },
              },
            ],
          });
        }
        yield* orchestrator.dispatch({
          type: outcome === "queued cancellation" ? "queued-run.cancel" : "run.interrupt",
          commandId: CommandId.make("command:ordered-artifact:cancel"),
          threadId: child,
          runId: run.id,
        });
        assert.isTrue(Option.isNone(yield* outbox.get(finalizeId)));
      } else {
        yield* sink.writeWithEffects({
          events: [
            {
              id: EventId.make(`event:${run.id}:test-terminal`),
              type: "run.updated",
              threadId: child,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
          effects: [
            {
              id: finalizeId,
              commandId: CommandId.make("command:ordered-artifact:finalize"),
              threadId: child,
              request: {
                type: "run.finalize",
                runId: run.id,
                scopeId: CheckpointScopeId.make("scope:test"),
              },
            },
          ],
        });
      }
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: run.id });
      if (hasFinalizer) {
        const before = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents", "runs"]);
        assert.isUndefined(before.subagents[0]?.workspace);
        assert.isTrue(
          before.subagents[0]?.status === "running" || before.subagents[0]?.status === "pending",
        );
        assert.isUndefined(before.runs[0]?.delegatedCompletion?.delivery?.waveNotice);
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE effect_id != ${finalizeId}`;
        if (outcome === "exhausted") {
          yield* sql`UPDATE orchestration_v2_effect_outbox SET attempt_count = 4 WHERE effect_id = ${finalizeId}`;
        }
        assert.isTrue(yield* worker.runOnce());
        assert.equal(
          Option.getOrThrow(yield* outbox.get(finalizeId)).status,
          outcome === "exhausted" ? "failed" : "succeeded",
        );
        const recheckId = `effect:run.finalize.recheck:${run.id}`;
        assert.equal(Option.getOrThrow(yield* outbox.get(recheckId)).status, "pending");
        if (retryRecovery) {
          yield* sql`
            CREATE TRIGGER fail_first_workspace_settlement
            BEFORE UPDATE ON orchestration_v2_projection_subagents
            WHEN NEW.status = 'completed'
            BEGIN SELECT RAISE(ABORT, 'transient child settlement write failure'); END
          `;
          assert.isTrue(yield* worker.runOnce());
          const retry = Option.getOrThrow(yield* outbox.get(recheckId));
          assert.equal(retry.status, "pending");
          assert.equal(retry.attemptCount, 1);
          assert.include(retry.lastError ?? "", "transient child settlement write failure");
          assert.notEqual(
            (yield* sink.waves!.find(parent.threadId, { waveId: waveId! }))?.status,
            "settled",
          );
          yield* sql`DROP TRIGGER fail_first_workspace_settlement`;
          yield* TestClock.adjust("100 millis");
        }
        assert.isTrue(yield* worker.runOnce());
        assert.equal(Option.getOrThrow(yield* outbox.get(recheckId)).status, "succeeded");
      }
      const record = yield* orchestrator.getThreadRecords(child, ["runs"]);

      const result = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents", "runs"]);
      const workspace = result.subagents[0]?.workspace;
      assert.deepEqual(workspace, record.runs[0]?.workspace);
      if (ready) {
        assert.equal(workspace?.status, "ready");
        if (workspace?.status !== "ready") return yield* Effect.die("Missing ready workspace");
        assert.isAtMost(Buffer.byteLength(workspace.diffStat, "utf8"), 1024);
        assert.isTrue(workspace.diffStat.isWellFormed());
        assert.isTrue(diffStat.startsWith(workspace.diffStat));
        assert.deepInclude(workspace, {
          status: "ready",
          branch,
          worktreePath: cwd,
          baseCommitSha: base,
          headCommitSha: head,
          commitCount: 2,
          dirtyFileCount: clean ? 0 : 1,
        });
        assert.equal(workspace.verifyGateStatus, outcome === "verified" ? "green" : undefined);
      } else {
        assert.equal(workspace?.status, "unavailable");
      }
      if (waveId !== undefined) {
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.status, "settled");
        assert.include(
          result.runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text,
          JSON.stringify(workspace),
        );
      } else {
        const origin = result.runs.find((row) => row.id === parent.runId)!;
        const delivery = origin.delegatedCompletion?.delivery;
        assert.deepEqual(delivery?.taskIds, [result.subagents[0]!.id]);
        const firstWake = yield* deliver(origin, false);
        const parentRecords = yield* orchestrator.getThreadRecords(parent.threadId, ["messages"]);
        assert.include(
          parentRecords.messages.find((msg) => msg.id === firstWake)?.text,
          JSON.stringify(workspace),
        );
      }
    }).pipe(Effect.provide(Layer.merge(runtime, database)));
  }),
);

const capRun = Effect.fn("WaveTest.capRun")(function* (
  threadId: ThreadId,
  text: string,
  options?: {
    readonly deferPause?: boolean;
    readonly toolStatus?: "failed" | "cancelled";
    readonly evidence?: { readonly turnCount?: number; readonly turnLimit?: number };
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { thread, runs, providerThreads, attempts } = yield* orchestrator.getThreadRecords(
    threadId,
    ["runs", "providerThreads", "attempts"],
  );
  const run = runs.at(-1)!;
  const providerThread = providerThreads.find((thread) => thread.id === run.providerThreadId)!;
  const attempt = attempts.find((attempt) => attempt.id === run.activeAttemptId)!;
  const startedAt = yield* DateTime.now;
  yield* TestClock.adjust("250 millis");
  const now = yield* DateTime.now;
  const event = {
    threadId,
    runId: run.id,
    occurredAt: now,
  };
  yield* sink.write({
    ...(options?.deferPause === true
      ? { commandId: CommandId.make(`command:runtime-reconcile:test:${run.id}`) }
      : {}),
    events: [
      {
        ...event,
        id: EventId.make(`event:${run.id}:native-session`),
        type: "provider-thread.updated",
        payload: {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "capped-native-session",
            strength: "strong",
          },
        },
      },
      {
        ...event,
        id: EventId.make(`event:${run.id}:capped-text`),
        type: "message.updated",
        payload: {
          id: MessageId.make(`message:${run.id}:partial`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          role: "assistant",
          text,
          attachments: [],
          createdBy: "agent",
          creationSource: "provider",
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        ...event,
        id: EventId.make(`event:${run.id}:cap`),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make(`item:${run.id}:cap`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "failed",
          title: "Request limit reached",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure: {
            class: "turn_limit_reached",
            code: "max_turn_requests",
            message: "Request limit reached",
            retryable: null,
            turnLimit: {
              canContinueInSession: true,
              ...(options?.evidence ?? { turnCount: 9, turnLimit: 9 }),
            },
          },
        },
      },
      {
        ...event,
        id: EventId.make(`event:${run.id}:attempt`),
        type: "run-attempt.updated",
        payload: {
          ...attempt,
          status: "failed",
          startedAt,
          completedAt: now,
          startedModes: {
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
          },
        },
      },
      ...(options?.toolStatus === undefined
        ? []
        : [
            {
              ...event,
              id: EventId.make(`event:${run.id}:incomplete-tool`),
              type: "turn-item.updated" as const,
              payload: {
                id: TurnItemId.make(`item:${run.id}:incomplete-tool`),
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 3,
                status: options.toolStatus,
                title: "Unfinished tool work",
                startedAt,
                completedAt: now,
                updatedAt: now,
                type: "dynamic_tool" as const,
                toolName: "Review",
                input: {},
              },
            },
          ]),
      {
        ...event,
        id: EventId.make(`event:${run.id}:capped`),
        type: "run.updated",
        payload: { ...run, status: "failed", startedAt, completedAt: now },
      },
    ],
  });
  if (options?.deferPause !== true)
    yield* orchestrator.recoverDelegatedTask(threadId, { completedRunId: run.id });
  return run;
});

const childId = (result: Orchestrator.OrchestratorV2DispatchResult) => {
  const event = result.storedEvents.find(
    ({ event }) => event.type === "wave.member.launched",
  )?.event;
  assert.equal(event?.type, "wave.member.launched");
  if (event?.type !== "wave.member.launched") throw new Error("Missing wave launch");
  return event.payload.childThreadId;
};

const deliver = Effect.fn("WaveTest.deliver")(function* (run: OrchestrationV2Run, accept = true) {
  const { generation, messageId, taskIds } = run.delegatedCompletion!.delivery!;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:wake:${messageId}`),
    threadId: run.threadId,
    messageId,
    text: "Completion notification",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
    delegatedCompletion: { parentRunId: run.id, generation, taskIds },
  });
  if (accept) {
    yield* orchestrator.dispatch({
      type: "notification.delivery.accept",
      commandId: CommandId.make(`command:accept:${messageId}`),
      threadId: run.threadId,
      messageId,
    });
  }
  return messageId;
});

const mcpScope = (parentThreadId: ThreadId) =>
  ({
    environmentId: EnvironmentId.make("wave-cap"),
    requestNamespace: "wave-cap",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "session:turn-cap",
      providerInstanceId: instanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"] as const),
    issuedAt: 1,
  }) satisfies McpInvocationScope;

const makeMcpLayer = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  target: ProviderAdapter.ProviderAdapterV2["Service"] = adapter,
  getThreadRecords: Orchestrator.OrchestratorV2["Service"]["getThreadRecords"] = orchestrator.getThreadRecords,
) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords,
          getWave: orchestrator.getWave,
          delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
          dispatch: orchestrator.dispatch,
          hasReceipt: () => Effect.succeed(false),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            {
              instanceId: target.instanceId,
              driver: target.driver,
              enabled: true,
              installed: true,
              version: "test",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00.000Z",
              models: [
                { slug: modelSelection.model, name: "GPT", isCustom: false, capabilities: null },
              ],
              supportedRuntimeModes: ["full-access"],
              slashCommands: [],
              skills: [],
            },
          ]),
        }),
        ProviderAdapterRegistry.layerFromAdapters([target]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        settingsLayer,
      ),
    ),
  );

it.effect(
  "balances and rechecks persisted pool seats without changing wave order or child identity",
  () =>
    Effect.gen(function* () {
      const backupId = ProviderInstanceId.make("codex-backup");
      const reserveId = ProviderInstanceId.make("codex-reserve");
      const instances = [instanceId, backupId, reserveId];
      const adapters = ProviderAdapterRegistry.layerFromAdapters(
        instances.map((id) => ({ ...adapter, instanceId: id })),
      );
      const settings = ServerSettings.layerTest({
        quotaAccountPools: { codex: [backupId, instanceId, reserveId] },
        quotaFailoverMode: "same-driver",
        quotaFailoverChains: {
          [instanceId]: [{ ...modelSelection, instanceId: backupId }],
        },
        providerInstances: {
          [backupId]: { driver: adapter.driver, enabled: true },
          [reserveId]: { driver: adapter.driver, enabled: true },
        },
      });
      const snapshots = (spent: readonly ProviderInstanceId[], reserveReady = false) =>
        Effect.gen(function* () {
          const checkedAt = DateTime.formatIso(yield* DateTime.now);
          return instances.map((id): ServerProvider => ({
            instanceId: id,
            driver: adapter.driver,
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt,
            models: [
              { slug: modelSelection.model, name: "GPT", isCustom: false, capabilities: null },
            ],
            supportedRuntimeModes: ["full-access"],
            slashCommands: [],
            skills: [],
            ...(id === reserveId && !reserveReady
              ? {}
              : {
                  usageLimits: {
                    checkedAt,
                    windows: [
                      {
                        id: "primary",
                        label: "Raw Account Name person@example.test",
                        kind: "session",
                        usedPercent: spent.includes(id) ? 100 : 50,
                      },
                      { id: "individual", label: "Individual", kind: "other", usedPercent: 100 },
                    ],
                  },
                }),
          }));
        });
      const providers = yield* Ref.make(yield* snapshots([]));
      const restricted = yield* Ref.make(false);
      const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Ref.get(providers),
        runtimeModeLimits: ({ instanceId: id }) =>
          Ref.get(restricted).pipe(
            Effect.map((limited) =>
              limited && id === instanceId
                ? [{ mode: "full-access", reason: "project-settings" }]
                : [],
            ),
          ),
      });
      const cwd = "/wave-quota";
      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: "wave-quota", runtimePolicyOverride: { cwd } },
        adapters,
        {
          databaseLayer: database,
          runEffectWorker: false,
          serverSettingsLayer: settings,
          providerRegistryLayer: registry,
        },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sql = yield* SqlClient.SqlClient;
        const parent = yield* seed("wave-quota");
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            OrchestratorMcpService.layer.pipe(
              Layer.provide(layerTestSubagentActivity),
              Layer.provide(
                Layer.mergeAll(
                  NodeCrypto.layer,
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadRecords: orchestrator.getThreadRecords,
                    hasReceipt: (commandId) =>
                      receipts.getByCommandId(commandId).pipe(
                        Effect.map(Option.isSome),
                        Effect.orElseSucceed(() => false),
                      ),
                    delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
                    dispatch: orchestrator.dispatch,
                    assertProviderInstanceEnabled: () => Effect.void,
                    isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                  }),
                  registry,
                  adapters,
                  settings,
                  Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
                  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
                  Layer.mock(GitVcsDriver.GitVcsDriver)({}),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                ),
              ),
            ),
          ),
        );
        const scope = mcpScope(parent.threadId);
        const capabilities = yield* mcp.capabilities(scope);
        assert.include(
          capabilities.providers.find((provider) => provider.providerInstanceId === instanceId),
          {
            poolId: "codex",
            remainingPercent: 50,
          },
        );
        const encodedCapabilities = yield* encodeCapabilities(capabilities);
        assert.notInclude(encodedCapabilities, "Raw Account Name");
        assert.notInclude(encodedCapabilities, "person@example.test");
        const input = {
          clientRequestId: "balanced",
          sharedContext: "Every seat should use the same checklist.",
          contextMode: "parent_digest" as const,
          maxParallel: 1,
          tasks: [
            { task: "Inherited one" },
            { task: "Named driver", target: { driverKind: adapter.driver } },
            { task: "Inherited three" },
            { task: "Explicit pin", target: { providerInstanceId: instanceId, pinInstance: true } },
          ],
        };
        const recordedAt = yield* DateTime.now;
        const digestItem = {
          id: TurnItemId.make("item:parent-digest"),
          threadId: parent.threadId,
          runId: parent.runId,
          nodeId: parent.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 50,
          status: "completed" as const,
          title: null,
          startedAt: recordedAt,
          completedAt: recordedAt,
          updatedAt: recordedAt,
        };
        const writeActivity = (suffix: string, text: string) =>
          sink.write({
            events: [
              {
                id: EventId.make(`event:digest:assistant:${suffix}`),
                type: "turn-item.updated",
                threadId: parent.threadId,
                occurredAt: recordedAt,
                payload: {
                  ...digestItem,
                  type: "assistant_message",
                  messageId: MessageId.make("message:digest"),
                  text,
                  streaming: false,
                },
              },
              {
                id: EventId.make(`event:digest:command:${suffix}`),
                type: "turn-item.updated",
                threadId: parent.threadId,
                occurredAt: recordedAt,
                payload: {
                  ...digestItem,
                  id: TurnItemId.make("item:parent-shell"),
                  ordinal: 51,
                  type: "command_execution",
                  input: "shell-secret",
                  output: "stdout-secret",
                },
              },
            ],
          });
        const parentRun = (yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]))
          .runs[0]!;
        const historical = [
          {
            id: RunId.make("run:digest-before-clear"),
            ordinal: 1,
            status: "completed" as const,
            text: "Private pre-clear context",
          },
          {
            id: RunId.make("run:digest-rolled-back"),
            ordinal: 3,
            status: "rolled_back" as const,
            text: "Private rolled-back context",
          },
        ];
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:digest:clear"),
              type: "run.updated",
              threadId: parent.threadId,
              occurredAt: recordedAt,
              payload: { ...parentRun, ordinal: 2, freshContext: true },
            },
            ...historical.flatMap(({ id, ordinal, status, text }) => [
              {
                id: EventId.make(`event:${id}`),
                type: "run.updated" as const,
                threadId: parent.threadId,
                occurredAt: recordedAt,
                payload: { ...parentRun, id, ordinal, status, completedAt: recordedAt },
              },
              {
                id: EventId.make(`event:item:${id}`),
                type: "turn-item.updated" as const,
                threadId: parent.threadId,
                occurredAt: recordedAt,
                payload: {
                  ...digestItem,
                  id: TurnItemId.make(`item:${id}`),
                  runId: id,
                  ordinal: 48 + ordinal,
                  type: "assistant_message" as const,
                  messageId: MessageId.make(`message:${id}`),
                  text,
                  streaming: false,
                },
              },
            ]),
          ],
        });
        yield* writeActivity("first", "Frozen parent progress");
        const { waveId } = yield* mcp.delegateWave(scope, input);
        const members = sink.waves!.memberDetails(waveId);
        const assertBriefs = (briefs: ReadonlyArray<string | null>) => {
          for (const brief of briefs) {
            assert.include(brief, "Every seat should use the same checklist.");
            assert.include(brief, "Frozen parent progress");
            assert.notInclude(brief, "Later parent progress");
            assert.notInclude(brief, "shell-secret");
            assert.notInclude(brief, "stdout-secret");
            assert.notInclude(brief, "Private pre-clear context");
            assert.notInclude(brief, "Private rolled-back context");
          }
        };
        assertBriefs((yield* members).map(({ resolved_brief }) => resolved_brief));
        yield* writeActivity("later", "Later parent progress");
        const targets = (yield* members).map(({ resolved_target_json }) => resolved_target_json);
        const decoded = yield* Effect.forEach(targets, (target) => decodeSeatTarget(target));
        assert.deepEqual(
          decoded.map(({ quotaPoolSourceSelection }) => quotaPoolSourceSelection),
          [modelSelection, modelSelection, modelSelection, undefined],
        );
        assert.deepEqual(
          decoded.map(({ modelSelection, alternates }) => [
            modelSelection.instanceId,
            alternates?.map(({ instanceId }) => instanceId),
          ]),
          [
            [backupId, [instanceId]],
            [instanceId, [backupId]],
            [backupId, [instanceId]],
            [instanceId, undefined],
          ],
        );
        assert.deepEqual(
          (yield* members).map(({ status }) => status),
          ["scheduled", "queued", "queued", "queued"],
        );
        const first = childId(yield* launch(parent.threadId, waveId, 0));
        assert.isEmpty((yield* launch(parent.threadId, waveId, 1)).storedEvents);
        yield* TestClock.adjust("1 minute");
        yield* Ref.set(providers, yield* snapshots([instanceId]));
        assert.equal((yield* mcp.delegateWave(scope, input)).waveId, waveId);
        assertBriefs((yield* members).map(({ resolved_brief }) => resolved_brief));
        assert.deepEqual(
          (yield* members).map(({ resolved_target_json }) => resolved_target_json),
          targets,
        );
        yield* finish(first);
        const releaseId = `effect:${waveId}:seat:1`;
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE effect_id != ${releaseId}`;
        assert.isTrue(yield* worker.runOnce());
        const second = (yield* members)[1]!.thread_id!;
        const readSelection = (id: ThreadId) =>
          orchestrator
            .getThreadRecords(id, [])
            .pipe(Effect.map(({ thread }) => thread.modelSelection));
        assert.equal((yield* readSelection(second)).instanceId, backupId);
        yield* sql`
        UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost-worker'
        WHERE effect_id = ${releaseId}
      `;
        assert.equal((yield* outbox.reconcileAfterProcessLoss).requeued, 1);
        assert.isTrue(yield* worker.runOnce());
        assert.equal((yield* members)[1]!.thread_id, second);
        assert.lengthOf((yield* orchestrator.getThreadProjection(parent.threadId)).subagents, 2);

        yield* Ref.set(providers, yield* snapshots(instances, true));
        assert.equal((yield* readSelection(second)).instanceId, backupId);
        yield* finish(second);
        yield* launch(parent.threadId, waveId, 2);
        assert.deepEqual(
          (yield* members).map(({ status }) => status),
          ["completed", "completed", "failed", "scheduled"],
        );
        assert.isNull((yield* members)[2]!.thread_id);
        const pinned = childId(yield* launch(parent.threadId, waveId, 3));
        assert.equal((yield* readSelection(pinned)).instanceId, instanceId);
        yield* Ref.set(providers, yield* snapshots([instanceId]));
        const { thread, runs, attempts } = yield* orchestrator.getThreadRecords(pinned, [
          "runs",
          "attempts",
        ]);
        const pinnedRun = runs[0]!;
        const attempt = attempts.find(({ id }) => id === pinnedRun.activeAttemptId)!;
        const now = yield* DateTime.now;
        const timed = { threadId: pinned, runId: pinnedRun.id, occurredAt: now };
        yield* sink.write({
          events: [
            {
              ...timed,
              id: EventId.make(`${pinnedRun.id}:attempt`),
              type: "run-attempt.updated",
              payload: {
                ...attempt,
                status: "failed",
                startedAt: now,
                completedAt: now,
                quotaPolicyAtStart: effectiveQuotaPolicy({
                  runtimeMode: thread.runtimeMode,
                  interactionMode: thread.interactionMode,
                  cwd,
                })!,
              },
            },
            {
              ...timed,
              id: EventId.make(`${pinnedRun.id}:limit`),
              type: "turn-item.updated",
              payload: {
                id: TurnItemId.make(`${pinnedRun.id}:limit`),
                threadId: pinned,
                runId: pinnedRun.id,
                nodeId: pinnedRun.rootNodeId,
                providerThreadId: pinnedRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "error",
                status: "failed",
                title: "Usage limit reached",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  code: "usage_limit",
                  message: "Plan limit reached.",
                  retryable: null,
                },
              },
            },
            {
              ...timed,
              id: EventId.make(`${pinnedRun.id}:started-and-failed`),
              type: "run.updated",
              payload: { ...pinnedRun, status: "failed", startedAt: now, completedAt: now },
            },
          ],
        });
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const candidates = yield* projectionStore.getLimitRecoveryCandidates({
          now,
          autoSwitch: true,
          autoResume: false,
          snooze: false,
        });
        assert.isNotNull(yield* orchestrator.getQuotaSwitchOffer(pinned));
        const candidate = candidates.find(({ id }) => id === pinned);
        assert.isDefined(candidate);
        assert.isFalse(yield* orchestrator.autoSwitchLimitRecovery(candidate));
        assert.lengthOf((yield* orchestrator.getThreadRecords(pinned, ["runs"])).runs, 1);
        yield* orchestrator.recoverDelegatedTask(pinned, { completedRunId: pinnedRun.id });
        assert.include(yield* sink.waves!.find(parent.threadId, { waveId }), {
          status: "settled",
          settled_members: 4,
          failed_members: 2,
        });

        yield* Ref.set(providers, yield* snapshots([]));
        const policyWave = yield* mcp.delegateWave(scope, {
          clientRequestId: "policy",
          tasks: [{ task: "Respect the admitted mode", runtimeMode: "full-access" }],
        });
        yield* Ref.set(providers, yield* snapshots([backupId]));
        yield* Ref.set(restricted, true);
        yield* launch(parent.threadId, policyWave.waveId, 0);
        assert.include((yield* sink.waves!.memberDetails(policyWave.waveId))[0], {
          status: "failed",
          thread_id: null,
        });
        assert.include(yield* sink.waves!.find(parent.threadId, { waveId: policyWave.waveId }), {
          status: "settled",
          settled_members: 1,
          failed_members: 1,
        });
        yield* Ref.set(restricted, false);
        yield* Ref.set(providers, yield* snapshots([instanceId]));
        const explicitTarget = { providerInstanceId: instanceId };
        const synthesis = yield* mcp.delegateWave(scope, {
          clientRequestId: "quota-synthesis",
          maxParallel: 1,
          tasks: [
            { task: "Primary", target: explicitTarget },
            { task: "Delayed primary", target: explicitTarget },
          ],
          synthesis: {
            task: "Synthesize",
            startPolicy: "all_settled",
            target: explicitTarget,
          },
        });
        const primary = childId(yield* launch(parent.threadId, synthesis.waveId, 0));
        assert.equal((yield* readSelection(primary)).instanceId, backupId);
        const persisted = (yield* sink.waves!.memberDetails(synthesis.waveId)).slice(1);
        assert.deepEqual(
          yield* Effect.forEach(persisted, ({ resolved_target_json }) =>
            decodeSeatTarget(resolved_target_json).pipe(
              Effect.map(({ quotaPoolAllowCrossPoolFailover, modelSelection }) => [
                quotaPoolAllowCrossPoolFailover,
                modelSelection.instanceId,
              ]),
            ),
          ),
          [
            [false, backupId],
            [false, backupId],
          ],
        );
        const settingsService = yield* ServerSettings.ServerSettingsService;
        yield* settingsService.updateSettings({
          quotaAccountPools: { codex: [instanceId, reserveId], other: [backupId] },
        });
        yield* TestClock.adjust("1 minute");
        yield* Ref.set(providers, yield* snapshots([]));
        yield* finish(primary);
        const delayed = childId(yield* launch(parent.threadId, synthesis.waveId, 1));
        assert.equal((yield* readSelection(delayed)).instanceId, instanceId);
        yield* finish(delayed);
        const synthesisChild = childId(yield* launch(parent.threadId, synthesis.waveId, 2));
        assert.equal((yield* readSelection(synthesisChild)).instanceId, instanceId);
        yield* settingsService.updateSettings({
          quotaAccountPools: { codex: [backupId, instanceId, reserveId] },
        });
        yield* Ref.set(providers, yield* snapshots([instanceId]));
        const standalone = {
          clientRequestId: "quota-standalone",
          task: "Standalone",
          contextMode: "parent_digest" as const,
          target: { providerInstanceId: instanceId },
        };
        const task = yield* mcp.delegateTask(scope, standalone);
        assert.equal(task.providerInstanceId, backupId);
        const records = yield* orchestrator.getThreadRecords(task.childThreadId!, ["messages"]);
        assert.include(records.messages[0]?.text, "Later parent progress");
        assert.notInclude(records.messages[0]?.text, "shell-secret");
        assert.notInclude(records.messages[0]?.text, "stdout-secret");
        yield* writeActivity("after-standalone", "Unrelated newer progress");
        assert.equal((yield* mcp.delegateTask(scope, standalone)).taskId, task.taskId);
        const replayed = yield* orchestrator.getThreadRecords(task.childThreadId!, ["messages"]);
        assert.deepEqual(replayed.messages, records.messages);
        const pinnedTask = yield* mcp.delegateTask(scope, {
          ...standalone,
          clientRequestId: "quota-standalone-pinned",
          target: { ...standalone.target, pinInstance: true },
        });
        assert.equal(pinnedTask.providerInstanceId, instanceId);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            runtime,
            database,
            settings,
            CommandReceiptStore.layer.pipe(Layer.provide(database)),
          ),
        ),
      );
    }),
);

const briefPrimary = (seatIndex: number) => ({
  seat_index: seatIndex,
  seat_id: `seat-${seatIndex}`,
  task_id: NodeId.make(`node:primary-${seatIndex}`),
  thread_id: ThreadId.make(`thread:primary-${seatIndex}`),
  label: null,
  status: "completed" as const,
});

const briefTask = (
  seatIndex: number,
  result: string,
  extra: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent => ({
  id: NodeId.make(`node:primary-${seatIndex}`),
  threadId: ThreadId.make("thread:brief-parent"),
  runId: null,
  parentNodeId: NodeId.make("node:brief-parent"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: instanceId,
  providerThreadId: null,
  childThreadId: ThreadId.make(`thread:primary-${seatIndex}`),
  nativeTaskRef: null,
  prompt: "Review",
  title: null,
  model: null,
  status: "completed",
  result,
  startedAt: null,
  completedAt: null,
  updatedAt: DateTime.makeUnsafe(0),
  ...extra,
});

const briefOutcomes = (text: string) =>
  JSON.parse(text.slice(text.indexOf("[\n"), text.lastIndexOf("\n]") + 2)) as Array<
    Record<string, unknown> & { seatIndex: number; summary?: string }
  >;

it("keeps every worktree and structured handle before sharing summaries in a synthesis brief", () => {
  const waveId = "wave:brief-worktrees";
  const primaries = Array.from({ length: 50 }, (_, index) => briefPrimary(index));
  const tasks = primaries.map(({ seat_index }) =>
    briefTask(seat_index, `seat-${seat_index}:${"r".repeat(2_000)}`, {
      workspace: {
        status: "ready",
        branch: `hbt/child/seat-${seat_index}`,
        worktreePath: `/worktrees/seat-${seat_index}`,
        baseCommitSha: "a".repeat(40),
        headCommitSha: "b".repeat(40),
        commitCount: 1,
        dirtyFileCount: 0,
        diffStat: "x".repeat(1_024),
      },
      structuredResult: {
        status: "accepted",
        sourceRunId: RunId.make(`run:primary-${seat_index}`),
        value: { verdict: "approve" },
      },
    }),
  );
  const text = WaveCoordinator.synthesisBrief("Combine the reviews.", primaries, tasks, waveId);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 48_000);
  const outcomes = briefOutcomes(text);
  for (const outcome of outcomes) {
    assert.deepInclude(outcome, {
      workspace: {
        status: "ready",
        branch: `hbt/child/seat-${outcome.seatIndex}`,
        worktreePath: `/worktrees/seat-${outcome.seatIndex}`,
        baseCommitSha: "a".repeat(40),
        headCommitSha: "b".repeat(40),
        commitCount: 1,
        dirtyFileCount: 0,
      },
    });
    assert.deepInclude(outcome, {
      structuredResult: {
        status: "accepted",
        sourceRunId: `run:primary-${outcome.seatIndex}`,
        valueOmitted: true,
      },
    });
    assert.isTrue(outcome.summary?.startsWith(`seat-${outcome.seatIndex}:`));
  }
  assert.isTrue(
    text.endsWith(`task_status({ waveId: "${waveId}", cursor }); omit cursor for the first page.`),
  );
});

it("keeps a 39 KB synthesis brief whole and falls back to paging for 100 primaries", () => {
  const waveId = "wave:brief-long";
  const brief = "Synthesize carefully. ".repeat(1_800).slice(0, 39_000);
  assert.isTrue(WaveCoordinator.synthesisBriefFits(brief, 100, waveId));
  const primaries = Array.from({ length: 100 }, (_, index) => briefPrimary(index));
  const tasks = primaries.map(({ seat_index }) =>
    briefTask(seat_index, `seat-${seat_index}:${"🙂".repeat(600)}`),
  );
  const text = WaveCoordinator.synthesisBrief(brief, primaries, tasks, waveId);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 48_000);
  assert.isTrue(text.startsWith(brief));
  assert.isTrue(text.isWellFormed());
  const outcomes = briefOutcomes(text);
  assert.deepEqual(
    outcomes.map(({ seatIndex, status }) => [seatIndex, status]),
    primaries.map(({ seat_index }) => [seat_index, "completed"]),
  );
  assert.isTrue(outcomes.every(({ summary }) => summary === undefined));
  assert.include(text, 'Counts: {"total":100,"completed":100}.');
  assert.isTrue(
    text.endsWith(`task_status({ waveId: "${waveId}", cursor }); omit cursor for the first page.`),
  );
});

it("admits a synthesis brief against its real wave ID, however long the request key", () => {
  const requestKey = encodeURIComponent("審".repeat(256));
  const waveId = WaveCoordinator.waveIdFor(`command:mcp:wave:thread-parent:${requestKey}`);
  assert.isAbove(Buffer.byteLength(waveId), 2_048);
  const fits = (length: number) =>
    WaveCoordinator.synthesisBriefFits("b".repeat(length), 100, waveId);
  let low = 0;
  let high = 48_000;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  const brief = "b".repeat(low);
  assert.isTrue(WaveCoordinator.synthesisBriefFits(brief, 100, "wave:short"));
  const primaries = Array.from({ length: 100 }, (_, index) => briefPrimary(index));
  const tasks = primaries.map(({ seat_index }) => briefTask(seat_index, "x".repeat(2_000)));
  const text = WaveCoordinator.synthesisBrief(brief, primaries, tasks, waveId);
  assert.isAtMost(Buffer.byteLength(text, "utf8"), 48_000);
  assert.isTrue(text.startsWith(brief));
  assert.isTrue(
    text.endsWith(`task_status({ waveId: "${waveId}", cursor }); omit cursor for the first page.`),
  );
  assert.deepEqual(
    briefOutcomes(text).map(({ seatIndex }) => seatIndex),
    primaries.map(({ seat_index }) => seat_index),
  );
});

it("cuts synthesis excerpts on code points when seats share a tight budget", () => {
  const primaries = Array.from({ length: 30 }, (_, index) => briefPrimary(index));
  const tasks = primaries.map(({ seat_index }) => briefTask(seat_index, "🙂".repeat(2_000)));
  const text = WaveCoordinator.synthesisBrief("Combine.", primaries, tasks, "wave:emoji");
  assert.isTrue(text.isWellFormed());
  const summaries = briefOutcomes(text).map(({ summary }) => summary ?? "");
  assert.isTrue(summaries.every((summary) => summary.startsWith("🙂") && summary.isWellFormed()));
});

it.layer(layerTest)("durable wave coordinator", (it) => {
  it.effect(
    "keeps one ledger row across late accounting, duplicate terminal events, rollback, and event pruning",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const sql = yield* SqlClient.SqlClient;
        const parent = yield* seed("run-ledger");
        const { runs, attempts, messages } = yield* orchestrator.getThreadRecords(parent.threadId, [
          "runs",
          "attempts",
          "messages",
        ]);
        const run = runs[0]!;
        const attempt = attempts[0]!;
        const prompt = messages.find((message) => message.id === run.userMessageId)!;
        const startedAt = yield* DateTime.now;
        yield* TestClock.adjust("2 seconds");
        const completedAt = yield* DateTime.now;
        const scope = { threadId: parent.threadId, runId: run.id, occurredAt: completedAt };
        const finished = { ...run, status: "completed" as const, startedAt, completedAt };
        const turn = {
          id: ProviderTurnId.make("turn:run-ledger"),
          providerThreadId: attempt.providerThreadId,
          nodeId: parent.rootNodeId,
          runAttemptId: attempt.id,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed" as const,
          startedAt,
          completedAt,
          tokenUsage: { usedTokens: 999_999, updatedAt: DateTime.formatIso(completedAt) },
        };
        yield* sink.write({
          events: [
            {
              ...scope,
              type: "run.updated",
              id: EventId.make("event:ledger:terminal"),
              payload: finished,
            },
            {
              ...scope,
              type: "message.updated",
              id: EventId.make("event:ledger:child-wake"),
              payload: {
                ...prompt,
                delegatedCompletion: { parentRunId: run.id, generation: 1, taskIds: [] },
              },
            },
            {
              ...scope,
              type: "message.updated",
              id: EventId.make("event:ledger:ack"),
              payload: {
                ...prompt,
                id: MessageId.make("message:ledger:ack"),
                role: "assistant",
                text: "Thanks!",
                createdBy: "agent",
                creationSource: "provider",
                updatedAt: completedAt,
              },
            },
          ],
        });
        const totals = orchestrator
          .getThreadRecords(parent.threadId, ["runLedger"])
          .pipe(Effect.map(({ runLedger }) => runLedger));
        assert.deepEqual(yield* totals, {
          runs: 1,
          wallMs: 2000,
          turnCount: null,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          usageStatus: "unknown",
          pausedCount: 0,
          ackRuns: 1,
        });
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make("event:ledger:usage-partial"),
              type: "provider-turn.updated",
              payload: {
                ...turn,
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "partial",
                  hasSubagents: false,
                  outputTokens: 8,
                },
              },
            },
          ],
        });
        assert.deepInclude(yield* totals, {
          runs: 1,
          turnCount: 1,
          inputTokens: null,
          outputTokens: 8,
          usageStatus: "partial",
        });
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make("event:ledger:usage-unavailable"),
              type: "provider-turn.updated",
              payload: {
                ...turn,
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "unavailable",
                  hasSubagents: false,
                },
              },
            },
          ],
        });
        assert.deepInclude(yield* totals, {
          outputTokens: 8,
          inputTokens: null,
          usageStatus: "partial",
        });
        yield* sink.write({
          events: [
            {
              ...scope,
              type: "run.updated",
              id: EventId.make("event:ledger:duplicate-terminal"),
              payload: finished,
            },
            {
              ...scope,
              id: EventId.make("event:ledger:usage-complete"),
              type: "provider-turn.updated",
              payload: {
                ...turn,
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "complete",
                  hasSubagents: false,
                  inputTokens: 40,
                  cachedInputTokens: 12,
                  outputTokens: 8,
                },
              },
            },
          ],
        });
        assert.deepInclude(yield* totals, {
          runs: 1,
          turnCount: 1,
          inputTokens: 40,
          cachedInputTokens: 12,
          outputTokens: 8,
          usageStatus: "complete",
        });
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make("event:ledger:late-context"),
              type: "provider-turn.updated",
              payload: turn,
            },
          ],
        });
        assert.deepInclude(yield* totals, { inputTokens: 40, usageStatus: "complete" });
        yield* TestClock.adjust("1 second");
        const rolledBackAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              ...scope,
              occurredAt: rolledBackAt,
              id: EventId.make("event:ledger:rolled-back"),
              type: "run.updated",
              payload: { ...finished, status: "rolled_back", completedAt: rolledBackAt },
            },
          ],
        });
        assert.deepEqual(
          yield* sql`SELECT status, completed_at, duration_ms FROM orchestration_v2_run_ledger WHERE run_id = ${run.id}`,
          [
            {
              status: "rolled_back",
              completed_at: DateTime.formatIso(rolledBackAt),
              duration_ms: 3000,
            },
          ],
        );
        yield* maintenance.pruneEventStore();
        yield* TestClock.adjust("2 hours");
        assert.isAbove((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
        assert.deepInclude(yield* totals, { runs: 1, inputTokens: 40, wallMs: 3000, ackRuns: 0 });
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("command:ledger:delete"),
          threadId: parent.threadId,
        });
        yield* maintenance.purgeDeletedThread(parent.threadId);
        assert.deepEqual(
          yield* sql`SELECT run_id FROM orchestration_v2_run_ledger WHERE thread_id = ${parent.threadId}`,
          [],
        );
      }),
  );

  it.effect.each(["observed", "unobserved"] as const)(
    "reconciles a blocking wait's %s pause before returning the wake policy",
    (observed) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed(`blocking-pause-${observed}`);
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`command:blocking-pause-${observed}`),
          createdBy: "agent",
          creationSource: "mcp",
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          modelSelection,
          task: "Pause before reporting",
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "settled_only",
        });
        const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
        const child = subagents[0]!.childThreadId!;
        const source = yield* capRun(child, "Waiting on a decision");
        const task = (yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]))
          .subagents[0]!;
        assert.equal(task.pause?.sourceRunId, source.id);
        const pauseMessages = orchestrator
          .getThreadRecords(parent.threadId, ["messages"])
          .pipe(
            Effect.map(({ messages }) =>
              messages.filter((message) => message.id.startsWith("message:delegated-task-pause:")),
            ),
          );
        assert.isEmpty(yield* pauseMessages);
        const upgrade = {
          type: "delegated_task.wake-policy" as const,
          commandId: CommandId.make(`command:blocking-pause-${observed}:upgrade`),
          parentThreadId: parent.threadId,
          taskId: task.id,
          completionWake: "always" as const,
          ...(observed === "observed" ? { observedPauseRunId: source.id } : {}),
        };
        yield* orchestrator.dispatch(upgrade);
        const repeatedUpgrade = {
          ...upgrade,
          commandId: CommandId.make(`command:blocking-pause-${observed}:upgrade-again`),
        };
        assert.isEmpty((yield* orchestrator.dispatch(repeatedUpgrade)).storedEvents);
        assert.isTrue((yield* orchestrator.dispatch(repeatedUpgrade)).replayed);
        yield* orchestrator.recoverDelegatedTasks;
        assert.lengthOf(yield* pauseMessages, observed === "observed" ? 0 : 1);
      }),
  );

  it.effect.each(["pending", "completed"] as const)(
    "rejects resuming an otherwise continuable task when cleanup is %s",
    (status) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed(`resume-fenced-${status}`);
        const { wave } = yield* orchestrator.dispatch(request(parent, "fenced", "all_settled", 1));
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const run = yield* capRun(child, "Partial report");
        const {
          subagents: [task],
        } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
        assert.equal(task?.workState, "paused");
        assert.isTrue(task?.pause?.canContinueInSession);
        yield* sink.write({
          commandId: CommandId.make(`command:resume-fenced:${status}:state`),
          events: [
            {
              id: EventId.make(`event:resume-fenced:${status}:state`),
              type: "thread.worktree-cleanup.updated",
              threadId: child,
              occurredAt: yield* DateTime.now,
              payload: {
                worktreeCleanupState: {
                  status,
                  root: "/managed/fenced",
                  deleteBranch: false,
                  checkouts: [],
                  branches: [],
                },
              },
            },
          ],
        });
        const rejected = yield* orchestrator
          .dispatch({
            type: "thread.delegatedTask.resume",
            commandId: CommandId.make(`command:resume-fenced:${status}:resume`),
            threadId: parent.threadId,
            taskId: task!.id,
            expectedSourceRunId: run.id,
          })
          .pipe(Effect.flip);
        assert.match(
          String("cause" in rejected ? rejected.cause : rejected.message),
          /workspace is fenced for cleanup/,
        );
        assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);
      }),
  );

  it.effect(
    "keeps a capped seat outstanding, makes resume idempotent, and permits a retry after startup failure",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const hub = yield* SubagentActivityHub.SubagentActivityHub;
        const parent = yield* seed("manual-turn-cap");
        const { wave } = yield* orchestrator.dispatch(request(parent, "manual", "all_settled", 1));
        const waveId = wave!.waveId;
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        const source = yield* capRun(child, "Partial report", {
          deferPause: true,
          evidence: { turnCount: 9 },
        });
        const getTask = orchestrator
          .getThreadRecords(parent.threadId, ["subagents"])
          .pipe(Effect.map(({ subagents }) => subagents[0]!));
        const status = (task: OrchestrationV2Subagent) =>
          OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
            mcp.taskStatus(mcpScope(parent.threadId), { taskId: task.id }),
          ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
        const inFlight = yield* status(yield* getTask);
        assert.equal(inFlight.status, "running");
        assert.isNull(inFlight.latestTerminalRunId);
        yield* orchestrator.recoverDelegatedTask(child, { completedRunId: source.id });
        const paused = yield* getTask;
        assert.equal((yield* status(paused)).status, "paused");
        assert.equal(paused.workState, "paused");
        assert.deepInclude(paused.pause, {
          sourceRunId: source.id,
          requiredNativeSessionId: "capped-native-session",
          canContinueInSession: true,
          partialSummary: "Partial report",
          turnCount: 9,
        });
        assert.isUndefined(paused.pause?.turnLimit);
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 0);
        yield* orchestrator.recoverDelegatedTask(child);
        const snapshot = yield* orchestrator.getThreadSnapshot(parent.threadId);
        const pauseWakes = snapshot.projection.messages.filter((message) =>
          message.id.startsWith("message:delegated-task-pause:"),
        );
        assert.lengthOf(pauseWakes, 1);
        assert.include(
          pauseWakes[0]!.text,
          JSON.stringify({
            taskId: paused.id,
            childThreadId: child,
            sourceRunId: source.id,
            reason: "turn_limit",
            partialSummary: "Partial report",
            partialSummaryTruncated: false,
            canContinueInSession: true,
            remainingContinuations: paused.pause!.remainingContinuations,
          }),
        );
        const pauseRun = snapshot.projection.runs.find(
          (run) => run.userMessageId === pauseWakes[0]!.id,
        )!;
        assert.equal(pauseRun.status, "queued");
        assert.equal(snapshot.projection.waveRunLedgers?.[waveId]?.pausedCount, 1);
        assert.equal(
          ProjectionStore.threadShellFromProjection(snapshot.projection).pendingOperatorActionCount,
          1,
        );
        assert.equal(
          (yield* orchestrator.getThreadShell(parent.threadId))?.pendingOperatorActionCount,
          1,
        );
        yield* hub.ingestDomainEvent({
          type: "delegated_task.paused",
          id: EventId.make("event:test-turn-cap-telemetry"),
          threadId: parent.threadId,
          occurredAt: yield* DateTime.now,
          payload: paused,
        });
        assert.deepInclude((yield* hub.getSnapshot({ parentThreadId: parent.threadId }))[0], {
          workState: "paused",
          phase: "interrupted",
        });
        const reconnected = yield* Effect.gen(function* () {
          const restored = yield* SubagentActivityHub.SubagentActivityHub;
          return yield* restored.getSnapshot({ parentThreadId: parent.threadId });
        }).pipe(Effect.provide(Layer.fresh(SubagentActivityHub.layer)));
        assert.equal(reconnected[0]?.pause?.sourceRunId, source.id);
        const command = {
          type: "thread.delegatedTask.resume" as const,
          commandId: CommandId.make("command:manual-turn-cap:resume"),
          threadId: parent.threadId,
          taskId: paused.id,
          expectedSourceRunId: source.id,
        };
        const unrelated = yield* seed("unrelated-turn-cap-parent");
        assert.isDefined(
          yield* orchestrator
            .dispatch({
              ...command,
              commandId: CommandId.make("command:manual-turn-cap:wrong-parent"),
              threadId: unrelated.threadId,
            })
            .pipe(Effect.flip),
        );
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const childRecords = yield* orchestrator.getThreadRecords(child, ["runs"]);
        assert.equal(childRecords.runs.find(({ id }) => id === source.id)?.status, "failed");
        const worktreePath = "/managed/capped-seat";
        const branch = "capped-seat";
        yield* sink.write({
          commandId: CommandId.make("command:manual-turn-cap:workspace"),
          events: [
            {
              id: EventId.make("event:manual-turn-cap:workspace"),
              type: "thread.metadata-updated",
              threadId: child,
              occurredAt: yield* DateTime.now,
              payload: { ...childRecords.thread, worktreePath, branch },
            },
          ],
        });
        const pending = {
          status: "pending",
          root: worktreePath,
          deleteBranch: false,
          checkouts: [],
          branches: [],
        } as const;
        const { cleanup, resume } = yield* executor.withLock(
          parent.threadId,
          Effect.gen(function* () {
            const cleanup = yield* orchestrator
              .dispatch({
                type: "thread.worktree-cleanup.record",
                commandId: CommandId.make("command:manual-turn-cap:cleanup"),
                parentThreadId: parent.threadId,
                threadId: child,
                expectedWorktreePath: worktreePath,
                expectedBranch: branch,
                state: pending,
              })
              .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
            assert.notInclude(yield* executor.activeKeys, child);
            const resume = yield* orchestrator
              .dispatch(command)
              .pipe(Effect.forkChild({ startImmediately: true }));
            return { cleanup, resume };
          }),
        );
        const rejected = yield* Fiber.join(cleanup);
        assert.match(
          String("cause" in rejected ? rejected.cause : rejected.message),
          /parent still has a paused or active task/,
        );
        const receiptStore = yield* CommandReceiptStore.CommandReceiptStoreV2;
        assert.isTrue(
          Option.isNone(
            yield* receiptStore.getByCommandId(CommandId.make("command:manual-turn-cap:cleanup")),
          ),
        );
        const resumed = yield* Fiber.join(resume);
        const repeated = yield* orchestrator.dispatch(command);
        assert.isTrue(repeated.replayed);
        assert.equal(resumed.sequence, repeated.sequence);
        assert.equal(
          (yield* orchestrator.getThreadRecords(parent.threadId, ["runs"])).runs.find(
            (run) => run.id === pauseRun.id,
          )?.status,
          "cancelled",
        );
        // A crash between the resume and queued wake cancellation leaves the old queue row.
        yield* sink.write({
          commandId: CommandId.make("command:runtime-reconcile:test:queued-pause-wake"),
          events: [
            {
              id: EventId.make("event:manual-turn-cap:old-pause-wake"),
              type: "run.updated",
              threadId: parent.threadId,
              runId: pauseRun.id,
              occurredAt: yield* DateTime.now,
              payload: pauseRun,
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        assert.equal(
          (yield* orchestrator.getThreadRecords(parent.threadId, ["runs"])).runs.find(
            (run) => run.id === pauseRun.id,
          )?.status,
          "cancelled",
        );
        const [first, successor] = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs;
        assert.equal(first?.id, source.id);
        assert.equal(successor?.requiredNativeSessionId, "capped-native-session");
        const crashedAt = yield* DateTime.now;
        yield* sink.write({
          commandId: CommandId.make("command:runtime-reconcile:test:server-restart"),
          events: [
            {
              type: "run.updated",
              id: EventId.make(`event:${successor!.id}:server-restart`),
              threadId: child,
              runId: successor!.id,
              occurredAt: crashedAt,
              payload: { ...successor!, status: "cancelled", completedAt: crashedAt },
            },
          ],
        });
        yield* continueRestartedRun({ threadId: child, sourceRunId: successor!.id }).pipe(
          Effect.provide(
            Layer.merge(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: orchestrator.getThreadRecords,
                dispatch: orchestrator.dispatch,
                recoverDelegatedTask: orchestrator.recoverDelegatedTask,
              }),
              ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
            ),
          ),
        );
        const restarted = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.at(-1)!;
        assert.deepInclude(restarted, {
          status: "starting",
          restartContinuationOfRunId: successor!.id,
          requiredNativeSessionId: "capped-native-session",
          turnLimitContinuationOfRunId: source.id,
          turnLimitContinuationModes: paused.pause!.startedModes!,
        });
        assert.equal((yield* getTask).status, "running");
        yield* sink.write({
          commandId: CommandId.make("command:runtime-reconcile:test:startup-failed"),
          events: [
            {
              type: "run.updated",
              id: EventId.make(`event:${restarted.id}:restart-startup-failed`),
              threadId: child,
              runId: restarted.id,
              occurredAt: crashedAt,
              payload: { ...restarted, status: "failed", completedAt: crashedAt },
            },
          ],
        });
        const pendingStartupFailure = yield* status(yield* getTask);
        assert.equal(pendingStartupFailure.status, "running");
        assert.isNull(pendingStartupFailure.latestTerminalRunId);
        yield* orchestrator.recoverDelegatedTask(child, { completedRunId: restarted.id });
        assert.deepEqual((yield* getTask).pause, {
          ...paused.pause!,
          occurrenceRunId: restarted.id,
        });
        assert.equal((yield* getTask).workState, "paused");
        yield* orchestrator.recoverDelegatedTask(child);
        const afterStartupFailure = (yield* orchestrator.getThreadSnapshot(parent.threadId))
          .projection;
        const freshPauseWakes = afterStartupFailure.messages.filter(
          (message) =>
            message.id.startsWith("message:delegated-task-pause:") &&
            message.id !== pauseWakes[0]!.id,
        );
        assert.lengthOf(freshPauseWakes, 1);
        assert.include(freshPauseWakes[0]!.text, `"sourceRunId":"${source.id}"`);
        assert.equal(
          afterStartupFailure.runs.find((run) => run.userMessageId === freshPauseWakes[0]!.id)
            ?.status,
          "queued",
        );
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 0);
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = mcpScope(parent.threadId);
          const input = {
            taskId: paused.id,
            expectedSourceRunId: source.id,
            clientRequestId: "retry",
          };
          const started = yield* mcp.resumeTask(scope, input);
          const duplicate = yield* mcp.resumeTask(scope, input);
          assert.equal(duplicate.childRunId, started.childRunId);
          assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 4);
        }).pipe(Effect.provide(makeMcpLayer(orchestrator)));
        yield* finish(child);
        assert.equal((yield* getTask).status, "completed");
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.status, "settled");
        assert.equal(
          (yield* orchestrator.getThreadSnapshot(parent.threadId)).projection.waveRunLedgers?.[
            waveId
          ]?.pausedCount,
          0,
        );
        assert.equal(
          (yield* orchestrator.getThreadShell(parent.threadId))?.pendingOperatorActionCount,
          0,
        );

        const initialLedgerSent = yield* Deferred.make<void>();
        const lateLedger = yield* subscribeOrchestrationV2Thread({
          threadId: parent.threadId,
          acceptRunLedgerUpdates: true,
        }).pipe(
          Effect.provide(
            Layer.merge(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadSnapshot: orchestrator.getThreadSnapshot,
                getThreadRecords: orchestrator.getThreadRecords,
                streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
                streamRunLedgerChanges: orchestrator.streamRunLedgerChanges,
              }),
              Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
            ),
          ),
          Effect.flatMap((stream) =>
            stream.pipe(
              Stream.filter((item) => item.kind === "run-ledger"),
              Stream.tap(() => Deferred.succeed(initialLedgerSent, undefined)),
              Stream.filter((item) => item.waveRunLedgers[waveId]?.outputTokens === 42),
              Stream.runHead,
            ),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(initialLedgerSent);
        const now = yield* DateTime.now;
        const providerTurnId = ProviderTurnId.make("turn:late-capped-seat-accounting");
        yield* sink.write({
          events: [
            {
              type: "provider-turn.updated",
              id: EventId.make("event:late-capped-seat-accounting"),
              threadId: child,
              runId: source.id,
              occurredAt: now,
              payload: {
                id: providerTurnId,
                nodeId: source.rootNodeId!,
                providerThreadId: source.providerThreadId!,
                runAttemptId: source.activeAttemptId,
                ordinal: 1,
                nativeTurnRef: null,
                status: "failed",
                startedAt: now,
                completedAt: now,
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "partial",
                  hasSubagents: false,
                  outputTokens: 42,
                },
              },
            },
          ],
        });
        const update = Option.getOrThrow(yield* Fiber.join(lateLedger));
        assert.deepInclude(update.waveRunLedgers[waveId], { outputTokens: 42, pausedCount: 0 });
      }),
  );

  it.effect.each(["runtime", "interaction"] as const)(
    "rechecks %s authority for auto and manual continuation, then stops on repeated output after recovery",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed(`turn-cap-${mode}`);
        const waveCommand = request(parent, "auto", "all_settled", 1);
        const { wave } = yield* orchestrator.dispatch({
          ...waveCommand,
          manifest: {
            ...waveCommand.manifest,
            seats: waveCommand.manifest.seats.map((seat) => ({ ...seat, maxAutoContinuations: 2 })),
          },
        });
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const narrowed =
          mode === "runtime"
            ? ({ type: "thread.runtime-mode.set", runtimeMode: "approval-required" } as const)
            : ({ type: "thread.interaction-mode.set", interactionMode: "plan" } as const);
        yield* orchestrator.dispatch({
          ...narrowed,
          commandId: CommandId.make(`command:turn-cap-${mode}:parent-mode`),
          threadId: parent.threadId,
        });
        const first = yield* capRun(child, "Same partial report");
        const getTask = orchestrator
          .getThreadRecords(parent.threadId, ["subagents"])
          .pipe(Effect.map(({ subagents }) => subagents[0]!));
        const task = yield* getTask;
        assert.equal(task.workState, "paused");
        assert.equal(task.remainingAutoContinuations, 2);
        assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);
        yield* orchestrator.recoverDelegatedTask(child);
        const pauses = (yield* orchestrator.getThreadRecords(parent.threadId, [
          "messages",
        ])).messages.filter((message) => message.id.startsWith("message:delegated-task-pause:"));
        assert.lengthOf(pauses, 1);
        assert.include(pauses[0]!.text, "Same partial report");
        assert.equal((yield* getTask).pause?.sourceRunId, first.id);
        yield* orchestrator.dispatch({
          ...narrowed,
          threadId: child,
          commandId: CommandId.make(`command:turn-cap-${mode}:child-narrow-before-elevation`),
        });
        const elevated =
          mode === "runtime"
            ? ({ type: "thread.runtime-mode.set", runtimeMode: "full-access" } as const)
            : ({ type: "thread.interaction-mode.set", interactionMode: "default" } as const);
        yield* orchestrator.dispatch({
          ...elevated,
          threadId: child,
          commandId: CommandId.make(`command:turn-cap-${mode}:child-elevated-while-paused`),
        });
        yield* orchestrator.recoverDelegatedTasks;
        assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);
        const rejected = yield* orchestrator
          .dispatch({
            type: "thread.delegatedTask.resume",
            commandId: CommandId.make(`command:turn-cap-${mode}:manual`),
            threadId: parent.threadId,
            taskId: task.id,
            expectedSourceRunId: first.id,
          })
          .pipe(Effect.flip);
        assert.equal(rejected._tag, "OrchestratorThreadAboveModeLimitError");
        yield* orchestrator.dispatch({
          ...narrowed,
          commandId: CommandId.make(`command:turn-cap-${mode}:child-mode`),
          threadId: child,
        });
        yield* orchestrator.recoverDelegatedTasks;
        assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 2);
        const second = yield* capRun(child, "Same partial report", {
          toolStatus: mode === "runtime" ? "failed" : "cancelled",
          evidence: { turnLimit: 9 },
        });
        yield* orchestrator.recoverDelegatedTasks;
        const stopped = yield* getTask;
        assert.equal(stopped.workState, "paused");
        assert.equal(stopped.remainingAutoContinuations, 1);
        assert.equal(stopped.pause?.sourceRunId, second.id);
        assert.equal(stopped.pause?.turnLimit, 9);
        assert.isUndefined(stopped.pause?.turnCount);
        assert.isFalse(stopped.autoResumePending);
        assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 2);
        yield* orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make(`command:turn-cap-${mode}:cancel`),
          threadId: parent.threadId,
          runId: parent.runId,
          subagentId: task.id,
        });
        assert.equal((yield* getTask).status, "cancelled");
        assert.equal(
          (yield* orchestrator.getThreadSnapshot(parent.threadId)).projection.waveRunLedgers?.[
            wave!.waveId
          ]?.pausedCount,
          0,
        );
        const sink = yield* EventSink.EventSinkV2;
        assert.equal(
          (yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId }))?.status,
          "settled",
        );
      }),
  );

  it.effect("refuses a paused supervised child's elevation even under a full-access parent", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("supervised-cap");
      const waveCommand = request(parent, "supervised", "all_settled", 1);
      const { wave } = yield* orchestrator.dispatch({
        ...waveCommand,
        manifest: {
          ...waveCommand.manifest,
          seats: waveCommand.manifest.seats.map((seat) => ({
            ...seat,
            runtimeMode: "approval-required",
          })),
        },
      });
      const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
      const first = yield* capRun(child, "Partial supervised report");
      const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
      const task = subagents[0]!;
      assert.equal(task.pause?.startedModes?.runtimeMode, "approval-required");
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        threadId: child,
        commandId: CommandId.make("command:supervised-cap:elevate"),
        runtimeMode: "full-access",
      });
      const command = {
        taskId: task.id,
        expectedSourceRunId: first.id,
      };
      const rejected = yield* orchestrator
        .dispatch({
          ...command,
          type: "thread.delegatedTask.resume",
          threadId: parent.threadId,
          commandId: CommandId.make("command:supervised-cap:resume"),
        })
        .pipe(Effect.flip);
      assert.equal(rejected._tag, "OrchestratorThreadAboveModeLimitError");
      const mcpError = yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
        mcp.resumeTask(mcpScope(parent.threadId), { ...command, clientRequestId: "elevated" }),
      ).pipe(Effect.provide(makeMcpLayer(orchestrator)), Effect.flip);
      assert.isDefined(mcpError);
      assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);
    }),
  );

  it.effect("keeps wave pauses and continuation allowance off a new follow-up task", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("followup-cap");
      const waveCommand = request(parent, "followup", "all_settled", 1);
      const { wave } = yield* orchestrator.dispatch({
        ...waveCommand,
        manifest: {
          ...waveCommand.manifest,
          seats: waveCommand.manifest.seats.map((seat) => ({ ...seat, maxAutoContinuations: 2 })),
        },
      });
      const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
      yield* capRun(child, "Partial report");
      yield* finish(child);
      const task = (yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]))
        .subagents[0]!;
      assert.equal(task.remainingAutoContinuations, 1);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:followup-cap:child-followup"),
        threadId: child,
        messageId: MessageId.make("message:followup-cap:child-followup"),
        text: "Review the next section.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const followup = (yield* orchestrator.getThreadRecords(parent.threadId, [
        "subagents",
      ])).subagents.find((candidate) => candidate.id !== task.id);
      assert.isDefined(followup);
      assert.isUndefined(followup?.remainingAutoContinuations);
      assert.isUndefined(followup?.pause);
      assert.isUndefined(followup?.cappedOutputDigest);
      assert.isUndefined(followup?.autoResumePending);
    }),
  );

  it.effect(
    "expands local roster briefs and names an unavailable seat before admitting anything",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed("roster-admission");
        const scope = {
          environmentId: EnvironmentId.make("environment:wave"),
          requestNamespace: "provider-session:wave",
          thread: {
            threadId: parent.threadId,
            providerSessionId: "session:wave",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        } satisfies McpInvocationScope;
        const provider: ServerProvider = {
          instanceId,
          driver: adapter.driver,
          enabled: true,
          installed: true,
          version: "test",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: [
            {
              slug: modelSelection.model,
              name: modelSelection.model,
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    type: "select",
                    role: "reasoning",
                    options: [
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "Extra High" },
                    ],
                  },
                  {
                    id: "serviceTier",
                    label: "Service Tier",
                    type: "select",
                    options: [
                      { id: "default", label: "Default" },
                      { id: "priority", label: "Priority" },
                    ],
                  },
                ],
              },
            },
            {
              slug: "pinned-model",
              name: "pinned-model",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    type: "select",
                    role: "reasoning",
                    options: [
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "Extra High" },
                    ],
                  },
                  {
                    id: "serviceTier",
                    label: "Service Tier",
                    type: "select",
                    options: [
                      { id: "default", label: "Default" },
                      { id: "priority", label: "Priority" },
                    ],
                  },
                ],
              },
            },
          ],
          slashCommands: [],
          skills: [],
        };
        const altProvider: ServerProvider = {
          ...provider,
          instanceId: altInstanceId,
          driver: altAdapter.driver,
          models: [
            {
              ...provider.models[0]!,
              slug: "alt-model",
              name: "alt-model",
            },
          ],
        };
        const providers = Effect.succeed([provider, altProvider]);
        const now = yield* DateTime.now;
        const admittedCommit = "a".repeat(40);
        let head = admittedCommit;
        const { thread: parentThread } = yield* orchestrator.getThreadRecords(parent.threadId, []);
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:wave-roster:branch"),
              type: "thread.metadata-updated",
              threadId: parent.threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...parentThread,
                branch: "main",
                modelSelection: {
                  ...parentThread.modelSelection,
                  options: [{ id: "serviceTier", value: "priority" }],
                },
              },
            },
          ],
        });
        const workspaceProject = {
          id: parentThread.projectId,
          title: "Wave repository",
          workspaceRoot: "/wave-repository",
          defaultModelSelection: null,
          scripts: [],
          createdAt: DateTime.formatIso(now),
          updatedAt: DateTime.formatIso(now),
          deletedAt: null,
        };
        const parentShell = (yield* orchestrator.getThreadShell(parent.threadId))!;
        let archivedBusy = false;
        const rosters = [
          {
            id: "review",
            name: "Review Council",
            keywords: ["review"],
            seats: [
              {
                id: "seat",
                label: "Reviewer",
                count: 2,
                briefTemplate: "{{seatLabel}}: {{brief}}",
                outputSchema: { type: "object" },
              },
            ],
          },
          {
            id: "council",
            name: "Model Council",
            keywords: ["model council"],
            seats: [
              {
                id: "seat-1",
                count: 2,
                target: {
                  providerInstanceId: altInstanceId,
                  model: "alt-model",
                  options: [
                    { id: "reasoningEffort", value: "high" },
                    { id: "serviceTier", value: "priority" },
                  ],
                },
              },
            ],
          },
          {
            id: "legacy-literal",
            name: "Legacy Literal",
            keywords: ["legacy literal"],
            seats: [
              {
                id: "seat-1",
                label: "Reviewer",
                briefTemplate: "Review dependencies",
              },
              {
                id: "seat-2",
                label: "Cleared",
                target: {
                  providerInstanceId: instanceId,
                  model: modelSelection.model,
                  options: [],
                },
              },
            ],
          },
          {
            id: "inherited-provider",
            name: "Inherited Provider",
            keywords: ["inherited provider"],
            seats: [
              {
                id: "seat-1",
                target: {
                  model: "pinned-model",
                  options: [{ id: "reasoningEffort", value: "high" }],
                },
              },
              {
                id: "seat-2",
                target: {
                  providerInstanceId: instanceId,
                  model: modelSelection.model,
                  options: [],
                },
              },
            ],
          },
        ];
        const live = OrchestratorMcpService.layer.pipe(
          Layer.provide(layerTestSubagentActivity),
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: orchestrator.getThreadRecords,
                dispatch: orchestrator.dispatch,
                hasReceipt: () => Effect.succeed(false),
                assertProviderInstanceEnabled: () => Effect.void,
                getShellSnapshot: () =>
                  Effect.sync(() => ({
                    schemaVersion: 2,
                    snapshotSequence: 0,
                    threads: [
                      {
                        ...parentShell,
                        title: "Delegating parent",
                        activityRunStatus: "running" as const,
                      },
                    ],
                    archivedThreads: archivedBusy
                      ? [
                          {
                            ...parentShell,
                            id: ThreadId.make("thread:archived-shared"),
                            title: "Archived active sibling",
                            activityRunStatus: "running" as const,
                            archivedAt: now,
                          },
                        ]
                      : [],
                  })),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: providers,
                refreshInstance: () => providers,
                refreshWorkspaceSnapshot: () => providers,
              }),
              ProviderAdapterRegistry.layerFromAdapters([adapter, altAdapter]),
              Layer.mock(ProjectService.ProjectService)({
                workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
                getById: () => Effect.succeedSome(workspaceProject),
                snapshot: Effect.succeed({
                  projects: [workspaceProject],
                  updatedAt: workspaceProject.updatedAt,
                }),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                isNonGitProject: () => Effect.succeed(false),
                worktreesDirectory: Effect.succeed("/worktrees"),
              }),
              Layer.mock(GitVcsDriver.GitVcsDriver)({
                resolveCommit: () => Effect.sync(() => ({ commitSha: head })),
                execute: () =>
                  Effect.succeed({
                    exitCode: 0 as never,
                    stdout: "/wave-repository\n",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  }),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              ServerSettings.layerTest({ teamRosters: rosters }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const wrongLength = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "wrong-length",
              roster: "review",
              seatBriefs: ["one"],
            })
            .pipe(Effect.flip);
          assert.include(wrongLength.message, "requires 2 seatBriefs");
          const wrongTaskLength = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "wrong-task-length",
              roster: "council",
              tasks: [{ task: "only one" }],
            })
            .pipe(Effect.flip);
          assert.include(wrongTaskLength.message, "requires 2 tasks");
          const oversized = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "oversized-synthesis",
              tasks: Array.from({ length: 20 }, () => ({ task: "Review" })),
              synthesis: { task: "会".repeat(16_000), startPolicy: "all_settled" },
            })
            .pipe(Effect.flip);
          assert.equal(oversized.code, "invalid_request");
          assert.include(oversized.message, "48,000 UTF-8 bytes");
          const unavailable = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "unavailable",
              tasks: [
                { task: "Review" },
                { task: "Review", title: "Unavailable", target: { model: "absent-model" } },
              ],
            })
            .pipe(Effect.flip);
          assert.equal(unavailable.code, "model_unavailable");
          assert.include(unavailable.message, "Seat 2 (Unavailable)");
          assert.isUndefined(
            yield* sink.waves!.find(parent.threadId, { clientRequestId: "unavailable" }),
          );

          const shared = yield* mcp.delegateWave(scope, {
            clientRequestId: "shared",
            roster: "review",
            brief: "read the diff",
          });
          assert.lengthOf(shared.warnings ?? [], 1);
          assert.include(shared.warnings?.[0], 'Use isolation: "worktree"');
          assert.notInclude(shared.warnings?.[0], "Delegating parent");
          for (const role of ["research", "review"] as const) {
            const result = yield* mcp.delegateWave(scope, {
              clientRequestId: `read-only-${role}`,
              tasks: [
                { task: "Inspect", role },
                { task: "Review", role },
              ],
            });
            assert.isUndefined(result.warnings);
            const targets = yield* Effect.forEach(
              yield* sink.waves!.memberDetails(result.waveId),
              ({ resolved_target_json }) => decodeSeatTarget(resolved_target_json),
            );
            // Requested only; the orchestrator applies it where the target driver opts in.
            assert.deepEqual(
              targets.map(({ workspaceAccess }) => workspaceAccess),
              ["read_only", "read_only"],
            );
          }
          const wide = yield* mcp.delegateWave(scope, {
            clientRequestId: "wide-research",
            tasks: Array.from({ length: 60 }, (_, index) => ({
              task: `Inspect area ${index + 1}`,
              role: "research" as const,
            })),
          });
          assert.equal(wide.memberCount, 60);
          const tooWide = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "too-wide",
              tasks: Array.from({ length: 101 }, () => ({ task: "Inspect" })),
            })
            .pipe(Effect.flip);
          assert.equal(tooWide.code, "invalid_request");
          assert.include(tooWide.message, "1 to 100 expanded seats");
          const eachTooWide = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "each-too-wide",
              wakePolicy: "each",
              tasks: Array.from({ length: 21 }, () => ({ task: "Inspect", role: "research" })),
            })
            .pipe(Effect.flip);
          assert.equal(eachTooWide.code, "invalid_request");
          assert.include(eachTooWide.message, 'wakePolicy "each" allows at most 20 seats');
          assert.isUndefined(
            yield* sink.waves!.find(parent.threadId, { clientRequestId: "each-too-wide" }),
          );
          const eachTwenty = yield* mcp.delegateWave(scope, {
            clientRequestId: "each-twenty",
            wakePolicy: "each",
            tasks: Array.from({ length: 20 }, () => ({ task: "Inspect", role: "research" })),
          });
          assert.equal(eachTwenty.memberCount, 20);
          const heavy = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "heavy-briefs",
              tasks: Array.from({ length: 100 }, (_, index) => ({
                task: `${index} ${"x".repeat(25_000)}`,
              })),
            })
            .pipe(Effect.flip);
          assert.equal(heavy.code, "invalid_request");
          assert.include(heavy.message, "2000000 UTF-8 bytes");
          assert.isUndefined(
            yield* sink.waves!.find(parent.threadId, { clientRequestId: "heavy-briefs" }),
          );
          const mixed = yield* mcp.delegateWave(scope, {
            clientRequestId: "mixed-roles",
            tasks: [
              { task: "Inspect", role: "research" },
              { task: "Edit", role: "implementation" },
            ],
          });
          assert.include(mixed.warnings?.[0], 'Use isolation: "worktree"');
          archivedBusy = true;
          const checkout = yield* mcp.delegateWave(scope, {
            clientRequestId: "one-shared-seat",
            tasks: [{ task: "Review the repository" }],
          });
          assert.lengthOf(checkout.warnings ?? [], 1);
          assert.include(checkout.warnings?.[0], "Archived active sibling");
          assert.notInclude(checkout.warnings?.[0], "Delegating parent");
          const sharedTask = yield* mcp.delegateTask(scope, {
            task: "Review in the current checkout",
            clientRequestId: "shared-single-task",
          });
          assert.deepEqual(sharedTask.warnings, checkout.warnings);
          const individual = yield* mcp.delegateWave(scope, {
            clientRequestId: "individual",
            roster: "review",
            seatBriefs: ["read A", "read B"],
          });
          const sharedMembers = yield* sink.waves!.memberDetails(shared.waveId);
          assert.deepEqual(
            sharedMembers.map((row) => row.resolved_brief),
            ["Reviewer: read the diff", "Reviewer: read the diff"],
          );
          assert.deepEqual(
            sharedMembers.map((row) => row.label),
            ["read the diff", "read the diff"],
          );
          const sharedChild = childId(yield* launch(parent.threadId, shared.waveId, 0));
          const sharedChildRecord = yield* orchestrator.getThreadRecords(sharedChild, ["runs"]);
          assert.equal(sharedChildRecord.thread.title, "read the diff");
          assert.deepEqual(sharedChildRecord.runs[0]?.outputSchema, { type: "object" });
          const badSchema = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "bad-schema",
              roster: "review",
              tasks: [
                { task: "Inspect" },
                { task: "Inspect", outputSchema: { description: "a".repeat(32_000) } },
              ],
            })
            .pipe(Effect.flip);
          assert.equal(badSchema.code, "invalid_request");
          assert.include(badSchema.message, "Seat 2");
          assert.include(badSchema.message, "32000");
          assert.isUndefined(
            yield* sink.waves!.find(parent.threadId, { clientRequestId: "bad-schema" }),
          );
          const unusableSchema = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "unusable-schema",
              roster: "review",
              tasks: [
                { task: "Inspect", target: { environmentId: EnvironmentId.make("other") } },
                { task: "Inspect", outputSchema: { type: "invalid" } },
              ],
            })
            .pipe(Effect.flip);
          assert.equal(unusableSchema.code, "invalid_request");
          assert.include(
            unusableSchema.message,
            "Seat 2: The output schema is not a usable JSON Schema.",
          );
          assert.isUndefined(
            yield* sink.waves!.find(parent.threadId, { clientRequestId: "unusable-schema" }),
          );
          const overridden = yield* mcp.delegateWave(scope, {
            clientRequestId: "override-schema",
            roster: "review",
            tasks: [
              { task: "Inspect", outputSchema: { type: "null" }, executionTimeoutMs: 1_000 },
              { task: "Inspect" },
            ],
          });
          const overrideLaunch = yield* launch(parent.threadId, overridden.waveId, 0);
          const overrideChild = childId(overrideLaunch);
          const timedSeat = overrideLaunch.storedEvents.flatMap(({ event }) =>
            event.type === "subagent.updated" ? [event.payload] : [],
          )[0]!;
          assert.equal(timedSeat.executionTimeoutMs, 1_000);
          const {
            runs: [overrideRun],
            attempts: [overrideAttempt],
          } = yield* orchestrator.getThreadRecords(overrideChild, ["runs", "attempts"]);
          assert.deepEqual(overrideRun?.outputSchema, { type: "null" });

          const projection = yield* ProjectionStore.ProjectionStoreV2;
          const timeouts = yield* projection.taskTimeouts;
          const startedAt = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:roster-timeout:run:${overrideRun!.id}`),
                type: "run.updated",
                threadId: overrideChild,
                occurredAt: startedAt,
                payload: { ...overrideRun!, status: "running", startedAt },
              },
              {
                id: EventId.make(`event:roster-timeout:attempt:${overrideAttempt!.id}`),
                type: "run-attempt.updated",
                threadId: overrideChild,
                occurredAt: startedAt,
                payload: { ...overrideAttempt!, status: "running", startedAt },
              },
              rootTurnRunning(overrideChild, overrideAttempt!, 1, startedAt),
            ],
          });
          yield* orchestrator.startTaskTimeouts;
          yield* TestClock.adjust(999);
          assert.lengthOf(yield* timeouts.deadlines, 1);
          assert.deepEqual(yield* timeouts.claimed, []);
          yield* TestClock.adjust(1);
          const { subagents } = yield* orchestrator.getThreadRecords(
            parent.threadId,
            ["subagents"],
            {
              subagentIds: [timedSeat.id],
            },
          );
          assert.deepInclude(subagents[0], {
            status: "cancelled",
            cancellationReason: "execution_timeout",
          });

          yield* finish(sharedChild);
          const individualMembers = yield* sink.waves!.memberDetails(individual.waveId);
          assert.deepEqual(
            individualMembers.map((row) => row.resolved_brief),
            ["Reviewer: read A", "Reviewer: read B"],
          );
          assert.deepEqual(
            individualMembers.map((row) => row.label),
            ["read A", "read B"],
          );
          const legacyLiteralBrief = yield* mcp.delegateWave(scope, {
            clientRequestId: "legacy-literal-brief",
            roster: "legacy-literal",
            brief: "check workspace",
          });
          const legacyLiteralBriefMembers = yield* sink.waves!.memberDetails(
            legacyLiteralBrief.waveId,
          );
          assert.deepEqual(
            legacyLiteralBriefMembers.map((row) => row.label),
            ["check workspace", null],
          );
          const legacyNoTemplateChild = childId(
            yield* launch(parent.threadId, legacyLiteralBrief.waveId, 1),
          );
          const legacyNoTemplateRecord = yield* orchestrator.getThreadRecords(
            legacyNoTemplateChild,
            [],
          );
          assert.equal(legacyNoTemplateRecord.thread.title, "check workspace");
          yield* finish(legacyNoTemplateChild);
          const legacyLiteralExplicit = yield* mcp.delegateWave(scope, {
            clientRequestId: "legacy-literal-explicit",
            roster: "legacy-literal",
            tasks: [{ task: "Audit OAuth flow" }, { task: "Verify token refresh" }],
          });
          assert.deepEqual(
            (yield* sink.waves!.memberDetails(legacyLiteralExplicit.waveId)).map(
              (row) => row.resolved_brief,
            ),
            ["Audit OAuth flow", "Verify token refresh"],
          );
          const orchestratorDefined = yield* mcp.delegateWave(scope, {
            clientRequestId: "orchestrator-defined",
            roster: "council",
            tasks: [
              {
                title: "Auth audit",
                role: "review",
                isolation: "worktree",
                task: "Check auth invariants",
                target: {
                  options: [{ id: "reasoningEffort", value: "xhigh" }],
                },
              },
              {
                title: "Perf check",
                role: "research",
                task: "Profile startup",
              },
            ],
          });
          const orchestratorMembers = yield* sink.waves!.memberDetails(orchestratorDefined.waveId);
          assert.deepEqual(
            orchestratorMembers.map((row) => row.label),
            ["Auth audit", "Perf check"],
          );
          assert.deepEqual(
            orchestratorMembers.map((row) => row.resolved_brief),
            [
              "Act as the review sub-agent for this task.\n\nCheck auth invariants",
              "Act as the research sub-agent for this task.\n\nProfile startup",
            ],
          );
          const councilFirst = childId(
            yield* launch(parent.threadId, orchestratorDefined.waveId, 0),
          );
          const councilFirstRecord = yield* orchestrator.getThreadRecords(councilFirst, ["runs"]);
          assert.equal(councilFirstRecord.thread.title, "Auth audit");
          assert.equal(councilFirstRecord.thread.modelSelection.instanceId, altInstanceId);
          assert.equal(councilFirstRecord.thread.modelSelection.model, "alt-model");
          assert.deepEqual(councilFirstRecord.thread.modelSelection.options, [
            { id: "reasoningEffort", value: "xhigh" },
            { id: "serviceTier", value: "priority" },
          ]);
          assert.equal(councilFirstRecord.runs[0]?.workspacePreparation?.type, "worktree");
          yield* finish(councilFirst);
          const inheritedProviderWave = yield* mcp.delegateWave(scope, {
            clientRequestId: "inherited-provider-merge",
            roster: "inherited-provider",
            tasks: [
              {
                task: "Keep pinned model when restating effective provider",
                target: { providerInstanceId: instanceId },
              },
              {
                task: "Keep roster option reset when overriding effort",
                target: { options: [{ id: "reasoningEffort", value: "xhigh" }] },
              },
            ],
          });
          const inheritedFirst = childId(
            yield* launch(parent.threadId, inheritedProviderWave.waveId, 0),
          );
          const inheritedFirstRecord = yield* orchestrator.getThreadRecords(inheritedFirst, []);
          assert.equal(inheritedFirstRecord.thread.modelSelection.instanceId, instanceId);
          assert.equal(inheritedFirstRecord.thread.modelSelection.model, "pinned-model");
          assert.deepEqual(inheritedFirstRecord.thread.modelSelection.options, [
            { id: "reasoningEffort", value: "high" },
          ]);
          yield* finish(inheritedFirst);
          const inheritedSecond = childId(
            yield* launch(parent.threadId, inheritedProviderWave.waveId, 1),
          );
          const inheritedSecondRecord = yield* orchestrator.getThreadRecords(inheritedSecond, []);
          assert.equal(inheritedSecondRecord.thread.modelSelection.instanceId, instanceId);
          assert.equal(inheritedSecondRecord.thread.modelSelection.model, modelSelection.model);
          assert.deepEqual(inheritedSecondRecord.thread.modelSelection.options, [
            { id: "reasoningEffort", value: "xhigh" },
          ]);
          yield* finish(inheritedSecond);
          const decodeWaveInput = Schema.decodeUnknownEffect(OrchestratorMcpDelegateWaveInput);
          const reorderedFirst = yield* mcp.delegateWave(
            scope,
            yield* decodeWaveInput({
              clientRequestId: "reordered-options",
              tasks: [
                {
                  task: "Check options",
                  target: { options: { serviceTier: "priority", reasoningEffort: "high" } },
                },
              ],
            }),
          );
          const reorderedRetry = yield* mcp.delegateWave(
            scope,
            yield* decodeWaveInput({
              clientRequestId: "reordered-options",
              tasks: [
                {
                  task: "Check options",
                  target: { options: { reasoningEffort: "high", serviceTier: "priority" } },
                },
              ],
            }),
          );
          assert.equal(reorderedRetry.waveId, reorderedFirst.waveId);
          const pinned = yield* mcp.delegateWave(scope, {
            clientRequestId: "pinned-worktree",
            maxParallel: 1,
            tasks: [
              { task: "Review A", isolation: "worktree" },
              { task: "Review B", isolation: "worktree" },
            ],
          });
          const first = childId(yield* launch(parent.threadId, pinned.waveId, 0));
          head = "b".repeat(40);
          yield* finish(first);
          const second = childId(yield* launch(parent.threadId, pinned.waveId, 1));
          const secondRun = (yield* orchestrator.getThreadRecords(second, ["runs"])).runs[0];
          assert.include(secondRun?.workspacePreparation, {
            type: "worktree",
            baseRef: "main",
            baseCommitSha: admittedCommit,
            startFromOrigin: false,
          });
          const capabilities = yield* mcp.capabilities(scope);
          assert.deepEqual(
            capabilities.rosters?.map(({ id, seatCount, seats }) => ({ id, seatCount, seats })),
            [
              { id: "review", seatCount: 2, seats: [{ count: 2 }] },
              {
                id: "council",
                seatCount: 2,
                seats: [
                  {
                    count: 2,
                    providerInstanceId: altInstanceId,
                    model: "alt-model",
                    options: [
                      { id: "reasoningEffort", value: "high" },
                      { id: "serviceTier", value: "priority" },
                    ],
                  },
                ],
              },
              {
                id: "legacy-literal",
                seatCount: 2,
                seats: [
                  { count: 1 },
                  {
                    count: 1,
                    providerInstanceId: instanceId,
                    model: modelSelection.model,
                    options: [],
                  },
                ],
              },
              {
                id: "inherited-provider",
                seatCount: 2,
                seats: [
                  {
                    count: 1,
                    model: "pinned-model",
                    options: [{ id: "reasoningEffort", value: "high" }],
                  },
                  {
                    count: 1,
                    providerInstanceId: instanceId,
                    model: modelSelection.model,
                    options: [],
                  },
                ],
              },
            ],
          );
          yield* finish(parent.threadId);
          assert.deepEqual(
            yield* mcp.delegateWave(scope, {
              clientRequestId: "shared",
              roster: "review",
              brief: "read the diff",
            }),
            { waveId: shared.waveId, memberCount: shared.memberCount },
          );
        }).pipe(Effect.provide(live));
      }),
  );

  it.effect("pins filtered context once for delayed and synthesis seats", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const first = yield* seed("wave-context-pin");
      const empty = request(first, "empty-context", "all_settled", 1);
      const emptyCommand = {
        ...empty,
        manifest: { ...empty.manifest, forkLatestStable: true as const },
      };
      const { wave: fallback } = yield* orchestrator.dispatch(emptyCommand);
      assert.include(fallback?.warnings?.[0], "task brief only");
      assert.deepEqual((yield* orchestrator.dispatch(emptyCommand)).wave, fallback);

      yield* finish(first.threadId);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:wave-context-pin:requester"),
        messageId: MessageId.make("message:wave-context-pin:requester"),
        threadId: first.threadId,
        createdBy: "user",
        creationSource: "web",
        text: "Active parent prompt",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const parent = (yield* orchestrator.getThreadRecords(first.threadId, ["runs"])).runs.at(-1)!;
      const parentScope = { ...first, runId: parent.id, rootNodeId: parent.rootNodeId! };
      const wave = synthesisRequest(parentScope, "each", "all_settled");
      const worktree = yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:wave-context-pin:worktree"),
        parentThreadId: first.threadId,
        parentRunId: parent.id,
        parentNodeId: parent.rootNodeId!,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
        createdBy: "agent",
        creationSource: "mcp",
        task: "Work on an isolated checkout",
        forkLatestStable: true,
      });
      const created = worktree.storedEvents.find(
        ({ event }) => event.type === "thread.created",
      )?.event;
      if (created?.type !== "thread.created") throw new Error("Expected the worktree child");
      const worktreeChild = created.threadId;
      const prepared = yield* orchestrator.getThreadRecords(worktreeChild, [
        "runs",
        "contextTransfers",
      ]);
      assert.equal(prepared.runs[0]?.status, "preparing");
      const pendingFork = prepared.contextTransfers.find(
        ({ mode }) => mode === "delegated_portable",
      );
      assert.include(pendingFork, { status: "pending", targetRunId: prepared.runs[0]!.id });
      assert.isTrue(
        worktree.storedEvents.some(
          ({ event }) =>
            event.type === "context-transfer.created" && event.payload.id === pendingFork?.id,
        ),
      );
      yield* orchestrator.dispatch({
        type: "prepared-run.release",
        commandId: CommandId.make("command:wave-context-pin:release-worktree"),
        threadId: worktreeChild,
        runId: prepared.runs[0]!.id,
      });
      assert.include(
        (yield* orchestrator.getThreadRecords(worktreeChild, [
          "contextTransfers",
        ])).contextTransfers.find(({ id }) => id === pendingFork?.id),
        {
          status: "pending",
        },
      );
      const { wave: accepted } = yield* orchestrator.dispatch({
        ...wave,
        manifest: { ...wave.manifest, forkLatestStable: true },
      });
      const waveId = accepted!.waveId;
      const primary = childId(yield* launch(first.threadId, waveId, 0));
      const pinned = { threadId: first.threadId, runId: first.runId };
      const primaryRecords = yield* orchestrator.getThreadRecords(primary, [
        "contextTransfers",
        "providerThreads",
      ]);
      assert.deepEqual(primaryRecords.thread.contextForkSource, pinned);
      assert.equal(primaryRecords.thread.lineage.relationshipToParent, "subagent");
      assert.isTrue(isDelegatedAppThread(primaryRecords.thread));
      assert.notExists(primaryRecords.thread.delegatedFrom);
      assert.equal(primaryRecords.thread.forkedFrom?.type, "node");
      assert.isTrue(primaryRecords.providerThreads.every(({ forkedFrom }) => forkedFrom === null));
      assert.sameMembers(
        primaryRecords.contextTransfers.map(({ type }) => type),
        ["subagent_spawn", "fork"],
      );
      const pinnedHistory = yield* store.getDelegatedForkHistory(primaryRecords.thread);
      assert.deepEqual(
        pinnedHistory.items.map(({ runId }) => runId),
        [first.runId],
      );
      // Children with the same pin reuse one sanitized history, although the parent's wave and
      // task events advanced its stream between their reads.
      const worktreeThread = (yield* orchestrator.getThreadRecords(worktreeChild, [])).thread;
      assert.strictEqual(
        (yield* store.getDelegatedForkHistory(worktreeThread)).items,
        pinnedHistory.items,
      );
      // Sibling seats share one rendered handoff body; each names its own thread for recovery.
      const handoffs = yield* ContextHandoffService.ContextHandoffServiceV2.pipe(
        Effect.provide(
          ContextHandoffService.layer.pipe(
            Layer.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
          ),
        ),
      );
      const handoffFor = (seat: string) =>
        Effect.gen(function* () {
          return yield* handoffs.prepareProviderHandoff({
            threadId: ThreadId.make(`thread:wave-seat-${seat}`),
            targetRunId: RunId.make(`run:wave-seat-${seat}`),
            transferId: ContextTransferId.make(`transfer:wave-seat-${seat}`),
            fromProviderThreadIds: [],
            toProviderThreadId: ProviderThreadId.make(`provider-thread:wave-seat-${seat}`),
            fromProviderInstanceId: instanceId,
            toProviderInstanceId: instanceId,
            coveredRunOrdinals: pinnedHistory.coveredRunOrdinals,
            strategy: "full_thread_summary",
            items: pinnedHistory.items,
            createdAt: yield* DateTime.now,
          });
        });
      const [seatA, seatB] = [yield* handoffFor("01"), yield* handoffFor("02")];
      assert.strictEqual(seatA.history?.messages, seatB.history?.messages);
      assert.include(seatA.summaryText, "thread:wave-seat-01");
      assert.notInclude(seatA.summaryText, "thread:wave-seat-02");
      assert.include(seatB.summaryText, "thread:wave-seat-02");
      assert.notInclude(seatB.summaryText, "<hobotnica-handoff-thread>");
      const sink = yield* EventSink.EventSinkV2;
      // A change to an item of a pinned run is read again.
      const pinnedItem = (yield* orchestrator.getThreadRecords(first.threadId, [
        "turnItems",
      ])).turnItems.find((item) => item.runId === first.runId)!;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:wave-context-pin:pinned-item"),
            type: "turn-item.updated",
            threadId: first.threadId,
            runId: first.runId,
            occurredAt: DateTime.add(yield* DateTime.now, { seconds: 1 }),
            payload: {
              ...pinnedItem,
              updatedAt: DateTime.add(yield* DateTime.now, { seconds: 1 }),
            },
          },
        ],
      });
      const refreshed = yield* store.getDelegatedForkHistory(worktreeThread);
      assert.notStrictEqual(refreshed.items, pinnedHistory.items);
      assert.deepEqual(
        refreshed.items.map(({ runId }) => runId),
        [first.runId],
      );
      const stable = (yield* orchestrator.getThreadRecords(first.threadId, ["runs"])).runs[0]!;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:wave-context-pin:rollback"),
            type: "run.updated",
            threadId: first.threadId,
            runId: stable.id,
            occurredAt: now,
            payload: { ...stable, status: "rolled_back", rolledBackAt: now },
          },
        ],
      });
      yield* finish(primary);
      for (const seat of [1, 2]) {
        const child = childId(yield* launch(first.threadId, waveId, seat));
        const records = yield* orchestrator.getThreadRecords(child, ["contextTransfers"]);
        assert.deepEqual(records.thread.contextForkSource, pinned);
        assert.deepEqual(yield* store.getForkSourceRunIds(child), [first.runId]);
        assert.deepEqual((yield* store.getDelegatedForkHistory(records.thread)).items, []);
        assert.include(
          records.contextTransfers.find(({ mode }) => mode === "delegated_portable"),
          {
            status: "pending",
            resolution: null,
          },
        );
        yield* finish(child);
      }
      const settled = yield* orchestrator.getWave(first.threadId, waveId);
      assert.equal(settled?.wave.status, "settled");
      assert.sameMembers(settled?.members.map(({ status }) => status) ?? [], [
        "completed",
        "completed",
        "completed",
      ]);
    }),
  );

  it.effect("gives forks and brief-only tasks their own lineage from a delegated child", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const parent = yield* seed("delegated-child-lineage");
      yield* finish(parent.threadId);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:delegated-child-lineage:request"),
        messageId: MessageId.make("message:delegated-child-lineage:request"),
        threadId: parent.threadId,
        createdBy: "user",
        creationSource: "web",
        text: "Delegate a task",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const { childThreadId: child } = yield* mcp.delegateTask(mcpScope(parent.threadId), {
        clientRequestId: "child-lineage",
        task: "Child conversation",
        contextMode: "fork_latest_stable",
        target: { providerInstanceId: instanceId },
      });
      const childProjection = yield* store.getThreadProjection(child!);
      const childRun = childProjection.runs[0]!;
      assert.equal(childProjection.thread.contextForkSource?.runId, parent.runId);
      const { childThreadId: briefOnly } = yield* mcp.delegateTask(mcpScope(child!), {
        clientRequestId: "brief-only-lineage",
        task: "Brief-only nested task",
        contextMode: "none",
        target: { providerInstanceId: instanceId },
      });
      const briefTimeline = yield* store.getThreadProjection(briefOnly!);
      assert.isUndefined(briefTimeline.thread.contextForkSource);
      assert.deepEqual(
        briefTimeline.visibleTurnItems.map(({ sourceThreadId }) => sourceThreadId),
        [briefOnly],
      );
      yield* finish(briefOnly!);
      yield* finish(child!);
      const ordinaryFork = ThreadId.make("thread:delegated-child-lineage:ordinary-fork");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("command:delegated-child-lineage:ordinary-fork"),
        sourceThreadId: child!,
        targetThreadId: ordinaryFork,
        sourcePoint: { type: "run", runId: childRun.id },
        createdBy: "user",
        creationSource: "web",
      });
      const ordinaryTimeline = yield* store.getThreadProjection(ordinaryFork);
      assert.isUndefined(ordinaryTimeline.thread.contextForkSource);
      assert.isTrue(
        ordinaryTimeline.visibleTurnItems.some(
          ({ item }) =>
            item.type === "user_message" &&
            item.threadId === child &&
            item.runId === childRun.id &&
            item.text.includes("Child conversation"),
        ),
      );
    }),
  );

  it.effect("inspects a wave and settled synthesis siblings without claiming delivery", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("inspect-wave");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const { wave } = yield* orchestrator.dispatch(
        synthesisRequest(parent, "each", "all_settled"),
      );
      const waveId = wave!.waveId;
      const first = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(first);
      const second = childId(yield* launch(parent.threadId, waveId, 1));
      yield* finish(second);
      const synthesis = childId(yield* launch(parent.threadId, waveId, 2));
      const { wave: unrelated } = yield* orchestrator.dispatch(
        request(parent, "unrelated", "each", 1),
      );
      const unrelatedWaveId = unrelated!.waveId;
      const other = childId(yield* launch(parent.threadId, unrelatedWaveId, 0));
      yield* finish(other);
      const lookup = yield* orchestrator.getWave(parent.threadId, waveId);
      const firstId = lookup!.members[0]!.task_id!;
      const secondId = lookup!.members[1]!.task_id!;
      const otherId = (yield* orchestrator.getWave(parent.threadId, unrelatedWaveId))!.members[0]!
        .task_id!;
      const records = orchestrator.getThreadRecords(parent.threadId, ["runs", "subagents"]);
      const before = yield* records;
      const delivery = before.runs.find(({ id }) => id === parent.runId)?.delegatedCompletion
        ?.delivery;
      assert.isDefined(delivery?.waveNotice);
      assert.isFalse(delivery?.waveNotice?.summaryTruncated);
      assert.notInclude(
        delivery?.waveNotice?.text,
        "Use task_status with taskId for full results.",
      );

      const one = yield* mcp.taskStatus(scope, { taskIds: [firstId] });
      const batch = yield* mcp.taskStatus(scope, { taskIds: [secondId, firstId] });
      assert.deepEqual("tasks" in one && one.tasks.map(({ taskId }) => taskId), [firstId]);
      assert.deepEqual("tasks" in batch && batch.tasks.map(({ taskId }) => taskId), [
        secondId,
        firstId,
      ]);
      const waveStatus = yield* mcp.taskStatus(scope, { waveId });
      assert.deepEqual("members" in waveStatus && waveStatus.members.map(({ status }) => status), [
        "completed",
        "completed",
        "running",
      ]);

      const synthesisScope = mcpScope(synthesis);
      assert.equal(
        (yield* mcp.taskStatus(synthesisScope, { taskId: firstId })).status,
        "completed",
      );
      const siblingBatch = yield* mcp.taskStatus(synthesisScope, { taskIds: [secondId, firstId] });
      assert.deepEqual(
        "tasks" in siblingBatch && siblingBatch.tasks.map(({ taskId, status }) => [taskId, status]),
        [
          [secondId, "completed"],
          [firstId, "completed"],
        ],
      );
      const siblings = yield* mcp.taskStatus(synthesisScope, { waveId });
      assert.deepEqual("members" in siblings && siblings.members.map(({ task }) => task?.taskId), [
        firstId,
        secondId,
      ]);
      assert.equal(
        (yield* mcp.taskStatus(synthesisScope, { waveId: unrelatedWaveId }).pipe(Effect.flip)).code,
        "task_not_found",
      );
      assert.equal(
        (yield* mcp.taskStatus(synthesisScope, { taskIds: [firstId, otherId] }).pipe(Effect.flip))
          .code,
        "task_not_found",
      );
      assert.equal(
        (yield* mcp.taskStatus(mcpScope(first), { taskId: secondId }).pipe(Effect.flip)).code,
        "task_not_found",
      );
      assert.deepEqual(yield* records, before);
    }),
  );

  it.effect.each(["active", "queued", "nested synthesis"] as const)(
    "checks all wave stop authority before mutation (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed(`wave-cancel-${scenario}`);
        const command = synthesisRequest(parent, "all_settled", "all_settled");
        const narrow = { interactionMode: "plan", runtimeMode: "approval-required" } as const;
        const { wave } = yield* orchestrator.dispatch(
          scenario === "nested synthesis"
            ? {
                ...command,
                manifest: {
                  ...command.manifest,
                  seats: command.manifest.seats.map((seat) => ({ ...seat, ...narrow })),
                  synthesis: { ...command.manifest.synthesis, ...narrow },
                },
              }
            : command,
        );
        const waveId = wave!.waveId;
        const first = childId(yield* launch(parent.threadId, waveId, 0));
        if (scenario === "nested synthesis") {
          yield* finish(first);
          yield* finish(childId(yield* launch(parent.threadId, waveId, 1)));
          const synthesis = childId(yield* launch(parent.threadId, waveId, 2));
          const { runs } = yield* orchestrator.getThreadRecords(synthesis, ["runs"]);
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("command:wave-cancel-nested-task"),
            createdBy: "agent",
            creationSource: "mcp",
            parentThreadId: synthesis,
            parentRunId: runs[0]!.id,
            parentNodeId: runs[0]!.rootNodeId!,
            modelSelection,
            task: "Nested work",
            ...narrow,
          });
          const { subagents } = yield* orchestrator.getThreadRecords(synthesis, ["subagents"]);
          yield* orchestrator.dispatch({
            type: "thread.interaction-mode.set",
            commandId: CommandId.make("command:wave-cancel-nested-default"),
            threadId: subagents[0]!.childThreadId!,
            interactionMode: "default",
          });
        } else if (scenario === "queued") {
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("command:wave-cancel-narrow-active"),
            threadId: first,
            runtimeMode: "approval-required",
          });
        } else {
          // Launch the remaining primary before narrowing the caller so only active work needs checking.
          yield* finish(first);
          const second = childId(yield* launch(parent.threadId, waveId, 1));
          yield* finish(second);
          yield* launch(parent.threadId, waveId, 2);
        }
        const change =
          scenario === "nested synthesis"
            ? ({ type: "thread.interaction-mode.set", interactionMode: "plan" } as const)
            : ({ type: "thread.runtime-mode.set", runtimeMode: "approval-required" } as const);
        yield* orchestrator.dispatch({
          ...change,
          commandId: CommandId.make(`command:wave-cancel-${scenario}:narrow-parent`),
          threadId: parent.threadId,
        });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(makeMcpLayer(orchestrator)),
        );
        const scope = mcpScope(parent.threadId);
        const read = orchestrator.getWave(parent.threadId, waveId);
        const before = yield* read;
        const denied = yield* mcp.cancelTask(scope, { waveId }).pipe(Effect.flip);
        assert.equal(
          denied.code,
          scenario === "nested synthesis"
            ? "interaction_mode_escalation_denied"
            : "runtime_mode_escalation_denied",
        );
        assert.deepEqual(yield* read, before);
        yield* orchestrator.dispatch({
          ...(scenario === "nested synthesis"
            ? ({ type: "thread.interaction-mode.set", interactionMode: "default" } as const)
            : ({ type: "thread.runtime-mode.set", runtimeMode: "full-access" } as const)),
          commandId: CommandId.make(`command:wave-cancel-${scenario}:restore-parent`),
          threadId: parent.threadId,
        });
        assert.deepEqual(yield* mcp.cancelTask(scope, { waveId }), {
          waveId,
          status: "cancel_requested",
        });
        const after = yield* read;
        assert.equal(after?.wave.status, "stopping");
        if (scenario === "queued")
          assert.deepEqual(
            after?.members.map(({ status }) => status),
            ["running", "cancelled", "skipped"],
          );
      }),
  );

  it.effect.each([
    "preflight remote",
    "settled preflight remote",
    "late remote",
    "settled late remote",
    "settled follow-up",
    "elevated pause",
    "authorized pause",
    "queued turn",
  ] as const)("stops only authorized wave work (%s)", (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const parent = yield* seed(`wave-stop-worker:${scenario}`);
      const modes = { runtimeMode: "approval-required", interactionMode: "default" } as const;
      const settledSeat = scenario.startsWith("settled");
      const command = request(parent, "stop-worker", "each", settledSeat ? 2 : 1);
      const { wave } = yield* orchestrator.dispatch({
        ...command,
        manifest: {
          ...command.manifest,
          seats: command.manifest.seats.map((seat) => ({ ...seat, ...modes })),
        },
      });
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      if (settledSeat) yield* launch(parent.threadId, waveId, 1);
      const {
        runs: [childRun],
      } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const readWave = orchestrator.getWave(parent.threadId, waveId);
      const taskId = (yield* readWave)!.members[0]!.task_id!;
      const settleSeat = Effect.gen(function* () {
        yield* finish(child);
        const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
        const task = subagents.find(({ id }) => id === taskId)!;
        const now = yield* DateTime.now;
        const scope = { threadId: parent.threadId, runId: parent.runId, occurredAt: now };
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make(`event:wave-stop-worker:${scenario}:task-settled`),
              type: "subagent.updated",
              nodeId: taskId,
              payload: { ...task, status: "completed", completedAt: now, updatedAt: now },
            },
            {
              ...scope,
              id: EventId.make(`event:wave-stop-worker:${scenario}:seat-settled`),
              type: "wave.member.settled",
              payload: { waveId, seatIndex: 0, status: "completed" },
            },
          ],
        });
      });
      const addRemote = orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make(`command:wave-stop-worker:${scenario}:remote`),
        parentThreadId: child,
        parentRunId: childRun!.id,
        parentNodeId: childRun!.rootNodeId!,
        task: "Work on a linked environment",
        driver: ProviderDriverKind.make("codex"),
        modelSelection,
        remoteChild: {
          environmentId: EnvironmentId.make("environment:wave-stop-worker"),
          threadId: ThreadId.make("thread:wave-stop-worker:remote"),
          label: "Linked environment",
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`command:wave-stop-worker:${scenario}:narrow-parent`),
        threadId: parent.threadId,
        runtimeMode: modes.runtimeMode,
      });
      const stopId = CommandId.make(`command:wave-stop-worker:${scenario}:stop`);
      const stop = orchestrator
        .dispatch({
          type: "wave.stop",
          commandId: stopId,
          threadId: parent.threadId,
          waveId,
        })
        .pipe(Effect.provideService(DispatchModeLimit, modes));

      let nested: ThreadId | undefined;
      if (scenario === "settled follow-up") {
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("command:wave-stop-worker:nested"),
          createdBy: "agent",
          creationSource: "mcp",
          parentThreadId: child,
          parentRunId: childRun!.id,
          parentNodeId: childRun!.rootNodeId!,
          modelSelection,
          task: "Nested work from the wave seat",
          ...modes,
        });
        const { subagents } = yield* orchestrator.getThreadRecords(child, ["subagents"]);
        nested = subagents[0]!.childThreadId!;
        yield* settleSeat;
        assert.equal((yield* readWave)?.members[0]?.status, "completed");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:wave-stop-worker:follow-up"),
          messageId: MessageId.make("message:wave-stop-worker:follow-up"),
          threadId: child,
          text: "Unrelated follow-up",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
      }

      if (scenario.endsWith("preflight remote")) {
        yield* addRemote;
        if (settledSeat) yield* settleSeat;
        const before = yield* readWave;
        if (settledSeat)
          assert.deepEqual(
            before?.members.map(({ status }) => status),
            ["completed", "running"],
          );
        const denied = yield* stop.pipe(Effect.flip);
        assert.include(userFacingDispatchErrorMessage(denied), "linked environment");
        assert.deepEqual(yield* readWave, before);
        return;
      }
      if (scenario === "elevated pause" || scenario === "authorized pause")
        yield* capRun(child, "Partial report");
      const parentTasks = orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
      const before = yield* parentTasks;
      yield* stop;

      if (scenario.endsWith("late remote")) {
        yield* addRemote;
        if (settledSeat) {
          yield* settleSeat;
          assert.equal((yield* readWave)?.members[0]?.status, "completed");
        }
      }
      if (scenario === "elevated pause") {
        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`command:wave-stop-worker:${scenario}:raise-child`),
          threadId: child,
          runtimeMode: "full-access",
        });
      }
      if (scenario === "queued turn") {
        for (const label of ["delegated", "unrelated"]) {
          const queued = yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:wave-stop-worker:${scenario}:${label}`),
            messageId: MessageId.make(`message:wave-stop-worker:${label}`),
            threadId: child,
            text: label,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "queue_after_active" },
          });
          const recorded = queued.storedEvents.find(({ event }) => event.type === "run.created");
          assert.equal(
            recorded?.event.type === "run.created" && recorded.event.payload.status,
            "queued",
          );
          if (recorded?.event.type === "run.created" && label === "delegated") {
            yield* sink.write({
              events: [
                {
                  ...recorded.event,
                  type: "run.updated",
                  id: EventId.make(`event:wave-stop-worker:${scenario}:bind-queued`),
                  payload: { ...recorded.event.payload, delegatedTaskId: taskId },
                },
              ],
            });
          }
        }
      }
      const effectId = `effect:${stopId}:delegated-tasks.stop`;
      const effect = Option.getOrThrow(yield* outbox.get(effectId));
      const stopRequest = effect.request;
      if (stopRequest.type !== "delegated-tasks.stop")
        return assert.fail("Expected a deferred stop");
      const execute = ThreadManagementService.ThreadManagementService.use((threads) =>
        threads.stopDelegatedTasks({
          threadId: effect.threadId,
          commandId: effect.commandId,
          waveId: stopRequest.waveId,
        }),
      ).pipe(
        Effect.provide(
          ThreadManagementService.layer.pipe(Layer.provide(CommandReceiptStore.layer)),
        ),
        Effect.provideService(DispatchModeLimit, stopRequest.modeLimit),
      );
      if (scenario === "settled follow-up") {
        const childRuns = orchestrator.getThreadRecords(child, ["runs"]);
        const before = (yield* childRuns).runs.at(-1);
        assert.equal(before?.userMessageId, "message:wave-stop-worker:follow-up");
        const nestedRuns = orchestrator.getThreadRecords(nested!, ["runs"]);
        const nestedBefore = (yield* nestedRuns).runs.at(-1);
        yield* execute;
        assert.deepEqual((yield* childRuns).runs.at(-1), before);
        assert.isDefined(nestedBefore);
        assert.equal((yield* nestedRuns).runs.at(-1)?.status, "interrupted");
        return;
      }
      if (scenario === "queued turn" || scenario === "authorized pause") yield* execute;
      else {
        const denied = yield* execute.pipe(Effect.flip);
        if (scenario.endsWith("late remote"))
          assert.include(userFacingDispatchErrorMessage(denied), "linked environment");
        else assert.equal(denied._tag, "OrchestratorThreadAboveModeLimitError");
      }
      if (scenario.endsWith("late remote")) {
        const {
          subagents: [remote],
        } = yield* orchestrator.getThreadRecords(child, ["subagents"]);
        assert.equal(remote?.status, "running");
        assert.isUndefined(remote?.remoteChild?.stopCount);
      } else if (scenario === "elevated pause") {
        const after = yield* parentTasks;
        assert.equal(after.subagents[0]?.workState, "paused");
        assert.equal(after.subagents[0]?.status, before.subagents[0]?.status);
        assert.equal((yield* readWave)?.wave.settled_members, 0);
      } else if (scenario === "authorized pause") {
        assert.equal((yield* parentTasks).subagents[0]?.status, "cancelled");
        assert.equal((yield* readWave)?.members[0]?.status, "cancelled");
      } else {
        const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
        assert.equal(runs.find((run) => run.delegatedTaskId === taskId)?.status, "cancelled");
        const unrelated = runs.find(
          (run) => run.userMessageId === "message:wave-stop-worker:unrelated",
        );
        assert.equal(unrelated?.status, "queued");
        assert.isTrue(unrelated?.queueHeld);
      }
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each([8_000, 8_001])(
    "reports paused summary truncation at %i UTF-16 code units",
    (length) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed(`pause-truncation:${length}`);
        const { wave } = yield* orchestrator.dispatch(request(parent, "excerpt", "each", 1));
        const waveId = wave!.waveId;
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        const output = "a" + "b".repeat(length - 1);
        const source = yield* capRun(child, output);
        const taskId = (yield* orchestrator.getWave(parent.threadId, waveId))!.members[0]!.task_id!;
        const task = yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
          mcp.taskStatus(mcpScope(parent.threadId), { taskId }),
        ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
        const truncated = length > 8_000;
        assert.equal(task.summary, output.slice(-8_000));
        assert.equal(task.summaryTruncated, truncated);
        assert.equal(task.pause?.sourceRunId, source.id);
        const { messages } = yield* orchestrator.getThreadRecords(parent.threadId, ["messages"]);
        const wake = messages.find((message) =>
          message.id.startsWith("message:delegated-task-pause:"),
        );
        assert.include(wake?.text, `"sourceRunId":"${source.id}"`);
        assert.include(wake?.text, `"partialSummaryTruncated":${truncated}`);
        assert.equal(wake?.text.includes("hobotnica_thread_read"), truncated);
      }),
  );

  it.effect("keeps the source of a short summary when a later cap has no output", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("pause-empty-output");
      const { wave } = yield* orchestrator.dispatch(request(parent, "excerpt", "each", 1));
      const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
      const first = yield* capRun(child, "Short partial report");
      const taskId = (yield* orchestrator.getWave(parent.threadId, wave!.waveId))!.members[0]!
        .task_id!;
      yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
        mcp.resumeTask(mcpScope(parent.threadId), {
          taskId,
          expectedSourceRunId: first.id,
          clientRequestId: "resume-short-summary",
        }),
      ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
      const second = yield* capRun(child, "");
      const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
      assert.deepInclude(subagents.find(({ id }) => id === taskId)?.pause, {
        sourceRunId: second.id,
        partialSummary: "Short partial report",
        partialSummaryTruncated: false,
        partialSummarySourceRunId: first.id,
      });
    }),
  );

  it.effect("reports compact live activity on a task and its wave", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const hub = yield* SubagentActivityHub.make().pipe(
        Effect.provide(
          Layer.mock(EventSink.EventSinkV2)({
            latestSequence: () => Effect.succeed(0),
            pausedDelegatedTasks: Effect.succeed([]),
            stream: () => Stream.empty,
          }),
        ),
      );
      const parent = yield* seed("wave-telemetry");
      const { wave } = yield* orchestrator.dispatch(request(parent, "telemetry", "each", 1));
      const waveId = wave!.waveId;
      const launched = yield* launch(parent.threadId, waveId, 0);
      const child = childId(launched);
      for (const { event } of launched.storedEvents) yield* hub.ingestDomainEvent(event);
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const run = runs[0]!;
      const now = yield* DateTime.now;
      const items = [
        { type: "command_execution", input: "echo example" },
        {
          type: "file_change",
          fileName: "first.ts",
          changes: Array.from({ length: 10 }, (_, index) => ({
            path: `file-${index}.ts`,
            operation: "update",
          })),
        },
        {
          type: "file_search",
          pattern: "search expression",
          results: [{ fileName: "file-8.ts" }, { fileName: "first.ts" }],
        },
        ...Array.from({ length: 2 }, (_, group) => ({
          type: "file_search" as const,
          results: Array.from({ length: 4 }, (_, index) => ({
            fileName: `read-${group * 4 + index}.ts`,
          })),
        })),
        ...Array.from({ length: 16 }, (_, index) => ({
          type: "command_execution" as const,
          input: `echo ${index}`,
        })),
      ] as const;
      for (const [index, item] of items.entries()) {
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("session:wave-status"),
          providerInstanceId: instanceId,
          threadId: child,
          event: {
            type: "turn_item.updated",
            driver: ProviderDriverKind.make("codex"),
            turnItem: {
              id: TurnItemId.make(`item:wave-status-tool:${index}`),
              threadId: child,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: index + 1,
              status: "running",
              title: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              ...item,
            },
          },
        });
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
        Effect.provideService(SubagentActivityHub.SubagentActivityHub, hub),
      );
      const scope = mcpScope(parent.threadId);
      const taskId = (yield* orchestrator.getWave(parent.threadId, waveId))!.members[0]!.task_id!;
      const task = yield* mcp.taskStatus(scope, { taskId });
      assert.deepInclude(task.telemetry, {
        phase: "tool_running",
        activeToolName: "command_execution",
        toolCallCount: items.length,
      });
      assert.deepEqual(
        task.telemetry!.workingSet,
        Array.from({ length: 8 }, (_, index) => `read-${7 - index}.ts`),
      );
      const status = yield* mcp.taskStatus(scope, { waveId });
      assert.deepEqual(
        "members" in status && fullTask(status.members[0])?.telemetry,
        task.telemetry,
      );
    }),
  );

  it.effect("admits 100 primary seats and keeps the 101st seat behind the barrier", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("synthesis-capacity");
      const request = synthesisRequest(parent, "all_settled", "all_settled", 100);
      const { wave } = yield* orchestrator.dispatch({
        ...request,
        manifest: { ...request.manifest, maxParallel: 101 },
      });
      assert.equal(wave?.memberCount, 101);
      assert.deepEqual(
        (yield* sink.waves!.members(wave!.waveId)).map(({ status }) => status),
        [...Array.from({ length: 100 }, () => "scheduled"), "waiting"],
      );
      assert.deepEqual((yield* orchestrator.dispatch(request)).wave, wave);
      const oversized = request.manifest.seats.map((seat) => ({
        ...seat,
        brief: "x".repeat(25_000),
      }));
      const rejected = yield* Effect.exit(
        orchestrator.dispatch({
          ...request,
          commandId: CommandId.make("command:synthesis-capacity:oversized"),
          clientRequestId: "oversized",
          fingerprint: "oversized",
          manifest: { ...request.manifest, seats: oversized },
        }),
      );
      assert.isTrue(Exit.isFailure(rejected));
    }),
  );

  it.effect.each([
    { seats: 50, outputBytes: 2_000 },
    { seats: 50, outputBytes: 40_000 },
    { seats: 100, outputBytes: 2_000 },
    { seats: 100, outputBytes: 40_000 },
  ])(
    "pages a $seats-seat wave with $outputBytes-byte outputs, loading only each page",
    ({ seats, outputBytes }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const parent = yield* seed(`wave-pages-${seats}-${outputBytes}`);
        const command = synthesisRequest(parent, "all_settled", "all_settled", seats);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: { ...command.manifest, maxParallel: seats },
        });
        const waveId = wave!.waveId;
        const children: Array<ThreadId> = [];
        for (let seatIndex = 0; seatIndex < seats; seatIndex++) {
          const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
          children.push(child);
          yield* finishWithOutput(child, `seat-${seatIndex}:${"r".repeat(outputBytes)}`);
        }
        const synthesis = childId(yield* launch(parent.threadId, waveId, seats));
        const taskIds = (yield* orchestrator.getWave(parent.threadId, waveId))!.members.map(
          ({ task_id }) => task_id!,
        );
        const reads = yield* Ref.make<
          Array<{
            threadId: ThreadId;
            fields: ReadonlyArray<string>;
            filter: ProjectionStore.ProjectionRecordFilter | undefined;
          }>
        >([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            makeMcpLayer(orchestrator, adapter, (threadId, fields, filter) =>
              Ref.update(reads, (all) => [...all, { threadId, fields, filter }]).pipe(
                Effect.andThen(orchestrator.getThreadRecords(threadId, fields, filter)),
              ),
            ),
          ),
        );
        const pageAll = Effect.fn("WaveTest.pageAll")(function* (caller: ThreadId) {
          const pages: Array<OrchestratorMcpWaveStatusResult> = [];
          let cursor: string | undefined;
          do {
            yield* Ref.set(reads, []);
            const page = yield* mcp.taskStatus(mcpScope(caller), {
              waveId,
              ...(cursor === undefined ? {} : { cursor }),
            });
            assert.isTrue("members" in page);
            if (!("members" in page)) throw new Error("Expected a wave page");
            assert.isAtMost(OrchestratorMcpService.callToolResultBytes(page), 30_000);
            assert.isAtLeast(page.members.length, 1);
            assert.isAtMost(page.members.length, 8);
            // A page reads its own members and, at most, the member that starts the next page.
            const read = [
              ...page.members.map(({ seatIndex }) => seatIndex),
              ...(page.nextCursor == null ? [] : [Number(page.nextCursor.split(".")[0])]),
            ];
            const pageTasks = new Set(read.map((seatIndex) => taskIds[seatIndex]));
            const pageChildren = new Set(
              read.map((seatIndex) => [...children, synthesis][seatIndex]),
            );
            for (const read of yield* Ref.get(reads)) {
              if (read.threadId === parent.threadId && read.fields.includes("subagents")) {
                // The only other parent read is a synthesis seat finding its own task.
                const ids = read.filter?.subagentIds;
                if (ids === undefined) {
                  assert.deepEqual(read.filter?.subagentChildThreadIds, [caller]);
                }
                for (const id of ids ?? []) assert.isTrue(pageTasks.has(id));
              } else if (read.threadId !== caller && read.threadId !== parent.threadId) {
                assert.isTrue(pageChildren.has(read.threadId), `read ${read.threadId}`);
              }
            }
            pages.push(page);
            cursor = page.nextCursor ?? undefined;
          } while (cursor !== undefined);
          return pages;
        });

        const owned = yield* pageAll(parent.threadId);
        const ownedMembers = owned.flatMap(({ members }) => members);
        assert.deepEqual(
          ownedMembers.map(({ seatIndex }) => seatIndex),
          Array.from({ length: seats + 1 }, (_, index) => index),
        );
        assert.deepEqual(owned[0]?.counts, {
          total: seats + 1,
          pending: 1,
          completed: seats,
          failed: 0,
          cancelled: 0,
          interrupted: 0,
          skipped: 0,
        });
        for (const member of ownedMembers.slice(0, seats)) {
          const summary = fullTask(member)?.summary ?? "";
          assert.isTrue(summary.startsWith(`seat-${member.seatIndex}:`));
          assert.isAtMost(Buffer.byteLength(summary, "utf8"), 1_500);
          assert.isAbove(Buffer.byteLength(summary, "utf8"), 1_400);
          assert.isTrue(member.task?.summaryTruncated);
        }
        assert.include(owned[0]?.next, "task_status({ taskId })");
        assert.include(owned[0]?.next, "cursor: nextCursor");
        assert.notInclude(owned.at(-1)?.next ?? "", "cursor: nextCursor");
        assert.isNull(owned.at(-1)?.nextCursor);
        const full = yield* mcp.taskStatus(mcpScope(parent.threadId), {
          taskId: taskIds[0]!,
        });
        assert.isAbove(Buffer.byteLength(full.summary ?? "", "utf8"), 1_500);

        const siblings = yield* pageAll(synthesis);
        assert.deepEqual(
          siblings.flatMap(({ members }) => members.map(({ task }) => task?.taskId)),
          taskIds.slice(0, seats),
        );
        assert.equal(siblings[0]?.counts?.total, seats);

        const otherCursor = `10.${owned[0]!.nextCursor!.split(".")[1] === "00000000" ? "11111111" : "00000000"}`;
        const synthesisCursor = `${seats}.${owned[0]!.nextCursor!.split(".")[1]}`;
        const synthesisPage = yield* mcp.taskStatus(mcpScope(parent.threadId), {
          waveId,
          cursor: synthesisCursor,
        });
        assert.deepEqual(
          "members" in synthesisPage && synthesisPage.members.map(({ seatIndex }) => seatIndex),
          [seats],
        );
        const ownSeat = yield* mcp
          .taskStatus(mcpScope(synthesis), { waveId, cursor: synthesisCursor })
          .pipe(Effect.flip);
        assert.equal(ownSeat.code, "invalid_request");
        const { wave: other } = yield* orchestrator.dispatch(
          request(parent, "other-pages", "all_settled", 1),
        );
        for (const [selection, message] of [
          [{ waveId, cursor: "not-a-cursor" }, "does not belong"],
          [{ waveId, cursor: otherCursor }, "does not belong"],
          [{ waveId: other!.waveId, cursor: owned[0]!.nextCursor! }, "does not belong"],
          [{ taskId: taskIds[0]!, cursor: owned[0]!.nextCursor! }, "only with waveId"],
          [{ taskIds: [taskIds[0]!], cursor: owned[0]!.nextCursor! }, "only with waveId"],
        ] as const) {
          const error = yield* mcp
            .taskStatus(mcpScope(parent.threadId), selection)
            .pipe(Effect.flip);
          assert.equal(error.code, "invalid_request");
          assert.include(error.message, message);
        }

        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`command:wave-pages-${seats}-${outputBytes}:delete`),
          threadId: children[0]!,
        });
        yield* maintenance.purgeDeletedThread(children[0]!);
        const afterDelete = yield* pageAll(parent.threadId);
        assert.deepEqual(
          afterDelete.flatMap(({ members }) => members.map(({ seatIndex }) => seatIndex)),
          Array.from({ length: seats }, (_, index) => index + 1),
        );
        assert.equal(afterDelete[0]?.counts?.total, seats);
        assert.equal(afterDelete[0]?.counts?.completed, seats - 1);
        assert.isTrue(fullTask(afterDelete[0]?.members[0])?.summary?.startsWith("seat-1:"));
        // A cursor issued before the deletion still resumes where it pointed.
        const resumed = yield* mcp.taskStatus(mcpScope(parent.threadId), {
          waveId,
          cursor: owned[1]!.nextCursor!,
        });
        assert.deepEqual(
          "members" in resumed && resumed.members[0]?.seatIndex,
          owned[2]?.members[0]?.seatIndex,
        );
        assert.equal("counts" in resumed && resumed.counts?.total, seats);

        const { messages } = yield* orchestrator.getThreadRecords(synthesis, ["messages"]);
        const brief = messages.find(({ role }) => role === "user")?.text ?? "";
        assert.isAtMost(Buffer.byteLength(brief, "utf8"), 48_000);
        const outcomes = JSON.parse(
          brief.slice(brief.indexOf("[\n"), brief.lastIndexOf("\n]") + 2),
        ) as Array<{ seatIndex: number; taskId: string; summary?: string }>;
        assert.deepEqual(
          outcomes.map(({ seatIndex, taskId }) => [seatIndex, taskId]),
          taskIds.slice(0, seats).map((taskId, seatIndex) => [seatIndex, taskId]),
        );
        const pageNote = `task_status({ waveId: ${JSON.stringify(waveId)}, cursor })`;
        if (seats === 50) {
          // Every seat gets an even share instead of the first seats taking the whole budget.
          const sizes = outcomes.map(({ summary }) => Buffer.byteLength(summary ?? "", "utf8"));
          assert.isAbove(Math.min(...sizes), 256);
          assert.isAtMost(Math.max(...sizes) - Math.min(...sizes), 8);
          assert.isTrue(
            outcomes.every(({ seatIndex, summary }) => summary?.startsWith(`seat-${seatIndex}:`)),
          );
        } else {
          assert.isTrue(outcomes.every(({ summary }) => summary === undefined));
        }
        assert.isTrue(brief.endsWith(`${pageNote}; omit cursor for the first page.`));

        yield* finish(synthesis);
        const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        const cohort = runs.find(({ id }) => id === parent.runId)?.delegatedCompletion;
        const notice = [cohort?.delivery?.waveNotice, ...(cohort?.pendingWaveNotices ?? [])].find(
          (candidate) => candidate?.id === `${waveId}:final`,
        );
        assert.isDefined(notice);
        assert.isTrue(notice?.summaryTruncated);
        assert.isAtMost(Buffer.byteLength(notice?.text ?? "", "utf8"), 16_000);
        const [heading, counts, ...seatLines] = (notice?.text ?? "").split("\n");
        assert.include(heading, "Page full outcomes with task_status({ waveId, cursor }).");
        assert.deepEqual(JSON.parse(counts!), {
          waveId,
          counts: { total: seats + 1, completed: seats + 1 },
        });
        assert.deepEqual(
          seatLines.map((line) => JSON.parse(line)),
          taskIds.map((taskId, seatIndex) => ({ seatIndex, taskId, status: "completed" })),
        );
      }),
  );

  it.effect("keeps a member with an oversized result or label inside its page budget", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-page-oversized");
      const command = request(parent, "oversized-member", "all_settled", 12);
      const { wave } = yield* orchestrator.dispatch({
        ...command,
        manifest: {
          ...command.manifest,
          seats: command.manifest.seats.map((seat, index) => ({
            ...seat,
            ...(index === 1 ? { label: "界".repeat(20_000) } : {}),
            outputSchema: { type: "object" },
          })),
        },
      });
      const waveId = wave!.waveId;
      const structured = { findings: "f".repeat(12_000) };
      for (let seatIndex = 0; seatIndex < 12; seatIndex++) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
        yield* orchestrator.dispatch({
          type: "run.output.submit",
          commandId: CommandId.make(`command:wave-page-oversized:${seatIndex}`),
          threadId: child,
          runId: runs[0]!.id,
          value: seatIndex === 0 ? structured : { findings: "none" },
        });
        yield* finishWithOutput(
          child,
          seatIndex === 3 ? "🙂".repeat(5_000) : `seat-${seatIndex}:${"s".repeat(29_000)}`,
        );
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const members = yield* pageWave(mcp, scope, waveId);
      assert.deepEqual(
        members.map(({ seatIndex }) => seatIndex),
        Array.from({ length: 12 }, (_, index) => index),
      );
      const [first, second, third, emoji] = members;
      assert.isUndefined(fullTask(first)?.structuredResult);
      assert.isTrue(first?.task?.summaryTruncated);
      assert.isTrue(fullTask(first)?.summary?.startsWith("seat-0:"));
      assert.isAtMost(Buffer.byteLength(second?.label ?? "", "utf8"), 96);
      assert.isTrue(second?.task?.summaryTruncated);
      assert.deepInclude(fullTask(third)?.structuredResult, {
        status: "accepted",
        value: { findings: "none" },
      });
      const excerpt = fullTask(emoji)?.summary ?? "";
      assert.isTrue(excerpt.isWellFormed());
      assert.isTrue(excerpt.endsWith("🙂..."));
      assert.isAtMost(Buffer.byteLength(excerpt, "utf8"), 1_500);
      const full = yield* mcp.taskStatus(scope, { taskId: first!.task!.taskId });
      assert.deepInclude(full.structuredResult, { status: "accepted", value: structured });
    }),
  );

  it.effect("keeps every member's task handle when a long request ID fills the page", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-page-long-ids");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "界".repeat(256), "all_settled", 3),
      );
      const waveId = wave!.waveId;
      for (let seatIndex = 0; seatIndex < 3; seatIndex++) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        yield* finishWithOutput(child, `seat-${seatIndex}:${"界".repeat(10_000)}`);
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const taskIds = (yield* orchestrator.getWave(parent.threadId, waveId))!.members.map(
        ({ task_id }) => task_id!,
      );
      assert.isAbove(Buffer.byteLength(taskIds[0]!, "utf8"), 2_000);
      const members = yield* pageWave(mcp, mcpScope(parent.threadId), waveId);
      assert.deepEqual(
        members.map(({ task }) => task?.taskId),
        taskIds,
      );
      assert.isTrue(members.every(({ task }) => task?.summaryTruncated === true));

      // The wire result carries the page twice: as structuredContent and as JSON text.
      const server = yield* McpServer.McpServer.pipe(
        Effect.provide(
          McpHttpServer.toolkitRegistration(OrchestratorToolkit, OrchestratorHandlers.layer).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(makeMcpLayer(orchestrator)),
            Layer.provide(Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({})),
            Layer.provide(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: orchestrator.getThreadRecords,
                getThreadShell: orchestrator.getThreadShell,
                getWave: orchestrator.getWave,
              }),
            ),
          ),
        ),
      );
      let cursor: string | undefined;
      let seen = 0;
      do {
        const result = yield* server
          .callTool({
            name: "task_status",
            arguments: { waveId, ...(cursor === undefined ? {} : { cursor }) },
          })
          .pipe(
            Effect.provideService(McpInvocationContext, mcpScope(parent.threadId)),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
        assert.isFalse(result.isError);
        assert.isAtMost(Buffer.byteLength(JSON.stringify(result), "utf8"), 30_000);
        const page = result.structuredContent as OrchestratorMcpWaveStatusResult;
        const [text] = result.content;
        assert.deepEqual(text?.type === "text" ? JSON.parse(text.text) : undefined, page);
        seen += page.members.length;
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      assert.equal(seen, 3);
    }),
  );

  it.effect("ends with an empty page when every seat left behind a cursor is purged", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const parent = yield* seed("wave-page-purged-tail");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "purged-tail", "all_settled", 9),
      );
      const waveId = wave!.waveId;
      const children: Array<ThreadId> = [];
      for (let seatIndex = 0; seatIndex < 9; seatIndex++) {
        children.push(childId(yield* launch(parent.threadId, waveId, seatIndex)));
        yield* finishWithOutput(children[seatIndex]!, `seat-${seatIndex}`);
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const first = yield* mcp.taskStatus(mcpScope(parent.threadId), { waveId });
      assert.isTrue("members" in first && first.members.length === 8);
      const cursor = "nextCursor" in first ? first.nextCursor : null;
      assert.isString(cursor);

      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:wave-page-purged-tail:delete"),
        threadId: children[8]!,
      });
      yield* maintenance.purgeDeletedThread(children[8]!);
      const tail = yield* mcp.taskStatus(mcpScope(parent.threadId), {
        waveId,
        cursor: cursor!,
      });
      assert.deepInclude(tail, { members: [], nextCursor: null });
      assert.isFalse("next" in tail);
      assert.deepEqual("counts" in tail ? tail.counts : undefined, {
        total: 8,
        pending: 0,
        completed: 8,
        failed: 0,
        cancelled: 0,
        interrupted: 0,
        skipped: 0,
      });
    }),
  );

  it.effect("stays within the page cap when nested request IDs outgrow a task handle", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-page-nested-ids");
      let nested = "界".repeat(256);
      for (let depth = 0; depth < 4; depth++) nested = encodeURIComponent(nested);
      const { wave } = yield* orchestrator.dispatch(request(parent, nested, "all_settled", 2));
      const waveId = wave!.waveId;
      for (let seatIndex = 0; seatIndex < 2; seatIndex++) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        yield* finishWithOutput(child, `seat-${seatIndex}`);
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const [taskId] = (yield* orchestrator.getWave(parent.threadId, waveId))!.members.map(
        ({ task_id }) => task_id!,
      );
      const handle = { taskId, status: "completed", summaryTruncated: true };
      assert.isAbove(
        OrchestratorMcpService.callToolResultBytes({ waveId, members: [{ task: handle }] }),
        30_000,
      );
      const members = yield* pageWave(mcp, mcpScope(parent.threadId), waveId);
      assert.deepEqual(
        members.map(({ seatIndex, status, task }) => [seatIndex, status, task]),
        [
          [0, "completed", null],
          [1, "completed", null],
        ],
      );
      const first = yield* mcp.taskStatus(mcpScope(parent.threadId), { waveId });
      assert.include("next" in first ? first.next : "", "Seat 0 has a task ID too long");
    }),
  );

  it.effect(
    "returns at once when a delegate waits on a same-instance child queued behind its own slot",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [nestedInstanceId]: { driver: nestedAdapter.driver, enabled: true },
          },
        });
        const parent = yield* seed("nested-wait");
        const command = request(parent, "nested-wait", "all_settled", 5);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: command.manifest.seats.map((seat) => ({
              ...seat,
              modelSelection: { instanceId: nestedInstanceId, model: "gpt-5.4" },
            })),
          },
        });
        const children: Array<ThreadId> = [];
        for (let seatIndex = 0; seatIndex < 5; seatIndex++) {
          children.push(childId(yield* launch(parent.threadId, wave!.waveId, seatIndex)));
        }
        while (Option.isSome(yield* outbox.claimNext({ workerId: "nested-wait" }))) {
          // Admit what the instance allows, as the effect worker would.
        }
        const scope = {
          ...mcpScope(children[0]!),
          thread: { ...mcpScope(children[0]!).thread, providerInstanceId: nestedInstanceId },
        };
        // Waiting here would hold the delegate's slot while its child waits for one.
        const result = yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* mcp.delegateTask(scope, {
            task: "Check the nested edge case",
            mode: "wait",
            target: { providerInstanceId: nestedInstanceId },
          });
        }).pipe(Effect.provide(makeMcpLayer(orchestrator, nestedAdapter)));
        assert.isFalse(isTerminalDelegatedTaskStatus(result.status));
        const nested = yield* orchestrator.getThreadRecords(result.childThreadId!, ["runs"]);
        assert.isTrue(yield* outbox.awaitsDelegatedAdmission(nested.runs[0]!.id));
      }),
  );

  it.effect(
    "binds read-only access only where the target opts in and clears it when a person replies",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [readOnlyInstanceId]: { driver: readOnlyAdapter.driver, enabled: true },
          },
        });
        const parent = yield* seed("read-only");
        const command = request(parent, "read-only", "all_settled", 2);
        const [writable, readable] = command.manifest.seats;
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: [
              { ...writable!, workspaceAccess: "read_only" as const },
              {
                ...readable!,
                workspaceAccess: "read_only" as const,
                modelSelection: { instanceId: readOnlyInstanceId, model: "gpt-5.4" },
              },
            ],
          },
        });
        const codexChild = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const pooledChild = childId(yield* launch(parent.threadId, wave!.waveId, 1));
        const codex = (yield* orchestrator.getThreadRecords(codexChild, [])).thread;
        const pooled = (yield* orchestrator.getThreadRecords(pooledChild, [])).thread;
        // A driver that has not opted in, such as Codex review seats, stays writable.
        assert.isUndefined(codex.workspaceAccess);
        assert.equal(codex.delegatedAdmissionLimit, DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS);
        assert.equal(pooled.workspaceAccess, "read_only");
        assert.equal(pooled.delegatedAdmissionLimit, 128);
        const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
        assert.deepEqual(
          subagents.map(({ childThreadId, workspaceAccess }) => [childThreadId, workspaceAccess]),
          [
            [codexChild, undefined],
            [pooledChild, "read_only"],
          ],
        );

        const pooledRun = (yield* orchestrator.getThreadRecords(pooledChild, ["runs"])).runs[0]!;
        assert.equal(pooledRun.workspaceAccess, "read_only");
        assert.equal(pooledRun.delegatedAdmissionLimit, 128);
        const codexRun = (yield* orchestrator.getThreadRecords(codexChild, ["runs"])).runs[0]!;
        assert.isUndefined(codexRun.workspaceAccess);

        // A read-only delegate's own Codex child is decided afresh, so it stays writable.
        const grandchild = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("command:read-only:grandchild"),
          parentThreadId: pooledChild,
          parentRunId: pooledRun.id,
          parentNodeId: pooledRun.rootNodeId!,
          task: "Fix what the review found",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceAccess: "read_only",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const grandchildId = grandchild.storedEvents.find(
          ({ event }) => event.type === "thread.created",
        )!.event.threadId;
        const grandchildRecords = yield* orchestrator.getThreadRecords(grandchildId, ["runs"]);
        assert.isUndefined(grandchildRecords.thread.workspaceAccess);
        assert.isUndefined(grandchildRecords.runs[0]!.workspaceAccess);
        assert.equal(
          grandchildRecords.thread.delegatedAdmissionLimit,
          DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS,
        );

        // An agent follow-up queued on the read-only delegate, then moved to Codex:
        // the follow-up starts on Codex, so it is writable and takes Codex's admission limit.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:read-only:follow-up"),
          messageId: MessageId.make("message:read-only:follow-up"),
          threadId: pooledChild,
          createdBy: "agent",
          creationSource: "mcp",
          text: "Also review the migration",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const queued = (yield* orchestrator.getThreadRecords(pooledChild, ["runs"])).runs[1]!;
        assert.deepInclude(queued, { status: "queued", workspaceAccess: "read_only" });
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("command:read-only:switch"),
          threadId: pooledChild,
          runId: queued.id,
          text: "Also review the migration",
          modelSelection,
        });
        const sink = yield* EventSink.EventSinkV2;
        const finishedAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:read-only:first-finished"),
              type: "run.updated",
              threadId: pooledChild,
              runId: pooledRun.id,
              occurredAt: finishedAt,
              payload: { ...pooledRun, status: "completed", completedAt: finishedAt },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRun(pooledChild);
        const switched = (yield* orchestrator.getThreadRecords(pooledChild, ["runs"])).runs[1]!;
        assert.equal(switched.status, "starting");
        assert.equal(switched.providerInstanceId, instanceId);
        assert.isUndefined(switched.workspaceAccess);
        assert.equal(switched.delegatedAdmissionLimit, DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS);

        yield* finish(pooledChild);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:read-only:takeover"),
          messageId: MessageId.make("message:read-only:takeover"),
          threadId: pooledChild,
          createdBy: "user",
          creationSource: "web",
          text: "Now fix it yourself",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const released = yield* orchestrator.getThreadRecords(pooledChild, ["runs"]);
        assert.isUndefined(released.thread.workspaceAccess);
        assert.isUndefined(released.thread.delegatedAdmissionLimit);
        // The person's turn is writable and ungated; the delegated run keeps what it ran with.
        const delegatedRun = released.runs[0];
        const personRun = released.runs.at(-1);
        assert.equal(delegatedRun!.workspaceAccess, "read_only");
        assert.isUndefined(personRun!.workspaceAccess);
        assert.isUndefined(personRun!.delegatedAdmissionLimit);
      }),
  );

  it.effect(
    "holds launched seat starts beyond the instance limit without arming their timeouts",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [admissionInstanceId]: { driver: admissionAdapter.driver, enabled: true },
          },
        });
        const limit = admissionAdapter.maxConcurrentDelegatedSessions!;
        const parent = yield* seed("admission");
        const command = request(parent, "admission", "all_settled", 60);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: command.manifest.seats.map((seat) => ({
              ...seat,
              modelSelection: { instanceId: admissionInstanceId, model: "gpt-5.4" },
              executionTimeoutMs: 600_000,
            })),
          },
        });
        assert.equal(wave?.memberCount, 60);
        const children: Array<ThreadId> = [];
        for (let seatIndex = 0; seatIndex < 60; seatIndex++) {
          children.push(childId(yield* launch(parent.threadId, wave!.waveId, seatIndex)));
        }
        const { thread } = yield* orchestrator.getThreadRecords(children[0]!, []);
        assert.equal(thread.delegatedAdmissionLimit, limit);
        // Claiming everything claimable stands in for the effect worker; nothing waits in a slot.
        const claimStarts = Effect.gen(function* () {
          const started: Array<ThreadId> = [];
          while (true) {
            const next = yield* outbox.claimNext({ workerId: "admission-test" });
            if (Option.isNone(next)) return started;
            if (
              next.value.request.type === "provider-turn.start" &&
              children.includes(next.value.threadId)
            )
              started.push(next.value.threadId);
          }
        });
        assert.deepEqual(yield* claimStarts, children.slice(0, limit));

        yield* TestClock.adjust("2 hours");
        const timeouts = yield* sql<{ readonly remaining_ms: number; readonly timeout_at: null }>`
          SELECT remaining_ms, timeout_at FROM orchestration_v2_projection_task_timeouts
          WHERE child_thread_id IN ${sql.in(children.slice(limit))}
        `;
        assert.lengthOf(timeouts, 60 - limit);
        for (const row of timeouts)
          assert.deepEqual(row, { remaining_ms: 600_000, timeout_at: null });

        // A person replying to the next queued seat does not let its delegated start skip ahead.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:admission:takeover"),
          messageId: MessageId.make("message:admission:takeover"),
          threadId: children[limit]!,
          createdBy: "user",
          creationSource: "web",
          text: "Also check the edge cases",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const takenOver = yield* orchestrator.getThreadRecords(children[limit]!, ["runs"]);
        assert.isUndefined(takenOver.thread.delegatedAdmissionLimit);
        assert.equal(takenOver.runs[0]!.delegatedAdmissionLimit, limit);
        assert.deepEqual(yield* claimStarts, []);

        yield* finish(children[3]!);
        assert.deepEqual(yield* claimStarts, [children[limit]]);
        yield* finish(children[0]!, "failed");
        yield* finish(children[1]!, "cancelled");
        assert.deepEqual(yield* claimStarts, [children[limit + 1], children[limit + 2]]);
      }),
  );

  it.effect.each([false, true])(
    "stops the wave before synthesis launches (already scheduled: %s)",
    (scheduled) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const parent = yield* seed(`wave-stop-${scheduled}`);
        const { wave } = yield* orchestrator.dispatch(
          synthesisRequest(parent, scheduled ? "each" : "all_settled", "all_settled", 1),
        );
        const waveId = wave!.waveId;
        const primary = childId(yield* launch(parent.threadId, waveId, 0));
        if (scheduled) {
          yield* finish(primary);
          const before = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
          assert.isDefined(
            before.runs.find(({ id }) => id === parent.runId)?.delegatedCompletion?.delivery
              ?.waveNotice,
          );
        }
        const stop = CommandId.make(`command:stop-wave:${scheduled}`);
        yield* orchestrator.dispatch({
          type: "wave.stop",
          commandId: stop,
          threadId: parent.threadId,
          waveId,
        });
        assert.deepEqual(
          Option.getOrThrow(yield* outbox.get(`effect:${stop}:delegated-tasks.stop`)).request,
          { type: "delegated-tasks.stop", waveId },
        );
        if (!scheduled) yield* finish(primary, "cancelled");
        assert.isEmpty((yield* launch(parent.threadId, waveId, 1)).storedEvents);
        const rows = yield* sink.waves!.memberDetails(waveId);
        assert.equal(rows[1]?.status, "skipped");
        assert.isNull(rows[1]!.task_id);
        const stopped = yield* sink.waves!.find(parent.threadId, { waveId });
        assert.equal(stopped?.synthesis_skip_reason, "parent_stopped");
        assert.equal(stopped?.status, "settled");
        const run = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        const cohort = run.runs.find(({ id }) => id === parent.runId)?.delegatedCompletion;
        assert.isUndefined(cohort?.delivery?.waveNotice);
        assert.isEmpty(cohort?.pendingWaveNotices ?? []);
      }),
  );

  it.effect("rejects a UTF-8 synthesis brief that leaves no room for primary outcomes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("oversized-synthesis");
      const command = synthesisRequest(parent, "all_settled", "all_settled", 20);
      const error = yield* orchestrator
        .dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            synthesis: { ...command.manifest.synthesis, brief: "会".repeat(16_000) },
          },
        })
        .pipe(Effect.flip);
      assert.include(userFacingDispatchErrorMessage(error), "48,000 UTF-8 bytes");
    }),
  );

  it.effect.each([
    { wakePolicy: "all_settled", startPolicy: "all_succeeded", outcome: "completed" },
    { wakePolicy: "first_failure_or_all", startPolicy: "all_settled", outcome: "failed" },
    { wakePolicy: "each", startPolicy: "all_succeeded", outcome: "cancelled" },
    { wakePolicy: "each", startPolicy: "all_succeeded", outcome: "rolled_back" },
    { wakePolicy: "each", startPolicy: "all_settled", outcome: "failed" },
  ] as const)("settles serial synthesis with $wakePolicy, $startPolicy and $outcome", (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const parent = yield* seed(
        `synthesis-${scenario.wakePolicy}-${scenario.outcome}-${scenario.startPolicy}`,
      );
      const request = synthesisRequest(parent, scenario.wakePolicy, scenario.startPolicy);
      const command = {
        ...request,
        manifest: {
          ...request.manifest,
          synthesis: { ...request.manifest.synthesis, brief: "合".repeat(10_000) },
        },
      };
      const { wave } = yield* orchestrator.dispatch({
        ...command,
        manifest: {
          ...command.manifest,
          seats: command.manifest.seats.map((seat) => ({
            ...seat,
            outputSchema: { type: "object" },
          })),
        },
      });
      const waveId = wave!.waveId;
      assert.equal(wave?.memberCount, 3);
      assert.deepEqual((yield* orchestrator.dispatch(command)).wave, wave);
      const members = sink.waves!.memberDetails(waveId);
      const getStatus = () => Effect.map(members, (rows) => rows.map(({ status }) => status));
      const snapshot = () =>
        Effect.map(
          orchestrator.getThreadSnapshot(parent.threadId),
          (snapshot) => snapshot.projection.waveSynthesis?.[waveId],
        );
      const getParentRun = orchestrator
        .getThreadRecords(parent.threadId, ["runs"])
        .pipe(Effect.map(({ runs }) => runs.find(({ id }) => id === parent.runId)!));
      const synthEffect = outbox.get(`effect:${waveId}:seat:2`);
      assert.deepEqual(yield* getStatus(), ["scheduled", "queued", "waiting"]);
      assert.deepInclude(yield* snapshot(), {
        status: "waiting",
        parentRunId: parent.runId,
        seatIndex: 2,
      });
      assert.isTrue(Option.isNone(yield* synthEffect));
      const first = childId(yield* launch(parent.threadId, waveId, 0));
      const accepted = { summary: "Primary finding" };
      if (scenario.outcome === "completed") {
        const { runs } = yield* orchestrator.getThreadRecords(first, ["runs"]);
        yield* orchestrator.dispatch({
          type: "run.output.submit",
          commandId: CommandId.make("command:synthesis-primary-output"),
          threadId: first,
          runId: runs[0]!.id,
          value: accepted,
        });
      }
      yield* finish(first, scenario.outcome);
      const outcome = scenario.outcome === "rolled_back" ? "interrupted" : scenario.outcome;
      assert.deepEqual(yield* getStatus(), [outcome, "scheduled", "waiting"]);
      assert.isEmpty((yield* launch(parent.threadId, waveId, 2)).storedEvents);
      assert.isTrue(Option.isNone(yield* synthEffect));
      const second = childId(yield* launch(parent.threadId, waveId, 1));
      yield* finish(second);
      const skipped = scenario.startPolicy === "all_succeeded" && outcome !== "completed";
      if (skipped) {
        assert.deepInclude(yield* snapshot(), {
          status: "skipped",
          reason: "primary_unsuccessful",
        });
        assert.isTrue(Option.isNone(yield* synthEffect));
      } else {
        assert.equal((yield* snapshot())?.status, "scheduled");
        assert.deepEqual(Option.getOrThrow(yield* synthEffect).request, {
          type: "wave.member.launch",
          waveId,
          seatIndex: 2,
        });
        assert.notInclude(
          (yield* getParentRun).delegatedCompletion?.pendingWaveNotices?.map(({ id }) => id) ?? [],
          `${waveId}:final`,
        );
        const synthesis = childId(yield* launch(parent.threadId, waveId, 2));
        assert.isTrue((yield* launch(parent.threadId, waveId, 2)).replayed);
        assert.equal((yield* snapshot())?.status, "running");
        const { runs, messages } = yield* orchestrator.getThreadRecords(synthesis, [
          "runs",
          "messages",
        ]);
        assert.deepEqual(runs[0]?.outputSchema, command.manifest.synthesis.outputSchema);
        const text = messages.find(({ role }) => role === "user")?.text ?? "";
        assert.isTrue(text.startsWith(command.manifest.synthesis.brief));
        assert.isAbove(Buffer.byteLength(text, "utf8"), 16_000);
        assert.isAtMost(Buffer.byteLength(text, "utf8"), 48_000);
        const details = JSON.parse(text.slice(text.indexOf("[\n"))) as Array<{
          seatIndex: number;
          status: string;
          link: string;
          structuredResult: { status: string; value?: unknown };
        }>;
        assert.deepEqual(
          details.map(({ seatIndex, status }) => [seatIndex, status]),
          [
            [0, outcome],
            [1, "completed"],
          ],
        );
        assert.include(details[0]?.link, first);
        assert.include(details[1]?.link, second);
        assert.equal(details[1]?.structuredResult.status, "missing");
        if (outcome === "completed") {
          assert.deepInclude(details[0]?.structuredResult, { status: "accepted", value: accepted });
        }
        yield* finish(synthesis);
        assert.equal((yield* snapshot())?.status, "completed");
      }
      const durable = yield* sink.waves!.find(parent.threadId, { waveId });
      assert.deepInclude(durable, {
        status: "settled",
        settled_members: 3,
        failed_members: Number(outcome !== "completed"),
      });
      const expected =
        scenario.wakePolicy === "each"
          ? [0, 1, 2]
          : scenario.wakePolicy === "first_failure_or_all"
            ? [0, "final"]
            : ["final"];
      const cohort = (yield* getParentRun).delegatedCompletion;
      assert.deepEqual(
        [cohort?.delivery?.waveNotice, ...(cohort?.pendingWaveNotices ?? [])].map(
          (notice) => notice?.id,
        ),
        expected.map((suffix) => `${waveId}:${suffix}`),
      );
      if (skipped) assert.include(cohort?.pendingWaveNotices?.at(-1)?.text, "synthesis skipped");
    }),
  );

  it.effect("holds synthesis across task_resume until the resumed primary settles", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("synthesis-pause");
      const { wave } = yield* orchestrator.dispatch(
        synthesisRequest(parent, "all_settled", "all_succeeded", 1),
      );
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      const source = yield* capRun(child, "Partial primary result");
      const getTask = orchestrator
        .getThreadRecords(parent.threadId, ["subagents"])
        .pipe(Effect.map(({ subagents }) => subagents[0]!));
      const paused = yield* getTask;
      assert.equal(paused.workState, "paused");
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "waiting");
      yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
        mcp.resumeTask(mcpScope(parent.threadId), {
          taskId: paused.id,
          expectedSourceRunId: source.id,
          clientRequestId: "resume",
        }),
      ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
      assert.equal((yield* getTask).status, "running");
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "waiting");
      yield* finish(child);
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "scheduled");
    }),
  );

  it.effect("settles a paused primary when rollback removes its resumable run", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("synthesis-rollback-pause");
      const { wave } = yield* orchestrator.dispatch(
        synthesisRequest(parent, "all_settled", "all_settled", 1),
      );
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      yield* capRun(child, "Partial primary result");
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "waiting");
      yield* finish(child, "rolled_back");
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(waveId)).map(({ status }) => status),
        ["interrupted", "scheduled"],
      );
    }),
  );

  it.effect.each(["waiting", "leased", "running"] as const)(
    "suppresses synthesis wakes when the parent stops with synthesis %s",
    (phase) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const parent = yield* seed(`synthesis-stop-${phase}`);
        const { wave } = yield* orchestrator.dispatch(
          synthesisRequest(parent, "all_settled", "all_settled", 1),
        );
        const waveId = wave!.waveId;
        const launchId = `effect:${waveId}:seat:1`;
        let child: ThreadId | undefined;
        if (phase !== "waiting") {
          yield* finish(childId(yield* launch(parent.threadId, waveId, 0)));
          if (phase === "running") child = childId(yield* launch(parent.threadId, waveId, 1));
          else {
            yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE effect_id != ${launchId}`;
            const leased = Option.getOrThrow(yield* outbox.claimNext({ workerId: "leased" }));
            assert.equal(leased.id, launchId);
          }
        }
        const commandId = CommandId.make(`command:synthesis-stop-${phase}`);
        yield* orchestrator.dispatch({ type: "thread.stop", commandId, threadId: parent.threadId });
        if (child === undefined) {
          assert.isEmpty((yield* launch(parent.threadId, waveId, 1)).storedEvents);
          if (phase === "leased")
            assert.isTrue(yield* outbox.succeed({ effectId: launchId, workerId: "leased" }));
          assert.deepInclude(yield* sink.waves!.find(parent.threadId, { waveId }), {
            status: "settled",
            synthesis_skip_reason: "parent_stopped",
          });
          assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "skipped");
        } else {
          const stopEffect = `effect:${commandId}:delegated-tasks.stop`;
          assert.isTrue(Option.isSome(yield* outbox.get(stopEffect)));
          yield* ThreadManagementService.ThreadManagementService.use((threads) =>
            threads.stopDelegatedTasks({ threadId: parent.threadId, commandId }),
          ).pipe(
            Effect.provide(
              ThreadManagementService.layer.pipe(Layer.provide(CommandReceiptStore.layer)),
            ),
          );
          const { turnItems } = yield* orchestrator.getThreadRecords(child, ["turnItems"]);
          assert.isTrue(turnItems.some(({ type }) => type === "run_interrupt_request"));
          yield* finish(child, "interrupted");
          assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "interrupted");
        }
        const { runs, messages } = yield* orchestrator.getThreadRecords(parent.threadId, [
          "runs",
          "messages",
        ]);
        assert.isUndefined(runs[0]?.delegatedCompletion?.delivery?.waveNotice);
        assert.isFalse(
          messages.some(
            ({ delegatedCompletion }) => delegatedCompletion?.waveNoticeId !== undefined,
          ),
        );
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("requeues a lost synthesis lease and settles a rolled-back synthesis once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("synthesis-replay");
      const { wave } = yield* orchestrator.dispatch(
        synthesisRequest(parent, "all_settled", "all_settled", 1),
      );
      const waveId = wave!.waveId;
      yield* finish(parent.threadId);
      yield* finish(childId(yield* launch(parent.threadId, waveId, 0)));
      const effectId = `effect:${waveId}:seat:1`;
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost-worker' WHERE effect_id = ${effectId}`;
      yield* recovery.recover;
      assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "pending");
      const child = childId(yield* launch(parent.threadId, waveId, 1));
      assert.isTrue((yield* launch(parent.threadId, waveId, 1)).replayed);
      yield* finish(child, "rolled_back");
      yield* orchestrator.recoverDelegatedTask(child);
      assert.deepInclude(yield* sink.waves!.find(parent.threadId, { waveId }), {
        status: "settled",
        settled_members: 2,
        failed_members: 1,
      });
      assert.equal((yield* sink.waves!.memberDetails(waveId))[1]?.status, "interrupted");
    }),
  );

  it.effect(
    "admits six members once and only reserves a consolidated wake after the last one settles",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed("all-settled");
        const command = request(parent, "six", "all_settled", 6);
        const { wave } = yield* orchestrator.dispatch(command);
        assert.isDefined(wave);
        const waveId = wave!.waveId;
        assert.deepEqual((yield* orchestrator.dispatch(command)).wave, wave);
        const conflict = yield* orchestrator
          .dispatch({ ...command, fingerprint: "different" })
          .pipe(Effect.flip);
        assert.include(userFacingDispatchErrorMessage(conflict), "different input");
        const children = yield* Effect.forEach(command.manifest.seats, (_, index) =>
          launch(parent.threadId, waveId, index).pipe(Effect.map(childId)),
        );
        yield* TestClock.adjust("1 second");
        for (const child of children.slice(0, 5)) yield* finish(child);
        const getParentRun = orchestrator
          .getThreadRecords(parent.threadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.find((run) => run.id === parent.runId)!));
        assert.isUndefined((yield* getParentRun).delegatedCompletion);
        yield* finish(children[5]!);
        const cohort = (yield* getParentRun).delegatedCompletion;
        assert.equal(cohort?.nextGeneration, 2);
        assert.equal(cohort?.delivery?.waveNotice?.id, `${waveId}:final`);
        assert.include(cohort?.delivery?.waveNotice?.text, "settled (6 members)");
        for (const child of children) assert.include(cohort?.delivery?.waveNotice?.text, child);
        yield* orchestrator.recoverDelegatedTask(children[5]!);
        assert.deepEqual((yield* getParentRun).delegatedCompletion, cohort);
        yield* deliver(yield* getParentRun);
        const { messages } = yield* orchestrator.getThreadRecords(parent.threadId, ["messages"]);
        const wakes = messages.filter(
          (message) => message.delegatedCompletion?.waveNoticeId !== undefined,
        );
        assert.lengthOf(wakes, 1);
        assert.equal(wakes[0]?.text, cohort?.delivery?.waveNotice?.text);
        assert.deepEqual(
          (yield* sink.waves!.memberDetails(waveId)).map((member) => member.status),
          Array.from({ length: 6 }, () => "completed"),
        );
      }),
  );

  it.effect(
    "reserves one early failure and queues one final notice across competing completion reactions",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed("early-failure");
        const { wave } = yield* orchestrator.dispatch(
          request(parent, "two", "first_failure_or_all", 2),
        );
        const waveId = wave!.waveId;
        const first = childId(yield* launch(parent.threadId, waveId, 0));
        const second = childId(yield* launch(parent.threadId, waveId, 1));
        yield* finish(first, "interrupted");
        yield* Effect.all([orchestrator.recoverDelegatedTask(first), finish(second, "failed")], {
          concurrency: "unbounded",
        });
        const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        const cohort = runs.find((run) => run.id === parent.runId)?.delegatedCompletion;
        assert.equal(cohort?.delivery?.waveNotice?.id, `${waveId}:0`);
        assert.include(cohort?.delivery?.waveNotice?.text, "interrupted");
        assert.deepEqual(
          cohort?.pendingWaveNotices?.map(({ id }) => id),
          [`${waveId}:final`],
        );
        yield* deliver(runs.find((run) => run.id === parent.runId)!);
        const updated = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        yield* deliver(updated.runs.find((run) => run.id === parent.runId)!);
        const { messages } = yield* orchestrator.getThreadRecords(parent.threadId, ["messages"]);
        assert.deepEqual(
          messages
            .toSorted(
              (left, right) =>
                (left.delegatedCompletion?.generation ?? 0) -
                (right.delegatedCompletion?.generation ?? 0),
            )
            .flatMap((message) => message.delegatedCompletion?.waveNoticeId ?? []),
          [`${waveId}:0`, `${waveId}:final`],
        );
      }),
  );

  it.effect("counts an interruption once when cancellation races provider completion", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("cancel-race");
      const { wave } = yield* orchestrator.dispatch(request(parent, "cancel", "all_settled", 1));
      const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
      const [member] = yield* sink.waves!.memberDetails(wave!.waveId);
      const locked = yield* Deferred.make<void>();
      const completeRecorded = yield* Deferred.make<void>();
      const cancelling = yield* Effect.forkScoped(
        orchestrator.cancelDelegatedTask({
          parentThreadId: parent.threadId,
          taskId: member!.task_id!,
          command: {
            type: "thread.stop",
            commandId: CommandId.make("command:cancel-race:stop"),
            threadId: child,
          },
          stopDescendants: () =>
            Deferred.succeed(locked, undefined).pipe(
              Effect.andThen(Deferred.await(completeRecorded)),
            ),
        }),
      );
      yield* Deferred.await(locked);
      const completing = yield* Effect.forkScoped(finish(child, "completed", completeRecorded));
      yield* Fiber.join(cancelling);
      yield* Fiber.join(completing);
      const persisted = yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId });
      assert.equal(persisted?.settled_members, 1);
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(wave!.waveId)).map((seat) => seat.status),
        ["interrupted"],
      );
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      assert.equal(runs[0]?.delegatedCompletion?.nextGeneration, 2);
    }),
  );

  it.effect("holds a seat while its child has a committed nested wave", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("descendants");
      const outerRequest = request(parent, "outer", "all_settled", 2, 1);
      const outputSchema = { type: ["object", "null"] };
      const { wave: outer } = yield* orchestrator.dispatch({
        ...outerRequest,
        manifest: {
          ...outerRequest.manifest,
          seats: outerRequest.manifest.seats.map((seat) => ({ ...seat, outputSchema })),
        },
      });
      const child = childId(yield* launch(parent.threadId, outer!.waveId, 0));
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const { id: runId, rootNodeId, delegatedTaskId } = runs[0]!;
      assert.isDefined(delegatedTaskId);
      assert.deepEqual(runs[0]?.outputSchema, outputSchema);
      yield* orchestrator.dispatch({
        type: "run.output.submit",
        commandId: CommandId.make("command:outer:initial-output"),
        threadId: child,
        runId,
        value: null,
      });
      const { wave: inner } = yield* orchestrator.dispatch(
        request(
          {
            threadId: child,
            runId,
            rootNodeId: rootNodeId!,
          },
          "inner",
          "all_settled",
          1,
        ),
      );
      yield* finish(child);
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child));
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(outer!.waveId)).map((member) => member.status),
        ["running", "queued"],
      );
      const grandchild = childId(yield* launch(child, inner!.waveId, 0));
      yield* finish(grandchild);
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: runId });
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child));
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(outer!.waveId)).map((member) => member.status),
        ["running", "queued"],
      );
      const source = yield* orchestrator.getThreadRecords(child, ["runs"]);
      yield* deliver(source.runs[0]!, false);
      const afterDelivery = yield* orchestrator.getThreadRecords(child, ["runs"]);
      assert.lengthOf(afterDelivery.runs, 2);
      const wake = afterDelivery.runs.at(-1)!;
      assert.equal(wake.delegatedTaskId, delegatedTaskId);
      assert.deepEqual(wake.outputSchema, outputSchema);
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child));
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:inner-wave-report-start"),
            type: "run.updated",
            threadId: child,
            runId: wake.id,
            occurredAt: yield* DateTime.now,
            payload: { ...wake, status: "running", startedAt: yield* DateTime.now },
          },
          {
            id: EventId.make("event:inner-wave-report-response"),
            type: "message.updated",
            threadId: child,
            runId: wake.id,
            occurredAt: yield* DateTime.now,
            payload: {
              id: MessageId.make("message:inner-wave-report-response"),
              threadId: child,
              runId: wake.id,
              nodeId: wake.rootNodeId,
              role: "assistant",
              createdBy: "agent",
              creationSource: "provider",
              text: "The inner wave found two issues.",
              attachments: [],
              streaming: false,
              createdAt: yield* DateTime.now,
              updatedAt: yield* DateTime.now,
            },
          },
        ],
      });
      const verdict = { verdict: "approve", summary: "Two minor issues", minorsCount: 2 } as const;
      yield* orchestrator.dispatch({
        type: "run.output.submit",
        commandId: CommandId.make("command:outer:wake-output"),
        threadId: child,
        runId: wake.id,
        value: verdict,
      });
      yield* finish(child);
      assert.isFalse(yield* orchestrator.delegatedTaskResultPending(child));
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(outer!.waveId)).map((member) => member.status),
        ["completed", "scheduled"],
      );
      const before = yield* orchestrator.getThreadRecords(parent.threadId, [
        "subagents",
        "turnItems",
      ]);
      const accepted = { status: "accepted", sourceRunId: wake.id, value: verdict } as const;
      assert.equal(before.subagents[0]?.result, "The inner wave found two issues.");
      assert.deepEqual(before.subagents[0]?.structuredResult, accepted);
      const item = before.turnItems.find((item) => item.type === "subagent");
      assert.deepEqual(item?.structuredVerdict, verdict);
      const secondChild = childId(yield* launch(parent.threadId, outer!.waveId, 1));
      yield* finish(secondChild);
      const after = yield* orchestrator.getThreadRecords(parent.threadId, ["runs", "subagents"]);
      assert.deepEqual(after.subagents[1]?.structuredResult, {
        status: "missing",
        sourceRunId: null,
      });
      const wakeText = after.runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text ?? "";
      assert.include(wakeText, JSON.stringify(accepted));
      assert.include(wakeText, '"structuredResult":{"status":"missing","sourceRunId":null}');
    }),
  );

  it.effect("replays a queued seat after process loss and launches it after its parent ended", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recoveryService = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("restart");
      const { wave } = yield* orchestrator.dispatch(request(parent, "serial", "all_settled", 2, 1));
      const waveId = wave!.waveId;
      const first = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(parent.threadId);
      yield* finish(first);
      yield* sql`
        UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost-worker'
        WHERE effect_id = ${`effect:${waveId}:seat:1`}
      `;
      const recovery = yield* recoveryService.recover;
      assert.equal(recovery.requeuedEffects, 1);
      const second = childId(yield* launch(parent.threadId, waveId, 1));
      yield* finish(second);
      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.deepEqual(
        projection.subagents.map((task) => task.completionWake),
        ["wave_barrier", "wave_barrier"],
      );
      assert.include(
        projection.runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text,
        "settled (2 members)",
      );
      yield* deliver(projection.runs[0]!);
      const { turnItems } = yield* orchestrator.getThreadRecords(parent.threadId, ["turnItems"]);
      const notifications = turnItems.filter((item) => item.type === "notification");
      assert.lengthOf(notifications, 1);
      assert.equal(notifications[0]?.outcome, "completed");
      assert.equal(notifications[0]?.summary, "2 delegated tasks finished: Reviewer 1, Reviewer 2");
    }),
  );

  it.effect(
    "resends an unaccepted wave wake with its original message after runtime recovery",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const parent = yield* seed("wake-recovery");
        const { wave } = yield* orchestrator.dispatch(request(parent, "notice", "all_settled", 1));
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        yield* finish(parent.threadId);
        yield* finish(child);
        const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        const messageId = yield* deliver(
          runs.find((run) => run.id === parent.runId)!,
          false,
        );
        const wake = (yield* orchestrator.getThreadRecords(parent.threadId, ["runs"])).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
        assert.equal(wake.status, "starting");
        yield* recovery.recover;
        yield* orchestrator.recoverDelegatedTasks;
        const projection = yield* orchestrator.getThreadProjection(parent.threadId);
        assert.equal(projection.runs.find((run) => run.id === wake.id)?.status, "starting");
        assert.lengthOf(
          projection.messages.filter(
            (message) => message.delegatedCompletion?.waveNoticeId !== undefined,
          ),
          1,
        );
        const effects = yield* outbox.listByCommandId(
          CommandId.make(`command:restart-resend:${wake.id}`),
        );
        assert.deepEqual(
          effects.map((effect) => [effect.status, effect.request.type]),
          [["pending", "provider-turn.start"]],
        );
      }),
  );

  it.effect("cancels scheduled and unlaunched seats once when the parent stops", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("stop-seats");
      const { wave } = yield* orchestrator.dispatch(request(parent, "stop", "each", 3, 1));
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop-seats:stop"),
        threadId: parent.threadId,
      });
      yield* launch(parent.threadId, wave!.waveId, 0);
      const durable = yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId });
      assert.equal(durable?.settled_members, 3);
      assert.equal(durable?.status, "settled");
    }),
  );

  it.effect("surfaces a live wave question for the parent while the member is unfinished", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const hub = yield* SubagentActivityHub.SubagentActivityHub;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("question");
      const { wave } = yield* orchestrator.dispatch(request(parent, "ask", "all_settled", 1));
      const launched = yield* launch(parent.threadId, wave!.waveId, 0);
      const child = childId(launched);
      for (const { event } of launched.storedEvents) yield* hub.ingestDomainEvent(event);
      const run = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs[0]!;
      const now = yield* DateTime.now;
      const id = RuntimeRequestId.make("request:wave-question");
      yield* hub.ingestDomainEvent({
        id: EventId.make("event:wave-question"),
        type: "runtime-request.updated",
        threadId: child,
        runId: run.id,
        occurredAt: now,
        payload: {
          id,
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("session:wave-question"),
          },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const [entry] = yield* hub.getSnapshot({ parentThreadId: parent.threadId });
      assert.deepEqual(
        entry?.pendingActions.map((action) => [action.requestId, action.audience]),
        [[id, "parent"]],
      );
      assert.equal(
        (yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId }))?.settled_members,
        0,
      );
    }),
  );

  it.effect.each(["open", "settled"] as const)(
    "answers a message-based question when the delegated task is %s",
    (taskState) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seed(`answer-${taskState}`);
        const waveRequest = request(parent, "ask", "all_settled", 1);
        const outputSchema = { type: "string", enum: ["blue"] };
        const { wave } = yield* orchestrator.dispatch({
          ...waveRequest,
          manifest: {
            ...waveRequest.manifest,
            seats: waveRequest.manifest.seats.map((seat) => ({ ...seat, outputSchema })),
          },
        });
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const records = orchestrator.getThreadRecords(child, ["runs"]);
        const source = (yield* records).runs[0]!;
        assert.isDefined(source.delegatedTaskId);
        if (taskState === "settled") yield* finish(child);
        const now = yield* DateTime.now;
        const nodeId = NodeId.make(`node:question-${taskState}`);
        const id = RuntimeRequestId.make(`request:answer-${taskState}`);
        const scope = { threadId: child, runId: source.id, nodeId, occurredAt: now };
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make(`event:${id}:request`),
              type: "runtime-request.updated",
              payload: {
                id,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              ...scope,
              id: EventId.make(`event:${id}:item`),
              type: "turn-item.updated",
              payload: {
                id: TurnItemId.make(`item:${id}`),
                type: "user_input_request",
                threadId: child,
                runId: source.id,
                nodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "waiting",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                requestId: id,
                questions: [
                  { id: "color", header: "Color", question: "Which color?", options: [] },
                ],
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`command:${id}:answer`),
          threadId: child,
          requestId: id,
          answers: { color: "blue" },
        });
        const answer = (yield* records).runs.find(
          (run) => run.userMessageId === MessageId.make(`async-answer:${id}`),
        )!;
        if (taskState === "settled") {
          assert.isDefined(answer.delegatedTaskId);
          assert.notEqual(answer.delegatedTaskId, source.delegatedTaskId);
          assert.isUndefined(answer.outputSchema);
          return;
        }
        assert.equal(answer.status, "queued");
        assert.equal(answer.delegatedTaskId, source.delegatedTaskId);
        assert.deepEqual(answer.outputSchema, outputSchema);
        yield* sink.write({
          events: [
            {
              ...scope,
              id: EventId.make(`event:${id}:source-completed`),
              type: "run.updated",
              payload: { ...source, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTask(child, { completedRunId: source.id });
        assert.equal((yield* orchestrator.getThreadShell(child))?.activeRunId, answer.id);

        yield* Effect.gen(function* () {
          const toolkit = yield* ThreadToolkit;
          const result = yield* toolkit.handle("hobotnica_submit_output", { json: '"blue"' });
          yield* Stream.runDrain(result);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              McpToolAccess.HandlersLayer.layer(ThreadMcpHandlers.layer),
              ThreadManagementService.layer.pipe(Layer.provide(CommandReceiptStore.layer)),
              NodeCrypto.layer,
            ),
          ),
          Effect.provideService(McpInvocationContext, mcpScope(child)),
        );
        assert.equal(
          (yield* records).runs.find((run) => run.id === answer.id)?.output?.value,
          "blue",
        );
      }),
  );

  it.effect.each(["runtime", "interaction", "provider"] as const)(
    "settles a queued seat refused by the parent's current %s settings",
    (kind) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const settings = yield* ServerSettings.ServerSettingsService;
        const parent = yield* seed(`changed-${kind}`);
        const { wave } = yield* orchestrator.dispatch(
          request(parent, "queued", "all_settled", 2, 1),
        );
        const waveId = wave!.waveId;
        const first = childId(yield* launch(parent.threadId, waveId, 0));
        const { thread } = yield* orchestrator.getThreadRecords(parent.threadId, []);
        if (kind === "provider") {
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [thread.projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
            },
          });
        } else {
          const command =
            kind === "runtime"
              ? ({ type: "thread.runtime-mode.set", runtimeMode: "approval-required" } as const)
              : ({ type: "thread.interaction-mode.set", interactionMode: "plan" } as const);
          yield* orchestrator.dispatch({
            ...command,
            commandId: CommandId.make(`command:changed-${kind}:mode`),
            threadId: parent.threadId,
          });
        }
        yield* finish(first);
        yield* launch(parent.threadId, waveId, 1, false);
        if (kind === "provider") {
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [thread.projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
            },
          });
        }
        assert.deepEqual(
          (yield* sink.waves!.memberDetails(waveId)).map(({ status, thread_id }) => [
            status,
            thread_id,
          ]),
          [
            ["completed", first],
            ["failed", null],
          ],
        );
        assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.status, "settled");
        const run = yield* (yield* ProjectionStore.ProjectionStoreV2).getRun(
          parent.threadId,
          parent.runId,
        );
        assert.include(
          run?.delegatedCompletion?.delivery?.waveNotice?.text,
          '"label":"Reviewer 2","status":"failed"',
        );
      }),
  );

  it.effect("settles a rejected final launch attempt before retiring its outbox effect", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("exhausted-launch");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "rejected", "all_settled", 2, 1),
      );
      const waveId = wave!.waveId;
      const launchId = `effect:${waveId}:seat:0`;
      yield* sql`
        UPDATE orchestration_v2_effect_outbox
        SET status = 'succeeded'
        WHERE thread_id = ${parent.threadId} AND effect_id != ${launchId}
      `;
      yield* sql`
        UPDATE orchestration_v2_effect_outbox SET attempt_count = 4 WHERE effect_id = ${launchId}
      `;
      yield* sink.commitRejectedCommand({
        commandId: WaveCoordinator.waveSeatCommandId(waveId, 0),
        threadId: parent.threadId,
        commandType: "wave.member.launch",
        rejectedAt: yield* DateTime.now,
        error: "Simulated final launch rejection",
      });
      assert.isTrue(yield* worker.runOnce());
      assert.equal(Option.getOrThrow(yield* outbox.get(launchId)).status, "failed");
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(waveId)).map(({ status }) => status),
        ["failed", "scheduled"],
      );
      yield* finish(childId(yield* launch(parent.threadId, waveId, 1)));
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      assert.include(
        runs[0]?.delegatedCompletion?.delivery?.waveNotice?.text,
        '"label":"Reviewer 1","status":"failed"',
      );
      assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 2);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each(["pending", "running"] as const)(
    "retains a preparing seat across restart with its prepare effect %s",
    (beforeRestart) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const sql = yield* SqlClient.SqlClient;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const parent = yield* seed(`preparation-${beforeRestart}`);
        const command = request(parent, "worktree", "all_settled", 1);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: [
              {
                ...command.manifest.seats[0]!,
                workspaceStrategy: { type: "worktree", baseRef: "main" },
              },
            ],
          },
        });
        const child = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const effectId = `effect:${WaveCoordinator.waveSeatCommandId(wave!.waveId, 0)}:prepare`;
        const before = yield* orchestrator.getThreadRecords(child, ["runs"]);
        assert.equal(before.runs[0]?.status, "preparing");
        if (beforeRestart === "running") {
          yield* sql`
          UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost-worker'
          WHERE effect_id = ${effectId}
        `;
          yield* orchestrator.dispatch({
            type: "prepared-run.progress",
            commandId: CommandId.make("preparation-was-forked"),
            threadId: child,
            runId: before.runs[0]!.id,
            phase: "worktree",
          });
        }
        yield* recovery.recover;
        const recorded = Option.getOrThrow(yield* outbox.get(effectId));
        assert.equal(recorded.status, "pending");
        assert.deepEqual(recorded.request, {
          type: "run.workspace.prepare",
          runId: before.runs[0]!.id,
        });
        const after = yield* orchestrator.getThreadRecords(child, ["runs"]);
        assert.equal(after.runs[0]?.status, "preparing");
        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make(`release-${beforeRestart}`),
          threadId: child,
          runId: after.runs[0]!.id,
        });
        yield* finish(child);
        const sink = yield* EventSink.EventSinkV2;
        assert.equal(
          (yield* sink.waves!.find(parent.threadId, { waveId: wave!.waveId }))?.status,
          "settled",
        );
      }),
  );

  it.effect("counts a worktree preparation failure once and admits the next scheduled seat", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("failed-launch");
      const command = request(parent, "prepare", "all_settled", 2, 1);
      const [first, second] = command.manifest.seats;
      const { wave } = yield* orchestrator.dispatch({
        ...command,
        manifest: {
          ...command.manifest,
          seats: [{ ...first!, workspaceStrategy: { type: "worktree", baseRef: "HEAD" } }, second!],
        },
      });
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const runId = runs[0]!.id;
      const failPreparation = {
        type: "prepared-run.fail" as const,
        commandId: CommandId.make("command:failed-launch:prepare-fail"),
        threadId: child,
        runId,
        failure: {
          class: "unknown" as const,
          message: "Worktree unavailable",
          code: null,
          retryable: false,
        },
      };
      yield* orchestrator.dispatch(failPreparation);
      yield* orchestrator.dispatch(failPreparation);
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: runId });
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(waveId)).map((member) => member.status),
        ["failed", "scheduled"],
      );
      yield* finish(childId(yield* launch(parent.threadId, waveId, 1)));
      assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 2);
    }),
  );

  it.effect("purges the child brief and removes the wave manifest when the parent is deleted", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("wave-purge");
      const { wave } = yield* orchestrator.dispatch(request(parent, "purge", "all_settled", 2, 1));
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(child);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:wave-purge:delete-child"),
        threadId: child,
      });
      yield* maintenance.purgeDeletedThread(child);
      const [first, second] = yield* sink.waves!.memberDetails(waveId);
      assert.isNull(first?.resolved_brief);
      assert.isNull(first?.thread_id);
      assert.isString(second?.resolved_brief);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:wave-purge:delete-parent"),
        threadId: parent.threadId,
      });
      yield* maintenance.purgeDeletedThread(parent.threadId);
      assert.isUndefined(yield* sink.waves!.find(parent.threadId, { waveId }));
      assert.isEmpty(yield* sink.waves!.memberDetails(waveId));
    }),
  );

  it.effect(
    "keeps two explicit waves and an ordinary sibling distinct on both telemetry paths",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const hub = yield* SubagentActivityHub.SubagentActivityHub;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const parent = yield* seed("fleet-parity");
        const one = yield* orchestrator.dispatch(request(parent, "one", "each", 1));
        const two = yield* orchestrator.dispatch(request(parent, "two", "each", 1));
        const first = yield* launch(parent.threadId, one.wave!.waveId, 0);
        const second = yield* launch(parent.threadId, two.wave!.waveId, 0);
        const sibling = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("command:fleet-parity:sibling"),
          createdBy: "agent",
          creationSource: "mcp",
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          modelSelection,
          task: "An ordinary sibling",
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        for (const { event } of [
          ...first.storedEvents,
          ...second.storedEvents,
          ...sibling.storedEvents,
        ]) {
          yield* hub.ingestDomainEvent(event);
        }
        const live = yield* hub.getSnapshot({ parentThreadId: parent.threadId });
        const reconnect = yield* projections.listThreadSubagentsPage({
          threadId: parent.threadId,
          limit: 10,
        });
        const membership = (
          entries: ReadonlyArray<
            Pick<OrchestrationV2Subagent, "rosterName" | "seatIndex"> & { waveId: string | null }
          >,
        ) =>
          entries
            .map(({ waveId, rosterName, seatIndex }) => [waveId, rosterName, seatIndex])
            .sort();
        assert.deepEqual(membership(live), membership(reconnect.subagents));
        assert.lengthOf(new Set(live.map((entry) => entry.waveId)), 3);
      }),
  );
});

it("keeps roster hints out of suppressed prompts and respects local replacements", () => {
  const local = {
    id: "review",
    name: "Local",
    keywords: ["council"],
    seats: [{ id: "seat", label: "Review" }],
  };
  const repo = { ...local, name: "Repo", keywords: ["audit"] };
  assert.equal(matchedRosterContext({ text: "audit" }, [local], [repo]), "");
  assert.equal(
    matchedRosterContext({ text: "council", suppressedRosterIds: ["review"] }, [local], [repo]),
    "",
  );
  assert.include(
    matchedRosterContext({ text: "council" }, [local], [repo]),
    "<hobotnica_matched_rosters>",
  );
});

it("bounds the serialized roster hint and rejects invalid roster contracts", () => {
  const decode = Schema.decodeUnknownSync(TeamRoster);
  const roster = {
    id: "review",
    name: "Review",
    keywords: ["review"],
    seats: [{ id: "seat", label: "Reviewer" }],
  };
  const repo = Array.from({ length: 12 }, (_, index) =>
    decode({ ...roster, id: `review-${index}-`.padEnd(64, "a"), keywords: [`review${index}`] }),
  );
  const hint = matchedRosterContext(
    { text: repo.map(({ keywords }) => keywords[0]).join(" ") },
    [],
    repo,
  );
  assert.include(hint, repo[0]!.id);
  assert.notInclude(hint, repo.at(-1)!.id);
  assert.isAtMost(new TextEncoder().encode(hint).length, 600);
  assert.isTrue(hint.endsWith("</hobotnica_matched_rosters>"));
  for (const id of ["", "a".repeat(65), "</hobotnica_matched_rosters>"]) {
    assert.throws(() => decode({ ...roster, id }));
  }
  assert.throws(() => decode({ ...roster, name: "a".repeat(101) }));
  assert.throws(() =>
    decode({ ...roster, seats: [{ ...roster.seats[0], count: 100 }, roster.seats[0]] }),
  );
  assert.doesNotThrow(() => decode({ ...roster, seats: [{ ...roster.seats[0], count: 100 }] }));
  assert.doesNotThrow(() => decode({ ...roster, seats: [{ id: "seat-1", count: 2 }] }));
});

it("validates the mutually exclusive wave inputs at the MCP schema boundary", () => {
  const decode = Schema.decodeUnknownSync(OrchestratorMcpDelegateWaveInput);
  const key = { clientRequestId: "request" };
  assert.doesNotThrow(() => decode({ ...key, tasks: [{ task: "Review" }] }));
  assert.doesNotThrow(() => decode({ ...key, roster: "review", brief: "Review" }));
  assert.doesNotThrow(() => decode({ ...key, roster: "review", seatBriefs: ["Review"] }));
  assert.doesNotThrow(() =>
    decode({
      ...key,
      roster: "review",
      tasks: [{ task: "Review", title: "Auth audit", role: "review" }],
    }),
  );
  assert.throws(() => decode({ ...key, roster: "review" }));
  assert.throws(() =>
    decode({ ...key, roster: "review", brief: "Review", tasks: [{ task: "Review" }] }),
  );
  assert.throws(() =>
    decode({ ...key, roster: "review", seatBriefs: ["Review"], tasks: [{ task: "Review" }] }),
  );
  assert.throws(() => decode({ ...key, roster: "review", seatBriefs: [] }));
  assert.throws(() => decode({ ...key, roster: "review", brief: "Review", maxParallel: 0 }));
  assert.equal(decode({ ...key, tasks: [{ task: "Review" }] }).maxAutoContinuations ?? 0, 0);
  assert.equal(
    decode({ ...key, tasks: [{ task: "Review" }], maxAutoContinuations: 2 }).maxAutoContinuations,
    2,
  );
  assert.throws(() => decode({ ...key, tasks: [{ task: "Review" }], maxAutoContinuations: 3 }));
  const tasks = Array.from({ length: 20 }, () => ({ task: "Review" }));
  assert.throws(() => decode({ ...key, tasks, synthesis: { task: "Summarize" } }));
  // The seat ceiling lives in the service, so the advertised schema stays inside its byte budget.
  assert.doesNotThrow(() =>
    decode({ ...key, tasks: Array.from({ length: 101 }, () => ({ task: "Review" })) }),
  );
  assert.deepInclude(
    decode({
      ...key,
      tasks,
      synthesis: { task: "Summarize", startPolicy: "all_succeeded", target: { model: "gpt-5.4" } },
    }).synthesis,
    { startPolicy: "all_succeeded", task: "Summarize" },
  );
});

it.effect(
  "routes WaveCoordinator reads to the reader connection while a writer holds the database",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), "wave-reader.sqlite");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const waves = yield* WaveCoordinator.make;
        const threadId = ThreadId.make("thread:wave-reader");

        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const writer = yield* sql
          .withTransaction(
            sql`SELECT 1`.pipe(
              Effect.andThen(Deferred.succeed(held, undefined)),
              Effect.andThen(Deferred.await(release)),
            ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(held);

        const spans: Array<Tracer.Span> = [];
        const observe: Statement.Transformer = (statement, _sql, _fiber, span) => {
          const [query] = statement.compile();
          if (/orchestration_v2_projection_wave/.test(query)) {
            spans.push(span);
          }
          return Effect.succeed(statement);
        };

        yield* Effect.gen(function* () {
          assert.isUndefined(yield* waves.find(threadId, { waveId: "wave:missing" }));
          assert.deepEqual(yield* waves.active(threadId), []);
          assert.isFalse(yield* waves.hasOutstanding(threadId));
          assert.deepEqual(yield* waves.members("wave:missing"), []);
          assert.isUndefined(yield* waves.seat("wave:missing", 0));
        }).pipe(
          Effect.provideService(Statement.CurrentTransformer, observe),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
        );

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(writer);

        assert.equal(spans.length, 5);
        assert.isTrue(spans.every((span) => span.attributes.get("db.connection") === "reader"));
      }).pipe(Effect.provide(SqlitePersistence.layerFromPath(filename)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
