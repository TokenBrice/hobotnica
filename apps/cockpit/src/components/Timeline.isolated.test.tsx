import type {
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2Run,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Profiler, act, memo } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  T0 as FIXTURE_T0,
  T1 as FIXTURE_T1,
  makeAutoProjection,
  makeThreadShell,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";

describe("Timeline lazy DelegationWaveCard errors", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  it("isolates a rejected DelegationWaveCard lazy import inside Timeline's PanelErrorBoundary while keeping surrounding messages mounted", async () => {
    vi.resetModules();
    vi.doMock("./DelegationWaveCard.tsx", () => ({
      get DelegationWaveCard() {
        throw new Error("DelegationWaveCard chunk failed");
      },
    }));

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const [
        { Timeline: IsolatedTimeline },
        { useCockpitStore: isolatedStore },
        { createInitialActiveThreadState: makeActiveThread },
      ] = await Promise.all([
        import("./Timeline.tsx"),
        import("../state/cockpitStore.ts"),
        import("../state/threadSync.ts"),
      ]);

      const threadId = "thread-wave-boundary";
      const userRow: WireOrchestrationV2ProjectedTurnItem = {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: "item-user-1",
        item: {
          id: "item-user-1",
          type: "user_message",
          threadId,
          runId: "run-1",
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: FIXTURE_T0,
          completedAt: FIXTURE_T0,
          updatedAt: FIXTURE_T0,
          createdBy: "user",
          creationSource: "web",
          messageId: "msg-1",
          inputIntent: "turn_start",
          text: "Keep this user prompt visible",
          attachments: [],
        },
      };
      const subRow: WireOrchestrationV2ProjectedTurnItem = {
        position: 1,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: "item-sub-1",
        item: {
          id: "item-sub-1",
          type: "subagent",
          threadId,
          runId: "run-1",
          nodeId: "node-1",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "running",
          title: "Reviewer A",
          startedAt: FIXTURE_T0,
          completedAt: null,
          updatedAt: FIXTURE_T0,
          subagentId: "sub-a",
          childThreadId: "child-a",
          origin: "app_owned",
          providerInstanceId: "codex",
          driver: "codex",
          prompt: "Review",
          progress: "Working",
          result: null,
        },
      };

      isolatedStore.setState({
        activeThreadId: threadId,
        activeThread: {
          ...makeActiveThread(),
          threadId,
          projection: makeAutoProjection(threadId, {
            visibleTurnItems: [userRow, subRow],
            turnItems: [userRow.item, subRow.item],
          }),
        },
      });

      await act(async () => {
        root.render(<IsolatedTimeline threadId={threadId} onOpenImage={vi.fn()} />);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.textContent).toContain("Keep this user prompt visible");
      const alert = container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain("Delegation Wave");
      expect(alert?.textContent).toContain("DelegationWaveCard chunk failed");
    } finally {
      consoleErrorSpy.mockRestore();
      vi.doUnmock("./DelegationWaveCard.tsx");
      vi.resetModules();
    }
  });
});

describe("Timeline settled rows", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  it("keeps settled rows and wave cards from re-rendering on unrelated shells, child heartbeats and the turn end", async () => {
    vi.resetModules();
    const waveRenders = vi.fn();
    const commandRenders = vi.fn();
    vi.doMock("./DelegationWaveCard.tsx", () => ({
      DelegationWaveCard: memo(function WaveProbe() {
        waveRenders();
        return <div data-wave-probe="" />;
      }),
    }));
    vi.doMock("./CommandRow.tsx", () => ({
      CommandRow: memo(function CommandProbe({
        item,
      }: {
        item: WireOrchestrationV2ProjectedTurnItem["item"];
      }) {
        commandRenders(item.id);
        return <div data-command-probe="" />;
      }),
    }));
    try {
      const [
        { Timeline: IsolatedTimeline },
        { useCockpitStore: store },
        { createInitialActiveThreadState },
      ] = await Promise.all([
        import("./Timeline.tsx"),
        import("../state/cockpitStore.ts"),
        import("../state/threadSync.ts"),
        import("./DelegationWaveCard.tsx"),
      ]);
      const threadId = "thread-settled";
      const row = (
        id: string,
        ordinal: number,
        item: Record<string, unknown>,
      ): WireOrchestrationV2ProjectedTurnItem => ({
        position: ordinal,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: id,
        item: {
          id,
          threadId,
          runId: "run-1",
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "completed",
          title: null,
          startedAt: FIXTURE_T0,
          completedAt: FIXTURE_T0,
          updatedAt: FIXTURE_T0,
          ...item,
        } as unknown as WireOrchestrationV2ProjectedTurnItem["item"],
      });
      const failed = row("failed-1", 1, {
        type: "error",
        status: "failed",
        message: "Provider error",
      });
      const seat = row("seat-1", 2, {
        type: "subagent",
        status: "running",
        completedAt: null,
        subagentId: "sub-a",
        childThreadId: "child-a",
        origin: "app_owned",
        providerInstanceId: "codex",
        driver: "codex",
        prompt: "Review",
        progress: "Working",
        result: null,
      });
      const launch = row("launch-1", 3, {
        type: "dynamic_tool",
        toolName: "mcp__hobotnica__delegate_task",
        input: { task: "Review" },
        output: { taskId: "sub-a" },
      });
      const answer = (text: string, streaming: boolean) =>
        row("answer-1", 4, {
          type: "assistant_message",
          createdBy: "agent",
          creationSource: "provider",
          messageId: "msg-answer-1",
          text,
          attachments: [],
          streaming,
          status: streaming ? "running" : "completed",
        });
      const run = (status: string) =>
        ({
          id: "run-1",
          status,
          modelSelection: { instanceId: "codex", model: "gpt-6-luna" },
          startedAt: FIXTURE_T0,
          completedAt: null,
        }) as unknown as WireOrchestrationV2Run;
      const show = (rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>, status: string) =>
        store.setState({
          activeThreadId: threadId,
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId,
            projection: makeAutoProjection(threadId, {
              visibleTurnItems: rows,
              turnItems: rows.map((entry) => entry.item),
              runs: [run(status)],
            }),
          },
        });
      const heartbeat = (id: string, updatedAt: string) =>
        store.setState((state) => ({
          shell: {
            ...state.shell,
            threadsById: {
              ...state.shell.threadsById,
              [id]: makeThreadShell(id, { updatedAt }),
            },
          },
        }));

      heartbeat("child-a", FIXTURE_T0);
      show([failed, seat, launch, answer("Part", true)], "running");
      const commits = vi.fn();
      const onOpenImage = vi.fn();
      await act(async () => {
        root.render(
          <Profiler id="timeline" onRender={commits}>
            <IsolatedTimeline threadId={threadId} onOpenImage={onOpenImage} />
          </Profiler>,
        );
      });
      expect(container.querySelectorAll("[data-wave-probe]")).toHaveLength(1);
      expect(container.querySelectorAll("[data-command-probe]")).toHaveLength(1);

      commits.mockClear();
      waveRenders.mockClear();
      commandRenders.mockClear();
      await act(async () => heartbeat("thread-unrelated", FIXTURE_T1));
      expect(commits).not.toHaveBeenCalled();

      await act(async () => heartbeat("child-a", FIXTURE_T1));
      expect(waveRenders).not.toHaveBeenCalled();

      await act(async () => show([failed, seat, launch, answer("Part two", true)], "running"));
      await act(async () => show([failed, seat, launch, answer("Whole", false)], "completed"));
      expect(container.textContent).toContain("Whole");
      expect(waveRenders).not.toHaveBeenCalled();
      expect(commandRenders).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("./DelegationWaveCard.tsx");
      vi.doUnmock("./CommandRow.tsx");
      vi.resetModules();
    }
  });

  it("does not re-render replies when the parent rebuilds equal quote targets", async () => {
    vi.resetModules();
    const replyRenders = vi.fn();
    vi.doMock("./MessageAttachments.tsx", () => ({
      MessageAttachments: () => {
        replyRenders();
        return null;
      },
    }));
    try {
      const [{ Timeline: IsolatedTimeline }, { useCockpitStore: store }, threadSync] =
        await Promise.all([
          import("./Timeline.tsx"),
          import("../state/cockpitStore.ts"),
          import("../state/threadSync.ts"),
        ]);
      const threadId = "thread-quotes";
      const item = {
        id: "answer-1",
        type: "assistant_message",
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: FIXTURE_T0,
        completedAt: FIXTURE_T0,
        updatedAt: FIXTURE_T0,
        createdBy: "agent",
        creationSource: "provider",
        messageId: "msg-1",
        text: "Done",
        attachments: [
          { type: "image", id: "a", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
        streaming: false,
      } as unknown as WireOrchestrationV2ProjectedTurnItem["item"];
      store.setState({
        activeThreadId: threadId,
        activeThread: {
          ...threadSync.createInitialActiveThreadState(),
          threadId,
          projection: makeAutoProjection(threadId, {
            visibleTurnItems: [
              {
                position: 1,
                visibility: "local",
                sourceThreadId: threadId,
                sourceItemId: item.id,
                item,
              },
            ],
            turnItems: [item],
          }),
        },
      });
      const onOpenImage = vi.fn();
      const onQuoteTarget = vi.fn();
      const render = (title: string) =>
        act(async () => {
          root.render(
            <IsolatedTimeline
              threadId={threadId}
              onOpenImage={onOpenImage}
              onQuoteTarget={onQuoteTarget}
              quoteTargets={[
                { threadId: "b", projectId: "p", pane: 2, title, project: "P", branch: null },
              ]}
            />,
          );
        });
      await render("Tests");
      expect(replyRenders).toHaveBeenCalled();
      replyRenders.mockClear();
      await render("Tests");
      expect(replyRenders).not.toHaveBeenCalled();
      await render("Docs");
      expect(replyRenders).toHaveBeenCalled();
    } finally {
      vi.doUnmock("./MessageAttachments.tsx");
      vi.resetModules();
    }
  });
});
