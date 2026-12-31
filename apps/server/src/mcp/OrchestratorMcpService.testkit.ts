import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ContextTransferId,
  MessageId,
  ProviderDriverKind,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  messageFixture,
  runFixture,
  subagentFixture,
} from "../orchestration-v2/testkit/OrchestrationBuilders.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import {
  idleThreadProjection,
  layerTestSubagentActivity,
  liveThreadShell,
} from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

export const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  Layer.provide(layerTestSubagentActivity),
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

/** The services `OrchestratorMcpService.layer` reads, with the thread service replaced by `threads`. */
export const layerOrchestratorMcpDependencies = (
  threads: Partial<ThreadManagementService.ThreadManagementService["Service"]>,
) =>
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getUsageLimitObservations: () => Effect.succeed([]),
      countActiveLaunchedByThreadIds: () => Effect.succeed(new Map()),
      ...threads,
    }),
    ServerSettings.layerTest(),
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([]),
    }),
    Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
    Layer.mock(SecretRequests.SecretRequests)({}),
  );

export const layerOrchestratorWithDefaultMocks = (
  threads: Partial<ThreadManagementService.ThreadManagementService["Service"]>,
) => layerOrchestratorService.pipe(Layer.provide(layerOrchestratorMcpDependencies(threads)));

export const makeScope = (
  input: Pick<McpInvocationScope, "environmentId" | "requestNamespace" | "thread"> &
    Partial<McpInvocationScope>,
): McpInvocationScope => ({
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  ...input,
});

export const makeThreadShell = (
  input: Partial<OrchestrationV2ThreadShell> & { readonly id: ThreadId },
): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(input.id, { activeRunId: null }),
  status: "idle",
  ...input,
});

const AT = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const CODEX = ProviderDriverKind.make("codex");

type RunInput = Pick<OrchestrationV2Run, "id" | "status"> & Partial<OrchestrationV2Run>;

export const makeThreadRun = (thread: OrchestrationV2ThreadProjection["thread"], run: RunInput) =>
  runFixture({
    threadId: thread.id,
    userMessageId: MessageId.make(`message:${run.id}`),
    requestedAt: thread.createdAt,
    modelSelection: thread.modelSelection,
    ...run,
  });

type Delivery = NonNullable<OrchestrationV2Subagent["completionDelivery"]>;
export type SubagentInput = Pick<OrchestrationV2Subagent, "id" | "status"> &
  Partial<Omit<OrchestrationV2Subagent, "completionDelivery">> & {
    readonly completionDelivery?: (Pick<Delivery, "state"> & Partial<Delivery>) | undefined;
  };

export const makeContextTransfer = ({
  sourcePoint,
  ...transfer
}: Pick<OrchestrationV2ContextTransfer, "type" | "sourceThreadId" | "targetThreadId"> &
  Partial<Omit<OrchestrationV2ContextTransfer, "sourcePoint">> & {
    readonly sourcePoint?: Partial<OrchestrationV2ContextTransfer["sourcePoint"]>;
  }): OrchestrationV2ContextTransfer => ({
  id: ContextTransferId.make(`transfer:${transfer.targetThreadId}`),
  sourcePoint: { threadId: transfer.sourceThreadId, ...sourcePoint },
  basePoint: null,
  sourceProviderInstanceId: null,
  targetProviderInstanceId: null,
  targetRunId: null,
  status: "pending",
  resolution: null,
  createdBy: "agent",
  error: null,
  createdAt: AT,
  updatedAt: AT,
  consumedAt: null,
  ...transfer,
});

type ProjectionInput = Partial<
  Omit<OrchestrationV2ThreadProjection, "thread" | "runs" | "subagents" | "messages">
> & {
  readonly thread: Partial<OrchestrationV2ThreadProjection["thread"]> & { readonly id: ThreadId };
  readonly runs?: ReadonlyArray<RunInput>;
  readonly subagents?: ReadonlyArray<SubagentInput>;
  readonly messages?: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "text"> &
      Partial<OrchestrationV2ConversationMessage>
  >;
};

export const makeThreadProjection = ({
  thread: input,
  runs = [],
  subagents = [],
  messages = [],
  ...overrides
}: ProjectionInput): OrchestrationV2ThreadProjection => {
  const base = idleThreadProjection(makeThreadShell({ id: input.id }));
  const thread = {
    ...base.thread,
    providerInstanceId: input.modelSelection?.instanceId ?? base.thread.providerInstanceId,
    ...input,
  };
  return {
    ...base,
    updatedAt: thread.updatedAt,
    ...overrides,
    thread,
    runs: runs.map((run) => makeThreadRun(thread, run)),
    subagents: subagents.map(({ completionDelivery, ...task }) =>
      subagentFixture({
        threadId: thread.id,
        runId: null,
        parentNodeId: task.id,
        origin: "app_owned",
        createdBy: "agent",
        driver: CODEX,
        providerInstanceId: thread.providerInstanceId,
        prompt: "",
        updatedAt: thread.updatedAt,
        ...(completionDelivery === undefined
          ? {}
          : { completionDelivery: { observedByRunId: null, ...completionDelivery } }),
        ...task,
      }),
    ),
    messages: messages.map((message) =>
      messageFixture({
        threadId: thread.id,
        createdAt: thread.createdAt,
        ...message,
      }),
    ),
  };
};
