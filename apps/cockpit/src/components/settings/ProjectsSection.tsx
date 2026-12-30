import {
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
} from "@hobotnica/shared/wireConstants";
import { Archive, Check, FolderGit2, FolderRoot, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { projectRemovalBlock } from "../../state/projectRemoval.ts";
import { ProjectFavicon } from "../ProjectFavicon.tsx";
import { shortenHomePath } from "../ProjectSwitcher.tsx";
import { RemoveProjectConfirm } from "../RemoveProjectConfirm.tsx";
import {
  SettingsGroup,
  SettingsStamp,
  SettingsSwitchRow,
  useSettingsDraft,
  useSettingsPatch,
} from "./shared.tsx";

const AUTO_SETTLE_INVALID =
  "Auto-settle days must be a positive whole number up to 90 or blank to disable.";

function SavedMark() {
  const t = useT("preferences");
  return (
    <span role="status" className="stg-saved">
      <Check className="h-3.5 w-3.5" aria-hidden="true" />
      {t("Saved")}
    </span>
  );
}

/** General > Projects: locations, registered projects, and thread lifecycle. */
export function ProjectsSection({
  onActionError,
}: {
  readonly onActionError: (message: string | null) => void;
}) {
  const t = useT("preferences");
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const settings = useCockpitStore((state) => state.settings);
  const serverConfig = useCockpitStore((state) => state.serverConfig.config);
  const projectRemoval = useCockpitStore((state) => state.settingsProjectRemoval);
  const discardPromptOpen = useCockpitStore((state) => state.settingsDiscardPrompt !== null);
  const setProjectRemoval = useCockpitStore((state) => state.setSettingsProjectRemoval);
  const { savingFields, runPatch } = useSettingsPatch(onActionError);

  const [baseDirDraft, setBaseDirDraft] = useState<string | null>(null);
  const [autoSettleDaysDraft, setAutoSettleDaysDraft] = useState<string | null>(null);
  const [savedField, setSavedField] = useState<string | null>(null);
  const [baseDirError, setBaseDirError] = useState<string | null>(null);
  const [autoSettleError, setAutoSettleError] = useState<string | null>(null);
  const [removeTrigger, setRemoveTrigger] = useState<HTMLElement | null>(null);
  const removingProjectId = projectRemoval?.projectId ?? null;
  const mountedRef = useRef(true);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clears inline Saved feedback timer on unmount and ignores late async callbacks
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
        savedTimerRef.current = null;
      }
    };
  }, []);

  const markFieldSaved = (fieldKey: string) => {
    if (!mountedRef.current) return;
    setSavedField(fieldKey);
    if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => {
      savedTimerRef.current = null;
      if (mountedRef.current) {
        setSavedField((current) => (current === fieldKey ? null : current));
      }
    }, 2000);
  };

  const registeredProjects = useMemo(
    () =>
      Object.values(projectsById)
        .filter((project) => project.archivedAt == null)
        .toSorted((left, right) => left.title.localeCompare(right.title)),
    [projectsById],
  );
  const settleProjectRemoval = (projectId: string) => {
    if (useCockpitStore.getState().settingsProjectRemoval?.projectId === projectId) {
      setProjectRemoval(null);
    }
  };
  const removingProject =
    removingProjectId === null
      ? null
      : (registeredProjects.find((project) => project.id === removingProjectId) ?? null);

  const sidebarAutoSettleOnMerge = settings?.sidebarAutoSettleOnMerge ?? false;
  const savedBaseDir = settings?.addProjectBaseDirectory ?? "";
  const savedAutoSettleDays =
    settings?.sidebarAutoSettleAfterDays != null ? String(settings.sidebarAutoSettleAfterDays) : "";
  const baseDirValue = baseDirDraft ?? savedBaseDir;
  const autoSettleDaysValue = autoSettleDaysDraft ?? savedAutoSettleDays;
  const baseDirDirty = baseDirValue.trim() !== savedBaseDir.trim();
  const autoSettleDirty = autoSettleDaysValue.trim() !== savedAutoSettleDays.trim();

  useSettingsDraft(baseDirDirty || autoSettleDirty);

  const handleSaveBaseDir = (event: FormEvent) => {
    event.preventDefault();
    if (!baseDirDirty) return;
    setBaseDirError(null);
    void runPatch(
      "addProjectBaseDirectory",
      { addProjectBaseDirectory: baseDirValue.trim() },
      {
        onSuccess: () => {
          setBaseDirDraft((current) => (current === baseDirDraft ? null : current));
          markFieldSaved("addProjectBaseDirectory");
        },
        onError: (message) => setBaseDirError(message),
      },
    );
  };

  const saveAutoSettleDays = (value: number | null) => {
    setAutoSettleError(null);
    void runPatch(
      "sidebarAutoSettleAfterDays",
      { sidebarAutoSettleAfterDays: value },
      {
        onSuccess: () => {
          setAutoSettleDaysDraft((current) => (current === autoSettleDaysDraft ? null : current));
          markFieldSaved("sidebarAutoSettleAfterDays");
        },
        onError: (message) => setAutoSettleError(message),
      },
    );
  };

  const handleSaveAutoSettleDays = (event: FormEvent) => {
    event.preventDefault();
    if (!autoSettleDirty) return;
    const trimmed = autoSettleDaysValue.trim();
    if (trimmed.length === 0) {
      saveAutoSettleDays(null);
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (
      !/^\d+$/u.test(trimmed) ||
      !Number.isFinite(parsed) ||
      parsed < MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS ||
      parsed > MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS
    ) {
      setAutoSettleError(AUTO_SETTLE_INVALID);
      return;
    }
    saveAutoSettleDays(parsed);
  };

  return (
    <>
      <SettingsGroup
        id="settings-group-locations"
        icon={<FolderRoot className="h-4 w-4" />}
        title={t("Locations")}
        description={t("Where Hobotnica clones, creates, and isolates project work.")}
      >
        <form onSubmit={handleSaveBaseDir} className="stg-row">
          <div className="stg-row-main">
            <div className="stg-row-text">
              <label htmlFor="settings-project-base-dir" className="stg-row-label">
                {t("Clone / Add Project base directory")}
              </label>
              <p className="stg-row-desc">{t("Where the Clone and Add Project dialogs start.")}</p>
            </div>
            <div className="stg-row-control">
              {savedField === "addProjectBaseDirectory" && !baseDirDirty ? <SavedMark /> : null}
              <input
                id="settings-project-base-dir"
                type="text"
                value={baseDirValue}
                aria-invalid={baseDirError !== null || undefined}
                onChange={(event) => {
                  setBaseDirDraft(event.target.value);
                  setBaseDirError(null);
                  if (savedField === "addProjectBaseDirectory") setSavedField(null);
                }}
                placeholder="~/Documents/git"
                className="stg-input"
                data-mono="true"
              />
              <button
                type="submit"
                disabled={!baseDirDirty || savingFields.has("addProjectBaseDirectory")}
                className="stg-btn"
              >
                {savingFields.has("addProjectBaseDirectory") ? t("Saving...") : t("Save")}
              </button>
            </div>
          </div>
          {baseDirError ? (
            <p role="alert" className="stg-note" data-tone="fail" data-strong="true">
              {baseDirError}
            </p>
          ) : null}
        </form>
        <dl className="stg-facts">
          <dt>{t("New projects root")}</dt>
          <dd>{serverConfig?.newProjectsRoot || t("Not configured")}</dd>
          <dt>{t("Worktrees directory")}</dt>
          <dd>{settings?.worktreesDirectory || t("Default")}</dd>
        </dl>
      </SettingsGroup>

      <SettingsGroup
        id="settings-group-projects"
        icon={<FolderGit2 className="h-4 w-4" />}
        title={t("Registered projects")}
        description={t("Removing a project unregisters it. Its folder on disk is kept.")}
        meta={
          <SettingsStamp tone="muted" mono>
            {registeredProjects.length}
          </SettingsStamp>
        }
      >
        {registeredProjects.length === 0 ? (
          <p className="stg-row-desc py-3">{t("No projects registered yet.")}</p>
        ) : (
          <ul className="stg-list">
            {registeredProjects.map((project) => {
              const block = projectRemovalBlock(project, serverConfig);
              const removeLabel =
                block === "built-in"
                  ? t("Built-in scratch workspace cannot be removed")
                  : block === "loading"
                    ? t("Projects can be removed once server settings load")
                    : t("Remove project {title}", { title: project.title });
              return (
                <li
                  key={project.id}
                  className="stg-list-row"
                  data-armed={removingProjectId === project.id ? "true" : undefined}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <ProjectFavicon project={project} size="sm" />
                    <span className="flex min-w-0 flex-col">
                      <span className="stg-list-title">{project.title}</span>
                      <span className="stg-list-sub">{shortenHomePath(project.workspaceRoot)}</span>
                    </span>
                  </span>
                  <button
                    type="button"
                    disabled={
                      block !== null || projectRemoval?.pending === true || discardPromptOpen
                    }
                    onClick={(event) => {
                      setRemoveTrigger(event.currentTarget);
                      setProjectRemoval({ projectId: project.id, pending: false });
                    }}
                    aria-label={removeLabel}
                    title={
                      block === null ? t("Remove project (files on disk are kept)") : removeLabel
                    }
                    className="stg-btn"
                    data-variant="danger"
                    data-size="icon"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {removingProject !== null ? (
          <div className="pb-3">
            <RemoveProjectConfirm
              key={removingProject.id}
              project={removingProject}
              pending={projectRemoval?.projectId === removingProject.id && projectRemoval.pending}
              returnFocusTo={removeTrigger}
              onCancel={settleProjectRemoval}
              onRemoved={settleProjectRemoval}
              onPendingChange={(projectId, pending) => {
                if (useCockpitStore.getState().settingsProjectRemoval?.projectId === projectId) {
                  setProjectRemoval({ projectId, pending });
                }
              }}
            />
          </div>
        ) : null}
      </SettingsGroup>

      <SettingsGroup
        id="settings-group-lifecycle"
        icon={<Archive className="h-4 w-4" />}
        title={t("Thread lifecycle")}
        description={t("When threads move to Settled on their own.")}
      >
        <form noValidate onSubmit={handleSaveAutoSettleDays} className="stg-row">
          <div className="stg-row-main">
            <div className="stg-row-text">
              <label htmlFor="settings-auto-settle-days" className="stg-row-label">
                {t("Auto-settle inactive threads after (days)")}
              </label>
              <p className="stg-row-desc">
                {t("Leave blank to keep threads active until settled manually.")}
              </p>
            </div>
            <div className="stg-row-control">
              {savedField === "sidebarAutoSettleAfterDays" && !autoSettleDirty ? (
                <SavedMark />
              ) : null}
              <input
                id="settings-auto-settle-days"
                type="number"
                min={MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
                max={MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
                step={1}
                value={autoSettleDaysValue}
                aria-invalid={autoSettleError !== null || undefined}
                onChange={(event) => {
                  setAutoSettleDaysDraft(event.target.value);
                  setAutoSettleError(null);
                  if (savedField === "sidebarAutoSettleAfterDays") setSavedField(null);
                }}
                placeholder={t("Off")}
                className="stg-input tabular-nums"
                data-mono="true"
              />
              <button
                type="submit"
                disabled={!autoSettleDirty || savingFields.has("sidebarAutoSettleAfterDays")}
                className="stg-btn"
              >
                {savingFields.has("sidebarAutoSettleAfterDays") ? t("Saving...") : t("Save")}
              </button>
            </div>
          </div>
          {autoSettleError ? (
            <p role="alert" className="stg-note" data-tone="fail" data-strong="true">
              {autoSettleError === AUTO_SETTLE_INVALID ? t(AUTO_SETTLE_INVALID) : autoSettleError}
            </p>
          ) : null}
        </form>
        <SettingsSwitchRow
          id="settings-auto-settle-merge"
          title={t("Auto-settle thread on PR merge")}
          description={t("Move threads to Settled automatically once their linked PR merges.")}
          checked={sidebarAutoSettleOnMerge}
          disabled={savingFields.has("sidebarAutoSettleOnMerge")}
          onToggle={(nextChecked) => {
            void runPatch("sidebarAutoSettleOnMerge", { sidebarAutoSettleOnMerge: nextChecked });
          }}
        />
      </SettingsGroup>
    </>
  );
}
