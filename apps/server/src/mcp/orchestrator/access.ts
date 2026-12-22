import {
  CommandId,
  MessageId,
  type NodeId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  type ProjectId,
  type ThreadId,
} from "@hobotnica/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type * as ProjectService from "../../project/ProjectService.ts";
import {
  clientModeCeiling,
  type McpInvocationScope,
  requireThreadScope,
} from "../McpInvocationContext.ts";
import {
  callerNotActive,
  callerOwnsRun,
  callerTargetRequired,
  delegatedThreadReadCandidates,
  hasOrchestrationCapability,
  isLiveCallerShell,
  threadNotFound,
} from "../threadAccess.ts";

// Return recoverable handles before common MCP client timeouts expire.
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MAX_WAIT_TIMEOUT_MS = 45_000;

// Claude Code saves MCP results over ~25k tokens to a file instead of showing them. Bytes, not
// chars: CJK text runs near one token per char, which a char budget lets through at 30k tokens.
export const THREAD_READ_RESULT_MAX_BYTES = 30_000;
export const THREAD_READ_WAVE_LEDGER_LIMIT = 10;
export const THREAD_READ_WAVE_LEDGER_MAX_BYTES = 4_000;

export const isThreadManagementError = Schema.is(ThreadManagementService.ThreadManagementError);

export function failure(
  code: OrchestratorMcpFailure["code"],
  message: string,
): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

export function threadManagementFailure(error: unknown): OrchestratorMcpFailure {
  if (!isThreadManagementError(error)) return failure("orchestration_error", errorMessage(error));
  const failed = (code: OrchestratorMcpFailure["code"], message: string) =>
    new OrchestratorMcpFailure({
      code,
      message,
      causeTag: error._tag,
      retryable:
        error._tag === "ThreadManagementProjectionLoadError" ||
        error._tag === "ThreadManagementProjectThreadsListError",
    });
  switch (error._tag) {
    case "ThreadManagementThreadNotFoundError":
      return failed("thread_not_found", error.message);
    case "ThreadManagementRunNotFoundError":
      return failed("run_not_found", error.message);
    case "ThreadManagementThreadArchivedError":
    case "ThreadManagementWorktreeRestoreError":
      return failed("thread_not_sendable", error.message);
    case "ThreadManagementNoSteerableRunError":
      return failed(
        "thread_not_sendable",
        `${error.message} Send with mode: "auto" or "queue" to start a new turn there.`,
      );
    case "ThreadManagementRunOutputRejectedError":
      return failed("invalid_request", error.message);
    case "ThreadManagementThreadNotInterruptibleError":
      return failed("thread_not_interruptible", error.message);
    case "ThreadManagementProjectionLoadError":
    case "ThreadManagementProjectThreadsListError":
    case "ThreadManagementDurableRunProjectionError":
      return failed("orchestration_error", error.message);
    case "ThreadManagementProviderInstanceDisabledError":
      return failed("invalid_request", error.message);
  }
}

export const mapThreadManagementFailure = Effect.mapError(threadManagementFailure);

// Without a reason, a Stop reads as the user's (see RunExecutionService.USER_STOP_REASON).
export function agentStopReason(reason: string | undefined): string {
  return reason === undefined ? "Stopped by an agent" : `Stopped by an agent: ${reason}`;
}

export function errorMessage(error: unknown, readObjectMessage = false): string {
  if (error instanceof Error) return error.message;
  if (readObjectMessage && typeof error === "object" && error !== null && "message" in error) {
    return String(error.message);
  }
  return String(error);
}

export function stablePart(value: string): string {
  return encodeURIComponent(value);
}

export function stableCommandId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
  readonly index?: number;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
      ...(input.index === undefined ? [] : [String(input.index)]),
    ].join(":"),
  );
}

export function stableOperationMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
    ].join(":"),
  );
}

type LineageThread = Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "forkedFrom">;
type SiblingSeatCheck = (
  target: Pick<LineageThread, "id" | "lineage">,
) => Effect.Effect<boolean, OrchestratorMcpFailure>;

export const makeAccess = ({
  random,
  threadManagement,
  projects,
}: {
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  readonly projects: ProjectService.ProjectService["Service"];
}) => {
  const requireProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read project ${projectId}: ${error.message}`),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(failure("invalid_request", `Project ${projectId} was not found.`)),
          onSome: Effect.succeed,
        }),
      ),
    );

  const requireCapability = (scope: McpInvocationScope) =>
    hasOrchestrationCapability(scope)
      ? Effect.void
      : Effect.fail(
          failure(
            "capability_denied",
            "This MCP credential does not grant orchestration capabilities.",
          ),
        );

  const loadThreadRecords = <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    threadManagement
      .getThreadRecords(threadId, fields, filter)
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to read thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );

  // Runs on every MCP call, and long threads hold thousands of records; callers need only active runs.
  const loadCallerRecords = <K extends "runs">(threadId: ThreadId, fields: ReadonlyArray<K>) =>
    loadThreadRecords(threadId, fields, {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    });

  // A dispatcher thread holds thousands of tasks, each with its full prompt; read only the ones named.
  const loadTasks = (threadId: ThreadId, taskIds: ReadonlyArray<NodeId>) =>
    threadManagement.getThreadRecords(threadId, ["subagents"], { subagentIds: taskIds }).pipe(
      Effect.map(({ subagents }) => subagents),
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read thread ${threadId}: ${errorMessage(error)}`),
      ),
    );

  const loadCaller = Effect.fn("OrchestratorMcpService.loadCaller")(function* <K extends "runs">(
    scope: McpInvocationScope,
    fields: ReadonlyArray<K>,
  ) {
    yield* requireCapability(scope);
    if (scope.thread === undefined) {
      return {
        parent: undefined,
        limits: clientModeCeiling(scope.client),
      } as const;
    }
    const parent = yield* loadCallerRecords(scope.thread.threadId, fields);
    return {
      parent,
      limits: {
        runtimeMode: parent.thread.runtimeMode,
        interactionMode: parent.thread.interactionMode,
      },
    } as const;
  });

  const loadThreadCaller = Effect.fn("OrchestratorMcpService.loadThreadCaller")(function* (
    scope: McpInvocationScope,
    operation: string,
  ) {
    yield* requireCapability(scope);
    const threadScope = yield* requireThreadScope(scope, operation);
    const parent = yield* loadCallerRecords(threadScope.thread.threadId, ["runs"]);
    return { scope: threadScope, parent } as const;
  });

  const resolveProjectTarget = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined,
    projectId: ProjectId | undefined,
    missingMessage?: string,
  ) =>
    projectId !== undefined
      ? Effect.succeed(projectId)
      : parent !== undefined
        ? Effect.succeed(parent.thread.projectId)
        : Effect.fail(callerTargetRequired("projectId", missingMessage));

  const getWave = (threadId: ThreadId, key: string | { readonly clientRequestId: string }) =>
    threadManagement.getWave(threadId, key).pipe(Effect.mapError(threadManagementFailure));

  /**
   * Security boundary (SECURITY.md, "Delegated wave controls"): a wave seat cannot reach its
   * sibling seats. Both sides are followed up their lineage, so a seat's own helpers stay bound by
   * the rule and a sibling's forks and delegates stay covered by it.
   */
  const siblingSeatCheck = Effect.fn("OrchestratorMcpService.siblingSeatCheck")(function* (
    caller: LineageThread | undefined,
  ) {
    const siblings = new Set<ThreadId>();
    const parents = new Map<ThreadId, ThreadId | null>();
    const loadShell = (threadId: ThreadId) =>
      threadManagement.getThreadShell(threadId).pipe(Effect.mapError(threadManagementFailure));
    let next: LineageThread | null | undefined = caller;
    while (next != null && !parents.has(next.id)) {
      const current: LineageThread = next;
      const { id, lineage, forkedFrom } = current;
      const parentId = lineage.parentThreadId;
      parents.set(id, parentId);
      if (parentId === null) break;
      if (lineage.relationshipToParent === "subagent" && forkedFrom?.type === "node") {
        const task = (yield* loadTasks(parentId, [forkedFrom.nodeId])).find(
          (candidate) => candidate.id === forkedFrom.nodeId,
        );
        const wave = task?.waveId === undefined ? undefined : yield* getWave(parentId, task.waveId);
        for (const { thread_id: seat } of wave?.members ?? []) {
          if (seat !== null && seat !== id) siblings.add(seat);
        }
      }
      next = yield* loadShell(parentId);
    }
    return Effect.fnUntraced(function* (target: Pick<LineageThread, "id" | "lineage">) {
      if (siblings.size === 0) return false;
      parents.set(target.id, target.lineage.parentThreadId);
      const seen = new Set<ThreadId>();
      let threadId: ThreadId | null = target.id;
      while (threadId !== null && !seen.has(threadId)) {
        if (siblings.has(threadId)) return true;
        seen.add(threadId);
        if (!parents.has(threadId)) {
          const shell: OrchestrationV2ThreadShell | null = yield* loadShell(threadId);
          parents.set(threadId, shell?.lineage.parentThreadId ?? null);
        }
        threadId = parents.get(threadId) ?? null;
      }
      return false;
    });
  });

  /** A refused sibling reads as a thread that does not exist, near-miss suggestions included. */
  const targetNotFound = (
    scope: McpInvocationScope,
    isSibling: SiblingSeatCheck,
    threadId: ThreadId,
    message: string,
  ) =>
    threadNotFound(
      {
        getThreadShell: (candidate) =>
          threadManagement.getThreadShell(candidate).pipe(
            Effect.flatMap((shell) =>
              shell === null
                ? Effect.succeed(null)
                : isSibling(shell).pipe(Effect.map((sibling) => (sibling ? null : shell))),
            ),
            Effect.orElseSucceed(() => null),
          ),
      },
      scope,
      threadId,
      message,
    );

  const loadTargetThread = Effect.fn("OrchestratorMcpService.loadTargetThread")(function* (
    scope: McpInvocationScope,
    caller: LineageThread | undefined,
    threadId: ThreadId,
  ) {
    const isSibling = yield* siblingSeatCheck(caller);
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (shell === null || shell.deletedAt !== null || (yield* isSibling(shell))) {
      return yield* targetNotFound(scope, isSibling, threadId, `Thread ${threadId} was not found.`);
    }
    // Keeps legacy import and project validation; callers read only the thread row.
    return yield* threadManagement
      .getProjectThreadRecords({ projectId: shell.projectId, threadId }, [])
      .pipe(Effect.mapError(threadManagementFailure));
  });

  const loadScopedThread = Effect.fn("OrchestratorMcpService.loadScopedThread")(function* <
    K extends "runs",
  >(scope: McpInvocationScope, threadId: ThreadId, callerFields: ReadonlyArray<K>) {
    const caller = yield* loadCaller(scope, callerFields);
    // Only the thread row: the caller's own record holds just its active runs.
    const target: Pick<OrchestrationV2ThreadProjection, "thread"> =
      caller.parent !== undefined && threadId === caller.parent.thread.id
        ? caller.parent
        : yield* loadTargetThread(scope, caller.parent?.thread, threadId);
    return { ...caller, target } as const;
  });

  /** Cross-thread writes require a live caller run; stale session credentials cannot authorize them. */
  const assertLiveCallerForOtherThread = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    target: Pick<OrchestrationV2ThreadProjection, "thread">,
  ) =>
    parent === undefined || target.thread.id === parent.thread.id
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCaller = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  ) => {
    const providerInstanceId = scope.thread?.providerInstanceId;
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    if (parent.thread.archivedAt === null && activeRun === undefined) {
      // Decide from this one fresh snapshot: a run may have started since `parent` was read.
      return threadManagement.getThreadShell(parent.thread.id).pipe(
        Effect.mapError(threadManagementFailure),
        Effect.flatMap((shell) =>
          isLiveCallerShell(shell, providerInstanceId)
            ? Effect.void
            : Effect.fail(callerNotActive()),
        ),
      );
    }
    return activeRun !== undefined &&
      callerOwnsRun(parent.thread.archivedAt, activeRun.providerInstanceId, providerInstanceId)
      ? Effect.void
      : Effect.fail(callerNotActive());
  };

  // A background subagent keeps calling tools after the run that started it settles. Its
  // delegations join that latest run, whose completion cohort wakes the thread once they finish.
  const backgroundSubagentRun = Effect.fn("OrchestratorMcpService.backgroundSubagentRun")(
    function* (scope: McpInvocationScope, threadId: ThreadId) {
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      if (
        shell?.activeRunId !== null ||
        shell.latestRunId === null ||
        !isLiveCallerShell(shell, scope.thread?.providerInstanceId)
      ) {
        return undefined;
      }
      const { runs } = yield* loadThreadRecords(threadId, ["runs"], {
        runIds: [shell.latestRunId],
      });
      return runs[0];
    },
  );

  const loadReadableThread = Effect.fn("OrchestratorMcpService.loadReadableThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    runLimit: number,
  ) {
    const { parent } = yield* loadCaller(scope, []);
    let shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (shell === null) {
      for (const candidate of delegatedThreadReadCandidates(threadId, scope.environmentId)) {
        shell = yield* threadManagement
          .getThreadShell(candidate)
          .pipe(Effect.mapError(threadManagementFailure));
        if (shell !== null) break;
      }
    }
    const isSibling = yield* siblingSeatCheck(parent?.thread);
    if (shell !== null && (yield* isSibling(shell))) shell = null;
    if (shell?.deletedAt != null) {
      return yield* failure("thread_not_found", `Thread ${threadId} is no longer available.`);
    }
    if (shell === null) {
      return yield* targetNotFound(
        scope,
        isSibling,
        threadId,
        `Thread ${threadId} is no longer available.`,
      );
    }
    const input = { projectId: shell.projectId, threadId: shell.id };
    // Acknowledging a caller's child-task result matches it against every run and transfer.
    if (
      parent !== undefined &&
      shell.lineage.parentThreadId === parent.thread.id &&
      shell.lineage.relationshipToParent === "subagent"
    ) {
      const target = yield* threadManagement
        .getProjectThreadRecords(
          input,
          [
            "runs",
            "providerTurns",
            "runtimeRequests",
            "contextTransfers",
            "runLedger",
            "waveRunLedgers",
          ],
          { waveLedgerLimit: THREAD_READ_WAVE_LEDGER_LIMIT },
        )
        .pipe(Effect.mapError(threadManagementFailure));
      return { parent, target, shell, threadId: shell.id, runCount: target.runs.length } as const;
    }
    // Long threads hold thousands of runs; the read shows only the recent and active ones.
    const [records, runCount] = yield* Effect.all([
      threadManagement.getProjectThreadRecords(
        input,
        ["runs", "runtimeRequests", "runLedger", "waveRunLedgers"],
        {
          latestRunLimit: runLimit,
          waveLedgerLimit: THREAD_READ_WAVE_LEDGER_LIMIT,
          runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
          runtimeRequestStatuses: ["pending"],
        },
      ),
      threadManagement.getRunCount(shell.id),
    ]).pipe(Effect.mapError(threadManagementFailure));
    const { providerTurns } = yield* threadManagement
      .getProjectThreadRecords(input, ["providerTurns"], {
        providerTurnAttemptIds: records.runs.flatMap((run) => run.activeAttemptId ?? []),
      })
      .pipe(Effect.mapError(threadManagementFailure));
    const target = { ...records, providerTurns, contextTransfers: [] };
    return { parent, target, shell, threadId: shell.id, runCount } as const;
  });

  const requestKey = (clientRequestId: string | undefined): Effect.Effect<string> =>
    clientRequestId === undefined ? random.uuidV4() : Effect.succeed(clientRequestId);

  const findWave = (threadId: ThreadId, selector: string) =>
    getWave(threadId, selector).pipe(
      Effect.filterOrElse(
        (found): found is NonNullable<typeof found> => found !== undefined,
        () => getWave(threadId, { clientRequestId: selector }),
      ),
    );

  const waveNotFound = (waveId: string) =>
    failure("task_not_found", `No accessible wave with id or clientRequestId ${waveId}.`);

  return {
    assertLiveCallerForOtherThread,
    backgroundSubagentRun,
    findWave,
    getWave,
    loadCaller,
    loadCallerRecords,
    loadReadableThread,
    loadScopedThread,
    loadTasks,
    loadThreadCaller,
    loadThreadRecords,
    requestKey,
    requireCapability,
    requireProject,
    resolveProjectTarget,
    siblingSeatCheck,
    targetNotFound,
    waveNotFound,
  };
};
