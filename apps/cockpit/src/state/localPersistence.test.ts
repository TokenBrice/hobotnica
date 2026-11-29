import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_PERSISTED_UI_PREFS,
  PERSISTENCE_KEYS,
  readCockpitUiPrefs,
  readPersistedBoardOperatorNotes,
  readPersistedDrafts,
  readPersistedNavigation,
  readPersistedScrollPositions,
  readPersistedUiPrefs,
  resolveCockpitUiPrefs,
  writeCockpitUiPrefs,
  writePersistedBoardOperatorNotes,
  writePersistedDrafts,
  writePersistedNavigation,
  writePersistedScrollPositions,
  writePersistedUiPrefs,
  type StorageLike,
} from "./localPersistence.ts";

function makeMemoryStorage(): StorageLike & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

describe("localPersistence", () => {
  it("persists and restores navigation, composer drafts, and scroll positions", () => {
    const storage = makeMemoryStorage();

    expect(writePersistedNavigation({ activeThreadId: "thread-1" }, storage)).toBe(true);
    expect(readPersistedNavigation(storage)).toEqual({
      activeThreadId: "thread-1",
    });

    const drafts = {
      "thread-1": {
        text: "Investigate timeout",
        attachments: [
          {
            type: "file" as const,
            id: "att-1",
            name: "trace.log",
            mimeType: "text/plain",
            sizeBytes: 128,
          },
        ],
        interactionMode: "plan" as const,
        workspaceMode: "worktree" as const,
        baseRef: "origin/main",
        ultrathink: true,
      },
    };
    expect(writePersistedDrafts(drafts, storage)).toBe(true);
    expect(readPersistedDrafts(storage)).toEqual(drafts);

    const scroll = {
      "thread-1": { scrollTop: 420, followBottom: false },
      "thread-2": {
        scrollTop: 90,
        followBottom: false,
        anchor: { itemKey: "thread-2:item-4", offsetPx: -12 },
      },
    };
    expect(writePersistedScrollPositions(scroll, storage)).toBe(true);
    expect(readPersistedScrollPositions(storage)).toEqual(scroll);
  });

  it("drops malformed persisted scroll anchors while keeping the scroll position", () => {
    const storage = makeMemoryStorage();
    storage.data.set(
      PERSISTENCE_KEYS.scrollPositions,
      JSON.stringify({
        "missing-key": { scrollTop: 10, followBottom: false, anchor: { offsetPx: 4 } },
        "empty-key": { scrollTop: 20, followBottom: false, anchor: { itemKey: "", offsetPx: 4 } },
        "string-offset": {
          scrollTop: 30,
          followBottom: false,
          anchor: { itemKey: "row-1", offsetPx: "4" },
        },
        "not-object": { scrollTop: 40, followBottom: false, anchor: "row-1" },
        "extra-fields": {
          scrollTop: 50,
          followBottom: false,
          anchor: { itemKey: "row-2", offsetPx: -8, stray: true },
        },
      }),
    );
    expect(readPersistedScrollPositions(storage)).toEqual({
      "missing-key": { scrollTop: 10, followBottom: false },
      "empty-key": { scrollTop: 20, followBottom: false },
      "string-offset": { scrollTop: 30, followBottom: false },
      "not-object": { scrollTop: 40, followBottom: false },
      "extra-fields": {
        scrollTop: 50,
        followBottom: false,
        anchor: { itemKey: "row-2", offsetPx: -8 },
      },
    });
  });

  it("falls back safely when storage is unavailable, throws quota errors, or holds corrupted JSON", () => {
    expect(readPersistedNavigation(null)).toEqual({ activeThreadId: null });
    expect(writePersistedNavigation({ activeThreadId: "t-1" }, null)).toBe(false);

    const throwingStorage: StorageLike = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(readPersistedDrafts(throwingStorage)).toEqual({});
    expect(writePersistedDrafts({ "t-1": { text: "hi", attachments: [] } }, throwingStorage)).toBe(
      false,
    );
    expect(readPersistedScrollPositions(throwingStorage)).toEqual({});

    const corruptStorage = makeMemoryStorage();
    corruptStorage.data.set(PERSISTENCE_KEYS.navigation, "{broken-json");
    corruptStorage.data.set(PERSISTENCE_KEYS.drafts, JSON.stringify({ bad: { nope: true } }));
    corruptStorage.data.set(
      PERSISTENCE_KEYS.scrollPositions,
      JSON.stringify({ bad: { scrollTop: -5, followBottom: true } }),
    );

    expect(readPersistedNavigation(corruptStorage)).toEqual({
      activeThreadId: null,
    });
    expect(readPersistedDrafts(corruptStorage)).toEqual({});
    expect(readPersistedScrollPositions(corruptStorage)).toEqual({});
  });

  it("restores the thread from a legacy navigation record and ignores the tab", () => {
    const storage = makeMemoryStorage();
    storage.data.set(
      PERSISTENCE_KEYS.navigation,
      JSON.stringify({ activeThreadId: "thread-1", activeNavTab: "settled" }),
    );
    expect(readPersistedNavigation(storage)).toEqual({ activeThreadId: "thread-1" });
  });

  it("prunes persisted drafts by updatedAtMs LRU rather than object insertion order", () => {
    const storage = makeMemoryStorage();
    const drafts: Record<
      string,
      {
        readonly text: string;
        readonly attachments: ReadonlyArray<never>;
        readonly updatedAtMs: number;
      }
    > = {};
    for (let i = 0; i < 101; i += 1) {
      drafts[`thread-${i}`] = {
        text: `draft ${i}`,
        attachments: [],
        updatedAtMs: 1_000 + i,
      };
    }
    // Re-touch the earliest-inserted key so it is now the most recently updated draft.
    drafts["thread-0"] = {
      text: "recently edited oldest key",
      attachments: [],
      updatedAtMs: 999_999,
    };

    expect(writePersistedDrafts(drafts, storage)).toBe(true);
    const reloaded = readPersistedDrafts(storage);
    expect(Object.keys(reloaded)).toHaveLength(100);
    expect(reloaded["thread-0"]?.text).toBe("recently edited oldest key");
    expect(reloaded["thread-1"]).toBeUndefined();
    expect(reloaded["thread-100"]?.text).toBe("draft 100");
  });

  it("persists and resolves v1.2 streamWidth, sidebarCollapsed, settledShelfExpanded, and showClaudeVillePortraits prefs safely", () => {
    const storage = makeMemoryStorage();

    expect(readPersistedUiPrefs(storage)).toEqual(DEFAULT_PERSISTED_UI_PREFS);
    expect(readPersistedUiPrefs(storage)).toEqual({
      showRawDelegationTools: false,
      streamWidth: "comfortable",
      sidebarCollapsed: false,
      settledShelfExpanded: false,
      showClaudeVillePortraits: true,
    });

    expect(
      writePersistedUiPrefs(
        {
          showRawDelegationTools: true,
          streamWidth: "wide",
          sidebarCollapsed: true,
          settledShelfExpanded: true,
        },
        storage,
      ),
    ).toBe(true);
    expect(readPersistedUiPrefs(storage)).toEqual({
      showRawDelegationTools: true,
      streamWidth: "wide",
      sidebarCollapsed: true,
      settledShelfExpanded: true,
      showClaudeVillePortraits: true,
    });

    expect(
      writeCockpitUiPrefs(
        {
          showRawDelegationTools: false,
          streamWidth: "full",
          sidebarCollapsed: false,
          settledShelfExpanded: true,
        },
        storage,
      ),
    ).toBe(true);
    expect(readCockpitUiPrefs(storage)).toEqual({
      showRawDelegationTools: false,
      streamWidth: "full",
      sidebarCollapsed: false,
      settledShelfExpanded: true,
    });

    expect(
      writePersistedUiPrefs(
        {
          showRawDelegationTools: false,
          streamWidth: "comfortable",
          sidebarCollapsed: false,
          settledShelfExpanded: false,
          showClaudeVillePortraits: false,
        },
        storage,
      ),
    ).toBe(true);
    expect(readPersistedUiPrefs(storage)).toEqual({
      showRawDelegationTools: false,
      streamWidth: "comfortable",
      sidebarCollapsed: false,
      settledShelfExpanded: false,
      showClaudeVillePortraits: false,
    });
    expect(readCockpitUiPrefs(storage).showClaudeVillePortraits).toBe(false);

    // Malformed field values degrade safely to defaults.
    storage.data.set(
      PERSISTENCE_KEYS.prefs,
      JSON.stringify({
        showRawDelegationTools: true,
        streamWidth: "ultra-mega",
        sidebarCollapsed: "yes",
        settledShelfExpanded: 1,
        showClaudeVillePortraits: "off",
      }),
    );
    expect(readPersistedUiPrefs(storage)).toEqual({
      showRawDelegationTools: true,
      streamWidth: "comfortable",
      sidebarCollapsed: false,
      settledShelfExpanded: false,
      showClaudeVillePortraits: true,
    });
    expect(resolveCockpitUiPrefs(null)).toEqual(DEFAULT_PERSISTED_UI_PREFS);
  });

  it("persists, validates, and LRU-prunes host-only board operator notes", () => {
    const storage = makeMemoryStorage();
    expect(
      writePersistedBoardOperatorNotes(
        { "thread-1::att-1": { note: "Prefer A", updatedAtMs: 1_000 } },
        storage,
      ),
    ).toBe(true);
    expect(readPersistedBoardOperatorNotes(storage)).toEqual({
      "thread-1::att-1": { note: "Prefer A", updatedAtMs: 1_000 },
    });

    storage.data.set(
      PERSISTENCE_KEYS.boardNotes,
      JSON.stringify({
        empty: { note: "", updatedAtMs: 10 },
        malformed: { note: 123, updatedAtMs: 10 },
        valid: { note: "Keep contrast", updatedAtMs: 25 },
      }),
    );
    expect(readPersistedBoardOperatorNotes(storage)).toEqual({
      valid: { note: "Keep contrast", updatedAtMs: 25 },
    });
  });
});
