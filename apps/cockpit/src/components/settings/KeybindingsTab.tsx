import { Keyboard, Server, SlidersHorizontal, Users } from "lucide-react";
import type { ReactNode } from "react";
import { useT } from "../../i18n/index.ts";
import type { SettingsModalTab } from "../../state/cockpitStore.ts";

interface NavTabItem {
  readonly id: SettingsModalTab;
  readonly label: string;
  readonly icon: ReactNode;
}

export const NAV_TABS: ReadonlyArray<NavTabItem> = [
  { id: "providers", label: "Providers & Auth", icon: <Server className="h-3.5 w-3.5 shrink-0" /> },
  {
    id: "general",
    label: "General",
    icon: <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />,
  },
  { id: "teams", label: "Teams & Rosters", icon: <Users className="h-3.5 w-3.5 shrink-0" /> },
  { id: "keybindings", label: "Keybindings", icon: <Keyboard className="h-3.5 w-3.5 shrink-0" /> },
];

interface KeybindingReferenceRow {
  readonly shortcut: string;
  readonly description: string;
}

export const KEYBINDING_REFERENCE_ROWS: ReadonlyArray<KeybindingReferenceRow> = [
  { shortcut: "Ctrl+K", description: "Open Command Palette" },
  { shortcut: "Ctrl+,", description: "Open Settings" },
  { shortcut: "Ctrl+B", description: "Show or hide Threads" },
  { shortcut: "Alt+M", description: "Open Model Picker" },
  { shortcut: "Ctrl+1-9", description: "Select numbered visible model in Model Picker" },
  { shortcut: "Alt+1", description: "Focus or toggle Navigation Rail" },
  { shortcut: "Alt+2", description: "Focus the selected chat’s composer" },
  { shortcut: "Alt+3", description: "Toggle Fleet for the selected chat" },
  { shortcut: "Alt+4", description: "Focus or toggle Live Child Inspector" },
  {
    shortcut: "Alt+Shift+1-5",
    description: "Switch Synaptic OS lens (Constellation, Synapse, Council, Triage, Neural Grid)",
  },
  { shortcut: "Alt+Q", description: "Open Constellation" },
  { shortcut: "Alt+W", description: "Return to the conversation workspace" },
  { shortcut: "Alt+E", description: "Open Neural Grid" },
  { shortcut: "Alt+A", description: "Open Triage" },
  { shortcut: "Alt+Y", description: "Approve the highlighted inline request in the palette" },
  { shortcut: "Alt+D", description: "Deny the highlighted inline request in the palette" },
  { shortcut: "Alt+T", description: "Toggle task list / run bar" },
  { shortcut: "Alt+]", description: "Toggle Half-tile Split" },
  { shortcut: "Alt+C", description: "Open Council or compare the selected seats" },
  { shortcut: "Alt+P", description: "Pin active subagent to Compare" },
  { shortcut: "Alt+U", description: "Jump to oldest Needs You item" },
  { shortcut: "Alt+I", description: "Open Attention Inbox" },
  { shortcut: "Alt+R", description: "Return to Interrupted Work" },
  { shortcut: "Enter", description: "Send message (or Queue while active)" },
  {
    shortcut: "Ctrl+Enter",
    description: "Steer, Interrupt & restart, or Queue as shown (Send when idle)",
  },
  {
    shortcut: "Shift+Enter",
    description: "Open a palette thread beside this one, or insert a newline in the composer",
  },
  { shortcut: "Esc", description: "Close active modal, popover, or panel" },
];

export function KeybindingsTab() {
  const t = useT("preferences");
  return (
    <div className="space-y-4 text-xs">
      <p className="text-2xs text-[var(--ink-secondary)]">
        {t(
          "Letter shortcuts follow your keyboard layout (AZERTY-safe). Number shortcuts use the number row keys on any layout.",
        )}
      </p>

      <div className="overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] shadow-[var(--edge-light)]">
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] text-2xs uppercase tracking-wide text-[var(--ink-muted)]">
              <th className="px-3 py-2 font-semibold">{t("Shortcut")}</th>
              <th className="px-3 py-2 font-semibold">{t("Action")}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--hairline-subtle)]">
            {KEYBINDING_REFERENCE_ROWS.map((row) => (
              <tr key={row.shortcut}>
                <td className="w-[132px] px-3 py-2 align-middle">
                  <kbd className="cockpit-kbd">{row.shortcut}</kbd>
                </td>
                <td className="px-3 py-2 text-[var(--ink-secondary)]">{t(row.description)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
