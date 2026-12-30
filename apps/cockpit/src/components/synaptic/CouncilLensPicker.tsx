import { HudSelect } from "../HudSelect.tsx";
import type {
  WireOrchestrationProjectShell,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { matchRosters, resolveRosters } from "@hobotnica/shared/rosterMatch";
import { GitBranch, Users, Waves } from "lucide-react";
import { useId, useMemo, useState, type FormEvent } from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-council.css";
import { useT } from "../../i18n/index.ts";
import { useCockpitStore, type SynapticLens } from "../../state/cockpitStore.ts";
import {
  openMissionDraft,
  selectConstellationProjects,
} from "../../state/constellationSelectors.ts";
import { selectThreadFleet } from "../../state/fleetReducer.ts";
import { isLiveShellThread } from "../../state/shellReducer.ts";
import { NEW_THREAD_DRAFT_KEY } from "../../state/store/pendingLaunch.ts";
import { rosterSeatCount } from "../../state/teamRosters.ts";

interface CouncilCandidate {
  readonly id: string;
  readonly title: string;
  readonly seatCount: number;
  readonly updatedAt: string;
}

const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];
const MIN_REVIEW_SEATS = 2;
const MAX_REVIEW_SEATS = 8;
const DEFAULT_REVIEW_SEATS = 3;

interface ReviewWaveSpec {
  readonly project: WireOrchestrationProjectShell | null;
  readonly branch: string | null;
  readonly roster: WireTeamRoster | null;
  readonly seatCount: number;
}

/** The directive a prefilled review wave drafts; the roster keyword is prepended separately. */
function buildReviewWaveDirective(spec: ReviewWaveSpec): string {
  const scope = [
    spec.branch === null ? "the current branch" : `branch \`${spec.branch}\``,
    spec.project === null ? null : `in ${spec.project.title}`,
  ]
    .filter((part) => part !== null)
    .join(" ");
  const seats = `${spec.seatCount} parallel review ${spec.seatCount === 1 ? "seat" : "seats"}`;
  return [
    `Run a council review wave on ${scope} with ${seats}${spec.roster === null ? "" : ` from the ${spec.roster.name} roster`}.`,
    "Each seat reviews the diff independently and reports a verdict (APPROVE, CHANGES or BLOCK) with blockers, majors and minors, each citing file:line evidence.",
    "Do not edit files; report findings only so the Council lens can align and synthesize them.",
  ].join("\n");
}

function ReviewWaveBuilder({
  projects,
}: {
  readonly projects: ReadonlyArray<WireOrchestrationProjectShell>;
}) {
  const t = useT("council");
  // oxlint-disable-next-line hobotnica/no-broad-shell-selector -- the picker counts settled threads across the project
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const selectedProjectFilterId = useCockpitStore((state) => state.selectedProjectFilterId);
  const localRosters = useCockpitStore((state) => state.settings?.teamRosters ?? EMPTY_ROSTERS);
  const [conflict, setConflict] = useState(false);
  const idBase = useId();
  const [projectChoice, setProjectChoice] = useState<string | null>(null);
  const [rosterChoice, setRosterChoice] = useState<string | null>(null);
  const [seatOverride, setSeatOverride] = useState<number | null>(null);

  const activeThread = activeThreadId === null ? null : (threadsById[activeThreadId] ?? null);
  const project =
    projects.find((candidate) => candidate.id === projectChoice) ??
    projects.find((candidate) => candidate.id === activeThread?.projectId) ??
    projects.find((candidate) => candidate.id === selectedProjectFilterId) ??
    projects[0] ??
    null;
  // The newest live mission in the project with a branch stands in for its current branch.
  const branch = useMemo(() => {
    if (project === null) return null;
    if (activeThread?.projectId === project.id && activeThread.branch) return activeThread.branch;
    return (
      Object.values(threadsById)
        .filter(
          (thread) =>
            thread.projectId === project.id && thread.branch !== null && isLiveShellThread(thread),
        )
        .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0]?.branch ?? null
    );
  }, [activeThread, project, threadsById]);
  const rosters = useMemo(
    () =>
      resolveRosters(localRosters, project?.repoTeamRosters ?? EMPTY_ROSTERS).filter(
        (roster) => roster.keywords.length > 0,
      ),
    [localRosters, project?.repoTeamRosters],
  );
  const roster =
    rosterChoice === ""
      ? null
      : (rosters.find((candidate) => candidate.id === rosterChoice) ?? rosters[0] ?? null);
  const seatCount =
    seatOverride ??
    (roster === null
      ? DEFAULT_REVIEW_SEATS
      : Math.min(MAX_REVIEW_SEATS, Math.max(MIN_REVIEW_SEATS, rosterSeatCount(roster))));
  const isRepoRoster =
    roster !== null && (project?.repoTeamRosters ?? EMPTY_ROSTERS).some((r) => r.id === roster.id);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const state = useCockpitStore.getState();
    const directive = buildReviewWaveDirective({ project, branch, roster, seatCount });
    const draft = state.draftsByThreadId[NEW_THREAD_DRAFT_KEY];
    const current = draft?.text.trimEnd() ?? "";
    const body = current ? `${current}\n\n${directive}` : directive;
    const rosterKeyword = roster?.keywords.find((keyword) => {
      // openMissionDraft leaves a leading keyword in place instead of tagging it twice.
      const tag = keyword.trim();
      const tagged = new RegExp(`^\\s*${tag.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "iu");
      const text = tagged.test(body) ? body : `${tag}: ${body.trimStart()}`;
      const matches = matchRosters(
        text,
        localRosters,
        project?.repoTeamRosters,
        draft?.suppressedRosterIds,
      );
      return matches.length === 1 && matches[0] === roster;
    });
    if (roster !== null && rosterKeyword === undefined) {
      setConflict(true);
      return;
    }
    setConflict(false);
    openMissionDraft(state, { projectId: project?.id ?? null, rosterKeyword, directive });
  };

  return (
    <form
      aria-label={t("Prefilled review wave builder")}
      data-review-wave-builder=""
      onSubmit={handleSubmit}
      onChange={() => setConflict(false)}
      className="syn-council-builder hud-chamfer"
    >
      <div className="syn-council-builder-head">
        <Waves className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{t("Review wave builder")}</span>
        <span className="syn-council-builder-branch" data-review-branch={branch ?? ""}>
          <GitBranch className="h-3 w-3" aria-hidden="true" />
          {branch ?? t("current branch")}
        </span>
      </div>
      <div className="syn-council-builder-grid">
        <label htmlFor={`${idBase}-project`}>{t("Project")}</label>
        <HudSelect
          id={`${idBase}-project`}
          value={project?.id ?? ""}
          disabled={projects.length === 0}
          onChange={(event) => {
            setProjectChoice(event.target.value || null);
            setRosterChoice(null);
            setSeatOverride(null);
          }}
          className="w-full"
        >
          {projects.length === 0 ? <option value="">{t("No projects")}</option> : null}
          {projects.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.title}
            </option>
          ))}
        </HudSelect>
        <label htmlFor={`${idBase}-roster`}>{t("Roster")}</label>
        <HudSelect
          id={`${idBase}-roster`}
          value={roster?.id ?? ""}
          onChange={(event) => {
            setRosterChoice(event.target.value);
            setSeatOverride(null);
          }}
          className="w-full"
        >
          <option value="">{rosters.length === 0 ? t("No saved rosters") : t("No roster")}</option>
          {rosters.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {t("{name} · {count} seats", {
                name: candidate.name,
                count: rosterSeatCount(candidate),
              })}
            </option>
          ))}
        </HudSelect>
        <label htmlFor={`${idBase}-seats`}>{t("Seats")}</label>
        <span className="syn-council-builder-seats">
          <input
            id={`${idBase}-seats`}
            type="number"
            min={MIN_REVIEW_SEATS}
            max={MAX_REVIEW_SEATS}
            value={seatCount}
            onChange={(event) => {
              const next = Math.round(Number(event.target.value));
              if (Number.isFinite(next)) {
                setSeatOverride(Math.min(MAX_REVIEW_SEATS, Math.max(MIN_REVIEW_SEATS, next)));
              }
            }}
            className="syn-council-builder-field"
          />
          {isRepoRoster ? <span className="syn-council-builder-note">hobotnica.json</span> : null}
        </span>
      </div>
      {conflict ? (
        <p role="alert">
          {t(
            "This draft cannot uniquely match the selected roster. Check the roster keywords and existing draft.",
          )}
        </p>
      ) : null}
      <button type="submit" data-review-wave-draft="" className="syn-council-builder-cta">
        <Users className="h-3.5 w-3.5" aria-hidden="true" />
        {t("Draft {count}-seat review wave", { count: seatCount })}
      </button>
    </form>
  );
}

export function CouncilLensPicker({
  onOpenThread,
  onOpenLens,
}: {
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenLens: (lens: SynapticLens) => void;
}) {
  const t = useT("council");
  // oxlint-disable-next-line hobotnica/no-broad-shell-selector -- the picker lists missions from every thread
  const shell = useCockpitStore((state) => state.shell);
  const activeThread = useCockpitStore((state) => state.activeThread);
  const rootThreadsById = useCockpitStore((state) => state.rootThreadsById);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsByThreadId = useCockpitStore((state) => state.threadSubagentsByThreadId);
  const threadsById = shell.threadsById;

  const candidates = useMemo(() => {
    const fleetState = {
      activeThread,
      rootThreadsById,
      subagentTelemetryByKey,
      threadSubagentsByThreadId,
    };
    const result: CouncilCandidate[] = [];
    for (const thread of Object.values(threadsById)) {
      if (!isLiveShellThread(thread) || thread.lineage.relationshipToParent === "subagent") {
        continue;
      }
      // Completed waves have no active seats left, so the fleet roster counts them too.
      const seatCount = Math.max(
        selectThreadFleet(fleetState, thread.id).length,
        thread.activeSubagentCount ?? 0,
      );
      if (seatCount < 2) continue;
      result.push({
        id: thread.id,
        title: thread.title,
        seatCount,
        updatedAt: thread.updatedAt,
      });
    }
    return result.toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }, [
    activeThread,
    rootThreadsById,
    subagentTelemetryByKey,
    threadSubagentsByThreadId,
    threadsById,
  ]);
  const projects = useMemo(() => selectConstellationProjects({ shell }), [shell]);

  return (
    <main className="syn-topo-canvas flex min-h-0 flex-1 items-center justify-center p-6">
      <section className="syn-surface-rim flex max-h-full w-full max-w-lg flex-col gap-4 overflow-y-auto rounded-[var(--radius-shell)] p-6">
        <div className="space-y-1">
          <p className="font-mono text-2xs tracking-wider text-[var(--syn-cyan)] uppercase">
            {t("Council Verdict Matrix")}
          </p>
          <h1 className="text-base font-semibold text-[var(--ink-primary)]">
            {t("Select a multi-seat mission to compare")}
          </h1>
          <p className="text-xs text-[var(--ink-secondary)]">
            {t(
              "Open any thread with two or more parallel subagent seats to compare verdicts, inspect divergences, and synthesize a remediation wave.",
            )}
          </p>
        </div>
        {candidates.length > 0 ? (
          <div
            aria-label={t("Council candidates")}
            className="min-h-0 space-y-1.5 overflow-x-hidden overflow-y-auto"
          >
            {candidates.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                data-council-candidate={candidate.id}
                onClick={() => onOpenThread(candidate.id)}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-3 py-2 text-left text-xs transition-colors hover:border-[var(--syn-cyan-border)]"
              >
                <span className="truncate font-medium text-[var(--ink-primary)]">
                  {candidate.title || t("Untitled mission")}
                </span>
                <span className="shrink-0 font-mono text-2xs text-[var(--syn-cyan)]">
                  {t("{count} seats", { count: candidate.seatCount })}
                </span>
              </button>
            ))}
          </div>
        ) : null}
        <ReviewWaveBuilder projects={projects} />
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onOpenLens("constellation")}
            className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-medium text-[var(--accent-primary-foreground)] hover:bg-[var(--accent-primary-hover)]"
          >
            {t("Open Constellation")}
          </button>
          <button
            type="button"
            onClick={() => onOpenLens("synapse")}
            className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] px-3 py-1.5 text-xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            {t("Return to Synapse")}
          </button>
        </div>
      </section>
    </main>
  );
}
