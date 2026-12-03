import { assert, describe, it } from "@effect/vitest";
import { acpPerTurnPromptUsage } from "./acpUsage.ts";

describe("acpPerTurnPromptUsage", () => {
  it("maps a per-turn sample straight onto TurnTokenUsage", () => {
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 2453,
          outputTokens: 4,
          totalTokens: 2457,
          cachedReadTokens: 512,
          cachedWriteTokens: 32,
          thoughtTokens: 3,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 2453,
        outputTokens: 4,
        cachedInputTokens: 512,
        cacheCreationTokens: 32,
        reasoningTokens: 3,
      },
    );
    // Antigravity 1.5+: inputTokens excludes cached reads, while outputTokens already includes thinking.
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 2181,
          outputTokens: 23,
          totalTokens: 14323,
          cachedReadTokens: 12119,
          cachedWriteTokens: 0,
          thoughtTokens: 19,
        },
        false,
        "completed",
        true,
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 14300,
        outputTokens: 23,
        cachedInputTokens: 12119,
        cacheCreationTokens: 0,
        reasoningTokens: 19,
      },
    );
  });

  it("clamps subsets that exceed their parents and drops unset counters", () => {
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          cachedReadTokens: 150,
          cachedWriteTokens: 120,
          thoughtTokens: 30,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 100,
        cacheCreationTokens: 0,
        reasoningTokens: 10,
      },
    );
    assert.deepEqual(
      acpPerTurnPromptUsage(
        { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 10,
      },
    );
  });

  it("caps cache writes at the input left over after cache reads", () => {
    // Each counter fits under input alone, but together they exceed it.
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          cachedReadTokens: 80,
          cachedWriteTokens: 80,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 80,
        cacheCreationTokens: 20,
      },
    );
  });

  it("marks present usage partial on a non-completed terminal and missing usage unavailable", () => {
    assert.deepEqual(
      acpPerTurnPromptUsage(
        { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
        true,
        "interrupted",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "partial",
        hasSubagents: true,
        inputTokens: 100,
        outputTokens: 10,
      },
    );
    assert.deepEqual(acpPerTurnPromptUsage(undefined, false, "completed"), {
      usageScope: "main_agent",
      usageStatus: "unavailable",
      hasSubagents: false,
    });
  });
});
