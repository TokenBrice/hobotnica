import { SHORTCUT } from "../../state/workspaceShortcuts.ts";
import { useT } from "../../i18n/index.ts";
import { Command, MessagesSquare, Minimize2, PanelLeft, Settings, SquarePen } from "lucide-react";
import {
  memo,
  Suspense,
  useId,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import "../../styles/synaptic.css";
import { IS_MAC } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import type { ShellPosture } from "../../state/neuralTape.ts";
import { PanelErrorBoundary, retryableLazy } from "../PanelErrorBoundary.tsx";
import type { SynapticCommandFanItem } from "./SynapticCommandFan.tsx";
import { SynapticOctopusMark } from "./SynapticOctopusMark.tsx";
import { FAN_DRAG_THRESHOLD_PX, resolveFanWedge, type FanItemId } from "./synapticFan.ts";

export interface SynapticDockProps {
  readonly onStartDraft: () => void;
  readonly onToggleNav: () => void;
  readonly navOpen: boolean;
  /** Derived once by the shell so the crest and topbar ribbon re-tint in the same commit. */
  readonly posture?: ShellPosture | undefined;
  /** Controlled fan state; the parent closes it from the Escape arbiter. */
  readonly fanOpen?: boolean | undefined;
  readonly onFanOpenChange?: ((open: boolean) => void) | undefined;
  readonly onToggleFocus?: (() => void) | undefined;
  readonly focusMode?: boolean | undefined;
  /** Extra shell controls placed after the strip's navigation commands. */
  readonly children?: ReactNode;
}

const SIDEBAR_SHORTCUT = IS_MAC ? "⌘B" : SHORTCUT.threads;
const PALETTE_SHORTCUT = IS_MAC ? "⌘K" : SHORTCUT.palette;
const SETTINGS_SHORTCUT = IS_MAC ? "⌘," : SHORTCUT.settings;
const FAN_NAV_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Tab",
  "Home",
  "End",
]);

const loadCommandFan = () =>
  import("./SynapticCommandFan.tsx").then((mod) => ({ default: mod.SynapticCommandFan }));
const SynapticCommandFan = retryableLazy(loadCommandFan);
const preloadCommandFan = () => void loadCommandFan().catch(() => undefined);

interface GestureSession {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly originX: number;
  readonly originY: number;
  readonly wasOpen: boolean;
  dragged: boolean;
  release: () => void;
}

export const SynapticDock = memo(function SynapticDock({
  onStartDraft,
  onToggleNav,
  navOpen,
  posture = "nominal",
  fanOpen,
  onFanOpenChange,
  onToggleFocus,
  focusMode = false,
  children,
}: SynapticDockProps) {
  const t = useT("shell");
  const activeLens = useCockpitStore((state) => state.activeLens);
  const globalNeedsYouCount = useCockpitStore((state) => state.globalNeedsYouCount);
  const providers = useCockpitStore((state) => state.providers);
  const setActiveLens = useCockpitStore((state) => state.setActiveLens);
  const setCommandPaletteOpen = useCockpitStore((state) => state.setCommandPaletteOpen);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [highlighted, setHighlighted] = useState<FanItemId | null>(null);
  const [autoFocusFirst, setAutoFocusFirst] = useState(false);
  const open = fanOpen ?? uncontrolledOpen;
  const fanId = useId();

  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const crestRef = useRef<HTMLSpanElement | null>(null);
  const sessionRef = useRef<GestureSession | null>(null);
  const suppressClickRef = useRef(false);

  const hasProviderWarning = providers.some(
    (provider) =>
      provider.enabled && (provider.status === "warning" || provider.status === "error"),
  );
  const pendingLabel = globalNeedsYouCount > 99 ? "99+" : String(globalNeedsYouCount);

  const setOpen = (next: boolean) => {
    if (fanOpen === undefined) setUncontrolledOpen(next);
    onFanOpenChange?.(next);
  };

  const openFan = (focusFirst: boolean) => {
    preloadCommandFan();
    setAutoFocusFirst(focusFirst);
    setHighlighted(null);
    setOpen(true);
  };

  const closeFan = () => {
    const active = document.activeElement;
    if (active !== triggerRef.current && anchorRef.current?.contains(active)) {
      triggerRef.current?.focus({ preventScroll: true });
    }
    setHighlighted(null);
    setOpen(false);
  };

  const activate = (id: FanItemId) => {
    closeFan();
    switch (id) {
      case "threads":
        onToggleNav();
        return;
      case "constellation":
      case "council":
      case "grid":
      case "triage":
        setActiveLens(id);
        return;
      case "focus":
        onToggleFocus?.();
        return;
    }
  };

  const endSession = () => {
    sessionRef.current?.release();
    sessionRef.current = null;
  };

  const cancelGesture = () => {
    if (sessionRef.current === null) return;
    endSession();
    closeFan();
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || event.ctrlKey) return;
    endSession();
    suppressClickRef.current = false;
    const rect = (crestRef.current ?? event.currentTarget).getBoundingClientRect();
    const onWindowBlur = () => cancelGesture();
    window.addEventListener("blur", onWindowBlur);
    sessionRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: rect.left + rect.width / 2,
      originY: rect.top + rect.height / 2,
      wasOpen: open,
      dragged: false,
      release: () => window.removeEventListener("blur", onWindowBlur),
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    if (!open) openFan(false);
  };

  const resolveFanTargetAt = (
    clientX: number,
    clientY: number,
    originX: number,
    originY: number,
  ): FanItemId | null => {
    const buttons = anchorRef.current?.querySelectorAll<HTMLButtonElement>(
      "[data-fan-item]:not(:disabled)",
    );
    if (buttons) {
      for (const btn of buttons) {
        const rect = btn.getBoundingClientRect();
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          clientX >= rect.left &&
          clientX <= rect.right &&
          clientY >= rect.top &&
          clientY <= rect.bottom
        ) {
          return (btn.dataset.fanItem as FanItemId | undefined) ?? null;
        }
      }
    }
    return resolveFanWedge(clientX - originX, clientY - originY);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const session = sessionRef.current;
    if (session === null || session.pointerId !== event.pointerId) return;
    if (
      !session.dragged &&
      Math.hypot(event.clientX - session.startX, event.clientY - session.startY) >
        FAN_DRAG_THRESHOLD_PX
    ) {
      session.dragged = true;
    }
    if (!session.dragged) return;
    const next = resolveFanTargetAt(event.clientX, event.clientY, session.originX, session.originY);
    if (next !== highlighted) setHighlighted(next);
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const session = sessionRef.current;
    if (session === null || session.pointerId !== event.pointerId) return;
    endSession();
    suppressClickRef.current = true;
    if (session.dragged) {
      const target = resolveFanTargetAt(
        event.clientX,
        event.clientY,
        session.originX,
        session.originY,
      );
      if (target !== null && open) activate(target);
      else closeFan();
      return;
    }
    if (session.wasOpen) closeFan();
  };

  const handleClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    // Pointer presses resolve on pointerup; only keyboard and assistive clicks toggle here.
    if (suppressClickRef.current && event.detail !== 0) {
      suppressClickRef.current = false;
      return;
    }
    suppressClickRef.current = false;
    if (open) closeFan();
    else openFan(true);
  };

  const handleAnchorKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (event.key === "Escape") {
      if (fanOpen !== undefined) return;
      event.preventDefault();
      closeFan();
      return;
    }
    if (!FAN_NAV_KEYS.has(event.key)) return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-fan-item]:not(:disabled)"),
    );
    if (items.length === 0) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const forward =
      event.key === "Tab"
        ? !event.shiftKey
        : event.key === "ArrowRight" || event.key === "ArrowDown";
    const nextIndex =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : index === -1
            ? forward
              ? 0
              : items.length - 1
            : (index + (forward ? 1 : items.length - 1)) % items.length;
    items[nextIndex]?.focus({ preventScroll: true });
  };

  const handleAnchorBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    if (!open || sessionRef.current !== null) return;
    const next = event.relatedTarget;
    if (next instanceof Node && !event.currentTarget.contains(next)) closeFan();
  };

  const fanItems: ReadonlyArray<SynapticCommandFanItem> = [
    {
      id: "threads",
      label: t("Threads"),
      hint: SIDEBAR_SHORTCUT,
      current: false,
      pressed: navOpen,
      disabled: false,
      badge: null,
    },
    {
      id: "constellation",
      label: t("Constellation"),
      hint: SHORTCUT.constellation,
      current: activeLens === "constellation",
      disabled: false,
      badge: null,
    },
    {
      id: "council",
      label: t("Council"),
      hint: SHORTCUT.council,
      current: activeLens === "council",
      disabled: false,
      badge: null,
    },
    {
      id: "grid",
      label: t("Neural Grid"),
      hint: SHORTCUT.grid,
      current: activeLens === "grid",
      disabled: false,
      badge: null,
    },
    {
      id: "triage",
      label: t("Triage"),
      hint: SHORTCUT.triage,
      current: activeLens === "triage",
      disabled: false,
      badge: globalNeedsYouCount > 0 ? pendingLabel : null,
    },
    {
      id: "focus",
      label: t(focusMode ? "Exit focus" : "Focus"),
      hint: SHORTCUT.focus,
      current: false,
      disabled: onToggleFocus === undefined,
      badge: null,
    },
  ];

  return (
    <nav
      aria-label={t("Command strip")}
      data-slot="synaptic-dock"
      data-focus-mode={focusMode ? "true" : undefined}
      className="syn-strip"
    >
      <div
        ref={anchorRef}
        className="relative z-[var(--z-popover)] flex h-full items-center"
        data-fan-open={open ? "true" : undefined}
        onKeyDown={handleAnchorKeyDown}
        onBlur={handleAnchorBlur}
      >
        {open ? (
          <PanelErrorBoundary panelName={t("Command fan")} overlay onDismiss={closeFan}>
            <Suspense fallback={null}>
              <SynapticCommandFan
                id={fanId}
                items={fanItems}
                highlighted={highlighted}
                autoFocusFirst={autoFocusFirst}
                returnFocusRef={triggerRef}
                onActivate={activate}
                onDismiss={closeFan}
              />
            </Suspense>
          </PanelErrorBoundary>
        ) : null}
        <button
          ref={triggerRef}
          type="button"
          data-fan-trigger="true"
          aria-expanded={open}
          aria-controls={open ? fanId : undefined}
          aria-label={
            globalNeedsYouCount > 0
              ? t("Command, {count} pending", { count: pendingLabel })
              : t("Command")
          }
          title={t("Command (click, or press and drag toward a target)")}
          className="syn-crest-trigger"
          onPointerEnter={preloadCommandFan}
          onFocus={preloadCommandFan}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={cancelGesture}
          onLostPointerCapture={cancelGesture}
          onClick={handleClick}
        >
          <span ref={crestRef} className="syn-crest-mark">
            <SynapticOctopusMark className="h-8 w-8" posture={posture} />
          </span>
          <span className="syn-crest-label">{t("Command")}</span>
          {globalNeedsYouCount > 0 ? (
            <span aria-hidden="true" data-crest-pending="true" className="syn-crest-badge">
              {pendingLabel}
            </span>
          ) : null}
        </button>
      </div>

      {focusMode ? (
        onToggleFocus ? (
          <button type="button" className="syn-strip-btn" onClick={onToggleFocus}>
            <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("Exit focus")}</span>
          </button>
        ) : null
      ) : (
        <>
          <button
            type="button"
            className="syn-strip-btn"
            aria-pressed={navOpen}
            aria-label={`${t("Threads")} (${SIDEBAR_SHORTCUT})`}
            title={`${t("Threads")} (${SIDEBAR_SHORTCUT})`}
            onClick={onToggleNav}
          >
            <PanelLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="syn-strip-label">{t("Threads")}</span>
          </button>
          {activeLens !== "synapse" ? (
            <button
              type="button"
              className="syn-strip-btn"
              aria-label={t("Back to workspace ({keys})", { keys: SHORTCUT.synapse })}
              title={t("Back to workspace ({keys})", { keys: SHORTCUT.synapse })}
              onClick={() => setActiveLens("synapse")}
            >
              <MessagesSquare className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="syn-strip-label">{t("Workspace")}</span>
            </button>
          ) : null}
        </>
      )}

      {children}

      {focusMode ? null : (
        <div className="syn-strip-end ml-auto flex items-center gap-1.5">
          <button
            type="button"
            className="syn-strip-btn"
            aria-label={t("New thread")}
            title={t("New thread")}
            onClick={onStartDraft}
          >
            <SquarePen className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="syn-strip-label">{t("New")}</span>
          </button>
          <button
            type="button"
            className="syn-strip-btn"
            aria-label={`${t("Command palette")} (${PALETTE_SHORTCUT})`}
            title={`${t("Command palette")} (${PALETTE_SHORTCUT})`}
            onClick={() => setCommandPaletteOpen(true)}
          >
            <Command className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="syn-strip-label">{PALETTE_SHORTCUT}</span>
          </button>
          <button
            type="button"
            className="syn-strip-btn syn-strip-icon"
            onClick={() => openSettingsModal(hasProviderWarning ? "providers" : "general")}
            aria-label={
              hasProviderWarning
                ? t("Settings ({keys}), provider needs attention", { keys: SETTINGS_SHORTCUT })
                : `${t("Settings")} (${SETTINGS_SHORTCUT})`
            }
            title={
              hasProviderWarning
                ? t("Settings ({keys}) · provider needs attention", { keys: SETTINGS_SHORTCUT })
                : `${t("Settings")} (${SETTINGS_SHORTCUT})`
            }
          >
            <Settings className="h-3.5 w-3.5" aria-hidden="true" />
            {hasProviderWarning ? (
              <span
                data-provider-health-dot="warning"
                aria-hidden="true"
                className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-[var(--status-needs-you)]"
              />
            ) : null}
          </button>
        </div>
      )}
    </nav>
  );
});
