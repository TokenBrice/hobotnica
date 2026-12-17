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

// Mirror server usageHeadroom before reducing the native windows for display.
export function nativeModelUsage<
  T extends UsageWindow & { readonly usedPercent: number; readonly resetsAt?: string },
>(
  provider: UsageProvider & {
    readonly usageLimits?: {
      readonly windows: readonly T[];
      readonly unavailable?: unknown;
      readonly lastProbeFailed?: boolean;
      readonly zeroSpendCap?: boolean;
    };
  },
  now: number,
  model?: string,
): { readonly headroom: "unknown" | "available" | "exhausted"; readonly exhaustedWindow?: T } {
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable || limits.lastProbeFailed) return { headroom: "unknown" };
  if (limits.zeroSpendCap) return { headroom: "exhausted" };
  const windows = usageWindowsForModel(limits.windows, provider, model);
  const exhaustedWindow = windows.find((window) => {
    const reset = Date.parse(window.resetsAt ?? "");
    return window.usedPercent >= 100 && (!Number.isFinite(reset) || reset > now);
  });
  if (exhaustedWindow) return { headroom: "exhausted", exhaustedWindow };
  const available =
    windows.some((window) => window.usedPercent < 100) &&
    windows.every((window) => window.resetsAt === undefined || Date.parse(window.resetsAt) > now);
  return { headroom: available ? "available" : "unknown" };
}
