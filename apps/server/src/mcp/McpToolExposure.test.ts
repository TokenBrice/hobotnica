import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import { McpInvocationContext } from "./McpInvocationContext.ts";
import { make } from "./McpToolExposure.ts";

it.effect("stages only an exact name but ranks related tools for free text", () =>
  Effect.gen(function* () {
    const read = { name: "hobotnica_thread_read", description: "Read a thread" };
    const list = { name: "hobotnica_thread_list", description: "List threads" };
    const exposure = make(() => [list, read].map((tool) => ({ ...tool, parameters: [] })));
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
    expect(yield* search("  HOBOTNICA_THREAD_READ ")).toEqual([read]);
    expect(staged).toEqual([read.name]);
    expect(yield* search("read thread")).toEqual([read, list]);
  }),
);
