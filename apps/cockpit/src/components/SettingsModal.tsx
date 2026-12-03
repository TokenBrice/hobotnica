import { RefreshCw, X } from "lucide-react";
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
import { CANONICAL_SETTINGS_PROVIDERS } from "./settings/shared.tsx";
import { TeamsSettingsTab } from "./TeamsSettingsTab.tsx";

export { KEYBINDING_REFERENCE_ROWS, NAV_TABS } from "./settings/KeybindingsTab.tsx";
export interface SettingsModalProps {
  readonly open: boolean;
  readonly tab: SettingsModalTab;
  readonly onTabChange: (tab: SettingsModalTab) => void;
  readonly onClose: () => void;
}

const NARROW_SETTINGS_BREAKPOINT_PX = 640;

export function SettingsModal({ open, tab, onTabChange, onClose }: SettingsModalProps) {
  const providers = useCockpitStore((state) => state.providers);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const settingsDirty = useCockpitStore((state) => state.settingsDirty);
  const discardPrompt = useCockpitStore((state) => state.settingsDiscardPrompt);
  const setSettingsDirty = useCockpitStore((state) => state.setSettingsDirty);
  const setSettingsDiscardPrompt = useCockpitStore((state) => state.setSettingsDiscardPrompt);

  const [refreshingAll, setRefreshingAll] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isNarrow, setIsNarrow] = useState(
    () => readViewportWidth() < NARROW_SETTINGS_BREAKPOINT_PX,
  );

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

  return (
    <ModalShell
      label="Settings"
      dialogRef={dialogRef}
      onDismiss={requestClose}
      focusable
      className="flex h-[min(640px,calc(100vh-48px))] w-[780px] max-w-[calc(100vw-32px)] overflow-hidden max-sm:flex-col"
    >
      <nav
        aria-label="Settings sections"
        className="flex w-[188px] shrink-0 flex-col gap-1 border-r border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-2.5 max-sm:w-full max-sm:flex-row max-sm:overflow-x-auto max-sm:overflow-y-hidden max-sm:border-r-0 max-sm:border-b"
      >
        <div className="px-2.5 py-1.5 text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)] max-sm:hidden">
          Settings
        </div>
        <div
          role="tablist"
          aria-label="Settings tabs"
          aria-orientation={isNarrow ? "horizontal" : "vertical"}
          className="flex flex-col gap-0.5 max-sm:flex-row"
        >
          {NAV_TABS.map((item, index) => {
            const selected = activeTab === item.id;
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
                className={`flex cursor-pointer items-center gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left text-xs font-medium whitespace-nowrap transition-colors ${
                  selected
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-canvas)]">
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-popover)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {activeTab === "providers" ? (
              <h2 className="tabular-nums truncate text-sm font-semibold text-[var(--ink-primary)]">
                Providers · {providerCounts.ready}/{providerCounts.total} ready
              </h2>
            ) : (
              <h2 className="truncate text-sm font-semibold text-[var(--ink-primary)]">
                {activeNav.label}
              </h2>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {activeTab === "providers" ? (
              <button
                type="button"
                disabled={refreshingAll}
                onClick={() => void handleRefreshAll()}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-transparent px-2.5 py-1 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className="h-3 w-3" />
                {refreshingAll ? "Refreshing..." : "Refresh All"}
              </button>
            ) : null}

            <button
              type="button"
              onClick={requestClose}
              aria-label="Close settings"
              className="cursor-pointer rounded-[var(--radius-control)] border border-transparent p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        {discardPrompt !== null ? (
          <div
            role="alertdialog"
            aria-label="Discard unsaved roster edits"
            className="mx-4 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--status-needs-you)]/40 bg-[var(--status-needs-you-surface)] px-3 py-1.5 text-2xs text-[var(--ink-primary)]"
          >
            <span>Discard unsaved roster edits?</span>
            <span className="flex items-center gap-1.5">
              <button
                ref={keepEditingRef}
                type="button"
                onClick={() => setSettingsDiscardPrompt(null)}
                className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                Keep editing
              </button>
              <button
                type="button"
                onClick={handleDiscard}
                className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 font-medium text-[var(--status-failed)] hover:bg-[var(--surface-hover)]"
              >
                Discard
              </button>
            </span>
          </div>
        ) : null}

        {actionError ? (
          <div
            role="alert"
            className="mx-4 mt-3 rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-1.5 text-2xs text-[var(--status-failed)]"
          >
            {actionError}
          </div>
        ) : null}

        <div
          id={`settings-tabpanel-${activeNav.id}`}
          role="tabpanel"
          aria-labelledby={`settings-tab-${activeNav.id}`}
          className="scrollbar-gutter-both min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-4"
        >
          {activeTab === "providers" ? (
            <ProvidersTab
              open={open}
              active
              refreshingAll={refreshingAll}
              onActionError={setActionError}
            />
          ) : null}
          {activeTab === "general" ? (
            <GeneralTab onActionError={setActionError} focusIntegrations={tab === "bridge"} />
          ) : null}
          {activeTab === "teams" ? <TeamsSettingsTab onActionError={setActionError} /> : null}
          {activeTab === "keybindings" ? <KeybindingsTab /> : null}
        </div>
      </div>
    </ModalShell>
  );
}
