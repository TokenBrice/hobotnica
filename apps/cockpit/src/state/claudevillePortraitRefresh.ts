type RefreshPortraitStatus = (options?: { readonly force?: boolean }) => Promise<unknown>;

let registeredRefresh: RefreshPortraitStatus | null = null;

export function registerClaudeVillePortraitRefresh(refresh: RefreshPortraitStatus): void {
  registeredRefresh = refresh;
}

export function triggerClaudeVillePortraitRefresh(options?: { readonly force?: boolean }): void {
  if (registeredRefresh !== null) {
    void registeredRefresh(options);
    return;
  }
  void import("./claudevillePortraitCache.ts")
    .then((mod) => mod.refreshClaudeVillePortraitStatus(options))
    .catch(() => undefined);
}
