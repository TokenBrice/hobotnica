import type {
  ProviderInstanceEnvironment,
  RuntimeMode,
  ServerProvider,
} from "@hobotnica/contracts";
import { createModelCapabilities } from "@hobotnica/shared/model";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import { ACP_SESSION_MODE_OPTION_ID } from "@hobotnica/provider-acp/server/sessionConfig";
import { mergeProviderInstanceEnvironment } from "@hobotnica/provider-core/server/instanceEnvironment";

import type { AcpRegistrySettings } from "../settings.ts";
import { resolveEffectiveSource } from "./AcpRegistrySupport.ts";

const GLM_REGISTRY_AGENT_ID = "glm-acp-agent";
const GLM_EXECUTABLE_PATTERN = /^glm(?:-acp-agent)?(?:\.exe|\.cmd)?$/i;

/**
 * glm-acp-agent's `accept_edits` skips its workspace-boundary check and `bypass_permissions`
 * skips `session/request_permission`, so the agent always runs in `default` and Hobotnica's
 * client policy enforces every runtime mode.
 */
export const GLM_NATIVE_PERMISSION_MODE = "default";
// No `auto`: its reviewer would approve the agent's requests, so `auto` threads fall back to
// Supervised (inherited delegates to `auto-accept-edits`), as with DeepSeek.
const GLM_SUPPORTED_RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];
/** Native permission selectors Hobotnica owns for GLM; never forwarded or published. */
export const GLM_OWNED_OPTION_IDS: ReadonlyArray<string> = ["mode", ACP_SESSION_MODE_OPTION_ID];

const GLM_API_KEY = "Z_AI_API_KEY";
const GLM_API_KEY_ALIAS = "ZAI_API_KEY";

/** The executable a local (or `commandPath`-carrying registry) instance runs, else "". */
export function acpRegistryLocalExecutableName(settings: AcpRegistrySettings): string {
  return resolveEffectiveSource(settings) === "local"
    ? (settings.commandPath.trim().split(/[\\/]/).pop() ?? "")
    : "";
}

export function isGlmAcpRegistrySettings(settings: AcpRegistrySettings): boolean {
  return resolveEffectiveSource(settings) === "local"
    ? GLM_EXECUTABLE_PATTERN.test(acpRegistryLocalExecutableName(settings))
    : settings.agentId === GLM_REGISTRY_AGENT_ID;
}

export function withGlmFlavorSnapshot(provider: ServerProvider): ServerProvider {
  return {
    ...provider,
    supportedRuntimeModes: [...GLM_SUPPORTED_RUNTIME_MODES],
    models: provider.models.map((model) => {
      const descriptors = model.capabilities?.optionDescriptors;
      if (descriptors === undefined) return model;
      const kept = descriptors.filter(
        (descriptor) => descriptor.role !== "mode" && !GLM_OWNED_OPTION_IDS.includes(descriptor.id),
      );
      return kept.length === descriptors.length
        ? model
        : { ...model, capabilities: createModelCapabilities({ optionDescriptors: kept }) };
    }),
  };
}

interface InstanceEnvironmentVariable {
  readonly name: string;
  readonly value: unknown;
  readonly sensitive: boolean;
}

const GLM_API_KEY_NAMES = [GLM_API_KEY, GLM_API_KEY_ALIAS];

const nonBlank = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/**
 * glm-acp-agent reads only `Z_AI_API_KEY`; Hobotnica also accepts `ZAI_API_KEY`. A non-blank
 * instance value beats an inherited one, and an unreadable legacy secret reference drops the
 * inherited keys so another account's key cannot stand in for it. Fallbacks read the merged
 * environment, so an instance value set to "" also hides the server's own.
 */
function bridgeGlmApiKey(
  instanceEnvironment: ReadonlyArray<InstanceEnvironmentVariable>,
  processEnvironment: NodeJS.ProcessEnv,
  windows: boolean,
): NodeJS.ProcessEnv {
  // Windows reads environment names without regard to case.
  const sameName = (left: string, right: string) =>
    windows ? left.toUpperCase() === right.toUpperCase() : left === right;
  const withoutNames = (names: ReadonlyArray<string>) =>
    Object.fromEntries(
      Object.entries(processEnvironment).filter(
        ([name]) => !names.some((candidate) => sameName(name, candidate)),
      ),
    );
  const configured = (name: string) =>
    instanceEnvironment.findLast((variable) => sameName(variable.name, name));
  const inherited = (name: string) =>
    Object.entries(processEnvironment).find(([candidate]) => sameName(candidate, name))?.[1];
  const withKey = (value: string) => ({ ...withoutNames([GLM_API_KEY]), [GLM_API_KEY]: value });
  const key = configured(GLM_API_KEY);
  const alias = configured(GLM_API_KEY_ALIAS);
  if (
    (key !== undefined && typeof key.value !== "string") ||
    (alias !== undefined && typeof alias.value !== "string")
  ) {
    return withoutNames(GLM_API_KEY_NAMES);
  }
  if (nonBlank(key?.value)) return processEnvironment;
  if (nonBlank(alias?.value)) return withKey(alias.value);
  if (nonBlank(inherited(GLM_API_KEY))) return processEnvironment;
  const fallback = inherited(GLM_API_KEY_ALIAS);
  return nonBlank(fallback) ? withKey(fallback) : processEnvironment;
}

/** Literal values the agent's stderr must never echo back to the user. */
function acpRegistrySensitiveValues(
  instanceEnvironment: ReadonlyArray<InstanceEnvironmentVariable>,
  processEnvironment: NodeJS.ProcessEnv,
  isGlm: boolean,
): ReadonlyArray<string> {
  const values = instanceEnvironment.flatMap((variable) =>
    variable.sensitive && typeof variable.value === "string" ? [variable.value] : [],
  );
  const glmKeys = isGlm
    ? Object.entries(processEnvironment).flatMap(([name, value]) =>
        value !== undefined && GLM_API_KEY_NAMES.includes(name.toUpperCase()) ? [value] : [],
      )
    : [];
  return [...new Set([...values, ...glmKeys].filter(nonBlank))];
}

/** The agent's spawn environment and the literal secrets its stderr must not show. */
export const resolveAcpRegistryProcessEnvironment = Effect.fn(
  "AcpRegistry.resolveProcessEnvironment",
)(function* (input: {
  readonly settings: AcpRegistrySettings;
  readonly instanceEnvironment: ProviderInstanceEnvironment;
  readonly hostEnvironment: NodeJS.ProcessEnv;
}) {
  const merged = yield* mergeProviderInstanceEnvironment(
    input.instanceEnvironment,
    input.hostEnvironment,
  );
  const isGlm = isGlmAcpRegistrySettings(input.settings);
  const windows = (yield* HostProcess.Platform) === "win32";
  const environment = isGlm ? bridgeGlmApiKey(input.instanceEnvironment, merged, windows) : merged;
  return {
    environment,
    sensitiveValues: acpRegistrySensitiveValues(input.instanceEnvironment, environment, isGlm),
  };
});
