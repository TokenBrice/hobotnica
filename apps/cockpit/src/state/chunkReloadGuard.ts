interface ChunkReloadGuardOptions {
  readonly target: EventTarget;
  readonly storage: Pick<Storage, "getItem" | "setItem"> | null;
  readonly reload: () => void;
  readonly now: () => number;
}

const RELOAD_AT_KEY = "hobotnica:chunk-reload-at";
const RELOAD_COOLDOWN_MS = 30_000;

export function installChunkReloadGuard({ target, storage, reload, now }: ChunkReloadGuardOptions) {
  target.addEventListener("vite:preloadError", (event) => {
    if (storage === null) return;
    const at = now();
    try {
      const lastReload = storage.getItem(RELOAD_AT_KEY);
      if (lastReload !== null && at - Number(lastReload) < RELOAD_COOLDOWN_MS) return;
      storage.setItem(RELOAD_AT_KEY, String(at));
    } catch {
      // Without a persisted timestamp, reloading can loop across page loads.
      return;
    }
    event.preventDefault();
    reload();
  });
}
