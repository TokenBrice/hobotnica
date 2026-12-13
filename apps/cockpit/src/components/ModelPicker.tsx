import type {
  WireModelSelection,
  WireProviderInteractionMode,
  WireProviderStatus,
} from "@hobotnica/contracts/cockpitWireTypes";
import { ChevronDown } from "lucide-react";
import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useLanguage, useT } from "../i18n/index.ts";
import { getAvailableModelsForProvider } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { localizeModelName, localizeOptionLabel } from "../state/modelDisplay.ts";
import {
  DEFAULT_INTERACTION_MODE,
  formatModelEffortLabel,
  resolveProviderIdentityKey,
} from "../state/providerOptions.ts";
import { modelPickerDigit } from "./modelPickerLayout.ts";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";

let popoverModulePromise: Promise<typeof import("./ModelPickerPopover.tsx")> | null = null;

function loadModelPickerPopover() {
  popoverModulePromise ??= import("./ModelPickerPopover.tsx").catch((err) => {
    popoverModulePromise = null;
    throw err;
  });
  return popoverModulePromise;
}

function prefetchModelPickerPopover() {
  void loadModelPickerPopover().catch(() => undefined);
}

const LazyModelPickerPopover = retryableLazy(() =>
  loadModelPickerPopover().then((mod) => ({ default: mod.ModelPickerPopover })),
);

export interface PaneDestination {
  /** 1-3 when the conversation occupies a numbered split pane; omitted for a single chat. */
  readonly slot?: 1 | 2 | 3 | undefined;
  readonly project: string;
  readonly title: string;
  readonly branch?: string | null | undefined;
}

/** Explicit pane destination provided by ChatPane; stays null for standalone pickers. */
export const PaneDestinationContext = createContext<PaneDestination | null>(null);

export interface ModelPickerProps {
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly modelSelection: WireModelSelection | null;
  readonly interactionMode?: WireProviderInteractionMode | undefined;
  readonly cwd?: string | null | undefined;
  readonly align?: "left" | "right" | undefined;
  readonly placement?: "top" | "bottom" | undefined;
  readonly openTriggerNonce?: number | undefined;
  readonly destination?: PaneDestination | undefined;
  readonly ultrathinkEnabled?: boolean | undefined;
  readonly onToggleUltrathink?: (() => void) | undefined;
  readonly onChangeModelSelection?: ((next: WireModelSelection) => void) | undefined;
  readonly onSelectModel?: ((next: WireModelSelection) => void) | undefined;
  readonly onChangeInteractionMode?: ((mode: WireProviderInteractionMode) => void) | undefined;
}

export function ModelPicker({
  providers,
  modelSelection,
  interactionMode = DEFAULT_INTERACTION_MODE,
  cwd,
  align = "left",
  placement = "bottom",
  openTriggerNonce,
  destination,
  ultrathinkEnabled,
  onToggleUltrathink,
  onChangeModelSelection,
  onSelectModel,
  onChangeInteractionMode,
}: ModelPickerProps) {
  const t = useT("composer");
  const language = useLanguage();
  const contextDestination = useContext(PaneDestinationContext);
  const resolvedDestination = destination ?? contextDestination ?? undefined;
  const hasOverlayOpen = useCockpitStore(
    (state) => state.settingsModalOpen || state.addProjectModalOpen || state.commandPaletteOpen,
  );
  const consumedModelPickerOpenNonce = useCockpitStore(
    (state) => state.consumedModelPickerOpenNonce,
  );
  const consumeModelPickerOpenNonce = useCockpitStore((state) => state.consumeModelPickerOpenNonce);
  const [open, setOpen] = useState(false);
  const [prevTriggerNonce, setPrevTriggerNonce] = useState(0);
  const [prevOverlayOpen, setPrevOverlayOpen] = useState(hasOverlayOpen);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const normalizedTriggerNonce = openTriggerNonce ?? 0;
  const hasPendingOpenTrigger =
    normalizedTriggerNonce > 0 &&
    normalizedTriggerNonce > consumedModelPickerOpenNonce &&
    !hasOverlayOpen;
  if (hasPendingOpenTrigger && normalizedTriggerNonce !== prevTriggerNonce) {
    setPrevTriggerNonce(normalizedTriggerNonce);
    setOpen(true);
  }
  if (hasOverlayOpen !== prevOverlayOpen) {
    setPrevOverlayOpen(hasOverlayOpen);
    if (hasOverlayOpen && open) {
      setOpen(false);
    }
  }

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- consumes an external picker shortcut across mount boundaries
  useEffect(() => {
    if (hasPendingOpenTrigger) {
      consumeModelPickerOpenNonce(normalizedTriggerNonce);
      prefetchModelPickerPopover();
    }
  }, [consumeModelPickerOpenNonce, hasPendingOpenTrigger, normalizedTriggerNonce]);

  const isOpen = open && !hasOverlayOpen;

  const handleClose = useCallback((options?: { readonly restoreFocus?: boolean }) => {
    setOpen(false);
    if (options?.restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const handleSelectModel = useCallback(
    (next: WireModelSelection) => {
      onChangeModelSelection?.(next);
      onSelectModel?.(next);
    },
    [onChangeModelSelection, onSelectModel],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- subscribe while open to release the picker on navigation, even when Activity hides the pane before its next render
  useEffect(() => {
    if (!isOpen) return;
    const unsubscribe = useCockpitStore.subscribe((state, previous) => {
      if (
        state.activeLens !== previous.activeLens ||
        state.activeThreadId !== previous.activeThreadId ||
        state.navOverlayOpen !== previous.navOverlayOpen ||
        state.workspace.focus !== previous.workspace.focus ||
        state.attentionInboxOpen !== previous.attentionInboxOpen ||
        state.saveRosterTarget !== previous.saveRosterTarget ||
        state.workspace.replacement !== previous.workspace.replacement
      )
        handleClose();
    });
    // Moving into a render iframe can blur the window without a parent focusin or mousedown.
    const onWindowBlur = () => handleClose();
    const handleOutside = (event: MouseEvent | FocusEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        handleClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      // The lazy panel cannot claim its number keys while it is still loading.
      if (
        modelPickerDigit(event) !== null &&
        !containerRef.current?.querySelector("[data-model-picker-popover]")
      ) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      handleClose({ restoreFocus: true });
    };
    globalThis.document?.addEventListener("mousedown", handleOutside);
    globalThis.document?.addEventListener("focusin", handleOutside);
    globalThis.window?.addEventListener("blur", onWindowBlur);
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      unsubscribe();
      globalThis.document?.removeEventListener("mousedown", handleOutside);
      globalThis.document?.removeEventListener("focusin", handleOutside);
      globalThis.window?.removeEventListener("blur", onWindowBlur);
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [handleClose, isOpen]);

  const activeProvider = useMemo(
    () =>
      providers.find((provider) => provider.instanceId === modelSelection?.instanceId) ??
      providers.find((provider) => provider.enabled) ??
      providers[0] ??
      null,
    [modelSelection?.instanceId, providers],
  );

  const activeModelObj = useMemo(() => {
    const models = getAvailableModelsForProvider(activeProvider, cwd);
    return models.find((entry) => entry.slug === modelSelection?.model) ?? null;
  }, [activeProvider, cwd, modelSelection?.model]);

  const effortLabel = useMemo(
    () =>
      formatModelEffortLabel(
        activeProvider,
        modelSelection?.model,
        modelSelection?.options,
        cwd ?? undefined,
      ),
    [activeProvider, cwd, modelSelection?.model, modelSelection?.options],
  );

  const activeProviderId = resolveProviderIdentityKey(
    activeProvider?.driver,
    activeProvider?.instanceId ?? modelSelection?.instanceId,
  );
  const displayEffortLabel = effortLabel ? localizeOptionLabel(effortLabel, t) : null;
  const catalogLabel = activeModelObj?.shortName || activeModelObj?.name;
  const triggerLabel = catalogLabel
    ? localizeModelName(catalogLabel, language, activeModelObj?.isCustom)
    : modelSelection?.model || t("Select model");

  return (
    <div ref={containerRef} className="relative inline-flex min-w-0 items-center">
      <button
        ref={triggerRef}
        type="button"
        onMouseEnter={prefetchModelPickerPopover}
        onFocus={prefetchModelPickerPopover}
        onClick={() => {
          prefetchModelPickerPopover();
          setOpen((prev) => !prev);
        }}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-label={t("Select provider and model")}
        title={displayEffortLabel ? `${triggerLabel} · ${displayEffortLabel}` : triggerLabel}
        data-model-trigger="true"
        className={`inline-flex h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-transparent px-2 text-ui font-medium transition-colors ${
          isOpen
            ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
            : "text-[var(--ink-primary)]/90 hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        }`}
      >
        <ProviderIcon
          provider={activeProviderId}
          providerName={activeProvider?.displayName}
          size={15}
          colored
        />
        <span className="min-w-0 max-w-[128px] truncate">{triggerLabel}</span>
        {displayEffortLabel ? (
          <span data-model-effort="true" className="shrink-0 font-normal text-[var(--ink-muted)]">
            {displayEffortLabel}
          </span>
        ) : null}
        <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />
      </button>

      {isOpen ? (
        <PanelErrorBoundary panelName={t("Model Picker")} inline={true} onDismiss={handleClose}>
          <Suspense fallback={null}>
            <LazyModelPickerPopover
              providers={providers}
              modelSelection={modelSelection}
              interactionMode={interactionMode}
              cwd={cwd}
              align={align}
              placement={placement}
              destination={resolvedDestination}
              ultrathinkEnabled={ultrathinkEnabled}
              onToggleUltrathink={onToggleUltrathink}
              onSelectModel={handleSelectModel}
              onChangeInteractionMode={onChangeInteractionMode}
              onClose={handleClose}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
    </div>
  );
}
