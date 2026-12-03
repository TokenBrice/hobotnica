import type { EnvironmentId, ProviderInstanceId, ThreadId } from "@hobotnica/contracts";
import type * as Effect from "effect/Effect";

/**
 * Sent by MCP clients that cannot defer tools themselves. The Hobotnica MCP server then
 * lists only a core set plus `tool_search`, which lists the rest on demand.
 */
export { MCP_TOOL_EXPOSURE_HEADER } from "@hobotnica/shared/mcpApp";

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  readonly forge?: boolean;
  readonly capabilities?: ReadonlySet<string>;
  /** True while a delegated task this thread started will wake it with its result. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
}
