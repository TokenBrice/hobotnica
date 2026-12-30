import { isVoiceShortcutRecorderActive } from "../state/voiceBridge.ts";
import { AlertTriangle, CircleAlert, RefreshCw, X } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useT } from "../i18n/index.ts";
import { isUnclaimedEscape } from "../state/escapeLayers.ts";
import { findProviderForCanonicalKey } from "../state/providerOptions.ts";
import { type SettingsModalTab, useCockpitStore } from "../state/cockpitStore.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { errorMessageOf } from "../state/valueHelpers.ts";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { ModalShell } from "./ModalShell.tsx";
import {
  clearProviderSettingsTarget,
  consumeProviderSettingsTarget,
  getActiveProviderSettingsTarget,
  getGridSettingsOpener,
  type ProviderSettingsTarget,
  subscribeProviderSettingsTarget,
} from "./providerSettingsTarget.ts";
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
import {
  SettingsDrafts,
  CANONICAL_SETTINGS_PROVIDERS,
  type SettingsTone,
} from "./settings/shared.tsx";
import { TeamsSettingsTab } from "./TeamsSettingsTab.tsx";
import "../styles/kbd.css";
import "../styles/settings-console.css";

const VoiceSettingsTab = retryableLazy(() =>
  import("./settings/VoiceSettingsTab.tsx").then((mod) => ({ default: mod.VoiceSettingsTab })),
);

export interface SettingsModalProps {
  readonly open: boolean;
  readonly tab: SettingsModalTab;
  readonly onTabChange: (tab: SettingsModalTab) => void;
  readonly onClose: () => void;
}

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
  const t = useT("preferences");
  const providers = useCockpitStore((state) => state.providers);
  const instances = useCockpitStore((state) => state.settings?.providerInstances);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const settingsDirty = useCockpitStore((state) => state.settingsDirty);
  const discardPrompt = useCockpitStore((state) => state.settingsDiscardPrompt);
  const projectRemovalPending = useCockpitStore(
    (state) => state.settingsProjectRemoval?.pending === true,
  );
  const setSettingsDirty = useCockpitStore((state) => state.setSettingsDirty);
  const setSettingsDiscardPrompt = useCockpitStore((state) => state.setSettingsDiscardPrompt);
  const rosterCount = useCockpitStore((state) => state.settings?.teamRosters?.length ?? 0);
  const failoverMode = useCockpitStore((state) => state.settings?.quotaFailoverMode ?? null);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);

  const [drafts] = useState(() => new Set<symbol>());
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [generalSection, setGeneralSection] = useState<GeneralSectionId>(() =>
    tab === "bridge" ? "integrations" : "interface",
  );
  const [manualProvidersSection, setManualProvidersSection] = useState<{
    readonly section: ProvidersSectionId;
    readonly forRequestId: number | null;
  } | null>(null);
  const externalProviderTarget = useSyncExternalStore(
    subscribeProviderSettingsTarget,
    getActiveProviderSettingsTarget,
  );
  const providerTarget = open && tab === "providers" ? externalProviderTarget : null;
  const targetRequestId = providerTarget?.requestId ?? null;
  const providersSection: ProvidersSectionId =
    manualProvidersSection !== null && manualProvidersSection.forRequestId === targetRequestId
      ? manualProvidersSection.section
      : (providerTarget?.section ?? "connections");

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(open);
  const handledTargetRef = useRef<number | null>(null);
  const focusProviderTargetRef = useRef<((target: ProviderSettingsTarget) => void) | null>(null);
  const tabButtonRefs = useRef<Partial<Record<SettingsModalTab, HTMLButtonElement | null>>>({});
  const keepEditingRef = useRef<HTMLButtonElement | null>(null);
  const discardPromptOpen = discardPrompt !== null;

  useRestoreFocus(open, dialogRef, getGridSettingsOpener);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- focuses the targeted provider element after useRestoreFocus captures the trigger and clears ephemeral intent on close or tab leave
  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        handledTargetRef.current = null;
        clearProviderSettingsTarget();
      }
      return;
    }
    wasOpenRef.current = true;
    if (tab !== "providers") {
      handledTargetRef.current = null;
      clearProviderSettingsTarget();
      return;
    }
    if (providerTarget !== null && handledTargetRef.current !== providerTarget.requestId) {
      handledTargetRef.current = providerTarget.requestId;
      consumeProviderSettingsTarget();
      focusProviderTargetRef.current?.(providerTarget);
    }
    return () => {
      // Allow StrictMode remounts to re-apply target focus after useRestoreFocus focuses the shell.
      handledTargetRef.current = null;
    };
  }, [open, providerTarget, tab]);

  const requestClose = useCallback(() => {
    const state = useCockpitStore.getState();
    if (state.settingsDirty || state.settingsProjectRemoval !== null) {
      state.closeSettingsModal();
    } else {
      setManualProvidersSection(null);
      onClose();
    }
  }, [onClose]);

  const requestTab = (next: SettingsModalTab) => {
    const state = useCockpitStore.getState();
    if (state.settingsProjectRemoval?.pending === true) return false;
    setActionError(null);
    if (next !== tab && state.settingsProjectRemoval !== null) {
      state.setSettingsProjectRemoval(null);
    }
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
    const state = useCockpitStore.getState();
    if (state.settingsProjectRemoval?.pending === true) return;
    const target = discardPrompt;
    if (state.settingsProjectRemoval !== null) {
      state.setSettingsProjectRemoval(null);
    }
    setSettingsDirty(false);
    if (target === "close" || target === null) {
      setManualProvidersSection(null);
      onClose();
    } else {
      onTabChange(target);
    }
  };

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isVoiceShortcutRecorderActive()) return;
      if (isUnclaimedEscape(event)) {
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
      findProviderForCanonicalKey(providers, spec.key, instances),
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
  }, [providers, instances]);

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
  const failoverBadge = failoverMode === null ? undefined : FAILOVER_MODE_BADGES[failoverMode];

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
    if (useCockpitStore.getState().settingsProjectRemoval?.pending === true) return;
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
          <span className="sr-only">{t("Unsaved edits")}</span>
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
          <span className="sr-only"> {t("ready")}</span>
        </span>
      );
    }
    if (id === "teams" && rosterCount > 0) {
      return (
        <span className="stg-stamp" data-tone="muted" data-mono="true">
          {rosterCount}
          <span className="sr-only">
            {" "}
            {t(rosterCount === 1 ? "roster" : "rosters", { count: rosterCount })}
          </span>
        </span>
      );
    }
    return null;
  };

  return (
    <ModalShell
      label={t("Settings")}
      dialogRef={dialogRef}
      onDismiss={requestClose}
      focusable
      className="stg-console"
    >
      <nav aria-label={t("Settings sections")} className="stg-rail">
        <div className="stg-rail-brand">
          <span className="stg-kicker">
            Hobotnica<span className="stg-kicker-sep">{"//"}</span>
            {t("Console")}
          </span>
          <span className="stg-rail-title">{t("Settings")}</span>
        </div>
        <div
          role="tablist"
          aria-label={t("Settings tabs")}
          aria-orientation="vertical"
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
                disabled={projectRemovalPending && !selected}
                aria-selected={selected}
                aria-controls={selected ? `settings-tabpanel-${item.id}` : undefined}
                tabIndex={selected ? 0 : -1}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                onClick={() => requestTab(item.id)}
                className="stg-tab"
              >
                <span className="stg-socket" aria-hidden="true">
                  {Icon ? <Icon className="h-4 w-4" /> : item.icon}
                </span>
                <span className="stg-tab-text">
                  <span className="stg-tab-label">{t(item.label)}</span>
                  {meta ? (
                    <span className="stg-tab-blurb" aria-hidden="true">
                      {t(meta.blurb)}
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
          <span>{t("switch")}</span>
          <kbd className="cockpit-kbd">Esc</kbd>
          <span>{t("close")}</span>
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
            <p className="stg-kicker m-0">{t(activeSection ? activeNav.label : "Settings")}</p>
            <h2 className="stg-head-title truncate">
              {t(activeSection?.label ?? activeNav.label)}
            </h2>
            <p className="stg-head-desc">
              {activeSection
                ? t(activeSection.description)
                : activeMeta
                  ? t(activeMeta.description)
                  : null}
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
                {refreshingAll ? t("Refreshing...") : t("Refresh All")}
              </button>
            ) : null}
            <button
              type="button"
              onClick={requestClose}
              aria-label={t("Close settings")}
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
            label={t("General sections")}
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
            label={t("Providers & Auth sections")}
            sections={PROVIDER_SECTIONS}
            active={providersSection}
            badges={{
              connections: {
                text: `${providerCounts.ready}/${providerCounts.total}`,
                tone: readyTone,
              },
              ...(failoverBadge
                ? { limits: { ...failoverBadge, text: t(failoverBadge.text) } }
                : {}),
            }}
            onSelect={(next) => {
              clearProviderSettingsTarget();
              setManualProvidersSection({ section: next, forRequestId: null });
            }}
          />
        ) : null}
        <div className="stg-headrule" aria-hidden="true" />

        {discardPrompt !== null ? (
          <div
            role="alertdialog"
            aria-label={t("Discard unsaved edits")}
            className="stg-banner"
            data-tone="warn"
          >
            <span className="stg-banner-text">
              <AlertTriangle className="h-4 w-4" aria-hidden="true" />
              <span>{t("Discard unsaved edits?")}</span>
            </span>
            <span className="flex items-center gap-1.5">
              <button
                ref={keepEditingRef}
                type="button"
                onClick={() => setSettingsDiscardPrompt(null)}
                className="stg-btn"
                data-size="sm"
              >
                {t("Keep editing")}
              </button>
              <button
                type="button"
                onClick={handleDiscard}
                className="stg-btn"
                data-variant="danger"
                data-size="sm"
              >
                {t("Discard")}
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
          <SettingsDrafts.Provider value={drafts}>
            <div className="stg-body">
              {activeTab === "providers" ? (
                <ProvidersTab
                  refreshingAll={refreshingAll}
                  activeSection={providersSection}
                  target={providerTarget}
                  focusTargetRef={focusProviderTargetRef}
                  onActionError={setActionError}
                />
              ) : null}
              {activeTab === "general" ? (
                <GeneralTab activeSection={activeGeneralSection} onActionError={setActionError} />
              ) : null}
              {activeTab === "teams" ? <TeamsSettingsTab onActionError={setActionError} /> : null}
              {activeTab === "voice" ? (
                <PanelErrorBoundary inline panelName={t("Voice")}>
                  <Suspense fallback={<span role="status">{t("Loading...")}</span>}>
                    <VoiceSettingsTab onActionError={setActionError} />
                  </Suspense>
                </PanelErrorBoundary>
              ) : null}
              {activeTab === "keybindings" ? <KeybindingsTab /> : null}
            </div>
          </SettingsDrafts.Provider>
        </div>
      </div>
    </ModalShell>
  );
}
