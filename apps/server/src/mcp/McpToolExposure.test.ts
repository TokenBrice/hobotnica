import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import { Tool } from "effect/ai";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { SERVER_MCP_TOOLKITS } from "./McpHttpServer.ts";
import { McpInvocationContext } from "./McpInvocationContext.ts";
import { make } from "./McpToolExposure.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

type SearchableTools = ReturnType<Parameters<typeof make>[0]>;

const searcher = (tools: SearchableTools) => {
  const exposure = make(() => tools);
  const staged: string[] = [];
  const search = (query: string) =>
    exposure.search(query).pipe(
      Effect.provideService(McpInvocationContext, {
        environmentId: EnvironmentId.make("test"),
        requestNamespace: "test",
        capabilities: new Set<never>(),
        issuedAt: 0,
        thread: undefined,
        client: undefined,
        stageToolActivation: (names) => staged.push(...names),
      }),
    );
  return { search, staged };
};

const serverTools: SearchableTools = SERVER_MCP_TOOLKITS.flatMap(
  (toolkit): ReadonlyArray<Tool.Any> => Object.values(toolkit.tools),
).map((tool) => ({
  name: tool.name,
  description: Tool.getDescription(tool) ?? "",
  parameters: Object.keys(advertisedJsonSchema(tool).properties ?? {}),
}));

it.effect("stages only an exact name but ranks related tools for free text", () =>
  Effect.gen(function* () {
    const read = { name: "hobotnica_thread_read", description: "Read a thread" };
    const list = { name: "hobotnica_thread_list", description: "List threads" };
    const { search, staged } = searcher([list, read].map((tool) => ({ ...tool, parameters: [] })));
    expect(yield* search("  HOBOTNICA_THREAD_READ ")).toEqual({ tools: [read] });
    expect(staged).toEqual([read.name]);
    expect(yield* search("read thread")).toEqual({ tools: [read, list] });
  }),
);

it.effect("finds a tool family by the words agents use for it", () =>
  Effect.gen(function* () {
    const { search } = searcher(serverTools);
    const names = (query: string) =>
      search(query).pipe(Effect.map(({ tools }) => tools.map(({ name }) => name)));

    expect((yield* names("browser")).toSorted()).toEqual(
      Object.keys(PreviewToolkit.tools).toSorted(),
    );
    expect((yield* names("worktrees")).toSorted()).toEqual(
      Object.keys(WorktreeToolkit.tools).toSorted(),
    );
    for (const [query, first] of [
      ["find an old conversation", "hobotnica_thread_search"],
      ["search the chat history", "hobotnica_thread_search"],
      ["take a screenshot", "preview_snapshot"],
      ["click a button", "preview_act"],
      ["check CI logs", "ci_logs"],
      ["merge the PR", "pull_request_merge"],
      ["create an issue", "create_issue"],
    ] as const) {
      expect((yield* names(query))[0], query).toBe(first);
    }
  }),
);

it.effect("drops weak matches and stopwords, and counts what it cut", () =>
  Effect.gen(function* () {
    const { search, staged } = searcher(serverTools);
    const worktrees = yield* search("worktrees");
    expect(worktrees.totalMatches).toBeUndefined();
    const threads = yield* search("threads");
    expect(threads.tools).toHaveLength(10);
    expect(threads.totalMatches).toBeGreaterThan(10);
    staged.length = 0;
    expect(yield* search("what is the")).toEqual({ tools: [] });
    expect(staged).toEqual([]);
  }),
);

it.effect("finds every tool by its exact name alone", () =>
  Effect.gen(function* () {
    const { search } = searcher(serverTools);
    for (const { name } of serverTools) {
      if (name === "tool_search") continue;
      expect((yield* search(name)).tools.map((tool) => tool.name)).toEqual([name]);
    }
  }),
);
