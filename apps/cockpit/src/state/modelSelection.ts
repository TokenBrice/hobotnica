import type {
  WireModelSelection,
  WireProviderStatus,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";

function isEnabledModelSelection(
  providers: ReadonlyArray<WireProviderStatus>,
  selection: WireModelSelection | null | undefined,
): selection is WireModelSelection {
  if (!selection) return false;
  const configuredProvider = providers.find(
    (provider) => provider.instanceId === selection.instanceId,
  );
  return configuredProvider === undefined || configuredProvider.enabled !== false;
}

export function pickDefaultModelSelection(
  providers: ReadonlyArray<WireProviderStatus>,
  settings: WireServerSettings | null,
  projectDefaultModelSelection?: WireModelSelection | null,
): WireModelSelection | null {
  if (isEnabledModelSelection(providers, projectDefaultModelSelection)) {
    return projectDefaultModelSelection;
  }
  if (isEnabledModelSelection(providers, settings?.defaultModelSelection)) {
    return settings.defaultModelSelection;
  }
  const readyProvider =
    providers.find(
      (provider) => provider.enabled && provider.status === "ready" && provider.models.length > 0,
    ) ?? providers.find((provider) => provider.enabled && provider.models.length > 0);
  if (!readyProvider) return null;
  const defaultModel =
    readyProvider.models.find((model) => model.isDefault) ?? readyProvider.models[0];
  if (!defaultModel) return null;
  return {
    instanceId: readyProvider.instanceId,
    model: defaultModel.slug,
  };
}
