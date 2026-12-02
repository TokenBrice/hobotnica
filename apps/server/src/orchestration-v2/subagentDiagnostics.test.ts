import { describe, expect, it } from "@effect/vitest";

import { extractEffortFromModelSelection } from "./subagentDiagnostics.ts";

describe("extractEffortFromModelSelection", () => {
  it.each([
    { name: "known effort id", options: [{ id: "thought_level", value: "high" }], effort: "high" },
    {
      name: "a model's own reasoning option",
      options: [{ id: "hydrogen_thinking", value: "high" }],
      effort: "high",
    },
    {
      name: "camelCase reasoning option",
      options: [{ id: "neonThinkingLevel", value: "low" }],
      effort: "low",
    },
    {
      name: "a known id before a custom one",
      options: [
        { id: "hydrogen_thinking", value: "low" },
        { id: "reasoning_effort", value: "max" },
      ],
      effort: "max",
    },
    { name: "boolean thinking toggle", options: [{ id: "thinking", value: true }], effort: null },
    {
      name: "unrelated option",
      options: [{ id: "contextWindow", value: "1m" }],
      effort: null,
    },
    {
      name: "word only inside another word",
      options: [{ id: "rethought", value: "x" }],
      effort: null,
    },
  ])("reads $name", ({ options, effort }) => {
    expect(extractEffortFromModelSelection({ options })).toBe(effort);
  });
});
