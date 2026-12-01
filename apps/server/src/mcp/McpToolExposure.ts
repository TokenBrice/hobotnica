import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const TOOL_SEARCH = "tool_search";

/** What a deferring client lists before its first search. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "delegate_wave",
  "hobotnica_thread_wait",
  "request_secret",
  "send_to_user",
  TOOL_SEARCH,
]);

const MAX_RESULTS = 10;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

interface ListedTool {
  readonly name: string;
  readonly description: string;
}

type SearchableTool = ListedTool & { readonly parameters: ReadonlyArray<string> };

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and lists them to the session from now on. */
    readonly search: (
      providerSessionId: string,
      query: string,
    ) => Effect.Effect<ReadonlyArray<ListedTool>>;
    readonly isListed: (providerSessionId: string, tool: string) => boolean;
  }
>()("hobotnica/mcp/McpToolExposure") {}

const termsOf = (value: string): ReadonlyArray<string> =>
  value
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .match(/[a-z0-9]+/gu) ?? [];

const score = (tool: SearchableTool, query: string, terms: ReadonlyArray<string>) => {
  if (tool.name === query) return 1000;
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

export const make = (
  tools: () => ReadonlyArray<SearchableTool>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query) {
      const normalized = query.trim().toLowerCase();
      const terms = [...new Set(termsOf(query))];
      const found = tools()
        .filter((tool) => tool.name !== TOOL_SEARCH)
        .map((tool) => ({ tool, score: score(tool, normalized, terms) }))
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_RESULTS)
        .map(({ tool: { name, description } }) => ({ name, description }));
      if (found.length > 0) {
        load(
          providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return found;
    }),
    isListed: (providerSessionId, tool) =>
      DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true,
  });
};
