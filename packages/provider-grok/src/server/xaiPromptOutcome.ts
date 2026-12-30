import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import { acpProcessFailure, type AcpAdapterV2Flavor } from "@hobotnica/provider-acp/server/adapter";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import {
  redactLiteralSecrets,
  sanitizeAcpStderrExcerpt,
} from "@hobotnica/provider-acp/server/stderr";

const xAiRateLimitedErrorCode = -32003;
const XAI_TASK_COMPLETED_PROMPT_ID_PREFIX = "task-completed-";

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export const XAiSessionUpdateNotification = Schema.Struct({
  sessionId: Schema.String,
  update: Schema.Struct({
    sessionUpdate: Schema.String,
    prompt_id: Schema.optional(Schema.String),
    promptId: Schema.optional(Schema.String),
    stop_reason: Schema.optional(Schema.String),
    stopReason: Schema.optional(Schema.String),
    agent_result: Schema.optional(Schema.NullOr(Schema.Unknown)),
    child_session_id: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
    output: Schema.optional(Schema.NullOr(Schema.String)),
    error: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  _meta: Schema.optional(Schema.Unknown),
});

export type XAiSessionUpdateNotification = typeof XAiSessionUpdateNotification.Type;

export const xAiSessionNotificationMethods = [
  "x.ai/session_notification",
  "_x.ai/session_notification",
  "_x.ai/session/update",
] as const;

export const XAiPromptCompleteNotification = Schema.Struct({
  sessionId: Schema.String,
  promptId: Schema.optional(Schema.String),
  stopReason: Schema.optional(Schema.String),
  agentResult: Schema.optional(Schema.NullOr(Schema.Unknown)),
});

export type XAiPromptCompleteNotification = typeof XAiPromptCompleteNotification.Type;

export function xAiPromptCompleteFromSessionUpdate(
  notification: XAiSessionUpdateNotification,
): XAiPromptCompleteNotification | null {
  const update = notification.update;
  if (update.sessionUpdate !== "turn_completed") {
    return null;
  }
  const promptId = nonEmptyString(update.prompt_id) ?? nonEmptyString(update.promptId);
  // Require prompt identity to avoid matching background completions or unrelated turns.
  if (promptId === undefined || promptId.startsWith(XAI_TASK_COMPLETED_PROMPT_ID_PREFIX)) {
    return null;
  }
  const stopReason = nonEmptyString(update.stop_reason) ?? nonEmptyString(update.stopReason);
  return {
    sessionId: notification.sessionId,
    promptId,
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(update.agent_result === undefined ? {} : { agentResult: update.agent_result }),
  };
}

/** Background command wakes use their own task-completed-* prompt IDs. */
export function isXAiTaskCompletedWakeNotification(
  notification: EffectAcpSchema.SessionNotification,
): boolean {
  const promptId = notification._meta?.promptId;
  return typeof promptId === "string" && promptId.startsWith(XAI_TASK_COMPLETED_PROMPT_ID_PREFIX);
}

export function promptIdFromResponse(response: EffectAcpSchema.PromptResponse): string | undefined {
  const meta = response._meta;
  if (meta === null || typeof meta !== "object") {
    return undefined;
  }
  const promptId = meta.promptId ?? meta.requestId;
  return typeof promptId === "string" && promptId.length > 0 ? promptId : undefined;
}

// ACP stop reasons are an open set; an unknown one stays visible in prompt diagnostics.
function normalizeXAiStopReason(value: string | undefined): EffectAcpSchema.StopReason {
  return value === undefined || value.length === 0 ? "end_turn" : value;
}

export function promptResponseFromXAi(
  notification: XAiPromptCompleteNotification,
): EffectAcpSchema.PromptResponse {
  const stopReason = normalizeXAiStopReason(notification.stopReason);
  const meta: Record<string, Schema.Json> = {
    sessionId: notification.sessionId,
  };
  if (notification.promptId !== undefined) {
    meta.promptId = notification.promptId;
    meta.requestId = notification.promptId;
  }
  if (notification.agentResult !== undefined) {
    meta.agentResult = notification.agentResult as Schema.Json;
  }
  return {
    stopReason,
    _meta: meta,
  };
}

// Grok completion can beat the prompt RPC error; carry its agentResult failure.
export function xAiPromptFailure(
  notification: XAiPromptCompleteNotification,
): EffectAcpErrors.AcpRequestError | null {
  if (notification.stopReason === "rate_limit") {
    return new EffectAcpErrors.AcpRequestError({
      code: xAiRateLimitedErrorCode,
      errorMessage: "Grok usage limit reached. Try again later.",
    });
  }
  if (notification.stopReason === "error") {
    const agentResult = nonEmptyString(notification.agentResult);
    return new EffectAcpErrors.AcpRequestError({
      code: -32603,
      errorMessage: "Grok ended the turn with an error.",
      operation: "receive-response",
      ...(agentResult === undefined
        ? {}
        : { cause: new XAiPromptFailureText({ message: agentResult }) }),
    });
  }
  return null;
}

/** Keep unbounded provider text out of structured attributes; read only at presentation. */
class XAiPromptFailureText extends Schema.TaggedError<XAiPromptFailureText>()(
  "XAiPromptFailureText",
  { message: Schema.String },
) {}

const isXAiPromptFailureText = Schema.is(XAiPromptFailureText);
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

export const grokPromptFailure = (cause: unknown, sensitiveValues: ReadonlyArray<string> = []) =>
  acpProcessFailure(cause) ??
  makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause)
      ? {
          message: redactLiteralSecrets(
            sanitizeAcpStderrExcerpt(
              isXAiPromptFailureText(cause.cause) ? cause.cause.message : cause.errorMessage,
              "",
              {},
              sensitiveValues,
            ),
            sensitiveValues,
          ),
          code: String(cause.code),
          class: cause.code === xAiRateLimitedErrorCode ? "usage_limit" : "provider_error",
        }
      : { class: "provider_error" }),
  });

const XAI_INTERJECT_METHOD = "_x.ai/interject";
// Grok answers once the message is queued, so a slow answer is a stuck agent; Stop queues behind it.
const XAI_INTERJECT_TIMEOUT = "30 seconds";
const isXAiInterjectQueued = Schema.is(
  Schema.Struct({ result: Schema.Struct({ status: Schema.Literal("queued") }) }),
);

/** A queued interjection joins the running prompt, so its acceptance is the delivery. */
export const grokSteering: NonNullable<AcpAdapterV2Flavor["steering"]> = {
  send: (runtime, sessionId, text, images) =>
    runtime
      .request(XAI_INTERJECT_METHOD, {
        sessionId,
        text,
        ...(images.length === 0 ? {} : { content: images }),
      })
      .pipe(
        Effect.timeoutOrElse({
          duration: XAI_INTERJECT_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new EffectAcpErrors.AcpTransportError({
                operation: "call-rpc",
                method: XAI_INTERJECT_METHOD,
                detail: `${XAI_INTERJECT_METHOD} timed out waiting for RPC response`,
                cause: undefined,
              }),
            ),
        }),
        Effect.flatMap((result) =>
          isXAiInterjectQueued(result)
            ? Effect.undefined
            : Effect.fail(
                new EffectAcpErrors.AcpRequestError({
                  code: -32603,
                  errorMessage: "Grok did not queue the interjection.",
                  method: XAI_INTERJECT_METHOD,
                  data: result,
                }),
              ),
        ),
      ),
};
