import { captureCouncilOrigin } from "./councilKeys.ts";
import { filterPanes, rootSession, type ChatWorkspace } from "../chatWorkspace.ts";
import { readAttentionScroll } from "../attentionScroll.ts";
import { resolveCouncilSeatKeys } from "./uiSlice.ts";
import { selectThreadFleet } from "../fleetReducer.ts";
import { isLiveShellThread } from "../shellReducer.ts";
import {
  RIGHT_PANEL_OVERLAY_BREAKPOINT_PX,
  SYNAPSE_STAGE_WITH_NAV_MIN_PX,
} from "../workspaceLayout.ts";
import type { StoreContext } from "./context.ts";
import { NEW_THREAD_DRAFT_KEY } from "./pendingLaunch.ts";
import { INITIAL_FOCUS_NEEDS_YOU_TARGET } from "./storeHelpers.ts";
import { resolveFocusTarget } from "./subagentsSlice.ts";
import type {
  AttentionReturnPoint,
  CockpitStoreState,
  FocusNeedsYouInput,
  InspectedChildTarget,
  SynapticLens,
} from "./types.ts";

type AttentionActionKeys =
  | "jumpToAttention"
  | "returnToInterruptedWork"
  | "requestFocusNeedsYou"
  | "clearFocusNeedsYou";

export function isCouncilInspection(state: CockpitStoreState) {
  return (
    state.activeLens === "synapse" &&
    state.inspectedChild.target !== null &&
    state.attentionReturnPoint?.detour === "council-inspector" &&
    state.attentionReturnPoint.threadId === state.activeThreadId
  );
}

/** A later task may reuse a child thread key. Only restore the task the operator compared. */
export function restoreSeatKeys(
  state: CockpitStoreState,
  threadId: string,
  keys: readonly string[],
  origins?: AttentionReturnPoint["seatOrigins"] | null,
) {
  const fleet = selectThreadFleet(state, threadId);
  const tasks = origins?.tasks;
  const surviving = keys.filter((key) =>
    tasks && Object.hasOwn(tasks, key)
      ? fleet.some((agent) => agent.subagentId === tasks[key])
      : fleet.some((agent) => agent.key === key),
  );
  // Retain missing IDs so a partial return cannot inherit another comparison's picks.
  return surviving.length >= 2 ? keys : [];
}

/** A saved inspection whose child is still live, refreshed to the current subagent record. */
export function restorableInspection(
  state: CockpitStoreState,
  target: InspectedChildTarget,
): InspectedChildTarget | null {
  const { owningThreadId, childThreadId, subagentId } = target;
  const child = childThreadId === null ? null : state.shell.threadsById[childThreadId];
  const resolved = resolveFocusTarget(state, owningThreadId, subagentId, childThreadId);
  if (!(child ? isLiveShellThread(child) : resolved.resolved)) return null;
  return resolved.resolved ? resolved.target : target;
}

/**
 * Jumping to work that needs the operator, and returning to the exact view (thread, inspector
 * tab, compare seats, scroll) that the jump interrupted.
 */
export function createAttentionSlice(
  ctx: StoreContext,
  deps: {
    readonly selectThread: (threadId: string | null, workspace?: ChatWorkspace) => void;
    readonly inspect: (target: InspectedChildTarget | null, clearPending?: boolean) => void;
    readonly clearPendingFocus: () => void;
    readonly getViewportWidth: () => number;
  },
) {
  const { set, get } = ctx;

  function captureAttentionReturnPoint(
    activeLensOverride?: SynapticLens,
    detour?: AttentionReturnPoint["detour"],
  ) {
    const state = get();
    if (state.attentionReturnPoint) return;
    const origin = state.activeThreadId;
    const inspected = state.inspectedChild.target;
    const tab = state.inspectorTab;
    const compare: AttentionReturnPoint["compare"] =
      origin !== null && state.compareOpen
        ? {
            kind: "fleet",
            seatKeys:
              state.compareSeatKeysByThreadId[origin] ?? resolveCouncilSeatKeys(state, origin),
          }
        : null;
    set({
      attentionReturnPoint: {
        threadId: origin,
        ...(detour ? { detour } : {}),
        ...(origin && compare
          ? {
              seatOrigins:
                state.compareOrigin?.threadId === origin
                  ? state.compareOrigin
                  : captureCouncilOrigin(state, origin, compare.seatKeys),
            }
          : {}),
        ...(state.workspace.focus || state.workspace.order.length > 1
          ? { workspace: { ...state.workspace, replacement: null } }
          : {}),
        draftKey: origin ?? NEW_THREAD_DRAFT_KEY,
        scroll:
          origin === null
            ? null
            : (readAttentionScroll(`timeline:${origin}`) ??
              state.attentionScrollRestores.timeline?.position ??
              state.scrollByThreadId[origin] ??
              null),
        inspector:
          inspected === null
            ? null
            : {
                target: inspected,
                tab,
                scroll:
                  readAttentionScroll(`inspector:${inspected.key}:${tab}`) ??
                  state.attentionScrollRestores.inspector?.position ??
                  null,
              },
        compare,
        halfTileMode: state.halfTileMode,
        fleetOpen: origin === null ? undefined : state.fleetOpenByThreadId[origin],
        activeLens:
          activeLensOverride ?? (state.activeLens === "triage" ? "synapse" : state.activeLens),
      },
    });
  }

  function focusRootThreadView() {
    deps.clearPendingFocus();
    if (get().inspectedChild.target !== null) deps.inspect(null, true);
    set((state) => ({
      compareOpen: false,
      compareSeatKeysByThreadId: {},
      compareOrigin: null,
      activeLens: "synapse",
      navOverlayOpen: false,
      ...(state.halfTileMode === "inspect" ? { halfTileMode: "orchestrate" as const } : {}),
    }));
  }

  const actions: Pick<CockpitStoreState, AttentionActionKeys> = {
    jumpToAttention: (threadId, target) => {
      const state = get();
      captureAttentionReturnPoint();
      if (threadId !== state.activeThreadId) deps.selectThread(threadId);
      set({ attentionInboxOpen: false, attentionScrollRestores: {}, activeLens: "synapse" });
      get().requestFocusNeedsYou(target);
    },

    returnToInterruptedWork: () => {
      const state = get();
      const point = state.attentionReturnPoint;
      if (point === null) return;
      const { threadId, inspector, compare } = point;
      const stillListed = (id: string | null) => {
        if (id === null) return true;
        const session = rootSession(state, id);
        return (
          isLiveShellThread(state.shell.threadsById[id]) &&
          !session.unavailable &&
          session.projection?.thread.deletedAt == null
        );
      };
      const restored = point.workspace ? filterPanes(point.workspace, stillListed) : undefined;
      if (!stillListed(threadId) || (restored && !restored.order.includes(threadId))) {
        if (restored?.order.length)
          deps.selectThread(restored.recent[0] ?? null, { ...restored, focus: false });
        set({
          attentionReturnPoint: null,
          lastError: "The interrupted thread is no longer available.",
        });
        return;
      }
      get().clearFocusNeedsYou();
      if (state.activeThreadId !== threadId || restored)
        deps.selectThread(threadId, restored?.order.includes(threadId) ? restored : undefined);
      const inspectorTarget = inspector ? restorableInspection(get(), inspector.target) : null;
      const currentInspector = get().inspectedChild.target;
      if (
        inspectorTarget?.key !== currentInspector?.key ||
        inspectorTarget?.childThreadId !== currentInspector?.childThreadId
      ) {
        deps.inspect(inspectorTarget);
      }
      // Inspecting reveals the Focus Stage; a return keeps the panels as Focus left them.
      const focusPanels = restored?.focus
        ? {
            workspace: {
              ...get().workspace,
              focusStageOpen: restored.focusStageOpen === true,
              focusFleetOpen: restored.focusFleetOpen === true,
            },
          }
        : {};
      const fleetOpenByThreadId = { ...get().fleetOpenByThreadId };
      if (threadId !== null) {
        if (point.fleetOpen === undefined) delete fleetOpenByThreadId[threadId];
        else fleetOpenByThreadId[threadId] = point.fleetOpen;
      }
      const current = get();
      const awaitingSnapshot = current.activeThread.projection === null;
      // Projection-only seats can be resolved only when the origin snapshot arrives.
      const seatKeys =
        compare?.kind === "fleet" && threadId !== null
          ? awaitingSnapshot
            ? compare.seatKeys
            : restoreSeatKeys(current, threadId, compare.seatKeys, point.seatOrigins)
          : [];
      set({
        ...focusPanels,
        attentionReturnSerial: current.attentionReturnSerial + 1,
        compareOrigin: seatKeys.length >= 2 ? (point.seatOrigins ?? null) : null,
        attentionReturnPoint: null,
        attentionInboxOpen: false,
        fleetOpenByThreadId,
        halfTileMode:
          inspectorTarget === null && point.halfTileMode === "inspect"
            ? "orchestrate"
            : point.halfTileMode,
        inspectorTab: inspectorTarget === null ? "all" : (inspector?.tab ?? "all"),
        compareOpen: !awaitingSnapshot && seatKeys.length >= 2,
        activeLens:
          !awaitingSnapshot && seatKeys.length >= 2
            ? "council"
            : point.activeLens === "council" || point.activeLens === "triage"
              ? "synapse"
              : (point.activeLens ?? "synapse"),
        compareSeatKeysByThreadId:
          seatKeys.length >= 2 && threadId !== null ? { [threadId]: seatKeys } : {},
        attentionScrollRestores: {
          ...(point.scroll && { timeline: { key: point.draftKey, position: point.scroll } }),
          ...(inspectorTarget &&
            inspector?.scroll && {
              inspector: {
                key: `${inspectorTarget.key}:${inspector.tab}`,
                position: inspector.scroll,
              },
            }),
        },
      });
    },

    requestFocusNeedsYou: (target?: FocusNeedsYouInput) => {
      const childKey = typeof target?.childKey === "string" ? target.childKey : null;
      const requestId = typeof target?.requestId === "string" ? target.requestId : null;
      const width = deps.getViewportWidth();
      const dismissRightOverlay =
        get().workspace.order.length > 1 ||
        width <= RIGHT_PANEL_OVERLAY_BREAKPOINT_PX ||
        (width < SYNAPSE_STAGE_WITH_NAV_MIN_PX && !get().uiPrefs.sidebarCollapsed);
      if (dismissRightOverlay && get().inspectedChild.target !== null) {
        deps.inspect(null, true);
      }
      set((state) => {
        const nextNonce = Math.max(state.focusNeedsYouNonce, state.consumedFocusNeedsYouNonce) + 1;
        return {
          focusNeedsYouNonce: nextNonce,
          focusNeedsYouTarget: {
            nonce: nextNonce,
            childKey,
            requestId,
            ...(target?.pausedSubagentId && { pausedSubagentId: target.pausedSubagentId }),
            ...(target?.sourceAction && { sourceAction: target.sourceAction }),
          },
          compareOpen: false,
          compareSeatKeysByThreadId: {},
          compareOrigin: null,
          navOverlayOpen: false,
          ...(state.halfTileMode === "inspect" ? { halfTileMode: "orchestrate" as const } : {}),
          ...(state.workspace.focus
            ? { workspace: { ...state.workspace, focusStageOpen: false, focusFleetOpen: false } }
            : state.workspace.order.length > 1
              ? { workspace: { ...state.workspace, fleetDrawer: false } }
              : dismissRightOverlay && state.activeThreadId !== null
                ? {
                    fleetOpenByThreadId: {
                      ...state.fleetOpenByThreadId,
                      [state.activeThreadId]: false,
                    },
                  }
                : {}),
        };
      });
    },

    clearFocusNeedsYou: () => {
      set((state) => ({
        consumedFocusNeedsYouNonce: Math.max(
          state.consumedFocusNeedsYouNonce,
          state.focusNeedsYouNonce,
          state.focusNeedsYouTarget.nonce,
        ),
        focusNeedsYouTarget: INITIAL_FOCUS_NEEDS_YOU_TARGET,
      }));
    },
  };

  return { actions, captureAttentionReturnPoint, focusRootThreadView };
}
