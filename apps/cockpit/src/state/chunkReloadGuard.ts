type ReloadStorage = Pick<Storage, "getItem" | "setItem">;

interface ChunkReloadGuardOptions {
  readonly target: EventTarget;
  readonly storage: ReloadStorage | null;
  readonly now: () => number;
  readonly flushUnsavedWork: () => void;
  readonly onReloadRequired: (state: { readonly reloadedRecently: boolean }) => void;
}

const RELOAD_AT_KEY = "hobotnica:chunk-reload-at";
const RELOAD_COOLDOWN_MS = 30_000;

export function readSessionStorage(): (ReloadStorage & Pick<Storage, "removeItem">) | null {
  try {
    return globalThis.window?.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function recordChunkReloadAttempt(storage: ReloadStorage | null, now: () => number) {
  try {
    storage?.setItem(RELOAD_AT_KEY, String(now()));
  } catch {
    // A missing timestamp only loses the "reload did not help" hint.
  }
}

function reloadedWithinCooldown(storage: ReloadStorage | null, at: number): boolean {
  try {
    const lastReload = storage?.getItem(RELOAD_AT_KEY) ?? null;
    return lastReload !== null && at - Number(lastReload) < RELOAD_COOLDOWN_MS;
  } catch {
    return false;
  }
}

// Never reloads on its own: drafts are flushed first and the operator chooses when to reload.
export function installChunkReloadGuard({
  target,
  storage,
  now,
  flushUnsavedWork,
  onReloadRequired,
}: ChunkReloadGuardOptions) {
  target.addEventListener("vite:preloadError", () => {
    try {
      flushUnsavedWork();
    } catch {
      // Storage quota errors must not hide the reload banner.
    }
    onReloadRequired({ reloadedRecently: reloadedWithinCooldown(storage, now()) });
  });
}
