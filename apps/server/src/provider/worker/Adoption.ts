import { CommandId, ThreadId } from "@hobotnica/contracts";
import type * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import type * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import type * as RunExecution from "../../orchestration-v2/RunExecutionService.ts";
import type { AdoptedWorkerThread } from "./AdoptedWork.ts";
import * as Client from "./Client.ts";
import type { WorkerRegistry } from "./Registry.ts";
import { fromWire, WorkerMcpConfig, WorkerStartedAttempt } from "./RuntimeWire.ts";

const decodeDescription = Schema.decodeUnknownEffect(
  Schema.Struct({
    providerSession: Schema.Unknown,
    mcp: Schema.Array(WorkerMcpConfig),
    started: Schema.Array(WorkerStartedAttempt),
  }),
);
const activeStatus = (status: string) =>
  status === "running" || status === "starting" || status === "waiting";

export const adoptWorkers = Effect.fn("ProviderWorker.adopt")(function* (input: {
  readonly registry: WorkerRegistry["Service"];
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly sessions: ProviderSessionManager.ProviderSessionManagerV2["Service"];
  readonly runs: RunExecution.RunExecutionServiceV2["Service"];
  readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly mcpRegistry: McpSessionRegistry.McpSessionRegistry["Service"];
}) {
  const adopted = new Map<ThreadId, AdoptedWorkerThread>();
  const ready: Array<Deferred.Deferred<void>> = [];
  yield* input.registry.fenceLeftovers((record, secret) =>
    Effect.gen(function* () {
      const conn = yield* Client.connect(record, secret);
      const description = yield* decodeDescription(conn.attached.description);
      const runtime = (yield* Client.runtime(
        conn,
        fromWire(description.providerSession),
        input.registry,
        record,
        input.mcpSessions,
      )).runtime;
      const worker = Client.getWorkerSession(runtime);
      if (worker === undefined) return false;
      const candidates: Array<{
        readonly started: (typeof description.started)[number];
        readonly projection: ProjectionStore.ProjectionRuntimeRecoveryState;
        readonly run: RunExecution.RunExecutionServiceV2StartRootRunInput["run"];
        readonly attempt: RunExecution.RunExecutionServiceV2StartRootRunInput["attempt"];
        readonly rootNode: RunExecution.RunExecutionServiceV2StartRootRunInput["rootNode"];
        readonly providerThread: RunExecution.RunExecutionServiceV2StartRootRunInput["providerThread"];
        readonly checkpointScope: RunExecution.RunExecutionServiceV2StartRootRunInput["checkpointScope"];
      }> = [];
      for (const started of description.started) {
        const projection = yield* input.projections.getRuntimeRecoveryProjection(started.threadId);
        const run = projection.runs.find(
          (run) =>
            run.id === started.runId &&
            run.activeAttemptId === started.attemptId &&
            activeStatus(run.status),
        );
        if (run === undefined) continue;
        const attempt = projection.attempts.find((value) => value.id === started.attemptId);
        const rootNode = projection.nodes.find((value) => value.id === run.rootNodeId);
        const providerThread = projection.providerThreads.find(
          (value) =>
            value.id === run.providerThreadId &&
            value.providerSessionId === runtime.providerSessionId,
        );
        if (attempt === undefined || rootNode === undefined || providerThread === undefined) {
          yield* Effect.logWarning("Worker adoption could not match an active turn", {
            runId: run.id,
            attempt: attempt !== undefined,
            rootNode: rootNode !== undefined,
            providerThread: providerThread !== undefined,
          });
          return false;
        }
        const checkpointScope = (yield* input.projections.getThreadRecords(started.threadId, [
          "checkpointScopes",
        ])).checkpointScopes.find((scope) => scope.id === rootNode.checkpointScopeId);
        if (checkpointScope === undefined) {
          yield* Effect.logWarning("Worker adoption could not match a checkpoint scope", {
            runId: run.id,
          });
          return false;
        }
        candidates.push({
          started,
          projection,
          run,
          attempt,
          rootNode,
          providerThread,
          checkpointScope,
        });
      }
      if (candidates.length === 0) {
        yield* Effect.logWarning("Worker has no matching active run", {
          started: description.started.length,
        });
        return false;
      }
      const restore = Effect.gen(function* () {
        for (const candidate of candidates) {
          const { started, projection, run, attempt, rootNode, providerThread, checkpointScope } =
            candidate;
          const config = description.mcp.find((entry) => entry.threadId === started.threadId);
          if (config !== undefined) {
            const scoped = yield* input.mcpRegistry.resolve(
              config.authorizationHeader.slice("Bearer ".length),
            );
            if (
              scoped?.thread.threadId === started.threadId &&
              scoped.thread.providerInstanceId === runtime.instanceId &&
              scoped.thread.providerSessionId === config.providerSessionId &&
              scoped.thread.workerRunId === run.id
            ) {
              yield* input.mcpSessions.set({
                ...config,
                capabilities: new Set(config.capabilities),
              });
            }
          }
          const session = yield* input.sessions.open({
            threadId: started.threadId,
            providerSessionId: runtime.providerSessionId,
            modelSelection: run.modelSelection,
            runtimePolicy: started.runtimePolicy,
            adoptedRuntime: runtime,
            adoptedTurn: { providerThreadId: providerThread.id, runOrdinal: run.ordinal },
          });
          yield* input.runs.startRootRun({
            commandId: CommandId.make(`command:adopt-worker:${run.id}`),
            appThread: projection.thread,
            providerSessionId: runtime.providerSessionId,
            session,
            run,
            rootNode,
            checkpointScope,
            providerThread,
            attempt,
            attemptId: attempt.id,
            providerTurnOrdinal: started.providerTurnOrdinal,
            loadRun: () => input.projections.getRun(run.threadId, run.id),
            adoptedProviderTurn:
              projection.providerTurns.find(
                (turn) =>
                  turn.runAttemptId === attempt.id && turn.providerThreadId === providerThread.id,
              ) ?? null,
            relatedThreadIds: projection.subagents.flatMap((value) =>
              value.childThreadId === null ? [] : [value.childThreadId],
            ),
            relatedProviderThreadIds: projection.subagents.flatMap((value) =>
              value.providerThreadId === null ? [] : [value.providerThreadId],
            ),
            loadUnsettledWork: (threadId, nodeIds) =>
              input.projections.getThreadRecords(threadId, ["subagents", "nodes", "turnItems"], {
                nodeIds,
                subagentIds: nodeIds,
                turnItemStatuses: ["pending", "running", "waiting"],
              }),
            modelSelection: run.modelSelection,
            runtimePolicy: started.runtimePolicy,
            message: {
              messageId: run.userMessageId,
              text: "",
              attachments: [],
              createdBy: "user",
              creationSource: "server",
            },
          });
        }
      });
      yield* restore.pipe(
        Effect.onError(() => input.sessions.close(runtime.providerSessionId).pipe(Effect.ignore)),
      );
      for (const candidate of candidates) {
        const threadId = candidate.started.threadId;
        const startedRunIds = new Set(adopted.get(threadId)?.startedRunIds);
        startedRunIds.add(candidate.run.id);
        adopted.set(threadId, {
          providerSessionId: runtime.providerSessionId,
          startedRunIds,
          writtenResponses: new Set(conn.attached.writtenResponses),
        });
      }
      ready.push(worker.replayReady);
      return true;
    }).pipe(
      Effect.provideService(Client.WorkerRandom, input.registry.random),
      Effect.tapError((error) => Effect.logWarning("Worker adoption failed", { kind: error._tag })),
      Effect.orElseSucceed(() => false),
    ),
  );
  return {
    adopted,
    replay: Effect.forEach(ready, (latch) => Deferred.succeed(latch, undefined), { discard: true }),
  };
});
