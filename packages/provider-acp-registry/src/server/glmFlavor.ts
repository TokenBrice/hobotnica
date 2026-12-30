import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderFailureClass,
  ProviderInstanceEnvironment,
  RuntimeMode,
  ServerProvider,
} from "@hobotnica/contracts";
import { createModelCapabilities } from "@hobotnica/shared/model";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { GLM_REGISTRY_AGENT_ID } from "@hobotnica/shared/wireConstants";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";
import { ACP_SESSION_MODE_OPTION_ID } from "@hobotnica/provider-acp/server/sessionConfig";
import { mergeProviderInstanceEnvironment } from "@hobotnica/provider-core/server/instanceEnvironment";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";

import type { AcpRegistrySettings } from "../settings.ts";
import { resolveEffectiveSource } from "./AcpRegistrySupport.ts";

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
const GLM_SESSION_DIR = "ACP_GLM_SESSION_DIR";

/**
 * A local throttle for the GLM Coding Plan subscription, which shares one concurrency pool across
 * in-flight prompts. `maxConcurrentDelegatedSessions` adjusts it between 1 and 64.
 */
const GLM_DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS = 3;

/** The configured delegated-session cap, else GLM's default; other agents keep the server's. */
export function acpRegistryMaxConcurrentDelegatedSessions(
  settings: AcpRegistrySettings,
): number | undefined {
  return (
    settings.maxConcurrentDelegatedSessions ??
    (isGlmAcpRegistrySettings(settings) ? GLM_DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS : undefined)
  );
}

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

const GLM_MAX_TOKENS_MESSAGE =
  "The agent stopped because its reply reached the output token limit. Increase ACP_GLM_MAX_TOKENS in GLM settings or lower thought_level, then retry.";

/** GLM's `max_tokens` stop names the settings that raise the limit. */
export function glmUnfinishedStopMessage(
  stopReason: string | null | undefined,
): string | undefined {
  return stopReason === "max_tokens" ? GLM_MAX_TOKENS_MESSAGE : undefined;
}

// glm-acp-agent ends a turn whose provider connection dropped as `cancelled` after streaming one
// of these notices (`CONNECTION_LOST_NO_REPLY` and `CONNECTION_LOST_KEEP_WORK`), having saved the
// session first.
const GLM_CONNECTION_LOST_NOTICES = [
  "Connection lost before a reply was saved. Your message is still in the session. Send another message to continue.",
  "Connection lost. Send a message to continue.",
];

/** A GLM `cancelled` stop the user did not ask for, ended by a dropped provider connection. */
export function glmUnsolicitedCancelFailure(
  assistantText: string,
): OrchestrationV2ProviderFailure | undefined {
  const text = assistantText.trimEnd();
  const notice = GLM_CONNECTION_LOST_NOTICES.find((candidate) => text.endsWith(candidate));
  return notice === undefined
    ? undefined
    : makeProviderFailure({
        class: "transport_error",
        code: "connection_lost",
        retryable: true,
        message: notice,
      });
}

const MAX_ACP_ERROR_DETAIL_CHARS = 65_536;
// Detail past this size is dropped unread rather than redacted and cut.
const MAX_ACP_ERROR_DATA_CHARS = 524_288;

/** JSON-RPC's generic message, which an agent's SDK sends with the real error in `data`. */
export function isGenericAcpErrorMessage(message: string): boolean {
  return /^(?:internal error\.?)?$/iu.test(message.trim());
}

/**
 * The error text an ACP agent put in a JSON-RPC error's `data`, if any. `redact` runs before the
 * text is cut to length, so a cut never splits a secret that redaction would have matched.
 */
export function acpErrorDataDetail(
  data: unknown,
  redact: (text: string) => string = (text) => text,
): string | undefined {
  const fields: { readonly details?: unknown; readonly message?: unknown } =
    typeof data === "object" && data !== null ? data : {};
  const detail = [data, fields.details, fields.message].find(nonBlank);
  if (detail === undefined || detail.length > MAX_ACP_ERROR_DATA_CHARS) return undefined;
  const redacted = redact(detail).slice(0, MAX_ACP_ERROR_DETAIL_CHARS);
  return nonBlank(redacted) ? redacted : undefined;
}

export interface AcpProviderErrorClassification {
  readonly class: OrchestrationV2ProviderFailureClass;
  /** Absent when only the JSON-RPC code identifies the error. */
  readonly code: string | undefined;
  readonly retryable: boolean;
  readonly resetAt?: string;
}

// Codes, wording and reset times all lead an error; past this, text is a payload nobody reads.
const MAX_CLASSIFIED_ERROR_CHARS = 8_192;

// The OpenAI SDK glm-acp-agent uses words errors as `<status> <message>`.
const HTTP_STATUS = /^\s*(?:(?:API Error|Error|HTTP|status)\s*(?:[:=]\s*)?)?([45]\d{2})(?=\s|$)/iu;
// `"code":"1308"`, `code: 1308`, `code=1308`, or a bare leading `1308:`; never `code1308`.
const ZAI_BUSINESS_CODE =
  /(?:"code"\s*:\s*"?|(?<![\w-])code(?:\s*[:=]\s*|\s+))(1\d{3})(?![\w-])|^\s*(1\d{3})\s*[:-]/iu;
const GLM_QUOTA_WINDOW =
  /\b(?:(?:5|five)[- ]hours?\s+(?:usage\s+)?(?:limit|quota)|(?:weekly|monthly)\b.{0,20}\blimit|usage limit (?:reached|exceeded)|quota (?:reached|exceeded|exhausted)|limit exhausted)\b/iu;
// An unpaid or expired plan; waiting does not help, so it is never a transient 429.
const GLM_BALANCE_EXHAUSTED =
  /\b(?:insufficient (?:account )?balance|resource package|recharge|plan (?:has )?expired)\b/iu;
const GLM_RATE_LIMIT = /\b(?:rate limit (?:reached|exceeded)|too many requests)\b/iu;
const GLM_MISSING_KEY = /\bno api key found\b/iu;
const GLM_CONTEXT_OVERFLOW = /\bcontext too large\b/iu;
const GLM_STREAM_IDLE = /\bModelStreamIdleTimeoutError\b|\bNo provider stream data\b/u;
// Only a time the text calls a reset, with a zone on the same line and a clean end. Each gap is
// bounded and cannot match whitespace the next one also could, which would backtrack.
const RESET_TIMESTAMP =
  /(?:\bresets?\s{1,8}(?:(?:at|on|time)\s{0,8})?(?:[:=]\s{0,8})?|"resetAt"\s*:\s*"?)(\d{4})-(\d{2})-(\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)(?:(Z)(?![A-Za-z0-9._:])|[ \t]*(?:(?:UTC|GMT)(?:[ \t]*([+-])(\d{1,2})(?::?(\d{2}))?)?|([+-])(\d{2}):?(\d{2}))(?![\w:+-]|\.\d))/iu;
// Z.AI states its 5-hour window without a zone; the time is China Standard Time.
const GLM_FIVE_HOUR_WINDOW = /\bfor\s+(?:5|five)\s+hours?\b/iu;
// The time must end its segment: any other trailing token (a detached zone, a fraction,
// a newline) rejects it instead of reading its prefix.
const ZONELESS_RESET_TIMESTAMP =
  /\bresets?\s+(?:at|on)\s+(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2}:\d{2})(?=[ \t]*(?:$|"|\.(?:\s|$)))/iu;

// `Date.parse` rolls 2026-02-31 over into March instead of rejecting it.
function isCalendarDate(year: number, month: number, day: number): boolean {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

/**
 * A zoneless reset time of the 5-hour window, read as UTC+8 (a failure at 16:40 UTC resets at
 * 03:01, which only fits a +08:00 clock); a zoneless time without that wording stays unknown.
 */
function zonelessFiveHourResetAt(segment: string): string | undefined {
  if (!GLM_FIVE_HOUR_WINDOW.test(segment)) return undefined;
  const match = ZONELESS_RESET_TIMESTAMP.exec(segment);
  if (match === null) return undefined;
  const [, year = "", month = "", day = "", time = ""] = match;
  if (!isCalendarDate(Number(year), Number(month), Number(day))) return undefined;
  const iso = `${year}-${month}-${day}T${time}+08:00`;
  return Number.isFinite(Date.parse(iso)) ? iso : undefined;
}

/**
 * An ISO-8601 reset time, only when the text states its zone; a zoneless 5-hour reset is read as
 * UTC+8 by `zonelessFiveHourResetAt`, and every other zoneless time stays unknown.
 */
function explicitResetAt(text: string): string | undefined {
  const match = RESET_TIMESTAMP.exec(text);
  if (match === null) return undefined;
  const [, year = "", month = "", day = "", time = "", zulu, utcSign, utcHours, utcMinutes] = match;
  const sign = utcSign ?? match[9];
  const hours = Number(utcHours ?? match[10] ?? "0");
  const minutes = Number(utcMinutes ?? match[11] ?? "0");
  if (hours > 14 || minutes > 59) return undefined;
  if (!isCalendarDate(Number(year), Number(month), Number(day))) return undefined;
  const offset =
    zulu !== undefined || sign === undefined
      ? "Z"
      : `${sign}${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
  const iso = `${year}-${month}-${day}T${time}${offset}`;
  return Number.isFinite(Date.parse(iso)) ? iso : undefined;
}

/**
 * Classifies a leading HTTP status for any agent, plus Z.AI codes and wording for GLM; codes win
 * over wording, and quota wording never overrides a status other than 429. GLM `detail` (an ACP
 * error's `data`) is read for codes, wording and reset times, never for the HTTP status.
 */
export function classifyAcpProviderErrorText(
  fullText: string,
  glm: boolean,
  fullDetail?: string,
): AcpProviderErrorClassification | undefined {
  const text = fullText.slice(0, MAX_CLASSIFIED_ERROR_CHARS);
  const detail = fullDetail?.slice(0, MAX_CLASSIFIED_ERROR_CHARS);
  const status = HTTP_STATUS.exec(text)?.[1];
  const glmText = detail === undefined ? text : `${text}\n${detail}`;
  const codeMatch = glm
    ? (ZAI_BUSINESS_CODE.exec(text) ??
      (detail === undefined ? null : ZAI_BUSINESS_CODE.exec(detail)))
    : null;
  const businessCode = codeMatch?.[1] ?? codeMatch?.[2];
  const glmMatches = (pattern: RegExp) => glm && pattern.test(glmText);
  const quotaStatus = status === undefined || status === "429";
  const usageLimit = (code: string): AcpProviderErrorClassification => {
    const resetAt =
      explicitResetAt(glmText) ??
      zonelessFiveHourResetAt(text) ??
      (detail === undefined ? undefined : zonelessFiveHourResetAt(detail));
    return {
      class: "usage_limit",
      code,
      retryable: false,
      ...(resetAt === undefined ? {} : { resetAt }),
    };
  };
  switch (businessCode) {
    case "1308":
    case "1310":
    case "1113":
      return usageLimit(businessCode);
    case "1302":
    case "1303":
      return { class: "provider_error", code: "429", retryable: true };
    case "1261":
      return { class: "validation_error", code: "1261", retryable: false };
  }
  if (quotaStatus && (glmMatches(GLM_BALANCE_EXHAUSTED) || glmMatches(GLM_QUOTA_WINDOW))) {
    return usageLimit("429");
  }
  if (status === "429" || (quotaStatus && glmMatches(GLM_RATE_LIMIT))) {
    return { class: "provider_error", code: "429", retryable: true };
  }
  if (status === "401" || status === "403" || glmMatches(GLM_MISSING_KEY)) {
    return { class: "permission_error", code: status, retryable: false };
  }
  if (glmMatches(GLM_CONTEXT_OVERFLOW)) {
    return { class: "validation_error", code: "1261", retryable: false };
  }
  if (
    status === "500" ||
    status === "502" ||
    status === "503" ||
    status === "504" ||
    glmMatches(GLM_STREAM_IDLE)
  ) {
    return { class: "transport_error", code: status ?? "stream_idle_timeout", retryable: true };
  }
  return undefined;
}

/** A transient 429 that should pause the instance's next prompts. */
export function isTransientRateLimitFailure(failure: OrchestrationV2ProviderFailure): boolean {
  return failure.code === "429" && failure.retryable === true;
}

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const GLM_SESSION_SETUP_METHODS = ["session/new", "session/load", "session/resume", "session/fork"];
// glm-acp-agent connects session MCP servers inside session setup and fails it with their
// error (`MCP hobotnica initialize failed: ...`, or a bare `fetch failed` from the socket).
const GLM_MCP_STARTUP_FAILURE = /\bMCP\b|\bfetch failed\b/u;

/** A GLM session setup that failed because its HTTP MCP server could not be reached. */
export function isGlmHttpMcpStartupError(error: EffectAcpErrors.AcpError): boolean {
  if (!isAcpRequestError(error) || error.code !== -32603) return false;
  if (error.method === undefined || !GLM_SESSION_SETUP_METHODS.includes(error.method)) {
    return false;
  }
  return GLM_MCP_STARTUP_FAILURE.test(acpErrorDataDetail(error.data) ?? error.errorMessage);
}

/**
 * Probes and hidden text-generation sessions keep GLM's session files in a scoped temporary
 * directory, so they never land in the user's session history.
 */
export const withEphemeralGlmSessionDirectory = Effect.fn(
  "AcpRegistry.withEphemeralGlmSessionDirectory",
)(function* (
  settings: AcpRegistrySettings,
  environment: NodeJS.ProcessEnv,
  prefix: "hobotnica-glm-probe-" | "hobotnica-glm-text-",
) {
  if (!isGlmAcpRegistrySettings(settings)) return environment;
  const sessionDirectory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix,
  });
  const windows = (yield* HostProcess.Platform) === "win32";
  const inherited = Object.fromEntries(
    Object.entries(environment).filter(([name]) =>
      windows ? name.toUpperCase() !== GLM_SESSION_DIR : name !== GLM_SESSION_DIR,
    ),
  );
  return { ...inherited, [GLM_SESSION_DIR]: sessionDirectory };
});
