import { HudSelect } from "../HudSelect.tsx";
import type { WireRuntimeMode, WireThreadEnvMode } from "@hobotnica/contracts/cockpitWireTypes";
import { Bot, FolderRoot, GitBranch, ListChecks, MessageSquare, Workflow } from "lucide-react";
import { useMemo } from "react";
import { useLanguage, useT } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { describeModelDisplay } from "../../state/modelDisplay.ts";
import { RUNTIME_MODE_OPTIONS } from "../../state/providerOptions.ts";
import {
  decodeModelSelectionKey,
  encodeModelSelectionKey,
  type SegmentedOption,
  SegmentedControl,
  SettingsGroup,
  SettingsRow,
  SettingsSwitchRow,
  useSettingsPatch,
} from "./shared.tsx";

const GENERAL_RUNTIME_MODES: ReadonlyArray<WireRuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

const ENV_MODE_OPTIONS: ReadonlyArray<SegmentedOption<WireThreadEnvMode>> = [
  {
    id: "local",
    label: "Local root",
    icon: <FolderRoot className="h-3.5 w-3.5" aria-hidden="true" />,
  },
  {
    id: "worktree",
    label: "New worktree",
    icon: <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />,
  },
];

const INTERACTION_MODE_OPTIONS: ReadonlyArray<SegmentedOption<"default" | "plan">> = [
  {
    id: "default",
    label: "Default",
    icon: <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />,
  },
  { id: "plan", label: "Plan", icon: <ListChecks className="h-3.5 w-3.5" aria-hidden="true" /> },
];

/** General > Defaults: what every new thread starts with. */
export function DefaultsSection({
  onActionError,
}: {
  readonly onActionError: (message: string | null) => void;
}) {
  const t = useT("preferences");
  const language = useLanguage();
  const providers = useCockpitStore((state) => state.providers);
  const settings = useCockpitStore((state) => state.settings);
  const { savingFields, runPatch } = useSettingsPatch(onActionError);

  const enabledProvidersWithModels = useMemo(
    () => providers.filter((provider) => provider.enabled && provider.models.length > 0),
    [providers],
  );

  const currentModelValue = encodeModelSelectionKey(settings?.defaultModelSelection);
  const showModel = (model: (typeof providers)[number]["models"][number]) =>
    describeModelDisplay({ ...model, name: model.name || model.slug }, language);
  const currentModel = enabledProvidersWithModels
    .flatMap((provider) =>
      provider.models.map((model) => ({ instanceId: provider.instanceId, model })),
    )
    .find(
      ({ instanceId, model }) =>
        encodeModelSelectionKey({ instanceId, model: model.slug }) === currentModelValue,
    );
  const hasCurrentModelOption = currentModelValue.length === 0 || currentModel !== undefined;
  const currentModelDisplay = currentModel ? showModel(currentModel.model) : null;

  const currentRuntimeMode: WireRuntimeMode = settings?.defaultRuntimeMode ?? "auto";
  const currentRuntimeMeta = RUNTIME_MODE_OPTIONS.find((opt) => opt.id === currentRuntimeMode);
  const currentEnvMode: WireThreadEnvMode = settings?.defaultThreadEnvMode ?? "local";
  const currentInteractionMode = settings?.defaultInteractionMode ?? "default";
  const newWorktreesStartFromOrigin = settings?.newWorktreesStartFromOrigin ?? true;

  return (
    <>
      <SettingsGroup
        id="settings-group-model"
        icon={<Bot className="h-4 w-4" />}
        title={t("Model & permissions")}
        description={t("What a new thread runs and how much it may do without asking.")}
      >
        <SettingsRow
          label={t("Default model")}
          labelFor="settings-default-model"
          description={t("Automatic uses the first ready provider.")}
          control={
            <HudSelect
              id="settings-default-model"
              aria-label={t("Default model")}
              title={currentModelDisplay?.localized ? currentModelDisplay.original : undefined}
              value={currentModelValue}
              disabled={savingFields.has("defaultModelSelection")}
              onChange={(event) => {
                const selection = decodeModelSelectionKey(event.target.value);
                void runPatch("defaultModelSelection", { defaultModelSelection: selection });
              }}
              className="w-full"
            >
              <option value="">{t("Automatic (first ready provider)")}</option>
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
                  {provider.models.map((model) => {
                    const shown = showModel(model);
                    return (
                      <option
                        key={`${provider.instanceId}:${model.slug}`}
                        value={encodeModelSelectionKey({
                          instanceId: provider.instanceId,
                          model: model.slug,
                        })}
                        title={shown.localized ? shown.original : undefined}
                      >
                        {shown.label}
                      </option>
                    );
                  })}
                </optgroup>
              ))}
            </HudSelect>
          }
        />
        <SettingsRow
          label={t("Default permissions")}
          labelFor="settings-default-permissions"
          description={currentRuntimeMeta ? t(currentRuntimeMeta.description) : undefined}
          control={
            <HudSelect
              id="settings-default-permissions"
              aria-label={t("Default permissions")}
              value={currentRuntimeMode}
              disabled={savingFields.has("defaultRuntimeMode")}
              onChange={(event) => {
                const nextMode = event.target.value as WireRuntimeMode;
                void runPatch("defaultRuntimeMode", { defaultRuntimeMode: nextMode });
              }}
              className="w-full"
            >
              {GENERAL_RUNTIME_MODES.map((modeId) => {
                const meta = RUNTIME_MODE_OPTIONS.find((item) => item.id === modeId);
                return (
                  <option key={modeId} value={modeId}>
                    {meta ? t(meta.label) : modeId}
                  </option>
                );
              })}
            </HudSelect>
          }
        />
      </SettingsGroup>

      <SettingsGroup
        id="settings-group-workspace"
        icon={<Workflow className="h-4 w-4" />}
        title={t("Workspace & mode")}
        description={t("Where new threads start and how they begin.")}
      >
        <SettingsRow
          label={t("Default workspace mode")}
          description={t("Start new threads in the repository root or an isolated git worktree.")}
          control={
            <SegmentedControl
              label={t("Default workspace mode")}
              value={currentEnvMode}
              options={ENV_MODE_OPTIONS}
              disabled={savingFields.has("defaultThreadEnvMode")}
              onSelect={(next) =>
                void runPatch("defaultThreadEnvMode", { defaultThreadEnvMode: next })
              }
            />
          }
        />
        <SettingsSwitchRow
          id="settings-worktrees-origin"
          nested
          title={t("New worktrees fetch latest remote ref")}
          description={t("Fetch and branch from origin when creating isolated worktrees.")}
          checked={newWorktreesStartFromOrigin}
          disabled={savingFields.has("newWorktreesStartFromOrigin")}
          onToggle={(nextChecked) => {
            void runPatch("newWorktreesStartFromOrigin", {
              newWorktreesStartFromOrigin: nextChecked,
            });
          }}
        />
        <SettingsRow
          label={t("Default interaction mode")}
          description={t(
            "Start new threads in Plan mode or work directly. Project defaults still apply.",
          )}
          control={
            <SegmentedControl
              label={t("Default interaction mode")}
              value={currentInteractionMode}
              options={INTERACTION_MODE_OPTIONS}
              disabled={savingFields.has("defaultInteractionMode")}
              onSelect={(next) =>
                void runPatch("defaultInteractionMode", { defaultInteractionMode: next })
              }
            />
          }
        />
      </SettingsGroup>
    </>
  );
}
