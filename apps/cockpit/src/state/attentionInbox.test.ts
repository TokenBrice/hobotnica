import { expect, it } from "vite-plus/test";

import { makeChildShell, makeThreadShell, T0 } from "../testUtils/cockpitDataFixtures.ts";
import { deriveAttentionInbox, resolveThreadAttention } from "./attentionInbox.ts";
import {
  createInitialShellState,
  selectFlatNavThreads,
  selectGlobalNeedsYouCount,
} from "./shellReducer.ts";

it("orders user-blocked waits with requests, promotes the owner and opens the waiting child", () => {
  const createdAt = "2026-11-28T10:00:00.000Z";
  const pendingBackgroundTasks = [
    {
      kind: "command",
      taskId: "login",
      description: "Sign in",
      awaited: true,
      needsUserAction: true,
      needsUserActionAt: createdAt,
    },
    { kind: "monitor", taskId: "tests", awaited: true },
  ] as const;
  const root = makeThreadShell("thread-1", {
    pendingOperatorActions: [
      { kind: "approval", id: "review", summary: "Review", createdAt: "2026-11-27T10:00:00.000Z" },
    ],
  });
  const child = makeChildShell("child", { status: "completed", pendingBackgroundTasks });
  const shell = {
    ...createInitialShellState(),
    threadsById: {
      [root.id]: root,
      [child.id]: child,
      active: makeThreadShell("active", { pendingBackgroundTasks, activeRunId: "run" }),
      starting: makeThreadShell("starting", {
        pendingBackgroundTasks,
        activityRunStatus: "starting",
      }),
      archived: makeThreadShell("archived", { pendingBackgroundTasks, archivedAt: T0 }),
    },
  };
  const rows = deriveAttentionInbox(shell);
  expect(rows.map((row) => row.label)).toEqual(["Review", "Sign in"]);
  expect(rows[1]).toMatchObject({
    action: null,
    destination: child.id,
    backgroundTask: { taskId: "login", description: "Sign in", createdAt },
  });
  expect(rows[1]?.focus).toBeUndefined();
  expect(resolveThreadAttention(shell, root.id, "input")).toEqual(rows[1]);
  expect(selectGlobalNeedsYouCount(shell)).toBe(2);
  expect(selectFlatNavThreads(shell).active.find((row) => row.thread.id === root.id)).toMatchObject(
    {
      childNeedsInput: true,
      childNeedsApproval: false,
      pendingOperatorActionCount: 2,
    },
  );
});
