import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const FIXED_NOW_MS = Date.parse("2026-11-27T12:00:00.000Z");

import { getT, getLanguage, resetI18nForTest, setLanguage } from "./i18n/index.ts";
import {
  getCachedHighlightsEngine,
  loadHighlightsEngine,
  resetHighlightsBridgeForTest,
} from "./markdown/highlightBridgeCore.ts";
import {
  resetAttentionScrollForTest,
  readAttentionScroll,
  registerAttentionScroll,
} from "./state/attentionScroll.ts";
import {
  beginDraftSubmission,
  resetBoardFeedbackContextForTest,
} from "./state/boardFeedbackContext.ts";
import {
  CLAUDEVILLE_PORTRAIT_AVAILABLE_STORAGE_KEY,
  resetClaudeVillePortraitCacheForTest,
} from "./state/claudevillePortraitCache.ts";
import {
  getContextMenuState,
  openContextMenu,
  resetContextMenuForTest,
} from "./state/contextMenu.ts";
import {
  getCouncilCacheGeneration,
  patchCouncilScopeMemory,
  readCachedCouncilReport,
  readCouncilScopeMemory,
  resetCouncilSessionCacheForTest,
  writeCachedCouncilReport,
} from "./state/councilSessionCache.ts";
import {
  getElapsedTimerListenerCountForTest,
  registerElapsedElement,
  resetElapsedTimerForTest,
} from "./state/elapsedTimer.ts";
import {
  getSharedClockListenerCountForTest,
  resetSharedClockForTest,
  subscribeSharedTick,
} from "./state/sharedClock.ts";
import {
  getActiveProviderSettingsTarget,
  resetProviderSettingsTargetForTest,
  consumeProviderSettingsTarget,
  requestProviderSettings,
} from "./components/providerSettingsTarget.ts";
import {
  getVoiceSnapshot,
  resetVoiceSessionForTest,
  startRecording,
} from "./state/voiceSessionCore.ts";
import { assertCockpitSharedStateCleanForTest } from "./testUtils/cockpitLeakGuard.ts";
import { resetCockpitSingletonStateForTest } from "./testUtils/testResetHooks.ts";

describe("cockpit shared test setup", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetCockpitSingletonStateForTest();
  });

  it("clears shared clock and elapsed timer listeners through reset hooks", () => {
    const unsubscribe = subscribeSharedTick(() => {});
    expect(getSharedClockListenerCountForTest()).toBe(1);
    resetSharedClockForTest();
    expect(getSharedClockListenerCountForTest()).toBe(0);
    unsubscribe();

    const element = document.createElement("span");
    document.body.appendChild(element);
    const stop = registerElapsedElement(element, FIXED_NOW_MS - 1_000, null);
    expect(getElapsedTimerListenerCountForTest()).toBe(1);
    expect(getSharedClockListenerCountForTest()).toBe(1);
    resetElapsedTimerForTest();
    expect(getElapsedTimerListenerCountForTest()).toBe(0);
    expect(getSharedClockListenerCountForTest()).toBe(0);
    stop();
  });

  it("fails the leak guard on active fake timers and unremoved listeners", () => {
    vi.useFakeTimers();
    try {
      expect(() => assertCockpitSharedStateCleanForTest()).toThrow(/fake timers/);
    } finally {
      vi.useRealTimers();
    }
    assertCockpitSharedStateCleanForTest();

    const unsubscribe = subscribeSharedTick(() => {});
    try {
      expect(getSharedClockListenerCountForTest()).toBe(1);
      expect(() => assertCockpitSharedStateCleanForTest()).toThrow(/sharedClock/);
    } finally {
      unsubscribe();
      resetSharedClockForTest();
    }
    assertCockpitSharedStateCleanForTest();

    const element = document.createElement("span");
    document.body.appendChild(element);
    const stop = registerElapsedElement(element, FIXED_NOW_MS - 1_000, null);
    try {
      resetSharedClockForTest();
      expect(getElapsedTimerListenerCountForTest()).toBe(1);
      expect(() => assertCockpitSharedStateCleanForTest()).toThrow(/elapsedTimer/);
    } finally {
      resetElapsedTimerForTest();
      stop();
      element.remove();
    }
    assertCockpitSharedStateCleanForTest();
  });

  it("clears context menus, council caches, attention scroll and submission guards", () => {
    openContextMenu(12, 34, { kind: "thread", threadId: "thread-1" });
    expect(getContextMenuState()).not.toBeNull();
    resetContextMenuForTest();
    expect(getContextMenuState()).toBeNull();

    const generation = getCouncilCacheGeneration();
    writeCachedCouncilReport("thread-1", "seat-1", {
      turnItemId: "item-1",
      metaFp: "fp-1",
      text: "report",
      review: undefined,
      structuredResult: null,
    });
    patchCouncilScopeMemory("scope-1", { viewMode: "matrix" });
    expect(readCachedCouncilReport("thread-1", "seat-1", "item-1", "fp-1")).not.toBeNull();
    expect(readCouncilScopeMemory("scope-1")).toMatchObject({ viewMode: "matrix" });
    resetCouncilSessionCacheForTest();
    expect(readCachedCouncilReport("thread-1", "seat-1", "item-1", "fp-1")).toBeNull();
    expect(readCouncilScopeMemory("scope-1")).toBeNull();
    expect(getCouncilCacheGeneration()).toBe(generation + 1);

    const unregister = registerAttentionScroll("scope", () => ({
      scrollTop: 120,
      followBottom: false,
    }));
    expect(readAttentionScroll("scope")).toEqual({ scrollTop: 120, followBottom: false });
    resetAttentionScrollForTest();
    expect(readAttentionScroll("scope")).toBeNull();
    unregister();

    expect(beginDraftSubmission("draft-1")).toBe(true);
    expect(beginDraftSubmission("draft-1")).toBe(false);
    resetBoardFeedbackContextForTest();
    expect(beginDraftSubmission("draft-1")).toBe(true);
  });

  it("resets language state and provider settings intent", async () => {
    await setLanguage("sr-Cyrl");
    expect(getLanguage()).toBe("sr-Cyrl");
    expect(getT("shell")("Settings")).toBe("Подешавања");
    resetI18nForTest();
    expect(getLanguage()).toBe("en");
    expect(getT("shell")("Settings")).toBe("Settings");
    expect(document.documentElement.hasAttribute("lang")).toBe(false);
    expect(localStorage.getItem("hobotnica.cockpit.v1.language")).toBeNull();

    const openTab = vi.fn();
    requestProviderSettings("codex", "connections", null, openTab);
    expect(getActiveProviderSettingsTarget()).not.toBeNull();
    expect(openTab).toHaveBeenCalledWith("providers");
    resetProviderSettingsTargetForTest();
    expect(getActiveProviderSettingsTarget()).toBeNull();
    expect(consumeProviderSettingsTarget()).toBeNull();
  });

  it("resets voice session state and portraiture persistence", () => {
    startRecording({
      draftKey: "draft-1",
      projectId: null,
      baselineText: "",
      selectionStart: 0,
      selectionEnd: 0,
    });
    expect(getVoiceSnapshot().phase).toBe("error");
    resetVoiceSessionForTest();
    expect(getVoiceSnapshot().phase).toBe("idle");

    localStorage.setItem(CLAUDEVILLE_PORTRAIT_AVAILABLE_STORAGE_KEY, "1");
    resetClaudeVillePortraitCacheForTest();
    expect(localStorage.getItem(CLAUDEVILLE_PORTRAIT_AVAILABLE_STORAGE_KEY)).toBeNull();
  });

  it("clears lazy highlight bridge caches", async () => {
    const engine = await loadHighlightsEngine();
    expect(getCachedHighlightsEngine()).toBe(engine);
    resetHighlightsBridgeForTest();
    expect(getCachedHighlightsEngine()).toBeNull();
  });
});
