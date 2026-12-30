import {
  useRef,
  type ComponentProps,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { PanelErrorBoundary, mountLazy } from "./components/PanelErrorBoundary.tsx";
import { ReplacePaneDialog } from "./components/PaneSwitcher.tsx";
import { useT } from "./i18n/index.ts";
import {
  hasBlockingModal,
  resolvePreferredEditor,
  type LightboxImage,
} from "./state/cockpitHelpers.ts";
import { useCockpitStore } from "./state/cockpitStore.ts";
import { closeContextMenu, useContextMenuState } from "./state/contextMenu.ts";
import { handleModalFocusTrap, useRestoreFocus } from "./state/modalFocusTrap.ts";
import { isCouncilInspection } from "./state/store/attentionSlice.ts";
import type { SpatialLayoutState } from "./state/workspaceLayout.ts";

const NAV_RAIL_FALLBACK = (
  <div
    aria-hidden="true"
    className="h-full border-r border-[var(--hairline-subtle)] bg-[var(--surface-rail)]"
  />
);

export const NavRail = mountLazy(
  () => import("./components/NavRail.tsx").then((mod) => ({ default: mod.NavRail })),
  (props) => (props.isOverlay ? null : NAV_RAIL_FALLBACK),
);

const AddProjectModal = mountLazy(() =>
  import("./components/AddProjectModal.tsx").then((mod) => ({ default: mod.AddProjectModal })),
);
const CommandPalette = mountLazy(() =>
  import("./components/CommandPalette.tsx").then((mod) => ({ default: mod.CommandPalette })),
);
const ContextMenu = mountLazy(() =>
  import("./components/ContextMenu.tsx").then((mod) => ({ default: mod.ContextMenu })),
);
const FleetRail = mountLazy(() =>
  import("./components/FleetRail.tsx").then((mod) => ({ default: mod.FleetRail })),
);
const ImageLightbox = mountLazy(() =>
  import("./components/ImageLightbox.tsx").then((mod) => ({ default: mod.ImageLightbox })),
);
const LiveChildInspector = mountLazy(() =>
  import("./components/LiveChildInspector.tsx").then((mod) => ({
    default: mod.LiveChildInspector,
  })),
);
const SaveRosterDialog = mountLazy(() =>
  import("./components/SaveRosterDialog.tsx").then((mod) => ({ default: mod.SaveRosterDialog })),
);
const SettingsModal = mountLazy(() =>
  import("./components/SettingsModal.tsx").then((mod) => ({ default: mod.SettingsModal })),
);

/** Returns false when the inspection belonged to a council, which restores its own panels. */
function leaveInspector(): boolean {
  const state = useCockpitStore.getState();
  if (isCouncilInspection(state)) {
    state.returnToInterruptedWork();
    return false;
  }
  state.inspectSubagent(null);
  if (state.halfTileMode === "inspect") state.setHalfTileMode("orchestrate");
  return true;
}

export interface LightboxState {
  readonly openId: number;
  readonly images: ReadonlyArray<LightboxImage>;
  readonly initialIndex: number;
}

export interface WorkspaceOverlaysProps {
  readonly workspace: ComponentProps<typeof ReplacePaneDialog>["workspace"];
  readonly layout: SpatialLayoutState;
  readonly panel: "fleet" | "inspector" | null;
  readonly stage: ReactNode;
  readonly palette: Required<ComponentProps<typeof CommandPalette>>;
  readonly navRail: ComponentProps<typeof NavRail>;
  readonly inspector: Pick<
    ComponentProps<typeof LiveChildInspector>,
    "inspectorRef" | "backLabel" | "onOpenNav" | "onOpenImage" | "onForwardedShortcut"
  >;
  readonly lightbox: LightboxState | null;
  readonly fleetRailRef: RefObject<HTMLElement | null>;
  readonly onContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => void;
  readonly onCloseLightbox: () => void;
}

export function WorkspaceOverlays({
  workspace,
  layout,
  panel,
  stage,
  palette,
  navRail,
  inspector,
  lightbox,
  fleetRailRef,
  onContextMenu,
  onCloseLightbox,
}: WorkspaceOverlaysProps) {
  const t = useT("shell");
  const contextMenu = useContextMenuState();
  const rightDialogRef = useRef<HTMLDivElement | null>(null);

  // One hook per panel keeps the restore target when Fleet and the inspector swap in place.
  useRestoreFocus(panel === "fleet", rightDialogRef);
  useRestoreFocus(panel === "inspector", rightDialogRef);

  const isModalOverlayOpen = useCockpitStore(hasBlockingModal) || lightbox !== null;
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const addProjectModalOpen = useCockpitStore((state) => state.addProjectModalOpen);
  const settingsModalOpen = useCockpitStore((state) => state.settingsModalOpen);
  const savingRoster = useCockpitStore((state) => state.saveRosterTarget !== null);
  const commandPaletteOpen = useCockpitStore((state) => state.commandPaletteOpen);
  const settingsModalTab = useCockpitStore((state) => state.settingsModalTab);
  const closeAddProjectModal = useCockpitStore((state) => state.closeAddProjectModal);
  const closeSettingsModal = useCockpitStore((state) => state.closeSettingsModal);
  const setSettingsModalTab = useCockpitStore((state) => state.setSettingsModalTab);

  return (
    <>
      {workspace.replacement ? <ReplacePaneDialog workspace={workspace} /> : null}

      {layout.showNavOverlay ? (
        <div
          inert={isModalOverlayOpen}
          aria-hidden={isModalOverlayOpen || undefined}
          onContextMenu={onContextMenu}
        >
          <PanelErrorBoundary
            panelName={t("Navigation")}
            placement="left-rail"
            overlay={true}
            onDismiss={navRail.onCloseOverlay}
          >
            <NavRail {...navRail} isOverlay={true} />
          </PanelErrorBoundary>
        </div>
      ) : null}

      {panel && activeThreadId ? (
        <div
          key={panel}
          data-right-panel-overlay={panel}
          inert={isModalOverlayOpen}
          aria-hidden={isModalOverlayOpen || undefined}
          onContextMenu={onContextMenu}
          className="fixed inset-0 z-[var(--z-drawer)] flex justify-end bg-[var(--surface-scrim)]"
          onMouseDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (panel === "fleet" || (leaveInspector() && layout.isHalfTile))
              useCockpitStore.getState().setFleetRailOpen(activeThreadId, false);
          }}
          onKeyDown={(event) => {
            handleModalFocusTrap(event, rightDialogRef.current);
          }}
        >
          <div
            ref={rightDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={panel === "fleet" ? t("Fleet rail") : t("Live child inspector")}
            style={stage ? { width: "min(94vw, 600px)" } : undefined}
            tabIndex={-1}
            className="flex h-full w-[min(92vw,380px)] flex-col border-l border-[var(--hairline-strong)] bg-[var(--surface-rail)] shadow-[var(--shadow-dialog)] focus:outline-none"
          >
            {panel === "inspector" ? (
              <PanelErrorBoundary
                panelName={t("Live Child Inspector")}
                placement="rail"
                onDismiss={() => useCockpitStore.getState().inspectSubagent(null)}
              >
                <LiveChildInspector {...inspector} showNavToggle={false} onBack={leaveInspector} />
              </PanelErrorBoundary>
            ) : (
              (stage ?? (
                <PanelErrorBoundary
                  panelName={t("Fleet Rail")}
                  placement="rail"
                  onDismiss={() =>
                    useCockpitStore.getState().setFleetRailOpen(activeThreadId, false)
                  }
                >
                  <FleetRail threadId={activeThreadId} railRef={fleetRailRef} />
                </PanelErrorBoundary>
              ))
            )}
          </div>
        </div>
      ) : null}

      {addProjectModalOpen ? (
        <PanelErrorBoundary
          panelName={t("Add Project")}
          overlay={true}
          onDismiss={closeAddProjectModal}
        >
          <AddProjectModal
            open={addProjectModalOpen}
            onClose={closeAddProjectModal}
            onProjectCreated={(projectId) => {
              useCockpitStore.getState().setSelectedProjectFilterId(projectId);
              palette.onStartDraft(projectId);
            }}
          />
        </PanelErrorBoundary>
      ) : null}

      {settingsModalOpen ? (
        <PanelErrorBoundary panelName={t("Settings")} overlay={true} onDismiss={closeSettingsModal}>
          <SettingsModal
            open={settingsModalOpen}
            tab={settingsModalTab}
            onTabChange={setSettingsModalTab}
            onClose={closeSettingsModal}
          />
        </PanelErrorBoundary>
      ) : null}

      {savingRoster ? (
        <PanelErrorBoundary
          panelName={t("Save as roster")}
          overlay
          onDismiss={() => useCockpitStore.getState().openSaveRosterDialog(null)}
        >
          <SaveRosterDialog />
        </PanelErrorBoundary>
      ) : null}

      {commandPaletteOpen ? (
        <PanelErrorBoundary
          panelName={t("Command Palette")}
          overlay={true}
          onDismiss={() => useCockpitStore.getState().setCommandPaletteOpen(false)}
        >
          <CommandPalette {...palette} />
        </PanelErrorBoundary>
      ) : null}

      {lightbox ? (
        <PanelErrorBoundary
          panelName={t("Image Lightbox")}
          overlay={true}
          onDismiss={onCloseLightbox}
        >
          <ImageLightbox
            key={lightbox.openId}
            images={lightbox.images}
            initialIndex={lightbox.initialIndex}
            onClose={onCloseLightbox}
            onOpenInEditor={(sourcePath) => {
              const state = useCockpitStore.getState();
              const currentThread =
                state.activeThread.projection?.thread ??
                (state.activeThreadId
                  ? (state.shell.threadsById[state.activeThreadId] ?? null)
                  : null);
              const projectRoot = currentThread
                ? (currentThread.worktreePath ??
                  state.shell.projectsById[currentThread.projectId]?.workspaceRoot ??
                  null)
                : null;
              const editor = resolvePreferredEditor(state.serverConfig.config?.availableEditors);
              void state
                .openInEditor({
                  editor,
                  cwd: sourcePath,
                  ...(projectRoot ? { projectRoot } : {}),
                })
                .catch(() => undefined);
            }}
          />
        </PanelErrorBoundary>
      ) : null}

      {contextMenu ? (
        <PanelErrorBoundary
          panelName={t("Menu")}
          overlay={true}
          onDismiss={closeContextMenu}
          resetKey={contextMenu.id}
        >
          <ContextMenu key={contextMenu.id} menu={contextMenu} />
        </PanelErrorBoundary>
      ) : null}
    </>
  );
}
