import type { TurnItemId } from "@hobotnica/contracts";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { makeProviderRetryTurnItem } from "@hobotnica/provider-core/server/failure";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import { type CodexErrorInfo, codexExhaustionHttpStatus } from "./codexTurnOutcome.ts";
import type { ActiveCodexTurnContext, ActiveCodexProviderRetry } from "./CodexAdapterV2.types.ts";

export const CODEX_THREAD_IN_USE_MESSAGE =
  "This conversation is open in another Codex client, such as the Codex app, the Codex CLI, or an IDE extension. Codex lets one client write to a conversation at a time. Quit that client, then send your message again.";

const isCodexAppServerRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);

// Codex holds a per-thread writer lock for as long as a thread stays loaded in
// any app-server sharing the same CODEX_HOME, and reports a conflict this way.
export function isCodexActiveWriterError(error: unknown): boolean {
  return (
    isCodexAppServerRequestError(error) &&
    error.code === -32600 &&
    error.errorMessage.includes("already has an active writer")
  );
}

export function isCodexThreadNotFoundError(error: unknown): boolean {
  return (
    isCodexAppServerRequestError(error) &&
    error.code === -32600 &&
    error.errorMessage.startsWith("thread not found:")
  );
}

// Session setup and turn start requests answer promptly; silence this long means a wedged app-server.
export const CODEX_APP_SERVER_REQUEST_DEADLINE = "2 minutes";

export class CodexAppServerUnresponsiveError extends Schema.TaggedError<CodexAppServerUnresponsiveError>()(
  "CodexAppServerUnresponsiveError",
  { method: Schema.String },
) {
  override get message() {
    return `Codex app-server did not answer ${this.method} within ${CODEX_APP_SERVER_REQUEST_DEADLINE}.`;
  }
}

export class CodexAppServerRetiredError extends Schema.TaggedError<CodexAppServerRetiredError>()(
  "CodexAppServerRetiredError",
  {},
) {
  override get message() {
    return "Codex app-server was retired and accepts no new work.";
  }
}

export function codexErrorInfoCode(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  return Object.keys(value)[0] ?? null;
}

export function codexErrorHttpStatus(errorInfo: CodexErrorInfo | null | undefined): number | null {
  const detail =
    typeof errorInfo === "object" && errorInfo !== null ? Object.values(errorInfo)[0] : undefined;
  return typeof detail === "object" &&
    detail !== null &&
    "httpStatusCode" in detail &&
    typeof detail.httpStatusCode === "number"
    ? detail.httpStatusCode
    : null;
}

export function codexTerminalErrorNeedsEvidence(
  errorInfo: CodexErrorInfo | null | undefined,
  code: string | null,
) {
  return (
    code === "other" ||
    (code === "responseTooManyFailedAttempts" && codexExhaustionHttpStatus(errorInfo) === null)
  );
}

// Each retry episode after a recovery gets its own row, placed after the turn's progress so far.
export function codexFailureItemKey(context: ActiveCodexTurnContext): string {
  const key = `terminal-failure:${context.providerTurnId}`;
  return context.recoveredProviderRetries === undefined
    ? key
    : `${key}:${context.recoveredProviderRetries}`;
}

export function codexFailureItemId(context: ActiveCodexTurnContext): TurnItemId | undefined {
  return context.recoveredProviderRetries === undefined
    ? undefined
    : IdAllocator.derive.turnItemFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: codexFailureItemKey(context),
      });
}

export function codexRetryTurnItem(
  activeContext: ActiveCodexTurnContext,
  state: ActiveCodexProviderRetry,
  status: Parameters<typeof makeProviderRetryTurnItem>[0]["status"],
  updatedAt: DateTime.Utc,
) {
  // A continuation keeps the retry row attached to the native turn that failed.
  const context = state.context ?? activeContext;
  return makeProviderRetryTurnItem({
    ...(state.id === undefined ? {} : { id: state.id }),
    driver: CODEX_PROVIDER,
    threadId: context.projectionThreadId,
    runId: context.projectionRunId,
    nodeId: context.providerNodeId,
    providerThreadId: context.providerThread.id,
    providerTurnId: context.providerTurnId,
    itemOrdinal: state.itemOrdinal,
    failure: state.failure,
    retry: state.retry,
    status,
    startedAt: state.startedAt,
    updatedAt,
  });
}
