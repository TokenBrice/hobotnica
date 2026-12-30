import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeProject, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { ProjectSwitcher } from "./ProjectSwitcher.tsx";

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
