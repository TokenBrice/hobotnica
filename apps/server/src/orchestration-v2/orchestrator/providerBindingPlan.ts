import {
  resolveProjectProviderInstanceEnabled,
  unconfiguredDefaultInstanceDriver,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
  type ProviderInstanceId,
  type ServerSettings,
} from "@hobotnica/contracts";

import type { ProviderSwitchPlanV2 } from "../ProviderSwitchService.ts";
import {
  isHandoffSourceRun,
  lastDeliveredRunForProviderThread,
  sessionsReleasedByFreshContext,
  uniqueSessions,
} from "./helpers.ts";

/**
 * Classifies a switch against the native thread's owner when selection commands already updated
 * the app thread ahead of the native conversation.
 */
export function providerSwitchPlanProjection<
  P extends Pick<OrchestrationV2ThreadProjection, "thread">,
>(
  projection: P,
  activeProviderThread: OrchestrationV2ProviderThread | undefined,
  options?: { readonly overrideActiveProviderThreadId?: boolean },
): P {
  if (activeProviderThread === undefined) return projection;
  return {
    ...projection,
    thread: {
      ...projection.thread,
      ...(options?.overrideActiveProviderThreadId === true
        ? { activeProviderThreadId: activeProviderThread.id }
        : {}),
      modelSelection: {
        ...projection.thread.modelSelection,
        instanceId: activeProviderThread.providerInstanceId,
      },
    },
  };
}

/** Whether a provider switch can resume the active native thread on the target instance. */
export function canResumeProviderAcrossInstances(input: {
  readonly freshContext: boolean;
  readonly activeProviderThread: OrchestrationV2ProviderThread | undefined;
  readonly switchPlan: ProviderSwitchPlanV2 | null;
  readonly instanceChanged: boolean;
}): boolean {
  return (
    !input.freshContext &&
    input.instanceChanged &&
    input.activeProviderThread !== undefined &&
    input.activeProviderThread.nativeThreadRef !== null &&
    input.switchPlan?.transition.type === "restart_and_resume"
  );
}

/** Provider sessions that a switch or fresh-context run should detach if idle. */
export function planReleasableSessions(input: {
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "providerSessions" | "providerThreads"
  >;
  readonly switchPlan: ProviderSwitchPlanV2 | null;
  readonly freshContext: boolean;
  readonly activeProviderThread: OrchestrationV2ProviderThread | undefined;
}): ReadonlyArray<OrchestrationV2ProviderSession> {
  return uniqueSessions([
    ...input.projection.providerSessions.filter(
      (session) =>
        input.switchPlan?.releaseProviderSessionIds.includes(session.id) &&
        session.status !== "stopped" &&
        session.status !== "error",
    ),
    ...(input.freshContext
      ? sessionsReleasedByFreshContext(input.projection, input.activeProviderThread)
      : []),
  ]);
}

/** Runs not yet delivered to the target provider thread that need a switch handoff summary. */
export function planProviderSwitchHandoff(input: {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">;
  readonly targetProviderThread: OrchestrationV2ProviderThread | undefined;
  readonly deliveryProviderThread?: OrchestrationV2ProviderThread;
  readonly targetProviderInstanceId?: ProviderInstanceId;
  readonly contextBoundary: number;
  readonly skipHandoff: boolean;
}): {
  readonly latestHandoffRun: OrchestrationV2Run | undefined;
  readonly targetLastCompletedRun: OrchestrationV2Run | undefined;
  readonly coveredRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly needsFullContext: boolean;
} {
  const latestHandoffRun = input.projection.runs.findLast(isHandoffSourceRun);
  const targetLastCompletedRun =
    input.targetProviderThread === undefined
      ? undefined
      : lastDeliveredRunForProviderThread(input.projection, input.targetProviderThread.id);
  const coveredRuns =
    input.skipHandoff ||
    latestHandoffRun === undefined ||
    (input.targetProviderInstanceId !== undefined &&
      latestHandoffRun.providerInstanceId === input.targetProviderInstanceId)
      ? []
      : input.projection.runs.filter(
          (run) =>
            isHandoffSourceRun(run) &&
            run.ordinal >= input.contextBoundary &&
            run.ordinal > (targetLastCompletedRun?.ordinal ?? 0) &&
            run.ordinal <= latestHandoffRun.ordinal,
        );
  const effectiveThread = input.deliveryProviderThread ?? input.targetProviderThread;
  const needsFullContext =
    effectiveThread === undefined || effectiveThread.nativeThreadRef === null;
  return { latestHandoffRun, targetLastCompletedRun, coveredRuns, needsFullContext };
}

/**
 * Whether a queued run's provider instance is explicitly disabled for its project or machine.
 * Unconfigured non-default custom instances return false so they surface as unavailable rather
 * than holding the queue silently.
 */
export function isQueuedInstanceDisabledForProject(
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId,
  instanceId: ProviderInstanceId,
): boolean {
  const configuredOrDefault =
    settings.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]?.enabled !==
      undefined ||
    Object.hasOwn(settings.providerInstances, instanceId) ||
    unconfiguredDefaultInstanceDriver(instanceId) !== undefined;
  return (
    configuredOrDefault && !resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)
  );
}
