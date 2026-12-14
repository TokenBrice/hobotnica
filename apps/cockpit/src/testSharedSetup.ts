import { afterAll, vi } from "vite-plus/test";

// The shared project reuses one jsdom per worker, so each file hands the next one a clean slate.
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  document.body.replaceChildren();
});
