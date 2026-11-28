import { StrictMode } from "react";
import { createRoot, type RootOptions } from "react-dom/client";

import { App } from "./App.tsx";
import { PanelErrorBoundary } from "./components/PanelErrorBoundary.tsx";
import { installChunkReloadGuard } from "./state/chunkReloadGuard.ts";
import "./styles/tokens.css";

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
  reload: () => window.location.reload(),
  now: Date.now,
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

createRoot(rootElement, { onUncaughtError: reportCrash, onCaughtError: reportCrash }).render(
  <StrictMode>
    <PanelErrorBoundary panelName="Cockpit" placement="main">
      <App />
    </PanelErrorBoundary>
  </StrictMode>,
);
