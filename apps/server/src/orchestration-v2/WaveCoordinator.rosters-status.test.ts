import { layerTestSubagentActivity } from "../mcp/McpToolAccess.testkit.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  EnvironmentId,
  isDelegatedAppThread,
  type ServerProvider,
  TeamRoster,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ContextTransferId,
  RunId,
  OrchestratorMcpDelegateWaveInput,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as Tracer from "effect/Tracer";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { stableCommandId } from "../mcp/orchestrator/access.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadManagementServiceTestkit from "./ThreadManagementService.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import { rootTurnRunning } from "./ProviderTurnStartService.testkit.ts";
import { matchedRosterContext } from "./MatchedRosterContext.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import { REVIEW_OUTPUT_SCHEMA } from "./runOutput.ts";
import * as SubagentActivityHub from "./SubagentActivityHub.ts";
import * as WaveCoordinator from "./WaveCoordinator.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { commands, events, subagentFixture } from "./testkit/OrchestrationBuilders.ts";

import {
  lifecycleOracle,
  encodeCapabilities,
  instanceId,
  modelSelection,
  decodeSeatTarget,
  altInstanceId,
  adapter,
  altAdapter,
  readOnlyInstanceId,
  readOnlyAdapter,
  glmInstanceId,
  glmAdapter,
  database,
  layerTest,
  seed,
  request,
  launch,
  finish,
  fullTask,
  compactTask,
  finishWithOutput,
  capRun,
  childId,
  mcpScope,
  makeMcpLayer,
} from "./WaveCoordinator.testkit.ts";

afterAll(lifecycleOracle.assertLegal);

it.effect(
  "freezes the parent digest for wave seats without changing wave order or child identity",
  () =>
    Effect.gen(function* () {
      const instances = [instanceId];
      const adapters = ProviderAdapterRegistryTestkit.layerFromAdapters([adapter]);
      const settings = ServerSettings.layerTest({});
      const snapshots = (spent: readonly ProviderInstanceId[]) =>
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
          }));
        });
      const providers = yield* Ref.make(yield* snapshots([]));
      const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Ref.get(providers),
        runtimeModeLimits: () => Effect.succeed([]),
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
                    getUsageLimitObservations: () => Effect.succeed([]),
                    replayDelegatedTaskRequest: orchestrator.replayDelegatedTaskRequest,
                    hasReceipt: (commandId) =>
                      receipts.getByCommandId(commandId).pipe(
                        Effect.map(Option.isSome),
                        Effect.orElseSucceed(() => false),
                      ),
                    delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
                    isTaskTimeoutClaimed: orchestrator.isTaskTimeoutClaimed,
                    getWave: orchestrator.getWave,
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
          { remainingPercent: 50 },
        );
        const encodedCapabilities = yield* encodeCapabilities(capabilities);
        assert.notInclude(encodedCapabilities, "Raw Account Name");
        assert.notInclude(encodedCapabilities, "person@example.test");
        const input = {
          clientRequestId: "balanced",
          sharedContext: "Base v1. Setup complete. Return paths, check results and risks.",
          contextMode: "parent_digest" as const,
          maxParallel: 1,
          tasks: [
            { task: "Edit only ledger.test.ts. Assert duplicate usage leaves 800 uncached." },
            {
              task: "Read only. Trace cached counts in Popover.tsx.",
              target: { driverKind: adapter.driver },
            },
            { task: "Read only. Check links in README.md." },
            {
              task: "Read only. Check units in usage.md.",
              target: { providerInstanceId: instanceId },
            },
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
          assert.deepEqual(
            briefs.map((brief) => brief?.split("\n\nParent conversation digest:")[0]),
            input.tasks.map(
              ({ task }) => `${task}\n\nShared wave context:\n${input.sharedContext}`,
            ),
          );
          for (const brief of briefs) {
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
          decoded.map(({ modelSelection }) => modelSelection.instanceId),
          [instanceId, instanceId, instanceId, instanceId],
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
        assert.equal((yield* readSelection(second)).instanceId, instanceId);
        yield* sql`
        UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost-worker'
        WHERE effect_id = ${releaseId}
      `;
        assert.equal((yield* outbox.reconcileAfterProcessLoss()).requeued, 1);
        assert.isTrue(yield* worker.runOnce());
        assert.equal((yield* members)[1]!.thread_id, second);
        assert.lengthOf((yield* orchestrator.getThreadProjection(parent.threadId)).subagents, 2);

        yield* finish(second);
        for (const seat of [2, 3])
          yield* finish(childId(yield* launch(parent.threadId, waveId, seat)));
        assert.include(yield* sink.waves!.find(parent.threadId, { waveId }), {
          status: "settled",
          settled_members: 4,
        });

        yield* Ref.set(providers, yield* snapshots([]));
        const standalone = {
          clientRequestId: "quota-standalone",
          task: "Independently recheck ledger.test.ts on v2. Verify the new total.",
          role: "review" as const,
          contextMode: "parent_digest" as const,
          target: { providerInstanceId: instanceId },
        };
        const task = yield* mcp.delegateTask(scope, standalone);
        assert.equal(task.providerInstanceId, instanceId);
        assert.notInclude(
          (yield* members).map((row) => row.thread_id),
          task.childThreadId,
        );
        const records = yield* orchestrator.getThreadRecords(task.childThreadId!, ["messages"]);
        assert.include(records.messages[0]?.text, standalone.task);
        assert.notInclude(records.messages[0]?.text, input.sharedContext);
        assert.include(records.messages[0]?.text, "Later parent progress");
        assert.notInclude(records.messages[0]?.text, "shell-secret");
        assert.notInclude(records.messages[0]?.text, "stdout-secret");
        yield* writeActivity("after-standalone", "Unrelated newer progress");
        assert.equal((yield* mcp.delegateTask(scope, standalone)).taskId, task.taskId);
        for (const changed of [
          { task: "A different brief" },
          { outputSchema: { type: "null" } },
          { target: { providerInstanceId: instanceId, model: modelSelection.model } },
        ]) {
          const conflict = yield* mcp
            .delegateTask(scope, { ...standalone, ...changed })
            .pipe(Effect.flip);
          assert.equal(conflict.code, "invalid_request");
          assert.include(conflict.message, "different input");
        }
        const replayed = yield* orchestrator.getThreadRecords(task.childThreadId!, ["messages"]);
        assert.deepEqual(replayed.messages, records.messages);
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

it.layer(layerTest)("durable wave coordinator: rosters and status", (it) => {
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
        // GLM does not enforce read-only access; the pool does.
        const glmProvider: ServerProvider = {
          ...provider,
          instanceId: glmInstanceId,
          driver: glmAdapter.driver,
          models: [{ ...provider.models[0]!, slug: "glm-5.4", name: "GLM-5.4" }],
        };
        const readOnlyProvider: ServerProvider = {
          ...provider,
          instanceId: readOnlyInstanceId,
          models: [{ ...provider.models[0]!, slug: "pool-model", name: "pool-model" }],
        };
        const providers = Effect.succeed([provider, altProvider, glmProvider, readOnlyProvider]);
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
        const usageLimitObservations: Array<ProjectionStore.ProjectionUsageLimitObservation> = [];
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
                getWave: orchestrator.getWave,
                getUsageLimitObservations: () => Effect.succeed(usageLimitObservations),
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
              ProviderAdapterRegistryTestkit.layerFromAdapters([
                adapter,
                altAdapter,
                glmAdapter,
                readOnlyAdapter,
              ]),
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
          assert.include(unavailable.message, 'seatIndex 1 "Unavailable"');
          assert.notInclude(unavailable.message, "Seat 2");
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
            // The default driver does not enforce read-only access, so its seats can still write.
            assert.include(result.warnings?.[0], 'Use isolation: "worktree"');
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
          // A multi-seat GLM review sharing the checkout warns; an enforcing driver's does not.
          const glmReview = yield* mcp.delegateWave(scope, {
            clientRequestId: "glm-review",
            tasks: [
              { task: "Review A", role: "review", target: { providerInstanceId: glmInstanceId } },
              { task: "Review B", role: "review", target: { providerInstanceId: glmInstanceId } },
            ],
          });
          assert.lengthOf(glmReview.warnings ?? [], 1);
          assert.include(
            glmReview.warnings?.[0],
            "2 wave seats can share this checkout concurrently (seatIndex 0, seatIndex 1).",
          );
          const enforcedReview = yield* mcp.delegateWave(scope, {
            clientRequestId: "enforced-review",
            tasks: [
              {
                task: "Review A",
                role: "review",
                target: { providerInstanceId: readOnlyInstanceId },
              },
              {
                task: "Review B",
                role: "review",
                target: { providerInstanceId: readOnlyInstanceId },
              },
            ],
          });
          assert.isUndefined(enforcedReview.warnings);
          // Only the seat that can write counts toward concurrent sharing.
          const mixedEnforced = yield* mcp.delegateWave(scope, {
            clientRequestId: "mixed-enforced-review",
            tasks: [
              {
                task: "Review A",
                role: "review",
                target: { providerInstanceId: readOnlyInstanceId },
              },
              { task: "Review B", role: "review", target: { providerInstanceId: glmInstanceId } },
            ],
          });
          assert.isUndefined(mixedEnforced.warnings);
          const mixedThree = yield* mcp.delegateWave(scope, {
            clientRequestId: "mixed-three-review",
            tasks: [
              {
                task: "Review A",
                role: "review",
                target: { providerInstanceId: readOnlyInstanceId },
              },
              { task: "Review B", role: "review", target: { providerInstanceId: glmInstanceId } },
              { task: "Review C", role: "review", target: { providerInstanceId: glmInstanceId } },
            ],
          });
          assert.lengthOf(mixedThree.warnings ?? [], 1);
          assert.include(
            mixedThree.warnings?.[0],
            "2 wave seats can share this checkout concurrently (seatIndex 1, seatIndex 2).",
          );
          assert.notInclude(mixedThree.warnings?.[0], "seatIndex 0");
          const wide = yield* mcp.delegateWave(scope, {
            clientRequestId: "wide-research",
            tasks: Array.from({ length: 60 }, (_, index) => ({
              task: `Inspect area ${index + 1}`,
              role: "research" as const,
            })),
          });
          assert.equal(wide.memberCount, 60);
          assert.lengthOf(wide.warnings ?? [], 1);
          assert.include(
            wide.warnings?.[0],
            "60 wave seats can share this checkout concurrently (seatIndex 0, seatIndex 1, seatIndex 2 and 57 more).",
          );
          assert.notInclude(wide.warnings?.[0], "seatIndex 3");

          // An observed usage-limit reset warns once per instance and model, listing its seats.
          const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
          usageLimitObservations.push({
            providerInstanceId: instanceId,
            model: modelSelection.model,
            limitedUntil: resetAt,
          });
          const limitWarning = `${instanceId}/${modelSelection.model} hit its usage limit and resets at ${resetAt}. Delegations to it will likely fail before then; pick another target.`;
          // One seat at a time shares no checkout, so the limit warning stands alone.
          const fiveLimited = yield* mcp.delegateWave(scope, {
            clientRequestId: "limited-five",
            maxParallel: 1,
            tasks: Array.from({ length: 5 }, (_, index) => ({ task: `Inspect area ${index + 1}` })),
          });
          assert.deepEqual(fiveLimited.warnings, [
            `seatIndex 0, seatIndex 1, seatIndex 2 and 2 more: ${limitWarning}`,
          ]);
          const labelled = yield* mcp.delegateWave(scope, {
            clientRequestId: "limited-labelled",
            maxParallel: 1,
            tasks: [{ task: "Review auth", title: "Review auth" }, { task: "Review B" }],
          });
          assert.deepEqual(labelled.warnings, [
            `seatIndex 0 "Review auth", seatIndex 1: ${limitWarning}`,
          ]);
          // Only the seats on the limited model are listed.
          const mixedLimited = yield* mcp.delegateWave(scope, {
            clientRequestId: "limited-mixed",
            maxParallel: 1,
            tasks: [
              { task: "Review A" },
              {
                task: "Review B",
                target: { providerInstanceId: altInstanceId, model: "alt-model" },
              },
              { task: "Review C" },
            ],
          });
          assert.deepEqual(mixedLimited.warnings, [`seatIndex 0, seatIndex 2: ${limitWarning}`]);
          // A replay returns the admitted wave without computing a warning again.
          const replayed = yield* mcp.delegateWave(scope, {
            clientRequestId: "limited-five",
            maxParallel: 1,
            tasks: Array.from({ length: 5 }, (_, index) => ({ task: `Inspect area ${index + 1}` })),
          });
          assert.isUndefined(replayed.warnings);
          assert.equal(replayed.waveId, fiveLimited.waveId);
          usageLimitObservations.length = 0;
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
          const sharedContext = "s".repeat(20_000);
          const sharedContextWave = yield* mcp.delegateWave(scope, {
            clientRequestId: "shared-context",
            tasks: [{ task: "Inspect" }],
            sharedContext,
          });
          const sharedContextMembers = yield* sink.waves!.memberDetails(sharedContextWave.waveId);
          assert.include(
            sharedContextMembers[0]?.resolved_brief,
            `Shared wave context:\n${sharedContext}`,
          );
          const sharedContextTooHeavy = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "shared-context-too-heavy",
              tasks: Array.from({ length: 100 }, () => ({ task: "Inspect" })),
              sharedContext: "x".repeat(32_000),
            })
            .pipe(Effect.flip);
          assert.equal(sharedContextTooHeavy.code, "invalid_request");
          assert.include(sharedContextTooHeavy.message, "2000000 UTF-8 bytes");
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
          // A GLM review seat beside an enforcing one still hears about the busy checkout.
          const busyMixed = yield* mcp.delegateWave(scope, {
            clientRequestId: "busy-mixed-review",
            tasks: [
              {
                task: "Review A",
                role: "review",
                target: { providerInstanceId: readOnlyInstanceId },
              },
              { task: "Review B", role: "review", target: { providerInstanceId: glmInstanceId } },
            ],
          });
          assert.deepEqual(busyMixed.warnings, checkout.warnings);
          const sharedContextV2 = "Base changed to v2. Verify stale v1 assumptions.";
          const seatBriefs = ["Check ledger.test.ts", "Check usage.md"];
          const individual = yield* mcp.delegateWave(scope, {
            clientRequestId: "individual",
            roster: "review",
            sharedContext: sharedContextV2,
            seatBriefs,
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
          assert.include(
            badSchema.message,
            "seatIndex 1: The output schema is larger than 32000 characters.",
          );
          assert.include(badSchema.message, "32000");
          assert.isUndefined(
            yield* sink.waves!.find(parent.threadId, { clientRequestId: "bad-schema" }),
          );
          const unusableSchema = yield* mcp
            .delegateWave(scope, {
              clientRequestId: "unusable-schema",
              roster: "review",
              tasks: [
                { task: "Inspect", target: { model: "absent-model" } },
                { task: "Inspect", outputSchema: { type: "invalid" } },
              ],
            })
            .pipe(Effect.flip);
          assert.equal(unusableSchema.code, "invalid_request");
          assert.include(
            unusableSchema.message,
            "seatIndex 1: The output schema is not a usable JSON Schema.",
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
          // The review role implies the built-in verdict schema; an explicit schema or `false` wins.
          const seatSchema = (waveId: string, seatIndex: number) =>
            Effect.gen(function* () {
              const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
              const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
              yield* finish(child);
              return runs[0]?.outputSchema;
            });
          const reviewSchemas = yield* mcp.delegateWave(scope, {
            clientRequestId: "review-schema-defaults",
            tasks: [
              { task: "Review A", role: "review" },
              { task: "Review B", role: "review", outputSchema: { type: "null" } },
              { task: "Review C", role: "review", outputSchema: false },
              { task: "Research D", role: "research" },
            ],
          });
          assert.deepEqual(yield* seatSchema(reviewSchemas.waveId, 0), REVIEW_OUTPUT_SCHEMA);
          assert.deepEqual(yield* seatSchema(reviewSchemas.waveId, 1), { type: "null" });
          assert.isUndefined(yield* seatSchema(reviewSchemas.waveId, 2));
          assert.isUndefined(yield* seatSchema(reviewSchemas.waveId, 3));
          const rosterSchemas = yield* mcp.delegateWave(scope, {
            clientRequestId: "review-schema-roster",
            roster: "review",
            tasks: [
              { task: "Inspect", role: "review" },
              { task: "Inspect", role: "review", outputSchema: false },
            ],
          });
          // The roster seat's schema outlives the role; only `false` drops it.
          assert.deepEqual(yield* seatSchema(rosterSchemas.waveId, 0), { type: "object" });
          assert.isUndefined(yield* seatSchema(rosterSchemas.waveId, 1));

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
            seatBriefs.map(
              (brief) => `Reviewer: ${brief}\n\nShared wave context:\n${sharedContextV2}`,
            ),
          );
          assert.deepEqual(
            individualMembers.map((row) => row.label),
            seatBriefs,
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
          const sharedReplayMembers = (yield* sink.waves!.members(shared.waveId)).map(
            ({ seat_index, label, status, task_id, thread_id }) => ({
              seatIndex: seat_index,
              ...(label === null ? {} : { label }),
              status,
              ...(task_id === null ? {} : { taskId: task_id }),
              ...(thread_id === null ? {} : { childThreadId: thread_id }),
            }),
          );
          assert.deepEqual(
            yield* mcp.delegateWave(scope, {
              clientRequestId: "shared",
              roster: "review",
              brief: "read the diff",
            }),
            {
              waveId: shared.waveId,
              memberCount: shared.memberCount,
              members: sharedReplayMembers,
            },
          );
        }).pipe(Effect.provide(live));
      }),
  );

  it.effect("pins filtered context once for delayed seats", () =>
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
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:wave-context-pin:requester"),
          messageId: MessageId.make("message:wave-context-pin:requester"),
          threadId: first.threadId,
          text: "Active parent prompt",
        }),
      );
      const parent = (yield* orchestrator.getThreadRecords(first.threadId, ["runs"])).runs.at(-1)!;
      const parentScope = { ...first, runId: parent.id, rootNodeId: parent.rootNodeId! };
      const wave = request(parentScope, "delayed", "each", 3, 1);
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
          events.turnItemUpdated({
            id: "event:wave-context-pin:pinned-item",
            threadId: first.threadId,
            runId: first.runId,
            occurredAt: DateTime.add(yield* DateTime.now, { seconds: 1 }),
            payload: {
              ...pinnedItem,
              updatedAt: DateTime.add(yield* DateTime.now, { seconds: 1 }),
            },
          }),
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
          events.runUpdated({
            id: "event:wave-context-pin:rollback",
            threadId: first.threadId,
            runId: stable.id,
            occurredAt: now,
            payload: { ...stable, status: "rolled_back", rolledBackAt: now },
          }),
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
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:delegated-child-lineage:request"),
          messageId: MessageId.make("message:delegated-child-lineage:request"),
          threadId: parent.threadId,
          text: "Delegate a task",
        }),
      );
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

  it.effect("inspects a wave without claiming delivery and keeps sibling results private", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("inspect-wave");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const { wave } = yield* orchestrator.dispatch(request(parent, "inspect", "each", 3, 1));
      const waveId = wave!.waveId;
      const first = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(first);
      const second = childId(yield* launch(parent.threadId, waveId, 1));
      yield* finish(second);
      const third = childId(yield* launch(parent.threadId, waveId, 2));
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

      // The last seat once read its settled siblings as a synthesis seat; no seat can now.
      const lastScope = mcpScope(third);
      for (const input of [
        { taskId: firstId },
        { taskIds: [secondId, firstId] },
        { waveId, seatIndexes: [1, 0] },
        { waveId },
        { waveId: unrelatedWaveId },
        { taskIds: [firstId, otherId] },
      ]) {
        assert.equal(
          (yield* mcp.taskStatus(lastScope, input).pipe(Effect.flip)).code,
          "task_not_found",
        );
      }
      assert.equal(
        (yield* mcp.taskStatus(mcpScope(first), { taskId: secondId }).pipe(Effect.flip)).code,
        "task_not_found",
      );
      assert.deepEqual(yield* records, before);
    }),
  );

  it.effect("reads a wave by its clientRequestId and returns the canonical id", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-alias-read");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "alias-read", "all_settled", 3, 1),
      );
      const waveId = wave!.waveId;
      const first = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(first);
      const second = childId(yield* launch(parent.threadId, waveId, 1));
      yield* finish(second);
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const byAlias = yield* mcp.taskStatus(scope, { waveId: "alias-read" });
      const byId = yield* mcp.taskStatus(scope, { waveId });
      if (!("members" in byAlias) || !("members" in byId)) throw new Error("Expected wave pages");
      assert.equal(byAlias.waveId, waveId);
      assert.deepEqual(byAlias.members, byId.members);
    }),
  );

  it.effect("pages an alias-issued cursor with both the alias and the canonical id", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-alias-cursor");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "alias-cursor", "all_settled", 9),
      );
      const waveId = wave!.waveId;
      for (let seatIndex = 0; seatIndex < 9; seatIndex++) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        yield* finish(child);
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const compact = yield* mcp.taskStatus(scope, { waveId: "alias-cursor" });
      assert.isTrue(
        "members" in compact && compact.members.length === 9 && compact.nextCursor === null,
      );
      const first = yield* mcp.taskStatus(scope, { waveId: "alias-cursor", detail: true });
      if (!("members" in first) || first.members.length !== 8)
        throw new Error("Expected first page");
      const cursor = "nextCursor" in first ? first.nextCursor : null;
      assert.isString(cursor);
      const byAlias = yield* mcp.taskStatus(scope, {
        waveId: "alias-cursor",
        cursor: cursor!,
        detail: true,
      });
      const byId = yield* mcp.taskStatus(scope, { waveId, cursor: cursor!, detail: true });
      assert.deepEqual(byAlias, byId);
      if (!("members" in byId) || byId.members.length !== 1) throw new Error("Expected final page");
    }),
  );

  it.effect("prefers an exact wave id over a matching clientRequestId", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-alias-precedence");
      const { wave: waveA } = yield* orchestrator.dispatch(
        request(parent, "precedence-a", "all_settled", 1),
      );
      const waveAId = waveA!.waveId;
      const { wave: waveB } = yield* orchestrator.dispatch({
        ...request(parent, "precedence-b", "all_settled", 1),
        clientRequestId: waveAId,
      });
      assert.notEqual(waveAId, waveB!.waveId);
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const read = yield* mcp.taskStatus(scope, { waveId: waveAId });
      if (!("members" in read)) throw new Error("Expected a wave page");
      assert.equal(read.waveId, waveAId);
    }),
  );

  it.effect("scopes a clientRequestId read to the caller's thread", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parentA = yield* seed("wave-alias-scope-a");
      const parentB = yield* seed("wave-alias-scope-b");
      yield* orchestrator.dispatch(request(parentB, "other-thread-key", "all_settled", 1));
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const error = yield* mcp
        .taskStatus(mcpScope(parentA.threadId), { waveId: "other-thread-key" })
        .pipe(Effect.flip);
      assert.equal(error.code, "task_not_found");
      assert.equal(
        error.message,
        "No accessible wave with id or clientRequestId other-thread-key.",
      );
    }),
  );

  it.effect.each([true, false])(
    "reads one seat losslessly when it fits the cap (detail: %s)",
    (detail) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed(`wave-seat-lossless-${detail}`);
        const command = request(parent, `seat-lossless-${detail}`, "all_settled", 1);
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
        const child = childId(yield* launch(parent.threadId, waveId, 0));
        const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
        yield* orchestrator.dispatch({
          type: "run.output.submit",
          commandId: CommandId.make(`command:seat-lossless:${detail}:submit`),
          threadId: child,
          runId: runs[0]!.id,
          value: { findings: "f".repeat(2_000) },
        });
        yield* finishWithOutput(child, "s".repeat(4_000));
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(makeMcpLayer(orchestrator)),
        );
        const scope = mcpScope(parent.threadId);
        // A seat read ignores `detail`.
        const seat = yield* mcp.taskStatus(scope, { waveId, seatIndex: 0, detail });
        if (!("members" in seat)) throw new Error("Expected a wave page");
        const task = fullTask(seat.members[0]);
        assert.isDefined(task);
        const single = yield* mcp.taskStatus(scope, { taskId: task!.taskId });
        const { next: _, ...withoutNext } = single;
        assert.deepEqual(task, withoutNext);
        assert.isUndefined(task?.summaryTruncated);
        assert.deepInclude(task?.structuredResult, {
          status: "accepted",
          value: { findings: "f".repeat(2_000) },
        });
      }),
  );

  it.effect("reads an over-cap seat in full, exactly like task_status({ taskId })", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-seat-over-cap");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "seat-over-cap", "all_settled", 1),
      );
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      const result = `${"s".repeat(16_000)}\nledger.test.ts failed (exit 1)`;
      yield* finishWithOutput(child, result);
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const seat = yield* mcp.taskStatus(scope, { waveId, seatIndex: 0 });
      if (!("members" in seat)) throw new Error("Expected a wave page");
      const task = fullTask(seat.members[0]);
      assert.equal(task?.summary, result);
      assert.isUndefined(task?.summaryTruncated);
      assert.isFalse("next" in seat);
      assert.deepEqual(task, yield* mcp.taskStatus(scope, { taskId: task!.taskId }));
    }),
  );

  it.effect("reads queued, out-of-range, and purged seats", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const parent = yield* seed("wave-seat-edges");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "seat-edges", "all_settled", 2, 1),
      );
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const queued = yield* mcp.taskStatus(scope, { waveId, seatIndex: 1 });
      if (!("members" in queued)) throw new Error("Expected a wave page");
      assert.isNull(queued.members[0]!.task);
      assert.equal(queued.members[0]!.status, "queued");
      const selected = yield* mcp.taskStatus(scope, { waveId, seatIndexes: [1, 0] });
      if (!("members" in selected)) throw new Error("Expected selected seats");
      assert.deepEqual(
        selected.members.map(({ seatIndex }) => seatIndex),
        [1, 0],
      );
      assert.isNull(selected.members[0]?.task);
      const past = yield* mcp.taskStatus(scope, { waveId, seatIndex: 7 }).pipe(Effect.flip);
      assert.equal(past.code, "invalid_request");
      assert.equal(past.message, `Wave ${waveId} has seatIndex 0 to 1.`);
      yield* finish(child);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:seat-edges:delete"),
        threadId: child,
      });
      yield* maintenance.purgeDeletedThread(child);
      const purged = yield* mcp.taskStatus(scope, { waveId, seatIndex: 0 }).pipe(Effect.flip);
      assert.equal(purged.code, "task_not_found");
      const deleted = yield* mcp
        .taskStatus(scope, { waveId, seatIndexes: [1, 0] })
        .pipe(Effect.flip);
      assert.equal(deleted.code, "task_not_found");
      assert.equal(purged.message, `seatIndex 0 of wave ${waveId} was deleted with its thread.`);
    }),
  );

  it.effect("does not claim completion delivery when reading one seat", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-seat-delivery");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "seat-delivery", "all_settled", 1),
      );
      const waveId = wave!.waveId;
      const child = childId(yield* launch(parent.threadId, waveId, 0));
      yield* finish(child);
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const records = orchestrator.getThreadRecords(parent.threadId, ["runs", "subagents"]);
      const before = yield* records;
      const seat = yield* mcp.taskStatus(scope, { waveId, seatIndex: 0 });
      if (!("members" in seat) || seat.members[0]!.task === null) {
        throw new Error("Expected a launched seat");
      }
      assert.deepEqual(yield* records, before);
    }),
  );

  it.effect.each(["active", "queued", "nested"] as const)(
    "checks all wave stop authority before mutation (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seed(`wave-cancel-${scenario}`);
        const command = request(parent, "stop-authority", "all_settled", 3, 1);
        const narrow = { interactionMode: "plan", runtimeMode: "approval-required" } as const;
        const { wave } = yield* orchestrator.dispatch(
          scenario === "nested"
            ? {
                ...command,
                manifest: {
                  ...command.manifest,
                  seats: command.manifest.seats.map((seat) => ({ ...seat, ...narrow })),
                },
              }
            : command,
        );
        const waveId = wave!.waveId;
        const first = childId(yield* launch(parent.threadId, waveId, 0));
        if (scenario === "nested") {
          yield* finish(first);
          yield* finish(childId(yield* launch(parent.threadId, waveId, 1)));
          const last = childId(yield* launch(parent.threadId, waveId, 2));
          const { runs } = yield* orchestrator.getThreadRecords(last, ["runs"]);
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("command:wave-cancel-nested-task"),
            createdBy: "agent",
            creationSource: "mcp",
            parentThreadId: last,
            parentRunId: runs[0]!.id,
            parentNodeId: runs[0]!.rootNodeId!,
            modelSelection,
            task: "Nested work",
            ...narrow,
          });
          const { subagents } = yield* orchestrator.getThreadRecords(last, ["subagents"]);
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
          scenario === "nested"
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
        const denied = yield* mcp
          .cancelTask(scope, { waveId: "stop-authority", clientRequestId: "stop-c1" })
          .pipe(Effect.flip);
        assert.equal(
          denied.code,
          scenario === "nested"
            ? "interaction_mode_escalation_denied"
            : "runtime_mode_escalation_denied",
        );
        assert.deepEqual(yield* read, before);
        yield* orchestrator.dispatch({
          ...(scenario === "nested"
            ? ({ type: "thread.interaction-mode.set", interactionMode: "default" } as const)
            : ({ type: "thread.runtime-mode.set", runtimeMode: "full-access" } as const)),
          commandId: CommandId.make(`command:wave-cancel-${scenario}:restore-parent`),
          threadId: parent.threadId,
        });
        assert.deepEqual(
          yield* mcp.cancelTask(scope, { waveId: "stop-authority", clientRequestId: "stop-c1" }),
          { waveId, status: "cancel_requested" },
        );
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const canonicalStop = stableCommandId({
          scope,
          requestKey: "stop-c1",
          operation: `cancel-wave:${waveId}`,
        });
        const aliasStop = stableCommandId({
          scope,
          requestKey: "stop-c1",
          operation: "cancel-wave:stop-authority",
        });
        assert.isTrue(Option.isSome(yield* receipts.getByCommandId(canonicalStop)));
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(aliasStop)));
        // The canonical id reuses the same wave.stop command id when the request key matches.
        assert.deepEqual(yield* mcp.cancelTask(scope, { waveId, clientRequestId: "stop-c1" }), {
          waveId,
          status: "cancel_requested",
        });
        assert.isTrue(Option.isSome(yield* receipts.getByCommandId(canonicalStop)));
        const after = yield* read;
        assert.equal(after?.wave.status, "stopping");
        if (scenario === "queued")
          assert.deepEqual(
            after?.members.map(({ status }) => status),
            ["running", "cancelled", "cancelled"],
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
      // A task recorded before linked environments were removed still runs there.
      const addRemote = Effect.gen(function* () {
        const now = yield* DateTime.now;
        const remoteTaskId = NodeId.make(`node:wave-stop-worker:${scenario}:remote`);
        const at = { threadId: child, runId: childRun!.id, nodeId: remoteTaskId, occurredAt: now };
        yield* sink.write({
          events: [
            {
              ...at,
              id: EventId.make(`event:wave-stop-worker:${scenario}:remote-node`),
              type: "node.updated",
              payload: {
                id: remoteTaskId,
                threadId: child,
                runId: childRun!.id,
                parentNodeId: childRun!.rootNodeId!,
                rootNodeId: childRun!.rootNodeId!,
                kind: "subagent",
                status: "running",
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
            {
              ...at,
              id: EventId.make(`event:wave-stop-worker:${scenario}:remote-task`),
              type: "subagent.updated",
              payload: subagentFixture({
                id: remoteTaskId,
                threadId: child,
                runId: childRun!.id,
                parentNodeId: childRun!.rootNodeId!,
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: modelSelection.instanceId,
                remoteChild: {
                  environmentId: EnvironmentId.make("environment:wave-stop-worker"),
                  threadId: ThreadId.make("thread:wave-stop-worker:remote"),
                  label: "Linked environment",
                },
                prompt: "Work on a linked environment",
                model: modelSelection.model,
                modelSelection,
                status: "running",
                startedAt: now,
                updatedAt: now,
              }),
            },
          ],
        });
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
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:wave-stop-worker:follow-up"),
            messageId: MessageId.make("message:wave-stop-worker:follow-up"),
            threadId: child,
            text: "Unrelated follow-up",
          }),
        );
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
          const queued = yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`command:wave-stop-worker:${scenario}:${label}`),
              messageId: MessageId.make(`message:wave-stop-worker:${label}`),
              threadId: child,
              text: label,
              dispatchMode: { type: "queue_after_active" },
            }),
          );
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
          ThreadManagementServiceTestkit.layer.pipe(Layer.provide(CommandReceiptStore.layer)),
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
      const detailed = yield* mcp.taskStatus(scope, { waveId, detail: true });
      assert.deepEqual(
        "members" in detailed && fullTask(detailed.members[0])?.telemetry,
        task.telemetry,
      );
      // The default page row skips the telemetry overlay.
      const compact = yield* mcp.taskStatus(scope, { waveId });
      const row = "members" in compact ? compactTask(compact.members[0]) : undefined;
      assert.deepEqual(
        { status: row?.status, workState: row?.workState, summary: row?.summary },
        { status: task.status, workState: task.workState, summary: task.summary },
      );
      assert.notProperty(row ?? {}, "telemetry");
      assert.notProperty(row ?? {}, "childNodeId");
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
  // The seat ceiling lives in the service, so the advertised schema stays inside its byte budget.
  assert.doesNotThrow(() =>
    decode({ ...key, tasks: Array.from({ length: 101 }, () => ({ task: "Review" })) }),
  );
  // Synthesis seats were removed, so a stale client's field is dropped, not admitted.
  assert.notProperty(
    decode({
      ...key,
      tasks: [{ task: "Review" }],
      synthesis: { task: "Summarize", startPolicy: "all_succeeded" },
    }),
    "synthesis",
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
