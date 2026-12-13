import { GitBranch, X } from "lucide-react";
import type { ReactNode } from "react";

import { useT } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";

function renderWithTwoSlots(template: string, first: ReactNode, second: ReactNode) {
  const firstIndex = template.indexOf("\u0001");
  const secondIndex = template.indexOf("\u0002");
  if (firstIndex === -1 || secondIndex === -1) return template;
  if (firstIndex < secondIndex) {
    return (
      <>
        {template.slice(0, firstIndex)}
        {first}
        {template.slice(firstIndex + 1, secondIndex)}
        {second}
        {template.slice(secondIndex + 1)}
      </>
    );
  }
  return (
    <>
      {template.slice(0, secondIndex)}
      {second}
      {template.slice(secondIndex + 1, firstIndex)}
      {first}
      {template.slice(firstIndex + 1)}
    </>
  );
}

export interface GitHobotnicaDraftStripProps {
  readonly threadId: string;
  readonly onInserted?: (() => void) | undefined;
}

export function GitHobotnicaDraftStrip({ threadId, onInserted }: GitHobotnicaDraftStripProps) {
  const t = useT("projects");
  const pendingDrafts = useCockpitStore((state) => state.pendingGitHobotnicaDrafts);
  const insertGitHobotnicaDraft = useCockpitStore((state) => state.insertGitHobotnicaDraft);
  const dismissGitHobotnicaDraft = useCockpitStore((state) => state.dismissGitHobotnicaDraft);

  const matchingDrafts = pendingDrafts.filter((draft) => draft.targetThreadId === threadId);
  if (matchingDrafts.length === 0) return null;

  return (
    <div
      role="region"
      aria-label={t("Draft snippets from GitHobotnica")}
      className="mb-1.5 space-y-1 px-1"
    >
      {matchingDrafts.map((draft) => (
        <div
          key={draft.id}
          data-githobotnica-draft-chip={draft.id}
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-2xs"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <GitBranch className="h-3 w-3 shrink-0 text-[var(--accent-brand)]" aria-hidden="true" />
            <span className="truncate font-medium text-[var(--ink-primary)]">
              {t("From GitHobotnica: {title}", { title: draft.title })}
            </span>
            {draft.untrustedExternal ? (
              <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--status-needs-you-surface)] px-1.5 py-0.5 font-mono text-2xs text-[var(--status-needs-you)]">
                {t("External")}
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                if (insertGitHobotnicaDraft(draft.id, threadId)) {
                  onInserted?.();
                }
              }}
              className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--surface-elevated)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-active)]"
            >
              {t("Insert into draft")}
            </button>
            <button
              type="button"
              onClick={() => dismissGitHobotnicaDraft(draft.id)}
              aria-label={t("Dismiss GitHobotnica draft {title}", { title: draft.title })}
              className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[var(--radius-chip)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

export function GitHobotnicaDraftBanner() {
  const t = useT("projects");
  const pendingDrafts = useCockpitStore((state) => state.pendingGitHobotnicaDrafts);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const selectThread = useCockpitStore((state) => state.selectThread);
  const assignGitHobotnicaDraftThread = useCockpitStore(
    (state) => state.assignGitHobotnicaDraftThread,
  );
  const dismissGitHobotnicaDraft = useCockpitStore((state) => state.dismissGitHobotnicaDraft);

  if (pendingDrafts.length === 0) return null;

  const ambiguousDrafts = pendingDrafts.filter(
    (draft) => draft.targetThreadId === null && draft.candidateThreadIds.length > 0,
  );
  const offThreadDrafts = pendingDrafts.filter(
    (draft) => draft.targetThreadId !== null && draft.targetThreadId !== activeThreadId,
  );

  if (ambiguousDrafts.length === 0 && offThreadDrafts.length === 0) return null;

  return (
    <div className="shrink-0 space-y-1 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-4 py-1.5 text-xs">
      {ambiguousDrafts.map((draft) => (
        <div
          key={draft.id}
          role="region"
          aria-label={t("Choose thread for GitHobotnica draft")}
          data-githobotnica-draft-chooser={draft.id}
          className="flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <GitBranch
              className="h-3.5 w-3.5 shrink-0 text-[var(--accent-brand)]"
              aria-hidden="true"
            />
            <span className="font-medium text-[var(--ink-primary)]">
              {t("From GitHobotnica: {title}", { title: draft.title })}
            </span>
            <span className="text-2xs text-[var(--ink-muted)]">
              {t("Choose a thread to receive this draft:")}
            </span>
            <div className="flex flex-wrap items-center gap-1">
              {draft.candidateThreadIds.map((candidateId) => {
                const candidateTitle = threadsById[candidateId]?.title || candidateId;
                return (
                  <button
                    key={candidateId}
                    type="button"
                    data-githobotnica-candidate-thread={candidateId}
                    onClick={() => {
                      assignGitHobotnicaDraftThread(draft.id, candidateId);
                      if (activeThreadId !== candidateId) {
                        selectThread(candidateId);
                      }
                    }}
                    className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
                  >
                    {candidateTitle}
                  </button>
                );
              })}
            </div>
          </div>
          <button
            type="button"
            onClick={() => dismissGitHobotnicaDraft(draft.id)}
            aria-label={t("Dismiss GitHobotnica draft {title}", { title: draft.title })}
            className="shrink-0 cursor-pointer rounded-[var(--radius-chip)] p-0.5 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      ))}

      {offThreadDrafts.map((draft) => {
        const targetId = draft.targetThreadId!;
        const targetTitle = threadsById[targetId]?.title || targetId;
        return (
          <div
            key={draft.id}
            role="status"
            data-githobotnica-offthread-notice={draft.id}
            className="flex flex-wrap items-center justify-between gap-2 text-2xs"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <GitBranch
                className="h-3 w-3 shrink-0 text-[var(--accent-brand)]"
                aria-hidden="true"
              />
              <span className="truncate text-[var(--ink-secondary)]">
                {renderWithTwoSlots(
                  t("From GitHobotnica: {title} ready in {thread}", {
                    title: "\u0001",
                    thread: "\u0002",
                  }),
                  <span className="font-medium text-[var(--ink-primary)]">{draft.title}</span>,
                  <span className="font-medium text-[var(--ink-primary)]">{targetTitle}</span>,
                )}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => selectThread(targetId)}
                className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--surface-elevated)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-active)]"
              >
                {t("Open thread")}
              </button>
              <button
                type="button"
                onClick={() => dismissGitHobotnicaDraft(draft.id)}
                aria-label={t("Dismiss GitHobotnica draft {title}", { title: draft.title })}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[var(--radius-chip)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
