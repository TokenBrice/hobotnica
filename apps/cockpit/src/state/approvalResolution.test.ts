import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2RuntimeRequest,
  WireOrchestrationV2Subagent,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2UserInputRequestTurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { sourceText } from "../i18n/index.ts";
import type { AttentionInboxRow } from "./attentionInbox.ts";
import { createInitialShellState, type ChildPendingOperatorAction } from "./shellReducer.ts";
import { createInitialActiveThreadState } from "./threadSync.ts";
import {
  makeProjection as makeFixtureProjection,
  makeThreadShell,
} from "../testUtils/cockpitFixtures.ts";
import {
  APPROVAL_KIND_LABEL,
  buildApprovalSignature,
  confirmsReview,
  deriveRuntimeRequestTurnItemId,
  findApprovalItem,
  formatAttentionActionKindLabel,
  formatTrayCardKindLabel,
  indexApprovalItems,
  isAwaitingRequestSync,
  isRequestSynchronized,
  isSafeInlineApproval,
  isCheckCurrent,
  matchesReviewedTarget,
  reconcileChecks,
  resolveChildActionItemId,
  resolveInlineApproval,
  retainReviews,
  reviewApproval,
  toCardRuntimeRequest,
  toChildCardRuntimeRequest,
  toStrikeApprovalKind,
} from "./approvalResolution.ts";
import { assertRequestsSynchronized } from "./store/warmRootCache.ts";

function makeApprovalItem(
  overrides: Partial<WireOrchestrationV2ApprovalRequestTurnItem> = {},
): WireOrchestrationV2ApprovalRequestTurnItem {
  return {
    type: "approval_request",
    id: "item-1",
    runId: "run-1",
    status: "waiting",
    startedAt: "2026-04-01T10:00:00.000Z",
    updatedAt: "2026-04-01T10:00:00.000Z",
    threadId: "thread-1",
    title: "Run tests",
    requestId: "req-1",
    nodeId: "node-1",
    providerTurnId: "pturn-1",
    providerThreadId: "pthread-1",
    completedAt: null,
    ordinal: 1,
    nativeItemRef: null,
    parentItemId: null,
    requestKind: "command",
    prompt: "vp test run",
    options: [
      { decision: "accept", label: "Approve" },
      { decision: "decline", label: "Deny" },
    ],
    ...overrides,
  };
}

function makeRuntimeRequest(
  overrides: Partial<WireOrchestrationV2RuntimeRequest> = {},
): WireOrchestrationV2RuntimeRequest {
  return {
    id: "req-1",
    nodeId: "node-1",
    providerTurnId: "pturn-1",
    nativeRequestRef: null,
    kind: "command",
    status: "pending",
    responseCapability: { type: "live", providerSessionId: "sess-1" },
    createdAt: "2026-04-01T10:00:00.000Z",
    resolvedAt: null,
    ...overrides,
  };
}

function makeProjection(
  overrides: Partial<WireOrchestrationV2ThreadProjection> = {},
): WireOrchestrationV2ThreadProjection {
  return {
    thread: {
      id: "thread-1",
      projectId: "proj-1",
      title: "Root thread",
      worktreePath: "/tmp/wt",
    } as WireOrchestrationV2ThreadProjection["thread"],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    ...overrides,
  } as WireOrchestrationV2ThreadProjection;
}

function makeInboxRow(overrides: Partial<AttentionInboxRow> = {}): AttentionInboxRow {
  return {
    key: "row-1",
    destination: "thread-1",
    label: "Run tests",
    focus: { requestId: "req-1" },
    thread: {
      id: "thread-1",
      projectId: "proj-1",
      title: "Root thread",
      worktreePath: "/tmp/wt",
    } as AttentionInboxRow["thread"],
    action: {
      kind: "approval",
      id: "req-1",
      summary: "Run tests",
      createdAt: "2026-04-01T10:00:00.000Z",
    },
    ...overrides,
  } as AttentionInboxRow;
}

const PENDING_SUMMARY = {
  id: "req-1",
  kind: "command" as const,
  createdAt: "2026-04-01T10:00:00.000Z",
};

describe("approvalResolution", () => {
  it("finds and indexes approval items across turnItems and visibleTurnItems", () => {
    const rootItem = makeApprovalItem({ requestId: "req-root", threadId: "thread-1" });
    const childItem = makeApprovalItem({
      id: "item-child",
      requestId: "req-child",
      threadId: "child-1",
    });
    const projection = makeProjection({
      turnItems: [rootItem],
      visibleTurnItems: [
        {
          item: childItem,
          sourceThreadId: "child-1",
          sourceItemId: "item-child",
        } as WireOrchestrationV2ThreadProjection["visibleTurnItems"][number],
      ],
    });

    const indexed = indexApprovalItems(projection);
    expect(indexApprovalItems(projection)).toBe(indexed);
    expect(findApprovalItem(projection, "req-root")).toBe(rootItem);
    expect(findApprovalItem(projection, "req-child")).toBe(childItem);
    expect(findApprovalItem(projection, "req-child", "child-1")).toBe(childItem);
    expect(findApprovalItem(projection, "req-child", "thread-1")).toBeNull();
    expect(findApprovalItem(null, "req-root")).toBeNull();
  });

  it("verifies inline approval safety rules strictly", () => {
    const request = makeRuntimeRequest();
    const item = makeApprovalItem();

    expect(isSafeInlineApproval(request, item)).toBe(true);
    expect(isSafeInlineApproval({ ...request, status: "resolved" }, item)).toBe(false);
    expect(isSafeInlineApproval({ ...request, kind: "permission" }, item)).toBe(false);
    expect(
      isSafeInlineApproval({ ...request, responseCapability: { type: "message" } }, item),
    ).toBe(false);
    expect(isSafeInlineApproval(request, null)).toBe(false);
    expect(isSafeInlineApproval(request, makeApprovalItem({ requestKind: "permission" }))).toBe(
      false,
    );
    expect(
      isSafeInlineApproval(request, makeApprovalItem({ fullAccessOverride: "ask_rule" })),
    ).toBe(false);
    expect(
      isSafeInlineApproval(request, makeApprovalItem({ fullAccessOverride: "provider_check" })),
    ).toBe(false);
    expect(
      isSafeInlineApproval(
        request,
        makeApprovalItem({ pushHooks: { branch: "main", files: [], commands: [] } }),
      ),
    ).toBe(false);
    expect(
      isSafeInlineApproval(
        request,
        makeApprovalItem({
          options: [
            { decision: "accept", label: "Approve", warning: "Destructive command" },
            { decision: "decline", label: "Deny" },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      isSafeInlineApproval(
        request,
        makeApprovalItem({
          options: [{ decision: "decline", label: "Deny" }],
        }),
      ),
    ).toBe(false);
  });

  it("resolves inline approvals and detects payload drift via signature", () => {
    const item = makeApprovalItem();
    const request = makeRuntimeRequest();
    const projection = makeProjection({ turnItems: [item], runtimeRequests: [request] });
    const row = makeInboxRow();

    const first = resolveInlineApproval(row, [projection]);
    expect(first).not.toBeNull();
    expect(first?.threadId).toBe("thread-1");
    expect(first?.requestId).toBe("req-1");

    const driftedProjection = makeProjection({
      turnItems: [makeApprovalItem({ prompt: "rm -rf /tmp/foo" })],
      runtimeRequests: [request],
    });
    const second = resolveInlineApproval(row, [driftedProjection]);
    expect(second).not.toBeNull();
    expect(second?.payloadKey).not.toBe(first?.payloadKey);

    expect(buildApprovalSignature(item, request)).not.toBe(
      buildApprovalSignature(makeApprovalItem({ title: "Other" }), request),
    );
    expect(buildApprovalSignature(null, request)).toBeNull();
  });

  it("isolates resolveInlineApproval by thread ownership and ignores cross-thread requestId collisions", () => {
    const request = makeRuntimeRequest({ id: "req-shared" });
    const foreignItem = makeApprovalItem({
      id: "item-child",
      threadId: "child-1",
      requestId: "req-shared",
      prompt: "echo safe",
    });
    const row = makeInboxRow({
      action: {
        kind: "approval",
        id: "req-shared",
        summary: "Run tests",
        createdAt: "2026-04-01T10:00:00.000Z",
      },
    });

    // Only child-1 owns the approval item for req-shared; thread-1 must not match it.
    const foreignOnlyProjection = makeProjection({
      turnItems: [],
      visibleTurnItems: [
        {
          item: foreignItem,
          sourceThreadId: "child-1",
          sourceItemId: "item-child",
        } as WireOrchestrationV2ThreadProjection["visibleTurnItems"][number],
      ],
      runtimeRequests: [request],
    });
    expect(resolveInlineApproval(row, [foreignOnlyProjection])).toBeNull();

    // Even when child-1 has a safe item with the same requestId, thread-1's escalated item must win.
    const escalatedOwnItem = makeApprovalItem({
      id: "item-own",
      threadId: "thread-1",
      requestId: "req-shared",
      fullAccessOverride: "ask_rule",
    });
    const mixedProjection = makeProjection({
      turnItems: [escalatedOwnItem],
      visibleTurnItems: [
        {
          item: foreignItem,
          sourceThreadId: "child-1",
          sourceItemId: "item-child",
        } as WireOrchestrationV2ThreadProjection["visibleTurnItems"][number],
      ],
      runtimeRequests: [request],
    });
    expect(resolveInlineApproval(row, [mixedProjection])).toBeNull();
  });

  it("reviews approvals for triage and rejects resolved or drifted targets", () => {
    const item = makeApprovalItem();
    const request = makeRuntimeRequest();
    const projection = makeProjection({ turnItems: [item], runtimeRequests: [request] });
    const row = makeInboxRow();

    const reviewed = reviewApproval(row, [projection]);
    expect(reviewed).not.toBeNull();
    expect(reviewed?.resolved).toBe(false);
    expect(matchesReviewedTarget(reviewed!, reviewed)).toBe(true);

    const resolvedProjection = makeProjection({
      turnItems: [makeApprovalItem({ status: "completed" })],
      runtimeRequests: [request],
    });
    const resolvedReview = reviewApproval(row, [resolvedProjection]);
    expect(resolvedReview?.resolved).toBe(true);
    expect(matchesReviewedTarget(reviewed!, resolvedReview)).toBe(false);

    const changedProjection = makeProjection({
      turnItems: [makeApprovalItem({ prompt: "git push --force" })],
      runtimeRequests: [request],
    });
    const changedReview = reviewApproval(row, [changedProjection]);
    expect(matchesReviewedTarget(reviewed!, changedReview)).toBe(false);
  });

  it("keeps a review after its thread unloads, until the shell row changes or details reload", () => {
    const request = makeRuntimeRequest();
    const projection = makeProjection({
      turnItems: [makeApprovalItem()],
      runtimeRequests: [request],
    });
    const row = makeInboxRow();
    const reviewed = reviewApproval(row, [null, projection])!;
    const retained = retainReviews(new Map(), [reviewed]);
    expect(retained.get(row.key)).toBe(reviewed);
    expect(retainReviews(retained, [reviewApproval(row, [projection])!])).toBe(retained);

    expect(reviewApproval(row, [null], reviewed)).toBe(reviewed);
    expect(reviewApproval(row, [null])?.approvalSig).toBeNull();
    const changedRow = makeInboxRow({ action: { ...row.action!, summary: "rm -rf /" } });
    expect(reviewApproval(changedRow, [null], reviewed)?.approvalSig).toBeNull();
    const reloaded = makeProjection({
      turnItems: [makeApprovalItem({ prompt: "git push --force" })],
      runtimeRequests: [request],
    });
    expect(reviewApproval(row, [reloaded], reviewed)?.item?.prompt).toBe("git push --force");
    expect(retainReviews(retained, [])).toEqual(new Map());

    const thread = makeThreadShell("thread-1", { pendingRuntimeRequest: PENDING_SUMMARY });
    expect(confirmsReview(reviewed, makeApprovalItem(), thread)).toBe(true);
    for (const fetched of [
      makeApprovalItem({ prompt: "git push --force" }),
      makeApprovalItem({ status: "completed" }),
      null,
    ]) {
      expect(confirmsReview(reviewed, fetched, thread)).toBe(false);
    }
  });

  it("keeps a review when a parent projection only mirrors its item", () => {
    const row = makeInboxRow();
    const own = makeProjection({
      turnItems: [makeApprovalItem()],
      runtimeRequests: [makeRuntimeRequest()],
    });
    const reviewed = reviewApproval(row, [own])!;
    const parent = (overrides: Partial<WireOrchestrationV2ApprovalRequestTurnItem> = {}) =>
      makeProjection({
        thread: { ...own.thread, id: "parent-1" },
        turnItems: [makeApprovalItem(overrides)],
      });
    expect(reviewApproval(row, [parent()], reviewed)).toBe(reviewed);
    // Without a review the mirror carries no runtime request, so it stays unverified.
    expect(reviewApproval(row, [parent()])?.request).toBeNull();
    // A mirror that resolved or changed outranks the older review.
    expect(reviewApproval(row, [parent({ status: "completed" })], reviewed)?.resolved).toBe(true);
    expect(reviewApproval(row, [parent({ prompt: "rm -rf build" })], reviewed)).toMatchObject({
      request: null,
      item: { prompt: "rm -rf build" },
    });
  });

  it("confirms an unloaded review only while the shell lists its request as pending and live", () => {
    const review = (request = makeRuntimeRequest()) =>
      reviewApproval(makeInboxRow(), [
        makeProjection({ turnItems: [makeApprovalItem()], runtimeRequests: [request] }),
      ])!;
    const confirms = (
      thread: Partial<WireOrchestrationV2ThreadShell> | undefined,
      reviewed = review(),
    ) =>
      confirmsReview(
        reviewed,
        makeApprovalItem(),
        thread === undefined ? undefined : makeThreadShell("thread-1", thread),
      );
    const sibling = { ...PENDING_SUMMARY, id: "req-0" };
    const listed = {
      kind: "approval" as const,
      id: "req-1",
      summary: "Run tests",
      createdAt: PENDING_SUMMARY.createdAt,
    };

    expect(confirms({ pendingRuntimeRequest: PENDING_SUMMARY })).toBe(true);
    expect(confirms({ pendingRuntimeRequest: sibling, pendingOperatorActions: [listed] })).toBe(
      true,
    );
    expect(confirms(undefined)).toBe(false);
    expect(confirms({ pendingRuntimeRequest: null, pendingOperatorActions: [listed] })).toBe(false);
    expect(confirms({ pendingRuntimeRequest: sibling, pendingOperatorActions: [] })).toBe(false);
    expect(confirms({ pendingRuntimeRequest: { ...PENDING_SUMMARY, blocking: false } })).toBe(
      false,
    );
    expect(confirms({ pendingRuntimeRequest: { ...PENDING_SUMMARY, kind: "permission" } })).toBe(
      false,
    );
    expect(
      confirms({ pendingRuntimeRequest: PENDING_SUMMARY, archivedAt: PENDING_SUMMARY.createdAt }),
    ).toBe(false);
    for (const request of [
      makeRuntimeRequest({ status: "resolved" }),
      makeRuntimeRequest({ responseCapability: { type: "message" } }),
    ]) {
      expect(confirms({ pendingRuntimeRequest: PENDING_SUMMARY }, review(request))).toBe(false);
    }
  });

  it("carries a check over to loaded details, then drops it for good once they change", () => {
    const row = makeInboxRow();
    const review = (prompt: string) =>
      reviewApproval(row, [
        makeProjection({
          turnItems: [makeApprovalItem({ prompt })],
          runtimeRequests: [makeRuntimeRequest()],
        }),
      ])!;
    const unloaded = reviewApproval(row, [null])!;
    const loaded = review("vp test run");
    const checks = new Map([[row.key, { baseSig: unloaded.baseSig, approvalSig: null }]]);
    expect(isCheckCurrent(checks.get(row.key), loaded)).toBe(true);

    const pinned = reconcileChecks(checks, new Map([[row.key, loaded]]));
    expect(pinned.get(row.key)?.approvalSig).toBe(loaded.approvalSig);
    expect(reconcileChecks(pinned, new Map([[row.key, loaded]]))).toBe(pinned);
    expect(isCheckCurrent(pinned.get(row.key), review("rm -rf build"))).toBe(false);
    expect(reconcileChecks(pinned, new Map([[row.key, review("rm -rf build")]])).size).toBe(0);
    expect(reconcileChecks(pinned, new Map()).size).toBe(0);
  });

  it("normalizes card and child runtime requests", () => {
    const full = makeRuntimeRequest();
    expect(toCardRuntimeRequest(full, null)).toBe(full);

    const userInputItem: WireOrchestrationV2UserInputRequestTurnItem = {
      type: "user_input_request",
      id: "ui-1",
      runId: "run-1",
      status: "waiting",
      startedAt: "2026-04-01T10:00:00.000Z",
      updatedAt: "2026-04-01T10:00:00.000Z",
      threadId: "child-1",
      title: "Question",
      requestId: "req-q",
      nodeId: "node-q",
      providerTurnId: "pturn-q",
      providerThreadId: null,
      completedAt: null,
      ordinal: 1,
      nativeItemRef: null,
      parentItemId: null,
      questions: [],
      responseMode: "message",
    };

    const summaryCard = toCardRuntimeRequest(
      {
        id: "req-q",
        kind: "user_input",
        createdAt: "2026-04-01T10:00:00.000Z",
      },
      userInputItem,
    );
    expect(summaryCard.responseCapability).toEqual({ type: "message" });
    expect(summaryCard.nodeId).toBe("node-q");

    const childAction: ChildPendingOperatorAction = {
      kind: "approval",
      id: "req-child",
      threadId: "child-1",
      title: "Worker",
      summary: "Run command",
      createdAt: "2026-04-01T10:00:00.000Z",
      request: null,
    };
    const childCard = toChildCardRuntimeRequest(
      childAction,
      makeApprovalItem({ requestKind: "file-change" }),
    );
    expect(childCard.kind).toBe("file-change");
    expect(childCard.responseCapability).toEqual({ type: "live", providerSessionId: "" });
    expect(resolveChildActionItemId(childAction)).toBe(deriveRuntimeRequestTurnItemId("req-child"));
  });

  it("formats shared approval and attention kind labels", () => {
    expect(toStrikeApprovalKind("command")).toBe("command");
    expect(toStrikeApprovalKind("unknown-kind")).toBe("permission");
    expect(APPROVAL_KIND_LABEL[toStrikeApprovalKind("mcp-elicitation")]).toBe("MCP INPUT");
    expect(formatTrayCardKindLabel("paused")).toBe("Paused");
    expect(formatAttentionActionKindLabel("approval", sourceText)).toBe("APPROVAL");
    expect(formatAttentionActionKindLabel(null, sourceText)).toBe("MORE");
  });
});

describe("requests of a warm thread", () => {
  const thread = (threadId: string, warming: boolean) => ({
    ...createInitialActiveThreadState(),
    threadId,
    ...(warming ? { warming } : {}),
  });
  const childShell = (
    id: string,
    parentThreadId: string,
    rootThreadId: string,
    relationshipToParent: "subagent" | "fork" = "subagent",
  ) => makeThreadShell(id, { lineage: { parentThreadId, relationshipToParent, rootThreadId } });
  const shellOf = (...threads: ReadonlyArray<ReturnType<typeof makeThreadShell>>) => ({
    ...createInitialShellState(),
    synchronized: true,
    threadsById: Object.fromEntries(threads.map((shell) => [shell.id, shell])),
  });

  it("holds answers only for the thread that is still catching up", () => {
    const state = {
      shell: shellOf(),
      activeThread: thread("active", true),
      rootThreadsById: { warm: thread("warm", true), reconnecting: thread("reconnecting", false) },
    };
    expect(
      ["active", "warm", "reconnecting", "not-open"].filter((id) =>
        isAwaitingRequestSync(state, id),
      ),
    ).toEqual(["active", "warm"]);
    expect(() => assertRequestsSynchronized(state, "warm")).toThrow("still syncing");
    expect(() => assertRequestsSynchronized(state, "reconnecting")).not.toThrow();
  });

  it("holds a child's answers while its owning root catches up", () => {
    const projection = makeFixtureProjection("warm", {
      subagents: [{ childThreadId: "unlisted" } as WireOrchestrationV2Subagent],
    });
    const state = {
      shell: shellOf(
        makeThreadShell("warm"),
        makeThreadShell("current"),
        childShell("child", "warm", "warm"),
        childShell("grandchild", "child", "warm"),
        childShell("orphan", "warm", "missing-root"),
        childShell("fork", "warm", "warm", "fork"),
        childShell("other-child", "current", "current"),
      ),
      activeThread: thread("current", false),
      rootThreadsById: { warm: { ...thread("warm", true), projection } },
    };
    const ids = ["child", "grandchild", "orphan", "unlisted", "fork", "other-child"];
    expect(ids.filter((id) => isAwaitingRequestSync(state, id))).toEqual([
      "child",
      "grandchild",
      "orphan",
      "unlisted",
    ]);
    expect(() => assertRequestsSynchronized(state, "child")).toThrow("still syncing");
    expect(isRequestSynchronized(state, "warm", "child")).toBe(false);
    expect(isRequestSynchronized(state, "current", "other-child")).toBe(true);
    expect(isRequestSynchronized(state, "current", "current")).toBe(false);
  });
});
