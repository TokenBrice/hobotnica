import type {
  WireEnvironmentOrchestrationShellQuery,
  WireEnvironmentOrchestrationThreadHistoryQuery,
  WireOrchestrationV2SubscribeShellInput,
  WireOrchestrationV2SubscribeThreadInput,
} from "@hobotnica/contracts/cockpitWireTypes";

// Require every capability here so budget measurements follow the shipped requests.
// Cursors, requested ranges and known shell identities depend on the caller's state.
export const CLIENT_BOUNDED_OPT_INS = {
  compactTurnItems: "1",
  dedupeBodies: "1",
  compactIds: "1",
  deferWork: "1",
} as const;
export const CLIENT_WORK_OPT_INS = { compactIds: "1" } as const;
export const CLIENT_HISTORY_OPT_INS = { ...CLIENT_WORK_OPT_INS, deferWork: "1" } satisfies Required<
  Omit<WireEnvironmentOrchestrationThreadHistoryQuery, "cursor" | "throughEntryId" | "view">
>;
export const CLIENT_SHELL_OPT_INS = {
  omitIdleSubagents: "1",
  omitOlderSettled: "1",
} satisfies Required<Omit<WireEnvironmentOrchestrationShellQuery, "resumeFrom">>;
export const CLIENT_THREAD_SUBSCRIPTION = {
  requestCompletionMarker: true,
  acceptBoundedSnapshot: true,
  acceptDeferredWork: true,
  acceptCompactTurnItems: true,
  acceptCompactIds: true,
  acceptDedupedBodies: true,
  acceptRunLedgerUpdates: true,
} satisfies Required<Omit<WireOrchestrationV2SubscribeThreadInput, "threadId" | "afterSequence">>;
export type ShellResumeField = "afterSequence" | "httpSnapshotFallback" | "knownProjectIdentities";
export const CLIENT_SHELL_SUBSCRIPTION = {
  requestCompletionMarker: true,
  omitIdleSubagents: true,
  omitOlderSettled: true,
} satisfies Required<Omit<WireOrchestrationV2SubscribeShellInput, ShellResumeField>>;
