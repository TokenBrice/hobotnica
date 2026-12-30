import {
  Cable,
  FolderGit2,
  HardDrive,
  Keyboard,
  type LucideIcon,
  Mic,
  MonitorCog,
  PlugZap,
  Route,
  ServerCog,
  SlidersHorizontal,
  SquarePlus,
  Users,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef } from "react";
import { useT } from "../../i18n/index.ts";
import type { SettingsModalTab } from "../../state/cockpitStore.ts";
import type { SettingsTone } from "./shared.tsx";

export type GeneralSectionId = "interface" | "defaults" | "projects" | "integrations" | "system";
export type ProvidersSectionId = "connections" | "limits";

export interface SettingsSectionSpec<T extends string> {
  readonly id: T;
  readonly label: string;
  readonly description: string;
  readonly icon: LucideIcon;
}

export const GENERAL_SECTIONS: ReadonlyArray<SettingsSectionSpec<GeneralSectionId>> = [
  {
    id: "interface",
    label: "Interface",
    description: "Theme, HUD chrome, and how the thread stream reads.",
    icon: MonitorCog,
  },
  {
    id: "defaults",
    label: "Defaults",
    description: "The model, permissions, and workspace every new thread starts with.",
    icon: SquarePlus,
  },
  {
    id: "projects",
    label: "Projects",
    description: "Where projects live, which are registered, and when threads settle.",
    icon: FolderGit2,
  },
  {
    id: "integrations",
    label: "Integrations",
    description: "Desktop notifications, Wayland presence, and the ClaudeVille bridge.",
    icon: Cable,
  },
  {
    id: "system",
    label: "System",
    description: "The running server build and the raw settings file.",
    icon: HardDrive,
  },
];

export const PROVIDER_SECTIONS: ReadonlyArray<SettingsSectionSpec<ProvidersSectionId>> = [
  {
    id: "connections",
    label: "Connections",
    description: "Binaries, sign-in, and per-provider configuration.",
    icon: PlugZap,
  },
  {
    id: "limits",
    label: "Limits & routing",
    description: "Quota failover policy, the fallback chain, and quota reports.",
    icon: Route,
  },
];

export interface SettingsNavTabSpec {
  readonly id: SettingsModalTab;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly blurb: string;
  readonly description: string;
}

export const NAV_TABS: ReadonlyArray<SettingsNavTabSpec> = [
  {
    id: "providers",
    label: "Providers & Auth",
    icon: ServerCog,
    blurb: "Sign-in, binaries, limits",
    description: "Provider connections, sign-in, and quota routing.",
  },
  {
    id: "general",
    label: "General",
    icon: SlidersHorizontal,
    blurb: "Interface, defaults, projects",
    description: "How the cockpit looks and how new work starts.",
  },
  {
    id: "teams",
    label: "Teams & Rosters",
    icon: Users,
    blurb: "Rosters and delegation",
    description:
      "Named agent rosters the orchestrator can delegate across, and the guidance it reads.",
  },
  {
    id: "voice",
    label: "Voice",
    icon: Mic,
    blurb: "PipeWire capture, local STT",
    description:
      "Local microphone capture, speech-to-text endpoint, and external dictation bridge.",
  },
  {
    id: "keybindings",
    label: "Keybindings",
    icon: Keyboard,
    blurb: "Shortcut reference",
    description: "Every cockpit shortcut, read-only.",
  },
];

function settingsSectionTabId(id: string): string {
  return `settings-section-tab-${id}`;
}

function settingsSectionPanelId(id: string): string {
  return `settings-section-${id}`;
}

/** One sub-section panel; inactive panels stay mounted so unsaved field drafts survive. */
export function SettingsSectionPanel({
  id,
  active,
  children,
}: {
  readonly id: string;
  readonly active: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div
      role="tabpanel"
      id={settingsSectionPanelId(id)}
      aria-labelledby={settingsSectionTabId(id)}
      hidden={!active}
      className="stg-stack"
    >
      {children}
    </div>
  );
}

export interface SettingsSubnavBadge {
  readonly text: string;
  readonly tone: SettingsTone;
}

export function SettingsSubnav<T extends string>({
  label,
  sections,
  active,
  badges,
  onSelect,
}: {
  readonly label: string;
  readonly sections: ReadonlyArray<SettingsSectionSpec<T>>;
  readonly active: T;
  readonly badges?: Partial<Record<T, SettingsSubnavBadge>> | undefined;
  readonly onSelect: (next: T) => void;
}) {
  const t = useT("preferences");
  const tabRefs = useRef<Partial<Record<T, HTMLButtonElement | null>>>({});

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % sections.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + sections.length) % sections.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = sections.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const next = sections[nextIndex]!;
    onSelect(next.id);
    tabRefs.current[next.id]?.focus();
  };

  return (
    <div role="tablist" aria-label={label} aria-orientation="horizontal" className="stg-subnav">
      {sections.map((section, index) => {
        const selected = section.id === active;
        const badge = badges?.[section.id];
        const Icon = section.icon;
        return (
          <button
            key={section.id}
            ref={(element) => {
              tabRefs.current[section.id] = element;
            }}
            id={settingsSectionTabId(section.id)}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={settingsSectionPanelId(section.id)}
            tabIndex={selected ? 0 : -1}
            onKeyDown={(event) => handleKeyDown(event, index)}
            onClick={() => onSelect(section.id)}
            className="stg-subtab"
          >
            <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t(section.label)}</span>
            {badge ? (
              <span className="stg-stamp" data-tone={badge.tone} data-mono="true">
                {badge.text}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
