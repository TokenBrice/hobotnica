/// <reference types="node" />
import * as NodeFS from "node:fs";

import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";
import { CockpitUiVoiceStateCommand } from "./cockpitUi.ts";
import { VoiceStatusResult, VoiceCaptureSessionEvent } from "./voice.ts";
import { format } from "vite-plus/fmt";

import goldenFixture from "./__fixtures__/orchestrationV2.golden.json" with { type: "json" };
import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import {
  CommandId,
  ContextHandoffId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "./baseSchemas.ts";
import { ChatAttachmentId } from "./chatAttachment.ts";
import { ClaudeVilleFocusResult, CockpitUiCommand } from "./cockpitUi.ts";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2AppThread,
  OrchestrationV2CommandOutputFrame,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetNativeChildWorkResult,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RpcSchemas,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2SearchThreadsResult,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellResumable,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ClientThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "./orchestrationV2.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { PullRequestChecks, PullRequestSummary } from "./pullRequest.ts";
import { WsRpcGroup } from "./rpc.ts";
import {
  ServerConfig,
  ServerConfigStreamEvent,
  ServerProvider,
  serverProviderDeltas,
} from "./server.ts";
import { DEFAULT_SERVER_SETTINGS } from "./settings.ts";
import { SourceControlProviderKind } from "./sourceControl.ts";
import {
  OrchestrationV2GetThreadSubagentsResult,
  OrchestrationV2SubagentTelemetryFrame,
  type OrchestrationV2SubagentSummary,
  type SubagentTelemetryEntry,
} from "./subagentTelemetry.ts";
import { ThreadPullRequestLink } from "./threadPullRequest.ts";
import { WorktreeSetupStreamEvent } from "./worktreeSetup.ts";

const T0 = DateTime.makeUnsafe("2026-06-20T12:00:00.000Z");
const T1 = DateTime.makeUnsafe("2026-06-20T12:01:00.000Z");
const T2 = DateTime.makeUnsafe("2026-06-20T12:02:00.000Z");
const T3 = DateTime.makeUnsafe("2026-06-20T12:03:00.000Z");
const T4 = DateTime.makeUnsafe("2026-06-20T12:04:00.000Z");
const T5 = DateTime.makeUnsafe("2026-06-20T12:05:00.000Z");

const T0_ISO = DateTime.formatIso(T0);
const T1_ISO = DateTime.formatIso(T1);
const T2_ISO = DateTime.formatIso(T2);
const T3_ISO = DateTime.formatIso(T3);
const T4_ISO = DateTime.formatIso(T4);

const ENV_ID = EnvironmentId.make("env-hobotnica-dev");
const PROJECT_ID = ProjectId.make("project-hobotnica");
const PROJECT_SECONDARY_ID = ProjectId.make("project-docs");
const THREAD_ID = ThreadId.make("thread-main-1");
const THREAD_SETTLED_ID = ThreadId.make("thread-settled-2");
const THREAD_SUBAGENT_ID = ThreadId.make("thread-subagent-4");
const RUN_1_ID = RunId.make("run-1");
const RUN_2_ID = RunId.make("run-2");
const ATTEMPT_1_ID = RunAttemptId.make("attempt-1");
const ATTEMPT_2_ID = RunAttemptId.make("attempt-2");
const ROOT_NODE_1_ID = NodeId.make("node-root-1");
const ROOT_NODE_2_ID = NodeId.make("node-root-2");
const SUBAGENT_APP_ID = NodeId.make("node-subagent-app");
const SUBAGENT_NATIVE_ID = NodeId.make("node-subagent-native");
const PROVIDER_SESSION_ID = ProviderSessionId.make("psession-codex-1");
const PROVIDER_THREAD_1_ID = ProviderThreadId.make("pthread-codex-1");
const PROVIDER_THREAD_2_ID = ProviderThreadId.make("pthread-claude-2");
const PROVIDER_TURN_1_ID = ProviderTurnId.make("pturn-1");
const PROVIDER_TURN_2_ID = ProviderTurnId.make("pturn-2");
const RUNTIME_REQ_1_ID = RuntimeRequestId.make("rreq-input-1");
const RUNTIME_REQ_2_ID = RuntimeRequestId.make("rreq-approval-2");
const MSG_USER_1_ID = MessageId.make("msg-user-1");
const MSG_ASSISTANT_1_ID = MessageId.make("msg-assistant-1");
const MSG_USER_2_ID = MessageId.make("msg-user-2");
const MSG_ASSISTANT_2_ID = MessageId.make("msg-assistant-2");
const PLAN_TODO_ID = PlanId.make("plan-todo-1");
const PLAN_PROPOSED_ID = PlanId.make("plan-proposed-1");
const HANDOFF_1_ID = ContextHandoffId.make("handoff-1");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");

const dispatchCommandRpc = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
const subscribeThreadRpc = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.subscribeThread);
if (dispatchCommandRpc === undefined || subscribeThreadRpc === undefined) {
  throw new Error("Expected orchestration V2 RPC definitions to be registered in WsRpcGroup.");
}

const rpcParser = RpcSerialization.json.makeUnsafe();
const encodeDispatchInput = Schema.encodeSync(
  RpcSerialization.json.codecFor(OrchestrationV2RpcSchemas.dispatchCommand.input),
);
const decodeDispatchInput = Schema.decodeUnknownSync(
  RpcSerialization.json.codecFor(OrchestrationV2RpcSchemas.dispatchCommand.input),
);
const encodeSubscribeThreadInput = Schema.encodeSync(
  RpcSerialization.json.codecFor(OrchestrationV2RpcSchemas.subscribeThread.input),
);
const decodeSubscribeThreadInput = Schema.decodeUnknownSync(
  RpcSerialization.json.codecFor(OrchestrationV2RpcSchemas.subscribeThread.input),
);
const dispatchExitCodec = RpcSerialization.json.codecFor(Rpc.exitSchema(dispatchCommandRpc));
const encodeDispatchExit = Schema.encodeSync(dispatchExitCodec);
const decodeDispatchExit = Schema.decodeUnknownSync(dispatchExitCodec);
const streamExitCodec = RpcSerialization.json.codecFor(
  Schema.Exit(Schema.Void, subscribeThreadRpc.errorSchema, Schema.Defect()),
);
const encodeStreamExit = Schema.encodeSync(streamExitCodec);
const decodeStreamExit = Schema.decodeUnknownSync(streamExitCodec);
const defectCodec = RpcSerialization.json.codecFor(Schema.Defect());
const encodeDefect = Schema.encodeSync(defectCodec);
const decodeDefect = Schema.decodeUnknownSync(defectCodec);

const shellStreamCodec = Schema.toCodecJson(OrchestrationV2ShellStreamItem);
const encodeShellStreamItem = Schema.encodeSync(shellStreamCodec);
const decodeShellStreamItem = Schema.decodeUnknownSync(shellStreamCodec);

const shellHttpSnapshotCodec = Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot);
const encodeShellHttpSnapshot = Schema.encodeSync(shellHttpSnapshotCodec);
const decodeShellHttpSnapshot = Schema.decodeUnknownSync(shellHttpSnapshotCodec);

const shellResumableCodec = Schema.toCodecJson(OrchestrationV2ShellResumable);
const encodeShellResumable = Schema.encodeSync(shellResumableCodec);
const decodeShellResumable = Schema.decodeUnknownSync(shellResumableCodec);

const threadStreamCodec = Schema.toCodecJson(OrchestrationV2ThreadStreamItem);
const encodeThreadStreamItem = Schema.encodeSync(threadStreamCodec);
const decodeThreadStreamItem = Schema.decodeUnknownSync(threadStreamCodec);

const historyPageCodec = Schema.toCodecJson(OrchestrationV2ThreadHistoryPage);
const encodeHistoryPage = Schema.encodeSync(historyPageCodec);
const decodeHistoryPage = Schema.decodeUnknownSync(historyPageCodec);

const serverConfigStreamCodec = Schema.toCodecJson(ServerConfigStreamEvent);
const encodeServerConfigStreamEvent = Schema.encodeSync(serverConfigStreamCodec);
const decodeServerConfigStreamEvent = Schema.decodeUnknownSync(serverConfigStreamCodec);

const encodeVoiceState = Schema.encodeSync(Schema.toCodecJson(CockpitUiVoiceStateCommand));
const encodeVoiceStatusResult = Schema.encodeSync(Schema.toCodecJson(VoiceStatusResult));
const encodeVoiceCaptureSessionEvent = Schema.encodeSync(
  Schema.toCodecJson(VoiceCaptureSessionEvent),
);
const encodeCockpitUiCommand = Schema.encodeSync(Schema.toCodecJson(CockpitUiCommand));

const commandOutputCodec = Schema.toCodecJson(OrchestrationV2CommandOutputFrame);
const encodeCommandOutput = Schema.encodeSync(commandOutputCodec);
const decodeCommandOutput = Schema.decodeUnknownSync(commandOutputCodec);

const worktreeSetupCodec = Schema.toCodecJson(WorktreeSetupStreamEvent);
const encodeWorktreeSetup = Schema.encodeSync(worktreeSetupCodec);
const decodeWorktreeSetup = Schema.decodeUnknownSync(worktreeSetupCodec);

const subagentTelemetryCodec = Schema.toCodecJson(OrchestrationV2SubagentTelemetryFrame);
const encodeSubagentTelemetry = Schema.encodeSync(subagentTelemetryCodec);
const decodeSubagentTelemetry = Schema.decodeSync(subagentTelemetryCodec);
const subagentPageCodec = Schema.toCodecJson(OrchestrationV2GetThreadSubagentsResult);
const encodeSubagentPage = Schema.encodeSync(subagentPageCodec);
const decodeSubagentPage = Schema.decodeSync(subagentPageCodec);

const nativeChildWorkCodec = Schema.toCodecJson(OrchestrationV2GetNativeChildWorkResult);
const encodeNativeChildWork = Schema.encodeSync(nativeChildWorkCodec);
const decodeNativeChildWork = Schema.decodeUnknownSync(nativeChildWorkCodec);

const turnItemResultCodec = Schema.toCodecJson(OrchestrationV2GetTurnItemResult);
const encodeTurnItemResult = Schema.encodeSync(turnItemResultCodec);
const decodeTurnItemResult = Schema.decodeUnknownSync(turnItemResultCodec);

const searchThreadsCodec = Schema.toCodecJson(OrchestrationV2SearchThreadsResult);
const encodeSearchThreads = Schema.encodeSync(searchThreadsCodec);
const decodeSearchThreads = Schema.decodeUnknownSync(searchThreadsCodec);

const prSummaryCodec = Schema.toCodecJson(PullRequestSummary);
const encodePrSummary = Schema.encodeSync(prSummaryCodec);
const decodePrSummary = Schema.decodeUnknownSync(prSummaryCodec);

const prChecksCodec = Schema.toCodecJson(PullRequestChecks);
const encodePrChecks = Schema.encodeSync(prChecksCodec);
const decodePrChecks = Schema.decodeUnknownSync(prChecksCodec);

const attachmentUploadCodec = Schema.toCodecJson(AttachmentCreateUploadUrlResult);
const encodeAttachmentUpload = Schema.encodeSync(attachmentUploadCodec);
const decodeAttachmentUpload = Schema.decodeUnknownSync(attachmentUploadCodec);

const assetUrlCodec = Schema.toCodecJson(AssetCreateUrlResult);
const encodeAssetUrl = Schema.encodeSync(assetUrlCodec);
const decodeAssetUrl = Schema.decodeUnknownSync(assetUrlCodec);

function toPlainJson<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value));
}

function encodeRpcFrameJson(envelope: unknown): unknown {
  const wire = rpcParser.encode(envelope);
  if (typeof wire !== "string") {
    throw new Error("Expected RpcSerialization.json to encode to a JSON string.");
  }
  return JSON.parse(wire);
}

function encodeBase64UrlJson(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

function makeTurnItemBase(
  id: string,
  ordinal: number,
  options: {
    readonly runId?: RunId | null;
    readonly nodeId?: NodeId | null;
    readonly providerThreadId?: ProviderThreadId | null;
    readonly providerTurnId?: ProviderTurnId | null;
    readonly status?: OrchestrationV2TurnItem["status"];
    readonly title?: string | null;
    readonly startedAt?: DateTime.Utc | null;
    readonly completedAt?: DateTime.Utc | null;
    readonly updatedAt?: DateTime.Utc;
    readonly deferredWork?: OrchestrationV2TurnItem["deferredWork"];
  } = {},
) {
  return {
    ...(options.deferredWork === undefined ? {} : { deferredWork: options.deferredWork }),
    id: TurnItemId.make(id),
    threadId: THREAD_ID,
    runId: options.runId === undefined ? RUN_1_ID : options.runId,
    nodeId: options.nodeId === undefined ? ROOT_NODE_1_ID : options.nodeId,
    providerThreadId:
      options.providerThreadId === undefined ? PROVIDER_THREAD_1_ID : options.providerThreadId,
    providerTurnId:
      options.providerTurnId === undefined ? PROVIDER_TURN_1_ID : options.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: options.status ?? ("completed" as const),
    title: options.title === undefined ? null : options.title,
    startedAt: options.startedAt === undefined ? T1 : options.startedAt,
    completedAt: options.completedAt === undefined ? T1 : options.completedAt,
    updatedAt: options.updatedAt ?? T1,
  };
}

function buildSubagentWireFixtures() {
  const telemetryEntry: SubagentTelemetryEntry = {
    key: THREAD_SUBAGENT_ID,
    subagentId: SUBAGENT_APP_ID,
    owningThreadId: THREAD_ID,
    parentThreadId: THREAD_ID,
    childThreadId: THREAD_SUBAGENT_ID,
    origin: "app_owned",
    waveId: "wave:wire-schema-review",
    rosterName: "Schema Review",
    seatIndex: 0,
    role: "auditor",
    title: "Audit wire schemas",
    providerDriver: "claudeAgent",
    providerInstanceId: "claudeAgent",
    model: "claude-opus-5-5",
    nativeSessionId: "native-sub-1",
    cwd: "/workspace/hobotnica-wt-wire",
    projectName: "hobotnica",
    phase: "tool_running",
    activeToolName: "file_change",
    currentActivityLabel: "Edit orchestrationV2.ts",
    latestSnippet: "Verified counters",
    workingSet: [
      {
        path: "/workspace/hobotnica/packages/contracts/src/orchestrationV2.ts",
        op: "edit",
        at: 1_780_000_000_000,
        source: "push",
      },
    ],
    planProgress: { completed: 2, total: 4, currentStep: "Run tests" },
    tokenUsage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
    pendingActions: [],
    startedAtMs: 1_780_000_000_000,
    updatedAtMs: 1_780_000_000_000,
    completedAtMs: null,
  };
  const summaryEntry: OrchestrationV2SubagentSummary = {
    key: THREAD_SUBAGENT_ID,
    subagentId: SUBAGENT_APP_ID,
    threadId: THREAD_ID,
    runId: RUN_1_ID,
    origin: "app_owned",
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE_INSTANCE,
    childThreadId: THREAD_SUBAGENT_ID,
    waveId: "wave:wire-schema-review",
    rosterName: "Schema Review",
    seatIndex: 0,
    role: "auditor",
    title: "Audit wire schemas",
    model: "claude-opus-5-5",
    status: "running",
    phase: "tool_running",
    promptPreview: "Audit every schema field.",
    resultPreview: null,
    activeToolName: "file_change",
    currentActivityLabel: "Edit orchestrationV2.ts",
    latestSnippet: "Verified counters",
    pendingActionCount: 0,
    startedAtMs: 1_780_000_000_000,
    updatedAtMs: 1_780_000_000_000,
    completedAtMs: null,
  };
  return {
    subagentTelemetry: toPlainJson(
      encodeSubagentTelemetry({
        type: "snapshot",
        serverTimeMs: 1_780_000_000_000,
        entries: [
          { ...telemetryEntry, lifecycle: { phase: "working", atMs: 1_780_000_000_000 } },
          {
            ...telemetryEntry,
            key: SUBAGENT_NATIVE_ID,
            subagentId: SUBAGENT_NATIVE_ID,
            origin: "provider_native",
            childThreadId: null,
          },
          {
            ...telemetryEntry,
            key: THREAD_ID,
            subagentId: THREAD_ID,
            parentThreadId: null,
            childThreadId: null,
            origin: "root",
            chiefOfStaffScope: "global",
            waveId: null,
          },
        ],
      }),
    ),
    subagentPage: toPlainJson(
      encodeSubagentPage({
        entries: [
          { ...summaryEntry, lifecycle: { phase: "working", atMs: 1_780_000_000_000 } },
          {
            ...summaryEntry,
            key: SUBAGENT_NATIVE_ID,
            subagentId: SUBAGENT_NATIVE_ID,
            origin: "provider_native",
            childThreadId: null,
          },
        ],
        nextCursor: null,
      }),
    ),
  };
}

function buildCockpitWireGoldenFixtures() {
  const primaryPullRequest: ThreadPullRequestLink = {
    host: "github.com",
    repository: "TokenBrice/hobotnica",
    number: 108,
    url: "https://github.com/TokenBrice/hobotnica/pull/108",
    repositoryWebUrl: "https://github.com/TokenBrice/hobotnica",
    source: "created",
    linkedAt: T0_ISO,
    snapshot: {
      state: "open",
      title: "Capture Stage 0.4 wire-codec golden fixtures",
      headBranch: "feat/cockpit-wire-fixtures",
      baseBranch: "main",
      isDraft: false,
      updatedAt: T1_ISO,
      syncedAt: T1_ISO,
      author: {
        login: "TokenBrice",
        name: "TokenBrice",
        avatarUrl: "https://avatars.githubusercontent.com/u/1",
      },
      additions: 420,
      deletions: 12,
      changedFiles: 3,
      reviewDecision: "approved",
      checksState: "passing",
      mergeability: "mergeable",
      rebaseRequired: false,
    },
    stack: {
      kind: "native",
      id: "stack-108",
      number: 108,
      url: "https://github.com/TokenBrice/hobotnica/pull/108",
      base: "main",
      layers: [
        { number: 107, headBranch: "feat/cockpit-reducer", state: "merged" },
        { number: 108, headBranch: "feat/cockpit-wire-fixtures", state: "open" },
      ],
    },
    watch: {
      startedAt: T1_ISO,
      headSha: "abc123def4567890",
      failedChecks: [],
      passed: true,
      passedChecks: ["typecheck", "unit-tests"],
      passedCheckIds: { typecheck: "CR_kwDOExampleA1", "unit-tests": "CR_kwDOExampleA2" },
      failedCheckIds: { lint: "CR_lint_1" },
      completionOwed: true,
      remarksThrough: T1_ISO,
      remarkIds: ["remark-1"],
      conflicting: false,
      wakes: 0,
      checksPending: false,
    },
  };

  const primaryProject: OrchestrationProjectShell = {
    id: PROJECT_ID,
    title: "hobotnica",
    hasCustomTitle: false,
    workspaceRoot: "/workspace/hobotnica",
    repositoryIdentity: {
      canonicalKey: "github.com/TokenBrice/hobotnica",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:TokenBrice/hobotnica.git",
      },
      webUrl: "https://github.com/TokenBrice/hobotnica",
      rootPath: "/workspace/hobotnica",
      displayName: "TokenBrice/hobotnica",
      provider: SourceControlProviderKind.make("github"),
      owner: "TokenBrice",
      name: "hobotnica",
    },
    defaultModelSelection: {
      instanceId: CODEX_INSTANCE,
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
    defaultThreadEnvMode: "worktree",
    fileDefaultInteractionMode: "plan",
    fileDefaultThreadEnvMode: "worktree",
    autoPull: false,
    faviconPath: null,
    projectIcon: null,
    voiceDictionary: [{ term: "Хоботница", aliases: ["octopus"] }],
    repoTeamRosters: [
      {
        id: "repo-council",
        name: "Repo Council",
        keywords: ["council"],
        seats: [{ id: "reviewer", label: "Reviewer" }],
      },
    ],
    scripts: [
      {
        id: "setup",
        name: "Install deps",
        command: "vp i",
        runOnWorktreeCreate: true,
      },
    ],
    pinnedAt: T0_ISO,
    archivedAt: null,
    createdAt: T0_ISO,
    updatedAt: T1_ISO,
  };

  const secondaryProject: OrchestrationProjectShell = {
    id: PROJECT_SECONDARY_ID,
    title: "docs",
    workspaceRoot: "/workspace/docs",
    defaultModelSelection: null,
    scripts: [],
    createdAt: T0_ISO,
    updatedAt: T0_ISO,
  };

  const activeThreadShell: OrchestrationV2ThreadShell = {
    chiefOfStaffScope: "project",
    launchedByThreadId: THREAD_SETTLED_ID,
    activeThreadWatches: [
      { watchId: "watch-1", targetThreadId: THREAD_SETTLED_ID, wakeGroup: "phase-1" },
      { watchId: "watch-2", targetThreadId: THREAD_SUBAGENT_ID },
    ],
    createdBy: "user",
    creationSource: "web",
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Cockpit wire fixture verification",
    providerInstanceId: CODEX_INSTANCE,
    modelSelection: {
      instanceId: CODEX_INSTANCE,
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/cockpit-wire-fixtures",
    worktreePath: "/workspace/hobotnica-wt-wire",
    linkedPullRequest: {
      projectId: PROJECT_ID,
      repository: "TokenBrice/hobotnica",
      number: 108,
      url: "https://github.com/TokenBrice/hobotnica/pull/108",
    },
    pullRequests: [primaryPullRequest],
    branchPullRequest: null,
    issues: [],
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: THREAD_ID,
    },
    forkedFrom: null,
    activeProviderThreadId: PROVIDER_THREAD_1_ID,
    latestRunId: RUN_1_ID,
    latestRunRequestedAt: T1,
    latestRunStartedAt: T1,
    latestRunCompletedAt: null,
    activeRunId: RUN_1_ID,
    activityRunStartedAt: T1,
    activityRunStatus: "running",
    status: "running",
    pendingRuntimeRequest: {
      id: RUNTIME_REQ_1_ID,
      kind: "user_input",
      createdAt: T1,
      blocking: true,
      userOnly: false,
    },
    activeSubagentCount: 1,
    pendingOperatorActionCount: 2,
    pendingOperatorActions: [
      {
        kind: "paused_task",
        id: "node-subagent-paused",
        summary: "Delegated task paused",
        createdAt: DateTime.formatIso(T5),
      },
    ],
    latestVisibleMessage: null,
    latestUserMessageAt: T1,
    latestUserAuthoredMessageAt: T1,
    hasActionableProposedPlan: true,
    pendingBackgroundTasks: [
      {
        taskId: "bg-subagent-1",
        kind: "subagent",
        description: "Verify fixture decode",
        providerInstanceId: CLAUDE_INSTANCE,
        childThreadId: THREAD_SUBAGENT_ID,
      },
      {
        taskId: "bg-cmd-1",
        kind: "command",
        command: "vp test run",
        description: "Run contract suite",
        awaited: true,
        needsUserAction: true,
        needsUserActionAt: T1_ISO,
      },
    ],
    providerInstanceHistory: [CODEX_INSTANCE, CLAUDE_INSTANCE],
    itemCount: 18,
    visibleItemCount: 18,
    createdAt: T0,
    updatedAt: T1,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    activeOrderKey: "b0",
    lastVisitedAt: T1,
    opens: {
      openedAt: DateTime.toEpochMillis(T1),
      score: 4.5,
      picks: [{ query: "wire", at: DateTime.toEpochMillis(T1) }],
    },
    deletedAt: null,
  };

  const settledThreadShell: OrchestrationV2ThreadShell = {
    createdBy: "user",
    creationSource: "web",
    id: THREAD_SETTLED_ID,
    projectId: PROJECT_ID,
    title: "Port cockpit projection reducer",
    providerInstanceId: CLAUDE_INSTANCE,
    modelSelection: { instanceId: CLAUDE_INSTANCE, model: "claude-opus-5-5" },
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
    branch: "feat/cockpit-reducer",
    worktreePath: null,
    pullRequests: [],
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: THREAD_SETTLED_ID,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    activeSubagentCount: 0,
    pendingOperatorActionCount: 0,
    latestVisibleMessage: {
      id: MessageId.make("msg-settled-1"),
      role: "assistant",
      text: "Reducer port merged and verified.",
      updatedAt: T0,
    },
    latestUserMessageAt: T0,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [CLAUDE_INSTANCE],
    itemCount: 4,
    visibleItemCount: 4,
    createdAt: T0,
    updatedAt: T0,
    archivedAt: null,
    settledOverride: "settled",
    settledAt: T0,
    lastVisitedAt: T0,
    deletedAt: null,
  };

  const subagentThreadShell: OrchestrationV2ThreadShell = {
    createdBy: "agent",
    creationSource: "mcp",
    id: THREAD_SUBAGENT_ID,
    projectId: PROJECT_ID,
    title: "Audit wire schemas",
    providerInstanceId: CLAUDE_INSTANCE,
    modelSelection: { instanceId: CLAUDE_INSTANCE, model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/cockpit-wire-fixtures",
    worktreePath: "/workspace/hobotnica-wt-wire",
    lineage: {
      parentThreadId: THREAD_ID,
      relationshipToParent: "subagent",
      rootThreadId: THREAD_ID,
    },
    forkedFrom: { type: "node", nodeId: SUBAGENT_APP_ID },
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "running",
    activityRunStartedAt: T1,
    activityRunStatus: "running",
    pendingRuntimeRequest: null,
    activeSubagentCount: 0,
    pendingOperatorActionCount: 0,
    latestVisibleMessage: null,
    latestUserMessageAt: T1,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [CLAUDE_INSTANCE],
    itemCount: 2,
    visibleItemCount: 2,
    createdAt: T1,
    updatedAt: T1,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  };

  const olderSettled = {
    before: T0_ISO,
    asOfSequence: 50,
    counts: [{ projectId: PROJECT_ID, count: 3 }],
  };

  const shellSnapshot: OrchestrationV2ShellHttpSnapshot = {
    schemaVersion: 2,
    snapshotSequence: 50,
    projects: [primaryProject, secondaryProject],
    threads: [activeThreadShell, settledThreadShell, subagentThreadShell],
    archivedThreads: [],
    olderSettled,
    projectIdentities: "github.com/TokenBrice/hobotnica",
  };

  const shellStreamSnapshotItem: OrchestrationV2ShellStreamItem = {
    kind: "snapshot",
    snapshot: {
      schemaVersion: shellSnapshot.schemaVersion,
      snapshotSequence: shellSnapshot.snapshotSequence,
      projects: shellSnapshot.projects,
      threads: shellSnapshot.threads,
      archivedThreads: shellSnapshot.archivedThreads,
      olderSettled,
    },
    resolvedRepositoryIdentityRoots: ["/workspace/hobotnica"],
  };

  const shellStreamItems = {
    snapshot: toPlainJson(encodeShellStreamItem(shellStreamSnapshotItem)),
    projectUpdated: toPlainJson(
      encodeShellStreamItem({
        kind: "project.updated",
        sequence: 51,
        project: { ...primaryProject, updatedAt: T2_ISO },
      }),
    ),
    projectRemoved: toPlainJson(
      encodeShellStreamItem({
        kind: "project.removed",
        sequence: 52,
        projectId: PROJECT_SECONDARY_ID,
      }),
    ),
    threadUpdated: toPlainJson(
      encodeShellStreamItem({
        kind: "thread.updated",
        sequence: 53,
        location: "active",
        thread: {
          ...activeThreadShell,
          status: "completed",
          activeRunId: null,
          activityRunStatus: null,
          pendingRuntimeRequest: null,
          updatedAt: T2,
        },
      }),
    ),
    threadRemoved: toPlainJson(
      encodeShellStreamItem({
        kind: "thread.removed",
        sequence: 54,
        location: "active",
        threadId: THREAD_SETTLED_ID,
      }),
    ),
    synchronized: toPlainJson(encodeShellStreamItem({ kind: "synchronized" })),
    synchronizedThrough: toPlainJson(
      encodeShellStreamItem({ kind: "synchronized", throughSequence: 55 }),
    ),
    snapshotRequired: toPlainJson(encodeShellStreamItem({ kind: "snapshot-required" })),
  };

  const providerCapabilities: OrchestrationV2ProviderCapabilities = {
    sessions: {
      supportsMultipleProviderThreadsPerSession: true,
      supportsModelSwitchInSession: true,
      supportsRuntimeModeSwitchInSession: true,
    },
    threads: {
      canForkThread: true,
      canForkFromTurn: true,
      canForkWhileSourceRunning: true,
    },
    turns: {
      supportsNativeGoals: true,
      exposesNativeTurnId: true,
      supportsInterrupt: true,
      supportsNativeResume: true,
      supportsActiveSteering: true,
      activeSteeringAcceptsAttachments: true,
      supportsSteeringByInterruptRestart: true,
      supportsQueuedMessages: true,
    },
    tools: {
      supportsBackgroundWait: true,
    },
    context: {
      acceptsSyntheticUserContext: true,
      canConsumeHandoffSummaries: true,
      supportsDeltaHandoff: true,
      supportsFullThreadHandoff: true,
    },
    checkpointing: {
      providerCanRollbackConversation: true,
    },
    identity: {
      nativeThreadIds: "strong",
    },
    runtimePolicy: { enforcement: "native" },
  };

  const baseAppThread: OrchestrationV2AppThread = {
    launchedByThreadId: THREAD_SETTLED_ID,
    createdBy: "user",
    creationSource: "web",
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Cockpit wire fixture verification",
    providerInstanceId: CODEX_INSTANCE,
    modelSelection: {
      instanceId: CODEX_INSTANCE,
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/cockpit-wire-fixtures",
    worktreePath: "/workspace/hobotnica-wt-wire",
    pullRequests: [primaryPullRequest],
    issues: [],
    activeProviderThreadId: PROVIDER_THREAD_1_ID,
    historyOrigin: "native",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: THREAD_ID,
    },
    forkedFrom: null,
    createdAt: T0,
    updatedAt: T1,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    activeOrderKey: "b0",
    lastVisitedAt: T1,
    opens: {
      openedAt: DateTime.toEpochMillis(T1),
      score: 4.5,
      picks: [{ query: "wire", at: DateTime.toEpochMillis(T1) }],
    },
    deletedAt: null,
  };

  const run1: OrchestrationV2Run = {
    id: RUN_1_ID,
    threadId: THREAD_ID,
    ordinal: 1,
    providerInstanceId: CODEX_INSTANCE,
    modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
    providerThreadId: PROVIDER_THREAD_1_ID,
    userMessageId: MSG_USER_1_ID,
    rootNodeId: ROOT_NODE_1_ID,
    activeAttemptId: ATTEMPT_1_ID,
    status: "completed",
    requestedAt: T0,
    startedAt: T0,
    completedAt: T1,
    contextHandoffId: null,
  };

  const attempt1: OrchestrationV2RunAttempt = {
    id: ATTEMPT_1_ID,
    nativeThreadId: "native-codex-thread-1",
    runId: RUN_1_ID,
    attemptOrdinal: 1,
    rootNodeId: ROOT_NODE_1_ID,
    providerInstanceId: CODEX_INSTANCE,
    providerThreadId: PROVIDER_THREAD_1_ID,
    providerTurnId: PROVIDER_TURN_1_ID,
    reason: "initial",
    status: "completed",
    startedAt: T0,
    completedAt: T1,
    startedModes: { runtimeMode: "full-access", interactionMode: "default" },
  };

  const providerSession1: OrchestrationV2ProviderSession = {
    id: PROVIDER_SESSION_ID,
    driver: CODEX_DRIVER,
    providerInstanceId: CODEX_INSTANCE,
    status: "ready",
    cwd: "/workspace/hobotnica-wt-wire",
    model: "gpt-5.4",
    capabilities: providerCapabilities,
    extensionStatuses: [{ key: "mcp:t3", text: "Connected" }],
    createdAt: T0,
    updatedAt: T1,
    lastError: null,
  };

  const providerThread1: OrchestrationV2ProviderThread = {
    id: PROVIDER_THREAD_1_ID,
    driver: CODEX_DRIVER,
    providerInstanceId: CODEX_INSTANCE,
    providerSessionId: PROVIDER_SESSION_ID,
    appThreadId: THREAD_ID,
    ownerNodeId: ROOT_NODE_1_ID,
    nativeThreadRef: {
      driver: CODEX_DRIVER,
      nativeId: "native-codex-thread-1",
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [
      {
        taskId: "bg-subagent-1",
        kind: "subagent",
        description: "Verify fixture decode",
        providerInstanceId: CLAUDE_INSTANCE,
        childThreadId: THREAD_SUBAGENT_ID,
      },
      {
        taskId: "bg-cmd-1",
        kind: "command",
        command: "vp test run",
        description: "Run contract suite",
        awaited: true,
        needsUserAction: true,
        needsUserActionAt: T1_ISO,
      },
      {
        taskId: "bg-mon-1",
        kind: "monitor",
        description: "Watch CI checks",
      },
      {
        taskId: "bg-generic-1",
        kind: "background_task",
        description: "Index workspace",
      },
    ],
    contextUsage: {
      usedTokens: 18_500,
      totalProcessedTokens: 24_000,
      maxTokens: 200_000,
      inputTokens: 15_000,
      cachedInputTokens: 6_000,
      outputTokens: 3_500,
      reasoningOutputTokens: 900,
      toolUses: 4,
      durationMs: 12_400,
      compactsAutomatically: true,
      autoCompactThreshold: 160_000,
      cost: { amount: 0.14, currency: "USD" },
    },
    nativeMetadata: {
      itemIdentityVersion: 2,
      modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
    },
    goal: {
      objective: "Capture every wire fixture before deleting client-runtime",
      status: "active",
      tokensUsed: 18_500,
      tokenBudget: 200_000,
      timeUsedSeconds: 45,
      checks: 2,
      lastCheck: "All codecs green",
    },
    createdAt: T0,
    updatedAt: T1,
  };

  const providerTurn1: OrchestrationV2ProviderTurn = {
    id: PROVIDER_TURN_1_ID,
    providerThreadId: PROVIDER_THREAD_1_ID,
    nodeId: ROOT_NODE_1_ID,
    runAttemptId: ATTEMPT_1_ID,
    nativeTurnRef: {
      driver: CODEX_DRIVER,
      nativeId: "native-turn-1",
      strength: "strong",
      ordinal: 1,
    },
    ordinal: 1,
    status: "completed",
    startedAt: T0,
    completedAt: T1,
    tokenUsage: {
      usedTokens: 18_500,
      maxTokens: 200_000,
      inputTokens: 15_000,
      cachedInputTokens: 6_000,
      outputTokens: 3_500,
      reasoningOutputTokens: 900,
      updatedAt: T1_ISO,
    },
    turnTokenUsage: {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 15_000,
      outputTokens: 3_500,
      cachedInputTokens: 6_000,
      reasoningTokens: 900,
      hasSubagents: true,
      models: ["gpt-5.4"],
    },
    model: "gpt-5.4",
  };

  const userMessage1: OrchestrationV2ConversationMessage = {
    createdBy: "user",
    creationSource: "web",
    id: MSG_USER_1_ID,
    threadId: THREAD_ID,
    runId: RUN_1_ID,
    nodeId: ROOT_NODE_1_ID,
    role: "user",
    text: "Capture golden wire-codec JSON fixtures for cockpit.",
    suppressedRosterIds: ["schema-review"],
    attachments: [
      {
        type: "image",
        id: ChatAttachmentId.make("att-img-1"),
        name: "wire-diagram.png",
        mimeType: "image/png",
        sizeBytes: 4096,
      },
    ],
    streaming: false,
    createdAt: T0,
    updatedAt: T0,
  };

  const assistantMessage1: OrchestrationV2ConversationMessage = {
    createdBy: "agent",
    creationSource: "provider",
    id: MSG_ASSISTANT_1_ID,
    threadId: THREAD_ID,
    runId: RUN_1_ID,
    nodeId: ROOT_NODE_1_ID,
    role: "assistant",
    text: "Captured initial snapshot turn items.",
    attachments: [],
    streaming: false,
    createdAt: T0,
    updatedAt: T1,
  };

  const deferredWorkCursor = encodeBase64UrlJson({
    v: 1,
    seq: 100,
    st: THREAD_ID,
    si: "item-work-anchor-last",
    p: 1_000_006,
    inclusive: true,
  });

  const userMessageTurnItem: OrchestrationV2TurnItem = {
    ...makeTurnItemBase("item-user-1", 1_000_001, {
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    }),
    createdBy: "user",
    creationSource: "web",
    type: "user_message",
    messageId: MSG_USER_1_ID,
    inputIntent: "turn_start",
    text: userMessage1.text,
    attachments: userMessage1.attachments,
    modelSwitch: {
      from: { instanceId: CLAUDE_INSTANCE, model: "claude-opus-5-5" },
      to: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
    },
  };

  const snapshotAssistantTurnItem: OrchestrationV2TurnItem = {
    ...makeTurnItemBase("item-assistant-1", 1_000_002, {
      startedAt: T0,
      completedAt: T1,
      updatedAt: T1,
      deferredWork: {
        cursor: deferredWorkCursor,
        itemCount: 4,
        lastOrdinal: 1_000_006,
      },
    }),
    type: "assistant_message",
    phase: "final_answer",
    messageId: MSG_ASSISTANT_1_ID,
    text: assistantMessage1.text,
    streaming: false,
  };

  const runLedger = {
    runs: 1,
    wallMs: 10_000,
    turnCount: 1,
    inputTokens: 240,
    cachedInputTokens: null,
    outputTokens: 17,
    usageStatus: "complete",
    pausedCount: 0,
    ackRuns: 0,
  } as const;
  const fullProjection: OrchestrationV2ClientThreadProjection = {
    runLedger,
    waveRunLedgers: {
      "wave:wire-schema-review": { ...runLedger, pausedCount: 1, usageStatus: "partial" },
    },
    thread: baseAppThread,
    runs: [run1],
    attempts: [attempt1],
    subagents: [],
    providerSessions: [providerSession1],
    providerThreads: [providerThread1],
    providerTurns: [providerTurn1],
    runtimeRequests: [],
    messages: [userMessage1, assistantMessage1],
    plans: [],
    turnItems: [userMessageTurnItem, snapshotAssistantTurnItem],
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: userMessageTurnItem.id,
        item: userMessageTurnItem,
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: snapshotAssistantTurnItem.id,
        item: snapshotAssistantTurnItem,
      },
    ],
    updatedAt: T1,
  };

  const historyCursor = encodeBase64UrlJson({
    v: 1,
    seq: 100,
    st: THREAD_ID,
    si: userMessageTurnItem.id,
    p: 0,
  });

  const boundedProjection: OrchestrationV2ClientThreadProjection = {
    ...fullProjection,
    turnItems: [],
  };

  const snapshotFullItem: OrchestrationV2ThreadStreamItem = {
    kind: "snapshot",
    snapshotSequence: 100,
    projection: fullProjection,
  };

  const snapshotBoundedItem: OrchestrationV2ThreadStreamItem = {
    kind: "snapshot",
    snapshotSequence: 100,
    projection: boundedProjection,
    historyCursor,
    hasMoreHistory: true,
    latestLocalTurnOrdinal: 1_000_002,
    turnItemsOmitLocalVisible: true,
  };

  const snapshotBoundedWithIdTableItem: OrchestrationV2ThreadStreamItem = {
    ...snapshotBoundedItem,
    idTable: true,
  };

  const run2Created: OrchestrationV2Run = {
    id: RUN_2_ID,
    threadId: THREAD_ID,
    ordinal: 2,
    providerInstanceId: CLAUDE_INSTANCE,
    modelSelection: { instanceId: CLAUDE_INSTANCE, model: "claude-opus-5-5" },
    providerThreadId: PROVIDER_THREAD_2_ID,
    userMessageId: MSG_USER_2_ID,
    rootNodeId: ROOT_NODE_2_ID,
    activeAttemptId: ATTEMPT_2_ID,
    status: "running",
    requestedAt: T2,
    startedAt: T2,
    completedAt: null,
    contextHandoffId: HANDOFF_1_ID,
    turnLimitContinuationOfRunId: RUN_1_ID,
    requiredNativeSessionId: "session-native-child",
    turnLimitContinuationModes: { runtimeMode: "approval-required", interactionMode: "plan" },
    outputSchema: {
      type: "object",
      properties: { status: { type: "string" } },
      required: ["status"],
    },
  };

  const run2Completed: OrchestrationV2Run = {
    ...run2Created,
    status: "completed",
    completedAt: T5,
  };

  const attempt2: OrchestrationV2RunAttempt = {
    id: ATTEMPT_2_ID,
    nativeThreadId: "native-claude-session-2",
    runId: RUN_2_ID,
    attemptOrdinal: 1,
    rootNodeId: ROOT_NODE_2_ID,
    providerInstanceId: CLAUDE_INSTANCE,
    providerThreadId: PROVIDER_THREAD_2_ID,
    providerTurnId: PROVIDER_TURN_2_ID,
    reason: "initial",
    status: "running",
    startedAt: T2,
    completedAt: null,
    startedModes: { runtimeMode: "full-access", interactionMode: "default" },
  };

  const providerThread2: OrchestrationV2ProviderThread = {
    id: PROVIDER_THREAD_2_ID,
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE_INSTANCE,
    providerSessionId: null,
    appThreadId: THREAD_ID,
    ownerNodeId: ROOT_NODE_2_ID,
    nativeThreadRef: {
      driver: CLAUDE_DRIVER,
      nativeId: "native-claude-session-2",
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [HANDOFF_1_ID],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: {
      claudeAttachmentBudget: { bytesUsed: 4096, pagesUsed: 0 },
    },
    goal: null,
    createdAt: T2,
    updatedAt: T2,
  };

  const providerTurn2Running: OrchestrationV2ProviderTurn = {
    id: PROVIDER_TURN_2_ID,
    providerThreadId: PROVIDER_THREAD_2_ID,
    nodeId: ROOT_NODE_2_ID,
    runAttemptId: ATTEMPT_2_ID,
    nativeTurnRef: {
      driver: CLAUDE_DRIVER,
      nativeId: "native-claude-turn-2",
      strength: "strong",
      ordinal: 2,
    },
    ordinal: 2,
    status: "running",
    startedAt: T2,
    completedAt: null,
    tokenUsage: {
      usedTokens: 21_400,
      maxTokens: 200_000,
      inputTokens: 17_200,
      cachedInputTokens: 12_000,
      outputTokens: 4_200,
      updatedAt: T3_ISO,
    },
    model: "claude-opus-5-5",
  };

  const providerTurn2CompletedWithoutTokenUsage: OrchestrationV2ProviderTurn = {
    id: PROVIDER_TURN_2_ID,
    providerThreadId: PROVIDER_THREAD_2_ID,
    nodeId: ROOT_NODE_2_ID,
    runAttemptId: ATTEMPT_2_ID,
    nativeTurnRef: providerTurn2Running.nativeTurnRef,
    ordinal: 2,
    status: "completed",
    startedAt: T2,
    completedAt: T5,
    model: "claude-opus-5-5",
  };

  const subagentAppOwned: OrchestrationV2Subagent = {
    id: SUBAGENT_APP_ID,
    threadId: THREAD_ID,
    runId: RUN_2_ID,
    parentNodeId: ROOT_NODE_2_ID,
    origin: "app_owned",
    createdBy: "agent",
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE_INSTANCE,
    providerThreadId: null,
    childThreadId: THREAD_SUBAGENT_ID,
    nativeTaskRef: null,
    prompt: "Audit every schema field and report discrepancies.",
    title: "Schema Auditor",
    model: "claude-opus-5-5",
    modelSelection: { instanceId: CLAUDE_INSTANCE, model: "claude-opus-5-5" },
    executedModel: "claude-opus-5-5",
    completionWake: "wave_barrier",
    waveId: "wave:wire-schema-review",
    rosterName: "Schema Review",
    seatIndex: 0,
    completionDelivery: { state: "pending", observedByRunId: null },
    status: "running",
    progress: "Inspecting orchestrationV2.ts",
    result: null,
    startedAt: T2,
    completedAt: null,
    updatedAt: T3,
  };

  const subagentAppOwnedDedupedUpdate: OrchestrationV2Subagent = {
    ...subagentAppOwned,
    prompt: "",
    promptOmitted: true,
    status: "completed",
    progress: "Done",
    result: "All 15 kept turn-item variants verified.",
    completedAt: T4,
    updatedAt: T4,
  };

  const subagentProviderNative: OrchestrationV2Subagent = {
    id: SUBAGENT_NATIVE_ID,
    threadId: THREAD_ID,
    runId: RUN_2_ID,
    parentNodeId: ROOT_NODE_2_ID,
    origin: "provider_native",
    createdBy: "agent",
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE_INSTANCE,
    providerThreadId: PROVIDER_THREAD_2_ID,
    childThreadId: null,
    nativeTaskRef: {
      driver: CLAUDE_DRIVER,
      nativeId: "claude-native-task-9",
      strength: "strong",
    },
    prompt: "Run multi-phase fixture verification workflow",
    title: "Native Workflow Coordinator",
    model: "claude-opus-5-5",
    status: "completed",
    workflow: {
      name: "wire-verification",
      runHandles: {
        runId: "wf-run-1",
        transcriptDir: "/tmp/wf-run-1",
        scriptPath: "/tmp/wf-run-1/workflow.py",
      },
      phases: [{ index: 0, title: "Encode & decode" }],
      agents: [
        {
          index: 1,
          label: "Codec Checker",
          agentId: "agent-codec-1",
          state: "completed",
          phaseIndex: 0,
          phaseTitle: "Encode & decode",
          model: "claude-opus-5-5",
          effort: "high",
          speed: "standard",
          attempt: 1,
          totalTokens: 4_200,
          toolCalls: 3,
          durationMs: 2_500,
          queuedAt: DateTime.toEpochMillis(T2),
          startedAt: DateTime.toEpochMillis(T2),
          completedAt: DateTime.toEpochMillis(T3),
          prompt: "Check wire codecs",
          result: "All wire codecs round-trip cleanly.",
        },
      ],
      totalTokens: 4_200,
      toolCalls: 3,
      durationMs: 2_500,
    },
    result: "Workflow passed with zero schema mismatches.",
    resultTruncated: true,
    startedAt: T2,
    completedAt: T3,
    updatedAt: T3,
  };

  const runtimeRequestUserInput: OrchestrationV2RuntimeRequest = {
    id: RUNTIME_REQ_1_ID,
    nodeId: ROOT_NODE_2_ID,
    providerTurnId: PROVIDER_TURN_2_ID,
    nativeRequestRef: {
      driver: CLAUDE_DRIVER,
      nativeId: "native-req-input-1",
      strength: "strong",
    },
    kind: "user_input",
    status: "pending",
    responseCapability: {
      type: "live",
      providerSessionId: PROVIDER_SESSION_ID,
      supportsFeedback: true,
    },
    createdAt: T3,
    resolvedAt: null,
  };

  const runtimeRequestApprovalResolved: OrchestrationV2RuntimeRequest = {
    id: RUNTIME_REQ_2_ID,
    nodeId: ROOT_NODE_2_ID,
    providerTurnId: PROVIDER_TURN_2_ID,
    nativeRequestRef: null,
    kind: "command",
    status: "resolved",
    responseCapability: { type: "message" },
    createdAt: T3,
    resolvedAt: T4,
    decision: "accept",
    feedback: "Approved for golden fixture run.",
  };

  const userMessage2: OrchestrationV2ConversationMessage = {
    createdBy: "user",
    creationSource: "web",
    id: MSG_USER_2_ID,
    threadId: THREAD_ID,
    runId: RUN_2_ID,
    nodeId: ROOT_NODE_2_ID,
    role: "user",
    text: "Exercise every kept turn-item variant in run 2.",
    attachments: [],
    streaming: false,
    createdAt: T2,
    updatedAt: T2,
  };

  const assistantMessage2: OrchestrationV2ConversationMessage = {
    createdBy: "agent",
    creationSource: "provider",
    id: MSG_ASSISTANT_2_ID,
    threadId: THREAD_ID,
    runId: RUN_2_ID,
    nodeId: ROOT_NODE_2_ID,
    role: "assistant",
    text: "All 15 kept OrchestrationV2TurnItem variants and auxiliary wire payloads are captured.",
    attachments: [],
    streaming: false,
    createdAt: T3,
    updatedAt: T4,
  };

  const todoPlanArtifact: OrchestrationV2PlanArtifact = {
    id: PLAN_TODO_ID,
    threadId: THREAD_ID,
    runId: RUN_2_ID,
    nodeId: ROOT_NODE_2_ID,
    status: "active",
    kind: "todo_list",
    steps: [
      {
        id: "step-1",
        text: "Encode WS RPC envelopes",
        status: "completed",
        durationAnchorAt: T2_ISO,
        durationMs: 1_200,
      },
      {
        id: "step-2",
        text: "Encode OrchestrationV2 stream items",
        status: "running",
        durationAnchorAt: T3_ISO,
      },
      {
        id: "step-3",
        text: "Verify cockpit projection reducer",
        status: "pending",
      },
    ],
    explanation: "Tracking Stage 0.4 golden fixture generation.",
  };

  const proposedPlanArtifact: OrchestrationV2PlanArtifact = {
    id: PLAN_PROPOSED_ID,
    threadId: THREAD_ID,
    runId: RUN_2_ID,
    nodeId: ROOT_NODE_2_ID,
    status: "draft",
    kind: "proposed_plan",
    markdown:
      "# Stage 0.4 Wire Fixture Plan\n\n1. Generate via Effect JSON codecs.\n2. Verify round-trip.",
  };

  const run2ItemBase = (
    id: string,
    ordinal: number,
    overrides: Parameters<typeof makeTurnItemBase>[2] = {},
  ) =>
    makeTurnItemBase(id, ordinal, {
      runId: RUN_2_ID,
      nodeId: ROOT_NODE_2_ID,
      providerThreadId: PROVIDER_THREAD_2_ID,
      providerTurnId: PROVIDER_TURN_2_ID,
      startedAt: T2,
      completedAt: T3,
      updatedAt: T3,
      ...overrides,
    });

  const turnItemUserMessage2: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-user", 2_000_001, { completedAt: T2, updatedAt: T2 }),
    createdBy: "user",
    creationSource: "web",
    type: "user_message",
    messageId: MSG_USER_2_ID,
    inputIntent: "turn_start",
    text: userMessage2.text,
    attachments: [],
  };

  const turnItemReasoning: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-reasoning", 2_000_002),
    type: "reasoning",
    text: "Checking every discriminated union member in orchestrationV2.ts before emitting fixtures.",
    streaming: false,
  };

  const turnItemCommandExecution: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-command", 2_000_003, { title: "Run contracts tests" }),
    type: "command_execution",
    input: "vp test run packages/contracts/src/orchestrationV2.test.ts",
    output: "✓ 12 passed (12)\n",
    outputIndicatesFailure: false,
    exitCode: 0,
    monitor: false,
    completionWake: "always",
  };

  const turnItemCommandOmitted: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-command-omitted", 2_000_004, { title: "Large build log" }),
    type: "command_execution",
    input: "vp build",
    outputOmitted: true,
    exitCode: 0,
  };

  const turnItemFileChange: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-file-change", 2_000_005, { title: "Edit fixture test" }),
    type: "file_change",
    fileName: "packages/contracts/src/cockpitWireFixtures.test.ts",
    additions: 14,
    deletions: 2,
    diffStr: "@@ -1,2 +1,14 @@\n-old\n+new\n",
    oldStr: "old\n",
    newStr: "new\n",
    changes: [
      {
        operation: "modify",
        path: "packages/contracts/src/cockpitWireFixtures.test.ts",
        fileType: "text",
        mimeType: "text/typescript",
      },
    ],
  };

  const turnItemDynamicToolHtmlRender: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-tool-html-render", 2_000_006, { title: "Render wire latency chart" }),
    type: "dynamic_tool",
    toolName: "html_render",
    input: {
      title: "Wire Codec Coverage",
      height: 320,
      html: "<div>Wire Codec Coverage</div>",
    },
    output: {
      htmlRender: {
        attachmentId: "att-html-render-1",
        title: "Wire Codec Coverage",
        height: 320,
        heights: [
          [390, 410],
          [728, 320],
        ],
      },
      message: "Rendered above your reply.",
    },
  };

  const turnItemDynamicToolSentMessage: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-tool-sent-message", 2_000_007, { title: "Send draft to user" }),
    type: "dynamic_tool",
    toolName: "send_to_user",
    input: { message: "## Golden Fixture Summary\n\nAll codecs matched." },
    output: {
      sentMessage: "## Golden Fixture Summary\n\nAll codecs matched.",
      message: "Shown to the user.",
    },
  };

  const turnItemDynamicToolViewedImage: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-tool-viewed-image", 2_000_008, { title: "Inspect screenshot" }),
    type: "dynamic_tool",
    toolName: "view_image",
    viewedImagePath: "/workspace/hobotnica/docs/cockpit-preview.png",
    input: { path: "/workspace/hobotnica/docs/cockpit-preview.png" },
    output: { width: 1280, height: 720, mimeType: "image/png" },
  };

  const turnItemWebSearch: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-web-search", 2_000_009, { title: "Search Effect RPC JSON framing" }),
    type: "web_search",
    patterns: ["effect rpc RpcSerialization layerJson"],
    results: [
      {
        title: "Effect RPC Serialization",
        url: "https://effect.website/docs/rpc",
        snippet: "RpcSerialization.layerJson encodes single or batched JSON envelopes.",
      },
    ],
  };

  const turnItemSubagentAppOwned: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-subagent-app", 2_000_010, {
      title: "Schema Auditor",
      completedAt: T4,
      updatedAt: T4,
    }),
    type: "subagent",
    subagentId: SUBAGENT_APP_ID,
    origin: "app_owned",
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE_INSTANCE,
    childThreadId: THREAD_SUBAGENT_ID,
    prompt: subagentAppOwned.prompt,
    progress: "Done",
    result: subagentAppOwnedDedupedUpdate.result,
  };

  const turnItemSubagentProviderNative: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-subagent-native", 2_000_011, { title: "Native Workflow Coordinator" }),
    type: "subagent",
    subagentId: SUBAGENT_NATIVE_ID,
    origin: "provider_native",
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE_INSTANCE,
    childThreadId: null,
    prompt: subagentProviderNative.prompt,
    result: subagentProviderNative.result,
    resultTruncated: true,
  };

  const turnItemTodoList: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-todo-list", 2_000_012, { title: "Stage 0.4 checklist" }),
    type: "todo_list",
    planId: PLAN_TODO_ID,
    steps: todoPlanArtifact.steps,
    explanation: todoPlanArtifact.explanation,
  };

  const turnItemProposedPlan: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-proposed-plan", 2_000_013, { title: "Stage 0.4 Wire Fixture Plan" }),
    type: "proposed_plan",
    planId: PLAN_PROPOSED_ID,
    markdown: proposedPlanArtifact.markdown,
    streaming: false,
  };

  const turnItemUserInputRequest: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-user-input", 2_000_014, {
      status: "waiting",
      completedAt: null,
    }),
    type: "user_input_request",
    requestId: RUNTIME_REQ_1_ID,
    questions: [
      {
        id: "q-surfaces",
        header: "Target surfaces",
        question: "Which fixture groups should be included?",
        options: [
          {
            label: "Core + Auxiliary",
            description:
              "Include WS framing, shell/thread streams, history, config, and auxiliary RPCs.",
            value: "all",
            preview: "Full Stage 0.4 coverage (~100% of cockpit wire contracts)",
          },
          {
            label: "Core only",
            description: "Only orchestration stream items.",
            value: "core",
          },
        ],
        multiSelect: true,
        allowCustomAnswer: true,
        initialAnswer: "all",
        required: true,
      },
    ],
    questionAnswer: {
      requestId: RUNTIME_REQ_1_ID,
      questionTextById: { "q-surfaces": "Which fixture groups should be included?" },
      answers: { "q-surfaces": ["all"] },
      attachmentsByQuestionId: {},
    },
    responseMode: "message",
  };

  const turnItemSecretRequestSingle: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-secret-single", 2_000_015, {
      status: "waiting",
      completedAt: null,
    }),
    type: "secret_request",
    label: "Linear API key",
    reason: "Required to sync linked issues for the workspace.",
    url: "https://linear.app/settings/api",
    placeholder: "lin_api_...",
    secretStatus: "pending",
  };

  const turnItemSecretRequestMulti: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-secret-multi", 2_000_016),
    type: "secret_request",
    label: "Registry credentials",
    reason: "Write credentials to a temporary owner-only file for the publish command.",
    delivery: "file",
    fields: [
      {
        name: "email",
        label: "Account email",
        placeholder: "dev@example.com",
        secret: false,
      },
      {
        name: "token",
        label: "Publish token",
        placeholder: "npm_...",
        secret: true,
      },
    ],
    secretStatus: "saved",
  };

  const turnItemNotificationDelegated: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-notif-delegated", 2_000_017),
    type: "notification",
    source: {
      kind: "delegated_task",
      taskIds: [SUBAGENT_APP_ID],
      childThreadId: THREAD_SUBAGENT_ID,
    },
    outcome: "completed",
    summary: "Schema Auditor finished",
    detail: "Verified all wire shapes.",
  };

  const turnItemNotificationSubagent: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-notif-subagent", 2_000_018),
    type: "notification",
    source: { kind: "subagent", childThreadId: THREAD_SUBAGENT_ID },
    outcome: "completed",
    summary: "Subagent completed",
  };

  const turnItemNotificationCommand: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-notif-command", 2_000_019),
    type: "notification",
    source: { kind: "command" },
    outcome: "completed",
    summary: "Background command exited 0",
  };

  const turnItemNotificationMonitor: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-notif-monitor", 2_000_020),
    type: "notification",
    source: {
      kind: "monitor",
      pullRequest: {
        host: "github.com",
        repository: "TokenBrice/hobotnica",
        number: 108,
        watchStartedAt: T1_ISO,
        headSha: "abc123def4567890",
        watchEnded: true,
      },
    },
    outcome: "completed",
    summary: "All PR #108 checks passed",
  };

  const turnItemNotificationBackgroundTask: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-notif-bg-task", 2_000_021),
    type: "notification",
    source: { kind: "background_task" },
    outcome: "updated",
    summary: "Workspace index refreshed",
  };

  const turnItemNotificationSystem: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-notif-system", 2_000_022),
    type: "notification",
    source: { kind: "system" },
    outcome: "updated",
    summary: "Context handoff applied",
  };

  const turnItemNotificationThreadWatchSettled: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-notif-thread-watch-settled", 2_000_033),
    type: "notification",
    source: {
      kind: "thread_watch",
      watchId: "watch-1",
      targetThreadId: THREAD_SETTLED_ID,
      eventKind: "settled",
      targetThreadIds: [THREAD_SETTLED_ID, THREAD_SUBAGENT_ID],
      wakeGroup: "phase-1",
    },
    outcome: "completed",
    summary: "Watched threads settled",
  };

  const turnItemNotificationThreadWatchBlocked: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-notif-thread-watch-blocked", 2_000_034),
    type: "notification",
    source: {
      kind: "thread_watch",
      watchId: "watch-2",
      targetThreadId: THREAD_SETTLED_ID,
      eventKind: "blocked",
      requestId: RUNTIME_REQ_2_ID,
      requestKind: "command",
    },
    outcome: "updated",
    summary: "Watched thread needs approval",
  };

  const turnItemNotificationThreadWatchQuestion: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-notif-thread-watch-question", 2_000_035),
    type: "notification",
    source: {
      kind: "thread_watch",
      watchId: "watch-3",
      targetThreadId: THREAD_SETTLED_ID,
      eventKind: "blocked",
      requestId: RUNTIME_REQ_2_ID,
      requestKind: "user_input",
    },
    outcome: "updated",
    summary: "Watched thread asks a question",
  };

  const turnItemSystemNotice: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-system-notice", 2_000_023),
    type: "system_notice",
    message: "Linear MCP server requires sign-in to refresh issue state.",
    level: "warning",
  };

  const turnItemError: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-error", 2_000_024, { status: "failed" }),
    type: "error",
    failure: {
      class: "usage_limit",
      message: "Rate limit reached; retrying after cooldown.",
      code: "rate_limit_exceeded",
      retryable: true,
      resetAt: T4_ISO,
    },
    retry: {
      attempt: 1,
      maxAttempts: 3,
      retryDelayMs: 5_000,
    },
  };

  const turnItemApprovalRequest: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-approval", 2_000_025),
    type: "approval_request",
    requestId: RUNTIME_REQ_2_ID,
    requestKind: "command",
    prompt: "Allow running `git push origin feat/cockpit-wire-fixtures`?",
    reason: "Pushes branch to remote.",
    fullAccessOverride: "ask_rule",
    options: [
      { decision: "accept", label: "Allow once" },
      { decision: "decline", label: "Decline" },
    ],
  };

  const turnItemAssistantStreaming: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-assistant", 2_000_026, {
      status: "running",
      completedAt: null,
      updatedAt: T3,
    }),
    type: "assistant_message",
    phase: "partial_answer",
    messageId: MSG_ASSISTANT_2_ID,
    text: "All 15 kept OrchestrationV2TurnItem variants",
    streaming: true,
  };

  const turnItemAssistantFinal: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-assistant", 2_000_026, {
      status: "completed",
      completedAt: T4,
      updatedAt: T4,
    }),
    type: "assistant_message",
    phase: "final_answer",
    messageId: MSG_ASSISTANT_2_ID,
    text: assistantMessage2.text,
    streaming: false,
  };

  const turnItemAssistantDedupedFinal: OrchestrationV2TurnItem = {
    ...turnItemAssistantFinal,
    text: "",
    textOmitted: true,
    updatedAt: T5,
  };

  const turnItemFileSearch: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-file-search", 2_000_027),
    type: "file_search",
    pattern: "OrchestrationV2TurnItem",
    results: [
      {
        fileName: "packages/contracts/src/orchestrationV2.ts",
        line: 2272,
        column: 14,
        preview: "export const OrchestrationV2TurnItem",
      },
    ],
  };

  const turnItemCompaction: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-compaction", 2_000_028),
    type: "compaction",
    driver: CLAUDE_DRIVER,
    summary: "Compacted the wire fixture work.",
    beforeTokenCount: 180_000,
    afterTokenCount: 24_000,
  };

  const turnItemHandoff: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-handoff", 2_000_029),
    type: "handoff",
    contextHandoffId: HANDOFF_1_ID,
    fromProviderThreadIds: [PROVIDER_THREAD_1_ID],
    toProviderThreadId: PROVIDER_THREAD_2_ID,
    fromProviderInstanceIds: [CODEX_INSTANCE],
    toProviderInstanceId: CLAUDE_INSTANCE,
    fromModelSelections: [{ instanceId: CODEX_INSTANCE, model: "gpt-5.4" }],
    toModel: "claude-opus-5-5",
    strategy: "full_thread_summary",
    summary: "Codex captured the initial snapshot.",
  };

  const turnItemFork: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-fork", 2_000_030),
    type: "fork",
    source: { type: "run", threadId: THREAD_ID, runId: RUN_1_ID },
    targetThreadId: ThreadId.make("thread-fork-5"),
    providerThreadId: PROVIDER_THREAD_1_ID,
  };

  const turnItemRunInterruptRequest: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-interrupt-request", 2_000_031),
    type: "run_interrupt_request",
    message: "Stop requested.",
    unresponsiveAt: T4,
  };

  const turnItemRunInterruptResult: OrchestrationV2TurnItem = {
    ...run2ItemBase("item-r2-interrupt-result", 2_000_032),
    type: "run_interrupt_result",
    message: "The provider stopped.",
  };

  const turnItemUpdatedEvent = (
    turnItem: OrchestrationV2TurnItem,
    sequence: number,
  ): OrchestrationV2ThreadStreamItem => ({
    kind: "event",
    sequence,
    event: {
      id: EventId.make(`evt-${sequence}`),
      threadId: THREAD_ID,
      runId: RUN_2_ID,
      occurredAt: turnItem.updatedAt,
      type: "turn-item.updated",
      payload: turnItem,
    },
  });

  const eventStreamItems: Array<OrchestrationV2ThreadStreamItem> = [
    {
      kind: "event",
      sequence: 101,
      event: {
        id: EventId.make("evt-101"),
        threadId: THREAD_ID,
        occurredAt: T2,
        type: "thread.metadata-updated",
        payload: {
          ...baseAppThread,
          title: "Cockpit wire fixture verification (run 2)",
          updatedAt: T2,
        },
      },
    },
    {
      kind: "event",
      sequence: 102,
      event: {
        id: EventId.make("evt-102"),
        threadId: THREAD_ID,
        occurredAt: T2,
        type: "thread.pull-request-link-updated",
        payload: { ...primaryPullRequest, source: "agent" },
      },
    },
    {
      kind: "event",
      sequence: 103,
      event: {
        id: EventId.make("evt-103"),
        threadId: THREAD_ID,
        occurredAt: T2,
        type: "thread.visit-recorded",
        payload: { lastVisitedAt: T2 },
      },
    },
    {
      kind: "event",
      sequence: 104,
      event: {
        id: EventId.make("evt-104"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T2,
        type: "run.created",
        payload: run2Created,
      },
    },
    {
      kind: "event",
      sequence: 105,
      event: {
        id: EventId.make("evt-105"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T2,
        type: "run-attempt.updated",
        payload: attempt2,
      },
    },
    {
      kind: "event",
      sequence: 106,
      event: {
        id: EventId.make("evt-106"),
        threadId: THREAD_ID,
        occurredAt: T2,
        type: "thread.chief-of-staff-updated",
        payload: {
          ...baseAppThread,
          title: "Cockpit wire fixture verification (run 2)",
          pullRequests: [{ ...primaryPullRequest, source: "agent" }],
          chiefOfStaffScope: "global",
          lastVisitedAt: T2,
          updatedAt: T2,
        },
      },
    },
    {
      kind: "event",
      sequence: 108,
      event: {
        id: EventId.make("evt-108"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T2,
        type: "provider-thread.updated",
        payload: providerThread2,
      },
    },
    {
      kind: "event",
      sequence: 109,
      event: {
        id: EventId.make("evt-109"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T3,
        type: "provider-turn.updated",
        payload: providerTurn2Running,
      },
    },
    {
      kind: "event",
      sequence: 110,
      event: {
        id: EventId.make("evt-110"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T2,
        type: "message.updated",
        payload: userMessage2,
      },
    },
    {
      kind: "event",
      sequence: 111,
      event: {
        id: EventId.make("evt-111"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T3,
        type: "subagent.updated",
        payload: subagentAppOwned,
      },
    },
    {
      kind: "event",
      sequence: 112,
      event: {
        id: EventId.make("evt-112"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T4,
        type: "subagent.updated",
        payload: subagentAppOwnedDedupedUpdate,
      },
    },
    {
      kind: "event",
      sequence: 113,
      event: {
        id: EventId.make("evt-113"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T3,
        type: "subagent.updated",
        payload: subagentProviderNative,
      },
    },
    {
      kind: "event",
      sequence: 114,
      event: {
        id: EventId.make("evt-114"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T3,
        type: "runtime-request.updated",
        payload: runtimeRequestUserInput,
      },
    },
    {
      kind: "event",
      sequence: 115,
      event: {
        id: EventId.make("evt-115"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T4,
        type: "runtime-request.updated",
        payload: runtimeRequestApprovalResolved,
      },
    },
    {
      kind: "event",
      sequence: 116,
      event: {
        id: EventId.make("evt-116"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T3,
        type: "plan.updated",
        payload: todoPlanArtifact,
      },
    },
    {
      kind: "event",
      sequence: 117,
      event: {
        id: EventId.make("evt-117"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T3,
        type: "plan.updated",
        payload: proposedPlanArtifact,
      },
    },
    {
      kind: "event",
      sequence: 118,
      event: {
        id: EventId.make("evt-118"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T4,
        type: "message.updated",
        payload: assistantMessage2,
      },
    },
    ...[
      turnItemUserMessage2,
      turnItemReasoning,
      turnItemCommandExecution,
      turnItemCommandOmitted,
      turnItemFileChange,
      turnItemDynamicToolHtmlRender,
      turnItemDynamicToolSentMessage,
      turnItemDynamicToolViewedImage,
      turnItemWebSearch,
      turnItemSubagentAppOwned,
      turnItemSubagentProviderNative,
      turnItemTodoList,
      turnItemProposedPlan,
      turnItemUserInputRequest,
      turnItemSecretRequestSingle,
      turnItemSecretRequestMulti,
      turnItemNotificationDelegated,
      turnItemNotificationSubagent,
      turnItemNotificationCommand,
      turnItemNotificationMonitor,
      turnItemNotificationBackgroundTask,
      turnItemNotificationSystem,
      turnItemSystemNotice,
      turnItemError,
      turnItemApprovalRequest,
      turnItemAssistantStreaming,
      turnItemAssistantFinal,
      turnItemAssistantDedupedFinal,
    ].map((turnItem, offset) => turnItemUpdatedEvent(turnItem, 119 + offset)),
    {
      kind: "event",
      sequence: 147,
      event: {
        id: EventId.make("evt-147"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T5,
        type: "run.output-submitted",
        payload: {
          runId: RUN_2_ID,
          output: { value: { status: "captured" }, submittedAt: T4_ISO },
        },
      },
    },
    {
      kind: "event",
      sequence: 148,
      event: {
        id: EventId.make("evt-148"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T5,
        type: "run.updated",
        payload: run2Completed,
      },
    },
    {
      kind: "event",
      sequence: 149,
      event: {
        id: EventId.make("evt-149"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T5,
        type: "provider-turn.updated",
        payload: providerTurn2CompletedWithoutTokenUsage,
      },
    },
    {
      kind: "event",
      sequence: 150,
      event: {
        id: EventId.make("evt-150"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T3,
        type: "wave.created",
        payload: {
          waveId: "wave:wire-schema-review",
          clientRequestId: "schema-review",
          fingerprint: "fixture-fingerprint",
          rosterId: "schema-review",
          rosterName: "Schema Review",
          maxParallel: 1,
          wakePolicy: "all_settled",
          parentNodeId: ROOT_NODE_2_ID,
          members: [
            {
              seatId: "wave:wire-schema-review:0",
              label: "Schema Auditor",
              brief: subagentAppOwned.prompt,
              modelSelection: { instanceId: CLAUDE_INSTANCE, model: "claude-opus-5-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          ],
        },
      },
    },
    {
      kind: "event",
      sequence: 151,
      event: {
        id: EventId.make("evt-151"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T3,
        type: "wave.member.launched",
        payload: {
          waveId: "wave:wire-schema-review",
          seatIndex: 0,
          taskId: SUBAGENT_APP_ID,
          childThreadId: THREAD_SUBAGENT_ID,
        },
      },
    },
    {
      kind: "event",
      sequence: 152,
      event: {
        id: EventId.make("evt-152"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T4,
        type: "wave.member.settled",
        payload: { waveId: "wave:wire-schema-review", seatIndex: 0, status: "completed" },
      },
    },
    {
      kind: "event",
      sequence: 153,
      event: {
        id: EventId.make("evt-153"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T4,
        type: "wave.settled",
        payload: { waveId: "wave:wire-schema-review" },
      },
    },
    {
      kind: "event",
      sequence: 154,
      event: {
        id: EventId.make("evt-154"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T5,
        type: "delegated_task.paused",
        payload: {
          ...subagentAppOwned,
          id: NodeId.make("node-subagent-paused"),
          childThreadId: ThreadId.make("thread-subagent-paused"),
          workState: "paused",
          status: "waiting",
          pause: {
            sourceRunId: RunId.make("run-child-1"),
            reason: "turn_limit",
            partialSummary: "Verified the wire keys.",
            requiredNativeSessionId: "session-native-child",
            canContinueInSession: true,
            remainingContinuations: 3,
            startedModes: { runtimeMode: "approval-required", interactionMode: "plan" },
            turnCount: 9,
            turnLimit: 9,
          },
          updatedAt: T5,
        },
      },
    },
    {
      kind: "event",
      sequence: 155,
      event: {
        id: EventId.make("evt-155"),
        threadId: THREAD_ID,
        runId: RUN_2_ID,
        occurredAt: T5,
        type: "wave.member.settled",
        payload: {
          waveId: "wave:wire-schema-review",
          seatIndex: 1,
          status: "failed",
          launchFailureReason: "The provider for this project is disabled.",
        },
      },
    },
    ...[
      turnItemFileSearch,
      turnItemCompaction,
      turnItemHandoff,
      turnItemFork,
      turnItemRunInterruptRequest,
      turnItemRunInterruptResult,
      turnItemNotificationThreadWatchSettled,
      turnItemNotificationThreadWatchBlocked,
      turnItemNotificationThreadWatchQuestion,
    ].map((turnItem, offset) => turnItemUpdatedEvent(turnItem, 156 + offset)),
  ];

  const encodedSnapshotFull = toPlainJson(encodeThreadStreamItem(snapshotFullItem));
  const encodedSnapshotBounded = toPlainJson(encodeThreadStreamItem(snapshotBoundedItem));
  const encodedSnapshotBoundedWithIdTable = toPlainJson(
    encodeThreadStreamItem(snapshotBoundedWithIdTableItem),
  );
  const encodedThreadEvents = eventStreamItems.map((item) =>
    toPlainJson(encodeThreadStreamItem(item)),
  );

  // Forward-compatibility wire payloads (constructed from future server tags that decode cleanly).
  const futureTurnItemWire = {
    id: "item-future-hologram",
    type: "hologram_projection",
    threadId: THREAD_ID,
    runId: RUN_2_ID,
    nodeId: ROOT_NODE_2_ID,
    providerThreadId: PROVIDER_THREAD_2_ID,
    providerTurnId: PROVIDER_TURN_2_ID,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2_000_099,
    status: "completed",
    title: "Future server item",
    startedAt: T4_ISO,
    completedAt: T4_ISO,
    updatedAt: T4_ISO,
    beam: "ref-future-1",
  };
  const encodedSnapshotKnown = encodedSnapshotFull as {
    readonly kind: "snapshot";
    readonly snapshotSequence: number;
    readonly projection: {
      readonly turnItems: ReadonlyArray<unknown>;
      readonly visibleTurnItems: ReadonlyArray<unknown>;
      readonly [key: string]: unknown;
    };
  };
  const forwardCompatibility = {
    unknownEvent: {
      kind: "event",
      sequence: 900,
      event: {
        id: "evt-future-900",
        type: "run.from-a-future-server",
        threadId: THREAD_ID,
        occurredAt: T4_ISO,
        payload: { runId: RUN_2_ID, experimentalFlag: true },
      },
    },
    unknownTurnItemEvent: {
      kind: "event",
      sequence: 901,
      event: {
        id: "evt-future-901",
        type: "turn-item.updated",
        threadId: THREAD_ID,
        occurredAt: T4_ISO,
        payload: futureTurnItemWire,
      },
    },
    snapshotWithUnknownTurnItem: {
      kind: "snapshot",
      snapshotSequence: 902,
      projection: {
        ...encodedSnapshotKnown.projection,
        turnItems: [futureTurnItemWire, ...encodedSnapshotKnown.projection.turnItems],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: THREAD_ID,
            sourceItemId: futureTurnItemWire.id,
            item: futureTurnItemWire,
          },
          ...encodedSnapshotKnown.projection.visibleTurnItems.map((row, idx) => ({
            ...(row as Record<string, unknown>),
            position: idx + 1,
          })),
        ],
      },
    },
  };

  const standardHistoryPage: OrchestrationV2ThreadHistoryPage = {
    snapshotSequence: 100,
    items: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: userMessageTurnItem.id,
        item: userMessageTurnItem,
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: snapshotAssistantTurnItem.id,
        item: snapshotAssistantTurnItem,
      },
    ],
    nextCursor: historyCursor,
    hasMoreHistory: true,
    subagents: [subagentAppOwned],
  };

  const workAnchorPage: OrchestrationV2ThreadHistoryPage = {
    snapshotSequence: 100,
    items: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: turnItemReasoning.id,
        item: turnItemReasoning,
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: turnItemCommandExecution.id,
        item: turnItemCommandExecution,
      },
      {
        position: 2,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: turnItemFileChange.id,
        item: turnItemFileChange,
      },
      {
        position: 3,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: turnItemDynamicToolViewedImage.id,
        item: turnItemDynamicToolViewedImage,
      },
    ],
    nextCursor: null,
    hasMoreHistory: false,
  };

  const codexProvider: ServerProvider = {
    instanceId: CODEX_INSTANCE,
    driver: CODEX_DRIVER,
    displayName: "Codex",
    showInteractionModeToggle: true,
    reportsContextWindow: true,
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
    supportsConversationRollback: true,
    supportsTextGeneration: true,
    enabled: true,
    installed: true,
    version: "0.42.0",
    status: "ready",
    auth: { status: "authenticated", type: "oauth", label: "ChatGPT Pro" },
    checkedAt: T0_ISO,
    availability: "available",
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        isDefault: true,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning effort",
              type: "select",
              role: "reasoning",
              currentValue: "high",
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High", isDefault: true },
              ],
            },
          ],
        },
      },
    ],
    slashCommands: [{ name: "compact", description: "Compact thread context" }],
    skills: [
      {
        name: "test-t3-app",
        description: "Verify web UI",
        path: "/workspace/hobotnica/.agents/skills/test-t3-app/SKILL.md",
        scope: "project",
        enabled: true,
      },
    ],
  };

  const claudeProvider: ServerProvider = {
    instanceId: CLAUDE_INSTANCE,
    driver: CLAUDE_DRIVER,
    displayName: "Claude Code",
    showInteractionModeToggle: true,
    reportsContextWindow: true,
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
    supportsConversationRollback: true,
    supportsTextGeneration: true,
    enabled: true,
    installed: true,
    version: "2.1.0",
    status: "ready",
    auth: { status: "authenticated", type: "oauth", label: "Claude Max" },
    checkedAt: T0_ISO,
    availability: "available",
    models: [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };

  const grokProvider: ServerProvider = {
    instanceId: ProviderInstanceId.make("grok"),
    driver: ProviderDriverKind.make("grok"),
    displayName: "Grok",
    enabled: true,
    installed: true,
    version: "0.3.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: T0_ISO,
    models: [],
    slashCommands: [],
    skills: [],
    dashboardUsageLimits: {
      checkedAt: T0_ISO,
      windows: [
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 42,
          resetsAt: DateTime.formatIso(T5),
          windowDurationMins: 10_080,
        },
      ],
      lastProbeFailed: true,
    },
  };

  const deepseekProvider: ServerProvider = {
    instanceId: ProviderInstanceId.make("deepseek"),
    driver: ProviderDriverKind.make("deepseek"),
    displayName: "DeepSeek",
    enabled: true,
    installed: true,
    version: "0.9.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: T0_ISO,
    models: [],
    slashCommands: [],
    skills: [],
    dashboardBalance: {
      balance: 0,
      currency: "USD",
      checkedAt: T0_ISO,
      spentToday: 0,
      since: T0_ISO,
    },
  };

  const serverConfigSnapshot: ServerConfig = {
    theme: {
      active: "caelestia",
      schemeName: "fixture",
      mode: "dark",
      updatedAt: T0_ISO,
      tokens: { "--surface-canvas": "#121019" },
      htmlRenderTheme: { "--background": "#121019" },
    },
    buildInfo: {
      commitSha: "a".repeat(40),
      artifactId: "build-running",
      stagedCommitSha: "b".repeat(40),
      stagedArtifactId: "build-staged",
      serviceManaged: true,
    },
    drainState: {
      draining: true,
      requestedAt: T0_ISO,
      deadlineAt: DateTime.formatIso(T5),
      stagedRelease: "b".repeat(40),
      activeCount: 1,
      blockers: [{ threadId: THREAD_ID, kind: "background_command" }],
      reason: "deadline",
    },
    environment: {
      environmentId: ENV_ID,
      label: "hobotnica-dev",
      platform: { os: "linux", arch: "x64", machine: "linux" },
      serverVersion: "0.1.0",
      orchestrationProtocolVersion: 2,
      capabilities: {
        fileAttachments: { maxUploadBytes: 26_214_400 },
        localServerStop: true,
      },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie", "bearer-access-token"],
      sessionCookieName: "t3_session",
      serverUpdateScope: "environment:maintain",
    },
    cwd: "/workspace/hobotnica",
    hostname: "hobotnica-dev",
    settingsPath: "/home/dev/.t3/settings.json",
    providers: [codexProvider, claudeProvider, grokProvider, deepseekProvider],
    availableEditors: ["cursor", "vscode", "githobotnica"],
    observability: {
      logsDirectoryPath: "/home/dev/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      teamRosters: [
        {
          id: "schema-review",
          name: "Schema Review",
          keywords: ["schema review"],
          seats: [
            {
              id: "auditor",
              label: "Schema Auditor",
              count: 2,
              target: { providerInstanceId: CLAUDE_INSTANCE, model: "claude-opus-5-5" },
              isolation: "worktree",
            },
          ],
          maxParallel: 1,
          wakePolicy: "first_failure_or_all",
        },
      ],
    },
    serverTime: T0_ISO,
  };

  const nextProviders: ReadonlyArray<ServerProvider> = [
    { ...codexProvider, status: "warning", message: "Approaching rate limit", checkedAt: T2_ISO },
    claudeProvider,
    grokProvider,
    {
      ...deepseekProvider,
      dashboardBalance: {
        balance: 12.5,
        currency: "USD",
        checkedAt: T2_ISO,
        since: T0_ISO,
        topUp: true,
        lastProbeFailed: true,
      },
    },
  ];
  const providerDeltas = serverProviderDeltas(serverConfigSnapshot.providers, nextProviders);

  const serverConfigStream = {
    snapshot: toPlainJson(
      encodeServerConfigStreamEvent({
        version: 1,
        type: "snapshot",
        config: serverConfigSnapshot,
      }),
    ),
    providerStatusDeltas: toPlainJson(
      encodeServerConfigStreamEvent({
        version: 1,
        type: "providerStatusDeltas",
        payload: { providers: providerDeltas },
      }),
    ),
    settingsUpdated: toPlainJson(
      encodeServerConfigStreamEvent({
        version: 1,
        type: "settingsUpdated",
        payload: {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            defaultThreadEnvMode: "worktree",
          },
        },
      }),
    ),
  };

  const unaryPayload = encodeDispatchInput({
    type: "thread.active.reorder",
    commandId: CommandId.make("cmd-reorder-1"),
    threadId: THREAD_ID,
    orderKey: "a0",
  });
  const chiefOfStaffSetPayload = encodeDispatchInput({
    type: "thread.chief-of-staff.set",
    commandId: CommandId.make("cmd-chief-of-staff-1"),
    threadId: THREAD_ID,
    scope: "global",
  });
  const chiefOfStaffClearPayload = encodeDispatchInput({
    type: "thread.chief-of-staff.set",
    commandId: CommandId.make("cmd-chief-of-staff-2"),
    threadId: THREAD_ID,
    scope: null,
  });
  const streamPayload = encodeSubscribeThreadInput({
    threadId: THREAD_ID,
    afterSequence: 100,
    requestCompletionMarker: true,
    acceptBoundedSnapshot: true,
    acceptDeferredWork: true,
    acceptCompactTurnItems: true,
    acceptDedupedBodies: true,
    acceptCompactIds: true,
    acceptRunLedgerUpdates: true,
  });

  const rpcClientToServer: Record<string, RpcMessage.FromClientEncoded> = {
    requestUnary: {
      _tag: "Request",
      id: "req-unary-1",
      tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      payload: unaryPayload,
      headers: [],
    },
    requestChiefOfStaffSet: {
      _tag: "Request",
      id: "req-unary-2",
      tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      payload: chiefOfStaffSetPayload,
      headers: [],
    },
    requestChiefOfStaffClear: {
      _tag: "Request",
      id: "req-unary-3",
      tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      payload: chiefOfStaffClearPayload,
      headers: [],
    },
    requestStream: {
      _tag: "Request",
      id: "req-stream-1",
      tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
      payload: streamPayload,
      headers: [],
    },
    ack: {
      _tag: "Ack",
      requestId: "req-stream-1",
    },
    interrupt: {
      _tag: "Interrupt",
      requestId: "req-stream-1",
    },
    ping: RpcMessage.constPing,
  };

  const singleChunkEnvelope: RpcMessage.ResponseChunkEncoded = {
    _tag: "Chunk",
    requestId: "req-stream-1",
    values: [encodedThreadEvents[0]],
  };
  const batchChunkEnvelopes: ReadonlyArray<RpcMessage.ResponseChunkEncoded> = [
    {
      _tag: "Chunk",
      requestId: "req-stream-1",
      values: [encodedThreadEvents[1], encodedThreadEvents[2]],
    },
    {
      _tag: "Chunk",
      requestId: "req-shell-1",
      values: [shellStreamItems.synchronized],
    },
  ];
  const exitSuccessEnvelope: RpcMessage.ResponseExitEncoded = {
    _tag: "Exit",
    requestId: "req-unary-1",
    exit: encodeDispatchExit(Exit.succeed({ sequence: 101 })) as RpcMessage.ExitEncoded<
      unknown,
      unknown
    >,
  };
  const exitStreamSuccessEnvelope: RpcMessage.ResponseExitEncoded = {
    _tag: "Exit",
    requestId: "req-stream-1",
    exit: encodeStreamExit(Exit.void) as RpcMessage.ExitEncoded<unknown, unknown>,
  };
  const exitFailureFailEnvelope: RpcMessage.ResponseExitEncoded = {
    _tag: "Exit",
    requestId: "req-unary-2",
    exit: encodeDispatchExit(
      Exit.fail(
        new OrchestrationV2DispatchCommandError({
          commandId: CommandId.make("cmd-reorder-fail"),
          commandType: "thread.active.reorder",
          message: "Thread not found.",
        }),
      ),
    ) as RpcMessage.ExitEncoded<unknown, unknown>,
  };
  const exitFailureDieEnvelope: RpcMessage.ResponseExitEncoded = {
    _tag: "Exit",
    requestId: "req-unary-3",
    exit: encodeDispatchExit(
      Exit.die(new Error("Unexpected SQLite failure")),
    ) as RpcMessage.ExitEncoded<unknown, unknown>,
  };
  const exitFailureInterruptEnvelope: RpcMessage.ResponseExitEncoded = {
    _tag: "Exit",
    requestId: "req-stream-1",
    exit: encodeStreamExit(Exit.interrupt(42)) as RpcMessage.ExitEncoded<unknown, unknown>,
  };
  const defectEnvelope: RpcMessage.ResponseDefectEncoded = RpcMessage.ResponseDefectEncoded(
    encodeDefect(new Error("Socket frame exceeded limit")),
  );

  const rpcFraming = {
    clientToServer: {
      requestUnary: encodeRpcFrameJson(rpcClientToServer.requestUnary),
      requestChiefOfStaffSet: encodeRpcFrameJson(rpcClientToServer.requestChiefOfStaffSet),
      requestChiefOfStaffClear: encodeRpcFrameJson(rpcClientToServer.requestChiefOfStaffClear),
      requestStream: encodeRpcFrameJson(rpcClientToServer.requestStream),
      ack: encodeRpcFrameJson(rpcClientToServer.ack),
      interrupt: encodeRpcFrameJson(rpcClientToServer.interrupt),
      ping: encodeRpcFrameJson(rpcClientToServer.ping),
    },
    serverToClient: {
      chunkSingle: encodeRpcFrameJson(singleChunkEnvelope),
      chunkBatch: encodeRpcFrameJson(batchChunkEnvelopes),
      exitSuccess: encodeRpcFrameJson(exitSuccessEnvelope),
      exitStreamSuccess: encodeRpcFrameJson(exitStreamSuccessEnvelope),
      exitFailureFail: encodeRpcFrameJson(exitFailureFailEnvelope),
      exitFailureDie: encodeRpcFrameJson(exitFailureDieEnvelope),
      exitFailureInterrupt: encodeRpcFrameJson(exitFailureInterruptEnvelope),
      pong: encodeRpcFrameJson(RpcMessage.constPong),
      defect: encodeRpcFrameJson(defectEnvelope),
    },
  };

  const auxiliary = {
    ...buildSubagentWireFixtures(),
    voiceState: toPlainJson(
      encodeVoiceState({
        type: "voiceStateChanged",
        source: "voice_control",
        phase: "cleaning",
        captureId: "voice-1",
        targetThreadId: null,
      }),
    ),
    voiceStatus: toPlainJson(
      encodeVoiceStatusResult({
        platformSupported: true,
        pwRecordAvailable: true,
        pipewireSocketPresent: true,
        activeCaptureId: null,
        devices: [{ id: "mic", label: "Microphone", isDefault: true }],
        issues: [],
      }),
    ),
    voiceCaptureEvent: toPlainJson(
      encodeVoiceCaptureSessionEvent({
        type: "completed",
        captureId: "capture-1",
        text: "Hello",
        rawText: "Hello",
        cleaned: false,
        durationMs: 1300,
        truncatedByCap: false,
      }),
    ),
    voicePartialEvent: toPlainJson(
      encodeVoiceCaptureSessionEvent({
        type: "partial",
        captureId: "capture-1",
        text: "Hel",
      }),
    ),
    insertDictation: toPlainJson(
      encodeCockpitUiCommand({
        type: "insertDictation",
        source: "external_dictation",
        captureId: "voice-1",
        targetThreadId: THREAD_ID,
        text: "Здраво",
        mode: "append",
        receivedAt: T0_ISO,
      }),
    ),
    insertDraft: toPlainJson(
      encodeCockpitUiCommand({
        type: "insertDraft",
        source: "githobotnica",
        targetThreadId: null,
        candidateThreadIds: [THREAD_ID, THREAD_SUBAGENT_ID],
        title: "Review comment",
        content: "External review text.",
        kind: "pr_comment",
        filePath: "src/main.ts",
        lineRange: "4-5",
        commitSha: "abc123",
        prNumber: 12,
        author: "reviewer",
        branch: "main",
        untrustedExternal: true,
        receivedAt: T0_ISO,
      }),
    ),
    commandOutputFrames: [
      toPlainJson(
        encodeCommandOutput({
          kind: "replace",
          text: "$ vp test run\n",
          truncated: false,
          running: true,
        }),
      ),
      toPlainJson(
        encodeCommandOutput({
          kind: "append",
          text: "✓ 12 passed\n",
          truncated: false,
          running: false,
        }),
      ),
    ],
    worktreeSetupEvents: [
      toPlainJson(
        encodeWorktreeSetup({
          threadId: THREAD_ID,
          phase: "done",
          startedAt: T0_ISO,
          endedAt: T0_ISO,
          branch: "feat/cockpit-wire-fixtures",
          baseRef: "origin/main",
          worktreePath: "/workspace/hobotnica-wt-wire",
          setupScript: {
            name: "Install deps",
            command: "vp i",
            terminalId: "term-setup-1",
            async: true,
            completion: { exitCode: 1, durationMs: 123 },
          },
          stages: [
            {
              id: "fetch",
              status: "done",
              startedAt: T0_ISO,
              endedAt: T0_ISO,
              percent: 100,
              detail: "Fetched origin/main",
              tail: [],
            },
            {
              id: "setup-script",
              status: "failed",
              startedAt: T0_ISO,
              endedAt: T0_ISO,
              percent: null,
              detail: "exited with 1",
              tail: ["Lockfile is up to date"],
            },
          ],
          error: null,
          sequence: 2,
        }),
      ),
      toPlainJson(encodeWorktreeSetup(null)),
    ],
    nativeChildWork: toPlainJson(
      encodeNativeChildWork({
        children: [
          {
            conversationId: "native-child-conv-1",
            role: "Codec Checker",
            prompt: "Verify wire fixtures",
            steps: [
              {
                index: 0,
                type: "assistant",
                status: "completed",
                text: "Decoded all fixtures cleanly.",
                toolCalls: [{ name: "read_file", input: "orchestrationV2.ts" }],
              },
            ],
            truncated: false,
          },
        ],
      }),
    ),
    turnItemResult: toPlainJson(encodeTurnItemResult({ item: turnItemCommandExecution })),
    searchThreadsResult: toPlainJson(
      encodeSearchThreads({
        incomplete: true,
        nextCursor: { messages: 42, offset: 0, titles: false },
        matches: [
          {
            threadId: THREAD_ID,
            projectId: PROJECT_ID,
            source: "assistant",
            snippet: "Captured initial snapshot turn items.",
            messageCreatedAt: T1_ISO,
            quality: 0.95,
            hits: 2,
            messageId: MSG_ASSISTANT_1_ID,
          },
        ],
        snapshotSequence: 50,
        threads: [activeThreadShell],
      }),
    ),
    pullRequestSummary: toPlainJson(
      encodePrSummary({
        provider: SourceControlProviderKind.make("github"),
        projectId: PROJECT_ID,
        repository: "TokenBrice/hobotnica",
        number: 108,
        title: "Capture Stage 0.4 wire-codec golden fixtures",
        url: "https://github.com/TokenBrice/hobotnica/pull/108",
        state: "open",
        isDraft: false,
        headBranch: "feat/cockpit-wire-fixtures",
        baseBranch: "main",
        updatedAt: T1_ISO,
        author: {
          login: "TokenBrice",
          name: "TokenBrice",
          avatarUrl: "https://avatars.githubusercontent.com/u/1",
        },
        additions: 420,
        deletions: 12,
        changedFiles: 3,
        reviewDecision: "approved",
        checksState: "passing",
        mergeability: "mergeable",
        headSha: "abc123def4567890",
      }),
    ),
    pullRequestChecks: toPlainJson(
      encodePrChecks({
        state: "open",
        checks: [
          {
            name: "typecheck",
            status: "success",
            description: "All workspace packages typechecked",
            url: "https://github.com/TokenBrice/hobotnica/actions/runs/1",
            required: true,
            observationId: "CR_kwDOExampleB1",
          },
          {
            name: "Deploy preview",
            status: "pending",
            description: "This workflow run has not finished.",
            url: "https://github.com/TokenBrice/hobotnica/actions/runs/2",
            synthetic: true,
          },
        ],
      }),
    ),
    attachmentUploadUrl: toPlainJson(
      encodeAttachmentUpload({
        attachmentId: "att-upload-1",
        relativeUrl: "/api/attachments/upload/token.sig",
        expiresAt: 1_800_000_000_000,
      }),
    ),
    assetCreateUrl: toPlainJson(
      encodeAssetUrl({
        relativeUrl: "/api/assets/token.sig/cockpit-preview.png",
        expiresAt: 1_800_000_000_000,
        sourcePath: "/workspace/hobotnica/docs/cockpit-preview.png",
        imageDimensions: { width: 1280, height: 720 },
        fileRevision: "sha256:abc123",
      }),
    ),
  };

  return {
    schemaVersion: 1,
    rpcFraming,
    shellStream: shellStreamItems,
    shellHttp: {
      snapshot: toPlainJson(encodeShellHttpSnapshot(shellSnapshot)),
      resumable: toPlainJson(encodeShellResumable({ resumable: true })),
    },
    threadStream: {
      snapshotFull: encodedSnapshotFull,
      snapshotBounded: encodedSnapshotBounded,
      snapshotBoundedWithIdTable: encodedSnapshotBoundedWithIdTable,
      synchronized: toPlainJson(encodeThreadStreamItem({ kind: "synchronized" })),
      runLedger: toPlainJson(
        encodeThreadStreamItem({
          kind: "run-ledger",
          runLedger,
          waveRunLedgers: { "wave:wire-schema-review": { ...runLedger, pausedCount: 1 } },
        }),
      ),
      events: encodedThreadEvents,
      forwardCompatibility,
    },
    threadHistoryPages: {
      standardPage: toPlainJson(encodeHistoryPage(standardHistoryPage)),
      standardPageWithIdTable: toPlainJson(
        encodeHistoryPage({ ...standardHistoryPage, idTable: true }),
      ),
      workAnchorPage: toPlainJson(encodeHistoryPage(workAnchorPage)),
    },
    serverConfigStream,
    auxiliary,
  };
}

// Kept so stored items still decode, but no server code creates them.
const RETIRED_TURN_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "thread_created",
  "link_request",
  "feedback_request",
]);

const GOLDEN_FIXTURE_URL = new URL("./__fixtures__/orchestrationV2.golden.json", import.meta.url);

describe("Stage 0.4 cockpit wire-codec golden JSON fixtures", () => {
  it("matches the committed orchestrationV2.golden.json byte-for-byte in structure", async () => {
    const generated = buildCockpitWireGoldenFixtures();
    if (process.env.UPDATE_GOLDEN === "1") {
      if (process.env.CI) {
        throw new Error("UPDATE_GOLDEN=1 is forbidden under CI");
      }
      const { code, errors } = await format(
        "orchestrationV2.golden.json",
        JSON.stringify(generated, null, 2),
      );
      expect(errors).toEqual([]);
      // The other cases read the module-cached import, so rerun without UPDATE_GOLDEN to check them.
      NodeFS.writeFileSync(GOLDEN_FIXTURE_URL, code);
      return;
    }
    expect(goldenFixture, "Regenerate intentional wire changes with UPDATE_GOLDEN=1").toEqual(
      generated,
    );
  });

  it.effect("round-trips WS RPC framing envelopes through RpcSerialization.layerJson", () =>
    Effect.gen(function* () {
      const serialization = yield* RpcSerialization.RpcSerialization;
      const parser = serialization.makeUnsafe();
      const committed = goldenFixture as unknown as ReturnType<
        typeof buildCockpitWireGoldenFixtures
      >;

      const c2s = committed.rpcFraming.clientToServer;
      const unaryFrames = parser.decode(JSON.stringify(c2s.requestUnary));
      expect(unaryFrames).toHaveLength(1);
      const unaryReq = unaryFrames[0] as RpcMessage.RequestEncoded;
      expect(unaryReq._tag).toBe("Request");
      expect(decodeDispatchInput(unaryReq.payload)).toMatchObject({
        type: "thread.active.reorder",
        threadId: THREAD_ID,
      });

      for (const [frame, scope] of [
        [c2s.requestChiefOfStaffSet, "global"],
        [c2s.requestChiefOfStaffClear, null],
      ] as const) {
        const [request] = parser.decode(JSON.stringify(frame)) as [RpcMessage.RequestEncoded];
        expect(decodeDispatchInput(request.payload)).toMatchObject({
          type: "thread.chief-of-staff.set",
          threadId: THREAD_ID,
          scope,
        });
      }

      const streamFrames = parser.decode(JSON.stringify(c2s.requestStream));
      expect(streamFrames).toHaveLength(1);
      const streamReq = streamFrames[0] as RpcMessage.RequestEncoded;
      expect(decodeSubscribeThreadInput(streamReq.payload)).toMatchObject({
        threadId: THREAD_ID,
        acceptBoundedSnapshot: true,
        acceptCompactIds: true,
        acceptRunLedgerUpdates: true,
      });

      expect(parser.decode(JSON.stringify(c2s.ack))).toEqual([
        { _tag: "Ack", requestId: "req-stream-1" },
      ]);
      expect(parser.decode(JSON.stringify(c2s.interrupt))).toEqual([
        { _tag: "Interrupt", requestId: "req-stream-1" },
      ]);
      expect(parser.decode(JSON.stringify(c2s.ping))).toEqual([RpcMessage.constPing]);

      const s2c = committed.rpcFraming.serverToClient;
      const singleChunks = parser.decode(JSON.stringify(s2c.chunkSingle));
      expect(singleChunks).toHaveLength(1);
      expect((singleChunks[0] as RpcMessage.ResponseChunkEncoded)._tag).toBe("Chunk");
      expect(
        decodeThreadStreamItem((singleChunks[0] as RpcMessage.ResponseChunkEncoded).values[0]),
      ).toMatchObject({ kind: "event", sequence: 101 });

      const batchChunks = parser.decode(JSON.stringify(s2c.chunkBatch));
      expect(batchChunks).toHaveLength(2);
      expect((batchChunks[0] as RpcMessage.ResponseChunkEncoded).values).toHaveLength(2);
      expect(
        decodeShellStreamItem((batchChunks[1] as RpcMessage.ResponseChunkEncoded).values[0]),
      ).toEqual({ kind: "synchronized" });

      const exitSuccess = parser.decode(
        JSON.stringify(s2c.exitSuccess),
      )[0] as RpcMessage.ResponseExitEncoded;
      expect(Exit.isSuccess(decodeDispatchExit(exitSuccess.exit))).toBe(true);

      const exitStreamSuccess = parser.decode(
        JSON.stringify(s2c.exitStreamSuccess),
      )[0] as RpcMessage.ResponseExitEncoded;
      expect(Exit.isSuccess(decodeStreamExit(exitStreamSuccess.exit))).toBe(true);

      const exitFail = parser.decode(
        JSON.stringify(s2c.exitFailureFail),
      )[0] as RpcMessage.ResponseExitEncoded;
      const decodedFail = decodeDispatchExit(exitFail.exit);
      expect(Exit.isFailure(decodedFail)).toBe(true);
      expect(exitFail.exit).toMatchObject({
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError" } }],
      });

      const exitDie = parser.decode(
        JSON.stringify(s2c.exitFailureDie),
      )[0] as RpcMessage.ResponseExitEncoded;
      expect(Exit.isFailure(decodeDispatchExit(exitDie.exit))).toBe(true);
      expect(exitDie.exit).toMatchObject({
        _tag: "Failure",
        cause: [{ _tag: "Die", defect: { name: "Error", message: "Unexpected SQLite failure" } }],
      });

      const exitInterrupt = parser.decode(
        JSON.stringify(s2c.exitFailureInterrupt),
      )[0] as RpcMessage.ResponseExitEncoded;
      expect(Exit.isFailure(decodeStreamExit(exitInterrupt.exit))).toBe(true);
      expect(exitInterrupt.exit).toMatchObject({
        _tag: "Failure",
        cause: [{ _tag: "Interrupt", fiberId: 42 }],
      });

      expect(parser.decode(JSON.stringify(s2c.pong))).toEqual([RpcMessage.constPong]);

      const defectMsg = parser.decode(
        JSON.stringify(s2c.defect),
      )[0] as RpcMessage.ResponseDefectEncoded;
      expect(defectMsg._tag).toBe("Defect");
      expect(decodeDefect(defectMsg.defect)).toBeInstanceOf(Error);
    }).pipe(Effect.provide(RpcSerialization.layerJson)),
  );

  it("decodes every committed golden shell, thread, history, config, and auxiliary payload cleanly", () => {
    const committed = goldenFixture as unknown as ReturnType<typeof buildCockpitWireGoldenFixtures>;

    // Shell stream items + HTTP shell snapshot
    expect(decodeShellStreamItem(committed.shellStream.snapshot)).toMatchObject({
      kind: "snapshot",
    });
    expect(decodeShellStreamItem(committed.shellStream.projectUpdated)).toMatchObject({
      kind: "project.updated",
      sequence: 51,
    });
    expect(decodeShellStreamItem(committed.shellStream.projectRemoved)).toMatchObject({
      kind: "project.removed",
      sequence: 52,
    });
    expect(decodeShellStreamItem(committed.shellStream.threadUpdated)).toMatchObject({
      kind: "thread.updated",
      sequence: 53,
    });
    expect(decodeShellStreamItem(committed.shellStream.threadRemoved)).toMatchObject({
      kind: "thread.removed",
      sequence: 54,
    });
    expect(decodeShellStreamItem(committed.shellStream.synchronized)).toEqual({
      kind: "synchronized",
    });
    expect(decodeShellStreamItem(committed.shellStream.synchronizedThrough)).toEqual({
      kind: "synchronized",
      throughSequence: 55,
    });
    expect(decodeShellStreamItem(committed.shellStream.snapshotRequired)).toEqual({
      kind: "snapshot-required",
    });
    expect(decodeShellHttpSnapshot(committed.shellHttp.snapshot).snapshotSequence).toBe(50);
    expect(decodeShellResumable(committed.shellHttp.resumable)).toEqual({ resumable: true });

    // Thread stream snapshots (full, bounded, bounded with ID table)
    const decodedFull = decodeThreadStreamItem(
      structuredClone(committed.threadStream.snapshotFull),
    );
    expect(decodedFull.kind).toBe("snapshot");

    const decodedBounded = decodeThreadStreamItem(
      structuredClone(committed.threadStream.snapshotBounded),
    );
    const decodedTabled = decodeThreadStreamItem(
      structuredClone(committed.threadStream.snapshotBoundedWithIdTable),
    );
    expect(committed.threadStream.snapshotBoundedWithIdTable).toMatchObject({
      ids: expect.any(Array),
    });
    expect(decodedTabled).toEqual(decodedBounded);
    expect(decodeThreadStreamItem(committed.threadStream.synchronized)).toEqual({
      kind: "synchronized",
    });

    // Thread stream events & coverage of every OrchestrationV2TurnItem variant that is not retired
    expect(decodeThreadStreamItem(committed.threadStream.runLedger)).toMatchObject({
      kind: "run-ledger",
      waveRunLedgers: { "wave:wire-schema-review": { pausedCount: 1 } },
    });
    const decodedEvents = committed.threadStream.events.map((raw) => decodeThreadStreamItem(raw));
    const eventTypes = new Set(
      decodedEvents.flatMap((item) => (item.kind === "event" ? [item.event.type] : [])),
    );
    expect(eventTypes).toEqual(
      new Set([
        "thread.metadata-updated",
        "thread.chief-of-staff-updated",
        "thread.pull-request-link-updated",
        "thread.visit-recorded",
        "run.created",
        "run.updated",
        "run.output-submitted",
        "run-attempt.updated",
        "subagent.updated",
        "delegated_task.paused",
        "wave.created",
        "wave.member.launched",
        "wave.member.settled",
        "wave.settled",
        "provider-thread.updated",
        "provider-turn.updated",
        "runtime-request.updated",
        "message.updated",
        "plan.updated",
        "turn-item.updated",
      ]),
    );

    const turnItemTypes = new Set(
      decodedEvents.flatMap((item) =>
        item.kind === "event" && item.event.type === "turn-item.updated"
          ? [item.event.payload.type]
          : [],
      ),
    );
    expect(turnItemTypes).toEqual(
      new Set(
        OrchestrationV2TurnItem.members
          .map((member) => member.fields.type.literal)
          .filter((type) => !RETIRED_TURN_ITEM_TYPES.has(type)),
      ),
    );

    // Forward-compatibility cases
    expect(
      decodeThreadStreamItem(committed.threadStream.forwardCompatibility.unknownEvent),
    ).toEqual({
      kind: "unknown-event",
      sequence: 900,
      eventType: "run.from-a-future-server",
    });
    expect(
      decodeThreadStreamItem(committed.threadStream.forwardCompatibility.unknownTurnItemEvent),
    ).toEqual({
      kind: "unknown-event",
      sequence: 901,
      eventType: "turn-item.updated",
    });
    const decodedFutureSnapshot = decodeThreadStreamItem(
      structuredClone(committed.threadStream.forwardCompatibility.snapshotWithUnknownTurnItem),
    );
    expect(decodedFutureSnapshot.kind).toBe("snapshot");
    if (decodedFutureSnapshot.kind === "snapshot" && decodedFull.kind === "snapshot") {
      expect(decodedFutureSnapshot.projection.turnItems).toEqual(decodedFull.projection.turnItems);
      expect(
        decodedFutureSnapshot.projection.visibleTurnItems.map((row) => row.sourceItemId),
      ).toEqual(decodedFull.projection.visibleTurnItems.map((row) => row.sourceItemId));
    }

    // Thread history pages (standard, ID-tabled, view=work anchor page)
    const decodedStandardPage = decodeHistoryPage(
      structuredClone(committed.threadHistoryPages.standardPage),
    );
    const decodedTabledPage = decodeHistoryPage(
      structuredClone(committed.threadHistoryPages.standardPageWithIdTable),
    );
    expect(committed.threadHistoryPages.standardPageWithIdTable).toMatchObject({
      ids: expect.any(Array),
    });
    expect(decodedTabledPage).toEqual(decodedStandardPage);
    const decodedWorkPage = decodeHistoryPage(
      structuredClone(committed.threadHistoryPages.workAnchorPage),
    );
    expect(decodedWorkPage.items.map((row) => row.item.type)).toEqual([
      "reasoning",
      "command_execution",
      "file_change",
      "dynamic_tool",
    ]);

    // ServerConfigStreamEvent + providerStatusDeltas round-trip
    const decodedConfigSnapshot = decodeServerConfigStreamEvent(
      committed.serverConfigStream.snapshot,
    );
    const decodedConfigDeltas = decodeServerConfigStreamEvent(
      committed.serverConfigStream.providerStatusDeltas,
    );
    const decodedConfigSettings = decodeServerConfigStreamEvent(
      committed.serverConfigStream.settingsUpdated,
    );
    expect(decodedConfigSnapshot.type).toBe("snapshot");
    expect(decodedConfigDeltas.type).toBe("providerStatusDeltas");
    expect(decodedConfigSettings.type).toBe("settingsUpdated");
    if (
      decodedConfigSnapshot.type === "snapshot" &&
      decodedConfigDeltas.type === "providerStatusDeltas"
    ) {
      expect(decodedConfigSnapshot.config.buildInfo?.stagedArtifactId).toBe("build-staged");
      expect(decodedConfigSnapshot.config.drainState?.blockers).toEqual([
        { threadId: THREAD_ID, kind: "background_command" },
      ]);
      expect(decodedConfigDeltas.payload.providers[0]).toMatchObject({
        instanceId: CODEX_INSTANCE,
        status: "warning",
      });
      expect(decodedConfigDeltas.payload.providers[0]).not.toHaveProperty("models");
    }

    // Auxiliary retained shapes
    expect(
      committed.auxiliary.commandOutputFrames.map((frame) => decodeCommandOutput(frame).kind),
    ).toEqual(["replace", "append"]);
    expect(
      committed.auxiliary.worktreeSetupEvents.map((event) => decodeWorktreeSetup(event)),
    ).toHaveLength(2);
    expect(decodeNativeChildWork(committed.auxiliary.nativeChildWork).children).toHaveLength(1);
    expect(decodeTurnItemResult(committed.auxiliary.turnItemResult).item?.type).toBe(
      "command_execution",
    );
    expect(decodeSearchThreads(committed.auxiliary.searchThreadsResult).matches).toHaveLength(1);
    expect(decodePrSummary(committed.auxiliary.pullRequestSummary).number).toBe(108);
    const prChecks = decodePrChecks(committed.auxiliary.pullRequestChecks).checks;
    expect(prChecks).toHaveLength(2);
    expect(prChecks[1]?.synthetic).toBe(true);
    expect(prChecks[0]).not.toHaveProperty("synthetic");
    expect(decodeAttachmentUpload(committed.auxiliary.attachmentUploadUrl).attachmentId).toBe(
      "att-upload-1",
    );
    expect(decodeAssetUrl(committed.auxiliary.assetCreateUrl).fileRevision).toBe("sha256:abc123");
  });

  it("round-trips Stage 1d-B subagent telemetry, paginated subagents, and cockpit focus wire codecs", () => {
    const frame = decodeSubagentTelemetry(goldenFixture.auxiliary.subagentTelemetry);
    expect(frame.type).toBe("snapshot");
    if (frame.type !== "snapshot") throw new Error("Expected a telemetry snapshot");
    const page = decodeSubagentPage(goldenFixture.auxiliary.subagentPage);
    expect(frame.entries).toHaveLength(3);
    expect(page.entries).toHaveLength(2);
    for (const entries of [frame.entries, page.entries]) {
      expect(entries[0]?.lifecycle).toEqual({ phase: "working", atMs: 1_780_000_000_000 });
      expect(entries[1]).not.toHaveProperty("lifecycle");
    }
    expect(frame.entries[0]).not.toHaveProperty("chiefOfStaffScope");
    expect(frame.entries[2]?.chiefOfStaffScope).toBe("global");

    const focusCodec = Schema.toCodecJson(ClaudeVilleFocusResult);
    expect(
      Schema.decodeSync(focusCodec)(Schema.encodeSync(focusCodec)({ ok: true, status: "focused" })),
    ).toEqual({ ok: true, status: "focused" });

    const uiCmdCodec = Schema.toCodecJson(CockpitUiCommand);
    expect(Schema.decodeSync(uiCmdCodec)(goldenFixture.auxiliary.insertDraft)).toEqual(
      goldenFixture.auxiliary.insertDraft,
    );
    expect(
      Schema.decodeSync(uiCmdCodec)(
        Schema.encodeSync(uiCmdCodec)({
          type: "focus",
          threadId: THREAD_ID,
          subagentId: SUBAGENT_APP_ID,
          childThreadId: THREAD_SUBAGENT_ID,
          issuedAtMs: 1_780_000_000_000,
        }),
      ),
    ).toMatchObject({ type: "focus", threadId: THREAD_ID });
  });
});
