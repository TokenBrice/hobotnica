import type {
  SDKAPIRetryMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { compareSemverVersions } from "@hobotnica/shared/semver";
import type { OrchestrationV2ProviderFailure } from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type { ClaudeScopedLimitNames } from "../../provider/claudeUsageLimits.ts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  ClaudeAgentSdkQueryRunnerError,
  isClaudeAgentSdkQueryRunnerError,
} from "./claudeQueryErrors.ts";
import { claudeProcessExit } from "./claudeQueryRunner.ts";

export type ClaudeQueryStreamExit = Exit.Exit<void, ClaudeAgentSdkQueryRunnerError>;

export const isClaudeConversationNotFound = (
  cause: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
) => {
  const error = Cause.squash(cause);
  return (
    isClaudeAgentSdkQueryRunnerError(error) &&
    Predicate.isTagged(error.cause, "ClaudeConversationNotFoundError")
  );
};
export const isProviderAdapterRollbackThreadError = Schema.is(
  ProviderAdapter.ProviderAdapterRollbackThreadError,
);

export function claudeProcessExitFailure(
  cause: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
): { readonly message: string; readonly code: string } | undefined {
  const error = Cause.squash(cause);
  const exit = claudeProcessExit(isClaudeAgentSdkQueryRunnerError(error) ? error.cause : error);
  return exit === undefined ? undefined : { message: `${exit.status}.`, code: exit.code };
}

// The CLI throttles unchanged rate_limit_event frames, but repeats this
// undeclared payload on each blocked assistant response.
export const isClaudeBlockedAssistantRateLimit = Schema.is(
  Schema.Struct({
    api_error_params: Schema.Struct({
      rate_limit_info: Schema.Struct({
        status: Schema.Literal("rejected"),
        rateLimitType: Schema.optionalKey(Schema.Unknown),
        resetsAt: Schema.optionalKey(Schema.Unknown),
        overageStatus: Schema.optionalKey(Schema.String),
        isUsingOverage: Schema.optionalKey(Schema.Boolean),
        overageInUse: Schema.optionalKey(Schema.Boolean),
      }),
    }),
  }),
);

export function claudeUsageLimitResetAt(resetsAt: unknown): string | null {
  const resetMs = typeof resetsAt === "number" ? resetsAt * 1000 : NaN;
  return Number.isFinite(resetMs) && resetMs > 0 && resetMs < 8.64e15
    ? DateTime.formatIso(DateTime.makeUnsafe(resetMs))
    : null;
}

const CLAUDE_UNSUPPORTED_VERSION_ERROR =
  /^API Error: 400 Claude Code (\d+\.\d+\.\d+) does not support this model; version (\d+\.\d+\.\d+) or newer is required\./;

/** The version a gateway sent in place of the session's own, when the session itself meets the requirement. */
export function claudeRewrittenVersion(
  message: SDKResultMessage,
  sessionVersion: string | undefined,
): string | undefined {
  if (message.subtype !== "success" || message.terminal_reason !== "api_error") return undefined;
  const [, reported, required] = CLAUDE_UNSUPPORTED_VERSION_ERROR.exec(message.result.trim()) ?? [];
  if (reported === undefined || required === undefined || sessionVersion === undefined) {
    return undefined;
  }
  return compareSemverVersions(reported, sessionVersion) < 0 &&
    compareSemverVersions(sessionVersion, required) >= 0
    ? reported
    : undefined;
}

export function providerFailureFromApiRetry(
  message: SDKAPIRetryMessage,
): OrchestrationV2ProviderFailure {
  const errorName = message.error.replaceAll("_", " ");
  return makeProviderFailure({
    message: `Claude API ${errorName}.`,
    code:
      message.error_status === null
        ? message.error
        : `api_error_${Math.trunc(message.error_status)}`,
    class:
      message.error_status === 429
        ? "usage_limit"
        : message.error_status === null
          ? "transport_error"
          : "provider_error",
    retryable: true,
  });
}

const CLAUDE_USAGE_LIMIT_WINDOWS = {
  five_hour: "5-hour",
  seven_day: "7-day",
  seven_day_opus: "7-day Opus",
  seven_day_sonnet: "7-day Sonnet",
  seven_day_overage_included: "7-day model",
  overage: "overage",
} satisfies Record<NonNullable<SDKRateLimitInfo["rateLimitType"]>, string>;

const CLAUDE_USAGE_LIMIT_MAX_WAIT_MS = 30 * 24 * 60 * 60 * 1000;

export function describeClaudeUsageLimit(
  info: SDKRateLimitInfo,
  nowMs: number,
  names: ClaudeScopedLimitNames,
): string {
  const label =
    info.rateLimitType === "seven_day_overage_included" && names.overageIncluded
      ? `7-day ${names.overageIncluded}`
      : info.rateLimitType
        ? CLAUDE_USAGE_LIMIT_WINDOWS[info.rateLimitType]
        : undefined;
  const resetsAtMs = info.resetsAt === undefined ? undefined : info.resetsAt * 1000;
  const waitMs =
    resetsAtMs === undefined || !Number.isFinite(nowMs) ? undefined : resetsAtMs - nowMs;
  const wait =
    waitMs !== undefined && waitMs > 0 && waitMs <= CLAUDE_USAGE_LIMIT_MAX_WAIT_MS
      ? formatClaudeUsageLimitWait(waitMs)
      : undefined;
  return `Claude usage limit reached. This turn is paused until the ${
    label ? `${label} ` : ""
  }limit resets${wait ? ` in ${wait}` : ""}.`;
}

function formatClaudeUsageLimitWait(waitMs: number): string {
  const totalMinutes = Math.ceil(waitMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${totalMinutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

/** The query exited before the turn attached, so the prompt was never offered. */
export const CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL =
  "Claude provider query ended before the turn could start.";
