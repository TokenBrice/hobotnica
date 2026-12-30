import type { WireOrchestrationV2ProjectedTurnItem } from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  FileDiff,
  History,
  List,
  Search,
  X,
} from "lucide-react";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { useT } from "../i18n/index.ts";
import { isImeKeyEvent } from "../state/cockpitHelpers.ts";
import { pushEscapeLayer } from "../state/escapeLayers.ts";
import { formatClock } from "./threadChanges.ts";

export interface TimelineFindBarProps {
  readonly rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  readonly focusNonce: number;
  readonly hasMoreHistory: boolean;
  readonly loadingOlderHistory: boolean;
  readonly onLoadOlderHistory: () => void;
  readonly onJumpToRow: (rowKey: string, query?: string) => void;
  readonly onActiveMatchChange: (
    match: { readonly rowKey: string; readonly query: string } | null,
  ) => void;
  readonly onOpenAllThreadsSearch?: (() => void) | undefined;
  readonly onClose: () => void;
}

interface SearchableRow {
  readonly rowKey: string;
  readonly text: string;
  readonly kind: "user" | "assistant" | "error" | "file" | "other";
  readonly preview: string;
  readonly timeMs: number | undefined;
}

function toolOutputText(output: unknown): string {
  if (output == null) return "";
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return output.map(toolOutputText).join(" ");
  // Search the values, so a query never matches JSON keys or escapes.
  return typeof output === "object"
    ? Object.values(output).map(toolOutputText).join(" ")
    : String(output);
}

function rowSearchText(row: WireOrchestrationV2ProjectedTurnItem): SearchableRow {
  const { item } = row;
  const rowKey = `${row.sourceThreadId}:${row.sourceItemId}`;
  const rawTime = Date.parse(item.startedAt ?? item.updatedAt);
  const timeMs = Number.isFinite(rawTime) ? rawTime : undefined;

  switch (item.type) {
    case "user_message":
      return {
        rowKey,
        text: item.text,
        kind: "user",
        preview: item.text.trim().replace(/\s+/gu, " ").slice(0, 76),
        timeMs,
      };
    case "assistant_message":
      return {
        rowKey,
        text: item.text,
        kind: "assistant",
        preview: item.text.trim().replace(/\s+/gu, " ").slice(0, 76),
        timeMs,
      };
    case "command_execution": {
      const failed =
        item.status !== "cancelled" &&
        item.status !== "interrupted" &&
        (item.status === "failed" ||
          item.outputIndicatesFailure ||
          (item.exitCode !== undefined && item.exitCode !== 0));
      return {
        rowKey,
        text: [item.title, item.input, item.output].filter(Boolean).join(" "),
        kind: failed ? "error" : "other",
        preview: (item.title || item.input).trim().slice(0, 72),
        timeMs,
      };
    }
    case "file_change":
      return {
        rowKey,
        text: [item.fileName ?? "", item.title ?? ""].filter(Boolean).join(" "),
        kind: "file",
        preview: (item.fileName || item.title || "").trim(),
        timeMs,
      };
    case "error": {
      const errorText = [item.title || item.failure.class, item.failure.message]
        .filter(Boolean)
        .join(" ");
      return {
        rowKey,
        text: errorText,
        kind: "error",
        preview: (item.failure.message || item.title || item.failure.class).trim().slice(0, 72),
        timeMs,
      };
    }
    case "dynamic_tool": {
      const failed = item.status === "failed";
      return {
        rowKey,
        text: [item.toolName, item.title, toolOutputText(item.output)].filter(Boolean).join(" "),
        kind: failed ? "error" : "other",
        preview: (item.title || item.toolName || "").trim().slice(0, 72),
        timeMs,
      };
    }
    case "reasoning":
      return {
        rowKey,
        text: item.text,
        kind: "other",
        preview: item.text.trim().replace(/\s+/gu, " ").slice(0, 76),
        timeMs,
      };
    default:
      return {
        rowKey,
        text: item.title ?? "",
        kind: "other",
        preview: (item.title ?? "").trim().slice(0, 72),
        timeMs,
      };
  }
}

function createRowIndexer() {
  const searchCache = new WeakMap<WireOrchestrationV2ProjectedTurnItem, SearchableRow>();
  return (row: WireOrchestrationV2ProjectedTurnItem) => {
    const cached = searchCache.get(row);
    if (cached) return cached;
    const metadata = rowSearchText(row);
    const indexed = { ...metadata, text: metadata.text.toLowerCase() };
    searchCache.set(row, indexed);
    return indexed;
  };
}

export const TimelineFindBar = memo(function TimelineFindBar({
  rows,
  focusNonce,
  hasMoreHistory,
  loadingOlderHistory,
  onLoadOlderHistory,
  onJumpToRow,
  onActiveMatchChange,
  onOpenAllThreadsSearch,
  onClose,
}: TimelineFindBarProps) {
  const t = useT("timeline");
  const barRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const [turnsOpen, setTurnsOpen] = useState(false);
  const [errorCursor, setErrorCursor] = useState(-1);
  const [fileCursor, setFileCursor] = useState(-1);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- moves focus into the pane find input whenever Ctrl+F opens or re-focuses it
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, [focusNonce]);

  const [indexRow] = useState(createRowIndexer);
  const indexed = useMemo(() => rows.map(indexRow), [rows, indexRow]);
  const turns = useMemo(() => indexed.filter((entry) => entry.kind === "user"), [indexed]);
  const errors = useMemo(() => indexed.filter((entry) => entry.kind === "error"), [indexed]);
  const files = useMemo(() => indexed.filter((entry) => entry.kind === "file"), [indexed]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- registers the open turns dropdown with the shared Escape layer stack so Escape does not close the find bar
  useEffect(() => {
    if (!turnsOpen || turns.length === 0) return;
    return pushEscapeLayer(() => {
      if (barRef.current?.closest("[inert]")) return false;
      setTurnsOpen(false);
      return true;
    });
  }, [turns.length, turnsOpen]);

  const trimmedQuery = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (trimmedQuery.length === 0) return [];
    return indexed.filter((entry) => entry.text.includes(trimmedQuery));
  }, [indexed, trimmedQuery]);

  const clampedIndex =
    matches.length > 0 ? ((matchIndex % matches.length) + matches.length) % matches.length : 0;
  const activeRowKey = matches[clampedIndex]?.rowKey ?? null;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- syncs active find match highlight and scroll reveal in parent Timeline
  useEffect(() => {
    if (activeRowKey === null) {
      onActiveMatchChange(null);
      return;
    }
    onActiveMatchChange({ rowKey: activeRowKey, query: trimmedQuery });
  }, [activeRowKey, onActiveMatchChange, trimmedQuery]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clears find highlights when the find bar unmounts
  useEffect(() => () => onActiveMatchChange(null), [onActiveMatchChange]);

  const stepMatch = (delta: 1 | -1) => {
    if (matches.length === 0) return;
    const nextIdx = (clampedIndex + delta + matches.length) % matches.length;
    setMatchIndex(nextIdx);
    const target = matches[nextIdx];
    if (target) onJumpToRow(target.rowKey, trimmedQuery);
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeKeyEvent(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (turnsOpen) {
        setTurnsOpen(false);
      } else {
        onClose();
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      stepMatch(event.shiftKey ? -1 : 1);
    }
  };

  const cycleCategory = (
    list: ReadonlyArray<SearchableRow>,
    cursor: number,
    setCursor: (next: number) => void,
  ) => {
    if (list.length === 0) return;
    const next = (cursor + 1) % list.length;
    setCursor(next);
    setTurnsOpen(false);
    onJumpToRow(list[next]!.rowKey);
  };

  return (
    <div
      ref={barRef}
      data-timeline-find-bar="true"
      role="search"
      aria-label={t("Find in conversation")}
      className="timeline-find-bar"
    >
      <div className="timeline-find-inner">
        <div className="timeline-find-input-wrap">
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => {
              const nextValue = event.target.value;
              setQuery(nextValue);
              setMatchIndex(0);
              const q = nextValue.trim().toLowerCase();
              if (q.length > 0) {
                const first = indexed.find((entry) => entry.text.includes(q));
                if (first) onJumpToRow(first.rowKey, q);
              }
            }}
            onKeyDown={handleInputKeyDown}
            placeholder={t("Find in conversation...")}
            aria-label={t("Find in conversation")}
            className="timeline-find-input"
          />
          {trimmedQuery.length > 0 ? (
            <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
              {matches.length > 0 ? `${clampedIndex + 1}/${matches.length}` : "0/0"}
            </span>
          ) : null}
          <button
            type="button"
            disabled={matches.length === 0}
            onClick={() => stepMatch(-1)}
            aria-label={t("Previous match")}
            title={t("Previous match")}
            className="timeline-find-icon"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={matches.length === 0}
            onClick={() => stepMatch(1)}
            aria-label={t("Next match")}
            title={t("Next match")}
            className="timeline-find-icon"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="timeline-find-chips">
          {turns.length > 0 ? (
            <button
              type="button"
              aria-expanded={turnsOpen}
              onClick={() => setTurnsOpen((prev) => !prev)}
              className="timeline-find-chip"
              data-active={turnsOpen ? "true" : undefined}
            >
              <List className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="timeline-find-chip-label">{t("Turns")}</span>
              <span className="tabular-nums">{turns.length}</span>
            </button>
          ) : null}

          {errors.length > 0 ? (
            <button
              type="button"
              onClick={() => cycleCategory(errors, errorCursor, setErrorCursor)}
              className="timeline-find-chip"
              data-tone="fail"
              title={t("Jump to next error")}
            >
              <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="timeline-find-chip-label">{t("Errors")}</span>
              <span className="tabular-nums">{errors.length}</span>
            </button>
          ) : null}

          {files.length > 0 ? (
            <button
              type="button"
              onClick={() => cycleCategory(files, fileCursor, setFileCursor)}
              className="timeline-find-chip"
              title={t("Jump to next edited file")}
            >
              <FileDiff className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="timeline-find-chip-label">{t("Files")}</span>
              <span className="tabular-nums">{files.length}</span>
            </button>
          ) : null}

          {hasMoreHistory ? (
            <button
              type="button"
              disabled={loadingOlderHistory}
              onClick={onLoadOlderHistory}
              className="timeline-find-chip"
              title={t("Load earlier history to include older messages")}
            >
              <History className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="timeline-find-chip-label">
                {loadingOlderHistory ? t("Loading...") : t("Earlier")}
              </span>
            </button>
          ) : null}

          {onOpenAllThreadsSearch ? (
            <button
              type="button"
              onClick={onOpenAllThreadsSearch}
              className="timeline-find-chip"
              title={t("Search all threads")}
            >
              {t("All threads")}
            </button>
          ) : null}

          <button
            type="button"
            onClick={onClose}
            aria-label={t("Close find bar")}
            title={t("Close find bar")}
            className="timeline-find-icon"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {turnsOpen && turns.length > 0 ? (
        <ul className="timeline-find-menu" aria-label={t("Conversation turns")}>
          {turns.map((turn, idx) => (
            <li key={turn.rowKey}>
              <button
                type="button"
                onClick={() => {
                  setTurnsOpen(false);
                  onJumpToRow(turn.rowKey);
                }}
                className="timeline-find-menu-item"
              >
                <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--pane-signal,var(--syn-cyan))]">
                  {String(idx + 1).padStart(2, "0")}
                </span>
                <span className="min-w-0 flex-1 truncate">
                  {turn.preview || t("(empty prompt)")}
                </span>
                {turn.timeMs !== undefined ? (
                  <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
                    {formatClock(turn.timeMs)}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
});
