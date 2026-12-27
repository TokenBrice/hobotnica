import { act, createRef, useEffect } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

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
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  function makeColumn() {
    const composer = {
      providers: [],
      modelSelection: null,
      interactionMode: "default" as const,
      hasActiveRun: false,
      textareaRef: createRef<HTMLTextAreaElement>(),
      onChangeModelSelection: vi.fn(),
      onSubmitMessage: vi.fn().mockResolvedValue(undefined),
    };
    return (threadId: string, showBanner = false, hasNeedsYou = false) => (
      <StreamColumn
        threadId={threadId}
        header={{}}
        errorBanner={showBanner ? <p>Connection status</p> : null}
        hasNeedsYou={hasNeedsYou}
        fleetVisible={false}
        pendingComposerFocusRef={createRef<string>()}
        composer={composer}
        onOpenImage={vi.fn()}
      />
    );
  }

  it("keeps Timeline mounted across rerenders and remounts Composer on thread changes", async () => {
    timelineMounted.mockClear();
    composerMounted.mockClear();
    const consoleError = vi.spyOn(console, "error");
    const column = makeColumn();
    const render = (threadId: string, showBanner = false) =>
      act(async () => root.render(column(threadId, showBanner)));
    await render("thread-1");
    await render("thread-1", true);
    await render("thread-1");
    expect(timelineMounted.mock.calls).toEqual([["thread-1"]]);
    expect(composerMounted.mock.calls).toEqual([["thread-1"]]);
    await render("thread-2");
    expect(composerMounted.mock.calls).toEqual([["thread-1"], ["thread-2"]]);
    expect(consoleError.mock.calls.flat().join(" ")).not.toMatch(/same key/);
  });

  it("reveals the tray for the current thread as soon as its import resolves and reopens it synchronously", async () => {
    vi.useFakeTimers();
    const trayReady = Promise.withResolvers<void>();
    vi.doMock("./NeedsYouTray.tsx", async () => {
      await trayReady.promise;
      return {
        NeedsYouTray: ({ threadId }: { threadId: string }) => <span>Review {threadId}</span>,
      };
    });

    onTestFinished(() => {
      trayReady.resolve();
      vi.doUnmock("./NeedsYouTray.tsx");
    });
    const column = makeColumn();
    act(() => root.render(column("thread-1", false, true)));
    act(() => root.render(column("thread-2", false, true)));
    expect(container.textContent).toBe("");

    await act(async () => {
      trayReady.resolve();
      await import("./NeedsYouTray.tsx");
    });
    expect(container.textContent).toBe("Review thread-2");

    act(() => root.render(column("thread-2")));
    expect(container.textContent).toBe("");
    act(() => root.render(column("thread-2", false, true)));
    expect(container.textContent).toBe("Review thread-2");
  });
});
