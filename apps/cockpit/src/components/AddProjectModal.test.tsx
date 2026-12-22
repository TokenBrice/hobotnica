import type {
  WireFilesystemBrowseResult,
  WireProject,
  WireProjectCloneSnapshot,
  WireServerConfig,
  WireSourceControlLookupRepositoryResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { AddProjectModal } from "./AddProjectModal.tsx";
import { ProjectSwitcher } from "./ProjectSwitcher.tsx";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

const T0 = "2026-11-27T12:00:00.000Z";

function makeProject(
  overrides: Partial<WireProject> & {
    readonly id: string;
    readonly title: string;
    readonly workspaceRoot: string;
  },
): WireProject {
  return {
    defaultModelSelection: null,
    scripts: [],
    createdAt: T0,
    updatedAt: T0,
    deletedAt: null,
    ...overrides,
  };
}

function makeServerConfig(overrides?: Partial<WireServerConfig>): WireServerConfig {
  return {
    environment: {
      environmentId: "env-local",
      label: "Local",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      capabilities: {},
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "hobotnica_session_13873",
    },
    cwd: "/home/dev/workspace",
    settingsPath: "/home/dev/.local/share/hobotnica/userdata/settings.json",
    providers: [],
    availableEditors: ["vscode", "file-manager"],
    observability: {
      logsDirectoryPath: "/tmp/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings:
      useCockpitStore.getState().settings ??
      ({
        addProjectBaseDirectory: "/home/dev/projects",
      } as WireServerConfig["settings"]),
    newProjectsRoot: "/home/dev/projects",
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ProjectSwitcher", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("filters projects, disambiguates duplicate folder names by shortened path, triggers onAddProject, and restores focus on Escape", () => {
    const projects: ReadonlyArray<WireProject> = [
      makeProject({ id: "p1", title: "app", workspaceRoot: "/home/dev/work/app" }),
      makeProject({ id: "p2", title: "app", workspaceRoot: "/home/dev/personal/app" }),
      makeProject({ id: "p3", title: "hobotnica", workspaceRoot: "/home/dev/git/hobotnica" }),
    ];
    const onSelectProject = vi.fn();
    const onAddProject = vi.fn();

    act(() => {
      root.render(
        <ProjectSwitcher
          projects={projects}
          selectedProjectId={null}
          onSelectProject={onSelectProject}
          onAddProject={onAddProject}
          mode="filter"
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("button")!;
    expect(trigger.textContent).toContain("All projects");

    act(() => {
      trigger.click();
    });

    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain("All projects");
    expect(dialog.textContent).toContain("~/work/app");
    expect(dialog.textContent).toContain("~/personal/app");
    expect(dialog.textContent).not.toContain("Ensure Scratch");

    const searchInput = dialog.querySelector<HTMLInputElement>(
      'input[placeholder="Search projects..."]',
    )!;
    expect(document.activeElement).toBe(searchInput);

    // Filter by path segment to disambiguate duplicate "app" folders.
    act(() => {
      setInputValue(searchInput, "personal");
    });
    expect(dialog.textContent).toContain("~/personal/app");
    expect(dialog.textContent).not.toContain("~/work/app");

    // Pressing Enter selects the matching project directly.
    act(() => {
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onSelectProject).toHaveBeenCalledWith("p2");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Reopen and click "+ Add project".
    act(() => {
      trigger.click();
    });
    const addBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.includes("Add project"))!;
    act(() => {
      addBtn.click();
    });
    expect(onAddProject).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // Reopen and press Escape to close and restore focus to trigger.
    act(() => {
      trigger.click();
    });
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("renders No project / Scratch workspace in draft mode and never Ensure Scratch", () => {
    const projects: ReadonlyArray<WireProject> = [
      makeProject({ id: "p1", title: "hobotnica", workspaceRoot: "/home/dev/git/hobotnica" }),
      makeProject({
        id: "p-scratch",
        title: "Scratch",
        workspaceRoot: "/home/dev/.local/share/hobotnica/userdata/scratch",
      }),
    ];
    const onSelectProject = vi.fn();

    act(() => {
      root.render(
        <ProjectSwitcher
          projects={projects}
          selectedProjectId="p1"
          onSelectProject={onSelectProject}
          onAddProject={vi.fn()}
          mode="draft"
          scratchProjectId="p-scratch"
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("button")!;
    expect(trigger.textContent).toContain("hobotnica");

    act(() => {
      trigger.click();
    });

    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).not.toContain("All projects");
    expect(dialog.textContent).not.toContain("Ensure Scratch");
    expect(dialog.textContent).toContain("No project");
    expect(dialog.textContent).toContain("Scratch workspace");

    const scratchRow = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.includes("Scratch workspace"))!;
    act(() => {
      scratchRow.click();
    });

    expect(onSelectProject).toHaveBeenCalledWith("p-scratch");
  });

  it("supports inline-hero variant with ProjectFavicon in trigger and dropdown rows", () => {
    const projects: ReadonlyArray<WireProject> = [
      makeProject({ id: "p1", title: "hobotnica", workspaceRoot: "/home/dev/git/hobotnica" }),
      makeProject({ id: "p2", title: "docs", workspaceRoot: "/home/dev/git/docs" }),
    ];

    act(() => {
      root.render(
        <ProjectSwitcher
          projects={projects}
          selectedProjectId="p1"
          onSelectProject={vi.fn()}
          onAddProject={vi.fn()}
          mode="draft"
          variant="inline-hero"
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Project: hobotnica"]',
    )!;
    expect(trigger).not.toBeNull();
    expect(trigger.querySelector('[data-slot="project-favicon"]')).not.toBeNull();

    act(() => {
      trigger.click();
    });
    const favicons = container.querySelectorAll('[data-slot="project-favicon"]');
    expect(favicons.length).toBeGreaterThanOrEqual(3);
  });
});

describe("AddProjectModal", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    const config = makeServerConfig();
    useCockpitStore.setState({
      serverConfig: {
        ...useCockpitStore.getState().serverConfig,
        config,
        settings: config.settings,
      },
      settings: config.settings,
    });
  });

  it("navigates all 4 sources via keyboard & click, supports smart paste/Enter jumps, and restores focus on close", async () => {
    const browseDirectories = vi.fn().mockResolvedValue({
      parentPath: "/home/dev/repo",
      entries: [],
    } satisfies WireFilesystemBrowseResult);
    useCockpitStore.setState({ browseDirectories });

    const opener = document.createElement("button");
    opener.textContent = "Open modal";
    document.body.appendChild(opener);
    opener.focus();
    expect(document.activeElement).toBe(opener);

    const onClose = vi.fn();
    act(() => {
      root.render(<AddProjectModal open onClose={onClose} />);
    });

    const sourcesInput = container.querySelector<HTMLInputElement>(
      'input[placeholder*="Filter sources"]',
    )!;
    expect(document.activeElement).toBe(sourcesInput);
    expect(container.textContent).toContain("New project");
    expect(container.textContent).toContain("Local folder");
    expect(container.textContent).toContain("Git URL");
    expect(container.textContent).toContain("GitHub repository");

    // Keyboard ArrowDown -> Enter enters "Local folder".
    act(() => {
      sourcesInput.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    act(() => {
      sourcesInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flushMicrotasks();
    expect(
      container.querySelector('input[placeholder="Filter folders or paste path..."]'),
    ).not.toBeNull();

    // Go back to sources, type an https URL and press Enter -> jumps to Git URL pre-filled.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Back to sources"]')!.click();
    });
    const backToSourcesInput = container.querySelector<HTMLInputElement>(
      'input[placeholder*="Filter sources"]',
    )!;
    act(() => {
      setInputValue(backToSourcesInput, "https://github.com/acme/demo.git");
    });
    act(() => {
      backToSourcesInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    const gitUrlInput = container.querySelector<HTMLInputElement>("#add-project-git-url")!;
    expect(gitUrlInput.value).toBe("https://github.com/acme/demo.git");
    expect(container.querySelector<HTMLInputElement>("#add-project-git-dest")!.value).toBe(
      "/home/dev/projects/demo",
    );

    // Go back and test owner/repo smart jump -> GitHub view pre-filled.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Back to sources"]')!.click();
    });
    const ghJumpInput = container.querySelector<HTMLInputElement>(
      'input[placeholder*="Filter sources"]',
    )!;
    act(() => {
      setInputValue(ghJumpInput, "acme/widget");
    });
    act(() => {
      ghJumpInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(container.querySelector<HTMLInputElement>("#add-project-github-repo")!.value).toBe(
      "acme/widget",
    );

    // Go back and test path smart jump -> Local folder pre-filled.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Back to sources"]')!.click();
    });
    const pathJumpInput = container.querySelector<HTMLInputElement>(
      'input[placeholder*="Filter sources"]',
    )!;
    act(() => {
      setInputValue(pathJumpInput, "/home/dev/repo");
    });
    act(() => {
      pathJumpInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flushMicrotasks();
    expect(browseDirectories).toHaveBeenCalledWith("/home/dev/repo/", { showHidden: false });

    // Closing modal restores focus to the element that was active on open.
    act(() => {
      root.render(<AddProjectModal open={false} onClose={onClose} />);
    });
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("New project submits createNewProject with custom parentPath and displays non-blocking commitError banner", async () => {
    const createNewProject = vi.fn().mockResolvedValue({
      projectId: "proj-new-1",
      workspaceRoot: "/tmp/custom/my-app",
      commitError: "git user.name is not configured",
    });
    useCockpitStore.setState({ createNewProject });

    const onClose = vi.fn();
    const onProjectCreated = vi.fn();
    act(() => {
      root.render(<AddProjectModal open onClose={onClose} onProjectCreated={onProjectCreated} />);
    });

    const newOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.includes("New project"))!;
    act(() => {
      newOption.click();
    });

    const nameInput = container.querySelector<HTMLInputElement>("#add-project-new-name")!;
    const parentInput = container.querySelector<HTMLInputElement>("#add-project-new-parent")!;
    expect(parentInput.value).toBe("/home/dev/projects");

    act(() => {
      setInputValue(nameInput, "My App!");
      setInputValue(parentInput, "/tmp/custom");
    });
    expect(container.textContent).toContain("/tmp/custom/my-app");

    const submitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Create project",
    )!;
    await act(async () => {
      submitBtn.click();
    });
    await flushMicrotasks();

    expect(createNewProject).toHaveBeenCalledWith({
      name: "My App!",
      parentPath: "/tmp/custom",
    });
    // Non-blocking warning stays open until user clicks Done.
    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).toContain("git user.name is not configured");

    const doneBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Done",
    )!;
    act(() => {
      doneBtn.click();
    });
    expect(onProjectCreated).toHaveBeenCalledWith("proj-new-1");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Local folder hides dotfiles by default, supports .hidden toggle, dot-prefix reveal, stale-response drop, keyboard navigation, Ctrl+Enter add, and Open in Files", async () => {
    const firstSlow = createDeferred<WireFilesystemBrowseResult>();
    const secondFast = createDeferred<WireFilesystemBrowseResult>();
    let callIndex = 0;

    const browseDirectories = vi
      .fn()
      .mockImplementation((partialPath: string, options?: { readonly showHidden?: boolean }) => {
        callIndex += 1;
        if (callIndex === 1) {
          return Promise.resolve({
            parentPath: "/home/dev/projects",
            entries: [
              { name: ".cache", fullPath: "/home/dev/projects/.cache" },
              { name: ".claude", fullPath: "/home/dev/projects/.claude" },
              { name: "alpha", fullPath: "/home/dev/projects/alpha" },
              { name: "beta", fullPath: "/home/dev/projects/beta" },
            ],
            truncated: true,
          } satisfies WireFilesystemBrowseResult);
        }
        if (partialPath === "/home/dev/projects/" && options?.showHidden === true) {
          return Promise.resolve({
            parentPath: "/home/dev/projects",
            entries: [
              { name: ".cache", fullPath: "/home/dev/projects/.cache" },
              { name: ".claude", fullPath: "/home/dev/projects/.claude" },
              { name: "alpha", fullPath: "/home/dev/projects/alpha" },
            ],
          } satisfies WireFilesystemBrowseResult);
        }
        if (partialPath === "/home/dev/projects/zeta") {
          return Promise.resolve({
            parentPath: "/home/dev/projects",
            entries: [{ name: "zeta", fullPath: "/home/dev/projects/zeta" }],
          } satisfies WireFilesystemBrowseResult);
        }
        if (partialPath === "/home/dev/projects/alpha/") {
          return firstSlow.promise;
        }
        if (partialPath === "/home/dev/") {
          return secondFast.promise;
        }
        if (partialPath === "/home/") {
          return Promise.resolve({
            parentPath: "/home",
            entries: [{ name: "dev", fullPath: "/home/dev" }],
          } satisfies WireFilesystemBrowseResult);
        }
        return Promise.resolve({
          parentPath: "/home/dev/projects",
          entries: [{ name: "alpha", fullPath: "/home/dev/projects/alpha" }],
        } satisfies WireFilesystemBrowseResult);
      });

    const mutateProject = vi
      .fn()
      .mockResolvedValue(
        makeProject({ id: "proj-local-1", title: "home", workspaceRoot: "/home" }),
      );
    const openInEditor = vi.fn().mockResolvedValue(undefined);

    useCockpitStore.setState({
      browseDirectories,
      mutateProject,
      openInEditor,
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "existing-1": {
            id: "existing-1",
            title: "beta",
            workspaceRoot: "/home/dev/projects/beta",
            defaultModelSelection: null,
            scripts: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
      },
    });

    const onClose = vi.fn();
    const onProjectCreated = vi.fn();

    act(() => {
      root.render(<AddProjectModal open onClose={onClose} onProjectCreated={onProjectCreated} />);
    });

    const localOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.includes("Local folder"))!;
    act(() => {
      localOption.click();
    });
    await flushMicrotasks();

    // Default browse calls showHidden: false and hides .cache/.claude even if returned.
    expect(browseDirectories).toHaveBeenNthCalledWith(1, "/home/dev/projects/", {
      showHidden: false,
    });
    expect(container.textContent).toContain("alpha");
    expect(container.textContent).toContain("beta");
    expect(container.textContent).toContain("Already added");
    expect(container.textContent).not.toContain(".cache");
    expect(container.textContent).not.toContain(".claude");
    expect(container.textContent).toContain("Showing first 500 folders. Type to filter.");

    // While truncated, typing forwards the filter to the server to search beyond the first 500.
    const filterInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="Filter folders or paste path..."]',
    )!;
    act(() => {
      setInputValue(filterInput, "zeta");
    });
    await flushMicrotasks();
    expect(browseDirectories).toHaveBeenLastCalledWith("/home/dev/projects/zeta", {
      showHidden: false,
    });
    expect(container.textContent).toContain("zeta");

    act(() => {
      setInputValue(filterInput, "");
    });
    await flushMicrotasks();

    // Open in Files calls openInEditor with file-manager and current dir.
    const openInFilesBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("Open in Files"),
    )!;
    act(() => {
      openInFilesBtn.click();
    });
    expect(openInEditor).toHaveBeenCalledWith({
      editor: "file-manager",
      cwd: "/home/dev/projects",
    });

    // Toggle .hidden on -> requests showHidden: true and displays dotfiles.
    const hiddenToggle = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === ".hidden",
    )!;
    expect(hiddenToggle.getAttribute("aria-pressed")).toBe("false");
    act(() => {
      hiddenToggle.click();
    });
    await flushMicrotasks();
    expect(hiddenToggle.getAttribute("aria-pressed")).toBe("true");
    expect(browseDirectories).toHaveBeenLastCalledWith("/home/dev/projects/", {
      showHidden: true,
    });
    expect(container.textContent).toContain(".cache");
    expect(container.textContent).toContain(".claude");

    // Toggle .hidden back off, then type ".c" -> reveals dotfiles automatically and filters out non-matching entries.
    act(() => {
      hiddenToggle.click();
    });
    await flushMicrotasks();
    expect(container.textContent).not.toContain(".cache");

    act(() => {
      setInputValue(filterInput, ".c");
    });
    await flushMicrotasks();
    expect(browseDirectories).toHaveBeenLastCalledWith("/home/dev/projects/", {
      showHidden: true,
    });
    expect(container.textContent).toContain(".cache");
    expect(container.textContent).toContain(".claude");
    expect(container.textContent).not.toContain("alpha");

    // Clear filter so we return to /home/dev/projects/ with "alpha" highlighted.
    act(() => {
      setInputValue(filterInput, "");
    });
    await flushMicrotasks();

    // Press Enter to drill into "alpha" (in-flight slow request).
    act(() => {
      filterInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(browseDirectories).toHaveBeenLastCalledWith("/home/dev/projects/alpha/", {
      showHidden: false,
    });

    // Before "alpha" resolves, click breadcrumb "~" (/home/dev) -> fires fast request.
    const homeCrumb = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'nav[aria-label="Current directory path"] button',
      ),
    ).find((btn) => btn.textContent === "~")!;
    act(() => {
      homeCrumb.click();
    });
    expect(browseDirectories).toHaveBeenLastCalledWith("/home/dev/", { showHidden: false });

    // Fast request resolves first.
    await act(async () => {
      secondFast.resolve({
        parentPath: "/home/dev",
        entries: [{ name: "projects", fullPath: "/home/dev/projects" }],
      });
    });
    await flushMicrotasks();
    expect(container.textContent).toContain("projects");

    // Stale slow response arrives later and MUST be discarded.
    await act(async () => {
      firstSlow.resolve({
        parentPath: "/home/dev/projects/alpha",
        entries: [{ name: "stale-child", fullPath: "/home/dev/projects/alpha/stale-child" }],
      });
    });
    await flushMicrotasks();
    expect(container.textContent).not.toContain("stale-child");
    expect(container.textContent).toContain("projects");

    // Backspace when filter is empty navigates up from /home/dev to /home.
    act(() => {
      filterInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
    });
    await flushMicrotasks();
    expect(browseDirectories).toHaveBeenLastCalledWith("/home/", { showHidden: false });

    // Ctrl+Enter immediately adds current directory (/home).
    await act(async () => {
      filterInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
    });
    await flushMicrotasks();
    expect(mutateProject).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "project.create",
        title: "home",
        workspaceRoot: "/home",
      }),
    );
    expect(onProjectCreated).toHaveBeenCalledWith("proj-local-1");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("New project immediately calls onProjectCreated and closes when commitError is absent", async () => {
    const createNewProject = vi.fn().mockResolvedValue({
      projectId: "proj-clean-1",
      workspaceRoot: "/home/dev/projects/clean-app",
    });
    useCockpitStore.setState({ createNewProject });

    const onClose = vi.fn();
    const onProjectCreated = vi.fn();
    act(() => {
      root.render(<AddProjectModal open onClose={onClose} onProjectCreated={onProjectCreated} />);
    });

    const newOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.includes("New project"))!;
    act(() => {
      newOption.click();
    });

    const nameInput = container.querySelector<HTMLInputElement>("#add-project-new-name")!;
    act(() => {
      setInputValue(nameInput, "Clean App");
    });

    const submitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Create project",
    )!;
    await act(async () => {
      submitBtn.click();
    });
    await flushMicrotasks();

    expect(createNewProject).toHaveBeenCalledWith({ name: "Clean App" });
    expect(onProjectCreated).toHaveBeenCalledWith("proj-clean-1");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Git URL handles paste jump, failed clone banner, and Retry", async () => {
    const startProjectClone = vi.fn().mockImplementation(async (input) => {
      const snapshot: WireProjectCloneSnapshot = {
        projectId: input.projectId,
        remoteUrl: input.remoteUrl ?? "",
        destinationPath: input.destinationPath,
        repository: null,
        phase: "failed",
        stage: "connecting",
        percent: null,
        detail: null,
        error: "Permission denied (publickey)",
        startedAt: T0,
        endedAt: T0,
        sequence: 1,
      };
      useCockpitStore.setState({
        projectClonesById: { [input.projectId]: snapshot },
      });
      return {
        projectId: input.projectId,
        cwd: input.destinationPath,
        remoteUrl: input.remoteUrl ?? "",
        repository: null,
      };
    });
    useCockpitStore.setState({
      subscribeProjectClones: vi.fn(),
      startProjectClone,
    });

    act(() => {
      root.render(<AddProjectModal open onClose={vi.fn()} />);
    });

    const sourcesInput = container.querySelector<HTMLInputElement>(
      'input[placeholder*="Filter sources"]',
    )!;
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { getData: () => "git@github.com:acme/private-repo.git" },
    });
    act(() => {
      sourcesInput.dispatchEvent(pasteEvent);
    });

    const urlInput = container.querySelector<HTMLInputElement>("#add-project-git-url")!;
    expect(urlInput.value).toBe("git@github.com:acme/private-repo.git");
    expect(container.querySelector<HTMLInputElement>("#add-project-git-dest")!.value).toBe(
      "/home/dev/projects/private-repo",
    );

    const cloneBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Clone",
    )!;
    await act(async () => {
      cloneBtn.click();
    });
    await flushMicrotasks();

    expect(startProjectClone).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Permission denied (publickey)");

    const retryBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Retry",
    )!;
    await act(async () => {
      retryBtn.click();
    });
    await flushMicrotasks();
    expect(startProjectClone).toHaveBeenCalledTimes(2);
  });

  it("GitHub repository runs lookupRepository, displays resolved repo, starts clone with progress, cancels cleanly, and closes on done", async () => {
    const repoInfo: WireSourceControlLookupRepositoryResult = {
      provider: "github",
      nameWithOwner: "acme/hobotnica",
      url: "https://github.com/acme/hobotnica.git",
      sshUrl: "git@github.com:acme/hobotnica.git",
    };
    const lookupRepository = vi.fn().mockResolvedValue(repoInfo);
    const subscribeProjectClones = vi.fn();
    const startProjectClone = vi.fn().mockImplementation(async (input) => {
      const snapshot: WireProjectCloneSnapshot = {
        projectId: input.projectId,
        remoteUrl: repoInfo.sshUrl,
        destinationPath: input.destinationPath,
        repository: repoInfo,
        phase: "running",
        stage: "receiving",
        percent: 42,
        detail: "12.4 MiB | 4.2 MiB/s",
        error: null,
        startedAt: T0,
        endedAt: null,
        sequence: 1,
      };
      useCockpitStore.setState({
        projectClonesById: { [input.projectId]: snapshot },
      });
      return {
        projectId: input.projectId,
        cwd: input.destinationPath,
        remoteUrl: repoInfo.sshUrl,
        repository: repoInfo,
      };
    });
    const cancelProjectClone = vi.fn().mockResolvedValue({ applied: true });

    useCockpitStore.setState({
      lookupRepository,
      subscribeProjectClones,
      startProjectClone,
      cancelProjectClone,
    });

    const onClose = vi.fn();
    const onProjectCreated = vi.fn();
    act(() => {
      root.render(<AddProjectModal open onClose={onClose} onProjectCreated={onProjectCreated} />);
    });

    const githubOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.includes("GitHub repository"))!;
    act(() => {
      githubOption.click();
    });

    const repoInput = container.querySelector<HTMLInputElement>("#add-project-github-repo")!;
    act(() => {
      setInputValue(repoInput, "acme/hobotnica");
    });

    const lookupBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Look up",
    )!;
    await act(async () => {
      lookupBtn.click();
    });
    await flushMicrotasks();

    expect(lookupRepository).toHaveBeenCalledWith({
      provider: "github",
      repository: "acme/hobotnica",
    });
    expect(container.textContent).toContain("acme/hobotnica");
    expect(container.textContent).toContain("https://github.com/acme/hobotnica.git");
    expect(container.textContent).toContain("git@github.com:acme/hobotnica.git");

    // Switch protocol to SSH and start clone.
    const sshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "SSH",
    )!;
    act(() => {
      sshBtn.click();
    });
    expect(sshBtn.getAttribute("aria-pressed")).toBe("true");

    const cloneBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Clone",
    )!;
    await act(async () => {
      cloneBtn.click();
    });
    await flushMicrotasks();

    expect(startProjectClone).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "github",
        repository: "acme/hobotnica",
        destinationPath: "/home/dev/projects/hobotnica",
        protocol: "ssh",
      }),
    );

    const startedProjectId = startProjectClone.mock.calls[0]![0].projectId as string;
    expect(container.textContent).toContain("Receiving objects");
    expect(container.textContent).toContain("42%");
    expect(container.textContent).toContain("12.4 MiB | 4.2 MiB/s");

    // Cancel invokes cancelProjectClone(cloneId).
    const cancelBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Cancel",
    )!;
    await act(async () => {
      cancelBtn.click();
    });
    expect(cancelProjectClone).toHaveBeenCalledWith(startedProjectId);

    // Transition snapshot to terminal done -> invokes onProjectCreated and onClose.
    act(() => {
      const current = useCockpitStore.getState().projectClonesById[startedProjectId]!;
      useCockpitStore.setState({
        projectClonesById: {
          [startedProjectId]: {
            ...current,
            phase: "done",
            percent: 100,
            endedAt: T0,
            sequence: 2,
          },
        },
      });
    });
    await flushMicrotasks();

    expect(onProjectCreated).toHaveBeenCalledWith(startedProjectId);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("discards stale GitHub lookup responses when input changes before resolution and clones only the current repository", async () => {
    const repoADeferred = createDeferred<WireSourceControlLookupRepositoryResult>();
    const repoBDeferred = createDeferred<WireSourceControlLookupRepositoryResult>();
    const repoA: WireSourceControlLookupRepositoryResult = {
      provider: "github",
      nameWithOwner: "acme/repo-a",
      url: "https://github.com/acme/repo-a.git",
      sshUrl: "git@github.com:acme/repo-a.git",
    };
    const repoB: WireSourceControlLookupRepositoryResult = {
      provider: "github",
      nameWithOwner: "acme/repo-b",
      url: "https://github.com/acme/repo-b.git",
      sshUrl: "git@github.com:acme/repo-b.git",
    };
    const lookupRepository = vi
      .fn()
      .mockImplementation((input: { readonly repository: string }) => {
        if (input.repository === "acme/repo-a") return repoADeferred.promise;
        if (input.repository === "acme/repo-b") return repoBDeferred.promise;
        return Promise.reject(new Error(`Unexpected repo ${input.repository}`));
      });
    const startProjectClone = vi.fn().mockImplementation(async (input) => ({
      projectId: input.projectId,
      cwd: input.destinationPath,
      remoteUrl: repoB.url,
      repository: repoB,
    }));

    useCockpitStore.setState({
      lookupRepository,
      subscribeProjectClones: vi.fn(),
      unsubscribeProjectClones: vi.fn(),
      startProjectClone,
    });

    act(() => {
      root.render(<AddProjectModal open onClose={vi.fn()} />);
    });

    const githubOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.includes("GitHub repository"))!;
    act(() => {
      githubOption.click();
    });

    const repoInput = container.querySelector<HTMLInputElement>("#add-project-github-repo")!;
    act(() => {
      setInputValue(repoInput, "acme/repo-a");
    });

    const lookupBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Look up",
    )!;
    act(() => {
      lookupBtn.click();
    });
    expect(lookupRepository).toHaveBeenCalledWith({
      provider: "github",
      repository: "acme/repo-a",
    });

    // Change input to B BEFORE A resolves, then look up B.
    act(() => {
      setInputValue(repoInput, "acme/repo-b");
    });
    const lookupBtnB = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Look up",
    )!;
    expect(lookupBtnB.disabled).toBe(false);
    act(() => {
      lookupBtnB.click();
    });
    expect(lookupRepository).toHaveBeenCalledWith({
      provider: "github",
      repository: "acme/repo-b",
    });

    // Resolve B first, then resolve stale A late -> A must be ignored!
    await act(async () => {
      repoBDeferred.resolve(repoB);
    });
    await flushMicrotasks();
    expect(container.textContent).toContain("acme/repo-b");

    await act(async () => {
      repoADeferred.resolve(repoA);
    });
    await flushMicrotasks();
    expect(container.textContent).toContain("acme/repo-b");
    expect(container.textContent).not.toContain("https://github.com/acme/repo-a.git");

    const cloneBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Clone",
    )!;
    await act(async () => {
      cloneBtn.click();
    });
    await flushMicrotasks();

    expect(startProjectClone).toHaveBeenCalledTimes(1);
    expect(startProjectClone).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "github",
        repository: "acme/repo-b",
        destinationPath: "/home/dev/projects/repo-b",
      }),
    );
  });

  it("does not hijack Enter or Backspace on focused buttons in Sources or Local views, and traps Tab inside dialog", async () => {
    const browseDirectories = vi.fn().mockResolvedValue({
      parentPath: "/home/dev/projects",
      entries: [{ name: "alpha", fullPath: "/home/dev/projects/alpha" }],
    } satisfies WireFilesystemBrowseResult);
    const mutateProject = vi
      .fn()
      .mockResolvedValue(
        makeProject({ id: "proj-local-2", title: "projects", workspaceRoot: "/home/dev/projects" }),
      );
    useCockpitStore.setState({ browseDirectories, mutateProject });

    const outsideButton = document.createElement("button");
    outsideButton.textContent = "Outside Button";
    document.body.appendChild(outsideButton);

    try {
      act(() => {
        root.render(<AddProjectModal open onClose={vi.fn()} />);
      });

      const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
      const closeBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Close add project dialog"]',
      )!;
      const sourceButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
      );
      const lastSourceBtn = sourceButtons[sourceButtons.length - 1]!;

      // Focus trap wraps Tab from last focusable to first, and Shift+Tab from first to last.
      lastSourceBtn.focus();
      const tabForward = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        lastSourceBtn.dispatchEvent(tabForward);
      });
      expect(tabForward.defaultPrevented).toBe(true);
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(closeBtn);

      const tabBackward = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        closeBtn.dispatchEvent(tabBackward);
      });
      expect(tabBackward.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(lastSourceBtn);

      // Pressing Enter on a focused button in Sources must NOT be hijacked (preventDefault=false).
      closeBtn.focus();
      const sourcesEnter = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        closeBtn.dispatchEvent(sourcesEnter);
      });
      expect(sourcesEnter.defaultPrevented).toBe(false);
      // Still on Sources view (did not hijack into New project).
      expect(container.querySelector('input[placeholder*="Filter sources"]')).not.toBeNull();

      // Enter Local folder view.
      const localOption = sourceButtons.find((btn) => btn.textContent?.includes("Local folder"))!;
      act(() => {
        localOption.click();
      });
      await flushMicrotasks();

      const addBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Add",
      )!;
      expect(addBtn).toBeDefined();
      addBtn.focus();

      // Pressing Enter on focused "Add" button must NOT preventDefault or drill into "alpha".
      const localEnter = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        addBtn.dispatchEvent(localEnter);
      });
      expect(localEnter.defaultPrevented).toBe(false);
      expect(browseDirectories).toHaveBeenCalledTimes(1);

      // Pressing Backspace on focused "Add" button must NOT preventDefault or navigate up.
      const localBackspace = new KeyboardEvent("keydown", {
        key: "Backspace",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        addBtn.dispatchEvent(localBackspace);
      });
      expect(localBackspace.defaultPrevented).toBe(false);
      expect(browseDirectories).toHaveBeenCalledTimes(1);
    } finally {
      outsideButton.remove();
    }
  });

  it("does not issue redundant browseDirectories RPCs per non-dot filter keystroke and unsubscribes clones on close when idle", async () => {
    const browseDirectories = vi.fn().mockResolvedValue({
      parentPath: "/home/dev/projects",
      entries: [
        { name: "alpha", fullPath: "/home/dev/projects/alpha" },
        { name: "beta", fullPath: "/home/dev/projects/beta" },
      ],
    } satisfies WireFilesystemBrowseResult);
    const subscribeProjectClones = vi.fn();
    const unsubscribeProjectClones = vi.fn();
    const startProjectClone = vi.fn().mockImplementation(async (input) => {
      const snapshot: WireProjectCloneSnapshot = {
        projectId: input.projectId,
        remoteUrl: input.remoteUrl ?? "",
        destinationPath: input.destinationPath,
        repository: null,
        phase: "failed",
        stage: "connecting",
        percent: null,
        detail: null,
        error: "Auth failed",
        startedAt: T0,
        endedAt: T0,
        sequence: 1,
      };
      useCockpitStore.setState({
        projectClonesById: { [input.projectId]: snapshot },
      });
      return {
        projectId: input.projectId,
        cwd: input.destinationPath,
        remoteUrl: input.remoteUrl ?? "",
        repository: null,
      };
    });

    useCockpitStore.setState({
      browseDirectories,
      subscribeProjectClones,
      unsubscribeProjectClones,
      startProjectClone,
    });

    act(() => {
      root.render(<AddProjectModal open onClose={vi.fn()} />);
    });

    const localOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.includes("Local folder"))!;
    act(() => {
      localOption.click();
    });
    await flushMicrotasks();
    expect(browseDirectories).toHaveBeenCalledTimes(1);

    const filterInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="Filter folders or paste path..."]',
    )!;
    for (const value of ["a", "al", "alp", "alph", "alpha"]) {
      act(() => {
        setInputValue(filterInput, value);
      });
    }
    await flushMicrotasks();
    expect(browseDirectories).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("alpha");
    expect(container.textContent).not.toContain("beta");

    // Start a clone that finishes failed, then close modal -> unsubscribeProjectClones is called.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Back to sources"]')!.click();
    });
    const gitUrlOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.includes("Git URL"))!;
    act(() => {
      gitUrlOption.click();
    });
    act(() => {
      setInputValue(
        container.querySelector<HTMLInputElement>("#add-project-git-url")!,
        "https://github.com/acme/demo.git",
      );
    });
    const cloneBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Clone",
    )!;
    await act(async () => {
      cloneBtn.click();
    });
    await flushMicrotasks();
    expect(subscribeProjectClones).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(<AddProjectModal open={false} onClose={vi.fn()} />);
    });
    expect(unsubscribeProjectClones).toHaveBeenCalledTimes(1);
  });

  it("acquires the clone stream once across retries and balances release on close", async () => {
    const subscribeProjectClones = vi.fn();
    const unsubscribeProjectClones = vi.fn();
    const startProjectClone = vi.fn().mockRejectedValue(new Error("network timeout"));
    useCockpitStore.setState({
      subscribeProjectClones,
      unsubscribeProjectClones,
      startProjectClone,
    });

    act(() => {
      root.render(<AddProjectModal open={true} onClose={vi.fn()} />);
    });

    const gitUrlOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.includes("Git URL"))!;
    act(() => {
      gitUrlOption.click();
    });
    act(() => {
      setInputValue(
        container.querySelector<HTMLInputElement>("#add-project-git-url")!,
        "https://github.com/acme/retry-demo.git",
      );
    });

    const cloneBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Clone",
    )!;
    await act(async () => {
      cloneBtn.click();
    });
    await flushMicrotasks();

    // Retry once after failure -> subscribeProjectClones must still only have been called once.
    const retryBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Clone" || btn.textContent === "Retry",
    )!;
    await act(async () => {
      retryBtn.click();
    });
    await flushMicrotasks();

    expect(startProjectClone).toHaveBeenCalledTimes(2);
    expect(subscribeProjectClones).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(<AddProjectModal open={false} onClose={vi.fn()} />);
    });
    expect(unsubscribeProjectClones).toHaveBeenCalledTimes(1);
  });

  it("releases the clone stream when closed mid-clone and reacquires it on reopen", async () => {
    const subscribeProjectClones = vi.fn();
    const unsubscribeProjectClones = vi.fn();
    const cancelProjectClone = vi.fn();
    const pendingStart = createDeferred<never>();
    const running: WireProjectCloneSnapshot = {
      projectId: "proj-running",
      remoteUrl: "https://github.com/acme/demo.git",
      destinationPath: "/home/dev/projects/demo",
      repository: null,
      phase: "running",
      stage: "receiving",
      percent: 42,
      detail: null,
      error: null,
      startedAt: T0,
      endedAt: null,
      sequence: 1,
    };
    useCockpitStore.setState({
      subscribeProjectClones,
      unsubscribeProjectClones,
      cancelProjectClone,
      startProjectClone: vi.fn().mockReturnValue(pendingStart.promise),
    });

    act(() => {
      root.render(<AddProjectModal open onClose={vi.fn()} />);
    });
    act(() => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'))
        .find((btn) => btn.textContent?.includes("Git URL"))!
        .click();
    });
    act(() => {
      setInputValue(
        container.querySelector<HTMLInputElement>("#add-project-git-url")!,
        running.remoteUrl,
      );
    });
    act(() => {
      Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
        .find((btn) => btn.textContent === "Clone")!
        .click();
    });
    act(() => {
      useCockpitStore.setState({ projectClonesById: { [running.projectId]: running } });
    });

    // Both the start request and the clone itself are still in flight.
    act(() => {
      root.render(<AddProjectModal open={false} onClose={vi.fn()} />);
    });
    expect(subscribeProjectClones).toHaveBeenCalledTimes(1);
    expect(unsubscribeProjectClones).toHaveBeenCalledTimes(1);
    expect(cancelProjectClone).not.toHaveBeenCalled();

    act(() => {
      root.render(<AddProjectModal open onClose={vi.fn()} />);
    });
    expect(subscribeProjectClones).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="status"]')?.textContent).toContain(running.remoteUrl);
  });
});
