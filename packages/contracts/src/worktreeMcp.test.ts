import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { WorktreeMcpCleanupInput } from "./worktreeMcp.ts";

const decodeCleanupInput = Schema.decodeUnknownSync(WorktreeMcpCleanupInput);

describe("worktree MCP contracts", () => {
  it("requires exactly one selector and bounds the cleanup batch", () => {
    const message = "Pass exactly one of threadId, taskIds (1 to 20), or waveId.";
    expect(decodeCleanupInput({ threadId: "thread-child" })).toEqual({ threadId: "thread-child" });
    expect(decodeCleanupInput({ waveId: "wave-1" })).toEqual({ waveId: "wave-1" });
    for (const length of [1, 20]) {
      const taskIds = Array.from({ length }, (_, index) => `task-${index}`);
      expect(decodeCleanupInput({ taskIds })).toEqual({ taskIds });
    }
    for (const input of [
      {},
      { threadId: "thread-child", taskIds: ["task-0"] },
      { taskIds: ["task-0"], waveId: "wave-1" },
      { threadId: "thread-child", waveId: "wave-1" },
    ]) {
      expect(() => decodeCleanupInput(input)).toThrow(message);
    }
    expect(() => decodeCleanupInput({ taskIds: [] })).toThrow();
    expect(() =>
      decodeCleanupInput({ taskIds: Array.from({ length: 21 }, (_, index) => `task-${index}`) }),
    ).toThrow();
  });
});
