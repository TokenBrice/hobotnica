import { readSessionStorage } from "./chunkReloadGuard.ts";
import type { CockpitStoreState, InspectedChildTarget } from "./store/types.ts";
import { createInitialActiveThreadState, type ActiveThreadState } from "./threadSync.ts";

export type PaneId = string | null;
export type PaneCount = 1 | 2 | 3;

export interface ChatWorkspace {
  readonly libraryPinned?: boolean;
  readonly fleetDrawer?: boolean;
  readonly stagePinned?: boolean;
  readonly order: readonly PaneId[];
  readonly recent: readonly PaneId[];
  readonly count: PaneCount;
  readonly focus: boolean;
  /** Panels requested during Focus are independent of the saved split layout. */
  readonly focusStageOpen?: boolean;
  /** Fleet asked for during Focus; inspecting or dismissing a child never toggles it. */
  readonly focusFleetOpen?: boolean;
  /** The inspection Focus hid on entry; leaving Focus directly brings it back. */
  readonly focusReturn?: FocusReturn;
  readonly replacement: { readonly threadId: PaneId } | null;
}

export interface FocusReturn {
  readonly target: InspectedChildTarget | null;
  readonly halfTileMode: CockpitStoreState["halfTileMode"];
}

/** The workspace outside Focus: Focus-only panels and the entry snapshot do not survive it. */
export function leaveFocus(workspace: ChatWorkspace): ChatWorkspace {
  const {
    focusStageOpen: _stage,
    focusFleetOpen: _fleet,
    focusReturn: _return,
    ...rest
  } = workspace;
  return { ...rest, focus: false };
}

export function enterFocus(workspace: ChatWorkspace, focusReturn: FocusReturn): ChatWorkspace {
  return { ...leaveFocus(workspace), focus: true, focusReturn };
}

const EMPTY_THREAD = createInitialActiveThreadState();
const SESSION_KEY = "hobotnica.cockpit.v1.panes";
type Sessions = Pick<CockpitStoreState, "activeThread"> & {
  readonly rootThreadsById?: Readonly<Record<string, ActiveThreadState>> | undefined;
};

// The foreground slot stays authoritative for the existing single-thread consumers.
export function rootSession(state: Sessions, id: PaneId): ActiveThreadState {
  if (state.activeThread.threadId === id || state.activeThread.projection?.thread.id === id)
    return state.activeThread;
  const roots = state.rootThreadsById;
  return id !== null && roots && Object.hasOwn(roots, id)
    ? (roots[id] ?? EMPTY_THREAD)
    : EMPTY_THREAD;
}

export function soloWorkspace(id: PaneId): ChatWorkspace {
  return { order: [id], recent: [id], count: 1, focus: false, replacement: null };
}

export function readChatWorkspace(fallback: PaneId): ChatWorkspace {
  try {
    const raw = readSessionStorage()?.getItem(SESSION_KEY);
    if (raw) {
      const data: unknown = JSON.parse(raw);
      if (
        data &&
        typeof data === "object" &&
        "order" in data &&
        Array.isArray(data.order) &&
        data.order.length >= 2 &&
        data.order.length <= 3 &&
        data.order.every(
          (id: unknown) => typeof id === "string" && id.length > 0 && id.length <= 512,
        ) &&
        new Set(data.order).size === data.order.length &&
        "active" in data &&
        typeof data.active === "string" &&
        data.order.includes(data.active)
      ) {
        const count =
          "count" in data && (data.count === 1 || data.count === 2)
            ? data.count
            : data.order.length === 3
              ? 3
              : 2;
        return {
          order: data.order,
          recent: [data.active, ...data.order.filter((id) => id !== data.active)],
          count,
          focus: false,
          replacement: null,
        };
      }
    }
  } catch {
    // Some browser profiles disable per-window storage.
  }
  return soloWorkspace(fallback);
}

export function persistChatWorkspace(workspace: ChatWorkspace, active: PaneId) {
  try {
    const storage = readSessionStorage();
    const order = workspace.order.filter((id) => id !== null);
    if (order.length < 2) storage?.removeItem(SESSION_KEY);
    else
      storage?.setItem(
        SESSION_KEY,
        JSON.stringify({
          order,
          active:
            active !== null && order.includes(active)
              ? active
              : (workspace.recent.find((id) => id !== null && order.includes(id)) ?? order[0]),
          count: workspace.count,
        }),
      );
  } catch {
    // A full storage quota must not block opening or closing a pane.
  }
}

export function choosePane(
  workspace: ChatWorkspace,
  from: PaneId,
  to: PaneId,
  beside = false,
): ChatWorkspace {
  const order = workspace.order.includes(from) ? [...workspace.order] : [from];
  if (!order.includes(to)) {
    if (beside && order.length === 3) return { ...workspace, replacement: { threadId: to } };
    if (beside) order.splice(order.indexOf(from) + 1, 0, to);
    else order[order.indexOf(from)] = to;
  }
  const recent = Array.from(new Set([to, ...workspace.recent, ...order])).filter((id) =>
    order.includes(id),
  );
  const count = beside
    ? (Math.min(3, Math.max(workspace.count, order.length)) as PaneCount)
    : workspace.count;
  return {
    order,
    recent,
    count,
    libraryPinned: workspace.libraryPinned ?? false,
    stagePinned: workspace.stagePinned ?? false,
    fleetDrawer: workspace.stagePinned === true && workspace.fleetDrawer === true,
    focus: workspace.focus && !beside && to !== null,
    replacement: null,
  };
}

export function removePane(workspace: ChatWorkspace, id: PaneId): ChatWorkspace {
  const order = workspace.order.filter((item) => item !== id);
  const recent = workspace.recent.filter((item) => item !== id);
  if (order.length === 0) return soloWorkspace(null);
  return {
    order,
    recent,
    count: Math.min(order.length, workspace.count) as PaneCount,
    libraryPinned: workspace.libraryPinned ?? false,
    stagePinned: workspace.stagePinned ?? false,
    fleetDrawer: workspace.stagePinned === true && workspace.fleetDrawer === true,
    focus: false,
    replacement: null,
    // Focus stays on its chat when a sibling closes, with the panels it opened.
    ...(workspace.focus && workspace.recent[0] !== id
      ? {
          focus: true,
          focusStageOpen: workspace.focusStageOpen === true,
          focusFleetOpen: workspace.focusFleetOpen === true,
          ...(workspace.focusReturn && { focusReturn: workspace.focusReturn }),
        }
      : {}),
  };
}

export function filterPanes(
  workspace: ChatWorkspace,
  keep: (id: PaneId) => boolean,
): ChatWorkspace {
  const order = workspace.order.filter(keep);
  const recent = workspace.recent.filter((id) => order.includes(id));
  return {
    ...workspace,
    order,
    recent,
    replacement: null,
    count: Math.max(1, Math.min(workspace.count, order.length)) as PaneCount,
  };
}
