import { newClientId, resolvePreferredEditor } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import type { ContextMenuItem, ContextMenuPayload } from "../state/contextMenu.ts";
import { isThreadSettled } from "../state/shellReducer.ts";
import { topOfPinnedOrderKey } from "../state/threadOrder.ts";
import { selectActiveRun } from "../state/threadSync.ts";
import { SIDEBAR_OVERLAY_BREAKPOINT_PX, readViewportWidth } from "../state/workspaceLayout.ts";
import { getCodeBlockSourceText } from "./MarkdownContent.tsx";

export interface SnoozePreset {
  readonly id: string;
  readonly label: string;
  readonly snoozedUntil: string;
}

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

export function computeSnoozePresets(nowMs = Date.now()): ReadonlyArray<SnoozePreset> {
  const oneHour = new Date(nowMs + 60 * 60 * 1_000);
  const fourHours = new Date(nowMs + 4 * 60 * 60 * 1_000);

  const tomorrow = new Date(nowMs);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  if (tomorrow.getTime() <= nowMs) {
    tomorrow.setDate(tomorrow.getDate() + 1);
  }

  const nextMonday = new Date(nowMs);
  const day = nextMonday.getDay();
  const daysUntilMonday = day === 1 ? 7 : (8 - day) % 7;
  nextMonday.setDate(nextMonday.getDate() + daysUntilMonday);
  nextMonday.setHours(9, 0, 0, 0);

  return [
    { id: "1h", label: "For 1 hour", snoozedUntil: oneHour.toISOString() },
    { id: "4h", label: "For 4 hours", snoozedUntil: fourHours.toISOString() },
    { id: "tomorrow", label: "Until tomorrow (9:00 AM)", snoozedUntil: tomorrow.toISOString() },
    {
      id: "next-week",
      label: "Until next week (Mon 9:00 AM)",
      snoozedUntil: nextMonday.toISOString(),
    },
  ];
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
      if (!threadId) return { label: "Thread actions", items: [] };
      const settled = settledThreadRow !== undefined;
      const thread =
        state.shell.threadsById[threadId] ??
        (state.activeThread.projection?.thread.id === threadId
          ? state.activeThread.projection.thread
          : null);
      if (!thread) return { label: "Thread actions", items: [] };

      const project = state.shell.projectsById[thread.projectId] ?? null;
      const isPinned = thread.pinnedAt != null;
      const autoSettleEnabled = thread.autoSettleDisabledAt == null;
      const snoozedMs = thread.snoozedUntil ? Date.parse(thread.snoozedUntil) : Number.NaN;
      const isSnoozed = Number.isFinite(snoozedMs) && snoozedMs > payload.nowMs;
      const shellThread = state.shell.threadsById[threadId];
      const pendingKind = shellThread?.pendingRuntimeRequest?.kind ?? null;
      const hasPendingApproval = pendingKind !== null && pendingKind !== "user_input";
      const cwd = thread.worktreePath ?? project?.workspaceRoot ?? null;
      const isFilteredToProject = project !== null && state.selectedProjectFilterId === project.id;

      const dispatch = (cmd: Parameters<typeof state.dispatchCommand>[0], after?: () => void) => {
        void state
          .dispatchCommand(cmd)
          .then(() => after?.())
          .catch(() => undefined);
      };

      const snoozeItems: ContextMenuItem[] = [
        ...(isSnoozed
          ? [
              {
                kind: "action" as const,
                id: "unsnooze",
                label: "Unsnooze",
                onSelect: () =>
                  dispatch({
                    type: "thread.unsnooze",
                    commandId: newClientId("cmd"),
                    threadId: thread.id,
                    reason: "user",
                  }),
              },
              { kind: "separator" as const, id: "sep-unsnooze" },
            ]
          : []),
        ...computeSnoozePresets(Date.now()).map((preset) => ({
          kind: "action" as const,
          id: `snooze-${preset.id}`,
          label: preset.label,
          disabled: hasPendingApproval,
          onSelect: () =>
            dispatch({
              type: "thread.snooze",
              commandId: newClientId("cmd"),
              threadId: thread.id,
              snoozedUntil: preset.snoozedUntil,
            }),
        })),
      ];

      return {
        label: `Actions for ${thread.title || "thread"}`,
        items: normalizeContextMenuItems([
          {
            kind: "action",
            id: "new-thread",
            label: project ? `New thread in ${project.title}` : "New thread",
            onSelect: () => payload.onStartDraft(project?.id ?? null),
          },
          {
            kind: "action",
            id: "toggle-pin",
            label: isPinned ? "Unpin thread" : "Pin thread",
            onSelect: () => {
              if (isPinned) {
                dispatch({
                  type: "thread.unpin",
                  commandId: newClientId("cmd"),
                  threadId: thread.id,
                });
                return;
              }
              const orderKey = topOfPinnedOrderKey(Object.values(state.shell.threadsById));
              dispatch({
                type: "thread.pin",
                commandId: newClientId("cmd"),
                threadId: thread.id,
                ...(orderKey ? { orderKey } : {}),
              });
            },
          },
          {
            kind: "action",
            id: "toggle-settle",
            label: settled ? "Move to active" : "Settle thread",
            onSelect: () =>
              dispatch(
                settled
                  ? {
                      type: "thread.unsettle",
                      commandId: newClientId("cmd"),
                      threadId: thread.id,
                      reason: "user",
                    }
                  : {
                      type: "thread.settle",
                      commandId: newClientId("cmd"),
                      threadId: thread.id,
                    },
              ),
          },
          ...(!settled
            ? [
                {
                  kind: "submenu" as const,
                  id: "snooze",
                  label: isSnoozed ? "Snoozed" : "Snooze",
                  disabled: hasPendingApproval && !isSnoozed,
                  items: snoozeItems,
                },
              ]
            : []),
          { kind: "separator", id: "sep-edit" },
          {
            kind: "action",
            id: "rename",
            label: "Rename thread",
            onSelect: () => payload.onRename(thread.id),
          },
          {
            kind: "action",
            id: "regenerate-title",
            label: "Regenerate title",
            onSelect: () =>
              dispatch({
                type: "thread.metadata.update",
                commandId: newClientId("cmd"),
                threadId: thread.id,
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
                  sourceThreadId: thread.id,
                  targetThreadId,
                  sourcePoint: { type: "latest_stable" },
                },
                () => payload.onSelect(targetThreadId),
              );
            },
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
                    threadId: thread.id,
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
                    threadId: thread.id,
                    enabled: false,
                  }),
              },
            ],
          },
          { kind: "separator", id: "sep-tools" },
          ...(cwd
            ? [
                {
                  kind: "action" as const,
                  id: "open-editor",
                  label: "Open workspace in editor",
                  onSelect: () => {
                    const editor = resolvePreferredEditor(
                      state.serverConfig.config?.availableEditors,
                    );
                    void state.openInEditor({ editor, cwd }).catch(() => undefined);
                  },
                },
              ]
            : []),
          buildCopySubmenu({ id: thread.id, title: thread.title, branch: thread.branch, cwd }),
          {
            kind: "action",
            id: "project-settings",
            label: "Project settings",
            onSelect: () => {
              state.openSettingsModal("general");
              payload.onCloseOverlay?.();
            },
          },
          { kind: "separator", id: "sep-delete" },
          {
            kind: "action",
            id: "delete",
            label: "Delete",
            danger: true,
            onSelect: () => payload.onRequestDelete(thread.id),
          },
        ]),
      };
    }

    case "workspace": {
      const state = useCockpitStore.getState();
      const headerEl = payload.target?.closest<HTMLElement>("[data-stream-header]");
      if (headerEl) {
        const headerThreadId = headerEl.dataset.streamHeader;
        const projection =
          headerThreadId && state.activeThread.projection?.thread.id === headerThreadId
            ? state.activeThread.projection
            : null;
        const shellThread = headerThreadId
          ? (state.shell.threadsById[headerThreadId] ?? null)
          : null;
        const thread = projection?.thread ?? shellThread;
        if (thread) {
          const project = state.shell.projectsById[thread.projectId] ?? null;
          const cwd = thread.worktreePath ?? project?.workspaceRoot ?? null;
          const settled = isThreadSettled(thread);
          const isPinned = (thread.pinnedAt ?? shellThread?.pinnedAt) != null;
          const activeRun = selectActiveRun(projection);
          const renameBtn = headerEl.querySelector<HTMLButtonElement>(
            'button[aria-label="Rename thread"]',
          );
          return {
            label: "Thread actions",
            items: normalizeContextMenuItems([
              ...(renameBtn
                ? [
                    {
                      kind: "action" as const,
                      id: "rename",
                      label: "Rename thread",
                      onSelect: () => renameBtn.click(),
                    },
                  ]
                : []),
              {
                kind: "action",
                id: "regenerate-title",
                label: "Regenerate title",
                onSelect: () => {
                  void state
                    .dispatchCommand({
                      type: "thread.metadata.update",
                      commandId: newClientId("cmd"),
                      threadId: thread.id,
                      regenerateTitle: true,
                    })
                    .catch(() => undefined);
                },
              },
              {
                kind: "action",
                id: "fork",
                label: "Fork thread",
                onSelect: () => {
                  const targetThreadId = newClientId("thread");
                  void state
                    .dispatchCommand({
                      type: "thread.fork",
                      createdBy: "user",
                      creationSource: "web",
                      commandId: newClientId("cmd"),
                      sourceThreadId: thread.id,
                      targetThreadId,
                      sourcePoint: { type: "latest_stable" },
                    })
                    .then(() => state.selectThread(targetThreadId))
                    .catch(() => undefined);
                },
              },
              { kind: "separator", id: "sep-1" },
              {
                kind: "action",
                id: "pin",
                label: isPinned ? "Unpin thread" : "Pin thread",
                onSelect: () => {
                  const orderKey = isPinned
                    ? null
                    : topOfPinnedOrderKey(Object.values(state.shell.threadsById));
                  void state
                    .dispatchCommand(
                      isPinned
                        ? {
                            type: "thread.unpin",
                            commandId: newClientId("cmd"),
                            threadId: thread.id,
                          }
                        : {
                            type: "thread.pin",
                            commandId: newClientId("cmd"),
                            threadId: thread.id,
                            ...(orderKey ? { orderKey } : {}),
                          },
                    )
                    .catch(() => undefined);
                },
              },
              {
                kind: "action",
                id: "settle",
                label: settled ? "Unsettle thread" : "Settle thread",
                onSelect: () => {
                  void state
                    .dispatchCommand(
                      settled
                        ? {
                            type: "thread.unsettle",
                            commandId: newClientId("cmd"),
                            threadId: thread.id,
                            reason: "user",
                          }
                        : {
                            type: "thread.settle",
                            commandId: newClientId("cmd"),
                            threadId: thread.id,
                          },
                    )
                    .catch(() => undefined);
                },
              },
              { kind: "separator", id: "sep-2" },
              ...(cwd
                ? [
                    {
                      kind: "action" as const,
                      id: "open-editor",
                      label: "Open workspace in editor",
                      onSelect: () => {
                        const editor = resolvePreferredEditor(
                          state.serverConfig.config?.availableEditors,
                        );
                        void state.openInEditor({ editor, cwd }).catch(() => undefined);
                      },
                    },
                  ]
                : []),
              buildCopySubmenu({ id: thread.id, title: thread.title, branch: thread.branch, cwd }),
              ...(activeRun
                ? [
                    { kind: "separator" as const, id: "sep-danger" },
                    {
                      kind: "action" as const,
                      id: "force-stop",
                      label: "Force stop",
                      danger: true,
                      onSelect: () => {
                        void state.forceStopThread(thread.id, activeRun.id).catch(() => undefined);
                      },
                    },
                  ]
                : []),
            ]),
          };
        }
      }

      const selectedText = (() => {
        try {
          return globalThis.window?.getSelection?.()?.toString().trim() ?? "";
        } catch {
          return "";
        }
      })();
      const messageEl = payload.target?.closest("[data-message-item-id]");
      if (messageEl) {
        const messageItemId = messageEl.getAttribute("data-message-item-id");
        const messageRole = messageEl.getAttribute("data-message-role");
        const matchedItem = state.activeThread.projection?.turnItems.find(
          (entry) =>
            entry.id === messageItemId &&
            (entry.type === "user_message" || entry.type === "assistant_message"),
        );
        const rawText =
          matchedItem &&
          (matchedItem.type === "user_message" || matchedItem.type === "assistant_message")
            ? matchedItem.text
            : "";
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
            label: payload.isDesktopSidebarCollapsed ? "Show sidebar" : "Hide sidebar",
            shortcut: "Ctrl+B",
            onSelect: () => {
              if (readViewportWidth() >= SIDEBAR_OVERLAY_BREAKPOINT_PX) {
                state.toggleSidebarCollapsed();
              } else {
                state.setNavOverlayOpen(!state.navOverlayOpen);
              }
            },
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
