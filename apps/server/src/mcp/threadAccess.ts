import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  CommandId,
  type EnvironmentId,
  isProviderNativeSubagentThread,
  type MessageId,
  type NodeId,
  OrchestratorMcpFailure,
  orchestratorMcpReadOnlySubagentSend,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@hobotnica/contracts";
import {
  hasThreadLinks,
  parseThreadLinkHref,
  threadLinkCandidates,
  threadLinkRefs,
} from "@hobotnica/shared/threadLinks";
import { hasPendingBackgroundSubagent } from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import {
  type DispatchRejectionReason,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorDispatchError,
  OrchestratorSteerBlockedByQuestionError,
  OrchestratorSubagentThreadReadOnlyError,
} from "../orchestration-v2/orchestrator/errors.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "./delegatedTaskModes.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const delegatedTaskPrefix = "thread:delegated-task:";

const suggestedThreadId = (threadId: ThreadId) => {
  if (!threadId.startsWith(delegatedTaskPrefix)) return ThreadId.make(`mcp:${threadId}`);
  const rest = threadId.slice(delegatedTaskPrefix.length);
  // encodeURIComponent throws on lone surrogates, which a JSON string can carry.
  if (!rest.isWellFormed()) return null;
  const encoded = encodeURIComponent(rest);
  return encoded === rest ? null : ThreadId.make(`${delegatedTaskPrefix}${encoded}`);
};

// A pasted link (bare, Markdown, or hosted) names its thread; only this environment's can be read here.
const candidateThreadIds = (threadId: ThreadId, environmentId: EnvironmentId) => {
  if (!hasThreadLinks(threadId)) {
    const suggested = suggestedThreadId(threadId);
    return suggested === null ? [] : [suggested];
  }
  const link = parseThreadLinkHref(threadId);
  const refs =
    link === null
      ? threadLinkRefs(threadId, environmentId)
      : threadLinkCandidates(link, environmentId);
  return refs.filter((ref) => ref.environmentId === environmentId).map((ref) => ref.threadId);
};

export const delegatedThreadReadCandidates = (threadId: ThreadId, environmentId: EnvironmentId) =>
  threadId.startsWith(delegatedTaskPrefix) && !hasThreadLinks(threadId)
    ? candidateThreadIds(threadId, environmentId)
    : [];

/**
 * Agents paste bare uuids for `mcp:<uuid>` threads, unencoded delegated-task ids, and thread links.
 * The id is never rewritten, so permission checks keyed on it still hold; the miss
 * only names a live thread the caller could read by its full id. Ids from another
 * machine miss here too. The link hint is static: listing links probes peers.
 */
const threadNotFound = Effect.fn("OrchestratorMcpService.threadNotFound")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadShell">,
  scope: McpInvocationContext.McpInvocationScope,
  threadId: ThreadId,
  message: string,
) {
  let suggested: ThreadId | null = null;
  for (const candidate of candidateThreadIds(threadId, scope.environmentId)) {
    const shell = yield* threads.getThreadShell(candidate).pipe(Effect.orElseSucceed(() => null));
    if (shell !== null && shell.deletedAt === null) {
      suggested = candidate;
      break;
    }
  }
  if (suggested !== null && hasThreadLinks(threadId)) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: `\`${threadId}\` is a thread link, not a thread id. Pass \`${suggested}\` instead.`,
    });
  }
  const mcpHint = suggested === null ? "" : ` Did you mean \`${suggested}\`?`;
  return yield* new OrchestratorMcpFailure({
    code: "thread_not_found",
    message: `${message}${mcpHint}`,
  });
});

type LineageThread = Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "forkedFrom">;
type LineageReads = Pick<
  ThreadManagement.ThreadManagementService["Service"],
  "getThreadShell" | "getThreadRecords" | "getWave"
>;

/** `WaveCoordinator` names each notice's message `message:<waveId>:<seat or final>`. */
export const WAVE_NOTICE_MESSAGE_PREFIX = "message:";

export const isSiblingWaveNotice = (
  { waveIds }: Pick<SiblingSeats, "waveIds">,
  messageId: MessageId | null,
) =>
  messageId !== null &&
  [...waveIds].some((waveId) => messageId.startsWith(`${WAVE_NOTICE_MESSAGE_PREFIX}${waveId}:`));

export interface SiblingSeats {
  /** Whether the caller works for a wave seat that has siblings. */
  readonly exist: boolean;
  readonly threadIds: ReadonlySet<ThreadId>;
  readonly taskIds: ReadonlySet<NodeId>;
  readonly waveIds: ReadonlySet<string>;
  /** Whether a thread is a sibling seat, or one of its forks and delegates. */
  readonly isSibling: (
    target: Pick<LineageThread, "id" | "lineage">,
  ) => Effect.Effect<boolean, OrchestratorMcpFailure>;
  /** Whether a thread id belongs to a sibling seat, or one of its forks and delegates. */
  readonly isSiblingThreadId: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, OrchestratorMcpFailure>;
}

/**
 * Security boundary (SECURITY.md, "Delegated wave controls"): a wave seat cannot reach its
 * sibling seats. Both sides are followed up their lineage, so a seat's own helpers stay bound by
 * the rule and a sibling's forks and delegates stay covered by it.
 */
export const siblingSeats = Effect.fn("mcp.siblingSeats")(function* (
  threads: LineageReads,
  caller: LineageThread | undefined,
  mapError: (error: unknown) => OrchestratorMcpFailure = unavailable,
) {
  const threadIds = new Set<ThreadId>();
  const taskIds = new Set<NodeId>();
  const waveIds = new Set<string>();
  const parents = new Map<ThreadId, ThreadId | null>();
  const loadShell = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(Effect.mapError(mapError));
  let next: LineageThread | null | undefined = caller;
  while (next != null && !parents.has(next.id)) {
    const current: LineageThread = next;
    const { id, lineage, forkedFrom } = current;
    const parentId = lineage.parentThreadId;
    parents.set(id, parentId);
    if (parentId === null) break;
    if (lineage.relationshipToParent === "subagent" && forkedFrom?.type === "node") {
      const { nodeId } = forkedFrom;
      // A dispatcher holds thousands of tasks, each with its full prompt; read only this one.
      const { subagents } = yield* threads
        .getThreadRecords(parentId, ["subagents"], { subagentIds: [nodeId] })
        .pipe(Effect.mapError(mapError));
      const waveId = subagents.find((task) => task.id === nodeId)?.waveId;
      const wave =
        waveId === undefined
          ? undefined
          : yield* threads.getWave(parentId, waveId).pipe(Effect.mapError(mapError));
      for (const { thread_id: seat, task_id: task } of wave?.members ?? []) {
        if (seat === id || task === nodeId) continue;
        // A seat that has not launched has neither, but the dispatcher's timeline holds its brief.
        if (waveId !== undefined) waveIds.add(waveId);
        if (seat != null) threadIds.add(seat);
        if (task != null) taskIds.add(task);
      }
    }
    next = yield* loadShell(parentId);
  }
  const isSibling = Effect.fnUntraced(function* (target: Pick<LineageThread, "id" | "lineage">) {
    if (threadIds.size === 0) return false;
    parents.set(target.id, target.lineage.parentThreadId);
    const seen = new Set<ThreadId>();
    let threadId: ThreadId | null = target.id;
    while (threadId !== null && !seen.has(threadId)) {
      if (threadIds.has(threadId)) return true;
      seen.add(threadId);
      if (!parents.has(threadId)) {
        const shell: OrchestrationV2ThreadShell | null = yield* loadShell(threadId);
        parents.set(threadId, shell?.lineage.parentThreadId ?? null);
      }
      threadId = parents.get(threadId) ?? null;
    }
    return false;
  });
  const isSiblingThreadId = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (threadIds.size === 0) return false;
    if (threadIds.has(threadId)) return true;
    const seen = new Set<ThreadId>();
    let current: ThreadId | null = threadId;
    while (current !== null && !seen.has(current)) {
      if (threadIds.has(current)) return true;
      seen.add(current);
      if (!parents.has(current)) {
        const shell: OrchestrationV2ThreadShell | null = yield* loadShell(current);
        parents.set(current, shell?.lineage.parentThreadId ?? null);
      }
      current = parents.get(current) ?? null;
    }
    return false;
  });
  return {
    exist: waveIds.size > 0,
    threadIds,
    taskIds,
    waveIds,
    isSibling,
    isSiblingThreadId,
  } satisfies SiblingSeats;
});

/**
 * Loads a thread as the caller may see it: `shell` is `null` when it is missing, deleted or a
 * sibling seat's. `siblings` runs after the shell read, and callers word the refusal themselves.
 */
export const loadFencedShell = Effect.fnUntraced(function* <
  ShellError,
  E,
  Siblings extends Pick<SiblingSeats, "isSibling">,
  E2,
  R2,
>(
  threads: {
    readonly getThreadShell: (
      threadId: ThreadId,
    ) => Effect.Effect<OrchestrationV2ThreadShell | null, ShellError>;
  },
  siblings: Effect.Effect<Siblings, E2, R2>,
  threadId: ThreadId,
  mapError: (error: ShellError) => E,
  options?: {
    /** Tried in order when `threadId` names no thread. */
    readonly fallbackIds?: ReadonlyArray<ThreadId>;
    /** Returns a deleted thread that is no sibling's, for callers that refuse it in other words. */
    readonly includeDeleted?: true;
  },
) {
  let shell: OrchestrationV2ThreadShell | null = null;
  for (const id of [threadId, ...(options?.fallbackIds ?? [])]) {
    shell = yield* threads.getThreadShell(id).pipe(Effect.mapError(mapError));
    if (shell !== null) break;
  }
  const seats = yield* siblings;
  const hidden =
    shell === null ||
    (shell.deletedAt !== null && options?.includeDeleted !== true) ||
    (yield* seats.isSibling(shell));
  return { shell: hidden ? null : shell, siblings: seats };
});

/** A refused sibling reads as a thread that does not exist, near-miss suggestions included. */
export const targetNotFound = (
  threads: Pick<LineageReads, "getThreadShell">,
  scope: McpInvocationContext.McpInvocationScope,
  siblings: Pick<SiblingSeats, "isSibling">,
  threadId: ThreadId,
  message = "The thread was not found.",
) =>
  threadNotFound(
    {
      getThreadShell: (candidate) =>
        threads.getThreadShell(candidate).pipe(
          Effect.flatMap((shell) =>
            shell === null
              ? Effect.succeed(null)
              : siblings.isSibling(shell).pipe(Effect.map((sibling) => (sibling ? null : shell))),
          ),
          Effect.orElseSucceed(() => null),
        ),
    },
    scope,
    threadId,
    message,
  );

export const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });

const isDispatchError = Schema.is(OrchestratorDispatchError);
const isPreviouslyRejectedError = Schema.is(OrchestratorCommandPreviouslyRejectedError);

const DISPATCH_REJECTION_FAILURES = {
  invalid: { code: "invalid_request", retryable: false },
  not_found: { code: "invalid_request", retryable: false },
  conflict: { code: "invalid_request", retryable: true },
  busy: { code: "invalid_request", retryable: true },
} as const satisfies Record<
  DispatchRejectionReason,
  Pick<OrchestratorMcpFailure, "code" | "retryable">
>;

const withRetryClientRequestIdHint = (message: string) =>
  message.includes("clientRequestId")
    ? message
    : `${message} Use a new clientRequestId when retrying.`;

/** The one mapping from a refused orchestration command to an MCP failure. */
export const dispatchRejectionFailure = (
  error: { readonly _tag: string },
  message: string,
  supportsClientRequestId = true,
) => {
  const reason = isDispatchError(error)
    ? error.reason
    : // A recorded refusal replays identically for the same command ID; replayed
      // infrastructure failures (generic dispatch message or blank detail) stay orchestration_error.
      isPreviouslyRejectedError(error) && userFacingDispatchErrorMessage(error.detail) !== undefined
      ? "invalid"
      : undefined;
  return new OrchestratorMcpFailure({
    message:
      supportsClientRequestId && (reason === "busy" || reason === "conflict")
        ? withRetryClientRequestIdHint(message)
        : message,
    causeTag: error._tag,
    ...(reason === undefined
      ? { code: "orchestration_error" }
      : DISPATCH_REJECTION_FAILURES[reason]),
  });
};

/** Refusals of the target itself, each with a message that tells the agent what to do instead. */
export const isUnsendableThreadError = Schema.is(
  Schema.Union([OrchestratorSteerBlockedByQuestionError, OrchestratorSubagentThreadReadOnlyError]),
);

export const unsendableThreadFailure = (error: {
  readonly _tag: string;
  readonly message: string;
}) =>
  new OrchestratorMcpFailure({
    code: "thread_not_sendable",
    message: error.message,
    causeTag: error._tag,
  });

export const dispatchFailure = (
  error: OrchestratorV2Error | ThreadManagement.ThreadManagementProviderInstanceDisabledError,
  { supportsClientRequestId = false } = {},
) =>
  error._tag === "ThreadManagementProviderInstanceDisabledError" ||
  error._tag === "OrchestratorProviderSelectionBusyError"
    ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })
    : isUnsendableThreadError(error)
      ? unsendableThreadFailure(error)
      : (error._tag === "OrchestratorDispatchError" ||
            error._tag === "OrchestratorCommandRejectedError") &&
          typeof error.cause === "string" &&
          error.cause.length > 0
        ? dispatchRejectionFailure(
            error,
            Array.from(error.cause).slice(0, 1000).join(""),
            supportsClientRequestId,
          )
        : error._tag === "OrchestratorCommandPreviouslyRejectedError"
          ? dispatchRejectionFailure(
              error,
              Array.from(error.detail).slice(0, 1000).join(""),
              supportsClientRequestId,
            )
          : unavailable();

export interface CallerLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface Caller {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly caller: OrchestrationV2ThreadShell | undefined;
  readonly limits: CallerLimits;
}

export const hasOrchestrationCapability = (scope: McpInvocationContext.McpInvocationScope) =>
  scope.capabilities.has("orchestration");

export const readCaller = Effect.fn("mcp.readCaller")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!hasOrchestrationCapability(scope)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential cannot control threads.",
    });
  }
  return yield* loadCaller();
});

export const loadCaller = Effect.fn("mcp.loadCaller")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threads = yield* ThreadManagement.ThreadManagementService;
  if (scope.thread === undefined) {
    return {
      scope,
      threads,
      caller: undefined,
      limits: McpInvocationContext.clientModeCeiling(scope.client),
    } satisfies Caller;
  }
  const caller = yield* threads
    .getThreadShell(scope.thread.threadId)
    .pipe(Effect.mapError(unavailable));
  if (caller === null || caller.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  return {
    scope,
    threads,
    caller,
    limits: { runtimeMode: caller.runtimeMode, interactionMode: caller.interactionMode },
  } satisfies Caller;
});

export const assertTargetWithinLimits = (
  limits: CallerLimits,
  target: Pick<OrchestrationV2ThreadShell, "id" | "runtimeMode" | "interactionMode">,
) =>
  resolveRuntimeMode(limits.runtimeMode, target.runtimeMode).pipe(
    Effect.andThen(resolveInteractionMode(limits.interactionMode, target.interactionMode)),
    Effect.asVoid,
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: error.code,
          message: `Thread "${target.id}" runs in ${target.runtimeMode}/${target.interactionMode}, above this caller's ${limits.runtimeMode}/${limits.interactionMode} limit. For linked calls, this limit is also capped by the link's approved access. This call does not create an approval request. Have the user act directly in the target thread through an authorized client.`,
        }),
    ),
  );

/** Sends refuse provider-run subagents before any dispatch or claim, so the refusal can name the parent. */
export const assertSendableThread = (
  target: Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "creationSource">,
  callerId: ThreadId | undefined,
) =>
  isProviderNativeSubagentThread(target)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "thread_not_sendable",
          message: orchestratorMcpReadOnlySubagentSend({
            threadId: target.id,
            parentThreadId: target.lineage.parentThreadId,
            callerIsParent: callerId === target.lineage.parentThreadId,
          }),
        }),
      )
    : Effect.void;

export const callerOwnsRun = (
  archivedAt: OrchestrationV2ThreadShell["archivedAt"],
  runProviderInstanceId: ProviderInstanceId,
  callerProviderInstanceId: ProviderInstanceId | undefined,
) => archivedAt === null && runProviderInstanceId === callerProviderInstanceId;

export const callerNotActive = () =>
  new OrchestratorMcpFailure({
    code: "parent_not_active",
    message: "The calling provider no longer owns an active thread run.",
  });

/** Background subagents retain credentials until provider exit; archived threads and other instances cannot act. */
export const isLiveCallerShell = (
  shell: Pick<
    OrchestrationV2ThreadShell,
    "archivedAt" | "activeRunId" | "providerInstanceId" | "pendingBackgroundTasks"
  > | null,
  providerInstanceId: ProviderInstanceId | undefined,
) =>
  shell !== null &&
  callerOwnsRun(shell.archivedAt, shell.providerInstanceId, providerInstanceId) &&
  (shell.activeRunId !== null ||
    hasPendingBackgroundSubagent(shell.pendingBackgroundTasks, providerInstanceId));

/** Thread callers need a live run or its background subagent in an unarchived thread. OAuth clients rely on their session and ceiling. */
export function assertLiveCaller({ caller, scope }: Caller) {
  if (caller === undefined) return Effect.void;
  return isLiveCallerShell(caller, scope.thread?.providerInstanceId)
    ? Effect.void
    : Effect.fail(callerNotActive());
}

export const hasFullAccess = (limits: CallerLimits) =>
  limits.runtimeMode === "full-access" && limits.interactionMode === "default";

export const assertFullAccess = (context: Caller, message: string) =>
  hasFullAccess(context.limits)
    ? Effect.void
    : Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message }));

export const callerTargetRequired = (
  target: "threadId" | "projectId",
  message = `Pass ${target}: this MCP client is not running inside a Hobotnica thread.`,
) => new OrchestratorMcpFailure({ code: "target_required", message });

export const resolveProjectId = (context: Caller, projectId: ProjectId | undefined) =>
  projectId !== undefined
    ? Effect.succeed(projectId)
    : context.caller !== undefined
      ? Effect.succeed(context.caller.projectId)
      : Effect.fail(callerTargetRequired("projectId"));

const resolveThreadId = (context: Caller, threadId: ThreadId | undefined) =>
  threadId !== undefined
    ? Effect.succeed(threadId)
    : context.caller !== undefined
      ? Effect.succeed(context.caller.id)
      : Effect.fail(callerTargetRequired("threadId"));

export const readThread = Effect.fn("mcp.readThread")(function* <
  K extends ProjectionRecordField = never,
>(threadId?: ThreadId, fields: ReadonlyArray<K> = [], filter?: ProjectionRecordFilter) {
  const context = yield* readCaller();
  const targetId = yield* resolveThreadId(context, threadId);
  const { shell, siblings } = yield* loadFencedShell(
    context.threads,
    // A caller is never its own sibling.
    siblingSeats(context.threads, targetId === context.caller?.id ? undefined : context.caller),
    targetId,
    unavailable,
  );
  if (shell === null) {
    return yield* targetNotFound(context.threads, context.scope, siblings, targetId);
  }
  const projection = yield* context.threads
    .getProjectThreadRecords({ projectId: shell.projectId, threadId: targetId }, fields, {
      turnItemTypes: ["user_input_request"],
      ...filter,
    })
    .pipe(
      Effect.mapError((error) =>
        error._tag === "ThreadManagementThreadNotFoundError"
          ? new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The thread was not found.",
            })
          : unavailable(),
      ),
    );
  return { ...context, projection, siblings };
});

export const newCommandId = Effect.fn("mcp.newCommandId")(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return CommandId.make(`mcp:${yield* random.uuidV4()}`);
});
