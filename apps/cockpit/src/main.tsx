import { StrictMode } from "react";
import { createRoot, type RootOptions } from "react-dom/client";

import { App } from "./App.tsx";
import { PanelErrorBoundary, PanelErrorReloadContext } from "./components/PanelErrorBoundary.tsx";
import { installChunkReloadGuard } from "./state/chunkReloadGuard.ts";
import { useCockpitStore } from "./state/cockpitStore.ts";
import { applyCachedThemeBeforeMount } from "./state/themeSync.ts";
import "./styles/tokens.css";

// CSP-safe pre-mount apply so cached Caelestia tokens take effect before first React paint.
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

createRoot(rootElement, { onUncaughtError: reportCrash, onCaughtError: reportCrash }).render(
  <StrictMode>
    <PanelErrorReloadContext.Provider value={handleReloadApp}>
      <PanelErrorBoundary panelName="Cockpit" placement="main" onReloadApp={handleReloadApp}>
        <App />
      </PanelErrorBoundary>
    </PanelErrorReloadContext.Provider>
  </StrictMode>,
);
