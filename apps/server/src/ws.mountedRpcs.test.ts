import * as NodeServices from "@effect/platform-node/NodeServices";
import { layerFeatureFlagsTest } from "@hobotnica/shared/testing/featureFlags";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { ProviderDriverError } from "@hobotnica/provider-core/server/errors";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  PublicOrchestrationV2Command,
  RunId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  WsServerRefreshProvidersRpc,
  type OrchestrationV2Command,
  type ServerProvider,
} from "@hobotnica/contracts";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { Headers } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as PubSub from "effect/PubSub";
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
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import { mockGit } from "./testUtils/mockGit.ts";
import { RPC_AGGREGATES } from "./observability/RpcInstrumentation.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "./orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as ThreadWatchStore from "./orchestration-v2/ThreadWatchStore.ts";
import * as SubagentActivityHub from "./orchestration-v2/SubagentActivityHub.ts";
import {
  events,
  runFixture,
  subagentFixture,
  threadFixture,
} from "./orchestration-v2/testkit/OrchestrationBuilders.ts";
import { projectThreadProjectionForWire } from "./orchestration-v2/WireProjection.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqliteTestkit from "./persistence/Sqlite.testkit.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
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
import * as VoiceSessionService from "./voice/VoiceSessionService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import { layerWsRpc, ServerWsRpcGroup, WS_RPC_SERVER_OPTIONS } from "./ws.ts";
import { configTest, layerNodePlatform } from "./testUtils/layers.ts";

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
  "vcs.listRefs",
  "voice.cancelCapture",
  "voice.captureSession",
  "voice.getStatus",
  "voice.skipCleanup",
  "voice.stopCapture",
  "voice.testEndpoint",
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
  "thread.chief-of-staff.set",
  "thread.create",
  "thread.delegatedTask.resume",
  "thread.delete",
  "thread.fork",
  "thread.interaction-mode.set",
  "thread.metadata.update",
  "thread.model-selection.set",
  "thread.runtime-mode.set",
  "thread.settle",
  "thread.unsettle",
  "thread.user-input.dismiss",
  "thread.visit",
  "wave.stop",
] as const;

function makeMockHandle() {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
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
  it("mounts the exact set of 56 WS RPC tags", () => {
    const serverTags = [...ServerWsRpcGroup.requests.keys()].toSorted();
    const contractTags = [...WsRpcGroup.requests.keys()].toSorted();
    const aggregateTags = Object.keys(RPC_AGGREGATES).toSorted();

    expect(serverTags).toHaveLength(56);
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
      "thread.snooze",
      "thread.unsnooze",
      "thread.pin",
      "thread.unpin",
      "thread.pin.reorder",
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
    ).toBe(false);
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
    for (const [scope, accepted] of [
      ["project", true],
      ["global", true],
      [null, true],
      ["everything", false],
    ] as const) {
      expect(
        Exit.isSuccess(
          decode({
            type: "thread.chief-of-staff.set",
            commandId: "cmd-chief-of-staff-set",
            threadId: "thread-1",
            scope,
          }),
        ),
      ).toBe(accepted);
    }
    expect(
      Exit.isSuccess(
        decode({
          type: "thread.pin.reorder",
          commandId: "cmd-pin-reorder",
          threadId: "thread-1",
          orderKey: "m",
        }),
      ),
    ).toBe(false);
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

  it.effect("keeps non-public commands and turn-cap continuations from dispatching", () =>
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
        configTest("t3-ws-allowlist-").pipe(
          Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
          Layer.provideMerge(ServerSettings.layerTest()),
        ),
      );

      const rejectedCommands: ReadonlyArray<OrchestrationV2Command> = [
        {
          type: "prepared-run.fail",
          commandId: CommandId.make("cmd-3"),
          threadId: ThreadId.make("thread-1"),
          runId: RunId.make("run-1"),
          failure: { class: "unknown", message: "boom", code: null, retryable: false },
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
    readonly serverSettings?: Layer.Layer<ServerSettings.ServerSettingsService>;
    readonly backgroundPolicy?: Layer.Layer<BackgroundPolicy.BackgroundPolicy>;
  }) =>
    Layer.mergeAll(
      Layer.fresh(SqliteTestkit.layerMemory),
      Layer.mock(DocumentText.DocumentText)({}),
      Layer.mock(ServerSecretStore.ServerSecretStore)({}),
      Layer.mock(WorkspacePaths.WorkspacePaths)({}),
      Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({}),
      Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
      Layer.mock(CommandOutputHub.CommandOutputHub)({}),
      ThreadViewers.layer,
      options.backgroundPolicy ?? Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
      mockGit({}),
      Layer.mock(Orchestrator.OrchestratorV2)({}),
      Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
      Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
      Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(ProjectStore.ProjectStoreV2)({}),
      Layer.mock(PullRequestService.PullRequestService)({}),
      Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      options.startup ?? Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
      options.threadLaunch ?? Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(ThreadSearch.ThreadSearch)({}),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
      Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
      Layer.mock(TaskFolders.TaskFolders)({}),
      Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(LocalAuth.LocalAuth)({}),
      Layer.mock(AssetSigner.AssetSigner)({}),
      Layer.mock(WorkspacePreviewRevisions.WorkspacePreviewRevisions)({}),
      Layer.mock(VoiceSessionService.VoiceSessionService)({}),
      options.serverSettings ?? ServerSettings.layerTest(),
      layerFeatureFlagsTest(),
      options.providerRegistry,
      options.providerInstances,
      options.providerInstanceMutator ?? Layer.empty,
    ).pipe(
      Layer.provideMerge(configTest("t3-ws-refresh-providers-")),
      Layer.provideMerge(layerNodePlatform),
    );

  it.effect(
    "rejects non-owner voice probes and recording streams before accessing the workstation",
    () =>
      Effect.gen(function* () {
        const services = makeUnusedWsServices({
          providerRegistry: Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          providerInstances: Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
        });
        const client = yield* RpcTest.makeClient(
          RpcGroup.make(
            WsRpcGroup.requests.get(WS_METHODS.voiceGetStatus)!,
            WsRpcGroup.requests.get(WS_METHODS.voiceCaptureSession)!,
            WsRpcGroup.requests.get(WS_METHODS.voiceStopCapture)!,
            WsRpcGroup.requests.get(WS_METHODS.voiceCancelCapture)!,
            WsRpcGroup.requests.get(WS_METHODS.voiceSkipCleanup)!,
            WsRpcGroup.requests.get(WS_METHODS.voiceTestEndpoint)!,
          ),
        ).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("limited-voice"),
                subject: "limited" as unknown as LocalAuth.LocalAuthSession["subject"],
                method: "browser-session-cookie",
              },
              { secretReferences: true },
            ).pipe(Layer.provide(services)),
          ),
        );
        const status = yield* Effect.flip(client[WS_METHODS.voiceGetStatus]({}));
        const stream = yield* Effect.flip(
          Stream.runDrain(client[WS_METHODS.voiceCaptureSession]({})),
        );
        const stop = yield* Effect.flip(client[WS_METHODS.voiceStopCapture]({}));
        const cancel = yield* Effect.flip(client[WS_METHODS.voiceCancelCapture]({}));
        const skipCleanup = yield* Effect.flip(client[WS_METHODS.voiceSkipCleanup]({}));
        const testEndpoint = yield* Effect.flip(client[WS_METHODS.voiceTestEndpoint]({}));
        expect(status._tag).toBe("EnvironmentAuthorizationError");
        expect(stream._tag).toBe("EnvironmentAuthorizationError");
        expect(stop._tag).toBe("EnvironmentAuthorizationError");
        expect(cancel._tag).toBe("EnvironmentAuthorizationError");
        expect(skipCleanup._tag).toBe("EnvironmentAuthorizationError");
        expect(testEndpoint._tag).toBe("EnvironmentAuthorizationError");
      }),
  );

  it.effect("subscribes the mounted shell stream to thread watch changes", () =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const services = Layer.mergeAll(
        makeUnusedWsServices({
          providerRegistry: Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          providerInstances: Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
        }),
        Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded<never>()),
        }),
        Layer.mock(ThreadWatchStore.ThreadWatchStore)({
          subscribeChanges: Deferred.succeed(subscribed, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
        }),
      );
      const client = yield* RpcTest.makeClient(
        RpcGroup.make(WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.subscribeShell)!),
      ).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("shell-watches"),
              subject: "local-owner",
              method: "browser-session-cookie",
            },
            { secretReferences: true },
          ).pipe(Layer.provide(services)),
        ),
      );
      const shell = yield* Stream.runDrain(
        client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}),
      ).pipe(Effect.forkScoped);
      // Without the store the subscription reads its snapshot and exits instead of parking here.
      yield* Deferred.await(subscribed).pipe(Effect.raceFirst(Fiber.join(shell)));
      expect(yield* Deferred.isDone(subscribed)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "uses the durable task clock and outcome in the mounted subagent page with a newer overlay",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const threadId = ThreadId.make("parent-lifecycle");
        const childThreadId = ThreadId.make("child-lifecycle");
        const settledAt = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");
        const overlayAt = DateTime.makeUnsafe("2026-11-27T00:00:01.000Z");
        const task = {
          ...subagentFixture({
            id: NodeId.make("task-lifecycle"),
            threadId,
            runId: RunId.make("parent-run"),
            parentNodeId: NodeId.make("parent-node"),
            origin: "app_owned",
            createdBy: "agent",
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId,
            prompt: "Review the patch.",
            status: "cancelled",
            completedAt: settledAt,
            updatedAt: settledAt,
          }),
          waveId: null,
        };
        yield* hub.ingestDomainEvent({
          id: EventId.make("overlay-lifecycle"),
          type: "subagent.updated",
          threadId,
          occurredAt: overlayAt,
          payload: {
            ...task,
            waveId: "wave:live",
            status: "running",
            completedAt: null,
            updatedAt: overlayAt,
            progress: "Live overlay",
          },
        });
        const olderTask = { ...task, id: NodeId.make("older-task") };
        const services = Layer.mergeAll(
          makeUnusedWsServices({
            providerRegistry: Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            providerInstances: Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            listThreadSubagentsPage: () =>
              Effect.succeed({ subagents: [task, olderTask], nextCursor: null }),
          }),
          Layer.succeed(SubagentActivityHub.SubagentActivityHub, hub),
        );
        const client = yield* RpcTest.makeClient(
          RpcGroup.make(WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.getThreadSubagents)!),
        ).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("page-lifecycle"),
                subject: "local-owner",
                method: "browser-session-cookie",
              },
              { secretReferences: true },
            ).pipe(Layer.provide(services)),
          ),
        );
        const page = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadSubagents]({ threadId });
        const atMs = DateTime.toEpochMillis(settledAt);
        expect(page.entries[0]).toMatchObject({
          lifecycle: { phase: "settled", outcome: "cancelled", atMs },
          completedAtMs: atMs,
          currentActivityLabel: "Live overlay",
          updatedAtMs: DateTime.toEpochMillis(overlayAt),
        });
        expect(page.entries[1]?.currentActivityLabel).toBeNull();
      }).pipe(Effect.scoped),
  );

  it.effect(
    "maps provider_native idle subagents to completed phase and app_owned idle subagents to starting in getThreadSubagents",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make();
        const threadId = ThreadId.make("parent-idle-page");
        const completedAt = DateTime.makeUnsafe("2026-12-09T01:02:00.000Z");
        const nativeIdle = {
          ...subagentFixture({
            id: NodeId.make("task-native-idle"),
            threadId,
            runId: RunId.make("parent-run"),
            parentNodeId: NodeId.make("parent-node"),
            origin: "provider_native",
            createdBy: "agent",
            driver: ProviderDriverKind.make("antigravity"),
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            childThreadId: ThreadId.make("child-native-idle"),
            title: "Portrait Gen Claude Opus B",
            prompt: "Generate portrait.",
            result: "Generated portrait and sent path to parent.",
            status: "idle",
            completedAt,
            updatedAt: completedAt,
          }),
          executedModel: "gemini-4-hydrogen",
          waveId: null,
        };
        const appHeldIdle = {
          ...subagentFixture({
            id: NodeId.make("task-app-held-idle"),
            threadId,
            runId: RunId.make("parent-run"),
            parentNodeId: NodeId.make("parent-node"),
            origin: "app_owned",
            createdBy: "agent",
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make("child-app-held-idle"),
            title: "Held follow-up",
            prompt: "Follow up.",
            status: "idle",
            completedAt: null,
            updatedAt: completedAt,
          }),
          waveId: null,
        };
        const services = Layer.mergeAll(
          makeUnusedWsServices({
            providerRegistry: Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            providerInstances: Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            listThreadSubagentsPage: () =>
              Effect.succeed({ subagents: [nativeIdle, appHeldIdle], nextCursor: null }),
          }),
          Layer.succeed(SubagentActivityHub.SubagentActivityHub, hub),
        );
        const client = yield* RpcTest.makeClient(
          RpcGroup.make(WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.getThreadSubagents)!),
        ).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("page-native-idle"),
                subject: "local-owner",
                method: "browser-session-cookie",
              },
              { secretReferences: true },
            ).pipe(Layer.provide(services)),
          ),
        );
        const page = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadSubagents]({ threadId });
        expect(page.entries[0]).toMatchObject({
          subagentId: "task-native-idle",
          origin: "provider_native",
          model: "gemini-4-hydrogen",
          status: "idle",
          phase: "completed",
          completedAtMs: DateTime.toEpochMillis(completedAt),
        });
        expect(page.entries[1]).toMatchObject({
          subagentId: "task-app-held-idle",
          origin: "app_owned",
          status: "idle",
          phase: "starting",
          completedAtMs: null,
        });
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    { subject: "local-owner" as const, isLocalOwner: true },
    { subject: "local-browser" as const, isLocalOwner: true },
    { subject: "limited" as unknown as LocalAuth.LocalAuthSession["subject"], isLocalOwner: false },
  ])(
    "holds Cockpit window presence for the UI command stream's lifetime ($subject)",
    ({ subject, isLocalOwner }) =>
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
        expect(yield* Queue.take(retained)).toBe(isLocalOwner);
        expect(yield* policy.shouldRunScopeWork(vcs)).toBe(isLocalOwner);

        for (const visible of [false, true]) {
          yield* server.write(0, {
            _tag: "Request",
            id: RpcMessage.RequestId(visible ? 3 : 2),
            tag: WS_METHODS.cockpitMarkWindowPresence,
            payload: { windowId: "window-1", visible, focused: visible },
            headers: Headers.empty,
          });
          expect(Exit.isSuccess(yield* Queue.take(exits))).toBe(isLocalOwner);
          expect(yield* policy.shouldRunScopeWork(vcs)).toBe(isLocalOwner && visible);
        }

        yield* server.write(0, { _tag: "Interrupt", requestId: subscription, interruptors: [] });
        yield* Deferred.await(released);
        expect(yield* policy.shouldRunScopeWork(vcs)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "forwards default, explicit and legacy selections and returns compact launch receipts only on request",
    () =>
      Effect.gen(function* () {
        const launches: ThreadLaunchService.ThreadLaunchInput[] = [];
        const rpc = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.launchThread);
        if (rpc === undefined) return yield* Effect.die("Launch RPC is missing.");
        const threadId = ThreadId.make("thread:quota");
        const projectId = ProjectId.make("project:quota");
        const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "model" };
        const at = DateTime.makeUnsafe("2026-11-27T00:00:00Z");
        const projection = {
          ...ProjectionStore.emptyProjection(
            events.threadCreated({
              id: "event:launch",
              occurredAt: at,
              payload: threadFixture({
                id: threadId,
                projectId,
                modelSelection,
                title: "Quota test",
                createdAt: at,
              }),
            }),
          ),
          runs: [
            runFixture({
              id: RunId.make("run:launch"),
              threadId,
              modelSelection,
              userMessageId: MessageId.make("msg:launch"),
              status: "preparing",
              requestedAt: at,
            }),
          ],
        };
        const receipt = { threadId, resumed: true, sequence: 42 };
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
                  input.selectionSource !== undefined
                    ? Effect.succeed({ ...receipt, projection })
                    : Effect.fail(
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
              projectId,
              title: "Quota test",
              modelSelection,
              ...(selectionSource === "explicit" ? { compactReceipt: true } : {}),
              runtimeMode: "approval-required",
              workspaceStrategy: { type: "root" },
              ...(selectionSource === undefined ? {} : { selectionSource }),
            },
            headers: Headers.empty,
          });
          const exit = yield* Queue.take(exits);
          if (selectionSource === undefined) {
            expect(Exit.findErrorOption(exit)).toMatchObject({
              _tag: "Some",
              value: { operation: "create-thread" },
            });
          } else {
            const expected =
              selectionSource === "explicit"
                ? { ...receipt, preparing: true }
                : { ...receipt, projection: projectThreadProjectionForWire(projection) };
            expect(exit).toEqual(Exit.succeed(expected));
          }
          expect(launches.at(-1)).not.toHaveProperty("compactReceipt");
          expect(launches.at(-1)?.selectionSource).toBe(selectionSource);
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
              subject: "local-owner",
              method: "browser-session-cookie",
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
                subject: "local-owner",
                method: "browser-session-cookie",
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

        const services = makeUnusedWsServices({
          serverSettings: ServerSettings.layerTest({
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
                subject: "local-owner",
                method: "browser-session-cookie",
              },
              { secretReferences: true },
            ).pipe(Layer.provide(services)),
          ),
        );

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
