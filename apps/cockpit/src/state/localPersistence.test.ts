import { describe, expect, it, vi } from "vite-plus/test";

import {
  DEFAULT_PERSISTED_UI_PREFS,
  PERSISTENCE_KEYS,
  prunePersistedDrafts,
  patchPersistedUiPrefs,
  readCockpitUiPrefs,
  readPersistedBoardOperatorNotes,
  readPersistedDrafts,
  readPersistedNavigation,
  readPersistedScrollPositions,
  readPersistedUiPrefs,
  removePersistedDraft,
  resolveCockpitUiPrefs,
  writeCockpitUiPrefs,
  writePersistedBoardOperatorNotes,
  writePersistedDraft,
  writePersistedNavigation,
  writePersistedScrollPositions,
  type StorageLike,
} from "./localPersistence.ts";
import { makeMemoryStorage } from "../testUtils/cockpitDataFixtures.ts";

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
    expect(writePersistedDraft("thread-1", drafts["thread-1"], storage)).toBe(true);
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
      length: 1,
      key: () => {
        throw new Error("SecurityError");
      },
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
    expect(writePersistedDraft("t-1", { text: "hi", attachments: [] }, throwingStorage)).toBe(
      false,
    );
    expect(readPersistedScrollPositions(throwingStorage)).toEqual({});

    const corruptStorage = makeMemoryStorage();
    corruptStorage.data.set(PERSISTENCE_KEYS.navigation, "{broken-json");
    writePersistedDraft("bad", { text: "draft", attachments: [] }, corruptStorage);
    corruptStorage.data.set(corruptStorage.key(1)!, '{"nope":true}');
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
    for (let i = 0; i < 101; i += 1) {
      expect(
        writePersistedDraft(
          `thread-${i}`,
          {
            text: `draft ${i}`,
            attachments: [],
            updatedAtMs: 1_000 + i,
          },
          storage,
        ),
      ).toBe(true);
    }
    writePersistedDraft(
      "thread-0",
      {
        text: "recently edited oldest key",
        attachments: [],
        updatedAtMs: 999_999,
      },
      storage,
    );

    prunePersistedDrafts(storage);
    expect(storage.length).toBe(100);
    const reloaded = readPersistedDrafts(storage);
    expect(Object.keys(reloaded)).toHaveLength(100);
    expect(reloaded["thread-0"]?.text).toBe("recently edited oldest key");
    expect(reloaded["thread-1"]).toBeUndefined();
    expect(reloaded["thread-100"]?.text).toBe("draft 100");
  });

  it("does not parse drafts while unrelated keys fill the storage", () => {
    const storage = makeMemoryStorage();
    for (let i = 0; i < 100; i += 1) storage.setItem(`other-${i}`, "{}");
    for (let i = 0; i < 100; i += 1) {
      writePersistedDraft(`thread-${i}`, { text: `draft ${i}`, attachments: [] }, storage);
    }
    const getItem = vi.spyOn(storage, "getItem");
    prunePersistedDrafts(storage);
    expect(getItem).not.toHaveBeenCalled();
    expect(storage.length).toBe(200);
  });

  it("migrates a reappearing legacy record without replacing per-key drafts", () => {
    const storage = makeMemoryStorage();
    const old = { text: "old tab", attachments: [] };
    const legacy = JSON.stringify({
      ...Object.fromEntries(
        Array.from({ length: 100 }, (_, i) => [
          `empty-${i}`,
          {
            text: "",
            attachments: [],
            suppressedRosterIds: [],
            modelSelection: { instanceId: "codex", model: "model" },
            ultrathink: false,
            updatedAtMs: 10 + i,
          },
        ]),
      ),
      "thread:/with spaces": old,
      unfinished: { text: "keep", attachments: [], updatedAtMs: 1 },
    });
    storage.setItem(PERSISTENCE_KEYS.drafts, legacy);
    expect(readPersistedDrafts(storage)).toEqual({
      "thread:/with spaces": old,
      unfinished: { text: "keep", attachments: [], updatedAtMs: 1 },
    });
    expect(storage.getItem(PERSISTENCE_KEYS.drafts)).toBeNull();
    expect(storage.length).toBe(2);

    writePersistedDraft("thread:/with spaces", { ...old, text: "new tab" }, storage);
    storage.setItem(PERSISTENCE_KEYS.drafts, legacy);
    expect(readPersistedDrafts(storage)["thread:/with spaces"]?.text).toBe("new tab");
    expect(storage.getItem(PERSISTENCE_KEYS.drafts)).toBeNull();
  });

  it("retains the legacy record until failed migrations can be retried", () => {
    const storage = makeMemoryStorage();
    const first = { text: "first", attachments: [] };
    const second = { text: "second", attachments: [] };
    const legacy = JSON.stringify({ first, second });
    storage.setItem(PERSISTENCE_KEYS.drafts, legacy);
    const limited: StorageLike = {
      ...storage,
      length: storage.length,
      setItem(key, value) {
        if (value === JSON.stringify(first)) throw new Error("QuotaExceededError");
        storage.setItem(key, value);
      },
    };
    expect(readPersistedDrafts(limited)).toEqual({ first, second });
    expect(storage.getItem(PERSISTENCE_KEYS.drafts)).toBe(JSON.stringify({ first }));
    expect(storage.length).toBe(2);

    expect(removePersistedDraft("second", limited)).toBe(true);
    expect(readPersistedDrafts(limited)).toEqual({ first });
    expect(removePersistedDraft("first", limited)).toBe(true);
    expect(readPersistedDrafts(storage)).toEqual({});
    expect(storage.getItem(PERSISTENCE_KEYS.drafts)).toBeNull();
  });

  it("persists and resolves v1.2 streamWidth, sidebarCollapsed, settledShelfExpanded, and showClaudeVillePortraits prefs safely", () => {
    const storage = makeMemoryStorage();

    expect(readPersistedUiPrefs(storage)).toEqual(DEFAULT_PERSISTED_UI_PREFS);
    expect(readPersistedUiPrefs(storage)).toEqual({
      showRawDelegationTools: false,
      toolGroupingMode: "turns",
      streamWidth: "comfortable",
      sidebarCollapsed: false,
      settledShelfExpanded: false,
      showClaudeVillePortraits: true,
      hudIntensity: "tactical",
    });

    expect(
      writeCockpitUiPrefs(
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
      toolGroupingMode: "turns",
      streamWidth: "wide",
      sidebarCollapsed: true,
      settledShelfExpanded: true,
      showClaudeVillePortraits: true,
      hudIntensity: "tactical",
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
      writeCockpitUiPrefs(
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
      toolGroupingMode: "turns",
      streamWidth: "comfortable",
      sidebarCollapsed: false,
      settledShelfExpanded: false,
      showClaudeVillePortraits: false,
      hudIntensity: "tactical",
    });
    expect(readCockpitUiPrefs(storage).showClaudeVillePortraits).toBe(false);

    // Malformed field values degrade safely to defaults.
    storage.data.set(
      PERSISTENCE_KEYS.prefs,
      JSON.stringify({
        showRawDelegationTools: true,
        summarizeRoutineTools: "yes",
        toolGroupingMode: "everything",
        streamWidth: "ultra-mega",
        sidebarCollapsed: "yes",
        settledShelfExpanded: 1,
        showClaudeVillePortraits: "off",
      }),
    );
    expect(readPersistedUiPrefs(storage)).toEqual({
      showRawDelegationTools: true,
      toolGroupingMode: "turns",
      streamWidth: "comfortable",
      sidebarCollapsed: false,
      settledShelfExpanded: false,
      showClaudeVillePortraits: true,
      hudIntensity: "tactical",
    });
    expect(resolveCockpitUiPrefs(null)).toEqual(DEFAULT_PERSISTED_UI_PREFS);

    // A record from before `toolGroupingMode` migrates on read and drops the old key on write.
    storage.data.set(
      PERSISTENCE_KEYS.prefs,
      JSON.stringify({ summarizeRoutineTools: true, hudIntensity: "overdrive" }),
    );
    expect(readPersistedUiPrefs(storage).toolGroupingMode).toBe("routine");
    expect(patchPersistedUiPrefs({}, DEFAULT_PERSISTED_UI_PREFS, storage)).toBe(true);
    expect(readCockpitUiPrefs(storage)).not.toHaveProperty("summarizeRoutineTools");
    expect(readPersistedUiPrefs(storage).toolGroupingMode).toBe("routine");
    expect(readCockpitUiPrefs(storage).hudIntensity).toBe("overdrive");
    expect(readPersistedUiPrefs(storage).hudIntensity).toBe("overdrive");
    expect(
      writeCockpitUiPrefs({ showRawDelegationTools: false, toolGroupingMode: "off" }, storage),
    ).toBe(true);
    expect(readPersistedUiPrefs(storage).toolGroupingMode).toBe("off");
    storage.data.set(PERSISTENCE_KEYS.prefs, JSON.stringify({ hudIntensity: "max" }));
    expect(readCockpitUiPrefs(storage).hudIntensity).toBeUndefined();
    expect(readPersistedUiPrefs(storage).hudIntensity).toBe("tactical");
  });

  it("keeps independent notes and clears when legacy migration hits quota", () => {
    const storage = makeMemoryStorage();
    const current = { note: "current", updatedAtMs: 5 };
    const legacy = { note: "old", updatedAtMs: 1 };
    expect(writePersistedBoardOperatorNotes({ a: current }, storage)).toBe(true);
    storage.setItem(
      PERSISTENCE_KEYS.boardNotes,
      JSON.stringify({ a: legacy, b: legacy, c: legacy }),
    );
    const limited: StorageLike = {
      ...storage,
      get length() {
        return storage.length;
      },
      setItem(key, value) {
        if (value === JSON.stringify(legacy)) throw new Error("QuotaExceededError");
        storage.setItem(key, value);
      },
    };
    expect(readPersistedBoardOperatorNotes(limited)).toEqual({ a: current, b: legacy, c: legacy });
    const dirty = new Set(["b", "d"]);
    writePersistedBoardOperatorNotes({ d: legacy }, limited, dirty);
    expect([...dirty]).toEqual(["d"]);
    expect(readPersistedBoardOperatorNotes(storage)).toEqual({ a: current, c: legacy });
    writePersistedBoardOperatorNotes({ d: legacy }, storage, dirty);
    expect(readPersistedBoardOperatorNotes(storage)).toEqual({ a: current, c: legacy, d: legacy });
  });

  it("persists, validates, and LRU-prunes host-only board operator notes", () => {
    const storage = makeMemoryStorage();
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
    const notes = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [
        String(index),
        { note: String(index), updatedAtMs: index + 100 },
      ]),
    );
    const dirty = new Set(Object.keys(notes));
    writePersistedBoardOperatorNotes(notes, storage, dirty);
    expect(dirty.size).toBe(0);
    expect(storage.getItem(PERSISTENCE_KEYS.boardNotes)).toBeNull();
    expect(readPersistedBoardOperatorNotes(storage)).toEqual(notes);
    writePersistedBoardOperatorNotes({}, storage, new Set(["0"]));
    expect(readPersistedBoardOperatorNotes(storage)).not.toHaveProperty("0");
    expect(readPersistedBoardOperatorNotes(storage)).not.toHaveProperty("valid");
  });

  it("writes per-key v2 board notes without dual-writing v1 or scanning storage on edit", () => {
    const storage = makeMemoryStorage();
    let keyScans = 0;
    const tracked: StorageLike = {
      get length() {
        return storage.length;
      },
      key(index) {
        keyScans += 1;
        return storage.key(index);
      },
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => storage.setItem(key, value),
      removeItem: (key) => storage.removeItem(key),
    };
    const entry = { note: "Keep contrast", updatedAtMs: 42 };
    expect(writePersistedBoardOperatorNotes({ "thread-1::att-1": entry }, tracked)).toBe(true);
    expect(keyScans).toBe(0);
    expect(storage.getItem(PERSISTENCE_KEYS.boardNotes)).toBeNull();
    expect(readPersistedBoardOperatorNotes(storage)).toEqual({ "thread-1::att-1": entry });

    // Stale v1 dual-write records with perKey: true are removed on read without overriding v2 notes.
    storage.setItem(
      PERSISTENCE_KEYS.boardNotes,
      JSON.stringify({ "thread-1::att-1": { note: "Stale", updatedAtMs: 1 }, perKey: true }),
    );
    expect(readPersistedBoardOperatorNotes(storage)).toEqual({ "thread-1::att-1": entry });
    expect(storage.getItem(PERSISTENCE_KEYS.boardNotes)).toBeNull();
  });
});
