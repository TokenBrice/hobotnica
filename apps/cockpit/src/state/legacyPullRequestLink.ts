import type {
  WireOrchestrationV2ThreadShell,
  WireThreadPullRequestLink,
} from "@hobotnica/contracts/cockpitWireTypes";

export function resolveLegacyPullRequestLink(
  thread: Pick<
    WireOrchestrationV2ThreadShell,
    "linkedPullRequest" | "branchPullRequest" | "updatedAt"
  >,
): WireThreadPullRequestLink | null {
  const legacy = thread.linkedPullRequest ?? thread.branchPullRequest;
  if (legacy == null) return null;

  let host = "unknown";
  try {
    host = new URL(legacy.url).hostname.toLowerCase();
  } catch {
    // Older links can have a URL without a parseable host.
  }
  return {
    host,
    repository: legacy.repository,
    number: legacy.number,
    url: legacy.url,
    source: "manual",
    linkedAt: thread.updatedAt,
    snapshot: null,
    stack: null,
  };
}
