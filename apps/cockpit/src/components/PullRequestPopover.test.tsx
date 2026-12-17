import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { T0, findButtonByText, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { PullRequestPopover } from "./PullRequestPopover.tsx";

describe("PullRequestPopover", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));

  it("keeps the active request when clicking its tab during loading", async () => {
    const pending = Promise.withResolvers<never>();
    useCockpitStore.setState({
      getPullRequestSummary: () => pending.promise,
      getPullRequestChecks: async () => ({ state: "open", checks: [] }),
    });
    const links = [1, 2].map((number) => ({
      number,
      host: "github.com",
      repository: "a/b",
      url: "https://github.com/a/b/pull/" + number,
      source: "manual" as const,
      linkedAt: T0,
      snapshot: null,
      stack: null,
    }));
    await act(async () =>
      root.render(
        <PullRequestPopover
          triggerRef={createRef()}
          popoverRef={createRef()}
          projectId="project"
          links={links}
          onClose={vi.fn()}
        />,
      ),
    );
    expect(container.textContent).toContain("Loading...");
    act(() => findButtonByText(container, "#1")!.click());
    await act(async () => pending.reject(new Error("Request failed")));
    expect(container.textContent).toContain("Request failed");
    expect(container.textContent).not.toContain("Loading...");
  });
});
