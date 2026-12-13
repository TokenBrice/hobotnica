import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireProviderApprovalDecision,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  Activity,
  Bot,
  ChevronRight,
  ExternalLink,
  FolderGit2,
  Lock,
  Network,
  ShieldCheck,
} from "lucide-react";
import {
  Suspense,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import "../../styles/cyber-hud.css";
import "../../styles/hud-rail.css";
import "../../styles/synaptic-triage.css";
import { deriveAttentionInbox, type AttentionInboxRow } from "../../state/attentionInbox.ts";
import {
  buildMessageDispatch,
  isEditableElement,
  newClientId,
} from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import type { NeuralTape } from "../../state/neuralTape.ts";
import {
  classifyApprovalStrike,
  countTriageCategories,
  deriveStalledSeats,
  deriveTriageBlastRadius,
  formatFlatlineDuration,
  groupCommandApprovalBatches,
  isSyntheticRequestId,
  matchesTriageCategory,
  requiresBatchConfirm,
  TRIAGE_CATEGORIES,
  type ApprovalStrikeBlock,
  type ApprovalStrikeCandidate,
  type ApprovalStrikeVerdict,
  type StalledSeat,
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

const STRIKE_BLOCK_NOTICE: Readonly<Record<ApprovalStrikeBlock, string>> = {
  unverified: "Approval details are not loaded yet. Decide it in the deck below.",
  resolved: "That approval is already resolved.",
  escalated: "Escalated request (full access or push hook). Decide it in the deck below.",
  warned: "An option carries a warning. Decide it in the deck below.",
  no_accept: "This request has no single-turn approve option. Decide it in the deck below.",
};

/** Re-evaluates flatlines; the threshold is minutes, so a coarse tick is plenty. */
const FLATLINE_TICK_MS = 15_000;
const STEER_STATUS_TEXT = "status?";
const RESUME_TEXT = "Continue the task from where you stopped.";

const metaOf = (item: QueueItem) =>
  item.type === "stalled"
    ? STALLED_META
    : item.row.action
      ? KIND_META[item.row.action.kind]
      : OVERFLOW_META;

const matchesItem = (item: QueueItem, category: TriageCategory) =>
  item.type === "stalled"
    ? category === "all" || category === "stalled"
    : matchesTriageCategory(item.row, category);

const approvalKey = (threadId: string, requestId: string) => `${threadId}\n${requestId}`;

const NO_APPROVAL_ITEMS: ReadonlyMap<string, WireOrchestrationV2ApprovalRequestTurnItem> =
  new Map();

const approvalItemsByProjection = new WeakMap<
  WireOrchestrationV2ThreadProjection,
  ReadonlyMap<string, WireOrchestrationV2ApprovalRequestTurnItem>
>();

/** Approval items the hydrated projection already holds, keyed by owning thread and request. */
function indexApprovalItems(
  projection: WireOrchestrationV2ThreadProjection | null,
): ReadonlyMap<string, WireOrchestrationV2ApprovalRequestTurnItem> {
  if (projection === null) return NO_APPROVAL_ITEMS;
  const cached = approvalItemsByProjection.get(projection);
  if (cached !== undefined) return cached;
  const items = new Map<string, WireOrchestrationV2ApprovalRequestTurnItem>();
  for (const item of projection.turnItems) {
    if (item.type !== "approval_request") continue;
    items.set(approvalKey(item.threadId || projection.thread.id, item.requestId), item);
  }
  for (const row of projection.visibleTurnItems) {
    if (row.item.type !== "approval_request") continue;
    const threadId = row.sourceThreadId || row.item.threadId || projection.thread.id;
    items.set(approvalKey(threadId, row.item.requestId), row.item);
  }
  approvalItemsByProjection.set(projection, items);
  return items;
}

function resolveSeatRunId(seat: StalledSeat): string | null {
  const marker = seat.waveId?.indexOf(":wave-") ?? -1;
  if (seat.waveId && marker > 0) return seat.waveId.slice(0, marker);
  const owner = useCockpitStore.getState().shell.threadsById[seat.owningThreadId];
  return owner?.activeRunId ?? owner?.latestRunId ?? null;
}

function WaitTimer({ row }: { readonly row: AttentionInboxRow }) {
  if (!row.action) return null;
  return (
    <ElapsedTimer
      startedAtMs={Date.parse(row.action.createdAt)}
      completedAtMs={null}
      format="compact"
      className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
    />
  );
}

function scrollCardIntoView(list: HTMLOListElement | null, index: number): void {
  list
    ?.querySelector<HTMLElement>(`[data-triage-index="${index}"]`)
    ?.scrollIntoView?.({ block: "nearest" });
}

function isInsideDialog(target: EventTarget | null): boolean {
  return (
    target instanceof Element && target.closest('[role="dialog"],[aria-modal="true"]') !== null
  );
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
  return (
    <div className="syn-triage-metric" data-tone={tone} data-triage-metric={label.toLowerCase()}>
      <span className="syn-triage-heading flex items-center gap-1.5">
        {icon}
        {label}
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
  return (
    <p role="status" className="px-1 py-2 text-xs text-[var(--ink-muted)]">
      Hydrating thread context…
    </p>
  );
}

interface StrikeTarget {
  readonly key: string;
  readonly threadId: string;
  readonly requestId: string;
}

interface ArmedStrike {
  readonly id: string;
  readonly count: number;
}

export function AttentionTriageView({ onOpenThread }: AttentionTriageViewProps) {
  const shell = useCockpitStore((state) => state.shell);
  const telemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const neuralTapeBySeatKey = useCockpitStore((state) => state.neuralTapeBySeatKey);
  const projection = useCockpitStore((state) => state.activeThread.projection);
  const setActiveLens = useCockpitStore((state) => state.setActiveLens);
  const listRef = useRef<HTMLOListElement>(null);

  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), FLATLINE_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const rows = useMemo(() => deriveAttentionInbox(shell), [shell]);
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
  const [selection, setSelection] = useState<{
    readonly key: string | null;
    readonly index: number;
  }>({ key: null, index: 0 });
  const [checkedKeys, setCheckedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingStrikeKeys, setPendingStrikeKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [armed, setArmed] = useState<ArmedStrike | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const filtered = useMemo(
    () => items.filter((item) => matchesItem(item, category)),
    [items, category],
  );

  // Strike safety reads only details the hydrated projection holds; anything else stays manual.
  const approvalItems = indexApprovalItems(projection);
  const candidates = useMemo<ReadonlyArray<ApprovalStrikeCandidate>>(
    () =>
      rows.flatMap((row) =>
        row.action?.kind === "approval"
          ? [
              {
                key: row.key,
                threadId: row.thread.id,
                requestId: row.action.id,
                item: approvalItems.get(approvalKey(row.thread.id, row.action.id)) ?? null,
              },
            ]
          : [],
      ),
    [approvalItems, rows],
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
  const batches = useMemo(() => groupCommandApprovalBatches(candidates), [candidates]);
  const checked = candidates.filter((candidate) => checkedKeys.has(candidate.key));

  // A resolved item drops out of the queue: fall through to the item now at its position.
  const keyedIndex =
    selection.key === null ? -1 : filtered.findIndex((item) => item.key === selection.key);
  const selectedIndex =
    keyedIndex >= 0
      ? keyedIndex
      : filtered.length === 0
        ? -1
        : Math.min(selection.index, filtered.length - 1);
  const selectedItem = selectedIndex >= 0 ? (filtered[selectedIndex] ?? null) : null;
  const selectedRow = selectedItem?.type === "inbox" ? selectedItem.row : null;
  const selectedSeat = selectedItem?.type === "stalled" ? selectedItem.seat : null;
  const selectedKey = selectedItem?.key ?? null;
  if (
    selectedItem !== null &&
    (selection.key !== selectedItem.key || selection.index !== selectedIndex)
  ) {
    setSelection({ key: selectedItem.key, index: selectedIndex });
  }

  const selectIndex = (index: number) => {
    const item = filtered[index];
    if (!item) return;
    setSelection({ key: item.key, index });
    scrollCardIntoView(listRef.current, index);
  };

  const toggleChecked = (key: string) => {
    if (!candidateByKey.has(key)) return;
    setArmed(null);
    setCheckedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const respond = async (
    targets: ReadonlyArray<StrikeTarget>,
    decision: WireProviderApprovalDecision,
  ) => {
    // Answer only real runtime requests that are not already in flight.
    const live = targets.filter(
      (target) => !isSyntheticRequestId(target.requestId) && !pendingStrikeKeys.has(target.key),
    );
    if (live.length === 0) return;
    const keys = live.map((target) => target.key);
    setArmed(null);
    setNotice(null);
    setPendingStrikeKeys((current) => new Set([...current, ...keys]));
    const { dispatchCommand } = useCockpitStore.getState();
    const results = await Promise.allSettled(
      live.map((target) =>
        dispatchCommand({
          type: "runtime-request.respond",
          commandId: newClientId("cmd"),
          threadId: target.threadId,
          requestId: target.requestId,
          decision,
        }),
      ),
    );
    const failed = results.filter((result) => result.status === "rejected").length;
    setPendingStrikeKeys((current) => new Set([...current].filter((key) => !keys.includes(key))));
    setCheckedKeys((current) => new Set([...current].filter((key) => !keys.includes(key))));
    if (failed > 0) {
      setNotice(
        `${failed} of ${live.length} ${decision === "decline" ? "denials" : "approvals"} failed.`,
      );
    }
  };

  const strikeTargetOf = (key: string): StrikeTarget | null => {
    const verdict = verdictByKey.get(key);
    const candidate = candidateByKey.get(key);
    if (!verdict?.safe || candidate === undefined) return null;
    return { key, threadId: candidate.threadId, requestId: verdict.requestId };
  };

  const approveSelected = () => {
    if (selectedRow?.action?.kind !== "approval") return;
    const verdict = verdictByKey.get(selectedRow.key);
    if (!verdict?.safe) {
      setNotice(STRIKE_BLOCK_NOTICE[verdict?.reason ?? "unverified"]);
      return;
    }
    const target = strikeTargetOf(selectedRow.key);
    if (target !== null) void respond([target], "accept");
  };

  const denySelected = () => {
    if (selectedRow?.action?.kind !== "approval") return;
    const requestId = selectedRow.action.id;
    if (isSyntheticRequestId(requestId)) {
      setNotice(STRIKE_BLOCK_NOTICE.unverified);
      return;
    }
    void respond([{ key: selectedRow.key, threadId: selectedRow.thread.id, requestId }], "decline");
  };

  /** Approves a batch, asking for a second press when it is larger than the confirm threshold. */
  const strikeBatch = (id: string, targets: ReadonlyArray<StrikeTarget>) => {
    if (targets.length === 0) return;
    if (requiresBatchConfirm(targets.length)) {
      if (armed?.id !== id || armed.count !== targets.length) {
        setArmed({ id, count: targets.length });
        return;
      }
    }
    void respond(targets, "accept");
  };

  const runRecovery = async (seat: StalledSeat, action: "steer" | "stop" | "resume") => {
    if (recoveryBusy) return;
    const state = useCockpitStore.getState();
    if (action !== "stop" && (seat.origin !== "app_owned" || seat.childThreadId === null)) {
      setNotice("Provider-native seats can only be stopped from the cockpit.");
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
        setNotice(`Stop sent to ${seat.title}.`);
      } else {
        const childThreadId = seat.childThreadId!;
        const activeRunId = state.shell.threadsById[childThreadId]?.activeRunId ?? null;
        await state.dispatchCommand(
          buildMessageDispatch(childThreadId, activeRunId, {
            text: action === "steer" ? STEER_STATUS_TEXT : RESUME_TEXT,
            attachments: [],
            modelSelection: null,
            freshContext: false,
            intent: activeRunId === null ? "send" : "steer",
          }),
        );
        setNotice(
          action === "steer" ? `Asked ${seat.title} for status.` : `Resumed ${seat.title}.`,
        );
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setRecoveryBusy(false);
    }
  };

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      isEditableElement(event.target) ||
      isInsideDialog(event.target)
    ) {
      return;
    }
    const state = useCockpitStore.getState();
    if (
      state.attentionInboxOpen ||
      state.commandPaletteOpen ||
      state.settingsModalOpen ||
      state.addProjectModalOpen
    ) {
      return;
    }
    const strike: Readonly<Record<string, () => void>> = {
      a: approveSelected,
      d: denySelected,
      x: () => {
        if (selectedRow?.action?.kind === "approval") toggleChecked(selectedRow.key);
      },
    };
    const recovery: Readonly<Record<string, "steer" | "stop" | "resume">> = {
      S: "steer",
      K: "stop",
      R: "resume",
    };
    if (Object.hasOwn(strike, event.key)) {
      if (selectedRow?.action?.kind !== "approval") return;
      event.preventDefault();
      strike[event.key]!();
      return;
    }
    if (Object.hasOwn(recovery, event.key)) {
      if (selectedSeat === null) return;
      event.preventDefault();
      void runRecovery(selectedSeat, recovery[event.key]!);
      return;
    }
    let next: number | null = null;
    if (event.key === "j" || event.key === "ArrowDown") {
      next = Math.min(selectedIndex + 1, filtered.length - 1);
    } else if (event.key === "k" || event.key === "ArrowUp") {
      next = Math.max(selectedIndex - 1, 0);
    } else if (/^[1-9]$/u.test(event.key)) {
      next = Number(event.key) - 1;
    }
    if (next === null || next < 0 || next >= filtered.length) return;
    event.preventDefault();
    const item = filtered[next];
    if (!item) return;
    setNotice(null);
    setSelection({ key: item.key, index: next });
    scrollCardIntoView(listRef.current, next);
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

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- hydrates the selected item's destination thread in the shared store and points NeedsYouTray at its exact card
  useEffect(() => {
    if (selectedKey === null) return;
    const state = useCockpitStore.getState();
    const row = deriveAttentionInbox(state.shell).find(
      (candidate) => candidate.key === selectedKey,
    );
    if (!row) return;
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
          <p className="syn-triage-zero-title">INBOX ZERO · ALL FLEET SIGNALS CLEAR</p>
          <p className="text-xs text-[var(--ink-muted)]">
            No approvals, secrets, questions or paused seats are waiting on you.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              className="syn-triage-action"
              onClick={() => setActiveLens("constellation")}
            >
              <Network className="h-3.5 w-3.5" aria-hidden="true" />
              Return to Constellation
            </button>
            <button
              type="button"
              className="syn-triage-action"
              data-variant="brand"
              onClick={() => setActiveLens("synapse")}
            >
              <Activity className="h-3.5 w-3.5" aria-hidden="true" />
              Return to Synapse
            </button>
          </div>
        </div>
      </div>
    );
  }

  const summary = selectedRow ? deriveTriageBlastRadius(selectedRow, shell) : null;
  const selectedMeta = selectedItem ? metaOf(selectedItem) : OVERFLOW_META;
  const isSecret = selectedRow?.action?.kind === "secret";

  const openInSynapse = () => {
    if (!selectedRow) return;
    if (onOpenThread) onOpenThread(selectedRow.destination);
    else useCockpitStore.getState().selectThread(selectedRow.destination);
    // Selecting a different root thread clears the focus target, so it is re-requested afterwards.
    useCockpitStore.getState().requestFocusNeedsYou(selectedRow.focus);
  };

  const checkedTargets = checked.flatMap((candidate) => {
    const target = strikeTargetOf(candidate.key);
    return target === null ? [] : [target];
  });
  const heldCount = checked.length - checkedTargets.length;
  const strikeLabel = (id: string, count: number) =>
    armed?.id === id && armed.count === count ? `CONFIRM APPROVE ${count}` : `APPROVE ${count}`;

  const seatProject = (seat: StalledSeat) => {
    const owner = shell.threadsById[seat.owningThreadId];
    return owner ? shell.projectsById[owner.projectId]?.title : undefined;
  };

  return (
    <div className="syn-triage-root syn-topo-canvas" data-slot="attention-triage">
      <div className="syn-triage">
        <aside className="syn-triage-queue" aria-label="Priority queue">
          <div className="flex items-center justify-between gap-2 px-3 pt-3">
            <span className="syn-triage-heading">Priority queue</span>
            <span className="syn-triage-heading tabular-nums">{items.length} pending</span>
          </div>
          <div role="tablist" aria-label="Triage filters" className="syn-triage-tabs">
            {TRIAGE_CATEGORIES.map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={category === id}
                className="syn-triage-tab"
                data-category={id}
                onClick={() => {
                  setCategory(id);
                  setSelection((current) => ({ ...current, index: 0 }));
                }}
              >
                {`${CATEGORY_LABELS[id]} (${counts[id]})`}
              </button>
            ))}
          </div>

          {batches.length > 0 || checked.length > 0 ? (
            <section className="syn-triage-batches" aria-label="Batch strikes">
              {batches.map((batch) => {
                const id = `batch:${batch.prefix}`;
                const targets = batch.strikes.map((strike) => ({
                  key: strike.key,
                  threadId: strike.threadId,
                  requestId: strike.requestId,
                }));
                return (
                  <div
                    key={batch.prefix}
                    className="syn-triage-batch"
                    data-batch-prefix={batch.prefix}
                  >
                    <span className="syn-triage-batch-label" title={batch.prefix}>
                      {batch.label}
                    </span>
                    <button
                      type="button"
                      className="hud-strike-btn"
                      data-size="sm"
                      data-variant={armed?.id === id ? "session" : "approve"}
                      data-batch-strike={batch.prefix}
                      aria-label={`${strikeLabel(id, targets.length)}: ${batch.prefix} commands`}
                      onClick={() => strikeBatch(id, targets)}
                    >
                      {strikeLabel(id, targets.length)}
                    </button>
                  </div>
                );
              })}
              {checked.length > 0 ? (
                <div className="syn-triage-batch" data-selection-strike="">
                  <span className="syn-triage-batch-label">
                    {`▣ ${checked.length} SELECTED`}
                    {heldCount > 0 ? ` · ${heldCount} held for the deck` : ""}
                  </span>
                  <span className="flex items-center gap-1.5">
                    {checkedTargets.length > 0 ? (
                      <button
                        type="button"
                        className="hud-strike-btn"
                        data-size="sm"
                        data-variant={armed?.id === "selection" ? "session" : "approve"}
                        aria-label={`${strikeLabel("selection", checkedTargets.length)}: selected approvals`}
                        onClick={() => strikeBatch("selection", checkedTargets)}
                      >
                        {strikeLabel("selection", checkedTargets.length)}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="hud-strike-btn"
                      data-size="sm"
                      data-variant="deny"
                      aria-label={`DENY ${checked.length}: selected approvals`}
                      onClick={() =>
                        void respond(
                          checked.map((candidate) => ({
                            key: candidate.key,
                            threadId: candidate.threadId,
                            requestId: candidate.requestId,
                          })),
                          "decline",
                        )
                      }
                    >
                      {`DENY ${checked.length}`}
                    </button>
                  </span>
                </div>
              ) : null}
            </section>
          ) : null}

          <ol ref={listRef} className="syn-triage-list" aria-label="Attention items">
            {filtered.length === 0 ? (
              <li role="status" className="px-2 py-3 text-xs text-[var(--ink-muted)]">
                Nothing pending in this filter.
              </li>
            ) : null}
            {filtered.map((item, index) => {
              const meta = metaOf(item);
              const isApproval = item.type === "inbox" && item.row.action?.kind === "approval";
              const isChecked = checkedKeys.has(item.key) && candidateByKey.has(item.key);
              const project =
                item.type === "inbox"
                  ? shell.projectsById[item.row.thread.projectId]?.title
                  : seatProject(item.seat);
              const owner =
                item.type === "inbox"
                  ? item.row.destination === item.row.thread.id
                    ? null
                    : shell.threadsById[item.row.destination]?.title
                  : shell.threadsById[item.seat.owningThreadId]?.title;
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
                      aria-label={`Select ${label} for a batch strike`}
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
                    aria-current={index === selectedIndex ? "true" : undefined}
                    onClick={() => {
                      setNotice(null);
                      selectIndex(index);
                    }}
                  >
                    <span className="syn-triage-kbd" aria-hidden="true">
                      {index < 9 ? index + 1 : "·"}
                    </span>
                    <span className="flex min-w-0 flex-col gap-1">
                      <span className="flex min-w-0 items-center justify-between gap-2">
                        <span className="syn-triage-pill">{meta.pill}</span>
                        {item.type === "inbox" ? (
                          <WaitTimer row={item.row} />
                        ) : (
                          <span className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
                            {formatFlatlineDuration(item.seat.flatlineMs)}
                          </span>
                        )}
                      </span>
                      <span className="break-words text-xs font-medium text-[var(--ink-primary)]">
                        {label}
                      </span>
                      <span className="truncate text-2xs text-[var(--ink-muted)]">
                        {[project, owner, item.type === "inbox" ? item.row.thread.title : null]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
          <p className="syn-triage-footer">
            J/K Navigate · 1-9 Jump · Esc Return
            <br />A Approve · D Deny · X Select · ⇧S Steer · ⇧K Stop · ⇧R Resume
          </p>
        </aside>

        <section className="syn-triage-stage" aria-label="Deep context stage">
          {notice ? (
            <p role="status" className="syn-triage-notice">
              {notice}
            </p>
          ) : null}
          {selectedRow && summary ? (
            <>
              <header className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-center gap-2" data-tone={selectedMeta.tone}>
                    <span className="syn-triage-pill">{selectedMeta.pill}</span>
                    <WaitTimer row={selectedRow} />
                  </div>
                  <h2 className="break-words text-sm font-semibold text-[var(--ink-primary)]">
                    {selectedRow.label}
                  </h2>
                  <nav aria-label="Provenance">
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
                  Open in Synapse
                </button>
              </header>

              <div className="syn-triage-blast" role="group" aria-label="Blast radius">
                <div className="syn-triage-radar" data-scope={summary.blastScope}>
                  <BlastRadiusRadar scope={summary.blastScope} size={72} />
                  <span className="syn-triage-radar-label">
                    {BLAST_SCOPE_LABEL[summary.blastScope]}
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
                <div className="syn-triage-vault" role="group" aria-label="Zero-leak secret vault">
                  <div className="flex items-center gap-3">
                    <span className="syn-triage-vault-lock" aria-hidden="true">
                      <Lock className="h-4 w-4" />
                    </span>
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="syn-triage-metric-value">ZERO-LEAK SECRET VAULT</span>
                      <span className="text-xs text-[var(--ink-secondary)]">
                        Sealed below, the value is written to an owner-only file for the requesting
                        thread and redacted from transcripts and events.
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

              <div className="syn-triage-deck" role="group" aria-label="Resolution deck">
                <span className="syn-triage-heading">Live resolution deck</span>
                {hydrated ? (
                  <PanelErrorBoundary
                    key={selectedRow.destination}
                    panelName="Needs You"
                    inline={true}
                  >
                    <Suspense fallback={<DeckPlaceholder />}>
                      <NeedsYouTray threadId={selectedRow.destination} />
                    </Suspense>
                  </PanelErrorBoundary>
                ) : (
                  <DeckPlaceholder />
                )}
              </div>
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
          ) : (
            <p role="status" className="text-xs text-[var(--ink-muted)]">
              Pick another filter to see pending items.
            </p>
          )}
        </section>
      </div>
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
  readonly project: string | undefined;
  readonly owner: string | undefined;
  readonly tape: NeuralTape | undefined;
  readonly busy: boolean;
  readonly onRecover: (action: "steer" | "stop" | "resume") => void;
}) {
  const flatline = formatFlatlineDuration(seat.flatlineMs);
  const steerable = seat.origin === "app_owned" && seat.childThreadId !== null;
  const path = [project, owner, seat.title].filter(
    (segment): segment is string => typeof segment === "string" && segment.length > 0,
  );
  return (
    <>
      <header className="flex min-w-0 flex-col gap-2">
        <div className="flex items-center gap-2" data-tone="rose">
          <span className="syn-triage-pill">{STALLED_META.pill}</span>
          <span className="font-mono text-2xs text-[var(--ink-muted)]">{flatline} silent</span>
        </div>
        <h2 className="break-words text-sm font-semibold text-[var(--ink-primary)]">
          {seat.title}
        </h2>
        <nav aria-label="Provenance">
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
        aria-label="Flatline seat"
        data-flatline-seat={seat.key}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="syn-triage-flatline-stamp">{`FLATLINE ${flatline}`}</span>
          <NeuralTapeSpark
            samples={tape ?? []}
            stalled={true}
            width={168}
            height={24}
            ariaLabel={`${seat.title} activity tape`}
          />
        </div>
        <p className="text-xs text-[var(--ink-secondary)]">
          No turn activity for {flatline}. The seat is not waiting on background tasks or another
          thread, so it may be hung.
        </p>
        <div className="hud-strike-actions" role="group" aria-label="Operator recovery">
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
            {`Steer "${STEER_STATUS_TEXT}"`}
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
            Stop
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
            Resume
          </button>
        </div>
      </div>
    </>
  );
}
