import { ArrowLeft, ChevronRight, Folder, FolderGit2, FolderPlus, Search, X } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { useT, type Translator } from "../../i18n/index.ts";
import { renderWithTwoSlots } from "../../i18n/renderSlots.ts";
import { GitHubLogoIcon, GitLogoIcon } from "../GitIcons.tsx";
import { type ModalView, type SmartSourceMatch } from "./addProjectHelpers.ts";

interface SourceOption {
  readonly id: Exclude<ModalView, "sources">;
  readonly title: string;
  readonly description: string;
  readonly keywords: string;
  readonly icon: ReactNode;
}

function buildSourceOptions(t: Translator): ReadonlyArray<SourceOption> {
  return [
    {
      id: "new",
      title: t("New project"),
      description: t("Start a new Git repository from a name"),
      keywords: "create init git repo blank нови пројекат репозиторијум направи",
      icon: <FolderGit2 className="h-4 w-4 shrink-0 text-[var(--ink-secondary)]" />,
    },
    {
      id: "local",
      title: t("Local folder"),
      description: t("Browse a folder on disk"),
      keywords:
        "open directory disk filesystem browse path локална фасцикла директоријум диск путања",
      icon: <Folder className="h-4 w-4 shrink-0 text-[var(--ink-secondary)]" />,
    },
    {
      id: "git-url",
      title: "Git URL",
      description: t("Clone from a remote URL"),
      keywords: "clone remote ssh https url клонирај удаљени",
      icon: <GitLogoIcon size={16} />,
    },
    {
      id: "github",
      title: t("GitHub repository"),
      description: t("Clone owner/repo from GitHub"),
      keywords: "gh github clone repository owner репозиторијум клонирај",
      icon: <GitHubLogoIcon size={16} colored />,
    },
  ];
}

export function CloseAddProjectButton({
  onClose,
  shrink = false,
}: {
  readonly onClose: () => void;
  readonly shrink?: boolean;
}) {
  const t = useT("projects");
  return (
    <button
      type="button"
      onClick={onClose}
      aria-label={t("Close add project dialog")}
      className={`${shrink ? "shrink-0 " : ""}cursor-pointer rounded-[var(--radius-control)] border border-transparent p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]`}
    >
      <X className="h-4 w-4" />
    </button>
  );
}

/** Header of a step reached from the sources list: a way back, the step title, and close. */
export function AddProjectStepHeader({
  onBack,
  onClose,
  children,
}: {
  readonly onBack: () => void;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const t = useT("projects");
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] px-4 py-3">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          aria-label={t("Back to sources")}
          className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-transparent px-2 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>{t("Sources")}</span>
        </button>
        <span className="text-[var(--ink-muted)]">/</span>
        {children}
      </div>
      <CloseAddProjectButton onClose={onClose} />
    </div>
  );
}

export function AddProjectStepActions({
  onBack,
  children,
}: {
  readonly onBack: () => void;
  readonly children: ReactNode;
}) {
  const t = useT("projects");
  return (
    <div className="flex justify-end gap-2 pt-1">
      <button
        type="button"
        onClick={onBack}
        className="cursor-pointer rounded-[var(--radius-control)] px-3 py-1.5 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
      >
        {t("Back")}
      </button>
      {children}
    </div>
  );
}

export function AddProjectStepError({ message }: { readonly message: string | null }) {
  if (!message) return null;
  return (
    <p
      role="alert"
      className="rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-1.5 text-xs text-[var(--status-failed)]"
    >
      {message}
    </p>
  );
}

/** A labelled text input of a step form; children sit to the right of the input. */
export function AddProjectField({
  id,
  label,
  value,
  onChange,
  placeholder,
  inputRef,
  mono = true,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder: string;
  readonly inputRef?: RefObject<HTMLInputElement | null>;
  readonly mono?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <label
        htmlFor={id}
        className="block text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase"
      >
        {label}
      </label>
      <div className="flex items-center gap-2">
        <input
          id={id}
          ref={inputRef}
          type="text"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          className={`${mono ? "font-mono " : ""}min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none`}
        />
        {children}
      </div>
    </div>
  );
}

export interface AddProjectSourcesStepProps {
  readonly query: string;
  readonly onQueryChange: (nextQuery: string) => void;
  readonly sourceIndex: number;
  readonly onSourceIndexChange: (next: number | ((prev: number) => number)) => void;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly detectInput: (raw: string, t?: Translator) => SmartSourceMatch | null;
  readonly onSelectView: (nextView: Exclude<ModalView, "sources">, prefill?: string) => void;
  readonly onClose: () => void;
}

export function AddProjectSourcesStep({
  query,
  onQueryChange,
  sourceIndex,
  onSourceIndexChange,
  inputRef,
  detectInput,
  onSelectView,
  onClose,
}: AddProjectSourcesStepProps) {
  const t = useT("projects");
  const sourceOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const sourceOptions = useMemo(() => buildSourceOptions(t), [t]);
  const smartMatch = useMemo(() => detectInput(query, t), [detectInput, query, t]);

  const filteredSources = useMemo(() => {
    const lower = query.trim().toLowerCase();
    if (lower.length === 0 || smartMatch !== null) return sourceOptions;
    return sourceOptions.filter(
      (option) =>
        option.title.toLowerCase().includes(lower) ||
        option.description.toLowerCase().includes(lower) ||
        option.keywords.includes(lower),
    );
  }, [query, smartMatch, sourceOptions]);

  const clampedSourceIndex =
    filteredSources.length === 0 ? 0 : Math.min(sourceIndex, filteredSources.length - 1);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- scrolls keyboard-selected source option into view inside listbox
  useEffect(() => {
    sourceOptionRefs.current[clampedSourceIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [clampedSourceIndex]);

  const handleSourcesPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData?.getData("text") ?? "";
    const detected = detectInput(pasted);
    if (detected !== null) {
      event.preventDefault();
      onSelectView(detected.view, detected.value);
    }
  };

  const handleSourcesKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const targetEl = event.target instanceof HTMLElement ? event.target : null;
    const isInteractiveTarget = targetEl !== null && targetEl.closest("button, a") !== null;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filteredSources.length > 0) {
        onSourceIndexChange((prev) => (prev + 1) % filteredSources.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filteredSources.length > 0) {
        onSourceIndexChange((prev) => (prev - 1 + filteredSources.length) % filteredSources.length);
      }
      return;
    }
    if (event.key === "Enter") {
      if (isInteractiveTarget) {
        return;
      }
      event.preventDefault();
      if (smartMatch !== null) {
        onSelectView(smartMatch.view, smartMatch.value);
        return;
      }
      const chosen = filteredSources[clampedSourceIndex];
      if (chosen) {
        onSelectView(chosen.id);
      }
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={handleSourcesKeyDown}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] px-4 py-3">
        <div className="flex items-center gap-2">
          <FolderPlus className="h-4 w-4 text-[var(--ink-secondary)]" />
          <h2 className="text-sm font-semibold text-[var(--ink-primary)]">{t("Add project")}</h2>
        </div>
        <CloseAddProjectButton onClose={onClose} />
      </div>

      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-4 py-2.5 transition-colors focus-within:border-[var(--ring-focus)]">
        <Search className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(event) => {
            onQueryChange(event.target.value);
            onSourceIndexChange(0);
          }}
          onPaste={handleSourcesPaste}
          placeholder={t("Filter sources or paste path / URL / owner/repo...")}
          aria-label={t("Filter sources or paste path, URL, or owner/repo")}
          className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
        />
      </div>

      {smartMatch !== null ? (
        <div className="shrink-0 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-4 py-2">
          <button
            type="button"
            onClick={() => onSelectView(smartMatch.view, smartMatch.value)}
            className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-control)] bg-[var(--surface-active)] px-2.5 py-1.5 text-left text-xs text-[var(--ink-primary)]"
          >
            <span className="truncate">
              {renderWithTwoSlots(
                t("Open {value} in {source}", { value: "\u0001", source: "\u0002" }),
                <span className="font-mono">{smartMatch.value}</span>,
                <span className="font-medium">{smartMatch.label}</span>,
              )}
            </span>
            <kbd className="cockpit-kbd shrink-0">Enter</kbd>
          </button>
        </div>
      ) : null}

      <div
        role="listbox"
        aria-label={t("Project sources")}
        className="min-h-0 flex-1 space-y-1 overflow-x-hidden overflow-y-auto p-2"
      >
        {filteredSources.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-[var(--ink-muted)]">
            {t("No matching sources.")}
          </p>
        ) : (
          filteredSources.map((option, index) => {
            const isActive = index === clampedSourceIndex;
            return (
              <button
                key={option.id}
                ref={(el) => {
                  sourceOptionRefs.current[index] = el;
                }}
                type="button"
                role="option"
                aria-selected={isActive}
                onMouseEnter={() => onSourceIndexChange(index)}
                onClick={() => onSelectView(option.id)}
                className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--radius-card)] px-3 py-2.5 text-left transition-colors ${
                  isActive
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                }`}
              >
                <span className="flex min-w-0 items-center gap-3">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)]">
                    {option.icon}
                  </span>
                  <span className="flex min-w-0 flex-col">
                    <span className="text-xs font-medium text-[var(--ink-primary)]">
                      {option.title}
                    </span>
                    <span className="truncate text-2xs text-[var(--ink-muted)]">
                      {option.description}
                    </span>
                  </span>
                </span>
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
