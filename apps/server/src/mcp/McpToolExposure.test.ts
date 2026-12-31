import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@hobotnica/contracts";
import type { McpToolExposureMode } from "@hobotnica/shared/mcpApp";
import * as Effect from "effect/Effect";
import { Tool } from "effect/ai";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { SERVER_MCP_TOOLKITS } from "./McpHttpServer.testkit.ts";
import { McpInvocationContext, type McpInvocationScope } from "./McpInvocationContext.ts";
import { activate, DIRECT_TOOLS, isListed, make } from "./McpToolExposure.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

type SearchableTools = ReturnType<Parameters<typeof make>[0]>;

const searcher = (tools: SearchableTools, deferredTools: McpToolExposureMode = "deferred") => {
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
        deferredTools,
        stageToolActivation: (names) => staged.push(...names),
      }),
    );
  return { search, staged };
};

const serverTools: SearchableTools = SERVER_MCP_TOOLKITS.flatMap(
  (toolkit): ReadonlyArray<Tool.Any> => Object.values(toolkit.tools),
).map((tool) => {
  const inputSchema = advertisedJsonSchema(tool);
  return {
    name: tool.name,
    description: Tool.getDescription(tool) ?? "",
    parameters: Object.keys(inputSchema.properties ?? {}),
    inputSchema,
  };
});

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

it.effect.each(["constructor", "toString", "__proto__"])(
  "searches for a word that is also an object member (%s)",
  (query) =>
    Effect.gen(function* () {
      expect(yield* searcher(serverTools).search(query)).toEqual({ tools: [] });
    }),
);

it.effect("puts every exact name in a query first, ahead of the score floor and the cutoff", () =>
  Effect.gen(function* () {
    const { search, staged } = searcher(serverTools);
    const names = (query: string) =>
      search(query).pipe(Effect.map(({ tools }) => tools.map(({ name }) => name)));
    const pair = ["hobotnica_queue", "pull_request_create"];
    for (const query of [
      "hobotnica_queue pull_request_create",
      "HOBOTNICA_QUEUE, pull_request_create",
      "select:hobotnica_queue,pull_request_create",
    ]) {
      staged.length = 0;
      expect(yield* names(query), query).toEqual(pair);
      expect(staged, query).toEqual(pair);
    }
    // "threads" alone matches more tools than one result holds.
    const mixed = yield* search("threads ci_logs hobotnica_queue");
    expect(mixed.tools).toHaveLength(10);
    expect(mixed.tools.slice(0, 2).map(({ name }) => name)).toEqual(["ci_logs", "hobotnica_queue"]);
    expect(mixed.totalMatches).toBeGreaterThan(10);
  }),
);

it.effect("finds every tool by its exact name alone", () =>
  Effect.gen(function* () {
    const { search } = searcher(serverTools);
    for (const { name } of serverTools) {
      if (name === "tool_search" || name === "tool_call") continue;
      expect((yield* search(name)).tools.map((tool) => tool.name)).toEqual([name]);
    }
  }),
);

it.effect("gives only a proxying client the schemas, and bounds them", () =>
  Effect.gen(function* () {
    const relisting = yield* searcher(serverTools).search("hobotnica_queue");
    expect(relisting.tools[0]).not.toHaveProperty("inputSchema");

    const { search } = searcher(serverTools, "deferred-proxy");
    const schemaOf = (name: string) => serverTools.find((tool) => tool.name === name)?.inputSchema;
    // Every tool the proxy can run is one exact-name search away from its schema.
    for (const { name } of serverTools) {
      if (name === "tool_search" || name === "tool_call") continue;
      const { tools } = yield* search(name);
      expect(tools.map((tool) => tool.name)).toEqual([name]);
      const listed = isListed(name, "deferred-proxy", new Set());
      expect(tools[0]?.inputSchema, name).toEqual(listed ? undefined : schemaOf(name));
    }

    const threads = yield* search("threads");
    expect(threads.tools).toHaveLength(10);
    expect(threads.tools[0]).toHaveProperty("inputSchema");
    expect(threads.tools.some((tool) => tool.inputSchema === undefined)).toBe(true);
    const withSchema = threads.tools.filter((tool) => tool.inputSchema !== undefined);
    expect(Buffer.byteLength(JSON.stringify(withSchema), "utf8")).toBeLessThanOrEqual(8_000);
  }),
);

it.effect("finds the pull request tools an agent merges and opens with", () =>
  Effect.gen(function* () {
    const { tools } = yield* searcher(serverTools, "deferred-proxy").search("pull_request");
    expect(tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["pull_request_create", "pull_request_merge"]),
    );
  }),
);

it("keeps a proxying client's list fixed, with output submission in it", () => {
  const activated = new Set(["hobotnica_queue"]);
  expect(isListed("hobotnica_queue", "deferred", activated)).toBe(true);
  expect(isListed("hobotnica_queue", "deferred-proxy", activated)).toBe(false);
  for (const name of [...DIRECT_TOOLS, "tool_call", "hobotnica_submit_output"]) {
    expect(isListed(name, "deferred-proxy", new Set()), name).toBe(true);
  }
  expect(isListed("tool_call", "deferred", new Set())).toBe(false);
});

it.effect("skips a role tool's proxy search schema only once the client lists it", () =>
  Effect.gen(function* () {
    const name = "hobotnica_thread_launch";
    const inputSchema = serverTools.find((tool) => tool.name === name)?.inputSchema;
    expect(activate({ activated: new Set(), revoked: false }, [name])).toBe(false);
    for (const mode of ["deferred", "deferred-proxy"] as const) {
      expect(isListed(name, mode, new Set())).toBe(false);
      expect(isListed(name, mode, new Set([name]))).toBe(false);
      expect(isListed(name, mode, new Set(), true)).toBe(true);
    }
    const toolExposure: NonNullable<McpInvocationScope["toolExposure"]> = {
      activated: new Set(),
      revoked: false,
    };
    const search = make(() => serverTools)
      .search(name)
      .pipe(
        Effect.map(({ tools }) => tools),
        Effect.provideService(McpInvocationContext, {
          environmentId: EnvironmentId.make("test"),
          requestNamespace: "chief",
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 0,
          thread: {
            threadId: ThreadId.make("chief"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerSessionId: "chief",
          },
          client: undefined,
          discoveryThread: {
            chiefOfStaffScope: "global",
            runtimeMode: "auto",
            interactionMode: "default",
          },
          deferredTools: "deferred-proxy",
          toolExposure,
        }),
      );
    expect(yield* search).toMatchObject([{ name, inputSchema }]);
    toolExposure.proxyListed = new Set(["tool_search"]);
    expect(yield* search).toMatchObject([{ name, inputSchema }]);
    toolExposure.proxyListed = new Set(["tool_search", name]);
    const [listed] = yield* search;
    expect(listed?.name).toBe(name);
    expect(listed).not.toHaveProperty("inputSchema");
  }),
);
