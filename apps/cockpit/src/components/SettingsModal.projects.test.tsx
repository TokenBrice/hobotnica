import type { WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { useCockpitStore, type SettingsModalTab } from "../state/cockpitStore.ts";
import { createInitialServerConfigState } from "../state/serverConfigReducer.ts";
import { flushMicrotasks, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { RemoveProjectConfirm } from "./RemoveProjectConfirm.tsx";
import { SettingsModal } from "./SettingsModal.tsx";
import {
  FORCE_REMOVE_WARNING,
  T0,
  findButtonByText,
  makeServerConfigState,
  makeSettings,
  openSection,
  primarySettingsTabs,
  setInputValue,
} from "../testUtils/settingsTestHelpers.ts";

describe("SettingsModal projects", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  afterEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  it("renders Stream width selector (Comfortable/Wide/Full) and registered projects with ProjectFavicon in General tab", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const settings = makeSettings();
    const setStreamWidth = vi.fn();
    useCockpitStore.setState({
      providers: [],
      settings,
      serverConfig: makeServerConfigState(settings, []),
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-1": {
            id: "proj-1",
            title: "hobotnica",
            workspaceRoot: "/home/dev/git/hobotnica",
            defaultModelSelection: null,
            scripts: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
      },
      uiPrefs: {
        ...useCockpitStore.getState().uiPrefs,
        streamWidth: "comfortable",
      },
      setStreamWidth,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    // The Integrations section probes portrait status on mount; settle it inside act.
    await act(async () => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    await flushMicrotasks();

    const widthGroup = container.querySelector('[role="group"][aria-label="Stream width"]');
    expect(widthGroup).not.toBeNull();
    const comfortableBtn = findButtonByText(widthGroup!, "Comfortable")!;
    const wideBtn = findButtonByText(widthGroup!, "Wide")!;
    const fullBtn = findButtonByText(widthGroup!, "Full")!;
    expect(comfortableBtn.getAttribute("aria-pressed")).toBe("true");
    expect(wideBtn.getAttribute("aria-pressed")).toBe("false");
    expect(fullBtn.getAttribute("aria-pressed")).toBe("false");
    expect(comfortableBtn.textContent).toContain("744px");
    expect(wideBtn.textContent).toContain("1152px");
    expect(fullBtn.textContent).toContain("100%");

    act(() => {
      wideBtn.click();
    });
    expect(setStreamWidth).toHaveBeenCalledWith("wide");

    act(() => {
      fullBtn.click();
    });
    expect(setStreamWidth).toHaveBeenCalledWith("full");

    expect(container.querySelector('[data-slot="project-favicon"]')).not.toBeNull();
    expect(container.textContent).toContain("hobotnica");
  });

  it("removes a registered project after confirming that files on disk are kept, escalating to force when the server reports threads", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const settings = makeSettings();
    const project = (id: string, title: string, workspaceRoot: string) => ({
      id,
      title,
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: T0,
      updatedAt: T0,
    });
    const deleteProject = vi
      .fn<(projectId: string, options?: { readonly force?: boolean }) => Promise<void>>()
      .mockRejectedValueOnce(new Error("Project proj-old is not empty."))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Failed to mutate project."));
    useCockpitStore.setState({
      providers: [],
      settings,
      serverConfig: makeServerConfigState(settings, [], {
        scratchWorkspaceRoot: "/home/dev/.hobotnica/scratch/",
      }),
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-old": project("proj-old", "old-repo", "/home/dev/git/old-repo"),
          "proj-busy": project("proj-busy", "busy-repo", "/home/dev/git/busy-repo"),
          "proj-scratch": project("proj-scratch", "Scratch", "/home/dev/.hobotnica/scratch"),
        },
        threadsById: {
          "thread-1": {
            id: "thread-1",
            projectId: "proj-busy",
            deletedAt: null,
          } as unknown as ReturnType<
            typeof useCockpitStore.getState
          >["shell"]["threadsById"][string],
        },
      },
      deleteProject,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    await act(async () => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    await flushMicrotasks();

    const scratchRemove = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Built-in scratch workspace cannot be removed"]',
    );
    expect(scratchRemove?.disabled).toBe(true);

    const removeOld = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove project old-repo"]',
    )!;
    expect(removeOld.disabled).toBe(false);
    act(() => {
      removeOld.click();
    });
    const confirm = () =>
      container.querySelector<HTMLElement>('[role="alertdialog"][aria-label^="Remove project"]');
    expect(confirm()?.getAttribute("aria-label")).toBe("Remove project old-repo");
    expect(confirm()?.textContent).toContain("Your project folder on disk is kept.");
    expect(confirm()?.textContent).toContain("~/git/old-repo");
    expect(confirm()?.textContent).not.toContain("deleted");
    expect(document.activeElement?.textContent).toBe("Cancel");

    await act(async () => {
      findButtonByText(confirm()!, /^Remove project$/)!.click();
      await Promise.resolve();
    });
    expect(deleteProject).toHaveBeenNthCalledWith(1, "proj-old", undefined);
    expect(confirm()?.textContent).toContain(FORCE_REMOVE_WARNING);
    expect(confirm()?.querySelector('[role="alert"]')).toBeNull();

    await act(async () => {
      findButtonByText(confirm()!, "Remove project and threads")!.click();
      await Promise.resolve();
    });
    expect(deleteProject).toHaveBeenNthCalledWith(2, "proj-old", { force: true });
    expect(confirm()).toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Remove project busy-repo"]')!
        .click();
    });
    expect(confirm()?.textContent).toContain(FORCE_REMOVE_WARNING);
    expect(confirm()?.textContent).not.toMatch(/\b1 thread\b/);
    await act(async () => {
      findButtonByText(confirm()!, "Remove project and threads")!.click();
      await Promise.resolve();
    });
    expect(deleteProject).toHaveBeenNthCalledWith(3, "proj-busy", { force: true });
    expect(confirm()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Failed to mutate project.",
    );

    act(() => {
      findButtonByText(confirm()!, "Cancel")!.click();
    });
    expect(confirm()).toBeNull();
    expect(deleteProject).toHaveBeenCalledTimes(3);
  });

  it("scopes project removal: Escape cancels only the confirmation, focus returns to the row, and an in-flight removal keeps its own outcome", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const settings = makeSettings();
    const project = (id: string, title: string) => ({
      id,
      title,
      workspaceRoot: `/home/dev/git/${title}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: T0,
      updatedAt: T0,
    });
    let rejectAlpha: (error: Error) => void = () => undefined;
    const deleteProject = vi
      .fn<(projectId: string, options?: { readonly force?: boolean }) => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectAlpha = reject;
          }),
      );
    const onClose = vi.fn();
    useCockpitStore.setState({
      providers: [],
      settings,
      serverConfig: makeServerConfigState(settings, [], {
        scratchWorkspaceRoot: "/home/dev/.hobotnica/scratch",
      }),
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-alpha": project("proj-alpha", "alpha"),
          "proj-beta": project("proj-beta", "beta"),
        },
        threadsById: {},
        archivedThreadsById: {},
        olderSettled: {
          before: T0,
          asOfSequence: 1,
          counts: [{ projectId: "proj-alpha", count: 2 }],
        },
      },
      settingsProjectRemoval: null,
      deleteProject,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    await act(async () => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={onClose} />);
    });
    await flushMicrotasks();
    const removeButton = (title: string) =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="Remove project ${title}"]`)!;
    const confirm = () =>
      container.querySelector<HTMLElement>('[role="alertdialog"][aria-label^="Remove project"]');
    const pressEscape = () => {
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
    };

    act(() => {
      removeButton("beta").focus();
      removeButton("beta").click();
    });
    expect(document.activeElement?.textContent).toBe("Cancel");
    pressEscape();
    expect(confirm()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(removeButton("beta"));

    // Older settled threads the shell has not loaded still need force, known before any request.
    act(() => {
      removeButton("alpha").click();
    });
    expect(confirm()?.textContent).toContain(FORCE_REMOVE_WARNING);
    await act(async () => {
      findButtonByText(confirm()!, "Remove project and threads")!.click();
      await Promise.resolve();
    });
    expect(deleteProject).toHaveBeenCalledWith("proj-alpha", { force: true });
    expect(removeButton("beta").disabled).toBe(true);
    expect(findButtonByText(confirm()!, "Cancel")!.disabled).toBe(true);
    pressEscape();
    expect(confirm()?.getAttribute("aria-label")).toBe("Remove project alpha");
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      rejectAlpha(
        new Error("Project cannot be removed while its repository clone is still in progress."),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(confirm()?.getAttribute("aria-label")).toBe("Remove project alpha");
    expect(confirm()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Project cannot be removed while its repository clone is still in progress.",
    );
    expect(removeButton("beta").disabled).toBe(false);
    pressEscape();
    expect(confirm()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    pressEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps project removal off until server settings say which project is built in", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    useCockpitStore.setState({
      providers: [],
      settings: makeSettings(),
      serverConfig: createInitialServerConfigState(),
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-scratch": {
            id: "proj-scratch",
            title: "Scratch",
            workspaceRoot: "/home/dev/.hobotnica/scratch",
            defaultModelSelection: null,
            scripts: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
      },
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    await act(async () => {
      root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    await flushMicrotasks();

    const loading = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Projects can be removed once server settings load"]',
    );
    expect(loading?.disabled).toBe(true);
  });

  it("locks primary tab switching while project removal is pending and honors controlled pending on remount", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const settings = makeSettings();
    const deleteDeferred = Promise.withResolvers<void>();
    const deleteProject = vi
      .fn<(projectId: string, options?: { readonly force?: boolean }) => Promise<void>>()
      .mockReturnValueOnce(deleteDeferred.promise)
      .mockResolvedValueOnce(undefined);
    useCockpitStore.setState({
      providers: [],
      settings,
      serverConfig: makeServerConfigState(settings, [], {
        scratchWorkspaceRoot: "/home/dev/.hobotnica/scratch",
      }),
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-busy": {
            id: "proj-busy",
            title: "busy-repo",
            workspaceRoot: "/home/dev/git/busy-repo",
            defaultModelSelection: null,
            scripts: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
        threadsById: {
          "thread-1": {
            id: "thread-1",
            projectId: "proj-busy",
            deletedAt: null,
          } as unknown as ReturnType<
            typeof useCockpitStore.getState
          >["shell"]["threadsById"][string],
        },
      },
      settingsProjectRemoval: null,
      deleteProject,
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    function Harness() {
      const [tab, setTab] = useState<SettingsModalTab>("general");
      return <SettingsModal open tab={tab} onTabChange={setTab} onClose={vi.fn()} />;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await flushMicrotasks();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Remove project busy-repo"]')!
        .click();
    });
    const confirm = () =>
      container.querySelector<HTMLElement>('[role="alertdialog"][aria-label^="Remove project"]');
    act(() => {
      findButtonByText(confirm()!, "Remove project and threads")!.click();
    });
    expect(deleteProject).toHaveBeenCalledTimes(1);
    expect(deleteProject).toHaveBeenCalledWith("proj-busy", { force: true });
    expect(confirm()?.getAttribute("aria-busy")).toBe("true");

    const tabs = primarySettingsTabs(container);
    const generalTab = container.querySelector<HTMLButtonElement>("#settings-tab-general")!;
    const keybindingsTab = container.querySelector<HTMLButtonElement>("#settings-tab-keybindings")!;
    expect(generalTab.disabled).toBe(false);
    for (const tab of tabs) {
      if (tab !== generalTab) expect(tab.disabled).toBe(true);
    }

    // Attempt both click and keyboard tab navigation while deletion is in flight.
    act(() => {
      keybindingsTab.click();
      generalTab.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[role="tabpanel"]')?.id).toBe("settings-tabpanel-general");
    expect(confirm()?.getAttribute("aria-busy")).toBe("true");
    expect(deleteProject).toHaveBeenCalledTimes(1);

    // Rejection surfaces the error, re-enables tabs, and allows retrying.
    await act(async () => {
      deleteDeferred.reject(new Error("Removal failed transiently"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(confirm()?.getAttribute("aria-busy")).toBe("false");
    expect(confirm()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Removal failed transiently",
    );
    expect(keybindingsTab.disabled).toBe(false);

    await act(async () => {
      findButtonByText(confirm()!, "Remove project and threads")!.click();
      await Promise.resolve();
    });
    expect(deleteProject).toHaveBeenCalledTimes(2);
    expect(confirm()).toBeNull();

    // Defense-in-depth: a freshly mounted confirmation receiving controlled pending stays locked.
    act(() => {
      root.render(
        <RemoveProjectConfirm
          project={{
            id: "proj-busy",
            title: "busy-repo",
            workspaceRoot: "/home/dev/git/busy-repo",
          }}
          pending
          onCancel={vi.fn()}
        />,
      );
    });
    const standalone = container.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(standalone.getAttribute("aria-busy")).toBe("true");
    const submitBtn = findButtonByText(standalone, "Removing...")!;
    expect(submitBtn.disabled).toBe(true);
    act(() => {
      submitBtn.click();
    });
    expect(deleteProject).toHaveBeenCalledTimes(2);
  });

  it("keeps Settings discard prompt and project removal confirmation mutually exclusive", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const settings = makeSettings({ addProjectBaseDirectory: "/home/dev/git" });
    useCockpitStore.setState({
      providers: [],
      settings,
      settingsModalOpen: true,
      settingsModalTab: "general",
      settingsDirty: false,
      settingsDiscardPrompt: null,
      settingsProjectRemoval: null,
      serverConfig: makeServerConfigState(settings, [], {
        scratchWorkspaceRoot: "/home/dev/.hobotnica/scratch",
      }),
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-1": {
            id: "proj-1",
            title: "alpha",
            workspaceRoot: "/home/dev/git/alpha",
            defaultModelSelection: null,
            scripts: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
      },
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    function ConnectedHarness() {
      const open = useCockpitStore((state) => state.settingsModalOpen);
      const tab = useCockpitStore((state) => state.settingsModalTab);
      const setTab = useCockpitStore((state) => state.setSettingsModalTab);
      const close = useCockpitStore((state) => state.closeSettingsModal);
      return <SettingsModal open={open} tab={tab} onTabChange={setTab} onClose={close} />;
    }

    await act(async () => {
      root.render(<ConnectedHarness />);
    });
    await flushMicrotasks();

    openSection(container, "Projects");
    const baseInput = container.querySelector<HTMLInputElement>("#settings-project-base-dir")!;
    const removeBtn = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Remove project alpha"]')!;

    // Dirty + arm removal -> Escape dismisses only removal while keeping settingsDirty true.
    act(() => {
      setInputValue(baseInput, "/modified");
    });
    expect(useCockpitStore.getState().settingsDirty).toBe(true);
    act(() => {
      removeBtn().click();
    });
    expect(useCockpitStore.getState().settingsProjectRemoval).toEqual({
      projectId: "proj-1",
      pending: false,
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().settingsProjectRemoval).toBeNull();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(useCockpitStore.getState().settingsDirty).toBe(true);

    // Arm removal then switch tab -> clears non-pending removal and opens discard prompt alone.
    act(() => {
      removeBtn().click();
    });
    act(() => {
      container.querySelector<HTMLButtonElement>("#settings-tab-keybindings")!.click();
    });
    expect(useCockpitStore.getState().settingsProjectRemoval).toBeNull();
    expect(useCockpitStore.getState().settingsDiscardPrompt).toBe("keybindings");
    expect(removeBtn().disabled).toBe(true);
    act(() => {
      findButtonByText(container, "Keep editing")!.click();
    });

    // Click Close -> discard banner disables Remove; even if a non-pending removal exists in store,
    // clicking Discard clears it and closes the modal instead of leaving dirty edits marked clean.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Close settings"]')!.click();
    });
    expect(useCockpitStore.getState().settingsDiscardPrompt).toBe("close");
    expect(removeBtn().disabled).toBe(true);
    act(() => {
      useCockpitStore.getState().setSettingsProjectRemoval({ projectId: "proj-1", pending: false });
    });
    act(() => {
      findButtonByText(container, "Discard")!.click();
    });
    expect(useCockpitStore.getState().settingsProjectRemoval).toBeNull();
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
    expect(useCockpitStore.getState().settingsDirty).toBe(false);
  });

  it("does not schedule a post-unmount Saved timer when ProjectsSection updateSettings resolves late", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const settings = makeSettings({ addProjectBaseDirectory: "/home/dev/git" });
      const pendingSave = Promise.withResolvers<WireServerSettings>();
      const updateSettings = vi.fn().mockReturnValue(pendingSave.promise);
      useCockpitStore.setState({
        providers: [],
        settings,
        serverConfig: makeServerConfigState(settings, []),
        updateSettings,
        subscribeProviderAuth: vi.fn(),
        unsubscribeProviderAuth: vi.fn(),
      });

      act(() => {
        root.render(<SettingsModal open tab="general" onTabChange={vi.fn()} onClose={vi.fn()} />);
      });
      openSection(container, "Projects");
      const baseInput = container.querySelector<HTMLInputElement>("#settings-project-base-dir")!;
      act(() => {
        setInputValue(baseInput, "/home/dev/updated");
      });
      act(() => {
        baseInput.form!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      });
      expect(updateSettings).toHaveBeenCalledTimes(1);

      act(() => {
        root.unmount();
      });
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      await act(async () => {
        pendingSave.resolve(settings);
        await Promise.resolve();
      });
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
