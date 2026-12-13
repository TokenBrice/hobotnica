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
import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-triage.css";
import { deriveAttentionInbox, type AttentionInboxRow } from "../../state/attentionInbox.ts";
import { isEditableElement } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  countTriageCategories,
  deriveTriageBlastRadius,
  matchesTriageCategory,
  TRIAGE_CATEGORIES,
  type TriageCategory,
} from "../../state/triageBlastRadius.ts";
import { ElapsedTimer } from "../ElapsedTimer.tsx";
import { PanelErrorBoundary, retryableLazy } from "../PanelErrorBoundary.tsx";

const NeedsYouTray = retryableLazy(() =>
  import("../NeedsYouTray.tsx").then((mod) => ({ default: mod.NeedsYouTray })),
);

export interface AttentionTriageViewProps {
  readonly onOpenThread?: ((threadId: string) => void) | undefined;
}

type RowKind = NonNullable<AttentionInboxRow["action"]>["kind"];
type Tone = "gold" | "uv" | "cyan" | "amber" | "mint" | "muted";

const KIND_META: Readonly<Record<RowKind, { readonly pill: string; readonly tone: Tone }>> = {
  approval: { pill: "EXEC APPROVAL", tone: "gold" },
  secret: { pill: "SECRET REQUEST", tone: "uv" },
  question: { pill: "OPERATOR QUESTION", tone: "cyan" },
  paused_task: { pill: "PAUSED SEAT", tone: "amber" },
};
const OVERFLOW_META = { pill: "MORE PENDING", tone: "muted" } as const;

const CATEGORY_LABELS: Readonly<Record<TriageCategory, string>> = {
  all: "All",
  approval: "Approvals",
  secret: "Secrets",
  question: "Questions",
  paused_task: "Paused",
};

const metaOf = (row: AttentionInboxRow) =>
  row.action ? KIND_META[row.action.kind] : OVERFLOW_META;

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

export function AttentionTriageView({ onOpenThread }: AttentionTriageViewProps) {
  const shell = useCockpitStore((state) => state.shell);
  const setActiveLens = useCockpitStore((state) => state.setActiveLens);
  const listRef = useRef<HTMLOListElement>(null);

  const rows = useMemo(() => deriveAttentionInbox(shell), [shell]);
  const counts = useMemo(() => countTriageCategories(rows), [rows]);
  const [category, setCategory] = useState<TriageCategory>("all");
  const [selection, setSelection] = useState<{
    readonly key: string | null;
    readonly index: number;
  }>({ key: null, index: 0 });
  const filtered = useMemo(
    () => rows.filter((row) => matchesTriageCategory(row, category)),
    [rows, category],
  );

  // A resolved item drops out of the queue: fall through to the item now at its position.
  const keyedIndex =
    selection.key === null ? -1 : filtered.findIndex((row) => row.key === selection.key);
  const selectedIndex =
    keyedIndex >= 0
      ? keyedIndex
      : filtered.length === 0
        ? -1
        : Math.min(selection.index, filtered.length - 1);
  const selectedRow = selectedIndex >= 0 ? (filtered[selectedIndex] ?? null) : null;
  const selectedKey = selectedRow?.key ?? null;
  if (
    selectedRow !== null &&
    (selection.key !== selectedRow.key || selection.index !== selectedIndex)
  ) {
    setSelection({ key: selectedRow.key, index: selectedIndex });
  }

  const selectIndex = (index: number) => {
    const row = filtered[index];
    if (!row) return;
    setSelection({ key: row.key, index });
    scrollCardIntoView(listRef.current, index);
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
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
      const row = filtered[next];
      if (!row) return;
      setSelection({ key: row.key, index: next });
      scrollCardIntoView(listRef.current, next);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [filtered, listRef, selectedIndex]);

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

  if (rows.length === 0) {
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
  const selectedMeta = selectedRow ? metaOf(selectedRow) : OVERFLOW_META;
  const isSecret = selectedRow?.action?.kind === "secret";

  const openInSynapse = () => {
    if (!selectedRow) return;
    if (onOpenThread) onOpenThread(selectedRow.destination);
    else useCockpitStore.getState().selectThread(selectedRow.destination);
    // Selecting a different root thread clears the focus target, so it is re-requested afterwards.
    useCockpitStore.getState().requestFocusNeedsYou(selectedRow.focus);
  };

  return (
    <div className="syn-triage-root syn-topo-canvas" data-slot="attention-triage">
      <div className="syn-triage">
        <aside className="syn-triage-queue" aria-label="Priority queue">
          <div className="flex items-center justify-between gap-2 px-3 pt-3">
            <span className="syn-triage-heading">Priority queue</span>
            <span className="syn-triage-heading tabular-nums">{rows.length} pending</span>
          </div>
          <div role="tablist" aria-label="Triage filters" className="syn-triage-tabs">
            {TRIAGE_CATEGORIES.map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={category === id}
                className="syn-triage-tab"
                onClick={() => {
                  setCategory(id);
                  setSelection((current) => ({ ...current, index: 0 }));
                }}
              >
                {`${CATEGORY_LABELS[id]} (${counts[id]})`}
              </button>
            ))}
          </div>
          <ol ref={listRef} className="syn-triage-list" aria-label="Attention items">
            {filtered.length === 0 ? (
              <li role="status" className="px-2 py-3 text-xs text-[var(--ink-muted)]">
                Nothing pending in this filter.
              </li>
            ) : null}
            {filtered.map((row, index) => {
              const meta = metaOf(row);
              const project = shell.projectsById[row.thread.projectId]?.title;
              const owner =
                row.destination === row.thread.id
                  ? null
                  : shell.threadsById[row.destination]?.title;
              return (
                <li key={row.key}>
                  <button
                    type="button"
                    className="syn-triage-card"
                    data-tone={meta.tone}
                    data-triage-index={index}
                    aria-current={index === selectedIndex ? "true" : undefined}
                    onClick={() => selectIndex(index)}
                  >
                    <span className="syn-triage-kbd" aria-hidden="true">
                      {index < 9 ? index + 1 : "·"}
                    </span>
                    <span className="flex min-w-0 flex-col gap-1">
                      <span className="flex min-w-0 items-center justify-between gap-2">
                        <span className="syn-triage-pill">{meta.pill}</span>
                        <WaitTimer row={row} />
                      </span>
                      <span className="break-words text-xs font-medium text-[var(--ink-primary)]">
                        {row.label}
                      </span>
                      <span className="truncate text-2xs text-[var(--ink-muted)]">
                        {[project, owner, row.thread.title].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
          <p className="syn-triage-footer">J/K Navigate · 1-9 Jump · Esc Return</p>
        </aside>

        <section className="syn-triage-stage" aria-label="Deep context stage">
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

              <div className="syn-triage-telemetry" role="group" aria-label="Blast radius">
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
