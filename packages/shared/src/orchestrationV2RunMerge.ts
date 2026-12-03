type RunRecordedFields = {
  readonly workspace?: unknown;
  readonly rolledBackAt?: unknown;
  readonly output?: unknown;
  readonly delegatedCompletion?: unknown;
  readonly restartCancelledBackgroundWork?: unknown;
  readonly explicitQueue?: unknown;
};

type LegacyRollbackRun = {
  readonly status: string;
  readonly rolledBackAt?: unknown;
  readonly completedAt: unknown;
};

// Historical rollback events stamped completedAt before the rollback timestamp had its own field.
export function normalizeLegacyRollback<T extends LegacyRollbackRun>(run: T): T {
  return run.status === "rolled_back" && run.rolledBackAt === undefined && run.completedAt !== null
    ? { ...run, rolledBackAt: run.completedAt }
    : run;
}

export function preserveRunRecordedFields<T extends RunRecordedFields>(
  current: NoInfer<T> | undefined,
  next: T,
): T {
  if (current === undefined) return next;
  return {
    ...next,
    ...(current.workspace === undefined ? {} : { workspace: current.workspace }),
    ...(current.rolledBackAt === undefined ? {} : { rolledBackAt: current.rolledBackAt }),
    // Only a submission sets the output; a lifecycle write carries it as it was when read.
    ...(current.output === undefined ? {} : { output: current.output }),
    ...(next.delegatedCompletion === undefined && current.delegatedCompletion !== undefined
      ? { delegatedCompletion: current.delegatedCompletion }
      : {}),
    ...(next.restartCancelledBackgroundWork === undefined &&
    current.restartCancelledBackgroundWork !== undefined
      ? { restartCancelledBackgroundWork: current.restartCancelledBackgroundWork }
      : {}),
    ...(next.explicitQueue === undefined && current.explicitQueue !== undefined
      ? { explicitQueue: current.explicitQueue }
      : {}),
  };
}
