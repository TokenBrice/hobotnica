import { ProviderMcpSignInError } from "@hobotnica/contracts";
import type { OrchestrationV2ProviderThread } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { CODEX_HOBOTNICA_MCP_SERVER, CODEX_HOBOTNICA_DIRECT_MCP_SERVER } from "./codexTurnStart.ts";
import { toProtocolError } from "./codexAppServer.ts";

const CodexBackgroundTerminalTerminateResponse = Schema.Struct({
  terminated: Schema.Boolean,
});
const CodexBackgroundTerminalsListResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      processId: Schema.String,
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});
export type CodexBackgroundTerminalsListPage = typeof CodexBackgroundTerminalsListResponse.Type;
export const decodeCodexBackgroundTerminalTerminateResponse = Schema.decodeUnknownEffect(
  CodexBackgroundTerminalTerminateResponse,
);
export const decodeCodexBackgroundTerminalsListResponse = Schema.decodeUnknownEffect(
  CodexBackgroundTerminalsListResponse,
);
const CodexThreadSampleResponse = Schema.Struct({ text: Schema.NullOr(Schema.String) });
export const decodeCodexThreadSampleResponse =
  Schema.decodeUnknownEffect(CodexThreadSampleResponse);
export const CODEX_PROMPT_SUGGESTION_PROMPT =
  "Predict the next message the user will send in this conversation. Reply with only that message, written as the user would type it, in under 20 words. Do not use tools. If there is no clear next step, reply with nothing.";
export const isProviderMcpSignInError = Schema.is(ProviderMcpSignInError);

/** Codex names an expired sign-in, but a missing one only in text that says to run `codex mcp login`. */
export const codexMcpStartupNeedsSignIn = (payload: {
  readonly failureReason?: string | null;
  readonly error?: string | null;
}) =>
  payload.failureReason === "reauthenticationRequired" ||
  (payload.error ?? "").includes("mcp login");

export const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const getNativeThreadId = Effect.fn("CodexAdapterV2.getNativeThreadId")(function* (
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
  if (nativeThreadId === undefined || nativeThreadId === null) {
    return yield* toProtocolError(
      `Provider thread ${providerThread.id} is missing a native Codex thread id.`,
    );
  }
  return nativeThreadId;
});
// The names this adapter registers Hobotnica's MCP server under, and so the ones Codex gives for it.
export const CODEX_HOBOTNICA_MCP_SERVERS: ReadonlySet<string> = new Set([
  CODEX_HOBOTNICA_MCP_SERVER,
  CODEX_HOBOTNICA_DIRECT_MCP_SERVER,
]);

/** Names of the stdio MCP servers in a `config/read` config, the ones Codex starts per thread. */
export function codexStdioMcpServerNames(mcpServers: unknown): ReadonlyArray<string> {
  if (mcpServers === null || typeof mcpServers !== "object") return [];
  return Object.entries(mcpServers)
    .filter(
      ([name, server]) =>
        // Codex splits config override keys on every dot.
        !name.includes(".") &&
        server !== null &&
        typeof server === "object" &&
        typeof Reflect.get(server, "command") === "string",
    )
    .map(([name]) => name);
}

export const decodeCodexResumeMetadata = Schema.decodeUnknownEffect(
  Schema.Struct({ thread: Schema.Struct({ id: Schema.String, updatedAt: Schema.Number }) }),
);
