import { afterAll, vi } from "vite-plus/test";
import { useCockpitStore } from "./state/cockpitStore.ts";

const initialCockpitStoreState = useCockpitStore.getState();

// The shared project reuses one jsdom per worker, so each file hands the next one a clean slate.
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useCockpitStore.setState(initialCockpitStoreState, true);
  useCockpitStore.getState().reset();
  useCockpitStore.setState(initialCockpitStoreState, true);
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute("style");
  document.documentElement.removeAttribute("lang");
  for (const key of Object.keys(document.documentElement.dataset)) {
    delete document.documentElement.dataset[key];
  }
  document.body.replaceChildren();
});
