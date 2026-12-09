import type { WireTeamRoster } from "@hobotnica/contracts/cockpitWireTypes";
import { Copy, GitBranch, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  availableRosterId,
  draftFromRoster,
  rosterFromDraft,
  rosterSeatCount,
  validateRosterDraft,
  type RosterDraft,
} from "../state/teamRosters.ts";
import { RosterEditor } from "./RosterEditor.tsx";
import { DelegationGuidance } from "./settings/DelegationGuidance.tsx";

const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];
const ACTION_CLASS =
  "inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-40";
const BADGE_CLASS =
  "shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-muted)]";
const LIST_CLASS =
  "divide-y divide-[var(--hairline-subtle)] overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] shadow-[var(--edge-light)]";
const PRIMARY_CLASS =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-40";

interface EditingState {
  readonly originalId: string | null;
  readonly initialDraft: RosterDraft;
  readonly draft: RosterDraft;
}

interface RepoRosterGroup {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly rosters: ReadonlyArray<WireTeamRoster>;
}

function RosterSummary({ roster }: { readonly roster: WireTeamRoster }) {
  return (
    <>
      <div className="truncate font-medium text-[var(--ink-primary)]">
        {roster.name} · {rosterSeatCount(roster)} seats
      </div>
      <div className="truncate font-mono text-2xs text-[var(--ink-muted)]">
        {roster.keywords.join(", ")}
      </div>
    </>
  );
}

const NEW_ROSTER_DRAFT: RosterDraft = {
  id: "",
  idTouched: false,
  name: "",
  keywordsText: "",
  maxParallelText: "",
  seats: [{ id: "seat-1", count: 1 }],
};

export function TeamsSettingsTab({
  onActionError,
}: {
  readonly onActionError: (message: string | null) => void;
}) {
  const rosters = useCockpitStore((state) => state.settings?.teamRosters ?? EMPTY_ROSTERS);
  const savedGuidance = useCockpitStore((state) => state.settings?.delegationGuidance ?? "");
  const settingsLoaded = useCockpitStore((state) => state.settings !== null);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const providers = useCockpitStore((state) => state.providers);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const setSettingsDirty = useCockpitStore((state) => state.setSettingsDirty);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [guidanceDraft, setGuidanceDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savingGuidance, setSavingGuidance] = useState(false);
  const savingGuidanceRef = useRef(false);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const guidanceValue = guidanceDraft ?? savedGuidance;
  const guidanceDirty = guidanceValue.trim() !== savedGuidance;
  const rosterDirty =
    editing !== null && JSON.stringify(editing.draft) !== JSON.stringify(editing.initialDraft);
  const dirty = rosterDirty || guidanceDirty;

  const repoGroups = useMemo<ReadonlyArray<RepoRosterGroup>>(
    () =>
      Object.values(projectsById)
        .filter(
          (project) => project.archivedAt == null && (project.repoTeamRosters?.length ?? 0) > 0,
        )
        .map((project) => ({
          projectId: project.id,
          projectTitle: project.title,
          rosters: project.repoTeamRosters ?? EMPTY_ROSTERS,
        })),
    [projectsById],
  );
  const repoRosterIds = new Set(
    repoGroups.flatMap((group) => group.rosters.map((roster) => roster.id)),
  );
  const localRosterIds = new Set(rosters.map((roster) => roster.id));

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mirrors this tab's unsaved roster and guidance edits into the modal-level flag that guards Escape, tab switches and close, and clears it on unmount
  useEffect(() => {
    setSettingsDirty(dirty);
    return () => setSettingsDirty(false);
  }, [dirty, setSettingsDirty]);

  const startEditing = (originalId: string | null, draft: RosterDraft) => {
    setConfirmingDeleteId(null);
    setEditing({ originalId, initialDraft: draft, draft });
  };

  const persist = async (next: ReadonlyArray<WireTeamRoster>) => {
    setSaving(true);
    onActionError(null);
    try {
      await updateSettings({ patch: { teamRosters: next } });
      return true;
    } catch (error) {
      onActionError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveGuidance = async () => {
    if (!settingsLoaded || !guidanceDirty || savingGuidanceRef.current) return;
    // State cannot see a save that started in this render, so the in-flight flag is a ref.
    savingGuidanceRef.current = true;
    setSavingGuidance(true);
    onActionError(null);
    try {
      const savedText = guidanceValue.trim();
      await updateSettings({ patch: { delegationGuidance: savedText } });
      // Text typed while the save was in flight is still unsaved, so only the saved draft clears.
      setGuidanceDraft((current) => (current?.trim() === savedText ? null : current));
    } catch (error) {
      onActionError(error instanceof Error ? error.message : String(error));
    } finally {
      savingGuidanceRef.current = false;
      setSavingGuidance(false);
    }
  };

  const guidanceField = (
    <DelegationGuidance
      value={guidanceValue}
      dirty={guidanceDirty}
      saving={savingGuidance}
      settingsLoaded={settingsLoaded}
      onChange={setGuidanceDraft}
      onSave={() => void handleSaveGuidance()}
    />
  );

  const otherRosters =
    editing === null ? rosters : rosters.filter((roster) => roster.id !== editing.originalId);
  const validationError =
    editing === null ? null : validateRosterDraft(editing.draft, otherRosters);

  const handleSave = async () => {
    if (editing === null || validationError !== null || !settingsLoaded) return;
    const roster = rosterFromDraft(editing.draft);
    const next =
      editing.originalId === null
        ? [...rosters, roster]
        : rosters.map((entry) => (entry.id === editing.originalId ? roster : entry));
    if (await persist(next)) setEditing(null);
  };

  if (editing !== null) {
    return (
      <div className="space-y-4 text-xs">
        {guidanceField}
        <RosterEditor
          draft={editing.draft}
          providers={providers}
          error={validationError}
          onChange={(draft) => setEditing({ ...editing, draft })}
        />
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--hairline-subtle)] pt-3">
          <button type="button" onClick={() => setEditing(null)} className={ACTION_CLASS}>
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || validationError !== null || !settingsLoaded}
            onClick={() => void handleSave()}
            className={PRIMARY_CLASS}
          >
            {saving ? "Saving..." : "Save roster"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 text-xs">
      {guidanceField}
      <p className="text-2xs text-[var(--ink-secondary)]">
        A roster defines a named set of agent models and efforts. When a message mentions one of its
        keywords, the orchestrating agent can delegate across those seats.
      </p>

      {rosters.length === 0 ? (
        <p className="text-2xs text-[var(--ink-muted)]">No rosters yet.</p>
      ) : (
        <ul className={LIST_CLASS}>
          {rosters.map((roster) => (
            <li
              key={roster.id}
              data-team-roster={roster.id}
              className="flex items-center justify-between gap-2 px-3 py-2"
            >
              <div className="min-w-0">
                <RosterSummary roster={roster} />
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {repoRosterIds.has(roster.id) ? (
                  <span className={BADGE_CLASS}>Overrides hobotnica.json</span>
                ) : null}
                {confirmingDeleteId === roster.id ? (
                  <>
                    <button
                      type="button"
                      onClick={() => setConfirmingDeleteId(null)}
                      className={ACTION_CLASS}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      aria-label={`Confirm delete ${roster.name}`}
                      disabled={saving || !settingsLoaded}
                      onClick={() =>
                        void persist(rosters.filter((entry) => entry.id !== roster.id)).then(
                          (saved) => {
                            if (saved) setConfirmingDeleteId(null);
                          },
                        )
                      }
                      className={`${ACTION_CLASS} text-[var(--status-failed)]`}
                    >
                      <Trash2 className="h-3 w-3" />
                      Confirm delete
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      aria-label={`Edit ${roster.name}`}
                      onClick={() => startEditing(roster.id, draftFromRoster(roster))}
                      className={ACTION_CLASS}
                    >
                      <Pencil className="h-3 w-3" />
                      Edit
                    </button>
                    <button
                      type="button"
                      aria-label={`Duplicate ${roster.name}`}
                      onClick={() =>
                        startEditing(null, {
                          ...draftFromRoster(roster),
                          id: availableRosterId(roster.id, rosters),
                          name: `${roster.name} copy`,
                        })
                      }
                      className={ACTION_CLASS}
                    >
                      <Copy className="h-3 w-3" />
                      Duplicate
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${roster.name}`}
                      disabled={saving || !settingsLoaded}
                      onClick={() => setConfirmingDeleteId(roster.id)}
                      className={ACTION_CLASS}
                    >
                      <Trash2 className="h-3 w-3" />
                      Delete
                    </button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {repoGroups.map((group) => (
        <section key={group.projectId} className="space-y-1.5">
          <h3 className="truncate text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]">
            {group.projectTitle}
          </h3>
          <ul className={LIST_CLASS}>
            {group.rosters.map((roster) => (
              <li
                key={roster.id}
                data-repo-team-roster={roster.id}
                className="flex items-center justify-between gap-2 px-3 py-2"
              >
                <div className="min-w-0">
                  <RosterSummary roster={roster} />
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <span className={BADGE_CLASS}>Defined in hobotnica.json</span>
                  {localRosterIds.has(roster.id) ? (
                    <span className="px-2 py-1 text-2xs text-[var(--ink-muted)]">
                      Overridden locally
                    </span>
                  ) : (
                    <button
                      type="button"
                      aria-label={`Override ${roster.name} locally`}
                      onClick={() => startEditing(null, draftFromRoster(roster))}
                      className={ACTION_CLASS}
                    >
                      <GitBranch className="h-3 w-3" />
                      Override locally
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}

      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => startEditing(null, NEW_ROSTER_DRAFT)}
          className={PRIMARY_CLASS}
        >
          <Plus className="h-3.5 w-3.5" />
          New roster
        </button>
      </div>
    </div>
  );
}
