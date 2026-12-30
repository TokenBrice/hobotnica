import type { WireTeamRoster } from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  Copy,
  FileCode2,
  GitBranch,
  Pencil,
  Plus,
  Trash2,
  Users,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { useT } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  draftFromRoster,
  rosterFromDraft,
  rosterSeatCount,
  type RosterDraft,
} from "../state/teamRosters.ts";
import { RosterEditor, validateRosterEditor } from "./RosterEditor.tsx";
import { DelegationGuidance } from "./settings/DelegationGuidance.tsx";
import { SettingsGroup, SettingsStamp, useSettingsDraft } from "./settings/shared.tsx";

const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];
const ICON_CLASS = "h-3.5 w-3.5";

interface EditingState {
  readonly originalId: string | null;
  readonly baselineRoster: WireTeamRoster | null;
  readonly initialDraft: RosterDraft;
  readonly draft: RosterDraft;
}

type RosterConflictKind = "deleted" | "modified";

function canonicalEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => canonicalEqual(item, right[index]));
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj).filter((key) => leftObj[key] !== undefined);
  const rightKeys = Object.keys(rightObj).filter((key) => rightObj[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) => Object.hasOwn(rightObj, key) && canonicalEqual(leftObj[key], rightObj[key]),
  );
}

interface RepoRosterGroup {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly rosters: ReadonlyArray<WireTeamRoster>;
}

function RosterSummary({ roster }: { readonly roster: WireTeamRoster }) {
  const t = useT("preferences");
  return (
    <>
      <div className="stg-list-title">
        {t("{name} · {count} seats", { name: roster.name, count: rosterSeatCount(roster) })}
      </div>
      {roster.keywords.length > 0 ? (
        <div className="stg-chips">
          {roster.keywords.map((keyword) => (
            <span key={keyword} className="stg-chip">
              {keyword}
            </span>
          ))}
        </div>
      ) : null}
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
  const t = useT("preferences");
  const rosters = useCockpitStore((state) => state.settings?.teamRosters ?? EMPTY_ROSTERS);
  const savedGuidance = useCockpitStore((state) => state.settings?.delegationGuidance ?? "");
  const settingsLoaded = useCockpitStore((state) => state.settings !== null);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const providers = useCockpitStore((state) => state.providers);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [conflict, setConflict] = useState<RosterConflictKind | null>(null);
  const [guidanceDraft, setGuidanceDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savingGuidance, setSavingGuidance] = useState(false);
  const savingGuidanceRef = useRef(false);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const guidanceValue = guidanceDraft ?? savedGuidance;
  const guidanceDirty = guidanceValue.trim() !== savedGuidance;
  const rosterDirty =
    editing !== null && JSON.stringify(editing.draft) !== JSON.stringify(editing.initialDraft);
  useSettingsDraft(rosterDirty || guidanceDirty);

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

  const copyId = (id: string) => {
    for (let index = 1; ; index++) {
      const suffix = index === 1 ? "-copy" : `-copy-${index}`;
      const candidate = id.slice(0, 64 - suffix.length).replace(/-$/u, "") + suffix;
      if (!localRosterIds.has(candidate)) return candidate;
    }
  };

  const copyRosterName = (name: string) => {
    const suffixLength = t("{name} copy", { name: "" }).length;
    const maxBase = Math.max(1, 100 - suffixLength);
    return t("{name} copy", { name: name.slice(0, maxBase).trimEnd() });
  };

  const startEditing = (
    originalId: string | null,
    draft: RosterDraft,
    baselineRoster: WireTeamRoster | null = null,
  ) => {
    setConfirmingDeleteId(null);
    setConflict(null);
    setEditing({ originalId, baselineRoster, initialDraft: draft, draft });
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
    editing === null ? null : validateRosterEditor(editing.draft, otherRosters);

  const latestEditedRoster =
    editing?.originalId != null
      ? (rosters.find((entry) => entry.id === editing.originalId) ?? null)
      : null;

  const handleSave = async () => {
    if (saving || editing === null || validationError !== null || !settingsLoaded) return;
    if (editing.originalId !== null && editing.baselineRoster !== null) {
      if (latestEditedRoster === null) {
        setConflict("deleted");
        return;
      }
      if (!canonicalEqual(latestEditedRoster, editing.baselineRoster)) {
        setConflict("modified");
        return;
      }
    }
    setConflict(null);
    const roster = rosterFromDraft(editing.draft);
    const next =
      editing.originalId === null
        ? [...rosters, roster]
        : rosters.map((entry) => (entry.id === editing.originalId ? roster : entry));
    if (await persist(next)) setEditing((current) => (current === editing ? null : current));
  };

  const handleReloadConflict = () => {
    if (saving || editing === null) return;
    setConflict(null);
    if (latestEditedRoster === null) {
      setEditing(null);
      return;
    }
    const nextDraft = draftFromRoster(latestEditedRoster);
    setEditing({
      originalId: latestEditedRoster.id,
      baselineRoster: latestEditedRoster,
      initialDraft: nextDraft,
      draft: nextDraft,
    });
  };

  const handleSaveAsCopyConflict = async () => {
    if (saving || editing === null || validationError !== null || !settingsLoaded) return;
    const roster = rosterFromDraft(editing.draft);
    const copy: WireTeamRoster = {
      ...roster,
      id: copyId(roster.id),
      name: copyRosterName(roster.name),
    };
    if (await persist([...rosters, copy])) {
      setConflict(null);
      setEditing((current) => (current === editing ? null : current));
    }
  };

  const handleOverwriteConflict = async () => {
    if (saving || editing === null || validationError !== null || !settingsLoaded) return;
    const roster = rosterFromDraft(editing.draft);
    const next =
      latestEditedRoster !== null
        ? rosters.map((entry) => (entry.id === editing.originalId ? roster : entry))
        : [...rosters, roster];
    if (await persist(next)) {
      setConflict(null);
      setEditing((current) => (current === editing ? null : current));
    }
  };

  if (editing !== null) {
    const activeConflictKind: RosterConflictKind | null =
      conflict === null ? null : latestEditedRoster === null ? "deleted" : "modified";
    return (
      <div className="stg-stack">
        <SettingsGroup
          id="settings-group-roster-editor"
          icon={<Pencil className="h-4 w-4" />}
          title={editing.originalId === null ? t("New roster") : t("Edit roster")}
          description={t("Seats expand into delegated agents when a message mentions a keyword.")}
          meta={rosterDirty ? <SettingsStamp tone="warn">{t("Unsaved")}</SettingsStamp> : null}
          padded
        >
          <RosterEditor
            disabled={saving}
            draft={editing.draft}
            providers={providers}
            error={validationError}
            onChange={(draft) => setEditing({ ...editing, draft })}
          />
          {activeConflictKind !== null ? (
            <div role="alert" className="stg-note mt-3" data-tone="warn">
              <AlertTriangle className="h-4 w-4" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="m-0">
                  {activeConflictKind === "deleted"
                    ? t("This roster was deleted elsewhere while you were editing it.")
                    : t("This roster changed elsewhere while you were editing it.")}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleReloadConflict}
                    className="stg-btn"
                    data-size="sm"
                  >
                    {t("Reload")}
                  </button>
                  <button
                    type="button"
                    disabled={saving || validationError !== null || !settingsLoaded}
                    onClick={() => void handleSaveAsCopyConflict()}
                    className="stg-btn"
                    data-size="sm"
                  >
                    {t("Save as copy")}
                  </button>
                  <button
                    type="button"
                    disabled={saving || validationError !== null || !settingsLoaded}
                    onClick={() => void handleOverwriteConflict()}
                    className="stg-btn"
                    data-variant="danger"
                    data-size="sm"
                  >
                    {t("Overwrite")}
                  </button>
                </div>
              </div>
            </div>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--hairline-subtle)] pt-3">
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setConflict(null);
                setEditing(null);
              }}
              className="stg-btn"
              data-variant="ghost"
            >
              {t("Cancel")}
            </button>
            <button
              type="button"
              disabled={saving || validationError !== null || !settingsLoaded}
              onClick={() => void handleSave()}
              className="stg-btn"
              data-variant="primary"
            >
              {saving ? t("Saving...") : t("Save roster")}
            </button>
          </div>
        </SettingsGroup>
        {guidanceField}
      </div>
    );
  }

  return (
    <div className="stg-stack">
      <SettingsGroup
        id="settings-group-rosters"
        icon={<Users className="h-4 w-4" />}
        title={t("Rosters")}
        description={t(
          "A roster defines a named set of agent models and efforts. When a message mentions one of its keywords, the orchestrating agent can delegate across those seats.",
        )}
        meta={
          <button
            type="button"
            onClick={() => startEditing(null, NEW_ROSTER_DRAFT)}
            className="stg-btn"
            data-variant="primary"
            data-size="sm"
          >
            <Plus className={ICON_CLASS} aria-hidden="true" />
            {t("New roster")}
          </button>
        }
      >
        {rosters.length === 0 ? (
          <p className="stg-row-desc py-3">{t("No rosters yet.")}</p>
        ) : (
          <ul className="stg-list">
            {rosters.map((roster) => (
              <li
                key={roster.id}
                data-team-roster={roster.id}
                className="stg-list-row"
                data-armed={confirmingDeleteId === roster.id ? "true" : undefined}
              >
                <div className="min-w-0">
                  <RosterSummary roster={roster} />
                </div>
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                  {repoRosterIds.has(roster.id) ? (
                    <SettingsStamp tone="brand">{t("Overrides hobotnica.json")}</SettingsStamp>
                  ) : null}
                  {confirmingDeleteId === roster.id ? (
                    <>
                      <button
                        type="button"
                        onClick={() => setConfirmingDeleteId(null)}
                        className="stg-btn"
                        data-variant="ghost"
                        data-size="sm"
                      >
                        {t("Cancel")}
                      </button>
                      <button
                        type="button"
                        aria-label={t("Confirm delete {name}", { name: roster.name })}
                        disabled={saving || !settingsLoaded}
                        onClick={() =>
                          void persist(rosters.filter((entry) => entry.id !== roster.id)).then(
                            (saved) => {
                              if (saved) setConfirmingDeleteId(null);
                            },
                          )
                        }
                        className="stg-btn"
                        data-variant="danger"
                        data-size="sm"
                      >
                        <Trash2 className={ICON_CLASS} aria-hidden="true" />
                        {t("Confirm delete")}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        aria-label={t("Edit {name}", { name: roster.name })}
                        onClick={() => startEditing(roster.id, draftFromRoster(roster), roster)}
                        className="stg-btn"
                        data-variant="ghost"
                        data-size="sm"
                      >
                        <Pencil className={ICON_CLASS} aria-hidden="true" />
                        {t("Edit")}
                      </button>
                      <button
                        type="button"
                        aria-label={t("Duplicate {name}", { name: roster.name })}
                        onClick={() =>
                          startEditing(null, {
                            ...draftFromRoster(roster),
                            id: copyId(roster.id),
                            name: copyRosterName(roster.name),
                          })
                        }
                        className="stg-btn"
                        data-variant="ghost"
                        data-size="sm"
                      >
                        <Copy className={ICON_CLASS} aria-hidden="true" />
                        {t("Duplicate")}
                      </button>
                      <button
                        type="button"
                        aria-label={t("Delete {name}", { name: roster.name })}
                        disabled={saving || !settingsLoaded}
                        onClick={() => setConfirmingDeleteId(roster.id)}
                        className="stg-btn"
                        data-variant="ghost"
                        data-size="sm"
                      >
                        <Trash2 className={ICON_CLASS} aria-hidden="true" />
                        {t("Delete")}
                      </button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </SettingsGroup>

      {repoGroups.map((group) => (
        <SettingsGroup
          key={group.projectId}
          id={`settings-group-repo-rosters-${group.projectId}`}
          icon={<FileCode2 className="h-4 w-4" />}
          title={group.projectTitle}
          description={t(
            "Shared by this repository in hobotnica.json. Override one to change it locally.",
          )}
        >
          <ul className="stg-list">
            {group.rosters.map((roster) => (
              <li key={roster.id} data-repo-team-roster={roster.id} className="stg-list-row">
                <div className="min-w-0">
                  <RosterSummary roster={roster} />
                </div>
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                  <SettingsStamp tone="muted">{t("Defined in hobotnica.json")}</SettingsStamp>
                  {localRosterIds.has(roster.id) ? (
                    <SettingsStamp tone="brand">{t("Overridden locally")}</SettingsStamp>
                  ) : (
                    <button
                      type="button"
                      aria-label={t("Override {name} locally", { name: roster.name })}
                      onClick={() => startEditing(null, draftFromRoster(roster))}
                      className="stg-btn"
                      data-variant="ghost"
                      data-size="sm"
                    >
                      <GitBranch className={ICON_CLASS} aria-hidden="true" />
                      {t("Override locally")}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </SettingsGroup>
      ))}

      {guidanceField}
    </div>
  );
}
