import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createCockpitStore } from "../state/cockpitStore.ts";
import {
  PERSISTENCE_KEYS,
  readPersistedDrafts,
  type StorageLike,
} from "../state/localPersistence.ts";
import { PanelErrorBoundary, PanelErrorReloadContext } from "./PanelErrorBoundary.tsx";

function makeMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (index) => [...data.keys()][index] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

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

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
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
    expect(storage.getItem(PERSISTENCE_KEYS.boardNotes)).toBeNull();

    reloadPage.mockImplementation(() => {
      expect(Object.values(readPersistedDrafts(storage))[0]?.text).toBe("keep draft");
      expect(storage.getItem(PERSISTENCE_KEYS.boardNotes)).toContain("keep board note");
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
