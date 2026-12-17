import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { McpSchema } from "effect/ai";

import * as McpInvocationContext from "./McpInvocationContext.ts";

export const TOOL_SEARCH = "tool_search";

/**
 * What a deferring client lists before its first search, and what Claude Code and Antigravity
 * are asked to load up front instead of behind ToolSearch or lazy `call_mcp_tool`.
 */
export const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "delegate_wave",
  "hobotnica_thread_wait",
  "hobotnica_background_wait",
  "request_secret",
  "send_to_user",
  TOOL_SEARCH,
]);

const MAX_RESULTS = 10;

interface ListedTool {
  readonly name: string;
  readonly description: string;
}

type SearchableTool = ListedTool & { readonly parameters: ReadonlyArray<string> };

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and stages them for listing on success. */
    readonly search: (
      query: string,
    ) => Effect.Effect<ReadonlyArray<ListedTool>, never, McpInvocationContext.McpInvocationContext>;
  }
>()("hobotnica/mcp/McpToolExposure") {}

const termsOf = (value: string): ReadonlyArray<string> =>
  value
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .match(/[a-z0-9]+/gu) ?? [];

const score = (tool: SearchableTool, terms: ReadonlyArray<string>) => {
  const names = termsOf(tool.name);
  const parameters = tool.parameters.flatMap(termsOf);
  const description = termsOf(tool.description);
  let total = 0;
  for (const term of terms) {
    if (names.includes(term)) total += 8;
    else if (parameters.includes(term)) total += 4;
    else if (description.includes(term)) total += 2;
    else if (term.length >= 3 && names.some((name) => name.startsWith(term))) total += 1;
  }
  return total;
};

export const isListed = (tool: string, activated: ReadonlySet<string>) =>
  DIRECT_TOOLS.has(tool) || activated.has(tool);

export const activate = (
  exposure: NonNullable<McpInvocationContext.McpInvocationScope["toolExposure"]>,
  names: ReadonlyArray<string>,
) => {
  if (exposure.revoked) return false;
  const sizeBefore = exposure.activated.size;
  for (const name of names) {
    if (!DIRECT_TOOLS.has(name)) exposure.activated.add(name);
  }
  return exposure.activated.size > sizeBefore;
};

export const make = (
  tools: (
    scope: McpInvocationContext.McpInvocationScope,
    profile: { protocolVersion: string; capabilities: McpSchema.ClientCapabilities },
  ) => ReadonlyArray<SearchableTool>,
) =>
  McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (query) {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const request = Option.getOrUndefined(
        yield* Effect.serviceOption(McpSchema.McpRequestContext),
      );
      const normalized = query.trim().toLowerCase();
      const terms = [...new Set(termsOf(query))];
      const candidates = tools(scope, {
        protocolVersion: request?.protocolVersion ?? "2026-07-28",
        capabilities: request?.clientCapabilities ?? new McpSchema.ClientCapabilities({}),
      }).filter((tool) => tool.name !== TOOL_SEARCH);
      const exact = candidates.find((tool) => tool.name === normalized);
      const matches = exact
        ? [exact]
        : candidates
            .map((tool) => ({ tool, score: score(tool, terms) }))
            .filter((match) => match.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, MAX_RESULTS)
            .map(({ tool }) => tool);
      const found = matches.map(({ name, description }) => ({ name, description }));

      scope.stageToolActivation?.(found.map(({ name }) => name));
      return found;
    }),
  });
