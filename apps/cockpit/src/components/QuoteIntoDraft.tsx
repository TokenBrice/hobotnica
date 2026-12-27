import { Quote, Reply, Undo2, X } from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { useT } from "../i18n/index.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  appendQuoteToDraft,
  buildQuoteBlock,
  buildReplyQuoteBlock,
  collectQuoteExcerpts,
  type QuoteSource,
  type QuoteTarget,
} from "./quoteExcerpt.ts";

export interface QuoteIntoContextValue {
  readonly sourceThreadId: string;
  readonly targets: ReadonlyArray<QuoteTarget>;
  readonly onQuoteTarget: (threadId: string) => void;
}

export const QuoteIntoContext = createContext<QuoteIntoContextValue | null>(null);

export interface QuoteInReplyContextValue {
  readonly threadId: string;
  readonly onQuoteTarget: (threadId: string) => void;
}

/** The thread whose composer sits below this content; null where there is no draft to quote into. */
export const QuoteInReplyContext = createContext<QuoteInReplyContextValue | null>(null);

interface OpenPicker {
  readonly source: QuoteSource & { readonly projectId: string | null };
  readonly markdown: string;
  readonly selection: string | null;
}

interface QuoteReceipt {
  readonly targetThreadId: string;
  /** Null when the quote went into the draft of its own thread. */
  readonly targetTitle: string | null;
  readonly previousText: string;
  readonly nextText: string;
}

export function readSelectionWithin(container: HTMLElement | null): string | null {
  const selection = globalThis.getSelection?.();
  if (container === null || !selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return null;
  }
  const { anchorNode, focusNode } = selection;
  if (!anchorNode || !focusNode || !container.contains(anchorNode)) return null;
  if (!container.contains(focusNode)) return null;
  const text = selection.toString().trim();
  return text === "" ? null : text;
}

function readQuoteSource(threadId: string): OpenPicker["source"] {
  const { shell } = useCockpitStore.getState();
  const thread = shell.threadsById[threadId];
  const project = thread ? shell.projectsById[thread.projectId] : undefined;
  return {
    title: thread?.title || "Untitled chat",
    projectId: thread?.projectId ?? null,
    project: project?.title || "Unknown project",
    branch: thread?.branch ?? null,
  };
}

function isLiveDestination(
  targets: ReadonlyArray<QuoteTarget>,
  sourceThreadId: string,
  threadId: string,
): QuoteTarget | null {
  if (threadId === sourceThreadId) return null;
  const target = targets.find((candidate) => candidate.threadId === threadId);
  const state = useCockpitStore.getState();
  const shell = state.shell.threadsById[threadId];
  const session = rootSession(state, threadId);
  if (
    !target ||
    !shell ||
    state.workspace.order[target.pane - 1] !== threadId ||
    shell.projectId !== target.projectId ||
    shell.archivedAt !== null ||
    shell.deletedAt !== null ||
    session.unavailable ||
    session.projection?.thread.deletedAt != null
  )
    return null;
  return target;
}

function BranchLabel({
  project,
  branch,
}: {
  readonly project: string;
  readonly branch: string | null;
}) {
  return (
    <span className="quote-into-where">
      {project}
      {branch ? <span className="quote-into-branch">⑂ {branch}</span> : null}
    </span>
  );
}

/** Appends quotes to drafts and offers Undo until that draft changes. It never sends. */
function useQuoteReceipt() {
  const t = useT("timeline");
  const [receipt, setReceipt] = useState<QuoteReceipt | null>(null);
  const canUndo = useCockpitStore(
    (state) =>
      receipt !== null &&
      (state.draftsByThreadId[receipt.targetThreadId]?.text ?? "") === receipt.nextText,
  );

  const append = (targetThreadId: string, targetTitle: string | null, block: string) => {
    let previousText = "";
    let nextText = "";
    useCockpitStore.getState().updateThreadDraft(targetThreadId, (current) => {
      previousText = current.text;
      nextText = appendQuoteToDraft(current.text, block);
      return { ...current, text: nextText };
    });
    setReceipt({ targetThreadId, targetTitle, previousText, nextText });
  };

  const undo = () => {
    if (receipt === null) return;
    const { draftsByThreadId, updateThreadDraft } = useCockpitStore.getState();
    if ((draftsByThreadId[receipt.targetThreadId]?.text ?? "") === receipt.nextText) {
      updateThreadDraft(receipt.targetThreadId, (current) =>
        current.text === receipt.nextText ? { ...current, text: receipt.previousText } : current,
      );
    }
    setReceipt(null);
  };

  const node =
    receipt !== null && canUndo ? (
      <p role="status" className="quote-into-receipt">
        <span>
          {receipt.targetTitle === null ? (
            t("Quoted in your draft. Nothing is sent.")
          ) : (
            <>
              {t("Quoted into")} <strong>{receipt.targetTitle}</strong>
            </>
          )}
        </span>
        <button type="button" onClick={undo} className="quote-into-button">
          <Undo2 className="h-3 w-3" />
          {t("Undo")}
        </button>
      </p>
    ) : null;

  return { append, node };
}

/** Quote in reply: `quote` is null where the surrounding view has no composer of its own. */
export function useQuoteInReply(): {
  readonly threadId: string | null;
  readonly quote: ((excerpt: string) => void) | null;
  readonly receipt: ReactNode;
} {
  const context = useContext(QuoteInReplyContext);
  const { append, node } = useQuoteReceipt();
  if (context === null) return { threadId: null, quote: null, receipt: null };
  return {
    threadId: context.threadId,
    quote: (excerpt) => {
      append(context.threadId, null, buildReplyQuoteBlock(excerpt));
      context.onQuoteTarget(context.threadId);
    },
    receipt: node,
  };
}

export function QuoteInReplyButton({
  readExcerpt,
  onQuote,
  label,
  className = "px-1.5 py-0.5",
}: {
  /** Called on press, while the text selection still exists. */
  readonly readExcerpt: () => string | null;
  readonly onQuote: (excerpt: string) => void;
  /** Names an icon-only button; without it the button shows its text. */
  readonly label?: string | undefined;
  readonly className?: string | undefined;
}) {
  const t = useT("timeline");
  const pressed = useRef<string | null>(null);
  return (
    <button
      type="button"
      data-quote-in-reply=""
      onPointerDown={() => {
        pressed.current = readExcerpt();
      }}
      onClick={(event) => {
        // A keyboard click has no press of its own, so an abandoned one must not leak into it.
        const excerpt = (event.detail === 0 ? null : pressed.current) ?? readExcerpt();
        pressed.current = null;
        if (excerpt !== null) onQuote(excerpt);
      }}
      title={label}
      aria-label={label}
      className={`inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${className}`}
    >
      <Reply className="h-3 w-3" />
      {label === undefined ? t("Quote in reply") : null}
    </button>
  );
}

/**
 * Quote into… for one assistant reply: returns the footer trigger and the inline picker or Undo
 * receipt rendered below the footer. Renders nothing without targets from the parent.
 */
export function useQuoteIntoDraft({
  markdown,
  proseRef,
  disabled,
}: {
  readonly markdown: string;
  readonly proseRef: RefObject<HTMLElement | null>;
  readonly disabled: boolean;
}): { readonly trigger: ReactNode; readonly panel: ReactNode } {
  const t = useT("timeline");
  const context = useContext(QuoteIntoContext);
  const [picker, setPicker] = useState<OpenPicker | null>(null);
  const [excerptKey, setExcerptKey] = useState<string | null>(null);
  const [targetId, setTargetId] = useState<string | null>(null);
  const [staleTargetError, setStaleTargetError] = useState(false);
  const { append, node: receipt } = useQuoteReceipt();
  const pointerSelection = useRef<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const panelId = useId();

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- moves DOM focus into the picker once it has mounted
  useEffect(() => {
    if (picker !== null) panelRef.current?.querySelector<HTMLInputElement>("input")?.focus();
  }, [picker]);

  const excerpts = useMemo(
    () => (picker === null ? [] : collectQuoteExcerpts(picker.markdown, picker.selection, t)),
    [picker, t],
  );

  const sourceProjectId = useCockpitStore(
    (state) => state.shell.threadsById[context?.sourceThreadId ?? ""]?.projectId ?? null,
  );

  if (context === null || context.targets.length === 0) return { trigger: null, panel: null };
  const { sourceThreadId, targets, onQuoteTarget } = context;
  const destinations = targets.filter((target) => target.threadId !== sourceThreadId);
  if (destinations.length === 0) return { trigger: null, panel: null };
  const soleSameProjectTarget =
    destinations.length === 1 &&
    sourceProjectId !== null &&
    destinations[0]!.projectId === sourceProjectId
      ? destinations[0]!
      : null;

  const close = (restoreFocus: boolean) => {
    setPicker(null);
    setStaleTargetError(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  const open = () => {
    const selection = pointerSelection.current ?? readSelectionWithin(proseRef.current);
    pointerSelection.current = null;
    if (picker !== null) {
      close(false);
      return;
    }
    const initialExcerpts = collectQuoteExcerpts(markdown, selection, t);
    setPicker({ source: readQuoteSource(sourceThreadId), markdown, selection });
    setExcerptKey(initialExcerpts[0]?.key ?? null);
    setTargetId(null);
    setStaleTargetError(false);
  };

  const quickCommit = (destination: QuoteTarget) => {
    const selection = pointerSelection.current ?? readSelectionWithin(proseRef.current);
    pointerSelection.current = null;
    const live = isLiveDestination(targets, sourceThreadId, destination.threadId);
    if (live === null) {
      open();
      setStaleTargetError(true);
      return;
    }
    const initialExcerpts = collectQuoteExcerpts(markdown, selection, t);
    const chosen = initialExcerpts[0];
    if (!chosen) return;
    const quickBlock = buildQuoteBlock(readQuoteSource(sourceThreadId), chosen.text);
    append(live.threadId, live.title, quickBlock);
    setPicker(null);
    setStaleTargetError(false);
    onQuoteTarget(live.threadId);
  };

  const excerpt = excerpts.find((candidate) => candidate.key === excerptKey) ?? null;
  const target = destinations.find((candidate) => candidate.threadId === targetId) ?? null;
  const block =
    picker !== null && excerpt !== null ? buildQuoteBlock(picker.source, excerpt.text) : "";

  const commit = () => {
    if (picker === null || excerpt === null || targetId === null) return;
    const live = isLiveDestination(targets, sourceThreadId, targetId);
    if (live === null) {
      setTargetId(null);
      setStaleTargetError(true);
      return;
    }
    append(live.threadId, live.title, block);
    setPicker(null);
    setStaleTargetError(false);
    onQuoteTarget(live.threadId);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close(true);
  };

  const trigger = disabled ? null : (
    <>
      {soleSameProjectTarget !== null ? (
        <button
          type="button"
          onPointerDown={() => {
            pointerSelection.current = readSelectionWithin(proseRef.current);
          }}
          onClick={() => quickCommit(soleSameProjectTarget)}
          data-quote-quick=""
          title={t("Quote into pane {pane}: {title}", {
            pane: soleSameProjectTarget.pane,
            title: soleSameProjectTarget.title,
          })}
          aria-label={t("Quick quote into pane {pane}", { pane: soleSameProjectTarget.pane })}
          className="inline-flex cursor-pointer items-center gap-0.5 rounded-[var(--radius-control)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          → 0{soleSameProjectTarget.pane}
        </button>
      ) : null}
      <button
        ref={triggerRef}
        type="button"
        onPointerDown={() => {
          pointerSelection.current = readSelectionWithin(proseRef.current);
        }}
        onClick={open}
        aria-expanded={picker !== null}
        aria-controls={picker !== null ? panelId : undefined}
        data-quote-trigger=""
        aria-label={t("Quote into another draft")}
        className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
      >
        <Quote className="h-3 w-3" />
        {t("Quote into…")}
      </button>
    </>
  );

  const panel =
    picker !== null ? (
      <section
        ref={panelRef}
        id={panelId}
        aria-label={t("Quote into another draft")}
        className="quote-into"
        onKeyDown={handleKeyDown}
      >
        <div className="quote-into-head">
          <span className="quote-into-legend">{t("Quote into…")}</span>
          <button
            type="button"
            onClick={() => close(true)}
            aria-label={t("Cancel quote")}
            className="quote-into-icon"
          >
            <X className="h-3 w-3" />
          </button>
        </div>

        {excerpts.length === 0 ? (
          <p className="quote-into-note">{t("Nothing in this reply can be quoted.")}</p>
        ) : (
          <fieldset className="quote-into-group">
            <legend className="quote-into-legend">{t("Excerpt")}</legend>
            <div className="quote-into-options">
              {excerpts.map((candidate) => (
                <label
                  key={candidate.key}
                  className="quote-into-chip"
                  data-checked={candidate.key === excerptKey ? "true" : undefined}
                >
                  <input
                    type="radio"
                    name={`${panelId}-excerpt`}
                    value={candidate.key}
                    checked={candidate.key === excerptKey}
                    onChange={() => setExcerptKey(candidate.key)}
                  />
                  {candidate.label}
                </label>
              ))}
            </div>
          </fieldset>
        )}

        <fieldset className="quote-into-group">
          <legend className="quote-into-legend">{t("Destination draft")}</legend>
          <div className="quote-into-targets">
            {destinations.map((candidate) => (
              <label
                key={candidate.threadId}
                className="quote-into-target"
                data-checked={candidate.threadId === targetId ? "true" : undefined}
              >
                <input
                  type="radio"
                  name={`${panelId}-target`}
                  value={candidate.threadId}
                  checked={candidate.threadId === targetId}
                  onChange={() => {
                    setTargetId(candidate.threadId);
                    setStaleTargetError(false);
                  }}
                />
                <span className="quote-into-pane">
                  {t("Pane {pane}", { pane: candidate.pane })}
                </span>
                <span className="quote-into-target-title" title={candidate.title}>
                  {candidate.title}
                </span>
                <BranchLabel project={candidate.project} branch={candidate.branch} />
                {candidate.projectId !== picker.source.projectId ? (
                  <span className="quote-into-flag">{t("Other project")}</span>
                ) : null}
              </label>
            ))}
          </div>
        </fieldset>

        {target !== null ? (
          <p className="quote-into-route" data-testid="quote-into-route">
            <span>{t("From")}</span>
            <BranchLabel project={picker.source.project} branch={picker.source.branch} />
            <span aria-hidden="true">→</span>
            <span className="sr-only">{t("to")}</span>
            <span className="quote-into-pane">{t("Pane {pane}", { pane: target.pane })}</span>
            <BranchLabel project={target.project} branch={target.branch} />
          </p>
        ) : null}

        {block !== "" ? (
          <pre className="quote-into-preview" aria-label={t("Quote preview")}>
            {block}
          </pre>
        ) : null}

        {staleTargetError ? (
          <p role="alert" className="quote-into-error">
            {t("That chat is no longer open. Pick another destination.")}
          </p>
        ) : null}

        <div className="quote-into-actions">
          <span className="quote-into-note">{t("Appends to the draft. Nothing is sent.")}</span>
          <button type="button" onClick={() => close(true)} className="quote-into-button">
            {t("Cancel")}
          </button>
          <button
            type="button"
            onClick={commit}
            disabled={target === null || excerpt === null}
            className="quote-into-button"
            data-primary="true"
          >
            {t("Add to draft")}
          </button>
        </div>
      </section>
    ) : (
      receipt
    );

  return { trigger, panel };
}
