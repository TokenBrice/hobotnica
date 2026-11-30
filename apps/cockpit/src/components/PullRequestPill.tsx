import type {
  WireOrchestrationV2AppThread,
  WireOrchestrationV2ThreadShell,
  WirePullRequestChecks,
  WirePullRequestChecksState,
  WirePullRequestRef,
  WirePullRequestState,
  WireThreadPullRequestLink,
  WireVerifyGateStatusResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import { GitMerge, GitPullRequest } from "lucide-react";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import type { PullRequestPrimarySnapshotUpdate } from "./PullRequestPopover.tsx";

const PullRequestPopover = retryableLazy(() =>
  import("./PullRequestPopover.tsx").then((m) => ({ default: m.PullRequestPopover })),
);

export interface PullRequestPillProps {
  readonly verificationStatus?: WireVerifyGateStatusResult | null;
  readonly thread: Pick<
    WireOrchestrationV2AppThread | WireOrchestrationV2ThreadShell,
    "projectId" | "updatedAt" | "pullRequests" | "linkedPullRequest" | "branchPullRequest"
  > &
    Partial<
      Pick<
        WireOrchestrationV2AppThread | WireOrchestrationV2ThreadShell,
        "id" | "worktreePath" | "branch"
      >
    >;
}

const CHECKS_SEVERITY: Readonly<Record<WirePullRequestChecksState, number>> = {
  passing: 1,
  pending: 2,
  failing: 3,
};

function resolveThreadPullRequests(
  thread: PullRequestPillProps["thread"],
): ReadonlyArray<WireThreadPullRequestLink> {
  const links = thread.pullRequests ?? [];
  if (links.length > 0) {
    const openFirst = links.filter((link) => link.snapshot?.state === "open");
    const rest = links.filter((link) => link.snapshot?.state !== "open");
    return [...openFirst, ...rest];
  }
  const legacy = thread.linkedPullRequest ?? thread.branchPullRequest ?? null;
  if (legacy === null) return [];
  let host = "unknown";
  try {
    host = new URL(legacy.url).hostname.toLowerCase();
  } catch {
    host = "unknown";
  }
  return [
    {
      host,
      repository: legacy.repository,
      number: legacy.number,
      url: legacy.url,
      source: "manual",
      linkedAt: thread.updatedAt,
      snapshot: null,
      stack: null,
    },
  ];
}

export function buildPullRequestRef(
  projectId: string,
  link: WireThreadPullRequestLink,
): WirePullRequestRef {
  return {
    projectId,
    ...(link.host && link.host !== "unknown" ? { host: link.host } : {}),
    repository: link.repository,
    number: link.number,
  };
}

export function stateTextColor(state: WirePullRequestState, isDraft: boolean): string {
  if (state === "open" && isDraft) return "var(--ink-muted)";
  if (state === "open") return "var(--status-success)";
  if (state === "merged") return "var(--status-merged)";
  return "var(--status-failed)";
}

export function stateLabel(state: WirePullRequestState, isDraft: boolean): string {
  if (state === "open" && isDraft) return "draft";
  return state;
}

function checksDotColor(checksState: WirePullRequestChecksState | null | undefined): string | null {
  if (checksState === "passing") return "var(--status-success)";
  if (checksState === "failing") return "var(--status-failed)";
  if (checksState === "pending") return "var(--status-working)";
  return null;
}

export function deriveChecksStateFromList(
  checks: WirePullRequestChecks | null,
): WirePullRequestChecksState | null {
  if (!checks || checks.checks.length === 0) return null;
  let hasPending = false;
  for (const check of checks.checks) {
    if (check.status === "failure" || check.status === "cancelled") {
      return "failing";
    }
    if (check.status === "pending" || check.status === "action-required") {
      hasPending = true;
    }
  }
  return hasPending ? "pending" : "passing";
}

export function aggregateOpenChecksState(
  projectId: string,
  links: ReadonlyArray<WireThreadPullRequestLink>,
  livePrimary: PullRequestPrimarySnapshotUpdate | null,
): WirePullRequestChecksState | null {
  if (links.length === 0) return null;
  const primaryLink = links[0]!;
  const primaryKey = `${projectId}:${primaryLink.host}:${primaryLink.repository}:${primaryLink.number}`;
  const liveMatchesPrimary = livePrimary !== null && livePrimary.prKey === primaryKey;
  const primaryChecks =
    (liveMatchesPrimary ? livePrimary.checksState : null) ??
    primaryLink.snapshot?.checksState ??
    null;

  if (links.length === 1) {
    return primaryChecks;
  }

  let hasOpenLink = false;
  let worst: WirePullRequestChecksState | null = null;
  for (const link of links) {
    const prKey = `${projectId}:${link.host}:${link.repository}:${link.number}`;
    const isLive = livePrimary !== null && livePrimary.prKey === prKey;
    const state = (isLive ? livePrimary.state : link.snapshot?.state) ?? "open";
    if (state !== "open") continue;
    hasOpenLink = true;
    const candidate =
      (isLive ? livePrimary.checksState : null) ?? link.snapshot?.checksState ?? null;
    if (
      candidate !== null &&
      (worst === null || CHECKS_SEVERITY[candidate] > CHECKS_SEVERITY[worst])
    ) {
      worst = candidate;
    }
  }

  return hasOpenLink ? worst : primaryChecks;
}

export function PullRequestPill({ thread, verificationStatus }: PullRequestPillProps) {
  const links = useMemo(() => resolveThreadPullRequests(thread), [thread]);
  const [open, setOpen] = useState(false);
  const [livePrimary, setLivePrimary] = useState<PullRequestPrimarySnapshotUpdate | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const handleClose = useCallback((options?: { readonly restoreFocus?: boolean }) => {
    setOpen(false);
    if (options?.restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const handlePrimarySnapshot = useCallback((snapshot: PullRequestPrimarySnapshotUpdate) => {
    setLivePrimary(snapshot);
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- closes PR popover on outside click or capture-phase Escape without cascading to panels underneath
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        handleClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        handleClose({ restoreFocus: true });
      }
    };
    globalThis.document?.addEventListener("mousedown", handlePointerDown);
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.document?.removeEventListener("mousedown", handlePointerDown);
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [handleClose, open]);

  const primaryLink = links[0] ?? null;
  if (!primaryLink) return null;

  const primaryPrKey = `${thread.projectId}:${primaryLink.host}:${primaryLink.repository}:${primaryLink.number}`;
  const liveMatchesPrimary = livePrimary !== null && livePrimary.prKey === primaryPrKey;
  const pillState: WirePullRequestState =
    (liveMatchesPrimary ? livePrimary.state : primaryLink.snapshot?.state) ?? "open";
  const pillIsDraft = Boolean(
    liveMatchesPrimary ? livePrimary.isDraft : primaryLink.snapshot?.isDraft,
  );
  const pillChecksState = aggregateOpenChecksState(thread.projectId, links, livePrimary);
  const pillChecksDot = checksDotColor(pillChecksState);
  const pillColor = stateTextColor(pillState, pillIsDraft);

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`Pull request #${primaryLink.number} (${stateLabel(pillState, pillIsDraft)})`}
        className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 font-mono text-xs ${
          open
            ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
            : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        }`}
      >
        {pillState === "merged" ? (
          <GitMerge className="h-3.5 w-3.5 shrink-0" style={{ color: pillColor }} />
        ) : (
          <GitPullRequest className="h-3.5 w-3.5 shrink-0" style={{ color: pillColor }} />
        )}
        <span className="tabular-nums text-[var(--ink-primary)]">#{primaryLink.number}</span>
        <span className="hidden @[520px]/header:inline" style={{ color: pillColor }}>
          {stateLabel(pillState, pillIsDraft)}
        </span>
        {pillChecksDot ? (
          <span
            aria-label={`Checks ${pillChecksState}`}
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: pillChecksDot }}
          />
        ) : null}
        {links.length > 1 ? (
          <span className="hidden @[520px]/header:inline tabular-nums rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1 text-2xs text-[var(--ink-muted)]">
            +{links.length - 1}
          </span>
        ) : null}
      </button>

      {open ? (
        <PanelErrorBoundary panelName="Pull Request Details" inline={true} onDismiss={handleClose}>
          <Suspense fallback={null}>
            <PullRequestPopover
              projectId={thread.projectId}
              links={links}
              threadId={thread.id}
              {...(verificationStatus === undefined ? {} : { verificationStatus })}
              worktreePath={thread.worktreePath}
              branch={thread.branch}
              onClose={handleClose}
              onPrimarySnapshot={handlePrimarySnapshot}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
    </div>
  );
}
