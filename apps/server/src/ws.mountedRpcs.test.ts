import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FeatureFlags from "@hobotnica/shared/FeatureFlags";
import { verifyGateDefinitionHash } from "@hobotnica/shared/verifyGate";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as SecretResolver from "@hobotnica/secret-provider-core/server/SecretResolver";
import { ProviderDriverError } from "@hobotnica/provider-core/server/errors";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  GuestMessageId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestratorMcpFailure,
  PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  PublicOrchestrationV2Command,
  RunId,
  ThreadId,
  VerifyGateError,
  WS_METHODS,
  WsRpcGroup,
  WsServerRefreshProvidersRpc,
  type OrchestrationV2Command,
  type ServerProvider,
} from "@hobotnica/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { Headers } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Queue from "effect/Queue";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Keybindings from "./keybindings.ts";
import { RPC_AGGREGATES } from "./observability/RpcInstrumentation.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "./orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import { GLM_ACP_BINARY_NAME, GLM_ACP_INSTANCE_ID } from "./provider/GlmAcpDiscovery.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as LocalAuth from "./security/LocalAuth.ts";
import * as ServerSecretStore from "./security/ServerSecretStore.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
import { TurnCheckpointService } from "./orchestration-v2/TurnCheckpointService.ts";
import { TurnDiffError } from "@hobotnica/contracts";
import { VerificationOracleService } from "./vcs/VerificationOracleService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import { layerWsRpc, ServerWsRpcGroup, WS_RPC_SERVER_OPTIONS } from "./ws.ts";

const EXPECTED_MOUNTED_WS_RPC_TAGS = [
  "assets.createMarkdownMediaUrls",
  "assets.createUrl",
  "attachments.createUploadUrl",
  "attachments.delete",
  "claudeville.focus",
  "cockpit.markWindowPresence",
  "cockpit.subscribeUiCommands",
  "filesystem.browse",
  "orchestration.dispatchCommand",
  "orchestration.forceStopThread",
  "orchestration.getNativeChildWork",
  "orchestration.getOlderSettledThreads",
  "orchestration.getQuotaPools",
  "orchestration.getQuotaSwitchOffer",
  "orchestration.getThreadFamily",
  "orchestration.getThreadSubagents",
  "orchestration.getTurnItem",
  "orchestration.launchThread",
  "orchestration.searchThreads",
  "orchestration.subscribeCommandOutput",
  "orchestration.subscribeShell",
  "orchestration.subscribeSubagentTelemetry",
  "orchestration.subscribeThread",
  "orchestration.subscribeWorktreeSetup",
  "orchestration.switchQuotaAndContinue",
  "orchestration.worktreeSetup.cancel",
  "projectClone.cancel",
  "projectClone.start",
  "projects.createNew",
  "projects.ensureScratch",
  "projects.mutate",
  "provider.auth.cancel",
  "provider.auth.logout",
  "provider.auth.respond",
  "provider.auth.start",
  "provider.auth.subscribe",
  "pullRequests.checks",
  "pullRequests.runAction",
  "pullRequests.subscribeLinkedThreadRefreshes",
  "pullRequests.summary",
  "secrets.answerRequest",
  "server.refreshProviders",
  "server.updateSettings",
  "shell.openExternal",
  "shell.openInEditor",
  "sourceControl.lookupRepository",
  "subscribeProjectClones",
  "subscribeServerConfig",
  "system.cancelDrain",
  "system.requestDrainAndRestart",
  "threads.applyCheckpoint",
  "threads.runVerifyGate",
  "threads.turnDiff",
  "threads.verifyGateDiff",
  "threads.verifyGateHistory",
  "threads.verifyGateStatus",
  "vcs.listRefs",
  "vcs.removeWorktree",
  "workspace.addTaskFolderRepository",
] as const;

const EXPECTED_PUBLIC_DISPATCH_COMMAND_TYPES = [
  "message.dispatch",
  "prepared-run.retry",
  "provider.switch",
  "queue.resume",
  "queued-message.promote-to-steer",
  "queued-run.cancel",
  "queued-run.edit",
  "queued-run.reorder",
  "queued-run.start",
  "run.interrupt",
  "runtime-request.respond",
  "subagent.stop",
  "thread.active.reorder",
  "thread.auto-settle.set",
  "thread.create",
  "thread.delegatedTask.resume",
  "thread.delete",
  "thread.fork",
  "thread.interaction-mode.set",
  "thread.metadata.update",
  "thread.model-selection.set",
  "thread.pin",
  "thread.pin.reorder",
  "thread.runtime-mode.set",
  "thread.settle",
  "thread.snooze",
  "thread.unpin",
  "thread.unsettle",
  "thread.unsnooze",
  "thread.user-input.dismiss",
  "thread.visit",
  "wave.stop",
] as const;

function makeMockHandle() {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

describe("mounted WS RPC surface", () => {
  it("mounts the exact set of 59 WS RPC tags", () => {
    const serverTags = [...ServerWsRpcGroup.requests.keys()].toSorted();
    const contractTags = [...WsRpcGroup.requests.keys()].toSorted();
    const aggregateTags = Object.keys(RPC_AGGREGATES).toSorted();

    expect(serverTags).toHaveLength(59);
    expect(serverTags).toEqual([...EXPECTED_MOUNTED_WS_RPC_TAGS]);
    expect(contractTags).toEqual([...EXPECTED_MOUNTED_WS_RPC_TAGS]);
    expect(aggregateTags).toEqual([...EXPECTED_MOUNTED_WS_RPC_TAGS]);
    expect(serverTags).toContain(WS_METHODS.shellOpenExternal);
  });

  it("exposes only the exact §4.2 browser-callable command allowlist on orchestration.dispatchCommand", () => {
    const dispatchRpc = ServerWsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchRpc === undefined) {
      throw new Error("orchestration.dispatchCommand is not mounted");
    }
    expect(dispatchRpc.payloadSchema).toBe(PublicOrchestrationV2Command);
    const acceptedTypes = PublicOrchestrationV2Command.members
      .map((member) => member.fields.type.literal)
      .toSorted();

    expect(acceptedTypes).toEqual([...EXPECTED_PUBLIC_DISPATCH_COMMAND_TYPES]);
    expect(PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES).toEqual([
      ...EXPECTED_PUBLIC_DISPATCH_COMMAND_TYPES,
    ]);

    for (const disallowed of [
      "thread.guest-share.close",
      "thread.guest-message.dismiss",
      "prepared-run.fail",
      "prepared-run.progress",
      "prepared-run.release",
      "thread.auto-settle",
      "thread.checkpoint.request",
      "thread.checkpoint.advance",
      "thread.quota.switch",
      "delegated_task.request",
      "notification.delivery.accept",
      "provider-session.detach",
    ]) {
      expect(acceptedTypes).not.toContain(disallowed);
    }

    const decode = Schema.decodeUnknownExit(dispatchRpc.payloadSchema);
    expect(
      Exit.isSuccess(
        decode({
          type: "thread.snooze",
          commandId: "cmd-snooze",
          threadId: "thread-1",
          snoozedUntil: "2099-01-01T00:00:00.000Z",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "thread.unsnooze",
          commandId: "cmd-unsnooze",
          threadId: "thread-1",
          reason: "user",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "thread.auto-settle.set",
          commandId: "cmd-auto-settle-set",
          threadId: "thread-1",
          enabled: false,
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "thread.pin.reorder",
          commandId: "cmd-pin-reorder",
          threadId: "thread-1",
          orderKey: "m",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "thread.active.reorder",
          commandId: "cmd-active-reorder",
          threadId: "thread-1",
          orderKey: "n",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decode({
          type: "thread.guest-share.close",
          commandId: "cmd-guest-close",
          threadId: "thread-1",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decode({
          type: "thread.guest-message.dismiss",
          commandId: "cmd-guest-dismiss",
          threadId: "thread-1",
          guestMessageId: "guest-msg-1",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decode({
          type: "prepared-run.fail",
          commandId: "cmd-prep-fail",
          threadId: "thread-1",
          runId: "run-1",
          failure: { message: "boom" },
        }),
      ),
    ).toBe(true);
  });

  it("rejects internal continuation fields in the mounted public RPC payload", () => {
    const dispatchRpc = ServerWsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand)!;
    const decode = Schema.decodeUnknownExit(dispatchRpc.payloadSchema);
    const message = {
      type: "message.dispatch",
      commandId: "cmd-public-message",
      threadId: "thread-1",
      messageId: "msg-1",
      text: "Continue",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    };
    expect(Exit.isSuccess(decode(message))).toBe(true);
    expect(
      Exit.isFailure(
        decode({
          ...message,
          quotaSwitch: { recovery: { originalFailedRunId: "run-1" } },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decode({
          ...message,
          turnLimitContinuation: {
            taskId: "node-1",
            sourceRunId: "run-1",
            requiredNativeSessionId: "session-1",
            startedModes: { runtimeMode: "approval-required", interactionMode: "plan" },
          },
        }),
      ),
    ).toBe(true);
  });

  it.effect(
    "keeps non-public commands, guest messages, and turn-cap continuations from dispatching",
    () =>
      Effect.gen(function* () {
        let dispatched = 0;
        const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: () =>
            Effect.sync(() => {
              dispatched++;
              return { sequence: 1, storedEvents: [] };
            }),
        });
        const intakeEnv = Layer.mergeAll(
          mockThreads,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-ws-allowlist-" }).pipe(
            Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
            Layer.provideMerge(ServerSettings.layerTest()),
          ),
        );

        const rejectedCommands: ReadonlyArray<OrchestrationV2Command> = [
          {
            type: "thread.guest-share.close",
            commandId: CommandId.make("cmd-1"),
            threadId: ThreadId.make("thread-1"),
          },
          {
            type: "thread.guest-message.dismiss",
            commandId: CommandId.make("cmd-2"),
            threadId: ThreadId.make("thread-1"),
            guestMessageId: GuestMessageId.make("guest-1"),
          },
          {
            type: "prepared-run.fail",
            commandId: CommandId.make("cmd-3"),
            threadId: ThreadId.make("thread-1"),
            runId: RunId.make("run-1"),
            failure: { class: "unknown", message: "boom", code: null, retryable: false },
          },
          {
            type: "message.dispatch",
            commandId: CommandId.make("cmd-4"),
            threadId: ThreadId.make("thread-1"),
            messageId: MessageId.make("msg-1"),
            guestMessageId: GuestMessageId.make("guest-1"),
            text: "hi",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          },
        ];

        const capContinuation = {
          type: "message.dispatch",
          commandId: CommandId.make("cmd-turn-cap"),
          threadId: ThreadId.make("thread-1"),
          messageId: MessageId.make("msg-turn-cap"),
          text: "Continue",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          turnLimitContinuation: {
            taskId: "node-1",
            sourceRunId: "run-1",
            requiredNativeSessionId: "session-1",
          },
          createdBy: "user",
          creationSource: "web",
        } as const;
        for (const command of [...rejectedCommands, capContinuation]) {
          const error = yield* ThreadMessageIntake.dispatchCommand(command, {
            managesProviders: true,
            publicOnly: true,
          }).pipe(Effect.provide(intakeEnv), Effect.flip);
          expect(error._tag).toBe("OrchestratorCommandRejectedError");
        }
        expect(dispatched).toBe(0);
      }),
  );
});

describe("shell.openExternal", () => {
  type WsRpcTag = (typeof EXPECTED_MOUNTED_WS_RPC_TAGS)[number];
  const openExternalGroup = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<WsRpcTag, typeof WS_METHODS.shellOpenExternal> =>
        tag !== WS_METHODS.shellOpenExternal,
    ),
  );

  const makeClientWithCapture = (spawned: Array<ChildProcess.StandardCommand>) => {
    const spawnerLayer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!ChildProcess.isStandardCommand(command)) {
            throw new Error("Expected standard ChildProcess command");
          }
          spawned.push(command);
          return makeMockHandle();
        }),
      ),
    );
    const launcherLayer = ExternalLauncher.layer.pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)),
    );
    const handlerLayer = openExternalGroup.toLayer(
      Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        return {
          [WS_METHODS.shellOpenExternal]: (input) =>
            launcher
              .openExternal(input.url)
              .pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(HostProcess.Environment, { DISPLAY: ":0" }),
              ),
        };
      }),
    );

    return RpcTest.makeClient(openExternalGroup).pipe(
      Effect.provide(handlerLayer.pipe(Layer.provide(launcherLayer))),
    );
  };

  it.effect("accepts https:// and http:// URLs and spawns xdg-open without a shell", () =>
    Effect.gen(function* () {
      const spawned: Array<ChildProcess.StandardCommand> = [];
      const client = yield* makeClientWithCapture(spawned);

      yield* client[WS_METHODS.shellOpenExternal]({
        url: "https://github.com/pingdotgg/t3code/pull/42?tab=checks#top",
      });
      yield* client[WS_METHODS.shellOpenExternal]({
        url: "http://127.0.0.1:3873/health",
      });

      expect(spawned).toHaveLength(2);
      expect(spawned[0]?.command).toBe("xdg-open");
      expect(spawned[0]?.args).toEqual([
        "https://github.com/pingdotgg/t3code/pull/42?tab=checks#top",
      ]);
      expect(spawned[0]?.options.shell).toBe(false);
      expect(spawned[1]?.command).toBe("xdg-open");
      expect(spawned[1]?.args).toEqual(["http://127.0.0.1:3873/health"]);
      expect(spawned[1]?.options.shell).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "ssh://example.com",
    "",
    "   ",
    "https://example.com/\nwhoami",
    "not a url",
  ])("rejects disallowed URL %j without spawning xdg-open", (url) =>
    Effect.gen(function* () {
      const spawned: Array<ChildProcess.StandardCommand> = [];
      const client = yield* makeClientWithCapture(spawned);

      const error = yield* client[WS_METHODS.shellOpenExternal]({ url }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "ExternalLauncherUnsupportedUrlSchemeError",
      });
      expect(spawned).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("server.refreshProviders", () => {
  const makeProvider = (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
  ): ServerProvider => ({
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-27T22:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  });

  const makeUnusedWsServices = (options: {
    readonly providerRegistry: Layer.Layer<ProviderRegistry.ProviderRegistry>;
    readonly providerInstances: Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry>;
    readonly providerInstanceMutator?: Layer.Layer<ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator>;
    readonly threadLaunch?: Layer.Layer<ThreadLaunchService.ThreadLaunchService>;
    readonly startup?: Layer.Layer<ServerRuntimeStartup.ServerRuntimeStartup>;
    readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
    readonly serverSettings?: Layer.Layer<ServerSettings.ServerSettingsService>;
    readonly backgroundPolicy?: Layer.Layer<BackgroundPolicy.BackgroundPolicy>;
  }) =>
    Layer.mergeAll(
      Layer.fresh(SqlitePersistence.layerMemory),
      Layer.mock(DocumentText.DocumentText)({}),
      Layer.mock(ServerSecretStore.ServerSecretStore)({}),
      Layer.mock(WorkspacePaths.WorkspacePaths)({}),
      Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({}),
      Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
      Layer.mock(CommandOutputHub.CommandOutputHub)({}),
      ThreadViewers.layer,
      options.backgroundPolicy ?? Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
      Layer.mock(GitWorkflowService.GitWorkflowService)({}),
      Layer.mock(Orchestrator.OrchestratorV2)({}),
      Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
      Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
      Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(ProjectStore.ProjectStoreV2)({}),
      Layer.mock(PullRequestService.PullRequestService)({}),
      Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(SecretResolver.SecretResolver)({}),
      options.startup ?? Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
      options.threadLaunch ?? Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(ThreadSearch.ThreadSearch)({}),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
      Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
      options.taskFolders ?? Layer.mock(TaskFolders.TaskFolders)({}),
      Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(LocalAuth.LocalAuth)({}),
      Layer.mock(Keybindings.Keybindings)({}),
      Layer.mock(AssetSigner.AssetSigner)({}),
      Layer.mock(WorkspacePreviewRevisions.WorkspacePreviewRevisions)({}),
      options.serverSettings ?? ServerSettings.layerTest(),
      FeatureFlags.layerTest(),
      options.providerRegistry,
      options.providerInstances,
      options.providerInstanceMutator ?? Layer.empty,
    ).pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-ws-refresh-providers-" }),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

  it.effect.each(["local-owner", "local-browser", "limited"] as const)(
    "authorizes task-folder attachment only for local owner sessions (%s)",
    (subject) =>
      Effect.gen(function* () {
        let called = false;
        const rpc = WsRpcGroup.requests.get(WS_METHODS.workspaceAddTaskFolderRepository)!;
        const workspace = {
          root: "/test/task",
          projectId: ProjectId.make("project"),
          projectRoot: "/test/project",
          projectPath: "/test/task/project",
          anchor: "/test",
          projectIsWorktree: true,
          repositories: [],
        };
        const services = makeUnusedWsServices({
          providerRegistry: Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          providerInstances: Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
          taskFolders: Layer.mock(TaskFolders.TaskFolders)({
            addRepository: ({ folderId, startFromOrigin }) =>
              Effect.sync(() => {
                expect(folderId).toBe("repository-id");
                expect(startFromOrigin).toBe(false);
                called = true;
                return workspace;
              }),
          }),
        });
        const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
        const server = yield* RpcServer.makeNoSerialization(RpcGroup.make(rpc), {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
        }).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("attach-repo"),
                subject,
                method: "browser-session-cookie",
                scopes: [],
              },
              { secretReferences: true },
            ).pipe(Layer.provide(services)),
          ),
        );
        yield* server.write(0, {
          _tag: "Request",
          id: RpcMessage.RequestId(1),
          tag: WS_METHODS.workspaceAddTaskFolderRepository,
          payload: {
            threadId: ThreadId.make("thread"),
            folderId: "repository-id",
            startFromOrigin: false,
          },
          headers: Headers.empty,
        });
        const result = yield* Queue.take(exits);
        expect(called).toBe(subject !== "limited");
        expect(Exit.isSuccess(result)).toBe(subject !== "limited");
      }),
  );

  it.effect.each(["local-owner", "limited"] as const)(
    "holds Cockpit window presence for the UI command stream's lifetime (%s)",
    (subject) =>
      Effect.gen(function* () {
        const policy = yield* BackgroundPolicy.make().pipe(
          Effect.provide(ServerSettings.layerTest()),
        );
        const retained = yield* Queue.unbounded<boolean>();
        const released = yield* Deferred.make<void>();
        const services = makeUnusedWsServices({
          providerRegistry: Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          providerInstances: Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
          backgroundPolicy: Layer.succeed(BackgroundPolicy.BackgroundPolicy, {
            ...policy,
            retainWindow: (window, visible) =>
              policy
                .retainWindow(window, visible)
                .pipe(
                  Effect.andThen(Effect.addFinalizer(() => Deferred.succeed(released, undefined))),
                  Effect.andThen(Queue.offer(retained, visible)),
                ),
          }),
        });
        const group = RpcGroup.make(
          WsRpcGroup.requests.get(WS_METHODS.cockpitSubscribeUiCommands)!,
          WsRpcGroup.requests.get(WS_METHODS.cockpitMarkWindowPresence)!,
        );
        const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
        const server = yield* RpcServer.makeNoSerialization(group, {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
        }).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("window-presence"),
                subject,
                method: "browser-session-cookie",
                scopes: [],
              },
              { secretReferences: true },
            ).pipe(Layer.provide(services)),
          ),
        );
        const vcs = { type: "vcs-status", cwd: "/repo" } as const;
        const subscription = RpcMessage.RequestId(1);
        yield* server.write(0, {
          _tag: "Request",
          id: subscription,
          tag: WS_METHODS.cockpitSubscribeUiCommands,
          payload: { windowId: "window-1", visible: true },
          headers: Headers.empty,
        });
        // Only the local owner can later report visibility, so only it starts visible.
        expect(yield* Queue.take(retained)).toBe(subject === "local-owner");
        expect(yield* policy.shouldRunScopeWork(vcs)).toBe(subject === "local-owner");

        for (const visible of [false, true]) {
          yield* server.write(0, {
            _tag: "Request",
            id: RpcMessage.RequestId(visible ? 3 : 2),
            tag: WS_METHODS.cockpitMarkWindowPresence,
            payload: { windowId: "window-1", visible, focused: visible },
            headers: Headers.empty,
          });
          expect(Exit.isSuccess(yield* Queue.take(exits))).toBe(subject === "local-owner");
          expect(yield* policy.shouldRunScopeWork(vcs)).toBe(subject === "local-owner" && visible);
        }

        yield* server.write(0, { _tag: "Interrupt", requestId: subscription, interruptors: [] });
        yield* Deferred.await(released);
        expect(yield* policy.shouldRunScopeWork(vcs)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "passes default, explicit, and legacy selection sources through the WebSocket launch",
    () =>
      Effect.gen(function* () {
        const launches: ThreadLaunchService.ThreadLaunchInput[] = [];
        const rpc = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.launchThread);
        if (rpc === undefined) return yield* Effect.die("Launch RPC is missing.");
        const services = makeUnusedWsServices({
          providerRegistry: Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          providerInstances: Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
          startup: Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
            enqueueCommand: (effect) => effect,
          }),
          threadLaunch: Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            checkWorktreeBase: () => Effect.void,
            launch: (input) =>
              Effect.sync(() => launches.push(input)).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ThreadLaunchService.ThreadLaunchError({
                      commandId: input.commandId,
                      projectId: input.projectId,
                      operation: "create-thread",
                      cause: "Launch captured.",
                    }),
                  ),
                ),
              ),
          }),
        });
        const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
        const server = yield* RpcServer.makeNoSerialization(RpcGroup.make(rpc), {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
        }).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("quota-launch"),
                subject: "local-owner",
                method: "browser-session-cookie",
                scopes: [],
              },
              { secretReferences: true },
            ).pipe(Layer.provide(services)),
          ),
        );
        for (const selectionSource of ["default", "explicit", undefined] as const) {
          yield* server.write(0, {
            _tag: "Request",
            id: RpcMessage.RequestId(`quota-launch:${selectionSource}`),
            tag: ORCHESTRATION_V2_WS_METHODS.launchThread,
            payload: {
              commandId: CommandId.make(`command:quota:${selectionSource}`),
              projectId: ProjectId.make("project:quota"),
              title: "Quota test",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
              runtimeMode: "approval-required",
              workspaceStrategy: { type: "root" },
              ...(selectionSource === undefined ? {} : { selectionSource }),
            },
            headers: Headers.empty,
          });
          const exit = yield* Queue.take(exits);
          expect(Exit.findErrorOption(exit)).toMatchObject({
            _tag: "Some",
            value: { operation: "create-thread" },
          });
          expect(launches.at(-1)?.selectionSource).toBe(selectionSource);
        }
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["local-owner", "not_recorded"],
    ["local-browser", "not_recorded"],
    ["linked-client", "owner_required"],
  ] as const)(
    "requires a local owner session for checkpoint and verification RPCs (%s)",
    ([subject, code]) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread");
        const requests = [
          { tag: WS_METHODS.threadsTurnDiff, payload: { threadId, runId: "run" } },
          { tag: WS_METHODS.threadsVerifyGateDiff, payload: { threadId, treeOid: "a".repeat(40) } },
          { tag: WS_METHODS.threadsRunVerifyGate, payload: { threadId, gate: "check" } },
          { tag: WS_METHODS.threadsVerifyGateStatus, payload: { threadId } },
        ];
        const rpcs = requests.map(({ tag }) => WsRpcGroup.requests.get(tag)!);
        const services = Layer.merge(
          makeUnusedWsServices({
            providerRegistry: Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            providerInstances: Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
          }),
          Layer.merge(
            Layer.mock(TurnCheckpointService)({
              diff: () => Effect.fail(new TurnDiffError({ code: "not_recorded" })),
            }),
            Layer.mock(VerificationOracleService)({
              diff: () => Effect.fail(new VerifyGateError({ code: "not_recorded" })),
              operatorRun: () =>
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "Thread is unavailable.",
                  }),
                ),
              status: () =>
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "Thread is unavailable.",
                  }),
                ),
            }),
          ),
        );
        const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
        const server = yield* RpcServer.makeNoSerialization(RpcGroup.make(...rpcs), {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
        }).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("verify-diff"),
                subject,
                method: "browser-session-cookie",
                scopes: [],
              },
              { secretReferences: true },
            ).pipe(Layer.provide(services)),
          ),
        );
        for (const request of requests) {
          yield* server.write(0, {
            ...request,
            _tag: "Request",
            id: RpcMessage.RequestId(request.tag),
            headers: Headers.empty,
          });
          const exit = yield* Queue.take(exits);
          expect(Exit.findErrorOption(exit)).toMatchObject({
            _tag: "Some",
            value:
              request.tag === WS_METHODS.threadsTurnDiff
                ? { _tag: "TurnDiffError", code }
                : code === "owner_required" || request.tag === WS_METHODS.threadsVerifyGateDiff
                  ? { _tag: "VerifyGateError", code }
                  : { _tag: "OrchestratorMcpFailure", code: "invalid_request" },
          });
        }
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["bulk", false],
    ["targeted", true],
  ] as const)("returns per-instance model diagnostics on a %s refresh", ([, targeted]) =>
    Effect.gen(function* () {
      const antigravityId = ProviderInstanceId.make("antigravity");
      const glmId = GLM_ACP_INSTANCE_ID;
      const codexId = ProviderInstanceId.make("codex");

      const providers: ReadonlyArray<ServerProvider> = [
        makeProvider(antigravityId, ProviderDriverKind.make("antigravity")),
        {
          ...makeProvider(glmId, ProviderDriverKind.make("acpRegistry")),
          modelRefreshError: "GLM timed out.",
        },
        makeProvider(codexId, ProviderDriverKind.make("codex")),
      ];

      const refreshModelsCalls: Array<ProviderInstanceId> = [];
      const refreshInstanceCalls: Array<ProviderInstanceId> = [];

      const services = makeUnusedWsServices({
        providerRegistry: Layer.mock(ProviderRegistry.ProviderRegistry)({
          invalidateModelCaches: () => Effect.void,
          refresh: () => Effect.succeed(providers),
          refreshInstance: (instanceId) =>
            Effect.sync(() => {
              refreshInstanceCalls.push(instanceId);
              return providers;
            }),
        }),
        providerInstances: Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          listInstances: Effect.succeed([
            {
              instanceId: antigravityId,
              refreshModels: () =>
                Effect.sync(() => refreshModelsCalls.push(antigravityId)).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new ProviderDriverError({
                        driver: ProviderDriverKind.make("antigravity"),
                        instanceId: antigravityId,
                        detail: "Antigravity is not signed in.",
                      }),
                    ),
                  ),
                ),
            },
            {
              instanceId: glmId,
              refreshModels: () =>
                Effect.sync(() => {
                  refreshModelsCalls.push(glmId);
                }),
            },
            {
              instanceId: codexId,
              refreshModels: () =>
                Effect.sync(() => {
                  refreshModelsCalls.push(codexId);
                }),
            },
          ] as never),
        }),
      });

      const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsServerRefreshProvidersRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
        },
      ).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("refresh-isolation-test"),
              subject: "refresh-isolation-test",
              method: "browser-session-cookie",
              scopes: [],
            },
            { secretReferences: true },
          ).pipe(Layer.provide(services)),
        ),
      );

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("refresh-models"),
        tag: WS_METHODS.serverRefreshProviders,
        payload: { refreshModels: true, ...(targeted ? { instanceId: antigravityId } : {}) },
        headers: Headers.empty,
      });
      const exit = yield* Queue.take(exits);
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        expect(exit.value).toMatchObject({
          modelRefreshErrors: {
            [antigravityId]: "Antigravity is not signed in.",
            ...(targeted ? {} : { [glmId]: "GLM timed out." }),
          },
          providers: expect.arrayContaining([
            expect.objectContaining({
              instanceId: antigravityId,
              modelRefreshError: "Antigravity is not signed in.",
            }),
          ]),
        });
        if (targeted) expect(exit.value).not.toHaveProperty(`modelRefreshErrors.${glmId}`);
      }
      expect(refreshModelsCalls).toEqual(
        targeted ? [antigravityId] : [antigravityId, glmId, codexId],
      );
      expect(refreshInstanceCalls).toEqual(targeted ? [antigravityId] : [glmId, codexId]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "discovers and reconciles a newly installed local GLM binary on fresh all-provider refresh",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-fresh-glm-" });
        const glmDir = path.join(tempHome, ".local", "share", GLM_ACP_BINARY_NAME, "rev-1");
        const glmBin = path.join(glmDir, GLM_ACP_BINARY_NAME);
        yield* fs.makeDirectory(glmDir, { recursive: true });
        yield* fs.writeFileString(glmBin, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(glmBin, 0o755);

        const reconciledMaps: Array<Readonly<Record<string, unknown>>> = [];
        const settingsLayer = ServerSettings.layerTest();
        const services = makeUnusedWsServices({
          serverSettings: settingsLayer,
          providerRegistry: Layer.mock(ProviderRegistry.ProviderRegistry)({
            refresh: () => Effect.succeed([]),
          }),
          providerInstances: Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            listInstances: Effect.succeed([]),
          }),
          providerInstanceMutator: Layer.mock(
            ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
          )({
            reconcile: (configMap) =>
              Effect.sync(() => {
                reconciledMaps.push(configMap);
              }),
          }),
        });

        const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
        const server = yield* RpcServer.makeNoSerialization(
          RpcGroup.make(WsServerRefreshProvidersRpc),
          {
            ...WS_RPC_SERVER_OPTIONS,
            onFromServer: (response) =>
              response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
          },
        ).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("refresh-glm-seed-test"),
                subject: "refresh-glm-seed-test",
                method: "browser-session-cookie",
                scopes: [],
              },
              { secretReferences: true },
            ).pipe(Layer.provide(services)),
          ),
          Effect.provideService(HostProcess.HomeDirectory, tempHome),
          Effect.provideService(HostProcess.Environment, {
            HOME: tempHome,
            PATH: "",
          }),
        );

        yield* server.write(0, {
          _tag: "Request",
          id: RpcMessage.RequestId("refresh-fresh"),
          tag: WS_METHODS.serverRefreshProviders,
          payload: { fresh: true },
          headers: Headers.empty,
        });
        const exit = yield* Queue.take(exits);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(reconciledMaps).toHaveLength(1);
        expect(reconciledMaps[0]?.[GLM_ACP_INSTANCE_ID]).toMatchObject({
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "GLM",
          enabled: true,
          config: { source: "local", commandPath: yield* fs.realPath(glmBin) },
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reconciles provider instances before server.updateSettings returns for providerInstanceMutation",
    () =>
      Effect.gen(function* () {
        const antigravityId = ProviderInstanceId.make("antigravity");
        const reconcileStarted = yield* Deferred.make<void>();
        const releaseReconcile = yield* Deferred.make<void>();
        const reconciledMaps: Array<Readonly<Record<string, unknown>>> = [];
        let reconcileCompleted = false;

        const projectId = ProjectId.make("verify-project");
        const gate = { name: "ci", command: "true" };
        const services = makeUnusedWsServices({
          serverSettings: ServerSettings.layerTest({
            projectSettingsOverrides: {
              [projectId]: {
                verifyGates: [
                  {
                    ...gate,
                    definitionHash: verifyGateDefinitionHash(gate),
                    approvedAt: "2026-11-29T00:00:00.000Z",
                  },
                ],
              },
            },
            providerInstances: {
              [antigravityId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: false,
              },
            },
          }),
          providerRegistry: Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          providerInstances: Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
          providerInstanceMutator: Layer.mock(
            ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
          )({
            reconcile: (configMap) =>
              Effect.gen(function* () {
                reconciledMaps.push(configMap);
                yield* Deferred.succeed(reconcileStarted, undefined);
                yield* Deferred.await(releaseReconcile);
                reconcileCompleted = true;
              }),
          }),
        });

        const updateSettingsRpc = WsRpcGroup.requests.get(WS_METHODS.serverUpdateSettings);
        if (updateSettingsRpc === undefined) {
          throw new Error("server.updateSettings is not mounted");
        }

        const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
        const server = yield* RpcServer.makeNoSerialization(RpcGroup.make(updateSettingsRpc), {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
        }).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("update-settings-reconcile-test"),
                subject: "update-settings-reconcile-test",
                method: "browser-session-cookie",
                scopes: [],
              },
              { secretReferences: true },
            ).pipe(Layer.provide(services)),
          ),
        );

        const reset = { projectSettingsOverrides: { [projectId]: null } };
        for (const [id, payload] of [
          ["reset-project", { patch: reset }],
          [
            "reset-with-provider",
            {
              patch: reset,
              providerInstanceMutation: {
                operation: "upsert",
                instanceId: antigravityId,
                instance: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
              },
            },
          ],
        ] as const) {
          yield* server.write(0, {
            _tag: "Request",
            id: RpcMessage.RequestId(id),
            tag: WS_METHODS.serverUpdateSettings,
            payload,
            headers: Headers.empty,
          });
          expect(Exit.findErrorOption(yield* Queue.take(exits))).toMatchObject({
            _tag: "Some",
            value: { _tag: "ServerSettingsError", operation: "approve-verify-gates" },
          });
          expect(reconciledMaps).toHaveLength(0);
        }

        // Non-provider settings patch does not invoke reconcile.
        yield* server.write(0, {
          _tag: "Request",
          id: RpcMessage.RequestId("update-non-provider"),
          tag: WS_METHODS.serverUpdateSettings,
          payload: { patch: { newWorktreesStartFromOrigin: false } },
          headers: Headers.empty,
        });
        const nonProviderExit = yield* Queue.take(exits);
        expect(Exit.isSuccess(nonProviderExit)).toBe(true);
        expect(reconciledMaps).toHaveLength(0);

        // Enabling a provider instance via providerInstanceMutation awaits reconcile BEFORE returning.
        const writeFiber = yield* server
          .write(0, {
            _tag: "Request",
            id: RpcMessage.RequestId("enable-antigravity"),
            tag: WS_METHODS.serverUpdateSettings,
            payload: {
              patch: {},
              providerInstanceMutation: {
                operation: "upsert",
                instanceId: antigravityId,
                instance: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                },
              },
            },
            headers: Headers.empty,
          })
          .pipe(Effect.forkChild);

        yield* Deferred.await(reconcileStarted);
        // RPC must NOT have returned before reconcile finishes.
        expect(yield* Queue.size(exits)).toBe(0);
        expect(reconcileCompleted).toBe(false);

        yield* Deferred.succeed(releaseReconcile, undefined);
        yield* Fiber.join(writeFiber);
        const mutationExit = yield* Queue.take(exits);
        expect(Exit.isSuccess(mutationExit)).toBe(true);
        expect(reconcileCompleted).toBe(true);
        expect(reconciledMaps).toHaveLength(1);
        expect(reconciledMaps[0]?.[antigravityId]).toMatchObject({
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
        });
      }).pipe(Effect.scoped),
  );
});
