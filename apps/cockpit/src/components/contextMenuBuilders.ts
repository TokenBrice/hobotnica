import type { WireOrchestrationV2ChiefOfStaffScope } from "@hobotnica/contracts/cockpitWireTypes";

import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import { getT, type Translator } from "../i18n/index.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import {
  isGitHobotnicaAvailable,
  newClientId,
  resolvePreferredEditor,
} from "../state/cockpitHelpers.ts";
import { stopStatus } from "../state/composerDispatch.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import type {
  ContextMenuItem,
  ContextMenuPayload,
  ThreadMenuMissionFilter,
  ThreadMenuReorder,
} from "../state/contextMenu.ts";
import {
  findOtherChiefOfStaff,
  isListedOrchestratorThread,
  isThreadSettled,
} from "../state/shellReducer.ts";
import { selectActiveRun } from "../state/threadSync.ts";
import { reportCommandFailure } from "../state/useThreadDispatch.ts";
import { toggleThreadLibrary } from "../state/workspaceCommands.ts";
import { canPinLibrary, readViewportWidth } from "../state/workspaceLayout.ts";
import { getCodeBlockSourceText } from "./codeBlockTextRegistry.ts";

function copyTextToClipboard(text: string): void {
  try {
    const result = globalThis.navigator?.clipboard?.writeText(text);
    void Promise.resolve(result).catch(() => undefined);
  } catch {
    // Clipboard write may be unavailable in restricted browser contexts.
  }
}

export function normalizeContextMenuItems(
  items: ReadonlyArray<ContextMenuItem>,
): ReadonlyArray<ContextMenuItem> {
  const normalized: ContextMenuItem[] = [];
  for (const item of items) {
    if (item.kind === "separator") {
      if (normalized.length === 0 || normalized.at(-1)?.kind === "separator") {
        continue;
      }
      normalized.push(item);
      continue;
    }
    if (item.kind === "submenu") {
      const children = normalizeContextMenuItems(item.items);
      if (children.length === 0) continue;
      normalized.push({ ...item, items: children });
      continue;
    }
    normalized.push(item);
  }
  while (normalized.at(-1)?.kind === "separator") {
    normalized.pop();
  }
  return normalized;
}

function buildCopySubmenu(
  t: Translator,
  opts: {
    readonly id: string;
    readonly title: string;
    readonly branch?: string | null | undefined;
    readonly cwd?: string | null | undefined;
  },
): ContextMenuItem {
  return {
    kind: "submenu",
    id: "copy",
    label: t("Copy"),
    items: [
      {
        kind: "action",
        id: "copy-id",
        label: t("Thread ID"),
        onSelect: () => copyTextToClipboard(opts.id),
      },
      {
        kind: "action",
        id: "copy-title",
        label: t("Thread title"),
        onSelect: () => copyTextToClipboard(opts.title || "Untitled thread"),
      },
      ...(opts.branch
        ? [
            {
              kind: "action" as const,
              id: "copy-branch",
              label: t("Branch name"),
              onSelect: () => copyTextToClipboard(opts.branch!),
            },
          ]
        : []),
      ...(opts.cwd
        ? [
            {
              kind: "action" as const,
              id: "copy-cwd",
              label: t("Workspace path"),
              onSelect: () => copyTextToClipboard(opts.cwd!),
            },
          ]
        : []),
    ],
  };
}

type CockpitState = ReturnType<typeof useCockpitStore.getState>;

interface ThreadMenuOptions {
  readonly threadId: string;
  readonly onSelect?: ((threadId: string) => void) | undefined;
  readonly onStartDraft?: ((projectId?: string | null) => void) | undefined;
  readonly onRename?: ((threadId: string) => void) | undefined;
  readonly onRequestDelete?: ((threadId: string) => void) | undefined;
  readonly onRequestChiefOfStaffReplace?:
    | ((threadId: string, scope: WireOrchestrationV2ChiefOfStaffScope) => void)
    | undefined;
  readonly reorder?: ThreadMenuReorder | undefined;
  readonly missionFilter?: ThreadMenuMissionFilter | undefined;
}

function emptyThreadMenu(t: Translator) {
  return { label: t("Thread actions"), items: [] };
}

function buildThreadMenu(
  t: Translator,
  state: CockpitState,
  options: ThreadMenuOptions,
): { readonly label: string; readonly items: ReadonlyArray<ContextMenuItem> } {
  const { threadId } = options;
  const shellThread = state.shell.threadsById[threadId] ?? null;
  const projection = rootSession(state, threadId).projection;
  const thread = shellThread ?? projection?.thread ?? null;
  if (!thread) return emptyThreadMenu(t);

  const project = state.shell.projectsById[thread.projectId] ?? null;
  const settled = isThreadSettled(thread);
  const chiefScope = thread.chiefOfStaffScope ?? null;
  // The server rejects moving a pinned Chief of Staff.
  const reorder = chiefScope === null ? options.reorder : undefined;
  const autoSettleEnabled = thread.autoSettleDisabledAt == null;
  const cwd = thread.worktreePath ?? project?.workspaceRoot ?? null;
  const isFilteredToProject = project !== null && state.selectedProjectFilterId === project.id;
  const activeRun = selectActiveRun(projection);
  const selectAfterFork = options.onSelect ?? state.selectThread;

  const dispatch = (
    cmd: Parameters<CockpitState["dispatchCommand"]>[0],
    actionLabel: string,
    after?: () => void,
  ) => {
    void state
      .dispatchCommand(cmd)
      .then(() => after?.())
      .catch((error: unknown) => reportCommandFailure(actionLabel, error));
  };

  const items: ContextMenuItem[] = [];
  if (options.onStartDraft) {
    const onStartDraft = options.onStartDraft;
    items.push(
      {
        kind: "action",
        id: "new-thread",
        label: project ? t("New thread in {project}", { project: project.title }) : t("New thread"),
        onSelect: () => onStartDraft(project?.id ?? null),
      },
      { kind: "separator", id: "sep-new" },
    );
  }

  if (reorder?.canMoveUp) {
    items.push(
      {
        kind: "action",
        id: "move-top",
        label: t("Move to top"),
        onSelect: () => reorder.onMove("top"),
      },
      {
        kind: "action",
        id: "move-up",
        label: t("Move up"),
        onSelect: () => reorder.onMove("up"),
      },
    );
  }
  if (reorder?.canMoveDown) {
    items.push({
      kind: "action",
      id: "move-down",
      label: t("Move down"),
      onSelect: () => reorder.onMove("down"),
    });
  }

  items.push({
    kind: "action",
    id: "toggle-settle",
    label: settled ? t("Move to active") : t("Settle"),
    onSelect: () =>
      dispatch(
        settled
          ? { type: "thread.unsettle", commandId: newClientId("cmd"), threadId, reason: "user" }
          : { type: "thread.settle", commandId: newClientId("cmd"), threadId },
        settled ? "move thread to active" : "settle thread",
      ),
  });
  items.push({ kind: "separator", id: "sep-edit" });
  if (options.onRename) {
    const onRename = options.onRename;
    items.push({
      kind: "action",
      id: "rename",
      label: t("Rename thread"),
      onSelect: () => onRename(threadId),
    });
  }
  items.push(
    {
      kind: "action",
      id: "regenerate-title",
      label: t("Regenerate title"),
      onSelect: () =>
        dispatch(
          {
            type: "thread.metadata.update",
            commandId: newClientId("cmd"),
            threadId,
            regenerateTitle: true,
          },
          "regenerate thread title",
        ),
    },
    {
      kind: "action",
      id: "fork",
      label: t("Fork thread"),
      onSelect: () => {
        const targetThreadId = newClientId("thread");
        dispatch(
          {
            type: "thread.fork",
            createdBy: "user",
            creationSource: "web",
            commandId: newClientId("cmd"),
            sourceThreadId: threadId,
            targetThreadId,
            sourcePoint: { type: "latest_stable" },
          },
          "fork thread",
          () => {
            const current = useCockpitStore.getState();
            if (current.activeThreadId === state.activeThreadId) selectAfterFork(targetThreadId);
            else current.addBackgroundThread(targetThreadId);
          },
        );
      },
    },
  );
  if (project) {
    items.push({
      kind: "action",
      id: "filter-project",
      label: isFilteredToProject
        ? t("Show all projects")
        : t("Filter by {project}", { project: project.title }),
      onSelect: () => state.setSelectedProjectFilterId(isFilteredToProject ? null : project.id),
    });
  }
  const { missionFilter } = options;
  if (chiefScope !== null && missionFilter) {
    items.push({
      kind: "action",
      id: "filter-missions",
      label: missionFilter.active
        ? t("Clear missions filter")
        : t("Filter to missions from {title}", { title: thread.title || t("Untitled thread") }),
      onSelect: missionFilter.onToggle,
    });
  }
  if (isListedOrchestratorThread(thread)) {
    const chiefItem = (
      scope: WireOrchestrationV2ChiefOfStaffScope,
      label: string,
      replaceLabel: (title: string) => string,
    ): ContextMenuItem => {
      const findHolder = () => {
        const { threadsById } = useCockpitStore.getState().shell;
        return findOtherChiefOfStaff(threadsById, threadsById[threadId] ?? thread, scope);
      };
      const id = `chief-of-staff-${scope}`;
      const set = () => void state.setThreadChiefOfStaff(threadId, scope);
      const requestReplace = options.onRequestChiefOfStaffReplace;
      if (requestReplace) {
        return {
          kind: "action",
          id,
          label,
          onSelect: () => (findHolder() === null ? set() : requestReplace(threadId, scope)),
        };
      }
      // Without a row to confirm in, naming the current holder in a submenu is the confirmation.
      const holder = findHolder();
      // The slot can change hands while the menu is open; never replace a holder it did not name.
      const setIfConfirmed = () => {
        const liveHolder = findHolder();
        if (liveHolder === null || liveHolder.id === holder?.id) {
          set();
          return;
        }
        state.setLastError(
          t(
            "The Chief of Staff role changed before you confirmed. {title} holds it now, so nothing was replaced.",
            { title: liveHolder.title || t("Untitled thread") },
          ),
        );
      };
      if (holder === null) return { kind: "action", id, label, onSelect: setIfConfirmed };
      return {
        kind: "submenu",
        id,
        label,
        items: [
          {
            kind: "action",
            id: `${id}-replace`,
            label: replaceLabel(holder.title || t("Untitled thread")),
            onSelect: setIfConfirmed,
          },
        ],
      };
    };
    if (chiefScope !== "project") {
      items.push(
        chiefItem("project", t("Set as Project Chief of Staff"), (title) =>
          t("Replace {title} as Project Chief of Staff?", { title }),
        ),
      );
    }
    if (chiefScope !== "global") {
      items.push(
        chiefItem("global", t("Set as Global Chief of Staff"), (title) =>
          t("Replace {title} as Global Chief of Staff?", { title }),
        ),
      );
    }
    if (chiefScope !== null) {
      items.push({
        kind: "action",
        id: "chief-of-staff-remove",
        label: t("Remove Chief of Staff"),
        onSelect: () => void state.setThreadChiefOfStaff(threadId, null),
      });
    }
  }
  // The Chief of Staff never settles automatically, so the setting would do nothing.
  if (chiefScope === null) {
    items.push({
      kind: "submenu",
      id: "auto-settle",
      label: t("Auto-settle behavior"),
      items: [
        {
          kind: "action",
          id: "auto-settle-on",
          label: t("Auto-settle enabled"),
          checked: autoSettleEnabled,
          onSelect: () =>
            dispatch(
              {
                type: "thread.auto-settle.set",
                commandId: newClientId("cmd"),
                threadId,
                enabled: true,
              },
              "update auto-settle setting",
            ),
        },
        {
          kind: "action",
          id: "auto-settle-off",
          label: t("Keep active"),
          checked: !autoSettleEnabled,
          onSelect: () =>
            dispatch(
              {
                type: "thread.auto-settle.set",
                commandId: newClientId("cmd"),
                threadId,
                enabled: false,
              },
              "update auto-settle setting",
            ),
        },
      ],
    });
  }
  items.push({ kind: "separator", id: "sep-tools" });
  if (cwd) {
    items.push({
      kind: "action",
      id: "open-editor",
      label: t("Open workspace in editor"),
      onSelect: () => {
        const editor = resolvePreferredEditor(state.serverConfig.config?.availableEditors);
        void state.openInEditor({ editor, cwd }).catch(() => undefined);
      },
    });
    if (isGitHobotnicaAvailable(state.serverConfig.config?.availableEditors)) {
      const primaryPrNumber =
        thread.pullRequests?.[0]?.number ??
        thread.linkedPullRequest?.number ??
        thread.branchPullRequest?.number;
      items.push({
        kind: "action",
        id: "open-in-githobotnica",
        label: t("Open in GitHobotnica"),
        onSelect: () => {
          void state
            .openInEditor({
              editor: "githobotnica",
              cwd,
              ...(thread.branch ? { branch: thread.branch } : {}),
              ...(primaryPrNumber !== undefined ? { prNumber: primaryPrNumber } : {}),
              threadId,
            })
            .catch(() => undefined);
        },
      });
    }
  }
  items.push(
    buildCopySubmenu(t, { id: threadId, title: thread.title, branch: thread.branch, cwd }),
  );

  if (activeRun) {
    const stopping = stopStatus(state, projection, activeRun) !== null;
    items.push(
      { kind: "separator", id: "sep-run" },
      {
        kind: "action",
        id: "stop",
        label: stopping ? t("Stopping...") : t("Stop"),
        disabled: stopping,
        onSelect: () => void state.stopRun(threadId, activeRun.id),
      },
      {
        kind: "action",
        id: "force-stop",
        label: t("Force stop"),
        danger: true,
        disabled: state.pendingStops.get(activeRun.id) === "force",
        onSelect: () => void state.stopRun(threadId, activeRun.id, "force"),
      },
    );
  }

  if (options.onRequestDelete) {
    const onRequestDelete = options.onRequestDelete;
    items.push(
      { kind: "separator", id: "sep-delete" },
      {
        kind: "action",
        id: "delete",
        label: t("Delete"),
        danger: true,
        onSelect: () => onRequestDelete(threadId),
      },
    );
  }

  return {
    label: t("Actions for {title}", { title: thread.title || t("thread") }),
    items: normalizeContextMenuItems(items),
  };
}

function findMessageText(
  state: CockpitState,
  messageItemId: string | null,
  paneThreadId: string | null = null,
): string {
  const projection =
    paneThreadId !== null && paneThreadId !== "draft"
      ? rootSession(state, paneThreadId).projection
      : state.activeThread.projection;
  if (!projection || messageItemId === null) return "";
  const isMessage = (entry: (typeof projection.turnItems)[number]) =>
    entry.id === messageItemId &&
    (entry.type === "user_message" || entry.type === "assistant_message");
  // Forks render inherited parent messages that only exist in visibleTurnItems.
  const matched =
    projection.visibleTurnItems?.find((row) => isMessage(row.item))?.item ??
    projection.turnItems?.find(isMessage);
  return matched && (matched.type === "user_message" || matched.type === "assistant_message")
    ? matched.text
    : "";
}

export function resolveContextMenuContent(
  payload: ContextMenuPayload,
  t: Translator = getT("palette"),
): {
  readonly label: string;
  readonly items: ReadonlyArray<ContextMenuItem>;
} {
  switch (payload.kind) {
    case "custom":
      return {
        label: payload.label,
        items: normalizeContextMenuItems(payload.items),
      };

    case "thread":
      return buildThreadMenu(t, useCockpitStore.getState(), {
        threadId: payload.threadId,
        onRename: payload.onRename,
      });

    case "nav-row": {
      const state = useCockpitStore.getState();
      const {
        threadCard,
        settledThreadRow,
        remoteActiveRow,
        remoteSettledRow,
        remoteTitle,
        remoteProject,
      } = payload.rowEl.dataset;
      const remoteId = remoteActiveRow ?? remoteSettledRow;
      if (remoteId) {
        // The copied title keeps its English fallback; only the menu label is localized.
        const title = remoteTitle || "Untitled thread";
        const project = remoteProject ? (state.shell.projectsById[remoteProject] ?? null) : null;
        const isFilteredToProject =
          project !== null && state.selectedProjectFilterId === project.id;
        return {
          label: t("Actions for {title}", { title: remoteTitle || t("Untitled thread") }),
          items: normalizeContextMenuItems([
            {
              kind: "action",
              id: "open-thread",
              label: t("Open thread"),
              onSelect: () => payload.onSelect(remoteId),
            },
            ...(project
              ? [
                  {
                    kind: "action" as const,
                    id: "filter-project",
                    label: isFilteredToProject
                      ? t("Show all projects")
                      : t("Filter by {project}", { project: project.title }),
                    onSelect: () =>
                      state.setSelectedProjectFilterId(isFilteredToProject ? null : project.id),
                  },
                ]
              : []),
            { kind: "separator", id: "sep-copy" },
            buildCopySubmenu(t, { id: remoteId, title }),
          ]),
        };
      }

      const threadId = threadCard ?? settledThreadRow;
      if (!threadId) return emptyThreadMenu(t);
      return buildThreadMenu(t, state, {
        threadId,
        onSelect: payload.onSelect,
        onStartDraft: payload.onStartDraft,
        onRename: payload.onRename,
        onRequestDelete: payload.onRequestDelete,
        onRequestChiefOfStaffReplace: payload.onRequestChiefOfStaffReplace,
        reorder: payload.reorder,
        missionFilter: payload.missionFilter,
      });
    }

    case "workspace": {
      const state = useCockpitStore.getState();
      const selectedText = (() => {
        try {
          return globalThis.window?.getSelection?.()?.toString().trim() ?? "";
        } catch {
          return "";
        }
      })();
      const messageEl = payload.target?.closest("[data-message-item-id]");
      if (messageEl) {
        const messageRole = messageEl.getAttribute("data-message-role");
        const paneThreadId =
          messageEl.closest("[data-chat-pane]")?.getAttribute("data-chat-pane") ?? null;
        const rawText = findMessageText(
          state,
          messageEl.getAttribute("data-message-item-id"),
          paneThreadId,
        );
        const codeBlockEl = payload.target?.closest("[data-code-block]") ?? null;
        const codeBlockText =
          getCodeBlockSourceText(codeBlockEl)?.trim() ||
          payload.target?.closest("pre")?.textContent?.trim() ||
          "";
        const linkHref = payload.target?.closest("a[href]")?.getAttribute("href") ?? "";
        const copyLabel = messageRole === "user" ? t("Copy message") : t("Copy response");

        const messageItems: ContextMenuItem[] = [];
        if (selectedText.length > 0) {
          messageItems.push({
            kind: "action",
            id: "copy-selection",
            label: t("Copy selection"),
            shortcut: "Ctrl+C",
            onSelect: () => copyTextToClipboard(selectedText),
          });
        }
        if (codeBlockText.length > 0) {
          messageItems.push({
            kind: "action",
            id: "copy-code",
            label: t("Copy code block"),
            onSelect: () => copyTextToClipboard(codeBlockText),
          });
        }
        if (linkHref.length > 0) {
          messageItems.push({
            kind: "action",
            id: "copy-link",
            label: t("Copy link"),
            onSelect: () => copyTextToClipboard(linkHref),
          });
        }
        if (messageItems.length > 0 && rawText.length > 0) {
          messageItems.push({ kind: "separator", id: "sep-full" });
        }
        if (rawText.length > 0) {
          messageItems.push({
            kind: "action",
            id: "copy-full",
            label: copyLabel,
            onSelect: () => copyTextToClipboard(rawText),
          });
        }
        return {
          label: t("Message actions"),
          items: normalizeContextMenuItems(messageItems),
        };
      }

      const libraryVisible =
        state.navOverlayOpen ||
        (state.activeLens === "synapse" &&
          canPinLibrary(readViewportWidth(), state.workspace) &&
          !payload.isDesktopSidebarCollapsed);
      return {
        label: t("Workspace actions"),
        items: normalizeContextMenuItems([
          ...(selectedText.length > 0
            ? [
                {
                  kind: "action" as const,
                  id: "copy-selection",
                  label: t("Copy"),
                  shortcut: "Ctrl+C",
                  onSelect: () => copyTextToClipboard(selectedText),
                },
                { kind: "separator" as const, id: "sep-copy" },
              ]
            : []),
          {
            kind: "action",
            id: "new-thread",
            label: t("New thread"),
            onSelect: () => payload.onStartDraft(state.selectedProjectFilterId),
          },
          {
            kind: "action",
            id: "command-palette",
            label: t("Command palette"),
            shortcut: SHORTCUT.palette,
            onSelect: () => state.setCommandPaletteOpen(true),
          },
          {
            kind: "action",
            id: "toggle-sidebar",
            label: libraryVisible ? t("Hide sidebar") : t("Show sidebar"),
            shortcut: SHORTCUT.threads,
            onSelect: () => toggleThreadLibrary(useCockpitStore.getState()),
          },
          { kind: "separator", id: "sep-settings" },
          {
            kind: "action",
            id: "settings",
            label: t("Settings"),
            shortcut: SHORTCUT.settings,
            onSelect: () => state.openSettingsModal("general"),
          },
          {
            kind: "action",
            id: "shortcuts",
            label: t("Keyboard shortcuts"),
            onSelect: () => state.openSettingsModal("keybindings"),
          },
        ]),
      };
    }
  }
}
