// Facade keeps the test-only reset hook in highlightBridgeCore out of lazy chunks.
export type { AnsiRenderer, HighlightsEngine } from "./highlightBridgeCore.ts";
export {
  getCachedAnsiRenderer,
  getCachedHighlightsEngine,
  hasAnsiEscape,
  loadAnsiRenderer,
  loadHighlightsEngine,
  patchDarkSoftTheme,
  renderAnsiToHtml,
} from "./highlightBridgeCore.ts";
