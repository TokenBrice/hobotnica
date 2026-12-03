import { type OrchestrationV2ProviderCapabilities } from "@hobotnica/contracts";
import type * as EffectAcpSchema from "effect-acp/compat";
import { findModelConfigOption } from "./runtimeModel.ts";
import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";

export const AcpProviderCapabilitiesV2 = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
    supportsRuntimeModeSwitchInSession: false,
  },
  threads: {
    canForkThread: false,
    canForkFromTurn: false,
  },
  turns: {
    exposesNativeTurnId: false,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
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
    // ACP lacks truncation; rollback starts a fresh agent session and turn start replays the kept history.
    providerCanRollbackConversation: false,
  },
  identity: {
    nativeThreadIds: "strong",
  },
  runtimePolicy: {
    enforcement: "client-boundary",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export function canSwitchModelInSession(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  models: EffectAcpSchema.SessionModelState | null | undefined,
): boolean {
  return findModelConfigOption(configOptions) !== undefined || models != null;
}

export function negotiatedCapabilities(
  base: OrchestrationV2ProviderCapabilities,
  started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  steersWithPrompt: boolean,
  canResumeSessionAfterRestart?: boolean,
): OrchestrationV2ProviderCapabilities {
  const agent = started.initializeResult.agentCapabilities ?? {};
  const session = agent.sessionCapabilities;
  const setup = started.sessionSetupResult;
  const canSwitchModel = canSwitchModelInSession(setup.configOptions, setup.models);
  const canLoad = agent.loadSession === true;
  const canFork = session?.fork != null;
  const canResumeAfterRestart =
    canResumeSessionAfterRestart ?? (canLoad || session?.resume != null);
  return {
    ...base,
    sessions: {
      ...base.sessions,
      supportsModelSwitchInSession: canSwitchModel,
      canResumeSessionAfterRestart: canResumeAfterRestart,
    },
    threads: {
      ...base.threads,
      canForkThread: canFork,
      canForkFromTurn: false,
    },
    turns: {
      ...base.turns,
      supportsActiveSteering: base.turns.supportsActiveSteering || steersWithPrompt,
    },
  };
}
