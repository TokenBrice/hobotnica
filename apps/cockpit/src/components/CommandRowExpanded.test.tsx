import type { WireOrchestrationV2FileChangeTurnItem } from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { T0, T1, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { CommandRowExpanded } from "./CommandRowExpanded.tsx";

const DIFF = "@@ -1,1 +1,2 @@\n const a = 1;\n+const fetched = 2;";

/** As the wire projection sends a completed change: identity and counts, no bodies. */
const omitted: WireOrchestrationV2FileChangeTurnItem = {
  id: "fc-1",
  type: "file_change",
  threadId: "thread-source",
  runId: "run-1",
  nodeId: "node-1",
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: T0,
  completedAt: T0,
  updatedAt: T0,
  fileName: "/repo/src/main.ts",
  additions: 1,
  deletions: 0,
};

describe("CommandRowExpanded file changes", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));
  beforeAll(() => import("./UnifiedDiffView.tsx"));

  const render = (item: WireOrchestrationV2FileChangeTurnItem) =>
    act(async () => {
      root.render(<CommandRowExpanded kind="file_change" item={item} projectRoot="/repo" />);
    });
  const diff = () => container.querySelector(".cockpit-diff");

  function deferFetches() {
    type Result = Awaited<ReturnType<ReturnType<typeof useCockpitStore.getState>["getTurnItem"]>>;
    const requests: Array<PromiseWithResolvers<Result>> = [];
    const getTurnItem = vi.fn((_threadId: string, _itemId: string) => {
      const request = Promise.withResolvers<Result>();
      requests.push(request);
      return request.promise;
    });
    useCockpitStore.setState({ getTurnItem });
    return { getTurnItem, requests };
  }

  it("fetches the omitted diff once and renders it", async () => {
    const { getTurnItem, requests } = deferFetches();
    await render(omitted);
    await render({ ...omitted });
    expect(getTurnItem).toHaveBeenCalledExactlyOnceWith("thread-source", "fc-1");
    expect(container.textContent).toContain("Loading diff...");

    await act(async () => requests[0]!.resolve({ item: { ...omitted, diffStr: DIFF } }));
    expect(diff()?.textContent).toContain("const fetched = 2;");
    expect(container.textContent).not.toContain("Loading diff...");
  });

  it("does not fetch a diff the item already carries", async () => {
    const { getTurnItem } = deferFetches();
    await render({ ...omitted, oldStr: "a", newStr: "b" });
    expect(diff()).not.toBeNull();
    expect(getTurnItem).not.toHaveBeenCalled();
  });

  it("settles on the file link when the server has no diff", async () => {
    const { requests } = deferFetches();
    await render(omitted);
    await act(async () => requests[0]!.resolve({ item: omitted }));
    expect(diff()).toBeNull();
    expect(container.textContent).toBe("src/main.ts");
  });

  it("reports a failed fetch and retries on request", async () => {
    const { getTurnItem, requests } = deferFetches();
    await render(omitted);
    await act(async () => requests[0]!.reject(new Error("offline")));
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("offline");

    act(() => alert.querySelector("button")!.click());
    expect(getTurnItem).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain("Loading diff...");
    await act(async () => requests[1]!.resolve({ item: { ...omitted, diffStr: DIFF } }));
    expect(diff()).not.toBeNull();
  });

  it.each([
    ["another change", { id: "fc-2" }],
    ["the same change id in another thread", { threadId: "thread-other" }],
  ])("never shows the previous diff or error for %s", async (_name, identity) => {
    const { getTurnItem, requests } = deferFetches();
    const next = { ...omitted, ...identity };
    await render(omitted);
    await act(async () => requests[0]!.resolve({ item: { ...omitted, diffStr: DIFF } }));
    expect(diff()).not.toBeNull();

    // Same updatedAt, so only the identity tells the two apart.
    await render(next);
    expect(getTurnItem).toHaveBeenLastCalledWith(next.threadId, next.id);
    expect(diff()).toBeNull();
    expect(container.textContent).toContain("Loading diff...");
    await act(async () => requests[1]!.reject(new Error("offline")));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    await render(omitted);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain("Loading diff...");
  });

  it("refetches a revised change and discards the superseded response", async () => {
    const { getTurnItem, requests } = deferFetches();
    await render(omitted);
    const revised = { ...omitted, updatedAt: T1 };
    await render(revised);
    expect(getTurnItem).toHaveBeenCalledTimes(2);

    await act(async () => requests[0]!.resolve({ item: { ...omitted, diffStr: DIFF } }));
    expect(diff()).toBeNull();
    await act(async () =>
      requests[1]!.resolve({ item: { ...revised, diffStr: DIFF.replace("fetched", "revised") } }),
    );
    expect(diff()?.textContent).toContain("const revised = 2;");
  });
});
