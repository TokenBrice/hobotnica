import type { ComposerDraft } from "../localPersistence.ts";
import { readSessionStorage } from "../chunkReloadGuard.ts";
import { CockpitRpcError } from "../../wire/rpcClient.ts";
import type { LaunchInput, PendingLaunch } from "./types.ts";

const PENDING_LAUNCH_KEY = "hobotnica.cockpit.v1.pendingLaunch";
export const NEW_THREAD_DRAFT_KEY = "__draft__";
export const EARLIER_LAUNCH_NOTICE = "An earlier launch of this draft already started.";

export function sameDraftAttachments(
  draft: ComposerDraft,
  sortedIds: ReadonlyArray<string>,
): boolean {
  return (
    draft.attachments.length === sortedIds.length &&
    draft.attachments
      .map(({ id }) => id)
      .toSorted()
      .every((id, index) => id === sortedIds[index])
  );
}

export function launchFingerprint(input: LaunchInput): string {
  const message = input.initialMessage;
  return JSON.stringify(
    [
      input.projectId,
      input.title,
      input.reuseExistingThread,
      message?.text,
      message?.attachments.map((attachment) => attachment.id).toSorted(),
      message?.suppressedRosterIds?.toSorted() ?? [],
      message?.context,
      input.modelSelection,
      input.workspaceStrategy,
      input.runtimeMode,
      input.interactionMode,
      ...(input.selectionSource === undefined ? [] : [input.selectionSource]),
    ],
    (_key, value: unknown) =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).toSorted(([left], [right]) =>
              left < right ? -1 : Number(left > right),
            ),
          )
        : value,
  );
}

export function readPendingLaunches(): Map<string, PendingLaunch> {
  const launches = new Map<string, PendingLaunch>();
  try {
    const raw = readSessionStorage()?.getItem(PENDING_LAUNCH_KEY);
    if (!raw) return launches;
    const stored = JSON.parse(raw) as PendingLaunch | PendingLaunch[];
    for (const pending of Array.isArray(stored) ? stored : [stored]) {
      const { input, fingerprint } = pending;
      if (
        typeof input.commandId === "string" &&
        typeof input.threadId === "string" &&
        typeof input.projectId === "string" &&
        (input.initialMessage === undefined ||
          typeof input.initialMessage.messageId === "string") &&
        fingerprint === launchFingerprint(input)
      ) {
        launches.set(input.projectId, { ...pending, mayHaveCommitted: true });
      }
    }
  } catch {
    // A malformed or unavailable tab session has no launch to replay.
  }
  return launches;
}

export function persistPendingLaunches(launches: ReadonlyMap<string, PendingLaunch>): void {
  try {
    const session = readSessionStorage();
    if (launches.size === 0) session?.removeItem(PENDING_LAUNCH_KEY);
    else session?.setItem(PENDING_LAUNCH_KEY, JSON.stringify([...launches.values()]));
  } catch {
    // Keep the receipt identity in memory when session storage is unavailable.
  }
}

/** The server answered; a lost connection or timeout leaves the outcome open instead. */
export function isLaunchRejection(error: unknown): boolean {
  return error instanceof CockpitRpcError && (error.kind === "fail" || error.kind === "die");
}

export function isPreAcceptanceLaunchError(error: unknown): boolean {
  if (!(error instanceof CockpitRpcError) || error.kind !== "fail") return false;
  const raw = error.rawError as
    | {
        readonly operation?: string;
        readonly cause?: {
          readonly name?: string;
          readonly _tag?: string;
          readonly operation?: string;
        };
      }
    | undefined;
  switch (raw?.operation ?? raw?.cause?.operation) {
    case "resolve-project":
    case "read-receipt":
    case "generate-metadata":
    case "provision-worktree":
    case "run-setup-script":
    case "validate-provider":
    case "claim-attachments":
    case "validate-branch":
      return true;
  }
  return /^ThreadLaunch(?:BaseRef|BranchExists|BranchConflict|NotRepository)Error$/.test(
    raw?.cause?.name ?? raw?.cause?._tag ?? error.tag ?? "",
  );
}
