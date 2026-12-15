import type {
  WireOrchestrationV2Run,
  WireWorktreeSetupSnapshot,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { WorktreeSetupStrip } from "./WorktreeSetupStrip.tsx";

const T0 = "2026-11-27T10:00:00.000Z";
const T1 = "2026-11-27T10:02:00.000Z";

describe("WorktreeSetupStrip", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("retains the failed parallel setup output until dismissed and clears dismissal on a new setup", () => {
    const render = (startedAt: string, status: "failed" | "done" | "skipped") => {
      const snapshot: WireWorktreeSetupSnapshot = {
        threadId: "thread-wt",
        phase: "done",
        startedAt,
        endedAt: T1,
        branch: "feature",
        baseRef: "main",
        worktreePath: "/worktree",
        setupScript:
          status === "skipped"
            ? null
            : { name: "Install", command: "vp i", terminalId: "setup-deps" },
        stages: [
          {
            id: "setup-script",
            status,
            startedAt,
            endedAt: T1,
            percent: null,
            detail: status === "failed" ? "exited with 1" : null,
            tail: ["install error"],
          },
          {
            id: "agent",
            status: "done",
            startedAt,
            endedAt: T1,
            percent: null,
            detail: null,
            tail: [],
          },
        ],
        error: null,
        sequence: 10,
      };
      act(() =>
        root.render(
          <WorktreeSetupStrip
            snapshot={snapshot}
            threadId={snapshot.threadId}
            retryableRun={null}
          />,
        ),
      );
    };
    render(T0, "failed");
    expect(container.textContent).toContain("Install exited with 1");
    expect(container.textContent).not.toContain("Worktree ready");
    expect(container.textContent).not.toContain("Retry setup");
    expect(container.querySelector("pre")?.textContent).toContain("install error");
    const logs = container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(logs.textContent).toContain("setup-deps");
    act(() => logs.click());
    expect(container.querySelector("pre")).toBeNull();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Dismiss worktree setup notice"]')!
        .click(),
    );
    render(T0, "failed");
    expect(container.textContent).toBe("");
    render(T1, "failed");
    expect(container.textContent).toContain("install error");
    render(T1, "done");
    expect(container.textContent).toBe("");
    render(T1, "skipped");
    expect(container.textContent).toBe("");
  });

  it("WorktreeSetupStrip awaits prepared-run.retry before subscribing with ignoreTerminalBefore", async () => {
    const order: string[] = [];
    let resolveDispatch: (() => void) | null = null;
    const dispatchCommand = vi.fn(
      () =>
        new Promise<{ readonly sequence: number }>((resolve) => {
          order.push("dispatch:start");
          resolveDispatch = () => {
            order.push("dispatch:done");
            resolve({ sequence: 5 });
          };
        }),
    );
    const subscribeWorktreeSetup = vi.fn(() => {
      order.push("subscribe");
    });

    useCockpitStore.setState({ dispatchCommand, subscribeWorktreeSetup });

    const snapshot: WireWorktreeSetupSnapshot = {
      threadId: "thread-wt-1",
      phase: "failed",
      startedAt: T0,
      endedAt: T1,
      branch: "feat/retry",
      baseRef: "origin/main",
      worktreePath: null,
      setupScript: null,
      stages: [
        {
          id: "checkout",
          status: "failed",
          startedAt: T0,
          endedAt: T1,
          percent: null,
          detail: "checkout failed",
          tail: ["boom"],
        },
      ],
      error: "git worktree failed",
      sequence: 2,
    };

    const retryableRun: WireOrchestrationV2Run = {
      id: "run-wt-1",
      threadId: "thread-wt-1",
      ordinal: 1,
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: "msg-wt-1",
      rootNodeId: null,
      activeAttemptId: null,
      status: "failed",
      requestedAt: T0,
      startedAt: T0,
      completedAt: T1,
      contextHandoffId: null,
    };

    act(() => {
      root.render(
        <WorktreeSetupStrip
          threadId="thread-wt-1"
          snapshot={snapshot}
          retryableRun={retryableRun}
        />,
      );
    });

    const retryBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry setup"),
    )!;
    act(() => {
      retryBtn.click();
    });

    // Must not subscribe until dispatch resolves!
    expect(subscribeWorktreeSetup).not.toHaveBeenCalled();

    await act(async () => {
      resolveDispatch!();
      await Promise.resolve();
    });

    expect(order).toEqual(["dispatch:start", "dispatch:done", "subscribe"]);
    expect(subscribeWorktreeSetup).toHaveBeenCalledWith("thread-wt-1", {
      ignoreTerminalBefore: T1,
    });
  });
});
