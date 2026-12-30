import {
  isProviderWorkspaceSnapshotCurrent,
  isProviderWorkspaceSnapshotPending,
  type ServerProvider,
  type ServerProviderWorkspaceSnapshot,
} from "@hobotnica/contracts";
import type { ProviderWorkspaceSnapshot } from "@hobotnica/provider-core/server/driver";

export const MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER = 16;

export function workspaceSnapshotReady(
  snapshot: ServerProviderWorkspaceSnapshot | undefined,
  nowMs: number,
) {
  return (
    snapshot !== undefined &&
    !isProviderWorkspaceSnapshotPending(snapshot) &&
    isProviderWorkspaceSnapshotCurrent(snapshot, nowMs)
  );
}

export function dropProviderWorkspaceSnapshot(
  provider: ServerProvider,
  cwd: string,
): ServerProvider {
  return provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd)
    ? {
        ...provider,
        workspaceSnapshots: provider.workspaceSnapshots.filter((snapshot) => snapshot.cwd !== cwd),
      }
    : provider;
}

export function upsertProviderWorkspaceSnapshot(
  provider: ServerProvider,
  cwd: string,
  scopedSnapshot: ProviderWorkspaceSnapshot,
): ServerProvider {
  const previousSnapshot = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
  const optionDescriptors = scopedSnapshot.optionDescriptors ?? previousSnapshot?.optionDescriptors;
  const models = scopedSnapshot.workspaceModelsPending
    ? previousSnapshot?.models
    : scopedSnapshot.workspaceModels;
  const workspaceSnapshot = {
    cwd,
    checkedAt: scopedSnapshot.checkedAt,
    slashCommands: scopedSnapshot.slashCommandsPending
      ? (previousSnapshot?.slashCommands ?? scopedSnapshot.slashCommands)
      : scopedSnapshot.slashCommands,
    ...(scopedSnapshot.slashCommandsPending ? { slashCommandsPending: true } : {}),
    skills: scopedSnapshot.skills,
    ...(optionDescriptors === undefined ? {} : { optionDescriptors }),
    ...(models === undefined ? {} : { models }),
    ...(scopedSnapshot.workspaceModelsPending ? { modelsPending: true } : {}),
  } satisfies NonNullable<ServerProvider["workspaceSnapshots"]>[number];
  return {
    ...provider,
    workspaceSnapshots: [
      ...(provider.workspaceSnapshots ?? []).filter((snapshot) => snapshot.cwd !== cwd),
      workspaceSnapshot,
    ].slice(-MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER),
  };
}
