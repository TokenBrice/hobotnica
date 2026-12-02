import { ProviderDriverKind } from "@hobotnica/contracts";
import { defineProviderClient } from "@hobotnica/provider-core/client";
import { DeepSeekSettings } from "./settings.ts";

export const deepseekClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("deepseek"),
  label: "DeepSeek",
  settingsSchema: DeepSeekSettings,
  environmentFields: [{ name: "DEEPSEEK_API_KEY", label: "DeepSeek API key", sensitive: true }],
});
