import { FileCog, FileCode2 } from "lucide-react";
import { useT } from "../../i18n/index.ts";
import { resolvePreferredEditor } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { ServerRuntimeSection } from "../ServerRuntimeSection.tsx";
import { DefaultsSection } from "./DefaultsSection.tsx";
import { IntegrationsSection } from "./IntegrationsSection.tsx";
import { InterfaceSection } from "./InterfaceSection.tsx";
import { ProjectsSection } from "./ProjectsSection.tsx";
import { type GeneralSectionId, SettingsSectionPanel } from "./settingsNav.tsx";
import { SettingsGroup, SettingsRow } from "./shared.tsx";

interface GeneralTabProps {
  readonly activeSection: GeneralSectionId;
  readonly onActionError: (message: string | null) => void;
}

function SystemSection({
  onActionError,
}: {
  readonly onActionError: (message: string | null) => void;
}) {
  const t = useT("preferences");
  const serverConfig = useCockpitStore((state) => state.serverConfig.config);
  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const settingsPath = serverConfig?.settingsPath ?? null;

  const handleOpenSettingsJson = () => {
    if (!settingsPath) return;
    onActionError(null);
    const editor = resolvePreferredEditor(serverConfig?.availableEditors);
    void openInEditor({ editor, cwd: settingsPath }).catch((error: unknown) => {
      onActionError(errorMessageOf(error));
    });
  };

  return (
    <>
      <ServerRuntimeSection onActionError={onActionError} />
      <SettingsGroup
        id="settings-group-settings-file"
        icon={<FileCog className="h-4 w-4" />}
        title={t("Settings file")}
        description={t("Advanced server settings, opened in your configured editor.")}
      >
        <SettingsRow
          label="settings.json"
          description={
            <span className="stg-mono break-all">
              {settingsPath ?? t("Waiting for the server")}
            </span>
          }
          control={
            <button
              type="button"
              disabled={settingsPath === null}
              onClick={handleOpenSettingsJson}
              className="stg-btn"
            >
              <FileCode2 className="h-3.5 w-3.5" aria-hidden="true" />
              {t("Open settings.json in editor")}
            </button>
          }
        />
      </SettingsGroup>
    </>
  );
}

/** General tab: every section stays mounted so unsaved drafts survive section switches. */
export function GeneralTab({ activeSection, onActionError }: GeneralTabProps) {
  return (
    <>
      <SettingsSectionPanel id="interface" active={activeSection === "interface"}>
        <InterfaceSection onActionError={onActionError} />
      </SettingsSectionPanel>
      <SettingsSectionPanel id="defaults" active={activeSection === "defaults"}>
        <DefaultsSection onActionError={onActionError} />
      </SettingsSectionPanel>
      <SettingsSectionPanel id="projects" active={activeSection === "projects"}>
        <ProjectsSection onActionError={onActionError} />
      </SettingsSectionPanel>
      <SettingsSectionPanel id="integrations" active={activeSection === "integrations"}>
        <IntegrationsSection
          active={activeSection === "integrations"}
          onActionError={onActionError}
        />
      </SettingsSectionPanel>
      <SettingsSectionPanel id="system" active={activeSection === "system"}>
        <SystemSection onActionError={onActionError} />
      </SettingsSectionPanel>
    </>
  );
}
