import { AlertTriangle, CircleAlert, RefreshCw, X } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { findProviderForCanonicalKey } from "../state/cockpitHelpers.ts";
import { type SettingsModalTab, useCockpitStore } from "../state/cockpitStore.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { errorMessageOf } from "../state/valueHelpers.ts";
import { readViewportWidth } from "../state/workspaceLayout.ts";
import { ModalShell } from "./ModalShell.tsx";
import { GeneralTab } from "./settings/GeneralTab.tsx";
import { KeybindingsTab, NAV_TABS } from "./settings/KeybindingsTab.tsx";
import { ProvidersTab } from "./settings/ProvidersTab.tsx";
import {
  GENERAL_SECTIONS,
  type GeneralSectionId,
  PROVIDER_SECTIONS,
  type ProvidersSectionId,
  type SettingsSubnavBadge,
  SettingsSubnav,
  settingsTabMeta,
} from "./settings/settingsNav.tsx";
import { CANONICAL_SETTINGS_PROVIDERS, type SettingsTone } from "./settings/shared.tsx";
import { TeamsSettingsTab } from "./TeamsSettingsTab.tsx";
import "../styles/settings-console.css";

export interface SettingsModalProps {
  readonly open: boolean;
  readonly tab: SettingsModalTab;
  readonly onTabChange: (tab: SettingsModalTab) => void;
  readonly onClose: () => void;
}

const NARROW_SETTINGS_BREAKPOINT_PX = 640;

const FAILOVER_MODE_BADGES: Readonly<Record<string, SettingsSubnavBadge>> = {
  manual: { text: "Manual", tone: "muted" },
  "same-driver": { text: "Same driver", tone: "info" },
  "cross-provider": { text: "Cross-provider", tone: "info" },
};

function readinessTone(ready: number, total: number): SettingsTone {
  if (total === 0 || ready === 0) return "warn";
  return ready === total ? "ready" : "info";
}

export function SettingsModal({ open, tab, onTabChange, onClose }: SettingsModalProps) {
  const providers = useCockpitStore((state) => state.providers);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const settingsDirty = useCockpitStore((state) => state.settingsDirty);
  const discardPrompt = useCockpitStore((state) => state.settingsDiscardPrompt);
  const setSettingsDirty = useCockpitStore((state) => state.setSettingsDirty);
  const setSettingsDiscardPrompt = useCockpitStore((state) => state.setSettingsDiscardPrompt);
  const rosterCount = useCockpitStore((state) => state.settings?.teamRosters?.length ?? 0);
  const failoverMode = useCockpitStore((state) => state.settings?.quotaFailoverMode ?? null);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);

  const [refreshingAll, setRefreshingAll] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isNarrow, setIsNarrow] = useState(
    () => readViewportWidth() < NARROW_SETTINGS_BREAKPOINT_PX,
  );
  const [generalSection, setGeneralSection] = useState<GeneralSectionId>(() =>
    tab === "bridge" ? "integrations" : "interface",
  );
  const [providersSection, setProvidersSection] = useState<ProvidersSectionId>("connections");

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Partial<Record<SettingsModalTab, HTMLButtonElement | null>>>({});
  const keepEditingRef = useRef<HTMLButtonElement | null>(null);
  const discardPromptOpen = discardPrompt !== null;

  useRestoreFocus(open, dialogRef);

  const requestClose = useCallback(() => {
    const state = useCockpitStore.getState();
    if (state.settingsDirty || state.settingsProjectRemoval !== null) state.closeSettingsModal();
    else onClose();
  }, [onClose]);

  const requestTab = (next: SettingsModalTab) => {
    setActionError(null);
    if (settingsDirty && next !== tab) {
      setSettingsDiscardPrompt(next);
      return false;
    }
    onTabChange(next);
    return true;
  };

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- moves DOM focus to the safe choice when the discard prompt appears
  useEffect(() => {
    if (discardPromptOpen) keepEditingRef.current?.focus();
  }, [discardPromptOpen]);

  const handleDiscard = () => {
    const target = discardPrompt;
    setSettingsDirty(false);
    if (target === "close" || target === null) onClose();
    else onTabChange(target);
  };

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- syncs tablist aria-orientation with responsive horizontal/vertical layout on viewport resize
  useEffect(() => {
    if (!open) return;
    const handleResize = () => {
      setIsNarrow(readViewportWidth() < NARROW_SETTINGS_BREAKPOINT_PX);
    };
    handleResize();
    globalThis.window?.addEventListener("resize", handleResize);
    return () => {
      globalThis.window?.removeEventListener("resize", handleResize);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        event.preventDefault();
        event.stopPropagation();
        requestClose();
        return;
      }
      handleModalFocusTrap(event, dialogRef.current);
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open, requestClose]);

  const providerCounts = useMemo(() => {
    const canonicalProviders = CANONICAL_SETTINGS_PROVIDERS.map((spec) =>
      findProviderForCanonicalKey(providers, spec.key),
    );
    const matchedIds = new Set(
      canonicalProviders
        .map((provider) => provider?.instanceId)
        .filter((id): id is string => typeof id === "string"),
    );
    const extraProviders = providers.filter((provider) => !matchedIds.has(provider.instanceId));
    const total = CANONICAL_SETTINGS_PROVIDERS.length + extraProviders.length;
    const ready = [...canonicalProviders, ...extraProviders].filter(
      (provider) => provider !== null && provider.enabled && provider.status === "ready",
    ).length;
    return { ready, total };
  }, [providers]);

  const projectCount = useMemo(
    () => Object.values(projectsById).filter((project) => project.archivedAt == null).length,
    [projectsById],
  );

  const handleRefreshAll = async () => {
    if (refreshingAll) return;
    setRefreshingAll(true);
    setActionError(null);
    try {
      await refreshProviders({ fresh: true, refreshModels: true });
    } catch (error) {
      setActionError(errorMessageOf(error));
    } finally {
      setRefreshingAll(false);
    }
  };

  if (!open) return null;

  const activeTab = tab === "bridge" ? "general" : tab;
  const activeNav = NAV_TABS.find((item) => item.id === activeTab) ?? NAV_TABS[0]!;
  const activeMeta = settingsTabMeta(activeNav.id);
  // The legacy "bridge" deep link always lands on Integrations until another section is picked.
  const activeGeneralSection = tab === "bridge" ? "integrations" : generalSection;
  const readyTone = readinessTone(providerCounts.ready, providerCounts.total);

  const selectGeneralSection = (next: GeneralSectionId) => {
    setGeneralSection(next);
    if (tab === "bridge") onTabChange("general");
  };

  const activeSection =
    activeNav.id === "general"
      ? GENERAL_SECTIONS.find((section) => section.id === activeGeneralSection)
      : activeNav.id === "providers"
        ? PROVIDER_SECTIONS.find((section) => section.id === providersSection)
        : undefined;
  const HeaderIcon = activeSection?.icon ?? activeMeta?.icon ?? null;

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = (index + 1) % NAV_TABS.length;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = (index - 1 + NAV_TABS.length) % NAV_TABS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = NAV_TABS.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = NAV_TABS[nextIndex]!;
    if (requestTab(nextTab.id)) tabButtonRefs.current[nextTab.id]?.focus();
  };

  const renderTabBadge = (id: SettingsModalTab, selected: boolean) => {
    if (selected && settingsDirty) {
      return (
        <span className="stg-tab-badge" data-tone="warn">
          <span className="stg-dot" aria-hidden="true" />
          <span className="sr-only">Unsaved edits</span>
        </span>
      );
    }
    if (id === "providers") {
      return (
        <span
          className="stg-stamp"
          data-tone={readyTone}
          data-mono="true"
          data-provider-readiness="true"
        >
          {providerCounts.ready}/{providerCounts.total}
          <span className="sr-only"> ready</span>
        </span>
      );
    }
    if (id === "teams" && rosterCount > 0) {
      return (
        <span className="stg-stamp" data-tone="muted" data-mono="true">
          {rosterCount}
          <span className="sr-only"> {rosterCount === 1 ? "roster" : "rosters"}</span>
        </span>
      );
    }
    return null;
  };

  return (
    <ModalShell
      label="Settings"
      dialogRef={dialogRef}
      onDismiss={requestClose}
      focusable
      className="stg-console"
    >
      <nav
        aria-label="Settings sections"
        className="stg-rail max-sm:overflow-x-auto max-sm:overflow-y-hidden"
      >
        <div className="stg-rail-brand">
          <span className="stg-kicker">
            Hobotnica<span className="stg-kicker-sep">{"//"}</span>Console
          </span>
          <span className="stg-rail-title">Settings</span>
        </div>
        <div
          role="tablist"
          aria-label="Settings tabs"
          aria-orientation={isNarrow ? "horizontal" : "vertical"}
          className="stg-tablist"
        >
          {NAV_TABS.map((item, index) => {
            const selected = activeTab === item.id;
            const meta = settingsTabMeta(item.id);
            const Icon = meta?.icon ?? null;
            return (
              <button
                key={item.id}
                ref={(el) => {
                  tabButtonRefs.current[item.id] = el;
                }}
                id={`settings-tab-${item.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`settings-tabpanel-${item.id}`}
                tabIndex={selected ? 0 : -1}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                onClick={() => requestTab(item.id)}
                className="stg-tab"
              >
                <span className="stg-socket" aria-hidden="true">
                  {Icon ? <Icon className="h-4 w-4" /> : item.icon}
                </span>
                <span className="stg-tab-text">
                  <span className="stg-tab-label">{item.label}</span>
                  {meta ? (
                    <span className="stg-tab-blurb" aria-hidden="true">
                      {meta.blurb}
                    </span>
                  ) : null}
                </span>
                {renderTabBadge(item.id, selected)}
              </button>
            );
          })}
        </div>
        <div className="stg-rail-foot" aria-hidden="true">
          <kbd className="cockpit-kbd">↑</kbd>
          <kbd className="cockpit-kbd">↓</kbd>
          <span>switch</span>
          <kbd className="cockpit-kbd">Esc</kbd>
          <span>close</span>
        </div>
      </nav>

      <div className="stg-main">
        <header className="stg-head">
          {HeaderIcon ? (
            <span className="stg-head-icon" aria-hidden="true">
              <HeaderIcon className="h-5 w-5" />
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            <p className="stg-kicker m-0">{activeSection ? activeNav.label : "Settings"}</p>
            <h2 className="stg-head-title truncate">{activeSection?.label ?? activeNav.label}</h2>
            <p className="stg-head-desc">
              {activeSection?.description ?? activeMeta?.description ?? null}
            </p>
          </div>
          <div className="stg-head-actions">
            {activeTab === "providers" ? (
              <button
                type="button"
                disabled={refreshingAll}
                onClick={() => void handleRefreshAll()}
                className="stg-btn"
                data-variant="ghost"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                {refreshingAll ? "Refreshing..." : "Refresh All"}
              </button>
            ) : null}
            <button
              type="button"
              onClick={requestClose}
              aria-label="Close settings"
              className="stg-btn"
              data-variant="ghost"
              data-size="icon"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </header>

        {activeTab === "general" ? (
          <SettingsSubnav
            label="General sections"
            sections={GENERAL_SECTIONS}
            active={activeGeneralSection}
            badges={
              projectCount > 0
                ? { projects: { text: String(projectCount), tone: "muted" } }
                : undefined
            }
            onSelect={selectGeneralSection}
          />
        ) : null}
        {activeTab === "providers" ? (
          <SettingsSubnav
            label="Providers & Auth sections"
            sections={PROVIDER_SECTIONS}
            active={providersSection}
            badges={{
              connections: {
                text: `${providerCounts.ready}/${providerCounts.total}`,
                tone: readyTone,
              },
              ...(failoverMode !== null && FAILOVER_MODE_BADGES[failoverMode]
                ? { limits: FAILOVER_MODE_BADGES[failoverMode] }
                : {}),
            }}
            onSelect={setProvidersSection}
          />
        ) : null}
        <div className="stg-headrule" aria-hidden="true" />

        {discardPrompt !== null ? (
          <div
            role="alertdialog"
            aria-label="Discard unsaved edits"
            className="stg-banner"
            data-tone="warn"
          >
            <span className="stg-banner-text">
              <AlertTriangle className="h-4 w-4" aria-hidden="true" />
              <span>Discard unsaved edits?</span>
            </span>
            <span className="flex items-center gap-1.5">
              <button
                ref={keepEditingRef}
                type="button"
                onClick={() => setSettingsDiscardPrompt(null)}
                className="stg-btn"
                data-size="sm"
              >
                Keep editing
              </button>
              <button
                type="button"
                onClick={handleDiscard}
                className="stg-btn"
                data-variant="danger"
                data-size="sm"
              >
                Discard
              </button>
            </span>
          </div>
        ) : null}

        {actionError ? (
          <div role="alert" className="stg-banner" data-tone="fail">
            <span className="stg-banner-text">
              <CircleAlert className="h-4 w-4" aria-hidden="true" />
              <span className="break-words">{actionError}</span>
            </span>
          </div>
        ) : null}

        <div
          id={`settings-tabpanel-${activeNav.id}`}
          role="tabpanel"
          aria-labelledby={`settings-tab-${activeNav.id}`}
          className="scrollbar-gutter-both min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
        >
          <div className="stg-body">
            {activeTab === "providers" ? (
              <ProvidersTab
                refreshingAll={refreshingAll}
                activeSection={providersSection}
                onActionError={setActionError}
              />
            ) : null}
            {activeTab === "general" ? (
              <GeneralTab activeSection={activeGeneralSection} onActionError={setActionError} />
            ) : null}
            {activeTab === "teams" ? <TeamsSettingsTab onActionError={setActionError} /> : null}
            {activeTab === "keybindings" ? <KeybindingsTab /> : null}
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
