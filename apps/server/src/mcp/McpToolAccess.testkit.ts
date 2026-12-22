import {
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  NodeId,
  ProjectId,
  type ProviderInteractionMode,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SubagentActivityHub from "../orchestration-v2/SubagentActivityHub.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

export const liveThreadShell = (
  id: ThreadId,
  modes: {
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly activeRunId?: RunId | null;
  } = {},
): OrchestrationV2ThreadShell => {
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    id,
    projectId: ProjectId.make("project:mcp-test"),
    title: id,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: modes.runtimeMode ?? "full-access",
    interactionMode: modes.interactionMode ?? "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    latestRunId: null,
    activeRunId: modes.activeRunId === undefined ? RunId.make("run:mcp-test") : modes.activeRunId,
    status: "running",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: EPOCH,
    updatedAt: EPOCH,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};

export const liveThreadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
  getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
});

export const idleThreadProjection = (
  shell: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadProjection => {
  const {
    status: _status,
    activeRunId: _activeRunId,
    latestRunId: _latestRunId,
    pendingRuntimeRequest: _pendingRuntimeRequest,
    latestVisibleMessage: _latestVisibleMessage,
    latestUserMessageAt: _latestUserMessageAt,
    hasActionableProposedPlan: _hasActionableProposedPlan,
    itemCount: _itemCount,
    visibleItemCount: _visibleItemCount,
    lastVisitedAt,
    ...thread
  } = shell;
  return {
    thread: { ...thread, lastVisitedAt: lastVisitedAt ?? null },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: shell.updatedAt,
  };
};

export const layerTestSubagentActivity = Layer.effect(
  SubagentActivityHub.SubagentActivityHub,
  SubagentActivityHub.make(),
);

const dispatcherId = ThreadId.make("wave:dispatcher");
const seatShell = (name: string) => ({
  ...liveThreadShell(ThreadId.make(`wave:${name}`)),
  lineage: {
    rootThreadId: dispatcherId,
    parentThreadId: dispatcherId,
    relationshipToParent: "subagent" as const,
  },
  forkedFrom: { type: "node" as const, nodeId: NodeId.make(`task:${name}`) },
});
const caller = { ...seatShell("caller"), runtimeMode: "approval-required" as const };
const sibling = seatShell("sibling");

/** A dispatcher and two seats of one wave. The sibling and its fork run in higher modes than the caller. */
export const waveFixture = {
  waveId: "wave:fixture",
  dispatcher: { ...liveThreadShell(dispatcherId), runtimeMode: "approval-required" as const },
  caller,
  sibling,
  siblingFork: {
    ...liveThreadShell(ThreadId.make("mcp:wave-sibling-fork")),
    lineage: {
      rootThreadId: dispatcherId,
      parentThreadId: sibling.id,
      relationshipToParent: "fork" as const,
    },
  },
};

export const waveFixtureReads = {
  getThreadShell: (threadId) =>
    Effect.succeed(
      [
        waveFixture.dispatcher,
        waveFixture.caller,
        waveFixture.sibling,
        waveFixture.siblingFork,
      ].find((shell) => shell.id === threadId) ?? null,
    ),
  getThreadRecords: (_threadId, _fields, filter) =>
    Effect.succeed({
      ...idleThreadProjection(waveFixture.dispatcher),
      subagents: (filter?.subagentIds ?? []).map((id) => ({ id, waveId: waveFixture.waveId })),
    } as never),
  getWave: () =>
    Effect.succeed({
      members: [waveFixture.caller, waveFixture.sibling].map(({ id, forkedFrom }) => ({
        thread_id: id,
        task_id: forkedFrom.nodeId,
      })),
    } as never),
} satisfies Partial<ThreadManagement.ThreadManagementService["Service"]>;
