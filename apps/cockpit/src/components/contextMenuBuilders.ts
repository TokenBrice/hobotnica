import { canPinLibrary, rootSession } from "../state/chatWorkspace.ts";
import { newClientId, resolvePreferredEditor } from "../state/cockpitHelpers.ts";
import { stopStatus } from "../state/composerDispatch.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import type {
  ContextMenuItem,
  ContextMenuPayload,
  ThreadMenuReorder,
} from "../state/contextMenu.ts";
import { isThreadSettled } from "../state/shellReducer.ts";
import { selectActiveRun } from "../state/threadSync.ts";
import { toggleThreadLibrary } from "../state/workspaceCommands.ts";
import { readViewportWidth } from "../state/workspaceLayout.ts";
import { getCodeBlockSourceText } from "./MarkdownContent.tsx";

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

function buildCopySubmenu(opts: {
  readonly id: string;
  readonly title: string;
  readonly branch?: string | null | undefined;
  readonly cwd?: string | null | undefined;
}): ContextMenuItem {
  return {
    kind: "submenu",
    id: "copy",
    label: "Copy",
    items: [
      {
        kind: "action",
        id: "copy-id",
        label: "Thread ID",
        onSelect: () => copyTextToClipboard(opts.id),
      },
      {
        kind: "action",
        id: "copy-title",
        label: "Thread title",
        onSelect: () => copyTextToClipboard(opts.title || "Untitled thread"),
      },
      ...(opts.branch
        ? [
            {
              kind: "action" as const,
              id: "copy-branch",
              label: "Branch name",
              onSelect: () => copyTextToClipboard(opts.branch!),
            },
          ]
        : []),
      ...(opts.cwd
        ? [
            {
              kind: "action" as const,
              id: "copy-cwd",
              label: "Workspace path",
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
  readonly reorder?: ThreadMenuReorder | undefined;
}

const EMPTY_THREAD_MENU = { label: "Thread actions", items: [] };

function buildThreadMenu(
  state: CockpitState,
  options: ThreadMenuOptions,
): { readonly label: string; readonly items: ReadonlyArray<ContextMenuItem> } {
  const { threadId, reorder } = options;
  const shellThread = state.shell.threadsById[threadId] ?? null;
  const projection = rootSession(state, threadId).projection;
  const thread = shellThread ?? projection?.thread ?? null;
  if (!thread) return EMPTY_THREAD_MENU;

  const project = state.shell.projectsById[thread.projectId] ?? null;
  const settled = isThreadSettled(thread);
  const autoSettleEnabled = thread.autoSettleDisabledAt == null;
  const cwd = thread.worktreePath ?? project?.workspaceRoot ?? null;
  const isFilteredToProject = project !== null && state.selectedProjectFilterId === project.id;
  const activeRun = selectActiveRun(projection);
  const selectAfterFork = options.onSelect ?? state.selectThread;

  const dispatch = (cmd: Parameters<CockpitState["dispatchCommand"]>[0], after?: () => void) => {
    void state
      .dispatchCommand(cmd)
      .then(() => after?.())
      .catch(() => undefined);
  };

  const items: ContextMenuItem[] = [];
  if (options.onStartDraft) {
    const onStartDraft = options.onStartDraft;
    items.push(
      {
        kind: "action",
        id: "new-thread",
        label: project ? `New thread in ${project.title}` : "New thread",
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
        label: "Move to top",
        onSelect: () => reorder.onMove("top"),
      },
      { kind: "action", id: "move-up", label: "Move up", onSelect: () => reorder.onMove("up") },
    );
  }
  if (reorder?.canMoveDown) {
    items.push({
      kind: "action",
      id: "move-down",
      label: "Move down",
      onSelect: () => reorder.onMove("down"),
    });
  }

  items.push({
    kind: "action",
    id: "toggle-settle",
    label: settled ? "Move to active" : "Settle",
    onSelect: () =>
      dispatch(
        settled
          ? { type: "thread.unsettle", commandId: newClientId("cmd"), threadId, reason: "user" }
          : { type: "thread.settle", commandId: newClientId("cmd"), threadId },
      ),
  });
  items.push({ kind: "separator", id: "sep-edit" });
  if (options.onRename) {
    const onRename = options.onRename;
    items.push({
      kind: "action",
      id: "rename",
      label: "Rename thread",
      onSelect: () => onRename(threadId),
    });
  }
  items.push(
    {
      kind: "action",
      id: "regenerate-title",
      label: "Regenerate title",
      onSelect: () =>
        dispatch({
          type: "thread.metadata.update",
          commandId: newClientId("cmd"),
          threadId,
          regenerateTitle: true,
        }),
    },
    {
      kind: "action",
      id: "fork",
      label: "Fork thread",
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
      label: isFilteredToProject ? "Show all projects" : `Filter by ${project.title}`,
      onSelect: () => state.setSelectedProjectFilterId(isFilteredToProject ? null : project.id),
    });
  }
  items.push(
    {
      kind: "submenu",
      id: "auto-settle",
      label: "Auto-settle behavior",
      items: [
        {
          kind: "action",
          id: "auto-settle-on",
          label: "Auto-settle enabled",
          checked: autoSettleEnabled,
          onSelect: () =>
            dispatch({
              type: "thread.auto-settle.set",
              commandId: newClientId("cmd"),
              threadId,
              enabled: true,
            }),
        },
        {
          kind: "action",
          id: "auto-settle-off",
          label: "Keep active",
          checked: !autoSettleEnabled,
          onSelect: () =>
            dispatch({
              type: "thread.auto-settle.set",
              commandId: newClientId("cmd"),
              threadId,
              enabled: false,
            }),
        },
      ],
    },
    { kind: "separator", id: "sep-tools" },
  );
  if (cwd) {
    items.push({
      kind: "action",
      id: "open-editor",
      label: "Open workspace in editor",
      onSelect: () => {
        const editor = resolvePreferredEditor(state.serverConfig.config?.availableEditors);
        void state.openInEditor({ editor, cwd }).catch(() => undefined);
      },
    });
  }
  items.push(buildCopySubmenu({ id: threadId, title: thread.title, branch: thread.branch, cwd }));

  if (activeRun) {
    const stopping = stopStatus(state, projection, activeRun) !== null;
    items.push(
      { kind: "separator", id: "sep-run" },
      {
        kind: "action",
        id: "stop",
        label: stopping ? "Stopping..." : "Stop",
        disabled: stopping,
        onSelect: () => void state.stopRun(threadId, activeRun.id),
      },
      {
        kind: "action",
        id: "force-stop",
        label: "Force stop",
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
        label: "Delete",
        danger: true,
        onSelect: () => onRequestDelete(threadId),
      },
    );
  }

  return {
    label: `Actions for ${thread.title || "thread"}`,
    items: normalizeContextMenuItems(items),
  };
}

function findMessageText(state: CockpitState, messageItemId: string | null): string {
  const projection = state.activeThread.projection;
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

export function resolveContextMenuContent(payload: ContextMenuPayload): {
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
      return buildThreadMenu(useCockpitStore.getState(), {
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
        const title = remoteTitle || "Untitled thread";
        const project = remoteProject ? (state.shell.projectsById[remoteProject] ?? null) : null;
        const isFilteredToProject =
          project !== null && state.selectedProjectFilterId === project.id;
        return {
          label: `Actions for ${title}`,
          items: normalizeContextMenuItems([
            {
              kind: "action",
              id: "open-thread",
              label: "Open thread",
              onSelect: () => payload.onSelect(remoteId),
            },
            ...(project
              ? [
                  {
                    kind: "action" as const,
                    id: "filter-project",
                    label: isFilteredToProject ? "Show all projects" : `Filter by ${project.title}`,
                    onSelect: () =>
                      state.setSelectedProjectFilterId(isFilteredToProject ? null : project.id),
                  },
                ]
              : []),
            { kind: "separator", id: "sep-copy" },
            buildCopySubmenu({ id: remoteId, title }),
          ]),
        };
      }

      const threadId = threadCard ?? settledThreadRow;
      if (!threadId) return EMPTY_THREAD_MENU;
      return buildThreadMenu(state, {
        threadId,
        onSelect: payload.onSelect,
        onStartDraft: payload.onStartDraft,
        onRename: payload.onRename,
        onRequestDelete: payload.onRequestDelete,
        reorder: payload.reorder,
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
        const rawText = findMessageText(state, messageEl.getAttribute("data-message-item-id"));
        const codeBlockEl = payload.target?.closest("[data-code-block]") ?? null;
        const codeBlockText =
          getCodeBlockSourceText(codeBlockEl)?.trim() ||
          payload.target?.closest("pre")?.textContent?.trim() ||
          "";
        const linkHref = payload.target?.closest("a[href]")?.getAttribute("href") ?? "";
        const copyLabel = messageRole === "user" ? "Copy message" : "Copy response";

        const messageItems: ContextMenuItem[] = [];
        if (selectedText.length > 0) {
          messageItems.push({
            kind: "action",
            id: "copy-selection",
            label: "Copy selection",
            shortcut: "Ctrl+C",
            onSelect: () => copyTextToClipboard(selectedText),
          });
        }
        if (codeBlockText.length > 0) {
          messageItems.push({
            kind: "action",
            id: "copy-code",
            label: "Copy code block",
            onSelect: () => copyTextToClipboard(codeBlockText),
          });
        }
        if (linkHref.length > 0) {
          messageItems.push({
            kind: "action",
            id: "copy-link",
            label: "Copy link",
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
          label: "Message actions",
          items: normalizeContextMenuItems(messageItems),
        };
      }

      const libraryVisible =
        state.navOverlayOpen ||
        (state.activeLens === "synapse" &&
          canPinLibrary(readViewportWidth(), state.workspace) &&
          !payload.isDesktopSidebarCollapsed);
      return {
        label: "Workspace actions",
        items: normalizeContextMenuItems([
          ...(selectedText.length > 0
            ? [
                {
                  kind: "action" as const,
                  id: "copy-selection",
                  label: "Copy",
                  shortcut: "Ctrl+C",
                  onSelect: () => copyTextToClipboard(selectedText),
                },
                { kind: "separator" as const, id: "sep-copy" },
              ]
            : []),
          {
            kind: "action",
            id: "new-thread",
            label: "New thread",
            onSelect: () => payload.onStartDraft(state.selectedProjectFilterId),
          },
          {
            kind: "action",
            id: "command-palette",
            label: "Command palette",
            shortcut: "Ctrl+K",
            onSelect: () => state.setCommandPaletteOpen(true),
          },
          {
            kind: "action",
            id: "toggle-sidebar",
            label: libraryVisible ? "Hide sidebar" : "Show sidebar",
            shortcut: "Ctrl+B",
            onSelect: () => toggleThreadLibrary(useCockpitStore.getState()),
          },
          { kind: "separator", id: "sep-settings" },
          {
            kind: "action",
            id: "settings",
            label: "Settings",
            shortcut: "Ctrl+,",
            onSelect: () => state.openSettingsModal("general"),
          },
          {
            kind: "action",
            id: "shortcuts",
            label: "Keyboard shortcuts",
            onSelect: () => state.openSettingsModal("keybindings"),
          },
        ]),
      };
    }
  }
}
