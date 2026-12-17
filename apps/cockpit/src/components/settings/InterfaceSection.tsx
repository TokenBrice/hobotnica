import { LanguagePicker } from "./LanguagePicker.tsx";
import { BookOpenText, Crosshair, EyeOff, Palette, Zap } from "lucide-react";
import type { CSSProperties } from "react";
import { useT } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import type {
  CockpitStreamWidth,
  HudIntensity,
  ToolGroupingMode,
} from "../../state/localPersistence.ts";
import {
  type SegmentedOption,
  SegmentedControl,
  SettingsGroup,
  SettingsRow,
  SettingsSwitchRow,
  useSettingsPatch,
} from "./shared.tsx";

type ThemePreference = "nightrunner" | "obsidian" | "caelestia";

function ThemeSwatch({ theme }: { readonly theme: ThemePreference }) {
  return (
    <span className="stg-swatch" data-swatch={theme} aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
}

const THEME_OPTIONS: ReadonlyArray<SegmentedOption<ThemePreference>> = [
  {
    id: "nightrunner",
    label: "Nightrunner (default)",
    preview: <ThemeSwatch theme="nightrunner" />,
  },
  { id: "obsidian", label: "Obsidian", preview: <ThemeSwatch theme="obsidian" /> },
  { id: "caelestia", label: "Caelestia M3 (live)", preview: <ThemeSwatch theme="caelestia" /> },
];

const HUD_INTENSITY_OPTIONS: ReadonlyArray<SegmentedOption<HudIntensity>> = [
  { id: "stealth", label: "Stealth", icon: <EyeOff className="h-3.5 w-3.5" aria-hidden="true" /> },
  {
    id: "tactical",
    label: "Tactical",
    icon: <Crosshair className="h-3.5 w-3.5" aria-hidden="true" />,
  },
  { id: "overdrive", label: "Overdrive", icon: <Zap className="h-3.5 w-3.5" aria-hidden="true" /> },
];

function MeasureGlyph({ fill }: { readonly fill: string }) {
  return (
    <span
      className="stg-measure"
      style={{ "--stg-measure": fill } as CSSProperties}
      aria-hidden="true"
    />
  );
}

const STREAM_WIDTH_OPTIONS: ReadonlyArray<SegmentedOption<CockpitStreamWidth>> = [
  {
    id: "comfortable",
    label: "Comfortable",
    hint: "744px",
    icon: <MeasureGlyph fill="40%" />,
  },
  { id: "wide", label: "Wide", hint: "1152px", icon: <MeasureGlyph fill="66%" /> },
  { id: "full", label: "Full", hint: "100%", icon: <MeasureGlyph fill="calc(100% - 6px)" /> },
];

const TOOL_GROUPING_OPTIONS: ReadonlyArray<SegmentedOption<ToolGroupingMode>> = [
  { id: "off", label: "Off" },
  { id: "routine", label: "Routine tools" },
  { id: "turns", label: "Finished turns" },
];

/** General > Interface: theme, HUD chrome, and reading layout. */
export function InterfaceSection({
  onActionError,
}: {
  readonly onActionError: (message: string | null) => void;
}) {
  const t = useT("preferences");
  const settings = useCockpitStore((state) => state.settings);
  const serverTheme = useCockpitStore((state) => state.serverTheme);
  const uiPrefs = useCockpitStore((state) => state.uiPrefs);
  const setStreamWidth = useCockpitStore((state) => state.setStreamWidth);
  const hudIntensity = useCockpitStore((state) => state.hudIntensity);
  const setHudIntensity = useCockpitStore((state) => state.setHudIntensity);
  const toolGroupingMode = useCockpitStore((state) => state.toolGroupingMode);
  const setToolGroupingMode = useCockpitStore((state) => state.setToolGroupingMode);
  const setShowRawDelegationTools = useCockpitStore((state) => state.setShowRawDelegationTools);
  const { savingFields, runPatch } = useSettingsPatch(onActionError);

  const currentThemePreference = settings?.themePreference ?? "nightrunner";
  const currentStreamWidth: CockpitStreamWidth = uiPrefs.streamWidth ?? "comfortable";

  const themeStatus =
    serverTheme?.active === "caelestia" ? (
      <p role="status" data-theme-status="caelestia" className="stg-note" data-tone="ready">
        {serverTheme.schemeName
          ? t("Active scheme: {scheme}", { scheme: serverTheme.schemeName })
          : t("Active scheme: Caelestia M3")}
      </p>
    ) : serverTheme?.fallbackReason ? (
      <p role="status" data-theme-status="fallback" className="stg-note" data-tone="warn">
        {t("Fallback to {theme}: {reason}", {
          theme: serverTheme.active === "obsidian" ? "Obsidian" : "Nightrunner",
          reason: serverTheme.fallbackReason,
        })}
      </p>
    ) : null;

  return (
    <>
      <SettingsGroup
        id="settings-group-display"
        icon={<Palette className="h-4 w-4" />}
        title={t("Display")}
        description={t("Palette and chrome for the whole cockpit.")}
      >
        <LanguagePicker />
        <SettingsRow
          stacked
          label={t("Theme")}
          description={t(
            "Nightrunner navy HUD, the neutral Obsidian charcoal, or live dark Material 3 tokens from Caelestia.",
          )}
          control={
            <SegmentedControl
              label={t("Theme")}
              variant="tiles"
              value={currentThemePreference}
              options={THEME_OPTIONS}
              disabled={savingFields.has("themePreference")}
              onSelect={(next) => void runPatch("themePreference", { themePreference: next })}
            />
          }
          footer={themeStatus}
        />
        <SettingsRow
          label={t("HUD intensity")}
          description={t(
            "How loud the HUD chrome is: quiet edges, balanced, or sharp luminous trims.",
          )}
          control={
            <SegmentedControl
              label={t("HUD intensity")}
              value={hudIntensity}
              options={HUD_INTENSITY_OPTIONS}
              onSelect={setHudIntensity}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup
        id="settings-group-reading"
        icon={<BookOpenText className="h-4 w-4" />}
        title={t("Reading")}
        description={t("How the thread stream lays out.")}
      >
        <SettingsRow
          label={t("Stream width")}
          description={t("Maximum reading measure for the thread stream and composer.")}
          control={
            <SegmentedControl
              label={t("Stream width")}
              value={currentStreamWidth}
              options={STREAM_WIDTH_OPTIONS}
              onSelect={setStreamWidth}
            />
          }
        />
        <SettingsRow
          label={t("Tool grouping")}
          description={t(
            "Keep tool rows raw, group routine tool bursts, or roll completed turns into a single summary ledger.",
          )}
          control={
            <SegmentedControl
              label={t("Tool grouping")}
              value={toolGroupingMode}
              options={TOOL_GROUPING_OPTIONS}
              onSelect={setToolGroupingMode}
            />
          }
        />
        <SettingsSwitchRow
          id="settings-raw-delegation-tools"
          title={t("Show raw delegation tool calls in timeline")}
          description={t(
            "Display low-level subagent dispatch and status tool rows alongside wave cards.",
          )}
          checked={uiPrefs.showRawDelegationTools}
          onToggle={(nextChecked) => setShowRawDelegationTools(nextChecked)}
        />
      </SettingsGroup>
    </>
  );
}
