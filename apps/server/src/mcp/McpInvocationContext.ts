import type * as McpSchema from "effect/ai/McpSchema";
import {
  type AgentFeedbackMode,
  type AuthMcpClientAccess,
  type EnvironmentId,
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  PreviewAutomationUnavailableError,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2WorkspaceAccess,
  type OrchestrationV2ThreadShell,
  type RuntimeMode,
  type RunId,
  type ThreadId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { formatThreadLink, hostedThreadLink } from "@hobotnica/shared/threadLinks";

export const ALL_MCP_CAPABILITIES = [
  "preview",
  "orchestration",
  "worktree",
  "pull-requests",
  "issues",
  "background-wait",
] as const;
export type McpCapability = (typeof ALL_MCP_CAPABILITIES)[number];

export interface McpThreadCaller {
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  /** A delegated child task; its parent owns the work it hands back. */
  readonly subagent?: boolean;
  readonly workerRunId?: RunId;
}

export interface McpClientCaller {
  readonly sessionId: string;
  readonly label: string;
  readonly access: AuthMcpClientAccess;
  /**
   * Another Hobotnica environment's peer link. What it starts here carries its
   * session as `linkOrigin`, and it changes only that work (`linkOrigin.ts`).
   */
  readonly linked?: boolean | undefined;
  /** When a peer link's session ends unless it is used again. */
  readonly linkExpiresAt?: DateTime.Utc | undefined;
  /** Narrower modes the client asked for on behalf of the agent it calls for. */
  readonly narrowedTo?: ClientModes | undefined;
  /** A linked environment's thread this request is made for. */
  readonly senderThread?: OrchestrationV2LinkedSender | undefined;
  /** An outside client's thread links go through this hosted app, as Copy thread's do. */
  readonly hostedAppUrl?: string | undefined;
}

export interface ClientModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

const runtimeModeRank: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};
const interactionModeRank: Record<ProviderInteractionMode, number> = { plan: 0, default: 1 };

/**
 * The modes a client caller's writes are capped at: what it was approved
 * with, narrowed by what it asked for on this request. A read-only client
 * never reaches a write (`McpToolAccess` refuses it first), so it maps to the
 * lowest runtime mode rather than to nothing.
 */
export const clientModeCeiling = (client: McpClientCaller | undefined): ClientModes => {
  const approved: ClientModes = {
    runtimeMode:
      client === undefined || client.access === "read-only" ? "approval-required" : client.access,
    interactionMode: "default",
  };
  const asked = client?.narrowedTo;
  if (asked === undefined) return approved;
  return {
    runtimeMode:
      runtimeModeRank[asked.runtimeMode] < runtimeModeRank[approved.runtimeMode]
        ? asked.runtimeMode
        : approved.runtimeMode,
    interactionMode:
      interactionModeRank[asked.interactionMode] < interactionModeRank[approved.interactionMode]
        ? asked.interactionMode
        : approved.interactionMode,
  };
};

/**
 * A client approved above an administrator's runtime-mode ceiling acts as if it had narrowed
 * itself to the ceiling, so what it starts and schedules is not refused for a mode it never chose.
 */
export const withRuntimeModeCeiling = (
  scope: McpInvocationScope,
  ceiling: RuntimeMode | undefined,
): McpInvocationScope => {
  if (ceiling === undefined) return scope;
  if (scope.client === undefined) return { ...scope, runtimeModeCeiling: ceiling };
  const asked = scope.client.narrowedTo;
  return {
    ...scope,
    runtimeModeCeiling: ceiling,
    client: {
      ...scope.client,
      narrowedTo: {
        runtimeMode:
          asked !== undefined && runtimeModeRank[asked.runtimeMode] < runtimeModeRank[ceiling]
            ? asked.runtimeMode
            : ceiling,
        interactionMode: asked?.interactionMode ?? "default",
      },
    },
  };
};

/** Thread callers default to their own thread; client callers need thread for tools that act as the caller. */
export interface McpInvocationScope {
  readonly environmentId: EnvironmentId;
  readonly capabilities: ReadonlySet<McpCapability>;
  readonly issuedAt: number;
  readonly requestNamespace: string;
  readonly thread: McpThreadCaller | undefined;
  readonly client: McpClientCaller | undefined;
  readonly verifiedOwner?: true;
  readonly toolExposure?: { readonly activated: Set<string>; revoked: boolean };
  readonly deferredTools?: true;
  readonly stageToolActivation?: (names: ReadonlyArray<string>) => void;
  /** False while the Linked environments beta is off here; `/mcp` reads it per request. */
  readonly linkedEnvironments?: boolean;
  /** The Agent feedback mode here; `/mcp` reads it per request. Unset is off. */
  readonly agentFeedback?: AgentFeedbackMode;
  /** The broadest runtime mode an administrator lets a thread run in here. Unset is full access. */
  readonly runtimeModeCeiling?: RuntimeMode | undefined;
  /** True while Labs → Workflows is on here; `/mcp` reads it per request. Unset is off. */
  readonly workflows?: boolean;
  /**
   * The origin this `/mcp` request reached, e.g. a remote reverse-proxy tunnel. Hosted clients cannot
   * see the URL they were configured with, so links they must fetch carry it. Unset in-process.
   */
  readonly origin?: string | undefined;
  /** False when the calling thread's project is on no forge Hobotnica reads; `/mcp` reads it per request. */
  readonly forge?: boolean;
  readonly issueTracker?: boolean;
  readonly submitOutput?: boolean;
  readonly verifyGateSubagentAllowed?: boolean;
  readonly workspaceAccess?: OrchestrationV2WorkspaceAccess;
}

/**
 * Hobotnica renders `hobotnica-thread://` links as thread chips. Other MCP clients cannot open them, so
 * they get the hosted link Copy thread copies, which opens the thread in either app or a browser.
 * A known `title` labels the chip for clients that cannot load this environment's threads.
 */
export const threadLinkFor = (
  scope: Pick<McpInvocationScope, "environmentId" | "client">,
  threadId: ThreadId,
  title?: string,
): string => {
  const hostedAppUrl = scope.client?.hostedAppUrl;
  const ref = { environmentId: scope.environmentId, threadId };
  return hostedAppUrl === undefined
    ? formatThreadLink(ref, title)
    : hostedThreadLink(ref, hostedAppUrl);
};

export class McpInvocationContext extends Context.Service<
  McpInvocationContext,
  McpInvocationScope
>()("hobotnica/mcp/McpInvocationContext") {}

type EnabledWhen = McpSchema.EnabledWhen["Service"];

const threadOnly = new WeakSet<EnabledWhen>();

const threadOnlyPredicate = (predicate: EnabledWhen) => {
  threadOnly.add(predicate);
  return predicate;
};

export const isThreadOnlyPredicate = (predicate: EnabledWhen | undefined) =>
  predicate !== undefined && threadOnly.has(predicate);

export const allEnabled = (...predicates: ReadonlyArray<EnabledWhen>): EnabledWhen => {
  const enabled: EnabledWhen = (client) => predicates.every((predicate) => predicate(client));
  return predicates.some(isThreadOnlyPredicate) ? threadOnlyPredicate(enabled) : enabled;
};

export const currentScope = () => {
  const fiber = Fiber.getCurrent();
  return fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
};

export const hiddenFromSubagents = () => currentScope()?.thread?.subagent !== true;

export const hiddenFromOutsideClients = threadOnlyPredicate(() => {
  const scope = currentScope();
  return scope === undefined || scope.thread !== undefined;
});

const needsThreadCapability = (capability: McpCapability) =>
  allEnabled(hiddenFromOutsideClients, () => currentScope()?.capabilities.has(capability) ?? true);

export const hiddenWithoutWorktree = needsThreadCapability("worktree");
export const hiddenWithoutBackgroundWait = needsThreadCapability("background-wait");
export const hiddenWithoutPreview = needsThreadCapability("preview");

export const hiddenFromThreads = () => currentScope()?.thread === undefined;
export const hiddenWithoutForge = () => currentScope()?.forge !== false;
export const submitOutputVisible = allEnabled(
  hiddenFromOutsideClients,
  () => currentScope()?.submitOutput !== false,
);

const localVerificationMode = (shell: OrchestrationV2ThreadShell | null) =>
  shell !== null &&
  shell.deletedAt === null &&
  shell.archivedAt === null &&
  shell.linkOrigin === undefined &&
  shell.delegatedFrom === undefined &&
  shell.runtimeMode === "full-access" &&
  shell.interactionMode === "default";

export const hasVerificationAuthority = Effect.fn("mcp.hasVerificationAuthority")(function* <E>(
  scope: McpInvocationScope,
  thread: OrchestrationV2ThreadShell | null,
  getThreadShell: (id: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null, E>,
) {
  if (
    scope.thread === undefined ||
    scope.client?.linked === true ||
    scope.client?.access === "read-only" ||
    scope.workspaceAccess === "read_only" ||
    (scope.runtimeModeCeiling !== undefined && scope.runtimeModeCeiling !== "full-access") ||
    thread === null ||
    !localVerificationMode(thread)
  )
    return false;
  if (scope.thread.subagent !== true && thread.lineage.relationshipToParent !== "subagent")
    return true;
  const parentId = thread.lineage.parentThreadId;
  return parentId !== null && localVerificationMode(yield* getThreadShell(parentId));
});

export const verificationGateVisible = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return (
    scope === undefined ||
    (scope.thread !== undefined &&
      scope.workspaceAccess !== "read_only" &&
      (scope.thread.subagent !== true || scope.verifyGateSubagentAllowed === true))
  );
};

export type McpCapabilityError<C extends McpCapability> = C extends "preview"
  ? PreviewAutomationUnavailableError
  : McpCapabilityUnavailableError;

const missingCapabilityFields = (invocation: McpInvocationScope) => ({
  environmentId: invocation.environmentId,
  ...(invocation.thread === undefined
    ? {}
    : {
        threadId: invocation.thread.threadId,
        providerSessionId: invocation.thread.providerSessionId,
        providerInstanceId: invocation.thread.providerInstanceId,
      }),
});

const missingCapability = (invocation: McpInvocationScope, capability: McpCapability) => {
  const fields = missingCapabilityFields(invocation);
  return capability === "preview"
    ? new PreviewAutomationUnavailableError({ capability, ...fields })
    : new McpCapabilityUnavailableError({ capability, ...fields });
};

export const requireMcpCapability = <const C extends McpCapability>(
  capability: C,
): Effect.Effect<McpInvocationScope, McpCapabilityError<C>, McpInvocationContext> =>
  McpInvocationContext.pipe(
    Effect.filterOrFail(
      (invocation) => invocation.capabilities.has(capability),
      (invocation) => missingCapability(invocation, capability) as McpCapabilityError<C>,
    ),
    Effect.withSpan("mcp.requireCapability"),
  );

export const requireThreadMcpCapability = (capability: "preview") =>
  McpInvocationContext.pipe(
    Effect.filterOrFail(
      (invocation): invocation is McpThreadInvocationScope =>
        invocation.capabilities.has(capability) && invocation.thread !== undefined,
      (invocation) =>
        new PreviewAutomationUnavailableError({
          capability,
          ...missingCapabilityFields(invocation),
        }),
    ),
    Effect.withSpan("mcp.requireCapability"),
  );

const threadCallerRequired = (operation: string) =>
  new OrchestratorMcpFailure({
    code: "thread_credential_required",
    message: `${operation} acts as the calling Hobotnica thread, so it needs an agent running inside Hobotnica. This MCP client signed in from outside a thread.`,
  });

export type McpThreadInvocationScope = McpInvocationScope & { readonly thread: McpThreadCaller };

export const requireThreadScope = (scope: McpInvocationScope, operation: string) =>
  scope.thread === undefined
    ? Effect.fail(threadCallerRequired(operation))
    : Effect.succeed(scope as McpThreadInvocationScope);
