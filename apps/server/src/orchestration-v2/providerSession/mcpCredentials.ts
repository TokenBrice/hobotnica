import type { PullRequestService } from "../../pullRequest/PullRequestService.ts";
import * as KeyedLock from "../../lib/KeyedLock.ts";
import { resolveProjectSettings } from "@hobotnica/shared/projectSettings";
import {
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type ProviderInstanceId,
  type ThreadId,
  type OrchestrationV2WorkspaceAccess,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as ProjectService from "../../project/ProjectService.ts";
import type * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import type * as ServerSettings from "../../serverSettings.ts";
import type * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import type * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import type * as ProjectionStore from "../ProjectionStore.ts";
import type { ProviderSessionManagerV2LayerOptions } from "./sessionTypes.ts";

/** Matches planDelegatedCompletionDelivery: true while a delegated task's result still wakes the thread. */
export const delegatedTaskWillWake = (records: {
  readonly thread: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt">;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "delegatedCompletion">>;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "origin" | "status" | "runId" | "completionDelivery">
  >;
}): boolean =>
  records.thread.archivedAt === null &&
  records.thread.deletedAt === null &&
  records.subagents.some((task) => {
    const run = records.runs.find((candidate) => candidate.id === task.runId);
    const delivery = task.completionDelivery?.state;
    return (
      task.origin === "app_owned" &&
      isOrchestrationV2WorkActive(task.status) &&
      run !== undefined &&
      (run.delegatedCompletion?.disposition ?? "open") === "open" &&
      delivery !== "acknowledged" &&
      delivery !== "delivered" &&
      delivery !== "disposed"
    );
  });

export interface PreparedMcpCredential {
  readonly mcpCredentialId: string | undefined;
  readonly issued: boolean;
}

export const makeMcpCredentials = Effect.fnUntraced(function* ({
  options,
  registry,
  mcpSessionRegistry,
  mcpSessions,
  serverSettings,
  projectService,
  projectionStore,
  pullRequests,
}: {
  readonly options: ProviderSessionManagerV2LayerOptions;
  readonly registry: ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"];
  readonly mcpSessionRegistry: McpSessionRegistry.McpSessionRegistry["Service"];
  readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly serverSettings: Option.Option<ServerSettings.ServerSettingsService["Service"]>;
  readonly projectService: Option.Option<ProjectService.ProjectService["Service"]>;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly pullRequests: Option.Option<PullRequestService["Service"]>;
}) {
  const agentBrowserAccess = Effect.fn("ProviderSessionManagerV2.agentBrowserAccess")(function* (
    threadId: ThreadId,
  ) {
    if (Option.isNone(serverSettings)) return true;
    return yield* Effect.gen(function* () {
      const settings = yield* serverSettings.value.getSettings;
      const thread = yield* projectionStore.getThread(threadId);
      const browserOverridden = Object.values(settings.projectSettingsOverrides).some(
        (entry) => entry.enableAgentBrowserAccess !== undefined,
      );
      if (browserOverridden) {
        const project = Option.isSome(projectService)
          ? yield* projectService.value.getById(thread.projectId)
          : Option.none();
        if (Option.isNone(project)) return false;
      }
      return resolveProjectSettings(settings, thread.projectId).settings.enableAgentBrowserAccess;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not resolve agent access; withholding browser tools.", {
          threadId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
  });

  /** ACP and OpenCode consume credentials during openSession; reserve them against revocation until publication. */
  const mcpCredentialReservations = new Map<string, number>();
  const mcpReservationKey = (threadId: ThreadId, mcpCredentialId: string) =>
    `${threadId}\0${mcpCredentialId}`;
  const reserveMcpCredential = (threadId: ThreadId, mcpCredentialId: string) => {
    const key = mcpReservationKey(threadId, mcpCredentialId);
    mcpCredentialReservations.set(key, (mcpCredentialReservations.get(key) ?? 0) + 1);
  };
  const dropMcpCredentialReservation = (threadId: ThreadId, mcpCredentialId: string) => {
    const key = mcpReservationKey(threadId, mcpCredentialId);
    const count = mcpCredentialReservations.get(key) ?? 0;
    if (count <= 1) {
      mcpCredentialReservations.delete(key);
    } else {
      mcpCredentialReservations.set(key, count - 1);
    }
  };
  const isMcpCredentialReserved = (threadId: ThreadId, mcpCredentialId: string) =>
    (mcpCredentialReservations.get(mcpReservationKey(threadId, mcpCredentialId)) ?? 0) > 0;
  const mcpPrepareLock = yield* KeyedLock.make<ThreadId>();
  /** Serialize prepares per thread so concurrent rotations cannot revoke each other's credentials. */
  const prepareMcpSession = (
    threadId: ThreadId,
    providerInstanceId: ProviderInstanceId,
    workspaceAccess: OrchestrationV2WorkspaceAccess | undefined,
  ): Effect.Effect<PreparedMcpCredential> =>
    options.configureMcp === false
      ? mcpSessions
          .clear(threadId)
          .pipe(Effect.as<PreparedMcpCredential>({ mcpCredentialId: undefined, issued: false }))
      : mcpPrepareLock.withLock(
          threadId,
          Effect.gen(function* () {
            // Live providers build MCP clients once; reuse credentials across workspace handoffs.
            const browserToolsAvailable = yield* agentBrowserAccess(threadId);
            const capabilities = new Set<import("../../mcp/McpInvocationContext.ts").McpCapability>(
              ["orchestration", "worktree", "pull-requests", "issues"],
            );
            if (browserToolsAvailable) capabilities.add("preview");
            const backgroundWait = yield* registry.get(providerInstanceId).pipe(
              Effect.flatMap((adapter) => adapter.getCapabilities()),
              Effect.map((adapter) => adapter.tools.supportsBackgroundWait === true),
              Effect.option,
            );
            if (Option.getOrElse(backgroundWait, () => false)) {
              capabilities.add("background-wait");
            }
            const thread = yield* projectionStore.getThread(threadId).pipe(Effect.option);
            // A failed projection read must never grant top-level tools.
            const subagent = Option.isNone(thread) || isDelegatedAppThread(thread.value);
            const forge =
              Option.isSome(pullRequests) && Option.isSome(thread)
                ? yield* pullRequests.value.servesProject(thread.value.projectId)
                : undefined;
            const existing = yield* mcpSessions.read(threadId);
            if (existing !== undefined) {
              // Reserve before async validation so release cannot revoke between validation and reservation.
              reserveMcpCredential(threadId, existing.providerSessionId);
              const rawToken = existing.authorizationHeader.replace(/^Bearer\s+/, "");
              // Interrupted resolution must release the reservation before the caller learns of it.
              const resolved = yield* mcpSessionRegistry
                .resolve(rawToken)
                .pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() =>
                      dropMcpCredentialReservation(threadId, existing.providerSessionId),
                    ),
                  ),
                );
              if (
                resolved !== undefined &&
                resolved.thread.threadId === threadId &&
                resolved.thread.providerInstanceId === providerInstanceId &&
                resolved.workspaceAccess === workspaceAccess &&
                resolved.capabilities.has("preview") === browserToolsAvailable &&
                // A failed capability read cannot tell that the live credential is wrong.
                (Option.isNone(backgroundWait) ||
                  resolved.capabilities.has("background-wait") === backgroundWait.value) &&
                (resolved.thread.subagent === true) === subagent
              ) {
                if (forge !== undefined && forge !== existing.forge) {
                  yield* mcpSessions
                    .set({ ...existing, forge })
                    .pipe(
                      Effect.onError(() =>
                        Effect.sync(() =>
                          dropMcpCredentialReservation(threadId, existing.providerSessionId),
                        ),
                      ),
                    );
                }
                return { mcpCredentialId: existing.providerSessionId, issued: false };
              }
              dropMcpCredentialReservation(threadId, existing.providerSessionId);
            }
            yield* mcpSessionRegistry.revokeThread(threadId);
            const credential = yield* mcpSessionRegistry.issue({
              threadId,
              providerInstanceId,
              browserToolsAvailable,
              capabilities,
              subagent,
              ...(workspaceAccess === undefined ? {} : { workspaceAccess }),
            });
            yield* mcpSessions.set({
              ...credential.config,
              ...(forge === undefined ? {} : { forge }),
              hasPendingWake: projectionStore
                .getThreadRecords(threadId, ["runs", "subagents"])
                .pipe(
                  Effect.map(delegatedTaskWillWake),
                  Effect.orElseSucceed(() => false),
                ),
            });
            reserveMcpCredential(threadId, credential.config.providerSessionId);
            return { mcpCredentialId: credential.config.providerSessionId, issued: true };
          }),
        );
  const clearMcpSession = (threadId: ThreadId, mcpCredentialId?: string) =>
    mcpCredentialId === undefined
      ? mcpSessionRegistry
          .revokeThread(threadId)
          .pipe(Effect.tap(() => mcpSessions.clear(threadId)))
      : mcpSessionRegistry.revokeProviderSession(mcpCredentialId).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              if ((yield* mcpSessions.read(threadId))?.providerSessionId === mcpCredentialId) {
                yield* mcpSessions.clear(threadId);
              }
            }),
          ),
        );

  return {
    prepareMcpSession,
    clearMcpSession,
    dropMcpCredentialReservation,
    isMcpCredentialReserved,
  };
});
