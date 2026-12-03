import { act, createRef, useEffect } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { StreamColumn } from "./StreamColumn.tsx";

const { timelineMounted, composerMounted } = vi.hoisted(() => ({
  timelineMounted: vi.fn(),
  composerMounted: vi.fn(),
}));

vi.mock("./Timeline.tsx", () => ({
  Timeline: ({ threadId }: { threadId: string }) => {
    useEffect(() => {
      timelineMounted(threadId);
    }, [threadId]);
    return null;
  },
}));
vi.mock("./Composer.tsx", () => ({
  Composer: ({ threadId }: { threadId: string }) => {
    useEffect(() => {
      composerMounted(threadId);
    }, []);
    return null;
  },
}));
vi.mock("./StreamHeader.tsx", () => ({ StreamHeader: () => null }));

describe("StreamColumn", () => {
  let root: Root;

  useCockpitTestRoot((view) => (root = view.root));

  it("keeps Timeline mounted across rerenders and remounts Composer on thread changes", async () => {
    const consoleError = vi.spyOn(console, "error");
    const composer = {
      providers: [],
      modelSelection: null,
      interactionMode: "default" as const,
      hasActiveRun: false,
      textareaRef: createRef<HTMLTextAreaElement>(),
      onChangeModelSelection: vi.fn(),
      onSubmitMessage: vi.fn().mockResolvedValue(undefined),
    };
    const render = (threadId: string, showBanner = false) =>
      act(async () => {
        root.render(
          <StreamColumn
            threadId={threadId}
            header={{}}
            errorBanner={showBanner ? <p>Connection status</p> : null}
            hasNeedsYou={false}
            fleetVisible={false}
            pendingComposerFocusRef={createRef<string>()}
            composer={composer}
            onOpenImage={vi.fn()}
          />,
        );
      });
    await render("thread-1");
    await render("thread-1", true);
    await render("thread-1");
    expect(timelineMounted.mock.calls).toEqual([["thread-1"]]);
    expect(composerMounted.mock.calls).toEqual([["thread-1"]]);
    await render("thread-2");
    expect(composerMounted.mock.calls).toEqual([["thread-1"], ["thread-2"]]);
    expect(consoleError.mock.calls.flat().join(" ")).not.toMatch(/same key/);
  });
});
