import { newClientId } from "../cockpitHelpers.ts";
import {
  appendMarkdownToDraftText,
  formatGitHobotnicaDraftMarkdown,
} from "../gitHobotnicaDraft.ts";
import {
  resolveStorage,
  prunePersistedDrafts,
  removePersistedDraft,
  writePersistedDraft,
  writePersistedScrollPositions,
  type ComposerDraft,
} from "../localPersistence.ts";
import type { ShellState } from "../shellReducer.ts";
import type { StoreContext } from "./context.ts";
import {
  DRAFT_PERSIST_DEBOUNCE_MS,
  EMPTY_COMPOSER_DRAFT,
  LIVE_DICTATION_PERSIST_MAX_WAIT_MS,
  omitKey,
} from "./storeHelpers.ts";
import { errorMessageOf } from "../valueHelpers.ts";
import type { CockpitStoreState, LastDictationUndo, PendingDraftUpload } from "./types.ts";

type DraftActionKeys =
  | "applyExternalDictation"
  | "writeLiveDictationDraft"
  | "useRawDictationTranscript"
  | "useCleanedDictationTranscript"
  | "undoLastDictation"
  | "updateThreadDraft"
  | "setFreshContext"
  | "clearSubmittedDraft"
  | "clearThreadDraft"
  | "assignGitHobotnicaDraftThread"
  | "insertGitHobotnicaDraft"
  | "dismissGitHobotnicaDraft"
  | "startDraftImageUploads"
  | "retryDraftImageUpload"
  | "removeDraftImageUpload"
  | "setThreadScrollPosition";

type PendingUploads = CockpitStoreState["pendingUploadsByDraftKey"];

function removePendingUploadEntry(
  map: PendingUploads,
  draftKey: string,
  uploadId: string,
): PendingUploads {
  const current = map[draftKey];
  if (!current) return map;
  const nextList = current.filter((entry) => entry.id !== uploadId);
  if (nextList.length === current.length) return map;
  return nextList.length === 0 ? omitKey(map, draftKey) : { ...map, [draftKey]: nextList };
}

function isUploading(uploads: PendingUploads, draftKey: string, uploadId: string): boolean {
  return (
    uploads[draftKey]?.some((item) => item.id === uploadId && item.status === "uploading") ?? false
  );
}

/** Composer drafts, their debounced persistence, pending image uploads, and scroll positions. */
export function createDraftsSlice(ctx: StoreContext) {
  const { set, get, storage } = ctx;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let livePersistTimer: ReturnType<typeof setTimeout> | null = null;
  const dirtyDraftKeys = new Set<string>();
  const uploadRunToken = new Map<string, { draftKey: string; projectId: string | undefined }>();
  // Owners of drafts whose thread row has left the shell, for a project removed in a later frame.
  const departedDraftProjects = new Map<string, string>();

  const clearPersistTimers = () => {
    if (persistTimer !== null) clearTimeout(persistTimer);
    if (livePersistTimer !== null) clearTimeout(livePersistTimer);
    persistTimer = null;
    livePersistTimer = null;
  };

  // Pruning and other windows can evict drafts previously written by this window.
  const storageSize = () => {
    try {
      return resolveStorage(storage)?.length;
    } catch {
      return undefined;
    }
  };

  const flushPersistedDrafts = () => {
    clearPersistTimers();
    if (dirtyDraftKeys.size === 0) return;
    const { draftsByThreadId } = get();
    const before = storageSize();
    for (const threadId of dirtyDraftKeys) {
      const draft = Object.hasOwn(draftsByThreadId, threadId)
        ? draftsByThreadId[threadId]
        : undefined;
      const saved =
        draft === undefined
          ? removePersistedDraft(threadId, storage)
          : writePersistedDraft(threadId, draft, storage);
      if (saved) dirtyDraftKeys.delete(threadId);
    }
    if (before === undefined || (storageSize() ?? Infinity) > before) prunePersistedDrafts(storage);
  };

  const schedulePersistedDraftsWrite = (threadId: string) => {
    dirtyDraftKeys.add(threadId);
    if (persistTimer !== null) clearTimeout(persistTimer);
    persistTimer = setTimeout(flushPersistedDrafts, DRAFT_PERSIST_DEBOUNCE_MS);
  };

  const cancelPersistTimer = () => {
    clearPersistTimers();
    dirtyDraftKeys.clear();
  };

  const undoAfterEdit = (state: CockpitStoreState, threadId: string) =>
    state.lastDictationUndo?.draftKey === threadId ? null : state.lastDictationUndo;

  const writeDraft = (threadId: string, draft: ComposerDraft, undo?: LastDictationUndo) => {
    set((state) => ({
      draftsByThreadId: {
        ...state.draftsByThreadId,
        [threadId]: { ...draft, updatedAtMs: Date.now() },
      },
      lastDictationUndo: undo ?? undoAfterEdit(state, threadId),
    }));
    schedulePersistedDraftsWrite(threadId);
  };

  const showTranscript = (draftKey: string, cleaned: boolean) => {
    const { lastDictationUndo: undo, draftsByThreadId } = get();
    if (undo?.draftKey !== draftKey || (undo.cleaned ?? false) === cleaned) return false;
    const text = cleaned ? undo.cleanedDraftText : undo.rawDraftText;
    if (text === undefined) return false;
    writeDraft(
      draftKey,
      { ...(draftsByThreadId[draftKey] ?? EMPTY_COMPOSER_DRAFT), text },
      { ...undo, cleaned },
    );
    return true;
  };

  const runDraftUpload = (draftKey: string, threadId: string, entry: PendingDraftUpload) => {
    const epoch = ctx.runtime.epoch;
    // Project removal may arrive after its thread rows have left the shell.
    const { shell } = get();
    const runToken = {
      draftKey,
      projectId:
        shell.threadsById[threadId]?.projectId ??
        shell.archivedThreadsById[threadId]?.projectId ??
        uploadRunToken.get(entry.id)?.projectId,
    };
    uploadRunToken.set(entry.id, runToken);
    const isCurrentRun = () =>
      epoch === ctx.runtime.epoch && uploadRunToken.get(entry.id) === runToken;
    const upload =
      entry.source === undefined
        ? get().uploadAttachment(threadId, entry.file)
        : get().uploadAttachment(threadId, entry.file, { source: entry.source });
    void upload
      .then((attachment) => {
        if (!isCurrentRun()) return;
        uploadRunToken.delete(entry.id);
        let committed = false;
        set((state) => {
          if (!isUploading(state.pendingUploadsByDraftKey, draftKey, entry.id)) return state;
          committed = true;
          const currentDraft = state.draftsByThreadId[draftKey] ?? EMPTY_COMPOSER_DRAFT;
          return {
            pendingUploadsByDraftKey: removePendingUploadEntry(
              state.pendingUploadsByDraftKey,
              draftKey,
              entry.id,
            ),
            draftsByThreadId: {
              ...state.draftsByThreadId,
              [draftKey]: {
                ...currentDraft,
                attachments: [...currentDraft.attachments, attachment],
                updatedAtMs: Date.now(),
              },
            },
          };
        });
        if (committed) schedulePersistedDraftsWrite(draftKey);
      })
      .catch((error: unknown) => {
        if (!isCurrentRun()) return;
        const message = errorMessageOf(error);
        set((state) => {
          const existing = state.pendingUploadsByDraftKey[draftKey];
          if (!existing || !isUploading(state.pendingUploadsByDraftKey, draftKey, entry.id)) {
            return state;
          }
          return {
            pendingUploadsByDraftKey: {
              ...state.pendingUploadsByDraftKey,
              [draftKey]: existing.map((item) =>
                item.id === entry.id
                  ? { ...item, status: "failed" as const, error: message }
                  : item,
              ),
            },
          };
        });
      });
  };

  const actions: Pick<CockpitStoreState, DraftActionKeys> = {
    updateThreadDraft: (threadId, updater) => {
      const current = get().draftsByThreadId[threadId] ?? EMPTY_COMPOSER_DRAFT;
      writeDraft(threadId, updater(current));
    },

    applyExternalDictation: ({
      draftKey,
      text,
      mode,
      previousText: inputPreviousText,
      insertedText = text,
      rawText,
      cleaned,
      rawDraftText,
      cleanedDraftText,
    }) => {
      const current = get().draftsByThreadId[draftKey] ?? EMPTY_COMPOSER_DRAFT;
      const previousText = inputPreviousText ?? current.text;
      const prefix = mode === "append" && previousText ? previousText : "";
      const merge = (value: string) => {
        const separator = prefix && !/\s$/u.test(prefix) && !/^\s/u.test(value) ? " " : "";
        return prefix + separator + value;
      };
      const nextText = merge(text);
      writeDraft(
        draftKey,
        { ...current, text: nextText },
        {
          draftKey,
          previousText,
          insertedText,
          ...(cleaned &&
            rawText?.trim() &&
            rawText !== insertedText && {
              cleaned: true,
              rawDraftText: rawDraftText ?? merge(rawText),
              cleanedDraftText: cleanedDraftText ?? nextText,
            }),
          ...(!cleaned &&
            cleanedDraftText !== undefined && {
              cleaned: false,
              rawDraftText: rawDraftText ?? nextText,
              cleanedDraftText,
            }),
        },
      );
      flushPersistedDrafts();
    },

    writeLiveDictationDraft: (draftKey, text) => {
      const current = get().draftsByThreadId[draftKey] ?? EMPTY_COMPOSER_DRAFT;
      if (current.text === text) return;
      set((state) => ({
        draftsByThreadId: {
          ...state.draftsByThreadId,
          [draftKey]: { ...current, text, updatedAtMs: Date.now() },
        },
      }));
      dirtyDraftKeys.add(draftKey);
      // Partials keep arriving, so a debounce would never settle while the user speaks.
      livePersistTimer ??= setTimeout(flushPersistedDrafts, LIVE_DICTATION_PERSIST_MAX_WAIT_MS);
    },

    useRawDictationTranscript: (draftKey) => showTranscript(draftKey, false),

    useCleanedDictationTranscript: (draftKey) => showTranscript(draftKey, true),

    undoLastDictation: (draftKey) => {
      const undo = get().lastDictationUndo;
      if (undo?.draftKey !== draftKey) return false;
      get().updateThreadDraft(draftKey, (draft) => ({ ...draft, text: undo.previousText }));
      return true;
    },

    setFreshContext: (threadId, pending, expected) => {
      set((state) => {
        const current = state.freshContextByThreadId.get(threadId);
        if (expected !== undefined && current !== expected) return state;
        if (pending === null && current === undefined) return state;
        const freshContextByThreadId = new Map(state.freshContextByThreadId);
        if (pending === null) freshContextByThreadId.delete(threadId);
        else freshContextByThreadId.set(threadId, pending);
        return { freshContextByThreadId };
      });
    },

    clearSubmittedDraft: (threadId, expected) => {
      const submittedAttachmentIds = new Set(expected.attachmentIds);
      set((state) => {
        const latest = state.draftsByThreadId[threadId];
        if (latest === undefined) return state;
        dirtyDraftKeys.add(threadId);
        const lastDictationUndo = undoAfterEdit(state, threadId);
        const { suppressedRosterIds, ...base } = latest;
        const attachments = base.attachments.filter(
          (attachment) => !submittedAttachmentIds.has(attachment.id),
        );
        const sentText = base.text === expected.text;
        const text = sentText ? "" : base.text;
        const remainingRosterIds = sentText ? undefined : suppressedRosterIds;
        if (text === "" && attachments.length === 0 && !remainingRosterIds?.length) {
          return { lastDictationUndo, draftsByThreadId: omitKey(state.draftsByThreadId, threadId) };
        }
        const nextDraft: ComposerDraft = {
          ...base,
          ...(remainingRosterIds === undefined ? {} : { suppressedRosterIds: remainingRosterIds }),
          text,
          attachments,
          ultrathink: false,
          ...(expected.nextModelSelection !== undefined
            ? { modelSelection: expected.nextModelSelection }
            : {}),
          updatedAtMs: Date.now(),
        };
        return {
          lastDictationUndo,
          draftsByThreadId: { ...state.draftsByThreadId, [threadId]: nextDraft },
        };
      });
      flushPersistedDrafts();
    },

    clearThreadDraft: (threadId) => {
      get().setFreshContext(threadId, null);
      set((state) => {
        const uploads = state.pendingUploadsByDraftKey[threadId];
        if (!uploads && !Object.hasOwn(state.draftsByThreadId, threadId)) return state;
        for (const upload of uploads ?? []) uploadRunToken.delete(upload.id);
        return {
          lastDictationUndo: undoAfterEdit(state, threadId),
          draftsByThreadId: omitKey(state.draftsByThreadId, threadId),
          pendingUploadsByDraftKey: omitKey(state.pendingUploadsByDraftKey, threadId),
        };
      });
      dirtyDraftKeys.add(threadId);
      flushPersistedDrafts();
    },

    assignGitHobotnicaDraftThread: (draftId, threadId) => {
      set((state) => {
        if (!state.pendingGitHobotnicaDrafts.some((entry) => entry.id === draftId)) return state;
        return {
          pendingGitHobotnicaDrafts: state.pendingGitHobotnicaDrafts.map((entry) =>
            entry.id === draftId
              ? { ...entry, targetThreadId: threadId, candidateThreadIds: [] }
              : entry,
          ),
        };
      });
    },

    insertGitHobotnicaDraft: (draftId, threadId) => {
      const entry = get().pendingGitHobotnicaDrafts.find((item) => item.id === draftId);
      if (!entry) return false;
      const snippet = formatGitHobotnicaDraftMarkdown(entry);
      get().updateThreadDraft(threadId, (current) => ({
        ...current,
        text: appendMarkdownToDraftText(current.text, snippet),
      }));
      get().dismissGitHobotnicaDraft(draftId);
      return true;
    },

    dismissGitHobotnicaDraft: (draftId) => {
      set((state) => {
        const next = state.pendingGitHobotnicaDrafts.filter((item) => item.id !== draftId);
        return next.length === state.pendingGitHobotnicaDrafts.length
          ? state
          : { pendingGitHobotnicaDrafts: next };
      });
    },

    startDraftImageUploads: (draftKey, threadId, files, options) => {
      if (files.length === 0) return;
      const entries: PendingDraftUpload[] = files.map((file) => ({
        id: newClientId("upload"),
        name: file.name || "image",
        mimeType: file.type || "application/octet-stream",
        status: "uploading",
        file,
        ...(options?.source === undefined ? {} : { source: options.source }),
      }));
      set((state) => ({
        pendingUploadsByDraftKey: {
          ...state.pendingUploadsByDraftKey,
          [draftKey]: [...(state.pendingUploadsByDraftKey[draftKey] ?? []), ...entries],
        },
      }));
      for (const entry of entries) runDraftUpload(draftKey, threadId, entry);
    },

    retryDraftImageUpload: (draftKey, threadId, uploadId) => {
      const existing = get().pendingUploadsByDraftKey[draftKey]?.find(
        (entry) => entry.id === uploadId && entry.status === "failed",
      );
      if (!existing) return;
      const retrying: PendingDraftUpload = {
        id: existing.id,
        name: existing.name,
        mimeType: existing.mimeType,
        status: "uploading",
        file: existing.file,
        ...(existing.source === undefined ? {} : { source: existing.source }),
      };
      set((state) => {
        const list = state.pendingUploadsByDraftKey[draftKey];
        if (!list) return state;
        return {
          pendingUploadsByDraftKey: {
            ...state.pendingUploadsByDraftKey,
            [draftKey]: list.map((item) => (item.id === uploadId ? retrying : item)),
          },
        };
      });
      runDraftUpload(draftKey, threadId, retrying);
    },

    removeDraftImageUpload: (draftKey, uploadId) => {
      uploadRunToken.delete(uploadId);
      set((state) => {
        const next = removePendingUploadEntry(state.pendingUploadsByDraftKey, draftKey, uploadId);
        return next === state.pendingUploadsByDraftKey ? state : { pendingUploadsByDraftKey: next };
      });
    },

    setThreadScrollPosition: (threadId, position) => {
      set((state) => {
        // Re-insert last: persistence evicts from the front once the map is full.
        const { [threadId]: _previous, ...others } = state.scrollByThreadId;
        const scrollByThreadId = { ...others, [threadId]: position };
        writePersistedScrollPositions(scrollByThreadId, storage);
        return { scrollByThreadId };
      });
    },
  };

  return {
    actions,
    flushPersistedDrafts,
    cancelPersistTimer,
    /** Call with the shell a frame batch replaced; archived threads keep their drafts. */
    rememberDraftProjects: (before: ShellState) => {
      const { draftsByThreadId, pendingUploadsByDraftKey } = get();
      const hasDraft = (key: string) =>
        Object.hasOwn(draftsByThreadId, key) || Object.hasOwn(pendingUploadsByDraftKey, key);
      for (const key of departedDraftProjects.keys()) {
        if (!hasDraft(key)) departedDraftProjects.delete(key);
      }
      for (const key of [
        ...Object.keys(draftsByThreadId),
        ...Object.keys(pendingUploadsByDraftKey),
      ]) {
        const projectId = (before.threadsById[key] ?? before.archivedThreadsById[key])?.projectId;
        if (projectId !== undefined) departedDraftProjects.set(key, projectId);
      }
    },
    draftKeysForProjects: (projectIds: ReadonlySet<string>) => {
      const keys = new Set<string>();
      for (const [draftKey, projectId] of departedDraftProjects) {
        if (projectIds.has(projectId)) keys.add(draftKey);
      }
      for (const { draftKey, projectId } of uploadRunToken.values()) {
        if (projectId !== undefined && projectIds.has(projectId)) keys.add(draftKey);
      }
      return keys;
    },
    /** Reset: in-flight uploads must not land in the next session's drafts. */
    forgetUploads: () => {
      uploadRunToken.clear();
      departedDraftProjects.clear();
    },
  };
}
