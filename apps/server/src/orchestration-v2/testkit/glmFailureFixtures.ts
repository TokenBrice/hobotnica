import type { OrchestrationV2ProviderFailure } from "@hobotnica/contracts";

/**
 * GLM's four production failure modes exactly as AcpRegistryAdapterV2 reports them for a
 * glm-acp-agent turn. The adapter test pins its output to these; wave tests replay them.
 */
export const GLM_PRODUCTION_FAILURES = {
  rateLimited: {
    class: "provider_error",
    message: "429 Rate limit reached for requests",
    code: "429",
    retryable: true,
  },
  maxTokens: {
    class: "provider_error",
    message:
      "The agent stopped because its reply reached the output token limit. Increase ACP_GLM_MAX_TOKENS in GLM settings or lower thought_level, then retry.",
    code: "max_tokens",
    retryable: null,
  },
  turnLimit: {
    class: "turn_limit_reached",
    message: "The agent stopped because it reached its request limit for this turn.",
    code: "max_turn_requests",
    retryable: null,
    turnLimit: { canContinueInSession: false },
  },
  connectionLost: {
    class: "transport_error",
    message: "Connection lost. Send a message to continue.",
    code: "connection_lost",
    retryable: true,
  },
} as const satisfies Record<string, OrchestrationV2ProviderFailure>;
