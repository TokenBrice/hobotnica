import type { WireRuntimeMode } from "@hobotnica/contracts/cockpitWireTypes";
import { Check } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

import { useT } from "../../i18n/index.ts";
import { isImeKeyEvent } from "../../state/cockpitHelpers.ts";
import { RUNTIME_MODE_OPTIONS } from "../../state/providerOptions.ts";
import { usePopoverDismiss } from "../useTopLayerPopover.ts";
import { useComposerPopup } from "./composerLayout.ts";

interface PermissionsPillProps {
  readonly runtimeMode: WireRuntimeMode;
  readonly defaultRuntimeMode: WireRuntimeMode;
  readonly align?: "left" | "right" | undefined;
  readonly compact?: boolean | undefined;
  readonly onChangeRuntimeMode?: ((mode: WireRuntimeMode) => void) | undefined;
}

type RuntimeSecurityPosture = "elevated" | "default-full" | "balanced" | "scoped" | "strict";

interface RuntimeModeVisualMeta {
  readonly security: Exclude<RuntimeSecurityPosture, "default-full">;
  readonly postureTag: string;
  readonly scopeCue: string;
  readonly cautionNote?: string;
}

export function resolveRuntimeSecurity(
  mode: WireRuntimeMode,
  defaultMode: WireRuntimeMode,
): RuntimeSecurityPosture {
  if (mode === "full-access" && defaultMode === "full-access") {
    return "default-full";
  }
  return RUNTIME_MODE_VISUALS[mode].security;
}

const RUNTIME_MODE_VISUALS: Readonly<Record<WireRuntimeMode, RuntimeModeVisualMeta>> = {
  "full-access": {
    security: "elevated",
    postureTag: "Elevated",
    scopeCue: "No prompts",
    cautionNote: "Shell commands and file edits execute without approval prompts.",
  },
  auto: {
    security: "balanced",
    postureTag: "Balanced",
    scopeCue: "Safe auto",
  },
  "auto-accept-edits": {
    security: "scoped",
    postureTag: "Scoped",
    scopeCue: "Edits only",
  },
  "approval-required": {
    security: "strict",
    postureTag: "Strict",
    scopeCue: "Always ask",
  },
};

function PermissionsGlyph({
  mode,
  className,
}: {
  readonly mode: WireRuntimeMode;
  readonly className?: string;
}) {
  switch (mode) {
    case "full-access":
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="square"
          strokeLinejoin="miter"
          data-perm-glyph="full-access"
          className={className}
          aria-hidden="true"
        >
          <path d="M8 1.75L2.75 3.75V7.75C2.75 10.9 5.05 13.15 8 14.25C10.95 13.15 13.25 10.9 13.25 7.75V5.75" />
          <path d="M8 5.25V8.75" strokeWidth="1.6" />
          <rect x="7.2" y="10.4" width="1.6" height="1.6" fill="currentColor" stroke="none" />
          <path d="M11.25 2L14 4.75M14 2L11.25 4.75" strokeWidth="1.25" />
        </svg>
      );
    case "auto-accept-edits":
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="square"
          strokeLinejoin="miter"
          data-perm-glyph="auto-accept-edits"
          className={className}
          aria-hidden="true"
        >
          <path
            d="M8 1.75L2.75 3.75V7.75C2.75 10.9 5.05 13.15 8 14.25V1.75Z"
            fill="currentColor"
            fillOpacity="0.18"
            stroke="none"
          />
          <path d="M8 1.75L2.75 3.75V7.75C2.75 10.9 5.05 13.15 8 14.25C10.95 13.15 13.25 10.9 13.25 7.75V3.75L8 1.75Z" />
          <path d="M5.4 7.8L7.1 9.5L10.85 5.75" />
        </svg>
      );
    case "approval-required":
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="square"
          strokeLinejoin="miter"
          data-perm-glyph="approval-required"
          className={className}
          aria-hidden="true"
        >
          <path d="M8 1.75L2.75 3.75V7.75C2.75 10.9 5.05 13.15 8 14.25C10.95 13.15 13.25 10.9 13.25 7.75V3.75L8 1.75Z" />
          <path d="M6.4 7.25V6.15C6.4 5.25 7.1 4.6 8 4.6C8.9 4.6 9.6 5.25 9.6 6.15V7.25" />
          <rect x="5.6" y="7.25" width="4.8" height="3.6" fill="currentColor" stroke="none" />
        </svg>
      );
    case "auto":
    default:
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="square"
          strokeLinejoin="miter"
          data-perm-glyph="auto"
          className={className}
          aria-hidden="true"
        >
          <path d="M8 1.75L2.75 3.75V7.75C2.75 10.9 5.05 13.15 8 14.25C10.95 13.15 13.25 10.9 13.25 7.75V3.75L8 1.75Z" />
          <path d="M8 5.15L10.35 7.5L8 9.85L5.65 7.5L8 5.15Z" />
          <rect x="7.35" y="6.85" width="1.3" height="1.3" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

function PermChevronGlyph({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 10 10"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="square"
      strokeLinejoin="miter"
      className={className}
      aria-hidden="true"
    >
      <path d="M2.25 6.25L5 3.5L7.75 6.25" />
    </svg>
  );
}

export function PermissionsPill({
  runtimeMode,
  defaultRuntimeMode,
  align = "left",
  compact = false,
  onChangeRuntimeMode,
}: PermissionsPillProps) {
  const t = useT("composer");
  const [menuOpen, setMenuOpen] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const permMenuId = useId();
  const permMenuRef = useRef<HTMLDivElement | null>(null);
  useComposerPopup(permMenuRef, triggerRef, menuOpen ? "permissions" : null);

  const activeIndex = Math.max(
    0,
    RUNTIME_MODE_OPTIONS.findIndex((option) => option.id === runtimeMode),
  );
  const activeOption = RUNTIME_MODE_OPTIONS[activeIndex] ?? null;
  const label = activeOption ? t(activeOption.label) : runtimeMode;
  const activeVisual = RUNTIME_MODE_VISUALS[runtimeMode];
  const activeSecurity = resolveRuntimeSecurity(runtimeMode, defaultRuntimeMode);
  const activePostureTag = activeSecurity === "default-full" ? "Default" : activeVisual.postureTag;

  const openMenuAt = (index: number) => {
    setFocusedIndex(index);
    setMenuOpen(true);
  };

  const closeMenu = (restoreFocus: boolean) => {
    setMenuOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  };

  const selectMode = (mode: WireRuntimeMode) => {
    onChangeRuntimeMode?.(mode);
    closeMenu(true);
  };

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- moves DOM focus to the roving permissions menu item when opened or navigated by keyboard
  useEffect(() => {
    if (!menuOpen) return;
    optionRefs.current[focusedIndex]?.focus();
  }, [focusedIndex, menuOpen]);

  usePopoverDismiss({
    open: menuOpen,
    isInside: (target) =>
      !containerRef.current || (target instanceof Node && containerRef.current.contains(target)),
    onOutsideDismiss: () => setMenuOpen(false),
    onEscape: () => {
      if (containerRef.current?.closest("[inert]")) return false;
      setMenuOpen(false);
      triggerRef.current?.focus();
      return true;
    },
  });

  if (!onChangeRuntimeMode) {
    return (
      <span
        data-runtime-mode={runtimeMode}
        data-security={activeSecurity}
        data-permissions-compact={compact ? "true" : undefined}
        title={t("Permissions: {mode} · {cue}", { mode: label, cue: t(activeVisual.scopeCue) })}
        className="hud-perm"
      >
        <span className="hud-perm-rail" aria-hidden="true" />
        <PermissionsGlyph mode={runtimeMode} className="hud-perm-glyph" />
        <span className="hud-perm-label">{label}</span>
      </span>
    );
  }

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (isImeKeyEvent(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      openMenuAt(activeIndex);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      openMenuAt(RUNTIME_MODE_OPTIONS.length - 1);
    }
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeKeyEvent(event)) return;
    const count = RUNTIME_MODE_OPTIONS.length;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setFocusedIndex((prev) => (prev + 1) % count);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setFocusedIndex((prev) => (prev - 1 + count) % count);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setFocusedIndex(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      setFocusedIndex(count - 1);
      return;
    }
    if (event.key === "Tab") {
      setMenuOpen(false);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      const option = RUNTIME_MODE_OPTIONS[focusedIndex];
      if (option) {
        event.preventDefault();
        selectMode(option.id);
      }
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const query = event.key.toLowerCase();
      for (let offset = 1; offset <= count; offset += 1) {
        const idx = (focusedIndex + offset) % count;
        const candidate = RUNTIME_MODE_OPTIONS[idx];
        if (candidate && t(candidate.label).toLowerCase().startsWith(query)) {
          event.preventDefault();
          setFocusedIndex(idx);
          return;
        }
      }
    }
  };

  const showFullAccessWarning = runtimeMode === "full-access";
  const fullAccessCautionNote = RUNTIME_MODE_VISUALS["full-access"].cautionNote;

  return (
    <div ref={containerRef} className="hud-perm-wrap">
      <button
        ref={triggerRef}
        type="button"
        data-runtime-mode={runtimeMode}
        data-security={activeSecurity}
        data-permissions-compact={compact ? "true" : undefined}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? permMenuId : undefined}
        aria-label={t("Permissions: {mode}", { mode: label })}
        title={t("Permissions: {mode} · {cue}", { mode: label, cue: t(activeVisual.scopeCue) })}
        onClick={() => (menuOpen ? setMenuOpen(false) : openMenuAt(activeIndex))}
        onKeyDown={handleTriggerKeyDown}
        className="hud-perm"
      >
        <span className="hud-perm-rail" aria-hidden="true" />
        <PermissionsGlyph mode={runtimeMode} className="hud-perm-glyph" />
        <span className="hud-perm-label">{label}</span>
        <PermChevronGlyph className="hud-perm-chevron" />
      </button>

      {menuOpen ? (
        <div
          ref={permMenuRef}
          id={permMenuId}
          role="menu"
          aria-label={t("Permissions mode")}
          data-align={align}
          data-active-security={activeSecurity}
          onKeyDown={handleMenuKeyDown}
          className="hud-perm-menu"
        >
          <div className="hud-perm-menu-head" aria-hidden="true">
            <span className="hud-perm-menu-title">{t("Permissions")}</span>
            <span className="hud-perm-menu-posture">{t(activePostureTag)}</span>
          </div>

          <div className="hud-perm-menu-list">
            {RUNTIME_MODE_OPTIONS.map((option, idx) => {
              const selected = option.id === runtimeMode;
              const visual = RUNTIME_MODE_VISUALS[option.id];
              const optionSecurity = resolveRuntimeSecurity(option.id, defaultRuntimeMode);
              return (
                <button
                  key={option.id}
                  ref={(node) => {
                    optionRefs.current[idx] = node;
                  }}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  tabIndex={idx === focusedIndex ? 0 : -1}
                  data-option-mode={option.id}
                  data-security={optionSecurity}
                  onFocus={() => setFocusedIndex(idx)}
                  onClick={() => selectMode(option.id)}
                  className="hud-perm-option"
                >
                  <span className="hud-perm-option-icon" aria-hidden="true">
                    <PermissionsGlyph mode={option.id} className="h-4 w-4" />
                  </span>
                  <span className="hud-perm-option-body">
                    <span className="hud-perm-option-row">
                      <span className="hud-perm-option-label">{t(option.label)}</span>
                      <span className="hud-perm-option-cue">{t(visual.scopeCue)}</span>
                    </span>
                    <span className="hud-perm-option-desc">{t(option.description)}</span>
                  </span>
                  <span className="hud-perm-option-check" aria-hidden="true">
                    {selected ? <Check className="h-3 w-3" /> : null}
                  </span>
                </button>
              );
            })}
          </div>

          {showFullAccessWarning && fullAccessCautionNote ? (
            <div className="hud-perm-warning" data-perm-warning="full-access">
              <PermissionsGlyph mode="full-access" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{t(fullAccessCautionNote)}</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
