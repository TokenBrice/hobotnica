import type {
  WireModelSelection,
  WireProviderInteractionMode,
  WireProviderStatus,
  WireRuntimeMode,
} from "@hobotnica/contracts/cockpitWireTypes";
import { ChevronDown } from "lucide-react";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getAvailableModelsForProvider } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  formatModelEffortLabel,
} from "../state/providerOptions.ts";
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

export interface ModelPickerProps {
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly modelSelection: WireModelSelection | null;
  readonly interactionMode?: WireProviderInteractionMode | undefined;
  readonly runtimeMode?: WireRuntimeMode | undefined;
  readonly cwd?: string | null | undefined;
  readonly disabled?: boolean | undefined;
  readonly align?: "left" | "right" | undefined;
  readonly compact?: boolean | undefined;
  readonly placement?: "top" | "bottom" | undefined;
  readonly openTriggerNonce?: number | undefined;
  readonly ultrathinkEnabled?: boolean | undefined;
  readonly onToggleUltrathink?: (() => void) | undefined;
  readonly onChangeModelSelection?: ((next: WireModelSelection) => void) | undefined;
  readonly onSelectModel?: ((next: WireModelSelection) => void) | undefined;
  readonly onChangeInteractionMode?: ((mode: WireProviderInteractionMode) => void) | undefined;
  readonly onChangeRuntimeMode?: ((mode: WireRuntimeMode) => void) | undefined;
}

export function ModelPicker({
  providers,
  modelSelection,
  interactionMode = DEFAULT_INTERACTION_MODE,
  runtimeMode = DEFAULT_RUNTIME_MODE,
  cwd,
  disabled = false,
  align = "left",
  compact = false,
  placement = "bottom",
  openTriggerNonce,
  ultrathinkEnabled,
  onToggleUltrathink,
  onChangeModelSelection,
  onSelectModel,
  onChangeInteractionMode,
  onChangeRuntimeMode,
}: ModelPickerProps) {
  const hasOverlayOpen = useCockpitStore(
    (state) => state.settingsModalOpen || state.addProjectModalOpen || state.commandPaletteOpen,
  );
  const consumedModelPickerOpenNonce = useCockpitStore(
    (state) => state.consumedModelPickerOpenNonce,
  );
  const consumeModelPickerOpenNonce = useCockpitStore((state) => state.consumeModelPickerOpenNonce);
  const [open, setOpen] = useState(false);
  const [prevTriggerNonce, setPrevTriggerNonce] = useState(0);
  const [prevDisabled, setPrevDisabled] = useState(disabled);
  const [prevOverlayOpen, setPrevOverlayOpen] = useState(hasOverlayOpen);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const escapeInterceptRef = useRef<(() => boolean) | null>(null);

  const normalizedTriggerNonce = openTriggerNonce ?? 0;
  const hasPendingOpenTrigger =
    normalizedTriggerNonce > 0 &&
    normalizedTriggerNonce > consumedModelPickerOpenNonce &&
    !disabled &&
    !hasOverlayOpen;
  if (hasPendingOpenTrigger && normalizedTriggerNonce !== prevTriggerNonce) {
    setPrevTriggerNonce(normalizedTriggerNonce);
    setOpen(true);
  }
  if (disabled !== prevDisabled) {
    setPrevDisabled(disabled);
    if (disabled && open) {
      setOpen(false);
    }
  }
  if (hasOverlayOpen !== prevOverlayOpen) {
    setPrevOverlayOpen(hasOverlayOpen);
    if (hasOverlayOpen && open) {
      setOpen(false);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consumes external Alt+M open trigger across mount boundaries
  useEffect(() => {
    if (hasPendingOpenTrigger) {
      consumeModelPickerOpenNonce(normalizedTriggerNonce);
      prefetchModelPickerPopover();
    }
  }, [consumeModelPickerOpenNonce, hasPendingOpenTrigger, normalizedTriggerNonce]);

  const isOpen = open && !disabled && !hasOverlayOpen;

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes popover on outside click (without stealing focus) or capture-phase Escape
  useEffect(() => {
    if (!isOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        handleClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (escapeInterceptRef.current?.()) {
        return;
      }
      handleClose({ restoreFocus: true });
    };
    globalThis.document?.addEventListener("mousedown", handleMouseDown);
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.document?.removeEventListener("mousedown", handleMouseDown);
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

  const activeProviderId = activeProvider?.driver || modelSelection?.instanceId;
  const triggerLabel =
    activeModelObj?.shortName || activeModelObj?.name || modelSelection?.model || "Select model";

  const prefetchPopover = () => {
    if (!disabled) prefetchModelPickerPopover();
  };

  return (
    <div ref={containerRef} className="relative inline-flex min-w-0 items-center">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onMouseEnter={prefetchPopover}
        onFocus={prefetchPopover}
        onClick={() => {
          if (disabled) return;
          prefetchModelPickerPopover();
          setOpen((prev) => !prev);
        }}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-label="Select provider, model, and runtime mode"
        className={`inline-flex h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-transparent px-2 text-ui font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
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
        <span className={`${compact ? "max-w-[128px]" : "max-w-[160px]"} truncate`}>
          {triggerLabel}
        </span>
        {effortLabel ? (
          <span className="shrink-0 font-normal text-[var(--ink-muted)]">{effortLabel}</span>
        ) : null}
        <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />
      </button>

      {isOpen ? (
        <PanelErrorBoundary panelName="Model Picker" inline={true} onDismiss={handleClose}>
          <Suspense fallback={null}>
            <LazyModelPickerPopover
              providers={providers}
              modelSelection={modelSelection}
              interactionMode={interactionMode}
              runtimeMode={runtimeMode}
              cwd={cwd}
              align={align}
              placement={placement}
              escapeInterceptRef={escapeInterceptRef}
              ultrathinkEnabled={ultrathinkEnabled}
              onToggleUltrathink={onToggleUltrathink}
              onSelectModel={handleSelectModel}
              onChangeInteractionMode={onChangeInteractionMode}
              onChangeRuntimeMode={onChangeRuntimeMode}
              onClose={handleClose}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
    </div>
  );
}
