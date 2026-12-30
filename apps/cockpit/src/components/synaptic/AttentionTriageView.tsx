import type { WireProviderApprovalDecision } from "@hobotnica/contracts/cockpitWireTypes";
import {
  Activity,
  Bot,
  ChevronRight,
  ExternalLink,
  FolderGit2,
  Lock,
  Network,
  ShieldCheck,
  Undo2,
} from "lucide-react";
import {
  Fragment,
  Suspense,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useShallow } from "zustand/react/shallow";

import "../../styles/cyber-hud.css";
import "../../styles/hud-rail.css";
import "../../styles/synaptic-triage.css";
import { useT, type Translator } from "../../i18n/index.ts";
import {
  confirmsReview,
  inboxRowBaseSignature,
  isAwaitingRequestSync,
  isCheckCurrent,
  matchesReviewedTarget,
  reconcileChecks,
  retainReviews,
  reviewApproval,
  trayCardKey,
  type ApprovalTargetSignature,
  type ReviewedApproval,
} from "../../state/approvalResolution.ts";
import { approvalSubmissions, holdApprovalSubmissions } from "../../state/approvalSubmissions.ts";
import { deriveAttentionInbox, type AttentionInboxRow } from "../../state/attentionInbox.ts";
import { triggerHudImpulse } from "../../state/hudImpulse.ts";
import {
  buildMessageDispatch,
  hasBlockingModal,
  isImeOrEditableKeyEvent,
  matchesLetterShortcut,
  newClientId,
} from "../../state/cockpitHelpers.ts";
import { useCockpitStore, type CockpitStoreState } from "../../state/cockpitStore.ts";
import { useSharedClock } from "../../state/elapsedTimer.ts";
import { syncingRequestRefusalMessage } from "../../state/store/warmRootCache.ts";
import { SHORTCUT } from "../../state/workspaceShortcuts.ts";
import { getContextMenuState } from "../../state/contextMenu.ts";
import type { NeuralTape } from "../../state/neuralTape.ts";
import { formatFlatlineDuration } from "../../state/seatWaitState.ts";
import {
  checkStalledSeatSteer,
  classifyApprovalStrike,
  countTriageCategories,
  deriveStalledSeats,
  deriveTriageBlastRadius,
  fingerprintApprovalStrikes,
  groupCommandApprovalBatches,
  isSyntheticRequestId,
  matchesTriageCategory,
  requiresBatchConfirm,
  TRIAGE_CATEGORIES,
  trayCardKeyOfRow,
  type ApprovalStrikeBlock,
  type ApprovalStrikeVerdict,
  type CommandApprovalBatch,
  type StalledSeat,
  type StalledSteerBlock,
  type TriageBlastScope,
  type TriageCategory,
} from "../../state/triageBlastRadius.ts";
import { ElapsedTimer } from "../ElapsedTimer.tsx";
import { PanelErrorBoundary, retryableLazy } from "../PanelErrorBoundary.tsx";
import { BlastRadiusRadar, NeuralTapeSpark } from "./SynapticMeters.tsx";

const NeedsYouTray = retryableLazy(() =>
  import("../NeedsYouTray.tsx").then((mod) => ({ default: mod.NeedsYouTray })),
);

export interface AttentionTriageViewProps {
  readonly onOpenThread?: ((threadId: string) => void) | undefined;
}

type RowKind = NonNullable<AttentionInboxRow["action"]>["kind"];
type Tone = "gold" | "uv" | "cyan" | "amber" | "mint" | "rose" | "muted";

type QueueItem =
  | { readonly type: "inbox"; readonly key: string; readonly row: AttentionInboxRow }
  | { readonly type: "stalled"; readonly key: string; readonly seat: StalledSeat };

const KIND_META: Readonly<Record<RowKind, { readonly pill: string; readonly tone: Tone }>> = {
  approval: { pill: "EXEC APPROVAL", tone: "gold" },
  secret: { pill: "SECRET REQUEST", tone: "uv" },
  question: { pill: "OPERATOR QUESTION", tone: "cyan" },
  paused_task: { pill: "PAUSED SEAT", tone: "amber" },
};
const UNKNOWN_PROJECT = "Unknown project";
const BACKGROUND_META = { pill: "ACTION NEEDED", tone: "cyan" } as const;
const OVERFLOW_META = { pill: "MORE PENDING", tone: "muted" } as const;
const STALLED_META = { pill: "FLATLINE", tone: "rose" } as const;

const CATEGORY_LABELS: Readonly<Record<TriageCategory, string>> = {
  all: "All",
  approval: "Approvals",
  secret: "Secrets",
  question: "Questions",
  paused_task: "Paused",
  stalled: "Stalled",
};

const BLAST_SCOPE_LABEL: Readonly<Record<TriageBlastScope, string>> = {
  worktree: "WORKTREE PERIMETER",
  main: "MAIN CHECKOUT BREACH",
  "full-access": "FULL ACCESS BREACH",
};

const STRIKE_BLOCK_NOTICE: Readonly<Record<ApprovalStrikeBlock | "deck_mismatch", string>> = {
  unverified: "Approval details are not loaded yet. Decide it in the deck below.",
  resolved: "That approval is already resolved.",
  escalated: "Escalated request (full access or push hook). Decide it in the deck below.",
  warned: "An option carries a warning. Decide it in the deck below.",
  no_accept: "This request has no single-turn approve option. Decide it in the deck below.",
  manual: "This kind of request needs a full review. Decide it in the deck below.",
  deck_mismatch:
    "A and D strike only while the deck below shows this exact request alone. Expand the deck or switch it to Single.",
};

const STEER_BLOCK_NOTICE: Readonly<Record<StalledSteerBlock, string>> = {
  settled: "{title} already settled. Nothing to steer.",
  idle: "{title} has no live run to steer. Use Resume to start a new turn.",
  run_changed: "{title} moved to another run since it flatlined. Review it again.",
  waiting: "{title} is waiting on background work or another thread now.",
};

/** Interface copy stays untranslated until render so a notice follows a language switch. */
type TriageNotice =
  | { readonly copy: string; readonly values?: Parameters<Translator>[1] }
  | { readonly error: string };

/** Re-evaluates flatlines; the threshold is minutes, so a coarse tick is plenty. */
const FLATLINE_TICK_MS = 15_000;
const STEER_STATUS_TEXT = "status?";
const RESUME_TEXT = "Continue the task from where you stopped.";

const metaOf = (item: QueueItem) =>
  item.type === "stalled"
    ? STALLED_META
    : item.row.backgroundTask
      ? BACKGROUND_META
      : item.row.action
        ? KIND_META[item.row.action.kind]
        : OVERFLOW_META;

const matchesItem = (item: QueueItem, category: TriageCategory) =>
  item.type === "stalled"
    ? category === "all" || category === "stalled"
    : matchesTriageCategory(item.row, category);

function resolveSeatRunId(seat: StalledSeat): string | null {
  const marker = seat.waveId?.indexOf(":wave-") ?? -1;
  if (seat.waveId && marker > 0) return seat.waveId.slice(0, marker);
  const owner = useCockpitStore.getState().shell.threadsById[seat.owningThreadId];
  return owner?.activeRunId ?? owner?.latestRunId ?? null;
}

function WaitTimer({ row }: { readonly row: AttentionInboxRow }) {
  const createdAt = row.action?.createdAt ?? row.backgroundTask?.createdAt;
  if (!createdAt) return null;
  return (
    <ElapsedTimer
      startedAtMs={Date.parse(createdAt)}
      completedAtMs={null}
      format="compact"
      className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
    />
  );
}

const TOPMOST_LAYER_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[aria-modal="true"]',
  "[data-topmost-layer]",
  '[aria-haspopup]:not([aria-haspopup="false"])[aria-expanded="true"]',
].join(",");

/**
 * True while any dialog, menu, popover or overlay sits above the triage view. Store flags cover
 * the app's modal layers; the DOM scan covers local popovers such as the Runtime status panel.
 */
function isTopmostLayerOpen(state: CockpitStoreState): boolean {
  if (hasBlockingModal(state) || state.navOverlayOpen || getContextMenuState() !== null) {
    return true;
  }
  const layers = globalThis.document?.querySelectorAll(TOPMOST_LAYER_SELECTOR) ?? [];
  for (const layer of layers) {
    if (layer.closest("[hidden],[inert]") === null) return true;
  }
  return false;
}

/** True when the deck shows exactly one Needs You card and it is the given request. */
function deckShowsOnly(deck: HTMLElement | null, cardKey: string | null): boolean {
  if (deck === null || cardKey === null) return false;
  const cards = deck.querySelectorAll<HTMLElement>("[data-needs-you-card]");
  const card = cards.length === 1 ? cards[0] : undefined;
  return (
    card !== undefined &&
    card.closest("[hidden]") === null &&
    card.getAttribute("data-card-key") === cardKey
  );
}

/** Queue row an explicit Needs You focus request names, from the palette or another lens. */
function findFocusedRow(
  rows: ReadonlyArray<AttentionInboxRow>,
  target: CockpitStoreState["focusNeedsYouTarget"],
): AttentionInboxRow | null | undefined {
  const wanted = target.pausedSubagentId ?? target.requestId;
  if (!wanted) return undefined;
  return (
    rows.find(
      (row) =>
        row.action !== null &&
        row.action.id === wanted &&
        (target.pausedSubagentId === undefined || row.action.kind === "paused_task") &&
        (target.sourceAction === undefined ||
          (row.thread.id === target.sourceAction.threadId &&
            row.action.kind === target.sourceAction.kind)),
    ) ?? null
  );
}

const RECOVERY_SHORTCUTS: ReadonlyArray<
  readonly [letter: string, code: string, action: "steer" | "stop" | "resume"]
> = [
  ["s", "KeyS", "steer"],
  ["k", "KeyK", "stop"],
  ["r", "KeyR", "resume"],
];

const STRIKE_SHORTCUTS: ReadonlyArray<
  readonly [letter: string, code: string, kind: "approve" | "deny" | "select"]
> = [
  ["a", "KeyA", "approve"],
  ["d", "KeyD", "deny"],
  ["x", "KeyX", "select"],
];

function matchDigitJump(event: KeyboardEvent): number | null {
  if (!event.shiftKey && /^Digit[1-9]$/u.test(event.code)) {
    return Number(event.code.slice(5)) - 1;
  }
  if (/^[1-9]$/u.test(event.key)) {
    return Number(event.key) - 1;
  }
  return null;
}

function itemBaseSignature(item: QueueItem): string {
  if (item.type === "stalled") {
    const { seat } = item;
    return JSON.stringify([
      "stalled",
      seat.key,
      seat.subagentId,
      seat.owningThreadId,
      seat.childThreadId,
      seat.childRunId,
      seat.origin,
    ]);
  }
  return inboxRowBaseSignature(item.row);
}

function focusTargetMatchesKey(
  target: CockpitStoreState["focusNeedsYouTarget"],
  key: string | null,
): boolean {
  if (key === null) return false;
  const wanted = target.pausedSubagentId ?? target.requestId;
  if (!wanted || target.sourceAction === undefined) return false;
  return key === JSON.stringify([target.sourceAction.threadId, target.sourceAction.kind, wanted]);
}

function detachedActionNotice(reason: DetachedSelection["reason"]): string {
  return reason === "changed"
    ? "The selected request changed. Review and select it before deciding."
    : "The previous request is no longer pending. Select a request before deciding.";
}

interface MetricCardProps {
  readonly tone: Tone;
  readonly label: string;
  readonly value: string;
  readonly detail: string;
  readonly icon: ReactNode;
  readonly seals?: ReadonlyArray<string>;
}

function MetricCard({ tone, label, value, detail, icon, seals }: MetricCardProps) {
  const t = useT("approvals");
  return (
    <div className="syn-triage-metric" data-tone={tone} data-triage-metric={label.toLowerCase()}>
      <span className="syn-triage-heading flex items-center gap-1.5">
        {icon}
        {t(label)}
      </span>
      <span className="syn-triage-metric-value">{value}</span>
      <span className="break-words text-xs text-[var(--ink-secondary)]">{detail}</span>
      {seals && seals.length > 0 ? (
        <span className="syn-triage-seals pt-1">
          {seals.map((seal) => (
            <span key={seal} className="syn-triage-pill">
              {seal}
            </span>
          ))}
        </span>
      ) : null}
    </div>
  );
}

function DeckPlaceholder() {
  const t = useT("approvals");
  return (
    <p role="status" className="px-1 py-2 text-xs text-[var(--ink-muted)]">
      {t("Hydrating thread context…")}
    </p>
  );
}

/**
 * Project › owning root › requesting thread, wrapped rather than truncated so two projects with
 * similar thread titles never read alike at narrow widths.
 */
const TRAIL_ROLES = ["project", "owner", "thread"] as const;

function OwnerTrail({
  segments,
}: {
  readonly segments: readonly [string, string | null | undefined, string];
}) {
  const parts = TRAIL_ROLES.flatMap((role, index) => {
    const label = segments[index];
    return label ? [{ role, label }] : [];
  });
  return (
    <span
      className="syn-triage-owner"
      data-owner-trail={parts.map((part) => part.label).join(" › ")}
    >
      {parts.map((part, index) => (
        <Fragment key={part.role}>
          {index > 0 ? (
            <span className="syn-triage-owner-sep" aria-hidden="true">
              {" › "}
            </span>
          ) : null}
          <span data-segment={part.role}>{part.label}</span>
        </Fragment>
      ))}
    </span>
  );
}

interface StrikeTarget {
  readonly key: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly command: string | null;
  readonly baseSig: string;
  readonly approvalSig: string | null;
}

function strikeSubmissionKey({ threadId, requestId }: StrikeTarget): string {
  return trayCardKey({ kind: "approval", threadId, requestId });
}

interface RawTrail {
  readonly project: string | null;
  readonly owner: string | null | undefined;
  readonly thread: string;
}

interface SelectionAnchor {
  readonly key: string;
  readonly index: number;
  readonly baseSig: string;
  readonly approvalSig: string | null;
  readonly label: string;
  readonly trail: RawTrail;
  readonly pill: string;
  readonly tone: Tone;
}

type DetachedSelection =
  | { readonly reason: "missing"; readonly departedIndex: 0 }
  | {
      readonly reason: "removed" | "changed";
      readonly departedIndex: number;
      readonly label: string;
      readonly trail: RawTrail;
      readonly pill: string;
      readonly tone: Tone;
    };

/** Open panes and the inspected child, except cached projections that have not caught up yet. */
const selectLoadedProjections = (state: CockpitStoreState) =>
  [
    state.activeThread,
    state.inspectedChild.activeThread,
    ...Object.values(state.rootThreadsById),
  ].map((thread) => (thread.warming === true ? null : thread.projection));

/** A batch confirmation is bound to the exact approval set, filter and deck it was armed on. */
interface ArmedStrike {
  readonly id: string;
  readonly fingerprint: string;
  readonly category: TriageCategory;
  readonly destination: string | null;
}

export function AttentionTriageView({ onOpenThread }: AttentionTriageViewProps) {
  const t = useT("approvals");
  // oxlint-disable-next-line hobotnica/no-broad-shell-selector -- the triage queue ranks requests from every thread
  const shell = useCockpitStore((state) => state.shell);
  const telemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const neuralTapeBySeatKey = useCockpitStore((state) => state.neuralTapeBySeatKey);
  const projections = useCockpitStore(useShallow(selectLoadedProjections));
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const focusTarget = useCockpitStore((state) => state.focusNeedsYouTarget);
  const setActiveLens = useCockpitStore((state) => state.setActiveLens);
  const point = useCockpitStore((state) => state.attentionReturnPoint);
  const resume = useCockpitStore((state) => state.returnToInterruptedWork);
  const returnLens = point?.compare ? "council" : point?.activeLens;
  const resumeButton = point ? (
    <button
      type="button"
      className="syn-triage-action syn-triage-return"
      data-return-work=""
      onClick={resume}
    >
      <Undo2 size={14} aria-hidden="true" />
      {returnLens === "council" ? t("Return to Council") : t("Return to interrupted work")}
      <kbd>{SHORTCUT.back}</kbd>
    </button>
  ) : null;
  const listRef = useRef<HTMLOListElement>(null);
  const deckRef = useRef<HTMLDivElement>(null);
  // Counts deliberate jumps. The card scrolls after commit, once a widened filter has rendered it.
  const [scrollRequest, setScrollRequest] = useState(0);
  const handledScrollRequestRef = useRef(0);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- scrolls the committed selection into view once per jump, never again when the lens is revealed
  useLayoutEffect(() => {
    if (handledScrollRequestRef.current === scrollRequest) return;
    handledScrollRequestRef.current = scrollRequest;
    listRef.current
      ?.querySelector<HTMLElement>('[data-triage-index][aria-current="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [scrollRequest]);

  const nowMs = useSharedClock(true, FLATLINE_TICK_MS);

  const rows = useMemo(() => deriveAttentionInbox(shell, t), [shell, t]);
  const stalledSeats = useMemo(
    () => deriveStalledSeats({ telemetryByKey, threadsById: shell.threadsById, nowMs }),
    [nowMs, shell.threadsById, telemetryByKey],
  );
  const items = useMemo<ReadonlyArray<QueueItem>>(
    () => [
      ...rows.map((row) => ({ type: "inbox" as const, key: row.key, row })),
      ...stalledSeats.map((seat) => ({
        type: "stalled" as const,
        key: JSON.stringify(["stalled", seat.key]),
        seat,
      })),
    ],
    [rows, stalledSeats],
  );
  const counts = useMemo(
    () => countTriageCategories(rows, stalledSeats.length),
    [rows, stalledSeats.length],
  );
  const [category, setCategory] = useState<TriageCategory>("all");
  const [anchor, setAnchor] = useState<SelectionAnchor | null>(null);
  const [detached, setDetached] = useState<DetachedSelection | null>(null);
  const [checkedByKey, setCheckedByKey] = useState<ReadonlyMap<string, ApprovalTargetSignature>>(
    () => new Map(),
  );
  // Selecting a row in another root unloads this root's projection; its review must outlive that
  // so checks and batches can span roots.
  const [reviews, setReviews] = useState<ReadonlyMap<string, ReviewedApproval>>(() => new Map());
  // Strikes read this ref: an await can resume before React commits.
  const reviewsRef = useRef(reviews);
  const [armed, setArmed] = useState<ArmedStrike | null>(null);
  const [notice, setNotice] = useState<TriageNotice | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);

  // Strike safety reads only details a loaded projection proved; anything else stays manual.
  const candidates = useMemo(
    () =>
      rows
        .map((row) => reviewApproval(row, projections, reviews.get(row.key)))
        .filter((candidate) => candidate !== null),
    [rows, projections, reviews],
  );
  const verdictByKey = useMemo(
    () =>
      new Map<string, ApprovalStrikeVerdict>(
        candidates.map((candidate) => [candidate.key, classifyApprovalStrike(candidate)]),
      ),
    [candidates],
  );
  const candidateByKey = useMemo(
    () => new Map(candidates.map((candidate) => [candidate.key, candidate])),
    [candidates],
  );
  const batches = useMemo(
    () =>
      groupCommandApprovalBatches(
        candidates.filter((candidate) => !candidate.resolved),
        t,
      ),
    [candidates, t],
  );
  const isCandidateChecked = (key: string) =>
    isCheckCurrent(checkedByKey.get(key), candidateByKey.get(key));
  const checked = candidates.filter((candidate) => isCandidateChecked(candidate.key));
  const syncingThreadIds = useCockpitStore(
    useShallow((state) =>
      candidates.flatMap(({ threadId }) =>
        isAwaitingRequestSync(state, threadId) ? [threadId] : [],
      ),
    ),
  );
  const isAnySyncing = (targets: ReadonlyArray<{ readonly threadId: string }>) =>
    targets.some((target) => syncingThreadIds.includes(target.threadId));

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- remembers reviews before their projection unloads and forgets checks whose request changed, so an earlier check can never come back
  useEffect(() => {
    reviewsRef.current = retainReviews(reviewsRef.current, candidates);
    // The loaded projection may be the only copy of this review; both maps keep identity once settled.
    setReviews(reviewsRef.current);
    setCheckedByKey((current) => reconcileChecks(current, candidateByKey));
  }, [candidateByKey, candidates]);

  const rawTrailOf = (item: QueueItem): RawTrail => {
    if (item.type === "inbox") {
      const { row } = item;
      return {
        project: shell.projectsById[row.thread.projectId]?.title ?? null,
        owner: row.destination === row.thread.id ? null : shell.threadsById[row.destination]?.title,
        thread: row.thread.title,
      };
    }
    const owner = shell.threadsById[item.seat.owningThreadId];
    return {
      project: owner ? (shell.projectsById[owner.projectId]?.title ?? null) : null,
      owner: owner?.title,
      thread: item.seat.title,
    };
  };

  const resolveTrail = (raw: RawTrail): readonly [string, string | null | undefined, string] => [
    raw.project ?? t(UNKNOWN_PROJECT),
    raw.owner,
    raw.thread,
  ];

  const makeAnchor = (item: QueueItem, index: number): SelectionAnchor => {
    const meta = metaOf(item);
    return {
      key: item.key,
      index,
      baseSig: itemBaseSignature(item),
      approvalSig:
        item.type === "inbox" && item.row.action?.kind === "approval"
          ? (candidateByKey.get(item.key)?.approvalSig ?? null)
          : null,
      label: item.type === "inbox" ? item.row.label : item.seat.title,
      trail: rawTrailOf(item),
      pill: meta.pill,
      tone: meta.tone,
    };
  };

  // Focus requests that were pending when Triage opened, or that arrive while it is open, pick
  // their exact row instead of the oldest one.
  const [seenFocusNonce, setSeenFocusNonce] = useState(
    () => useCockpitStore.getState().consumedFocusNeedsYouNonce,
  );
  let focusJumped = false;
  if (focusTarget.nonce > seenFocusNonce) {
    setSeenFocusNonce(focusTarget.nonce);
    const row = findFocusedRow(rows, focusTarget);
    if (row) setScrollRequest((count) => count + 1);
    if (row === null && !focusTargetMatchesKey(focusTarget, anchor?.key ?? null)) {
      setNotice({ copy: "The request you opened was already resolved." });
      setDetached({ reason: "missing", departedIndex: 0 });
      setAnchor(null);
      setArmed(null);
      focusJumped = true;
    } else if (
      row !== null &&
      row !== undefined &&
      (detached !== null || row.key !== anchor?.key)
    ) {
      const visible = matchesTriageCategory(row, category);
      const queue = visible ? items.filter((item) => matchesItem(item, category)) : items;
      if (!visible) setCategory("all");
      const nextIndex = queue.findIndex((item) => item.key === row.key);
      const targetItem = nextIndex >= 0 ? queue[nextIndex] : undefined;
      if (targetItem !== undefined) {
        setDetached(null);
        setNotice(null);
        setAnchor(makeAnchor(targetItem, nextIndex));
        focusJumped = true;
      }
    }
  }
  const filtered = useMemo(
    () => items.filter((item) => matchesItem(item, category)),
    [items, category],
  );

  // An external removal or in-place replacement detaches selection instead of promoting a
  // successor, so neither keyboard strikes nor deck clicks can hit an unreviewed request.
  let selectedIndex = -1;
  let effectiveDetached = detached;
  if (!focusJumped) {
    if (anchor !== null) {
      const keyedIndex = filtered.findIndex((item) => item.key === anchor.key);
      if (keyedIndex === -1) {
        effectiveDetached = {
          reason: "removed",
          departedIndex: anchor.index,
          label: anchor.label,
          trail: anchor.trail,
          pill: anchor.pill,
          tone: anchor.tone,
        };
        setAnchor(null);
        setDetached(effectiveDetached);
        setArmed(null);
        setNotice(null);
      } else {
        const currentItem = filtered[keyedIndex]!;
        const currentBaseSig = itemBaseSignature(currentItem);
        const currentApprovalSig =
          currentItem.type === "inbox" && currentItem.row.action?.kind === "approval"
            ? (candidateByKey.get(currentItem.key)?.approvalSig ?? null)
            : null;
        const replacedInPlace =
          currentBaseSig !== anchor.baseSig ||
          (anchor.approvalSig !== null && currentApprovalSig !== anchor.approvalSig);
        if (replacedInPlace) {
          effectiveDetached = {
            reason: "changed",
            departedIndex: keyedIndex,
            label: anchor.label,
            trail: anchor.trail,
            pill: anchor.pill,
            tone: anchor.tone,
          };
          setAnchor(null);
          setDetached(effectiveDetached);
          setArmed(null);
          setNotice(null);
        } else {
          selectedIndex = keyedIndex;
          if (
            anchor.index !== keyedIndex ||
            (anchor.approvalSig === null && currentApprovalSig !== null)
          ) {
            setAnchor({
              ...anchor,
              index: keyedIndex,
              approvalSig: currentApprovalSig ?? anchor.approvalSig,
            });
          }
        }
      }
    } else if (effectiveDetached === null && filtered.length > 0) {
      selectedIndex = 0;
      setAnchor(makeAnchor(filtered[0]!, 0));
    }
  }
  const selectedItem = selectedIndex >= 0 ? (filtered[selectedIndex] ?? null) : null;
  const selectedRow = selectedItem?.type === "inbox" ? selectedItem.row : null;
  const selectedSeat = selectedItem?.type === "stalled" ? selectedItem.seat : null;
  const selectedKey = selectedItem?.key ?? null;
  const candidateIndex =
    effectiveDetached !== null && filtered.length > 0
      ? Math.min(effectiveDetached.departedIndex, filtered.length - 1)
      : -1;
  const candidateItem = candidateIndex >= 0 ? (filtered[candidateIndex] ?? null) : null;

  const selectItem = (item: QueueItem, index: number) => {
    setDetached(null);
    setNotice(null);
    setAnchor(makeAnchor(item, index));
    setScrollRequest((count) => count + 1);
  };

  const toggleChecked = (key: string) => {
    const candidate = candidateByKey.get(key);
    if (!candidate || candidate.resolved) return;
    setArmed(null);
    setCheckedByKey((current) => {
      const next = new Map(current);
      if (isCheckCurrent(next.get(key), candidate)) next.delete(key);
      else next.set(key, { baseSig: candidate.baseSig, approvalSig: candidate.approvalSig });
      return next;
    });
  };

  /** The targets that are still exactly what the operator reviewed, per the current store. */
  const verifyTargets = (
    targets: ReadonlyArray<StrikeTarget>,
    decision: WireProviderApprovalDecision,
  ): ReadonlyArray<ReviewedApproval> => {
    const state = useCockpitStore.getState();
    const loaded = selectLoadedProjections(state);
    const liveRowsByKey = new Map(deriveAttentionInbox(state.shell).map((row) => [row.key, row]));
    return targets.flatMap((target) => {
      if (isSyntheticRequestId(target.requestId)) return [];
      if (isAwaitingRequestSync(state, target.threadId)) return [];
      const row = liveRowsByKey.get(target.key);
      const live = row ? reviewApproval(row, loaded, reviewsRef.current.get(target.key)) : null;
      if (!matchesReviewedTarget(target, live)) return [];
      if (decision === "accept") {
        const verdict = classifyApprovalStrike(live);
        if (
          !verdict.safe ||
          verdict.requestId !== target.requestId ||
          verdict.command !== target.command
        ) {
          return [];
        }
      }
      return [live];
    });
  };

  const refuseChangedStrike = () => {
    setArmed(null);
    setNotice({
      copy: "That request is no longer pending or changed. Review the queue before deciding.",
    });
  };

  /** Refuses the whole set while any target is still catching up, keeping every check. */
  const refuseSyncing = (threadIds: ReadonlyArray<string>): boolean => {
    const state = useCockpitStore.getState();
    if (!threadIds.some((threadId) => isAwaitingRequestSync(state, threadId))) return false;
    setArmed(null);
    setNotice({ error: syncingRequestRefusalMessage() });
    return true;
  };

  const respond = async (
    targets: ReadonlyArray<StrikeTarget>,
    decision: WireProviderApprovalDecision,
  ) => {
    // Re-verify live eligibility against the current store right before dispatch so a stale or
    // substituted request never receives an unintended decision.
    const state = useCockpitStore.getState();
    // The shared lock is synchronous, so a second press cannot land before React commits, and a
    // decision already in flight from a tray card or the palette is never sent twice.
    const submissions = approvalSubmissions.getState();
    const nonPending = targets.filter(
      (target) => submissions[strikeSubmissionKey(target)]?.busy !== true,
    );
    if (nonPending.length === 0) return;
    const targetThreadIds = nonPending.map((target) => target.threadId);
    if (refuseSyncing(targetThreadIds)) return;
    let live = verifyTargets(nonPending, decision);
    if (live.length === 0 || (nonPending.length > 1 && live.length !== nonPending.length)) {
      refuseChangedStrike();
      return;
    }
    const keys = live.map((target) => target.key);
    const release = holdApprovalSubmissions(nonPending.map(strikeSubmissionKey));
    setArmed(null);
    setNotice(null);

    // A retained review no longer streams updates, so approving on it needs a fresh read first.
    const loadedThreadIds = new Set(
      selectLoadedProjections(state).map((projection) => projection?.thread.id),
    );
    const retained =
      decision === "accept" ? live.filter((target) => !loadedThreadIds.has(target.threadId)) : [];
    if (retained.length > 0) {
      const outdated = new Set<string>();
      try {
        await Promise.all(
          retained.map(async (review) => {
            const { item } = await state.getTurnItem(review.threadId, review.item!.id);
            const thread = useCockpitStore.getState().shell.threadsById[review.threadId];
            if (!confirmsReview(review, item, thread)) outdated.add(review.key);
          }),
        );
      } catch (error) {
        release();
        setNotice({ error: error instanceof Error ? error.message : String(error) });
        return;
      }
      if (refuseSyncing(targetThreadIds)) {
        release();
        return;
      }
      const verified = verifyTargets(nonPending, decision);
      if (outdated.size > 0 || verified.length !== live.length) {
        release();
        reviewsRef.current = new Map([...reviewsRef.current].filter(([key]) => !outdated.has(key)));
        setReviews(reviewsRef.current);
        refuseChangedStrike();
        return;
      }
      live = verified;
    }

    const results = await Promise.allSettled(
      live.map((target) =>
        state.dispatchCommand({
          type: "runtime-request.respond",
          commandId: newClientId("cmd"),
          threadId: target.threadId,
          requestId: target.requestId,
          decision,
        }),
      ),
    );
    const failed = results.filter((result) => result.status === "rejected").length;
    release();
    setCheckedByKey((current) => {
      const next = new Map(current);
      for (const key of keys) next.delete(key);
      return next;
    });
    if (failed > 0) {
      setNotice({
        copy:
          decision === "decline"
            ? "{failed} of {total} denials failed."
            : "{failed} of {total} approvals failed.",
        values: { failed, total: live.length },
      });
    }
  };

  const strikeTargetOf = (key: string): StrikeTarget | null => {
    const verdict = verdictByKey.get(key);
    const candidate = candidateByKey.get(key);
    if (!verdict?.safe || !candidate || candidate.resolved) return null;
    return {
      key,
      threadId: candidate.threadId,
      requestId: verdict.requestId,
      command: verdict.command,
      approvalSig: candidate.approvalSig,
      baseSig: candidate.baseSig,
    };
  };

  // A projection or shell frame can precede the next React commit, including mid-click.
  const isApprovalCurrent = (cardKey: string) => {
    const state = useCockpitStore.getState();
    if (state.activeLens !== "triage" || state.activeThreadId !== activeThreadId) return false;
    const row = deriveAttentionInbox(state.shell).find(
      (candidate) => trayCardKeyOfRow(candidate) === cardKey,
    );
    if (!row || isAwaitingRequestSync(state, row.thread.id)) return false;
    const reviewed = candidateByKey.get(row.key);
    return (
      reviewed !== undefined &&
      matchesReviewedTarget(
        reviewed,
        reviewApproval(row, selectLoadedProjections(state), reviewsRef.current.get(row.key)),
      )
    );
  };

  const selectedCardKey = selectedRow === null ? null : trayCardKeyOfRow(selectedRow);
  // One-key strikes act only on what the operator sees: the deck's single card, this request.
  const deckShowsSelected = () => deckShowsOnly(deckRef.current, selectedCardKey);

  const approveSelected = () => {
    if (selectedItem?.type !== "inbox" || selectedRow?.action?.kind !== "approval") return;
    if (refuseSyncing([selectedRow.thread.id])) return;
    const verdict = verdictByKey.get(selectedRow.key);
    if (!verdict?.safe) {
      setNotice({ copy: STRIKE_BLOCK_NOTICE[verdict?.reason ?? "unverified"] });
      return;
    }
    if (!deckShowsSelected()) {
      setNotice({ copy: STRIKE_BLOCK_NOTICE.deck_mismatch });
      return;
    }
    const target = strikeTargetOf(selectedRow.key);
    if (target !== null) {
      void respond([target], "accept");
    }
  };

  const denySelected = () => {
    if (selectedItem?.type !== "inbox" || selectedRow?.action?.kind !== "approval") return;
    const requestId = selectedRow.action.id;
    if (isSyntheticRequestId(requestId)) {
      setNotice({ copy: STRIKE_BLOCK_NOTICE.unverified });
      return;
    }
    if (!deckShowsSelected()) {
      setNotice({ copy: STRIKE_BLOCK_NOTICE.deck_mismatch });
      return;
    }
    void respond(
      [
        {
          key: selectedRow.key,
          threadId: selectedRow.thread.id,
          requestId,
          command: null,
          baseSig: itemBaseSignature(selectedItem),
          approvalSig: candidateByKey.get(selectedRow.key)?.approvalSig ?? null,
        },
      ],
      "decline",
    );
  };

  const armFor = (id: string, targets: ReadonlyArray<StrikeTarget>): ArmedStrike => ({
    id,
    fingerprint: fingerprintApprovalStrikes(targets),
    category,
    destination: activeThreadId,
  });
  const isArmed = (id: string, targets: ReadonlyArray<StrikeTarget>) => {
    if (armed?.id !== id) return false;
    const current = armFor(id, targets);
    return (
      armed.fingerprint === current.fingerprint &&
      armed.category === current.category &&
      armed.destination === current.destination
    );
  };

  /**
   * Approves a batch, asking for a second press when it is larger than the confirm threshold. The
   * second press fires only for the exact set that was armed, under the same filter and deck.
   */
  const strikeBatch = (id: string, targets: ReadonlyArray<StrikeTarget>) => {
    if (targets.length === 0 || refuseSyncing(targets.map((target) => target.threadId))) return;
    if (requiresBatchConfirm(targets.length) && !isArmed(id, targets)) {
      setArmed(armFor(id, targets));
      return;
    }
    void respond(targets, "accept");
  };

  /** Steps the queue to the row a tray card resolves, widening the filter when it hides it. */
  const selectTrayCard = (cardKey: string) => {
    const matches = (item: QueueItem) =>
      item.type === "inbox" && trayCardKeyOfRow(item.row) === cardKey;
    const index = filtered.findIndex(matches);
    if (index >= 0) {
      selectItem(filtered[index]!, index);
      return;
    }
    const allIndex = items.findIndex(matches);
    if (allIndex < 0) {
      setNotice({
        copy: "That card is not in the triage queue. Open it in Synapse to resolve it.",
      });
      return;
    }
    setCategory("all");
    selectItem(items[allIndex]!, allIndex);
  };

  const runRecovery = async (seat: StalledSeat, action: "steer" | "stop" | "resume") => {
    if (recoveryBusy) return;
    const state = useCockpitStore.getState();
    if (action !== "stop" && (seat.origin !== "app_owned" || seat.childThreadId === null)) {
      setNotice({ copy: "Provider-native seats can only be stopped from the cockpit." });
      return;
    }
    // Stale telemetry can outlive the child run: a steer must land on the same live run.
    const steer =
      action === "steer"
        ? checkStalledSeatSteer(seat, {
            telemetryByKey: state.subagentTelemetryByKey,
            threadsById: state.shell.threadsById,
          })
        : null;
    if (steer !== null && !steer.ok) {
      setNotice({ copy: STEER_BLOCK_NOTICE[steer.reason], values: { title: seat.title } });
      return;
    }
    const entry = state.subagentTelemetryByKey[seat.key];
    const child =
      seat.childThreadId === null ? undefined : state.shell.threadsById[seat.childThreadId];
    const seatStillLive =
      entry !== undefined &&
      entry.completedAtMs === null &&
      entry.workState !== "paused" &&
      entry.subagentId === seat.subagentId &&
      entry.owningThreadId === seat.owningThreadId &&
      entry.childThreadId === seat.childThreadId &&
      entry.origin === seat.origin &&
      (child?.activeRunId ?? null) === seat.childRunId;
    if (!seatStillLive) {
      setNotice({
        copy: "That stalled seat is no longer live or changed. Review the queue before recovering.",
      });
      return;
    }
    setRecoveryBusy(true);
    setNotice(null);
    try {
      if (action === "stop") {
        await state.stopSubagent(seat.owningThreadId, {
          subagentId: seat.subagentId,
          childThreadId: seat.childThreadId,
          runId: resolveSeatRunId(seat),
        });
        setNotice({ copy: "Stop sent to {title}.", values: { title: seat.title } });
      } else {
        const childThreadId = seat.childThreadId!;
        // Only an explicit Resume may start a new run; Steer targets the verified live run.
        const activeRunId =
          steer?.ok === true
            ? steer.runId
            : (state.shell.threadsById[childThreadId]?.activeRunId ?? null);
        await state.dispatchCommand(
          buildMessageDispatch(childThreadId, activeRunId, {
            text: action === "steer" ? STEER_STATUS_TEXT : RESUME_TEXT,
            attachments: [],
            modelSelection: null,
            freshContext: false,
            intent: activeRunId === null ? "send" : "steer",
          }),
        );
        setNotice({
          copy: action === "steer" ? "Asked {title} for status." : "Resumed {title}.",
          values: { title: seat.title },
        });
      }
    } catch (error) {
      setNotice({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      setRecoveryBusy(false);
    }
  };

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      isImeOrEditableKeyEvent(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      isTopmostLayerOpen(useCockpitStore.getState())
    ) {
      return;
    }
    // Match printable ASCII logically and non-Latin layouts (e.g. Serbian Cyrillic) by physical
    // code, keeping Caps Lock uppercase distinct from Shift-gated recovery chords.
    const recoveryAction = event.shiftKey
      ? RECOVERY_SHORTCUTS.find(([letter, code]) => matchesLetterShortcut(event, letter, code))?.[2]
      : undefined;
    if (recoveryAction !== undefined) {
      if (effectiveDetached !== null) {
        event.preventDefault();
        if (event.repeat) return;
        setNotice({ copy: detachedActionNotice(effectiveDetached.reason) });
        return;
      }
      if (selectedSeat === null) return;
      event.preventDefault();
      // A held key auto-repeats; mutating strikes fire once per physical press.
      if (event.repeat) return;
      void runRecovery(selectedSeat, recoveryAction);
      return;
    }
    const strikeKind = !event.shiftKey
      ? STRIKE_SHORTCUTS.find(([letter, code]) => matchesLetterShortcut(event, letter, code))?.[2]
      : undefined;
    if (strikeKind !== undefined) {
      if (effectiveDetached !== null) {
        event.preventDefault();
        if (event.repeat) return;
        setNotice({ copy: detachedActionNotice(effectiveDetached.reason) });
        return;
      }
      if (selectedRow?.action?.kind !== "approval") return;
      event.preventDefault();
      if (event.repeat) return;
      if (strikeKind === "approve") approveSelected();
      else if (strikeKind === "deny") denySelected();
      else toggleChecked(selectedRow.key);
      return;
    }
    const isDown =
      (!event.shiftKey && matchesLetterShortcut(event, "j", "KeyJ")) || event.key === "ArrowDown";
    const isUp =
      (!event.shiftKey && matchesLetterShortcut(event, "k", "KeyK")) || event.key === "ArrowUp";
    const digitJump = matchDigitJump(event);
    if (!isDown && !isUp && digitJump === null) return;
    if (effectiveDetached !== null && event.repeat) {
      event.preventDefault();
      return;
    }
    let next: number | null = null;
    if (isDown) {
      next =
        effectiveDetached !== null
          ? Math.min(effectiveDetached.departedIndex, filtered.length - 1)
          : Math.min(selectedIndex + 1, filtered.length - 1);
    } else if (isUp) {
      next =
        effectiveDetached !== null
          ? Math.max(Math.min(effectiveDetached.departedIndex, filtered.length) - 1, 0)
          : Math.max(selectedIndex - 1, 0);
    } else {
      next = digitJump;
    }
    if (next === null || next < 0 || next >= filtered.length) return;
    event.preventDefault();
    const item = filtered[next];
    if (!item) return;
    selectItem(item, next);
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => handleKeyDown(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  // The deck mounts only once the destination's projection has streamed in (or the thread is
  // known unavailable), so NeedsYouTray never renders a blank card for the previous thread.
  const deckDestination = selectedRow?.destination ?? null;
  const hydrated = useCockpitStore(
    (state) =>
      deckDestination !== null &&
      state.activeThreadId === deckDestination &&
      state.activeThread.threadId === deckDestination &&
      (state.activeThread.projection?.thread.id === deckDestination ||
        state.activeThread.unavailable),
  );

  const stageRef = useRef<HTMLElement | null>(null);
  const prevSelectedKeyRef = useRef<string | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- hydrates the selected item's destination thread in the shared store and points NeedsYouTray at its exact card
  useEffect(() => {
    const prev = prevSelectedKeyRef.current;
    prevSelectedKeyRef.current = selectedKey;
    if (prev !== null && selectedKey !== null && prev !== selectedKey) {
      triggerHudImpulse(stageRef.current, "warn", "flash");
    }
    if (selectedKey === null) return;
    const state = useCockpitStore.getState();
    const row = deriveAttentionInbox(state.shell).find(
      (candidate) => candidate.key === selectedKey,
    );
    if (!row || row.backgroundTask) return;
    if (row.destination !== state.activeThreadId) {
      state.selectThread(row.destination, { keepLens: true });
    }
    state.requestFocusNeedsYou(row.focus);
  }, [selectedKey]);

  if (items.length === 0) {
    return (
      <div className="syn-triage-root syn-topo-canvas" data-slot="attention-triage">
        <div className="syn-triage-zero" role="status">
          <span className="syn-triage-zero-orb" aria-hidden="true">
            <ShieldCheck className="h-8 w-8" />
          </span>
          <p className="syn-triage-zero-title">{t("INBOX ZERO · ALL FLEET SIGNALS CLEAR")}</p>
          <p className="text-xs text-[var(--ink-muted)]">
            {t("No approvals, secrets, questions or paused seats are waiting on you.")}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              className="syn-triage-action"
              onClick={() =>
                returnLens === "constellation" ? resume() : setActiveLens("constellation")
              }
            >
              <Network className="h-3.5 w-3.5" aria-hidden="true" />
              {t("Return to Constellation")}
            </button>
            <button
              type="button"
              className="syn-triage-action"
              data-variant="brand"
              onClick={() => (returnLens === "synapse" ? resume() : setActiveLens("synapse"))}
            >
              <Activity className="h-3.5 w-3.5" aria-hidden="true" />
              {t("Return to Synapse")}
            </button>
            {returnLens !== "synapse" && returnLens !== "constellation" ? resumeButton : null}
          </div>
        </div>
      </div>
    );
  }

  const summary = selectedRow ? deriveTriageBlastRadius(selectedRow, shell, t) : null;
  const selectedMeta = selectedItem ? metaOf(selectedItem) : OVERFLOW_META;
  const isSecret = selectedRow?.action?.kind === "secret";

  const openInSynapse = () => {
    if (!selectedRow) return;
    if (onOpenThread) onOpenThread(selectedRow.destination);
    else useCockpitStore.getState().selectThread(selectedRow.destination);
    // Selecting a different root thread clears the focus target, so it is re-requested afterwards.
    if (!selectedRow.backgroundTask)
      useCockpitStore.getState().requestFocusNeedsYou(selectedRow.focus);
  };

  const checkedTargets = checked.flatMap((candidate) => {
    const target = strikeTargetOf(candidate.key);
    return target === null ? [] : [target];
  });
  const heldCount = checked.length - checkedTargets.length;
  const batchTargets = (batch: CommandApprovalBatch): ReadonlyArray<StrikeTarget> =>
    batch.strikes.map((strike) => strikeTargetOf(strike.key)).filter((target) => target !== null);
  const armedTargets =
    armed === null
      ? null
      : armed.id === "selection"
        ? checkedTargets
        : (() => {
            const batch = batches.find((candidate) => candidate.id === armed.id);
            return batch?.kind === "identical" ? batchTargets(batch) : null;
          })();
  // Any change to the armed set, its eligibility, the filter or the deck disarms the confirmation.
  if (armed !== null && (armedTargets === null || !isArmed(armed.id, armedTargets))) {
    setArmed(null);
  }
  const strikeLabel = (id: string, targets: ReadonlyArray<StrikeTarget>) =>
    t(isArmed(id, targets) ? "CONFIRM APPROVE {count}" : "APPROVE {count}", {
      count: targets.length,
    });

  const seatProject = (seat: StalledSeat) => {
    const owner = shell.threadsById[seat.owningThreadId];
    return (owner ? shell.projectsById[owner.projectId]?.title : undefined) ?? t(UNKNOWN_PROJECT);
  };
  const rowTrail = (
    row: AttentionInboxRow,
  ): readonly [string, string | null | undefined, string] => [
    shell.projectsById[row.thread.projectId]?.title ?? t(UNKNOWN_PROJECT),
    row.destination === row.thread.id ? null : shell.threadsById[row.destination]?.title,
    row.thread.title,
  ];
  const seatTrail = (seat: StalledSeat): readonly [string, string | undefined, string] => [
    seatProject(seat),
    shell.threadsById[seat.owningThreadId]?.title,
    seat.title,
  ];
  const projectCount = new Set(
    items.map((item) =>
      item.type === "inbox"
        ? item.row.thread.projectId
        : (shell.threadsById[item.seat.owningThreadId]?.projectId ?? null),
    ),
  ).size;

  return (
    <div className="syn-triage-root syn-topo-canvas" data-slot="attention-triage">
      <div className="syn-triage">
        <aside className="syn-triage-queue" aria-label={t("Priority queue")}>
          <div className="syn-triage-queue-head">
            <span className="syn-triage-heading">{t("Priority queue")}</span>
            <span className="syn-triage-count" data-triage-pending={items.length}>
              <strong>{items.length}</strong> {t("pending")}
            </span>
            {projectCount > 1 ? (
              <span className="syn-triage-heading" data-triage-projects={projectCount}>
                {t("across {count} projects", { count: projectCount })}
              </span>
            ) : null}
          </div>
          {resumeButton}
          <div role="tablist" aria-label={t("Triage filters")} className="syn-triage-tabs">
            {TRIAGE_CATEGORIES.map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={category === id}
                className="syn-triage-tab"
                data-category={id}
                onClick={() => {
                  const nextFiltered = items.filter((item) => matchesItem(item, id));
                  setCategory(id);
                  if (effectiveDetached !== null) return;
                  if (anchor !== null) {
                    const kept = nextFiltered.findIndex((item) => item.key === anchor.key);
                    if (kept >= 0) {
                      setAnchor({ ...anchor, index: kept });
                      return;
                    }
                  }
                  setAnchor(nextFiltered.length > 0 ? makeAnchor(nextFiltered[0]!, 0) : null);
                }}
              >
                {`${t(CATEGORY_LABELS[id])} (${counts[id]})`}
              </button>
            ))}
          </div>

          {batches.length > 0 || checked.length > 0 ? (
            <section className="syn-triage-batches" aria-label={t("Batch strikes")}>
              {batches.map((batch) => {
                if (batch.kind === "discovery") {
                  return (
                    <div
                      key={batch.id}
                      className="syn-triage-discovery"
                      role="group"
                      aria-label={t("{count} similar {prefix} commands to review", {
                        count: batch.strikes.length,
                        prefix: batch.prefix,
                      })}
                      data-discovery-prefix={batch.prefix}
                    >
                      <span className="syn-triage-batch-label" title={batch.prefix}>
                        {batch.label}
                      </span>
                      <ul className="syn-triage-discovery-list">
                        {batch.strikes.map((strike) => {
                          const seat = shell.threadsById[strike.threadId]?.title ?? strike.threadId;
                          const isChecked = isCandidateChecked(strike.key);
                          return (
                            <li
                              key={strike.key}
                              className="syn-triage-discovery-item"
                              data-discovery-request={strike.requestId}
                            >
                              <button
                                type="button"
                                role="checkbox"
                                aria-checked={isChecked}
                                aria-label={t("Select {command} from {seat} for review", {
                                  command: strike.command,
                                  seat,
                                })}
                                className="syn-triage-check"
                                onClick={() => toggleChecked(strike.key)}
                              />
                              <span className="syn-triage-discovery-body">
                                <code className="syn-triage-cmd">{strike.command}</code>
                                <span className="syn-triage-discovery-meta">
                                  {`${seat} · ${strike.checkout ?? t("main checkout")}`}
                                </span>
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                      <p className="syn-triage-discovery-hint">
                        {t("These may differ. Review each, select it, then approve the selection.")}
                      </p>
                    </div>
                  );
                }
                const targets = batchTargets(batch);
                const command = batch.strikes[0]!.command;
                return (
                  <div
                    key={batch.id}
                    className="syn-triage-batch"
                    data-batch-command={command}
                    data-batch-prefix={batch.prefix}
                  >
                    <span className="syn-triage-discovery-body">
                      <span className="syn-triage-batch-label">{batch.label}</span>
                      <code className="syn-triage-cmd">{command}</code>
                      <span className="syn-triage-discovery-meta">
                        {batch.strikes[0]!.checkout ?? t("main checkout")}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="hud-strike-btn"
                      data-size="sm"
                      data-variant={isArmed(batch.id, targets) ? "session" : "approve"}
                      data-batch-strike={command}
                      disabled={isAnySyncing(targets)}
                      aria-label={`${strikeLabel(batch.id, targets)}: ${command}`}
                      onClick={() => strikeBatch(batch.id, targets)}
                    >
                      {strikeLabel(batch.id, targets)}
                    </button>
                  </div>
                );
              })}
              {checked.length > 0 ? (
                <div className="syn-triage-batch" data-selection-strike="">
                  <span className="syn-triage-batch-label">
                    {t("▣ {count} SELECTED", { count: checked.length })}
                    {heldCount > 0
                      ? ` · ${t("{count} held for the deck", { count: heldCount })}`
                      : ""}
                  </span>
                  <span className="flex items-center gap-1.5">
                    {checkedTargets.length > 0 ? (
                      <button
                        type="button"
                        className="hud-strike-btn"
                        data-size="sm"
                        data-variant={isArmed("selection", checkedTargets) ? "session" : "approve"}
                        disabled={isAnySyncing(checked)}
                        aria-label={t("{label}: selected approvals", {
                          label: strikeLabel("selection", checkedTargets),
                        })}
                        onClick={() => strikeBatch("selection", checkedTargets)}
                      >
                        {strikeLabel("selection", checkedTargets)}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="hud-strike-btn"
                      data-size="sm"
                      data-variant="deny"
                      disabled={isAnySyncing(checked)}
                      aria-label={t("DENY {count}: selected approvals", {
                        count: checked.length,
                      })}
                      onClick={() =>
                        void respond(
                          checked.map((candidate) => ({
                            key: candidate.key,
                            threadId: candidate.threadId,
                            requestId: candidate.requestId,
                            command: null,
                            approvalSig: candidate.approvalSig,
                            baseSig: candidate.baseSig,
                          })),
                          "decline",
                        )
                      }
                    >
                      {t("DENY {count}", { count: checked.length })}
                    </button>
                  </span>
                </div>
              ) : null}
            </section>
          ) : null}

          <ol ref={listRef} className="syn-triage-list" aria-label={t("Attention items")}>
            {filtered.length === 0 ? (
              <li role="status" className="px-2 py-3 text-xs text-[var(--ink-muted)]">
                {t("Nothing pending in this filter.")}
              </li>
            ) : null}
            {filtered.map((item, index) => {
              const meta = metaOf(item);
              const isApproval = item.type === "inbox" && item.row.action?.kind === "approval";
              const isChecked = isCandidateChecked(item.key);
              const isCurrent = index === selectedIndex;
              const label = item.type === "inbox" ? item.row.label : item.seat.title;
              return (
                <li
                  key={item.key}
                  className="syn-triage-row"
                  data-checkable={isApproval ? "true" : undefined}
                >
                  {isApproval ? (
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={isChecked}
                      aria-label={t("Select {label} for a batch strike", { label })}
                      className="syn-triage-check"
                      onClick={() => toggleChecked(item.key)}
                    />
                  ) : null}
                  <button
                    type="button"
                    className="syn-triage-card"
                    data-tone={meta.tone}
                    data-triage-index={index}
                    data-triage-kind={item.type === "stalled" ? "stalled" : undefined}
                    aria-current={isCurrent ? "true" : undefined}
                    onClick={() => selectItem(item, index)}
                  >
                    <span className="syn-triage-kbd" aria-hidden="true">
                      {index < 9 ? index + 1 : "·"}
                    </span>
                    <span className="flex min-w-0 flex-col gap-1">
                      <span className="flex min-w-0 items-center justify-between gap-2">
                        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="syn-triage-pill">{t(meta.pill)}</span>
                          {isCurrent ? (
                            <span className="syn-triage-current" aria-hidden="true">
                              {t("Current")}
                            </span>
                          ) : null}
                        </span>
                        {item.type === "inbox" ? (
                          <WaitTimer row={item.row} />
                        ) : (
                          <span className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
                            {formatFlatlineDuration(item.seat.flatlineMs, t)}
                          </span>
                        )}
                      </span>
                      <span className="syn-triage-card-label">{label}</span>
                      <OwnerTrail
                        segments={item.type === "inbox" ? rowTrail(item.row) : seatTrail(item.seat)}
                      />
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
          <p
            className="syn-triage-footer"
            data-triage-hint={effectiveDetached !== null ? "selection-required" : "active"}
          >
            {t("J/K Navigate · 1-9 Jump · Esc Return")}
            <br />
            {effectiveDetached !== null
              ? t("Select a request before pressing A, D, X or recovery keys")
              : t("A Approve · D Deny · X Select · ⇧S Steer · ⇧K Stop · ⇧R Resume")}
          </p>
        </aside>

        <section ref={stageRef} className="syn-triage-stage" aria-label={t("Deep context stage")}>
          {notice ? (
            <p role="status" className="syn-triage-notice">
              {"error" in notice ? notice.error : t(notice.copy, notice.values)}
            </p>
          ) : null}
          {selectedRow && summary ? (
            <>
              <header className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-center gap-2" data-tone={selectedMeta.tone}>
                    <span className="syn-triage-pill">{t(selectedMeta.pill)}</span>
                    <WaitTimer row={selectedRow} />
                  </div>
                  <h2 className="syn-triage-title">{selectedRow.label}</h2>
                  <nav aria-label={t("Provenance")}>
                    <ol className="syn-triage-breadcrumb">
                      {summary.provenancePath.map((segment, index) => (
                        <li key={segment} className="flex min-w-0 items-center gap-1">
                          {index > 0 ? (
                            <ChevronRight
                              className="h-3 w-3 shrink-0 text-[var(--ink-muted)]"
                              aria-hidden="true"
                            />
                          ) : null}
                          <span className="truncate">{segment}</span>
                        </li>
                      ))}
                    </ol>
                  </nav>
                </div>
                <button type="button" className="syn-triage-action" onClick={openInSynapse}>
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  {t(selectedRow.backgroundTask ? "Open thread" : "Open in Synapse")}
                </button>
              </header>

              <div className="syn-triage-blast" role="group" aria-label={t("Blast radius")}>
                <div className="syn-triage-radar" data-scope={summary.blastScope}>
                  <BlastRadiusRadar scope={summary.blastScope} size={72} />
                  <span className="syn-triage-radar-label">
                    {t(BLAST_SCOPE_LABEL[summary.blastScope])}
                  </span>
                </div>
                <div className="syn-triage-telemetry">
                  <MetricCard
                    tone={summary.scopeTone}
                    label="Scope"
                    value={summary.scopeLabel}
                    detail={summary.scopeDetail}
                    icon={<FolderGit2 className="h-3 w-3" aria-hidden="true" />}
                  />
                  <MetricCard
                    tone="cyan"
                    label="Origin"
                    value={summary.originLabel}
                    detail={summary.originDetail}
                    icon={<Bot className="h-3 w-3" aria-hidden="true" />}
                  />
                  <MetricCard
                    tone={selectedMeta.tone}
                    label="Policy"
                    value={summary.policyLabel}
                    detail={summary.policyDetail}
                    icon={<ShieldCheck className="h-3 w-3" aria-hidden="true" />}
                    seals={isSecret ? [] : summary.securitySeals}
                  />
                </div>
              </div>

              {isSecret ? (
                <div
                  className="syn-triage-vault"
                  role="group"
                  aria-label={t("Zero-leak secret vault")}
                >
                  <div className="flex items-center gap-3">
                    <span className="syn-triage-vault-lock" aria-hidden="true">
                      <Lock className="h-4 w-4" />
                    </span>
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="syn-triage-metric-value">{t("ZERO-LEAK SECRET VAULT")}</span>
                      <span className="text-xs text-[var(--ink-secondary)]">
                        {t(
                          "Sealed below, the value is written to an owner-only file for the requesting thread and redacted from transcripts and events.",
                        )}
                      </span>
                    </div>
                  </div>
                  <div className="syn-triage-seals">
                    {summary.securitySeals.map((seal) => (
                      <span key={seal} className="syn-triage-pill">
                        {seal}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              {selectedRow.backgroundTask ? null : (
                <div
                  ref={deckRef}
                  className="syn-triage-deck"
                  role="group"
                  aria-label={t("Resolution deck")}
                >
                  <div className="syn-triage-deck-head">
                    <span className="syn-triage-heading">{t("Live resolution deck")}</span>
                    <span
                      className="syn-triage-target"
                      data-triage-target={selectedRow.thread.id}
                      data-tone={selectedMeta.tone}
                    >
                      <span className="syn-triage-heading">{t("Decides for")}</span>
                      <OwnerTrail segments={rowTrail(selectedRow)} />
                    </span>
                  </div>
                  {hydrated ? (
                    <PanelErrorBoundary
                      key={selectedRow.destination}
                      panelName={t("Needs You")}
                      inline={true}
                    >
                      <Suspense fallback={<DeckPlaceholder />}>
                        <NeedsYouTray
                          threadId={selectedRow.destination}
                          activeRequestKey={selectedCardKey}
                          isApprovalCurrent={isApprovalCurrent}
                          onActiveRequestChange={selectTrayCard}
                        />
                      </Suspense>
                    </PanelErrorBoundary>
                  ) : (
                    <DeckPlaceholder />
                  )}
                </div>
              )}
            </>
          ) : selectedSeat ? (
            <StalledSeatStage
              seat={selectedSeat}
              project={seatProject(selectedSeat)}
              owner={shell.threadsById[selectedSeat.owningThreadId]?.title}
              tape={neuralTapeBySeatKey[selectedSeat.key]}
              busy={recoveryBusy}
              onRecover={(action) => void runRecovery(selectedSeat, action)}
            />
          ) : effectiveDetached !== null ? (
            <SelectionRequiredStage
              detached={effectiveDetached}
              departedTrail={
                effectiveDetached.reason === "missing"
                  ? null
                  : resolveTrail(effectiveDetached.trail)
              }
              nextItem={
                candidateItem === null
                  ? null
                  : {
                      label:
                        candidateItem.type === "inbox"
                          ? candidateItem.row.label
                          : candidateItem.seat.title,
                      trail: resolveTrail(rawTrailOf(candidateItem)),
                      pill: metaOf(candidateItem).pill,
                      tone: metaOf(candidateItem).tone,
                    }
              }
              onSelectNext={
                candidateItem === null ? null : () => selectItem(candidateItem, candidateIndex)
              }
            />
          ) : (
            <p role="status" className="text-xs text-[var(--ink-muted)]">
              {t("Pick another filter to see pending items.")}
            </p>
          )}
        </section>
      </div>
    </div>
  );
}

function SelectionRequiredStage({
  detached,
  departedTrail,
  nextItem,
  onSelectNext,
}: {
  readonly detached: DetachedSelection;
  readonly departedTrail: readonly [string, string | null | undefined, string] | null;
  readonly nextItem: {
    readonly label: string;
    readonly trail: readonly [string, string | null | undefined, string];
    readonly pill: string;
    readonly tone: Tone;
  } | null;
  readonly onSelectNext: (() => void) | null;
}) {
  const t = useT("approvals");
  const changed = detached.reason === "changed";
  return (
    <div
      className="syn-triage-detached"
      role="status"
      data-triage-replacement={detached.reason}
      data-tone="gold"
    >
      <div className="flex items-center gap-2">
        <span className="syn-triage-pill">{t("SELECTION REQUIRED")}</span>
      </div>
      <h2 className="syn-triage-title">
        {t(
          changed ? "The selected request changed." : "The selected request is no longer pending.",
        )}
      </h2>
      <p className="text-xs text-[var(--ink-secondary)]">
        {t(
          changed
            ? "One-key decisions and the resolution deck are paused until you review and select a request."
            : "A successor is not selected automatically. Choose a request from the queue before approving, denying or recovering.",
        )}
      </p>

      <div className="syn-triage-detached-grid">
        {detached.reason !== "missing" && departedTrail && (
          <div
            className="syn-triage-detached-card"
            data-triage-departed="true"
            data-tone={detached.tone}
          >
            <span className="syn-triage-heading">{t("Previous request")}</span>
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="syn-triage-pill">{t(detached.pill)}</span>
            </span>
            <span className="syn-triage-card-label">{detached.label}</span>
            <OwnerTrail segments={departedTrail} />
          </div>
        )}

        {nextItem !== null ? (
          <div
            className="syn-triage-detached-card"
            data-triage-successor="true"
            data-tone={nextItem.tone}
          >
            <span className="syn-triage-heading">{t("Next in queue")}</span>
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="syn-triage-pill">{t(nextItem.pill)}</span>
            </span>
            <span className="syn-triage-card-label">{nextItem.label}</span>
            <OwnerTrail segments={nextItem.trail} />
          </div>
        ) : null}
      </div>

      {onSelectNext !== null ? (
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className="syn-triage-action"
            data-triage-select-next="true"
            onClick={onSelectNext}
          >
            {t(changed ? "Review updated request" : "Select next request")}
          </button>
          <span className="text-xs text-[var(--ink-muted)]">
            {t("Or press J, K or 1-9, or click any queue card.")}
          </span>
        </div>
      ) : (
        <p className="text-xs text-[var(--ink-muted)]">
          {t("Pick another filter to see pending items.")}
        </p>
      )}
    </div>
  );
}

function StalledSeatStage({
  seat,
  project,
  owner,
  tape,
  busy,
  onRecover,
}: {
  readonly seat: StalledSeat;
  readonly project: string;
  readonly owner: string | undefined;
  readonly tape: NeuralTape | undefined;
  readonly busy: boolean;
  readonly onRecover: (action: "steer" | "stop" | "resume") => void;
}) {
  const t = useT("approvals");
  const flatline = formatFlatlineDuration(seat.flatlineMs, t);
  const steerable = seat.origin === "app_owned" && seat.childThreadId !== null;
  const path = [project, owner, seat.title].filter(
    (segment): segment is string => typeof segment === "string" && segment.length > 0,
  );
  return (
    <>
      <header className="flex min-w-0 flex-col gap-2">
        <div className="flex items-center gap-2" data-tone="rose">
          <span className="syn-triage-pill">{t(STALLED_META.pill)}</span>
          <span className="font-mono text-2xs text-[var(--ink-muted)]">
            {t("{duration} silent", { duration: flatline })}
          </span>
        </div>
        <h2 className="syn-triage-title">{seat.title}</h2>
        <nav aria-label={t("Provenance")}>
          <ol className="syn-triage-breadcrumb">
            {[...new Set(path)].map((segment, index) => (
              <li key={segment} className="flex min-w-0 items-center gap-1">
                {index > 0 ? (
                  <ChevronRight
                    className="h-3 w-3 shrink-0 text-[var(--ink-muted)]"
                    aria-hidden="true"
                  />
                ) : null}
                <span className="truncate">{segment}</span>
              </li>
            ))}
          </ol>
        </nav>
      </header>

      <div
        className="syn-triage-flatline hud-chamfer"
        role="group"
        aria-label={t("Flatline seat")}
        data-flatline-seat={seat.key}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="syn-triage-flatline-stamp">
            {t("FLATLINE {duration}", { duration: flatline })}
          </span>
          <NeuralTapeSpark
            samples={tape ?? []}
            stalled={true}
            width={168}
            height={24}
            ariaLabel={t("{title} activity tape", { title: seat.title })}
          />
        </div>
        <p className="text-xs text-[var(--ink-secondary)]">
          {t(
            "No turn activity for {duration}. The seat is not waiting on background tasks or another thread, so it may be hung.",
            { duration: flatline },
          )}
        </p>
        <span className="syn-triage-target" data-triage-target={seat.key} data-tone="rose">
          <span className="syn-triage-heading">{t("Acts on")}</span>
          <OwnerTrail segments={[project, owner, seat.title]} />
        </span>
        <div className="hud-strike-actions" role="group" aria-label={t("Operator recovery")}>
          <button
            type="button"
            className="hud-strike-btn"
            data-variant="cyan"
            data-recovery="steer"
            disabled={busy || !steerable}
            aria-keyshortcuts="Shift+S"
            onClick={() => onRecover("steer")}
          >
            <span className="syn-triage-kbd" aria-hidden="true">
              S
            </span>
            {t('Steer "{text}"', { text: STEER_STATUS_TEXT })}
          </button>
          <button
            type="button"
            className="hud-strike-btn"
            data-variant="deny"
            data-recovery="stop"
            disabled={busy}
            aria-keyshortcuts="Shift+K"
            onClick={() => onRecover("stop")}
          >
            <span className="syn-triage-kbd" aria-hidden="true">
              K
            </span>
            {t("Stop")}
          </button>
          <button
            type="button"
            className="hud-strike-btn"
            data-variant="session"
            data-recovery="resume"
            disabled={busy || !steerable}
            aria-keyshortcuts="Shift+R"
            onClick={() => onRecover("resume")}
          >
            <span className="syn-triage-kbd" aria-hidden="true">
              R
            </span>
            {t("Resume")}
          </button>
        </div>
      </div>
    </>
  );
}
