import { pinnedSeatKeys, captureCouncilOrigin } from "./councilKeys.ts";
import {
  isHudIntensity,
  pruneBoardOperatorNotesLru,
  pruneBoardSelectionsLru,
  resolveCockpitUiPrefs,
  writeCockpitUiPrefs,
  writePersistedBoardOperatorNotes,
  writePersistedBoardSelections,
  type PersistedUiPrefs,
} from "../localPersistence.ts";
import {
  groupFleetAgentsByWave,
  resolveCompareCandidateKeys,
  selectThreadFleet,
} from "../fleetReducer.ts";
import { applyHudIntensity } from "../themeSync.ts";
import type { StoreContext } from "./context.ts";
import {
  DRAFT_PERSIST_DEBOUNCE_MS,
  HIGHLIGHT_WAVE_AUTO_CLEAR_MS,
  omitKey,
} from "./storeHelpers.ts";
import type { CockpitStoreState } from "./types.ts";

type UiActionKeys =
  | "markChunkReloadRequired"
  | "setFleetRailOpen"
  | "saveFleetView"
  | "highlightWave"
  | "togglePinForCompare"
  | "setCompareOpen"
  | "openCompareWithKeys"
  | "setActiveLens"
  | "setSynapseNarrativeFocus"
  | "setSelectedWaveIdForThread"
  | "setCouncilTopicKeyForThread"
  | "setCouncilPickForThread"
  | "setBoardSelection"
  | "setBoardOperatorNote"
  | "clearBoardOperatorNote"
  | "toggleRunControlBar"
  | "setRunControlBarExpanded"
  | "dismissCompletedPlan"
  | "setWaveExpandedOverride"
  | "setHalfTileMode"
  | "revealFocusInspector"
  | "setCommandPaletteOpen"
  | "setRuntimePopoverOpen"
  | "setSelectedProjectFilterId"
  | "openAddProjectModal"
  | "closeAddProjectModal"
  | "openSettingsModal"
  | "closeSettingsModal"
  | "setSettingsModalTab"
  | "setSettingsDirty"
  | "setSettingsDiscardPrompt"
  | "setSettingsProjectRemoval"
  | "openSaveRosterDialog"
  | "setShowRawDelegationTools"
  | "setStreamWidth"
  | "setHudIntensity"
  | "setSidebarCollapsed"
  | "toggleSidebarCollapsed"
  | "setSettledShelfExpanded"
  | "setShowClaudeVillePortraits"
  | "setInspectorSteerDraft"
  | "setAttentionInboxOpen"
  | "dismissAttentionReturnPoint"
  | "setInspectorTab"
  | "consumeAttentionScrollRestore"
  | "consumeFocusNeedsYou"
  | "consumeModelPickerOpenNonce"
  | "setThreadReading"
  | "setLastError";

type EntryField =
  | "fleetOpenByThreadId"
  | "fleetViewByThreadId"
  | "runControlBarExpandedByThreadId"
  | "dismissedCompletedPlanKeyByThreadId"
  | "waveExpandedOverrideByKey";

type EntryOf<K extends EntryField> =
  CockpitStoreState[K] extends Readonly<Record<string, infer V>> ? V : never;

const MAX_CONTINUITY_ENTRIES = 64;

/** Sets or clears one key, moving it to the newest slot and evicting the oldest past the cap. */
function setBoundedEntry<V>(
  record: Readonly<Record<string, V>>,
  key: string,
  value: V | null,
): Readonly<Record<string, V>> {
  if (value === null) return omitKey(record, key);
  if (Object.hasOwn(record, key) && record[key] === value) return record;
  const entries = Object.entries({ ...omitKey(record, key), [key]: value });
  return Object.fromEntries(entries.slice(Math.max(0, entries.length - MAX_CONTINUITY_ENTRIES)));
}

type CouncilSeatState = Pick<
  CockpitStoreState,
  | "activeThread"
  | "subagentTelemetryByKey"
  | "threadSubagentsByThreadId"
  | "shell"
  | "selectedWaveIdByThreadId"
  | "pinnedCompareKeysByThreadId"
  | "pinnedTaskIds"
>;

/** The seats of the wave selected in Synapse, when that wave has enough seats to compare. */
function selectedWaveSeatKeys(
  state: CouncilSeatState,
  threadId: string,
): ReadonlyArray<string> | null {
  const waveId = state.selectedWaveIdByThreadId[threadId];
  if (waveId === undefined) return null;
  const wave = groupFleetAgentsByWave(selectThreadFleet(state, threadId), "all").find(
    (entry) => entry.waveId === waveId,
  );
  return wave !== undefined && wave.agents.length >= 2
    ? wave.agents.map((agent) => agent.key)
    : null;
}

/** Council seats when no caller names them: the selected wave first, then pins or the latest wave. */
export function resolveCouncilSeatKeys(
  state: CouncilSeatState,
  threadId: string,
): ReadonlyArray<string> {
  return (
    selectedWaveSeatKeys(state, threadId) ??
    resolveCompareCandidateKeys(selectThreadFleet(state, threadId), pinnedSeatKeys(state, threadId))
  );
}

/** Pins the selected wave's seats so reopening Council keeps comparing it; otherwise Council resolves live. */
function councilSeatKeysOnOpen(state: CouncilSeatState, threadId: string | null) {
  const keys = threadId === null ? null : selectedWaveSeatKeys(state, threadId);
  return threadId === null || keys === null
    ? { compareSeatKeysByThreadId: {}, compareOrigin: null }
    : {
        compareSeatKeysByThreadId: { [threadId]: keys },
        compareOrigin: captureCouncilOrigin(state, threadId, keys),
      };
}

/** Local layout, modal, preference, and board state; no RPC and no thread streams. */
export function createUiSlice(ctx: StoreContext) {
  const { set, get, storage } = ctx;
  let highlightWaveTimer: ReturnType<typeof setTimeout> | null = null;
  let boardNotesPersistTimer: ReturnType<typeof setTimeout> | null = null;
  let boardNotesPersistDirty = false;

  const setEntry = <K extends EntryField>(field: K, key: string, value: EntryOf<K>) => {
    set((state) => ({ [field]: { ...state[field], [key]: value } }) as Partial<CockpitStoreState>);
  };

  const updateUiPrefs = (patch: Partial<PersistedUiPrefs>, extra?: Partial<CockpitStoreState>) => {
    const next: PersistedUiPrefs = { ...resolveCockpitUiPrefs(get().uiPrefs), ...patch };
    writeCockpitUiPrefs(next, storage);
    set({ uiPrefs: next, ...extra });
  };

  const clearHighlightWaveTimer = () => {
    if (highlightWaveTimer !== null) {
      clearTimeout(highlightWaveTimer);
      highlightWaveTimer = null;
    }
  };

  const cancelBoardNotesPersistTimer = () => {
    if (boardNotesPersistTimer !== null) {
      clearTimeout(boardNotesPersistTimer);
      boardNotesPersistTimer = null;
    }
    boardNotesPersistDirty = false;
  };

  const flushPersistedBoardNotes = (forceIfNonEmpty = false) => {
    if (boardNotesPersistTimer !== null) {
      clearTimeout(boardNotesPersistTimer);
      boardNotesPersistTimer = null;
    }
    const dirty = boardNotesPersistDirty;
    boardNotesPersistDirty = false;
    const notes = get().boardOperatorNotesByKey;
    if (!dirty && !(forceIfNonEmpty && Object.keys(notes).length > 0)) return;
    writePersistedBoardOperatorNotes(notes, storage);
  };

  const schedulePersistedBoardNotesWrite = () => {
    boardNotesPersistDirty = true;
    if (boardNotesPersistTimer !== null) clearTimeout(boardNotesPersistTimer);
    boardNotesPersistTimer = setTimeout(() => {
      boardNotesPersistTimer = null;
      if (!boardNotesPersistDirty) return;
      boardNotesPersistDirty = false;
      writePersistedBoardOperatorNotes(get().boardOperatorNotesByKey, storage);
    }, DRAFT_PERSIST_DEBOUNCE_MS);
  };

  const actions: Pick<CockpitStoreState, UiActionKeys> = {
    markChunkReloadRequired: (chunkReloadRequired) => set({ chunkReloadRequired }),

    saveFleetView: (threadId, view) => setEntry("fleetViewByThreadId", threadId, view),
    // Fleet and the nav overlay never stack, and both drawers cover the runtime popover.
    setFleetRailOpen: (threadId, open) =>
      set((state) => ({
        ...(state.workspace.focus
          ? { workspace: { ...state.workspace, focusStageOpen: open, focusFleetOpen: open } }
          : state.workspace.order.length > 1
            ? { workspace: { ...state.workspace, fleetDrawer: open } }
            : { fleetOpenByThreadId: { ...state.fleetOpenByThreadId, [threadId]: open } }),
        ...(open ? { navOverlayOpen: false, runtimePopoverOpen: false } : {}),
      })),

    highlightWave: (waveId) => {
      clearHighlightWaveTimer();
      set({ highlightedWaveId: waveId });
      if (waveId === null) return;
      highlightWaveTimer = setTimeout(() => {
        highlightWaveTimer = null;
        set((state) => (state.highlightedWaveId === waveId ? { highlightedWaveId: null } : state));
      }, HIGHLIGHT_WAVE_AUTO_CLEAR_MS);
    },

    togglePinForCompare: (threadId, key) => {
      set((state) => {
        const current = pinnedSeatKeys(state, threadId);
        const target = state.inspectedChild.target;
        const runtimeKey =
          target && target.owningThreadId === threadId && target.key === key
            ? (selectThreadFleet(state, threadId).find(
                (agent) => agent.subagentId === target.subagentId,
              )?.key ?? key)
            : key;
        const next = current.includes(runtimeKey)
          ? current.filter((k) => k !== runtimeKey)
          : [...current, runtimeKey];
        return {
          pinnedCompareKeysByThreadId: { ...state.pinnedCompareKeysByThreadId, [threadId]: next },
          pinnedTaskIds: {
            ...state.pinnedTaskIds,
            [threadId]: captureCouncilOrigin(state, threadId, next).tasks,
          },
        };
      });
    },

    setCompareOpen: (open) =>
      set((state) => ({
        // Without a thread the Council lens shows its picker instead of an empty compare.
        compareOpen: open && state.activeThreadId !== null,
        ...(open && state.attentionReturnPoint?.detour === "council-inspector"
          ? { attentionReturnPoint: null }
          : {}),
        ...councilSeatKeysOnOpen(state, open ? state.activeThreadId : null),
        activeLens: open
          ? "council"
          : state.activeLens === "council"
            ? "synapse"
            : state.activeLens,
      })),

    // Explicit seats stay exact (Council lists stale ones as missing); keys that all miss a known
    // fleet belong to another owner and are refused rather than compared against the wrong root.
    openCompareWithKeys: (threadId, keys) => {
      const exactKeys = Array.from(new Set(keys));
      if (exactKeys.length === 0) return;
      const fleetKeys = new Set(selectThreadFleet(get(), threadId).map((agent) => agent.key));
      if (fleetKeys.size > 0 && !exactKeys.some((key) => fleetKeys.has(key))) return;
      if (get().activeThreadId !== threadId) {
        get().selectThread(threadId);
        // A workspace replacement prompt leaves the old root active; never compare against it.
        if (get().activeThreadId !== threadId) return;
      }
      set((state) => ({
        compareSeatKeysByThreadId: { ...state.compareSeatKeysByThreadId, [threadId]: exactKeys },
        compareOrigin: captureCouncilOrigin(state, threadId, exactKeys),
        ...(state.attentionReturnPoint?.detour === "council-inspector"
          ? { attentionReturnPoint: null }
          : {}),
        compareOpen: true,
        activeLens: "council",
      }));
    },

    setActiveLens: (lens) =>
      set((state) => ({
        activeLens: lens,
        compareOpen: lens === "council" && state.activeThreadId !== null,
        navOverlayOpen: false,
        // An explicit lens choice cancels a pending snapshot-driven Council restore.
        ...(lens !== "council" ? { compareOrigin: null, compareSeatKeysByThreadId: {} } : {}),
        ...((state.activeLens === "triage" &&
          lens !== "triage" &&
          state.attentionReturnPoint?.detour === "triage" &&
          state.attentionReturnPoint.threadId === state.activeThreadId) ||
        (state.attentionReturnPoint?.detour === "council-inspector" &&
          lens !== "triage" &&
          lens !== "synapse")
          ? { attentionReturnPoint: null }
          : {}),
        ...(lens === "council" && state.activeLens !== "council"
          ? councilSeatKeysOnOpen(state, state.activeThreadId)
          : {}),
        ...(lens === "triage" ? { attentionInboxOpen: false } : {}),
      })),

    setSynapseNarrativeFocus: (synapseNarrativeFocus) => set({ synapseNarrativeFocus }),

    setSelectedWaveIdForThread: (threadId, waveId) =>
      set((state) => {
        const next = setBoundedEntry(state.selectedWaveIdByThreadId, threadId, waveId);
        return next === state.selectedWaveIdByThreadId ? state : { selectedWaveIdByThreadId: next };
      }),

    setCouncilTopicKeyForThread: (threadId, topicKey) =>
      set((state) => {
        const next = setBoundedEntry(state.councilTopicKeyByThreadId, threadId, topicKey);
        return next === state.councilTopicKeyByThreadId
          ? state
          : { councilTopicKeyByThreadId: next };
      }),

    setCouncilPickForThread: (threadId, topicKey, seatKey) =>
      set((state) => {
        const picks = state.councilPicksByThreadId[threadId] ?? {};
        const nextPicks = setBoundedEntry(picks, topicKey, seatKey);
        if (nextPicks === picks) return state;
        return {
          councilPicksByThreadId: setBoundedEntry(
            state.councilPicksByThreadId,
            threadId,
            Object.keys(nextPicks).length === 0 ? null : nextPicks,
          ),
        };
      }),

    setBoardSelection: (key, items) => {
      // A cleared board keeps an explicit [] entry so reload replays the clear over page defaults.
      if (items.length === 0 && !(key in get().boardSelectionsByKey)) return;
      set((state) => ({
        boardSelectionsByKey: pruneBoardSelectionsLru({
          ...omitKey(state.boardSelectionsByKey, key),
          [key]: { items, updatedAtMs: Date.now() },
        }),
      }));
      writePersistedBoardSelections(get().boardSelectionsByKey, storage);
    },

    setBoardOperatorNote: (key, note) => {
      if ((get().boardOperatorNotesByKey[key]?.note ?? "") === note) return;
      set((state) => {
        const rest = omitKey(state.boardOperatorNotesByKey, key);
        return {
          boardOperatorNotesByKey:
            note.length === 0
              ? rest
              : pruneBoardOperatorNotesLru({ ...rest, [key]: { note, updatedAtMs: Date.now() } }),
        };
      });
      schedulePersistedBoardNotesWrite();
    },

    clearBoardOperatorNote: (key, expectedNote) => {
      if (get().boardOperatorNotesByKey[key]?.note !== expectedNote) return;
      set((state) => ({ boardOperatorNotesByKey: omitKey(state.boardOperatorNotesByKey, key) }));
      schedulePersistedBoardNotesWrite();
    },

    toggleRunControlBar: (threadId) =>
      setEntry(
        "runControlBarExpandedByThreadId",
        threadId,
        !(get().runControlBarExpandedByThreadId[threadId] ?? false),
      ),

    setRunControlBarExpanded: (threadId, expanded) =>
      setEntry("runControlBarExpandedByThreadId", threadId, expanded),

    dismissCompletedPlan: (threadId, planId) =>
      setEntry("dismissedCompletedPlanKeyByThreadId", threadId, planId),

    setWaveExpandedOverride: (key, expanded) =>
      setEntry("waveExpandedOverrideByKey", key, expanded),

    // Half-tile Inspect mode shows the Inspector drawer, which never stacks over the nav overlay.
    setHalfTileMode: (halfTileMode) =>
      set((state) =>
        halfTileMode === "inspect"
          ? {
              halfTileMode,
              navOverlayOpen: false,
              runtimePopoverOpen: false,
              ...(state.workspace.focus && state.inspectedChild.target
                ? { workspace: { ...state.workspace, focusStageOpen: true } }
                : {}),
            }
          : { halfTileMode },
      ),

    revealFocusInspector: () =>
      set((state) =>
        state.workspace.focus && state.inspectedChild.target !== null
          ? {
              workspace: { ...state.workspace, focusStageOpen: true },
              navOverlayOpen: false,
              runtimePopoverOpen: false,
            }
          : state,
      ),

    setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),
    setRuntimePopoverOpen: (runtimePopoverOpen) => set({ runtimePopoverOpen }),
    setSelectedProjectFilterId: (selectedProjectFilterId) => set({ selectedProjectFilterId }),
    openAddProjectModal: () => set({ addProjectModalOpen: true }),
    closeAddProjectModal: () => set({ addProjectModalOpen: false }),

    openSettingsModal: (tab) => {
      set((state) => ({
        settingsModalOpen: true,
        settingsModalTab: tab ?? state.settingsModalTab,
        ...(state.settingsModalOpen && (tab === undefined || tab === state.settingsModalTab)
          ? {}
          : { settingsDirty: false, settingsDiscardPrompt: null, settingsProjectRemoval: null }),
      }));
    },

    closeSettingsModal: () => {
      set((state) => {
        // An open removal confirmation takes Escape first; one in flight keeps Settings open.
        if (state.settingsProjectRemoval !== null) {
          return state.settingsProjectRemoval.pending ? state : { settingsProjectRemoval: null };
        }
        return state.settingsDirty
          ? { settingsDiscardPrompt: state.settingsDiscardPrompt === null ? "close" : null }
          : { settingsModalOpen: false, settingsDiscardPrompt: null };
      });
    },

    setSettingsModalTab: (settingsModalTab) => set({ settingsModalTab }),
    setSettingsDirty: (settingsDirty) =>
      set(settingsDirty ? { settingsDirty } : { settingsDirty, settingsDiscardPrompt: null }),
    setSettingsDiscardPrompt: (settingsDiscardPrompt) => set({ settingsDiscardPrompt }),
    setSettingsProjectRemoval: (settingsProjectRemoval) => set({ settingsProjectRemoval }),
    openSaveRosterDialog: (saveRosterTarget) => set({ saveRosterTarget }),

    setShowRawDelegationTools: (showRawDelegationTools) =>
      updateUiPrefs({ showRawDelegationTools }),
    setStreamWidth: (streamWidth) => updateUiPrefs({ streamWidth }),
    setHudIntensity: (hudIntensity) => {
      if (!isHudIntensity(hudIntensity)) return;
      updateUiPrefs({ hudIntensity }, { hudIntensity });
      applyHudIntensity(hudIntensity);
    },
    setSidebarCollapsed: (sidebarCollapsed) => {
      if (get().workspace.order.length > 1) {
        set((state) => ({
          workspace: { ...state.workspace, libraryPinned: !sidebarCollapsed },
          navOverlayOpen: false,
        }));
      } else updateUiPrefs({ sidebarCollapsed }, { navOverlayOpen: false });
    },
    toggleSidebarCollapsed: () => {
      const { workspace, uiPrefs, setSidebarCollapsed } = get();
      setSidebarCollapsed(
        workspace.order.length > 1
          ? Boolean(workspace.libraryPinned)
          : !resolveCockpitUiPrefs(uiPrefs).sidebarCollapsed,
      );
    },
    setSettledShelfExpanded: (settledShelfExpanded) => updateUiPrefs({ settledShelfExpanded }),
    setShowClaudeVillePortraits: (showClaudeVillePortraits) =>
      updateUiPrefs({ showClaudeVillePortraits }),

    setInspectorSteerDraft: (childKey, text) => {
      set((state) => {
        const drafts = state.inspectorSteerDraftsByChildKey;
        if (text === "") {
          return childKey in drafts
            ? { inspectorSteerDraftsByChildKey: omitKey(drafts, childKey) }
            : state;
        }
        return drafts[childKey] === text
          ? state
          : { inspectorSteerDraftsByChildKey: { ...drafts, [childKey]: text } };
      });
    },

    setAttentionInboxOpen: (attentionInboxOpen) => set({ attentionInboxOpen }),
    dismissAttentionReturnPoint: () => set({ attentionReturnPoint: null }),

    setInspectorTab: (inspectorTab) =>
      set((state) =>
        state.inspectorTab === inspectorTab
          ? state
          : {
              inspectorTab,
              attentionScrollRestores: { timeline: state.attentionScrollRestores.timeline },
            },
      ),

    consumeAttentionScrollRestore: (pane, restore) => {
      set((state) =>
        state.attentionScrollRestores[pane] === restore
          ? { attentionScrollRestores: { ...state.attentionScrollRestores, [pane]: undefined } }
          : state,
      );
    },

    consumeFocusNeedsYou: (nonce) => {
      set((state) =>
        nonce > state.consumedFocusNeedsYouNonce ? { consumedFocusNeedsYouNonce: nonce } : state,
      );
    },

    consumeModelPickerOpenNonce: (nonce) => {
      set((state) =>
        nonce > state.consumedModelPickerOpenNonce
          ? { consumedModelPickerOpenNonce: nonce }
          : state,
      );
    },

    setThreadReading: (id, patch) =>
      set((state) => {
        const previous = state.readingByThreadId[id];
        const next = { ...previous, ...patch };
        if (next.away === previous?.away && next.passage === previous?.passage) return state;
        return {
          readingByThreadId: setBoundedEntry(
            state.readingByThreadId,
            id,
            next.passage || next.away ? next : null,
          ),
        };
      }),
    setLastError: (lastError) => set({ lastError }),
  };

  return {
    actions,
    clearHighlightWaveTimer,
    cancelBoardNotesPersistTimer,
    flushPersistedBoardNotes,
  };
}
