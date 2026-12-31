import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { deriveAttentionInbox } from "./attentionInbox.ts";
import {
  applyOlderSettledThreadsPage,
  applyShellHttpSnapshot,
  applyShellStreamItem,
  createInitialShellState,
  findOtherChiefOfStaff,
  formatCockpitDocumentTitle,
  isListedOrchestratorThread,
  isThreadSettled,
  olderSettledScopeKey,
  resolveThreadCardStatus,
  indexChildNeedsYouCounts,
  selectChildPendingOperatorActionsForRoot,
  selectFlatNavThreads,
  selectGlobalNeedsYouCount,
  selectOlderSettledCursorForScope,
} from "./shellReducer.ts";
import {
  CODEX_SOL_THREAD,
  makeNamedProject,
  makeThreadShell,
} from "../testUtils/cockpitDataFixtures.ts";

const makeProject = (
  id: string,
  title: string,
  overrides: Partial<WireOrchestrationProjectShell> = {},
) =>
  makeNamedProject(id, title, {
    defaultModelSelection: null,
    createdAt: "2026-11-27T09:00:00.000Z",
    updatedAt: "2026-11-27T09:00:00.000Z",
    ...overrides,
  });

function makeThread(
  id: string,
  projectId: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  return makeThreadShell(id, {
    projectId,
    ...CODEX_SOL_THREAD,
    activeSubagentCount: 0,
    pendingOperatorActionCount: 0,
    createdAt: "2026-11-27T09:00:00.000Z",
    ...overrides,
  });
}

describe("shellReducer", () => {
  it("moves the cursor through a certified replay, never backwards or without a snapshot", () => {
    const marker = (throughSequence?: number) =>
      ({
        kind: "synchronized",
        ...(throughSequence === undefined ? {} : { throughSequence }),
      }) as const;
    const base = { ...createInitialShellState(), cursor: 10 };
    expect(applyShellStreamItem(base, marker(25))).toMatchObject({
      cursor: 25,
      synchronized: true,
    });
    expect(applyShellStreamItem(base, marker(4)).cursor).toBe(10);
    expect(applyShellStreamItem(base, marker()).cursor).toBe(10);
    expect(applyShellStreamItem(createInitialShellState(), marker(25)).cursor).toBeNull();
  });

  it("keeps unchanged thread rows by reference across authoritative snapshots", () => {
    const snapshot = (
      snapshotSequence: number,
      title = "Same",
      extra: ReadonlyArray<WireOrchestrationV2ThreadShell> = [],
    ) => ({
      schemaVersion: 2,
      snapshotSequence,
      projects: [makeProject("proj-a", "Alpha")],
      threads: [
        makeThread("kept", "proj-a", { tags: ["one"] }),
        makeThread("renamed", "proj-a", { title }),
        ...extra,
      ],
      archivedThreads: [
        makeThread("archived", "proj-a", { archivedAt: "2026-11-27T10:00:00.000Z" }),
      ],
    });
    const first = applyShellHttpSnapshot(createInitialShellState(), snapshot(1));

    const same = applyShellStreamItem(first, { kind: "snapshot", snapshot: snapshot(2) });
    expect(same.cursor).toBe(2);
    expect(same.threadsById).toBe(first.threadsById);
    expect(same.archivedThreadsById).toBe(first.archivedThreadsById);

    const changed = applyShellHttpSnapshot(
      same,
      snapshot(3, "Renamed", [makeThread("added", "proj-a")]),
    );
    expect(changed.threadsById.kept).toBe(first.threadsById.kept);
    expect(changed.threadsById.renamed?.title).toBe("Renamed");
    expect(Object.keys(changed.threadsById)).toEqual(["kept", "renamed", "added"]);

    // A field the new row leaves out is a change, not a match.
    const { tags: _tags, ...untagged } = makeThread("kept", "proj-a", { tags: ["one"] });
    const dropped = applyShellHttpSnapshot(changed, {
      ...snapshot(4),
      threads: [untagged as WireOrchestrationV2ThreadShell],
    });
    expect(dropped.threadsById.kept).not.toHaveProperty("tags");
    expect(Object.keys(dropped.threadsById)).toEqual(["kept"]);
  });

  it("folds snapshots, enrichment-only snapshots without wiping threads, deltas, and older settled pages", () => {
    const projA = makeProject("proj-a", "Alpha");
    const root1 = makeThread("t-root-1", "proj-a", {
      activeSubagentCount: 2,
      pendingOperatorActionCount: 1,
      pullRequests: [
        {
          host: "github.com",
          repository: "org/alpha",
          number: 42,
          url: "https://github.com/org/alpha/pull/42",
          source: "created",
          linkedAt: "2026-11-27T09:30:00.000Z",
          snapshot: {
            state: "open",
            title: "Stage 2B",
            headBranch: "feat/stage-2b",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-11-27T09:30:00.000Z",
            syncedAt: "2026-11-27T09:30:00.000Z",
          },
          stack: null,
        },
      ],
    });
    const childSubagent = makeThread("t-sub-1", "proj-a", {
      lineage: {
        parentThreadId: "t-root-1",
        relationshipToParent: "subagent",
        rootThreadId: "t-root-1",
      },
      pendingOperatorActionCount: 1,
    });
    const settled1 = makeThread("t-settled-1", "proj-a", {
      settledOverride: "settled",
      settledAt: "2026-11-26T12:00:00.000Z",
    });

    let state = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 100,
        projects: [projA],
        threads: [root1, childSubagent, settled1],
        archivedThreads: [],
        olderSettled: {
          before: "2026-11-26T12:00:00.000Z",
          asOfSequence: 100,
          counts: [{ projectId: "proj-a", count: 2 }],
        },
      },
    });

    expect(state.cursor).toBe(100);
    expect(state.olderSettledCursor).toEqual({ settledAt: "2026-11-26T12:00:00.000Z" });
    expect(selectGlobalNeedsYouCount(state)).toBe(2);
    expect(formatCockpitDocumentTitle(selectGlobalNeedsYouCount(state))).toBe("(2) Хоботница");
    expect(formatCockpitDocumentTitle(0)).toBe("Хоботница");

    // Enrichment-only snapshot must update project metadata WITHOUT wiping threads.
    state = applyShellStreamItem(state, {
      kind: "snapshot",
      resolvedRepositoryIdentityRoots: ["/workspace/proj-a"],
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 101,
        projects: [
          makeProject("proj-a", "Alpha", {
            repositoryIdentity: {
              canonicalKey: "github.com/org/alpha",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "git@github.com:org/alpha.git",
              },
            },
          }),
        ],
        threads: [],
        archivedThreads: [],
      },
    });

    expect(Object.keys(state.threadsById)).toHaveLength(3);
    expect(state.projectsById["proj-a"]?.repositoryIdentity?.canonicalKey).toBe(
      "github.com/org/alpha",
    );

    // Older settled paging merges threads and clears cursor when remaining counts reach 0.
    const olderSettledThread = makeThread("t-settled-old", "proj-a", {
      settledOverride: "settled",
      settledAt: "2026-11-25T10:00:00.000Z",
    });
    state = applyOlderSettledThreadsPage(state, {
      snapshotSequence: 102,
      threads: [olderSettledThread],
      counts: [],
    });
    expect(state.threadsById["t-settled-old"]?.id).toBe("t-settled-old");
    expect(state.olderSettledCursor).toBeNull();

    // Thread delta and removal + resync signal.
    state = applyShellStreamItem(state, {
      kind: "thread.removed",
      sequence: 105,
      location: "active",
      threadId: "t-sub-1",
    });
    expect(state.cursor).toBe(105);
    expect(selectGlobalNeedsYouCount(state)).toBe(1);

    state = applyShellStreamItem(state, { kind: "snapshot-required" });
    expect(state.snapshotRequired).toBe(true);
    state = applyShellStreamItem(state, { kind: "synchronized" });
    expect(state.synchronized).toBe(true);
    expect(state.snapshotRequired).toBe(false);
  });

  it("filters only top-level orchestrator threads in isListedOrchestratorThread", () => {
    expect(isListedOrchestratorThread(makeThread("t-root", "p"))).toBe(true);
    expect(isThreadSettled(makeThread("t-root", "p"))).toBe(false);
    expect(
      isThreadSettled(
        makeThread("t-set", "p", {
          settledOverride: "settled",
          settledAt: "2026-11-26T12:00:00.000Z",
        }),
      ),
    ).toBe(true);
    expect(
      isListedOrchestratorThread(
        makeThread("t-fork", "p", {
          lineage: {
            parentThreadId: "t-root",
            relationshipToParent: "fork",
            rootThreadId: "t-root",
          },
        }),
      ),
    ).toBe(true);
    expect(
      isListedOrchestratorThread(
        makeThread("t-sub", "p", {
          lineage: {
            parentThreadId: "t-root",
            relationshipToParent: "subagent",
            rootThreadId: "t-root",
          },
        }),
      ),
    ).toBe(false);
    expect(
      isListedOrchestratorThread(
        makeThread("t-side", "p", {
          lineage: {
            parentThreadId: "t-root",
            relationshipToParent: "fork",
            rootThreadId: "t-root",
            sideChat: true,
          },
        }),
      ),
    ).toBe(false);
    expect(
      isListedOrchestratorThread(
        makeThread("t-wf", "p", {
          lineage: {
            parentThreadId: "t-root",
            relationshipToParent: null,
            rootThreadId: "t-root",
            workflowStep: true,
          },
        }),
      ),
    ).toBe(false);
    expect(
      isListedOrchestratorThread(
        makeThread("t-del", "p", { deletedAt: "2026-11-27T10:00:00.000Z" }),
      ),
    ).toBe(false);
    expect(
      isListedOrchestratorThread(
        makeThread("t-delegated", "p", {
          delegatedFrom: {
            environmentId: "env-local",
            threadId: "t-root",
            title: "Root thread",
          },
        }),
      ),
    ).toBe(false);
  });

  it("ignores unknown shell stream item kinds, preserves paged-in older settled threads across snapshots, and advances cursor by page limit", () => {
    const projA = makeProject("proj-a", "Alpha");
    const root1 = makeThread("t-root-1", "proj-a");
    let state = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 10,
        projects: [projA],
        threads: [root1],
        archivedThreads: [],
        olderSettled: {
          before: "2026-11-26T12:00:00.000Z",
          asOfSequence: 10,
          counts: [{ projectId: "proj-a", count: 5 }],
        },
      },
    });

    // Unknown shell stream item kind must not throw.
    const unchanged = applyShellStreamItem(state, {
      kind: "future.unknown-event",
    } as unknown as Parameters<typeof applyShellStreamItem>[1]);
    expect(unchanged).toBe(state);

    // Server returns empty counts when limit > 0: cursor must advance when threads.length >= limit and preserve counts.
    const older1 = makeThread("t-old-1", "proj-a", {
      settledOverride: "settled",
      settledAt: "2026-11-25T10:00:00.000Z",
    });
    const older2 = makeThread("t-old-2", "proj-a", {
      settledOverride: "settled",
      settledAt: "2026-11-24T10:00:00.000Z",
    });
    state = applyOlderSettledThreadsPage(
      state,
      {
        snapshotSequence: 11,
        threads: [older1, older2],
        counts: [],
      },
      2,
    );
    expect(state.olderSettledCursor).toEqual({
      settledAt: "2026-11-24T10:00:00.000Z",
      threadId: "t-old-2",
    });
    expect(state.olderSettled?.counts).toEqual([{ projectId: "proj-a", count: 5 }]);

    // Authoritative active shell snapshot must preserve already-paged-in settled threads while overwriting updated threads.
    const updatedRoot1 = makeThread("t-root-1", "proj-a", { title: "Updated Root 1" });
    state = applyShellStreamItem(state, {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 20,
        projects: [projA],
        threads: [updatedRoot1],
        archivedThreads: [],
        olderSettled: {
          before: "2026-11-26T12:00:00.000Z",
          asOfSequence: 20,
          counts: [{ projectId: "proj-a", count: 5 }],
        },
      },
    });
    expect(state.threadsById["t-root-1"]?.title).toBe("Updated Root 1");
    expect(state.threadsById["t-old-1"]?.id).toBe("t-old-1");
    expect(state.threadsById["t-old-2"]?.id).toBe("t-old-2");
    expect(state.olderSettledCursor).toEqual({
      settledAt: "2026-11-24T10:00:00.000Z",
      threadId: "t-old-2",
    });
  });

  it("retains the live version of an older row updated while its page was loading", () => {
    const snapshot = (snapshotSequence: number) => ({
      schemaVersion: 2,
      snapshotSequence,
      projects: [makeProject("a", "Alpha")],
      threads: [],
      archivedThreads: [],
      olderSettled: {
        before: "2026-11-26T12:00:00.000Z",
        asOfSequence: snapshotSequence,
        counts: [{ projectId: "a", count: 2 }],
      },
    });
    const x = makeThread("x", "a", {
      settledOverride: "settled",
      settledAt: "2026-11-25T12:00:00.000Z",
    });
    const y = { ...x, id: "y", settledAt: "2026-11-24T12:00:00.000Z" };
    const live = { ...x, title: "Renamed while loading" };
    const initial = applyShellHttpSnapshot(createInitialShellState(), snapshot(20));
    const updated = applyShellStreamItem(initial, {
      kind: "thread.updated",
      sequence: 25,
      location: "active",
      thread: live,
    });
    const paged = applyOlderSettledThreadsPage(
      updated,
      { snapshotSequence: 21, threads: [x, y], counts: [], nextCursor: null },
      25,
      undefined,
      { threads: new Map([[x.id, 25]]), removedProjects: new Map() },
    );
    const next = applyShellHttpSnapshot(paged, snapshot(30));
    expect(next.threadsById).toEqual({ x: live, y });
    expect(next.olderSettledCursor).toBeNull();
  });

  it("retains only paged rows in surviving older scopes and reopens shrinking scopes", () => {
    const before = "2026-11-26T12:00:00.000Z";
    const older = (id: string, projectId: string, settledAt = "2026-11-24T10:00:00.000Z") =>
      makeThread(id, projectId, { settledOverride: "settled", settledAt });
    const snapshot = (ids: string[], count: number) => ({
      schemaVersion: 2,
      snapshotSequence: 20,
      archivedThreads: [],
      threads: [],
      projects: ids.map((id) => makeProject(id, id)),
      olderSettled: {
        before,
        asOfSequence: 20,
        counts: ids.map((projectId) => ({ projectId, count })),
      },
    });
    const initial = applyShellHttpSnapshot(createInitialShellState(), {
      ...snapshot(["a", "b", "c"], 2),
      threads: [older("recent", "a", before), older("unpaged", "b")],
    });
    const paged = applyOlderSettledThreadsPage(initial, {
      snapshotSequence: 20,
      threads: [older("maybe-deleted", "a"), older("keep", "b"), older("removed-project", "c")],
      counts: [],
      nextCursor: null,
    });
    const next = applyShellHttpSnapshot(paged, {
      ...snapshot(["a", "b"], 2),
      olderSettled: {
        before,
        asOfSequence: 21,
        counts: [
          { projectId: "a", count: 1 },
          { projectId: "b", count: 2 },
        ],
      },
      snapshotSequence: 21,
    });
    expect(Object.keys(next.threadsById)).toEqual(["keep"]);
    expect(selectOlderSettledCursorForScope(next, "a")).toEqual({ settledAt: before });
    expect(selectOlderSettledCursorForScope(next, "b")).toBeNull();
    expect(next.olderSettledCursor).toEqual({ settledAt: before });
    expect(applyShellHttpSnapshot(next, snapshot(["a", "b"], 0)).threadsById).toEqual({});

    // "recent" crosses the cutoff as "maybe-deleted" disappears, masking the loss in A's count.
    const later = snapshot(["a", "b"], 2);
    const cutoff = "2026-11-27T12:00:00.000Z";
    const shifted = applyShellHttpSnapshot(paged, {
      ...later,
      snapshotSequence: 22,
      olderSettled: { ...later.olderSettled, before: cutoff, asOfSequence: 22 },
    });
    expect(shifted.threadsById["maybe-deleted"]).toBeUndefined();
    expect(selectFlatNavThreads(shifted, { projectFilterId: "a" }).unloadedSettledCount).toBe(2);
    expect(selectOlderSettledCursorForScope(shifted, "a")).toEqual({ settledAt: cutoff });
  });

  it.each([0, 1, 2])("honors the server's older settled cursor with %i returned rows", (size) => {
    const older = [
      makeThread("older-1", "proj-a", { settledAt: "2026-11-25T10:00:00.000Z" }),
      makeThread("older-2", "proj-a", { settledAt: "2026-11-24T10:00:00.000Z" }),
    ];
    const nextCursor = { settledAt: "2026-11-23T10:00:00.000Z", threadId: "skipped-row" };
    const page = {
      snapshotSequence: 10,
      threads: older.slice(0, size),
      counts: [],
      nextCursor: size === 2 ? null : nextCursor,
    };
    for (const scope of [undefined, ["proj-a"]]) {
      const state = applyOlderSettledThreadsPage(createInitialShellState(), page, 2, scope);
      expect(selectOlderSettledCursorForScope(state, scope)).toEqual(page.nextCursor);
    }
  });

  it("selects pending operator actions from live subagents in request order", () => {
    const state = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 30,
        projects: [makeProject("proj-a", "Alpha")],
        threads: [
          makeThread("root-1", "proj-a", {
            pendingRuntimeRequest: {
              id: "req-root",
              kind: "command",
              createdAt: "2026-11-27T10:00:00.000Z",
            },
          }),
          makeThread("sub-2", "proj-a", {
            title: "Subagent B",
            lineage: {
              parentThreadId: "root-1",
              relationshipToParent: "subagent",
              rootThreadId: "root-1",
            },
            pendingRuntimeRequest: {
              id: "req-sub-2",
              kind: "user_input",
              createdAt: "2026-11-27T10:02:00.000Z",
            },
            pendingOperatorActionCount: 1,
          }),
          makeThread("sub-1", "proj-a", {
            title: "Subagent A",
            lineage: {
              parentThreadId: "root-1",
              relationshipToParent: "subagent",
              rootThreadId: "root-1",
            },
            pendingRuntimeRequest: {
              id: "req-sub-1",
              kind: "command",
              createdAt: "2026-11-27T10:01:00.000Z",
            },
          }),
          makeThread("sub-deleted", "proj-a", {
            deletedAt: "2026-11-27T10:03:00.000Z",
            lineage: {
              parentThreadId: "root-1",
              relationshipToParent: "subagent",
              rootThreadId: "root-1",
            },
            pendingRuntimeRequest: {
              id: "req-del",
              kind: "command",
              createdAt: "2026-11-27T10:00:30.000Z",
            },
          }),
          makeThread("sub-other-root", "proj-a", {
            lineage: {
              parentThreadId: "root-2",
              relationshipToParent: "subagent",
              rootThreadId: "root-2",
            },
            pendingRuntimeRequest: {
              id: "req-other",
              kind: "command",
              createdAt: "2026-11-27T10:00:10.000Z",
            },
          }),
        ],
        archivedThreads: [],
      },
    });

    expect(
      selectChildPendingOperatorActionsForRoot(state, "root-1").map(
        ({ threadId, title, request }) => ({
          threadId,
          title,
          request,
        }),
      ),
    ).toEqual([
      {
        threadId: "sub-1",
        title: "Subagent A",
        request: {
          id: "req-sub-1",
          kind: "command",
          createdAt: "2026-11-27T10:01:00.000Z",
        },
      },
      {
        threadId: "sub-2",
        title: "Subagent B",
        request: {
          id: "req-sub-2",
          kind: "user_input",
          createdAt: "2026-11-27T10:02:00.000Z",
        },
      },
    ]);
  });

  it("resolves all 10 resolveThreadCardStatus priority states and timestamps", () => {
    const tReq = "2026-11-27T09:50:00.000Z";
    const tStart = "2026-11-27T09:55:00.000Z";
    const tAct = "2026-11-27T10:00:00.000Z";
    const tDone = "2026-11-27T10:10:00.000Z";
    const tVisitOld = "2026-11-27T10:05:00.000Z";
    const tVisitNew = "2026-11-27T10:15:00.000Z";

    // 1. approval beats input, preparing, goal, working, failed
    expect(
      resolveThreadCardStatus(
        makeThread("t1", "p", {
          status: "running",
          activityRunStatus: "running",
          activityRunStartedAt: tAct,
          goal: { objective: "Ship", status: "active" },
          pendingRuntimeRequest: { id: "r1", kind: "command", createdAt: tAct },
          pendingOperatorActionCount: 2,
        }),
      ),
    ).toEqual({
      kind: "approval",
      label: "Approval",
      startedAtMs: Date.parse(tAct),
      attentionCount: 2,
    });

    // 1b. childNeedsApproval promotes to approval even when parent has user_input
    expect(
      resolveThreadCardStatus(
        makeThread("t1b", "p", {
          latestRunStartedAt: tStart,
          pendingRuntimeRequest: { id: "r2", kind: "user_input", createdAt: tStart },
          pendingOperatorActionCount: 1,
        }),
        { childNeedsApproval: true },
      ),
    ).toEqual({
      kind: "approval",
      label: "Approval",
      startedAtMs: Date.parse(tStart),
      attentionCount: 2,
    });

    // 1c. pendingOperatorActionCount > 0 without user_input -> approval
    expect(
      resolveThreadCardStatus(
        makeThread("t1c", "p", {
          latestRunRequestedAt: tReq,
          pendingOperatorActionCount: 1,
        }),
      ),
    ).toEqual({
      kind: "approval",
      label: "Approval",
      startedAtMs: Date.parse(tReq),
      attentionCount: 1,
    });

    // 2. input
    expect(
      resolveThreadCardStatus(
        makeThread("t2", "p", {
          activityRunStatus: "waiting",
          activityRunStartedAt: tAct,
          pendingRuntimeRequest: { id: "r-in", kind: "user_input", createdAt: tAct },
          pendingOperatorActionCount: 1,
        }),
      ),
    ).toEqual({
      kind: "input",
      label: "Input",
      startedAtMs: Date.parse(tAct),
      attentionCount: 1,
    });

    // 2b. paused_task resolves to paused (never approval), while input/approval still outrank it
    expect(
      resolveThreadCardStatus(
        makeThread("t2b", "p", {
          latestRunStartedAt: tStart,
          pendingOperatorActionCount: 1,
          pendingOperatorActions: [
            {
              kind: "paused_task",
              id: "sub-1",
              summary: "Delegated task paused",
              createdAt: tAct,
            },
          ],
        }),
      ),
    ).toEqual({
      kind: "paused",
      label: "Paused",
      startedAtMs: Date.parse(tStart),
      attentionCount: 1,
    });

    expect(
      resolveThreadCardStatus(
        makeThread("t2c", "p", {
          latestRunStartedAt: tStart,
          pendingOperatorActionCount: 2,
          pendingOperatorActions: [
            {
              kind: "question",
              id: "q-1",
              summary: "Which target?",
              createdAt: tAct,
            },
            {
              kind: "paused_task",
              id: "sub-1",
              summary: "Delegated task paused",
              createdAt: tAct,
            },
          ],
        }),
      ),
    ).toEqual({
      kind: "input",
      label: "Input",
      startedAtMs: Date.parse(tStart),
      attentionCount: 2,
    });

    // 3. preparing
    expect(
      resolveThreadCardStatus(
        makeThread("t3", "p", {
          status: "preparing",
          activityRunStatus: "preparing",
          activityRunStartedAt: tAct,
        }),
      ),
    ).toEqual({
      kind: "preparing",
      label: "Preparing",
      startedAtMs: Date.parse(tAct),
      attentionCount: 0,
    });

    // 4. goal (active working run + active goal)
    expect(
      resolveThreadCardStatus(
        makeThread("t4", "p", {
          status: "running",
          activityRunStatus: "running",
          activityRunStartedAt: tAct,
          goal: { objective: "Reach 100% pass rate", status: "active" },
        }),
      ),
    ).toEqual({
      kind: "goal",
      label: "Goal",
      startedAtMs: Date.parse(tAct),
      attentionCount: 0,
    });

    // 5. working (starting / running / waiting without blockedOnThreadWait)
    expect(
      resolveThreadCardStatus(
        makeThread("t5", "p", {
          status: "running",
          activityRunStatus: "running",
          activityRunStartedAt: tAct,
        }),
      ),
    ).toEqual({
      kind: "working",
      label: "Working",
      startedAtMs: Date.parse(tAct),
      attentionCount: 0,
    });

    // 6a. waiting (blockedOnThreadWait takes precedence over running)
    expect(
      resolveThreadCardStatus(
        makeThread("t6a", "p", {
          status: "running",
          activityRunStatus: "running",
          activityRunStartedAt: tAct,
          blockedOnThreadWait: true,
        }),
      ),
    ).toEqual({
      kind: "waiting",
      label: "Waiting",
      startedAtMs: Date.parse(tAct),
      attentionCount: 0,
    });

    // 6b. waiting (pendingBackgroundTasks uses latestRunCompletedAt ?? activityRunStartedAt)
    expect(
      resolveThreadCardStatus(
        makeThread("t6b", "p", {
          status: "completed",
          activityRunStatus: null,
          latestRunCompletedAt: tDone,
          activityRunStartedAt: tAct,
          pendingBackgroundTasks: [{ kind: "background_task", taskId: "bg-1" }],
        }),
      ),
    ).toEqual({
      kind: "waiting",
      label: "Waiting",
      startedAtMs: Date.parse(tDone),
      attentionCount: 0,
    });

    const blocked = makeThread("blocked", "p", {
      status: "completed",
      pendingBackgroundTasks: [
        {
          taskId: "second",
          kind: "command",
          awaited: true,
          needsUserAction: true,
          needsUserActionAt: tDone,
        },
        {
          taskId: "first",
          kind: "monitor",
          awaited: true,
          needsUserAction: true,
          needsUserActionAt: tAct,
        },
      ],
    });
    expect(resolveThreadCardStatus(blocked)).toEqual({
      kind: "input",
      label: "Input",
      startedAtMs: Date.parse(tAct),
      attentionCount: 2,
    });
    expect(resolveThreadCardStatus({ ...blocked, activityRunStatus: "running" }).kind).toBe(
      "working",
    );
    expect(resolveThreadCardStatus({ ...blocked, status: "preparing" }).kind).toBe("preparing");
    expect(resolveThreadCardStatus({ ...blocked, activityRunStatus: "waiting" }).kind).toBe(
      "input",
    );
    expect(resolveThreadCardStatus({ ...blocked, pendingOperatorActionCount: 1 }).kind).toBe(
      "approval",
    );

    // 7. limited
    expect(
      resolveThreadCardStatus(
        makeThread("t7", "p", {
          status: "failed",
          lastErrorClass: "usage_limit",
        }),
      ),
    ).toEqual({
      kind: "limited",
      label: "Limited",
      startedAtMs: null,
      attentionCount: 0,
    });

    // 8. failed
    expect(
      resolveThreadCardStatus(
        makeThread("t8", "p", {
          status: "failed",
          lastErrorClass: "provider_error",
        }),
      ),
    ).toEqual({
      kind: "failed",
      label: "Failed",
      startedAtMs: null,
      attentionCount: 0,
    });

    // 9. done when latestRunCompletedAt > lastVisitedAt
    expect(
      resolveThreadCardStatus(
        makeThread("t9", "p", {
          status: "completed",
          latestRunCompletedAt: tDone,
          lastVisitedAt: tVisitOld,
        }),
      ),
    ).toEqual({
      kind: "done",
      label: "Done",
      startedAtMs: null,
      attentionCount: 0,
    });

    // 9b. options.lastVisitedAt overrides thread.lastVisitedAt -> clears done back to idle
    expect(
      resolveThreadCardStatus(
        makeThread("t9b", "p", {
          status: "completed",
          latestRunCompletedAt: tDone,
          lastVisitedAt: tVisitOld,
        }),
        { lastVisitedAt: tVisitNew },
      ),
    ).toEqual({
      kind: "idle",
      label: null,
      startedAtMs: null,
      attentionCount: 0,
    });

    // 10. idle when no visited watermark exists
    expect(
      resolveThreadCardStatus(
        makeThread("t10", "p", {
          status: "completed",
          latestRunCompletedAt: tDone,
          lastVisitedAt: null,
        }),
      ),
    ).toEqual({
      kind: "idle",
      label: null,
      startedAtMs: null,
      attentionCount: 0,
    });
  });

  it("selectFlatNavThreads keeps active threads in static order, filters by project and query, and never double-counts paged settled threads", () => {
    const projA = makeProject("proj-a", "Alpha");
    const projB = makeProject("proj-b", "Beta");

    let state = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 50,
        projects: [projA, projB],
        threads: [
          makeThread("act-old", "proj-a", {
            title: "Older Active",
            createdAt: "2026-11-27T09:00:00.000Z",
            updatedAt: "2026-11-27T14:00:00.000Z",
          }),
          makeThread("act-new", "proj-b", {
            title: "Newer Active Auth",
            branch: "feat/oauth",
            createdAt: "2026-11-27T12:00:00.000Z",
            updatedAt: "2026-11-27T12:00:00.000Z",
          }),
          makeThread("delegated-child", "proj-a", {
            title: "Hidden Delegated",
            updatedAt: "2026-11-27T13:00:00.000Z",
            delegatedFrom: {
              environmentId: "env-local",
              threadId: "act-old",
              title: "Older Active",
            },
          }),
          makeThread("sub-child", "proj-a", {
            title: "Subagent needing approval",
            lineage: {
              parentThreadId: "act-old",
              relationshipToParent: "subagent",
              rootThreadId: "act-old",
            },
            pendingRuntimeRequest: {
              id: "req-sub",
              kind: "command",
              createdAt: "2026-11-27T12:00:00.000Z",
            },
            pendingOperatorActionCount: 1,
          }),
          makeThread("set-recent-a", "proj-a", {
            title: "Settled Recent Alpha",
            settledAt: "2026-11-26T12:00:00.000Z",
            updatedAt: "2026-11-26T12:00:00.000Z",
          }),
          makeThread("set-recent-b", "proj-b", {
            title: "Settled Auth Beta",
            settledAt: "2026-11-26T14:00:00.000Z",
            updatedAt: "2026-11-26T14:00:00.000Z",
          }),
        ],
        archivedThreads: [],
        olderSettled: {
          before: "2026-11-26T12:00:00.000Z",
          asOfSequence: 50,
          counts: [
            { projectId: "proj-a", count: 3 },
            { projectId: "proj-b", count: 2 },
          ],
        },
      },
    });

    const initialAll = selectFlatNavThreads(state);
    // Active threads stay in static creation order even when act-old has newer activity and a child approval pending.
    expect(initialAll.active.map((item) => item.thread.id)).toEqual(["act-new", "act-old"]);
    expect(initialAll.active[1]?.childNeedsApproval).toBe(true);
    expect(initialAll.active[1]?.pendingOperatorActionCount).toBe(1);
    expect(initialAll.settled.map((item) => item.thread.id)).toEqual([
      "set-recent-b",
      "set-recent-a",
    ]);
    expect(initialAll.unloadedSettledCount).toBe(5);
    expect(initialAll.settledTotalCount).toBe(7);

    // Scoped to proj-a: 1 loaded settled + 3 unloaded = 4 total.
    const projAOnly = selectFlatNavThreads(state, { projectFilterId: "proj-a" });
    expect(projAOnly.active.map((item) => item.thread.id)).toEqual(["act-old"]);
    expect(projAOnly.settled.map((item) => item.thread.id)).toEqual(["set-recent-a"]);
    expect(projAOnly.unloadedSettledCount).toBe(3);
    expect(projAOnly.settledTotalCount).toBe(4);

    // Paging in 2 older settled threads from proj-a (< before) MUST NOT double-count!
    state = applyOlderSettledThreadsPage(
      state,
      {
        snapshotSequence: 51,
        threads: [
          makeThread("set-old-a1", "proj-a", {
            title: "Older Settled A1",
            settledOverride: "settled",
            settledAt: "2026-11-25T10:00:00.000Z",
            updatedAt: "2026-11-25T10:00:00.000Z",
          }),
          makeThread("set-old-a2", "proj-a", {
            title: "Older Settled A2",
            settledOverride: "settled",
            settledAt: "2026-11-24T10:00:00.000Z",
            updatedAt: "2026-11-24T10:00:00.000Z",
          }),
        ],
        counts: [],
      },
      2,
    );

    const afterPageAll = selectFlatNavThreads(state);
    expect(afterPageAll.settled.map((item) => item.thread.id)).toEqual([
      "set-recent-b",
      "set-recent-a",
      "set-old-a1",
      "set-old-a2",
    ]);
    expect(afterPageAll.unloadedSettledCount).toBe(3);
    expect(afterPageAll.settledTotalCount).toBe(7);

    const afterPageProjA = selectFlatNavThreads(state, { projectFilterId: "proj-a" });
    expect(afterPageProjA.settled).toHaveLength(3);
    expect(afterPageProjA.unloadedSettledCount).toBe(1);
    expect(afterPageProjA.settledTotalCount).toBe(4);

    // Query filters across both active and settled cleanly.
    const queried = selectFlatNavThreads(state, { query: "auth" });
    expect(queried.active.map((item) => item.thread.id)).toEqual(["act-new"]);
    expect(queried.settled.map((item) => item.thread.id)).toEqual(["set-recent-b"]);
    expect(queried.settledTotalCount).toBe(1);
    expect(queried.unloadedSettledCount).toBe(3);
  });

  it("tracks per-project older settled cursors independently so exhausting Project A keeps Project B pageable", () => {
    const projA = makeProject("proj-a", "Alpha");
    const projB = makeProject("proj-b", "Beta");
    const cut = "2026-11-26T12:00:00.000Z";

    let state = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 60,
        projects: [projA, projB],
        threads: [],
        archivedThreads: [],
        olderSettled: {
          before: cut,
          asOfSequence: 60,
          counts: [
            { projectId: "proj-a", count: 3 },
            { projectId: "proj-b", count: 2 },
          ],
        },
      },
    });

    expect(selectOlderSettledCursorForScope(state, null)).toEqual({ settledAt: cut });
    expect(selectOlderSettledCursorForScope(state, "proj-a")).toEqual({ settledAt: cut });
    expect(selectOlderSettledCursorForScope(state, "proj-b")).toEqual({ settledAt: cut });

    // Exhaust Project A (3 threads < limit 25).
    state = applyOlderSettledThreadsPage(
      state,
      {
        snapshotSequence: 61,
        threads: [
          makeThread("old-a1", "proj-a", {
            settledOverride: "settled",
            settledAt: "2026-11-25T12:00:00.000Z",
          }),
          makeThread("old-a2", "proj-a", {
            settledOverride: "settled",
            settledAt: "2026-11-24T12:00:00.000Z",
          }),
          makeThread("old-a3", "proj-a", {
            settledOverride: "settled",
            settledAt: "2026-11-23T12:00:00.000Z",
          }),
        ],
        counts: [],
      },
      25,
      ["proj-a"],
    );

    expect(selectOlderSettledCursorForScope(state, "proj-a")).toBeNull();
    expect(selectOlderSettledCursorForScope(state, "proj-b")).toEqual({ settledAt: cut });
    expect(selectOlderSettledCursorForScope(state, null)).toEqual({ settledAt: cut });
    expect(selectFlatNavThreads(state, { projectFilterId: "proj-a" }).unloadedSettledCount).toBe(0);
    expect(selectFlatNavThreads(state, { projectFilterId: "proj-b" }).unloadedSettledCount).toBe(2);

    // Exhaust Project B (2 threads < limit 25).
    state = applyOlderSettledThreadsPage(
      state,
      {
        snapshotSequence: 62,
        threads: [
          makeThread("old-b1", "proj-b", {
            settledOverride: "settled",
            settledAt: "2026-11-25T09:00:00.000Z",
          }),
          makeThread("old-b2", "proj-b", {
            settledOverride: "settled",
            settledAt: "2026-11-24T09:00:00.000Z",
          }),
        ],
        counts: [],
      },
      25,
      ["proj-b"],
    );

    expect(selectOlderSettledCursorForScope(state, "proj-b")).toBeNull();
    expect(selectFlatNavThreads(state, { projectFilterId: "proj-b" }).unloadedSettledCount).toBe(0);
    expect(selectFlatNavThreads(state).unloadedSettledCount).toBe(0);
  });

  it("matches exact isOlderSettledThreadShell semantics and clamps exhausted scopes against phantom counts", () => {
    const projA = makeProject("proj-a", "Alpha");
    const cut = "2026-11-26T12:00:00.000Z";

    let state = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 70,
        projects: [projA],
        threads: [
          // Settled without settledOverride="settled" must NOT subtract from olderSettled.counts.
          makeThread("legacy-settled", "proj-a", {
            settledOverride: null,
            settledAt: "2026-11-25T10:00:00.000Z",
            updatedAt: "2026-11-25T10:00:00.000Z",
          }),
          // Settled with settledAt=null must NOT subtract from olderSettled.counts.
          makeThread("override-only-settled", "proj-a", {
            settledOverride: "settled",
            settledAt: null,
            updatedAt: "2026-11-25T08:00:00.000Z",
          }),
        ],
        archivedThreads: [],
        olderSettled: {
          before: cut,
          asOfSequence: 70,
          counts: [{ projectId: "proj-a", count: 2 }],
        },
      },
    });

    const beforeExhaust = selectFlatNavThreads(state, { projectFilterId: "proj-a" });
    expect(beforeExhaust.settled).toHaveLength(2);
    expect(beforeExhaust.unloadedSettledCount).toBe(2);
    expect(beforeExhaust.settledTotalCount).toBe(4);

    // Even if server reported count=2 but only 1 thread is returned (phantom count), exhausting clamps unloaded to 0.
    state = applyOlderSettledThreadsPage(
      state,
      {
        snapshotSequence: 71,
        threads: [
          makeThread("real-older-1", "proj-a", {
            settledOverride: "settled",
            settledAt: "2026-11-24T10:00:00.000Z",
          }),
        ],
        counts: [],
      },
      25,
      ["proj-a"],
    );

    const afterExhaust = selectFlatNavThreads(state, { projectFilterId: "proj-a" });
    expect(afterExhaust.settled).toHaveLength(3);
    expect(afterExhaust.unloadedSettledCount).toBe(0);
    expect(afterExhaust.settledTotalCount).toBe(3);
  });

  it("promotes running parent card to Input with attentionCount >= 1 when a child subagent needs user_input", () => {
    const tAct = "2026-11-27T10:00:00.000Z";
    const projA = makeProject("proj-a", "Alpha");
    const parent = makeThread("root-running", "proj-a", {
      status: "running",
      activityRunStatus: "running",
      activityRunStartedAt: tAct,
    });
    const childInput = makeThread("sub-input", "proj-a", {
      lineage: {
        parentThreadId: "root-running",
        relationshipToParent: "subagent",
        rootThreadId: "root-running",
      },
      pendingRuntimeRequest: {
        id: "req-user-input",
        kind: "user_input",
        createdAt: tAct,
      },
      pendingOperatorActionCount: 1,
    });

    const state = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 80,
        projects: [projA],
        threads: [parent, childInput],
        archivedThreads: [],
      },
    });

    const flat = selectFlatNavThreads(state);
    expect(flat.active[0]?.childNeedsApproval).toBe(false);
    expect(flat.active[0]?.childNeedsInput).toBe(true);
    expect(flat.active[0]?.pendingOperatorActionCount).toBe(1);

    expect(
      resolveThreadCardStatus(parent, {
        childNeedsInput: true,
        childPendingCount: 1,
      }),
    ).toEqual({
      kind: "input",
      label: "Input",
      startedAtMs: Date.parse(tAct),
      attentionCount: 1,
    });

    // Approval still beats Input when both exist on children.
    expect(
      resolveThreadCardStatus(parent, {
        childNeedsApproval: true,
        childNeedsInput: true,
        childPendingCount: 2,
      }),
    ).toEqual({
      kind: "approval",
      label: "Approval",
      startedAtMs: Date.parse(tAct),
      attentionCount: 2,
    });

    // Nested child with paused_task propagates childHasPausedTask (not childNeedsApproval).
    const childPaused = makeThread("child-paused", "proj-a", {
      lineage: {
        parentThreadId: "root-running",
        relationshipToParent: "subagent",
        rootThreadId: "root-running",
      },
      pendingOperatorActionCount: 1,
      pendingOperatorActions: [
        {
          kind: "paused_task",
          id: "sub-nested-1",
          summary: "Delegated task paused",
          createdAt: tAct,
        },
      ],
    });
    const pausedState = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 81,
        projects: [projA],
        threads: [parent, childPaused],
        archivedThreads: [],
      },
    });
    const pausedFlat = selectFlatNavThreads(pausedState);
    expect(pausedFlat.active[0]?.childNeedsApproval).toBe(false);
    expect(pausedFlat.active[0]?.childNeedsInput).toBe(false);
    expect(pausedFlat.active[0]?.childHasPausedTask).toBe(true);
    expect(
      resolveThreadCardStatus(parent, {
        childHasPausedTask: true,
        childPendingCount: 1,
      }),
    ).toEqual({
      kind: "paused",
      label: "Paused",
      startedAtMs: Date.parse(tAct),
      attentionCount: 1,
    });
  });

  it("resets older-settled cursors when a resync snapshot shifts the cutoff or grows counts, recovering all 105 threads without skipping newly-cut-off rows", () => {
    const projA = makeProject("proj-a", "Alpha");
    const projB = makeProject("proj-b", "Beta");
    const baseMs = Date.parse("2026-11-01T00:00:00.000Z");

    // 105 total settled threads ordered oldest (1) to newest (105); 75 exist initially, 30 settle later.
    const allSettled: WireOrchestrationV2ThreadShell[] = Array.from({ length: 105 }, (_, idx) => {
      const n = idx + 1;
      const projectId = n % 3 === 0 ? "proj-b" : "proj-a";
      const ts = new Date(baseMs + n * 60_000).toISOString();
      return makeThread(`s-${String(n).padStart(3, "0")}`, projectId, {
        title: `Settled ${n}`,
        settledOverride: "settled",
        settledAt: ts,
        updatedAt: ts,
      });
    });

    const queryServerOlder = (
      dataset: ReadonlyArray<WireOrchestrationV2ThreadShell>,
      before: { readonly settledAt: string; readonly threadId?: string },
      limit: number,
      projectIds?: ReadonlyArray<string>,
    ) => {
      const scope = projectIds ? new Set(projectIds) : null;
      return dataset
        .filter((thread) => {
          if (scope !== null && !scope.has(thread.projectId)) return false;
          const settledAt = thread.settledAt!;
          if (settledAt < before.settledAt) return true;
          if (settledAt === before.settledAt && before.threadId !== undefined) {
            return thread.id < before.threadId;
          }
          return false;
        })
        .toSorted(
          (left, right) =>
            right.settledAt!.localeCompare(left.settledAt!) || right.id.localeCompare(left.id),
        )
        .slice(0, limit);
    };

    const countOlder = (
      dataset: ReadonlyArray<WireOrchestrationV2ThreadShell>,
      beforeIso: string,
    ) => {
      const counts = new Map<string, number>();
      for (const thread of dataset) {
        if (thread.settledAt! < beforeIso) {
          counts.set(thread.projectId, (counts.get(thread.projectId) ?? 0) + 1);
        }
      }
      return [...counts.entries()].map(([projectId, count]) => ({ projectId, count }));
    };

    // Snapshot 1: first 75 threads exist; snapshot sends newest 25 (s-051..s-075), cutoff = s-051.
    const initial75 = allSettled.slice(0, 75);
    const snap1Recent = initial75.slice(50);
    const cut1 = snap1Recent[0]!.settledAt!;
    let state = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 100,
        projects: [projA, projB],
        threads: snap1Recent,
        archivedThreads: [],
        olderSettled: {
          before: cut1,
          asOfSequence: 100,
          counts: countOlder(initial75, cut1),
        },
      },
    });

    // Page 25 older rows in Project A (leaving its cursor older than cut1).
    const cursorA1 = selectOlderSettledCursorForScope(state, "proj-a")!;
    const pageA1 = queryServerOlder(initial75, cursorA1, 25, ["proj-a"]);
    expect(pageA1).toHaveLength(25);
    state = applyOlderSettledThreadsPage(
      state,
      { snapshotSequence: 101, threads: pageA1, counts: [] },
      25,
      ["proj-a"],
    );
    expect(selectOlderSettledCursorForScope(state, "proj-a")).toEqual({
      settledAt: pageA1.at(-1)!.settledAt!,
      threadId: pageA1.at(-1)!.id,
    });

    // 30 more threads settle (s-076..s-105); resync snapshot sends newest 25 (s-081..s-105), cutoff shifts to cut2!
    const snap2Recent = allSettled.slice(80);
    const cut2 = snap2Recent[0]!.settledAt!;
    expect(cut2 > cut1).toBe(true);
    state = applyShellStreamItem(state, {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 200,
        projects: [projA, projB],
        threads: snap2Recent,
        archivedThreads: [],
        olderSettled: {
          before: cut2,
          asOfSequence: 200,
          counts: countOlder(allSettled, cut2),
        },
      },
    });

    // Only paged rows survive the cutoff shift. Formerly recent rows need a fresh page.
    expect(state.olderSettledCursor).toEqual({ settledAt: cut2 });
    expect(state.olderSettledCursorsByProjectId).toEqual({});
    expect(state.threadsById[pageA1[0]!.id]).toBeDefined();
    expect(state.threadsById[snap1Recent[0]!.id]).toBeUndefined();

    // Exhaust Project A from the reset cursor -> recovers all newly-cut-off + oldest Project A rows.
    let seq = 201;
    for (;;) {
      const nextCursor = selectOlderSettledCursorForScope(state, "proj-a");
      if (nextCursor === null) break;
      const page = queryServerOlder(allSettled, nextCursor, 25, ["proj-a"]);
      state = applyOlderSettledThreadsPage(
        state,
        { snapshotSequence: seq++, threads: page, counts: [] },
        25,
        ["proj-a"],
      );
    }
    expect(selectFlatNavThreads(state, { projectFilterId: "proj-a" }).unloadedSettledCount).toBe(0);

    // Exhaust All projects -> recovers all 105 settled threads with 0 remaining!
    for (;;) {
      const nextCursor = selectOlderSettledCursorForScope(state, null);
      if (nextCursor === null) break;
      const page = queryServerOlder(allSettled, nextCursor, 25);
      state = applyOlderSettledThreadsPage(
        state,
        { snapshotSequence: seq++, threads: page, counts: [] },
        25,
      );
    }

    const finalAll = selectFlatNavThreads(state);
    expect(finalAll.settled).toHaveLength(105);
    expect(finalAll.unloadedSettledCount).toBe(0);
    expect(finalAll.settledTotalCount).toBe(105);

    // Even when `before` stays identical, an increased project count resets the affected cursor.
    state = applyShellStreamItem(state, {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 300,
        projects: [projA, projB],
        threads: snap2Recent,
        archivedThreads: [],
        olderSettled: {
          before: cut2,
          asOfSequence: 300,
          counts: countOlder(allSettled, cut2).map((entry) =>
            entry.projectId === "proj-b" ? { ...entry, count: entry.count + 1 } : entry,
          ),
        },
      },
    });
    expect(selectOlderSettledCursorForScope(state, null)).toEqual({ settledAt: cut2 });
    expect(selectOlderSettledCursorForScope(state, "proj-b")).toEqual({ settledAt: cut2 });
    expect(selectOlderSettledCursorForScope(state, "proj-a")).toBeNull();
  });

  it("normalizes multi-project scope keys unambiguously without comma collisions and advances multi-project cursors consistently", () => {
    expect(olderSettledScopeKey(undefined)).toBeNull();
    expect(olderSettledScopeKey([])).toBeNull();
    expect(olderSettledScopeKey(["proj-a"])).toBe('["proj-a"]');
    expect(olderSettledScopeKey(["proj-b", "proj-a", "proj-a"])).toBe('["proj-a","proj-b"]');
    expect(olderSettledScopeKey(["a,b"])).not.toBe(olderSettledScopeKey(["a", "b"]));

    const cut = "2026-11-26T12:00:00.000Z";
    let state = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 90,
        projects: [
          makeProject("proj-a", "Alpha"),
          makeProject("proj-b", "Beta"),
          makeProject("proj-a,proj-b", "Comma Project"),
        ],
        threads: [],
        archivedThreads: [],
        olderSettled: {
          before: cut,
          asOfSequence: 90,
          counts: [
            { projectId: "proj-a", count: 2 },
            { projectId: "proj-b", count: 1 },
            { projectId: "proj-a,proj-b", count: 1 },
          ],
        },
      },
    });

    expect(selectOlderSettledCursorForScope(state, ["proj-b", "proj-a"])).toEqual({
      settledAt: cut,
    });

    state = applyOlderSettledThreadsPage(
      state,
      {
        snapshotSequence: 91,
        threads: [
          makeThread("m-1", "proj-a", {
            settledOverride: "settled",
            settledAt: "2026-11-25T10:00:00.000Z",
          }),
          makeThread("m-2", "proj-b", {
            settledOverride: "settled",
            settledAt: "2026-11-24T10:00:00.000Z",
          }),
        ],
        counts: [],
      },
      2,
      ["proj-a", "proj-b"],
    );

    expect(selectOlderSettledCursorForScope(state, ["proj-b", "proj-a"])).toEqual({
      settledAt: "2026-11-24T10:00:00.000Z",
      threadId: "m-2",
    });

    state = applyOlderSettledThreadsPage(
      state,
      {
        snapshotSequence: 92,
        threads: [
          makeThread("m-3", "proj-a", {
            settledOverride: "settled",
            settledAt: "2026-11-23T10:00:00.000Z",
          }),
        ],
        counts: [],
      },
      2,
      ["proj-b", "proj-a"],
    );

    expect(selectOlderSettledCursorForScope(state, ["proj-a", "proj-b"])).toBeNull();
    // Exhausting ["proj-a", "proj-b"] MUST NOT suppress single project ID "proj-a,proj-b"!
    expect(selectOlderSettledCursorForScope(state, "proj-a,proj-b")).toEqual({
      settledAt: cut,
    });
  });

  it("selects W3 child pendingOperatorActions (including secrets) with fallback to pendingRuntimeRequest and excludes parent-audience actions", () => {
    const state = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 95,
        projects: [makeProject("proj-a", "Alpha")],
        threads: [
          makeThread("root-1", "proj-a"),
          makeThread("sub-w3", "proj-a", {
            title: "Child W3",
            lineage: {
              parentThreadId: "root-1",
              relationshipToParent: "subagent",
              rootThreadId: "root-1",
            },
            pendingRuntimeRequest: {
              id: "req-w3-app",
              kind: "command",
              createdAt: "2026-11-27T10:01:00.000Z",
            },
            pendingOperatorActionCount: 2,
            pendingOperatorActions: [
              {
                kind: "approval",
                id: "req-w3-app",
                summary: "Run pnpm build",
                createdAt: "2026-11-27T10:01:00.000Z",
              },
              {
                kind: "secret",
                id: "sec-w3-token",
                summary: "NPM_TOKEN",
                createdAt: "2026-11-27T10:02:00.000Z",
              },
            ],
          }),
          makeThread("sub-parent-only", "proj-a", {
            title: "Child Asking Parent",
            lineage: {
              parentThreadId: "root-1",
              relationshipToParent: "subagent",
              rootThreadId: "root-1",
            },
            pendingRuntimeRequest: {
              id: "req-parent-q",
              kind: "user_input",
              createdAt: "2026-11-27T10:00:30.000Z",
            },
            pendingOperatorActionCount: 0,
            pendingOperatorActions: [],
          }),
          makeThread("sub-parent-only-omitted-list", "proj-a", {
            title: "Child Asking Parent (Omitted List)",
            lineage: {
              parentThreadId: "root-1",
              relationshipToParent: "subagent",
              rootThreadId: "root-1",
            },
            pendingRuntimeRequest: {
              id: "req-parent-q-omitted",
              kind: "user_input",
              createdAt: "2026-11-27T10:00:45.000Z",
            },
            pendingOperatorActionCount: 0,
          }),
          (() => {
            const { pendingOperatorActionCount: _omit, ...legacyThread } = makeThread(
              "sub-legacy",
              "proj-a",
              {
                title: "Child Legacy",
                lineage: {
                  parentThreadId: "root-1",
                  relationshipToParent: "subagent",
                  rootThreadId: "root-1",
                },
                pendingRuntimeRequest: {
                  id: "req-legacy-q",
                  kind: "user_input",
                  createdAt: "2026-11-27T10:03:00.000Z",
                },
              },
            );
            return legacyThread;
          })(),
        ],
        archivedThreads: [],
      },
    });

    const counts = indexChildNeedsYouCounts(state.threadsById);
    expect(counts.get("root-1")).toBe(3);
    expect(counts.size).toBe(1);
    const removed = applyShellStreamItem(state, {
      kind: "thread.removed",
      threadId: "sub-w3",
      location: "active",
      sequence: 96,
    });
    expect(indexChildNeedsYouCounts(removed.threadsById).get("root-1")).toBe(1);
    expect(indexChildNeedsYouCounts(state.threadsById)).toBe(counts);

    // W3 pendingOperatorActions exposes approval + secret, ignores parent-only, and falls back for legacy child.
    expect(selectChildPendingOperatorActionsForRoot(state, "root-1")).toEqual([
      {
        threadId: "sub-w3",
        title: "Child W3",
        kind: "approval",
        id: "req-w3-app",
        summary: "Run pnpm build",
        createdAt: "2026-11-27T10:01:00.000Z",
        request: {
          id: "req-w3-app",
          kind: "command",
          createdAt: "2026-11-27T10:01:00.000Z",
        },
      },
      {
        threadId: "sub-w3",
        title: "Child W3",
        kind: "secret",
        id: "sec-w3-token",
        summary: "NPM_TOKEN",
        createdAt: "2026-11-27T10:02:00.000Z",
        request: null,
      },
      {
        threadId: "sub-legacy",
        title: "Child Legacy",
        kind: "question",
        id: "req-legacy-q",
        summary: "Question awaiting response",
        createdAt: "2026-11-27T10:03:00.000Z",
        request: {
          id: "req-legacy-q",
          kind: "user_input",
          createdAt: "2026-11-27T10:03:00.000Z",
        },
      },
    ]);
  });

  it("surfaces a child request the capped action list left out", () => {
    const listed = Array.from({ length: 8 }, (_, index) => ({
      kind: "paused_task" as const,
      id: `task-${index}`,
      summary: "Delegated task paused",
      createdAt: `2026-11-27T10:00:0${index}.000Z`,
    }));
    const request = {
      id: "req-late",
      kind: "command" as const,
      createdAt: "2026-11-27T10:05:00.000Z",
    };
    const child = makeThread("child", "proj-1", {
      title: "Worker",
      lineage: {
        parentThreadId: "root-1",
        relationshipToParent: "subagent",
        rootThreadId: "root-1",
      },
      pendingRuntimeRequest: request,
      pendingOperatorActions: listed,
      pendingOperatorActionCount: 12,
    });
    const shellOf = (thread: WireOrchestrationV2ThreadShell) => ({
      ...createInitialShellState(),
      threadsById: { "root-1": makeThread("root-1", "proj-1"), child: thread },
    });
    const state = shellOf(child);
    const expected = {
      threadId: "child",
      title: "Worker",
      kind: "approval",
      id: "req-late",
      summary: "Approval required",
      createdAt: request.createdAt,
      request,
    };
    expect(selectChildPendingOperatorActionsForRoot(state, "root-1")).toEqual([expected]);
    expect(deriveAttentionInbox(state).filter((row) => row.action?.id === "req-late")).toHaveLength(
      1,
    );
    expect(indexChildNeedsYouCounts(state.threadsById).get("root-1")).toBe(12);
    expect(selectFlatNavThreads(state).active[0]?.childNeedsApproval).toBe(true);

    // A listed request is never repeated, and a parent-audience question never surfaces.
    const withListed = shellOf({
      ...child,
      pendingOperatorActions: [
        ...listed.slice(1),
        { ...listed[0]!, kind: "approval", id: "req-late", summary: "Run pnpm build" },
      ],
    });
    expect(
      selectChildPendingOperatorActionsForRoot(withListed, "root-1").map(({ summary }) => summary),
    ).toEqual(["Run pnpm build"]);
    const question = shellOf({
      ...child,
      pendingRuntimeRequest: { ...request, kind: "user_input" },
    });
    expect(selectChildPendingOperatorActionsForRoot(question, "root-1")).toEqual([]);
  });

  it("copies the archive only when an active update takes a thread out of it", () => {
    const state = {
      ...createInitialShellState(),
      archivedThreadsById: { old: makeThread("old", "proj-1"), kept: makeThread("kept", "proj-1") },
    };
    const update = (id: string) =>
      applyShellStreamItem(state, {
        kind: "thread.updated",
        sequence: 1,
        location: "active",
        thread: makeThread(id, "proj-1"),
      });
    expect(update("new").archivedThreadsById).toBe(state.archivedThreadsById);
    expect(Object.keys(update("old").archivedThreadsById)).toEqual(["kept"]);
  });

  it("pins the global, then every project Chief of Staff above all other threads", () => {
    const rows = [
      makeThread("a-new", "proj-a", { createdAt: "2026-11-27T12:00:00.000Z" }),
      makeThread("a-lead", "proj-a", { activeOrderKey: "0a" }),
      makeThread("a-chief", "proj-a", { activeOrderKey: "zz", chiefOfStaffScope: "project" }),
      makeThread("b-keyed", "proj-b", { activeOrderKey: "mb" }),
      makeThread("b-chief", "proj-b", { activeOrderKey: "tb", chiefOfStaffScope: "project" }),
      makeThread("b-global", "proj-b", { activeOrderKey: "yy", chiefOfStaffScope: "global" }),
    ];
    const order = (threads: typeof rows, projectFilterId: string | null) =>
      selectFlatNavThreads(
        {
          ...createInitialShellState(),
          projectsById: {
            "proj-a": makeProject("proj-a", "A"),
            "proj-b": makeProject("proj-b", "B"),
          },
          threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
        },
        { projectFilterId },
      ).active.map((item) => item.thread.id);

    // Every rotation, forwards and reversed: an intransitive comparator depends on input order.
    for (let shift = 0; shift < rows.length; shift += 1) {
      const rotated = [...rows.slice(shift), ...rows.slice(0, shift)];
      for (const input of [rotated, rotated.toReversed()]) {
        expect(order(input, null)).toEqual([
          "b-global",
          "b-chief",
          "a-chief",
          "a-lead",
          "a-new",
          "b-keyed",
        ]);
        // The global role stays in reach from every project filter.
        expect(order(input, "proj-a")).toEqual(["b-global", "a-chief", "a-lead", "a-new"]);
        expect(order(input, "proj-b")).toEqual(["b-global", "b-chief", "b-keyed"]);
      }
    }
  });

  it("keeps an active Global Chief of Staff under a foreign project filter without skewing settled counts", () => {
    const globalChief = makeThread("b-global", "proj-b", {
      title: "Fleet command",
      chiefOfStaffScope: "global",
    });
    const select = (
      chief: typeof globalChief,
      options: { readonly query?: string; readonly hostArchived?: boolean } = {},
    ) => {
      const threads = [
        chief,
        makeThread("a-lead", "proj-a", { title: "Atlas lead" }),
        makeThread("a-old", "proj-a", { settledAt: "2026-11-27T12:00:00.000Z" }),
        makeThread("b-chief", "proj-b", { chiefOfStaffScope: "project" }),
        makeThread("b-old", "proj-b", { settledAt: "2026-11-27T12:00:00.000Z" }),
      ];
      const { hostArchived = false, query = "" } = options;
      const result = selectFlatNavThreads(
        {
          ...createInitialShellState(),
          projectsById: {
            "proj-a": makeProject("proj-a", "A"),
            "proj-b": {
              ...makeProject("proj-b", "B"),
              ...(hostArchived ? { archivedAt: "2026-11-27T12:00:00.000Z" } : {}),
            },
          },
          threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
        },
        { projectFilterId: "proj-a", query },
      );
      return {
        active: result.active.map((item) => item.thread.id),
        settled: result.settled.map((item) => item.thread.id),
        settledTotalCount: result.settledTotalCount,
        unloadedSettledCount: result.unloadedSettledCount,
      };
    };
    const counts = { settledTotalCount: 1, unloadedSettledCount: 0 };

    expect(select(globalChief)).toEqual({
      active: ["b-global", "a-lead"],
      settled: ["a-old"],
      ...counts,
    });
    expect(select(globalChief, { hostArchived: true }).active).toEqual(["a-lead"]);
    expect(select(globalChief, { query: "atlas" }).active).toEqual(["a-lead"]);
    expect(select(globalChief, { query: "fleet" }).active).toEqual(["b-global"]);
    // Settled, it is history of its own project and never leaks into another one's shelf.
    expect(select({ ...globalChief, settledAt: "2026-11-27T13:00:00.000Z" })).toEqual({
      active: ["a-lead"],
      settled: ["a-old"],
      ...counts,
    });
  });

  it("finds the thread that would lose the Chief of Staff role", () => {
    const threadsById = Object.fromEntries(
      [
        makeThread("a-chief", "proj-a", { chiefOfStaffScope: "project" }),
        makeThread("a-plain", "proj-a"),
        makeThread("b-plain", "proj-b"),
        makeThread("b-archived", "proj-b", {
          chiefOfStaffScope: "project",
          archivedAt: "2026-11-27T12:00:00.000Z",
        }),
        makeThread("b-global", "proj-b", { chiefOfStaffScope: "global" }),
      ].map((thread) => [thread.id, thread]),
    );
    const holder = (id: string, scope: "project" | "global") =>
      findOtherChiefOfStaff(threadsById, threadsById[id]!, scope)?.id ?? null;
    expect(holder("a-plain", "project")).toBe("a-chief");
    expect(holder("a-chief", "project")).toBeNull();
    expect(holder("b-plain", "project")).toBeNull();
    expect(holder("a-plain", "global")).toBe("b-global");
    expect(holder("b-global", "global")).toBeNull();
  });

  it("orders active threads by activeOrderKey and unsettledAt/createdAt without jumping on updatedAt bumps", () => {
    const proj = makeProject("proj-1", "Hobotnica");
    let state = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 10,
        projects: [proj],
        threads: [
          makeThread("t-keyed-second", "proj-1", {
            activeOrderKey: "rb",
            createdAt: "2026-11-27T04:00:00.000Z",
            updatedAt: "2026-11-27T20:00:00.000Z",
          }),
          makeThread("t-keyed-first", "proj-1", {
            activeOrderKey: "hb",
            createdAt: "2026-11-27T01:00:00.000Z",
            updatedAt: "2026-11-27T02:00:00.000Z",
          }),
          makeThread("t-unsettled", "proj-1", {
            createdAt: "2026-11-26T01:00:00.000Z",
            unsettledAt: "2026-11-27T15:00:00.000Z",
            updatedAt: "2026-11-27T15:00:00.000Z",
          }),
          makeThread("t-new", "proj-1", {
            createdAt: "2026-11-27T12:00:00.000Z",
            updatedAt: "2026-11-27T12:00:00.000Z",
          }),
        ],
        archivedThreads: [],
      },
    });

    expect(selectFlatNavThreads(state).active.map((item) => item.thread.id)).toEqual([
      "t-unsettled",
      "t-new",
      "t-keyed-first",
      "t-keyed-second",
    ]);

    // A new turn bumping updatedAt on t-keyed-second must not move it.
    state = applyShellStreamItem(state, {
      kind: "thread.updated",
      sequence: 11,
      location: "active",
      thread: {
        ...state.threadsById["t-keyed-second"]!,
        updatedAt: "2026-11-28T10:00:00.000Z",
        status: "running",
      },
    });
    expect(selectFlatNavThreads(state).active.map((item) => item.thread.id)).toEqual([
      "t-unsettled",
      "t-new",
      "t-keyed-first",
      "t-keyed-second",
    ]);

    // Optimistic orderKeyOverrides move threads immediately without mutating shell state.
    expect(
      selectFlatNavThreads(state, {
        orderKeyOverrides: {
          "t-keyed-second": "db",
        },
      }).active.map((item) => item.thread.id),
    ).toEqual(["t-unsettled", "t-new", "t-keyed-second", "t-keyed-first"]);
  });

  it("does not subtract older settled Chief of Staff threads from unloadedSettledCount", () => {
    const state = applyShellStreamItem(createInitialShellState(), {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 12,
        projects: [makeProject("proj-1", "Hobotnica")],
        threads: [
          makeThread("t-cos-old-settled", "proj-1", {
            chiefOfStaffScope: "project",
            settledOverride: "settled",
            settledAt: "2026-11-20T00:00:00.000Z",
          }),
          makeThread("t-plain-old-settled", "proj-1", {
            settledOverride: "settled",
            settledAt: "2026-11-21T00:00:00.000Z",
          }),
        ],
        archivedThreads: [],
        olderSettled: {
          before: "2026-11-25T00:00:00.000Z",
          asOfSequence: 12,
          counts: [{ projectId: "proj-1", count: 3 }],
        },
      },
    });
    const result = selectFlatNavThreads(state, { projectFilterId: "proj-1" });
    // Only the plain older settled thread subtracts from the server's count (3 - 1 = 2).
    expect(result.unloadedSettledCount).toBe(2);
    expect(result.settledTotalCount).toBe(4);
  });
});
