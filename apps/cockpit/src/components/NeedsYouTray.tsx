import { rootSession } from "../state/chatWorkspace.ts";
import { AlertTriangle, ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";

import "../styles/cyber-hud.css";
import "../styles/hud-rail.css";
import { useT, type Translator } from "../i18n/index.ts";
import {
  deriveRuntimeRequestTurnItemId,
  formatTrayCardKindLabel,
  resolveChildActionItemId,
  toChildCardRuntimeRequest,
  trayCardKey,
  type TrayCardKind,
} from "../state/approvalResolution.ts";
import {
  approvalSubmissions,
  pruneFailedApprovalSubmissions,
} from "../state/approvalSubmissions.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { registerSessionTeardown } from "../state/store/sessionTeardown.ts";
import { selectThreadFleet, type FleetAgentEntry } from "../state/fleetReducer.ts";
import { triggerHudImpulse } from "../state/hudImpulse.ts";
import {
  findChildAttentionOwner,
  isLiveShellThread,
  type ChildPendingOperatorAction,
} from "../state/shellReducer.ts";
import { formatPausedReason } from "../state/subagentFormat.ts";
import {
  selectPendingOperatorActions,
  type ThreadPendingOperatorAction,
} from "../state/threadSync.ts";
import { PausedTaskContinue } from "./PausedTaskContinue.tsx";
import {
  ApprovalCard,
  approvalFeedbackDrafts,
  StrikeHeader,
  StrikeRail,
  strikeCardProps,
  type TrayStrikeTrail,
} from "./needs-you/ApprovalCard.tsx";
import { QuestionCard } from "./needs-you/QuestionCard.tsx";
import {
  EMPTY_SECRET_DRAFT,
  SecretRequestCard,
  type SecretDraft,
} from "./needs-you/SecretRequestCard.tsx";
import {
  createTrayRowsSelector,
  useChildRequestHydration,
  type ChildSubagentProvenance,
} from "./needs-you/useChildRequestHydration.ts";

export interface NeedsYouTrayProps {
  readonly threadId: string;
  /**
   * Controlled card, as a `trayCardKey`. While it names a card in the tray, the tray shows
   * exactly that card, so a host's keyboard strikes act on what the operator sees.
   */
  readonly activeRequestKey?: string | null | undefined;
  readonly isApprovalCurrent?: ((cardKey: string) => boolean) | undefined;
  /** Called with the next card's key when the operator steps the tray to another card. */
  readonly onActiveRequestChange?: ((key: string) => void) | undefined;
}

interface TrayCardDescriptor {
  readonly cardId: string;
  /** `trayCardKey` identity shared with the triage queue. */
  readonly refKey: string;
  readonly renderKey: string;
  readonly kind: TrayCardKind;
  readonly requestId: string;
  readonly sourceLabel: string;
  readonly chipLabel: string;
  readonly childThreadId: string | null;
  readonly childKeys: ReadonlySet<string>;
  readonly ownAction: ThreadPendingOperatorAction | null;
  readonly childAction: ChildPendingOperatorAction | null;
  readonly provenance: ChildSubagentProvenance | null;
  readonly pausedAgent?: FleetAgentEntry & {
    readonly pause: NonNullable<FleetAgentEntry["pause"]>;
  };
}

const NEEDS_YOU_SHOW_ALL_PAGE = 10;

export function resetNeedsYouTrayDecisionsForTest(): void {
  approvalSubmissions.setState({}, true);
  approvalFeedbackDrafts.clear();
}

registerSessionTeardown(() => {
  approvalFeedbackDrafts.clear();
});

/** The card to show once `goneId` left: the next one in the previous order, else the one before. */
function adjacentCardIndex(
  previousIds: ReadonlyArray<string>,
  goneId: string,
  cards: ReadonlyArray<TrayCardDescriptor>,
): number {
  const at = previousIds.indexOf(goneId);
  if (at < 0) return 0;
  const candidates = [...previousIds.slice(at + 1), ...previousIds.slice(0, at).reverse()];
  for (const id of candidates) {
    const index = cards.findIndex((card) => card.cardId === id);
    if (index >= 0) return index;
  }
  return 0;
}

const CARD_FOCUS_RING_CLASS =
  "rounded-[var(--radius-card)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring-focus)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--surface-canvas)]";

function formatCollapsedSummary(cards: ReadonlyArray<TrayCardDescriptor>, t: Translator): string {
  let approvals = 0;
  let questions = 0;
  let secrets = 0;
  let paused = 0;
  const childNames: string[] = [];
  const seenChildNames = new Set<string>();

  for (const card of cards) {
    if (card.kind === "approval") approvals += 1;
    else if (card.kind === "question") questions += 1;
    else if (card.kind === "paused") paused += 1;
    else secrets += 1;

    if (card.childThreadId !== null && !seenChildNames.has(card.sourceLabel)) {
      seenChildNames.add(card.sourceLabel);
      childNames.push(card.sourceLabel);
    }
  }

  const parts: string[] = [];
  if (approvals > 0) {
    parts.push(t(approvals === 1 ? "{count} approval" : "{count} approvals", { count: approvals }));
  }
  if (questions > 0) {
    parts.push(t(questions === 1 ? "{count} question" : "{count} questions", { count: questions }));
  }
  if (secrets > 0) {
    parts.push(t(secrets === 1 ? "{count} secret" : "{count} secrets", { count: secrets }));
  }
  if (paused > 0) parts.push(t("{count} paused", { count: paused }));

  const countsText = parts.join(", ");
  if (childNames.length === 0) return countsText;

  const visibleNames = childNames.slice(0, 3);
  const overflow = childNames.length - visibleNames.length;
  const namesSuffix =
    overflow > 0 ? `${visibleNames.join(", ")}, +${overflow}` : visibleNames.join(", ");
  return `${countsText} (${namesSuffix})`;
}

function PausedTaskCard({
  threadId,
  agent,
}: {
  readonly threadId: string;
  readonly agent: NonNullable<TrayCardDescriptor["pausedAgent"]>;
}) {
  const t = useT("approvals");
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  return (
    <div {...strikeCardProps("paused")} data-paused-task={agent.subagentId}>
      <StrikeRail />
      <StrikeHeader label={t("▲ PAUSED // SEAT LIMIT")} />
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 text-xs">
          <div className="truncate font-medium text-[var(--ink-primary)]">{agent.title}</div>
          <div className="text-2xs text-[var(--status-needs-you)]">
            {formatPausedReason(agent.pause, agent.executionTimeoutMs)}
          </div>
        </div>
        <button
          type="button"
          onClick={() =>
            inspectSubagent({
              key: agent.key,
              owningThreadId: agent.owningThreadId,
              subagentId: agent.subagentId,
              childThreadId: agent.childThreadId,
              origin: agent.origin,
            })
          }
          className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {t("Inspect ↗")}
        </button>
      </div>
      {agent.pause.partialSummary ? (
        <p className="line-clamp-2 text-xs text-[var(--ink-secondary)]">
          {agent.pause.partialSummary}
        </p>
      ) : null}
      <div>
        <PausedTaskContinue
          parentThreadId={threadId}
          taskId={agent.subagentId}
          pause={agent.pause}
          allowStop={true}
        />
      </div>
    </div>
  );
}

export function NeedsYouTray({
  threadId,
  activeRequestKey,
  isApprovalCurrent,
  onActiveRequestChange,
}: NeedsYouTrayProps) {
  const t = useT("approvals");
  const trayId = useId();
  const provesAbsence = useCockpitStore((state) => {
    const session = rootSession(state, threadId);
    return state.shell.synchronized && session.synchronized && session.projection !== null;
  });
  const selectActions = useMemo(
    () =>
      createTrayRowsSelector(
        (state) => rootSession(state, threadId).projection,
        selectPendingOperatorActions,
      ),
    [threadId],
  );
  const actions = useCockpitStore(selectActions);
  const fleetAgents = useCockpitStore(
    useShallow((state) =>
      selectThreadFleet(state, threadId).filter((agent) => agent.pause !== null),
    ),
  );
  const focusNeedsYouNonce = useCockpitStore((state) => state.focusNeedsYouNonce);
  const focusNeedsYouTarget = useCockpitStore((state) => state.focusNeedsYouTarget);
  const consumedFocusNeedsYouNonce = useCockpitStore((state) => state.consumedFocusNeedsYouNonce);
  const consumeFocusNeedsYou = useCockpitStore((state) => state.consumeFocusNeedsYou);

  const [collapsedState, setCollapsedState] = useState<{
    readonly collapsed: boolean;
    readonly atFocusNonce: number;
  }>({ collapsed: false, atFocusNonce: 0 });
  const [stepperState, setStepperState] = useState<{
    readonly cardId: string | null;
    readonly atFocusNonce: number;
    readonly showAll: boolean;
    /** The controlled card Show all was toggled for; a new controlled card returns to Single. */
    readonly showAllKey?: string | null;
    /** Card ids in the order last shown, to find the neighbor of a card that left. */
    readonly order: string;
  }>({ cardId: null, atFocusNonce: 0, showAll: false, order: "" });
  const [showAllPageState, setShowAllPageState] = useState({ page: 0, atFocusNonce: 0 });
  // Typed secrets live in this tray's memory only: never in browser storage, logs or the store.
  const [secretDrafts, setSecretDrafts] = useState<Readonly<Record<string, SecretDraft>>>({});
  const trayRef = useRef<HTMLElement | null>(null);
  const cardElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const stepperTabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const {
    childAliasesByThreadId,
    childItemsByKey,
    childPendingActions,
    childProvenanceByThreadId,
    handleRetryLoad,
    loadItem,
    missingTargets,
    ownItemKey,
    parentAudienceIdsByThread,
    requestRows,
    resolveLoadInfo,
  } = useChildRequestHydration({
    threadId,
    actions,
    provesAbsence,
    focusSourceThreadId: focusNeedsYouTarget.sourceAction?.threadId,
  });

  const trayCards: ReadonlyArray<TrayCardDescriptor> = useMemo(() => {
    const cards: TrayCardDescriptor[] = [];
    for (const action of actions) {
      const requestId = action.kind === "secret" ? action.turnItemId : action.requestId;
      const renderKey =
        action.kind === "question" ? `${action.id}:${action.item?.id ?? "pending"}` : action.id;
      cards.push({
        cardId: action.id,
        refKey: trayCardKey({ kind: action.kind, threadId, requestId }),
        renderKey,
        kind: action.kind,
        requestId,
        sourceLabel: "Root",
        chipLabel: `${t(formatTrayCardKindLabel(action.kind))} · ${t("Root")}`,
        childThreadId: null,
        childKeys: new Set<string>(),
        ownAction: action,
        childAction: null,
        provenance: null,
      });
    }
    for (const child of childPendingActions) {
      const cardId = `child:${child.threadId}:${child.kind}:${child.id}`;
      const itemId = resolveChildActionItemId(child);
      const fetchedItem = childItemsByKey[`${child.threadId}:${itemId}`] ?? null;
      const renderKey =
        child.kind === "question"
          ? `${cardId}:${fetchedItem?.type === "user_input_request" ? fetchedItem.id : "pending"}`
          : cardId;
      cards.push({
        cardId,
        refKey: trayCardKey({ kind: child.kind, threadId: child.threadId, requestId: child.id }),
        renderKey,
        kind: child.kind,
        requestId: child.id,
        sourceLabel: child.title,
        chipLabel: `${t(formatTrayCardKindLabel(child.kind))} · ${child.title}`,
        childThreadId: child.threadId,
        childKeys: childAliasesByThreadId.get(child.threadId) ?? new Set<string>([child.threadId]),
        ownAction: null,
        childAction: child,
        provenance: childProvenanceByThreadId.get(child.threadId) ?? null,
      });
    }
    for (const agent of fleetAgents) {
      if (agent.pause === null) continue;
      const pause = agent.pause;
      cards.push({
        cardId: `paused:${agent.subagentId}:${pause.sourceRunId}`,
        refKey: trayCardKey({ kind: "paused", subagentId: agent.subagentId }),
        renderKey: `paused:${agent.subagentId}:${pause.sourceRunId}`,
        kind: "paused",
        requestId: pause.sourceRunId,
        sourceLabel: agent.title,
        chipLabel: `${t("Paused")} · ${agent.title}`,
        childThreadId: agent.childThreadId,
        childKeys: new Set(
          [agent.key, agent.subagentId, agent.childThreadId].filter((id) => id !== null),
        ),
        ownAction: null,
        childAction: null,
        provenance: null,
        pausedAgent: { ...agent, pause },
      });
    }
    return cards;
  }, [
    actions,
    fleetAgents,
    childAliasesByThreadId,
    childItemsByKey,
    childPendingActions,
    childProvenanceByThreadId,
    t,
    threadId,
  ]);

  const cardOrder = trayCards.map(({ cardId }) => cardId).join("\n");
  const secretKeys = trayCards
    .filter(({ kind }) => kind === "secret")
    .map(({ refKey }) => refKey)
    .join("\n");

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- drops a typed secret from memory once its request is answered or withdrawn elsewhere
  useEffect(() => {
    if (!provesAbsence) return;
    const pending = new Set(secretKeys.split("\n"));
    setSecretDrafts((current) => {
      const kept = Object.entries(current).filter(([key]) => pending.has(key));
      return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
    });
  }, [provesAbsence, secretKeys]);

  const cardKeys = trayCards.map(({ refKey }) => refKey).join("\n");
  const failedKeys = approvalSubmissions((state) =>
    Object.keys(state)
      .filter((key) => state[key]!.error !== null)
      .join("\n"),
  );
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- drops a failed decision's error from the shared store once its request is gone, including a failure that lands after the card left
  useEffect(() => {
    if (!provesAbsence || failedKeys === "") return;
    const listed = new Set(cardKeys.split("\n"));
    const { threadsById } = useCockpitStore.getState().shell;
    // Another root's cards are not listed here, so only this tray's own threads prove absence.
    pruneFailedApprovalSubmissions((key) => {
      if (listed.has(key)) return false;
      const [, ownerId] = JSON.parse(key) as [string, string, string];
      const owner = threadsById[ownerId];
      return (
        ownerId === threadId ||
        !isLiveShellThread(owner) ||
        findChildAttentionOwner(threadsById, owner) === threadId
      );
    });
  }, [provesAbsence, cardKeys, failedKeys, threadId]);

  const secretDraftProps = (card: TrayCardDescriptor) => ({
    draft: secretDrafts[card.refKey] ?? EMPTY_SECRET_DRAFT,
    onDraftChange: (update: (draft: SecretDraft) => SecretDraft) =>
      setSecretDrafts((current) => {
        const { [card.refKey]: previous = EMPTY_SECRET_DRAFT, ...rest } = current;
        const next = update(previous);
        return next === EMPTY_SECRET_DRAFT ? rest : { ...rest, [card.refKey]: next };
      }),
  });

  const totalActions = trayCards.length;
  const prevActionCountRef = useRef(0);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fires finite Overdrive WAAPI lock impulse when new approval/input requests arrive
  useEffect(() => {
    const prev = prevActionCountRef.current;
    prevActionCountRef.current = totalActions;
    if (totalActions > prev) {
      triggerHudImpulse(trayRef.current, "warn", "lock");
    }
  }, [totalActions]);
  const ownsFocus = useCockpitStore(
    (state) => state.activeThreadId === threadId || state.workspace.order.length === 1,
  );
  const effectiveFocusNonce = ownsFocus
    ? Math.max(focusNeedsYouTarget.nonce, focusNeedsYouNonce)
    : 0;
  const collapsed = collapsedState.collapsed && collapsedState.atFocusNonce === effectiveFocusNonce;

  const { requestId, childKey, pausedSubagentId, sourceAction } = focusNeedsYouTarget;
  const hasExplicitFocusTarget = Boolean(requestId || childKey || pausedSubagentId);

  const focusMatchedCard = hasExplicitFocusTarget
    ? trayCards.find((card) => {
        if (pausedSubagentId !== undefined)
          return card.pausedAgent?.subagentId === pausedSubagentId;
        return (
          (requestId === null || card.requestId === requestId) &&
          (childKey === null || card.childKeys.has(childKey)) &&
          (sourceAction === undefined ||
            (card.kind === sourceAction.kind &&
              (card.childThreadId ?? threadId) === sourceAction.threadId))
        );
      })
    : undefined;

  const focusProvenStale = useCockpitStore((state) => {
    if (
      !sourceAction ||
      !state.shell.synchronized ||
      effectiveFocusNonce <= consumedFocusNeedsYouNonce
    )
      return false;
    const sourceThread = state.shell.threadsById[sourceAction.threadId];
    const focusActionId = pausedSubagentId ?? requestId;
    return (
      !isLiveShellThread(sourceThread) ||
      parentAudienceIdsByThread.get(sourceAction.threadId)?.has(focusActionId!) ||
      (sourceThread.pendingOperatorActions
        ? !sourceThread.pendingOperatorActions.some(
            (action) => action.kind === sourceAction.kind && action.id === focusActionId,
          ) &&
          (sourceThread.pendingOperatorActionCount ?? 0) <=
            sourceThread.pendingOperatorActions.length
        : sourceThread.pendingRuntimeRequest?.id !== focusActionId &&
          (sourceThread.pendingOperatorActionCount ?? 0) === 0)
    );
  });

  const controlledCard =
    activeRequestKey == null
      ? undefined
      : trayCards.find((card) => card.refKey === activeRequestKey);
  const missingSelection = activeRequestKey != null && controlledCard === undefined;
  const preferredCardId =
    controlledCard?.cardId ??
    (effectiveFocusNonce > consumedFocusNeedsYouNonce && focusMatchedCard
      ? focusMatchedCard.cardId
      : stepperState.cardId);

  const resolvedIndex = preferredCardId
    ? trayCards.findIndex((card) => card.cardId === preferredCardId)
    : -1;
  const activeIndex =
    resolvedIndex >= 0
      ? resolvedIndex
      : preferredCardId
        ? adjacentCardIndex(stepperState.order.split("\n"), preferredCardId, trayCards)
        : 0;
  const activeCardId = missingSelection ? null : (trayCards[activeIndex]?.cardId ?? null);
  const showAll =
    stepperState.showAll &&
    (activeRequestKey === undefined || stepperState.showAllKey === activeRequestKey);

  // Pin the displayed cardId immediately during render so newly prepended root requests never swap Approve under the pointer.
  if (
    activeCardId !== null &&
    (stepperState.cardId !== activeCardId ||
      stepperState.atFocusNonce !== effectiveFocusNonce ||
      stepperState.order !== cardOrder)
  ) {
    setStepperState({
      ...stepperState,
      cardId: activeCardId,
      atFocusNonce: effectiveFocusNonce,
      order: cardOrder,
    });
  }
  // An approval burst can hold a card per seat: mount the selected card, or one page of cards,
  // and fetch details only for what is mounted. A new focus request opens the active card's page.
  const pageCount = Math.max(1, Math.ceil(trayCards.length / NEEDS_YOU_SHOW_ALL_PAGE));
  const showAllPage = Math.min(
    pageCount - 1,
    showAllPageState.atFocusNonce === effectiveFocusNonce
      ? showAllPageState.page
      : Math.floor(activeIndex / NEEDS_YOU_SHOW_ALL_PAGE),
  );
  const renderedCards = missingSelection
    ? []
    : showAll
      ? trayCards.slice(
          showAllPage * NEEDS_YOU_SHOW_ALL_PAGE,
          (showAllPage + 1) * NEEDS_YOU_SHOW_ALL_PAGE,
        )
      : trayCards.filter((card) => totalActions <= 1 || card.cardId === activeCardId);
  const renderedCardKey = renderedCards.map(({ cardId }) => cardId).join("\n");
  const visibleMissingTargets = useMemo(() => {
    const rendered = new Set(renderedCardKey.split("\n"));
    return missingTargets.filter((target) => rendered.has(target.cardId));
  }, [missingTargets, renderedCardKey]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- hydrates request details for the cards currently mounted
  useEffect(() => {
    for (const target of visibleMissingTargets) loadItem(target);
  }, [loadItem, visibleMissingTargets]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- consumes store focusNeedsYou nonce once, focusing matched card container safely without auto-focusing Approve
  useEffect(() => {
    if (effectiveFocusNonce <= consumedFocusNeedsYouNonce) return;
    if (focusProvenStale) {
      consumeFocusNeedsYou(effectiveFocusNonce);
      return;
    }
    if (totalActions === 0 || (hasExplicitFocusTarget && !focusMatchedCard)) return;

    const targetCardId = focusMatchedCard?.cardId ?? activeCardId;
    const cardElement = targetCardId ? cardElementsRef.current.get(targetCardId) : undefined;
    if (hasExplicitFocusTarget && !cardElement) return;
    const target = cardElement ?? trayRef.current;
    target?.scrollIntoView?.({ block: "nearest" });
    target?.focus();
    consumeFocusNeedsYou(effectiveFocusNonce);
  }, [
    activeCardId,
    consumeFocusNeedsYou,
    consumedFocusNeedsYouNonce,
    effectiveFocusNonce,
    focusMatchedCard,
    focusProvenStale,
    hasExplicitFocusTarget,
    totalActions,
  ]);

  const registerCardRef = (cardId: string) => (element: HTMLDivElement | null) => {
    if (element) {
      cardElementsRef.current.set(cardId, element);
    } else {
      cardElementsRef.current.delete(cardId);
    }
  };

  if (missingSelection)
    return (
      <p role="status" className="text-xs text-[var(--ink-secondary)]" data-request-unavailable="">
        {t(
          "The selected request is no longer available in this conversation. Check the queue for updates.",
        )}
      </p>
    );
  if (totalActions === 0) return null;

  const collapsedSummary = formatCollapsedSummary(trayCards, t);

  const selectCardAt = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(trayCards.length - 1, nextIndex));
    const nextCard = trayCards[clamped];
    if (!nextCard) return;
    setStepperState((prev) => ({
      ...prev,
      cardId: nextCard.cardId,
      atFocusNonce: effectiveFocusNonce,
    }));
    if (nextCard.cardId !== activeCardId) onActiveRequestChange?.(nextCard.refKey);
  };

  const trailFor = (
    sourceThreadId: string,
    kind: "approval" | "question" | "secret",
    requestId: string,
    createdAt: string | null,
  ): TrayStrikeTrail => ({ threadId: sourceThreadId, kind, requestId, createdAt });

  const renderCardContent = (card: TrayCardDescriptor) => {
    if (card.pausedAgent !== undefined) {
      return <PausedTaskCard threadId={threadId} agent={card.pausedAgent} />;
    }
    if (card.ownAction !== null) {
      const action = card.ownAction;
      if (action.kind === "approval") {
        const matchingRow = requestRows.find(
          (row) => row.item.type === "approval_request" && row.item.requestId === action.requestId,
        );
        const itemId =
          matchingRow?.sourceItemId ?? deriveRuntimeRequestTurnItemId(action.requestId);
        const key = ownItemKey(itemId);
        const loadInfo = resolveLoadInfo(key, action.item !== null);
        return (
          <ApprovalCard
            rootThreadId={threadId}
            isCurrent={isApprovalCurrent && (() => isApprovalCurrent(card.refKey))}
            threadId={threadId}
            request={action.runtimeRequest}
            item={action.item}
            trail={trailFor(
              threadId,
              "approval",
              action.requestId,
              action.runtimeRequest.createdAt,
            )}
            itemLoadState={loadInfo.state}
            itemLoadError={loadInfo.error}
            onRetryLoad={() => handleRetryLoad(threadId, itemId, false)}
          />
        );
      }
      if (action.kind === "question") {
        const matchingRow = requestRows.find(
          (row) =>
            row.item.type === "user_input_request" && row.item.requestId === action.requestId,
        );
        const itemId =
          matchingRow?.sourceItemId ?? deriveRuntimeRequestTurnItemId(action.requestId);
        const key = ownItemKey(itemId);
        const loadInfo = resolveLoadInfo(key, action.item !== null);
        return (
          <QuestionCard
            key={action.requestId}
            rootThreadId={threadId}
            threadId={threadId}
            request={action.runtimeRequest}
            item={action.item}
            trail={trailFor(
              threadId,
              "question",
              action.requestId,
              action.runtimeRequest.createdAt,
            )}
            itemLoadState={loadInfo.state}
            itemLoadError={loadInfo.error}
            onRetryLoad={() => handleRetryLoad(threadId, itemId, false)}
          />
        );
      }
      return (
        <SecretRequestCard
          rootThreadId={threadId}
          threadId={threadId}
          turnItemId={action.turnItemId}
          {...secretDraftProps(card)}
          item={action.item}
          trail={trailFor(
            threadId,
            "secret",
            action.turnItemId,
            action.item.startedAt ?? action.item.updatedAt,
          )}
        />
      );
    }

    const child = card.childAction!;
    const itemId = resolveChildActionItemId(child);
    const key = `${child.threadId}:${itemId}`;
    const fetchedItem = childItemsByKey[key] ?? null;
    const childTrail = trailFor(child.threadId, child.kind, child.id, child.createdAt);

    if (child.kind === "secret") {
      const secretItem = fetchedItem?.type === "secret_request" ? fetchedItem : null;
      const loadInfo = resolveLoadInfo(key, secretItem !== null);
      return (
        <SecretRequestCard
          rootThreadId={threadId}
          threadId={child.threadId}
          turnItemId={itemId}
          {...secretDraftProps(card)}
          item={secretItem}
          provenance={card.provenance}
          trail={childTrail}
          fallbackSummary={child.summary}
          itemLoadState={loadInfo.state}
          itemLoadError={loadInfo.error}
          onRetryLoad={() => handleRetryLoad(child.threadId, itemId, true)}
        />
      );
    }

    const cardRequest = toChildCardRuntimeRequest(child, fetchedItem);

    if (child.kind === "question") {
      const questionItem = fetchedItem?.type === "user_input_request" ? fetchedItem : null;
      const loadInfo = resolveLoadInfo(key, questionItem !== null);
      return (
        <QuestionCard
          key={card.cardId}
          rootThreadId={threadId}
          threadId={child.threadId}
          request={cardRequest}
          item={questionItem}
          provenance={card.provenance}
          trail={childTrail}
          fallbackSummary={child.summary}
          itemLoadState={loadInfo.state}
          itemLoadError={loadInfo.error}
          onRetryLoad={() => handleRetryLoad(child.threadId, itemId, true)}
        />
      );
    }

    const approvalItem = fetchedItem?.type === "approval_request" ? fetchedItem : null;
    const loadInfo = resolveLoadInfo(key, approvalItem !== null);
    return (
      <ApprovalCard
        rootThreadId={threadId}
        isCurrent={isApprovalCurrent && (() => isApprovalCurrent(card.refKey))}
        threadId={child.threadId}
        request={cardRequest}
        item={approvalItem}
        provenance={card.provenance}
        trail={childTrail}
        fallbackSummary={child.summary}
        itemLoadState={loadInfo.state}
        itemLoadError={loadInfo.error}
        onRetryLoad={() => handleRetryLoad(child.threadId, itemId, true)}
      />
    );
  };

  return (
    <section
      ref={trayRef}
      tabIndex={-1}
      data-attention-tray=""
      aria-label={t("Needs You action tray")}
      className="flex min-h-0 shrink flex-col bg-[var(--surface-canvas)] px-4 pb-2 focus:outline-none"
    >
      <div className="mx-auto flex min-h-0 w-full max-w-[var(--stream-measure)] flex-col gap-2">
        <div
          className={
            collapsed
              ? "hud-chamfer-sm flex shrink-0 items-center justify-between gap-2 border border-[var(--hairline-strong)] border-l-2 border-l-[var(--status-needs-you)] bg-[var(--surface-panel)] px-3 py-1.5 shadow-[var(--edge-light)]"
              : "flex shrink-0 flex-wrap items-center justify-between gap-2 px-0.5"
          }
        >
          <div className="flex min-w-0 items-center gap-1.5 text-xs">
            <AlertTriangle
              className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]"
              aria-hidden="true"
            />
            <span className="shrink-0 font-semibold text-[var(--status-needs-you)]">
              {t("Needs You")}
            </span>
            <span className="tabular-nums shrink-0 rounded-full bg-[var(--status-needs-you-surface)] px-2 py-0.5 font-mono text-2xs font-medium text-[var(--status-needs-you)]">
              {totalActions}
            </span>
            {collapsed ? (
              <span className="min-w-0 truncate text-xs text-[var(--ink-secondary)]">
                · {collapsedSummary}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {!collapsed && totalActions > 1 ? (
              <>
                {!showAll ? (
                  <div
                    className="flex items-center gap-0.5"
                    role="group"
                    aria-label={t("Pending action stepper")}
                  >
                    <button
                      type="button"
                      disabled={activeIndex === 0}
                      onClick={() => selectCardAt(activeIndex - 1)}
                      aria-label={t("Previous pending action")}
                      className="cursor-pointer rounded-[var(--radius-control)] p-1 text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <span className="tabular-nums px-1 font-mono text-2xs text-[var(--ink-secondary)]">
                      {t("{index} of {total}", { index: activeIndex + 1, total: totalActions })}
                    </span>
                    <button
                      type="button"
                      disabled={activeIndex >= totalActions - 1}
                      onClick={() => selectCardAt(activeIndex + 1)}
                      aria-label={t("Next pending action")}
                      className="cursor-pointer rounded-[var(--radius-control)] p-1 text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30"
                    >
                      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
                <button
                  type="button"
                  aria-pressed={showAll}
                  onClick={() => {
                    setShowAllPageState({
                      page: Math.floor(activeIndex / NEEDS_YOU_SHOW_ALL_PAGE),
                      atFocusNonce: effectiveFocusNonce,
                    });
                    setStepperState((prev) => ({
                      ...prev,
                      showAll: !showAll,
                      showAllKey: activeRequestKey ?? null,
                      atFocusNonce: effectiveFocusNonce,
                    }));
                  }}
                  className="cursor-pointer rounded-[var(--radius-control)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  {showAll ? t("Single") : t("Show all")}
                </button>
              </>
            ) : null}

            <button
              type="button"
              data-tray-collapse="true"
              onClick={() =>
                setCollapsedState({
                  collapsed: !collapsed,
                  atFocusNonce: effectiveFocusNonce,
                })
              }
              aria-expanded={!collapsed}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-2 py-0.5 text-2xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {collapsed ? (
                <>
                  {t("Expand")}
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                </>
              ) : (
                <>
                  {t("Collapse")}
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                </>
              )}
            </button>
          </div>
        </div>

        {!collapsed && totalActions > 1 && !showAll ? (
          <div
            className="flex shrink-0 items-center gap-1 overflow-x-auto overflow-y-hidden pb-0.5"
            role="tablist"
            aria-label={t("Pending actions")}
          >
            {trayCards.map((card, index) => {
              const isSelected = card.cardId === activeCardId;
              const activeChipTone =
                card.kind === "question"
                  ? "border-[var(--status-input)]/60 bg-[var(--status-input-surface)] text-[var(--ink-primary)]"
                  : "border-[var(--status-needs-you)]/60 bg-[var(--status-needs-you-surface)] text-[var(--ink-primary)]";
              return (
                <button
                  key={card.cardId}
                  ref={(node) => {
                    if (node) {
                      stepperTabRefs.current.set(card.cardId, node);
                    } else {
                      stepperTabRefs.current.delete(card.cardId);
                    }
                  }}
                  type="button"
                  id={`${trayId}-tab-${index}`}
                  role="tab"
                  tabIndex={isSelected ? 0 : -1}
                  aria-selected={isSelected}
                  aria-controls={`${trayId}-panel`}
                  onClick={() => selectCardAt(index)}
                  onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
                    let nextIndex: number | null = null;
                    if (event.key === "ArrowRight") {
                      nextIndex = (index + 1) % trayCards.length;
                    } else if (event.key === "ArrowLeft") {
                      nextIndex = (index - 1 + trayCards.length) % trayCards.length;
                    } else if (event.key === "Home") {
                      nextIndex = 0;
                    } else if (event.key === "End") {
                      nextIndex = trayCards.length - 1;
                    }
                    if (nextIndex === null) return;
                    const targetCard = trayCards[nextIndex];
                    if (!targetCard) return;
                    event.preventDefault();
                    selectCardAt(nextIndex);
                    stepperTabRefs.current.get(targetCard.cardId)?.focus();
                  }}
                  className={`max-w-[180px] shrink-0 cursor-pointer truncate rounded-[var(--radius-chip)] border px-2 py-0.5 text-2xs transition-colors ${
                    isSelected
                      ? `${activeChipTone} font-medium`
                      : "border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] text-[var(--ink-secondary)] hover:border-[var(--hairline-strong)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {card.chipLabel}
                </button>
              );
            })}
          </div>
        ) : null}

        {!collapsed ? (
          <div
            data-tray-cards=""
            id={!showAll && totalActions > 1 ? `${trayId}-panel` : undefined}
            role={!showAll && totalActions > 1 ? "tabpanel" : undefined}
            aria-labelledby={
              !showAll && totalActions > 1
                ? `${trayId}-tab-${Math.max(
                    0,
                    trayCards.findIndex((card) => card.cardId === activeCardId),
                  )}`
                : undefined
            }
            className={
              showAll
                ? "max-h-[clamp(224px,52vh,580px)] min-h-0 space-y-2 overflow-x-hidden overflow-y-auto pr-0.5 [@media(max-height:640px)]:min-h-[120px]"
                : "max-h-[clamp(224px,52vh,580px)] min-h-0 overflow-x-hidden overflow-y-auto pr-0.5 [@media(max-height:640px)]:min-h-[120px]"
            }
          >
            {renderedCards.map((card) => {
              const isHidden = !showAll && totalActions > 1 && card.cardId !== activeCardId;
              return (
                <div
                  key={card.renderKey}
                  ref={registerCardRef(card.cardId)}
                  tabIndex={-1}
                  hidden={isHidden}
                  data-needs-you-card="true"
                  data-action-kind={card.kind}
                  data-request-id={card.requestId}
                  data-card-key={card.refKey}
                  data-child-thread-id={card.childThreadId ?? undefined}
                  className={isHidden ? "hidden" : CARD_FOCUS_RING_CLASS}
                >
                  {renderCardContent(card)}
                </div>
              );
            })}
            {showAll && pageCount > 1 ? (
              <div
                role="group"
                aria-label={t("Pending action pages")}
                className="flex items-center justify-between gap-2 px-1 py-1 text-2xs text-[var(--ink-secondary)]"
              >
                {[
                  { label: "Previous page", page: showAllPage - 1 },
                  { label: "Next page", page: showAllPage + 1 },
                ].map(({ label, page }) => (
                  <button
                    key={label}
                    type="button"
                    disabled={page < 0 || page >= pageCount}
                    onClick={() => setShowAllPageState({ page, atFocusNonce: effectiveFocusNonce })}
                    className="cursor-pointer rounded-[var(--radius-control)] px-2 py-0.5 font-medium hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30"
                  >
                    {t(label)}
                  </button>
                ))}
                <span className="tabular-nums order-first font-mono">
                  {t("Page {page} of {count}", { page: showAllPage + 1, count: pageCount })}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
