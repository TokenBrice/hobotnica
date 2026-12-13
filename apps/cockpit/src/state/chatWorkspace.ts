import { readSessionStorage } from "./chunkReloadGuard.ts";
import type { CockpitStoreState } from "./store/types.ts";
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
  readonly replacement: { readonly threadId: PaneId } | null;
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
  };
}

export function visiblePanes(workspace: ChatWorkspace, width: number): readonly PaneId[] {
  const limit = workspace.focus
    ? 1
    : Math.min(workspace.count, width >= 1472 ? 3 : width >= 984 ? 2 : 1);
  const shown = workspace.recent.slice(0, limit);
  return workspace.order.filter((id) => shown.includes(id));
}

export function canPinLibrary(width: number, workspace: ChatWorkspace) {
  if (workspace.focus) return false;
  const count = Math.min(workspace.order.length, workspace.count);
  return width > 992 && (count < 2 || width >= 256 + (count === 2 ? 984 : 1472));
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
