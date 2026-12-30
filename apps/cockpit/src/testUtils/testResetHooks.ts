import { resetProviderSettingsTargetForTest } from "../components/providerSettingsTarget.ts";
import { resetMarkdownContentStateForTest } from "../components/MarkdownContent.tsx";
import { resetLocalMediaEmbedCacheForTest } from "../components/LocalMediaEmbed.tsx";
import { resetNeedsYouTrayDecisionsForTest } from "../components/NeedsYouTray.tsx";
import { resetConstellationPainterCachesForTest } from "../components/synaptic/constellation/constellationPainter.ts";
import { resetConstellationSceneCacheForTest } from "../components/synaptic/constellation/constellationScene.ts";
import { useBlockerCursor } from "../components/synaptic/SynapticWaveGraph.tsx";
import { resetI18nForTest } from "../i18n/index.ts";
import { resetHighlightsBridgeForTest } from "../markdown/highlightBridgeCore.ts";
import { resetMarkdownSanitizerForTest } from "../markdown/sanitizeBridge.ts";
import { resetWordsMarkdownForTest } from "../markdown/wordsBridge.ts";
import { resetAttentionScrollForTest } from "../state/attentionScroll.ts";
import { resetBoardFeedbackContextForTest } from "../state/boardFeedbackContext.ts";
import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { resetCockpitHelpersForTest } from "../state/cockpitHelpers.ts";
import { resetCockpitStoreForTest, useCockpitStore } from "../state/cockpitStore.ts";
import { resetConstellationTopbarSummaryCacheForTest } from "../state/constellationTopbarSummary.ts";
import { resetContextMenuForTest } from "../state/contextMenu.ts";
import { resetCouncilSessionCacheForTest } from "../state/councilSessionCache.ts";
import {
  getElapsedTimerListenerCountForTest,
  resetElapsedTimerForTest,
} from "../state/elapsedTimer.ts";
import { resetFleetIndexCacheForTest } from "../state/fleetIndex.ts";
import { resetFleetReducerCachesForTest } from "../state/fleetReducer.ts";
import { resetPassageAnchorCachesForTest } from "../state/passageAnchor.ts";
import { resetProjectFaviconCacheForTest } from "../state/projectFaviconCache.ts";
import { resetQuestionDraftsForTest } from "../state/questionDrafts.ts";
import {
  getSharedClockListenerCountForTest,
  resetSharedClockForTest,
} from "../state/sharedClock.ts";
import { resetThemeSyncForTest } from "../state/themeSync.ts";
import { resetElementSizeListenersForTest } from "../state/useElementSize.ts";
import { resetVoiceBridgeForTest } from "../state/voiceBridge.ts";
import { resetVoiceSessionForTest } from "../state/voiceSessionCore.ts";

const initialCockpitStoreState = useCockpitStore.getState();

function resetCockpitStoreStateForTest(): void {
  resetCockpitStoreForTest(initialCockpitStoreState);
}

const singletonResetHooks: ReadonlyArray<() => void> = [
  resetElapsedTimerForTest,
  resetSharedClockForTest,
  resetContextMenuForTest,
  resetVoiceSessionForTest,
  resetVoiceBridgeForTest,
  resetCouncilSessionCacheForTest,
  resetClaudeVillePortraitCacheForTest,
  resetProjectFaviconCacheForTest,
  resetI18nForTest,
  resetWordsMarkdownForTest,
  resetMarkdownContentStateForTest,
  resetLocalMediaEmbedCacheForTest,
  resetMarkdownSanitizerForTest,
  resetHighlightsBridgeForTest,
  resetCockpitStoreStateForTest,
  resetThemeSyncForTest,
  resetAttentionScrollForTest,
  resetBoardFeedbackContextForTest,
  resetQuestionDraftsForTest,
  resetNeedsYouTrayDecisionsForTest,
  resetPassageAnchorCachesForTest,
  resetElementSizeListenersForTest,
  resetConstellationTopbarSummaryCacheForTest,
  resetFleetIndexCacheForTest,
  resetFleetReducerCachesForTest,
  resetCockpitHelpersForTest,
  resetProviderSettingsTargetForTest,
  resetConstellationPainterCachesForTest,
  resetConstellationSceneCacheForTest,
  () => useBlockerCursor.setState({ seatId: null }),
];

export function resetCockpitSingletonStateForTest(): void {
  for (const reset of singletonResetHooks) reset();
}

/**
 * jsdom keeps a detached activeElement as the document's internal focus target after a modal
 * unmounts, so the next focus fires a stray window blur. Focus and blur a fresh button to clear it.
 */
export function resetDocumentFocusForTest(): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) active.blur();
  const probe = document.createElement("button");
  document.body.appendChild(probe);
  probe.focus();
  probe.blur();
  probe.remove();
}

export function readCockpitSharedListenerCountsForTest(): {
  readonly sharedClock: number;
  readonly elapsedTimer: number;
} {
  return {
    sharedClock: getSharedClockListenerCountForTest(),
    elapsedTimer: getElapsedTimerListenerCountForTest(),
  };
}
