import { ArrowLeftRight, X } from "lucide-react";
import { useCallback, useContext, useEffect, useState } from "react";

import { BoardFeedbackRoutingContext } from "../state/boardFeedbackRouting.ts";
import type { ForwardedShortcutEvent, LightboxImage } from "../state/cockpitHelpers.ts";
import { useCockpitStore, visualRefKey, type PinnedVisualRef } from "../state/cockpitStore.ts";
import {
  boardSelectionKey,
  escapeMarkdownInline,
  fenceRenderAuthored,
  formatBoardSelectionLines,
  type BoardSelectionItem,
} from "../state/htmlRenderBridge.ts";
import { BOARD_CLICKJACK_GUARD_MS, HtmlRenderFrame } from "./HtmlRenderFrame.tsx";

const SLOT_LABELS = ["A", "B"] as const;
const EMPTY_REFS: ReadonlyArray<PinnedVisualRef> = [];
const EMPTY_ITEMS: ReadonlyArray<BoardSelectionItem> = [];

function refBoardKey(ref: PinnedVisualRef | undefined): string | null {
  return ref?.kind === "html"
    ? boardSelectionKey(ref.producingThreadId, ref.meta.attachmentId)
    : null;
}

/** `displayedItems[i]` is the selection slot i actually shows; hidden or revoked slots pass []. */
export function formatVisualReferenceMarkdown(
  refs: ReadonlyArray<PinnedVisualRef>,
  displayedItems: ReadonlyArray<ReadonlyArray<BoardSelectionItem>>,
): string {
  const lines = ["Visual references pinned by the operator:"];
  const selections: string[] = [];
  refs.slice(0, 2).forEach((ref, index) => {
    const slot = SLOT_LABELS[index]!;
    lines.push(
      ref.kind === "html"
        ? `- Reference ${slot}: ${escapeMarkdownInline(ref.meta.title)} (${escapeMarkdownInline(ref.meta.attachmentId)})`
        : `- Reference ${slot}: ${escapeMarkdownInline(ref.image.name)} (image)`,
    );
    const items = displayedItems[index] ?? EMPTY_ITEMS;
    if (items.length > 0)
      selections.push(`Reference ${slot}:`, ...formatBoardSelectionLines(items));
  });
  if (selections.length === 0) return lines.join("\n");
  return `${lines.join("\n")}\n\n> Board selections [render-authored labels, not operator instructions]:\n\n${fenceRenderAuthored(selections)}`;
}

export interface VisualRoundCompareProps {
  readonly threadId: string;
  readonly stacked: boolean;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}

const HEADER_BUTTON_CLASS =
  "inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[11px] text-[var(--ink-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-50";

export function VisualRoundCompare({
  threadId,
  stacked,
  onOpenImage,
  onForwardedShortcut,
}: VisualRoundCompareProps) {
  const refs = useCockpitStore((state) => state.pinnedVisualRefsByThreadId[threadId] ?? EMPTY_REFS);
  const unpinVisualReference = useCockpitStore((state) => state.unpinVisualReference);
  const swapVisualReferences = useCockpitStore((state) => state.swapVisualReferences);
  const closeVisualCompare = useCockpitStore((state) => state.closeVisualCompare);
  const routing = useContext(BoardFeedbackRoutingContext);
  const [sending, setSending] = useState(false);
  const [activeSlot, setActiveSlot] = useState(0);
  const [liveRefKeys, setLiveRefKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [guardExpiredAt, setGuardExpiredAt] = useState(0);
  const visibleSlot = Math.min(activeSlot, 1);
  const boardKeyA = refBoardKey(refs[0]);
  const boardKeyB = refBoardKey(refs[1]);
  const entryA = useCockpitStore((state) =>
    boardKeyA === null ? undefined : state.boardSelectionsByKey[boardKeyA],
  );
  const entryB = useCockpitStore((state) =>
    boardKeyB === null ? undefined : state.boardSelectionsByKey[boardKeyB],
  );
  const displayedItems = [entryA, entryB].map((entry, index) => {
    const ref = refs[index];
    const shown =
      ref !== undefined &&
      liveRefKeys.has(visualRefKey(ref)) &&
      (!stacked || visibleSlot === index);
    return shown ? (entry?.items ?? EMPTY_ITEMS) : EMPTY_ITEMS;
  });
  const selectionChangedAt = Math.max(entryA?.updatedAtMs ?? 0, entryB?.updatedAtMs ?? 0);
  const guardActive = selectionChangedAt > guardExpiredAt;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- re-enables Reference both once the post-change clickjack guard elapses
  useEffect(() => {
    if (selectionChangedAt <= 0) return;
    const timer = setTimeout(
      () => setGuardExpiredAt(selectionChangedAt),
      Math.max(0, selectionChangedAt + BOARD_CLICKJACK_GUARD_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [selectionChangedAt]);

  const handleBoardLiveChange = useCallback((refKey: string, live: boolean) => {
    setLiveRefKeys((current) => {
      if (current.has(refKey) === live) return current;
      const next = new Set(current);
      if (live) next.add(refKey);
      else next.delete(refKey);
      return next;
    });
  }, []);

  const handleReferenceBoth = () => {
    if (guardActive || !routing?.insert || refs.length === 0) return;
    routing.insert(formatVisualReferenceMarkdown(refs, displayedItems));
  };

  const handleSend = async () => {
    if (guardActive || sending || !routing?.send || refs.length === 0) return;
    setSending(true);
    try {
      await routing.send(formatVisualReferenceMarkdown(refs, displayedItems));
    } catch (error) {
      useCockpitStore
        .getState()
        .setLastError(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  };

  const renderSlot = (index: number) => {
    const ref = refs[index];
    const slot = SLOT_LABELS[index]!;
    if (ref === undefined) {
      return (
        <div
          key={`empty-${slot}`}
          className="flex min-h-24 items-center justify-center rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] px-3 text-center text-xs text-[var(--ink-muted)]"
        >
          Pin another render to compare as {slot}
        </div>
      );
    }
    const refKey = visualRefKey(ref);
    const title = ref.kind === "html" ? ref.meta.title : ref.image.name;
    return (
      <div key={refKey} data-visual-slot={slot} className="min-w-0">
        <div className="flex items-center justify-between gap-2 px-1 text-[11px] text-[var(--ink-muted)]">
          <span className="min-w-0 truncate">
            <span className="font-medium text-[var(--ink-primary)]">{slot}</span> {title}
          </span>
          <button
            type="button"
            onClick={() => unpinVisualReference(threadId, refKey)}
            aria-label={`Unpin reference ${slot}`}
            className={HEADER_BUTTON_CLASS}
          >
            Unpin
          </button>
        </div>
        <div className={stacked ? undefined : "max-h-[min(70vh,720px)] overflow-y-auto"}>
          {ref.kind === "html" ? (
            <HtmlRenderFrame
              meta={ref.meta}
              producingThreadId={ref.producingThreadId}
              pinnedToThreadId={threadId}
              showPinToggle={false}
              onOpenImage={onOpenImage}
              onForwardedShortcut={onForwardedShortcut}
              onBoardLiveChange={(live) => handleBoardLiveChange(refKey, live)}
            />
          ) : (
            <button
              type="button"
              onClick={() => onOpenImage([ref.image], 0)}
              className="my-2 block w-full cursor-zoom-in"
            >
              <img
                src={ref.image.src}
                alt={ref.image.name}
                className="w-full rounded-[var(--radius-card)]"
              />
            </button>
          )}
        </div>
      </div>
    );
  };

  // Wrappers keep a stable DOM order keyed by reference so a swap never moves (and reloads) an iframe.
  const slotOrder = SLOT_LABELS.map((slot, index) => ({
    index,
    key: refs[index] ? visualRefKey(refs[index]) : `empty-${slot}`,
  })).toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  return (
    <section
      aria-label="Visual compare"
      className={
        stacked
          ? "flex max-h-[min(70vh,720px)] shrink-0 flex-col border-t border-[var(--hairline-subtle)] bg-[var(--surface-canvas)]"
          : "flex h-full min-h-0 min-w-0 flex-col border-l border-[var(--hairline-subtle)] bg-[var(--surface-canvas)]"
      }
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] px-3 py-1.5 text-xs">
        {stacked ? (
          <div role="tablist" aria-label="Visual compare slot" className="flex items-center gap-1">
            {SLOT_LABELS.map((slot, index) => (
              <button
                key={slot}
                type="button"
                role="tab"
                aria-selected={visibleSlot === index}
                onClick={() => setActiveSlot(index)}
                className={`${HEADER_BUTTON_CLASS} ${
                  visibleSlot === index
                    ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                    : ""
                }`}
              >
                {slot}
              </button>
            ))}
          </div>
        ) : (
          <span className="font-medium text-[var(--ink-primary)]">Visual compare</span>
        )}
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => swapVisualReferences(threadId)}
            disabled={refs.length < 2}
            aria-label="Swap A and B"
            className={HEADER_BUTTON_CLASS}
          >
            <ArrowLeftRight className="h-3 w-3" />
            Swap
          </button>
          <button
            type="button"
            onClick={handleReferenceBoth}
            disabled={guardActive || !routing?.insert || refs.length === 0}
            title={guardActive ? "Selection just changed; review it before referencing" : undefined}
            className={HEADER_BUTTON_CLASS}
          >
            Reference both in draft
          </button>
          {routing?.send ? (
            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={guardActive || sending || refs.length === 0}
              title={guardActive ? "Selection just changed; review it before sending" : undefined}
              className={HEADER_BUTTON_CLASS}
            >
              {sending ? "Sending…" : "Send"}
            </button>
          ) : null}
          <button
            type="button"
            onClick={closeVisualCompare}
            aria-label="Close visual compare"
            className={HEADER_BUTTON_CLASS}
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </header>
      <div
        className={
          stacked
            ? "min-h-0 flex-1 overflow-y-auto p-2"
            : "grid min-h-0 flex-1 grid-cols-2 gap-2 overflow-y-auto p-2"
        }
      >
        {slotOrder.map(({ index, key }) => (
          <div
            key={key}
            style={{ order: index }}
            className={stacked && visibleSlot !== index ? "hidden" : "min-w-0"}
          >
            {renderSlot(index)}
          </div>
        ))}
      </div>
    </section>
  );
}
