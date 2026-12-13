import {
  pruneBoardOperatorNotesLru,
  pruneBoardSelectionsLru,
  resolveCockpitUiPrefs,
  writeCockpitUiPrefs,
  writePersistedBoardOperatorNotes,
  writePersistedBoardSelections,
  type PersistedUiPrefs,
} from "../localPersistence.ts";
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
  | "setBoardSelection"
  | "setBoardOperatorNote"
  | "clearBoardOperatorNote"
  | "toggleRunControlBar"
  | "setRunControlBarExpanded"
  | "dismissCompletedPlan"
  | "setWaveExpandedOverride"
  | "setHalfTileMode"
  | "setNavOverlayOpen"
  | "setCommandPaletteOpen"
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
  | "setLastError";

type EntryField =
  | "fleetOpenByThreadId"
  | "fleetViewByThreadId"
  | "pinnedCompareKeysByThreadId"
  | "runControlBarExpandedByThreadId"
  | "dismissedCompletedPlanKeyByThreadId"
  | "waveExpandedOverrideByKey";

type EntryOf<K extends EntryField> =
  CockpitStoreState[K] extends Readonly<Record<string, infer V>> ? V : never;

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
    setFleetRailOpen: (threadId, open) => setEntry("fleetOpenByThreadId", threadId, open),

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
      const current = get().pinnedCompareKeysByThreadId[threadId] ?? [];
      setEntry(
        "pinnedCompareKeysByThreadId",
        threadId,
        current.includes(key) ? current.filter((existing) => existing !== key) : [...current, key],
      );
    },

    setCompareOpen: (open) =>
      set((state) => ({
        // Without a thread the Council lens shows its picker instead of an empty compare.
        compareOpen: open && state.activeThreadId !== null,
        compareSeatKeysByThreadId: {},
        activeLens: open
          ? "council"
          : state.activeLens === "council"
            ? "synapse"
            : state.activeLens,
      })),

    openCompareWithKeys: (threadId, keys) =>
      set((state) => ({
        compareSeatKeysByThreadId: {
          ...state.compareSeatKeysByThreadId,
          [threadId]: Array.from(new Set(keys)),
        },
        compareOpen: true,
        activeLens: "council",
      })),

    setActiveLens: (lens) =>
      set((state) => ({
        activeLens: lens,
        compareOpen: lens === "council" && state.activeThreadId !== null,
        navOverlayOpen: false,
        ...(state.activeLens === "council" && lens !== "council"
          ? { compareSeatKeysByThreadId: {} }
          : {}),
        ...(lens === "triage" ? { attentionInboxOpen: false } : {}),
      })),

    setSynapseNarrativeFocus: (synapseNarrativeFocus) => set({ synapseNarrativeFocus }),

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

    setHalfTileMode: (halfTileMode) => set({ halfTileMode }),

    setNavOverlayOpen: (navOverlayOpen) => set({ navOverlayOpen }),
    setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),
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
    setSidebarCollapsed: (sidebarCollapsed) =>
      updateUiPrefs({ sidebarCollapsed }, { navOverlayOpen: false }),
    toggleSidebarCollapsed: () =>
      updateUiPrefs(
        { sidebarCollapsed: !resolveCockpitUiPrefs(get().uiPrefs).sidebarCollapsed },
        { navOverlayOpen: false },
      ),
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

    setLastError: (lastError) => set({ lastError }),
  };

  return {
    actions,
    clearHighlightWaveTimer,
    cancelBoardNotesPersistTimer,
    flushPersistedBoardNotes,
  };
}
