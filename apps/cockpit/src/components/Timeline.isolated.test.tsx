import type { WireOrchestrationV2ProjectedTurnItem } from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  T0 as FIXTURE_T0,
  makeAutoProjection,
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
