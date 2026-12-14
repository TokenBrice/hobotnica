import { type OrchestrationV2ProviderCapabilities } from "@hobotnica/contracts";
import type * as EffectAcpSchema from "effect-acp/compat";
import { findModelConfigOption } from "./runtimeModel.ts";
import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import { acpSupportsImagePrompts } from "./acpAdapterHelpers.ts";
import type { AcpAdapterV2Flavor } from "./acpAdapter.types.ts";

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

/** Dispatch decisions negotiated by the runtime generation that set up the active session. */
export interface AcpNegotiatedSession {
  readonly canLoadSession: boolean;
  readonly canResumeSession: boolean;
  readonly steersWithPrompt: boolean;
  readonly supportsImagePrompts: boolean;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
}

/** How a runtime can reopen or fork a native session, read from its own `initialize`. */
export function acpSessionDispatch(
  initializeResult: EffectAcpSchema.InitializeResponse,
  pooled: boolean,
): {
  readonly canLoadSession: boolean;
  readonly canResumeSession: boolean;
  readonly canForkSession: boolean;
} {
  const agent = initializeResult.agentCapabilities;
  return {
    canLoadSession: !pooled && agent?.loadSession === true,
    canResumeSession: agent?.sessionCapabilities?.resume != null,
    canForkSession: agent?.sessionCapabilities?.fork != null,
  };
}

export function negotiateAcpSession(input: {
  readonly base: OrchestrationV2ProviderCapabilities;
  readonly flavor: Pick<AcpAdapterV2Flavor, "steersWithPrompt" | "supportsImagePrompts">;
  readonly pooled: boolean;
  readonly started: AcpSessionRuntime.AcpSessionRuntimeStartResult;
}): AcpNegotiatedSession {
  const agent = input.started.initializeResult.agentCapabilities;
  const steersWithPrompt = input.flavor.steersWithPrompt?.(input.started.initializeResult) === true;
  const { canLoadSession, canResumeSession } = acpSessionDispatch(
    input.started.initializeResult,
    input.pooled,
  );
  return {
    canLoadSession,
    canResumeSession,
    steersWithPrompt,
    supportsImagePrompts: acpSupportsImagePrompts({
      flavorSupportsImagePrompts: input.flavor.supportsImagePrompts,
      negotiatedImage: agent?.promptCapabilities?.image === true,
    }),
    capabilities: negotiatedCapabilities(
      input.base,
      input.started,
      steersWithPrompt,
      canLoadSession || canResumeSession,
    ),
  };
}
