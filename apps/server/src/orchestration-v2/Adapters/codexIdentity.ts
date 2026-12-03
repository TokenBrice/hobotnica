import { defaultInstanceIdForDriver, ProviderDriverKind } from "@hobotnica/contracts";
import type { OrchestrationV2ProviderCapabilities } from "@hobotnica/contracts";

export const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");

export const CODEX_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(CODEX_DRIVER_KIND);

export const CodexProviderCapabilitiesV2 = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: true,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  threads: {
    canForkThread: true,
    canForkFromTurn: true,
    canForkWhileSourceRunning: true,
  },
  turns: {
    exposesNativeTurnId: true,
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: true,
  },
  tools: {},
  context: {
    acceptsSyntheticUserContext: true,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
  },
  checkpointing: {
    providerCanRollbackConversation: true,
  },
  identity: {
    nativeThreadIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
} satisfies OrchestrationV2ProviderCapabilities;
