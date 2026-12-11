type UsageWindow = {
  readonly id: string;
  readonly modelIds?: readonly string[] | undefined;
  readonly providerIds?: readonly string[] | undefined;
};

type UsageProvider = {
  readonly driver: string;
  readonly models?: readonly {
    readonly slug: string;
    readonly aliases?: readonly string[] | undefined;
  }[];
};

export function usageWindowsForModel<T extends UsageWindow>(
  windows: readonly T[],
  provider: UsageProvider,
  requestedModel?: string,
) {
  const models = provider.models;
  const model =
    requestedModel && models && !models.some(({ slug }) => slug === requestedModel)
      ? (models.find(({ aliases }) =>
          aliases?.some((alias) => alias.toLowerCase() === requestedModel.toLowerCase()),
        )?.slug ?? requestedModel)
      : requestedModel;
  // Seat-based Codex accounts can report zero individual credits alongside usable plan windows.
  const hasCodexPlanWindows =
    provider.driver === "codex" &&
    windows.some((window) => window.id === "primary" || window.id === "secondary");
  return windows.filter(
    (window) =>
      (window.modelIds === undefined || (model !== undefined && window.modelIds.includes(model))) &&
      (window.providerIds === undefined ||
        (model !== undefined && window.providerIds.includes(model.split("/")[0] ?? ""))) &&
      (!hasCodexPlanWindows || window.id !== "individual"),
  );
}
