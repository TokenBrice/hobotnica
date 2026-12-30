import { GLM_REGISTRY_AGENT_ID } from "./wireConstants.ts";

export { GLM_REGISTRY_AGENT_ID };

/** Environment variable names read as the Z.AI API key for GLM ACP instances. */
export const GLM_API_KEY_NAMES = ["Z_AI_API_KEY", "ZAI_API_KEY"] as const;

const GLM_EXECUTABLE_PATTERN = /^glm(?:-acp-agent)?(?:\.exe|\.cmd)?$/i;

export function isGlmExecutableName(commandPath: string): boolean {
  const trimmed = commandPath.trim();
  if (trimmed.length === 0) return false;
  return GLM_EXECUTABLE_PATTERN.test(trimmed.split(/[\\/]/u).pop() ?? "");
}

/** Matches server `isGlmAcpRegistrySettings`: a configured `commandPath` overrides `agentId`. */
export function isGlmAcpConfig(config: unknown): boolean {
  if (!config || typeof config !== "object" || Array.isArray(config)) return false;
  const { commandPath, source, agentId } = config as Record<string, unknown>;
  const trimmedPath = typeof commandPath === "string" ? commandPath.trim() : "";
  if (trimmedPath.length > 0) return isGlmExecutableName(trimmedPath);
  return (
    source === "registry" && typeof agentId === "string" && agentId.trim() === GLM_REGISTRY_AGENT_ID
  );
}
