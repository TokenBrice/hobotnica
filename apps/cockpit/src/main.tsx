import { StrictMode } from "react";
import { createRoot, type RootOptions } from "react-dom/client";

import { App } from "./App.tsx";
import { PanelErrorBoundary, PanelErrorReloadContext } from "./components/PanelErrorBoundary.tsx";
import { installChunkReloadGuard } from "./state/chunkReloadGuard.ts";
import { useCockpitStore } from "./state/cockpitStore.ts";
import { applyCachedThemeBeforeMount, loadObsidianStylesheet } from "./state/themeSync.ts";
import "./styles/tokens.css";

// Apply data-theme, data-hud, and cached Caelestia tokens before the first React paint (CSP-safe).
applyCachedThemeBeforeMount();

const rootElement = document.getElementById("root");
if (rootElement === null) {
  throw new Error("Missing #root mount element.");
}

const crashStorage = (() => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
})();

installChunkReloadGuard({
  target: window,
  storage: crashStorage,
  now: Date.now,
  flushUnsavedWork: () => useCockpitStore.getState().flushUnsavedWork(),
  onReloadRequired: (state) => useCockpitStore.getState().markChunkReloadRequired(state),
});

const reportCrash: NonNullable<RootOptions["onCaughtError"]> = (error, { componentStack }) => {
  try {
    crashStorage?.setItem(
      "hobotnica:last-crash",
      JSON.stringify({
        message: error instanceof Error ? error.message : String(error),
        componentStack: componentStack ?? "",
        at: Date.now(),
      }),
    );
  } catch {
    // Storage access must not interrupt crash recovery.
  }
  console.error("Cockpit render error", error, componentStack);
};

const handleReloadApp = () => useCockpitStore.getState().reloadUi();

const mount = () =>
  createRoot(rootElement, { onUncaughtError: reportCrash, onCaughtError: reportCrash }).render(
    <StrictMode>
      <PanelErrorReloadContext.Provider value={handleReloadApp}>
        <PanelErrorBoundary panelName="Cockpit" placement="main" onReloadApp={handleReloadApp}>
          <App />
        </PanelErrorBoundary>
      </PanelErrorReloadContext.Provider>
    </StrictMode>,
  );

// Obsidian's palette is a lazy stylesheet; hold the first render until it lands so boot never
// flashes Nightrunner. A top-level await here would split the entry chunk.
if (document.documentElement.dataset.theme === "obsidian")
  void loadObsidianStylesheet().then(mount);
else mount();
