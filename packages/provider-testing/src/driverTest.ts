import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  ProjectId,
  RunAttemptId,
  RunId,
  type ThreadId,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import type {
  ProviderAdapterV2RuntimePolicy,
  ProviderAdapterV2TurnInput,
} from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import type * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";

import * as TestProviderHost from "./TestProviderHost.ts";

/** Services a provider driver or adapter needs in tests; background work is off unless asked for. */
export const layerDriverTest = (options: TestProviderHost.TestProviderHostOptions = {}) =>
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    IdAllocator.layer,
    McpProviderSessions.layer,
    TestProviderHost.layer({ runBackgroundWork: false, ...options }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  );

export interface TestAppThreadOptions {
  readonly threadId: ThreadId;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: Pick<ProviderAdapterV2RuntimePolicy, "runtimeMode" | "interactionMode">;
  readonly providerThread?: Pick<OrchestrationV2ProviderThread, "id">;
  readonly now: DateTime.Utc;
  readonly projectId?: string;
  readonly title?: string;
}

/** A root, user-created app thread; `providerThread`, when given, is its active provider thread. */
export const makeTestAppThread = (options: TestAppThreadOptions): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: options.threadId,
  projectId: ProjectId.make(options.projectId ?? "project:test"),
  title: options.title ?? "Test thread",
  providerInstanceId: options.modelSelection.instanceId,
  modelSelection: options.modelSelection,
  runtimeMode: options.runtimePolicy.runtimeMode,
  interactionMode: options.runtimePolicy.interactionMode,
  branch: null,
  worktreePath: null,
  activeProviderThreadId: options.providerThread?.id ?? null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: options.threadId },
  forkedFrom: null,
  createdAt: options.now,
  updatedAt: options.now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

export interface TestTurnInputOptions extends TestAppThreadOptions {
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  readonly providerThread: OrchestrationV2ProviderThread;
  /** Shared suffix for the run, attempt, root node and message ids. */
  readonly id: string;
  readonly ordinal: number;
  readonly text?: string;
}

/** A user turn whose app thread, run, attempt, root node and message all derive from `id`. */
export const makeTestTurnInput = (options: TestTurnInputOptions): ProviderAdapterV2TurnInput => ({
  appThread: makeTestAppThread(options),
  threadId: options.threadId,
  runId: RunId.make(options.id),
  runOrdinal: options.ordinal,
  providerTurnOrdinal: options.ordinal,
  attemptId: RunAttemptId.make(options.id),
  rootNodeId: NodeId.make(options.id),
  providerThread: options.providerThread,
  message: {
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make(options.id),
    text: options.text ?? options.title ?? "Test turn",
    attachments: [],
  },
  modelSelection: options.modelSelection,
  runtimePolicy: options.runtimePolicy,
});
