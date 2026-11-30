import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as CodexReplay from "effect-codex-app-server/replay";
import {
  type OrchestrationV2ThreadProjection,
  CheckpointId,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  OrchestrationV2ProviderThreadJson,
  ProviderDriverKind,
  ThreadId,
} from "@hobotnica/contracts";

import {
  ClaudeOrchestratorReplayHarness,
  makeClaudeRestartReplayHarness,
} from "../Adapters/ClaudeAdapterV2.testkit.ts";
import { CodexOrchestratorReplayHarness } from "../Adapters/CodexAdapterV2.testkit.ts";
import * as CodexAdapterV2Testkit from "../Adapters/CodexAdapterV2.testkit.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as EffectWorker from "../EffectWorker.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { provideDeterministicTestRuntime } from "./DeterministicRuntime.ts";
import {
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
  materializeFixtureInput,
  type MaterializedOrchestratorFixtureInput,
  PROVIDER_THREAD_RESUME_FIRST_PROMPT,
  PROVIDER_THREAD_RESUME_SECOND_PROMPT,
} from "./fixtures/shared.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertConversationMessageRoles,
  assertRunOrdinals,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypes,
  assertUserMessagesInclude,
  projectionFor,
} from "./fixtures/shared.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioResult,
} from "./OrchestratorScenario.ts";
import {
  layerProviderReplay,
  runOrchestratorV2ProviderReplayScenario,
} from "./ProviderReplayHarness.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  VcsDriver,
  type VcsCheckpointOps,
  type VcsTurnCheckpointOps,
  type VcsTurnTreeSnapshot,
} from "../../vcs/VcsDriver.ts";
import {
  withTurnStartReservation,
  withWorkspaceCleanupReservation,
} from "../../workspace/workspaceLease.ts";
import * as CheckpointOperations from "../CheckpointOperations.ts";
import * as CommandReceiptStore from "../CommandReceiptStore.ts";
import * as EventSink from "../EventSink.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as EventStore from "../EventStore.ts";
import { ProviderSessionManagerV2 } from "../ProviderSessionManager.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as RuntimePolicy from "../RuntimePolicy.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import * as TurnCheckpointService from "../TurnCheckpointService.ts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import {
  layerThreadWorktreeRestore,
  ThreadWorktreeRestore,
} from "../../workspace/restoreMissingWorktree.ts";
import { checkpointWorkspace } from "@hobotnica/provider-testing/replayWorkspace";
import {
  materializeReplayTranscriptWorkspace,
  readProviderReplayTranscript,
} from "@hobotnica/provider-testing/replayTranscript";

const encodeProviderThread = Schema.encodeEffect(OrchestrationV2ProviderThreadJson);

const FIRST_FINAL = "provider thread resume fixture first turn complete";
const SECOND_FINAL = "provider thread resume fixture second turn complete";

const decodeCodexTranscript = Schema.decodeUnknownEffect(
  CodexReplay.CodexAppServerReplayTranscript,
);
const readRawTranscript = Effect.fn("readRecoveryTranscript")(function* (file: URL) {
  return yield* readProviderReplayTranscript(file);
});
const readCodexTranscript = Effect.fn("readCodexRecoveryTranscript")(function* (workspace: string) {
  const transcript = yield* readRawTranscript(
    new URL("./fixtures/provider_thread_resume/codex_transcript.ndjson", import.meta.url),
  );
  return yield* decodeCodexTranscript(materializeReplayTranscriptWorkspace(transcript, workspace));
});
const decodePromptPair = Schema.decodeUnknownEffect(Schema.Tuple([Schema.String, Schema.String]));
const readClaudeSubagentResumeTranscript = Effect.fn("readClaudeSubagentResumeTranscript")(
  function* () {
    return yield* ClaudeOrchestratorReplayHarness.decodeTranscript(
      yield* readRawTranscript(
        new URL(
          "./fixtures/claude_subagent_resume_after_restart/claude_transcript.ndjson",
          import.meta.url,
        ),
      ),
    );
  },
);
/** Remove the subagent's first run so restart cancels it after root settlement; resume carries the restart note. */
const readClaudeCancelledSubagentResumeTranscript = Effect.fn(
  "readClaudeCancelledSubagentResumeTranscript",
)(function* () {
  const recorded = yield* readRawTranscript(
    new URL(
      "./fixtures/claude_subagent_resume_after_restart/claude_transcript.ndjson",
      import.meta.url,
    ),
  );
  const frameField = (index: number, key: string): unknown => {
    const entry = recorded.entries[index];
    return entry?.type === "emit_inbound" && typeof entry.frame === "object" && entry.frame !== null
      ? Reflect.get(entry.frame, key)
      : undefined;
  };
  const indices = recorded.entries.map((_, index) => index);
  const firstSubagentFrame = indices.find(
    (index) => typeof frameField(index, "parent_tool_use_id") === "string",
  );
  const firstOutcome = indices.find(
    (index) => frameField(index, "subtype") === "task_notification",
  );
  const firstExit = recorded.entries.findIndex((entry) => entry.type === "runtime_exit");
  if (firstSubagentFrame === undefined || firstOutcome === undefined || firstExit < 0) {
    throw new Error("Expected the recorded subagent's first run.");
  }
  const entries = recorded.entries
    // A CLI exit settles the task; hold at query.open:2 until the crash snapshot instead.
    .filter(
      (_, index) => (index < firstSubagentFrame || index > firstOutcome) && index !== firstExit,
    )
    .map((entry) => {
      if (entry.type !== "expect_outbound" || entry.label !== "prompt.offer:2") return entry;
      const frame = entry.frame as {
        readonly message: { readonly message: { readonly content: string } };
      };
      return {
        ...entry,
        frame: {
          ...frame,
          message: {
            ...frame.message,
            message: {
              ...frame.message.message,
              content: [
                "Note: the Hobotnica server restarted, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:",
                "- subagent: Audit src/math.ts (id a44c0ed810da9e4f3; resume it with SendMessage to 'a44c0ed810da9e4f3')",
                "",
                "User message:",
                frame.message.message.content,
              ].join("\n"),
            },
          },
        },
      };
    });
  return yield* ClaudeOrchestratorReplayHarness.decodeTranscript({ ...recorded, entries });
});

function splitAfterFirstIdle(materialized: MaterializedOrchestratorFixtureInput) {
  const splitIndex = materialized.steps.findIndex((step) => step.type === "await_thread_idle");
  if (splitIndex < 0) {
    throw new Error("Expected fixture to contain await_thread_idle after the first turn.");
  }

  const phase1Steps = materialized.steps.slice(0, splitIndex + 1);
  const phase2Steps = materialized.steps.slice(splitIndex + 1);
  return {
    phase1Steps,
    phase2Steps,
    phase1Commands: phase1Steps.flatMap((step) => (step.type === "dispatch" ? [step.command] : [])),
    phase2Commands: phase2Steps.flatMap((step) => (step.type === "dispatch" ? [step.command] : [])),
  };
}

describe("orchestrator replay recovery", () => {
  it.effect(
    "resumes a provider-native Codex thread after recreating the orchestrator runtime",
    () =>
      Effect.gen(function* () {
        // Use a throwaway checkpoint workspace; cold full-repo capture exceeds CI wait budgets.
        const workspace = yield* checkpointWorkspace("provider_thread_resume");
        const transcript = yield* readCodexTranscript(workspace);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* Effect.acquireRelease(
          fs.makeTempDirectory({
            prefix: "t3-orchestration-v2-recovery-",
          }),
          (directory) => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.orDie),
        );
        yield* fs.makeDirectory(tempDir, { recursive: true });
        const dbPath = path.join(tempDir, "state.sqlite");
        const driver = yield* CodexReplay.makeReplayDriver(transcript);
        const materialized = yield* materializeFixtureInput({
          scenario: "provider_thread_resume",
          fixtureInput: {
            steps: [
              { type: "message", text: PROVIDER_THREAD_RESUME_FIRST_PROMPT },
              { type: "message", text: PROVIDER_THREAD_RESUME_SECOND_PROMPT },
            ],
          },
          driver: ProviderDriverKind.make("codex"),
          modelSelection: CODEX_MODEL_SELECTION,
        });
        const { phase1Commands, phase1Steps, phase2Commands, phase2Steps } =
          splitAfterFirstIdle(materialized);

        const harness = {
          ...CodexOrchestratorReplayHarness,
          makeProviderAdapterRegistryLayer: () =>
            CodexAdapterV2Testkit.layer({ transcript, driver }),
        };
        const options = {
          databaseLayer: SqlitePersistence.layerFromPath(dbPath).pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        };

        yield* runOrchestratorV2ProviderReplayScenario(
          {
            name: "provider_thread_resume/codex:first-runtime",
            transcript,
            commands: phase1Commands,
            steps: phase1Steps,
            projectionThreadIds: materialized.projectionThreadIds,
            runtimePolicyOverride: { cwd: workspace },
          },
          harness,
          options,
        );

        const result = yield* runOrchestratorV2ProviderReplayScenario(
          {
            name: "provider_thread_resume/codex:second-runtime",
            transcript,
            commands: phase2Commands,
            steps: phase2Steps,
            projectionThreadIds: materialized.projectionThreadIds,
            runtimePolicyOverride: { cwd: workspace },
          },
          harness,
          { ...options, recoverOnStartup: true },
        );

        assertBaseProjection({
          result,
          transcript,
          runCount: 2,
          runStatuses: ["completed", "completed"],
        });
        const projection = projectionFor(result, transcript.scenario);
        assertSemanticProjectionIntegrity(projection);
        assertRunOrdinals(projection, [1, 2]);
        assertConversationMessageRoles(projection, ["user", "assistant", "user", "assistant"]);
        assertTurnItemTypes(projection, ["user_message", "assistant_message"]);
        assertUserMessagesInclude(projection, [
          PROVIDER_THREAD_RESUME_FIRST_PROMPT,
          PROVIDER_THREAD_RESUME_SECOND_PROMPT,
        ]);
        assertAssistantTextIncludes(projection, FIRST_FINAL);
        assertAssistantTextIncludes(projection, SECOND_FINAL);
        assert.lengthOf(projection.providerThreads, 1);
      }).pipe(
        provideDeterministicTestRuntime,
        Effect.provide(
          Layer.merge(IdAllocator.layer, Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
  );

  it.effect("keeps a Claude subagent resumed after a server restart in its own thread", () =>
    Effect.gen(function* () {
      const transcript = yield* readClaudeSubagentResumeTranscript();
      const [launchPrompt, resumePrompt] = yield* decodePromptPair(transcript.metadata?.prompts);
      const workspace = yield* checkpointWorkspace(transcript.scenario);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* Effect.acquireRelease(
        fs.makeTempDirectory({ prefix: "t3-orchestration-v2-claude-recovery-" }),
        (directory) => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.orDie),
      );
      const materialized = yield* materializeFixtureInput({
        scenario: transcript.scenario,
        fixtureInput: {
          steps: [
            { type: "message", text: launchPrompt },
            { type: "message", text: resumePrompt },
          ],
        },
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: CLAUDE_MODEL_SELECTION,
      });
      const { phase1Commands, phase1Steps, phase2Commands, phase2Steps } =
        splitAfterFirstIdle(materialized);
      const { harness, assertComplete } = makeClaudeRestartReplayHarness(transcript);
      const options = {
        databaseLayer: SqlitePersistence.layerFromPath(path.join(tempDir, "state.sqlite")).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      };

      yield* Effect.scoped(
        runOrchestratorV2ProviderReplayScenario(
          {
            name: `${transcript.scenario}:first-runtime`,
            transcript,
            commands: phase1Commands,
            steps: phase1Steps,
            projectionThreadIds: materialized.projectionThreadIds,
            runtimePolicyOverride: { cwd: workspace },
          },
          harness,
          options,
        ),
      );
      const result = yield* Effect.scoped(
        runOrchestratorV2ProviderReplayScenario(
          {
            name: `${transcript.scenario}:second-runtime`,
            transcript,
            commands: phase2Commands,
            steps: phase2Steps,
            projectionThreadIds: materialized.projectionThreadIds,
            runtimePolicyOverride: { cwd: workspace },
          },
          harness,
          { ...options, recoverOnStartup: true },
        ),
      );
      yield* assertComplete;

      const projection = projectionFor(result, transcript.scenario);
      assertSemanticProjectionIntegrity(projection);
      assert.lengthOf(projection.subagents, 1);
      const subagent = projection.subagents[0];
      assert.equal(subagent?.status, "completed");
      const childThreads = [...result.projections.values()].filter(
        (candidate) => candidate.thread.lineage.parentThreadId === projection.thread.id,
      );
      assert.lengthOf(childThreads, 1);
      const child = childThreads[0];
      assert.equal(child?.thread.id, subagent?.childThreadId);
      assert.deepEqual(child?.thread.modelSelection, {
        instanceId: CLAUDE_MODEL_SELECTION.instanceId,
        model: "claude-sonnet-5",
      });

      const conversation = (child?.turnItems ?? [])
        .toSorted((left, right) => left.ordinal - right.ordinal)
        .flatMap((item) =>
          item.type === "user_message" || item.type === "assistant_message"
            ? [`${item.type === "user_message" ? "user" : "assistant"}:${item.text}`]
            : [],
        );
      const launchTask = conversation[0];
      assert.deepEqual(
        conversation.map((entry) => entry.slice(0, entry.indexOf(":"))),
        ["user", "assistant", "user", "assistant"],
      );
      assert.include(launchTask, "Your job is just the file");
      assert.include(conversation[1], "is 1 line long");
      assert.include(conversation[2], "Look again at");
      assert.include(conversation[3], "Bug/edge case found and fixed");
      const childCommands = (child?.turnItems ?? []).filter(
        (item) => item.type === "command_execution",
      );
      assert.lengthOf(childCommands, 3);
      assert.isFalse(
        projection.turnItems.some(
          (item) => item.type === "assistant_message" && item.text.includes("Bug/edge case found"),
        ),
        "the resumed subagent's reply leaked into the parent thread",
      );
    }).pipe(
      provideDeterministicTestRuntime,
      Effect.provide(
        Layer.merge(IdAllocator.layer, Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
  it.effect("reopens the thread of a Claude subagent the restart cancelled when resumed", () =>
    Effect.gen(function* () {
      const transcript = yield* readClaudeCancelledSubagentResumeTranscript();
      const [launchPrompt, resumePrompt] = yield* decodePromptPair(transcript.metadata?.prompts);
      const workspace = yield* checkpointWorkspace(transcript.scenario);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* Effect.acquireRelease(
        fs.makeTempDirectory({ prefix: "t3-orchestration-v2-claude-recovery-" }),
        (directory) => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.orDie),
      );
      const materialized = yield* materializeFixtureInput({
        scenario: transcript.scenario,
        fixtureInput: {
          steps: [
            { type: "message", text: launchPrompt },
            { type: "message", text: resumePrompt },
          ],
        },
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: CLAUDE_MODEL_SELECTION,
      });
      const { phase1Commands, phase1Steps, phase2Commands, phase2Steps } =
        splitAfterFirstIdle(materialized);
      const { harness, assertComplete } = makeClaudeRestartReplayHarness(transcript);
      const options = {
        databaseLayer: SqlitePersistence.layerFromPath(path.join(tempDir, "state.sqlite")).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      };
      const childThreadOf = (result: OrchestratorV2ScenarioResult, parentThreadId: ThreadId) =>
        [...result.projections.values()].find(
          (candidate) => candidate.thread.lineage.parentThreadId === parentThreadId,
        );
      const childRootStatus = (child: OrchestrationV2ThreadProjection | undefined) =>
        child?.nodes.find((node) => node.kind === "root_turn" && node.runId === null)?.status;

      const snapshotPath = path.join(tempDir, "restart-state.sqlite");
      const beforeScenario = {
        name: `${transcript.scenario}:cancelled-first-runtime`,
        transcript,
        commands: phase1Commands,
        steps: phase1Steps,
        projectionThreadIds: materialized.projectionThreadIds,
        runtimePolicyOverride: { cwd: workspace },
      };
      const before = yield* Effect.scoped(
        Effect.gen(function* () {
          const result = yield* runOrchestratorV2Scenario(beforeScenario);
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* worker.drain();
          // Preserve the orphan before scoped teardown settles its provider work.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`VACUUM INTO ${snapshotPath}`;
          return result;
        }).pipe(
          Effect.provide(
            Layer.merge(
              layerProviderReplay(beforeScenario, harness, options),
              options.databaseLayer,
            ),
          ),
        ),
      );
      const settled = projectionFor(before, transcript.scenario);
      assert.equal(settled.subagents[0]?.status, "running");
      assert.equal(childRootStatus(childThreadOf(before, settled.thread.id)), "running");

      const result = yield* Effect.scoped(
        runOrchestratorV2ProviderReplayScenario(
          {
            name: `${transcript.scenario}:cancelled-second-runtime`,
            transcript,
            commands: phase2Commands,
            steps: phase2Steps,
            projectionThreadIds: materialized.projectionThreadIds,
            runtimePolicyOverride: { cwd: workspace },
          },
          harness,
          {
            databaseLayer: SqlitePersistence.layerFromPath(snapshotPath).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
            recoverOnStartup: true,
            continueThreadsAfterServerUpdate: false,
          },
        ),
      );
      yield* assertComplete;

      const projection = projectionFor(result, transcript.scenario);
      assertSemanticProjectionIntegrity(projection);
      assert.equal(projection.subagents[0]?.status, "completed");
      const child = childThreadOf(result, projection.thread.id);
      assert.equal(child?.thread.id, projection.subagents[0]?.childThreadId);
      assert.equal(childRootStatus(child), "completed");
      const conversation = (child?.turnItems ?? [])
        .toSorted((left, right) => left.ordinal - right.ordinal)
        .flatMap((item) =>
          item.type === "user_message" || item.type === "assistant_message"
            ? [`${item.type === "user_message" ? "user" : "assistant"}:${item.text}`]
            : [],
        );
      assert.deepEqual(
        conversation.map((entry) => entry.slice(0, entry.indexOf(":"))),
        ["user", "user", "assistant"],
      );
      assert.include(conversation[0], "Your job is just the file");
      assert.include(conversation[1], "Look again at");
      assert.include(conversation[2], "Bug/edge case found and fixed");
      assert.lengthOf(
        (child?.turnItems ?? []).filter((item) => item.type === "command_execution"),
        2,
      );
    }).pipe(
      provideDeterministicTestRuntime,
      Effect.provide(
        Layer.merge(IdAllocator.layer, Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
});

it.effect("hydrates a checkpoint repair fence for startup and refuses overlapping mutations", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const nested = path.join(root, "nested");
    const missing = path.join(root, "missing");
    yield* fs.makeDirectory(nested);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_checkpoint_operations
        (request_id, thread_id, kind, phase, journal_json)
      VALUES ('pending-rewind', 'thread', 'rewind', 'repair_required', ${JSON.stringify({
        request: { type: "rewind", runId: "run", expectedLatestRunId: "run" },
        roots: [nested],
        cwd: root,
        checkpointId: "checkpoint",
        repositories: [],
        affectedRunIds: ["run"],
        repairFrom: "restoring",
      })})
    `;
    const entering = yield* Deferred.make<void>();
    const start = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          CheckpointOperations.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerConfig.layerTest(root, { prefix: "hobotnica-repair-fence-" }),
                Layer.mock(VcsDriver)({
                  checkpoints: {} as VcsCheckpointOps,
                  turnCheckpoints: {} as VcsTurnCheckpointOps,
                }),
                Layer.mock(EventSink.EventSinkV2)({}),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
                Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({}),
                Layer.mock(RuntimePolicy.RuntimePolicyV2)({}),
                Layer.mock(TurnCheckpointService.TurnCheckpointService)({}),
                IdAllocator.layer,
                ThreadCommandExecutor.layer,
              ),
            ),
          ),
        );
        const start = yield* withTurnStartReservation(
          fs,
          path,
          nested,
          Deferred.succeed(entering, undefined),
        ).pipe(Effect.forkDetach({ startImmediately: true }));
        const cleanup = yield* withWorkspaceCleanupReservation(
          fs,
          path,
          root,
          Effect.die("Cleanup entered a fenced task folder"),
        ).pipe(Effect.result);
        assert.equal(cleanup._tag, "Failure");
        if (cleanup._tag === "Failure") {
          assert.equal(cleanup.failure._tag, "WorkspaceCheckpointFenceError");
        }
        const restore = yield* ThreadWorktreeRestore.pipe(
          Effect.provide(
            layerThreadWorktreeRestore.pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(root, { prefix: "hobotnica-fenced-restore-" }),
                  Layer.mock(ProjectService.ProjectService)({}),
                  Layer.mock(ServerSettings.ServerSettingsService)({}),
                  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
                  Layer.mock(TaskFolders.TaskFolders)({
                    find: () =>
                      Effect.succeed({
                        root,
                        projectId: ProjectId.make("project"),
                        projectRoot: root,
                        anchor: root,
                        projectPath: missing,
                        projectIsWorktree: true,
                        repositories: [],
                      }),
                    restore: () => Effect.die("Recreation entered a fenced task folder"),
                  }),
                ),
              ),
            ),
          ),
        );
        const blocked = yield* restore
          .restore({
            id: ThreadId.make("send-on-peer"),
            projectId: ProjectId.make("project"),
            worktreePath: missing,
            branch: "feature",
          })
          .pipe(Effect.result);
        assert.equal(blocked._tag, "Failure");
        if (blocked._tag === "Failure") {
          assert.equal(blocked.failure._tag, "WorkspaceCheckpointFenceError");
        }
        assert.isFalse(yield* fs.exists(missing));
        assert.isFalse(yield* Deferred.isDone(entering));
        return start;
      }),
    );
    yield* Fiber.join(start);
  }).pipe(
    Effect.provide(
      SqlitePersistence.layerMemory.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

const checkpointRecoveryScenarios = [
  "interrupted restore",
  "prepared divergence",
  "invalid path",
  "claimed start",
  "retained fork pin",
] as const;

it.effect.each(checkpointRecoveryScenarios)(
  "keeps the checkpoint fence and recovery journal consistent after %s",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const nested = path.join(root, "module");
      yield* fs.makeDirectory(nested);
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const providerSessions = yield* ProviderSessionManagerV2;
      const sink = yield* EventSink.EventSinkV2;
      const midway = yield* Deferred.make<void>();
      const oid = (digit: string) => digit.repeat(40);
      const target = {
        headOid: oid("a"),
        headRef: "refs/heads/main",
        indexTreeOid: oid("b"),
        worktreeTreeOid: oid("c"),
      };
      const preimage = { ...target, indexTreeOid: oid("d"), worktreeTreeOid: oid("e") };
      const snapshots = new Map<string, VcsTurnTreeSnapshot>([
        [root, preimage],
        [nested, preimage],
      ]);
      const inventory = [root, nested].map((cwd, index) => ({
        id: `repository-${index + 1}`,
        checkout: { cwd, gitDir: path.join(cwd, ".git"), commonDir: path.join(cwd, ".git") },
        target,
        preimage,
      }));
      let releasedPins = 0;
      const turnCheckpoints = {
        repository: (cwd) =>
          Effect.succeed(inventory.find(({ checkout }) => checkout.cwd === cwd)?.checkout ?? null),
        submodules: (cwd) => Effect.succeed(cwd === root ? [nested] : []),
        capture: ({ repository }) => Effect.succeed(snapshots.get(repository.cwd)!),
        restore: ({ repository }) =>
          repository.cwd === root
            ? Effect.sync(() => {
                snapshots.set(root, target);
              })
            : Effect.sync(() => {
                snapshots.set(nested, { ...preimage, worktreeTreeOid: target.worktreeTreeOid });
              }).pipe(
                Effect.andThen(Deferred.succeed(midway, undefined)),
                Effect.andThen(Effect.never),
              ),
        removePin: () =>
          Effect.sync(() => {
            releasedPins++;
          }),
        removeUnsealed: () => Effect.die("preparation already completed"),
        pinSnapshot: () => Effect.die("preparation already completed"),
        forkWorktree: () => Effect.die("no fork"),
        removeForkWorktree: () => Effect.die("no fork cleanup"),
        files: () => Effect.die("no diff"),
        patch: () => Effect.die("no diff"),
      } satisfies VcsTurnCheckpointOps;
      const checkpoints = yield* CheckpointOperations.CheckpointOperations.pipe(
        Effect.provide(
          CheckpointOperations.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerConfig.layerTest(root, { prefix: "hobotnica-repair-journal-" }),
                Layer.mock(VcsDriver)({
                  checkpoints: {} as VcsCheckpointOps,
                  turnCheckpoints,
                }),
                Layer.mock(RuntimePolicy.RuntimePolicyV2)({
                  resolve: () =>
                    Effect.succeed({
                      cwd: root,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    }),
                }),
                Layer.mock(TurnCheckpointService.TurnCheckpointService)({
                  readManifest: () =>
                    Effect.succeed({
                      checkpointId: CheckpointId.make("rewind-checkpoint"),
                      manifest: {
                        cwd: root,
                        repositories: inventory.map(({ id, checkout }) => ({
                          id,
                          name: id,
                          checkout,
                          before: target,
                          after: target,
                        })),
                      },
                    }),
                }),
                ThreadCommandExecutor.layer,
                CommandReceiptStore.layer,
                IdAllocator.layer,
              ),
            ),
          ),
        ),
      );
      const threadId = ThreadId.make("repair-rewind-thread");
      const requestId = CommandId.make("repair-rewind");
      const modelSelection = CODEX_MODEL_SELECTION;
      const providerThreadId = ProviderThreadId.make("rewound-native-thread");
      const now = yield* DateTime.now;
      const recordedRun = (ordinal: number, ended: number) => ({
        id: RunId.make(`run-${ordinal}`),
        threadId,
        ordinal: ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`message-${ordinal}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: DateTime.add(now, { seconds: ended }),
        contextHandoffId: null,
      });
      const old = recordedRun(3, 1);
      const selected = recordedRun(2, 2);
      const queued = recordedRun(1, 3);
      yield* sink.write({
        events: [
          {
            id: EventId.make("repair-thread"),
            threadId,
            occurredAt: now,
            type: "thread.created",
            payload: {
              id: threadId,
              projectId: ProjectId.make("repair-project"),
              title: "Repair a checkpoint",
              createdBy: "user",
              creationSource: "web",
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: root,
              activeProviderThreadId: providerThreadId,
              forkedFrom: null,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              deletedAt: null,
              settledOverride: null,
              settledAt: null,
              snoozedUntil: null,
              snoozedAt: null,
              lastVisitedAt: null,
            },
          },
          ...[old, selected, queued].map((run) => ({
            id: EventId.make(`event-${run.id}`),
            threadId,
            runId: run.id,
            occurredAt: now,
            type: "run.created" as const,
            payload: run,
          })),
        ],
      });
      if (scenario === "claimed start") {
        const claimed = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const entered = yield* Deferred.make<void>();
        const commandId = CommandId.make("claimed-provider-start");
        yield* outbox.enqueue([
          {
            id: "claimed-provider-start",
            commandId,
            threadId,
            request: { type: "provider-turn.start", runId: queued.id },
          },
        ]);
        const startup = yield* Effect.gen(function* () {
          const effect = Option.getOrThrow(yield* outbox.claimNext({ workerId: "startup-worker" }));
          assert.equal(effect.request.type, "provider-turn.start");
          yield* Deferred.succeed(claimed, undefined);
          yield* Deferred.await(proceed);
          yield* withTurnStartReservation(fs, path, root, Deferred.succeed(entered, undefined));
          yield* outbox.succeed({ effectId: effect.id, workerId: "startup-worker" });
        }).pipe(Effect.forkChild);
        yield* Deferred.await(claimed);
        const result = yield* checkpoints
          .request({
            threadId,
            commandId: requestId,
            operation: {
              type: "fork",
              runId: selected.id,
              targetThreadId: ThreadId.make("target-fork"),
            },
          })
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") assert.equal(result.failure.code, "conflict");
        assert.deepEqual(
          yield* sql`SELECT request_id FROM orchestration_v2_checkpoint_operations`,
          [],
        );
        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.join(startup);
        assert.isTrue(yield* Deferred.isDone(entered));
        const accepted = yield* checkpoints.request({
          threadId,
          commandId: requestId,
          operation: {
            type: "fork",
            runId: selected.id,
            targetThreadId: ThreadId.make("target-fork"),
          },
        });
        assert.equal(accepted.requestId, requestId);
        return;
      }
      if (scenario === "retained fork pin") {
        yield* sql`INSERT INTO orchestration_v2_turn_checkpoints
        (thread_id, run_id, scope_id, checkpoint_id, state, manifest_json, capture_session)
        VALUES (${threadId}, ${selected.id}, 'scope', 'retained-pin', 'ready', ${JSON.stringify({
          repositories: inventory.map(({ id, checkout }) => ({ id, checkout, after: target })),
        })}, 'capture-session')
      `;
        const source = yield* projections.getThread(threadId);
        const forkId = ThreadId.make("retaining-fork");
        const fork = {
          ...source,
          id: forkId,
          forkedFrom: { type: "run" as const, threadId, runId: selected.id },
        };
        yield* sink.write({
          events: [
            {
              id: EventId.make("retaining-fork-created"),
              type: "thread.created",
              threadId: forkId,
              occurredAt: now,
              payload: fork,
            },
            {
              id: EventId.make("pin-source-deleted"),
              type: "thread.deleted",
              threadId,
              occurredAt: now,
              payload: { ...source, deletedAt: now },
            },
          ],
        });
        yield* checkpoints.cleanup(threadId);
        assert.equal(releasedPins, 0);
        yield* sink.write({
          events: [
            {
              id: EventId.make("retaining-fork-deleted"),
              type: "thread.deleted",
              threadId: forkId,
              occurredAt: now,
              payload: { ...fork, deletedAt: now },
            },
          ],
        });
        yield* checkpoints.cleanup(threadId);
        assert.equal(releasedPins, inventory.length);
        return;
      }
      const driver = ProviderDriverKind.make("codex");
      const pointer = yield* encodeProviderThread({
        id: providerThreadId,
        driver,
        providerInstanceId: modelSelection.instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        status: "idle",
        nativeThreadRef: { driver, nativeId: "native", strength: "strong" },
        nativeConversationHeadRef: null,
        firstRunOrdinal: old.ordinal,
        lastRunOrdinal: old.ordinal,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      });
      const phase = scenario === "interrupted restore" ? "restoring" : "prepared";
      yield* sql`INSERT INTO orchestration_v2_checkpoint_operations
      (request_id, thread_id, kind, phase, journal_json)
      VALUES (${requestId}, ${threadId}, 'rewind', ${phase}, ${JSON.stringify({
        request: { type: "rewind", runId: selected.id, expectedLatestRunId: queued.id },
        roots:
          scenario === "invalid path" ? [root, nested, path.join(root, ".t3")] : [root, nested],
        cwd: root,
        checkpointId: "rewind-checkpoint",
        repositories: inventory,
        affectedRunIds: [selected.id, queued.id],
        retainedRunId: old.id,
        providerThread: pointer,
      })})
    `;
      const apply = checkpoints.apply(requestId, {
        providerSessions,
        dispatch: () => Effect.die("unexpected fork"),
      });
      if (scenario === "interrupted restore") {
        const running = yield* apply.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(midway);
        yield* Fiber.interrupt(running);
        assert.deepEqual(snapshots.get(root), target);
      } else if (scenario === "prepared divergence") {
        snapshots.set(nested, { ...preimage, worktreeTreeOid: oid("f") });
      }
      yield* apply.pipe(Effect.provideService(HostProcess.HomeDirectory, root));
      assert.equal(
        (yield* projections.getThread(threadId)).checkpointOperation?.phase,
        "repair_required",
      );
      assert.equal(releasedPins, 0);
      snapshots.set(nested, target);
      yield* checkpoints.request({
        threadId,
        commandId: CommandId.make("resume-rewind"),
        operation: { type: "resume", requestId },
      });
      if (scenario !== "interrupted restore") {
        assert.equal(
          (yield* projections.getThread(threadId)).checkpointOperation?.phase,
          "prepared",
        );
        return;
      }
      yield* TestClock.adjust("4 seconds");
      yield* apply;
      const final = yield* projections.getThreadRecords(threadId, ["runs"]);
      assert.equal(final.thread.checkpointOperation?.phase, "completed");
      assert.deepEqual(
        final.runs.filter(({ status }) => status === "rolled_back").map(({ id }) => id),
        [queued.id, selected.id],
      );
      for (const original of [selected, queued]) {
        const rolled = final.runs.find(({ id }) => id === original.id);
        assert.deepEqual(rolled?.completedAt, original.completedAt);
        assert.exists(rolled?.rolledBackAt);
      }
      assert.equal(releasedPins, 2);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          EventSink.layer.pipe(
            Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
          ),
          Layer.mock(ProviderSessionManagerV2)({ shutdown: Effect.void }),
          EffectOutbox.layer,
        ).pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);
