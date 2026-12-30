import { defaultInstanceIdForDriver } from "@hobotnica/contracts";
import { ACP_REGISTRY_PROVIDER } from "./server/adapter.ts";

export const ACP_REGISTRY_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(ACP_REGISTRY_PROVIDER);
export {
  ACP_REGISTRY_PROVIDER,
  acpRegistryPromptFailure,
  makeAcpRegistryAdapterV2,
} from "./server/adapter.ts";
export {
  acpRegistryProbeFailure,
  acpRegistryProbeResult,
  normalizeAcpRegistryAuthMethods,
  normalizeAcpRegistryCommands,
  probeAcpRegistryConfiguration,
} from "./server/probe.ts";
export type { AcpRegistryAvailableCommands, AcpRegistryLiveConfiguration } from "./server/types.ts";
export { resolveAcpRegistryProcessEnvironment } from "./server/glmFlavor.ts";
export { makeAcpRegistryTextGeneration } from "./server/textGeneration.ts";
