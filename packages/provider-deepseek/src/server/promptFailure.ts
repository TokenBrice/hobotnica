import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderFailureClass,
} from "@hobotnica/contracts";
import { acpProcessFailure } from "@hobotnica/provider-acp/server/adapter";
import { sanitizeAcpStderrExcerpt } from "@hobotnica/provider-acp/server/stderr";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as Schema from "effect/Schema";
import { AcpRequestError } from "effect-acp/errors";

const isAcpRequestError = Schema.is(AcpRequestError);

const ACP_AUTH_REQUIRED = -32000;
const MAX_ERROR_DATA_CHARS = 65_536;
const GENERIC_MESSAGE = /^\s*(?:internal error\.?)?\s*$/iu;

// `402 Insufficient Balance`, `HTTP 429: ...`, `Error code: 401 - ...`, `status=503`.
const HTTP_STATUS =
  /^\s*(?:(?:DeepSeek\s+)?(?:API\s+)?(?:Error|HTTP|status)(?:\s+(?:code|status))?\s*[:=]?\s*)?([45]\d{2})(?=[\s:,.)-]|$)|\b(?:HTTP|status(?:\s+code)?)\s*[:=]?\s*([45]\d{2})\b/iu;
const INSUFFICIENT_BALANCE = /\binsufficient[ _](?:account[ _])?(?:balance|quota)\b/iu;
const RATE_LIMITED = /\brate[ _-]?limit(?:ed|s)?\b|\btoo many requests\b/iu;
const AUTH_FAILED =
  /\bauthentication (?:fails|failed|error)\b|\b(?:invalid|incorrect|missing) api key\b|\bapi key\b.{0,80}\binvalid\b/iu;
const MODEL_REJECTED =
  /\bmodel[ _]not[ _](?:exist|found)\b|\bmodel\b.{0,80}\b(?:does not exist|not found|not supported)\b/iu;

interface Classification {
  readonly class: OrchestrationV2ProviderFailureClass;
  /** Absent when only the JSON-RPC code identifies the error. */
  readonly code?: string | undefined;
  readonly retryable: boolean;
}

function classify(text: string, requestCode: number): Classification | undefined {
  const match = HTTP_STATUS.exec(text);
  const status = match?.[1] ?? match?.[2];
  if (status === "402" || (status === undefined && INSUFFICIENT_BALANCE.test(text))) {
    return { class: "usage_limit", code: status, retryable: false };
  }
  if (status === "429" || (status === undefined && RATE_LIMITED.test(text))) {
    return { class: "usage_limit", code: status, retryable: true };
  }
  if (
    status === "401" ||
    status === "403" ||
    (status === undefined && (requestCode === ACP_AUTH_REQUIRED || AUTH_FAILED.test(text)))
  ) {
    return { class: "permission_error", code: status, retryable: false };
  }
  if (MODEL_REJECTED.test(text) || status === "400" || status === "422") {
    return { class: "validation_error", code: status, retryable: false };
  }
  return status?.startsWith("5") === true
    ? { class: "transport_error", code: status, retryable: true }
    : undefined;
}

/** The real error, which an ACP SDK moves to `data` when it answers a bare "Internal error". */
function dataDetail(data: unknown): string | undefined {
  const fields: { readonly details?: unknown; readonly message?: unknown } =
    typeof data === "object" && data !== null ? data : {};
  const detail = [data, fields.details, fields.message].find(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  return detail === undefined || detail.length > MAX_ERROR_DATA_CHARS ? undefined : detail;
}

/** Shows DSH's own reason for a failed prompt, redacted, with its HTTP status or JSON-RPC code. */
export function deepSeekPromptFailure(
  cause: unknown,
  options: {
    /** Literal secrets redacted from the error text. */
    readonly sensitiveValues?: ReadonlyArray<string>;
    readonly homeDirectory?: string;
  } = {},
): OrchestrationV2ProviderFailure {
  if (!isAcpRequestError(cause)) {
    return acpProcessFailure(cause) ?? makeProviderFailure({ cause, class: "provider_error" });
  }
  const text = GENERIC_MESSAGE.test(cause.errorMessage)
    ? (dataDetail(cause.data) ?? cause.errorMessage)
    : cause.errorMessage;
  const message = sanitizeAcpStderrExcerpt(
    text,
    options.homeDirectory ?? "",
    {},
    options.sensitiveValues,
  );
  const classified = classify(message, cause.code);
  return makeProviderFailure({
    cause,
    // An empty message falls back to the cause's curated text.
    ...(message.length === 0 ? {} : { message }),
    code: classified?.code ?? String(cause.code),
    class: classified?.class ?? "provider_error",
    ...(classified === undefined ? {} : { retryable: classified.retryable }),
  });
}
