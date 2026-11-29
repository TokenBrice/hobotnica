import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import {
  applyShellStreamItem,
  createInitialShellState,
  selectFlatNavThreads,
} from "./shellReducer.ts";
import {
  isNoOpVisibleReorder,
  planThreadReorder,
  topOfPinnedOrderKey,
  type ReorderableThreadSection,
  type ThreadDropPlacement,
} from "./threadOrder.ts";

const T0 = "2026-11-28T00:00:00.000Z";

function makeProject(id: string, title = id): WireOrchestrationProjectShell {
  return {
    id,
    title,
    workspaceRoot: `/workspace/${id}`,
    defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    scripts: [],
    createdAt: T0,
    updatedAt: T0,
  };
}

function makeThread(
  id: string,
  projectId: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId,
    title: `Thread ${id}`,
    providerInstanceId: "claudeAgent",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: T0,
    updatedAt: T0,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeShell(
  threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
  projects: ReadonlyArray<WireOrchestrationProjectShell> = [makeProject("proj-1")],
) {
  return applyShellStreamItem(createInitialShellState(), {
    kind: "snapshot",
    snapshot: {
      schemaVersion: 2,
      snapshotSequence: 1,
      projects,
      threads,
      archivedThreads: [],
    },
  });
}

function applyUpdatesToThreads(
  threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
  section: ReorderableThreadSection,
  updates: ReadonlyArray<{ readonly threadId: string; readonly orderKey: string }>,
): ReadonlyArray<WireOrchestrationV2ThreadShell> {
  const byId = new Map(updates.map((update) => [update.threadId, update.orderKey]));
  return threads.map((thread) => {
    const nextKey = byId.get(thread.id);
    if (nextKey === undefined) return thread;
    return section === "pinned"
      ? { ...thread, pinOrderKey: nextKey }
      : { ...thread, activeOrderKey: nextKey };
  });
}

function expectedOrderAfterMove(
  ids: ReadonlyArray<string>,
  draggedId: string,
  targetId: string,
  placement: ThreadDropPlacement,
): ReadonlyArray<string> {
  const remaining = ids.filter((id) => id !== draggedId);
  const targetIndex = remaining.indexOf(targetId);
  const insertIndex = placement === "before" ? targetIndex : targetIndex + 1;
  return [...remaining.slice(0, insertIndex), draggedId, ...remaining.slice(insertIndex)];
}

describe("threadOrder", () => {
  it("detects no-op drops on self and immediately adjacent slots", () => {
    const ids = ["a", "b", "c"];
    expect(isNoOpVisibleReorder(ids, "b", "b", "before")).toBe(true);
    expect(isNoOpVisibleReorder(ids, "b", "a", "after")).toBe(true);
    expect(isNoOpVisibleReorder(ids, "b", "c", "before")).toBe(true);
    expect(isNoOpVisibleReorder(ids, "b", "a", "before")).toBe(false);
    expect(isNoOpVisibleReorder(ids, "b", "c", "after")).toBe(false);
    expect(isNoOpVisibleReorder(ids, "a", "b", "before")).toBe(true);
    expect(isNoOpVisibleReorder(ids, "c", "b", "after")).toBe(true);
  });

  it("computes topOfPinnedOrderKey strictly ahead of the smallest existing pinned key", () => {
    const threads = [
      makeThread("u-1", "proj-1", { pinOrderKey: "b" }),
      makeThread("p-1", "proj-1", { pinnedAt: T0, pinOrderKey: "m" }),
      makeThread("p-2", "proj-1", { pinnedAt: T0, pinOrderKey: "g" }),
      makeThread("p-3", "proj-1", { pinnedAt: T0, pinOrderKey: null }),
    ];
    const key = topOfPinnedOrderKey(threads);
    expect(key).not.toBeNull();
    expect(key! < "g").toBe(true);

    expect(topOfPinnedOrderKey([makeThread("u-2", "proj-1", { pinOrderKey: "c" })])).toBe("n");
  });

  it("pins above the lowest lexical boundary key 'a' via the leading tier instead of dropping the key", () => {
    const keyed = makeThread("p-a", "proj-1", { pinnedAt: T0, pinOrderKey: "a" });
    const key = topOfPinnedOrderKey([keyed]);
    expect(key).toBe("0n");

    const pinned = makeThread("p-new", "proj-1", { pinnedAt: T0, pinOrderKey: key });
    const flat = selectFlatNavThreads(makeShell([keyed, pinned]));
    expect(flat.pinned.map((entry) => entry.thread.id)).toEqual(["p-new", "p-a"]);

    // Uppercase or digit keys from foreign writers still get a strictly smaller leading-tier key.
    for (const foreign of ["A", "1", "Zz"]) {
      const next = topOfPinnedOrderKey([
        makeThread("p-foreign", "proj-1", { pinnedAt: T0, pinOrderKey: foreign }),
      ]);
      expect(next).not.toBeNull();
      expect(next! < foreign).toBe(true);
    }

    // Leading-tier minimum with no room below ("0a") yields no key rather than a colliding one.
    expect(
      topOfPinnedOrderKey([makeThread("p-0a", "proj-1", { pinnedAt: T0, pinOrderKey: "0a" })]),
    ).toBeNull();
  });

  it("keeps producing unique, strictly descending top keys across repeated pins from the 'a' boundary", () => {
    const threads: WireOrchestrationV2ThreadShell[] = [
      makeThread("p-0", "proj-1", { pinnedAt: T0, pinOrderKey: "a" }),
    ];
    let previous = "a";
    for (let idx = 1; idx <= 40; idx += 1) {
      const key = topOfPinnedOrderKey(threads);
      expect(key, `pin #${idx}`).not.toBeNull();
      expect(key! < previous).toBe(true);
      expect(threads.some((thread) => thread.pinOrderKey === key)).toBe(false);
      threads.push(makeThread(`p-${idx}`, "proj-1", { pinnedAt: T0, pinOrderKey: key }));
      previous = key!;
    }
    const flat = selectFlatNavThreads(makeShell(threads));
    expect(flat.pinned.map((entry) => entry.thread.id)).toEqual(
      threads.map((thread) => thread.id).toReversed(),
    );
  });

  it("reorders every (from, to, placement) pair in active lists across unkeyed, keyed, and mixed tiers", () => {
    const scenarios: ReadonlyArray<{
      readonly label: string;
      readonly threads: ReadonlyArray<WireOrchestrationV2ThreadShell>;
    }> = [
      {
        label: "all-unkeyed",
        threads: [
          makeThread("t-1", "proj-1", { createdAt: "2026-11-28T04:00:00.000Z" }),
          makeThread("t-2", "proj-1", { createdAt: "2026-11-28T03:00:00.000Z" }),
          makeThread("t-3", "proj-1", { createdAt: "2026-11-28T02:00:00.000Z" }),
          makeThread("t-4", "proj-1", { createdAt: "2026-11-28T01:00:00.000Z" }),
        ],
      },
      {
        label: "all-plain-keyed",
        threads: [
          makeThread("t-1", "proj-1", { activeOrderKey: "eb" }),
          makeThread("t-2", "proj-1", { activeOrderKey: "jb" }),
          makeThread("t-3", "proj-1", { activeOrderKey: "pb" }),
          makeThread("t-4", "proj-1", { activeOrderKey: "vb" }),
        ],
      },
      {
        label: "mixed-unkeyed-and-plain",
        threads: [
          makeThread("t-new-1", "proj-1", { createdAt: "2026-11-28T05:00:00.000Z" }),
          makeThread("t-new-2", "proj-1", { createdAt: "2026-11-28T04:00:00.000Z" }),
          makeThread("t-old-1", "proj-1", { activeOrderKey: "hb" }),
          makeThread("t-old-2", "proj-1", { activeOrderKey: "rb" }),
        ],
      },
      {
        label: "mixed-leading-unkeyed-and-plain",
        threads: [
          makeThread("t-lead", "proj-1", { activeOrderKey: "0m" }),
          makeThread("t-new", "proj-1", { createdAt: "2026-11-28T05:00:00.000Z" }),
          makeThread("t-old-1", "proj-1", { activeOrderKey: "hb" }),
          makeThread("t-old-2", "proj-1", { activeOrderKey: "rb" }),
        ],
      },
      {
        label: "corrupt-duplicate-keys",
        threads: [
          makeThread("t-1", "proj-1", {
            activeOrderKey: "a",
            createdAt: "2026-11-28T03:00:00.000Z",
          }),
          makeThread("t-2", "proj-1", {
            activeOrderKey: "a",
            createdAt: "2026-11-28T02:00:00.000Z",
          }),
          makeThread("t-3", "proj-1", {
            activeOrderKey: "m",
            createdAt: "2026-11-28T01:00:00.000Z",
          }),
        ],
      },
    ];

    for (const scenario of scenarios) {
      const initialShell = makeShell(scenario.threads);
      const initialOrdered = selectFlatNavThreads(initialShell).active.map((entry) => entry.thread);
      const initialIds = initialOrdered.map((thread) => thread.id);

      for (const draggedId of initialIds) {
        for (const targetId of initialIds) {
          for (const placement of ["before", "after"] as const) {
            const updates = planThreadReorder({
              section: "active",
              fullOrderedThreads: initialOrdered,
              visibleOrderedIds: initialIds,
              draggedId,
              targetId,
              placement,
            });
            if (isNoOpVisibleReorder(initialIds, draggedId, targetId, placement)) {
              expect(updates, `${scenario.label}: ${draggedId} ${placement} ${targetId}`).toEqual(
                [],
              );
              continue;
            }
            expect(
              updates.length,
              `${scenario.label}: ${draggedId} ${placement} ${targetId}`,
            ).toBeGreaterThan(0);
            const nextThreads = applyUpdatesToThreads(scenario.threads, "active", updates);
            const nextIds = selectFlatNavThreads(makeShell(nextThreads)).active.map(
              (entry) => entry.thread.id,
            );
            expect(nextIds, `${scenario.label}: ${draggedId} ${placement} ${targetId}`).toEqual(
              expectedOrderAfterMove(initialIds, draggedId, targetId, placement),
            );
          }
        }
      }
    }
  });

  it("uses a single update on plain-keyed active drags and keeps future new threads at the top", () => {
    const threads = [
      makeThread("t-1", "proj-1", { activeOrderKey: "eb", createdAt: "2026-11-28T03:00:00.000Z" }),
      makeThread("t-2", "proj-1", { activeOrderKey: "mb", createdAt: "2026-11-28T02:00:00.000Z" }),
      makeThread("t-3", "proj-1", { activeOrderKey: "tb", createdAt: "2026-11-28T01:00:00.000Z" }),
    ];
    const ordered = selectFlatNavThreads(makeShell(threads)).active.map((entry) => entry.thread);
    const ids = ordered.map((thread) => thread.id);

    const updates = planThreadReorder({
      section: "active",
      fullOrderedThreads: ordered,
      visibleOrderedIds: ids,
      draggedId: "t-3",
      targetId: "t-1",
      placement: "before",
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.threadId).toBe("t-3");

    const reordered = applyUpdatesToThreads(threads, "active", updates);
    const withBrandNewThread = [
      ...reordered,
      makeThread("t-fresh", "proj-1", { createdAt: "2026-11-28T04:00:00.000Z" }),
    ];
    expect(
      selectFlatNavThreads(makeShell(withBrandNewThread)).active.map((entry) => entry.thread.id),
    ).toEqual(["t-fresh", "t-3", "t-1", "t-2"]);
  });

  it("reorders pinned lists with single updates when keyed and heals mixed/corrupt keys", () => {
    const keyed = [
      makeThread("p-1", "proj-1", { pinnedAt: T0, pinOrderKey: "eb" }),
      makeThread("p-2", "proj-1", { pinnedAt: T0, pinOrderKey: "mb" }),
      makeThread("p-3", "proj-1", { pinnedAt: T0, pinOrderKey: "tb" }),
    ];
    const keyedOrdered = selectFlatNavThreads(makeShell(keyed)).pinned.map((entry) => entry.thread);
    const singleUpdate = planThreadReorder({
      section: "pinned",
      fullOrderedThreads: keyedOrdered,
      visibleOrderedIds: ["p-1", "p-2", "p-3"],
      draggedId: "p-3",
      targetId: "p-2",
      placement: "before",
    });
    expect(singleUpdate).toHaveLength(1);
    expect(singleUpdate[0]?.threadId).toBe("p-3");
    expect(
      selectFlatNavThreads(
        makeShell(applyUpdatesToThreads(keyed, "pinned", singleUpdate)),
      ).pinned.map((entry) => entry.thread.id),
    ).toEqual(["p-1", "p-3", "p-2"]);

    const unkeyed = [
      makeThread("p-a", "proj-1", { pinnedAt: "2026-11-28T03:00:00.000Z", pinOrderKey: null }),
      makeThread("p-b", "proj-1", { pinnedAt: "2026-11-28T02:00:00.000Z", pinOrderKey: null }),
      makeThread("p-c", "proj-1", { pinnedAt: "2026-11-28T01:00:00.000Z", pinOrderKey: null }),
    ];
    const unkeyedOrdered = selectFlatNavThreads(makeShell(unkeyed)).pinned.map(
      (entry) => entry.thread,
    );
    const spreadUpdates = planThreadReorder({
      section: "pinned",
      fullOrderedThreads: unkeyedOrdered,
      visibleOrderedIds: ["p-a", "p-b", "p-c"],
      draggedId: "p-a",
      targetId: "p-c",
      placement: "after",
    });
    expect(
      selectFlatNavThreads(
        makeShell(applyUpdatesToThreads(unkeyed, "pinned", spreadUpdates)),
      ).pinned.map((entry) => entry.thread.id),
    ).toEqual(["p-b", "p-c", "p-a"]);
  });

  it("preserves hidden projects' relative order when dragging inside a project-filtered view", () => {
    const projects = [makeProject("proj-a", "Alpha"), makeProject("proj-b", "Beta")];
    const threads = [
      makeThread("a-1", "proj-a", { activeOrderKey: "db" }),
      makeThread("b-1", "proj-b", { activeOrderKey: "hb" }),
      makeThread("a-2", "proj-a", { activeOrderKey: "mb" }),
      makeThread("b-2", "proj-b", { activeOrderKey: "rb" }),
      makeThread("a-3", "proj-a", { activeOrderKey: "wb" }),
    ];
    const fullOrdered = selectFlatNavThreads(makeShell(threads, projects)).active.map(
      (entry) => entry.thread,
    );

    // Dropping a-1 right before a-2 is a no-op in the Alpha-filtered view and must not touch b-1.
    expect(
      planThreadReorder({
        section: "active",
        fullOrderedThreads: fullOrdered,
        visibleOrderedIds: ["a-1", "a-2", "a-3"],
        draggedId: "a-1",
        targetId: "a-2",
        placement: "before",
      }),
    ).toEqual([]);

    // Dragging a-3 before a-1 moves a-3 to the top without disturbing Beta's [b-1, b-2] order.
    const updates = planThreadReorder({
      section: "active",
      fullOrderedThreads: fullOrdered,
      visibleOrderedIds: ["a-1", "a-2", "a-3"],
      draggedId: "a-3",
      targetId: "a-1",
      placement: "before",
    });
    expect(updates).toHaveLength(1);
    const nextShell = makeShell(applyUpdatesToThreads(threads, "active", updates), projects);
    expect(
      selectFlatNavThreads(nextShell, { projectFilterId: "proj-a" }).active.map(
        (entry) => entry.thread.id,
      ),
    ).toEqual(["a-3", "a-1", "a-2"]);
    expect(
      selectFlatNavThreads(nextShell, { projectFilterId: "proj-b" }).active.map(
        (entry) => entry.thread.id,
      ),
    ).toEqual(["b-1", "b-2"]);
  });
});
