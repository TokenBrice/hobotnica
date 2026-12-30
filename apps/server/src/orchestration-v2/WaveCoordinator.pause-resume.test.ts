import { layerTestSubagentActivity } from "../mcp/McpToolAccess.testkit.ts";
import { afterAll, assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  GitCommandError,
  EventId,
  MessageId,
  NodeId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
  type DelegatedStructuredResult,
} from "@hobotnica/contracts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { ChildProcessSpawner } from "effect/process";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import { threadShellFromProjection } from "./testkit/threadShellOracle.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import { REVIEW_OUTPUT_SCHEMA, outputInstructions } from "./runOutput.ts";
import * as SubagentActivityHub from "./SubagentActivityHub.ts";
import * as WaveCoordinator from "./WaveCoordinator.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { commands, events, messageFixture } from "./testkit/OrchestrationBuilders.ts";
import { GLM_PRODUCTION_FAILURES } from "./testkit/glmFailureFixtures.ts";

import {
  lifecycleOracle,
  AUTO_CONTINUATION_PROMPT,
  instanceId,
  modelSelection,
  adapter,
  database,
  settingsLayer,
  makeReadFault,
  layerOver,
  layerTest,
  seed,
  request,
  launch,
  finish,
  fullTask,
  pageWave,
  finishWithOutput,
  capRun,
  childId,
  delegatedChild,
  taskOfChild,
  pauseNotices,
  runsOf,
  endFirstRun,
  runStarted,
  recordReadMatcher,
  deliver,
  mcpScope,
  makeMcpLayer,
} from "./WaveCoordinator.testkit.ts";

afterAll(lifecycleOracle.assertLegal);

it.effect.each(
  (
    [
      "ready",
      "large diffstat",
      "clean",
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
    const clean = outcome === "clean";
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
      ProviderAdapterRegistryTestkit.layerFromAdapters([adapter]),
      { databaseLayer: database, runEffectWorker: false, finalizationGitLayer },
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
              events.runUpdated({
                id: `event:${run.id}:test-queue`,
                threadId: child,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "queued", queueHeld: true },
              }),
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
            events.runUpdated({
              id: `event:${run.id}:test-terminal`,
              threadId: child,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            }),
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
        const task = before.subagents[0]!;
        const status = yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
          mcp.taskStatus(mcpScope(parent.threadId), { taskId: task.id }),
        ).pipe(
          Effect.provide(makeMcpLayer(orchestrator).pipe(Layer.provide(layerTestSubagentActivity))),
        );
        assert.deepInclude(status, {
          status: "running",
          workState: "working",
          summary: null,
          latestTerminalRunId: null,
          latestTerminalStatus: null,
        });
        assert.deepEqual(
          (yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"])).subagents[0]
            ?.completionDelivery,
          task.completionDelivery,
        );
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

it.effect(
  "keeps a committed automatic continuation when the cleanup after its commit fails once",
  () => {
    const fault = makeReadFault();
    const layer = layerOver(fault.runtime("auto-resume-cleanup"));
    return Effect.gen(function* () {
      const parent = yield* seed("auto-resume-cleanup");
      const child = yield* delegatedChild(parent, "cleanup", 1);
      // A resume's commit is followed by one read of the parent's command projection.
      fault.arm(
        ([threadId, fields]) => threadId === parent.threadId && fields.includes("providerSessions"),
      );
      const source = yield* capRun(child, "Partial report");
      assert.equal(fault.fired, 1);
      const task = yield* taskOfChild(parent.threadId, child);
      assert.equal(task.status, "running");
      assert.isFalse(task.autoResumePending);
      assert.equal(task.remainingAutoContinuations, 0);
      assert.equal(task.pause?.remainingContinuations, 2);
      const runs = yield* runsOf(child);
      assert.lengthOf(runs, 2);
      assert.notEqual(runs[1]!.id, source.id);
      assert.isEmpty(yield* pauseNotices(parent.threadId, task.id));
      yield* finish(child);
      assert.equal((yield* taskOfChild(parent.threadId, child)).status, "completed");
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([true, false])(
  "leaves an automatic resume pending while its failure cannot be confirmed, then settles it once (stopped=%s)",
  (stopped) => {
    const fault = makeReadFault();
    const layer = layerOver(fault.runtime(`auto-resume-unconfirmed-${stopped}`));
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const name = `unconfirmed-${stopped}`;
      const parent = yield* seed(`auto-resume-${name}`);
      const child = yield* delegatedChild(parent, name, 1);
      const task = yield* taskOfChild(parent.threadId, child);
      const { thread: parentThread } = yield* orchestrator.getThreadRecords(parent.threadId, []);
      const projectProvider = (enabled: boolean) =>
        settings.updateSettings({
          projectSettingsOverrides: {
            [parentThread.projectId]: { providerInstances: { [instanceId]: { enabled } } },
          },
        });
      const notices = () => pauseNotices(parent.threadId, task.id);
      // The attempt is refused for the disabled provider, and its record read fails.
      const source = yield* capRun(child, "Partial report", { deferPause: true });
      yield* projectProvider(false);
      fault.arm(recordReadMatcher(parent.threadId, task.id));
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: source.id });
      assert.equal(fault.fired, 1);
      const pending = yield* taskOfChild(parent.threadId, child);
      assert.equal(pending.workState, "paused");
      assert.isTrue(pending.autoResumePending);
      assert.isEmpty(yield* notices());
      // While the resume is pending, a wake upgrade offers nothing.
      yield* orchestrator.dispatch({
        type: "delegated_task.wake-policy",
        commandId: CommandId.make(`command:${name}:wake-policy`),
        parentThreadId: parent.threadId,
        taskId: task.id,
        completionWake: "always",
      });
      assert.isEmpty(yield* notices());
      // Nothing retries a pending resume on its own, so the provider can come back first:
      // a disabled one would hold the parent's queue and hide the reaction's progress.
      yield* projectProvider(true);
      // So does the parent run's end. A queued agent message is released and started by that
      // reaction after its pause-wake offer, which makes the offer observable.
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`command:${name}:barrier`),
          messageId: MessageId.make(`message:${name}:barrier`),
          threadId: parent.threadId,
          text: "Continue",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        }),
      );
      const barrier = (yield* runsOf(parent.threadId)).at(-1)!;
      assert.equal(barrier.status, "queued");
      const barrierStarted = yield* runStarted(barrier.id);
      yield* endFirstRun(parent.threadId);
      yield* Fiber.join(barrierStarted);
      assert.isEmpty(yield* notices());
      if (stopped)
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`command:${name}:child-stop`),
          threadId: child,
        });
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.recoverDelegatedTasks;
      const after = yield* taskOfChild(parent.threadId, child);
      const runs = yield* runsOf(child);
      const recorded = yield* notices();
      assert.equal(after.remainingAutoContinuations, stopped ? 1 : 0);
      assert.equal(after.pause?.remainingContinuations, stopped ? 3 : 2);
      assert.isFalse(after.autoResumePending);
      if (stopped) {
        // A Stop that reached the capped run ends automatic eligibility for good.
        assert.lengthOf(runs, 1);
        assert.equal(after.workState, "paused");
        assert.lengthOf(recorded, 1);
        // The primary was never cancelled, so the second offer kept its id and replayed.
        assert.equal(
          recorded[0]!.id,
          `message:delegated-task-pause:${encodeURIComponent(task.id)}:${encodeURIComponent(source.id)}`,
        );
      } else {
        assert.lengthOf(runs, 2);
        assert.equal(after.status, "running");
        const { messages } = yield* orchestrator.getThreadRecords(child, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: [runs[1]!.id],
        });
        assert.lengthOf(messages, 1);
        assert.equal(messages[0]!.text, AUTO_CONTINUATION_PROMPT);
        assert.isEmpty(recorded);
      }
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "delivers one pause wake after an upgrade from a pending v0.3.4 pause whose notice was cancelled",
  () => {
    const fault = makeReadFault();
    const layer = layerOver(fault.runtime("auto-resume-reoffer"));
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const parent = yield* seed("auto-resume-reoffer");
      // An upgraded wake policy is what lets a pause notice queue behind a live parent run.
      const child = yield* delegatedChild(parent, "reoffer", 1, "always");
      const task = yield* taskOfChild(parent.threadId, child);
      const { thread: parentThread } = yield* orchestrator.getThreadRecords(parent.threadId, []);
      const projectProvider = (enabled: boolean) =>
        settings.updateSettings({
          projectSettingsOverrides: {
            [parentThread.projectId]: { providerInstances: { [instanceId]: { enabled } } },
          },
        });
      // A cancelled notice's message stays in the transcript, so only a live notice counts.
      const notices = () =>
        Effect.gen(function* () {
          const { messages, runs } = yield* orchestrator.getThreadRecords(parent.threadId, [
            "messages",
            "runs",
          ]);
          const cancelled = new Set(
            runs.filter((run) => run.status === "cancelled").map((run) => run.id),
          );
          return messages.filter(
            (message) =>
              message.id.startsWith(
                `message:delegated-task-pause:${encodeURIComponent(task.id)}:`,
              ) && !(message.runId !== null && cancelled.has(message.runId)),
          );
        });
      // v0.3.4 recorded no failure: the row stayed pending and its notice was queued.
      const source = yield* capRun(child, "Partial report", { deferPause: true });
      yield* projectProvider(false);
      fault.arm(recordReadMatcher(parent.threadId, task.id));
      yield* orchestrator.recoverDelegatedTask(child, { completedRunId: source.id });
      assert.isTrue((yield* taskOfChild(parent.threadId, child)).autoResumePending);
      const primary = MessageId.make(
        `message:delegated-task-pause:${encodeURIComponent(task.id)}:${encodeURIComponent(source.id)}`,
      );
      // v0.3.4 dispatched the notice as a system message under the primary id.
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`command:system:${primary}`),
          messageId: primary,
          threadId: parent.threadId,
          text: "A delegated task paused.",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      // This build drops a notice for a pending pause, so the queued message gains v0.3.4's notice.
      const { messages: queuedMessages } = yield* orchestrator.getThreadRecords(
        parent.threadId,
        ["messages"],
        { messageIds: [primary] },
      );
      const notice = queuedMessages.find((message) => message.id === primary)!;
      const noticedAt = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:reoffer:primary-notice"),
            type: "message.updated" as const,
            threadId: parent.threadId,
            occurredAt: noticedAt,
            payload: {
              ...notice,
              notification: {
                source: {
                  kind: "delegated_task" as const,
                  taskIds: [task.id],
                  childThreadId: child,
                },
                outcome: "updated" as const,
                summary: "Delegated task paused",
              },
            },
          },
        ],
      });
      // Pass 1: the record read fails again, so the row stays pending and the sweep cancels the notice.
      fault.arm(recordReadMatcher(parent.threadId, task.id));
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal(fault.fired, 1);
      assert.isTrue((yield* taskOfChild(parent.threadId, child)).autoResumePending);
      assert.equal(
        (yield* runsOf(parent.threadId)).find((run) => run.userMessageId === primary)!.status,
        "cancelled",
      );
      assert.isEmpty(yield* notices());
      // Pass 2: the refusal is recorded and one notice is queued under the replacement id.
      yield* orchestrator.recoverDelegatedTasks;
      const replacement = MessageId.make(`${primary}:reoffer`);
      const recorded = yield* taskOfChild(parent.threadId, child);
      assert.equal(recorded.workState, "paused");
      assert.isFalse(recorded.autoResumePending);
      const afterRecord = yield* notices();
      assert.lengthOf(afterRecord, 1);
      assert.equal(afterRecord[0]!.id, replacement);
      // A third pass and a wake upgrade neither add a notice nor cancel the queued replacement.
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.dispatch({
        type: "delegated_task.wake-policy",
        commandId: CommandId.make("command:reoffer:wake-policy"),
        parentThreadId: parent.threadId,
        taskId: task.id,
        completionWake: "always",
      });
      const replacementRun = (yield* runsOf(parent.threadId)).find(
        (run) => run.userMessageId === replacement,
      )!;
      assert.equal(replacementRun.status, "queued");
      assert.lengthOf(yield* notices(), 1);
      // Ending the parent run offers once more: the receipt replays and the replacement starts.
      // A disabled provider would hold the queue, so it comes back first.
      yield* projectProvider(true);
      const replacementStarted = yield* runStarted(replacementRun.id);
      yield* endFirstRun(parent.threadId);
      yield* Fiber.join(replacementStarted);
      const runs = yield* runsOf(parent.threadId);
      const delivered = runs.filter(
        (run) =>
          run.userMessageId?.startsWith("message:delegated-task-pause:") &&
          run.status !== "cancelled",
      );
      assert.lengthOf(delivered, 1);
      assert.equal(delivered[0]!.id, replacementRun.id);
      assert.equal(delivered[0]!.userMessageId, replacement);
      assert.notEqual(delivered[0]!.status, "queued");
      assert.equal(runs.find((run) => run.userMessageId === primary)!.status, "cancelled");
      assert.lengthOf(yield* notices(), 1);
    }).pipe(Effect.provide(layer));
  },
);

it.layer(layerTest)("durable wave coordinator: pause and resume", (it) => {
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
        const beforePause = lifecycleOracle.observedEvents;
        const source = yield* capRun(child, "Waiting on a decision");
        assert.isAbove(lifecycleOracle.observedEvents, beforePause);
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

  it.effect("surfaces each GLM production failure on the child and in the parent's wave", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("glm-failures");
      const cases = [
        GLM_PRODUCTION_FAILURES.rateLimited,
        GLM_PRODUCTION_FAILURES.maxTokens,
        GLM_PRODUCTION_FAILURES.turnLimit,
        GLM_PRODUCTION_FAILURES.connectionLost,
      ];
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "glm-failures", "all_settled", cases.length),
      );
      const waveId = wave!.waveId;
      const children: Array<ThreadId> = [];
      for (const [seatIndex, failure] of cases.entries()) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        yield* capRun(child, "Partial GLM report", { failure });
        children.push(child);
      }

      // The child keeps the adapter's exact failure, retryable flag included.
      for (const [index, child] of children.entries()) {
        const { runs, turnItems } = yield* orchestrator.getThreadRecords(child, [
          "runs",
          "turnItems",
        ]);
        assert.equal(runs.at(-1)?.status, "failed");
        const failureItem = turnItems.find((item) => item.type === "error");
        assert.deepEqual(
          failureItem?.type === "error" ? failureItem.failure : undefined,
          cases[index],
        );
      }

      const members = yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
        pageWave(mcp, mcpScope(parent.threadId), waveId),
      ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
      const tasks = members.map(fullTask);
      // The request cap pauses for a continuation; the other three settle as failed.
      assert.deepEqual(
        members.map(({ status }) => status),
        ["failed", "failed", "running", "failed"],
      );
      assert.deepEqual(
        tasks.map((task) => task?.status),
        ["failed", "failed", "paused", "failed"],
      );
      for (const index of [0, 1, 3]) {
        // The parent reads the adapter's own diagnostic, never a bare "Internal error".
        assert.equal(tasks[index]?.summary, cases[index]!.message);
        const { class: failureClass, code, retryable } = cases[index]!;
        assert.deepEqual(tasks[index]?.failure, { class: failureClass, code, retryable });
      }
      // A paused seat reports no failure.
      assert.notProperty(tasks[2]!, "failure");
      assert.include(tasks[1]?.summary ?? "", "ACP_GLM_MAX_TOKENS");
      assert.deepEqual(
        tasks[2]?.pause && {
          reason: tasks[2].pause.reason,
          canContinueInSession: tasks[2].pause.canContinueInSession,
          partialSummary: tasks[2].pause.partialSummary,
        },
        { reason: "turn_limit", canContinueInSession: false, partialSummary: "Partial GLM report" },
      );
      assert.deepEqual(
        (yield* sink.waves!.memberDetails(waveId)).map((member) => member.status),
        ["failed", "failed", "running", "failed"],
      );
      assert.equal((yield* sink.waves!.find(parent.threadId, { waveId }))?.settled_members, 3);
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

  it.effect.each(["observed", "structured", "review", "undelivered continuation"] as const)(
    "uses durable delivery after a child ends with %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const key = `pre-finalization-${mode.replaceAll(" ", "-")}`;
        const parent = yield* seed(key);
        if (mode === "review") {
          // The review role gives the child the built-in verdict schema, which it never submits.
          yield* OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
            mcp.delegateTask(mcpScope(parent.threadId), {
              clientRequestId: key,
              task: "Return the verdict.",
              role: "review",
            }),
          ).pipe(Effect.provide(makeMcpLayer(orchestrator)));
        } else {
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`command:${key}:child`),
            parentThreadId: parent.threadId,
            parentRunId: parent.runId,
            parentNodeId: parent.rootNodeId,
            task: "Return the result.",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
            completionWake: "always",
            ...(mode === "structured" ? { outputSchema: { type: "object" } } : {}),
          });
        }
        const readParent = orchestrator.getThreadRecords(parent.threadId, [
          "subagents",
          "runs",
          "messages",
        ]);
        const task = (yield* readParent).subagents[0]!;
        const child = task.childThreadId!;
        // Keep this read before finalization. The test explicitly recovers the child below.
        const status = OrchestratorMcpService.OrchestratorMcpService.use((mcp) =>
          mcp.taskStatus(mcpScope(parent.threadId), { taskId: task.id }),
        ).pipe(
          Effect.provide(
            makeMcpLayer({ ...orchestrator, recoverDelegatedTask: () => Effect.void }),
          ),
        );
        const resume = (sourceRunId: RunId, retry: string) =>
          orchestrator.dispatch({
            type: "thread.delegatedTask.resume",
            commandId: CommandId.make(`command:${key}:resume:${retry}`),
            threadId: parent.threadId,
            taskId: task.id,
            expectedSourceRunId: sourceRunId,
          });
        let capRunId: RunId | undefined;
        if (mode === "undelivered continuation") {
          assert.isUndefined(task.executionTimeoutMs);
          const capped = yield* capRun(child, "Partial output.", { deferPause: true });
          capRunId = capped.id;
          yield* orchestrator.recoverDelegatedTask(child, { completedRunId: capRunId });
          assert.deepInclude(yield* status, { status: "paused", workState: "paused" });
          yield* resume(capRunId, "first");
        }

        const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
        const run = runs.at(-1)!;
        const now = yield* DateTime.now;
        const failed = capRunId !== undefined;
        yield* sink.write({
          commandId: CommandId.make(`command:runtime-reconcile:test:${key}`),
          events: [
            ...(failed
              ? []
              : [
                  events.messageUpdated({
                    id: `event:${key}:report`,
                    runId: run.id,
                    occurredAt: now,
                    payload: messageFixture({
                      id: MessageId.make(`message:${key}:report`),
                      threadId: child,
                      runId: run.id,
                      role: "assistant",
                      text: "Final report.",
                      createdAt: now,
                    }),
                  }),
                ]),
            events.runUpdated({
              id: `event:${key}:run-ended`,
              threadId: child,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: failed ? "failed" : "completed", completedAt: now },
            }),
          ],
        });
        const response = yield* status;
        assert.deepInclude(response, {
          status: mode === "observed" ? "completed" : "running",
          workState: mode === "observed" ? "result_available" : "working",
          summary: mode === "observed" ? "Final report." : null,
          latestTerminalRunId: failed ? null : run.id,
          latestTerminalStatus: failed ? null : "completed",
          resultContextTransferId: null,
        });
        if (mode === "structured" || mode === "review")
          assert.isUndefined(response.structuredResult);
        const observed = { state: "acknowledged", observedByRunId: parent.runId } as const;
        assert.deepEqual(
          (yield* readParent).subagents[0]?.completionDelivery,
          mode === "observed" ? observed : task.completionDelivery,
        );
        yield* orchestrator.recoverDelegatedTask(child, { completedRunId: run.id });
        if (capRunId !== undefined) {
          assert.equal((yield* status).status, "paused");
          yield* resume(capRunId, "retry");
          yield* finishWithOutput(child, "Final report.");
        }
        if (mode === "observed") yield* finish(parent.threadId);
        const settled = yield* readParent;
        assert.equal(settled.subagents[0]?.status, "completed");
        if (mode === "observed") {
          assert.deepEqual(settled.subagents[0]?.completionDelivery, observed);
          assert.isNull(
            settled.runs.find((run) => run.id === parent.runId)?.delegatedCompletion?.delivery ??
              null,
          );
          assert.isFalse(
            settled.messages.some((message) => message.delegatedCompletion !== undefined),
          );
        } else {
          assert.deepEqual(
            settled.runs.find((run) => run.id === parent.runId)?.delegatedCompletion?.delivery
              ?.taskIds,
            [task.id],
          );
          const finished = yield* status;
          assert.deepInclude(finished, {
            status: "completed",
            workState: "result_available",
            summary: "Final report.",
          });
          if (mode === "structured" || mode === "review")
            assert.deepEqual(finished.structuredResult, { status: "missing", sourceRunId: null });
          if (mode === "review") {
            // A missing verdict starts no continuation: the child keeps the one run and its schema.
            const childRecords = yield* orchestrator.getThreadRecords(child, ["runs"]);
            assert.lengthOf(childRecords.runs, 1);
            assert.deepEqual(childRecords.runs[0]?.outputSchema, REVIEW_OUTPUT_SCHEMA);
            assert.equal(finished.summary, "Final report.");
          }
        }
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
        assert.equal(threadShellFromProjection(snapshot.projection).pendingOperatorActionCount, 1);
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
            events.runUpdated({
              id: "event:manual-turn-cap:old-pause-wake",
              threadId: parent.threadId,
              runId: pauseRun.id,
              occurredAt: yield* DateTime.now,
              payload: pauseRun,
            }),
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
            events.runUpdated({
              id: `event:${successor!.id}:server-restart`,
              threadId: child,
              runId: successor!.id,
              occurredAt: crashedAt,
              payload: { ...successor!, status: "cancelled", completedAt: crashedAt },
            }),
          ],
        });
        yield* continueRestartedRun({ threadId: child, sourceRunId: successor!.id }).pipe(
          Effect.provide(
            Layer.merge(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: orchestrator.getThreadRecords,
                dispatch: orchestrator.dispatch,
                recoverDelegatedTask: orchestrator.recoverDelegatedTask,
                isTaskTimeoutClaimed: orchestrator.isTaskTimeoutClaimed,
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
            events.runUpdated({
              id: `event:${restarted.id}:restart-startup-failed`,
              threadId: child,
              runId: restarted.id,
              occurredAt: crashedAt,
              payload: { ...restarted, status: "failed", completedAt: crashedAt },
            }),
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

        const snapshotSent = yield* Deferred.make<void>();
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
              Stream.tap((item) =>
                item.kind === "snapshot" ? Deferred.succeed(snapshotSent, undefined) : Effect.void,
              ),
              // The snapshot carried the ledger, so the first item is the next change to it.
              Stream.filter((item) => item.kind === "run-ledger"),
              Stream.runHead,
            ),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(snapshotSent);
        const now = yield* DateTime.now;
        const providerTurnId = ProviderTurnId.make("turn:late-capped-seat-accounting");
        yield* sink.write({
          events: [
            events.providerTurnUpdated({
              id: "event:late-capped-seat-accounting",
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
            }),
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
        const elevated =
          mode === "runtime"
            ? ({ type: "thread.runtime-mode.set", runtimeMode: "full-access" } as const)
            : ({ type: "thread.interaction-mode.set", interactionMode: "default" } as const);
        yield* orchestrator.dispatch({
          ...narrowed,
          commandId: CommandId.make(`command:turn-cap-${mode}:parent-mode`),
          threadId: parent.threadId,
        });
        const first = yield* capRun(child, "Same partial report");
        const getTask = orchestrator
          .getThreadRecords(parent.threadId, ["subagents"])
          .pipe(Effect.map(({ subagents }) => subagents[0]!));
        const getPauses = orchestrator
          .getThreadRecords(parent.threadId, ["messages"])
          .pipe(
            Effect.map(({ messages }) =>
              messages.filter((message) => message.id.startsWith("message:delegated-task-pause:")),
            ),
          );
        const getRuns = orchestrator
          .getThreadRecords(child, ["runs"])
          .pipe(Effect.map(({ runs }) => runs));
        const task = yield* getTask;
        const resume = (key: string) =>
          orchestrator.dispatch({
            type: "thread.delegatedTask.resume",
            commandId: CommandId.make(`command:turn-cap-${mode}:${key}`),
            threadId: parent.threadId,
            taskId: task.id,
            expectedSourceRunId: first.id,
          });
        assert.equal(task.workState, "paused");
        assert.equal(task.remainingAutoContinuations, 2);
        // The narrowed parent refused the automatic attempt, and that one refusal is recorded.
        assert.equal(task.autoResumePending, false);
        assert.equal(task.pause?.sourceRunId, first.id);
        assert.equal(task.pause?.turnLimit, 9);
        assert.equal(task.pause?.turnCount, 9);
        assert.lengthOf(yield* getRuns, 1);
        assert.lengthOf(yield* getPauses, 1);
        yield* orchestrator.recoverDelegatedTask(child);
        assert.isFalse((yield* getTask).autoResumePending);
        assert.lengthOf(yield* getPauses, 1);
        // Restoring the modes does not revive the recorded refusal.
        yield* orchestrator.dispatch({
          ...elevated,
          commandId: CommandId.make(`command:turn-cap-${mode}:parent-restored`),
          threadId: parent.threadId,
        });
        yield* orchestrator.recoverDelegatedTasks;
        assert.lengthOf(yield* getRuns, 1);
        assert.isFalse((yield* getTask).autoResumePending);
        assert.lengthOf(yield* getPauses, 1);
        // A manual resume still rechecks the parent's limit.
        yield* orchestrator.dispatch({
          ...narrowed,
          commandId: CommandId.make(`command:turn-cap-${mode}:parent-narrowed-again`),
          threadId: parent.threadId,
        });
        yield* orchestrator.dispatch({
          ...narrowed,
          threadId: child,
          commandId: CommandId.make(`command:turn-cap-${mode}:child-narrow-before-elevation`),
        });
        yield* orchestrator.dispatch({
          ...elevated,
          threadId: child,
          commandId: CommandId.make(`command:turn-cap-${mode}:child-elevated-while-paused`),
        });
        const rejected = yield* resume("manual").pipe(Effect.flip);
        assert.equal(rejected._tag, "OrchestratorThreadAboveModeLimitError");
        assert.lengthOf(yield* getRuns, 1);
        yield* orchestrator.dispatch({
          ...narrowed,
          commandId: CommandId.make(`command:turn-cap-${mode}:child-mode`),
          threadId: child,
        });
        yield* resume("manual-allowed");
        const resumed = yield* getRuns;
        assert.lengthOf(resumed, 2);
        // A manual resume without a prompt keeps the earlier text.
        const { messages } = yield* orchestrator.getThreadRecords(child, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: [resumed[1]!.id],
        });
        assert.equal(messages[0]?.text, "Continue the delegated task from where you stopped.");
        const second = yield* capRun(child, "Same partial report", {
          toolStatus: mode === "runtime" ? "failed" : "cancelled",
          evidence: { turnLimit: 9 },
        });
        yield* orchestrator.recoverDelegatedTasks;
        const stopped = yield* getTask;
        assert.equal(stopped.workState, "paused");
        // Repeated output with an unfinished tool made no progress, so the budget left stays.
        assert.equal(stopped.remainingAutoContinuations, 2);
        assert.equal(stopped.pause?.sourceRunId, second.id);
        assert.equal(stopped.pause?.turnLimit, 9);
        assert.isUndefined(stopped.pause?.turnCount);
        assert.isFalse(stopped.autoResumePending);
        assert.lengthOf(yield* getRuns, 2);
        assert.lengthOf(yield* getPauses, 2);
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

  it.effect(
    "continues a capped seat once with the built-in prompt and leaves every other pause to the parent",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const settings = yield* ServerSettings.ServerSettingsService;
        const parent = yield* seed("auto-continuation");
        const waveCommand = request(parent, "auto", "all_settled", 4);
        const budgets = [1, 1, 0, 1];
        const { wave } = yield* orchestrator.dispatch({
          ...waveCommand,
          manifest: {
            ...waveCommand.manifest,
            seats: waveCommand.manifest.seats.map((seat, index) => ({
              ...seat,
              maxAutoContinuations: budgets[index]!,
            })),
          },
        });
        const waveId = wave!.waveId;
        const seat = (index: number) =>
          launch(parent.threadId, waveId, index).pipe(Effect.map(childId));
        const resumable = yield* seat(0);
        const unresumable = yield* seat(1);
        const noBudget = yield* seat(2);
        const disabled = yield* seat(3);
        const taskOf = (childThreadId: ThreadId) =>
          orchestrator
            .getThreadRecords(parent.threadId, ["subagents"])
            .pipe(
              Effect.map(({ subagents }) =>
                subagents.find((task) => task.childThreadId === childThreadId)!,
              ),
            );
        const runsOf = (childThreadId: ThreadId) =>
          orchestrator
            .getThreadRecords(childThreadId, ["runs"])
            .pipe(Effect.map(({ runs }) => runs));
        const pauseMessages = (taskId: NodeId) =>
          orchestrator
            .getThreadRecords(parent.threadId, ["messages"])
            .pipe(
              Effect.map(({ messages }) =>
                messages.filter((message) =>
                  message.id.startsWith(
                    `message:delegated-task-pause:${encodeURIComponent(taskId)}:`,
                  ),
                ),
              ),
            );

        // A resumable first cap continues once, with the built-in prompt and no pause wake.
        const source = yield* capRun(resumable, "Partial report");
        const continued = yield* taskOf(resumable);
        assert.equal(continued.status, "running");
        assert.isFalse(continued.autoResumePending);
        assert.equal(continued.remainingAutoContinuations, 0);
        assert.equal(continued.pause?.remainingContinuations, 2);
        const runs = yield* runsOf(resumable);
        assert.lengthOf(runs, 2);
        const continuation = runs.find((run) => run.id !== source.id)!;
        const { messages } = yield* orchestrator.getThreadRecords(resumable, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: [continuation.id],
        });
        assert.lengthOf(messages, 1);
        assert.equal(messages[0]!.text, AUTO_CONTINUATION_PROMPT);
        assert.isEmpty(yield* pauseMessages(continued.id));

        // A cap the session cannot resume from is the parent's to handle.
        yield* capRun(unresumable, "Partial report", {
          failure: GLM_PRODUCTION_FAILURES.turnLimit,
        });
        const stuck = yield* taskOf(unresumable);
        assert.equal(stuck.workState, "paused");
        assert.isFalse(stuck.autoResumePending);
        assert.equal(stuck.remainingAutoContinuations, 1);
        assert.lengthOf(yield* runsOf(unresumable), 1);
        assert.lengthOf(yield* pauseMessages(stuck.id), 1);

        // So is a cap on a seat without an automatic budget.
        yield* capRun(noBudget, "Partial report");
        const manual = yield* taskOf(noBudget);
        assert.equal(manual.workState, "paused");
        assert.isFalse(manual.autoResumePending);
        assert.isUndefined(manual.remainingAutoContinuations);
        assert.lengthOf(yield* runsOf(noBudget), 1);
        assert.lengthOf(yield* pauseMessages(manual.id), 1);

        // An attempt refused for a disabled provider is recorded, and is not retried later.
        const capped = yield* capRun(disabled, "Partial report", { deferPause: true });
        const { thread: parentThread } = yield* orchestrator.getThreadRecords(parent.threadId, []);
        const projectProvider = (enabled: boolean) =>
          settings.updateSettings({
            projectSettingsOverrides: {
              [parentThread.projectId]: { providerInstances: { [instanceId]: { enabled } } },
            },
          });
        yield* projectProvider(false);
        yield* orchestrator.recoverDelegatedTask(disabled, { completedRunId: capped.id });
        const refused = yield* taskOf(disabled);
        assert.equal(refused.workState, "paused");
        assert.isFalse(refused.autoResumePending);
        assert.equal(refused.remainingAutoContinuations, 1);
        assert.equal(refused.pause?.remainingContinuations, 3);
        assert.lengthOf(yield* runsOf(disabled), 1);
        assert.lengthOf(yield* pauseMessages(refused.id), 1);
        yield* projectProvider(true);
        yield* orchestrator.recoverDelegatedTasks;
        assert.lengthOf(yield* runsOf(disabled), 1);
        assert.isFalse((yield* taskOf(disabled)).autoResumePending);
        assert.lengthOf(yield* pauseMessages(refused.id), 1);

        // The continued run's own cap is final: one wake, and nothing more runs.
        yield* capRun(resumable, "More of the report");
        const final = yield* taskOf(resumable);
        assert.equal(final.workState, "paused");
        assert.isFalse(final.autoResumePending);
        assert.equal(final.pause?.sourceRunId, continuation.id);
        assert.equal(final.pause?.remainingContinuations, 2);
        assert.equal(final.remainingAutoContinuations, 0);
        assert.lengthOf(yield* runsOf(resumable), 2);
        assert.lengthOf(yield* pauseMessages(final.id), 1);
      }),
  );

  it.effect.each(["nothing", "a verdict"] as const)(
    "continues a capped MCP review seat once with its verdict instructions and reports %s",
    (submitted) => {
      const prompts: Array<{ readonly runId: RunId; readonly text: string }> = [];
      // A provider that accepts each turn, records its prompt and then stays quiet.
      const promptAdapter = {
        ...adapter,
        openSession: (session: ProviderAdapter.ProviderAdapterV2OpenSessionInput) =>
          Effect.gen(function* () {
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            const now = yield* DateTime.now;
            return {
              instanceId,
              driver: adapter.driver,
              providerSessionId: session.providerSessionId,
              providerSession: {
                id: session.providerSessionId,
                driver: adapter.driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: session.runtimePolicy.cwd ?? ".",
                model: session.modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: () => Effect.die("unused"),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.sync(() => prompts.push({ runId: turn.runId, text: turn.message.text })),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
          }),
      } as ProviderAdapter.ProviderAdapterV2["Service"];
      const key = `review-cap-${submitted.replaceAll(" ", "-")}`;
      // Provided fresh below: a nested provide would reuse this suite's memoized worker, which
      // opens no provider session.
      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: key },
        ProviderAdapterRegistryTestkit.layerFromAdapters([promptAdapter]),
        {
          databaseLayer: database,
          runEffectWorker: false,
          serverSettingsLayer: settingsLayer,
          wrapProjectionStore: lifecycleOracle.wrapProjectionStore,
        },
      );
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(makeMcpLayer(orchestrator, promptAdapter)),
        );
        const parent = yield* seed(key);
        const scope = mcpScope(parent.threadId);
        // No maxAutoContinuations, outputSchema or wakePolicy: the MCP defaults carry the seat.
        const { waveId } = yield* mcp.delegateWave(scope, {
          clientRequestId: "review-cap",
          tasks: [{ task: "Review the change", title: "Reviewer", role: "review" }],
        });
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        const verdict = {
          verdict: "changes",
          summary: "Two majors",
          blockersCount: 0,
          majorsCount: 2,
          minorsCount: 0,
          findings: [
            { priority: "major", issue: "First gap" },
            { priority: "major", issue: "Second gap" },
          ],
        };
        const source = (yield* runsOf(child))[0]!;
        if (submitted === "a verdict") {
          yield* orchestrator.dispatch({
            type: "run.output.submit",
            commandId: CommandId.make(`command:${parent.threadId}:verdict`),
            threadId: child,
            runId: source.id,
            value: verdict,
          });
        }
        yield* capRun(child, "Partial review");

        // The first resumable cap continues by itself, and the review default reaches both runs.
        const task = yield* taskOfChild(parent.threadId, child);
        assert.equal(task.status, "running");
        assert.isFalse(task.autoResumePending);
        assert.equal(task.remainingAutoContinuations, 0);
        assert.isEmpty(yield* pauseNotices(parent.threadId, task.id));
        const runs = yield* runsOf(child);
        assert.lengthOf(runs, 2);
        const continuation = runs[1]!;
        assert.deepEqual(source.outputSchema, REVIEW_OUTPUT_SCHEMA);
        assert.deepEqual(continuation.outputSchema, REVIEW_OUTPUT_SCHEMA);

        // Only the continuation's start is left to run, so it is the turn the provider receives.
        yield* sql`
          UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'
          WHERE NOT (
            effect_type = 'provider-turn.start'
            AND json_extract(payload_json, '$.runId') = ${continuation.id}
          )
        `;
        assert.isTrue(yield* worker.runOnce());
        assert.lengthOf(prompts, 1);
        assert.equal(prompts[0]!.runId, continuation.id);
        assert.isTrue(
          prompts[0]!.text.endsWith(
            `${AUTO_CONTINUATION_PROMPT}\n\n${outputInstructions(REVIEW_OUTPUT_SCHEMA)}`,
          ),
        );

        // The continued child ends without submitting, so the seat settles and wakes the parent once.
        yield* finishWithOutput(child, "The report in prose.");
        const readParent = orchestrator.getThreadRecords(parent.threadId, ["subagents", "runs"]);
        const getParentRun = readParent.pipe(
          Effect.map(({ runs: parentRuns }) => parentRuns.find((run) => run.id === parent.runId)!),
        );
        // A verdict accepted before the cap outlives the capped run; without one it is missing.
        const structuredResult: DelegatedStructuredResult =
          submitted === "a verdict"
            ? { status: "accepted", sourceRunId: source.id, value: verdict }
            : { status: "missing", sourceRunId: null };
        const settled = yield* readParent;
        assert.equal(settled.subagents[0]?.status, "completed");
        assert.deepEqual(settled.subagents[0]?.structuredResult, structuredResult);
        const status = yield* mcp.taskStatus(scope, { taskId: task.id });
        assert.equal(status.status, "completed");
        assert.deepEqual(status.structuredResult, structuredResult);
        const cohort = (yield* getParentRun).delegatedCompletion;
        assert.equal(cohort?.delivery?.waveNotice?.id, `${waveId}:final`);
        yield* orchestrator.recoverDelegatedTask(child);
        assert.deepEqual((yield* getParentRun).delegatedCompletion, cohort);
        yield* deliver(yield* getParentRun);
        const { messages } = yield* orchestrator.getThreadRecords(parent.threadId, ["messages"]);
        assert.lengthOf(
          messages.filter((message) => message.delegatedCompletion?.waveNoticeId !== undefined),
          1,
        );
        assert.isEmpty(yield* pauseNotices(parent.threadId, task.id));
      }).pipe(Effect.provide(Layer.fresh(layerOver(runtime))));
    },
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
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:followup-cap:child-followup"),
          threadId: child,
          messageId: MessageId.make("message:followup-cap:child-followup"),
          text: "Review the next section.",
        }),
      );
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
});
