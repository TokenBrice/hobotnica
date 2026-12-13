import type {
  WireOrchestrationV2AppThread,
  WireOrchestrationV2ThreadShell,
  WirePullRequestChecks,
  WirePullRequestChecksState,
  WirePullRequestRef,
  WirePullRequestState,
  WireThreadPullRequestLink,
  WireWorktreeSetupSnapshot,
} from "@hobotnica/contracts/cockpitWireTypes";
import { GitMerge, GitPullRequest } from "lucide-react";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { resolveLegacyPullRequestLink } from "../state/legacyPullRequestLink.ts";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import type { PullRequestPrimarySnapshotUpdate } from "./PullRequestPopover.tsx";

const PullRequestPopover = retryableLazy(() =>
  import("./PullRequestPopover.tsx").then((m) => ({ default: m.PullRequestPopover })),
);

export interface PullRequestPillProps {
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
  /** The live checkout moved off the recorded branch, so the circuit flags its first node. */
  readonly checkoutDrift?: boolean | undefined;
}

type PullRequestCircuitStage = "checkout" | "setup" | "checks" | "review" | "merge";
type PullRequestCircuitState = "pass" | "pending" | "fail" | "conflict" | "unknown";

interface PullRequestCircuitNode {
  readonly stage: PullRequestCircuitStage;
  readonly state: PullRequestCircuitState;
  readonly detail: string;
}

interface PullRequestCircuitInput {
  readonly link: WireThreadPullRequestLink;
  readonly state: WirePullRequestState;
  readonly isDraft: boolean;
  readonly checksState: WirePullRequestChecksState | null;
  readonly checkoutDrift: boolean;
  readonly setup: WireWorktreeSetupSnapshot | null;
}

const CIRCUIT_LABEL: Readonly<Record<PullRequestCircuitStage, string>> = {
  checkout: "Checkout",
  setup: "Setup",
  checks: "Checks",
  review: "Review",
  merge: "Merge",
};

function resolveCheckoutNode(input: PullRequestCircuitInput): PullRequestCircuitNode {
  const stage = input.setup?.stages.find((candidate) => candidate.id === "checkout");
  if (stage?.status === "failed") return { stage: "checkout", state: "fail", detail: "failed" };
  if (stage?.status === "running" || stage?.status === "pending") {
    return { stage: "checkout", state: "pending", detail: "checking out" };
  }
  if (input.checkoutDrift) return { stage: "checkout", state: "conflict", detail: "drifted" };
  return { stage: "checkout", state: "pass", detail: "on branch" };
}

function resolveSetupNode(setup: WireWorktreeSetupSnapshot | null): PullRequestCircuitNode {
  // A linked PR proves the work was pushed, so a missing setup snapshot is not a blocker.
  if (setup === null || setup.phase === "done") {
    const warned = setup?.stages.some((stage) => stage.status === "warning") === true;
    return { stage: "setup", state: "pass", detail: warned ? "done with warnings" : "ready" };
  }
  if (setup.phase === "running") return { stage: "setup", state: "pending", detail: "running" };
  return { stage: "setup", state: "fail", detail: setup.phase };
}

function resolveChecksNode(input: PullRequestCircuitInput): PullRequestCircuitNode {
  const watch = input.link.watch;
  if (input.checksState === "failing" || (watch?.failedChecks.length ?? 0) > 0) {
    return { stage: "checks", state: "fail", detail: "failing" };
  }
  if (input.checksState === "pending" || watch?.checksPending === true) {
    return { stage: "checks", state: "pending", detail: "pending" };
  }
  if (input.checksState === "passing") return { stage: "checks", state: "pass", detail: "passing" };
  return { stage: "checks", state: "unknown", detail: "not reported" };
}

function resolveReviewNode(input: PullRequestCircuitInput): PullRequestCircuitNode {
  if (input.state === "merged") return { stage: "review", state: "pass", detail: "merged" };
  if (input.isDraft) return { stage: "review", state: "pending", detail: "draft" };
  switch (input.link.snapshot?.reviewDecision) {
    case "approved":
      return { stage: "review", state: "pass", detail: "approved" };
    case "changes-requested":
      return { stage: "review", state: "fail", detail: "changes requested" };
    case "review-required":
      return { stage: "review", state: "pending", detail: "review required" };
    default:
      return { stage: "review", state: "unknown", detail: "no decision" };
  }
}

function resolveMergeNode(input: PullRequestCircuitInput): PullRequestCircuitNode {
  if (input.state === "merged") return { stage: "merge", state: "pass", detail: "merged" };
  if (input.state === "closed") return { stage: "merge", state: "fail", detail: "closed" };
  const snapshot = input.link.snapshot;
  const watch = input.link.watch;
  if (snapshot?.mergeability === "conflicting" || watch?.conflicting === true) {
    return { stage: "merge", state: "conflict", detail: "conflicts" };
  }
  if (snapshot?.rebaseRequired === true || watch?.rebaseRequired === true) {
    return { stage: "merge", state: "conflict", detail: "rebase required" };
  }
  if (snapshot?.mergeability === "mergeable") {
    return { stage: "merge", state: "pending", detail: "mergeable" };
  }
  return { stage: "merge", state: "unknown", detail: "mergeability unknown" };
}

/** Five-node delivery circuit read from the PR snapshot, its watch, and the worktree setup stream. */
function derivePullRequestCircuit(
  input: PullRequestCircuitInput,
): ReadonlyArray<PullRequestCircuitNode> {
  return [
    resolveCheckoutNode(input),
    resolveSetupNode(input.setup),
    resolveChecksNode(input),
    resolveReviewNode(input),
    resolveMergeNode(input),
  ];
}

/** The first node that is not passing; a merged PR has nothing blocking it. */
function resolveBlockedCircuitStage(
  nodes: ReadonlyArray<PullRequestCircuitNode>,
  state: WirePullRequestState,
): PullRequestCircuitNode | null {
  if (state === "merged") return null;
  return nodes.find((node) => node.state !== "pass") ?? null;
}

const CIRCUIT_NODE_SIZE = 6;
const CIRCUIT_LINK = 5;
const CIRCUIT_HEIGHT = 10;

const CIRCUIT_COLOR: Readonly<Record<PullRequestCircuitState, string>> = {
  pass: "var(--status-success)",
  pending: "var(--syn-cyan)",
  fail: "var(--status-failed)",
  conflict: "var(--status-needs-you)",
  unknown: "var(--ink-faint)",
};

function PullRequestCircuit({ nodes }: { readonly nodes: ReadonlyArray<PullRequestCircuitNode> }) {
  const pitch = CIRCUIT_NODE_SIZE + CIRCUIT_LINK;
  const width = nodes.length * pitch - CIRCUIT_LINK;
  const top = (CIRCUIT_HEIGHT - CIRCUIT_NODE_SIZE) / 2;
  return (
    <svg
      aria-hidden="true"
      data-pr-circuit="true"
      width={width}
      height={CIRCUIT_HEIGHT}
      viewBox={`0 0 ${width} ${CIRCUIT_HEIGHT}`}
      shapeRendering="crispEdges"
      className="shrink-0"
    >
      {nodes.slice(1).map((node, index) => {
        const lit = nodes[index]?.state === "pass" && node.state === "pass";
        const x = index * pitch + CIRCUIT_NODE_SIZE;
        return (
          <rect
            key={`link-${node.stage}`}
            x={x}
            y={CIRCUIT_HEIGHT / 2}
            width={CIRCUIT_LINK}
            height={1}
            fill={lit ? "var(--status-success)" : "var(--ink-faint)"}
            fillOpacity={lit ? 0.8 : 0.5}
          />
        );
      })}
      {nodes.map((node, index) => {
        const x = index * pitch;
        const color = CIRCUIT_COLOR[node.state];
        const common = {
          "data-circuit-node": node.stage,
          "data-state": node.state,
        };
        if (node.state === "conflict") {
          const cx = x + CIRCUIT_NODE_SIZE / 2;
          const cy = CIRCUIT_HEIGHT / 2;
          const r = CIRCUIT_NODE_SIZE / 2 + 1;
          return (
            <path
              key={node.stage}
              {...common}
              d={`M${cx} ${cy - r}L${cx + r} ${cy}L${cx} ${cy + r}L${cx - r} ${cy}Z`}
              fill={color}
            >
              <title>{`${CIRCUIT_LABEL[node.stage]}: ${node.detail}`}</title>
            </path>
          );
        }
        const hollow = node.state === "pending" || node.state === "unknown";
        return (
          <rect
            key={node.stage}
            {...common}
            x={hollow ? x + 0.5 : x}
            y={hollow ? top + 0.5 : top}
            width={hollow ? CIRCUIT_NODE_SIZE - 1 : CIRCUIT_NODE_SIZE}
            height={hollow ? CIRCUIT_NODE_SIZE - 1 : CIRCUIT_NODE_SIZE}
            fill={hollow ? "none" : color}
            stroke={hollow ? color : undefined}
            strokeDasharray={node.state === "unknown" ? "1 1" : undefined}
          >
            <title>{`${CIRCUIT_LABEL[node.stage]}: ${node.detail}`}</title>
          </rect>
        );
      })}
    </svg>
  );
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
  const legacy = resolveLegacyPullRequestLink(thread);
  return legacy ? [legacy] : [];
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

export function PullRequestPill({ thread, checkoutDrift = false }: PullRequestPillProps) {
  const links = useMemo(() => resolveThreadPullRequests(thread), [thread]);
  const setup = useCockpitStore((state) =>
    thread.id === undefined ? null : (state.worktreeSetupByThreadId[thread.id] ?? null),
  );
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
  const pillColor = stateTextColor(pillState, pillIsDraft);
  const circuit = derivePullRequestCircuit({
    link: primaryLink,
    state: pillState,
    isDraft: pillIsDraft,
    checksState: pillChecksState,
    checkoutDrift,
    setup,
  });
  const blocked = resolveBlockedCircuitStage(circuit, pillState);
  const blockedText = blocked === null ? "" : `, ${CIRCUIT_LABEL[blocked.stage]} ${blocked.detail}`;

  return (
    <div
      ref={containerRef}
      data-blocked-stage={blocked?.stage ?? "none"}
      className="relative shrink-0"
    >
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`Pull request #${primaryLink.number} (${stateLabel(pillState, pillIsDraft)})${blockedText}`}
        title={circuit.map((node) => `${CIRCUIT_LABEL[node.stage]}: ${node.detail}`).join(" ▸ ")}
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
        <PullRequestCircuit nodes={circuit} />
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
