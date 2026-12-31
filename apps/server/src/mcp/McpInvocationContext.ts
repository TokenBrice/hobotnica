import type * as McpSchema from "effect/ai/McpSchema";
import {
  type EnvironmentId,
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  PreviewAutomationUnavailableError,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type OrchestrationV2WorkspaceAccess,
  type OrchestrationV2ThreadShell,
  type RuntimeMode,
  type ThreadId,
} from "@hobotnica/contracts";
import type { McpToolExposureMode } from "@hobotnica/shared/mcpApp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { formatThreadLink } from "@hobotnica/shared/threadLinks";

const ALL_MCP_CAPABILITIES = [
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
}

export interface McpClientCaller {
  readonly sessionId: string;
  readonly label: string;
  readonly access: RuntimeMode;
}

/** The modes a client caller's writes are capped at. No client at all gets the lowest. */
export const clientModeCeiling = (
  client: McpClientCaller | undefined,
): { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode } => ({
  runtimeMode: client?.access ?? "approval-required",
  interactionMode: "default",
});

/** Thread callers default to their own thread; client callers need thread for tools that act as the caller. */
export interface McpInvocationScope {
  readonly environmentId: EnvironmentId;
  readonly capabilities: ReadonlySet<McpCapability>;
  readonly issuedAt: number;
  readonly requestNamespace: string;
  readonly thread: McpThreadCaller | undefined;
  readonly client: McpClientCaller | undefined;
  readonly verifiedOwner?: true;
  readonly toolExposure?: {
    readonly activated: Set<string>;
    revoked: boolean;
    /** What a proxying client's latest `tools/list` held. Unset until it lists. */
    proxyListed?: ReadonlySet<string>;
  };
  /** How this request asked to defer optional tools; unset lists them all. */
  readonly deferredTools?: McpToolExposureMode;
  readonly stageToolActivation?: (names: ReadonlyArray<string>) => void;
  /**
   * The origin this `/mcp` request reached, e.g. a remote reverse-proxy tunnel. Hosted clients cannot
   * see the URL they were configured with, so links they must fetch carry it. Unset in-process.
   */
  readonly origin?: string | undefined;
  /** False when the calling thread's project is on no forge Hobotnica reads; `/mcp` reads it per request. */
  readonly forge?: boolean;
  readonly issueTracker?: boolean;
  readonly submitOutput?: boolean;
  readonly workspaceAccess?: OrchestrationV2WorkspaceAccess;
  /** Snapshot for discovery only. Handlers reload the live caller before writing. */
  readonly discoveryThread?: Pick<
    OrchestrationV2ThreadShell,
    "runtimeMode" | "interactionMode" | "linkOrigin" | "chiefOfStaffScope"
  >;
}

/** Hobotnica renders `hobotnica-thread://` links as thread chips; a known `title` labels the chip. */
export const threadLinkFor = (
  scope: Pick<McpInvocationScope, "environmentId">,
  threadId: ThreadId,
  title?: string,
): string => formatThreadLink({ environmentId: scope.environmentId, threadId }, title);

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

const currentScope = () => {
  const fiber = Fiber.getCurrent();
  return fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
};

export const hiddenFromSubagents = () => {
  const scope = currentScope();
  return scope !== undefined && scope.thread?.subagent !== true;
};

export const hiddenFromOutsideClients = threadOnlyPredicate(() => {
  const scope = currentScope();
  return scope !== undefined && scope.thread !== undefined;
});

const needsThreadCapability = (capability: McpCapability) =>
  allEnabled(hiddenFromOutsideClients, () => currentScope()?.capabilities.has(capability) === true);

export const hiddenWithoutWorktree = needsThreadCapability("worktree");
export const hiddenWithoutBackgroundWait = needsThreadCapability("background-wait");
export const hiddenWithoutPreview = needsThreadCapability("preview");

export const hiddenFromThreads = () => {
  const scope = currentScope();
  return scope !== undefined && scope.thread === undefined;
};
/** Outside clients keep the tool, so this must stay out of `threadOnlyPredicate`. */
export const hiddenFromNonChiefOfStaffThreads = () => {
  const scope = currentScope();
  return (
    scope !== undefined &&
    (scope.thread === undefined ||
      (scope.thread.subagent !== true && scope.discoveryThread?.chiefOfStaffScope != null))
  );
};
export const hiddenWithoutForge = () => {
  const scope = currentScope();
  return scope !== undefined && scope.forge !== false;
};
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
    scope.workspaceAccess === "read_only" ||
    thread === null ||
    !localVerificationMode(thread)
  )
    return false;
  if (scope.thread.subagent !== true && thread.lineage.relationshipToParent !== "subagent")
    return true;
  const parentId = thread.lineage.parentThreadId;
  return parentId !== null && localVerificationMode(yield* getThreadShell(parentId));
});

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
