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
import { Fragment, type ReactNode } from "react";

import { useT } from "../../../i18n/index.ts";
import type { AttentionInboxRow } from "../../../state/attentionInbox.ts";
import type { NeuralTape } from "../../../state/neuralTape.ts";
import { formatFlatlineDuration } from "../../../state/seatWaitState.ts";
import type {
  StalledSeat,
  TriageBlastRadiusSummary,
  TriageBlastScope,
} from "../../../state/triageBlastRadius.ts";
import { ElapsedTimer } from "../../ElapsedTimer.tsx";
import { BlastRadiusRadar, NeuralTapeSpark } from "../SynapticMeters.tsx";
import { STEER_STATUS_TEXT, type RecoveryAction } from "./useTriageRecovery.ts";

export type Tone = "gold" | "uv" | "cyan" | "amber" | "mint" | "rose" | "muted";

export const STALLED_META = { pill: "FLATLINE", tone: "rose" } as const;

const BLAST_SCOPE_LABEL: Readonly<Record<TriageBlastScope, string>> = {
  worktree: "WORKTREE PERIMETER",
  main: "MAIN CHECKOUT BREACH",
  "full-access": "FULL ACCESS BREACH",
};

export interface RawTrail {
  readonly project: string | null;
  readonly owner: string | null | undefined;
  readonly thread: string;
}

export type DetachedSelection =
  | { readonly reason: "missing"; readonly departedIndex: 0 }
  | {
      readonly reason: "removed" | "changed";
      readonly departedIndex: number;
      readonly label: string;
      readonly trail: RawTrail;
      readonly pill: string;
      readonly tone: Tone;
    };

export function WaitTimer({ row }: { readonly row: AttentionInboxRow }) {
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

export function DeckPlaceholder() {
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

export function OwnerTrail({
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

export function InboxZeroStage({
  onOpenConstellation,
  onOpenSynapse,
  resumeButton,
}: {
  readonly onOpenConstellation: () => void;
  readonly onOpenSynapse: () => void;
  readonly resumeButton: ReactNode;
}) {
  const t = useT("approvals");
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
          <button type="button" className="syn-triage-action" onClick={onOpenConstellation}>
            <Network className="h-3.5 w-3.5" aria-hidden="true" />
            {t("Return to Constellation")}
          </button>
          <button
            type="button"
            className="syn-triage-action"
            data-variant="brand"
            onClick={onOpenSynapse}
          >
            <Activity className="h-3.5 w-3.5" aria-hidden="true" />
            {t("Return to Synapse")}
          </button>
          {resumeButton}
        </div>
      </div>
    </div>
  );
}

/** Provenance, blast radius and secret vault for the selected request; the deck below decides it. */
export function RequestContextStage({
  row,
  summary,
  pill,
  tone,
  onOpenThread,
}: {
  readonly row: AttentionInboxRow;
  readonly summary: TriageBlastRadiusSummary;
  readonly pill: string;
  readonly tone: Tone;
  readonly onOpenThread: () => void;
}) {
  const t = useT("approvals");
  const isSecret = row.action?.kind === "secret";
  return (
    <>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex items-center gap-2" data-tone={tone}>
            <span className="syn-triage-pill">{t(pill)}</span>
            <WaitTimer row={row} />
          </div>
          <h2 className="syn-triage-title">{row.label}</h2>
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
        <button type="button" className="syn-triage-action" onClick={onOpenThread}>
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          {t(row.backgroundTask ? "Open thread" : "Open in Synapse")}
        </button>
      </header>

      <div className="syn-triage-blast" role="group" aria-label={t("Blast radius")}>
        <div className="syn-triage-radar" data-scope={summary.blastScope}>
          <BlastRadiusRadar scope={summary.blastScope} size={72} />
          <span className="syn-triage-radar-label">{t(BLAST_SCOPE_LABEL[summary.blastScope])}</span>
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
            tone={tone}
            label="Policy"
            value={summary.policyLabel}
            detail={summary.policyDetail}
            icon={<ShieldCheck className="h-3 w-3" aria-hidden="true" />}
            seals={isSecret ? [] : summary.securitySeals}
          />
        </div>
      </div>

      {isSecret ? (
        <div className="syn-triage-vault" role="group" aria-label={t("Zero-leak secret vault")}>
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
    </>
  );
}

export function SelectionRequiredStage({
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

export function StalledSeatStage({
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
  readonly onRecover: (action: RecoveryAction) => void;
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
