import { CockpitRpcError } from "../wire/rpcClient.ts";
import type {
  WirePullRequestChecks,
  WirePullRequestChecksState,
  WirePullRequestCheckStatus,
  WirePullRequestMergeability,
  WirePullRequestMergeMethod,
  WirePullRequestRef,
  WirePullRequestReviewDecision,
  WirePullRequestState,
  WirePullRequestSummary,
  WireThreadPullRequestLink,
  WireVerifyGateRequiredError,
  WireVerifyGateStatusResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  ArrowRight,
  CheckCircle2,
  CircleDot,
  Clock,
  ExternalLink,
  FolderGit2,
  GitMerge,
  MinusCircle,
  RefreshCw,
  X,
  XCircle,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { isGitHobotnicaAvailable } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { useViewportClampX } from "../state/useViewportClampX.ts";
import {
  buildPullRequestRef,
  deriveChecksStateFromList,
  stateLabel,
  stateTextColor,
} from "./PullRequestPill.tsx";

export interface PullRequestPrimarySnapshotUpdate {
  readonly prKey: string;
  readonly state: WirePullRequestState;
  readonly isDraft: boolean;
  readonly checksState: WirePullRequestChecksState | null;
}

export interface PullRequestPopoverProps {
  readonly projectId: string;
  readonly links: ReadonlyArray<WireThreadPullRequestLink>;
  readonly threadId?: string | undefined;
  readonly verificationStatus?: WireVerifyGateStatusResult | null;
  readonly worktreePath?: string | null | undefined;
  readonly branch?: string | null | undefined;
  readonly onClose: (options?: { readonly restoreFocus?: boolean }) => void;
  readonly onPrimarySnapshot?: (snapshot: PullRequestPrimarySnapshotUpdate) => void;
}

const MERGE_METHOD_OPTIONS: ReadonlyArray<{
  readonly id: WirePullRequestMergeMethod;
  readonly shortLabel: string;
  readonly label: string;
}> = [
  { id: "squash", shortLabel: "Squash", label: "Squash" },
  { id: "merge", shortLabel: "Merge", label: "Merge" },
  { id: "rebase", shortLabel: "Rebase", label: "Rebase" },
];

function CheckStatusIcon({ status }: { readonly status: WirePullRequestCheckStatus }) {
  switch (status) {
    case "success":
      return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-success)]" />;
    case "failure":
    case "cancelled":
      return <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />;
    case "pending":
    case "action-required":
      return <Clock className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />;
    case "skipped":
    case "neutral":
      return <MinusCircle className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />;
  }
}

function mergeMethodLabel(method: WirePullRequestMergeMethod): string {
  switch (method) {
    case "squash":
      return "Squash";
    case "merge":
      return "Merge";
    case "rebase":
      return "Rebase";
    case "fast-forward":
      return "Fast-forward";
  }
}

function formatReviewDecisionLabel(decision: WirePullRequestReviewDecision): string {
  switch (decision) {
    case "approved":
      return "Approved";
    case "changes-requested":
      return "Changes requested";
    case "review-required":
      return "Review required";
  }
}

function formatMergeabilityLabel(mergeability: WirePullRequestMergeability): string {
  switch (mergeability) {
    case "mergeable":
      return "Mergeable";
    case "conflicting":
      return "Conflicting";
    case "unknown":
      return "Unknown";
  }
}

export function formatOpenPullRequestLabel(url: string): string {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    if (
      hostname === "github.com" ||
      hostname.endsWith(".github.com") ||
      hostname.includes("github")
    ) {
      return "Open on GitHub";
    }
    if (
      hostname === "gitlab.com" ||
      hostname.endsWith(".gitlab.com") ||
      hostname.includes("gitlab")
    ) {
      return "Open on GitLab";
    }
  } catch {
    // Fallback below for malformed URLs.
  }
  return "Open PR";
}

interface PendingMergeConfirmation {
  readonly prKey: string;
  readonly mergeMethod: WirePullRequestMergeMethod;
  readonly expectedHeadSha: string;
}

interface LoadedPullRequestSummary {
  readonly prKey: string;
  readonly summary: WirePullRequestSummary;
}

export function PullRequestPopover({
  projectId,
  links,
  threadId,
  verificationStatus,
  worktreePath,
  branch,
  onClose,
  onPrimarySnapshot,
}: PullRequestPopoverProps) {
  const getPullRequestSummary = useCockpitStore((state) => state.getPullRequestSummary);
  const getPullRequestChecks = useCockpitStore((state) => state.getPullRequestChecks);
  const runPullRequestAction = useCockpitStore((state) => state.runPullRequestAction);
  const openExternal = useCockpitStore((state) => state.openExternal);
  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);
  const projectWorkspaceRoot = useCockpitStore(
    (state) => state.shell.projectsById[projectId]?.workspaceRoot ?? null,
  );
  const prRefreshGeneration = useCockpitStore((state) => state.prRefreshGeneration);

  const [selectedIndex, setSelectedIndex] = useState(0);
  const [loadedSummary, setLoadedSummary] = useState<LoadedPullRequestSummary | null>(null);
  const [checks, setChecks] = useState<WirePullRequestChecks | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mergeMethod, setMergeMethod] = useState<WirePullRequestMergeMethod>("squash");
  const [confirmingMerge, setConfirmingMerge] = useState<PendingMergeConfirmation | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const mergeMethodRefs = useRef<Map<WirePullRequestMergeMethod, HTMLButtonElement>>(new Map());
  const fetchIdRef = useRef(0);
  const actionSeqRef = useRef(0);
  const activePrKeyRef = useRef<string | null>(null);
  const primaryLink = links[0] ?? null;
  const primaryPrKey =
    primaryLink !== null
      ? `${projectId}:${primaryLink.host}:${primaryLink.repository}:${primaryLink.number}`
      : null;

  const safeIndex = Math.min(selectedIndex, Math.max(0, links.length - 1));
  const selectedLink = links[safeIndex] ?? null;
  const selectedHost = selectedLink?.host ?? null;
  const selectedRepository = selectedLink?.repository ?? null;
  const selectedNumber = selectedLink?.number ?? null;
  const activePrKey =
    selectedLink !== null
      ? `${projectId}:${selectedLink.host}:${selectedLink.repository}:${selectedLink.number}`
      : null;

  const shiftX = useViewportClampX(true, popoverRef, 8, activePrKey ?? "");

  const verifiedSummary =
    loadedSummary !== null &&
    selectedLink !== null &&
    loadedSummary.prKey === activePrKey &&
    loadedSummary.summary.projectId === projectId &&
    loadedSummary.summary.repository === selectedLink.repository &&
    loadedSummary.summary.number === selectedLink.number
      ? loadedSummary.summary
      : null;
  const headSha = verifiedSummary?.headSha?.trim() || null;
  const requiredGates =
    verificationStatus?.gates.filter((gate) => gate.requireBefore.includes("pr_merge")) ?? [];
  const matchesVerifiedHead =
    verificationStatus?.matchesCommit === true && verificationStatus.headSha === headSha;
  const blockedByGates = requiredGates.some(
    (gate) =>
      !matchesVerifiedHead ||
      (gate.status !== "green" && !(gate.canRun && gate.autoRunOn.includes("pre_pr"))),
  );

  const loadPullRequestData = useCallback(
    async (ref: WirePullRequestRef, targetPrKey: string, _refreshGeneration?: number) => {
      const requestId = ++fetchIdRef.current;
      setLoading(true);
      setLoadError(null);
      try {
        const [nextSummary, nextChecks] = await Promise.all([
          getPullRequestSummary(ref),
          getPullRequestChecks(ref),
        ]);
        if (fetchIdRef.current !== requestId) return;
        setConfirmingMerge(null);
        setLoadedSummary({ prKey: targetPrKey, summary: nextSummary });
        setChecks(nextChecks);
        if (
          onPrimarySnapshot &&
          primaryPrKey === targetPrKey &&
          nextSummary.projectId === ref.projectId &&
          nextSummary.repository === ref.repository &&
          nextSummary.number === ref.number
        ) {
          onPrimarySnapshot({
            prKey: targetPrKey,
            state: nextSummary.state,
            isDraft: Boolean(nextSummary.isDraft),
            checksState: nextSummary.checksState ?? deriveChecksStateFromList(nextChecks),
          });
        }
      } catch (error: unknown) {
        if (fetchIdRef.current !== requestId) return;
        setLoadError(error instanceof Error ? error.message : String(error));
      } finally {
        if (fetchIdRef.current === requestId) {
          setLoading(false);
        }
      }
    },
    [getPullRequestChecks, getPullRequestSummary, onPrimarySnapshot, primaryPrKey],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fetches live PR summary and checks when popover opens, PR identity changes, or refresh signal fires
  useEffect(() => {
    activePrKeyRef.current = activePrKey;
    if (activePrKey === null || selectedRepository === null || selectedNumber === null) {
      return;
    }
    const ref: WirePullRequestRef = {
      projectId,
      ...(selectedHost && selectedHost !== "unknown" ? { host: selectedHost } : {}),
      repository: selectedRepository,
      number: selectedNumber,
    };
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        setConfirmingMerge(null);
        void loadPullRequestData(ref, activePrKey, prRefreshGeneration);
      }
    });
    return () => {
      cancelled = true;
      fetchIdRef.current += 1;
      if (activePrKeyRef.current === activePrKey) {
        activePrKeyRef.current = null;
      }
    };
  }, [
    activePrKey,
    loadPullRequestData,
    prRefreshGeneration,
    projectId,
    selectedHost,
    selectedNumber,
    selectedRepository,
  ]);

  if (!selectedLink || activePrKey === null) return null;

  const activeSummary = verifiedSummary;
  const activeChecks = verifiedSummary !== null ? checks : null;

  const isConfirmingCurrentPr =
    confirmingMerge !== null &&
    headSha !== null &&
    confirmingMerge.prKey === activePrKey &&
    confirmingMerge.mergeMethod === mergeMethod &&
    confirmingMerge.expectedHeadSha === headSha;

  const detailState: WirePullRequestState =
    activeSummary?.state ?? selectedLink.snapshot?.state ?? "open";
  const detailIsDraft = Boolean(activeSummary?.isDraft ?? selectedLink.snapshot?.isDraft);
  const detailTitle =
    activeSummary?.title ?? selectedLink.snapshot?.title ?? `Pull Request #${selectedLink.number}`;
  const detailUrl = activeSummary?.url ?? selectedLink.url;
  const detailHeadBranch = activeSummary?.headBranch ?? selectedLink.snapshot?.headBranch ?? null;
  const detailBaseBranch = activeSummary?.baseBranch ?? selectedLink.snapshot?.baseBranch ?? null;
  const detailAdditions = activeSummary?.additions ?? selectedLink.snapshot?.additions;
  const detailDeletions = activeSummary?.deletions ?? selectedLink.snapshot?.deletions;
  const detailChangedFiles = activeSummary?.changedFiles ?? selectedLink.snapshot?.changedFiles;
  const detailReviewDecision =
    activeSummary?.reviewDecision ?? selectedLink.snapshot?.reviewDecision ?? null;
  const detailMergeability =
    activeSummary?.mergeability ?? selectedLink.snapshot?.mergeability ?? null;
  const detailRebaseRequired =
    activeSummary?.rebaseRequired ?? selectedLink.snapshot?.rebaseRequired ?? false;

  const runAction = async (
    action: "merge" | "ready" | "update-branch",
    extra?: {
      readonly mergeMethod?: WirePullRequestMergeMethod;
      readonly expectedHeadSha?: string;
    },
  ) => {
    if (busyAction !== null) return;
    if (action === "merge" && !extra?.expectedHeadSha) return;
    const targetPrKey = activePrKey;
    const actionFetchId = ++fetchIdRef.current;
    const actionSeq = ++actionSeqRef.current;
    const isStale = () =>
      fetchIdRef.current !== actionFetchId || activePrKeyRef.current !== targetPrKey;
    setBusyAction(action);
    setActionError(null);
    try {
      const ref = buildPullRequestRef(projectId, selectedLink);
      const updated = await runPullRequestAction({
        ...ref,
        action,
        ...(action === "merge" && threadId !== undefined ? { threadId } : {}),
        ...(extra?.mergeMethod ? { mergeMethod: extra.mergeMethod } : {}),
        ...(extra?.expectedHeadSha ? { expectedHeadSha: extra.expectedHeadSha } : {}),
        replyWithSummary: true,
      });
      if (
        updated !== null &&
        onPrimarySnapshot &&
        primaryPrKey === targetPrKey &&
        updated.projectId === ref.projectId &&
        updated.repository === ref.repository &&
        updated.number === ref.number
      ) {
        onPrimarySnapshot({
          prKey: targetPrKey,
          state: updated.state,
          isDraft: Boolean(updated.isDraft),
          checksState:
            updated.checksState ?? (!isStale() ? deriveChecksStateFromList(checks) : null),
        });
      }
      if (isStale()) return;
      setConfirmingMerge(null);
      if (updated !== null) {
        setLoadedSummary({ prKey: targetPrKey, summary: updated });
      }
      await loadPullRequestData(ref, targetPrKey);
    } catch (error: unknown) {
      if (activePrKeyRef.current !== targetPrKey) return;
      if (error instanceof CockpitRpcError && error.tag === "VerifyGateRequiredError") {
        const refusal = error.rawError as WireVerifyGateRequiredError;
        setConfirmingMerge(null);
        setActionError(refusal.gates.map(({ gate, reason }) => `${gate}: ${reason}`).join(" · "));
      } else {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (actionSeqRef.current === actionSeq) {
        setBusyAction(null);
      }
    }
  };

  const handleRequestConfirmMerge = () => {
    if (busyAction !== null || headSha === null || blockedByGates) return;
    setConfirmingMerge({
      prKey: activePrKey,
      mergeMethod,
      expectedHeadSha: headSha,
    });
  };

  const handleConfirmMerge = () => {
    if (
      confirmingMerge === null ||
      headSha === null ||
      confirmingMerge.prKey !== activePrKey ||
      confirmingMerge.mergeMethod !== mergeMethod ||
      confirmingMerge.expectedHeadSha !== headSha
    ) {
      setConfirmingMerge(null);
      return;
    }
    void runAction("merge", {
      mergeMethod: confirmingMerge.mergeMethod,
      expectedHeadSha: confirmingMerge.expectedHeadSha,
    });
  };

  const handleMergeMethodKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ) => {
    if (busyAction !== null) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (currentIndex + 1) % MERGE_METHOD_OPTIONS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (currentIndex - 1 + MERGE_METHOD_OPTIONS.length) % MERGE_METHOD_OPTIONS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = MERGE_METHOD_OPTIONS.length - 1;
    }
    if (nextIndex === null) return;
    const nextOption = MERGE_METHOD_OPTIONS[nextIndex];
    if (!nextOption) return;
    event.preventDefault();
    setMergeMethod(nextOption.id);
    setConfirmingMerge(null);
    mergeMethodRefs.current.get(nextOption.id)?.focus();
  };

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={`Pull request #${selectedLink.number} details`}
      style={shiftX !== 0 ? { transform: `translateX(${shiftX}px)` } : undefined}
      className="absolute top-full left-0 z-[var(--z-popover)] mt-1.5 w-[380px] max-w-[92vw] overflow-hidden rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-popover)]"
    >
      <div className="flex items-start justify-between gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)]/60 px-3.5 py-2.5">
        <div className="min-w-0 flex-1 space-y-1">
          {links.length > 1 ? (
            <div className="inline-flex flex-wrap items-center gap-0.5 rounded-[var(--radius-card)] bg-[var(--surface-subtle)] p-0.5">
              {links.map((link, index) => (
                <button
                  key={`${link.host}:${link.repository}:${link.number}`}
                  type="button"
                  onClick={() => {
                    fetchIdRef.current += 1;
                    activePrKeyRef.current = `${projectId}:${link.host}:${link.repository}:${link.number}`;
                    setConfirmingMerge(null);
                    setActionError(null);
                    setSelectedIndex(index);
                  }}
                  className={`tabular-nums cursor-pointer rounded-[var(--radius-control)] px-2 py-0.5 font-mono text-2xs ${
                    index === safeIndex
                      ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
                      : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  #{link.number}
                </button>
              ))}
            </div>
          ) : null}
          <div className="flex items-center gap-1.5">
            <span
              className="tabular-nums shrink-0 font-mono text-2xs font-semibold"
              style={{ color: stateTextColor(detailState, detailIsDraft) }}
            >
              #{selectedLink.number} · {stateLabel(detailState, detailIsDraft)}
            </span>
            <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
              {selectedLink.repository}
            </span>
          </div>
          <p className="text-xs font-medium text-[var(--ink-primary)]">{detailTitle}</p>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            disabled={loading}
            onClick={() =>
              void loadPullRequestData(buildPullRequestRef(projectId, selectedLink), activePrKey)
            }
            aria-label="Refresh pull request"
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => {
              setConfirmingMerge(null);
              onClose({ restoreFocus: true });
            }}
            aria-label="Close pull request popover"
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="space-y-3 p-3.5 text-xs">
        {detailHeadBranch || detailBaseBranch ? (
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-2xs text-[var(--ink-muted)]">
            <span className="min-w-0 truncate">{detailHeadBranch ?? "?"}</span>
            <span className="sr-only"> -&gt; </span>
            <ArrowRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />
            <span className="shrink-0">{detailBaseBranch ?? "?"}</span>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-1.5 font-mono text-2xs">
          {detailAdditions !== undefined || detailDeletions !== undefined ? (
            <span className="tabular-nums rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-2 py-0.5">
              <span className="text-[var(--status-success)]">+{detailAdditions ?? 0}</span>
              {" / "}
              <span className="text-[var(--status-failed)]">-{detailDeletions ?? 0}</span>
              {detailChangedFiles !== undefined
                ? ` · ${detailChangedFiles} ${detailChangedFiles === 1 ? "file" : "files"}`
                : ""}
            </span>
          ) : null}

          {detailReviewDecision ? (
            <span
              className={`rounded-[var(--radius-chip)] px-2 py-0.5 ${
                detailReviewDecision === "approved"
                  ? "bg-[var(--status-success-surface)] text-[var(--status-success)]"
                  : detailReviewDecision === "changes-requested"
                    ? "bg-[var(--status-failed-surface)] text-[var(--status-failed)]"
                    : "bg-[var(--surface-subtle)] text-[var(--ink-secondary)]"
              }`}
            >
              {formatReviewDecisionLabel(detailReviewDecision)}
            </span>
          ) : null}

          {detailMergeability && detailMergeability !== "unknown" ? (
            <span
              className={`rounded-[var(--radius-chip)] px-2 py-0.5 ${
                detailMergeability === "conflicting"
                  ? "bg-[var(--status-failed-surface)] text-[var(--status-failed)]"
                  : "bg-[var(--surface-subtle)] text-[var(--ink-secondary)]"
              }`}
            >
              {formatMergeabilityLabel(detailMergeability)}
            </span>
          ) : null}
        </div>

        {loadError ? (
          <p role="alert" className="text-2xs text-[var(--status-failed)]">
            {loadError}
          </p>
        ) : null}

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-2xs text-[var(--ink-muted)]">
            <span className="font-medium tracking-wider uppercase">Checks</span>
            <span className="tabular-nums font-mono">
              {loading ? "Loading..." : activeChecks ? `${activeChecks.checks.length}` : "0"}
            </span>
          </div>
          {activeChecks && activeChecks.checks.length > 0 ? (
            <ul className="max-h-44 space-y-0.5 overflow-x-hidden overflow-y-auto rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)]/70 p-1">
              {activeChecks.checks.map((check) => (
                <li
                  key={`${check.name}:${check.url ?? ""}`}
                  className="flex items-start justify-between gap-2 rounded-[var(--radius-control)] px-2 py-1.5 hover:bg-[var(--surface-hover)]"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <CheckStatusIcon status={check.status} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-2xs font-medium text-[var(--ink-primary)]">
                          {check.name}
                        </span>
                        {check.required ? (
                          <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1 text-2xs text-[var(--ink-muted)]">
                            required
                          </span>
                        ) : null}
                      </div>
                      {check.description ? (
                        <p className="truncate text-2xs text-[var(--ink-muted)]">
                          {check.description}
                        </p>
                      ) : null}
                    </div>
                  </div>
                  {check.url ? (
                    <button
                      type="button"
                      onClick={() => void openExternal(check.url!).catch(() => undefined)}
                      aria-label={`Open check ${check.name}`}
                      className="shrink-0 cursor-pointer rounded-[var(--radius-control)] p-1 text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
                    >
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : !loading ? (
            <div className="flex items-center gap-1.5 rounded-[var(--radius-card)] bg-[var(--surface-subtle)] px-2.5 py-2 text-2xs text-[var(--ink-muted)]">
              <CircleDot className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>No checks reported.</span>
            </div>
          ) : null}
        </div>

        {requiredGates.length > 0 ? (
          <div
            aria-label="Required verification gates"
            className="space-y-1 text-2xs text-[var(--ink-secondary)]"
          >
            {!matchesVerifiedHead ? (
              <p>Check out the PR head with a clean working tree to verify it.</p>
            ) : null}
            {requiredGates.map((gate) => (
              <p key={gate.gate} title={gate.refusalReason}>
                {gate.gate} · {matchesVerifiedHead ? gate.status : "unverified for this head"}
              </p>
            ))}
          </div>
        ) : null}

        {actionError ? (
          <p role="alert" className="text-2xs text-[var(--status-failed)]">
            {actionError}
          </p>
        ) : null}

        <div className="space-y-2 border-t border-[var(--hairline-subtle)] pt-2.5">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => void openExternal(detailUrl).catch(() => undefined)}
                className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] px-2 text-2xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
                {formatOpenPullRequestLabel(detailUrl)}
              </button>
              {isGitHobotnicaAvailable(availableEditors) &&
              (worktreePath ?? projectWorkspaceRoot) !== null ? (
                <button
                  type="button"
                  onClick={() => {
                    const targetCwd = worktreePath ?? projectWorkspaceRoot;
                    if (!targetCwd) return;
                    const targetBranch = detailHeadBranch ?? branch ?? undefined;
                    void openInEditor({
                      editor: "githobotnica",
                      cwd: targetCwd,
                      ...(targetBranch ? { branch: targetBranch } : {}),
                      prNumber: selectedLink.number,
                      ...(threadId ? { threadId } : {}),
                    }).catch(() => undefined);
                  }}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] px-2 text-2xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <FolderGit2 className="h-3 w-3" aria-hidden="true" />
                  Open in GitHobotnica
                </button>
              ) : null}
            </div>

            {detailState === "open" && detailIsDraft ? (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void runAction("ready")}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-2.5 text-2xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:opacity-40"
              >
                {busyAction === "ready" ? "Marking ready..." : "Mark ready"}
              </button>
            ) : null}

            {detailState === "open" &&
            !detailIsDraft &&
            (detailMergeability === "conflicting" || detailRebaseRequired) ? (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void runAction("update-branch")}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] bg-[var(--surface-elevated)] px-2.5 text-2xs font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-active)] disabled:opacity-40"
              >
                {busyAction === "update-branch" ? "Updating..." : "Update branch"}
              </button>
            ) : null}
          </div>

          {detailState === "open" && !detailIsDraft ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-card)] bg-[var(--surface-subtle)] p-2">
              <div
                role="radiogroup"
                aria-label="Merge method"
                className="inline-flex items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-0.5"
              >
                {MERGE_METHOD_OPTIONS.map((option, index) => {
                  const selected = mergeMethod === option.id;
                  return (
                    <button
                      key={option.id}
                      ref={(node) => {
                        if (node) {
                          mergeMethodRefs.current.set(option.id, node);
                        } else {
                          mergeMethodRefs.current.delete(option.id);
                        }
                      }}
                      type="button"
                      role="radio"
                      tabIndex={selected ? 0 : -1}
                      aria-checked={selected}
                      aria-label={option.label}
                      disabled={busyAction !== null}
                      onClick={() => {
                        setMergeMethod(option.id);
                        setConfirmingMerge(null);
                      }}
                      onKeyDown={(event) => handleMergeMethodKeyDown(event, index)}
                      className={`cursor-pointer rounded-[var(--radius-chip)] px-1.5 py-0.5 text-2xs font-medium transition-colors disabled:opacity-40 ${
                        selected
                          ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                          : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      {option.shortLabel}
                    </button>
                  );
                })}
              </div>

              {isConfirmingCurrentPr ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => setConfirmingMerge(null)}
                    className="h-7 cursor-pointer rounded-[var(--radius-control)] px-2 text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null || headSha === null || blockedByGates}
                    onClick={handleConfirmMerge}
                    className="h-7 cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-2.5 text-2xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:opacity-40"
                  >
                    {busyAction === "merge"
                      ? "Merging..."
                      : `Confirm ${mergeMethodLabel(mergeMethod)}`}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={busyAction !== null || headSha === null || blockedByGates}
                  onClick={handleRequestConfirmMerge}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-2.5 text-2xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <GitMerge className="h-3 w-3" aria-hidden="true" />
                  {headSha === null
                    ? loading
                      ? "Loading head SHA..."
                      : "Head SHA unavailable"
                    : `Merge (${mergeMethodLabel(mergeMethod)})`}
                </button>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
