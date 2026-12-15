import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { createInitialShellState } from "./state/shellReducer.ts";
import { makeAutoShell, makeProject, useCockpitTestRoot } from "./testUtils/cockpitFixtures.ts";

describe("App overlays, composer focus, and lazy panel errors", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  it("isolates a rejected NewThreadDraft lazy import inside App's PanelErrorBoundary while keeping NavRail mounted, and Retry re-invokes the loader and recovers", async () => {
    vi.resetModules();
    await import("./components/NavRail.tsx");
    let loadAttempts = 0;
    vi.doMock("./components/NewThreadDraft.tsx", () => ({
      get NewThreadDraft() {
        loadAttempts += 1;
        if (loadAttempts === 1) {
          throw new Error("NewThreadDraft chunk download failed");
        }
        return function RecoveredNewThreadDraft() {
          return <div data-recovered-draft="true">New Thread Draft Recovered</div>;
        };
      },
    }));

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const [
        { App: IsolatedApp },
        { useCockpitStore: isolatedStore },
        { createInitialShellState: makeShell },
      ] = await Promise.all([
        import("./App.tsx"),
        import("./state/cockpitStore.ts"),
        import("./state/shellReducer.ts"),
      ]);

      const initialize = vi.fn().mockResolvedValue({ authenticated: true });
      isolatedStore.setState({
        authStatus: "authenticated",
        connectionState: "connected",
        initialize,
        activeThreadId: null,
        shell: {
          ...makeShell(),
          synchronized: true,
          projectsById: { "proj-1": makeProject() },
        },
      });

      await act(async () => {
        root.render(<IsolatedApp />);
        await vi.dynamicImportSettled();
      });

      expect(loadAttempts).toBe(1);
      const alert = container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain("Panel failed to load");
      expect(alert?.textContent).toContain("New Thread");
      expect(alert?.textContent).toContain("NewThreadDraft chunk download failed");
      const retryBtn = Array.from(alert!.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Retry",
      );
      expect(retryBtn).toBeDefined();

      // Workspace shell and NavRail remain mounted instead of blanking the React root.
      expect(container.querySelector('[aria-label="Workspace navigation"]')).not.toBeNull();
      expect(container.querySelector('button[aria-label="New thread"]')).not.toBeNull();

      // Clicking Retry re-invokes the dynamic loader a 2nd time and renders NewThreadDraft cleanly.
      await act(async () => {
        retryBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(loadAttempts).toBe(2);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('[data-recovered-draft="true"]')?.textContent).toBe(
        "New Thread Draft Recovered",
      );
    } finally {
      consoleErrorSpy.mockRestore();
      vi.doUnmock("./components/NewThreadDraft.tsx");
      vi.resetModules();
    }
  });

  it("focuses the composer when the stream loads after Alt+2", async () => {
    vi.resetModules();
    const streamReady = Promise.withResolvers<void>();
    vi.doMock("./components/StreamColumn.tsx", async (importOriginal) => {
      await streamReady.promise;
      return importOriginal();
    });

    try {
      const [{ App: IsolatedApp }, { useCockpitStore: isolatedStore }] = await Promise.all([
        import("./App.tsx"),
        import("./state/cockpitStore.ts"),
      ]);
      await import("./components/NavRail.tsx");
      const threadId = "thread-cold-stream";
      isolatedStore.setState({
        authStatus: "authenticated",
        connectionState: "connected",
        initialize: vi.fn().mockResolvedValue({ authenticated: true }),
        activeThreadId: threadId,
        shell: {
          ...createInitialShellState(),
          synchronized: true,
          projectsById: { "proj-1": makeProject() },
          threadsById: { [threadId]: makeAutoShell(threadId) },
        },
      });

      await act(async () => root.render(<IsolatedApp />));
      expect(container.querySelector('[aria-label="Workspace navigation"]')).not.toBeNull();
      expect(container.querySelector("main textarea")).toBeNull();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            code: "Digit2",
            key: "2",
            altKey: true,
            cancelable: true,
          }),
        );
        vi.runOnlyPendingTimers();
      });
      vi.useRealTimers();

      await act(async () => {
        streamReady.resolve();
        await vi.dynamicImportSettled();
      });
      const textarea = container.querySelector("main textarea");
      expect(textarea).not.toBeNull();
      expect(document.activeElement).toBe(textarea);
    } finally {
      streamReady.resolve();
      vi.useRealTimers();
      vi.doUnmock("./components/StreamColumn.tsx");
      vi.resetModules();
    }
  });

  it("cancels pending composer focus if Alt+1 moves focus before StreamColumn resolves", async () => {
    vi.resetModules();
    const streamReady = Promise.withResolvers<void>();
    vi.doMock("./components/StreamColumn.tsx", async (importOriginal) => {
      await streamReady.promise;
      return importOriginal();
    });

    try {
      const [{ App: IsolatedApp }, { useCockpitStore: isolatedStore }] = await Promise.all([
        import("./App.tsx"),
        import("./state/cockpitStore.ts"),
      ]);
      await import("./components/NavRail.tsx");
      const threadId = "thread-focus-cancel";
      isolatedStore.setState({
        authStatus: "authenticated",
        connectionState: "connected",
        initialize: vi.fn().mockResolvedValue({ authenticated: true }),
        activeThreadId: threadId,
        shell: {
          ...createInitialShellState(),
          synchronized: true,
          projectsById: { "proj-1": makeProject() },
          threadsById: { [threadId]: makeAutoShell(threadId) },
        },
      });

      await act(async () => root.render(<IsolatedApp />));
      const navSearch = container.querySelector<HTMLInputElement>(
        '[aria-label="Workspace navigation"] input',
      );
      expect(navSearch).not.toBeNull();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            code: "Digit2",
            key: "2",
            altKey: true,
            cancelable: true,
          }),
        );
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            code: "Digit1",
            key: "1",
            altKey: true,
            cancelable: true,
          }),
        );
        vi.runOnlyPendingTimers();
      });
      vi.useRealTimers();

      await act(async () => {
        streamReady.resolve();
        await vi.dynamicImportSettled();
      });
      expect(container.querySelector("main textarea")).not.toBeNull();
      expect(document.activeElement).toBe(navSearch);
    } finally {
      streamReady.resolve();
      vi.useRealTimers();
      vi.doUnmock("./components/StreamColumn.tsx");
      vi.resetModules();
    }
  });
});
