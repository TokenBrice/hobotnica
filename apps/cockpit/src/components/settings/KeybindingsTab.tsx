import { SHORTCUT } from "../../state/workspaceShortcuts.ts";
import { Keyboard, Mic, Server, SlidersHorizontal, Users } from "lucide-react";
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
  { id: "voice", label: "Voice", icon: <Mic className="h-3.5 w-3.5 shrink-0" /> },
  { id: "keybindings", label: "Keybindings", icon: <Keyboard className="h-3.5 w-3.5 shrink-0" /> },
];

interface KeybindingReferenceRow {
  readonly shortcut: string;
  readonly description: string;
}

export const KEYBINDING_REFERENCE_ROWS: ReadonlyArray<KeybindingReferenceRow> = [
  { shortcut: SHORTCUT.constellation, description: "Open Constellation" },
  { shortcut: SHORTCUT.synapse, description: "Return to the conversation workspace" },
  { shortcut: SHORTCUT.council, description: "Open Council or compare the selected seats" },
  { shortcut: SHORTCUT.triage, description: "Open Triage" },
  { shortcut: SHORTCUT.grid, description: "Open Neural Grid" },
  { shortcut: SHORTCUT.threads, description: "Show or hide Threads" },
  { shortcut: SHORTCUT.palette, description: "Open Command Palette" },
  { shortcut: SHORTCUT.settings, description: "Open Settings" },
  {
    shortcut: SHORTCUT.search,
    description: "Find in active conversation (press again for Threads search)",
  },
  { shortcut: SHORTCUT.composer, description: "Focus the selected chat’s composer" },
  { shortcut: SHORTCUT.fleet, description: "Toggle Fleet for the selected chat" },
  { shortcut: SHORTCUT.inspector, description: "Focus or toggle Live Child Inspector" },
  { shortcut: SHORTCUT.model, description: "Open Model Picker" },
  { shortcut: "Ctrl+1-9", description: "Select numbered visible model in Model Picker" },
  { shortcut: SHORTCUT.plan, description: "Toggle task list / run bar" },
  { shortcut: SHORTCUT.focus, description: "Toggle Focus for the selected chat" },
  { shortcut: SHORTCUT.halfTile, description: "Toggle Half-tile Split" },
  { shortcut: SHORTCUT.pin, description: "Pin active subagent to Compare" },
  { shortcut: SHORTCUT.oldest, description: "Jump to oldest Needs You item" },
  { shortcut: SHORTCUT.inbox, description: "Open Attention Inbox" },
  { shortcut: SHORTCUT.back, description: "Return to Interrupted Work" },
  {
    shortcut: SHORTCUT.approve,
    description: "Approve the highlighted inline request in the palette",
  },
  { shortcut: SHORTCUT.deny, description: "Deny the highlighted inline request in the palette" },
  { shortcut: SHORTCUT.prevPane, description: "Switch to previous open pane" },
  { shortcut: SHORTCUT.nextPane, description: "Switch to next open pane" },
  { shortcut: "Alt+Up/Down", description: "Step between prompts in the active timeline" },
  { shortcut: "Enter", description: "Send message (or Queue while active)" },
  {
    shortcut: "Ctrl+Enter",
    description:
      "Steer, Interrupt & restart, or Queue as shown (Send when idle). With an empty draft, send the first queued message if available.",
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
