import {
  Activity,
  Bell,
  Columns2,
  Command,
  Cpu,
  Network,
  PanelLeft,
  Settings,
  SquarePen,
} from "lucide-react";
import { memo } from "react";

import "../../styles/synaptic.css";
import { IS_MAC } from "../../state/cockpitHelpers.ts";
import { useCockpitStore, type SynapticLens } from "../../state/cockpitStore.ts";
import type { ShellPosture } from "../../state/neuralTape.ts";
import { SynapticOctopusMark } from "./SynapticOctopusMark.tsx";

export interface SynapticDockProps {
  readonly onStartDraft: () => void;
  readonly onToggleNav: () => void;
  readonly navOpen: boolean;
  /** Derived once by the shell so the dock crest and topbar ribbon re-tint in the same commit. */
  readonly posture?: ShellPosture | undefined;
}

const MOD_PREFIX = IS_MAC ? "⌘" : "Ctrl+";
const SIDEBAR_SHORTCUT = `${MOD_PREFIX}B`;
const PALETTE_SHORTCUT = `${MOD_PREFIX}K`;
const SETTINGS_SHORTCUT = `${MOD_PREFIX},`;

interface LensItem {
  readonly id: SynapticLens;
  readonly label: string;
  readonly shortcut: string;
  readonly tone?: "gold";
}

const LENS_ITEMS: ReadonlyArray<LensItem> = [
  { id: "constellation", label: "Constellation", shortcut: "Alt+Shift+1" },
  { id: "synapse", label: "Synapse", shortcut: "Alt+Shift+2" },
  { id: "council", label: "Council", shortcut: "Alt+Shift+3" },
  { id: "triage", label: "Triage", shortcut: "Alt+Shift+4", tone: "gold" },
  { id: "grid", label: "Neural Grid", shortcut: "Alt+Shift+5" },
];

function renderLensIcon(id: SynapticLens) {
  switch (id) {
    case "constellation":
      return <Network className="h-4 w-4" aria-hidden="true" />;
    case "synapse":
      return <Activity className="h-4 w-4" aria-hidden="true" />;
    case "council":
      return <Columns2 className="h-4 w-4" aria-hidden="true" />;
    case "triage":
      return <Bell className="h-4 w-4" aria-hidden="true" />;
    case "grid":
      return <Cpu className="h-4 w-4" aria-hidden="true" />;
  }
}

export const SynapticDock = memo(function SynapticDock({
  onStartDraft,
  onToggleNav,
  navOpen,
  posture = "nominal",
}: SynapticDockProps) {
  const activeLens = useCockpitStore((state) => state.activeLens);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const globalNeedsYouCount = useCockpitStore((state) => state.globalNeedsYouCount);
  const providers = useCockpitStore((state) => state.providers);
  const setActiveLens = useCockpitStore((state) => state.setActiveLens);
  const setCommandPaletteOpen = useCockpitStore((state) => state.setCommandPaletteOpen);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);

  const hasProviderWarning = providers.some(
    (provider) =>
      provider.enabled && (provider.status === "warning" || provider.status === "error"),
  );

  const handleOctopusClick = () => {
    if (activeLens === "constellation" && activeThreadId !== null) {
      setActiveLens("synapse");
      return;
    }
    setActiveLens("constellation");
  };

  return (
    <nav
      aria-label="Synaptic OS dock"
      data-slot="synaptic-dock"
      className="flex h-full w-12 shrink-0 flex-col items-center justify-between border-r border-[var(--hairline-subtle)] bg-[var(--surface-rail)] py-2 select-none"
    >
      <div className="flex flex-col items-center gap-2">
        <button
          type="button"
          onClick={handleOctopusClick}
          title="Hobotnica Constellation (Alt+Shift+1)"
          aria-label="Hobotnica Constellation"
          className="inline-flex size-9 cursor-pointer items-center justify-center rounded-[var(--radius-card)] transition-colors hover:bg-[var(--surface-rail-hover)]"
        >
          <SynapticOctopusMark className="h-7 w-7" posture={posture} />
        </button>

        <div className="h-px w-6 bg-[var(--hairline-subtle)]" aria-hidden="true" />

        <div className="flex flex-col items-center gap-1.5" role="list">
          {LENS_ITEMS.map((item) => {
            const active = activeLens === item.id;
            const showBadge = item.id === "triage" && globalNeedsYouCount > 0;
            return (
              <div key={item.id} role="listitem" className="relative">
                <button
                  type="button"
                  data-lens-button={item.id}
                  data-active={active ? "true" : "false"}
                  data-tone={item.tone}
                  aria-label={`${item.label} (${item.shortcut})`}
                  aria-current={active ? "page" : undefined}
                  title={`${item.label} (${item.shortcut})`}
                  onClick={() => setActiveLens(item.id)}
                  className="syn-dock-btn"
                >
                  {renderLensIcon(item.id)}
                </button>
                {showBadge ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -top-0.5 -right-0.5 inline-flex min-w-4 items-center justify-center rounded-full bg-[var(--status-needs-you)] px-1 font-mono text-[9px] leading-4 font-bold text-[var(--status-needs-you-foreground)] tabular-nums"
                  >
                    {globalNeedsYouCount > 99 ? "99+" : globalNeedsYouCount}
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex flex-col items-center gap-1.5">
        <button
          type="button"
          onClick={onToggleNav}
          data-active={navOpen ? "true" : "false"}
          aria-label={`Toggle thread sidebar (${SIDEBAR_SHORTCUT})`}
          title={`Toggle thread sidebar (${SIDEBAR_SHORTCUT})`}
          className="syn-dock-btn"
        >
          <PanelLeft className="h-4 w-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onStartDraft}
          aria-label="New mission"
          title="New mission"
          className="syn-dock-btn"
        >
          <SquarePen className="h-4 w-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          aria-label={`Command palette (${PALETTE_SHORTCUT})`}
          title={`Command palette (${PALETTE_SHORTCUT})`}
          className="syn-dock-btn"
        >
          <Command className="h-4 w-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => openSettingsModal(hasProviderWarning ? "providers" : "general")}
          aria-label={
            hasProviderWarning
              ? `Settings (${SETTINGS_SHORTCUT}), provider needs attention`
              : `Settings (${SETTINGS_SHORTCUT})`
          }
          title={
            hasProviderWarning
              ? `Settings (${SETTINGS_SHORTCUT}) · provider needs attention`
              : `Settings (${SETTINGS_SHORTCUT})`
          }
          className="syn-dock-btn relative"
        >
          <Settings className="h-4 w-4" aria-hidden="true" />
          {hasProviderWarning ? (
            <span
              data-provider-health-dot="warning"
              aria-hidden="true"
              className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[var(--status-needs-you)]"
            />
          ) : null}
        </button>
      </div>
    </nav>
  );
});
