import type { WireRuntimeMode, WireThreadEnvMode } from "@hobotnica/contracts/cockpitWireTypes";
import { Check, FileCode2, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { resolvePreferredEditor } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import type { CockpitStreamWidth, HudIntensity } from "../../state/localPersistence.ts";
import { projectRemovalBlock } from "../../state/projectRemoval.ts";
import { RUNTIME_MODE_OPTIONS } from "../../state/providerOptions.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { ProjectFavicon } from "../ProjectFavicon.tsx";
import { shortenHomePath } from "../ProjectSwitcher.tsx";
import { RemoveProjectConfirm } from "../RemoveProjectConfirm.tsx";
import { ServerRuntimeSection } from "../ServerRuntimeSection.tsx";
import { IntegrationsSection } from "./IntegrationsSection.tsx";
import { decodeModelSelectionKey, encodeModelSelectionKey, SettingsSwitchRow } from "./shared.tsx";

const GENERAL_RUNTIME_MODES: ReadonlyArray<WireRuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

const STREAM_WIDTH_OPTIONS: ReadonlyArray<{
  readonly id: CockpitStreamWidth;
  readonly label: string;
  readonly hint: string;
}> = [
  { id: "comfortable", label: "Comfortable", hint: "744px" },
  { id: "wide", label: "Wide", hint: "1152px" },
  { id: "full", label: "Full", hint: "100%" },
];

const THEME_OPTIONS = [
  { id: "nightrunner", label: "Nightrunner (default)" },
  { id: "obsidian", label: "Obsidian" },
  { id: "caelestia", label: "Caelestia M3 (live)" },
] as const;

const HUD_INTENSITY_OPTIONS: ReadonlyArray<{
  readonly id: HudIntensity;
  readonly label: string;
}> = [
  { id: "stealth", label: "Stealth" },
  { id: "tactical", label: "Tactical" },
  { id: "overdrive", label: "Overdrive" },
];

interface GeneralTabProps {
  readonly onActionError: (message: string | null) => void;
  readonly focusIntegrations: boolean;
}

export function GeneralTab({ onActionError, focusIntegrations }: GeneralTabProps) {
  const providers = useCockpitStore((state) => state.providers);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const settings = useCockpitStore((state) => state.settings);
  const serverConfig = useCockpitStore((state) => state.serverConfig.config);
  const serverTheme = useCockpitStore((state) => state.serverTheme);
  const uiPrefs = useCockpitStore((state) => state.uiPrefs);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const setShowRawDelegationTools = useCockpitStore((state) => state.setShowRawDelegationTools);
  const setStreamWidth = useCockpitStore((state) => state.setStreamWidth);
  const hudIntensity = useCockpitStore((state) => state.hudIntensity);
  const setHudIntensity = useCockpitStore((state) => state.setHudIntensity);
  const openInEditor = useCockpitStore((state) => state.openInEditor);

  const [baseDirDraft, setBaseDirDraft] = useState<string | null>(null);
  const [autoSettleDaysDraft, setAutoSettleDaysDraft] = useState<string | null>(null);
  const [savingField, setSavingField] = useState<string | null>(null);
  const [savedField, setSavedField] = useState<string | null>(null);
  const [baseDirError, setBaseDirError] = useState<string | null>(null);
  const [autoSettleError, setAutoSettleError] = useState<string | null>(null);
  const projectRemoval = useCockpitStore((state) => state.settingsProjectRemoval);
  const setProjectRemoval = useCockpitStore((state) => state.setSettingsProjectRemoval);
  const [removeTrigger, setRemoveTrigger] = useState<HTMLElement | null>(null);
  const removingProjectId = projectRemoval?.projectId ?? null;
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clears inline Saved feedback timer on unmount
  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  const markFieldSaved = (fieldKey: string) => {
    setSavedField(fieldKey);
    if (savedTimerRef.current !== null) {
      clearTimeout(savedTimerRef.current);
    }
    savedTimerRef.current = setTimeout(() => {
      setSavedField((current) => (current === fieldKey ? null : current));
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

  const enabledProvidersWithModels = useMemo(
    () => providers.filter((provider) => provider.enabled && provider.models.length > 0),
    [providers],
  );

  const currentModelValue = encodeModelSelectionKey(settings?.defaultModelSelection);
  const hasCurrentModelOption =
    currentModelValue.length === 0 ||
    enabledProvidersWithModels.some((provider) =>
      provider.models.some(
        (model) =>
          encodeModelSelectionKey({ instanceId: provider.instanceId, model: model.slug }) ===
          currentModelValue,
      ),
    );

  const currentRuntimeMode: WireRuntimeMode = settings?.defaultRuntimeMode ?? "auto";
  const currentRuntimeMeta = RUNTIME_MODE_OPTIONS.find((opt) => opt.id === currentRuntimeMode);
  const currentEnvMode: WireThreadEnvMode = settings?.defaultThreadEnvMode ?? "local";
  const currentInteractionMode = settings?.defaultInteractionMode ?? "default";
  const currentStreamWidth: CockpitStreamWidth = uiPrefs.streamWidth ?? "comfortable";
  const currentThemePreference = settings?.themePreference ?? "nightrunner";
  const newWorktreesStartFromOrigin = settings?.newWorktreesStartFromOrigin ?? true;
  const sidebarAutoSettleOnMerge = settings?.sidebarAutoSettleOnMerge ?? false;
  const savedBaseDir = settings?.addProjectBaseDirectory ?? "";
  const savedAutoSettleDays =
    settings?.sidebarAutoSettleAfterDays != null ? String(settings.sidebarAutoSettleAfterDays) : "";

  const baseDirValue = baseDirDraft ?? savedBaseDir;
  const autoSettleDaysValue = autoSettleDaysDraft ?? savedAutoSettleDays;
  const baseDirDirty = baseDirValue.trim() !== savedBaseDir.trim();
  const autoSettleDirty = autoSettleDaysValue.trim() !== savedAutoSettleDays.trim();
  const settingsPath = serverConfig?.settingsPath ?? null;

  const runSettingsPatch = async (
    fieldKey: string,
    patch: Parameters<typeof updateSettings>[0]["patch"],
    options?: {
      readonly onSuccess?: () => void;
      readonly onError?: (message: string) => void;
    },
  ) => {
    setSavingField(fieldKey);
    onActionError(null);
    try {
      await updateSettings({ patch });
      options?.onSuccess?.();
    } catch (error) {
      const message = errorMessageOf(error);
      if (options?.onError) {
        options.onError(message);
      } else {
        onActionError(message);
      }
    } finally {
      setSavingField(null);
    }
  };

  const handleSaveBaseDir = (event: FormEvent) => {
    event.preventDefault();
    if (!baseDirDirty) return;
    setBaseDirError(null);
    void runSettingsPatch(
      "addProjectBaseDirectory",
      {
        addProjectBaseDirectory: baseDirValue.trim(),
      },
      {
        onSuccess: () => {
          setBaseDirDraft(null);
          markFieldSaved("addProjectBaseDirectory");
        },
        onError: (message) => setBaseDirError(message),
      },
    );
  };

  const handleSaveAutoSettleDays = (event: FormEvent) => {
    event.preventDefault();
    if (!autoSettleDirty) return;
    const trimmed = autoSettleDaysValue.trim();
    if (trimmed.length === 0) {
      setAutoSettleError(null);
      void runSettingsPatch(
        "sidebarAutoSettleAfterDays",
        { sidebarAutoSettleAfterDays: null },
        {
          onSuccess: () => {
            setAutoSettleDaysDraft(null);
            markFieldSaved("sidebarAutoSettleAfterDays");
          },
          onError: (message) => setAutoSettleError(message),
        },
      );
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!/^\d+$/u.test(trimmed) || !Number.isFinite(parsed) || parsed <= 0) {
      setAutoSettleError("Auto-settle days must be a positive whole number or blank to disable.");
      return;
    }
    setAutoSettleError(null);
    void runSettingsPatch(
      "sidebarAutoSettleAfterDays",
      { sidebarAutoSettleAfterDays: parsed },
      {
        onSuccess: () => {
          setAutoSettleDaysDraft(null);
          markFieldSaved("sidebarAutoSettleAfterDays");
        },
        onError: (message) => setAutoSettleError(message),
      },
    );
  };

  const handleOpenSettingsJson = () => {
    if (!settingsPath) return;
    onActionError(null);
    const editor = resolvePreferredEditor(serverConfig?.availableEditors);
    void openInEditor({ editor, cwd: settingsPath }).catch((error: unknown) => {
      onActionError(errorMessageOf(error));
    });
  };

  return (
    <div className="space-y-5 text-xs">
      <section className="space-y-2.5">
        <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
          Defaults
        </h3>

        <div className="space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor="settings-default-model"
              className="font-medium text-[var(--ink-primary)]"
            >
              Default model
            </label>
            <select
              id="settings-default-model"
              aria-label="Default model"
              value={currentModelValue}
              disabled={savingField === "defaultModelSelection"}
              onChange={(event) => {
                const selection = decodeModelSelectionKey(event.target.value);
                void runSettingsPatch("defaultModelSelection", {
                  defaultModelSelection: selection,
                });
              }}
              className="w-64 max-w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none disabled:opacity-50"
            >
              <option value="">Automatic (first ready provider)</option>
              {!hasCurrentModelOption && settings?.defaultModelSelection ? (
                <option value={currentModelValue}>
                  {settings.defaultModelSelection.instanceId} /{" "}
                  {settings.defaultModelSelection.model}
                </option>
              ) : null}
              {enabledProvidersWithModels.map((provider) => (
                <optgroup
                  key={provider.instanceId}
                  label={provider.displayName || provider.instanceId}
                >
                  {provider.models.map((model) => (
                    <option
                      key={`${provider.instanceId}:${model.slug}`}
                      value={encodeModelSelectionKey({
                        instanceId: provider.instanceId,
                        model: model.slug,
                      })}
                    >
                      {model.name || model.slug}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>

          <div className="border-t border-[var(--hairline-subtle)] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="settings-default-permissions"
                className="font-medium text-[var(--ink-primary)]"
              >
                Default permissions
              </label>
              <select
                id="settings-default-permissions"
                aria-label="Default permissions"
                value={currentRuntimeMode}
                disabled={savingField === "defaultRuntimeMode"}
                onChange={(event) => {
                  const nextMode = event.target.value as WireRuntimeMode;
                  void runSettingsPatch("defaultRuntimeMode", { defaultRuntimeMode: nextMode });
                }}
                className="w-64 max-w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none disabled:opacity-50"
              >
                {GENERAL_RUNTIME_MODES.map((modeId) => {
                  const meta = RUNTIME_MODE_OPTIONS.find((item) => item.id === modeId);
                  return (
                    <option key={modeId} value={modeId}>
                      {meta?.label ?? modeId}
                    </option>
                  );
                })}
              </select>
            </div>
            {currentRuntimeMeta ? (
              <p className="mt-1 text-2xs text-[var(--ink-muted)]">
                {currentRuntimeMeta.description}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
            <div>
              <div className="font-medium text-[var(--ink-primary)]">Default workspace mode</div>
              <div className="text-2xs text-[var(--ink-muted)]">
                Start new threads in the repository root or an isolated git worktree.
              </div>
            </div>
            <div className="inline-flex rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5">
              {(
                [
                  { id: "local", label: "Local root" },
                  { id: "worktree", label: "New worktree" },
                ] as const
              ).map((option) => {
                const selected = currentEnvMode === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={selected}
                    disabled={savingField === "defaultThreadEnvMode"}
                    onClick={() => {
                      if (!selected) {
                        void runSettingsPatch("defaultThreadEnvMode", {
                          defaultThreadEnvMode: option.id,
                        });
                      }
                    }}
                    className={`cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-2xs font-medium transition-colors ${
                      selected
                        ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                        : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
            <div>
              <div className="font-medium text-[var(--ink-primary)]">Default interaction mode</div>
              <div className="text-2xs text-[var(--ink-muted)]">
                Start new threads in Plan mode or work directly. Project defaults still apply.
              </div>
            </div>
            <div className="inline-flex rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5">
              {(
                [
                  { id: "default", label: "Default" },
                  { id: "plan", label: "Plan" },
                ] as const
              ).map((option) => {
                const selected = currentInteractionMode === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={selected}
                    disabled={savingField === "defaultInteractionMode"}
                    onClick={() => {
                      if (!selected) {
                        void runSettingsPatch("defaultInteractionMode", {
                          defaultInteractionMode: option.id,
                        });
                      }
                    }}
                    className={`cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-2xs font-medium transition-colors ${
                      selected
                        ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                        : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <SettingsSwitchRow
            id="settings-worktrees-origin"
            title="New worktrees fetch latest remote ref"
            description="Fetch and branch from origin when creating isolated worktrees."
            checked={newWorktreesStartFromOrigin}
            disabled={savingField === "newWorktreesStartFromOrigin"}
            onToggle={(nextChecked) => {
              void runSettingsPatch("newWorktreesStartFromOrigin", {
                newWorktreesStartFromOrigin: nextChecked,
              });
            }}
          />
        </div>
      </section>

      <section className="space-y-2.5">
        <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
          Projects & Storage
        </h3>

        <div className="space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
          <form onSubmit={handleSaveBaseDir} className="space-y-1.5">
            <label
              htmlFor="settings-project-base-dir"
              className="block font-medium text-[var(--ink-primary)]"
            >
              Clone / Add Project base directory
            </label>
            <div className="flex items-center gap-2">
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
                className="min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
              />
              {savedField === "addProjectBaseDirectory" && !baseDirDirty ? (
                <span
                  role="status"
                  className="inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-[var(--status-success)]"
                >
                  <Check className="h-3 w-3" />
                  Saved
                </span>
              ) : null}
              <button
                type="submit"
                disabled={!baseDirDirty || savingField === "addProjectBaseDirectory"}
                className="shrink-0 cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                {savingField === "addProjectBaseDirectory" ? "Saving..." : "Save"}
              </button>
            </div>
            {baseDirError ? (
              <p role="alert" className="text-2xs text-[var(--status-failed)]">
                {baseDirError}
              </p>
            ) : null}
          </form>

          <dl className="grid grid-cols-1 gap-2 border-t border-[var(--hairline-subtle)] pt-3 text-2xs">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <dt className="text-[var(--ink-secondary)]">New projects root</dt>
              <dd className="break-all font-mono text-[var(--ink-muted)]">
                {serverConfig?.newProjectsRoot || "Not configured"}
              </dd>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <dt className="text-[var(--ink-secondary)]">Worktrees directory</dt>
              <dd className="break-all font-mono text-[var(--ink-muted)]">
                {settings?.worktreesDirectory || "Default"}
              </dd>
            </div>
          </dl>

          {registeredProjects.length > 0 ? (
            <div className="space-y-1.5 border-t border-[var(--hairline-subtle)] pt-3">
              <div className="text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]">
                Projects ({registeredProjects.length})
              </div>
              <ul className="max-h-36 space-y-1 overflow-x-hidden overflow-y-auto">
                {registeredProjects.map((project) => {
                  const block = projectRemovalBlock(project, serverConfig);
                  const removeLabel =
                    block === "built-in"
                      ? "Built-in scratch workspace cannot be removed"
                      : block === "loading"
                        ? "Projects can be removed once server settings load"
                        : `Remove project ${project.title}`;
                  return (
                    <li
                      key={project.id}
                      className={`flex items-center justify-between gap-2 rounded-[var(--radius-control)] bg-[var(--surface-subtle)] py-1.5 pr-1 pl-2.5 ${
                        removingProjectId === project.id
                          ? "ring-1 ring-[var(--status-failed)]/40"
                          : ""
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <ProjectFavicon project={project} size="sm" />
                        <span className="truncate font-medium text-[var(--ink-primary)]">
                          {project.title}
                        </span>
                      </span>
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
                          {shortenHomePath(project.workspaceRoot)}
                        </span>
                        <button
                          type="button"
                          disabled={block !== null || projectRemoval?.pending === true}
                          onClick={(event) => {
                            setRemoveTrigger(event.currentTarget);
                            setProjectRemoval({ projectId: project.id, pending: false });
                          }}
                          aria-label={removeLabel}
                          title={
                            block === null ? "Remove project (files on disk are kept)" : removeLabel
                          }
                          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-[var(--ink-muted)]"
                        >
                          <Trash2 className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
              {removingProject !== null ? (
                <RemoveProjectConfirm
                  key={removingProject.id}
                  project={removingProject}
                  returnFocusTo={removeTrigger}
                  onCancel={settleProjectRemoval}
                  onRemoved={settleProjectRemoval}
                  onPendingChange={(projectId, pending) => {
                    if (
                      useCockpitStore.getState().settingsProjectRemoval?.projectId === projectId
                    ) {
                      setProjectRemoval({ projectId, pending });
                    }
                  }}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      <section className="space-y-2.5">
        <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
          Timeline & Cockpit
        </h3>

        <div className="space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-medium text-[var(--ink-primary)]">Theme</div>
                <div className="text-2xs text-[var(--ink-muted)]">
                  Nightrunner navy HUD, the neutral Obsidian charcoal, or live dark Material 3
                  tokens from Caelestia.
                </div>
              </div>
              <div
                role="group"
                aria-label="Theme"
                className="inline-flex rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5"
              >
                {THEME_OPTIONS.map((option) => {
                  const selected = currentThemePreference === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      aria-pressed={selected}
                      disabled={savingField === "themePreference"}
                      onClick={() => {
                        if (!selected) {
                          void runSettingsPatch("themePreference", {
                            themePreference: option.id,
                          });
                        }
                      }}
                      className={`cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-2xs font-medium transition-colors disabled:opacity-50 ${
                        selected
                          ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                          : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>
            {serverTheme?.active === "caelestia" ? (
              <p
                role="status"
                data-theme-status="caelestia"
                className="text-2xs text-[var(--status-success)]"
              >
                {serverTheme.schemeName
                  ? `Active scheme: ${serverTheme.schemeName}`
                  : "Active scheme: Caelestia M3"}
              </p>
            ) : serverTheme?.fallbackReason ? (
              <p
                role="status"
                data-theme-status="fallback"
                className="text-2xs text-[var(--status-needs-you)]"
              >
                Fallback to {serverTheme.active === "obsidian" ? "Obsidian" : "Nightrunner"}:{" "}
                {serverTheme.fallbackReason}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
            <div>
              <div className="font-medium text-[var(--ink-primary)]">HUD intensity</div>
              <div className="text-2xs text-[var(--ink-muted)]">
                How loud the HUD chrome is: quiet edges, balanced, or sharp luminous trims.
              </div>
            </div>
            <div
              role="group"
              aria-label="HUD intensity"
              className="inline-flex rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5"
            >
              {HUD_INTENSITY_OPTIONS.map((option) => {
                const selected = hudIntensity === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setHudIntensity(option.id)}
                    className={`cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-2xs font-medium transition-colors ${
                      selected
                        ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                        : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
            <div>
              <div className="font-medium text-[var(--ink-primary)]">Stream width</div>
              <div className="text-2xs text-[var(--ink-muted)]">
                Maximum reading measure for the thread stream and composer.
              </div>
            </div>
            <div
              role="group"
              aria-label="Stream width"
              className="inline-flex rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5"
            >
              {STREAM_WIDTH_OPTIONS.map((option) => {
                const selected = currentStreamWidth === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setStreamWidth(option.id)}
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-2.5 py-1 text-2xs font-medium transition-colors ${
                      selected
                        ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                        : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    <span>{option.label}</span>
                    <span className="font-mono text-2xs font-normal text-[var(--ink-muted)]">
                      {option.hint}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <form
            onSubmit={handleSaveAutoSettleDays}
            className="space-y-1.5 border-t border-[var(--hairline-subtle)] pt-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <label
                  htmlFor="settings-auto-settle-days"
                  className="font-medium text-[var(--ink-primary)]"
                >
                  Auto-settle inactive threads after (days)
                </label>
                <div className="text-2xs text-[var(--ink-muted)]">
                  Leave blank to keep threads active until settled manually.
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {savedField === "sidebarAutoSettleAfterDays" && !autoSettleDirty ? (
                  <span
                    role="status"
                    className="inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-[var(--status-success)]"
                  >
                    <Check className="h-3 w-3" />
                    Saved
                  </span>
                ) : null}
                <input
                  id="settings-auto-settle-days"
                  type="number"
                  min={1}
                  step={1}
                  value={autoSettleDaysValue}
                  aria-invalid={autoSettleError !== null || undefined}
                  onChange={(event) => {
                    setAutoSettleDaysDraft(event.target.value);
                    setAutoSettleError(null);
                    if (savedField === "sidebarAutoSettleAfterDays") setSavedField(null);
                  }}
                  placeholder="Off"
                  className="tabular-nums w-20 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={!autoSettleDirty || savingField === "sidebarAutoSettleAfterDays"}
                  className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {savingField === "sidebarAutoSettleAfterDays" ? "Saving..." : "Save"}
                </button>
              </div>
            </div>
            {autoSettleError ? (
              <p role="alert" className="text-2xs text-[var(--status-failed)]">
                {autoSettleError}
              </p>
            ) : null}
          </form>

          <SettingsSwitchRow
            id="settings-auto-settle-merge"
            title="Auto-settle thread on PR merge"
            description="Move threads to Settled automatically once their linked PR merges."
            checked={sidebarAutoSettleOnMerge}
            disabled={savingField === "sidebarAutoSettleOnMerge"}
            onToggle={(nextChecked) => {
              void runSettingsPatch("sidebarAutoSettleOnMerge", {
                sidebarAutoSettleOnMerge: nextChecked,
              });
            }}
          />

          <SettingsSwitchRow
            id="settings-raw-delegation-tools"
            title="Show raw delegation tool calls in timeline"
            description="Display low-level subagent dispatch and status tool rows alongside wave cards."
            checked={uiPrefs.showRawDelegationTools}
            onToggle={(nextChecked) => setShowRawDelegationTools(nextChecked)}
          />
        </div>
      </section>

      <ServerRuntimeSection onActionError={onActionError} />

      <IntegrationsSection focus={focusIntegrations} onActionError={onActionError} />

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
        <button
          type="button"
          disabled={settingsPath === null}
          onClick={handleOpenSettingsJson}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FileCode2 className="h-3.5 w-3.5" />
          Open settings.json in editor
        </button>
        {settingsPath ? (
          <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
            {settingsPath}
          </span>
        ) : null}
      </div>
    </div>
  );
}
