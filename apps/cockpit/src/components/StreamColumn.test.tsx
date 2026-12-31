import { act, createRef, useEffect } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { makeThreadShell, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { StreamColumn } from "./StreamColumn.tsx";
import type { StreamHeaderProps } from "./StreamHeader.tsx";

const { timelineMounted, composerMounted, headerProps } = vi.hoisted(() => ({
  timelineMounted: vi.fn(),
  composerMounted: vi.fn(),
  headerProps: { current: {} as Record<string, unknown> },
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
vi.mock("./StreamHeader.tsx", () => ({
  StreamHeader: (props: Record<string, unknown>) => {
    headerProps.current = props;
    return null;
  },
}));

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

  it("loads the missions strip only for a Chief of Staff and shares its state with the header", async () => {
    const stripLoaded = vi.fn();
    vi.doMock("./ChiefOfStaffMissionsStrip.tsx", () => {
      stripLoaded();
      return {
        ChiefOfStaffMissionsStrip: (props: {
          readonly threadId: string;
          readonly scope: string;
          readonly expanded: boolean;
        }) => (
          <span>{`${props.threadId} ${props.scope} ${props.expanded ? "open" : "closed"}`}</span>
        ),
      };
    });
    onTestFinished(() => vi.doUnmock("./ChiefOfStaffMissionsStrip.tsx"));
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        threadsById: {
          plain: makeThreadShell("plain"),
          "chief-1": makeThreadShell("chief-1", { chiefOfStaffScope: "global" }),
          "chief-2": makeThreadShell("chief-2", { chiefOfStaffScope: "project" }),
        },
      },
    });
    const column = makeColumn();
    const render = (threadId: string) =>
      act(async () => {
        root.render(column(threadId));
        await vi.dynamicImportSettled();
      });
    const header = () => headerProps.current as StreamHeaderProps;

    await render("plain");
    expect(stripLoaded).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");

    await render("chief-1");
    expect(stripLoaded).toHaveBeenCalledOnce();
    expect(container.textContent).toBe("chief-1 global closed");
    expect(header().missionsExpanded).toBe(false);

    act(() => header().onToggleMissions!());
    expect(container.textContent).toBe("chief-1 global open");
    expect(header().missionsExpanded).toBe(true);

    // The open strip belongs to one thread, not to the pane that shows it.
    await render("chief-2");
    expect(container.textContent).toBe("chief-2 project closed");
    await render("chief-1");
    act(() => header().onToggleMissions!());
    expect(container.textContent).toBe("chief-1 global closed");
  });
});
