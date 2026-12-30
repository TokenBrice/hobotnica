import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeProject, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { ProjectSwitcher } from "./ProjectSwitcher.tsx";

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("ProjectSwitcher", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("filters projects, disambiguates duplicate folder names by shortened path, triggers onAddProject, and restores focus on Escape", () => {
    const projects = [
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
    const projects = [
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
    const projects = [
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

describe("ProjectSwitcher context menu interaction", () => {
  let root: Root;
  let container: HTMLDivElement;
  useCockpitTestRoot((view) => ({ root, container } = view));

  it("stays open on mousedown inside a context menu root and closes on outside mousedown", () => {
    const project = makeProject({ id: "proj-1", title: "Alpha" });
    act(() => {
      root.render(
        <div>
          <ProjectSwitcher
            mode="filter"
            projects={[project]}
            selectedProjectId="proj-1"
            onSelectProject={vi.fn()}
            onAddProject={vi.fn()}
          />
          <div data-context-menu-root="true">
            <button type="button">Rename project</button>
          </div>
        </div>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup]")!;
    act(() => {
      trigger.click();
    });
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();

    // Clicking inside a root-rendered ContextMenu must not close ProjectSwitcher.
    const menuItem = container.querySelector<HTMLButtonElement>("[data-context-menu-root] button")!;
    act(() => {
      menuItem.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();

    // Clicking outside closes ProjectSwitcher.
    act(() => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(container.querySelector('[role="listbox"]')).toBeNull();
  });
});
