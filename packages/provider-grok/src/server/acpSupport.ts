import type * as EffectAcpSchema from "effect-acp/compat";
import {
  type ProviderApprovalOption,
  type ProviderInstanceEnvironment,
  type RuntimeMode,
} from "@hobotnica/contracts";
import { grokClient } from "../client.ts";
import type { GrokSettings } from "../settings.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { normalizeModelSlug, readCustomModelEntries } from "@hobotnica/shared/model";
import { resolveCommandPath, resolveCommandPaths } from "@hobotnica/shared/shell";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { mergeProviderInstanceEnvironment } from "@hobotnica/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@hobotnica/provider-core/server/pathExpansion";
import * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import { makeXAiPromptCompletionRuntime } from "./xaiAcpExtension.ts";

const GROK_API_KEY_ENV = "XAI_API_KEY";
const GROK_OAUTH2_REFERRER_ENV = "GROK_OAUTH2_REFERRER";
const HOBOTNICA_OAUTH_REFERRER = "hobotnica";
const GROK_AUTH_METHOD_API_KEY = "xai.api_key";
const GROK_AUTH_METHOD_CACHED_TOKEN = "cached_token";

type GrokAcpRuntimeGrokSettings = Pick<GrokSettings, "binaryPath" | "customModels">;

interface GrokAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authenticateEagerly" | "authMethodId" | "clientCapabilities" | "spawn"
> {
  readonly grokSettings: GrokAcpRuntimeGrokSettings | null | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly baseCwd?: string;
  readonly runtimeMode?: RuntimeMode;
}

// grok agent treats settings-only acceptEdits as ask; it has no Auto-accept edits launch mode.
export const GROK_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

// argv overrides Grok config so Supervised cannot inherit always-approve.
export function grokAcpSpawnArgs(runtimeMode?: RuntimeMode): ReadonlyArray<string> {
  switch (runtimeMode) {
    case undefined:
      return ["agent", "stdio"];
    case "auto":
      return ["--permission-mode", "auto", "agent", "stdio"];
    case "full-access":
      return ["agent", "--always-approve", "stdio"];
    default:
      return ["--permission-mode", "default", "agent", "stdio"];
  }
}

export const mergeGrokInstanceEnvironment = Effect.fn(
  "GrokAcpSupport.mergeGrokInstanceEnvironment",
)(function* (
  environment: ProviderInstanceEnvironment,
  { instanceId, stateDir }: { readonly instanceId: string; readonly stateDir: string },
) {
  const hostEnvironment = yield* HostProcess.Environment;
  const windows = (yield* HostProcess.Platform) === "win32";
  const baseEnvironment = Object.fromEntries(
    Object.entries(hostEnvironment).filter(
      ([name]) => (windows ? name.toUpperCase() : name) !== GROK_API_KEY_ENV,
    ),
  );
  const merged = yield* mergeProviderInstanceEnvironment(environment, baseEnvironment);
  const hasConfiguredHome = environment.some(
    ({ name }) => (windows ? name.toUpperCase() : name) === "GROK_HOME",
  );
  if (!hasConfiguredHome && (instanceId !== "grok" || usesGrokApiKey(merged))) {
    const path = yield* Path.Path;
    if (windows) {
      for (const name of Object.keys(merged)) {
        if (name.toUpperCase() === "GROK_HOME") delete merged[name];
      }
    }
    merged.GROK_HOME = path.join(
      stateDir,
      "providers",
      "grok",
      Buffer.from(instanceId, "utf8").toString("hex"),
    );
  }
  return merged;
});

export const resolveGrokBinary = Effect.fn("GrokAcpSupport.resolveGrokBinary")(function* (
  binaryPath: string | undefined,
  environment: NodeJS.ProcessEnv,
  baseCwd?: string,
) {
  const command = binaryPath?.trim() || "grok";
  if (command !== "grok") {
    const expanded = /^~(?:[/\\]|$)/.test(command)
      ? expandHomePath(command, environment.HOME?.trim() || (yield* HostProcess.HomeDirectory))
      : command;
    if (!/[/\\]/.test(expanded)) return expanded;
    const path = yield* Path.Path;
    return path.isAbsolute(expanded)
      ? expanded
      : path.resolve(baseCwd ?? (yield* HostProcess.WorkingDirectory), expanded);
  }

  const [onPath] = yield* resolveCommandPaths(command, { env: environment, until: () => true });
  if (onPath !== undefined) return onPath;

  // The installer can leave Grok off PATH for systemd user services, and an isolated instance
  // GROK_HOME still falls back to the workstation install location when locating the binary.
  const path = yield* Path.Path;
  const hostEnvironment = yield* HostProcess.Environment;
  const windows = (yield* HostProcess.Platform) === "win32";
  const executable = windows ? "grok.exe" : command;
  const hostGrokHome = Object.entries(hostEnvironment)
    .find(([name]) => (windows ? name.toUpperCase() : name) === "GROK_HOME")?.[1]
    ?.trim();
  const grokHomes = new Set(
    [environment.GROK_HOME?.trim(), hostGrokHome].filter((candidate): candidate is string =>
      Boolean(candidate),
    ),
  );
  for (const grokHome of grokHomes) {
    const installed = yield* resolveCommandPath(path.resolve(grokHome, "bin", executable), {
      env: environment,
    });
    if (installed !== null) return installed;
  }
  const home = environment.HOME?.trim() || (yield* HostProcess.HomeDirectory);
  return (
    (yield* resolveCommandPath(path.resolve(home, ".grok", "bin", executable), {
      env: environment,
    })) ?? command
  );
});

export function usesGrokApiKey(environment: NodeJS.ProcessEnv): boolean {
  return Boolean(environment[GROK_API_KEY_ENV]?.trim());
}

/** Literal secrets Grok's output must never echo: sensitive instance variables and the API key. */
export function grokSensitiveValues(
  instanceEnvironment: ProviderInstanceEnvironment,
  environment: NodeJS.ProcessEnv,
): ReadonlyArray<string> {
  const values = instanceEnvironment.flatMap(({ sensitive, value }) =>
    sensitive && typeof value === "string" ? [value] : [],
  );
  const apiKeys = Object.entries(environment).flatMap(([name, value]) =>
    value !== undefined && name.toUpperCase() === GROK_API_KEY_ENV ? [value] : [],
  );
  return [...new Set([...values, ...apiKeys])].filter((value) => value.trim().length > 0);
}

// Grok Ctrl+C blocks stale background wakes until the next genuine user turn.
const GROK_ACP_CANCEL_META = { cancelTrigger: "ctrl_c" } as const;

// generic silently denies Auto refusals; extension prompts without persistent command grants.
const GROK_ACP_INITIALIZE_META = { clientType: "extension" } as const;

// Only allow-edits-session is session-scoped; other allow-always choices persist project grants.
const GROK_ALLOW_EDITS_SESSION_OPTION_ID = "allow-edits-session";

export function grokAnswerablePermissionOptions(request: EffectAcpSchema.RequestPermissionRequest) {
  return request.options.filter(
    (option) =>
      option.kind !== "allow_always" || option.optionId === GROK_ALLOW_EDITS_SESSION_OPTION_ID,
  );
}

export function grokApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const options = grokAnswerablePermissionOptions(request);
  const has = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    options.some((option) => option.kind === kind);
  return [
    { decision: "cancel", label: "Cancel" },
    ...(has("reject_once") ? [{ decision: "decline", label: "Decline" } as const] : []),
    ...(has("allow_always")
      ? [{ decision: "acceptForSession", label: "Allow all edits this session" } as const]
      : []),
    ...(has("allow_once") ? [{ decision: "accept", label: "Approve" } as const] : []),
  ];
}

export const makeGrokAcpRuntime = Effect.fn("GrokAcpSupport.makeGrokAcpRuntime")(function* (
  input: GrokAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | Path.Path
  | Scope.Scope
> {
  const processGroupPlatform = yield* HostProcess.Platform;
  const command = yield* resolveGrokBinary(
    input.grokSettings?.binaryPath,
    input.environment,
    input.baseCwd,
  );
  const apiKey = usesGrokApiKey(input.environment);
  const acpContext = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...input,
      sensitiveValues: input.sensitiveValues ?? grokSensitiveValues([], input.environment),
      spawn: {
        command,
        args: [...grokAcpSpawnArgs(input.runtimeMode)],
        cwd: input.cwd,
        env: { ...input.environment, [GROK_OAUTH2_REFERRER_ENV]: HOBOTNICA_OAUTH_REFERRER },
      },
      authMethodId: apiKey ? GROK_AUTH_METHOD_API_KEY : GROK_AUTH_METHOD_CACHED_TOKEN,
      authenticateEagerly: apiKey,
      cancelMeta: { ...input.cancelMeta, ...GROK_ACP_CANCEL_META },
      initializeMeta: GROK_ACP_INITIALIZE_META,
      customModels: readCustomModelEntries(input.grokSettings?.customModels).map(
        ({ slug }) => slug,
      ),
      // Grok's session/load can stay unanswered after replay finishes.
      sessionLoadReplayIdleReadiness: true,
      // macOS cannot reliably identify detached descendant tool groups.
      ownDescendantProcessGroups: processGroupPlatform === "linux",
      ownDetachedProcessGroup: true,
      processGroupPlatform,
    }),
  );
  const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
    Effect.provide(acpContext),
  );
  return yield* makeXAiPromptCompletionRuntime(runtime);
});

export const GROK_DEFAULT_MODEL_SLUG = "grok-build";

export function resolveGrokAcpBaseModelId(model: string | null | undefined): string | undefined {
  const trimmed = model?.trim();
  if (trimmed?.toLowerCase() === "default") return undefined;
  return normalizeModelSlug(trimmed, grokClient.driverKind) ?? undefined;
}

const GROK_REASONING_EFFORT_TOKEN = /^[a-z0-9][a-z0-9._-]{0,31}$/i;

export function isValidGrokReasoningEffortToken(value: string): boolean {
  return GROK_REASONING_EFFORT_TOKEN.test(value);
}

function normalizeGrokReasoningEffort(value: string | undefined): string | undefined {
  const effort = value?.trim();
  return effort && isValidGrokReasoningEffortToken(effort) ? effort : undefined;
}

export function currentGrokModelIdFromSessionSetup(
  sessionSetupResult:
    | EffectAcpSchema.LoadSessionResponse
    | EffectAcpSchema.NewSessionResponse
    | EffectAcpSchema.ResumeSessionResponse,
): string | undefined {
  return sessionSetupResult.models?.currentModelId?.trim() || undefined;
}

export function grokTargetModelId(
  requestedModelId: string | undefined,
  currentModelId: string | undefined,
  availableModelIds: ReadonlyArray<string> | undefined,
): string | undefined {
  const modelId = resolveGrokAcpBaseModelId(requestedModelId);
  if (modelId === GROK_DEFAULT_MODEL_SLUG && !availableModelIds?.includes(modelId)) {
    return currentModelId;
  }
  return modelId ?? currentModelId;
}

export function applyGrokAcpModelSelection<E>(input: {
  readonly runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "setSessionModel">;
  readonly currentModelId: string | undefined;
  readonly currentReasoningEffort?: string | undefined;
  readonly requestedModelId: string | undefined;
  readonly availableModelIds?: ReadonlyArray<string> | undefined;
  readonly requestedReasoningEffort?: string | undefined;
  /** The last model write failed and may have landed late, so the cached model is not trusted. */
  readonly modelWriteUnconfirmed?: boolean | undefined;
  readonly mapError: (cause: EffectAcpErrors.AcpError) => E;
}): Effect.Effect<string | undefined, E> {
  const targetModelId = grokTargetModelId(
    input.requestedModelId,
    input.currentModelId,
    input.availableModelIds,
  );
  const modelChanged =
    targetModelId !== input.currentModelId || input.modelWriteUnconfirmed === true;
  const reasoningProvided = input.requestedReasoningEffort !== undefined;
  const reasoningEffort = reasoningProvided
    ? normalizeGrokReasoningEffort(input.requestedReasoningEffort)
    : undefined;
  const reasoningEffortChanged =
    reasoningProvided && reasoningEffort !== input.currentReasoningEffort;
  if ((!modelChanged && !reasoningEffortChanged) || targetModelId === undefined) {
    return Effect.succeed(input.currentModelId);
  }
  const reasoningMeta =
    reasoningProvided && reasoningEffort !== undefined ? { reasoningEffort } : undefined;
  return input.runtime
    .setSessionModel(targetModelId, reasoningMeta)
    .pipe(Effect.mapError(input.mapError), Effect.as(targetModelId));
}
