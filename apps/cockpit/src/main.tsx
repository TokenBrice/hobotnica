import { StrictMode, Suspense } from "react";
import { createRoot, type RootOptions } from "react-dom/client";

import { restoreLanguage } from "./i18n/index.ts";
import { AuthGate } from "./components/AuthGate.tsx";
import {
  PanelErrorBoundary,
  PanelErrorReloadContext,
  retryableLazy,
} from "./components/PanelErrorBoundary.tsx";
import { installChunkReloadGuard } from "./state/chunkReloadGuard.ts";
import { useCockpitStore } from "./state/cockpitStore.ts";
import { applyCachedThemeBeforeMount, loadObsidianStylesheet } from "./state/themeSync.ts";
import "./styles/tokens.css";

// Apply data-theme, data-hud, and cached Caelestia tokens before the first React paint (CSP-safe).
applyCachedThemeBeforeMount();

const loadApp = () => import("./App.tsx").then((mod) => ({ default: mod.App }));
const App = retryableLazy(loadApp);
// Fetch the workspace while the auth session resolves, so signing in does not wait on its chunk.
void loadApp().catch(() => undefined);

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
          <AuthGate>
            <Suspense
              fallback={
                <div className="h-full w-full bg-[var(--surface-canvas)]" aria-busy="true" />
              }
            >
              <App />
            </Suspense>
          </AuthGate>
        </PanelErrorBoundary>
      </PanelErrorReloadContext.Provider>
    </StrictMode>,
  );

// Hold the initial paint for lazy display preferences. A missing translation chunk must not block boot.
const language = restoreLanguage();
const theme =
  document.documentElement.dataset.theme === "obsidian" ? loadObsidianStylesheet() : undefined;
if (theme || language) void Promise.allSettled([theme, language]).then(mount);
else mount();
