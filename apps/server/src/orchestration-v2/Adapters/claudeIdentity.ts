import {
  defaultInstanceIdForDriver,
  type OrchestrationV2ProviderCapabilities,
  ProviderDriverKind,
} from "@hobotnica/contracts";

export const CLAUDE_PROVIDER = ProviderDriverKind.make("claudeAgent");

export const CLAUDE_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(CLAUDE_PROVIDER);

export const ClaudeProviderCapabilitiesV2 = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: false,
  },
  threads: {
    canForkThread: true,
    canForkFromTurn: true,
    canForkWhileSourceRunning: true,
  },
  turns: {
    exposesNativeTurnId: false,
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
  },
  tools: {
    supportsBackgroundWait: true,
  },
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
