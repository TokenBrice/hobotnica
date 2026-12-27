import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import {
  makeClaudeProvider,
  makeLocalTurnItems,
  makeProject,
  makeProjection,
  makeThreadShell,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import * as dispatch from "../state/useThreadDispatch.ts";
import { ChatPane } from "./ChatPane.tsx";
import { PaneSwitcher, ReplacePaneDialog } from "./PaneSwitcher.tsx";

describe("ChatPane and PaneSwitcher destination identity", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), { hidePortraits: true });

  afterEach(async () => {
    await act(async () => {
      await setLanguage("en");
    });
  });

  function seedThreePanes(focus = false) {
    const entries = [
      { id: "t1", proj: "Hobotnica", branch: "feat/orbit" },
      { id: "t2", proj: "Fire-Sharker", branch: "fix/aliases" },
      { id: "t3", proj: "Pharosville", branch: "test/replay" },
    ];
    const projectsById = Object.fromEntries(
      entries.map((e) => [
        e.id,
        makeProject({ id: e.id, title: e.proj, workspaceRoot: "/" + e.id }),
      ]),
    );
    const threadsById = Object.fromEntries(
      entries.map((e) => [
        e.id,
        makeThreadShell(e.id, { projectId: e.id, title: "Review", branch: e.branch }),
      ]),
    );
    const session = (id: string) => ({
      ...createInitialActiveThreadState(),
      threadId: id,
      synchronized: true,
      projection: makeProjection(id, {}, threadsById[id]),
    });
    useCockpitStore.setState({
      providers: [makeClaudeProvider()],
      shell: { ...createInitialShellState(), synchronized: true, projectsById, threadsById },
      activeThreadId: "t2",
      activeThread: session("t2"),
      rootThreadsById: { t1: session("t1"), t3: session("t3") },
      workspace: {
        order: ["t1", "t2", "t3"],
        recent: ["t2", "t1", "t3"],
        count: 3,
        focus,
        replacement: { threadId: "t3" },
      },
    });
  }

  it("ignores tool activity and sibling updates until the quote destination changes", async () => {
    seedThreePanes();
    const renders = vi.spyOn(dispatch, "useThreadDispatch");
    try {
      await act(async () => {
        root.render(
          <ChatPane
            active={true}
            activeRef={createRef<HTMLTextAreaElement>()}
            focusComposer={vi.fn()}
            modelPickerOpenNonce={0}
            threadId="t2"
            header={{}}
            errorBanner={null}
            fleetVisible={false}
            pendingComposerFocusRef={createRef<string>()}
            onOpenImage={vi.fn()}
          />,
        );
      });
      expect(renders).toHaveBeenCalled();
      renders.mockClear();
      const { shell, activeThread } = useCockpitStore.getState();
      const projection = activeThread.projection!;
      const sibling = shell.threadsById.t1!;
      const tool = {
        type: "command_execution",
        id: "tool",
        threadId: "t2",
        runId: "run",
        nodeId: null,
        input: "git status",
        title: "Checking changes",
        status: "running",
        ordinal: 1,
        startedAt: projection.updatedAt,
        updatedAt: projection.updatedAt,
        completedAt: null,
        providerTurnId: null,
        providerThreadId: null,
        nativeItemRef: null,
        parentItemId: null,
      } as const;
      act(() =>
        useCockpitStore.setState({
          activeThread: {
            ...activeThread,
            projection: {
              ...projection,
              thread: { ...projection.thread, updatedAt: "2026-12-01T10:00:00Z" },
              turnItems: [tool],
              visibleTurnItems: makeLocalTurnItems([tool]),
            },
          },
          shell: {
            ...shell,
            threadsById: {
              ...shell.threadsById,
              t1: { ...sibling, itemCount: 12 },
              other: makeThreadShell("other"),
            },
          },
        }),
      );
      expect(renders).not.toHaveBeenCalled();
      act(() =>
        useCockpitStore.setState({
          shell: {
            ...shell,
            threadsById: { ...shell.threadsById, t1: { ...sibling, branch: "fix/aliases" } },
          },
        }),
      );
      expect(renders).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".night-recipient")?.textContent).toContain("Review");
    } finally {
      renders.mockRestore();
    }
  });

  it("propagates slot number, cuts, project, title and branch through header, recipient and picker, and updates on reorder", async () => {
    seedThreePanes(false);
    await act(async () => {
      root.render(
        <ChatPane
          active={true}
          activeRef={createRef<HTMLTextAreaElement>()}
          focusComposer={vi.fn()}
          modelPickerOpenNonce={0}
          threadId="t2"
          header={{}}
          errorBanner={null}
          fleetVisible={false}
          pendingComposerFocusRef={createRef<string>()}
          onOpenImage={vi.fn()}
        />,
      );
    });

    const recipient = () => container.querySelector<HTMLElement>(".night-recipient")!;
    expect(recipient().textContent).toBe("02 / fix/aliases");
    expect(container.querySelector<HTMLElement>(".night-identity")?.dataset.paneNumber).toBe("2");

    // Opening the model picker inside ChatPane inherits slot 02, 2 cuts, and destination identity.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-trigger="true"]')!.click();
      await vi.dynamicImportSettled();
    });
    const picker = () => container.querySelector<HTMLElement>("[data-model-picker-popover]")!;
    expect(picker().dataset.paneNumber).toBe("2");
    expect(picker().querySelector("[data-model-picker-destination]")?.textContent).toContain(
      "02Fire-Sharker/Reviewfix/aliases",
    );

    // Reordering moves Fire-Sharker to slot 01: slot number & cuts update, actual project/branch stay.
    act(() => {
      useCockpitStore.setState((state) => ({
        workspace: { ...state.workspace, order: ["t2", "t3"] },
      }));
    });
    expect(recipient().textContent).toBe("01 / fix/aliases");
    expect(container.querySelector<HTMLElement>(".night-identity")?.dataset.paneNumber).toBe("1");
    expect(picker().dataset.paneNumber).toBe("1");
    expect(
      Array.from(picker().querySelectorAll<HTMLElement>("[data-pane-cuts] > span"), (cut) =>
        cut.hasAttribute("data-lit"),
      ),
    ).toEqual([true, false, false]);

    // Switching to Serbian Cyrillic keeps the compact split micro-notch verbatim.
    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    expect(recipient().textContent).toBe("01 / fix/aliases");
  });

  it("softly shows Focus destination in fused header and composer for both split and single chats", async () => {
    seedThreePanes(true);
    const topbarSlot = document.createElement("div");
    container.appendChild(topbarSlot);

    await act(async () => {
      root.render(
        <ChatPane
          active={true}
          activeRef={createRef<HTMLTextAreaElement>()}
          focusComposer={vi.fn()}
          modelPickerOpenNonce={0}
          threadId="t2"
          header={{ topbarSlot }}
          errorBanner={null}
          fleetVisible={false}
          pendingComposerFocusRef={createRef<string>()}
          onOpenImage={vi.fn()}
        />,
      );
    });

    expect(topbarSlot.querySelector<HTMLElement>('[data-focus-pane-slot="2"]')).not.toBeNull();
    expect(container.querySelector(".night-recipient")?.textContent).toBe(
      "To 02 / Fire-Sharker / Review · fix/aliases",
    );

    // Single-chat Focus drops the split slot number while softly keeping project/title/branch.
    act(() => {
      useCockpitStore.setState((state) => ({
        workspace: { ...state.workspace, order: ["t2"], count: 1, focus: true },
      }));
    });
    expect(topbarSlot.querySelector("[data-focus-pane-slot]")).toBeNull();
    expect(container.querySelector(".night-recipient")?.textContent).toBe(
      "To Fire-Sharker / Review · fix/aliases",
    );
    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    expect(container.querySelector(".night-recipient")?.textContent).toBe(
      "За Fire-Sharker / Review · fix/aliases",
    );
  });

  it("carries data-pane-number and 1-3 strong cuts onto PaneSwitcher tabs and ReplacePaneDialog", () => {
    seedThreePanes(false);
    const workspace = useCockpitStore.getState().workspace;
    act(() => {
      root.render(
        <>
          <PaneSwitcher
            workspace={workspace}
            activeId="t2"
            visible={["t1", "t2"]}
            onCount={vi.fn()}
            onFocus={vi.fn()}
          />
          <ReplacePaneDialog workspace={workspace} />
        </>,
      );
    });

    const tabs = Array.from(container.querySelectorAll<HTMLElement>(".syn-pane-tab"));
    expect(tabs.map((tab) => tab.dataset.paneNumber)).toEqual(["1", "2", "3"]);
    expect(tabs.map((tab) => tab.dataset.paneActive)).toEqual(["false", "true", "false"]);
    expect(
      tabs.map((tab) =>
        Array.from(tab.querySelectorAll<HTMLElement>("[data-pane-cuts] > span"), (cut) =>
          cut.hasAttribute("data-lit"),
        ),
      ),
    ).toEqual([
      [true, false, false],
      [true, true, false],
      [true, true, true],
    ]);

    const options = Array.from(container.querySelectorAll<HTMLElement>(".night-replace-option"));
    expect(options.map((opt) => opt.dataset.paneNumber)).toEqual(["1", "2", "3"]);
    expect(options.map((opt) => opt.querySelector(".night-replace-slot b")?.textContent)).toEqual([
      "01",
      "02",
      "03",
    ]);
  });
});
