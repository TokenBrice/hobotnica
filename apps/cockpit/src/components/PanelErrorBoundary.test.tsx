import { act, StrictMode, Suspense, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { installChunkReloadGuard } from "../state/chunkReloadGuard.ts";
import { createCockpitStore } from "../state/cockpitStore.ts";
import {
  PERSISTENCE_KEYS,
  readPersistedBoardOperatorNotes,
  readPersistedDrafts,
} from "../state/localPersistence.ts";
import { mountLazy, PanelErrorBoundary, PanelErrorReloadContext } from "./PanelErrorBoundary.tsx";
import { makeMemoryStorage, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

function ThrowingChild({ message }: { readonly message: string }): ReactNode {
  throw new Error(message);
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent?.trim() === text,
  );
}

describe("PanelErrorBoundary Reload app routing", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("invokes an explicit onReloadApp prop instead of calling window.location.reload directly", () => {
    const onReloadApp = vi.fn();
    act(() => {
      root.render(
        <PanelErrorBoundary panelName="Settings" onReloadApp={onReloadApp}>
          <ThrowingChild message="Boom" />
        </PanelErrorBoundary>,
      );
    });

    const reloadButton = findButton(container, "Reload app");
    expect(reloadButton).toBeDefined();
    act(() => {
      reloadButton!.click();
    });
    expect(onReloadApp).toHaveBeenCalledTimes(1);
  });

  it("routes Reload app through PanelErrorReloadContext -> reloadUi, flushing drafts and board notes before reloading", () => {
    vi.useFakeTimers();
    const storage = makeMemoryStorage();
    const reloadPage = vi.fn();
    const store = createCockpitStore({ storage, reloadPage });
    store.getState().updateThreadDraft("thread-1", (draft) => ({ ...draft, text: "keep draft" }));
    store.getState().setBoardOperatorNote("thread-1::att-1", "keep board note");

    expect(readPersistedDrafts(storage)).toEqual({});
    expect(readPersistedBoardOperatorNotes(storage)).toEqual({});
    expect(storage.getItem(PERSISTENCE_KEYS.boardNotes)).toBeNull();

    reloadPage.mockImplementation(() => {
      expect(Object.values(readPersistedDrafts(storage))[0]?.text).toBe("keep draft");
      expect(readPersistedBoardOperatorNotes(storage)["thread-1::att-1"]?.note).toBe(
        "keep board note",
      );
      expect(storage.getItem(PERSISTENCE_KEYS.boardNotes)).toBeNull();
    });

    act(() => {
      root.render(
        <PanelErrorReloadContext.Provider value={() => store.getState().reloadUi()}>
          <PanelErrorBoundary panelName="Stream">
            <ThrowingChild message="Failed to fetch dynamically imported module" />
          </PanelErrorBoundary>
        </PanelErrorReloadContext.Provider>,
      );
    });

    const reloadButton = findButton(container, "Reload app");
    expect(reloadButton).toBeDefined();
    act(() => {
      reloadButton!.click();
    });
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });
});

describe("mountLazy", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));

  it("renders a preloaded module on the first render without showing the fallback", async () => {
    const fallback = vi.fn(() => <span>Loading</span>);
    const loader = vi.fn(async () => ({
      default: ({ title }: { title: string }) => <span>{title}</span>,
    }));
    const Panel = mountLazy(loader, fallback);
    expect(loader).not.toHaveBeenCalled();
    await Panel.preload();
    act(() => root.render(<Panel title="Ready" />));
    expect(container.textContent).toBe("Ready");
    expect(fallback).not.toHaveBeenCalled();
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("shares a pending import and reveals it without suspending or advancing timers", async () => {
    vi.useFakeTimers();
    const chunk = Promise.withResolvers<{ default: () => ReactNode }>();
    const loader = vi.fn(() => chunk.promise);
    const Panel = mountLazy(loader, <span>Loading</span>);
    act(() =>
      root.render(
        <StrictMode>
          <Suspense fallback="Suspended">
            <Panel />
            <Panel />
          </Suspense>
        </StrictMode>,
      ),
    );
    expect(container.textContent).toBe("LoadingLoading");
    expect(loader).toHaveBeenCalledTimes(1);
    await act(async () => {
      chunk.resolve({ default: () => <span>Ready</span> });
      await chunk.promise;
    });
    expect(container.textContent).toBe("ReadyReady");
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("leaves a failed preload retryable on the first mount", async () => {
    const loader = vi
      .fn(async () => ({ default: () => <span>Ready</span> }))
      .mockRejectedValueOnce(new Error("Offline"));
    const Panel = mountLazy(loader);
    await Panel.preload();
    await act(async () => root.render(<Panel />));
    expect(container.textContent).toBe("Ready");
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("lets Vite notify the reload guard and retries a rejected import through the boundary", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const target = new EventTarget();
    const flushUnsavedWork = vi.fn();
    const onReloadRequired = vi.fn();
    installChunkReloadGuard({
      target,
      storage: makeMemoryStorage(),
      now: () => 1_000,
      flushUnsavedWork,
      onReloadRequired,
    });
    const loader = vi
      .fn(async () => ({ default: () => <span>Recovered</span> }))
      .mockImplementationOnce(async () => {
        // Vite emits this event before rejecting a dynamic import.
        target.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
        throw new Error("Failed to fetch dynamically imported module");
      });
    const Panel = mountLazy(loader);
    await act(async () =>
      root.render(
        <PanelErrorBoundary panelName="Stream">
          <Panel />
        </PanelErrorBoundary>,
      ),
    );
    expect(flushUnsavedWork).toHaveBeenCalledTimes(1);
    expect(onReloadRequired).toHaveBeenCalledWith({ reloadedRecently: false });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Hobotnica was updated",
    );
    expect(container.querySelector("button")?.textContent).toBe("Reload app");
    expect(loader).toHaveBeenCalledTimes(1);

    await act(async () => findButton(container, "Retry")!.click());
    expect(loader).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe("Recovered");
  });
});
