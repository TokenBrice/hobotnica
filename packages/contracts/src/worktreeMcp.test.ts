import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { WorktreeMcpCleanupInput } from "./worktreeMcp.ts";

const decodeCleanupInput = Schema.decodeUnknownSync(WorktreeMcpCleanupInput);

describe("worktree MCP contracts", () => {
  it("requires exactly one selector and bounds the cleanup batch", () => {
    const message = "Pass exactly one of threadId, taskIds, waveId, or waveIds.";
    expect(decodeCleanupInput({ threadId: "thread-child" })).toEqual({ threadId: "thread-child" });
    expect(decodeCleanupInput({ waveId: "wave-1" })).toEqual({ waveId: "wave-1" });
    for (const length of [1, 20]) {
      const taskIds = Array.from({ length }, (_, index) => `task-${index}`);
      expect(decodeCleanupInput({ taskIds })).toEqual({ taskIds });
      const waveIds = Array.from({ length }, (_, index) => `wave-${index}`);
      expect(decodeCleanupInput({ waveIds })).toEqual({ waveIds });
    }
    for (const input of [
      {},
      { waveId: "wave-1", waveIds: ["wave-2"] },
      { threadId: "thread-child", taskIds: ["task-0"] },
      { taskIds: ["task-0"], waveId: "wave-1" },
      { threadId: "thread-child", waveId: "wave-1" },
    ]) {
      expect(() => decodeCleanupInput(input)).toThrow(message);
    }
    expect(() => decodeCleanupInput({ waveIds: [] })).toThrow();
    expect(() => decodeCleanupInput({ waveIds: [" "] })).toThrow();
    expect(() =>
      decodeCleanupInput({ waveIds: Array.from({ length: 21 }, (_, i) => `wave-${i}`) }),
    ).toThrow();
    expect(() => decodeCleanupInput({ taskIds: [] })).toThrow();
    expect(() =>
      decodeCleanupInput({ taskIds: Array.from({ length: 21 }, (_, index) => `task-${index}`) }),
    ).toThrow();
  });
});
