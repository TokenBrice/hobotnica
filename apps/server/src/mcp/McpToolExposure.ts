import type { McpToolExposureMode } from "@hobotnica/shared/mcpApp";
import { MCP_TOOL_CALL_PROXY } from "@hobotnica/shared/mcpIdentity";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { McpSchema } from "effect/ai";

import * as McpInvocationContext from "./McpInvocationContext.ts";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = MCP_TOOL_CALL_PROXY;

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

export const CHIEF_OF_STAFF_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "hobotnica_thread_launch",
]);

/** Asks Claude Code and Antigravity to load a listed tool up front. */
export const ALWAYS_LOAD_META = {
  "anthropic/alwaysLoad": true,
  "antigravity/alwaysLoad": true,
} as const;

export const isChiefOfStaff = (scope: McpInvocationContext.McpInvocationScope) =>
  scope.thread?.subagent !== true && scope.discoveryThread?.chiefOfStaffScope != null;

/**
 * A proxying client's base list. Output requests name `hobotnica_submit_output`, and an agent
 * with a tool search of its own only finds listed tools.
 */
const PROXY_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  ...DIRECT_TOOLS,
  TOOL_CALL,
  "hobotnica_submit_output",
]);

const MAX_RESULTS = 10;

/** Later matches lose their schema past this; the best match always keeps its own. */
const MAX_PROXY_RESULT_BYTES = 8_000;

/** A match must reach this share of the best score, so one stray description word cannot load a tool. */
const RELATIVE_SCORE_FLOOR = 0.5;

interface ListedTool {
  readonly name: string;
  readonly description: string;
}

interface SearchableTool extends ListedTool {
  readonly parameters: ReadonlyArray<string>;
  readonly inputSchema?: unknown;
}

interface FoundTool extends ListedTool {
  /** Only for a proxying client, which never lists the tool. */
  readonly inputSchema?: unknown;
}

interface SearchResult {
  readonly tools: ReadonlyArray<FoundTool>;
  /** Every tool the query matched, when more than `tools` holds. */
  readonly totalMatches?: number;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /**
     * Finds tools for the query. A relisting client gets them staged for listing on success, a
     * proxying one gets their schemas.
     */
    readonly search: (
      query: string,
    ) => Effect.Effect<SearchResult, never, McpInvocationContext.McpInvocationContext>;
  }
>()("hobotnica/mcp/McpToolExposure") {}

const STOPWORDS: ReadonlySet<string> = new Set(
  (
    "a an and any are as at be by can do does for from get have how i in into is it its me my need of " +
    "old on or our please some that the then this to tool tools up us use using want what when " +
    "where which with you your hobotnica"
  ).split(" "),
);

/** Folds plurals and common verb endings, the same way for queries and tool text. */
const stem = (word: string): string => {
  if (word === "prs") return "pr";
  if (word.length < 5) return word;
  if (word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (/(?:ss|sh|ch|x)es$/u.test(word)) return word.slice(0, -2);
  if (/[^su]s$/u.test(word)) return word.slice(0, -1);
  return word;
};

/** Words agents use for things the tools name otherwise. Keys and values are stems. */
const SYNONYMS: ReadonlyMap<string, ReadonlyArray<string>> = new Map(
  Object.entries({
    browser: ["preview"],
    page: ["preview"],
    tab: ["preview"],
    website: ["preview"],
    screenshot: ["preview", "snapshot"],
    click: ["preview", "act"],
    conversation: ["thread"],
    chat: ["thread"],
    history: ["thread", "search"],
    find: ["search"],
    pr: ["pull", "request"],
    ci: ["check"],
    check: ["ci"],
    git: ["worktree"],
    checkout: ["worktree"],
    attach: ["attachment"],
  }),
);

const termsOf = (value: string): ReadonlyArray<string> =>
  (
    value
      .replace(/([a-z])([A-Z])/gu, "$1 $2")
      .toLowerCase()
      .match(/[a-z0-9]+/gu) ?? []
  ).map(stem);

const score = (tool: SearchableTool, terms: ReadonlyArray<string>) => {
  const names = termsOf(tool.name).filter((name) => name !== "hobotnica");
  const parameters = new Set(tool.parameters.flatMap(termsOf));
  const description = new Set(termsOf(tool.description));
  // The leading name word is the tool's family, so preview_* outranks html_preview.
  const nameScore = (term: string, matched: number) =>
    names.includes(term) ? matched + (names[0] === term ? 1 : 0) : 0;
  const termScore = (term: string) =>
    names.includes(term)
      ? nameScore(term, 8)
      : parameters.has(term)
        ? 4
        : description.has(term)
          ? 2
          : term.length >= 3 && names.some((name) => name.startsWith(term))
            ? 1
            : 0;
  let total = 0;
  for (const term of terms) {
    total += termScore(term);
    // A synonym counts for less than the word itself, and only where a tool is named for it.
    for (const synonym of SYNONYMS.get(term) ?? []) {
      if (!terms.includes(synonym)) total += nameScore(synonym, 6);
    }
  }
  return total;
};

/**
 * Leaves out only the schemas the client already lists. A thread that gained a role after it listed
 * its tools never saw the role's direct ones, so `listed` decides, not the current role.
 */
const withSchemas = (
  tools: ReadonlyArray<SearchableTool>,
  listed: ReadonlySet<string> | undefined,
): ReadonlyArray<FoundTool> => {
  const found: Array<FoundTool> = [];
  for (const { name, description, inputSchema } of tools) {
    const full = { name, description, inputSchema };
    const fits =
      found.length === 0 ||
      Buffer.byteLength(JSON.stringify([...found, full]), "utf8") <= MAX_PROXY_RESULT_BYTES;
    const alreadyListed = PROXY_DIRECT_TOOLS.has(name) || listed?.has(name) === true;
    found.push(!alreadyListed && fits ? full : { name, description });
  }
  return found;
};

export const isListed = (
  tool: string,
  mode: McpToolExposureMode,
  activated: ReadonlySet<string>,
  chiefOfStaff = false,
) => {
  if (CHIEF_OF_STAFF_DIRECT_TOOLS.has(tool)) return chiefOfStaff;
  if (mode === "deferred-proxy") return PROXY_DIRECT_TOOLS.has(tool);
  return DIRECT_TOOLS.has(tool) || activated.has(tool);
};

export const activate = (
  exposure: NonNullable<McpInvocationContext.McpInvocationScope["toolExposure"]>,
  names: ReadonlyArray<string>,
) => {
  if (exposure.revoked) return false;
  const sizeBefore = exposure.activated.size;
  for (const name of names) {
    if (!DIRECT_TOOLS.has(name) && !CHIEF_OF_STAFF_DIRECT_TOOLS.has(name))
      exposure.activated.add(name);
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
      const candidates = tools(scope, {
        protocolVersion: request?.protocolVersion ?? "2026-07-28",
        capabilities: request?.clientCapabilities ?? new McpSchema.ClientCapabilities({}),
      }).filter((tool) => tool.name !== TOOL_SEARCH && tool.name !== TOOL_CALL);
      // A query can list exact names, as in `a b`, `a,b` or `select:a,b`. Those lead in the order
      // given and take no part in scoring; only the remaining words rank other tools.
      const byName = new Map(candidates.map((tool) => [tool.name, tool]));
      const words = query.replace(/^\s*select:/iu, "").split(/[\s,:]+/u);
      const exact = new Set(words.flatMap((word) => byName.get(word.toLowerCase()) ?? []));
      const rest = words.filter((word) => !byName.has(word.toLowerCase())).join(" ");
      const terms = [...new Set(termsOf(rest))].filter((term) => !STOPWORDS.has(term));
      const ranked =
        terms.length === 0
          ? []
          : candidates
              .filter((tool) => !exact.has(tool))
              .map((tool) => ({ tool, score: score(tool, terms) }))
              .filter((match) => match.score > 0)
              .sort((a, b) => b.score - a.score);
      const floor = (ranked[0]?.score ?? 0) * RELATIVE_SCORE_FLOOR;
      const matches = [
        ...exact,
        ...ranked.filter((match) => match.score >= floor).map(({ tool }) => tool),
      ];
      const best = matches.slice(0, MAX_RESULTS);
      const found =
        scope.deferredTools === "deferred-proxy"
          ? withSchemas(best, scope.toolExposure?.proxyListed)
          : best.map(({ name, description }) => ({ name, description }));

      scope.stageToolActivation?.(found.map(({ name }) => name));
      return {
        tools: found,
        ...(matches.length > found.length ? { totalMatches: matches.length } : {}),
      };
    }),
  });
