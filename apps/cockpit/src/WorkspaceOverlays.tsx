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
  resolvePreferredEditor,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "./state/cockpitHelpers.ts";
import { useCockpitStore } from "./state/cockpitStore.ts";
import { closeContextMenu, useContextMenuState } from "./state/contextMenu.ts";
import { handleModalFocusTrap, useRestoreFocus } from "./state/modalFocusTrap.ts";
import { isCouncilInspection } from "./state/store/attentionSlice.ts";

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

export interface LightboxState {
  readonly openId: number;
  readonly images: ReadonlyArray<LightboxImage>;
  readonly index: number;
}

export interface WorkspaceOverlaysProps {
  readonly activeThreadId: string | null;
  readonly workspace: ComponentProps<typeof ReplacePaneDialog>["workspace"];
  readonly split: boolean;
  readonly focusing: boolean;
  readonly fleetVisible: boolean;
  readonly isHalfTile: boolean;
  readonly showNavOverlay: boolean;
  readonly showFleetOverlay: boolean;
  readonly showInspectorOverlay: boolean;
  readonly isModalOverlayOpen: boolean;
  readonly adding: boolean;
  readonly stage: ReactNode;
  readonly addProjectModalOpen: boolean;
  readonly settingsModalOpen: boolean;
  readonly savingRoster: boolean;
  readonly commandPaletteOpen: boolean;
  readonly lightbox: LightboxState | null;
  readonly navSearchRef: RefObject<HTMLInputElement | null>;
  readonly fleetRailRef: RefObject<HTMLElement | null>;
  readonly inspectorRef: RefObject<HTMLElement | null>;
  readonly disarmPaletteRef: RefObject<(() => void) | null>;
  readonly workspaceActions: ComponentProps<typeof CommandPalette>["workspaceActions"];
  readonly onWorkspaceContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => void;
  readonly onOpenNav: () => void;
  readonly onCloseNav: () => void;
  readonly onOpenBeside: (id: string | null) => void;
  readonly onPickPane: (id: string | null) => void;
  readonly onStartDraft: (projectId?: string | null) => void;
  readonly onSelectDraftProject: (projectId: string | null) => void;
  readonly onOpenModelPicker: () => void;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onCloseLightbox: () => void;
  readonly onForwardedShortcut: (shortcut: ForwardedShortcutEvent) => void;
  readonly onFocusComposerAfterRender: (threadId: string | null) => void;
}

export function WorkspaceOverlays({
  activeThreadId,
  workspace,
  split,
  focusing,
  fleetVisible,
  isHalfTile,
  showNavOverlay,
  showFleetOverlay,
  showInspectorOverlay,
  isModalOverlayOpen,
  adding,
  stage,
  addProjectModalOpen,
  settingsModalOpen,
  savingRoster,
  commandPaletteOpen,
  lightbox,
  navSearchRef,
  fleetRailRef,
  inspectorRef,
  disarmPaletteRef,
  workspaceActions,
  onWorkspaceContextMenu,
  onOpenNav,
  onCloseNav,
  onOpenBeside,
  onPickPane,
  onStartDraft,
  onSelectDraftProject,
  onOpenModelPicker,
  onOpenImage,
  onCloseLightbox,
  onForwardedShortcut,
  onFocusComposerAfterRender,
}: WorkspaceOverlaysProps) {
  const t = useT("shell");
  const contextMenu = useContextMenuState();
  const fleetOverlayDialogRef = useRef<HTMLDivElement | null>(null);
  const inspectorOverlayDialogRef = useRef<HTMLDivElement | null>(null);

  useRestoreFocus(showFleetOverlay, fleetOverlayDialogRef);
  useRestoreFocus(showInspectorOverlay, inspectorOverlayDialogRef);

  const councilInspection = useCockpitStore(isCouncilInspection);
  const settingsModalTab = useCockpitStore((state) => state.settingsModalTab);
  const selectThread = useCockpitStore((state) => state.selectThread);
  const setNavOverlayOpen = useCockpitStore((state) => state.setNavOverlayOpen);
  const setSelectedProjectFilterId = useCockpitStore((state) => state.setSelectedProjectFilterId);
  const closeAddProjectModal = useCockpitStore((state) => state.closeAddProjectModal);
  const closeSettingsModal = useCockpitStore((state) => state.closeSettingsModal);
  const setSettingsModalTab = useCockpitStore((state) => state.setSettingsModalTab);

  return (
    <>
      {workspace.replacement ? <ReplacePaneDialog workspace={workspace} /> : null}

      {showNavOverlay ? (
        <div
          inert={isModalOverlayOpen}
          aria-hidden={isModalOverlayOpen || undefined}
          onContextMenu={onWorkspaceContextMenu}
        >
          <PanelErrorBoundary
            panelName={t("Navigation")}
            placement="left-rail"
            overlay={true}
            onDismiss={() => setNavOverlayOpen(false)}
          >
            <NavRail
              onOpenBeside={adding ? onPickPane : onOpenBeside}
              choosingPane={adding}
              searchInputRef={navSearchRef}
              onStartDraft={
                adding
                  ? (projectId) => {
                      if (!workspace.order.includes(null)) {
                        onSelectDraftProject(projectId ?? null);
                      }
                      onPickPane(null);
                    }
                  : onStartDraft
              }
              isOverlay={true}
              onCloseOverlay={onCloseNav}
            />
          </PanelErrorBoundary>
        </div>
      ) : null}

      {showFleetOverlay && activeThreadId ? (
        <div
          data-right-panel-overlay="fleet"
          inert={isModalOverlayOpen}
          aria-hidden={isModalOverlayOpen || undefined}
          onContextMenu={onWorkspaceContextMenu}
          className="fixed inset-0 z-[var(--z-drawer)] flex justify-end bg-[var(--surface-scrim)]"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              useCockpitStore.getState().setFleetRailOpen(activeThreadId, false);
            }
          }}
          onKeyDown={(event) => {
            handleModalFocusTrap(event, fleetOverlayDialogRef.current);
          }}
        >
          <div
            ref={fleetOverlayDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={t("Fleet rail")}
            style={split ? { width: "min(94vw, 600px)" } : undefined}
            tabIndex={-1}
            className="flex h-full w-[min(92vw,380px)] flex-col border-l border-[var(--hairline-strong)] bg-[var(--surface-rail)] shadow-[var(--shadow-dialog)] focus:outline-none"
          >
            {stage ?? (
              <PanelErrorBoundary
                panelName={t("Fleet Rail")}
                placement="rail"
                onDismiss={() => useCockpitStore.getState().setFleetRailOpen(activeThreadId, false)}
              >
                <FleetRail threadId={activeThreadId} railRef={fleetRailRef} />
              </PanelErrorBoundary>
            )}
          </div>
        </div>
      ) : null}

      {showInspectorOverlay ? (
        <div
          data-right-panel-overlay="inspector"
          inert={isModalOverlayOpen}
          aria-hidden={isModalOverlayOpen || undefined}
          onContextMenu={onWorkspaceContextMenu}
          className="fixed inset-0 z-[var(--z-drawer)] flex justify-end bg-[var(--surface-scrim)]"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              const state = useCockpitStore.getState();
              if (isCouncilInspection(state)) return state.returnToInterruptedWork();
              state.inspectSubagent(null);
              if (state.halfTileMode === "inspect") {
                state.setHalfTileMode("orchestrate");
              }
              if (isHalfTile && activeThreadId) {
                state.setFleetRailOpen(activeThreadId, false);
              }
            }
          }}
          onKeyDown={(event) => {
            handleModalFocusTrap(event, inspectorOverlayDialogRef.current);
          }}
        >
          <div
            ref={inspectorOverlayDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={t("Live child inspector")}
            tabIndex={-1}
            className="flex h-full w-[min(92vw,380px)] flex-col border-l border-[var(--hairline-strong)] bg-[var(--surface-rail)] shadow-[var(--shadow-dialog)] focus:outline-none"
          >
            <PanelErrorBoundary
              panelName={t("Live Child Inspector")}
              placement="rail"
              onDismiss={() => useCockpitStore.getState().inspectSubagent(null)}
            >
              <LiveChildInspector
                inspectorRef={inspectorRef}
                showNavToggle={false}
                onOpenNav={onOpenNav}
                backLabel={
                  councilInspection
                    ? t("Council")
                    : (
                          focusing
                            ? workspace.focusFleetOpen
                            : split
                              ? workspace.fleetDrawer
                              : fleetVisible
                        )
                      ? t("Fleet")
                      : t("Chat")
                }
                onBack={() => {
                  const state = useCockpitStore.getState();
                  if (isCouncilInspection(state)) return state.returnToInterruptedWork();
                  state.inspectSubagent(null);
                  if (state.halfTileMode === "inspect") {
                    state.setHalfTileMode("orchestrate");
                  }
                }}
                onOpenImage={onOpenImage}
                onForwardedShortcut={onForwardedShortcut}
              />
            </PanelErrorBoundary>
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
              setSelectedProjectFilterId(projectId);
              onSelectDraftProject(projectId);
              selectThread(null);
              onFocusComposerAfterRender(null);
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
          <CommandPalette
            disarmRef={disarmPaletteRef}
            workspaceActions={workspaceActions}
            onStartDraft={onStartDraft}
            onOpenModelPicker={onOpenModelPicker}
          />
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
            initialIndex={lightbox.index}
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
